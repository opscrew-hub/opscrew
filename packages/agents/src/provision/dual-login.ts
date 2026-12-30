/**
 * Databases that the app signs in to with one of two logins (MongoDB Atlas; feature 114, T11415): a
 * rotation gives the other one a new password and lets the running app keep the one it has until its
 * next deploy. Which one the app uses is read where it is now, in the app's store or in the
 * database's own list, never from this computer's record, which another computer may have outdated.
 */
import type { IacEngine } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import type { ManagedDatabaseAt } from "../shared/managed-cloud";
import { managedAddresses } from "../shared/managed-services";
import { readAppValues } from "../values/record";
import { databaseAdminPassword, databasePassword, type ManagedStore } from "./managed-values";

type Store = Pick<ManagedStore, "region" | "readValue" | "store"> & {
  connector: Pick<ManagedStore["connector"], "databaseDualUsers">;
};
type Outputs = Readonly<Record<string, unknown>>;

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
  plan: Pick<DeployPlan, "app">,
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
      hint: "Check that this sign-in to the cloud may read the app's values, then run the same command again. If it may, look at the user name in the database address that the running app has, delete the other login under Database Access in MongoDB Atlas, and run the same command again.",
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
      hint: `Bring OpsCrew's values here with \`opscrew secrets restore\`, or give the database a new password with \`opscrew rotate database\`. Then run \`${again}\` again.`,
    },
  );
}
