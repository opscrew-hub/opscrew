import { rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import { isUserFacingError, readTextIfExists } from "@opscrew/core";
import {
  AGENT_MEMORY_MB,
  AGENT_PROXY_MEMORY_MB,
  AGENT_PROXY_SERVICE,
  AGENT_SERVICE,
  AGENT_TOKEN_SECRET,
  AGENT_URL_VARIABLE,
  agentUnavailable,
  deploySecretName,
  GAME_AGENT_TOKEN_SECRET,
  githubEnvironment,
  type RenderContext,
  runtimeDir,
} from "@opscrew/iac-templates";
import { type DeployPlan, gameServerAgentOf } from "@opscrew/plan-schema";
import { parse } from "yaml";
import { othersOf } from "../apps/names";
import type { PhaseDeps } from "../context";
import { hasDeployment } from "../shared";
import { trackedFiles } from "../shared/github";
import { readWorkflowScripts } from "../shared/workflow-scripts";
import { sharedSecretError } from "./secrets";

/** The memory OpsCrew's agent and its proxy take on the app's server, in MB (FR-4020). */
export const AGENT_TOTAL_MEMORY_MB = AGENT_MEMORY_MB + AGENT_PROXY_MEMORY_MB;

/** OpsCrew's guide page on the agent (`docs/guide/server-agent.md`). */
const AGENT_GUIDE = "https://docs.opscrew.dev/server-agent/";

/** The GitHub reads that decide the agent: the token's name only, and the URL variable. */
export interface AgentGitHub {
  api: Pick<GitHubClient, "actionsSecretExists" | "environmentSecretExists" | "getRepoVariable">;
  owner: string;
  repo: string;
}

/** Whether OpsCrew's agent runs for a plan's environment, and why not. */
export interface ServerAgentState {
  /** What rendering gets (`RenderContext.serverAgent`); `undefined` is off. */
  serverAgent: RenderContext["serverAgent"];
  /** Why the agent is off, in plain words with what to do; absent when it is on. */
  reason?: string;
  /** Whether the environment has the agent's token; absent without GitHub access. */
  token?: boolean;
  /** Whether the committed Compose file runs the agent (what the server has after a deploy). */
  committed: boolean;
  /** Why GitHub could not tell, and that the committed files decided instead. */
  warning?: string;
}

/**
 * Where the agent's token of `plan`'s environment is, by name only (its value is never read):
 * in the deploy job's GitHub environment (`githubEnvironment`) when it has one, and in the
 * repository, GitHub's fallback for a missing environment secret.
 */
export async function agentTokenPlaces(
  github: Pick<AgentGitHub, "owner" | "repo"> & {
    api: Pick<AgentGitHub["api"], "actionsSecretExists" | "environmentSecretExists">;
  },
  plan: DeployPlan,
  /** Another token the deploy job reads the same way: the game agent's. */
  secret: string = AGENT_TOKEN_SECRET,
): Promise<{ name: string; environment?: string }[]> {
  const { api, owner, repo } = github;
  const name = deploySecretName(plan, secret);
  const environment = githubEnvironment(plan);
  const places: { name: string; environment?: string }[] = [];
  if (
    environment !== undefined &&
    (await api.environmentSecretExists(owner, repo, environment, name))
  ) {
    places.push({ name, environment });
  }
  if (await api.actionsSecretExists(owner, repo, name)) places.push({ name });
  return places;
}

/**
 * Why `url` (the repository variable {@link AGENT_URL_VARIABLE}) can't be the dashboard's address
 * (FR-4021): only a `wss://` URL with a host and no user name or password is; undefined then. The
 * reason never repeats the value, which may hold credentials.
 */
function badUrl(url: string): string | undefined {
  try {
    const { protocol, hostname, username, password } = new URL(url);
    if (protocol === "wss:" && hostname !== "" && username === "" && password === "") {
      return undefined;
    }
  } catch {
    // Not a URL at all: refused below.
  }
  return `The repository variable ${AGENT_URL_VARIABLE} is not a wss:// address with a host and no user name or password, so OpsCrew installs no agent for the dashboard and changes nothing else for it. Set ${AGENT_URL_VARIABLE} to the dashboard's address, such as wss://app.opscrew.dev/agent, then run \`opscrew provision\` again.`;
}

/**
 * Stops while OpsCrew's agent for the dashboard and another environment's game agent would get the
 * same secret of GitHub's as their token (#642): the app `game`'s `OPSCREW_GAME_AGENT_TOKEN` is
 * also the name of the game agent's of the first app's prod. The dashboard or the owner stores
 * both, so OpsCrew looks by name where each deploy job finds its own: only the same place is a
 * clash. `on`: the dashboard's agent runs for `plan`; another app's counts once it is deployed with
 * the agent in its committed files. A place GitHub doesn't let this token read stops nothing.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the secret and both; nothing was changed.
 */
export async function requireOwnAgentToken(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  github: Parameters<typeof agentTokenPlaces>[0],
  on: boolean,
): Promise<void> {
  const game = gameServerAgentOf(plan) !== undefined;
  if (!on && !game) return;
  const { app, environment, root } = deps.paths;
  const self = { ...(app === undefined ? {} : { app }), environment };
  /** The dashboard's agent of `live` and the game agent of `played` read one secret. */
  const shared = async (live: DeployPlan, played: DeployPlan): Promise<boolean> => {
    const name = deploySecretName(live, AGENT_TOKEN_SECRET);
    if (name !== deploySecretName(played, GAME_AGENT_TOKEN_SECRET)) return false;
    try {
      // A job reads its GitHub environment's secret before the repository's.
      const [one] = await agentTokenPlaces(github, live);
      const [two] = await agentTokenPlaces(github, played, GAME_AGENT_TOKEN_SECRET);
      return one !== undefined && two !== undefined && one.environment === two.environment;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      return false;
    }
  };
  for (const other of await othersOf(deps.paths, self, { deployed: true, lenient: true })) {
    if (other.plan === undefined || !hasDeployment(other.plan)) continue;
    if (on && gameServerAgentOf(other.plan) !== undefined && (await shared(plan, other.plan))) {
      throw sharedSecretError(self, other, deploySecretName(plan, AGENT_TOKEN_SECRET));
    }
    if (game && (await composeHasAgent(root, other.plan)) && (await shared(other.plan, plan))) {
      throw sharedSecretError(self, other, deploySecretName(other.plan, AGENT_TOKEN_SECRET));
    }
  }
}

/** The Compose project of the committed `compose.yaml` runs the agent's service. */
async function composeHasAgent(root: string, plan: DeployPlan): Promise<boolean> {
  const text = await readTextIfExists(join(root, runtimeDir(plan), "compose.yaml"));
  if (text === undefined) return false;
  try {
    const compose = parse(text) as { services?: Record<string, unknown> } | null;
    return compose?.services?.[AGENT_SERVICE] !== undefined;
  } catch {
    return false;
  }
}

/**
 * The committed deploy workflow has the agent's lines, its restart or its removal (both name the
 * agent's proxy), so a deploy without the agent must remove it and its `agent.env` (FR-4018).
 */
async function workflowHasAgent(root: string, plan: DeployPlan): Promise<boolean> {
  const text = await readWorkflowScripts(plan, (path) => readTextIfExists(join(root, path)));
  return text?.includes(AGENT_PROXY_SERVICE) === true;
}

/**
 * Whether OpsCrew's agent for the dashboard runs for `plan`'s environment (ADR 0036, research R9),
 * the one answer for every caller that renders the deploy files:
 * - **`on`:** the environment has the agent's token ({@link agentTokenPlaces}) and the repository
 *   a valid {@link AGENT_URL_VARIABLE};
 * - **off** (`undefined`), with the reason: no token, no URL, a bad URL, or a target where the
 *   agent can't run (FR-4002: Portainer, this computer, a hosting account, a site, previews);
 * - **`removed`** instead of off on a server when the committed workflow has the agent's lines,
 *   so the next deploy removes the agent and its `agent.env`.
 *
 * Without `github` (no GitHub access) it keeps what the committed `compose.yaml` has: `on` with
 * the agent there, else `removed` or off as the workflow says. So does a GitHub read refused (a
 * token without Environments: Read, which an app with one environment needs nowhere else), with a
 * warning that says so. It reads the token's name only.
 */
export async function serverAgentOf(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  github?: AgentGitHub,
): Promise<ServerAgentState> {
  const { root } = deps.paths;
  const name = deploySecretName(plan, AGENT_TOKEN_SECRET);
  const where = agentUnavailable(plan);
  if (where !== undefined) {
    const token =
      github === undefined
        ? false
        : await agentTokenPlaces(github, plan).then(
            (places) => places.length > 0,
            () => false,
          );
    return {
      serverAgent: undefined,
      committed: false,
      ...(github !== undefined ? { token } : {}),
      ...(token
        ? {
            reason: `This environment has the dashboard's token for OpsCrew's agent (${name}), but the agent runs only on the app's server, a server OpsCrew created or one you own, so OpsCrew installs none ${where}. The dashboard keeps reading the app's logs through GitHub Actions.`,
          }
        : {}),
    };
  }
  const committed = await composeHasAgent(root, plan);
  const off = async (
    more: Pick<ServerAgentState, "reason" | "token" | "warning"> = {},
  ): Promise<ServerAgentState> => ({
    serverAgent: committed || (await workflowHasAgent(root, plan)) ? "removed" : undefined,
    committed,
    ...more,
  });
  const offline = (more: Pick<ServerAgentState, "warning"> = {}) =>
    committed ? Promise.resolve({ serverAgent: "on" as const, committed, ...more }) : off(more);
  if (github === undefined) return offline();
  let token: boolean;
  let url: string | undefined;
  try {
    token = (await agentTokenPlaces(github, plan)).length > 0;
    url = token
      ? await github.api.getRepoVariable(github.owner, github.repo, AGENT_URL_VARIABLE)
      : undefined;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return offline({
      warning: `OpsCrew could not read from GitHub whether this environment has the dashboard's token for OpsCrew's agent (${name}), so the agent stays as the committed files have it: ${error.message}`,
    });
  }
  if (!token) {
    return off({
      token,
      reason: `This environment has no token for OpsCrew's agent (${name}), so OpsCrew installs no agent for the dashboard.`,
    });
  }
  if (url === undefined) {
    return off({
      token,
      reason: `This environment has the dashboard's token for OpsCrew's agent (${name}), but the repository has no variable ${AGENT_URL_VARIABLE}, so OpsCrew installs no agent. Set ${AGENT_URL_VARIABLE} to the dashboard's wss:// address, then run \`opscrew provision\` again.`,
    });
  }
  const bad = badUrl(url);
  if (bad !== undefined) return off({ token, reason: bad });
  return { serverAgent: "on", token, committed };
}

/**
 * {@link serverAgentOf}'s `serverAgent` for a render that only compares or previews
 * (`opscrew_render`, drift): on the app's server only, GitHub asked through what `github`
 * resolves (undefined: no access).
 */
export async function previewServerAgent(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  github: () => Promise<AgentGitHub | undefined>,
): Promise<RenderContext["serverAgent"]> {
  if (agentUnavailable(plan) !== undefined) return undefined;
  return (await serverAgentOf(deps, plan, await github())).serverAgent;
}

/**
 * Without the agent (`removed`, or off): its committed files (`<runtimeDir>/agent/`, the script
 * and its proxy's settings) taken out of the working copy, so the deploy-setup pull request shows
 * their deletion beside the Compose file's (as provision's other files that go, the pull request
 * is their approval). Returns the removed paths, relative, for the commit; none with the agent on.
 */
export async function removeAgentFiles(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
  agent: Pick<ServerAgentState, "serverAgent">,
): Promise<string[]> {
  if (agent.serverAgent === "on") return [];
  const folder = `${runtimeDir(plan)}/agent`;
  const paths = await trackedFiles(deps, [folder]);
  for (const path of paths) await rm(join(deps.paths.root, path), { force: true });
  // The folder too once it is empty; a file of the user's there keeps it.
  if (paths.length > 0) await rmdir(join(deps.paths.root, folder)).catch(() => undefined);
  return paths;
}

/**
 * Says why the agent stays off when the environment has its token (a Portainer target, a bad URL),
 * and when GitHub could not be read.
 */
export function reportServerAgent(
  deps: Pick<PhaseDeps, "reporter">,
  agent: ServerAgentState,
): void {
  if (agent.warning !== undefined) deps.reporter.warn(agent.warning);
  if (agent.token === true && agent.reason !== undefined) deps.reporter.warn(agent.reason);
}

/**
 * The deploy-setup pull request's paragraph when this run adds the agent (on, and the committed
 * Compose file has none) or removes it (`removed`, and the committed Compose file has it): what it
 * does, what it can't, its 96 MB and the guide. Undefined otherwise.
 */
export function agentPullRequestParagraph(agent: ServerAgentState): string | undefined {
  const what = `OpsCrew's agent opens one outbound connection to the dashboard and sends it the app's logs, its containers' state and each deploy's progress, with the app's secrets masked. It can't change anything on the server: it has no shell and runs no command, its Docker proxy lets it only read this app's containers, and nothing on the server listens for the dashboard. It takes up to ${AGENT_TOTAL_MEMORY_MB} MB of the server's memory (${AGENT_MEMORY_MB} MB for the agent, ${AGENT_PROXY_MEMORY_MB} MB for its proxy). More: ${AGENT_GUIDE}`;
  if (agent.serverAgent === "on" && !agent.committed) {
    return `**OpsCrew's agent for the dashboard:** this environment has the dashboard's token and the repository its \`${AGENT_URL_VARIABLE}\`, so this pull request adds the agent (\`${AGENT_SERVICE}\`) and its read-only Docker proxy (\`${AGENT_PROXY_SERVICE}\`) to the app's Compose project. ${what}`;
  }
  if (agent.serverAgent === "removed" && agent.committed) {
    return `**OpsCrew's agent for the dashboard goes:** this environment no longer has both the dashboard's token and a valid \`${AGENT_URL_VARIABLE}\`, so this pull request removes the agent (\`${AGENT_SERVICE}\`) and its proxy (\`${AGENT_PROXY_SERVICE}\`) with their files. The next deploy removes their containers on the server and deletes the agent's files there, its token file (\`agent.env\`) with them, which frees their memory. ${what}`;
  }
  return undefined;
}
