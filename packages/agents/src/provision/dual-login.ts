/**
 * Databases that the app signs in to with one of two logins (MongoDB Atlas; feature 114, T11415): a
 * rotation gives the other one a new password and lets the running app keep the one it has until its
 * next deploy. Which one the app uses is read where it is now, in the app's store or in the
 * database's own list. An app on a host has no store that can be read: this computer's record says it,
 * and {@link requireNewestLogin} whether another computer has outdated that.
 */
import type { IacEngine } from "@opscrew/contracts";
import { errorText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { DEPLOY_SECRETS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { appEnvText } from "../shared/app-env";
import { isCloudHost, type ManagedDatabaseAt } from "../shared/managed-cloud";
import { managedAddresses } from "../shared/managed-services";
import {
  type DatedRepository,
  keptSecretDate,
  readSecretDates,
  secretUpdatedAt,
} from "../shared/secret-dates";
import { readAppValues } from "../values/record";
import { databaseAdminPassword, databasePassword, type ManagedStore } from "./managed-values";
import { deploySecretPlace } from "./secrets";

type Store = Pick<ManagedStore, "region" | "readValue" | "store"> & {
  connector: Pick<ManagedStore["connector"], "databaseDualUsers">;
};
type Outputs = Readonly<Record<string, unknown>>;

/** How this computer gets the login that an app on a host has now. */
const newestValues = (flags = "") =>
  `Bring OpsCrew's values here with \`opscrew secrets restore${flags}\`, or go to the computer that ran \`opscrew provision${flags}\` last.`;

const flagsOf = ({ paths }: Pick<PhaseDeps, "paths">) =>
  commandFlags(paths.root, paths.environment, paths.app);

/** What a database with two logins has of them. */
export interface DualLogins {
  /** The one the app uses; the first before the database has any. */
  active: string;
  /** Whether the database has it yet. */
  made: boolean;
  /** The one it takes at the next rotation. */
  other: string;
  /** Whether the database has that one now, too: from before the last rotation. */
  spare: boolean;
}

/** Which of `names` the value of a variable signs in with: in an address, or as a whole. */
function loginIn(names: readonly string[], value: string): string | undefined {
  const user = /^[a-z][a-z0-9+.-]*:\/\/([^:@/]+)[:@]/i.exec(value)?.[1] ?? value;
  return names.find((name) => name === user);
}

/** The database's dual logins, where it has them; `undefined` for any other. */
function dualUsers(store: Pick<Store, "connector" | "region">, outputs: Outputs) {
  const { database } = managedAddresses(outputs);
  if (database === undefined) return undefined;
  const { instance, name: databaseName, user } = database;
  const dual = store.connector.databaseDualUsers?.({
    region: store.region,
    instance,
    databaseName,
  });
  // A database that the app signs in to as a role of the cloud's has no password to take turns with.
  return dual?.names.includes(user) === true ? dual : undefined;
}

/**
 * The password with which the user that `outputs` name signs in to the database, where this computer
 * has it: `undefined` too for a role of the cloud's, whatever password an earlier login left here.
 */
export async function signInPassword(
  deps: Pick<PhaseDeps, "paths">,
  { connector, region }: Pick<Store, "connector" | "region">,
  outputs: Outputs,
): Promise<string | undefined> {
  const { database } = managedAddresses(outputs);
  const { database_admin_user: admin } = outputs;
  if (typeof admin === "string" && admin !== "") return databaseAdminPassword(deps);
  if (database !== undefined) {
    const { instance, user } = database;
    const dual = connector.databaseDualUsers?.({ region, instance });
    if (dual?.names.includes(user) === false) return undefined;
  }
  return databasePassword(deps);
}

/**
 * Which of the database's two logins the app uses; `undefined` for a database that has one alone.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it has both, and the app's store doesn't tell.
 */
export async function dualLogins(
  plan: Pick<DeployPlan, "app" | "target">,
  store: Store,
  outputs: Outputs,
): Promise<DualLogins | undefined> {
  const dual = dualUsers(store, outputs);
  if (dual === undefined) return undefined;
  const { names } = dual;
  const users = await dual.list();
  const has = names.filter((name) => users.some(({ username }) => username === name));
  const of = (active: string): DualLogins => ({
    active,
    made: has.includes(active),
    other: names.find((name) => name !== active) ?? names[1],
    spare: has.length === 2,
  });
  const [first = names[0], second] = has;
  if (second === undefined) return of(first);
  const stored = new Set<string>();
  for (const { name, secret } of plan.app.env) {
    const value = secret === true ? await store.readValue?.(name) : undefined;
    const login = value === undefined ? undefined : loginIn(names, value);
    if (login !== undefined) stored.add(login);
  }
  const [active, another] = stored;
  if (active !== undefined && another === undefined) return of(active);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app's database has two logins, ${first} and ${second}, and OpsCrew can't tell which one the app uses: ${active === undefined ? `it found neither in ${store.store}` : `the app's values in ${store.store} have both`}. Nothing was changed.`,
    {
      hint: isCloudHost(plan)
        ? `${newestValues()} Then run the same command again.`
        : "Check that this sign-in to the cloud may read the app's values, then run the same command again. If it may, look at the user name in the database address that the running app has, delete the other login under Database Access in MongoDB Atlas, and run the same command again.",
    },
  );
}

/**
 * `outputs` with `user` as the login the app signs in to its database with: the one it uses now, unless
 * another is given. Outputs that name neither of `logins` stay as they are: the plan has changed how
 * the app signs in, such as to a role of the cloud's.
 */
export const signedInAs = (
  outputs: Outputs,
  logins: Pick<DualLogins, "active" | "other"> | undefined,
  user = logins?.active,
): Outputs =>
  logins === undefined ||
  user === undefined ||
  ![logins.active, logins.other].includes(String(outputs.database_user))
    ? outputs
    : { ...outputs, database_user: user };

/**
 * The login that the next deploy of an app on a host gets: the other one once a rotation has made a
 * password that the app's record doesn't have, so that the running app keeps its own until then.
 */
export async function hostLogin(
  deps: Pick<PhaseDeps, "paths">,
  { active, made, other }: DualLogins,
): Promise<string> {
  const password = await databasePassword(deps);
  const values = Object.values((await readAppValues(deps))?.app ?? {});
  const signsIn = values.some((value) => loginIn([active], value) !== undefined);
  if (!made || password === undefined || !signsIn) return active;
  const has = [password, encodeURIComponent(password)];
  return values.some((value) => has.some((one) => value.includes(one))) ? active : other;
}

/**
 * `outputs` of the infrastructure, which name the login that the database started with, with the one
 * the app uses now.
 */
export async function withLiveLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: {
    at: Pick<ManagedDatabaseAt, "connector" | "region">;
    engine: IacEngine;
    outputs: Outputs;
  },
): Promise<Outputs> {
  const { at, engine, outputs } = input;
  if (dualUsers(at, outputs) === undefined) return outputs;
  const { store } = await cloudOfPlan(plan).valueStore(deps, { plan, engine });
  return signedInAs(outputs, await dualLogins(plan, store, outputs));
}

/**
 * Stops a provision on a computer that has the app's database address with the login `logins` isn't
 * on: it would give the one the app uses this computer's older password.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireKnownLogin(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "target">,
  logins: DualLogins,
  again: string,
): Promise<void> {
  const record = await readAppValues(deps);
  const names = [logins.active, logins.other];
  const known = Object.values(record?.app ?? {}).flatMap((value) => loginIn(names, value) ?? []);
  if (known.length === 0 || known.includes(logins.active)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The app signs in to its database as ${logins.active}, and this computer's record still has ${logins.other}: the password was changed elsewhere since. Nothing was changed.`,
    {
      // On a host `rotate database` would stop for the same reason.
      hint: isCloudHost(plan)
        ? `${newestValues(await flagsOf(deps))} Then run \`${again}\` again.`
        : `Bring OpsCrew's values here with \`opscrew secrets restore\`, or give the database a new password with \`opscrew rotate database\`. Then run \`${again}\` again.`,
    },
  );
}

/**
 * Stops unless this computer's record is what GitHub has for the deploys of an app on a host: the
 * record alone says which login the app uses there. Nobody can answer that by hand, so there is no
 * question, and what GitHub doesn't say stops too.
 * @throws OpsCrewError `PHASE_PRECONDITION`, or `COMMAND_FAILED` when GitHub can't be read.
 */
export async function requireNewestLogin(
  deps: Pick<PhaseDeps, "paths" | "redactor">,
  plan: DeployPlan,
  github: (() => Promise<DatedRepository>) | undefined,
  input: { again: string; unchanged: string },
): Promise<void> {
  const { again, unchanged } = input;
  const place = deploySecretPlace(plan, DEPLOY_SECRETS.appEnv);
  const cant = "OpsCrew can't tell which of the database's two logins the app uses";
  const repository = await github?.();
  let now: string | undefined;
  try {
    now = repository === undefined ? undefined : await secretUpdatedAt(repository, place);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${cant}, as it couldn't read when GitHub got ${place.name}: ${deps.redactor.redact(errorText(error)).replace(/\.$/, "")}. ${unchanged}`,
      {
        hint: `Check that your GitHub token may read the repository's secrets, then run \`${again}\` again.`,
      },
    );
  }
  const kept =
    repository === undefined
      ? undefined
      : keptSecretDate(await readSecretDates(deps.paths), repository, place);
  const record = await readAppValues(deps);
  // The date is GitHub's; the hash is there for a run that stopped between that and the record.
  const same =
    now !== undefined &&
    kept?.updatedAt === now &&
    record !== undefined &&
    kept.sha256 === sha256Hex(appEnvText(record.app));
  if (same) return;
  const flags = await flagsOf(deps);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${cant}: ${now === undefined ? `GitHub doesn't say when it got ${place.name}, which the app's deploys take their settings from` : `${place.name} in GitHub, which the app's deploys take their settings from, isn't what this computer has on record as stored last`}. ${unchanged}`,
    {
      hint: `${newestValues(flags)} If this is that computer, run \`opscrew provision${flags}\`, which stores them again. Then run \`${again}\` again.`,
    },
  );
}
