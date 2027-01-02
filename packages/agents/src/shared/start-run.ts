/**
 * The only place that starts a run on a Git host: every command that deploys through the pipeline
 * of an environment starts it here. Where the user releases the app (`environment.runner: none`,
 * feature 123) there is no pipeline any more, and one left on the Git host must not put a version
 * live, so nothing is started there, whatever the caller looked at before.
 * `release/pipelines.test.ts` refuses any other call of the connectors' methods.
 */
import type { GitHubClient } from "@opscrew/connector-github";
import type { GitPlatformClient } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";

/** Whose pipeline is started: the environment of `deps.paths`, with its plan. */
type Deps = Pick<PhaseDeps, "paths">;
type Plan = Pick<DeployPlan, "environment">;

async function requireItsPipeline({ paths }: Deps, plan: Plan): Promise<void> {
  if (!releasedByUser(plan)) return;
  const flags = await commandFlags(paths.root, paths.environment, paths.app);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `You release ${paths.environment} from your own computer (environment.runner "none"), so OpsCrew starts no pipeline for it. No run was started.`,
    { hint: `Release it with \`opscrew release${flags}\`.` },
  );
}

/** Starts a deploy workflow of `plan`'s environment on GitHub. */
export async function startWorkflow(
  deps: Deps,
  plan: Plan,
  api: Pick<GitHubClient, "dispatchWorkflow">,
  ...run: Parameters<GitHubClient["dispatchWorkflow"]>
): ReturnType<GitHubClient["dispatchWorkflow"]> {
  await requireItsPipeline(deps, plan);
  return api.dispatchWorkflow(...run);
}

/** Runs a deploy workflow's run of `plan`'s environment on GitHub once more. */
export async function startWorkflowRunAgain(
  deps: Deps,
  plan: Plan,
  api: Pick<GitHubClient, "rerunWorkflowRun">,
  ...run: Parameters<GitHubClient["rerunWorkflowRun"]>
): ReturnType<GitHubClient["rerunWorkflowRun"]> {
  await requireItsPipeline(deps, plan);
  return api.rerunWorkflowRun(...run);
}

/** Starts the deploy pipeline of `plan`'s environment on another Git host. */
export async function startPipeline(
  deps: Deps,
  plan: Plan,
  client: Pick<GitPlatformClient, "triggerPipeline">,
  ...run: Parameters<GitPlatformClient["triggerPipeline"]>
): ReturnType<GitPlatformClient["triggerPipeline"]> {
  await requireItsPipeline(deps, plan);
  return client.triggerPipeline(...run);
}

/** Starts a workflow on GitHub that deploys nothing: a check, whoever releases the app. */
export function startCheckWorkflow(
  api: Pick<GitHubClient, "dispatchWorkflow">,
  ...run: Parameters<GitHubClient["dispatchWorkflow"]>
): ReturnType<GitHubClient["dispatchWorkflow"]> {
  return api.dispatchWorkflow(...run);
}
