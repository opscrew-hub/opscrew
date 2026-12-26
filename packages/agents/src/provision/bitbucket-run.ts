/**
 * What a command checks first when it runs in a Bitbucket pipeline as a job of the dashboard's
 * (`OPSCREW_ACTIONS_RUN`, #638). Whoever starts a pipeline can give it variables that win over the
 * ones stored in the deployment environment, a secret's included, so a run with its own value for
 * one stops. This catches mistakes and simple misuse. It is no security boundary: people who can
 * push can change the job itself.
 */
import type { FetchLike, GitPlatformRemote } from "@opscrew/contracts";
import { errorText, isActionsRun, listText, OpsCrewError, type Redactor } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import { RECOVERY_KEY_SECRET } from "./git-platform";
import { NEW_STORAGE_KEY_VARS, STORAGE_KEY_VARS } from "./storage";

/** The token Bitbucket makes for each step, for its own repository and only while the step runs. */
const STEP_TOKEN = "BITBUCKET_OAUTH_TOKEN";

/** The secrets of OpsCrew's own a run may not bring; the providers' tokens come from the caller. */
const OWN_SECRETS: readonly string[] = [
  RECOVERY_KEY_SECRET,
  "OPSCREW_STATE_PASSPHRASE",
  ...Object.values(STORAGE_KEY_VARS),
  ...Object.values(NEW_STORAGE_KEY_VARS),
  STEP_TOKEN,
];

/** How long Bitbucket may take to answer. */
const ANSWER_MS = 15_000;

/** The names of the variables this run was started with, or why OpsCrew can't tell. */
async function runVariables(
  deps: CheckDeps,
  remote: GitPlatformRemote,
): Promise<{ names: readonly string[] } | { why: string }> {
  const build = Number(deps.env.BITBUCKET_BUILD_NUMBER);
  // The step's own token first: one that came with the run only makes the question fail.
  const token = deps.env[STEP_TOKEN]?.trim() || deps.env.BITBUCKET_TOKEN?.trim();
  if (!token) return { why: `the step has no ${STEP_TOKEN}` };
  if (!Number.isInteger(build)) return { why: "the step doesn't say which run it is of" };
  deps.redactor.addLiteral(token, "bitbucket-token");
  const { client } = gitPlatform("bitbucket").createConnector({
    token,
    remote,
    fetch: deps.fetch,
    redactor: deps.redactor,
    version: deps.version,
  });
  if (client === undefined) return { why: `the step has no ${STEP_TOKEN}` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ why: string }>((resolve) => {
    timer = setTimeout(() => resolve({ why: "Bitbucket didn't answer" }), ANSWER_MS);
  });
  try {
    const asked = client
      .getPipelineRun(remote, build)
      .then(({ variableNames }) =>
        variableNames === undefined
          ? { why: "Bitbucket's answer doesn't name them" }
          : { names: variableNames },
      );
    return await Promise.race([asked, late]);
  } catch (error) {
    return { why: deps.redactor.redact(errorText(error)).trim().replace(/\.$/, "") };
  } finally {
    clearTimeout(timer);
  }
}

interface CheckDeps {
  env: Record<string, string | undefined>;
  fetch: FetchLike;
  redactor: Redactor;
  version: string;
}

/**
 * Stops a job of the dashboard's in a Bitbucket pipeline when the repository isn't private, or when
 * the run was started with its own value for one of OpsCrew's secrets or for one of `tokens` (the
 * providers' token names). Does nothing anywhere else.
 * @returns what to tell the user when Bitbucket doesn't say which variables the run has; the job
 *   goes on then.
 * @throws OpsCrewError `PHASE_PRECONDITION`; it names variables and never a value.
 */
export async function checkBitbucketRun(
  deps: CheckDeps,
  tokens: readonly string[],
): Promise<string | undefined> {
  const { env } = deps;
  const fullPath = env.BITBUCKET_REPO_FULL_NAME ?? "";
  const [owner, repo, ...more] = fullPath.split("/");
  if (!isActionsRun(env) || env.BITBUCKET_PIPELINE_UUID === undefined) return undefined;
  if (!/^(?:true|1)$/i.test(env.BITBUCKET_REPO_IS_PRIVATE?.trim() ?? "")) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This repository isn't private, and OpsCrew's jobs run in Bitbucket Pipelines only for a private one. Nothing was changed.",
      {
        hint: "Make it private in Repository settings, or run the command on your own computer.",
      },
    );
  }
  const read =
    !owner || !repo || more.length > 0
      ? { why: "the step doesn't name its repository" }
      : await runVariables(deps, { host: "bitbucket.org", owner, repo, fullPath });
  if ("why" in read) {
    return `OpsCrew couldn't check whether this run was started with its own values for stored secrets (${read.why}). If you didn't start it yourself, see who did on Bitbucket.`;
  }
  const secrets = new Set([...OWN_SECRETS, ...tokens]);
  const brought = [...new Set(read.names)].filter((name) => secrets.has(name)).sort();
  if (brought.length === 0) return undefined;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This run was started with its own value for ${listText(brought)}. Nothing was changed.`,
    {
      hint: `Start it again without ${brought.length === 1 ? "it" : "them"}: the job takes its secrets from the deployment environment opscrew-cloud.`,
    },
  );
}
