/**
 * What an environment its user releases (`environment.runner: none`, feature 123) can't have around
 * it in the first version: other environments of the app that depend on its pipeline. The plan
 * schema refuses what one plan shows (`noRunnerRefusals`); this reads the other environments' plans.
 */
import { listText, OpsCrewError, type ProjectPaths } from "@opscrew/core";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { sharedPreviewsOn } from "../previews/host";
import { moveInProgress, requireNoCloudflareMove } from "../provision/guard";
import { commandFlags } from "./choice";
import { promotedFrom } from "./cluster-promotion";

/**
 * Stops `plan`, of the environment `paths` belong to, from being released by its user while another
 * environment is promoted from it, or the app's previews run on its server. `unchanged` says that
 * nothing was changed or written. Nothing to check on a plan with a runner.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the other environment and what to do.
 */
export async function requireNoDependents(
  paths: ProjectPaths,
  plan: Pick<DeployPlan, "environment">,
  unchanged: string,
): Promise<void> {
  if (!releasedByUser(plan)) return;
  const name = paths.environment;
  const ofApp = await appFlag(paths.root, paths.app);
  const [first, ...others] = await promotedFrom(paths, name);
  if (first !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText([first, ...others])} ${others.length === 0 ? "is" : "are"} promoted from ${name}, and a promotion takes the image ${name}'s pipeline built: with environment.runner "none" there is no such pipeline yet. ${unchanged}`,
      {
        hint: `Give ${others.length === 0 ? "it" : "each"} a branch of its own first (\`opscrew env set ${first}${ofApp} --from main --branch <branch>\`), then run the command again.`,
      },
    );
  }
  const previews = await sharedPreviewsOn(paths, name);
  if (previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The previews of the ${previews.name} environment run on ${name}'s server, and they run pull requests' code there: whoever takes over the Git host could change what runs on it, which environment.runner "none" is there to prevent. ${unchanged}`,
      {
        hint: `Remove them first with \`opscrew destroy${ofApp} --env ${previews.name}\` and \`opscrew env remove ${previews.name}${ofApp}\`, then run the command again.`,
      },
    );
  }
}

/**
 * Stops `plan` from losing its pipeline while the app moves to another server or Cloudflare account:
 * neither move can go on without it ({@link requirePipeline}). Nothing to check on a plan with a runner.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the commands that finish or abort the move.
 */
export async function requireNoOpenMove(paths: ProjectPaths, plan: DeployPlan): Promise<void> {
  if (!releasedByUser(plan)) return;
  requireNoCloudflareMove(plan);
  const move = moveInProgress(plan);
  if (move === undefined) return;
  const flags = await commandFlags(paths.root, paths.environment, paths.app);
  const ways = move.hint.replace(/`(opscrew retarget[^`]*)`/g, `\`$1${flags}\``);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${move.message} It needs the deploy pipeline until it is over. Nothing was changed.`,
    { hint: `${ways} Then run the command again.` },
  );
}

/** Stops `environment` taking the releases of `source`, when its user releases `source`. */
export function requirePipelineSource(
  sourcePlan: Pick<DeployPlan, "environment">,
  environment: string,
  source: string,
): void {
  if (!releasedByUser(sourcePlan)) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't deploy ${environment} with ${source}'s releases yet: ${source} is released from your own computer (environment.runner "none"), so no registry has its image. Nothing was changed.`,
    { hint: `Deploy ${environment} from a branch of its own (--from main --branch <branch>).` },
  );
}

/**
 * Stops what only an environment with a deploy pipeline can do yet, by name and before anything
 * changes: `what` completes "OpsCrew can't … an app that you release yourself yet". `plan` is
 * `environment`'s, of the app and repository `paths` belong to.
 */
export async function requirePipeline(
  paths: Pick<ProjectPaths, "root" | "app" | "environment">,
  plan: Pick<DeployPlan, "environment">,
  what: string,
  environment: string = paths.environment,
): Promise<void> {
  if (!releasedByUser(plan)) return;
  const ofApp = await appFlag(paths.root, paths.app);
  const flags = await commandFlags(paths.root, environment, paths.app);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't ${what} yet where you release the app yourself (environment.runner "none" of ${environment}): a deploy pipeline does part of it. Nothing was changed.`,
    {
      hint: `Give ${environment} its pipeline back first (\`opscrew env set ${environment}${ofApp} --runner server\`, then \`opscrew provision${flags}\`), and take it away again once this is done.`,
    },
  );
}
