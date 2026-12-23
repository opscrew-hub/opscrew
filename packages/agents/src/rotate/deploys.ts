/**
 * The deploys a rotation starts (a new deploy key's proof, a site's or a game's new secrets, a
 * storage server's new keys). While the environment's deploys are paused GitHub skips the deploy
 * job and still calls the run a success, so such a rotation doesn't begin under a pause, and takes
 * a run for a deploy only once its deploy job succeeded.
 */
import type { GitHubClient } from "@opscrew/connector-github";
import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey, deployJobName } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoOtherPause } from "../move/deploys";
import {
  type DispatchInput,
  type DispatchRepository,
  dispatchAndFollow,
} from "../shared/deploy-run";
import { codeOf, hintOf, reasonOf } from "../shared/errors";

/** The GitHub calls that say whether the deploys are paused, and whether a run deployed. */
export type DeployReads = Pick<GitHubClient, "getRepoVariable" | "runAttemptJobs">;

/** The attempt of a run whose attempt GitHub didn't say. */
const FIRST_ATTEMPT = 1;

/**
 * Refuses a rotation that needs a deploy while the environment's deploys are paused, before
 * anything is made or changed. With a token that may not read the pause it says so and goes on:
 * {@link followDeploy} still takes no skipped deploy for one. `again` is the rotation's command.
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

/**
 * {@link dispatchAndFollow}, whose run counts as `deployed` only when its deploy job succeeded: one
 * a pause skipped, one without that job and one whose jobs can't be read prove nothing. `waits`
 * ends the message after "so" (what isn't true yet, and what still works), `next` the hint.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a run that didn't deploy, and `dispatchAndFollow`'s.
 */
export async function followDeploy(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: DispatchRepository & { api: Pick<DeployReads, "runAttemptJobs"> },
  input: DispatchInput & { waits: string; next?: string },
): ReturnType<typeof dispatchAndFollow> {
  const run = await dispatchAndFollow(deps, github, input);
  if (run.status !== "deployed") return run;
  const { root, environment, app } = deps.paths;
  const name = deployJobName(plan);
  const next = input.next === undefined ? "" : ` ${input.next}`;
  const { runUrl } = run;
  const jobs = await github.api
    .runAttemptJobs(github.owner, github.repo, run.runId, run.attempt ?? FIRST_ATTEMPT)
    .catch((error: unknown) => {
      throw new OpsCrewError(
        codeOf(error),
        deps.redactor.redact(
          `${input.target}'s deploy run succeeded (${runUrl}), but OpsCrew could not read whether its deploy job ran: ${reasonOf(error)}. Until it can, ${input.waits}.`,
        ),
        { hint: `${hintOf(error)}Open the run to see it.${next}`, cause: error },
      );
    });
  const job = jobs.find((one) => one.name === name);
  if (job?.conclusion === "success") return run;
  if (job === undefined) {
    const flags = await commandFlags(root, environment, app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${input.target}'s deploy run (${runUrl}) has no job "${name}", so OpsCrew can't tell whether it deployed, and ${input.waits}.`,
      {
        hint: `${input.workflowFile} on ${input.ref} isn't as OpsCrew writes it: run \`opscrew provision${flags}\` and merge its pull request.${next}`,
      },
    );
  }
  const skipped = job.conclusion === "skipped";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    skipped
      ? `${input.target}'s deploy run skipped its deploy job (${runUrl}), so ${input.waits}.`
      : `The deploy job of ${input.target}'s deploy run (${runUrl}) ended with ${job.conclusion ?? "no result"}, so ${input.waits}.`,
    {
      hint: `${
        skipped
          ? "The deploys were most likely paused when it ran: the run's summary says why, and what ends the pause. End it first."
          : "Open the run to see what stopped that job, and fix what it says."
      }${next}`,
    },
  );
}
