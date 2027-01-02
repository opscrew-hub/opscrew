/**
 * The move of an environment's deploy secrets between the Git host and the app's own server
 * (`environment.secrets: server`, feature 122, D7). Both sides have them until the pipeline in use reads
 * the new one:
 *
 * - **over:** `opscrew provision` writes the server's store, and the Git host keeps its copies. Once a
 *   deploy read the store (its marker there), the next `opscrew provision` offers to delete them.
 * - **back:** `opscrew provision` stores them at the Git host first, and the server keeps its set. Once
 *   the deploy branch's pipeline no longer reads it, the next `opscrew provision` offers to remove it.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isForbidden, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import {
  agentSecret,
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  gameAgentSecret,
  githubEnvironment,
  TUNNEL_DEPLOY_SECRETS,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  onGitHub,
  releasedByUser,
  secretsOnServer,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { credentialInventory } from "../rotate/inventory";
import { AGENT_VALUES_FILE } from "../shared/agent-values-file";
import {
  type AgentPlatform,
  type AgentSource,
  agentTokenPlaces,
  type ServerAgentState,
} from "./agent";
import { agentConnectionHere, type DashboardAgent, GAME_AGENT, SERVER_AGENT } from "./agent-values";
import type { GitHubSetup } from "./credentials";
import type { GitPlatformSetup } from "./git-platform";
import {
  atGitHost,
  deleteSecretAt,
  deployedOverSsh,
  forgetSecretAt,
  placeText,
  readSecretsRecord,
  type SecretPlace,
  secretsEnvironment,
} from "./secrets";
import {
  branchReadsStore,
  lookAtServerSecrets,
  movingBack,
  namesAtHost,
  recordedHostCopies,
  removeServerSecrets,
  type ServerSecretsWrite,
} from "./server-secrets";
import { platformScope, secretsOthersRead } from "./shared-secrets";

/** The plan's Git host, with the calls that name and delete its secrets. */
export type SecretHost =
  | Pick<GitHubSetup, "owner" | "repo" | "api" | "defaultBranch">
  | Pick<GitPlatformSetup, "platform" | "remote" | "client" | "defaultBranch">;

type HostReads = AgentSource;

const isPlatform = <T extends object>(host: T): host is Extract<T, { client: unknown }> =>
  "client" in host;
const hostName = (host: HostReads | SecretHost): string =>
  isPlatform(host) ? (host as AgentPlatform).platform.displayName : "GitHub";
const repositoryOf = (host: HostReads | SecretHost): string =>
  isPlatform(host)
    ? (host as AgentPlatform).remote.fullPath
    : `${(host as GitHubSetup).owner}/${(host as GitHubSetup).repo}`;

const flagsOf = ({ paths: { root, environment, app } }: Pick<PhaseDeps, "paths">) =>
  commandFlags(root, environment, app);

/** What the Git host still has of the secrets the plan keeps on the app's server. */
export interface HostCopies {
  places: SecretPlace[];
  /** The GitHub environment this token may not look into, if any. */
  unread?: string;
}

/**
 * The secrets of a plan with `environment.secrets: server` that the Git host still has, by name alone:
 * those its deploy read there before, those this computer's record names and the dashboard's agents'
 * tokens. Where no pipeline deploys the app, what a build read there too. Nothing for any other plan.
 * @throws OpsCrewError when the host doesn't say.
 */
export async function secretsLeftAtHost(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  host: HostReads,
): Promise<HostCopies> {
  if (!secretsOnServer(plan)) return { places: [] };
  const before = await atGitHost(deps, plan);
  const record = await readSecretsRecord(deps);
  const named = (names: readonly string[]) => names.map((name) => deploySecretName(plan, name));
  const stay = new Set(namesAtHost(plan));
  const names = [
    ...new Set([
      ...named(deploySecretNamesFor(deployedOverSsh(before))),
      ...(record?.repo === repositoryOf(host) ? record.names : []),
      ...named([
        agentSecret(plan),
        ...(gameServerAgentOf(plan) === undefined ? [] : [gameAgentSecret(plan)]),
      ]),
    ]),
  ]
    .filter((name) => !stay.has(name))
    .sort();
  const places: SecretPlace[] = [];
  if (isPlatform(host)) {
    const { client, remote } = host as AgentPlatform;
    const environment = platformScope(before);
    const scope = environment === undefined ? {} : { environment };
    for (const name of names) {
      if (await client.secretExists(remote, name, { ...scope, sure: true })) {
        places.push({ name, ...scope });
      }
    }
    return { places };
  }
  const { api, owner, repo } = host as Pick<GitHubSetup, "api" | "owner" | "repo">;
  for (const name of names) {
    if (await api.actionsSecretExists(owner, repo, name)) places.push({ name });
  }
  const environment = githubEnvironment(plan) ?? secretsEnvironment(before);
  if (environment === undefined) return { places };
  try {
    for (const name of names) {
      if (await api.environmentSecretExists(owner, repo, environment, name)) {
        places.push({ name, environment });
      }
    }
  } catch (error) {
    // A token without Environments: Read, which an app that never used one needs nowhere else.
    if (!isForbidden(error)) throw error;
    return { places, unread: environment };
  }
  return { places };
}

/** Those of `places`, the secrets `host` has of this environment, that another one also reads. */
const sharedAtHost = (
  deps: Pick<PhaseDeps, "paths">,
  host: SecretHost,
  places: readonly SecretPlace[],
) =>
  secretsOthersRead(
    deps,
    places,
    isPlatform(host)
      ? { repository: repositoryOf(host), placeOf: platformScope }
      : {
          repository: { owner: host.owner, repo: host.repo },
          placeOf: secretsEnvironment,
          github: host,
        },
  );

const among = (shared: readonly SecretPlace[], place: SecretPlace) =>
  shared.some((one) => one.name === place.name && one.environment === place.environment);

/**
 * {@link secretsLeftAtHost} without those that stay there on purpose, since another app or environment
 * also reads them: what the move off a pipeline still has to delete.
 */
export async function ownSecretsAtHost(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  host: SecretHost,
): Promise<HostCopies> {
  const left = await secretsLeftAtHost(deps, plan, host);
  const shared = await sharedAtHost(deps, host, left.places);
  return { ...left, places: left.places.filter((place) => !among(shared, place)) };
}

/** {@link ownSecretsAtHost} by name, from this computer's records alone; `undefined` without one. */
export async function ownRecordedCopies(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
): Promise<string[] | undefined> {
  const names = await recordedHostCopies(deps, plan);
  const record = await readSecretsRecord(deps);
  if (names === undefined || record === undefined) return undefined;
  const github = onGitHub(plan.cicd);
  const placeOf = github ? secretsEnvironment : platformScope;
  const [owner = "", repo = ""] = record.repo.split("/");
  // The record has names only, so each counts wherever this environment's secrets may have been.
  const scopes = new Set([undefined, record.environment, placeOf(await atGitHost(deps, plan))]);
  const places = names.flatMap((name) =>
    [...scopes].map((environment) => ({
      name,
      ...(environment === undefined ? {} : { environment }),
    })),
  );
  const shared = await secretsOthersRead(deps, places, {
    repository: github ? { owner, repo } : record.repo,
    placeOf,
  });
  return names.filter((name) => !shared.some((one) => one.name === name));
}

/** What the steps of a move get from the command that runs them. */
type MoveInput = Pick<ServerSecretsWrite, "command" | "phase" | "services">;

/**
 * Ends a move to the app's server: once a deploy has read the store, deletes what the Git host still
 * has of those secrets, after an approval that lists their names, and says which values to replace
 * (D9). Until then, and when the user refuses, they stay. Nothing for any other plan. Where no pipeline
 * deploys the app (`runner: none`), a release reads the server's alone, so they go without that wait.
 * @throws OpsCrewError `APPROVAL_REFUSED` there when the user refuses, and `PHASE_PRECONDITION` when
 * the host doesn't show all of them: the move stops, since the pipeline could still deploy.
 */
export async function removeHostCopies(
  deps: PhaseDeps,
  plan: DeployPlan,
  host: SecretHost,
  input: MoveInput,
): Promise<void> {
  if (!secretsOnServer(plan)) return;
  const name = hostName(host);
  const released = releasedByUser(plan);
  const { places, unread } = await secretsLeftAtHost(deps, plan, host);
  if (unread !== undefined && released) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew can't look into the GitHub environment ${unread} with this token, so it doesn't know whether deploy secrets are left there.`,
      { hint: 'Give the token "Environments: Read and write" for this repository.' },
    );
  }
  if (unread !== undefined) {
    deps.reporter.warn(
      `OpsCrew can't look into the GitHub environment ${unread} with this token, so it doesn't know whether deploy secrets are left there. Delete them there yourself once a deploy has worked.`,
    );
  }
  if (places.length === 0) return;
  const later = `run \`opscrew provision${await flagsOf(deps)}\` again: it then deletes them there`;
  const left = `${name} still has ${places.length === 1 ? "a deploy secret" : `${places.length} deploy secrets`} that the plan keeps on the app's own server`;
  const readsStore = async () => {
    const { look } = await lookAtServerSecrets(deps, plan, input.services);
    return look.used === undefined ? false : branchReadsStore(deps, plan, host.defaultBranch);
  };
  const read = released || (await readsStore());
  if (read === undefined) {
    deps.reporter.warn(
      `${left}. OpsCrew couldn't read the deploy branch to see that its pipeline no longer needs them, so they stay. Check that \`git fetch\` works here, then ${later}.`,
    );
    return;
  }
  if (!read) {
    deps.reporter.info(
      `${left}: they stay until a deploy has read the server's. Merge OpsCrew's pull request, let the deploy pass, then ${later}.`,
    );
    return;
  }
  const repository = repositoryOf(host);
  const shared = await sharedAtHost(deps, host, places);
  const gone = places.filter((place) => !among(shared, place));
  if (shared.length > 0) {
    deps.reporter.info(
      `${listText(shared.map(placeText))} ${shared.length === 1 ? "stays" : "stay"} at ${name}, since another app or environment also reads ${shared.length === 1 ? "it" : "them"}.`,
    );
  }
  if (gone.length === 0) return;
  const approval = await deps.approvals.request({
    kind: "github-secrets",
    title: `Delete ${gone.length} deploy ${gone.length === 1 ? "secret" : "secrets"} from ${name} for ${repository}`,
    details: [
      released
        ? "You release the app yourself now, and a release reads the deploy secrets on the app's own server. Only its old pipeline reads these."
        : "The last deploy that worked read the deploy secrets on the app's own server, and the deploy branch's pipeline reads them nowhere else.",
      `Deleted from ${name} (names only):`,
      ...gone.map((place) => `  ${placeText(place)}`),
      released
        ? "The old pipeline no longer works without them."
        : `Running a pipeline run from before the move at ${name} again no longer works: it looks for them there.`,
    ].join("\n"),
  });
  if (!approval.approved && released) {
    throw new OpsCrewError("APPROVAL_REFUSED", `The deploy secrets stay at ${name}.`, {
      hint: "Approve their deletion to go on.",
    });
  }
  if (!approval.approved) {
    deps.reporter.warn(
      `${name} keeps them, so whoever reads its secrets there still has the app's. To delete them, ${later.replace(": it then deletes them there", "")}.`,
    );
    return;
  }
  for (const place of gone) await deleteAtHost(deps, host, place, input.phase);
  deps.reporter.success(
    `Deleted ${gone.length} deploy ${gone.length === 1 ? "secret" : "secrets"} from ${name}: the app's server has the only copy its deploys read.`,
  );
  for (const line of await valuesToReplace(deps, plan, gone, name)) deps.reporter.info(line);
}

async function deleteAtHost(
  deps: PhaseDeps,
  host: SecretHost,
  place: SecretPlace,
  phase: MoveInput["phase"],
): Promise<void> {
  if (!isPlatform(host)) return deleteSecretAt(deps, host, place, phase);
  const { client, remote } = host;
  const { name, environment } = place;
  await client.deleteSecret(remote, name, environment === undefined ? {} : { environment });
  await forgetSecretAt(deps, place);
  await deps.audit.append({
    kind: "secret-set",
    actor: "opscrew",
    action: `delete secret ${name}${environment === undefined ? "" : ` in the environment ${environment}`}`,
    phase,
    target: remote.fullPath,
    decision: "approved",
  });
}

/** Credentials whose values were in a deploy secret, by their kind. */
const IN_APP_ENV = new Set(["service", "app-secret"]);
const STORAGE = new Set(["storage-links", "storage-sftp"]);

/**
 * D9: deleting a secret doesn't undo who read it there before. What `opscrew rotate` can replace of
 * those `gone`, and what only the user can, each by its name.
 */
async function valuesToReplace(
  deps: PhaseDeps,
  plan: DeployPlan,
  gone: readonly SecretPlace[],
  host: string,
): Promise<string[]> {
  const had = (secret: string) => gone.some(({ name }) => name === deploySecretName(plan, secret));
  const values = had(DEPLOY_SECRETS.appEnv);
  const replaced = (await credentialInventory(deps, plan))
    .filter(({ rotation }) => rotation.mode !== "none")
    .filter(({ name, kind }) => {
      // `app` rotates each of them.
      if (name.startsWith("app:")) return false;
      if (IN_APP_ENV.has(kind) || STORAGE.has(name)) return values;
      // The move off a pipeline replaces the deploy key itself, right after this.
      if (name === "deploy-key") return had(DEPLOY_SECRETS.sshKey) && !releasedByUser(plan);
      if (name === "access-token") return had(TUNNEL_DEPLOY_SECRETS.serviceTokenSecret);
      return name === "edge-origin-token" && had(DEPLOY_SECRETS.edgeOriginToken);
    })
    .map(({ name }) => name);
  // Elsewhere `opscrew rotate` stops, and `opscrew values set` takes a new value of any of the app's own.
  // Nor does a released app's rotation ask the Git host.
  const github = onGitHub(plan.cicd) || releasedByUser(plan);
  const own = [
    ...(values
      ? plan.app.env
          .filter(({ secret, source }) => secret && (source === "user" || !github))
          .map((v) => v.name)
      : []),
    ...(had(DEPLOY_SECRETS.basicAuth) ? ["the password in front of the app"] : []),
    ...(had(DEPLOY_SECRETS.originTls) ? ["the origin certificate"] : []),
    ...(had(agentSecret(plan)) ||
    (gameServerAgentOf(plan) !== undefined && had(gameAgentSecret(plan)))
      ? ["the token of the dashboard's agent"]
      : []),
  ];
  // The app's own generated secrets are in `own` then.
  const rotates = github ? replaced : replaced.filter((name) => name !== "app");
  if (rotates.length + own.length === 0) return [];
  const flags = await flagsOf(deps);
  return [
    `Whoever read the deploy secrets at ${host} before still knows their values. If someone may have, replace them:`,
    ...(rotates.length === 0
      ? []
      : [
          github
            ? `  OpsCrew replaces ${listText(rotates)}: \`opscrew rotate <name>${flags}\`, one after the other.`
            : `  OpsCrew can't replace ${listText(rotates)} for a repository on ${host} yet.`,
        ]),
    ...(own.length === 0
      ? []
      : [
          `  Only you can replace ${listText(own)}: make a new one where it comes from, then store it with \`opscrew values set${flags} <NAME>\` or \`opscrew provision${flags}\`.`,
        ]),
  ];
}

/**
 * Stops the move back of an app whose agents are connected with values only this computer and the
 * server have, while the Git host has none: the next deploy would end the connection. Whoever set them
 * stores them there; before any change.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming what the host needs.
 */
export async function requireAgentsAtHost(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  host: HostReads,
  state: Pick<ServerAgentState, "serverAgent">,
): Promise<void> {
  if (!(await movingBack(deps, plan))) return;
  const needs = async (agent: DashboardAgent, there: () => Promise<boolean>) =>
    agent.of(plan) && (await agentConnectionHere(deps, agent)) === "whole" && !(await there());
  const missing = [
    ...((await needs(SERVER_AGENT, async () => state.serverAgent === "on"))
      ? [{ agent: SERVER_AGENT, secret: agentSecret(plan) }]
      : []),
    ...((await needs(
      GAME_AGENT,
      async () => (await agentTokenPlaces(host, plan, gameAgentSecret(plan))).length > 0,
    ))
      ? [{ agent: GAME_AGENT, secret: gameAgentSecret(plan) }]
      : []),
  ];
  const [first] = missing;
  if (first === undefined) return;
  const flags = await flagsOf(deps);
  const name = hostName(host);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${listText(missing.map(({ agent }) => agent.title)).replace(/^./, (letter) => letter.toUpperCase())} of ${deps.paths.environment} ${missing.length === 1 ? "is" : "are"} connected to the dashboard with the address and token on the app's server, and ${name} has none for the plan that keeps the deploy secrets there again. Nothing was changed.`,
    {
      hint: `Connect ${missing.length === 1 ? "it" : "them"} at ${name} as the dashboard shows: the token as the secret ${listText(missing.map(({ secret }) => deploySecretName(plan, secret)))}, and the address as the dashboard names it. Then run the command again. To go on without: put \`secrets: server\` back, run \`opscrew values unset${flags} ${missing.flatMap(({ agent }) => [agent.url, agent.token]).join(" ")}\`, and move back then.`,
    },
  );
}

/**
 * Ends a move back to the Git host, which has every secret by now: once the deploy branch's pipeline
 * no longer reads the app's server's set, removes it there by a plan approved by its hash. Until then,
 * when the user refuses, and when the server can't be reached, it stays. Nothing without such a move.
 */
export async function endMoveBack(
  deps: PhaseDeps,
  plan: DeployPlan,
  host: { defaultBranch: string },
  input: MoveInput,
): Promise<void> {
  if (!(await movingBack(deps, plan))) return;
  const again = `\`opscrew provision${await flagsOf(deps)}\``;
  const read = await branchReadsStore(deps, plan, host.defaultBranch);
  if (read !== false) {
    deps.reporter.info(
      read === undefined
        ? `The app's server keeps its deploy secrets too, since OpsCrew couldn't read the deploy branch to see whether its pipeline still needs them. Check that \`git fetch\` works here, then run ${again} again.`
        : `The app's server keeps its deploy secrets until the deploys read them at the Git host: merge OpsCrew's pull request, let the deploy pass, then run ${again} again, which removes them there.`,
    );
    return;
  }
  try {
    await removeServerSecrets(deps, plan, input);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    deps.reporter.warn(
      `The app's server keeps its deploy secrets, which nothing reads any more: ${error.message} Run ${again} again to remove them.`,
    );
    return;
  }
  await rm(join(deps.paths.projectHomeDir, AGENT_VALUES_FILE), { force: true });
  deps.reporter.success(
    "The deploy secrets are at the Git host alone again; the app's server no longer has them.",
  );
}
