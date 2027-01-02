/**
 * Ordered, reversible managed cloud load balancer cutover in `opscrew provision` (Feature 058
 * Wave A, Constitution I):
 * - Moving to a managed LB spans TWO `opscrew provision` runs so the user's deploy actually binds
 *   `app-proxy` on port 18090 before DNS cuts over:
 *   1. Run 1 (`prepare`): uploads the Cloudflare Origin CA certificate via the provider API
 *      (never written to Terraform files or state), creates the LB alongside while DNS stays on
 *      `app`, installs the fail-closed `DOCKER-USER` filter (`lb-private`) on providers with a
 *      private subnet (Hetzner), and pushes Compose files publishing `:18090`.
 *   2. Run 2 (`active`): waits through provider `"unknown"` target health AND verifies 3
 *      consecutive `2xx` HTTPS origin probes directly to the LB's IPv4 (with `Host` + SNI and
 *      pinned SHA-256 fingerprint of the uploaded Cloudflare Origin CA cert), then moves DNS to
 *      the LB and retires front-server edge balancing.
 * - Moving away (`kind: "edge"` or removed) also spans TWO runs:
 *   1. Run 1 (`rollback`): restores DNS and front-server edge balancing while keeping the LB
 *      alive, renders Compose without `:18090`, and records `rollbackAt`.
 *   2. Run 2 (`edge`): verifies at least one DNS TTL (300s) has elapsed since `rollbackAt` AND
 *      that `:18090` is no longer bound to the LB private IP on any web server, then destroys the
 *      idle LB via a destroy-confirmed plan, removes the `lb-private` host filter, and deletes
 *      the uploaded provider certificate.
 */
import { createHash, X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import type { TLSSocket } from "node:tls";
import {
  planLoadBalancerPrivateFilter,
  planLoadBalancerPrivateFilterRemoval,
} from "@opscrew/connector-ssh-host";
import {
  type ApprovalRecord,
  CLOUD_PROVIDER_DECLARATIONS,
  type LoadBalancerApi,
  type LoadBalancerHealth,
  type PhaseName,
  type ResourceChange,
  type ServerSnapshotApi,
} from "@opscrew/contracts";
import {
  canonicalJson,
  fingerprintSha256,
  OpsCrewError,
  plural,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import {
  APP_COPY_HEALTH_GATE_PORT,
  APP_COPY_PROXY_PORT,
  allocateLoadBalancerPrivateIps,
  balancerCheck,
  type LoadBalancerStage,
  loadBalancerCertificateName,
  loadBalancerFacts,
  mayHaveCanaryFront,
  siteHosts,
  usesManagedLoadBalancer,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  isCloudProvider,
  requireWebProcess,
  webServers,
} from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { vpsConnector } from "../providers";
import { scaledInCopies } from "../scaling/copies";
import { approveAndApplyHostPlan, type HostPlanOutcome } from "../shared";
import { cloudServerName, loginShell } from "../shared/servers";
import { readOriginTlsValues } from "./origin-tls";
import {
  extraServerOutputs,
  removedCloudServers,
  type ServerHostPlansInput,
  serverForNetwork,
} from "./servers";
import type { ProvisionServices } from "./types";

export type { LoadBalancerStage };
export type LoadBalancerHealthGateStage = "prepare" | "active";
export type RecordedLoadBalancer = NonNullable<DeployPlan["deployment"]["loadBalancer"]>;

/** Minimum wait after `rollback` (one DNS TTL) before `edge` destroys the idle LB. */
export const DEFAULT_LB_ROLLBACK_WAIT_MS = 5 * 60 * 1000;
/** Bounded timeout for waiting through provider `"unknown"` target health before DNS cutover. */
export const DEFAULT_LB_HEALTH_TIMEOUT_MS = 120 * 1000;
/** Poll interval while waiting for LB target health or HTTPS origin probe convergence. */
export const DEFAULT_LB_HEALTH_POLL_MS = 5 * 1000;
/** Required consecutive 2xx HTTPS responses directly through the LB before moving DNS. */
export const LB_HTTPS_PROBE_SUCCESSES = 3;

export interface LoadBalancerHttpsProbeInput {
  ip: string;
  domain: string;
  healthPath: string;
  expectedCertPem: string;
  requiredSuccesses?: number;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface LoadBalancerCertResult {
  certificateId?: string;
  certificateName: string;
  hostnames: readonly string[];
  certificateSha256?: string;
  alreadyUploaded: boolean;
  planHash?: string;
  approval?: ApprovalRecord;
}

/**
 * The single infrastructure stage `opscrew provision` runs for `plan` (never executes two stages
 * in one run, so the user's deploy always runs between `prepare -> active` and `rollback -> edge`):
 * - `"prepare"` when `kind: "provider"` and no LB resource exists yet (or coming out of rollback);
 * - `"active"` when `kind: "provider"` and the LB is already prepared or active;
 * - `"rollback"` when leaving an active OR prepared managed LB (`kind !== "provider"` while
 *   `recorded.id` is set and `stage` is `"active"` or `"prepare"`), so Compose unbinds `:18090`
 *   before the follow-up `"edge"` run destroys the LB and private network;
 * - `"prepare"` a second time where the certificate belongs to the balancer (126, D5) and isn't
 *   uploaded yet: the first run made the balancer, this one its HTTPS;
 * - `"prepare"` or `"rollback"` again when the run that did it stopped before its end
 *   (`unfinished`): the servers' own plans or the files it publishes may be missing;
 * - `"edge"` when no managed LB is configured, only a certificate was uploaded before the LB was
 *   created, or on the follow-up run after `"rollback"`.
 */
export function loadBalancerStageForRun(plan: DeployPlan): LoadBalancerStage {
  const recorded = plan.deployment.loadBalancer;
  if (usesManagedLoadBalancer(plan)) {
    if (
      recorded?.id !== undefined &&
      (recorded.stage === "prepare" || recorded.stage === "active")
    ) {
      if (
        recorded.stage === "prepare" &&
        (recorded.unfinished === true || certificateWaits(plan, recorded))
      ) {
        return "prepare";
      }
      return "active";
    }
    return "prepare";
  }
  if (
    recorded?.id !== undefined &&
    (recorded.stage !== "rollback" || recorded.unfinished === true)
  ) {
    return "rollback";
  }
  return "edge";
}

/** How the app's web servers differ from the ones the load balancer was last set up with. */
export interface BalancerServerChanges {
  /** In the plan, and not in the infrastructure yet or gone at the provider. */
  missing: string[];
  /** Still in the infrastructure, and no longer in the plan. */
  removed: string[];
}

/**
 * Compares the web servers of `plan` with the infrastructure's `outputs` before this run and with
 * the servers the provider has (126). A check that waits for every one of them would stop the very
 * run that makes a missing one again, so a run that finds a change prepares the balancer first.
 * `lost` are the servers the user gave up, which the plan removes on its own.
 */
export async function balancerServerChanges(
  plan: DeployPlan,
  outputs: Record<string, unknown> | undefined,
  servers: Pick<ServerSnapshotApi, "findAppServers"> | undefined,
  lost: readonly string[] = [],
): Promise<BalancerServerChanges> {
  const webs = webServers(plan);
  const atProvider = (name: string) =>
    name === APP_SERVER ? plan.app.name : cloudServerName(plan, name);
  const found = await servers?.findAppServers(plan.app.name, webs.map(atProvider));
  const there = found === undefined ? undefined : new Set(found.map(({ name }) => name));
  const made =
    outputs === undefined
      ? undefined
      : new Set([APP_SERVER, ...Object.keys(extraServerOutputs(outputs))]);
  return {
    missing: webs.filter(
      (name) => made?.has(name) === false || there?.has(atProvider(name)) === false,
    ),
    removed: removedCloudServers(plan, outputs, lost),
  };
}

/** What a run says that prepares the balancer again for {@link BalancerServerChanges}. */
export function preparesAgainNote({ missing, removed }: BalancerServerChanges): string {
  const changes = [
    ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
    ...(removed.length > 0 ? [`no longer in the plan: ${removed.join(", ")}`] : []),
  ];
  return `The app's servers changed since the load balancer was prepared (${changes.join("; ")}), so this run prepares it for the servers the plan has now. The traffic doesn't move yet.`;
}

/** True where the certificate belongs to the balancer, and `recorded` has none uploaded yet. */
function certificateWaits(plan: DeployPlan, recorded: RecordedLoadBalancer | undefined): boolean {
  return (
    loadBalancerFacts(plan.target.provider)?.certificate === "after-balancer" &&
    recorded?.certificateId === undefined
  );
}

/**
 * True when this run uploads the certificate through the provider's API (or finds it uploaded):
 * before the balancer, or once it exists where the certificate belongs to it (126, D5). False
 * where the certificate goes in the state, and for a run that only makes the balancer.
 */
export function uploadsCertificate(plan: DeployPlan): boolean {
  const placement = loadBalancerFacts(plan.target.provider)?.certificate;
  if (placement === "state") return false;
  return placement !== "after-balancer" || plan.deployment.loadBalancer?.id !== undefined;
}

/**
 * Health-check gate cutover stage for `plan` (Feature 112, L8):
 * - `undefined` when the plan does not combine a provider LB with kept-server web autoscaling, and
 *   where the balancer checks the visitors' port (126, D2), which has the gate from the start;
 * - `"prepare"` when adding autoscaling to an ALREADY-ACTIVE provider LB whose gate has not yet
 *   been published by a deploy (keeps the live LB probing `:18090` while firewalls and Compose
 *   publish `:18091`, preventing any downtime);
 * - `"active"` when creating a fresh LB (DNS is not on it yet), when `healthGate` is already
 *   `"active"`, or on the follow-up run after `"prepare"` (verified by {@link verifyLoadBalancerGateReady}).
 */
export function loadBalancerHealthGateStageForRun(
  plan: DeployPlan,
): LoadBalancerHealthGateStage | undefined {
  if (balancerCheck(plan) !== "own") return undefined;
  const recorded = plan.deployment.loadBalancer;
  if (recorded?.stage === "active" && recorded.healthGate !== "active") {
    return recorded.healthGate === "prepare" && recorded.unfinished !== true ? "active" : "prepare";
  }
  return "active";
}

/** Resolves the typed LoadBalancerApi from services or the cloud provider connector. */
export function resolveLoadBalancerApi(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "loadBalancers" | "provider">,
): LoadBalancerApi | undefined {
  return (
    services.loadBalancers ??
    services.provider?.loadBalancers ??
    (isCloudProvider(plan.target.provider)
      ? vpsConnector(plan.target.provider, deps).loadBalancers
      : undefined)
  );
}

/**
 * Builds the `deployment.loadBalancer` record to persist once `stage`'s infrastructure is applied
 * (`undefined` clears it). A stage the next run can't pick up from its middle is `unfinished` until
 * {@link finishedLoadBalancer}.
 */
export function recordedLoadBalancer(
  plan: DeployPlan,
  stage: LoadBalancerStage,
  details: {
    id?: string | undefined;
    certificateId?: string | undefined;
    certificateName?: string | undefined;
    certificateSha256?: string | undefined;
    serverPrivateIps?: Record<string, string> | undefined;
    rollbackAt?: string | undefined;
    healthGate?: LoadBalancerHealthGateStage | undefined;
  } = {},
): RecordedLoadBalancer | undefined {
  if (stage === "edge") return undefined;
  const prev = plan.deployment.loadBalancer;
  // Only a server joins the private network: the load balancer is as it was.
  if (stage === "join") return prev;
  const resolvedId = details.id ?? prev?.id;
  const certificateId = details.certificateId ?? prev?.certificateId;
  const certificateName = details.certificateName ?? prev?.certificateName;
  const certificateSha256 = details.certificateSha256 ?? prev?.certificateSha256;
  const hasId = resolvedId !== undefined && resolvedId !== "";
  const hasCert = certificateId !== undefined && certificateId !== "";
  if (!hasId && !(stage === "prepare" && hasCert)) return undefined;
  const lb = plan.scaling?.loadBalancer;
  const size = (lb?.kind === "provider" ? lb.size : undefined) ?? prev?.size;
  const policy = (lb?.kind === "provider" ? lb.policy : undefined) ?? prev?.policy;
  const interval =
    (lb?.kind === "provider" ? lb.healthCheckIntervalSeconds : undefined) ??
    prev?.healthCheckIntervalSeconds;
  const serverPrivateIps =
    details.serverPrivateIps !== undefined && Object.keys(details.serverPrivateIps).length > 0
      ? details.serverPrivateIps
      : prev?.serverPrivateIps;
  const rollbackAt = stage === "rollback" ? (details.rollbackAt ?? prev?.rollbackAt) : undefined;
  const healthGate =
    balancerCheck(plan) === "own" ? (details.healthGate ?? prev?.healthGate) : undefined;
  return {
    ...(hasId ? { id: resolvedId } : {}),
    stage,
    ...(hasCert ? { certificateId } : {}),
    ...(certificateName !== undefined && certificateName !== "" ? { certificateName } : {}),
    ...(certificateSha256 !== undefined && certificateSha256 !== "" ? { certificateSha256 } : {}),
    ...(serverPrivateIps !== undefined ? { serverPrivateIps } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(interval !== undefined ? { healthCheckIntervalSeconds: interval } : {}),
    ...(rollbackAt !== undefined ? { rollbackAt } : {}),
    ...(healthGate !== undefined ? { healthGate } : {}),
    ...(mayHaveCanaryFront(plan) ? { canaryFront: true as const } : {}),
    ...(stage !== "active" || healthGate === "prepare" ? { unfinished: true as const } : {}),
  };
}

/**
 * The record once the balancer and its certificate are gone, while the servers' filters still have
 * to go: without an id, so the next run goes on with the removal.
 */
export function removedLoadBalancer({
  serverPrivateIps,
}: RecordedLoadBalancer): RecordedLoadBalancer {
  return {
    stage: "rollback",
    ...(serverPrivateIps === undefined ? {} : { serverPrivateIps }),
    unfinished: true,
  };
}

/** True when `recorded` may still have its filter on the servers' private addresses. */
export function hasPrivateFilters(recorded: RecordedLoadBalancer | undefined): boolean {
  return recorded?.id !== undefined || recorded?.serverPrivateIps !== undefined;
}

/**
 * `plan` once the run of its balancer's stage has done everything but publish: what is left of a
 * balancer that was removed is forgotten, and any other record is a finished one.
 */
export function finishedLoadBalancer(plan: DeployPlan): DeployPlan {
  const recorded = plan.deployment.loadBalancer;
  if (recorded?.unfinished !== true) return plan;
  const { unfinished: _unfinished, ...finished } = recorded;
  const gone =
    recorded.stage === "rollback" &&
    recorded.id === undefined &&
    recorded.certificateId === undefined &&
    recorded.certificateName === undefined;
  return withLoadBalancerRecord(plan, gone ? undefined : finished);
}

/** Returns `plan` with `deployment.loadBalancer` updated (or removed when `recorded` is undefined). */
export function withLoadBalancerRecord(
  plan: DeployPlan,
  recorded: RecordedLoadBalancer | undefined,
): DeployPlan {
  const { loadBalancer: _prev, ...rest } = plan.deployment;
  return {
    ...plan,
    deployment: {
      ...rest,
      ...(recorded !== undefined ? { loadBalancer: recorded } : {}),
    },
  };
}

/** The upload of the certificate `certPem` for the load balancer of `plan`, which its hash names. */
function certificateUpload(plan: DeployPlan, certPem: string, loadBalancerId: string | undefined) {
  return {
    kind: "load-balancer-certificate",
    provider: plan.target.provider,
    name: loadBalancerCertificateName(plan),
    hostnames: [...siteHosts(plan)].sort(),
    certificateSha256: fingerprintSha256(certPem),
    ...(loadBalancerId !== undefined ? { loadBalancerId } : {}),
  };
}

/**
 * The hashes of the certificate's upload a run may have asked for (the balancer's id is in it where
 * the certificate belongs to that balancer), which has no saved file either: none where nothing is
 * uploaded or this computer has no certificate yet.
 */
export async function loadBalancerCertificateUploadHashes(
  deps: PhaseDeps,
  plan: DeployPlan,
): Promise<string[]> {
  if (!usesManagedLoadBalancer(plan) || !uploadsCertificate(plan)) return [];
  const values = await readOriginTlsValues(deps).catch(() => undefined);
  const certPem = values?.ORIGIN_TLS_CERT;
  if (certPem === undefined) return [];
  return [undefined, plan.deployment.loadBalancer?.id].map((id) =>
    sha256Hex(canonicalJson(certificateUpload(plan, certPem, id))),
  );
}

/**
 * Uploads the app's Cloudflare Origin CA certificate to the cloud provider through its typed API
 * before `tofu plan` looks it up via data source. The private key is read only from local
 * `generated_values.json` (0600), sent directly to the provider API, and NEVER written to
 * Terraform files, Terraform state, logs, or approvals.
 */
export async function ensureLoadBalancerOriginCertificate(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ProvisionServices,
  options: { command: string; phase: PhaseName; planOnly?: boolean },
): Promise<LoadBalancerCertResult> {
  const name = loadBalancerCertificateName(plan);
  const hostnames = [...siteHosts(plan)].sort();
  const recorded = plan.deployment.loadBalancer;
  if (recorded?.certificateId !== undefined && recorded.certificateName === name) {
    const existingTls = await readOriginTlsValues(deps).catch(() => ({
      ORIGIN_TLS_CERT: undefined,
      ORIGIN_TLS_KEY: undefined,
    }));
    const localSha256 =
      existingTls.ORIGIN_TLS_CERT !== undefined
        ? fingerprintSha256(existingTls.ORIGIN_TLS_CERT)
        : undefined;
    if (
      recorded.certificateSha256 !== undefined &&
      localSha256 !== undefined &&
      recorded.certificateSha256 !== localSha256
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Local Cloudflare Origin CA certificate (SHA-256 ${localSha256.slice(0, 12)}…) does not match the certificate "${name}" (id ${recorded.certificateId}, SHA-256 ${recorded.certificateSha256.slice(0, 12)}…) recorded on ${plan.target.provider}; refusing to reuse a mismatched certificate.`,
        {
          hint: `Roll back or remove the load balancer (\`scaling.loadBalancer.kind: edge\`) to delete the old certificate on ${plan.target.provider}, or restore the matching origin certificate locally before running \`${options.command}\` again.`,
        },
      );
    }
    const certificateSha256 = localSha256 ?? recorded.certificateSha256;
    return {
      certificateId: recorded.certificateId,
      certificateName: name,
      hostnames,
      ...(certificateSha256 !== undefined ? { certificateSha256 } : {}),
      alreadyUploaded: true,
    };
  }
  const tlsValues = await readOriginTlsValues(deps);
  const certPem = tlsValues.ORIGIN_TLS_CERT;
  const keyPem = tlsValues.ORIGIN_TLS_KEY;
  if (certPem === undefined || keyPem === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Managed cloud load balancers terminate HTTPS with a Cloudflare Origin CA certificate, and none is stored on this computer yet.",
      {
        hint: `Ensure CLOUDFLARE_API_TOKEN has "Zone -> SSL and Certificates -> Edit" and dns.proxied is true, then run \`${options.command}\` again.`,
      },
    );
  }
  const api = resolveLoadBalancerApi(deps, plan, services);
  if (api?.uploadCertificate === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot upload the Cloudflare Origin CA certificate to "${plan.target.provider}" because no load balancer certificate API is available.`,
      {
        hint: `Check that your provider API token is set and run \`${options.command}\` again.`,
      },
    );
  }
  const loadBalancerId = certificateWaits(plan, recorded) ? recorded?.id : undefined;
  const certPlan = certificateUpload(plan, certPem, loadBalancerId);
  const certFingerprint = certPlan.certificateSha256;
  const planHash = sha256Hex(canonicalJson(certPlan));
  const details = [
    `Upload Cloudflare Origin CA certificate "${name}" to ${plan.target.provider} via its API (never written to Terraform files or state).`,
    `  Hostnames: ${certPlan.hostnames.join(", ")}`,
    `  Certificate SHA-256: ${certFingerprint}`,
    `  Certificate plan hash: ${planHash}`,
  ].join("\n");
  if (options.planOnly === true) {
    deps.reporter.info(details);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cloudflare Origin CA certificate "${name}" has not been uploaded to ${plan.target.provider} yet (certificate plan hash: ${planHash}), so OpsCrew stopped before running the infrastructure plan.`,
      {
        hint: `Run \`${options.command}\` without \`--plan-only\` (or approve the certificate upload hash ${planHash}) so OpsCrew uploads the certificate before planning the load balancer.`,
      },
    );
  }
  const decision = await deps.approvals.request({
    kind: "iac-apply",
    title: `Upload Cloudflare Origin CA certificate "${name}" to ${plan.target.provider}`,
    details,
    planHash,
  });
  if (!decision.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `Certificate upload "${name}" was not approved. Nothing was changed.`,
    );
  }
  deps.reporter.step(
    `Uploading Cloudflare Origin CA certificate "${name}" to ${plan.target.provider}`,
  );
  const uploaded = await api.uploadCertificate({
    name,
    certificate: certPem,
    privateKey: keyPem,
    labels: { managed_by: "opscrew", app: plan.app.name },
    ...("location" in plan.target && plan.target.location !== undefined
      ? { location: plan.target.location }
      : {}),
    ...(loadBalancerId !== undefined ? { loadBalancerId } : {}),
  });
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "upload load balancer origin certificate",
    phase: options.phase,
    target: `${plan.target.provider} certificate ${uploaded.name} (${uploaded.id})`,
    detail: `sha256 ${certFingerprint}`,
  });
  deps.reporter.success(
    `Uploaded Cloudflare Origin CA certificate "${uploaded.name}" (${uploaded.id}).`,
  );
  return {
    certificateId: uploaded.id,
    certificateName: uploaded.name,
    hostnames,
    certificateSha256: certFingerprint,
    alreadyUploaded: false,
    planHash,
    approval: decision,
  };
}

export interface LoadBalancerCertDeleteResult {
  deleted: boolean;
  planHash?: string;
  approval?: ApprovalRecord;
}

/** The deletion of the certificate uploaded for the load balancer `recorded`, if it has one. */
export function loadBalancerCertificateDeletion(plan: DeployPlan, recorded: RecordedLoadBalancer) {
  const target = recorded.certificateId ?? recorded.certificateName;
  if (target === undefined || target === "") return undefined;
  return {
    kind: "load-balancer-certificate-delete",
    provider: plan.target.provider,
    name: recorded.certificateName ?? target,
    id: target,
    ...(recorded.certificateSha256 !== undefined
      ? { certificateSha256: recorded.certificateSha256 }
      : {}),
  };
}

/**
 * The hash of that deletion's plan, which has no saved file: provision tells it apart from the
 * infrastructure plan's among the `--approve` hashes.
 */
export function loadBalancerCertificateDeletionHash(
  plan: DeployPlan,
  recorded: RecordedLoadBalancer,
): string | undefined {
  const deletion = loadBalancerCertificateDeletion(plan, recorded);
  return deletion === undefined ? undefined : sha256Hex(canonicalJson(deletion));
}

/**
 * Deletes the uploaded Cloudflare Origin CA certificate from the provider after the LB is
 * destroyed (or when abandoning a cert-only `prepare`).
 *
 * Constitution I: when the enclosing `edge` OpenTofu run had zero changes (so no infrastructure
 * approval covered the deletion), requests a dedicated SHA-256 hash-bound approval before calling
 * `api.deleteCertificate`.
 */
export async function deleteLoadBalancerOriginCertificate(
  deps: PhaseDeps,
  plan: DeployPlan,
  recorded: RecordedLoadBalancer,
  services: ProvisionServices,
  options: { command: string; phase: PhaseName; requireApproval: boolean; planOnly?: boolean },
): Promise<LoadBalancerCertDeleteResult> {
  const target = recorded.certificateId ?? recorded.certificateName;
  if (target === undefined || target === "") return { deleted: false };
  const api = resolveLoadBalancerApi(deps, plan, services);
  if (api?.deleteCertificate === undefined) return { deleted: false };
  const certDeletePlan = loadBalancerCertificateDeletion(plan, recorded);
  if (certDeletePlan === undefined) return { deleted: false };
  const certName = certDeletePlan.name;
  const planHash = sha256Hex(canonicalJson(certDeletePlan));
  const details = [
    `Delete uploaded Cloudflare Origin CA certificate "${certName}" (id ${certDeletePlan.id}) from ${plan.target.provider} via its API.`,
    ...(recorded.certificateSha256 !== undefined
      ? [`  Certificate SHA-256: ${recorded.certificateSha256}`]
      : []),
    `  Certificate delete plan hash: ${planHash}`,
  ].join("\n");
  if (options.planOnly === true) {
    if (options.requireApproval) deps.reporter.info(details);
    return { deleted: false, ...(options.requireApproval ? { planHash } : {}) };
  }
  let approval: ApprovalRecord | undefined;
  if (options.requireApproval) {
    const decision = await deps.approvals.request({
      kind: "iac-apply",
      title: `Delete Cloudflare Origin CA certificate "${certName}" from ${plan.target.provider}`,
      details,
      planHash,
    });
    if (!decision.approved) {
      throw new OpsCrewError(
        "APPROVAL_REFUSED",
        `Certificate deletion "${certName}" was not approved. Nothing was changed.`,
      );
    }
    approval = decision;
  }
  try {
    await api.deleteCertificate(target);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "delete load balancer origin certificate",
      phase: options.phase,
      target: `${plan.target.provider} certificate ${certName} (${certDeletePlan.id})`,
      ...(recorded.certificateSha256 !== undefined
        ? { detail: `sha256 ${recorded.certificateSha256}` }
        : {}),
    });
    deps.reporter.success(
      `Removed uploaded origin certificate "${certName}" from ${plan.target.provider}.`,
    );
    return {
      deleted: true,
      planHash,
      ...(approval !== undefined ? { approval } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.reporter.warn(
      `Deleting origin certificate "${target}" from ${plan.target.provider} failed: ${message}. Delete it in the provider console if unused.`,
    );
    return {
      deleted: false,
      planHash,
      ...(approval !== undefined ? { approval } : {}),
    };
  }
}

/** True when `value` is a dotted-quad IPv4 address with octets in 0..255. */
function isValidIpv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (match === null) return false;
  return match.slice(1).every((part) => {
    const n = Number(part);
    return n >= 0 && n <= 255 && String(n) === part;
  });
}

/** Reads the operator's public IPv4 address for the temporary DigitalOcean `prepare` probe rule. */
async function defaultDetectPublicIpv4(deps: PhaseDeps): Promise<string | undefined> {
  const override = deps.env.OPSCREW_LB_PROBE_IPV4?.trim();
  if (override !== undefined && override !== "") {
    if (isValidIpv4(override)) return override;
    deps.reporter.warn(
      `Ignoring invalid OPSCREW_LB_PROBE_IPV4 value "${override}" (expected a plain IPv4 address).`,
    );
  }
  try {
    const res = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const text = await res.text();
      const ipLine = text
        .split(/\r?\n/)
        .find((line) => line.startsWith("ip="))
        ?.slice(3)
        .trim();
      if (ipLine !== undefined && isValidIpv4(ipLine)) return ipLine;
    }
  } catch {
    // Fall through to secondary endpoint.
  }
  try {
    const res = await fetch("https://checkip.amazonaws.com", {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const ip = (await res.text()).trim();
      if (isValidIpv4(ip)) return ip;
    }
  } catch {
    // Return undefined so caller warns clearly.
  }
  return undefined;
}

/**
 * Returns the operator's temporary `/32` IPv4 CIDR to admit on a source-filtering load balancer
 * (DigitalOcean) during `"prepare"` when `security.httpAllowedFrom` is `"edge"`, so Run 2's
 * direct HTTPS origin probe succeeds before `"active"` removes the `/32`. Passed only via
 * `TF_VAR_lb_probe_cidrs` (never written to git).
 */
export async function detectLoadBalancerProbeCidr(
  deps: PhaseDeps,
  plan: DeployPlan,
  stage: LoadBalancerStage,
  services: Pick<ProvisionServices, "detectPublicIpv4">,
): Promise<string | undefined> {
  if (stage !== "prepare") return undefined;
  if (!isCloudProvider(plan.target.provider)) return undefined;
  const cap = CLOUD_PROVIDER_DECLARATIONS.find((d) => d.id === plan.target.provider)?.loadBalancer;
  if (cap?.sourceFiltering !== true) return undefined;
  if (plan.security.httpAllowedFrom === "any") return undefined;
  const ip =
    services.detectPublicIpv4 !== undefined
      ? await services.detectPublicIpv4()
      : await defaultDetectPublicIpv4(deps);
  if (ip !== undefined && isValidIpv4(ip.trim())) {
    return `${ip.trim()}/32`;
  }
  deps.reporter.warn(
    `Could not detect this machine's public IPv4 address for ${plan.target.provider}'s temporary prepare probe firewall rule. Run 2's direct HTTPS probe may be blocked by Cloudflare-only filtering unless you set OPSCREW_LB_PROBE_IPV4=<your-ipv4> during prepare.`,
  );
  return undefined;
}

/** SHA-256 hex fingerprint of an X.509 PEM certificate's raw DER bytes. */
function pemDerSha256(pem: string): string {
  return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
}

/** Single HTTPS request directly to `ip:443` with SNI + Host `domain`, pinning the leaf cert DER SHA-256. */
function singleHttpsOriginProbe(
  ip: string,
  domain: string,
  healthPath: string,
  expectedSha256: string,
  requestTimeoutMs: number,
): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: ip,
        port: 443,
        path: healthPath,
        method: "GET",
        servername: domain,
        headers: { Host: domain, Connection: "close" },
        rejectUnauthorized: false,
        timeout: requestTimeoutMs,
      },
      (res) => {
        const socket = res.socket as TLSSocket;
        const peer = socket.getPeerCertificate(true);
        res.resume();
        if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.length === 0) {
          reject(new Error("load balancer presented no TLS certificate"));
          return;
        }
        const actualSha256 = createHash("sha256").update(peer.raw).digest("hex");
        if (actualSha256 !== expectedSha256) {
          reject(
            new Error(
              `load balancer TLS certificate mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`,
            ),
          );
          return;
        }
        resolve({ statusCode: res.statusCode ?? 0 });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`HTTPS request timed out after ${requestTimeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Direct HTTPS origin probe to `https://<ip><healthPath>` with `Host: <domain>` and TLS SNI
 * `<domain>`, pinning the presented leaf certificate against `expectedCertPem` and requiring
 * `requiredSuccesses` (default 3) consecutive `2xx` responses within `timeoutMs`.
 */
export async function probeLoadBalancerHttps(input: LoadBalancerHttpsProbeInput): Promise<void> {
  const required = input.requiredSuccesses ?? LB_HTTPS_PROBE_SUCCESSES;
  const timeoutMs = input.timeoutMs ?? DEFAULT_LB_HEALTH_TIMEOUT_MS;
  const pollMs = input.pollMs ?? DEFAULT_LB_HEALTH_POLL_MS;
  const sleep = input.sleep ?? realSleep;
  const now = input.now ?? Date.now;
  const expectedSha256 = pemDerSha256(input.expectedCertPem);
  const deadline = now() + timeoutMs;
  let consecutive = 0;
  let lastError = "no successful response received";

  while (consecutive < required) {
    const remaining = Math.max(1000, Math.min(10_000, deadline - now()));
    try {
      const { statusCode } = await singleHttpsOriginProbe(
        input.ip,
        input.domain,
        input.healthPath,
        expectedSha256,
        remaining,
      );
      if (statusCode >= 200 && statusCode < 300) {
        consecutive += 1;
        if (consecutive >= required) return;
      } else {
        consecutive = 0;
        lastError = `HTTP ${statusCode} from https://${input.ip}${input.healthPath} (Host: ${input.domain})`;
      }
    } catch (error) {
      consecutive = 0;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (now() >= deadline) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Direct HTTPS probe to managed load balancer ${input.ip} (${input.domain}${input.healthPath}) did not reach ${required} consecutive 2xx responses (${lastError}). DNS remains on the front server.`,
        {
          hint: `Ensure the app has finished deploying with port ${APP_COPY_PROXY_PORT} listening on every web server and run \`opscrew provision\` again.`,
        },
      );
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
  }
}

/**
 * What a balancer may call the copies that the autoscaler keeps stopped: a provider names a target by
 * the server's id, its private address (with the port or without) or the name OpsCrew gave it. A
 * target that none of them fits is waited for like any other.
 */
async function stoppedTargets(
  deps: PhaseDeps,
  plan: DeployPlan,
  recorded: RecordedLoadBalancer | undefined,
  services: ProvisionServices,
): Promise<ReadonlySet<string>> {
  const stopped = await scaledInCopies(deps, plan, services);
  if (stopped.length === 0) return new Set();
  const { provider } = plan.target;
  const servers =
    services.provider !== undefined || !isCloudProvider(provider)
      ? services.provider?.servers
      : vpsConnector(provider, deps).servers;
  const atProvider = new Map(stopped.map((name) => [cloudServerName(plan, name), name]));
  const found = (await servers?.findAppServers(plan.app.name, [...atProvider.keys()])) ?? [];
  const addresses = {
    ...plan.deployment.privateNetwork?.servers,
    ...recorded?.serverPrivateIps,
  };
  return new Set([
    ...stopped.flatMap((name) => {
      const address = addresses[name];
      return address === undefined
        ? [name]
        : [
            name,
            address,
            `${address}:${APP_COPY_PROXY_PORT}`,
            `${address}:${APP_COPY_HEALTH_GATE_PORT}`,
          ];
    }),
    ...found.flatMap(({ id, name }) => (atProvider.has(name) ? [id] : [])),
  ]);
}

/**
 * Health gate before `"active"` DNS cutover:
 * 1. Polls the provider's LB health API through `"unknown"` startup states up to a bounded
 *    timeout (failing immediately on explicit `"unhealthy"` targets or timeout), without waiting
 *    for a copy that the autoscaler keeps stopped.
 * 2. Runs a direct HTTPS origin probe (`https://<lbIpv4><healthPath>` with `Host` + SNI and
 *    pinned Cloudflare Origin CA certificate) for BOTH Hetzner and DigitalOcean, requiring 3
 *    consecutive `2xx` responses before moving DNS.
 */
export async function verifyLoadBalancerHealthy(
  deps: PhaseDeps,
  plan: DeployPlan,
  recorded: RecordedLoadBalancer | undefined,
  lbIpv4: string | undefined,
  services: ProvisionServices,
  command: string,
): Promise<LoadBalancerHealth> {
  const loadBalancerId = recorded?.id;
  if (loadBalancerId === undefined || loadBalancerId === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "OpsCrew created the managed load balancer, but could not read its load_balancer_id output from state, so DNS was kept on the front server.",
      { hint: `Check the infrastructure state and run \`${command}\` again.` },
    );
  }
  const api = resolveLoadBalancerApi(deps, plan, services);
  if (api === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot verify managed load balancer health on "${plan.target.provider}" because no load balancer API is available; DNS was kept on the front server.`,
      {
        hint: `Check that your provider API token is set and run \`${command}\` again.`,
      },
    );
  }
  const timeoutMs = services.loadBalancerHealthTimeoutMs ?? DEFAULT_LB_HEALTH_TIMEOUT_MS;
  const pollMs = services.loadBalancerHealthPollMs ?? DEFAULT_LB_HEALTH_POLL_MS;
  const sleep = services.sleep ?? realSleep;
  const now = services.now ?? (() => deps.clock.now().getTime());
  const deadline = now() + timeoutMs;

  deps.reporter.step("Checking managed load balancer target health before DNS cutover");
  let health: LoadBalancerHealth;
  /** What the targets of the copies that the autoscaler keeps stopped are called; read once. */
  let stopped: ReadonlySet<string> | undefined;
  while (true) {
    health = await api.health(loadBalancerId);
    if (health.allHealthy) break;
    stopped ??= await stoppedTargets(deps, plan, recorded, services);
    const waited = health.targets.filter(({ targetId }) => stopped?.has(targetId) !== true);
    const skipped = waited.length < health.targets.length;
    if (skipped && waited.length > 0 && waited.every(({ healthy }) => healthy)) break;
    const explicitUnhealthy = waited.filter(
      (t) => !t.healthy && t.status.toLowerCase() !== "unknown",
    );
    const waitingOnUnknown =
      explicitUnhealthy.length === 0 &&
      (health.targets.length === 0 || waited.some((t) => t.status.toLowerCase() === "unknown"));
    if (!waitingOnUnknown || now() >= deadline) {
      const unhealthy = waited.filter((t) => !t.healthy);
      const detail =
        health.targets.length === 0
          ? `no targets reported (load balancer status: ${health.status})`
          : unhealthy.map((t) => `${t.targetId} (${t.status})`).join(", ");
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Managed load balancer ${loadBalancerId} is not ready for DNS cutover (${detail}). DNS remains on the front server.`,
        {
          hint: `Ensure the app has finished deploying so app-proxy serves ${requireWebProcess(plan, "the managed load balancer").healthPath} on port ${APP_COPY_PROXY_PORT} on every web server, wait for health checks to pass, and run \`${command}\` again.`,
        },
      );
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
  }
  const left = health.targets.filter(({ targetId }) => stopped?.has(targetId) === true).length;
  deps.reporter.success(
    left === 0
      ? `Managed load balancer ${loadBalancerId} reports all ${plural(health.targets.length, "target")} healthy.`
      : `Managed load balancer ${loadBalancerId} reports ${plural(health.targets.length - left, "target")} healthy; OpsCrew didn't wait for ${left === 1 ? "the copy" : `the ${left} copies`} that the autoscaler keeps stopped.`,
  );

  if (lbIpv4 === undefined || lbIpv4 === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Managed load balancer ${loadBalancerId} has no load_balancer_ipv4 output in infrastructure state for direct HTTPS verification, so DNS was kept on the front server.`,
      { hint: `Check the infrastructure state and run \`${command}\` again.` },
    );
  }
  const tlsValues = await readOriginTlsValues(deps);
  if (tlsValues.ORIGIN_TLS_CERT === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cannot verify HTTPS through the managed load balancer because the Cloudflare Origin CA certificate is missing locally; DNS remains on the front server.",
      { hint: `Run \`${command}\` on the computer that provisioned Cloudflare origin TLS.` },
    );
  }
  const domain = plan.dns.domain;
  if (domain === undefined || domain === "") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Managed cloud load balancers require dns.domain before DNS cutover.",
    );
  }
  const { healthPath } = requireWebProcess(plan, "the managed load balancer");
  deps.reporter.step(
    `Verifying ${LB_HTTPS_PROBE_SUCCESSES} consecutive HTTPS responses from load balancer ${lbIpv4} (${domain}${healthPath})`,
  );
  const probe = services.probeLoadBalancerHttps ?? probeLoadBalancerHttps;
  await probe({
    ip: lbIpv4,
    domain,
    healthPath,
    expectedCertPem: tlsValues.ORIGIN_TLS_CERT,
    requiredSuccesses: LB_HTTPS_PROBE_SUCCESSES,
    timeoutMs,
    pollMs,
    sleep,
    now,
  });
  deps.reporter.success(
    `Direct HTTPS probe to ${lbIpv4} passed ${LB_HTTPS_PROBE_SUCCESSES} consecutive 2xx checks with the Cloudflare Origin CA certificate.`,
  );
  return health;
}

/**
 * Checks whether `<ip>:<port>` is still bound on `server` over SSH (used before `"edge"` destroys
 * a Hetzner private network so `docker compose up` never fails on a missing private IP).
 */
async function defaultCheckLoadBalancerPortBound(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: string,
  ip: string,
  port: number,
  services: ProvisionServices,
): Promise<boolean> {
  const { remote } = await loginShell(deps, plan, server, services);
  const filter = ip === "*" ? `sport = :${port}` : `src ${ip}:${port}`;
  const result = await remote.run(
    `ss -H -ltn "${filter}" 2>/dev/null | grep -q . && echo bound || echo free`,
  );
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not verify whether ${ip}:${port} is listening on server "${server}".`,
      { hint: `Ensure SSH access to "${server}" works and run \`opscrew provision\` again.` },
    );
  }
  return result.stdout.trim().split(/\r?\n/).at(-1) === "bound";
}

/**
 * The shell command that asks a server, on the server itself, what the load balancer's check asks
 * it: it prints the HTTP status, `0` without an answer. `ip` is the address the port listens on
 * (`*`: whichever it is).
 */
export function balancerProbeCommand(
  ip: string,
  port: number,
  path: string,
  host: string | undefined,
): string {
  const hostFlag = host !== undefined && host !== "" ? ` -H 'Host: ${host}'` : "";
  return ip === "*"
    ? `addr=$(ss -H -ltn "sport = :${port}" 2>/dev/null | awk '{ print $4 }' | head -n 1 | sed 's/:[0-9]*$//; s/^\\[//; s/\\]$//'); [ -n "$addr" ] || { echo 0; exit 0; }; curl -sS -o /dev/null -w '%{http_code}' --max-time 5${hostFlag} "http://\${addr}:${port}${path}" 2>/dev/null || echo 0`
    : `curl -sS -o /dev/null -w '%{http_code}' --max-time 5${hostFlag} "http://${ip}:${port}${path}" 2>/dev/null || echo 0`;
}

/**
 * Sends an HTTP `GET` probe over SSH to `server`'s health-check gate (`:18091<healthPath>`) and
 * returns the numeric HTTP status code (`0` when unreachable or not listening) (Feature 112, L11).
 */
async function defaultProbeLoadBalancerGateHttp(
  deps: PhaseDeps,
  plan: DeployPlan,
  server: string,
  ip: string,
  port: number,
  healthPath: string,
  host: string | undefined,
  services: ProvisionServices,
): Promise<number> {
  const { remote } = await loginShell(deps, plan, server, services);
  const result = await remote.run(balancerProbeCommand(ip, port, healthPath, host));
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not probe the health-check gate on server "${server}" (${ip}:${port}${healthPath}).`,
      { hint: `Ensure SSH access to "${server}" works and run \`opscrew provision\` again.` },
    );
  }
  const code = Number(result.stdout.trim().split(/\r?\n/).at(-1) ?? "0");
  return Number.isFinite(code) ? code : 0;
}

/**
 * Pre-switch gate before moving an ALREADY-ACTIVE provider load balancer's health check from
 * `:18090` to the health-check gate on `:18091` (Feature 112, L8, L11, N4): sends an HTTP GET
 * probe to every web server's gate (`:18091<healthPath>`) and requires HTTP 200 so a broken or
 * unpublished gate can never make a live app go dark.
 */
export async function verifyLoadBalancerGateReady(
  deps: PhaseDeps,
  plan: DeployPlan,
  recorded: RecordedLoadBalancer,
  services: ProvisionServices,
  command: string,
): Promise<void> {
  const serverIps = recorded.serverPrivateIps ?? allocateLoadBalancerPrivateIps(plan) ?? {};
  const { healthPath } = requireWebProcess(plan, "the managed load balancer");
  const host = plan.dns.domain;
  const probe =
    services.probeLoadBalancerGateHttp ??
    ((server, ip, port, path, h) =>
      defaultProbeLoadBalancerGateHttp(deps, plan, server, ip, port, path, h, services));
  const failed: string[] = [];
  for (const server of webServers(plan)) {
    const ip = serverIps[server] ?? "*";
    const status = await probe(server, ip, APP_COPY_HEALTH_GATE_PORT, healthPath, host);
    if (status !== 200) {
      const target =
        ip === "*"
          ? `:${APP_COPY_HEALTH_GATE_PORT}${healthPath}`
          : `${ip}:${APP_COPY_HEALTH_GATE_PORT}${healthPath}`;
      failed.push(
        status === 0
          ? `${server} (${target}: not reachable)`
          : `${server} (${target}: HTTP ${status})`,
      );
    }
  }
  if (failed.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot switch the active load balancer's health check to port ${APP_COPY_HEALTH_GATE_PORT} yet because the health-check gate did not answer HTTP 200 on ${failed.join(", ")}.`,
      {
        hint: `Wait for the deploy workflow to publish the health-check gate on port ${APP_COPY_HEALTH_GATE_PORT} on every web server (and ensure the app answers HTTP 200 on ${healthPath}), then run \`${command}\` again.`,
      },
    );
  }
}

/**
 * Pre-destroy gate before `"edge"` removes a managed load balancer:
 * 1. When coming from `"rollback"`, enforces at least one DNS TTL (300s) since `rollbackAt` so
 *    in-flight traffic finishes draining back to the front server.
 * 2. On providers with a managed private network (Hetzner), verifies `:18090` is no longer bound
 *    to the LB private IP on any web server so removing `hcloud_network` cannot break Compose. A
 *    server that left the plan, or one of `missing`, which the provider doesn't have, binds nothing.
 */
export async function verifyReadyToDestroyLoadBalancer(
  deps: PhaseDeps,
  plan: DeployPlan,
  recorded: RecordedLoadBalancer,
  services: ProvisionServices,
  command: string,
  missing: readonly string[] = [],
): Promise<void> {
  if (recorded.id === undefined || recorded.id === "") return;
  if (recorded.stage === "rollback") {
    const minWaitMs = services.loadBalancerMinRollbackWaitMs ?? DEFAULT_LB_ROLLBACK_WAIT_MS;
    if (minWaitMs > 0) {
      const rollbackMs =
        recorded.rollbackAt !== undefined ? Date.parse(recorded.rollbackAt) : Number.NaN;
      if (!Number.isFinite(rollbackMs)) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "Cannot verify how long DNS has been rolled back from the managed load balancer because rollbackAt is missing.",
          { hint: `Run \`${command}\` again once DNS propagation has completed.` },
        );
      }
      const elapsedMs = deps.clock.now().getTime() - rollbackMs;
      if (elapsedMs < minWaitMs) {
        const remainingSeconds = Math.ceil((minWaitMs - elapsedMs) / 1000);
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Managed load balancer ${recorded.id} is still draining traffic after DNS rollback (${remainingSeconds}s remaining of the ${Math.round(minWaitMs / 1000)}s DNS TTL wait).`,
          {
            hint: `Wait at least ${remainingSeconds}s for cached DNS responses to expire and ensure the rollback deploy has finished, then run \`${command}\` again to remove the idle load balancer.`,
          },
        );
      }
    }
  }
  if (!isCloudProvider(plan.target.provider)) return;
  const mod = cloudProvider(plan.target.provider).terraform.loadBalancerModule;
  if (mod?.privateNetwork === undefined) return;

  const serverIps = recorded.serverPrivateIps ?? allocateLoadBalancerPrivateIps(plan) ?? {};
  const checkBound =
    services.checkLoadBalancerPortBound ??
    ((server, ip, port) =>
      defaultCheckLoadBalancerPortBound(deps, plan, server, ip, port, services));
  const stillBound: string[] = [];
  const gone = goneServers(plan, missing);
  for (const [server, ip] of Object.entries(serverIps)) {
    if (gone(server)) continue;
    if (await checkBound(server, ip, APP_COPY_PROXY_PORT)) {
      stillBound.push(`${server} (${ip}:${APP_COPY_PROXY_PORT})`);
    }
  }
  if (stillBound.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Cannot remove the managed load balancer${mod.network === undefined ? " and its private network" : ""} yet because app-proxy still binds port ${APP_COPY_PROXY_PORT} on ${stillBound.join(", ")}.`,
      {
        hint: `Wait for the rollback deploy workflow to finish unbinding port ${APP_COPY_PROXY_PORT} on every web server, then run \`${command}\` again.`,
      },
    );
  }
}

/**
 * Installs or removes OpsCrew's fail-closed `DOCKER-USER` filter (`lb-private`) on every web
 * server for providers whose managed LB uses a shared private subnet (Hetzner): admits TCP 18090
 * ONLY from the load balancer's private IP (`10.10.1.2`) and drops every other new connection to
 * the server's private IP.
 */
export async function applyLoadBalancerPrivateFilters(
  deps: PhaseDeps,
  plan: DeployPlan,
  mode: "install" | "remove",
  serverIps: Readonly<Record<string, string>>,
  input: Pick<
    ServerHostPlansInput,
    "plan" | "services" | "ownRun" | "extraOwn" | "command" | "phase" | "planOnly" | "app"
  > & {
    /** Installs it on these web servers alone (default: every one). */
    only?: readonly string[];
  },
): Promise<HostPlanOutcome[]> {
  if (!isCloudProvider(plan.target.provider)) return [];
  const mod = cloudProvider(plan.target.provider).terraform.loadBalancerModule;
  if (mod?.privateNetwork === undefined) return [];
  // A balancer of several machines gets its addresses from a range only they are in (126).
  const lbPrivateIp = mod.privateNetwork.trafficFrom ?? mod.privateNetwork.loadBalancerIp;
  const outcomes: HostPlanOutcome[] = [];
  const targets =
    mode === "install"
      ? (input.only ?? webServers(plan))
      : Object.keys(serverIps).length > 0
        ? Object.keys(serverIps).filter((name) => !goneServers(plan)(name))
        : webServers(plan);
  for (const serverName of targets) {
    const server = await serverForNetwork(deps, input, serverName);
    const hostPlan =
      mode === "install"
        ? (() => {
            const address = serverIps[serverName];
            if (address === undefined) {
              throw new OpsCrewError(
                "PHASE_PRECONDITION",
                `No load balancer private IP is assigned for web server "${serverName}".`,
              );
            }
            return planLoadBalancerPrivateFilter(
              server.facts,
              {
                app: plan.app.name,
                address,
                loadBalancerIp: lbPrivateIp,
                port: APP_COPY_PROXY_PORT,
                ...(balancerCheck(plan) === "own" ? { healthPort: APP_COPY_HEALTH_GATE_PORT } : {}),
              },
              input.command,
            );
          })()
        : planLoadBalancerPrivateFilterRemoval(server.facts, { app: plan.app.name }, input.command);
    const outcome = await approveAndApplyHostPlan(deps, {
      plan: hostPlan,
      remote: server.remote,
      apply: server.apply,
      verifyLogin: server.verifyLogin,
      secrets: async () => ({}),
      title:
        mode === "install"
          ? `Filter load balancer private network (${APP_COPY_PROXY_PORT}) on server ${serverName}`
          : `Remove load balancer private-network filter on server ${serverName}`,
      server: `server ${serverName}`,
      planOf: `server ${serverName}`,
      upToDate: `Server ${serverName}'s load balancer private-network filter is already up to date.`,
      ...(input.planOnly === true ? { planOnly: true } : {}),
      command: input.command,
      phase: input.phase,
    });
    outcomes.push(outcome);
  }
  return outcomes;
}

/** Whether a server isn't in `plan` any more, or is one of `missing`. */
function goneServers(
  plan: DeployPlan,
  missing: readonly string[] = [],
): (server: string) => boolean {
  const kept = new Set([APP_SERVER, ...(plan.servers ?? []).map(({ name }) => name)]);
  return (server) => !kept.has(server) || missing.includes(server);
}

/** Human-readable approval note describing the load balancer cutover stage being applied. */
export function loadBalancerApprovalNote(
  stage: LoadBalancerStage,
  cert?: LoadBalancerCertResult,
  probeCidr?: string,
  previousLb?: RecordedLoadBalancer,
  provider?: string,
  healthGate?: LoadBalancerHealthGateStage,
): string | undefined {
  if (stage === "active" && healthGate === "prepare") {
    return `Managed load balancer health-gate upgrade run 1 of 2 (prepare): keeps the live load balancer checking port ${APP_COPY_PROXY_PORT} while opening port ${APP_COPY_HEALTH_GATE_PORT} on web server firewalls and pushing Compose files that start the health gate inside app-proxy. Re-run provision after the deploy finishes to switch the load balancer health check to port ${APP_COPY_HEALTH_GATE_PORT} and install the autoscaler.`;
  }
  const threeRuns = loadBalancerFacts(provider ?? "")?.certificate === "after-balancer";
  if (stage === "prepare") {
    const lines = [
      threeRuns
        ? cert === undefined
          ? "Managed load balancer cutover run 1 of 3 (prepare): creates the load balancer and private-network/firewall attachments while DNS stays on the front server, then pushes Compose files that publish port 18090. It has no HTTPS yet: the certificate belongs to this load balancer, so the next run uploads it."
          : "Managed load balancer cutover run 2 of 3 (prepare): gives the load balancer its HTTPS with the uploaded certificate while DNS stays on the front server. Re-run provision after the deploy finishes to verify health and cut over DNS."
        : "Managed load balancer cutover run 1 of 2 (prepare): creates the load balancer and private-network/firewall attachments while DNS stays on the front server, then pushes Compose files that publish port 18090. Re-run provision after the deploy finishes to verify health and cut over DNS.",
    ];
    if (cert !== undefined) {
      lines.push(
        `Cloudflare Origin CA certificate: "${cert.certificateName}"${cert.certificateId !== undefined ? ` (id ${cert.certificateId})` : ""}`,
        ...(cert.hostnames.length > 0 ? [`  Hostnames: ${cert.hostnames.join(", ")}`] : []),
        ...(cert.certificateSha256 !== undefined
          ? [`  Certificate SHA-256: ${cert.certificateSha256}`]
          : []),
      );
    }
    if (probeCidr !== undefined) {
      lines.push(
        `Temporary prepare probe rule: allows ${probeCidr} (passed only as TF_VAR_lb_probe_cidrs, never committed) on port 443 so Run 2 can verify HTTPS directly; Run 2 (active) drops it automatically when DNS cuts over.`,
      );
    }
    return lines.join("\n");
  }
  if (stage === "active") {
    return `Managed load balancer cutover run ${threeRuns ? "3 of 3" : "2 of 2"} (active): moves DNS records to the verified managed load balancer, retires front-server-only balancing, and removes any temporary prepare probe CIDR.`;
  }
  if (stage === "rollback") {
    return "Managed load balancer removal run 1 of 2 (rollback): restores DNS and front-server edge balancing while keeping the load balancer alive during DNS propagation, and pushes Compose without port 18090. Re-run provision after the deploy finishes and 5 minutes elapse to destroy the idle load balancer.";
  }
  if (
    stage === "edge" &&
    previousLb !== undefined &&
    (previousLb.certificateId !== undefined || previousLb.certificateName !== undefined)
  ) {
    const certName = previousLb.certificateName ?? previousLb.certificateId ?? "";
    const idSuffix =
      previousLb.certificateId !== undefined ? ` (id ${previousLb.certificateId})` : "";
    const providerLabel = provider !== undefined ? ` from ${provider}` : "";
    const lines = [
      `Managed load balancer removal run 2 of 2 (edge): destroys the idle load balancer and deletes uploaded Cloudflare Origin CA certificate "${certName}"${idSuffix}${providerLabel}.`,
      ...(previousLb.certificateSha256 !== undefined
        ? [`  Certificate SHA-256: ${previousLb.certificateSha256}`]
        : []),
    ];
    return lines.join("\n");
  }
  return undefined;
}

/**
 * Why a plan that only replaces rules inside the load balancer asks for the app's name all the same:
 * its provider changes a rule by making a new one and deleting the old one.
 */
export function replacedRuleNotes(
  changes: readonly Pick<ResourceChange, "action" | "address" | "type">[],
): string[] {
  const destroys = changes.filter(({ action }) => action === "delete" || action === "replace");
  const rules = destroys.filter(
    ({ action, address, type }) =>
      action === "replace" && address.startsWith("module.load_balancer.") && type.endsWith("_rule"),
  );
  if (rules.length === 0 || rules.length < destroys.length) return [];
  return [
    `The only thing this plan deletes is the load balancer's old rule about which addresses may reach it: the provider changes a rule by making the new one first and then deleting the old one. That counts as a deletion, so the approval asks for the app's name. No server, address, certificate or data goes.`,
  ];
}

/** Plain-English next-step message printed after a `prepare` or `rollback` run completes. */
export function loadBalancerNextStepNote(
  stage: LoadBalancerStage,
  command: string,
  healthGate?: LoadBalancerHealthGateStage,
  plan?: DeployPlan,
): string | undefined {
  if (
    stage === "prepare" &&
    plan !== undefined &&
    certificateWaits(plan, plan.deployment.loadBalancer)
  ) {
    return `The load balancer exists, without HTTPS yet (DNS is still on the front server). Run \`${command}\` again to upload its certificate; the run after that verifies it and cuts over DNS.`;
  }
  if (stage === "active" && healthGate === "prepare") {
    return `Health-check gate prepare complete (the live load balancer still checks port ${APP_COPY_PROXY_PORT}). Once the deploy workflow finishes publishing port ${APP_COPY_HEALTH_GATE_PORT} on every web server, run \`${command}\` again to verify port ${APP_COPY_HEALTH_GATE_PORT}, switch the load balancer health check, and install the autoscaler.`;
  }
  if (stage === "prepare") {
    return `Managed load balancer prepare complete (DNS is still on the front server). Once the deploy workflow finishes publishing port ${APP_COPY_PROXY_PORT} on every web server, run \`${command}\` again to verify target health and HTTPS through the load balancer and cut over DNS.`;
  }
  if (stage === "rollback") {
    return `Managed load balancer rollback complete (DNS is back on the front server; the load balancer stays alive during propagation). Once the deploy workflow finishes unbinding port ${APP_COPY_PROXY_PORT} and at least 5 minutes have elapsed, run \`${command}\` again to remove the idle load balancer and its uploaded origin certificate.`;
  }
  return undefined;
}
