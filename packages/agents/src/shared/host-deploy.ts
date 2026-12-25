/**
 * Whether a deploy runs for an app whose repository isn't on GitHub (#587), asked of the
 * repository's own host with the user's token there (`listPipelineRuns`, read-only).
 *
 * What the hosts' lists hold:
 * - GitLab (https://docs.gitlab.com/api/pipelines/#list-project-pipelines) and Bitbucket have one
 *   pipeline for the whole repository, so any pipeline of the deploy branch counts. One that waits
 *   for a person's click counts too, as a run that waits for a reviewer does on GitHub.
 * - Gitea before 1.25 and older Forgejo have no list of runs, only of the jobs a runner has taken
 *   (`/actions/tasks`): a run that still waits for a runner isn't seen there.
 * - An empty list says nothing: on Azure DevOps a pipeline that was renamed lists no run, and an app
 *   that was deployed from there has one.
 */
import { errorText } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { gitPlatformConnectorFor, requirePlanRemote } from "./git-platform";

/** How long the host may take to answer. */
const ANSWER_MS = 30_000;

/** The most runs looked at: Forgejo's and Gitea's largest page. */
const RUNS = 50;

/** What the host says: nothing in either field when no deploy is queued or in progress. */
export interface HostDeploy {
  /** The page of a run that is queued or in progress. */
  running?: string;
  /** Why OpsCrew can't tell, as the one sentence a plan, an approval or a warning shows. */
  unseen?: string;
}

/** `why` as a part of a sentence, without an error's "Nothing was changed.": the command goes on. */
const reason = (why: string) =>
  why
    .replace(/\s*Nothing was changed\.?/g, "")
    .trim()
    .replace(/\.$/, "");

/**
 * The id of the pipeline this command runs in, where it would count as a deploy: GitLab and
 * Bitbucket list the whole repository's pipelines (`CI_PIPELINE_ID`,
 * https://docs.gitlab.com/ci/variables/predefined_variables/, and `BITBUCKET_BUILD_NUMBER`,
 * https://support.atlassian.com/bitbucket-cloud/docs/variables-and-secrets/). Bitbucket counts per
 * repository, so another repository's pipeline is none of these.
 */
function ownRun(env: PhaseDeps["env"], provider: string, remote: { fullPath: string }): number {
  if (provider === "gitlab-ci") return Number(env.CI_PIPELINE_ID);
  const here = env.BITBUCKET_REPO_FULL_NAME?.toLowerCase() === remote.fullPath.toLowerCase();
  return provider === "bitbucket-pipelines" && here ? Number(env.BITBUCKET_BUILD_NUMBER) : NaN;
}

/** A run of the deploys of `plan`, whose repository isn't on GitHub, at its host. Never throws. */
export async function hostDeploy(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor" | "fetch" | "version">,
  plan: DeployPlan,
): Promise<HostDeploy> {
  const { provider, branch, workflowPath } = plan.cicd;
  const { displayName } = gitPlatformByCicdProvider(provider);
  const unseen = (why: string): HostDeploy => ({
    unseen: `OpsCrew can't see whether a deploy runs on ${displayName} (${reason(deps.redactor.redact(why))}): let a running one end first.`,
  });
  const ask = async (): Promise<HostDeploy> => {
    const { platform, remote } = await requirePlanRemote(deps, plan);
    const { client } = await gitPlatformConnectorFor(deps, platform, remote.host, remote);
    if (client === undefined) {
      return unseen(`no ${displayName} token is set in ${platform.credentials.envVars[0]}`);
    }
    const wholeRepository = provider === "gitlab-ci" || provider === "bitbucket-pipelines";
    const runs = await client.listPipelineRuns(remote, {
      ...(wholeRepository ? { ref: branch } : { workflowFile: workflowPath }),
      limit: RUNS,
    });
    if (runs.length === 0) return unseen("it lists no run of the deploy pipeline");
    const own = ownRun(deps.env, provider, remote);
    const others = runs.filter(({ id }) => id !== own);
    const running = others.find(({ status }) => status === "queued" || status === "running");
    if (running !== undefined) return { running: running.url };
    return others[0]?.status === "unknown"
      ? unseen("its newest run is in a state OpsCrew doesn't know")
      : {};
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<HostDeploy>((resolve) => {
    timer = setTimeout(() => resolve(unseen("it didn't answer")), ANSWER_MS);
  });
  try {
    return await Promise.race([ask(), late]);
  } catch (error) {
    return unseen(errorText(error));
  } finally {
    clearTimeout(timer);
  }
}
