import { join } from "node:path";
import { detectGitOps, type K8sResource, planK8s } from "@opscrew/connector-kubernetes";
import { readTextIfExists } from "@opscrew/core";
import { injectSecretHashAnnotation, kubernetesTarget } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  databaseImageChanges,
  keptDatabaseImageText,
  keptText,
  resolveK8sClient,
} from "../provision/kubernetes-client";
import {
  dockerfileUid,
  liveSecretHash,
  renderAppManifests,
} from "../provision/kubernetes-manifests";
import type { DriftOptions, DriftReport, KubernetesDrift } from "./types";

/**
 * Read-only SSA `dryRun=All` drift check for Kubernetes targets (`FR-11109`, ADR 0046):
 * - Detects newly added Argo CD / Flux markers in the namespace without mutating anything.
 * - Uses `planK8s` SSA `dryRun=All` (`force=false`) which automatically preserves `opscrew-ci`-
 *   owned `containers[].image` digest updates (never triggering false drift conflicts!).
 * - Ignores `spec.replicas` on HPA-managed Deployments.
 * - Ignores plaintext `Secret.data` (never reads or diffs secret values).
 * - Names a kept volume of a database the plan dropped, and its Secret, which is no difference.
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
  //    A committed file that differs only in the app's image is as it should be: the deploy workflow
  //    puts each new image into the cluster, never into Git.
  const user = await dockerfileUid(deps, plan).then(
    () => "dockerfile" as const,
    () => "running" as const,
  );
  const { bundle, files, live, awaitingFirstImage, imageWarnings } = await renderAppManifests(
    deps,
    plan,
    {
      client,
      services: k8sServices,
      user,
    },
  );
  const changedFiles: string[] = [];
  const createdFiles: string[] = [];
  for (const file of files) {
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
  const liveHash = liveSecretHash(live);
  const manifestsForDrift =
    liveHash === undefined
      ? bundle.manifests
      : injectSecretHashAnnotation(bundle.manifests, liveHash);

  // 4. Run SSA dryRun=All (`force=false`) via planK8s with `secrets: []` (ignoring Secret.data).
  const planResult = await planK8s(client, {
    action: "apply",
    app: plan.app.name,
    environment: deps.paths.environment,
    namespace: target.namespace,
    manifests: manifestsForDrift as unknown as readonly K8sResource[],
    secrets: [],
    hpaEnabled: target.hpa !== undefined,
    notOwn: "report",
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

  const images = databaseImageChanges(planResult.diffs, plan);
  const notes = [
    ...k8sDrift.warnings,
    ...images.moved.map(
      ({ title, service, from, to }) =>
        `${title} ${service} runs ${from === to ? "an older build of " : ""}${from}; this release of OpsCrew has ${to}. \`opscrew provision\` moves it, and it restarts once.`,
    ),
    ...images.kept.map((kept) => keptDatabaseImageText(kept, plan)),
    ...imageWarnings,
    // Nothing to put right: provision keeps it on purpose.
    ...(planResult.kept.length > 0
      ? [
          `The plan has no place for what is left of a database in namespace "${target.namespace}", and it stays: ${keptText(planResult.kept)} Put the database back in the plan to use them again; \`opscrew destroy --delete-data\` deletes them with the app.`,
        ]
      : []),
    ...(awaitingFirstImage && live !== undefined
      ? [
          "The app's pods still wait for its first image: merge OpsCrew's pull request, and the deploy workflow builds it.",
        ]
      : []),
  ];
  return {
    drift: [],
    pending: [],
    files: { changed: changedFiles, created: createdFiles },
    foreignDnsRecords: [],
    kubernetes: k8sDrift,
    clean,
    checkedAt,
    provider: "kubernetes",
    ...(notes.length > 0 && { notes }),
  };
}
