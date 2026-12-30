import {
  canonicalJson,
  listText,
  OpsCrewError,
  type ProjectPaths,
  sha256Hex,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import {
  type DeployPlan,
  environmentsOf,
  ghcrImageFor,
  isServerlessProvider,
  readArtifact,
  resolveEnvironmentPaths,
  targetArch,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { environmentPaths, sharedPartsDiffer } from "../environments";
import { builderBranch, followsBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { requireNoClusterSource } from "../environments/cluster-promotion";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { isOwnSwarmPlan, requireOwnSwarmDeploys } from "../own/swarm";
import { hasDeployment, PlanRefusedError } from "../shared";
import { shellWord } from "../shared/apply-command";
import {
  auditFailedJob,
  auditFinishedRun,
  deployJobResult,
  endedLongAgo,
  followDeploy,
  NOT_RECORDED,
  neverTold,
  noDeployJob,
} from "../shared/deploy-run";
import { promotesNothing } from "../shared/git-platform";
import { refuseMailServer } from "../shared/mail-server";
import { refuseOnCloud } from "../shared/managed-cloud";
import { runningRelease } from "../shared/running-release";
import {
  auditCheckGateOverride,
  type CheckGateResult,
  checkGateDetails,
  enforceRequiredChecks,
} from "./checks";
import {
  type AppImage,
  appImageOf,
  type ChosenImage,
  checkPlatform,
  checkProvenance,
  chooseImage,
  chosenText,
  type ImageBuild,
  imageFactsOf,
  imageReference,
  releaseWords,
} from "./image";
import { requireOnGitHub } from "./platforms";
import {
  clearPendingPromotion,
  PENDING_PROMOTION_FILE,
  type PromotionRecord,
  promotionHash,
  readPendingPromotion,
  readPromotion,
  writePendingPromotion,
  writePromotion,
} from "./record";
import {
  type CheckedFor,
  githubRepository,
  NOTHING,
  NOTHING_CHANGED,
  requireApplied,
  requireNotPaused,
} from "./shared";
import { guardText, promoteSite, reviewedEnvironment } from "./site";
import type { PromoteOptions, PromoteResult, PromoteServices } from "./types";

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The target is ready for the image its source runs (FR-1539): it has every service of the
 * source's plan with the same settings, and every other shared part equal; services beyond the
 * source's are allowed.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming each difference and the commands that fix it.
 */
function requireReady(
  target: string,
  source: string,
  sourcePlan: DeployPlan,
  plan: DeployPlan,
): void {
  const differ = sharedPartsDiffer(sourcePlan, plan);
  if (differ.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${target} environment is not ready for the image ${source} runs: its plan differs from ${source}'s in what every environment shares: ${listText(differ)}. ${NOTHING}`,
    {
      hint: `Run \`opscrew design --env ${target}\`, then \`opscrew provision --env ${target}\`, then \`opscrew promote --to ${target}\` again.`,
    },
  );
}

/** The names of the plan's services, as a promotion records them. */
function serviceNames(plan: DeployPlan): string[] {
  return plan.services.map((service) => service.name);
}

/**
 * A rollback to the target's previous image: that image ran with the services its promotion
 * recorded, so the target's plan must still have each of them. Its promotion is the `previous` of
 * the target's record, or the record itself when another computer promoted the target since.
 * Returns false when this computer has no record of that image's promotion, so nothing could be
 * checked. The refusal names `what` the caller checks for (default a promotion) and its
 * `command`.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the services the plan no longer has.
 */
export function requireRollbackServices(
  run: { target: string; source: string; digest: string; command: string; what?: CheckedFor },
  plan: DeployPlan,
  record: PromotionRecord | undefined,
): boolean {
  const { target, source, command } = run;
  const before = [record?.previous, record].find((promotion) => promotion?.digest === run.digest);
  if (before === undefined) return false;
  const have = new Set(serviceNames(plan));
  const gone = before.services.filter((name) => !have.has(name));
  if (gone.length === 0) return true;
  const one = gone.length === 1;
  const services = `${one ? "service" : "services"} ${listText(gone)}, which ${target}'s plan no longer has, so rolling back would run that image without ${one ? "it" : "them"}`;
  if (run.what === "rollback") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${target}'s image ${run.digest.slice(0, 19)} ran with the ${services}. ${NOTHING_CHANGED}`,
      {
        hint: `Roll back to a version that ran without ${one ? "it" : "them"} (\`${command} --list\` shows the versions), or deploy a fix: once ${source} runs it, \`opscrew promote --to ${target}\` deploys it.`,
      },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${target}'s previous image ran with the ${services}. ${NOTHING}`,
    { hint: `Promote forward instead: once ${source} runs a fixed image, run \`${command}\`.` },
  );
}

/** A deploy run still waiting for its reviewer, with the command that records it afterwards. */
function stillWaiting(target: string, url: string, command: string): string {
  return `${target}'s deploy run still waits in GitHub for a required reviewer: ${url}. Once they approve it, the run deploys the image. ${NOT_RECORDED} Run \`${command}\` again once the run succeeded: it records the image without a new deploy.`;
}

/**
 * The target's pending promotion, whose run was left waiting for a reviewer: recorded once that
 * run succeeded (the result, with no new dispatch), reported again while it has not finished
 * (`waiting`), and cleared when it failed or was cancelled, or when GitHub never says how it ended
 * (`endedLongAgo`), so a new promotion goes ahead (`undefined`, as without one).
 */
async function checkPending(
  deps: PhaseDeps,
  paths: ProjectPaths,
  image: AppImage,
  plan: DeployPlan,
  run: {
    target: string;
    command: string;
    services: string[];
    sleep: PromoteServices["sleep"];
  },
): Promise<PromoteResult | undefined> {
  const pending = await readPendingPromotion(paths);
  if (pending === undefined) return undefined;
  const { target, command, services } = run;
  const { digest, source } = pending;
  deps.reporter.step(`Checking ${target}'s deploy run that waited for a reviewer`);
  const last = await image.github.getWorkflowRun(image.owner, image.repo, pending.runId);
  // Read before the pending file goes: when GitHub doesn't say, the next run asks again.
  const result =
    last.status === "completed" && last.conclusion === "success"
      ? await deployJobResult(
          { api: image.github, owner: image.owner, repo: image.repo },
          plan,
          { runId: last.id, attempt: last.attempt },
          run.sleep,
        )
      : undefined;
  const untold = last.conclusion === null || result?.job === "unfinished";
  const never = untold && endedLongAgo(deps, last);
  if (last.status !== "completed" || (untold && !never)) {
    deps.reporter.warn(
      last.status === "waiting"
        ? stillWaiting(target, last.htmlUrl, command)
        : `${target}'s deploy run ${last.htmlUrl} has not finished yet. ${NOT_RECORDED} Run \`${command}\` again once it succeeded: it records the image without a new deploy.`,
    );
    return { status: "waiting", digest, runUrl: last.htmlUrl };
  }
  await auditFinishedRun(deps, last);
  if (result?.job === "failed") await auditFailedJob(deps, last, result.conclusion);
  await clearPendingPromotion(paths, PENDING_PROMOTION_FILE);
  if (result?.job !== "deployed") {
    const waited = `${target}'s deploy run that waited for a reviewer`;
    // No later read finds what GitHub doesn't have, so this record goes too.
    const why = never
      ? neverTold(waited, last.htmlUrl)
      : result?.job === "missing"
        ? noDeployJob(plan, waited, last.htmlUrl)
        : `${waited} did not succeed (${result?.job === "failed" ? result.conclusion : last.conclusion}): ${last.htmlUrl}`;
    deps.reporter.warn(`${why}. OpsCrew forgot it and goes on with a new promotion.`);
    return undefined;
  }
  await writePromotion(paths, {
    digest,
    source,
    runUrl: last.htmlUrl,
    at: deps.clock.now().toISOString(),
    services,
  });
  deps.reporter.success(`${target} now runs ${imageReference(image, digest)} (${last.htmlUrl}).`);
  return { status: "deployed", digest, runUrl: last.htmlUrl };
}

/** What the approval shows: the image, its build, the target's plan and the hash. */
function promotionDetails(input: {
  target: string;
  source: string;
  plan: DeployPlan;
  planFile: string;
  targetPlanHash: string;
  image: AppImage;
  chosen: ChosenImage;
  build: ImageBuild;
  workflowFile: string;
  defaultBranch: string;
  hash: string;
  /** The target's GitHub environment, when it has required reviewers. */
  reviewed: string | undefined;
  /** A rollback this computer has no record of, so its image was not checked against the plan. */
  unchecked: boolean;
  /** Required check-run gate evaluation (empty when no checks were gated). */
  checkGate?: CheckGateResult;
}): string {
  const { target, source, plan, chosen, build } = input;
  const url = plan.deployment.url;
  return [
    `Image: ${imageReference(input.image, chosen.digest)}`,
    `  ${chosenText(chosen, source, target)}`,
    ...(input.unchecked
      ? [
          `  OpsCrew has no record on this computer of what that image ran with, so it cannot check it against ${target}'s plan: a component removed since that image ran is not brought back`,
        ]
      : []),
    `Built by: ${build.runUrl}, from ${build.branch} at ${build.commit}`,
    ...(input.checkGate !== undefined ? checkGateDetails(build.commit, input.checkGate) : []),
    `Target: ${target}${url !== undefined ? ` (${url})` : ""}, ${input.planFile} with plan hash ${input.targetPlanHash}; nothing is waiting for \`opscrew provision\``,
    `Deploy: ${input.workflowFile} on ${input.defaultBranch}, the one this plan generates, given the digest; nothing is rebuilt`,
    ...(plan.supplyChain.sign
      ? [
          "Signature: the workflow checks the image's cosign signature before anything is deployed (supplyChain.sign)",
        ]
      : []),
    `Promotion hash: ${input.hash}`,
    "",
    guardText(input.reviewed),
  ].join("\n");
}

/**
 * `opscrew promote --to <target>` (FR-1518–FR-1520): deploys to `target` the image its source
 * environment (`deploySource.source`) runs, or with `digest` the target's previous image for a
 * rollback, without rebuilding it.
 * 0. The target's deploys are not paused (by a rollback or a move's window).
 * 1. The image ({@link chooseImage}): the one the source runs, or the requested digest, which must
 *    be that image or the target's `opscrew-<target>-previous`. The source's `opscrew-<source>`
 *    label names what it runs, unless its server's crash-loop rollback went back from it: a source
 *    with that controller is asked over SSH (`runningRelease`).
 * 2. Its provenance: the SLSA v1 build run is a push, or a run started by hand (ADR 0023 D1), of
 *    this repository's own commits to the
 *    branch that builds the images the target is promoted with (`builderBranch`: the branch of the
 *    first environment along its sources that follows one, as its workflow's verify job checks), at
 *    the commit the image is tagged with (in the form of the environment that built it: `<commit>`
 *    for prod, `<commit>-<env>` for another). Its manifest, or one image of its index, is built for
 *    the target's CPU (`targetArch`).
 * 3. The target: provisioned; ready for the source's image (every service of the source's plan
 *    with the same settings, and every other shared part equal, FR-1539), or for a rollback still
 *    with every service its recorded previous promotion ran with (without that record, the approval
 *    says it was not checked); with nothing `opscrew provision` would apply (read-only drift); and
 *    the workflow on the default branch the one its plan generates (by git blob hash). Each
 *    promotion is recorded with the plan's services and the record it replaces.
 * 4. The `promote` approval, bound to {@link promotionHash} of both environments, the digest and
 *    the target plan's hash; never granted by `--yes`.
 * 5. The target's workflow, dispatched on the default branch with the digest and that commit tag
 *    (which its verify job checks again), and its run; the
 *    digest is recorded in the target's state once the run succeeded. With `supplyChain.sign`, the
 *    workflow's verify job checks the signature before its deploy job runs. A run that waits for
 *    a required reviewer of the target's GitHub environment is reported as waiting, with its link;
 *    one still waiting when the wait ends is the result `waiting`, recorded as the target's pending
 *    promotion, which the next `opscrew promote --to <target>` checks first ({@link checkPending}).
 * A site on a server-less target goes to `promoteSite` (a build's promotion on Cloudflare's
 * hosting, a rollback with `version` on either); `version` on a server, and `allowOldSecrets`
 * anywhere but a rollback on Cloudflare's hosting, are refused.
 * `deps` may be any environment's: the target's paths are resolved here.
 * @throws OpsCrewError `PHASE_PRECONDITION` for each refusal, `PLAN_NOT_APPROVED` when
 * `approveHash` names another promotion, `APPROVAL_REFUSED` when the user does not approve, and
 * `COMMAND_FAILED` when the deploy run does not succeed.
 */
export async function promote(deps: PhaseDeps, options: PromoteOptions): Promise<PromoteResult> {
  const services = options.services ?? {};
  const { target, digest: requested } = options;
  const command = `opscrew promote --to ${target}`;
  const provisionFirst = `Run \`opscrew provision --env ${target}\` first, then \`${command}\` again.`;

  // 0. The environments' plans (no network yet). A site on a server-less target has its own flow.
  const targetPaths = await resolveEnvironmentPaths(deps.paths.root, target, {
    env: { OPSCREW_HOME: deps.paths.homeDir },
    app: deps.paths.app,
  });
  const plan = await readArtifact("plan", targetPaths.files.plan);
  const targetFlags = await commandFlags(
    targetPaths.root,
    targetPaths.environment,
    targetPaths.app,
  );
  await requireNoUnmigratedRuntimeSwitch(
    { paths: targetPaths, runner: deps.runner },
    plan,
    command,
    { flags: targetFlags },
  );
  refuseMailServer(
    plan,
    "opscrew promote",
    "it runs mailcow's own images, not an image of the repository",
    "Update mailcow on its server as mailcow's guide says; `opscrew status` tells you when a newer release is out.",
  );
  refuseOnCloud(
    plan,
    "promote a release to an environment",
    `Merge or push to ${plan.cicd.branch}: the deploy workflow builds that commit and deploys it to ${target}.`,
  );
  if (plan.target.provider === "kubernetes") {
    const image = "<repository>@sha256:<digest>";
    // Set to be promoted, it follows no branch, and provision refuses it until it does.
    const promoted = plan.environment?.deploySource.from === "promote";
    const app = await appFlag(targetPaths.root, targetPaths.app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${target} runs in your Kubernetes cluster, whose deploy workflow doesn't promote another environment's image yet. ${NOTHING_CHANGED}`,
      {
        hint: promoted
          ? `Give ${target} a branch of its own first: \`opscrew env set ${target}${app} --from main --branch <branch>\`. Then run \`opscrew provision${targetFlags}\`, with \`--image ${image}\` for a version that is already built.`
          : `Merge or push to ${plan.cicd.branch}: the deploy workflow builds that commit and deploys it. To run an image that is already built, such as another environment's, use \`opscrew provision${targetFlags} --image ${image}\` before the workflow's first deploy to ${target}, and \`opscrew rollback${targetFlags} --to ${image}\` after it.`,
      },
    );
  }
  if (plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${target} is a preview environment: each pull request deploys its own preview there, so nothing is promoted to it. ${NOTHING_CHANGED}`,
      {
        hint: "Push to a pull request to update its preview; `opscrew preview list` shows them.",
      },
    );
  }
  // Off GitHub, before anything else; what deploys on each push gets its own refusal below.
  if (plan.environment?.deploySource.from === "promote") {
    requireOnGitHub(plan, requested === undefined ? "promotion" : "rollback");
  }
  if (
    options.allowOldSecrets !== undefined &&
    (options.version === undefined || plan.target.provider !== "cloudflare-workers")
  ) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--allow-old-secrets goes only with --version on a site on Cloudflare's hosting: it lets that rollback activate a Worker version older than a change to the secrets it names. ${NOTHING}`,
      { hint: `Leave --allow-old-secrets out, then run \`${command}\` again.` },
    );
  }
  if (isServerlessProvider(plan.target.provider)) {
    return promoteSite(deps, { options, plan, paths: targetPaths });
  }
  if (options.version !== undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--version names a version of a site on Cloudflare's hosting or GitHub Pages, and the ${target} environment runs on a server, which deploys images. ${NOTHING}`,
      {
        hint: followsBranch(plan)
          ? `${target} deploys each push to ${plan.cicd.branch}, so to go back to an earlier version, revert the change on ${plan.cicd.branch}, or re-run that version's deploy run in GitHub Actions: it builds that commit again.`
          : `To roll ${target} back to its previous image, run \`${command} --digest <digest>\` with that image's digest (labelled opscrew-${target}-previous).`,
      },
    );
  }
  if (requested !== undefined && !DIGEST.test(requested)) {
    throw new OpsCrewError("INVALID_INPUT", `"${requested}" is not an image digest.`, {
      hint: "Pass the digest as sha256: followed by 64 lower-case hexadecimal digits.",
    });
  }
  const deploySource = plan.environment?.deploySource;
  if (deploySource?.from !== "promote") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${target} environment is deployed from ${plan.cicd.branch} on each push, not by promotion, so there is nothing to promote to it. ${NOTHING}`,
      {
        hint:
          promotesNothing(plan.cicd.provider, target, "prod") !== undefined
            ? `Merge the version you want into ${plan.cicd.branch}: this repository's pipeline promotes no image.`
            : `To deploy ${target} only with releases another environment ran, run \`opscrew env set ${target} --from <environment>\`, then \`opscrew provision --env ${target}\`.`,
      },
    );
  }
  const { source } = deploySource;
  const sourcePaths = environmentPaths(deps.paths, source);
  const sourcePlan = await readArtifact("plan", sourcePaths.files.plan);
  const sourceFlags = await commandFlags(
    sourcePaths.root,
    sourcePaths.environment,
    sourcePaths.app,
  );
  await requireNoUnmigratedRuntimeSwitch(
    { paths: sourcePaths, runner: deps.runner },
    sourcePlan,
    command,
    { flags: sourceFlags },
  );
  refuseOnCloud(
    sourcePlan,
    `promote ${source}'s releases: ${source} runs`,
    `Deploy ${target} from its branch: \`opscrew env set ${target} --from main\`, then \`opscrew provision --env ${target}\`.`,
  );
  requireNoClusterSource(sourcePlan, target, source);
  requireOwnSwarmDeploys(plan);
  if (isOwnSwarmPlan(sourcePlan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${source} runs on your own Docker Swarm, and GitHub doesn't know which version that Swarm runs, so OpsCrew can't promote ${source}'s versions yet. ${NOTHING}`,
      {
        hint: `Deploy ${target} from its branch: \`opscrew env set ${target} --from main\`, then \`opscrew provision --env ${target}\`.`,
      },
    );
  }
  // The branch whose pushes build the images the target is promoted with, as its workflow's verify
  // job checks it (a promoted plan always has one: `builderBranch` stops otherwise).
  const branch = (await builderBranch(targetPaths, plan)) as string;
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${target} environment is not provisioned, so there is nowhere to deploy the image. ${NOTHING}`,
      { hint: provisionFirst },
    );
  }

  // 1. The image, and 2. where and for which CPU it was built.
  const github = await githubRepository(deps, services);
  const { defaultBranch } = github;
  const image = appImageOf(deps, plan, github);
  const followed = await checkPending(deps, targetPaths, image, plan, {
    target,
    command,
    services: serviceNames(plan),
    sleep: services.sleep,
  });
  if (followed !== undefined) return followed;
  await requireNotPaused({ ...deps, paths: targetPaths }, github, plan, target, command);
  deps.reporter.step(`Finding the image to deploy to ${target}`);
  const chosen = await chooseImage(image, {
    source,
    target,
    sourceDeployed: hasDeployment(sourcePlan),
    ...(requested !== undefined ? { requested } : {}),
    runs: (label) =>
      runningRelease(
        { ...deps, paths: environmentPaths(deps.paths, source) },
        sourcePlan,
        services.remote === undefined ? {} : { remote: services.remote },
        { label, repository: ghcrImageFor(`${github.owner}/${github.repo}`, plan.app.key) },
      ),
  });
  const { digest, release } = chosen;
  const unread =
    !chosen.rollback && (release?.state === "unread" || release?.state === "unrecorded");
  deps.reporter.step("Checking where the image was built (its build provenance)");
  const environments = await environmentsOf(deps.paths.root, deps.paths.app);
  // One read of GHCR's record of the image gives both its provenance and its CPUs.
  const facts = await imageFactsOf(image, digest);
  const build = await checkProvenance(image, digest, facts?.provenance, branch, environments);
  checkPlatform(image, digest, facts?.platforms, target, targetArch(plan.target));

  // 3. The target: ready for the source's image (for a rollback, still with the services its
  // previous image ran with), required check-run gate (forward promotions only), nothing pending,
  // and the workflow on the default branch the one it generates.
  let unchecked = false;
  let checkGate: CheckGateResult = { required: [], passed: [], overridden: [] };
  if (chosen.rollback) {
    const record = await readPromotion(targetPaths);
    unchecked = !requireRollbackServices({ target, source, digest, command }, plan, record);
  } else {
    requireReady(target, source, sourcePlan, plan);
    checkGate = await enforceRequiredChecks(deps, github, {
      target,
      commit: build.commit,
      plan,
      command,
      ...(options.requireChecks === undefined ? {} : { requireChecks: options.requireChecks }),
      ...(options.overrideCheck === undefined ? {} : { overrideCheck: options.overrideCheck }),
    });
  }
  const workflowFile = await requireApplied(deps, {
    target,
    plan,
    paths: targetPaths,
    github,
    services,
    command,
    branch: defaultBranch,
  });

  // 4. The approval, bound to the promotion's hash. It says whether GitHub also asks a reviewer.
  const targetPlanHash = sha256Hex(canonicalJson(plan));
  const overriddenChecks = checkGate.overridden.map((entry) => entry.name);
  const hash = promotionHash({
    target,
    source,
    digest,
    targetPlanHash,
    ...(release === undefined
      ? {}
      : { sourceRelease: { state: release.state, crashed: "crashed" in release } }),
    ...(overriddenChecks.length > 0 ? { overriddenChecks } : {}),
  });
  const details = promotionDetails({
    target,
    source,
    plan,
    planFile: toPosixRelative(deps.paths.root, targetPaths.files.plan),
    targetPlanHash,
    image,
    chosen,
    build,
    workflowFile,
    defaultBranch,
    hash,
    reviewed: await reviewedEnvironment(plan, github),
    unchecked,
    checkGate,
  });
  deps.reporter.info(details);
  const checkFlags = [
    ...(options.requireChecks ?? []).map((name) => ` --require-check ${shellWord(name.trim())}`),
    ...(overriddenChecks.length > 0 ? [" --override-check"] : []),
  ].join("");
  const later = `${command} --digest ${digest}${checkFlags} --approve ${hash}`;
  if (options.approveHash !== undefined && options.approveHash.toLowerCase() !== hash) {
    const now = releaseWords(chosen, source);
    throw new OpsCrewError(
      "PLAN_NOT_APPROVED",
      `The promotion you approved (${options.approveHash}) is not this one: the image, an environment or ${target}'s plan changed since you reviewed it.${now === undefined ? "" : ` ${upperFirst(now)}.`} ${NOTHING}`,
      { hint: `Review the promotion above; to deploy it, run: ${later}` },
    );
  }
  const approval = await deps.approvals.request({
    kind: "promote",
    title: chosen.rollback
      ? `Roll ${target} back to its previous image`
      : unread
        ? `Deploy the image labelled opscrew-${source} to ${target}`
        : `Deploy the image ${source} runs to ${target}`,
    details,
    planHash: hash,
  });
  if (!approval.approved) {
    throw new PlanRefusedError({
      plan: "promotion",
      ...(approval.reason ? { reason: approval.reason } : {}),
      unchanged: NOTHING,
      hint: `To deploy it later without prompts, run: ${later}`,
    });
  }
  await deps.approvals.assertApprovedPromotion(hash);
  await auditCheckGateOverride(deps, {
    target,
    commit: build.commit,
    hash,
    overridden: checkGate.overridden,
  });

  // 5. The target's workflow with the digest, its run, and the record.
  deps.reporter.step(`Starting ${workflowFile} on ${defaultBranch} with the image's digest`);
  const run = await followDeploy({ ...deps, paths: targetPaths }, plan, github, {
    workflowFile,
    ref: defaultBranch,
    inputs: { digest, tag: build.tag },
    target,
    command,
    detail: `${workflowFile} on ${defaultBranch} with ${digest} (promotion ${hash})`,
    verifies: plan.supplyChain.sign
      ? "the image's provenance and signature"
      : "the image's provenance",
    waits: "OpsCrew did not record the image as running",
    unknown: "OpsCrew doesn't record the image as running",
    sleep: services.sleep,
    next: `Then run \`${command}\` again.`,
  });
  if (run.status === "waiting") {
    await writePendingPromotion(targetPaths, {
      digest,
      source,
      runId: run.runId,
      at: deps.clock.now().toISOString(),
    });
    deps.reporter.warn(stillWaiting(target, run.runUrl, command));
    return { status: "waiting", digest, runUrl: run.runUrl };
  }
  await writePromotion(targetPaths, {
    digest,
    source,
    runUrl: run.runUrl,
    at: deps.clock.now().toISOString(),
    services: serviceNames(plan),
  });
  deps.reporter.success(`${target} now runs ${imageReference(image, digest)} (${run.runUrl}).`);
  return { status: "deployed", digest, runUrl: run.runUrl };
}
