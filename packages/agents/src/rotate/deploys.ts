/**
 * The deploys a rotation starts (a new deploy key's proof, a site's or a game's new secrets, a
 * storage server's new keys). While the environment's deploys are paused GitHub skips the deploy
 * job and still calls the run a success, so such a rotation doesn't begin under a pause, and takes
 * a run for a deploy only once its deploy job succeeded.
 */
import type { GitHubClient } from "@opscrew/connector-github";
import { checkEnvironmentKey } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoOtherPause } from "../move/deploys";
import { codeOf } from "../shared/errors";

/** The GitHub calls that say whether the deploys are paused, and whether a run deployed. */
export type DeployReads = Pick<GitHubClient, "getRepoVariable" | "runAttemptJobs">;

/**
 * Refuses a rotation that needs a deploy while the environment's deploys are paused, before
 * anything is made or changed. With a token that may not read the pause it says so and goes on:
 * `followDeploy` still takes no skipped deploy for one. `again` is the rotation's command.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming what paused them and the command that ends it.
 */
export async function requireDeploysGo(
  deps: Pick<PhaseDeps, "paths" | "redactor" | "reporter">,
  plan: DeployPlan,
  github: { api: Pick<DeployReads, "getRepoVariable">; owner: string; repo: string },
  again: string,
): Promise<void> {
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  try {
    await requireNoOtherPause(deps, github, plan, {
      own: undefined,
      again,
      flags,
      needsDeploy: true,
    });
  } catch (error) {
    if (!codeOf(error).startsWith("CREDENTIALS_")) throw error;
    deps.reporter.warn(
      `OpsCrew couldn't check whether the deploys of ${checkEnvironmentKey(plan)} are paused: the GitHub token may not read the repository's variables (it needs Variables: read). The rotation goes on, and if a pause makes GitHub skip its deploy, OpsCrew stops there and keeps the old value working.`,
    );
  }
}
