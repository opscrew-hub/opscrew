/**
 * Canary / percentage rollouts (`opscrew canary start|set|promote|abort|status`, Feature 058 Wave A).
 *
 * - `start` requires `scaling.canary.enabled: true` in `opscrew/plan.yaml` and dispatches the
 *   environment's deploy workflow with `mode: canary`, `digest`, and `canary_percent`, approved by
 *   a SHA-256 hash over them (like `promote`). The workflow pulls with `secrets.GITHUB_TOKEN`,
 *   takes the release snapshot, runs the release command into `release.log`, and starts the canary
 *   across all web servers (cleaning up partial starts on failure).
 * - `set`, `promote`, and `abort` run through hash-approved `canary-rollout` host plans bound to
 *   their SHA-256 hash (`approveHostPlan`, then `applyApprovedHostPlan`). They pull no images and
 *   send no tokens. Every server's plan names the canary's image there (#605), every plan is
 *   approved before the first server changes, and each server checks the image again.
 * - `promote` reads every web server first (each runs the same canary, or was already promoted to
 *   that image by a promote that stopped half-way), clears the rollout and hands off the canary's
 *   pinned digest to the normal release deploy workflow.
 * - `abort` is never blocked by a running deploy workflow check and waits briefly on `.start.lock`.
 *   A server where it fails doesn't stop it on the others.
 * - `status` is strictly read-only.
 */
import { type GitHubClient, parseGitHubRepo } from "@opscrew/connector-github";
import {
  applyHostPlan,
  type CanaryAction,
  type CanaryStatus,
  hostPlanHash,
  PinnedImageDigestSchema,
  planCanaryRollout,
  readCanaryStatus,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { canonicalJson, isUserFacingError, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { CANARY_INPUTS, drainSecondsOf, IMAGES, ROLLBACK_INPUTS } from "@opscrew/iac-templates";
import {
  APP_SERVER,
  canaryEnabled,
  type DeployPlan,
  environmentsOf,
  ghcrImageFor,
  isCloudProvider,
  readArtifact,
  requireWebProcess,
  webServers,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { commandFlags } from "../environments/choice";
import { appImageOf, checkProvenance, imageFactsOf } from "../promote/image";
import { githubRepository, requireApplied, requireNotPaused } from "../promote/shared";
import type { PromoteGitHubApi, PromoteServices } from "../promote/types";
import {
  approvalEntry,
  gitClient,
  type HostPlanOutcome,
  hasDeployment,
  outcomeSummary,
  PlanRefusedError,
  serverRemote,
  withApprovals,
  writePlanIfChanged,
} from "../shared";
import { runningDeploy } from "../shared/deploy-pause";
import { followDeploy } from "../shared/deploy-run";
import { reasonOf } from "../shared/errors";
import {
  type ApprovedHostPlan,
  applyApprovedHostPlan,
  approveHostPlan,
  type HostPlanStep,
} from "../shared/host-plan";
import { targetOf } from "../shared/servers";

/** Every mutating `opscrew canary` action (`start` dispatches the deploy workflow; others are host plans). */
export type CanaryCommandAction = "start" | CanaryAction;

/** The GitHub API calls `runCanary` needs for deploy-conflict checks, `start`, and `promote`. */
export type CanaryGitHubApi = PromoteGitHubApi & Pick<GitHubClient, "listWorkflowRuns">;

/** Injectable services for `runCanary` and `canaryStatus` (real adapters in production, fakes in tests). */
export interface CanaryServices extends Omit<PromoteServices, "github" | "remote"> {
  github?: CanaryGitHubApi | null;
  remote?: (server: string) => Promise<RemoteExec>;
  apply?: typeof applyHostPlan;
  readStatus?: typeof readCanaryStatus;
  /** Expected image repository (`ghcr.io/<owner>/<repo>[/<key>]`) for tests without a git remote. */
  expectedImageRepo?: string;
}

export interface CanaryRunOptions {
  action: CanaryCommandAction;
  percent?: number;
  /**
   * `start`: the image to start. The others: the canary they are meant for; a server that runs
   * another refuses the plan.
   */
  image?: string;
  planOnly?: boolean;
  services?: CanaryServices;
}

/** One web server's plan of `set`, `promote` or `abort`. */
export interface CanaryHostPlan {
  server: string;
  /** The canary's pinned image there; an abort's may be `none` or `unknown`. */
  image: string;
  /** The host plan's SHA-256 hash. */
  hash: string;
  /** What it does, with the server and the image. */
  title: string;
}

export interface CanaryRunResult {
  action: CanaryCommandAction;
  servers: string[];
  /** SHA-256 hashes of the approved host plans (or the workflow-dispatch start hash for `start`). */
  hostPlanHashes: string[];
  /** Each server's plan, in the order of `servers` (not for `start`). */
  hostPlans?: CanaryHostPlan[];
  /** The command that applies exactly these plans (not for `start`). */
  approveCommand?: string;
  applied: boolean;
  /** `abort`: the servers whose canary this run took away, or one whose image couldn't be told. */
  abortedOn?: string[];
  /** `abort`: the servers without a canary where only what one left behind was cleared. */
  clearedOn?: string[];
  /** The promoted canary digest (`sha256:...`), set for `promote`. */
  promotedDigest?: string;
  /** The deploy workflow run URL dispatched by `start` or `promote`. */
  deployRunUrl?: string;
  /** Whether the dispatched workflow run completed or waits for a required reviewer. */
  deployStatus?: "deployed" | "waiting";
}

/** Inputs bound into the SHA-256 approval hash of `opscrew canary start`. */
export interface CanaryStartParts {
  app: string;
  environment: string;
  workflowFile: string;
  branch: string;
  digest: string;
  tag?: string;
  percent: number;
  targetPlanHash: string;
}

/** Computes the deterministic SHA-256 approval hash for `opscrew canary start`. */
export function canaryStartHash(parts: CanaryStartParts): string {
  return sha256Hex(
    canonicalJson({
      kind: "canary-start",
      app: parts.app,
      environment: parts.environment,
      workflowFile: parts.workflowFile,
      branch: parts.branch,
      digest: parts.digest,
      ...(parts.tag !== undefined ? { tag: parts.tag } : {}),
      percent: parts.percent,
      targetPlanHash: parts.targetPlanHash,
    }),
  );
}

/**
 * How a canary is read and changed on the server `serverName`, all of it as the deploy user: a
 * canary's files and Docker project are that user's. On a server OpsCrew created the login is that
 * user, also for a second app there (`target.shares`), so nothing needs root. On the user's own
 * server the login is an admin's and becomes the deploy user through root: when only Docker makes
 * it root, in `rootImage` (#784).
 */
export function canaryAccess(
  plan: DeployPlan,
  serverName: string,
): { runAs: "login" } | { rootImage: string } {
  const target = targetOf(plan, serverName);
  return target?.provider === "own" && !("shares" in target && target.shares !== undefined)
    ? { rootImage: IMAGES.caddy.ref }
    : { runAs: "login" };
}

/** {@link canaryAccess}'s part that a host plan holds: whose login its step runs as. */
function canaryRunAs(plan: DeployPlan, serverName: string): { runAs?: "login" } {
  const access = canaryAccess(plan, serverName);
  return "runAs" in access ? access : {};
}

function requireCanaryTarget(plan: DeployPlan, environment: string, flag: string): void {
  if (plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} is a preview environment: canary rollouts only apply to provisioned server environments, not pull-request previews.`,
      {
        hint: `Run \`opscrew canary\` against a non-preview server environment.`,
      },
    );
  }
  const provider = plan.target.provider;
  if (!isCloudProvider(provider) && provider !== "own") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Canary rollouts are only supported on cloud or own server targets running kamal-proxy (this plan targets ${provider}).`,
      {
        hint: `Use a server target to run \`opscrew canary\`.`,
      },
    );
  }
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${environment} environment is not provisioned yet, so there is no running app to roll a canary onto.`,
      {
        hint: `Run \`opscrew provision${flag}\` first, then try \`opscrew canary\` again.`,
      },
    );
  }
}

async function resolveExpectedImageRepo(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: CanaryServices,
): Promise<string> {
  if (services.expectedImageRepo !== undefined) {
    return services.expectedImageRepo.trim().toLowerCase();
  }
  const remote = await gitClient(deps).remoteUrl("origin");
  const coords = remote ? parseGitHubRepo(remote) : undefined;
  if (!coords) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "Cannot determine this app's container registry repository because no GitHub origin remote is configured.",
      {
        hint: "Add your GitHub origin remote (`git remote add origin https://github.com/<owner>/<repo>.git`) so OpsCrew can verify the canary image comes from this app's repository.",
      },
    );
  }
  return ghcrImageFor(`${coords.owner}/${coords.repo}`, plan.app.key).toLowerCase();
}

async function validateCanaryImage(
  deps: PhaseDeps,
  plan: DeployPlan,
  rawImage: string,
  services: CanaryServices,
): Promise<{ image: string; repo: string; digest: string }> {
  const parsed = PinnedImageDigestSchema.safeParse(rawImage);
  if (!parsed.success) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Canary image "${rawImage}" must be a pinned digest (<repository>@sha256:<64 hex>).`,
      {
        hint: "Pass an immutable digest such as ghcr.io/<owner>/<repo>@sha256:<64-hex>.",
      },
    );
  }
  const image = parsed.data;
  const atIndex = image.indexOf("@");
  const repo = image.slice(0, atIndex).toLowerCase();
  const digest = image.slice(atIndex + 1);
  const expectedRepo = await resolveExpectedImageRepo(deps, plan, services);
  if (repo !== expectedRepo) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refusing canary image "${image}": expected an image from this app's repository (${expectedRepo}), because the canary container receives the app's runtime secrets (app.env).`,
      {
        hint: `Pass a pinned digest built for this app: ${expectedRepo}@sha256:<64-hex>.`,
      },
    );
  }
  return { image, repo, digest };
}

async function checkNoRunningDeploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: CanaryServices,
  environment: string,
  command: string,
): Promise<void> {
  if (services.github === null) return;
  const github = await githubRepository<CanaryGitHubApi>(deps, services);
  const running = await runningDeploy(github, plan);
  if (running !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A run of ${environment}'s deploy workflow is queued or in progress: ${running.url}. OpsCrew refuses canary changes while a deploy is running so the two never race.`,
      {
        hint: `Wait for the deploy workflow to finish, then run \`${command}\` again.`,
      },
    );
  }
}

async function prepareWorkflowDispatch(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: CanaryServices,
  environment: string,
  command: string,
  digest: string,
): Promise<{
  github: Awaited<ReturnType<typeof githubRepository<CanaryGitHubApi>>>;
  workflowFile: string;
  branch: string;
  tag?: string;
}> {
  const github = await githubRepository<CanaryGitHubApi>(deps, services);
  await requireNotPaused(deps, github, plan, environment, command);
  const running = await runningDeploy(github, plan);
  if (running !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `A run of ${environment}'s deploy workflow is queued or in progress: ${running.url}. OpsCrew refuses this canary action while a deploy is running so the two never race.`,
      { hint: `Wait for the deploy workflow to finish, then run \`${command}\` again.` },
    );
  }
  const branch = workflowBranch(plan, github.defaultBranch);
  const workflowFile = await requireApplied(deps, {
    target: environment,
    plan,
    paths: deps.paths,
    github,
    services,
    command,
    branch,
  });
  let tag: string | undefined;
  if (plan.environment?.deploySource?.from === "promote") {
    const appImg = appImageOf(deps, plan, github);
    const facts = await imageFactsOf(appImg, digest);
    const envs = await environmentsOf(deps.paths.root, deps.paths.app);
    const build = await checkProvenance(appImg, digest, facts?.provenance, plan.cicd.branch, envs);
    tag = build.tag;
  }
  return { github, workflowFile, branch, ...(tag !== undefined ? { tag } : {}) };
}

/** What the plan of one server says of its canary, and the shell it was read through. */
interface PlannedCanary {
  /** Its pinned image, or `none` or `unknown` (ssh-host's `UNNAMED_CANARY_IMAGES`). */
  image: string;
  /** The image as the server gave it, when it names no digest. */
  unpinned?: string;
  /** Why it can't take more visitors ({@link canaryTrouble}), unless `set` lowers its share. */
  trouble?: string;
  /** How often Docker restarted it. */
  restarts?: number;
  /** Absent when an abort couldn't reach the server. */
  remote?: RemoteExec;
}

/** How long a canary that Docker restarted must run again before it takes more visitors. */
const STEADY_SECONDS = 120;

/**
 * Why the canary's container can't take more visitors nor be promoted, to follow "The canary on server
 * x"; undefined when it can. One that restarted long ago and runs since is fine: the plan names the count.
 */
export function canaryTrouble(status: CanaryStatus): string | undefined {
  const { canaryRestarts: restarts, canaryUpSeconds: up } = status;
  const log = `. Its log says why: \`docker logs --tail 100 ${status.canaryContainer ?? "<container>"}\` on that server`;
  if (status.canaryRestarting === true) return `is restarting (${restartsText(restarts)})${log}`;
  if (!status.canaryRunning) return "is stopped";
  if (status.canaryHealth === "unhealthy") return `is unhealthy by its own health check${log}`;
  if (restarts > 0 && (up === undefined || up < STEADY_SECONDS)) {
    return `restarted ${restarts} ${restarts === 1 ? "time" : "times"}, and it must run for 2 minutes after a restart${log}`;
  }
  return undefined;
}

function restartsText(restarts: number): string {
  return `${restarts} ${restarts === 1 ? "restart" : "restarts"}`;
}

/** One server's canary in `status`, its `--json` and the MCP tool. */
export interface CanaryState {
  server: string;
  /** `restarting`: Docker keeps starting it again after it stops. */
  state: "running" | "restarting" | "stopped";
  /** How often Docker restarted it by itself. */
  restarts: number;
  image: string;
  /** Its health check's word, where it has one. */
  health?: string;
}

/** What the canary's container does, or `absent`. */
export function canaryStateName(status: CanaryStatus): CanaryState["state"] | "absent" {
  if (status.canaryImage === null) return "absent";
  if (status.canaryRestarting === true) return "restarting";
  return status.canaryRunning ? "running" : "stopped";
}

/** Every server's canary; servers without one are left out. */
export function canaryStates(statuses: ReadonlyMap<string, CanaryStatus>): CanaryState[] {
  return [...statuses].flatMap(([server, status]) => {
    const state = canaryStateName(status);
    if (state === "absent" || status.canaryImage === null) return [];
    return [
      {
        server,
        state,
        restarts: status.canaryRestarts,
        image: status.canaryImage,
        ...(status.canaryHealth === undefined ? {} : { health: status.canaryHealth }),
      },
    ];
  });
}

/** `status`'s lines on the canaries that don't simply run. */
export function canaryStateLines(states: readonly CanaryState[], flag: string): string[] {
  return states
    .filter((c) => c.state !== "running" || c.restarts > 0 || c.health === "unhealthy")
    .map(({ server, state, restarts, health }) => {
      const broken = state !== "running" || health === "unhealthy";
      return `Canary on server ${server}: ${state} (${restartsText(restarts)})${
        health === "unhealthy" ? ", unhealthy" : ""
      }.${broken ? ` \`opscrew canary abort${flag}\` takes it away.` : ""}`;
    });
}

/** The digest of a pinned image, the only part that says two images are the same. */
function digestOf(image: string): string {
  return image.slice(image.indexOf("@") + 1);
}

/** `--image` of `set`, `promote` and `abort`, checked. */
function wantedImage(image: string, command: string, flag: string): string {
  const parsed = PinnedImageDigestSchema.safeParse(image);
  if (parsed.success) return parsed.data;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `--image "${image}" must be a pinned digest (<repository>@sha256:<64 hex>).`,
    {
      hint: `Copy the canary's image from \`opscrew canary status${flag}\`, or run \`${command}\` without --image: its plan names the image.`,
    },
  );
}

/**
 * Reads the canary's image on every server, before any plan is made. `set` needs a running canary
 * with a digest everywhere. `abort` must work on a broken one: its plan says `none` or `unknown`, and a
 * server that can't be read or reached doesn't stop the others' abort.
 */
async function readPlannedCanaries(
  deps: PhaseDeps,
  servers: readonly string[],
  action: "set" | "abort",
  read: (server: string) => Promise<{ remote: RemoteExec; status: CanaryStatus }>,
  percent: number | undefined,
): Promise<Map<string, PlannedCanary>> {
  const planned = new Map<string, PlannedCanary>();
  for (const server of servers) {
    let found: Awaited<ReturnType<typeof read>>;
    try {
      found = await read(server);
    } catch (error) {
      if (action === "set") throw error;
      deps.reporter.warn(
        `OpsCrew could not read the canary's image on server ${server}, so its plan says the image is unknown${isUserFacingError(error) ? `: ${error.message}` : "."}`,
      );
      planned.set(server, { image: "unknown" });
      continue;
    }
    const { remote, status } = found;
    const image = status.canaryImage;
    if (image === null) {
      planned.set(server, { image: "none", remote });
    } else if (PinnedImageDigestSchema.safeParse(image).success) {
      const lowers =
        percent !== undefined && status.rolloutEnabled && percent < status.rolloutPercentage;
      const trouble = lowers ? undefined : canaryTrouble(status);
      planned.set(server, {
        image,
        remote,
        restarts: status.canaryRestarts,
        ...(trouble === undefined ? {} : { trouble }),
      });
    } else {
      planned.set(server, { image: "unknown", unpinned: image, remote });
      if (action === "abort") {
        deps.reporter.warn(
          `The canary on server ${server} runs ${image}, which names no digest, so its plan says the image is unknown.`,
        );
      }
    }
  }
  return planned;
}

/** Refuses the plans before any server changes, naming every server whose canary doesn't fit. */
function requirePlannedCanaries(
  planned: ReadonlyMap<string, PlannedCanary>,
  action: "set" | "abort",
  wanted: string | undefined,
  flag: string,
): void {
  const problems: string[] = [];
  let broken = false;
  for (const [server, { image, unpinned, trouble }] of planned) {
    if (image === "none") {
      if (action === "set") problems.push(`No canary was found on server ${server}.`);
    } else if (image === "unknown") {
      if (action === "set" || wanted !== undefined) {
        problems.push(
          unpinned === undefined
            ? `The canary's image on server ${server} could not be read.`
            : `The canary on server ${server} runs ${unpinned}, which names no digest, so OpsCrew can't tell which version it is.`,
        );
      }
    } else if (wanted !== undefined && digestOf(image) !== digestOf(wanted)) {
      problems.push(`The canary on server ${server} runs ${image}, not ${wanted}.`);
    } else if (action === "set" && trouble !== undefined) {
      broken = true;
      problems.push(`The canary on server ${server} ${trouble}. It can't take more visitors.`);
    }
  }
  if (problems.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${problems.join(" ")} Nothing was changed on any server.`,
    {
      hint: `See what runs with \`opscrew canary status${flag}\`${
        wanted !== undefined && !broken
          ? `, then run \`opscrew canary ${action}${flag}\` without --image to review a plan for it.`
          : `. \`opscrew canary abort${flag}\` takes a broken canary away.`
      }`,
    },
  );
}

function sameImage(a: string | null | undefined, b: string): boolean {
  return a !== null && a !== undefined && digestOf(a) === digestOf(b);
}

/** Whether `image` is every server's release and no canary is there: nothing is left to promote. */
function runEverywhere(statuses: ReadonlyMap<string, CanaryStatus>, image: string): boolean {
  return [...statuses.values()].every(
    (status) => status.canaryImage === null && sameImage(status.releaseImage, image),
  );
}

/**
 * The statuses with only the promotions that count. A server's own file says which image was promoted
 * there, until a later release finishes. A copy server keeps no record of its releases, so after a
 * rollback its file looks as before the deploy: it counts only while `app`'s own promotion of the
 * same image does, or `app` already runs that image as its release.
 */
function countedPromotions(
  statuses: ReadonlyMap<string, CanaryStatus>,
): ReadonlyMap<string, CanaryStatus> {
  const app = statuses.get(APP_SERVER);
  return new Map(
    [...statuses].map(([server, status]) => {
      const { promotedImage, ...rest } = status;
      const counts =
        server === APP_SERVER ||
        promotedImage === undefined ||
        sameImage(app?.promotedImage, promotedImage) ||
        sameImage(app?.releaseImage, promotedImage);
      return [server, counts ? status : rest];
    }),
  );
}

/** A promote whose release never finished on every server, and what finishes it. */
export interface UnfinishedPromotion {
  /** The image that was being promoted. */
  image: string;
  /** The servers whose canary was already taken away for it, or that run it as their release. */
  promoted: string[];
  /** The servers where that is still to be done. */
  waiting: string[];
  /** What to run, unless its deploy runs now: `canary promote`, or `canary abort` when a promote is refused. */
  command: string;
}

/** The promotion the servers' statuses leave unfinished, if any; `flag` as {@link commandFlags} gives it. */
export function unfinishedPromotion(
  read: ReadonlyMap<string, CanaryStatus>,
  flag: string,
): UnfinishedPromotion | undefined {
  const statuses = countedPromotions(read);
  const image = [...statuses.values()].find((s) => s.promotedImage !== undefined)?.promotedImage;
  if (image === undefined || runEverywhere(statuses, image)) return undefined;
  const done = (status: CanaryStatus) =>
    status.canaryImage === null &&
    (sameImage(status.promotedImage, image) || sameImage(status.releaseImage, image));
  const names = (which: boolean) =>
    [...statuses].filter(([, status]) => done(status) === which).map(([server]) => server);
  let action = "promote";
  try {
    if (!sameImage(promotableImage(statuses, undefined, flag), image)) action = "abort";
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    action = "abort";
  }
  return {
    image,
    promoted: names(true),
    waiting: names(false),
    command: `opscrew canary ${action}${flag}`,
  };
}

/** `status`'s and `canary status`'s lines on an {@link UnfinishedPromotion}. */
export function unfinishedPromotionLines(unfinished: UnfinishedPromotion): string[] {
  const { image, promoted, waiting, command } = unfinished;
  const on = (servers: readonly string[]) =>
    `server${servers.length === 1 ? "" : "s"} ${listText(servers)}`;
  const where = [
    ...(promoted.length > 0 ? [`done on ${on(promoted)}`] : []),
    ...(waiting.length > 0 ? [`not done on ${on(waiting)}`] : []),
    ...(waiting.length === 0 ? ["its deploy has not finished"] : []),
  ].join(", ");
  return [
    `Canary promotion: not finished for ${image} (${where}).`,
    `  Unless its deploy runs now, run \`${command}\`.`,
  ];
}

/**
 * The one image `promote` is about, once every web server fits: it runs that canary, or the same
 * image was promoted there already (or is its release) by a promote that stopped half-way.
 * @throws PHASE_PRECONDITION naming every server that doesn't, before anything changes.
 */
function promotableImage(
  statuses: ReadonlyMap<string, CanaryStatus>,
  wanted: string | undefined,
  flag: string,
): string {
  const all = [...statuses.values()];
  const image =
    wanted ??
    all.find((status) => status.canaryImage !== null)?.canaryImage ??
    all.find((status) => status.promotedImage !== undefined)?.promotedImage;
  if (image === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `No running canary container was found on ${[...statuses.keys()].map((name) => `server ${name}`).join(", ")} to promote.`,
      {
        hint: `Start a canary first with \`opscrew canary start --image <digest>${flag}\`, or inspect the server with \`opscrew canary status${flag}\`.`,
      },
    );
  }
  const problems: string[] = [];
  for (const [server, status] of statuses) {
    const canary = status.canaryImage;
    const trouble = canaryTrouble(status);
    if (canary === null) {
      if (!sameImage(status.promotedImage, image) && !sameImage(status.releaseImage, image)) {
        problems.push(`No canary was found on server ${server}.`);
      }
    } else if (!PinnedImageDigestSchema.safeParse(canary).success) {
      problems.push(
        `The canary on server ${server} runs ${canary}, which names no digest, so OpsCrew can't tell which version it is.`,
      );
    } else if (!sameImage(canary, image)) {
      problems.push(`The canary on server ${server} runs ${canary}, not ${image}.`);
    } else if (trouble !== undefined && !sameImage(status.promotedImage, image)) {
      problems.push(`The canary on server ${server} ${trouble}.`);
    } else if (
      status.canaryContainer !== null &&
      status.activeTargets.some((target) => target.startsWith(`${status.canaryContainer}:`))
    ) {
      problems.push(
        `The canary container on server ${server} is already an active target serving live traffic, so OpsCrew refuses to remove it.`,
      );
    }
  }
  if (problems.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${problems.join(" ")} Nothing was changed on any server.`,
      {
        hint: `See what runs with \`opscrew canary status${flag}\`. To promote, every server must run the same canary: take these away with \`opscrew canary abort${flag}\`, then start it again with \`opscrew canary start${flag}\`.`,
      },
    );
  }
  return image;
}

/**
 * Runs a mutating canary action (`start`, `set`, `promote`, or `abort`) across every web server of
 * the app (`app` plus any `app.servers[]` copies).
 *
 * - `start` requires `scaling.canary.enabled: true` and dispatches the environment's deploy
 *   workflow with `mode: canary`, `digest`, and `canary_percent`, bound to a SHA-256 approval hash.
 * - `set`, `promote` and `abort` read every server first, name the canary in each plan and refuse,
 *   before anything changes, when one runs another image than `options.image` (`promote`: than the
 *   others).
 * - `set` and `promote` check for an in-progress deploy workflow and apply hash-approved host
 *   plans; `promote` then always dispatches the normal deploy workflow for the canary's digest.
 * - `abort` skips the running-deploy check and applies a hash-approved host plan that waits on
 *   `.start.lock` so an operator can always abort a broken canary. It goes through every server, then
 *   throws one error that names each one where it failed.
 */
export async function runCanary(
  deps: PhaseDeps,
  options: CanaryRunOptions,
): Promise<CanaryRunResult> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const environment = deps.paths.environment;
  const flag = await commandFlags(deps.paths.root, environment, deps.paths.app);
  requireCanaryTarget(plan, environment, flag);

  const services = options.services ?? {};
  const servers = webServers(plan);
  const command = `opscrew canary ${options.action}${flag}`;
  const remoteOf = services.remote ?? ((name: string) => serverRemote(deps, plan, name));
  const readStatus = services.readStatus ?? readCanaryStatus;

  if (options.action === "start") {
    if (!canaryEnabled(plan)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Canary rollouts are not turned on for ${environment} (scaling.canary.enabled is not true in ${deps.paths.files.plan}).`,
        {
          hint: `Add \`scaling: { canary: { enabled: true } }\` to opscrew/plan.yaml, run \`opscrew provision${flag}\` so the reverse proxy sets the sticky rollout cookie and the deploy workflow supports canary mode, then run \`${command}\` again.`,
        },
      );
    }
    const percent = options.percent;
    if (percent === undefined || !Number.isInteger(percent) || percent < 1 || percent > 99) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `Canary start requires --percent between 1 and 99 (got "${percent ?? ""}").`,
        { hint: `Run \`${command} --image <digest> --percent 10\`.` },
      );
    }
    if (options.image === undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "Canary start requires --image <repository>@sha256:<64 hex>.",
        { hint: `Run \`opscrew canary start --image <digest>${flag}\`.` },
      );
    }
    const validatedStart = await validateCanaryImage(deps, plan, options.image, services);
    const appRemote = await remoteOf(APP_SERVER);
    const currentStatus = await readStatus(appRemote, plan.app.name, {
      server: APP_SERVER,
      ...canaryAccess(plan, APP_SERVER),
    });
    if (
      currentStatus.rolloutEnabled ||
      currentStatus.rolloutTargets.length > 0 ||
      currentStatus.canaryRunning
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A canary rollout is already active for ${plan.app.name} on server ${APP_SERVER}, so OpsCrew refused to start another.`,
        {
          hint: `Finish it with \`opscrew canary promote${flag}\` or cancel it with \`opscrew canary abort${flag}\`, then try again.`,
        },
      );
    }
    const dispatch = await prepareWorkflowDispatch(
      deps,
      plan,
      services,
      environment,
      command,
      validatedStart.digest,
    );
    const targetPlanHash = sha256Hex(canonicalJson(plan));
    const startHash = canaryStartHash({
      app: plan.app.name,
      environment,
      workflowFile: dispatch.workflowFile,
      branch: dispatch.branch,
      digest: validatedStart.digest,
      ...(dispatch.tag !== undefined ? { tag: dispatch.tag } : {}),
      percent,
      targetPlanHash,
    });
    const details = [
      `Action: start ${percent}% canary rollout for ${plan.app.name} (${environment})`,
      `Image: ${validatedStart.image}`,
      `Servers: ${servers.join(", ")}`,
      `Workflow: ${dispatch.workflowFile} on ${dispatch.branch} (mode=canary, canary_percent=${percent})`,
      "Note: database migrations must be expand-only while a canary runs because both versions serve at once.",
      `Canary start hash: ${startHash}`,
    ].join("\n");
    deps.reporter.info(details);
    const approveCommand = `${command} --image ${validatedStart.image} --percent ${percent} --approve ${startHash}`;
    if (options.planOnly === true) {
      deps.reporter.info(`To start this canary, run: ${approveCommand}`);
      throw new PlanRefusedError({
        plan: "canary start plan",
        reason: "stopped after planning (--plan-only)",
        unchanged: "Nothing was deployed.",
        hint: `Review the canary start above; to start it, run: ${approveCommand}`,
      });
    }
    const decision = await deps.approvals.request({
      kind: "promote",
      title: `Start ${percent}% canary rollout for ${plan.app.name} (${environment})`,
      details,
      planHash: startHash,
    });
    await deps.audit.append({
      kind: "approval",
      actor: "user",
      action: "approve canary start",
      phase: "provision",
      target: `${plan.app.name}:${environment}`,
      decision: decision.approved ? "approved" : "refused",
      detail: `${startHash}${decision.reason !== undefined ? ` (${decision.reason})` : ""}`,
    });
    if (!decision.approved) {
      throw new PlanRefusedError({
        plan: "canary start plan",
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        unchanged: "Nothing was deployed.",
        hint: `Review the canary start above; to start it, run: ${approveCommand}`,
      });
    }
    deps.reporter.step(
      `Starting ${dispatch.workflowFile} on ${dispatch.branch} in canary mode (${percent}%) with ${validatedStart.digest}`,
    );
    const run = await followDeploy(deps, plan, dispatch.github, {
      workflowFile: dispatch.workflowFile,
      ref: dispatch.branch,
      inputs: {
        [ROLLBACK_INPUTS.digest]: validatedStart.digest,
        ...(dispatch.tag !== undefined ? { [ROLLBACK_INPUTS.tag]: dispatch.tag } : {}),
        [CANARY_INPUTS.mode]: "canary",
        [CANARY_INPUTS.percent]: String(percent),
      },
      target: environment,
      command,
      detail: `${dispatch.workflowFile} on ${dispatch.branch} with ${validatedStart.digest} (canary start ${percent}%)`,
      waits: "the canary did not start",
      unknown: `OpsCrew can't tell whether the canary runs (\`opscrew canary status${flag}\` shows it)`,
      next: `Then run \`${command}\` again.`,
      sleep: services.sleep,
      verifies: plan.supplyChain.sign
        ? "the image's provenance and signature"
        : "the image's provenance",
    });
    await writePlanIfChanged(deps, {
      ...plan,
      approvals: [...plan.approvals, approvalEntry(decision)],
    });
    return {
      action: "start",
      servers,
      hostPlanHashes: [startHash],
      applied: true,
      deployRunUrl: run.runUrl,
      deployStatus: run.status,
    };
  }

  const hostAction: CanaryAction = options.action;
  const applyPlan = services.apply ?? applyHostPlan;
  const apply: typeof applyHostPlan = (remote, hostPlan, given) =>
    applyPlan(remote, hostPlan, { ...given, rootImage: IMAGES.caddy.ref });

  const wanted =
    options.image !== undefined ? wantedImage(options.image, command, flag) : undefined;
  const readCanary = async (server: string) => {
    const remote = await remoteOf(server);
    const status = await readStatus(remote, plan.app.name, {
      server,
      ...canaryAccess(plan, server),
    });
    return { remote, status };
  };

  let canaries: ReadonlyMap<string, PlannedCanary> | undefined;
  let promotedImage: { image: string; repo: string; digest: string } | undefined;
  let promoteWorkflow: Awaited<ReturnType<typeof prepareWorkflowDispatch>> | undefined;

  if (hostAction === "promote") {
    const read = new Map<string, Awaited<ReturnType<typeof readCanary>>>();
    for (const server of servers) read.set(server, await readCanary(server));
    const image = promotableImage(
      countedPromotions(new Map([...read].map(([server, { status }]) => [server, status]))),
      wanted,
      flag,
    );
    promotedImage = await validateCanaryImage(deps, plan, image, services);
    canaries = new Map(
      [...read].map(([server, { remote, status }]) => {
        const begun = status.canaryImage === null || sameImage(status.promotedImage, image);
        return [server, { image, remote, restarts: begun ? 0 : status.canaryRestarts }];
      }),
    );
  }

  // `abort` is never blocked by a running deploy workflow; `set` and `promote` check first.
  // A canary of the running release's image is deployed too: its values and Compose settings may differ.
  if (hostAction === "promote" && options.planOnly !== true && promotedImage !== undefined) {
    promoteWorkflow = await prepareWorkflowDispatch(
      deps,
      plan,
      services,
      environment,
      command,
      promotedImage.digest,
    );
  } else if (hostAction === "set") {
    await checkNoRunningDeploy(deps, plan, services, environment, command);
  }

  if (hostAction !== "promote") {
    canaries = await readPlannedCanaries(
      deps,
      servers,
      hostAction,
      readCanary,
      hostAction === "set" ? options.percent : undefined,
    );
    requirePlannedCanaries(canaries, hostAction, wanted, flag);
  }

  const drafts = servers.map((server) => {
    const image = canaries?.get(server)?.image ?? promotedImage?.image ?? "unknown";
    const restarts = canaries?.get(server)?.restarts ?? 0;
    const hostPlan = planCanaryRollout({
      app: plan.app.name,
      server,
      action: hostAction,
      ...(hostAction === "set" && options.percent !== undefined
        ? { percent: options.percent }
        : {}),
      image,
      port: requireWebProcess(plan, "the canary rollout").port,
      // As long as the deploy workflow's canary cleanup: a PHP runtime drains its request timeout.
      drainSeconds: drainSecondsOf(plan),
      ...(hostAction !== "abort" && restarts > 0 ? { restarts } : {}),
      ...canaryRunAs(plan, server),
    });
    return { server, image, hostPlan, hash: hostPlanHash(hostPlan) };
  });
  const hostPlans: CanaryHostPlan[] = drafts.map(({ server, image, hash, hostPlan }) => ({
    server,
    image,
    hash,
    title: hostPlan.steps[0]?.title ?? `Canary ${hostAction} on server ${server}`,
  }));
  const again = `${command}${
    hostAction === "set" && options.percent !== undefined ? ` --percent ${options.percent}` : ""
  }${wanted !== undefined ? ` --image ${wanted}` : ""}`;
  const approving = (plans: readonly CanaryHostPlan[]) =>
    `${again}${plans.map(({ hash }) => ` --approve ${hash}`).join("")}`;

  // Every server's plan is approved before the first server changes.
  const approved: Array<{ step: HostPlanStep; approval: ApprovedHostPlan }> = [];
  for (const { server, hostPlan, hash } of drafts) {
    const remote: RemoteExec =
      canaries?.get(server)?.remote ??
      (hostAction === "abort"
        ? // It couldn't be reached to plan: tried again when its turn comes.
          { host: server, run: async (cmd, opts) => (await remoteOf(server)).run(cmd, opts) }
        : await remoteOf(server));
    const step: HostPlanStep = {
      plan: hostPlan,
      remote,
      apply,
      verifyLogin: async () => (await remote.run("true", { timeoutMs: 15_000 })).exitCode === 0,
      title: hostPlan.steps[0]?.title ?? `Canary ${hostAction} on server ${server}`,
      server: `server ${server}`,
      planOf: `server ${server}`,
      upToDate: `Server ${server} already matches the requested canary state.`,
      command,
      // The refusal's hint adds this plan's own hash.
      approveCommand: approving(hostPlans.filter((other) => other.hash !== hash)),
      phase: "provision",
      ...(options.planOnly === true ? { planOnly: true } : {}),
      secrets: async () => ({}),
    };
    approved.push({ step, approval: await approveHostPlan(deps, step) });
  }

  const outcomes: HostPlanOutcome[] = [];
  const appliedOn: CanaryHostPlan[] = [];
  const failures: { server: string; error: unknown }[] = [];
  try {
    for (const [i, { step, approval }] of approved.entries()) {
      const hostPlan = hostPlans[i];
      try {
        const outcome = await applyApprovedHostPlan(deps, step, approval);
        outcomes.push(outcome);
        if (outcome.applied && hostPlan !== undefined) appliedOn.push(hostPlan);
      } catch (error) {
        // A broken canary goes wherever it can: one server that fails doesn't keep it on the others.
        if (hostAction !== "abort" || hostPlan === undefined || approved.length === 1) throw error;
        failures.push({ server: hostPlan.server, error });
      }
    }
  } finally {
    if (options.planOnly !== true && outcomes.some((o) => o.applied)) {
      await writePlanIfChanged(deps, withApprovals(plan, outcomes));
    }
  }

  if (failures.length > 0) {
    const done = servers.filter((server) => failures.every((failure) => failure.server !== server));
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The canary was not aborted on ${failures
        .map(({ server, error }) => `server ${server} (${reasonOf(error)})`)
        .join(
          ", ",
        )}. ${done.length > 0 ? `It is done on ${listText(done)}.` : "It is done on no server."}`,
      {
        hint: `Fix what it names, then run \`${command}\` again: it goes on with the servers that are left.`,
        cause: failures[0]?.error,
      },
    );
  }

  const { hostPlanHashes, applied } = outcomeSummary(outcomes);

  let deployRunUrl: string | undefined;
  let deployStatus: "deployed" | "waiting" | undefined;
  if (
    hostAction === "promote" &&
    options.planOnly !== true &&
    promotedImage !== undefined &&
    promoteWorkflow !== undefined
  ) {
    const { github, workflowFile, branch, tag } = promoteWorkflow;
    deps.reporter.step(
      `Starting ${workflowFile} on ${branch} with promoted canary digest ${promotedImage.digest}`,
    );
    const run = await followDeploy(deps, plan, github, {
      workflowFile,
      ref: branch,
      inputs: {
        [ROLLBACK_INPUTS.digest]: promotedImage.digest,
        ...(tag !== undefined ? { [ROLLBACK_INPUTS.tag]: tag } : {}),
      },
      target: environment,
      command,
      detail: `${workflowFile} on ${branch} with ${promotedImage.digest} (canary promote)`,
      waits: "the canary's version was not deployed, and the canary is stopped",
      unknown: "OpsCrew doesn't count the canary's version as deployed",
      next: `Then run \`${command}\` again.`,
      unknownNext: `Then look at \`opscrew status${flag}\`: if the canary's version runs, its promotion is done. If it doesn't, run \`${command}\` again.`,
      sleep: services.sleep,
      verifies: plan.supplyChain.sign
        ? "the image's provenance and signature"
        : "the image's provenance",
    });
    deployRunUrl = run.runUrl;
    deployStatus = run.status;
  }

  return {
    action: hostAction,
    servers,
    hostPlanHashes,
    hostPlans,
    approveCommand: approving(hostPlans),
    // A repeated promote may find every server done and still start the deploy.
    applied: applied || deployRunUrl !== undefined,
    ...(hostAction === "abort"
      ? {
          abortedOn: appliedOn.filter(({ image }) => image !== "none").map(({ server }) => server),
          clearedOn: appliedOn.filter(({ image }) => image === "none").map(({ server }) => server),
        }
      : {}),
    ...(promotedImage !== undefined ? { promotedDigest: promotedImage.digest } : {}),
    ...(deployRunUrl !== undefined ? { deployRunUrl } : {}),
    ...(deployStatus !== undefined ? { deployStatus } : {}),
  };
}

/** Reads read-only canary rollout status from every web server of the app (`app` first). */
export async function canaryStatus(
  deps: PhaseDeps,
  services: Pick<CanaryServices, "remote" | "readStatus"> = {},
): Promise<Array<{ server: string; status: CanaryStatus }>> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  requireCanaryTarget(plan, deps.paths.environment, flag);

  const servers = webServers(plan);
  const remoteOf = services.remote ?? ((name: string) => serverRemote(deps, plan, name));
  const readStatus = services.readStatus ?? readCanaryStatus;
  const out: Array<{ server: string; status: CanaryStatus }> = [];
  for (const serverName of servers.length > 0 ? servers : [APP_SERVER]) {
    const remote = await remoteOf(serverName);
    const status = await readStatus(remote, plan.app.name, {
      server: serverName,
      ...canaryAccess(plan, serverName),
    });
    out.push({ server: serverName, status });
  }
  return out;
}

/** {@link canaryStatus} with the promotion it leaves unfinished, for `opscrew canary status`. */
export async function canaryStatusReport(
  deps: PhaseDeps,
  services: Pick<CanaryServices, "remote" | "readStatus"> = {},
): Promise<{
  servers: Array<{ server: string; status: CanaryStatus }>;
  unfinishedPromotion?: UnfinishedPromotion;
}> {
  const servers = await canaryStatus(deps, services);
  const flag = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  const unfinished = unfinishedPromotion(
    new Map(servers.map(({ server, status }) => [server, status])),
    flag,
  );
  return { servers, ...(unfinished === undefined ? {} : { unfinishedPromotion: unfinished }) };
}
