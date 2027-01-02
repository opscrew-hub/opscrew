/**
 * What an environment its user releases (`environment.runner: none`, feature 123) can't have around
 * it in the first version: other environments of the app that depend on its pipeline. The plan
 * schema refuses what one plan shows (`noRunnerRefusals`); this reads the other environments' plans.
 */
import { listText, OpsCrewError, type ProjectPaths } from "@opscrew/core";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import { sharedPreviewsOn } from "../previews/host";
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
  const [first, ...others] = await promotedFrom(paths, name);
  if (first !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${listText([first, ...others])} ${others.length === 0 ? "is" : "are"} promoted from ${name}, and a promotion takes the image ${name}'s pipeline built: with environment.runner "none" there is no such pipeline yet. ${unchanged}`,
      {
        hint: `Give ${others.length === 0 ? "it" : "each"} a branch of its own first (\`opscrew env set ${first} --from main --branch <branch>\`), then run the command again.`,
      },
    );
  }
  const previews = await sharedPreviewsOn(paths, name);
  if (previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The previews of the ${previews.name} environment run on ${name}'s server, and they run pull requests' code there: whoever takes over the Git host could change what runs on it, which environment.runner "none" is there to prevent. ${unchanged}`,
      {
        hint: `Remove them first with \`opscrew destroy --env ${previews.name}\` and \`opscrew env remove ${previews.name}\`, then run the command again.`,
      },
    );
  }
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
 * changes: `what` completes "OpsCrew can't … an app that you release yourself yet".
 */
export function requirePipeline(
  plan: Pick<DeployPlan, "environment">,
  environment: string,
  what: string,
): void {
  if (!releasedByUser(plan)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't ${what} yet where you release the app yourself (environment.runner "none" of ${environment}): a deploy pipeline does part of it. Nothing was changed.`,
    {
      hint: `Give ${environment} its pipeline back first (\`opscrew env set ${environment} --runner server\`, then \`opscrew provision\`), and take it away again once this is done.`,
    },
  );
}
