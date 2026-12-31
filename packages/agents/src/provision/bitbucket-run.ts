/**
 * What a command checks first when it runs in a Bitbucket pipeline as a job of the dashboard's
 * (`OPSCREW_ACTIONS_RUN`, #638). Whoever starts a pipeline can give it variables that win over the
 * ones stored in the deployment environment, so a run with its own value for a secret or a setting
 * of OpsCrew's stops. This catches mistakes and simple misuse. It is no security boundary: people who can
 * push can change the job itself.
 */
import type { FetchLike, GitPlatformRemote } from "@opscrew/contracts";
import { errorText, isActionsRun, listText, OpsCrewError, type Redactor } from "@opscrew/core";
import { gitPlatform } from "@opscrew/git-platforms";
import {
  BITBUCKET_CLEARED_NAMES,
  BITBUCKET_CLEARED_PREFIXES,
  DASHBOARD_ENVIRONMENT,
} from "@opscrew/iac-templates";

/** The token Bitbucket makes for each step, for its own repository and only while the step runs. */
const STEP_TOKEN = "BITBUCKET_OAUTH_TOKEN";

/**
 * How the names of a job's own inputs start, the only `OPSCREW_*` names a run may bring. Every other
 * one is refused, so a new secret is covered from the start. OpsCrew itself reads none with this
 * start (a run can give them any value), except {@link DEPLOY_RUN_ID}, which is refused too.
 */
const RUN_INPUT_PREFIX = "OPSCREW_RUN_";

/** The run's id that OpsCrew's own deploy passes to its start script. */
const DEPLOY_RUN_ID = "OPSCREW_RUN_ID";

/**
 * Settings that change how the job's own tools run: those a Bitbucket deploy step clears, and what
 * a job also reads (Node.js and npm, the shell, OpenTofu and Terraform, SSH, where requests go).
 */
const TOOL_SETTINGS = new RegExp(
  `^(?:(?:${[...BITBUCKET_CLEARED_PREFIXES, "DYLD", "TF", "TOFU", "SSL", "SSH", "OPENSSL"].join("|")})_.*|${BITBUCKET_CLEARED_NAMES.join("|")}|NODE_.*|npm_config_.*|(?:HTTPS?|FTP|ALL|NO)_PROXY|ENV|PATH|HOME|IFS)$`,
  "i",
);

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
    const asked = client.getPipelineRun(remote, build).then(({ variableNames, uuid }) => {
      if (uuid?.toLowerCase() !== deps.env.BITBUCKET_PIPELINE_UUID?.trim().toLowerCase()) {
        return { why: "Bitbucket's answer is about another run" };
      }
      return variableNames === undefined
        ? { why: "Bitbucket's answer doesn't name them" }
        : { names: variableNames };
    });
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
 * the run was started with its own value for an `OPSCREW_*` name that isn't an input
 * ({@link RUN_INPUT_PREFIX}), for a tool's setting ({@link TOOL_SETTINGS}) or for one of `tokens` (the providers' token names). A job is one with
 * `OPSCREW_ACTIONS_RUN`, which a run could turn off, or in the environment `opscrew-cloud`. Does
 * nothing anywhere else.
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
  if (env.BITBUCKET_PIPELINE_UUID === undefined) return undefined;
  if (!isActionsRun(env) && env.BITBUCKET_DEPLOYMENT_ENVIRONMENT !== DASHBOARD_ENVIRONMENT) {
    return undefined;
  }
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
  const refused = (name: string) =>
    name === STEP_TOKEN ||
    TOOL_SETTINGS.test(name) ||
    tokens.includes(name) ||
    name === DEPLOY_RUN_ID ||
    (name.startsWith("OPSCREW_") && !name.startsWith(RUN_INPUT_PREFIX));
  const brought = [...new Set(read.names)].filter(refused).sort();
  if (brought.length === 0) return undefined;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This run was started with its own value for ${listText(brought)}. Nothing was changed.`,
    {
      hint: `Start it again without ${brought.length === 1 ? "it" : "them"}: the job has its own settings, and its secrets come from the deployment environment ${DASHBOARD_ENVIRONMENT}.`,
    },
  );
}
