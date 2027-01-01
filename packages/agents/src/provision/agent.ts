import { rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubClient } from "@opscrew/connector-github";
import type {
  GitPlatformClient,
  GitPlatformDefinition,
  GitPlatformRemote,
} from "@opscrew/contracts";
import { isUserFacingError, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  AGENT_MEMORY_MB,
  AGENT_PROXY_MEMORY_MB,
  AGENT_PROXY_SERVICE,
  AGENT_SERVICE,
  AGENT_URL_VARIABLE,
  agentSecret,
  agentUnavailable,
  agentVariables,
  deploySecretName,
  gameAgentSecret,
  githubEnvironment,
  PIPELINES,
  type RenderContext,
  runtimeDir,
} from "@opscrew/iac-templates";
import { type DeployPlan, gameServerAgentOf, secretsOnServer } from "@opscrew/plan-schema";
import { type AppEnvironmentPlan, environmentText, othersOf, selfOf } from "../apps/names";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { hasDeployment } from "../shared";
import { trackedFiles } from "../shared/github";
import { readWorkflowScripts } from "../shared/workflow-scripts";
import { agentConnectionHere, SERVER_AGENT } from "./agent-values";
import { composeHasAgent, platformScope } from "./shared-secrets";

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

/** The same reads from another Git host, through its typed client (#667). */
export interface AgentPlatform {
  platform: Pick<GitPlatformDefinition, "displayName">;
  remote: GitPlatformRemote;
  client: Pick<GitPlatformClient, "secretExists" | "readVariable">;
}

/** Where the plan's Git host answers for the agent. */
export type AgentSource = AgentGitHub | AgentPlatform;

/** The Git host's reads that say where a token is, by its name. */
type TokenSource =
  | (Pick<AgentGitHub, "owner" | "repo"> & {
      api: Pick<AgentGitHub["api"], "actionsSecretExists" | "environmentSecretExists">;
    })
  | AgentPlatform;

const hostName = (source: TokenSource): string =>
  "client" in source ? source.platform.displayName : "GitHub";

/** Whether OpsCrew's agent runs for a plan's environment, and why not. */
export interface ServerAgentState {
  /** What rendering gets (`RenderContext.serverAgent`); `undefined` is off. */
  serverAgent: RenderContext["serverAgent"];
  /** Why the agent is off, in plain words with what to do; absent when it is on. */
  reason?: string;
  /** Why it goes, as a clause for the pull request, when it has a token and a URL to go on with. */
  gone?: string;
  /** Whether the environment has the agent's token; absent without access to the Git host. */
  token?: boolean;
  /** The Git host has the token where this environment's deploy doesn't look, as `reason` says. */
  misplaced?: true;
  /** Whether the committed Compose file runs the agent (what the server has after a deploy). */
  committed: boolean;
  /** Why the Git host could not tell, and that the committed files decided instead. */
  warning?: string;
}

/**
 * Where the agent's token of `plan`'s environment is, by name only (its value is never read). On
 * GitHub: in the deploy job's GitHub environment (`githubEnvironment`) when it has one, and in the
 * repository, GitHub's fallback for a missing environment secret. On another host: with the
 * environment's deploy secrets (`platformScope`), the repository's on Forgejo and Gitea.
 * @throws OpsCrewError when the host doesn't say.
 */
export async function agentTokenPlaces(
  source: TokenSource,
  plan: DeployPlan,
  /** Another token the deploy job reads the same way: the game agent's (`gameAgentSecret`). */
  secret: string = agentSecret(plan),
): Promise<{ name: string; environment?: string }[]> {
  const name = deploySecretName(plan, secret);
  if ("client" in source) {
    const environment = platformScope(plan);
    const scoped = environment === undefined ? {} : { environment };
    const there = await source.client.secretExists(source.remote, name, { ...scoped, sure: true });
    return there ? [{ name, ...scoped }] : [];
  }
  const { api, owner, repo } = source;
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
 * The dashboard's address ({@link AGENT_URL_VARIABLE}), or `undefined` when the host has none for
 * `plan`'s deploy.
 */
async function agentUrl(source: AgentSource, plan: DeployPlan): Promise<string | undefined> {
  if (!("client" in source)) {
    return source.api.getRepoVariable(source.owner, source.repo, AGENT_URL_VARIABLE);
  }
  const { client, remote } = source;
  if (client.readVariable === undefined) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `OpsCrew can't read variables from ${hostName(source)}, so it can't check ${AGENT_URL_VARIABLE}.`,
    );
  }
  const environment = platformScope(plan);
  return client.readVariable(
    remote,
    AGENT_URL_VARIABLE,
    environment === undefined ? {} : { environment },
  );
}

/**
 * What GitLab, say, calls a variable for every environment, when `has` finds one there: OpsCrew
 * looks in the deploy's own environment only, so its owner sees a variable OpsCrew says is missing.
 * Undefined where the host has no such place, nothing is there or it doesn't say.
 */
async function forEveryEnvironment(
  plan: DeployPlan,
  has: () => Promise<boolean>,
): Promise<string | undefined> {
  const { everyEnvironment } = PIPELINES[plan.cicd.provider];
  if (everyEnvironment === undefined) return undefined;
  try {
    return (await has()) ? everyEnvironment : undefined;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/**
 * Why `url` (the repository variable {@link AGENT_URL_VARIABLE}) can't be the dashboard's address
 * (FR-4021): only a `wss://` URL with a host and no user name or password is; undefined then. The
 * reason never repeats the value, which may hold credentials.
 */
function badUrl(url: string, source: AgentSource): string | undefined {
  try {
    const { protocol, hostname, username, password } = new URL(url);
    if (protocol === "wss:" && hostname !== "" && username === "" && password === "") {
      return undefined;
    }
  } catch {
    // Not a URL at all: refused below.
  }
  return `The ${"client" in source ? "" : "repository "}variable ${AGENT_URL_VARIABLE} is not a wss:// address with a host and no user name or password, so OpsCrew installs no agent for the dashboard and changes nothing else for it. Set ${AGENT_URL_VARIABLE} to the dashboard's address, such as wss://app.opscrew.dev/agent, then run \`opscrew provision\` again.`;
}

/**
 * The other app or environment whose game agent reads the repository secret in `places`, the only
 * token the Git host has for the dashboard's agent of `plan`'s environment: the app `game`'s
 * `OPSCREW_GAME_AGENT_TOKEN` is also the name of the game agent's of the first app's prod (#642).
 */
async function gameAgentsToken(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  source: TokenSource,
  places: readonly { name: string; environment?: string }[],
): Promise<(AppEnvironmentPlan & { plan: DeployPlan }) | undefined> {
  // A job reads its environment's secret before the repository's.
  const [read] = places;
  if (read === undefined || read.environment !== undefined) return undefined;
  for (const other of await othersOf(deps.paths, selfOf(deps), { deployed: true, lenient: true })) {
    const played = other.plan;
    if (
      played === undefined ||
      !hasDeployment(played) ||
      // Its token is on its own server.
      secretsOnServer(played) ||
      gameServerAgentOf(played) === undefined ||
      deploySecretName(played, gameAgentSecret(played)) !==
        deploySecretName(plan, agentSecret(plan))
    ) {
      continue;
    }
    const [its] = await agentTokenPlaces(source, played, gameAgentSecret(played));
    if (its !== undefined && its.environment === undefined) return { ...other, plan: played };
  }
  return undefined;
}

/**
 * How two apps get the token `name` each in a place of its own: in the GitHub environment of either
 * deploy job, whose secret a job reads before the repository's; none where GitHub has none for them,
 * nor on another host, which keeps them per environment already or has no environments.
 */
function ownTokenPlaces(
  source: TokenSource,
  name: string,
  entries: readonly (AppEnvironmentPlan & { plan: DeployPlan })[],
) {
  return entries.flatMap((entry) => {
    const environment = "client" in source ? undefined : githubEnvironment(entry.plan);
    return environment === undefined
      ? []
      : [`that of ${environmentText(entry)} as ${name} in the GitHub environment ${environment}`];
  });
}

/**
 * Stops while the game agent of `plan`'s environment and the dashboard's agent another environment
 * runs, by its committed files, would get the same secret of the Git host as their token (#642). The
 * dashboard or the owner stores both, so OpsCrew looks by name where each deploy job finds its
 * own: only the same place is a clash. The other way round, {@link serverAgentOf} leaves the
 * dashboard's agent out. A place the host doesn't let this token read stops nothing.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the secret and both; nothing was changed.
 */
export async function requireOwnGameAgentToken(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  source: TokenSource,
): Promise<void> {
  if (gameServerAgentOf(plan) === undefined || secretsOnServer(plan)) return;
  const { root } = deps.paths;
  const self = { ...selfOf(deps), plan };
  const name = deploySecretName(plan, gameAgentSecret(plan));
  for (const other of await othersOf(deps.paths, self, { deployed: true, lenient: true })) {
    const live = other.plan;
    if (
      live === undefined ||
      !hasDeployment(live) ||
      secretsOnServer(live) ||
      deploySecretName(live, agentSecret(live)) !== name ||
      !(await composeHasAgent(root, live))
    ) {
      continue;
    }
    let same: boolean;
    try {
      const [one] = await agentTokenPlaces(source, live);
      const [two] = await agentTokenPlaces(source, plan, gameAgentSecret(plan));
      same = one !== undefined && two !== undefined && one.environment === two.environment;
    } catch (error) {
      if (!isUserFacingError(error)) throw error;
      same = false;
    }
    if (!same) continue;
    const apart = ownTokenPlaces(source, name, [self, { ...other, plan: live }]);
    const again = async (entry: AppEnvironmentPlan) =>
      `\`opscrew provision${await commandFlags(root, entry.environment, entry.app)}\``;
    const flags = await commandFlags(root, other.environment, other.app);
    // Without the dashboard's agent there, once this game agent runs with the secret; else apart.
    const without = hasDeployment(plan)
      ? `To go on without the dashboard's agent of ${environmentText(other)}, run ${await again(other)}, which leaves it out while the secret is this game agent's, merge its pull request, then run ${await again(self)}.`
      : `Give ${environmentText(other)} another key or environment name, whose secret has another name: \`opscrew destroy${flags}\` deletes what runs there, so take a snapshot first.`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The game agent of ${environmentText(self)} and the dashboard's agent of ${environmentText(other)} both read their token from the secret ${name}, in the same place, so one would get the other's. Nothing was changed.`,
      {
        hint:
          apart.length === 0
            ? without
            : `Store each agent's own token apart: ${apart.join(", and ")}.${apart.length > 1 ? ` Delete the repository secret ${name} once both are there.` : " The repository secret stays the other one's."} Then run ${await again(self)}. ${without.replace(/^./, (first) => `Or: ${first.toLowerCase()}`)}`,
      },
    );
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
 *   a valid {@link AGENT_URL_VARIABLE}; on Bitbucket one secured variable holds both, whose form
 *   the pipeline checks, since nothing can read it back;
 * - **off** (`undefined`), with the reason: no token, one that is another app's game agent's
 *   ({@link gameAgentsToken}), no URL, a bad URL, or a target where the agent can't run (FR-4002:
 *   Portainer, this computer, a hosting account, a site, previews);
 * - **`removed`** instead of off on a server when the committed workflow has the agent's lines,
 *   so the next deploy removes the agent and its `agent.env`.
 *
 * Without `source` (no access to the Git host) it keeps what the committed `compose.yaml` has: `on` with
 * the agent there, else `removed` or off as the workflow says. So does a read the host refused (a
 * token without Environments: Read, which an app with one environment needs nowhere else), with a
 * warning that says so. It reads the token's name only.
 */
export async function serverAgentOf(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  source?: AgentSource,
): Promise<ServerAgentState> {
  const { root } = deps.paths;
  const name = deploySecretName(plan, agentSecret(plan));
  const where = agentUnavailable(plan);
  if (where !== undefined) {
    const token =
      source === undefined
        ? false
        : await agentTokenPlaces(source, plan).then(
            (places) => places.length > 0,
            () => false,
          );
    return {
      serverAgent: undefined,
      committed: false,
      ...(source !== undefined ? { token } : {}),
      ...(token
        ? {
            reason: `This environment has the dashboard's token for OpsCrew's agent (${name}), but the agent runs only on the app's server, a server OpsCrew created or one you own, so OpsCrew installs none ${where}.${(source !== undefined && "client" in source) || plan.mailServer !== undefined ? "" : " The dashboard keeps reading the app's logs through GitHub Actions."}`,
          }
        : {}),
    };
  }
  const committed = await composeHasAgent(root, plan);
  const off = async (
    more: Pick<ServerAgentState, "reason" | "token" | "misplaced" | "warning" | "gone"> = {},
  ): Promise<ServerAgentState> => ({
    serverAgent: committed || (await workflowHasAgent(root, plan)) ? "removed" : undefined,
    committed,
    ...more,
  });
  const offline = (more: Pick<ServerAgentState, "warning"> = {}) =>
    committed ? Promise.resolve({ serverAgent: "on" as const, committed, ...more }) : off(more);
  if (secretsOnServer(plan)) return agentOnServer(deps, plan, committed, off, source);
  if (source === undefined) return offline();
  const oneVariable = PIPELINES[plan.cicd.provider].pinsServerAddress;
  let token: boolean;
  let url: string | undefined;
  let game: Awaited<ReturnType<typeof gameAgentsToken>>;
  try {
    const places = await agentTokenPlaces(source, plan);
    token = places.length > 0;
    game = await gameAgentsToken(deps, plan, source, places);
    url = token && !oneVariable ? await agentUrl(source, plan) : undefined;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return offline({
      warning: `OpsCrew could not read from ${hostName(source)} whether this environment has the dashboard's token for OpsCrew's agent (${name}), so the agent stays as the committed files have it: ${error.message}`,
    });
  }
  const environment = platformScope(plan);
  if (!token) {
    const every =
      "client" in source
        ? await forEveryEnvironment(plan, () =>
            source.client.secretExists(source.remote, name, { sure: true }),
          )
        : undefined;
    if (every !== undefined) {
      return off({
        token,
        misplaced: true,
        reason: `${hostName(source)} has the variable ${name} for the environment ${every}, but OpsCrew looks for the token of the dashboard's agent only in this app's own environment, ${environment}, so it installs no agent. If the token is this app's, set the variable's environment to ${environment}, and that of ${AGENT_URL_VARIABLE} too, then run \`opscrew provision\` again.`,
      });
    }
    return off({
      token,
      reason: `This environment has no token for OpsCrew's agent (${name}), so OpsCrew installs no agent for the dashboard.`,
    });
  }
  if (game !== undefined) {
    const [own] = ownTokenPlaces(source, name, [{ ...selfOf(deps), plan }]);
    const [its] = ownTokenPlaces(source, name, [game]);
    return off({
      token,
      gone: `the only token for it is the repository secret \`${name}\`, which the game agent of ${environmentText(game)} also reads`,
      reason: `The repository secret ${name} is also read by the game agent of ${environmentText(game)}, so OpsCrew installs no agent for the dashboard with it for ${environmentText(selfOf(deps))}. If this app is connected to the dashboard, ${
        own !== undefined
          ? `store its own token apart, ${own}`
          : its !== undefined
            ? `store the game agent's token apart, ${its}, and this app's as the repository secret`
            : `it needs another key or environment name: ${hostName(source)} has no environments here that would keep the two apart`
      }, then run \`opscrew provision\` again.`,
    });
  }
  if (oneVariable) return { serverAgent: "on", token, committed };
  if (url === undefined) {
    if ("client" in source) {
      const { client, remote } = source;
      const every = await forEveryEnvironment(
        plan,
        async () => (await client.readVariable?.(remote, AGENT_URL_VARIABLE)) !== undefined,
      );
      const inOwn = environment === undefined ? "" : `, for the environment ${environment}`;
      return off({
        token,
        reason: `This environment has the dashboard's token for OpsCrew's agent (${name}), but not the dashboard's address, so OpsCrew installs no agent. Its deploy reads both from ${PIPELINES[plan.cicd.provider].valuesPlace(agentVariables(plan))}${inOwn}. ${
          every === undefined
            ? `Set ${AGENT_URL_VARIABLE} there to the dashboard's wss:// address`
            : `${AGENT_URL_VARIABLE} is there for the environment ${every} only: set its environment to ${environment}`
        }, then run \`opscrew provision\` again.`,
      });
    }
    return off({
      token,
      reason: `This environment has the dashboard's token for OpsCrew's agent (${name}), but the repository has no variable ${AGENT_URL_VARIABLE}, so OpsCrew installs no agent. Set ${AGENT_URL_VARIABLE} to the dashboard's wss:// address, then run \`opscrew provision\` again.`,
    });
  }
  const bad = badUrl(url, source);
  if (bad !== undefined) return off({ token, reason: bad });
  return { serverAgent: "on", token, committed };
}

/**
 * {@link serverAgentOf} where the deploy reads the address and the token on the app's own server
 * (`environment.secrets: server`): by what this computer keeps of them. With neither known here the
 * committed files decide, since the server may have both from another computer.
 */
async function agentOnServer(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  committed: boolean,
  off: (
    more: Pick<ServerAgentState, "reason" | "token" | "misplaced">,
  ) => Promise<ServerAgentState>,
  source: AgentSource | undefined,
): Promise<ServerAgentState> {
  const here = await agentConnectionHere(deps, SERVER_AGENT);
  if (here === "whole") return { serverAgent: "on", token: true, committed };
  const { root, environment, app } = deps.paths;
  const set = (name: string) => `\`opscrew values set${flags} ${name}\``;
  const flags = await commandFlags(root, environment, app);
  if (typeof here === "object") {
    return off({
      token: true,
      reason: `OpsCrew's agent needs both the dashboard's address and its token, and this computer doesn't have ${here.missing}, so OpsCrew installs no agent. Run ${set(here.missing)}, then run \`opscrew provision${flags}\` again.`,
    });
  }
  if (here === "unknown" && committed) return { serverAgent: "on", committed };
  const atHost =
    here === "unknown" && source !== undefined
      ? await agentTokenPlaces(source, plan).then(
          (places) => places.length > 0,
          () => false,
        )
      : false;
  return off({
    token: false,
    ...(atHost ? { misplaced: true } : {}),
    reason:
      atHost && source !== undefined
        ? `${hostName(source)} has the dashboard's token for OpsCrew's agent, but this environment's deploy reads it on the app's own server (environment.secrets: server), so OpsCrew installs no agent. Run ${set(SERVER_AGENT.url)} and ${set(SERVER_AGENT.token)} with the values the dashboard shows, then run \`opscrew provision${flags}\` again.`
        : "This environment has no address and token for OpsCrew's agent, so OpsCrew installs no agent for the dashboard.",
  });
}

/**
 * {@link serverAgentOf}'s `serverAgent` for a render that only compares or previews
 * (`opscrew_render`, drift): on the app's server only, the Git host asked through what `source`
 * resolves (undefined: no access).
 */
export async function previewServerAgent(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  source: () => Promise<AgentSource | undefined>,
): Promise<RenderContext["serverAgent"]> {
  if (agentUnavailable(plan) !== undefined) return undefined;
  return (await serverAgentOf(deps, plan, await source())).serverAgent;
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
 * Says why the agent stays off when the environment has its token (a Portainer target, a bad URL) or
 * the token is where the deploy doesn't look, and when the Git host could not be read.
 */
export function reportServerAgent(
  deps: Pick<PhaseDeps, "reporter">,
  agent: ServerAgentState,
): void {
  if (agent.warning !== undefined) deps.reporter.warn(agent.warning);
  if ((agent.token === true || agent.misplaced === true) && agent.reason !== undefined) {
    deps.reporter.warn(agent.reason);
  }
}

/**
 * The deploy-setup pull request's paragraph when this run adds the agent (on, and the committed
 * Compose file has none) or removes it (`removed`, and the committed Compose file has it): what it
 * does, what it can't, its 96 MB and the guide. Undefined otherwise. `stored`, on another host than
 * GitHub or with the deploy secrets on the app's server, names what its deploy reads the address and the
 * token from (`agentVariables`).
 */
export function agentPullRequestParagraph(
  agent: ServerAgentState,
  stored?: readonly string[],
): string | undefined {
  const both =
    stored === undefined
      ? undefined
      : `the dashboard's address and token (${stored.map((name) => `\`${name}\``).join(" and ")})`;
  const what = `OpsCrew's agent opens one outbound connection to the dashboard and sends it the app's logs, its containers' state and each deploy's progress, with the app's secrets masked. It can't change anything on the server: it has no shell and runs no command, its Docker proxy lets it only read this app's containers, and nothing on the server listens for the dashboard. It takes up to ${AGENT_TOTAL_MEMORY_MB} MB of the server's memory (${AGENT_MEMORY_MB} MB for the agent, ${AGENT_PROXY_MEMORY_MB} MB for its proxy). More: ${AGENT_GUIDE}`;
  if (agent.serverAgent === "on" && !agent.committed) {
    return `**OpsCrew's agent for the dashboard:** this environment has ${both ?? `the dashboard's token and the repository its \`${AGENT_URL_VARIABLE}\``}, so this pull request adds the agent (\`${AGENT_SERVICE}\`) and its read-only Docker proxy (\`${AGENT_PROXY_SERVICE}\`) to the app's Compose project. ${what}`;
  }
  if (agent.serverAgent === "removed" && agent.committed) {
    return `**OpsCrew's agent for the dashboard goes:** ${agent.gone ?? (both === undefined ? `this environment no longer has both the dashboard's token and a valid \`${AGENT_URL_VARIABLE}\`` : `this environment no longer has ${both}`)}, so this pull request removes the agent (\`${AGENT_SERVICE}\`) and its proxy (\`${AGENT_PROXY_SERVICE}\`) with their files. The next deploy removes their containers on the server and deletes the agent's files there, its token file (\`agent.env\`) with them, which frees their memory. ${what}`;
  }
  return undefined;
}
