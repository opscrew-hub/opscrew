import {
  applyK8s,
  type K8sResource,
  OPSCREW_SECRET_HASH_ANNOTATION,
  observeNamespaceStatus,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  assertPinnedImageDigest,
  injectSecretHashAnnotation,
  kubernetesTarget,
  PINNED_IMAGE_DIGEST_RE,
  renderKubernetesManifests,
} from "@opscrew/iac-templates";
import {
  describeK8sPlan,
  readKubernetesRecord,
  resolveK8sClient,
  resolveKubernetesRepoCoords,
  saveK8sPlan,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import { PlanRefusedError } from "../shared/approvals";
import type { RollbackResult } from "./index";
import type { RollbackRun } from "./run";
import type { VersionView } from "./types";

/** Mandatory plain-English warning shown on every Kubernetes rollback (FR-11109, T11111). */
export const KUBERNETES_DB_MIGRATION_WARNING =
  "External database migrations are not undone by rolling back Kubernetes workloads: verify backward compatibility with your current schema or restore your external database separately.";

function liveSecretHashOf(live: K8sResource | undefined): string | undefined {
  if (live === undefined) return undefined;
  const spec = live.spec as Record<string, unknown> | undefined;
  const template = spec?.template as Record<string, unknown> | undefined;
  const meta = template?.metadata as Record<string, unknown> | undefined;
  const annotations = meta?.annotations as Record<string, string> | undefined;
  return annotations?.[OPSCREW_SECRET_HASH_ANNOTATION];
}

/** Resolves `--to <digest|repo@digest>` against recorded/live images, or picks the previous digest. */
function resolveTargetDigest(
  requested: string | undefined,
  runningImage: string | undefined,
  previousDigests: readonly string[],
): string {
  if (requested === undefined || requested.trim() === "") {
    const prev = previousDigests[0];
    if (prev === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "No previous Kubernetes image digest is recorded for this environment, so OpsCrew does not know which version to roll back to. Nothing was changed.",
        {
          hint: "Pass an explicit pinned digest with `opscrew rollback --to <repo>@sha256:<64-hex>`.",
        },
      );
    }
    return assertPinnedImageDigest(prev);
  }

  const trimmed = requested.trim();
  if (PINNED_IMAGE_DIGEST_RE.test(trimmed)) return trimmed;

  // Match a `sha256:<hex>` (or prefix) against recorded digests or attach to running image's repo.
  const digestPart = trimmed.startsWith("sha256:") ? trimmed : `sha256:${trimmed}`;
  const matched = previousDigests.find((img) => img.includes(`@${digestPart}`));
  if (matched !== undefined) return assertPinnedImageDigest(matched);

  if (runningImage?.includes("@sha256:")) {
    const repo = runningImage.slice(0, runningImage.indexOf("@sha256:"));
    return assertPinnedImageDigest(`${repo}@${digestPart}`);
  }

  throw new OpsCrewError(
    "INVALID_INPUT",
    `"${trimmed}" is not a full pinned image digest (<repo>@sha256:<64-hex>) and did not match any recorded previous digest.`,
    {
      hint: "Run `opscrew rollback --list` to see recorded digests, or pass `--to <repo>@sha256:<64-hex>`.",
    },
  );
}

/**
 * `opscrew rollback` for Kubernetes targets (`FR-11109`, ADR 0046, T11111):
 * - Builds a `K8sPlan` (`action: "rollback"`) pinned to the chosen previous image digest (never
 *   `kubectl rollout undo` and never running the release `Job`).
 * - Uses minimal image-only `force=true` reclaim patches (`imageReclaimPatches[]`) under
 *   hash-bound `k8s-apply` approval so `fieldManager=opscrew` cleanly reclaims `containers[].image`
 *   from `opscrew-ci` without overriding non-image fields owned by other managers.
 * - Warns plainly that external database migrations are not undone.
 */
export async function rollbackKubernetes(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, services, plan, command } = run;
  const target = kubernetesTarget(plan);
  const k8sServices = services.kubernetes;
  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);

  // Read live Deployment image if present in the cluster.
  const snapshot = await observeNamespaceStatus(client, target.namespace, {
    app: plan.app.name,
    environment: deps.paths.environment,
  }).catch(() => undefined);
  const liveWeb =
    snapshot?.deployments.find((d) => d.component === "web") ?? snapshot?.deployments[0];
  const runningImage = liveWeb?.containerImages.web ?? record?.lastDeployedDigest;
  const previousDigests = record?.previousDigests ?? [];

  if (options.list === true) {
    const versions: VersionView[] = [];
    if (runningImage !== undefined) {
      versions.push({ digest: runningImage, marks: ["running"] });
    }
    previousDigests.forEach((digest, idx) => {
      if (digest !== runningImage) {
        versions.push({ digest, ...(idx === 0 ? { marks: ["previous"] } : {}) });
      }
    });
    return { kind: "list", versions, leftOut: [] };
  }

  const targetImage = resolveTargetDigest(options.to, runningImage, previousDigests);
  const repoCoords = await resolveKubernetesRepoCoords(deps, plan, k8sServices, targetImage);
  const bundle = renderKubernetesManifests(plan, { github: repoCoords }, { image: targetImage });

  // Preserve the live `opscrew.dev/secret-hash` annotation so rollback changes only the image.
  const webDepManifest = bundle.manifests.find(
    (m) => m.apiVersion === "apps/v1" && m.kind === "Deployment",
  );
  let manifests = bundle.manifests;
  if (webDepManifest !== undefined) {
    const liveDep = await client.getResource(target.namespace, {
      apiVersion: "apps/v1",
      kind: "Deployment",
      name: webDepManifest.metadata.name,
    });
    const liveSecretHash = liveSecretHashOf(liveDep);
    if (liveSecretHash !== undefined) {
      manifests = injectSecretHashAnnotation(bundle.manifests, liveSecretHash);
    }
  }

  deps.reporter.step(
    `Planning Kubernetes rollback of ${plan.app.name} in namespace "${target.namespace}"`,
  );
  const planResult = await planK8s(client, {
    action: "rollback",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: manifests as unknown as readonly K8sResource[],
    secrets: [],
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
      `Rollback stopped because non-image fields have field-manager conflicts in namespace "${target.namespace}": ${deps.redactor.redact(detail)}. Nothing was changed.`,
      {
        hint: "OpsCrew rollback only reclaims containers[].image and never silently overrides other managers' fields. Resolve the conflict and retry.",
      },
    );
  }

  if (options.approveHash !== undefined && options.approveHash.toLowerCase() !== planResult.hash) {
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `--approve ${options.approveHash} does not match the current Kubernetes rollback plan hash ${planResult.hash}. Nothing was changed.`,
      { hint: `Review the current rollback plan and approve ${planResult.hash}.` },
    );
  }

  await saveK8sPlan(deps.paths, planResult.plan, planResult.hash);
  deps.reporter.warn(KUBERNETES_DB_MIGRATION_WARNING);

  const details = deps.redactor.redact(
    [
      describeK8sPlan(planResult, plan),
      `Target image: ${targetImage}`,
      ...(runningImage !== undefined ? [`Current image: ${runningImage}`] : []),
      `Warning: ${KUBERNETES_DB_MIGRATION_WARNING}`,
    ].join("\n"),
  );

  const approval = await deps.approvals.request({
    kind: "k8s-apply",
    title: `Roll back ${plan.app.name} in namespace "${target.namespace}"`,
    details,
    planHash: planResult.hash,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "Kubernetes rollback plan",
      ...(approval.reason !== undefined && { reason: approval.reason }),
      unchanged: `Nothing in namespace "${target.namespace}" was changed.`,
      hint: `To apply this rollback without prompts, run: ${command} --to ${targetImage} --approve ${planResult.hash}`,
    });
  }
  await deps.approvals.assertApprovedK8sPlan(planResult.hash);

  deps.reporter.step(`Applying Kubernetes rollback to namespace "${target.namespace}"`);
  await applyK8s(client, planResult.plan, {
    approvedHash: planResult.hash,
    ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
  });

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "rollback Kubernetes workloads",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} hash=${planResult.hash.slice(0, 12)}`,
  });

  const nextPrevious = [
    ...(runningImage !== undefined && runningImage !== targetImage ? [runningImage] : []),
    ...previousDigests,
  ]
    .filter((d, idx, arr) => d !== targetImage && arr.indexOf(d) === idx)
    .slice(0, 10);

  await writeKubernetesRecord(deps.paths, {
    clusterServer: client.clusterServer,
    clusterCaSha256: client.clusterCaSha256,
    namespace: target.namespace,
    ...(contextName !== undefined
      ? { contextName }
      : record?.contextName !== undefined
        ? { contextName: record.contextName }
        : {}),
    lastDeployedDigest: targetImage,
    ...(nextPrevious.length > 0 && { previousDigests: nextPrevious }),
    lastPlanHash: planResult.hash,
    updatedAt: deps.clock.now().toISOString(),
  });

  deps.reporter.success(
    `Rolled back ${plan.app.name} in namespace "${target.namespace}" to ${targetImage}.`,
  );

  return {
    kind: "rolled-back",
    status: "deployed",
    target: { digest: targetImage },
    ...(runningImage !== undefined ? { from: { digest: runningImage } } : {}),
    paused: false,
    how: "image",
    database: { choice: "keep" },
  };
}
