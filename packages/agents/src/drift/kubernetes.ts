import { join } from "node:path";
import {
  detectGitOps,
  type K8sResource,
  OPSCREW_SECRET_HASH_ANNOTATION,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { readTextIfExists } from "@opscrew/core";
import {
  injectSecretHashAnnotation,
  kubernetesTarget,
  renderKubernetesManifests,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { renderKubernetesBootstrapFile } from "../design/kubernetes";
import {
  releaseRunIdFromImage,
  resolveK8sClient,
  resolveKubernetesImage,
  resolveKubernetesRepoCoords,
} from "../provision/kubernetes-client";
import type { DriftOptions, DriftReport, KubernetesDrift } from "./types";

/**
 * Extracts `opscrew.dev/secret-hash` from a live Deployment's pod template so read-only drift
 * does not falsely flag a missing secret-hash annotation (since drift never reads plaintext
 * `Secret.data` or computes live secret hashes).
 */
function liveSecretHashOf(live: K8sResource | undefined): string | undefined {
  if (live === undefined) return undefined;
  const spec = live.spec as Record<string, unknown> | undefined;
  const template = spec?.template as Record<string, unknown> | undefined;
  const meta = template?.metadata as Record<string, unknown> | undefined;
  const annotations = meta?.annotations as Record<string, string> | undefined;
  return annotations?.[OPSCREW_SECRET_HASH_ANNOTATION];
}

/**
 * Read-only SSA `dryRun=All` drift check for Kubernetes targets (`FR-11109`, ADR 0046):
 * - Detects newly added Argo CD / Flux markers in the namespace without mutating anything.
 * - Uses `planK8s` SSA `dryRun=All` (`force=false`) which automatically preserves `opscrew-ci`-
 *   owned `containers[].image` digest updates (never triggering false drift conflicts!).
 * - Ignores `spec.replicas` on HPA-managed Deployments.
 * - Ignores plaintext `Secret.data` (never reads or diffs secret values).
 * - Reports manifest diffs, unexpected field-manager conflicts, orphaned OpsCrew-labeled
 *   resources, GitOps markers, and repository YAML file diffs.
 */
export async function kubernetesDrift(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: DriftOptions = {},
): Promise<DriftReport> {
  const target = kubernetesTarget(plan);
  const k8sServices = options.services?.kubernetes;
  const checkedAt = deps.clock.now().toISOString();

  deps.reporter.step(`Checking Kubernetes drift in namespace "${target.namespace}" (read-only)`);
  const { client } = await resolveK8sClient(deps, plan, k8sServices);

  // 1. Compare committed YAML files under opscrew/k8s/ against freshly rendered files.
  const resolvedImage = await resolveKubernetesImage(deps, plan, {
    ...(k8sServices !== undefined && { services: k8sServices }),
    allowLiveFallback: true,
    client,
  });
  const repoCoords = await resolveKubernetesRepoCoords(deps, plan, k8sServices, resolvedImage);
  const bundle = renderKubernetesManifests(
    plan,
    { github: repoCoords },
    {
      image: resolvedImage,
      releaseRunId: releaseRunIdFromImage(resolvedImage),
    },
  );
  const expectedFiles = [...bundle.files, renderKubernetesBootstrapFile(plan)];
  const changedFiles: string[] = [];
  const createdFiles: string[] = [];
  for (const file of expectedFiles) {
    const onDisk = await readTextIfExists(join(deps.paths.root, file.path));
    if (onDisk === undefined) {
      createdFiles.push(file.path);
    } else if (onDisk.replace(/\r\n/g, "\n") !== file.content.replace(/\r\n/g, "\n")) {
      changedFiles.push(file.path);
    }
  }
  changedFiles.sort();
  createdFiles.sort();

  // 2. Check for newly added Argo CD / Flux markers in the namespace (read-only).
  const gitOps = await detectGitOps(client, target.namespace);
  if (gitOps.detected) {
    const k8sDrift: KubernetesDrift = {
      namespace: target.namespace,
      clusterServer: client.clusterServer,
      diffs: [],
      conflicts: [],
      orphans: [],
      preservedCiImages: [],
      gitOpsConflicts: gitOps.conflicts.map((c) => ({
        controller: c.controller,
        resource: c.resource,
        markers: [c.marker],
      })),
      warnings: [],
    };
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "check Kubernetes drift (read-only)",
      target: "kubernetes",
      decision: "allow",
      detail: `namespace=${target.namespace} gitops=${gitOps.conflicts.length}`,
    });
    return {
      drift: [],
      pending: [],
      files: { changed: changedFiles, created: createdFiles },
      foreignDnsRecords: [],
      kubernetes: k8sDrift,
      clean: false,
      checkedAt,
      provider: "kubernetes",
      notes: [
        `GitOps controller markers detected in namespace "${target.namespace}": OpsCrew will refuse mutations until GitOps ownership is resolved.`,
      ],
    };
  }

  // 3. Preserve live `opscrew.dev/secret-hash` annotation on Deployments so read-only drift does
  //    not falsely report secret-hash removal while ignoring plaintext Secret.data.
  const webDepManifest = bundle.manifests.find(
    (m) => m.apiVersion === "apps/v1" && m.kind === "Deployment",
  );
  let manifestsForDrift = bundle.manifests;
  if (webDepManifest !== undefined) {
    const liveWeb = await client.getResource(target.namespace, {
      apiVersion: "apps/v1",
      kind: "Deployment",
      name: webDepManifest.metadata.name,
    });
    const liveHash = liveSecretHashOf(liveWeb);
    if (liveHash !== undefined) {
      manifestsForDrift = injectSecretHashAnnotation(bundle.manifests, liveHash);
    }
  }

  // 4. Run SSA dryRun=All (`force=false`) via planK8s with `secrets: []` (ignoring Secret.data).
  const planResult = await planK8s(client, {
    action: "apply",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: manifestsForDrift as unknown as readonly K8sResource[],
    secrets: [],
    hpaEnabled: target.hpa !== undefined,
  });

  const managedSecretNames = new Set(bundle.secretNames);
  const hpaEnabled = target.hpa !== undefined;

  // Filter out:
  // - unchanged resources
  // - managed Secrets (ignored in drift because drift never diffs plaintext Secret.data)
  // - `spec.replicas` diffs on HPA-managed Deployments
  const diffs: KubernetesDrift["diffs"] = [];
  const orphans: KubernetesDrift["orphans"] = [];

  for (const diff of planResult.diffs) {
    if (diff.change === "delete") {
      if (diff.ref.kind === "Secret" && managedSecretNames.has(diff.ref.name)) {
        continue;
      }
      orphans.push({ kind: diff.ref.kind, name: diff.ref.name });
      continue;
    }
    if (diff.change === "unchanged") continue;

    let paths = [...diff.changedPaths];
    if (hpaEnabled && diff.ref.kind === "Deployment") {
      paths = paths.filter((p) => p !== "spec.replicas");
      if (diff.change === "update" && paths.length === 0) continue;
    }

    diffs.push({
      kind: diff.ref.kind,
      name: diff.ref.name,
      change: diff.change,
      changedPaths: paths,
    });
  }

  const conflicts = planResult.conflicts.map((c) => ({
    kind: c.ref.kind,
    name: c.ref.name,
    fields: [...c.fields],
    message: deps.redactor.redact(c.message),
  }));

  const preservedCiImages = planResult.preservedCiImages.map((item) => ({
    kind: item.ref.kind,
    name: item.ref.name,
    containerName: item.containerName,
    ...(item.liveImage !== undefined && { liveImage: item.liveImage }),
  }));

  const k8sDrift: KubernetesDrift = {
    namespace: target.namespace,
    clusterServer: client.clusterServer,
    diffs,
    conflicts,
    orphans,
    preservedCiImages,
    gitOpsConflicts: [],
    warnings: planResult.warnings.map((w) => deps.redactor.redact(w)),
  };

  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "check Kubernetes drift (read-only)",
    target: "kubernetes",
    decision: "allow",
    detail: `namespace=${target.namespace} diffs=${diffs.length} conflicts=${conflicts.length} orphans=${orphans.length}`,
  });

  const clean =
    diffs.length === 0 &&
    conflicts.length === 0 &&
    orphans.length === 0 &&
    changedFiles.length === 0 &&
    createdFiles.length === 0;

  return {
    drift: [],
    pending: [],
    files: { changed: changedFiles, created: createdFiles },
    foreignDnsRecords: [],
    kubernetes: k8sDrift,
    clean,
    checkedAt,
    provider: "kubernetes",
    ...(k8sDrift.warnings.length > 0 && { notes: k8sDrift.warnings }),
  };
}
