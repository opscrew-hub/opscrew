import { randomBytes as nodeRandomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  applyK8s,
  assertNotHeld,
  type K8sClient,
  type K8sPlanSecretInput,
  type K8sResource,
  k8sSecretAggregateHash,
  type PlanK8sResult,
  planK8s,
  type SeenSecrets,
} from "@opscrew/connector-kubernetes";
import { exists, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  injectSecretHashAnnotation,
  K8S_LABELS,
  k8sAppSecretName,
  k8sDatabaseName,
  k8sTunnelSecretName,
  kubernetesTarget,
  type RenderedKubernetesBundle,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { buildK8sSecrets } from "../provision/kubernetes";
import {
  describeK8sPlan,
  ensureK8sValueKey,
  readKubernetesRecord,
  resolveK8sClient,
  saveK8sPlan,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import { renderAppManifests } from "../provision/kubernetes-manifests";
import { requireClusterValues } from "../provision/kubernetes-values";
import type { ProvisionServices } from "../provision/types";
import { changeGenerated } from "../shared/app-secrets";
import { PlanRefusedError } from "../shared/approvals";
import { chooseEngine, stringOutput } from "../shared/engine";
import { assertNoLeftRotation } from "./kubernetes-left";
import {
  k8sPendingRotateFile,
  readPendingK8sRotation,
  writePendingK8sRotation,
} from "./kubernetes-pending";
import { readPendingRotation, unfinishedRotation } from "./values-pending";

export { k8sPendingRotateFile } from "./kubernetes-pending";

/** Where the new values go besides the cluster. */
export const recoveryCopyText = ({ cicd }: Pick<DeployPlan, "cicd">): string =>
  `a ${gitPlatformByCicdProvider(cicd.provider).texts.changeRequestNoun} brings the repository the encrypted recovery copy with the new values.`;

/** Options for {@link rotateKubernetesSecrets}. */
export interface RotateKubernetesOptions {
  /**
   * Updated secret key/value pairs to write into the app Secret (`<app>-env`) in memory.
   * When omitted, OpsCrew reads current/updated values through `buildK8sSecrets` and rotates
   * `source: "generated"` secrets with staged random values.
   */
  appSecrets?: Readonly<Record<string, string>>;
  /** Optional Cloudflare Tunnel token override (falls back to IaC output, live Secret, or env). */
  tunnelToken?: string;
  /** Optional pre-approved plan hash (`--approve <hash>`). */
  approveHash?: string;
  /** Plan and print hash without mutating the cluster (`--plan-only`). */
  planOnly?: boolean;
  /** Injectable test services (`kubernetes`, `engine`, `askEnv`, etc.). */
  services?: ProvisionServices;
}

/** Result of {@link rotateKubernetesSecrets} (zero secret values). */
export interface RotateKubernetesResult {
  readonly planHash: string;
  readonly secretHash: string;
  readonly secretsRotated: readonly string[];
  readonly rolledDeployments: readonly string[];
  readonly applied: boolean;
}

/**
 * Resolves the Cloudflare Tunnel token for `target.tunnel === "cloudflare"` during rotation (S3):
 * 1. Explicit `options.tunnelToken` / `services.kubernetes.tunnelToken` / `OPSCREW_TUNNEL_TOKEN`.
 * 2. Existing external IaC state output (`tunnel_token`).
 * 3. Live `<app>-cloudflared-token` Secret in `target.namespace` (base64-decoded in memory).
 */
async function resolveRotationTunnelToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  client: K8sClient,
  services: ProvisionServices,
  flags: string,
  explicitToken?: string,
): Promise<string> {
  const target = kubernetesTarget(plan);
  const direct =
    explicitToken?.trim() ||
    services.kubernetes?.tunnelToken?.trim() ||
    deps.env.OPSCREW_TUNNEL_TOKEN?.trim();
  if (direct) {
    deps.redactor.addLiteral(direct, "tunnel_token");
    return direct;
  }

  // Try reading `tunnel_token` from existing external IaC state outputs.
  const infraDir = join(deps.paths.root, plan.infra.dir);
  if (services.engine !== undefined || (await exists(join(infraDir, "main.tf")))) {
    try {
      const engine = await chooseEngine(deps, plan.infra.engine, services.engine);
      const outputs = await engine.output(infraDir, { env: { ...deps.env } });
      const fromIac = stringOutput(outputs, "tunnel_token")?.trim();
      if (fromIac) {
        deps.redactor.addLiteral(fromIac, "tunnel_token");
        return fromIac;
      }
    } catch {
      // Fall through to live cluster Secret lookup.
    }
  }

  // Try reading the live `<app>-cloudflared-token` Secret from the namespace.
  const tunnelSecretName = k8sTunnelSecretName(plan);
  const liveSecret = await client
    .getResource(target.namespace, {
      apiVersion: "v1",
      kind: "Secret",
      name: tunnelSecretName,
    })
    .catch(() => undefined);
  const encoded = (liveSecret?.data as Record<string, unknown> | undefined)?.TUNNEL_TOKEN;
  if (typeof encoded === "string" && encoded.trim() !== "") {
    const decoded = Buffer.from(encoded, "base64").toString("utf8").trim();
    if (decoded !== "") {
      deps.redactor.addLiteral(decoded, "tunnel_token");
      return decoded;
    }
  }

  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Cloudflare Tunnel is enabled (target.tunnel: "cloudflare"), but no tunnel token could be read from external IaC state, live Secret "${tunnelSecretName}", or OPSCREW_TUNNEL_TOKEN. Nothing was changed.`,
    {
      hint: `Run \`opscrew provision${flags}\` first so the tunnel Secret exists in the cluster, or set OPSCREW_TUNNEL_TOKEN and re-run \`opscrew rotate app${flags}\`.`,
    },
  );
}

/** The app's web and worker Deployments with the hash of their new values, which replaces their pods. */
export function rolledDeployments(
  bundle: RenderedKubernetesBundle,
  secretHash: string,
): K8sResource[] {
  const deployments = bundle.manifests.filter(({ apiVersion, kind, metadata }) => {
    const component = metadata.labels[K8S_LABELS.component];
    return (
      apiVersion === "apps/v1" &&
      kind === "Deployment" &&
      (component === "web" || component === "worker")
    );
  });
  return injectSecretHashAnnotation(deployments, secretHash) as unknown as K8sResource[];
}

/** Stops a rotation that would change fields another manager set; `again` runs it once more. */
export function refuseConflicts(
  deps: Pick<PhaseDeps, "redactor">,
  { conflicts }: Pick<PlanK8sResult, "conflicts">,
  namespace: string,
  again: string,
): void {
  if (conflicts.length === 0) return;
  const detail = conflicts
    .map(
      (c) =>
        `${c.ref.kind}/${c.ref.name}${c.fields.length > 0 ? ` (${c.fields.join(", ")})` : ""}: ${c.message}`,
    )
    .join("; ");
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Secret rotation stopped because of field-manager conflicts in namespace "${namespace}": ${deps.redactor.redact(detail)}. Nothing was changed.`,
    { hint: `Resolve the conflicting edits in the namespace and run \`${again}\` again.` },
  );
}

/** Refuses a rotation while a database of the plan isn't there: the app's pods would need it. */
async function requireDatabases(plan: DeployPlan, client: K8sClient, flags: string): Promise<void> {
  const { namespace } = kubernetesTarget(plan);
  for (const service of kubernetesDatabases(plan)) {
    const name = k8sDatabaseName(plan, service);
    if (await client.getResource(namespace, { apiVersion: "v1", kind: "Secret", name })) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The database "${service.name}" of the plan isn't in namespace "${namespace}" yet, and the app's pods would start with its address. Nothing was changed.`,
      {
        hint: `Run \`opscrew provision${flags}\` first, then \`opscrew rotate app${flags}\` again.`,
      },
    );
  }
}

/**
 * `opscrew rotate` for Kubernetes targets (`FR-11109`, ADR 0046, T11111):
 * - Updates managed Kubernetes `Secret`s in memory over TLS (never writing plaintext secrets to
 *   Git, `.opscrew/`, `K8sPlan`, or logs).
 * - Stages newly generated `source: "generated"` values in a local mode-0600 pending file
 *   (`projectHomeDir`) so `--plan-only` → `--approve <hash>` reproduces the exact same
 *   `k8sPlanHash` even with non-constant randomness (B2-R2).
 * - Persists rotated `source: "generated"` values back to `generated_values.json` after
 *   successful `applyK8s` (and deletes the pending file) so subsequent `opscrew provision` runs
 *   preserve the rotated credentials (B1-R2).
 * - Computes a fresh keyed HMAC-SHA-256 `opscrew.dev/secret-hash` annotation and injects it on
 *   web/worker `Deployment` pod templates under hash-bound `k8s-apply` approval to trigger a
 *   zero-downtime `RollingUpdate` while preserving any `opscrew-ci`-owned container image digests.
 */
export async function rotateKubernetesSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: RotateKubernetesOptions = {},
): Promise<RotateKubernetesResult> {
  const target = kubernetesTarget(plan);
  const services = options.services ?? {};
  const k8sServices = services.kubernetes;
  const valueKey = await ensureK8sValueKey(deps, k8sServices?.randomBytes);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);

  const unfinished = await readPendingRotation(deps);
  if (unfinished !== undefined && unfinished.step !== "planned") {
    throw unfinishedRotation(unfinished, environment, flags);
  }
  deps.reporter.step(`Planning Kubernetes secret rotation in namespace "${target.namespace}"`);
  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);
  await assertNotHeld(client, target.namespace, { app: plan.app.name, environment });
  const after = "so OpsCrew starts no other one. Nothing was changed.";
  await assertNoLeftRotation(client, plan, environment, flags, after);

  const resolvedTunnelToken =
    target.tunnel === "cloudflare"
      ? await resolveRotationTunnelToken(deps, plan, client, services, flags, options.tunnelToken)
      : undefined;

  const generatedNames = plan.app.env.filter((v) => v.source === "generated").map((v) => v.name);
  const rotatedGeneratedEnv: Record<string, string> = {};

  // Build updated secrets in memory and register every value with the redactor.
  let planSecrets: K8sPlanSecretInput[];
  let secretValues: Record<string, Record<string, string>>;
  let aggregateHash: string;
  let compared: SeenSecrets = {};

  if (options.appSecrets !== undefined) {
    const name = k8sAppSecretName(plan);
    const copy: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.appSecrets)) {
      deps.redactor.addLiteral(v, k);
      copy[k] = v;
      if (generatedNames.includes(k)) {
        rotatedGeneratedEnv[k] = v;
      }
    }
    planSecrets = [{ name, type: "Opaque", values: copy }];
    secretValues = { [name]: copy };
    if (resolvedTunnelToken !== undefined) {
      const tunnelName = k8sTunnelSecretName(plan);
      planSecrets.push({
        name: tunnelName,
        type: "Opaque",
        values: { TUNNEL_TOKEN: resolvedTunnelToken },
      });
      secretValues[tunnelName] = { TUNNEL_TOKEN: resolvedTunnelToken };
    }
    aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  } else {
    await requireDatabases(plan, client, flags);
    // The app's own are made anew here. A database keeps the passwords its volume was made with,
    // so its Secret and the release's stay, and the app's variables need the ones they have.
    compared = await requireClusterValues(deps, plan, client, {
      again: `opscrew rotate app${flags}`,
      copies: `opscrew provision${flags}`,
      planOnly: options.planOnly,
      sets: generatedNames,
    });
    const built = await buildK8sSecrets(deps, plan, valueKey, services, {
      appOnly: true,
      ...(resolvedTunnelToken !== undefined && { tunnelToken: resolvedTunnelToken }),
    });
    planSecrets = built.planSecrets.map((s) => ({ ...s, values: { ...s.values } }));
    secretValues = Object.fromEntries(
      Object.entries(built.secretValues).map(([k, v]) => [k, { ...v }]),
    );

    if (generatedNames.length > 0) {
      const appName = k8sAppSecretName(plan);
      const appSec = planSecrets.find((s) => s.name === appName);
      const appVals = secretValues[appName];
      const genBytes = k8sServices?.randomBytes ?? nodeRandomBytes;

      // B2-R2: Reuse staged pending values when applying an approved/pending rotation so
      // `--plan-only` → `--approve <hash>` reproduces the identical `k8sPlanHash`.
      const existingPending =
        options.planOnly === true ? undefined : await readPendingK8sRotation(deps.paths);
      const matchesPending =
        existingPending !== undefined &&
        existingPending.app === plan.app.name &&
        existingPending.environment === deps.paths.environment &&
        generatedNames.every((name) => typeof existingPending.generatedEnv[name] === "string") &&
        (options.approveHash === undefined ||
          existingPending.planHash.toLowerCase() === options.approveHash.toLowerCase());

      if (appSec !== undefined && appVals !== undefined) {
        const mutableValues: Record<string, string> = { ...appSec.values };
        for (const name of generatedNames) {
          const nextValue = matchesPending
            ? (existingPending.generatedEnv[name] as string)
            : Buffer.from(genBytes(32)).toString("base64url");
          deps.redactor.addLiteral(nextValue, name);
          mutableValues[name] = nextValue;
          appVals[name] = nextValue;
          rotatedGeneratedEnv[name] = nextValue;
        }
        const idx = planSecrets.findIndex((s) => s.name === appName);
        if (idx >= 0) planSecrets[idx] = { ...appSec, values: mutableValues };
      }
    }
    aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  }

  // Render ONLY web/worker Deployments and bump `opscrew.dev/secret-hash` in memory.
  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const { bundle, awaitingFirstImage } = await renderAppManifests(deps, plan, {
    client,
    services: k8sServices,
    user: "running",
  });
  const bumpedDeployments = rolledDeployments(bundle, aggregateHash);

  const planResult = await planK8s(client, {
    action: "rotate",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: bumpedDeployments,
    secrets: planSecrets,
    valueKey,
    hpaEnabled: target.hpa !== undefined,
  });

  refuseConflicts(deps, planResult, target.namespace, `opscrew rotate app${flags}`);

  if (options.approveHash !== undefined && options.approveHash.toLowerCase() !== planResult.hash) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `--approve ${options.approveHash} does not match the current Kubernetes rotation plan hash ${planResult.hash}. Nothing was changed.`,
      { hint: `Review the current rotation plan and approve ${planResult.hash}.` },
    );
  }

  await saveK8sPlan(deps.paths, planResult.plan, planResult.hash);
  // Stage newly generated values locally (mode 0600, outside repo) so a subsequent `--approve`
  // run reproduces the exact same plan hash (B2-R2). A refusal keeps the file, since its hint names
  // `--approve <hash>`, and so does a failed apply, whose Secrets may already hold these values. The
  // file sits beside generated_values.json, with the same permissions, and the next rotation reuses
  // or replaces it.
  if (Object.keys(rotatedGeneratedEnv).length > 0 && options.appSecrets === undefined) {
    await writePendingK8sRotation(deps.paths, {
      app: plan.app.name,
      environment: deps.paths.environment,
      planHash: planResult.hash,
      generatedEnv: rotatedGeneratedEnv,
      createdAt: deps.clock.now().toISOString(),
    });
  }

  const details = deps.redactor.redact(
    [
      describeK8sPlan(planResult, plan),
      `Afterwards ${recoveryCopyText(plan)}`,
      "Managed Secrets are updated in memory over TLS and Deployments roll out with zero downtime via the updated opscrew.dev/secret-hash annotation.",
    ].join("\n"),
  );
  deps.reporter.info(details);

  if (options.planOnly === true) {
    return {
      planHash: planResult.hash,
      secretHash: aggregateHash,
      secretsRotated: planSecrets.map((s) => s.name),
      rolledDeployments: bumpedDeployments.map((d) => d.metadata.name),
      applied: false,
    };
  }

  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Rotate Kubernetes secrets for ${plan.app.name} in namespace "${target.namespace}"`,
    details,
    planHash: planResult.hash,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "Kubernetes secret rotation plan",
      ...(approval.reason !== undefined && { reason: approval.reason }),
      unchanged: `Nothing in namespace "${target.namespace}" was changed.`,
      hint: `To apply this rotation without prompts, run: opscrew rotate app${flags} --approve ${planResult.hash}`,
    });
  }
  await deps.approvals.assertApprovedK8sPlan(planResult.hash);

  deps.reporter.step(
    `Updating Secrets and triggering RollingUpdate in namespace "${target.namespace}"`,
  );
  const applyResult = await applyK8s(client, planResult.plan, {
    approvedHash: planResult.hash,
    secrets: secretValues,
    valueKey,
    seen: { ...planResult.seen, ...compared },
    ...(awaitingFirstImage && {
      awaitingImage: new Set(bumpedDeployments.map(({ metadata }) => metadata.name)),
    }),
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });

  // B1-R2: Persist rotated `source: "generated"` values into `generated_values.json` so a
  // subsequent `opscrew provision` preserves the rotated values instead of reverting them.
  if (Object.keys(rotatedGeneratedEnv).length > 0) {
    await changeGenerated(deps, (values) => ({
      ...values,
      env: { ...values.env, ...rotatedGeneratedEnv },
    }));
  }
  await rm(k8sPendingRotateFile(deps.paths), { force: true });

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "rotate Kubernetes secrets",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} secrets=${applyResult.secretsApplied.length} rolled=${applyResult.applied.length} hash=${applyResult.planHash.slice(0, 12)}`,
  });

  if (record !== undefined) {
    await writeKubernetesRecord(deps.paths, {
      ...record,
      ...(contextName !== undefined && { contextName }),
      lastPlanHash: planResult.hash,
      updatedAt: deps.clock.now().toISOString(),
    });
  }

  deps.reporter.success(
    `Rotated ${applyResult.secretsApplied.length} Secret${applyResult.secretsApplied.length === 1 ? "" : "s"} and rolled ${applyResult.applied.length} Deployment${applyResult.applied.length === 1 ? "" : "s"} in namespace "${target.namespace}".`,
  );

  return {
    planHash: planResult.hash,
    secretHash: aggregateHash,
    secretsRotated: applyResult.secretsApplied,
    rolledDeployments: applyResult.applied.map((r) => r.name),
    applied: true,
  };
}
