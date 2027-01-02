/** What the Git host knows of the pipeline an environment leaves (feature 123). */
import { posix } from "node:path";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { workflowBranch } from "../environments/branches";
import { appImageOf } from "../promote/image";
import { describeImage } from "../rollback/versions";
import type { SecretHost } from "./server-secrets-move";

/** How many runs are looked at: a GitHub page's usual size. */
const RUNS = 30;

/** The page of a pipeline's run that is queued or in progress; the Git host's own error when it can't say. */
export async function runningPipeline(
  deps: Pick<PhaseDeps, "env">,
  plan: DeployPlan,
  host: SecretHost,
): Promise<string | undefined> {
  // Only an environment that leaves its pipeline has one to end.
  if (!releasedByUser(plan)) return undefined;
  if ("client" in host) {
    const { client, platform, remote } = host;
    const own = platform.runs?.ownId(deps.env, remote);
    const listed = await client.listPipelineRuns(remote, {
      ...(platform.runs?.wholeRepository
        ? { ref: workflowBranch(plan, host.defaultBranch) }
        : { workflowFile: plan.cicd.workflowPath }),
      limit: RUNS,
    });
    return listed.find(
      ({ id, status }) => id !== own && (status === "queued" || status === "running"),
    )?.url;
  }
  const listed = await host.api.listWorkflowRuns(host.owner, host.repo, {
    workflowFile: posix.basename(plan.cicd.workflowPath),
    branch: workflowBranch(plan, host.defaultBranch),
    perPage: RUNS,
  });
  return listed.find(({ status }) => status !== "completed")?.htmlUrl;
}

/**
 * The commit the running `image` was built from, by the image itself: its provenance and GitHub's record
 * of that run. `undefined` where neither says it, as on the other Git hosts: the newest run that
 * succeeded may be a rollback's, or one that held its deploy back, and both carry the branch's commit.
 */
export async function builtFrom(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: DeployPlan,
  host: SecretHost,
  image: string,
): Promise<string | undefined> {
  const digest = /@(sha256:[0-9a-f]{64})$/.exec(image)?.[1];
  if (digest === undefined || "client" in host) return undefined;
  const { api, owner, repo } = host;
  const built = await describeImage(deps, appImageOf(deps, plan, { api, owner, repo }), digest);
  return built !== undefined && /^[0-9a-f]{40,64}$/.test(built.commit) ? built.commit : undefined;
}
