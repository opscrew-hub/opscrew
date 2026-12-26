import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ENVIRONMENT_NAME_PATTERN,
  exists,
  isUserFacingError,
  OpsCrewError,
  type ProjectPaths,
  upperFirst,
} from "@opscrew/core";
import { serverDeploySecrets } from "@opscrew/iac-templates";
import {
  appsOf,
  cleanRepoPath,
  type DeployPlan,
  deploySecretNameOf,
  derivedNames,
  environmentsOf,
  readOptionalArtifact,
  readOptionalDeployedPlan,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { readValidJson } from "../shared/files";
import { hasDeployment } from "../shared/server-address";
import { appFlag, mayHaveFurtherApps } from "./choice";
import { appPaths } from "./list";
import { storedNames } from "./secret-names";

/** One environment of one app of the repository, with its plan once it is designed. */
export interface AppEnvironmentPlan {
  /** A further app's key; absent for the repository's first app. */
  app?: string;
  environment: string;
  plan?: DeployPlan;
}

/**
 * Every environment of every app in the repository `paths` belong to (`appsOf`, then each app's
 * `environmentsOf`), each with its plan: an app's prod is listed before it has a plan. `except`
 * is left out, its plan unread (design may be completing one that is not valid as a whole yet).
 * With `deployed`, plans are read as `destroy` and `status` read them (`readDeployedPlan`), so one
 * with web copies on demand stops neither. With `lenient`, a plan that isn't valid (one from an
 * earlier OpsCrew, which that app's next design writes anew) stops nothing: it counts as not there,
 * and its environment by its folder's name.
 */
export async function repositoryEnvironments(
  paths: ProjectPaths,
  except?: Pick<AppEnvironmentPlan, "app" | "environment">,
  options: { deployed?: true; lenient?: true } = {},
): Promise<AppEnvironmentPlan[]> {
  const found: AppEnvironmentPlan[] = [];
  for (const { key } of await appsOf(paths.root)) {
    const names = await environmentsOf(paths.root, key).catch((error: unknown) => {
      if (options.lenient !== true || !isUserFacingError(error)) throw error;
      return environmentFolders(appPaths(paths, key, "prod"));
    });
    for (const environment of names.includes("prod") ? names : ["prod", ...names]) {
      if (except !== undefined && key === except.app && environment === except.environment) {
        continue;
      }
      const file = appPaths(paths, key, environment).files.plan;
      const read =
        options.deployed === true
          ? readOptionalDeployedPlan(file)
          : readOptionalArtifact("plan", file);
      const plan = await read.catch((error: unknown) => {
        if (options.lenient !== true || !isUserFacingError(error)) throw error;
        return undefined;
      });
      found.push({
        ...(key === undefined ? {} : { app: key }),
        environment,
        ...(plan === undefined ? {} : { plan }),
      });
    }
  }
  return found;
}

/** The environments of an app that have a folder, by its name. */
async function environmentFolders({ artefactsDir }: ProjectPaths): Promise<string[]> {
  const folder = join(artefactsDir, "environments");
  if (!(await exists(folder))) return [];
  return (await readdir(folder)).filter((name) => ENVIRONMENT_NAME_PATTERN.test(name));
}

/**
 * Every app and environment of the repository but `candidate` ({@link repositoryEnvironments});
 * none, with no file read, for the first app's prod while the repository has no other (no
 * `opscrew/apps/` or `opscrew/environments/`): as before them, its design may be writing an
 * unreadable plan anew, which `environmentsOf` would refuse.
 */
export async function othersOf(
  paths: ProjectPaths,
  candidate: Pick<AppEnvironmentPlan, "app" | "environment">,
  options: { deployed?: true; lenient?: true } = {},
): Promise<AppEnvironmentPlan[]> {
  if (
    candidate.app === undefined &&
    candidate.environment === "prod" &&
    !(await mayHaveFurtherApps(paths.root)) &&
    !(await exists(join(paths.root, "opscrew", "environments")))
  ) {
    return [];
  }
  return repositoryEnvironments(paths, candidate, options);
}

/** The app's environment `deps` work on, as an entry without its plan. */
export function selfOf(deps: {
  paths: Pick<ProjectPaths, "app" | "environment">;
}): Pick<AppEnvironmentPlan, "app" | "environment"> {
  const { app, environment } = deps.paths;
  return { ...(app === undefined ? {} : { app }), environment };
}

/** An app's environment in a sentence: `the first app's prod`, `the app docs's environment qa`. */
export function environmentText({ app, environment }: AppEnvironmentPlan): string {
  const owner = app === undefined ? "the first app's" : `the app ${app}'s`;
  return environment === "prod" ? `${owner} prod` : `${owner} environment ${environment}`;
}

/**
 * Every name of `entry` that no other app or environment of the repository may share, as phrases
 * (`derivedNames`): those its key and environment give, with its app name (the plan's; before
 * design a further app's prod is named after its key), and the plan's own workflow file and
 * infrastructure folder, which the user may have set by hand.
 * @throws OpsCrewError `INVALID_INPUT` when its GitHub environment would be GitHub Pages' own.
 */
function namesOf(entry: AppEnvironmentPlan & { name?: string }): string[] {
  const { app, environment, plan } = entry;
  const name =
    entry.name ?? plan?.app.name ?? (environment === "prod" && app !== undefined ? app : undefined);
  return [
    ...new Set([
      ...derivedNames(app, environment, name),
      ...(plan === undefined
        ? []
        : [
            `the workflow file ${cleanRepoPath(plan.cicd.workflowPath)}`,
            `the infrastructure folder ${cleanRepoPath(plan.infra.dir)}`,
          ]),
    ]),
  ];
}

/**
 * The uniqueness check of `opscrew app add`, `opscrew env add` and design (FR-1615): refuses the
 * app's environment `candidate` (with its app name `name`, or the plan design is about to write)
 * when one of its names ({@link namesOf}) is already another app's or environment's in the
 * repository `paths` belong to, read from their plans ({@link othersOf}). `hint` says what to
 * change. So is one whose secrets or variables could get another's name
 * ({@link requireUniqueStoredNames}).
 * @throws OpsCrewError `INVALID_INPUT` naming the clash and the one that has it; nothing changed.
 */
export async function requireUniqueNames(
  paths: ProjectPaths,
  candidate: AppEnvironmentPlan & { name?: string },
  hint: string,
): Promise<void> {
  const mine = namesOf(candidate);
  const others = await othersOf(paths, candidate);
  for (const other of others) {
    const clash = namesOf(other).find((name) => mine.includes(name));
    if (clash === undefined) continue;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${upperFirst(environmentText(candidate))} would have ${clash}, which ${environmentText(other)} already has: no two apps or environments of a repository may share it. Nothing was changed.`,
      { hint },
    );
  }
  await requireUniqueStoredNames(paths, candidate, hint, others);
}

/**
 * Refuses `candidate` when a secret or variable it may store in the repository's Git host has the
 * whole name of one another app or environment may store there ({@link storedNames}), also where
 * their prefixes differ: the app `game`'s `AGENT_TOKEN` is the first app's `GAME_AGENT_TOKEN`
 * (#642). An app that was set up with such a name goes on ({@link keptNames}): a refusal here would
 * stop its deploys. Beside another app that is deployed, only the names the plan uses count: that
 * one can't make way without a teardown. Provision stops it where both really hold a value in one
 * place.
 * @throws OpsCrewError `INVALID_INPUT` naming the clash and the one that has it; nothing changed.
 */
export async function requireUniqueStoredNames(
  paths: ProjectPaths,
  candidate: AppEnvironmentPlan,
  hint: string,
  others?: readonly AppEnvironmentPlan[],
): Promise<void> {
  const list = others ?? (await othersOf(paths, candidate, { deployed: true, lenient: true }));
  if (list.length === 0) return;
  const kept = await keptNames(paths, candidate);
  const mine = storedNames(candidate).filter((name) => !kept.has(name));
  const used = storedNames({ ...candidate, used: true });
  for (const other of list) {
    const deployed = other.plan !== undefined && hasDeployment(other.plan);
    const theirs = new Set(storedNames(other));
    const clash = mine.find((name) => theirs.has(name) && (!deployed || used.includes(name)));
    if (clash === undefined) continue;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${upperFirst(environmentText(candidate))} could have ${clash}, which ${environmentText(other)} can have too, so one could get the other's value: no two apps or environments of a repository may share it. Nothing was changed.`,
      { hint },
    );
  }
}

/**
 * The names `candidate` has already, since it was set up: those of its plan on disk once that is
 * deployed or this computer stored its deploy secrets. A server the user just wrote into
 * `plan.yaml` for design is new: one of the stored secrets must name it, where this computer has
 * their record.
 */
async function keptNames(
  paths: ProjectPaths,
  { app, environment }: AppEnvironmentPlan,
): Promise<Set<string>> {
  const { files } = appPaths(paths, app, environment);
  const plan = await readOptionalDeployedPlan(files.plan).catch(() => undefined);
  const stored = (await readValidJson(files.deploySecrets, StoredSecretsSchema))?.names ?? [];
  if (stored.length === 0 && (plan === undefined || !hasDeployment(plan))) return new Set();
  const self = { ...(app === undefined ? {} : { app }), environment };
  if (plan === undefined) return new Set(storedNames(self));
  const servers = plan.servers?.filter(
    ({ name }) =>
      stored.length === 0 ||
      Object.values(serverDeploySecrets(name)).some((secret) =>
        stored.includes(deploySecretNameOf(app, environment, secret)),
      ),
  );
  return new Set(storedNames({ ...self, plan: { ...plan, servers } }));
}

/** The names in an environment's record of its deploy secrets (provision's `readSecretsRecord`). */
const StoredSecretsSchema = z.looseObject({ names: z.array(z.string()) });

/** What to change when a design's names clash with another app's or environment's. */
export async function uniqueNamesHint(paths: ProjectPaths): Promise<string> {
  return `Give the apps names of their own: a further app takes another key (\`opscrew app remove <key>\`, for a deployed one after \`opscrew destroy --app <key>\`, which deletes what runs there, then \`opscrew app add <new key> --dir <folder>\`), and a name set by hand in a plan.yaml another value; then run \`opscrew design${await appFlag(paths.root, paths.app)}\` again.`;
}

/**
 * Refuses `candidate` on GitHub Pages when another app or environment of the repository `paths`
 * belong to already publishes there: a repository has one Pages site.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the one already there; nothing changed.
 */
export async function requireOnePagesSite(
  paths: ProjectPaths,
  candidate: AppEnvironmentPlan,
): Promise<void> {
  for (const other of await othersOf(paths, candidate)) {
    if (other.plan?.target.provider !== "github-pages") continue;
    const app = await appFlag(paths.root, candidate.app);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `GitHub Pages publishes one site per repository, and ${environmentText(other)} is already on it, so ${environmentText(candidate)} cannot be. Nothing was written.`,
      {
        hint: `Choose another target for this one with \`opscrew interview${app}\` (Cloudflare has no such limit), or move the other one off GitHub Pages first.`,
      },
    );
  }
}
