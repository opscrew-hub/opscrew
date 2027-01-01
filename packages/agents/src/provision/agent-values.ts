/**
 * The address and the token of the dashboard's agents where the plan keeps its deploy secrets on the
 * app's own server (`environment.secrets: server`, feature 122): the server's agent's and the game
 * agent's. Nothing at the Git host holds them then, so `opscrew values set` takes them.
 *
 * They are no values of the app's: OpsCrew keeps them in its home on this computer (0600) and in the
 * recovery copy, and writes them to the store on the server with the other deploy secrets.
 */
import { join } from "node:path";
import { listText, OpsCrewError, writeFileAtomic } from "@opscrew/core";
import {
  AGENT_TOKEN_SECRET,
  AGENT_URL_VARIABLE,
  agentUnavailable,
  GAME_AGENT_TOKEN_PATTERN,
  GAME_AGENT_TOKEN_SECRET,
  GAME_AGENT_URL_VARIABLE,
  NATIVE_GAME_URL_PATTERN,
} from "@opscrew/iac-templates";
import { type DeployPlan, gameServerAgentOf, secretsOnServer } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { refreshFolderRecoveryCopy } from "../secrets/copy";
import { AGENT_VALUES_FILE } from "../shared/agent-values-file";
import { readValidJson } from "../shared/files";
import { keptStoreVersion } from "../shared/secret-dates";
import type { AppValueRow } from "../values";
import {
  approveServerSecrets,
  lookAtServerSecrets,
  type ServerSecretsServices,
} from "./server-secrets";

/** An agent of the dashboard's: what its connection is called in the store, and the form of each. */
export interface DashboardAgent {
  /** As a sentence names it. */
  title: string;
  url: string;
  token: string;
  tokenPattern: RegExp;
  /** Whether `plan`'s app can have it. */
  of: (plan: DeployPlan) => boolean;
}

/** OpsCrew's agent on the app's server. */
export const SERVER_AGENT: DashboardAgent = {
  title: "OpsCrew's agent",
  url: AGENT_URL_VARIABLE,
  token: AGENT_TOKEN_SECRET,
  tokenPattern: /^[!-~]+$/,
  of: (plan) => agentUnavailable(plan) === undefined,
};

/** The agent of the app's game. */
export const GAME_AGENT: DashboardAgent = {
  title: "the game agent",
  url: GAME_AGENT_URL_VARIABLE,
  token: GAME_AGENT_TOKEN_SECRET,
  tokenPattern: new RegExp(GAME_AGENT_TOKEN_PATTERN),
  of: (plan) => gameServerAgentOf(plan) !== undefined,
};

const AGENTS = [SERVER_AGENT, GAME_AGENT] as const;
const NAMES = AGENTS.flatMap(({ url, token }) => [url, token]);
const agentOf = (name: string) => AGENTS.find(({ url, token }) => name === url || name === token);

/** By name: a value, or `null` for one the user removed; one that isn't there is unknown here. */
const StoredSchema = z.partialRecord(z.enum(NAMES as [string, ...string[]]), z.string().nullable());
export type StoredAgentValues = Readonly<Record<string, string | null | undefined>>;

type Deps = Pick<PhaseDeps, "paths" | "redactor">;

const fileOf = ({ paths }: Pick<PhaseDeps, "paths">) =>
  join(paths.projectHomeDir, AGENT_VALUES_FILE);

/** What this computer knows of the agents' connections, each value registered with the redactor. */
export async function readAgentValues(deps: Deps): Promise<StoredAgentValues> {
  const stored = (await readValidJson(fileOf(deps), StoredSchema)) ?? {};
  for (const value of Object.values(stored)) {
    if (typeof value === "string") deps.redactor.addLiteral(value, "agent-value");
  }
  return stored;
}

/**
 * What this computer knows of `agent`'s connection, without a value: `whole`, `none` (the user removed
 * it), `unknown`, or the name of the one that is missing.
 */
export async function agentConnectionHere(
  deps: Pick<PhaseDeps, "paths">,
  agent: DashboardAgent,
): Promise<"whole" | "none" | "unknown" | { missing: string }> {
  const stored: StoredAgentValues = (await readValidJson(fileOf(deps), StoredSchema)) ?? {};
  const names = [agent.url, agent.token];
  const missing = names.filter((name) => typeof stored[name] !== "string");
  if (missing.length === 0) return "whole";
  if (missing.length === 1) return { missing: missing[0] as string };
  return names.some((name) => stored[name] === null) ? "none" : "unknown";
}

/** Why `value` can't be `name`'s, without showing it; `undefined` when it can. */
function valueIssue(name: string, value: string): string | undefined {
  const agent = agentOf(name);
  if (agent?.url === name) {
    return new RegExp(NATIVE_GAME_URL_PATTERN).test(value)
      ? undefined
      : "It has to be the dashboard's address: wss:// and a host, with no user name or password, such as wss://app.opscrew.dev/agent.";
  }
  return agent?.tokenPattern.test(value) === true
    ? undefined
    : `It doesn't look like a token the dashboard makes for ${agent?.title}. Copy it there again.`;
}

const setCommands = (names: readonly string[], flags: string) =>
  listText(names.map((name) => `\`opscrew values set${flags} ${name}\``));

const flagsOf = ({ paths: { root, environment, app } }: Pick<PhaseDeps, "paths">) =>
  commandFlags(root, environment, app);

/** What `opscrew values set|unset` changes of the agents' connections. */
export interface AgentValueChange {
  readonly set: readonly string[];
  readonly unset: readonly string[];
  readonly plain?: boolean | undefined;
  readonly redeploy?: boolean | undefined;
  readonly redeployNow?: boolean | undefined;
}

/** True when a change of `opscrew values` names one of them, for a plan that keeps them on its server. */
export function changesAgentValues(
  plan: DeployPlan,
  change: Pick<AgentValueChange, "set" | "unset">,
): boolean {
  return secretsOnServer(plan) && [...change.set, ...change.unset].some((name) => agentOf(name));
}

/**
 * Refuses a change of them before any value is asked for or read: together with the app's own values,
 * with a flag that means nothing here, or for an app without that agent.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export function checkAgentValueChange(plan: DeployPlan, change: AgentValueChange): void {
  const refuse = (message: string, hint: string) =>
    new OpsCrewError("INVALID_INPUT", `${message} Nothing was changed.`, { hint });
  const names = [...change.set, ...change.unset];
  const mine = names.filter((name) => agentOf(name) !== undefined);
  const others = names.filter((name) => agentOf(name) === undefined);
  if (others.length > 0) {
    throw refuse(
      `${listText(mine)} connect an agent to the dashboard and ${listText(others)} ${others.length === 1 ? "is a value" : "are values"} of the app's.`,
      "Set or remove the app's own values with a command of their own.",
    );
  }
  if (change.plain === true) {
    throw refuse(
      `${listText(mine)} never ${mine.length === 1 ? "goes" : "go"} into the plan, so --plain doesn't go with ${mine.length === 1 ? "it" : "them"}.`,
      "Leave --plain out.",
    );
  }
  if (change.redeploy === true || change.redeployNow === true) {
    const flag = change.redeployNow === true ? "--redeploy-now" : "--redeploy";
    throw refuse(
      `${flag} doesn't go with ${listText(mine)}: an agent the app doesn't run yet comes with \`opscrew provision\`.`,
      `Leave ${flag} out.`,
    );
  }
  for (const name of change.set) {
    const agent = agentOf(name);
    if (agent === undefined || agent.of(plan)) continue;
    throw refuse(
      `The plan's app has no place for ${agent.title}, so ${name} has no use.`,
      agent === GAME_AGENT
        ? "Give the game its agent in the plan first (gameServer.agent)."
        : `OpsCrew's agent doesn't run ${agentUnavailable(plan)}.`,
    );
  }
}

/** A plan keeps these on the server as soon as it has a whole set, which the first provision writes. */
async function wholeStore(
  deps: PhaseDeps,
  plan: DeployPlan,
  services: ServerSecretsServices | undefined,
): Promise<boolean> {
  if ((await keptStoreVersion(deps.paths)) === undefined) return false;
  return (await lookAtServerSecrets(deps, plan, services)).look.state === "whole";
}

/**
 * Keeps or removes the values on this computer, and on the app's server when it has the deploy secrets
 * already: that write's plan is approved before either. With `planOnly` it only shows what would change.
 * @throws OpsCrewError `INVALID_INPUT` for a value of another form, without showing it; those of
 * {@link approveServerSecrets}.
 */
export async function changeAgentValues(
  deps: PhaseDeps,
  plan: DeployPlan,
  change: {
    set: Readonly<Record<string, string>>;
    unset: readonly string[];
    planOnly?: boolean;
    services?: ServerSecretsServices | undefined;
  },
): Promise<void> {
  const { unset, planOnly = false, services } = change;
  for (const [name, value] of Object.entries(change.set)) {
    deps.redactor.addLiteral(value, "agent-value");
    const issue = valueIssue(name, value);
    if (issue !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${name} can't be used. ${issue} Nothing was changed.`,
      );
    }
  }
  const next: Record<string, string | null | undefined> = {
    ...(await readAgentValues(deps)),
    ...change.set,
    ...Object.fromEntries(unset.map((name) => [name, null])),
  };
  const flags = await flagsOf(deps);
  const names = [...Object.keys(change.set), ...unset];
  const setting = unset.length === 0;
  const { environment } = deps.paths;
  const onServer = await wholeStore(deps, plan, services);
  const store = onServer
    ? await approveServerSecrets(deps, plan, {
        values: knownAgentValues(plan, next),
        remove: unset,
        command: `opscrew values ${setting ? "set" : "unset"}${flags} ${names.join(" ")}`,
        phase: "provision",
        planOnly,
        // Not one of those a move takes from the Git host, whose agent keeps the connection it has.
        whileMoving: true,
        services,
      })
    : undefined;
  if (planOnly) {
    deps.reporter.info(
      `Would ${setting ? "keep" : "remove"} ${listText(names)} for ${environment} on this computer${onServer ? " and the app's server" : ""}. Nothing was changed.`,
    );
    return;
  }
  await writeFileAtomic(fileOf(deps), `${JSON.stringify(next)}\n`, { mode: 0o600 });
  await store?.first.write();
  await refreshFolderRecoveryCopy(deps, plan);
  const where = onServer ? "on this computer and the app's server" : "on this computer";
  if (!setting) {
    deps.reporter.success(
      `Removed ${listText(names)} of ${environment}${onServer ? " from this computer and the app's server" : " from this computer"}.`,
    );
    deps.reporter.info(
      `Run \`opscrew provision${flags}\`, which brings the app's files and the recovery copy in line. The agent runs with what it has until the next deploy; to end that now, revoke its token in the dashboard.`,
    );
    return;
  }
  deps.reporter.success(
    `Stored ${listText(names)} for ${environment} ${where}. ${names.length === 1 ? "It isn't" : "They aren't"} sent to the Git host.`,
  );
  const missing = [...new Set(names.map(agentOf))].flatMap((agent) =>
    agent === undefined
      ? []
      : [agent.url, agent.token].filter((name) => typeof next[name] !== "string"),
  );
  deps.reporter.info(
    missing.length > 0
      ? `The agent needs both its address and its token: run ${setCommands(missing, flags)} too, then \`opscrew provision${flags}\`.`
      : `Run \`opscrew provision${flags}\`: it adds the agent to the app where it isn't yet and updates the recovery copy. The next deploy gives the agent its connection.`,
  );
}

/** The values of `stored` that the agents of `plan`'s app read. */
function knownAgentValues(plan: DeployPlan, stored: StoredAgentValues): Record<string, string> {
  return Object.fromEntries(
    AGENTS.filter((agent) => agent.of(plan))
      .flatMap(({ url, token }) => [url, token])
      .flatMap((name) => {
        const value = stored[name];
        return typeof value === "string" ? [[name, value] as const] : [];
      }),
  );
}

/** Their rows of `opscrew values list`: whether each is set here, never the value. */
export async function agentValueRows(deps: Deps, plan: DeployPlan): Promise<AppValueRow[]> {
  if (!secretsOnServer(plan)) return [];
  const stored = await readAgentValues(deps);
  return AGENTS.filter((agent) => agent.of(plan)).flatMap(({ url, token }) =>
    [url, token]
      // An app without the agent needs no row for it.
      .filter(() => [url, token].some((name) => typeof stored[name] === "string"))
      .map((name) => ({
        name,
        secret: true,
        source: "user" as const,
        set: typeof stored[name] === "string",
      })),
  );
}

/**
 * Stops the first provision of a plan that moves its deploy secrets to the app's server while an agent
 * runs with a connection only the Git host has: nothing reads a secret back from there.
 * `connected` says whether the app runs `agent` or the Git host has its token.
 * @throws OpsCrewError `PHASE_PRECONDITION` with the commands; nothing was changed.
 */
export async function requireAgentValues(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  agent: DashboardAgent,
  connected: () => Promise<boolean>,
): Promise<void> {
  if (!secretsOnServer(plan) || !agent.of(plan)) return;
  if ((await keptStoreVersion(deps.paths)) !== undefined) return;
  const here = await agentConnectionHere(deps, agent);
  if (here === "whole" || here === "none") return;
  if (!(await connected())) return;
  const flags = await flagsOf(deps);
  const missing = typeof here === "object" ? [here.missing] : [agent.url, agent.token];
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${agent.title[0]?.toUpperCase()}${agent.title.slice(1)} of ${deps.paths.environment} is connected to the dashboard with values that only the Git host has, where OpsCrew can't read a secret back, and the plan now keeps the deploy secrets on the app's own server. Nothing was changed.`,
    {
      hint: `Run ${setCommands(missing, flags)} with the values the dashboard shows (it can make a new token), then run the command again. To go on without the agent: \`opscrew values unset${flags} ${agent.url} ${agent.token}\`.`,
    },
  );
}
