/** The runs of the pipeline an environment leaves (feature 123), as its Git host lists them. */
import { posix } from "node:path";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import type { SecretHost } from "./server-secrets-move";

/** How many runs are looked at: a GitHub page's usual size. */
const RUNS = 30;

export interface PipelineRuns {
  /** The page of a run that is queued or in progress. */
  running?: string;
  /** The commit of the newest run that succeeded. */
  deployed?: string;
}

/** Asks the Git host for them; its own error when it can't say. */
export async function pipelineRuns(
  deps: Pick<PhaseDeps, "env">,
  plan: DeployPlan,
  host: SecretHost,
): Promise<PipelineRuns> {
  // Only an environment that leaves its pipeline has one to end.
  if (!releasedByUser(plan)) return {};
  const branch = workflowBranch(plan, host.defaultBranch);
  const commit = (sha: string | undefined) =>
    sha !== undefined && /^[0-9a-f]{40,64}$/.test(sha) ? { deployed: sha } : {};
  if ("client" in host) {
    const { client, platform, remote } = host;
    const own = platform.runs?.ownId(deps.env, remote);
    const listed = (
      await client.listPipelineRuns(remote, {
        ...(platform.runs?.wholeRepository
          ? { ref: branch }
          : { workflowFile: plan.cicd.workflowPath }),
        limit: RUNS,
      })
    ).filter(({ id }) => id !== own);
    const running = listed.find(({ status }) => status === "queued" || status === "running");
    return {
      ...(running === undefined ? {} : { running: running.url }),
      ...commit(listed.find(({ status }) => status === "success")?.sha),
    };
  }
  const listed = await host.api.listWorkflowRuns(host.owner, host.repo, {
    workflowFile: posix.basename(plan.cicd.workflowPath),
    branch,
    perPage: RUNS,
  });
  const running = listed.find(({ status }) => status !== "completed");
  return {
    ...(running === undefined ? {} : { running: running.htmlUrl }),
    ...commit(listed.find(({ conclusion }) => conclusion === "success")?.headSha),
  };
}
