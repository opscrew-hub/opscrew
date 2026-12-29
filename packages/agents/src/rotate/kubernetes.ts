import { randomBytes as nodeRandomBytes } from "node:crypto";
import {
  applyK8s,
  type K8sPlanSecretInput,
  type K8sResource,
  k8sSecretAggregateHash,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  injectSecretHashAnnotation,
  K8S_LABELS,
  k8sAppSecretName,
  k8sReleaseDbSecretName,
  k8sTunnelSecretName,
  kubernetesTarget,
  renderKubernetesManifests,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { buildK8sSecrets } from "../provision/kubernetes";
import {
  describeK8sPlan,
  ensureK8sValueKey,
  readKubernetesRecord,
  resolveK8sClient,
  resolveKubernetesImage,
  resolveKubernetesRepoCoords,
  saveK8sPlan,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import type { ProvisionServices } from "../provision/types";
import { PlanRefusedError } from "../shared/approvals";

/** Options for {@link rotateKubernetesSecrets}. */
export interface RotateKubernetesOptions {
  /**
   * Updated secret key/value pairs to write into the app Secret (`<app>-env`) in memory.
   * When omitted, OpsCrew reads current/updated values through `buildK8sSecrets`.
   */
  appSecrets?: Readonly<Record<string, string>>;
  /** Optional updated release DB-owner secret values (`<app>-release-db-env`). */
  releaseDbSecrets?: Readonly<Record<string, string>>;
  /** Optional Cloudflare Tunnel token override (required when `target.tunnel === "cloudflare"` if not in env/services). */
  tunnelToken?: string;
  /** Optional pre-approved plan hash (`--approve <hash>`). */
  approveHash?: string;
  /** Plan and print hash without mutating the cluster (`--plan-only`). */
  planOnly?: boolean;
  /** Injectable test services (`kubernetes`, `askEnv`, etc.). */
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
 * `opscrew rotate` for Kubernetes targets (`FR-11109`, ADR 0046, T11111):
 * - Updates managed Kubernetes `Secret`s in memory over TLS (never writing plaintext secrets to
 *   Git, `.opscrew/`, `K8sPlan`, or logs).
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

  // Build updated secrets in memory and register every value with the redactor.
  let planSecrets: K8sPlanSecretInput[];
  let secretValues: Record<string, Record<string, string>>;
  let aggregateHash: string;

  if (options.appSecrets !== undefined || options.releaseDbSecrets !== undefined) {
    planSecrets = [];
    secretValues = {};
    if (options.appSecrets !== undefined) {
      const name = k8sAppSecretName(plan);
      const copy: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.appSecrets)) {
        deps.redactor.addLiteral(v, k);
        copy[k] = v;
      }
      planSecrets.push({ name, type: "Opaque", values: copy });
      secretValues[name] = copy;
    }
    if (
      options.releaseDbSecrets !== undefined &&
      Object.keys(options.releaseDbSecrets).length > 0
    ) {
      const name = k8sReleaseDbSecretName(plan);
      const copy: Record<string, string> = {};
      for (const [k, v] of Object.entries(options.releaseDbSecrets)) {
        deps.redactor.addLiteral(v, `${name}.${k}`);
        copy[k] = v;
      }
      planSecrets.push({ name, type: "Opaque", values: copy });
      secretValues[name] = copy;
    }
    // Include the tunnel Secret when `target.tunnel === "cloudflare"` so the aggregate
    // `opscrew.dev/secret-hash` stays consistent with `provisionKubernetes` (L3).
    if (target.tunnel === "cloudflare") {
      const token =
        options.tunnelToken ?? k8sServices?.tunnelToken ?? deps.env.OPSCREW_TUNNEL_TOKEN;
      if (token === undefined || token.trim() === "") {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Cloudflare Tunnel is enabled (target.tunnel: "cloudflare"), but no tunnel token is available for Secret "${k8sTunnelSecretName(plan)}". Nothing was changed.`,
          {
            hint: "Set OPSCREW_TUNNEL_TOKEN in your environment and re-run `opscrew rotate app`.",
          },
        );
      }
      const trimmed = token.trim();
      deps.redactor.addLiteral(trimmed, "tunnel_token");
      const tunnelName = k8sTunnelSecretName(plan);
      planSecrets.push({ name: tunnelName, type: "Opaque", values: { TUNNEL_TOKEN: trimmed } });
      secretValues[tunnelName] = { TUNNEL_TOKEN: trimmed };
    }
    aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  } else {
    const built = await buildK8sSecrets(deps, plan, valueKey, services, {
      ...(options.tunnelToken !== undefined && { tunnelToken: options.tunnelToken }),
    });
    planSecrets = built.planSecrets.map((s) => ({ ...s, values: { ...s.values } }));
    secretValues = Object.fromEntries(
      Object.entries(built.secretValues).map(([k, v]) => [k, { ...v }]),
    );
    // Rotate generated app secrets (source: "generated") with fresh random bytes (L3).
    const generatedNames = plan.app.env.filter((v) => v.source === "generated").map((v) => v.name);
    if (generatedNames.length > 0) {
      const appName = k8sAppSecretName(plan);
      const appSec = planSecrets.find((s) => s.name === appName);
      const appVals = secretValues[appName];
      const genBytes = k8sServices?.randomBytes ?? nodeRandomBytes;
      if (appSec !== undefined && appVals !== undefined) {
        const mutableValues: Record<string, string> = { ...appSec.values };
        for (const name of generatedNames) {
          const fresh = Buffer.from(genBytes(32)).toString("base64url");
          deps.redactor.addLiteral(fresh, name);
          mutableValues[name] = fresh;
          appVals[name] = fresh;
        }
        const idx = planSecrets.findIndex((s) => s.name === appName);
        if (idx >= 0) planSecrets[idx] = { ...appSec, values: mutableValues };
      }
    }
    aggregateHash = k8sSecretAggregateHash(valueKey, planSecrets);
  }

  deps.reporter.step(`Planning Kubernetes secret rotation in namespace "${target.namespace}"`);
  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);

  // Render ONLY web/worker Deployments and bump `opscrew.dev/secret-hash` in memory.
  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const image = await resolveKubernetesImage(deps, plan, {
    ...(k8sServices !== undefined && { services: k8sServices }),
    allowLiveFallback: true,
    client,
  });
  const repoCoords = await resolveKubernetesRepoCoords(deps, plan, k8sServices, image);
  const bundle = renderKubernetesManifests(plan, { github: repoCoords }, { image });
  const workloadDeployments = bundle.manifests.filter((obj) => {
    const comp = obj.metadata.labels[K8S_LABELS.component];
    return (
      obj.apiVersion === "apps/v1" &&
      obj.kind === "Deployment" &&
      (comp === "web" || comp === "worker")
    );
  });
  const bumpedDeployments = injectSecretHashAnnotation(workloadDeployments, aggregateHash);

  const planResult = await planK8s(client, {
    action: "rotate",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: bumpedDeployments as unknown as readonly K8sResource[],
    secrets: planSecrets,
    valueKey,
    hpaEnabled: target.hpa !== undefined,
  });

  if (planResult.conflicts.length > 0) {
    const detail = planResult.conflicts
      .map(
        (c) =>
          `${c.ref.kind}/${c.ref.name}${c.fields.length > 0 ? ` (${c.fields.join(", ")})` : ""}: ${c.message}`,
      )
      .join("; ");
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Secret rotation stopped because of field-manager conflicts in namespace "${target.namespace}": ${deps.redactor.redact(detail)}. Nothing was changed.`,
      { hint: "Resolve the conflicting edits in the namespace and run `opscrew rotate` again." },
    );
  }

  if (options.approveHash !== undefined && options.approveHash.toLowerCase() !== planResult.hash) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `--approve ${options.approveHash} does not match the current Kubernetes rotation plan hash ${planResult.hash}. Nothing was changed.`,
      { hint: `Review the current rotation plan and approve ${planResult.hash}.` },
    );
  }

  await saveK8sPlan(deps.paths, planResult.plan, planResult.hash);
  const details = deps.redactor.redact(
    [
      describeK8sPlan(planResult, plan),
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
      hint: `To apply this rotation without prompts, run: opscrew rotate app --approve ${planResult.hash}`,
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
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });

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
