// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { NATIVE_GAME_URL_PATTERN } from "../runtime/native-game-agent-script";
import { shellQuote } from "../runtime/services";
import { deploySecretName } from "./shared";

/** What the agents' deploy lines need to know about the Git host whose pipeline runs them. */
export interface AgentHost {
  /** The variable of the run that holds its id, digits only (`.deploy-progress`'s first column). */
  runId: string;
  /**
   * One stored variable holds an agent's address and its token: on this host anyone who may start a
   * pipeline may replace a stored variable for that run, so with two they could send the stored
   * token to an address of their own.
   */
  connection?: true;
  /**
   * What this host calls a variable for every environment, where OpsCrew looks for the dashboard's
   * agent in the deploy's own environment only: such a variable is there, yet not used.
   */
  everyEnvironment?: string;
  /** Where the owner stores an agent's `names`: the address and the token, or the one variable. */
  stored: (names: readonly string[]) => string;
}

const inRepository: AgentHost["stored"] = ([url, token]) =>
  `the repository's Actions variable ${url} and its Actions secret ${token}`;

/** {@link AgentHost} of each Git host a plan can deploy from. */
const AGENT_HOSTS: Record<DeployPlan["cicd"]["provider"], AgentHost> = {
  "github-actions": { runId: "GITHUB_RUN_ID", stored: inRepository },
  "forgejo-actions": { runId: "GITHUB_RUN_ID", stored: inRepository },
  "gitea-actions": { runId: "GITHUB_RUN_ID", stored: inRepository },
  "gitlab-ci": {
    runId: "CI_PIPELINE_ID",
    everyEnvironment: "All (default)",
    stored: ([url, token]) =>
      `the project's CI/CD variables ${url} and ${token} (masked) on GitLab`,
  },
  "azure-pipelines": {
    runId: "BUILD_BUILDID",
    stored: ([url, token]) =>
      `the variables ${url} and ${token} (secret) of the environment's variable group in Azure Pipelines`,
  },
  "bitbucket-pipelines": {
    runId: "BITBUCKET_BUILD_NUMBER",
    connection: true,
    stored: ([connection]) =>
      `the secured variable ${connection} (the address, a space and the token) of the environment's deployment variables on Bitbucket`,
  },
};

/** {@link AgentHost} of the Git host `plan` deploys from. */
export function agentHost(plan: Pick<DeployPlan, "cicd">): AgentHost {
  return AGENT_HOSTS[plan.cicd.provider];
}

/** The base names of an agent's address and token, and of the one variable with both. */
interface AgentNames {
  url: string;
  token: string;
  connection: string;
}

/**
 * The variables `plan`'s pipeline reads for an agent: its address, the same for every environment,
 * and its token, with the environment's prefix; or the one variable that holds both.
 */
export function agentVariablesOf(plan: DeployPlan, names: AgentNames): string[] {
  return agentHost(plan).connection === true
    ? [deploySecretName(plan, names.connection)]
    : [names.url, deploySecretName(plan, names.token)];
}

/** The base name of the secret that holds an agent's token on `plan`'s Git host. */
export function agentSecretOf(
  plan: Pick<DeployPlan, "cicd">,
  names: Pick<AgentNames, "token" | "connection">,
): string {
  return agentHost(plan).connection === true ? names.connection : names.token;
}

/**
 * Splits the one variable `name` (POSIX sh; any white space between and around its two parts) into
 * `$<into>_url` and `$<into>_token`, both empty without it.
 */
export function connectionParts(name: string, into: string): string[] {
  return [
    `${into}="$(printf '%s' "\${${name}:-}" | tr '\\t\\r\\n' '   ' | tr -s ' ')"`,
    `${into}="\${${into}# }"; ${into}="\${${into}% }"`,
    `${into}_url="\${${into}%% *}"; ${into}_token="\${${into}#* }"`,
  ];
}

/**
 * Reads the one variable `name` into `$<into>_url` and `$<into>_token` ({@link connectionParts}). A
 * value of another form than a `wss://` address and a token of `tokenPattern` (`grep -E`) stops the
 * job, or with `goOn` leaves both empty; the message names the agent (`whose`) and never shows the
 * value.
 */
export function connectionLines(
  name: string,
  o: {
    into: string;
    tokenPattern: string;
    whose: string;
    /** The pattern lets an address through too: a value without a space is refused by itself. */
    wide?: true;
    /** The job goes on without the agent, which this clause of the warning says. */
    goOn?: string;
  },
): string[] {
  const { into } = o;
  const wrong = `The variable ${name} doesn't hold ${o.whose} address and token, so ${o.goOn ?? "nothing changed"}. Set it to the address (wss://...), a space and the token, all on one line, both copied from the dashboard, then run the pipeline again.`;
  const matches = (variable: string, pattern: string) =>
    `printf '%s\\n' "$${variable}" | LC_ALL=C grep -Eq ${shellQuote(pattern)}`;
  return [
    [
      ...connectionParts(name, into),
      `if [ -n "$${into}" ] && ! { ${matches(`${into}_url`, NATIVE_GAME_URL_PATTERN)} && ${matches(`${into}_token`, o.tokenPattern)}${o.wide === true ? ` && [ "$${into}_url" != "$${into}_token" ]` : ""}; }; then`,
      `  echo ${shellQuote(o.goOn === undefined ? wrong : `Warning: ${wrong}`)} >&2`,
      o.goOn === undefined ? "  exit 1" : `  ${into}= ${into}_url= ${into}_token=`,
      "fi",
    ].join("\n"),
  ];
}
