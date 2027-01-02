/**
 * The deploy secrets of the repository's other apps and environments, by name and place: provision
 * stops before two of them would keep a value of their own in one, and destroy leaves those another
 * one still reads (#642).
 */
import { join } from "node:path";
import {
  isUserFacingError,
  OpsCrewError,
  type ProjectPaths,
  readTextIfExists,
  sha256Hex,
  upperFirst,
} from "@opscrew/core";
import {
  AGENT_SERVICE,
  agentSecret,
  DEPLOY_SECRETS,
  deploySecretName,
  deploySecretNamesFor,
  gameAgentSecret,
  PIPELINES,
  runtimeDir,
  serverDeploySecrets,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  gameServerAgentOf,
  isCloudHostTarget,
  isCloudProvider,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import { parse } from "yaml";
import { appPaths } from "../apps/list";
import { type AppEnvironmentPlan, environmentText, othersOf, selfOf } from "../apps/names";
import { nameSource } from "../apps/secret-names";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import {
  type DatedRepository,
  keptSecretDate,
  readSecretDates,
  type SecretDates,
} from "../shared/secret-dates";
import { hasDeployment } from "../shared/server-address";
import { type AgentGitHub, agentTokenPlaces } from "./agent";
import { platformEnvironmentName } from "./platform-environment";
import {
  placementChecked,
  readSecretsRecord,
  type SecretPlace,
  secretsEnvironment,
} from "./secrets";

/** Where a repository's deploy secrets are: GitHub's `owner` and `repo`, another host's full path. */
type SecretRepository = Pick<DatedRepository, "owner" | "repo"> | string;

/** The build values, repository secrets on GitHub also beside a GitHub environment. */
const BUILD_VALUES: readonly string[] = [DEPLOY_SECRETS.buildEnv, DEPLOY_SECRETS.buildSecrets];

/** The deploy secrets `plan`'s workflow reads, each where it is when the others are in `scope`. */
function readPlaces(
  plan: DeployPlan,
  repository: SecretRepository | undefined,
  scope: string | undefined,
): SecretPlace[] {
  // A managed cloud's workflow signs in with variables alone, but for its server with Compose.
  if (
    plan.mailServer !== undefined ||
    (isManagedCloudTarget(plan.target) && !isCloudHostTarget(plan.target))
  ) {
    return [];
  }
  return placed(
    plan,
    deploySecretNamesFor(plan).map((name) => deploySecretName(plan, name)),
    repository,
    scope,
  );
}

/** `names`, secrets of `plan`'s environment, each where it is when the others are in `scope`. */
function placed(
  plan: DeployPlan,
  names: readonly string[],
  repository: SecretRepository | undefined,
  scope: string | undefined,
): SecretPlace[] {
  const build =
    typeof repository === "string" ? [] : BUILD_VALUES.map((name) => deploySecretName(plan, name));
  return names.map((name) =>
    scope === undefined || build.includes(name) ? { name } : { name, environment: scope },
  );
}

const samePlace = (a: SecretPlace, b: SecretPlace): boolean =>
  a.name === b.name && a.environment === b.environment;

/** Another app or environment of the repository with a plan, and where its deploy secrets are. */
interface OtherSecrets {
  other: AppEnvironmentPlan & { plan: DeployPlan };
  paths: ProjectPaths;
  /** Those this computer's record says it stored in this repository; absent without one. */
  stored?: SecretPlace[];
  /** Those its workflow reads. */
  read: SecretPlace[];
}

async function othersSecrets(
  deps: Pick<PhaseDeps, "paths">,
  repository: SecretRepository | undefined,
  /** The scope of a plan's secrets; none for the whole repository. */
  placeOf: (plan: DeployPlan) => string | undefined,
): Promise<OtherSecrets[]> {
  const repo =
    typeof repository === "object" ? `${repository.owner}/${repository.repo}` : repository;
  const found: OtherSecrets[] = [];
  const others = await othersOf(deps.paths, selfOf(deps), { deployed: true, lenient: true });
  for (const { plan, ...other } of others) {
    if (plan === undefined) continue;
    const paths = appPaths(deps.paths, other.app, other.environment);
    const record = await readSecretsRecord({ paths });
    const recorded =
      record !== undefined &&
      record.names.length > 0 &&
      (repo === undefined || record.repo === repo);
    found.push({
      other: { ...other, plan },
      paths,
      read: readPlaces(plan, repository, placeOf(plan)),
      ...(recorded ? { stored: placed(plan, record.names, repository, record.environment) } : {}),
    });
  }
  return found;
}

/**
 * Stops before the deploy secrets of `deps.paths`' environment are stored while one of them (`own`)
 * would take the place of another app's or environment's of `repository`: the same name where that
 * one keeps a value of its own (#642). `opscrew app add`, `opscrew env add` and design refuse such
 * names since, and {@link requireOwnSecretNames} the certain ones before the first change; this is
 * for what only the values show. What the other one keeps is its record on this computer, or, once
 * it is deployed from another one, what its workflow reads (`placeOf` says where, none for the
 * whole repository). A value GitHub got from this computer for both is no clash.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the secret and both; nothing was stored.
 */
export async function requireOwnSecretPlaces(
  deps: Pick<PhaseDeps, "paths">,
  repository: SecretRepository,
  input: {
    plan: DeployPlan;
    own: readonly (SecretPlace & { value: string })[];
    placeOf: (plan: DeployPlan) => string | undefined;
    /** What is there already when it stops, for example `The server is running.` */
    state: string;
  },
): Promise<void> {
  await stopSharedPlace(deps, repository, {
    ...input,
    state: `No deploy secret was stored. ${input.state}`,
    differs: (place, dates) =>
      typeof repository === "string" ||
      keptSecretDate(dates, repository, place)?.sha256 !== sha256Hex(place.value),
  });
}

/**
 * {@link requireOwnSecretPlaces} by the names alone, before a run's first change and in
 * `--plan-only`: every clash on another Git host, whose secrets nothing compares by value, and on
 * GitHub each one but where this computer knows what the other app's secret holds, which may be the
 * same: unless it knows that this app's holds something else, or the secret is about a server that
 * this run creates ({@link newServerSecrets}). Leaves a run alone while GitHub has yet to say where
 * this environment's secrets go (`checkSecretsPlacement`): it is called again after that.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the secret and both, with `state` said.
 */
export async function requireOwnSecretNames(
  deps: Pick<PhaseDeps, "paths">,
  repository: SecretRepository,
  plan: DeployPlan,
  state = "Nothing was changed.",
): Promise<void> {
  const onGitHub = typeof repository === "object";
  if (onGitHub && plan.environment?.secrets === undefined && (await placementChecked(deps, plan))) {
    return;
  }
  const placeOf = onGitHub ? secretsEnvironment : platformScope;
  const ownDates = await readSecretDates(deps.paths);
  const created = newServerSecrets(plan);
  await stopSharedPlace(deps, repository, {
    plan,
    own: readPlaces(plan, repository, placeOf(plan)),
    placeOf,
    state,
    differs: (place, dates) => {
      if (typeof repository === "string" || created.includes(place.name)) return true;
      const theirs = keptSecretDate(dates, repository, place)?.sha256;
      if (theirs === undefined) return true;
      const mine = keptSecretDate(ownDates, repository, place)?.sha256;
      return mine !== undefined && mine !== theirs;
    },
  });
}

/**
 * The secrets with the address and the host keys of each server that the first provision of `plan`
 * creates: no other app can have the same. None once it was provisioned.
 */
function newServerSecrets(plan: DeployPlan): string[] {
  if (hasDeployment(plan)) return [];
  const creates = (target: { provider: string }) => isCloudProvider(target.provider);
  // A preview environment may run on another environment's server.
  const own =
    plan.environment?.previews?.server === undefined &&
    (creates(plan.target) || isManagedCloudTarget(plan.target));
  return [
    ...(own ? [DEPLOY_SECRETS.host, DEPLOY_SECRETS.knownHosts] : []),
    ...(plan.servers ?? [])
      .filter((server) => creates(server.target))
      .flatMap((server) => Object.values(serverDeploySecrets(server.name))),
  ].map((name) => deploySecretName(plan, name));
}

/** Where another Git host than GitHub keeps `plan`'s deploy secrets: Forgejo and Gitea per repository. */
export function platformScope(plan: DeployPlan): string | undefined {
  return PIPELINES[plan.cicd.provider].secretsByEnvironment
    ? platformEnvironmentName(plan)
    : undefined;
}

async function stopSharedPlace<P extends SecretPlace>(
  deps: Pick<PhaseDeps, "paths">,
  repository: SecretRepository,
  input: {
    plan: DeployPlan;
    own: readonly P[];
    placeOf: (plan: DeployPlan) => string | undefined;
    state: string;
    /** The other app's secret at `place` holds another value, as far as its `dates` say. */
    differs: (place: P, dates: SecretDates | undefined) => boolean;
  },
): Promise<void> {
  for (const { other, paths, stored, read } of await othersSecrets(
    deps,
    repository,
    input.placeOf,
  )) {
    if (stored === undefined && !hasDeployment(other.plan)) continue;
    const theirs = stored ?? read;
    const dates = await readSecretDates(paths);
    const clash = input.own.find(
      (place) => theirs.some((one) => samePlace(one, place)) && input.differs(place, dates),
    );
    if (clash === undefined) continue;
    const self = { ...selfOf(deps), plan: input.plan };
    if (!read.some((one) => samePlace(one, clash))) {
      throw await leftSecretError(deps.paths, self, other, clash.name, input.state);
    }
    throw await sharedSecretError(deps.paths, self, other, clash.name, input.state);
  }
}

/**
 * The stop for the secret `name` that `other` stored and its plan no longer reads in that place (a
 * server was renamed or taken out, or its secrets moved to a GitHub environment): its next provision gives it up, and nothing else has to change.
 */
async function leftSecretError(
  paths: ProjectPaths,
  self: AppEnvironmentPlan,
  other: AppEnvironmentPlan,
  name: string,
  state: string,
): Promise<OpsCrewError> {
  const provision = async ({ app, environment }: AppEnvironmentPlan) =>
    `\`opscrew provision${await commandFlags(paths.root, environment, app)}\``;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${upperFirst(environmentText(self))} needs the secret ${name}, which still holds a value of ${environmentText(other)}. That one's plan no longer reads it there, but it wasn't provisioned since. ${state}`,
    {
      hint: `Run ${await provision(other)} first, then ${await provision(self)}. If the first plan deletes a server, take a snapshot of its data before you approve it.`,
    },
  );
}

/** The stop for the secret `name` that `self` and `other` would both keep a value in (#642). */
async function sharedSecretError(
  paths: ProjectPaths,
  self: AppEnvironmentPlan & { plan: DeployPlan },
  other: AppEnvironmentPlan & { plan: DeployPlan },
  name: string,
  state: string,
): Promise<OpsCrewError> {
  const flagsOf = (entry: AppEnvironmentPlan) =>
    commandFlags(paths.root, entry.environment, entry.app);
  const ways: string[] = [];
  for (const [entry, rest] of [
    [self, other],
    [other, self],
  ] as const) {
    const source = nameSource(entry, name);
    const then = `\`opscrew provision${await flagsOf(rest)}\``;
    const flags = await flagsOf(entry);
    if (source !== undefined) {
      const file = source.kind === "server" ? "plan.yaml" : "plan.yaml or declared.yaml";
      ways.push(
        `rename the ${source.kind} ${source.name} everywhere in the ${file} of ${environmentText(entry)}, run \`opscrew design${flags}\`, then \`opscrew provision${flags}\`, and only after it ${then}. The renamed ${source.kind} starts empty, and provision takes the one with the old name out of the app${source.kind === "server" ? ": a server OpsCrew created is deleted with its data" : ""}`,
      );
    }
  }
  // The one whose name is its own to change: a further app's key, else an environment's.
  const [renamed, rest] =
    self.app !== undefined || (other.app === undefined && self.environment !== "prod")
      ? [self, other]
      : [other, self];
  const last = `\`opscrew provision${await flagsOf(rest)}\``;
  const destroy = `run \`opscrew destroy${await flagsOf(renamed)}\` if it was ever provisioned, then`;
  if (renamed.app !== undefined) {
    ways.push(
      `give the app ${renamed.app} another key: ${destroy} \`opscrew app remove ${renamed.app}\` and \`opscrew app add <new key> --dir <folder>\`, set it up again, and run ${last}. That deletes what runs there`,
    );
  } else {
    const { environment } = renamed;
    ways.push(
      `give the environment ${environment} another name: ${destroy} \`opscrew env remove ${environment}\` and \`opscrew env add <new name>\`, set it up again, and run ${last}. That deletes what runs there`,
    );
  }
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${upperFirst(environmentText(self))} and ${environmentText(other)} both need a value of their own in the secret ${name}, in the same place, so one would get the other's. ${state}`,
    {
      hint: `Take a snapshot of the data first, then ${ways.join(". Or ")}.`,
    },
  );
}

/** A secret or token that another app or environment also reads, and which ones, in plain words. */
export interface SharedSecret extends SecretPlace {
  readers: string[];
}

/**
 * Which of `places`, the secrets destroy would delete of `deps.paths`' environment, another app or
 * environment of the repository that still has a plan also reads: its deploy secrets, by its plan
 * or this computer's record, and on GitHub the tokens of its dashboard's agent and its game's, where
 * its deploy job finds them (`github`; also counted when GitHub doesn't say). One that was destroyed
 * reads nothing any more, though its plan is still there.
 */
export async function secretsOthersRead(
  deps: Pick<PhaseDeps, "paths">,
  places: readonly SecretPlace[],
  from: {
    repository?: SecretRepository;
    placeOf: (plan: DeployPlan) => string | undefined;
    github?: Omit<AgentGitHub, "api"> & {
      api: Pick<AgentGitHub["api"], "actionsSecretExists" | "environmentSecretExists">;
    };
  },
): Promise<SharedSecret[]> {
  if (places.length === 0) return [];
  const shared = new Map<string, SharedSecret>();
  for (const { other, stored = [], read } of await othersSecrets(
    deps,
    from.repository,
    from.placeOf,
  )) {
    if (other.plan.deployment.destroyedAt !== undefined) continue;
    const tokens = [
      ...(gameServerAgentOf(other.plan) === undefined ? [] : [gameAgentSecret(other.plan)]),
      ...((await composeHasAgent(deps.paths.root, other.plan)) ? [agentSecret(other.plan)] : []),
    ];
    const theirs = [...stored, ...read];
    for (const token of tokens) {
      const name = deploySecretName(other.plan, token);
      const mine = places.filter((place) => place.name === name);
      if (mine.length === 0) continue;
      theirs.push(...((await firstTokenPlace(from.github, other.plan, token)) ?? mine));
    }
    for (const place of places) {
      if (!theirs.some((one) => samePlace(one, place))) continue;
      const key = `${place.environment ?? ""}/${place.name}`;
      const entry = shared.get(key) ?? { ...place, readers: [] };
      entry.readers.push(environmentText(other));
      shared.set(key, entry);
    }
  }
  return [...shared.values()];
}

/** Where `plan`'s deploy job reads `token`, if anywhere; undefined when GitHub can't say. */
async function firstTokenPlace(
  github: Parameters<typeof agentTokenPlaces>[0] | undefined,
  plan: DeployPlan,
  token: string,
): Promise<SecretPlace[] | undefined> {
  if (github === undefined) return undefined;
  try {
    return (await agentTokenPlaces(github, plan, token)).slice(0, 1);
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return undefined;
  }
}

/** The Compose project of the committed `compose.yaml` runs the dashboard's agent. */
export async function composeHasAgent(root: string, plan: DeployPlan): Promise<boolean> {
  return composeTextHasAgent(await readTextIfExists(join(root, runtimeDir(plan), "compose.yaml")));
}

/** {@link composeHasAgent} for a Compose file whose text is `text`. */
export function composeTextHasAgent(text: string | undefined): boolean {
  if (text === undefined) return false;
  try {
    const compose = parse(text) as { services?: Record<string, unknown> } | null;
    return compose?.services?.[AGENT_SERVICE] !== undefined;
  } catch {
    return false;
  }
}
