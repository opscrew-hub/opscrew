import {
  applyK8s,
  assertNotHeld,
  type K8sClient,
  type K8sResource,
  observeNamespaceStatus,
  planK8s,
} from "@opscrew/connector-kubernetes";
import { errorMessage, listText, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import {
  assertPinnedImageDigest,
  injectSecretHashAnnotation,
  isPlaceholderImageDigest,
  kubernetesTarget,
  PINNED_IMAGE_DIGEST_RE,
} from "@opscrew/iac-templates";
import { type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import { appImageOf } from "../promote/image";
import { followsRuns } from "../promote/platforms";
import {
  deployedImage,
  describeK8sPlan,
  liveAppDeployment,
  readKubernetesRecord,
  resolveK8sClient,
  saveK8sPlan,
  writeKubernetesRecord,
} from "../provision/kubernetes-client";
import {
  liveDatabase,
  liveSecretHash,
  renderAppManifests,
} from "../provision/kubernetes-manifests";
import { assertNoLeftRotation } from "../rotate/kubernetes-left";
import { readPendingRotation, rotationBegan, unfinishedRotation } from "../rotate/values-pending";
import { PlanRefusedError } from "../shared/approvals";
import { deployPauseOf } from "../shared/deploy-pause";
import { codeOf } from "../shared/errors";
import type { RollbackResult } from "./index";
import { type RollbackRepository, type RollbackRun, rollbackRepository } from "./run";
import {
  type PinnedVersion,
  pausedText,
  pausedWhile,
  requireNoDeployRunning,
  requireNoOtherPause,
  UNKNOWN_COMMIT,
} from "./server";
import type { VersionView } from "./types";
import { describeImage } from "./versions";

/** What every rollback in a cluster warns of (FR-11109, T11111): the data stays as it is. */
export const KUBERNETES_DB_MIGRATION_WARNING =
  "External database migrations are not undone by rolling back Kubernetes workloads: verify backward compatibility with your current schema or restore your external database separately.";

/** {@link KUBERNETES_DB_MIGRATION_WARNING}, or the same of the databases in the namespace. */
export function databaseWarning(plan: DeployPlan): string {
  const names = kubernetesDatabases(plan).map(({ name }) => name);
  if (names.length === 0) return KUBERNETES_DB_MIGRATION_WARNING;
  const one = names.length === 1;
  const external = plan.externalServices.length === 0 ? "" : ` ${KUBERNETES_DB_MIGRATION_WARNING}`;
  return `A rollback changes only the app's version. The ${one ? "database" : "databases"} ${listText(names)} in the namespace ${one ? "stays" : "stay"} as ${one ? "it is" : "they are"}, with what the newer version's release command changed there: check that the older version works with it. \`opscrew snapshot list\` shows the copies from before.${external}`;
}

/** What the pause of a rollback to `image` names: its digest, and its commit when GHCR says it. */
async function pinnedVersion(
  run: RollbackRun,
  github: RollbackRepository,
  image: string,
): Promise<PinnedVersion> {
  const digest = image.slice(image.indexOf("@") + 1);
  const app = appImageOf(run.deps, run.plan, github);
  // Only a name in the pause: an image GHCR doesn't describe is rolled back to all the same.
  const built = await describeImage(run.deps, app, digest).catch(() => undefined);
  return { image: digest, commit: built?.commit ?? UNKNOWN_COMMIT };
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
 * `plan` with only the databases that are in the cluster: the app's pods wait for each one before
 * they start, and one the plan just got has never been there.
 */
async function withLiveDatabases(plan: DeployPlan, client: K8sClient): Promise<DeployPlan> {
  const gone = new Set<string>();
  for (const service of kubernetesDatabases(plan)) {
    if ((await liveDatabase(client, plan, service)) === undefined) gone.add(service.name);
  }
  return { ...plan, services: plan.services.filter(({ name }) => !gone.has(name)) };
}

/**
 * `opscrew rollback` for Kubernetes targets (`FR-11109`, ADR 0046, T11111):
 * - Builds a `K8sPlan` (`action: "rollback"`) pinned to the chosen previous image digest (never
 *   `kubectl rollout undo` and never running the release `Job`).
 * - Takes `containers[].image` back from `opscrew-ci` under a hash-bound `k8s-apply` approval, once
 *   a check found no other field that another manager owns.
 * - Pauses the environment's deploys on GitHub until `--resume`, as on every other target: the next
 *   push would undo the rollback. OpsCrew can't pause GitLab's, and says so.
 * - Warns plainly that what a release changed in a database, in the namespace or not, stays.
 */
export async function rollbackKubernetes(run: RollbackRun): Promise<RollbackResult> {
  const { deps, options, services, plan, command } = run;
  const target = kubernetesTarget(plan);
  const k8sServices = services.kubernetes;
  const github = followsRuns(plan) ? await rollbackRepository(deps, services) : undefined;
  const record = await readKubernetesRecord(deps.paths).catch(() => undefined);
  const { client, contextName } = await resolveK8sClient(deps, plan, k8sServices);

  // Read live Deployment image if present in the cluster.
  const snapshot = await observeNamespaceStatus(client, target.namespace, {
    app: plan.app.name,
    environment: deps.paths.environment,
  }).catch(() => undefined);
  const liveWeb =
    snapshot?.deployments.find((d) => d.component === "web") ?? snapshot?.deployments[0];
  const liveImage = liveWeb?.containerImages.web;
  if (liveImage !== undefined && isPlaceholderImageDigest(liveImage)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${plan.app.name} has never been deployed to namespace "${target.namespace}": its pods still wait for the first image. There is nothing to roll back to.`,
      { hint: "Merge OpsCrew's pull request: the deploy workflow then builds the first image." },
    );
  }
  const runningImage = liveImage ?? record?.lastDeployedDigest;
  // CI's deploys aren't in this computer's record: the image it knows as the last one counts as
  // an earlier one once the cluster runs another.
  const previousDigests = [
    ...(record?.lastDeployedDigest === undefined ? [] : [record.lastDeployedDigest]),
    ...(record?.previousDigests ?? []),
  ].filter(
    (digest, index, all) =>
      digest !== runningImage && !isPlaceholderImageDigest(digest) && all.indexOf(digest) === index,
  );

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
    const paused = github === undefined ? undefined : await deployPauseOf(github, plan);
    return { kind: "list", versions, ...(paused !== undefined && { paused }), leftOut: [] };
  }
  const { environment } = deps.paths;
  await assertNotHeld(client, target.namespace, { app: plan.app.name, environment });
  const replaced =
    "and the version's new pods might start with passwords the database doesn't take. Nothing was changed.";
  const rotation = await readPendingRotation(deps);
  if (rotation !== undefined && rotationBegan(rotation)) {
    throw unfinishedRotation(rotation, environment, run.flags, replaced);
  }
  await assertNoLeftRotation(client, plan, environment, run.flags, replaced);
  if (github !== undefined) {
    await requireNoOtherPause(run, github);
    await requireNoDeployRunning(run, github);
  }

  const targetImage = resolveTargetDigest(options.to, runningImage, previousDigests);
  // The user the pods run as and the secrets' hash stay: rollback changes only the image.
  // A database and its copies aren't the app's version: what the plan changed there waits for
  // `provision`, whose approval says what it means for the data.
  const { bundle, live } = await renderAppManifests(deps, await withLiveDatabases(plan, client), {
    client,
    services: k8sServices,
    image: targetImage,
    user: "running",
    appOnly: true,
  });
  const own = bundle.manifests;
  const secretHash = liveSecretHash(live);
  const manifests = secretHash === undefined ? own : injectSecretHashAnnotation(own, secretHash);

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
  const warning = databaseWarning(plan);
  deps.reporter.warn(warning);

  const afterwards =
    github === undefined
      ? `OpsCrew can't pause deploys on ${gitPlatformByCicdProvider(plan.cicd.provider).displayName}: the next push to ${plan.cicd.branch} deploys that commit over this version. Revert the change or push the fix first.`
      : `Afterwards ${run.environment}'s deploys pause until \`${command} --resume\`, so that a push doesn't undo the rollback.`;
  const details = deps.redactor.redact(
    [
      describeK8sPlan(planResult, plan),
      `Target image: ${targetImage}`,
      ...(runningImage !== undefined ? [`Current image: ${runningImage}`] : []),
      afterwards,
      `Warning: ${warning}`,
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

  const again = `\`opscrew status${run.flags}\` shows the app's pods. To finish the rollback, run \`${command} --to ${targetImage}\` again.`;
  let changed = false;
  const apply = async () => {
    deps.reporter.step(`Applying Kubernetes rollback to namespace "${target.namespace}"`);
    try {
      await applyK8s(client, planResult.plan, {
        approvedHash: planResult.hash,
        ...(k8sServices?.wait !== undefined && { wait: k8sServices.wait }),
        onFirstChange: () => {
          changed = true;
        },
      });
    } catch (error) {
      if (!changed) throw error;
      const image = await liveAppDeployment(client, plan).then(deployedImage, () => undefined);
      throw new OpsCrewError(
        codeOf(error),
        `${errorMessage(error).replace(/\.?$/, ".")} The rollback had begun: ${
          image === undefined
            ? "OpsCrew couldn't read which image the app's Deployment has now."
            : `the app's Deployment now has the image ${image}.`
        }`,
        { hint: again, cause: error },
      );
    }
  };
  if (github === undefined) await apply();
  else {
    await pausedWhile(
      run,
      github,
      await pinnedVersion(run, github, targetImage),
      async (beforeChange) => {
        await beforeChange();
        await apply();
      },
      { mayRun: () => changed, hint: again },
    );
  }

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
    ...(record?.ingressAddress !== undefined && { ingressAddress: record.ingressAddress }),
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
  if (github === undefined) deps.reporter.warn(afterwards);
  else deps.reporter.info(pausedText(run));

  return {
    kind: "rolled-back",
    status: "deployed",
    target: { digest: targetImage },
    ...(runningImage !== undefined ? { from: { digest: runningImage } } : {}),
    paused: github !== undefined,
    how: "image",
    database: { choice: "keep" },
  };
}
