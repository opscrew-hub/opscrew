/**
 * `opscrew rotate database` for an app on AWS, Azure or Google Cloud (issue #540): a new password
 * for the user OpsCrew connects the app to its cloud's database with, set once its plan's hash is
 * approved, then written to the cloud's secret store in the variables that hold it. It is also how
 * a database whose password the user, or another computer, set comes to have one kept here.
 */
import { posix, resolve } from "node:path";
import type { IacEngine, ManagedCloudDatabaseDualUsers } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { type DeployPlan, readOptionalArtifact } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
import {
  type DualLogins,
  dualLogins,
  requireNewestLogin,
  signedInAs,
  withLiveLogin,
} from "../provision/dual-login";
import {
  keepDatabasePassword,
  managedDatabaseValues,
  recordManagedValues,
  requireManagedDatabase,
  storeManagedValues,
} from "../provision/managed-values";
import { requestApproval } from "../shared/approvals";
import { chooseEngine } from "../shared/engine";
import {
  managedCloudName,
  notOnManagedCloud,
  previousOutputs,
  provisionCommand,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import { managedAddresses, managedAppServices } from "../shared/managed-services";
import type { DatedRepository } from "../shared/secret-dates";
import { databaseAt } from "../snapshot/cloud";
import { requireNoUnfinishedRestore } from "../snapshot/cloud-restore-record";
import type { CloudRotation } from "./cloud";
import { forgetCloudCandidates, newCloudValue } from "./cloud-candidates";

/** The name `opscrew rotate` takes for it. */
export const CLOUD_DATABASE = "database";

/** The cloud's package, and where the app's values go there: this environment's own store. */
export const cloudStore = (deps: PhaseDeps, plan: DeployPlan, engine: IacEngine) =>
  cloudOfPlan(plan).valueStore(deps, { plan, engine });

/**
 * Gives the app's database a new password.
 * @throws OpsCrewError `PHASE_PRECONDITION` where OpsCrew connects the app to no database, or its
 * address isn't known here, and `APPROVAL_REFUSED`; then nothing changed. `COMMAND_FAILED` where a
 * change stopped: the next `opscrew provision` finishes it.
 */
export async function rotateCloudDatabase(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { engine?: IacEngine; flags: string },
): Promise<CloudRotation> {
  const { root, environment } = deps.paths;
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const command = `opscrew rotate ${CLOUD_DATABASE}${options.flags}`;
  const engine = options.engine ?? (await chooseEngine(deps, plan.infra.engine));
  const outputs = await previousOutputs(engine, resolve(root, plan.infra.dir), deps.env);
  const { plugin, store } = await cloudStore(deps, plan, engine);
  const managed = managedAppServices(plugin, plan.target);
  if (managed.database === undefined || store.connector.setDatabasePassword === undefined) {
    throw noDatabase(plan);
  }
  const databaseEngine = managed.database.engine;
  const { database } = managedAddresses(outputs);
  if (database === undefined) {
    throw await noAddress(deps, plan);
  }
  await requireNoRestore(deps, plan, engine, outputs);
  const facts = await appFacts(deps);
  await requireManagedDatabase(deps, plan, managed, facts);

  if (managed.database.iamAuth === true) return byRole(deps);

  // A database with two logins (MongoDB Atlas) gets the new password on the one the app doesn't use,
  // so the running app keeps its own until the next deploy. The old one goes in a run of its own.
  const logins = await dualLogins(plan, store, outputs);
  const dualUsers =
    logins === undefined
      ? undefined
      : store.connector.databaseDualUsers?.({
          region: store.region,
          instance: database.instance,
          databaseName: database.name,
        });
  if (logins?.spare === true && dualUsers !== undefined) {
    return removeOldLogin(deps, plan, { plugin, store, outputs, logins, dualUsers, command });
  }
  const targetUser =
    logins === undefined ? database.user : logins.made ? logins.other : logins.active;

  const password = await newCloudValue(deps, CLOUD_DATABASE);
  const rotatedOutputs = signedInAs(outputs, logins, targetUser);
  const values = await managedDatabaseValues(plan, {
    managed,
    facts,
    outputs: rotatedOutputs,
    password,
  });
  const names = values.map(({ name }) => name);
  const account = await requireManagedAccount(deps, plugin, store.connector);
  const hash = sha256Hex(
    canonicalJson({
      rotation: "database",
      target: plugin.id,
      app: plan.app.name,
      environment,
      account,
      region: store.region,
      instance: database.instance,
      user: targetUser,
      ...(logins?.made === true ? { keepsUser: logins.active } : {}),
      names,
      new: sha256Hex(password),
    }),
  );
  const isAurora = managed.database.kind === "aurora-serverless-v2";
  const auroraNotes = isAurora
    ? ` Uses ModifyDBCluster${managed.database.minAcu === 0 ? " (waking the 0 ACU writer if auto-paused, which can take ~15-30 seconds)" : ""}${managed.database.engine === "postgres" ? " and rotates the non-superuser PostgreSQL roles (app_owner and app_runtime)" : ""}.`
    : "";
  const after =
    logins === undefined
      ? "The app keeps its open connections, but can't open a new one until its next deploy, so deploy right after."
      : `The running app goes on with its login ${logins.active}, which keeps its password: the next deploy moves it to ${targetUser}, and \`${command}\` then removes ${logins.active}.`;
  await requestApproval(deps, {
    title: `Give the database of ${plan.app.name} on ${cloud} a new password (${store.region})`,
    details: `Sets a new password for the user ${targetUser} of ${database.instance} in ${account}, then writes ${listText(names)} to ${store.store}.${auroraNotes} ${after} An app that uses a database of your own moves to this one, and no data is copied.`,
    hash,
    refused: { plan: "password rotation", unchanged: "Nothing was rotated.", again: command },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, store.connector, account);
  if (logins !== undefined && dualUsers !== undefined) {
    await dualUsers.upsert({ username: targetUser, password });
    // A run that stops before the store has it leaves the app, and this computer, with the login it
    // has: the new one is then the spare one, which the next run removes.
    await storeManagedValues(deps, {
      ...store,
      outputs: rotatedOutputs,
      values: {
        names,
        connected: { database: true },
        buildArgs: {},
        changes: async () => ({ values, waiting: [] }),
        keep: async () => undefined,
        record: async (written) => {
          await keepDatabasePassword(deps, databaseEngine, password);
          await recordManagedValues(deps, plan, written);
        },
      },
      action: `${store.provider}-rotate-database`,
      hash,
      again: command,
    });
    await forgetCloudCandidates(deps, [CLOUD_DATABASE]);
    const deploy = `run the ${posix.basename(plan.cicd.workflowPath)} workflow in GitHub (or push to ${plan.cicd.branch})`;
    return {
      hash,
      names,
      next: logins.made
        ? `${deploy}: it moves the app from the login ${logins.active} to ${targetUser}, and the running app works until then. Once that deploy has finished, run \`${command}\` once more to remove ${logins.active}.`
        : `${deploy}: until that deploy the app can't sign in to its database.`,
    };
  }
  // Kept first: a run that stops after it is finished by the next provision, with this password.
  await keepDatabasePassword(deps, databaseEngine, password);
  await storeManagedValues(deps, {
    ...store,
    outputs,
    values: {
      names,
      connected: { database: true },
      buildArgs: {},
      changes: async () => ({
        values,
        waiting: [],
        password: { user: database.user, instance: database.instance, password },
      }),
      keep: async () => undefined,
      record: async (written) => {
        await recordManagedValues(deps, plan, written);
      },
    },
    action: `${store.provider}-rotate-database`,
    hash,
    again: await provisionCommand(deps),
  });
  await forgetCloudCandidates(deps, [CLOUD_DATABASE]);
  return {
    hash,
    names,
    next: `run the ${posix.basename(plan.cicd.workflowPath)} workflow in GitHub (or push to ${plan.cicd.branch}) now: until that deploy the running app can't open a new connection to its database.`,
  };
}

/** Wave 4 (T11415): MongoDB Atlas with MONGODB-AWS IAM role auth rotates automatically via AWS STS. */
function byRole({ reporter }: Pick<PhaseDeps, "reporter">): CloudRotation {
  reporter.info(
    "MongoDB Atlas is configured with MONGODB-AWS IAM role authentication: AWS STS short-lived credentials rotate automatically and there is no static database password to rotate.",
  );
  return {
    names: [],
    next: "no action needed: MONGODB-AWS IAM role credentials rotate automatically on every AWS STS token refresh.",
  };
}

/**
 * Removes the login that the app had before its last rotation, or that a rotation which stopped had
 * made, once its plan's hash is approved: nothing else tells the user that it goes.
 */
async function removeOldLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: Awaited<ReturnType<typeof cloudStore>> & {
    outputs: Readonly<Record<string, unknown>>;
    logins: DualLogins;
    dualUsers: ManagedCloudDatabaseDualUsers;
    command: string;
    /** Looks again whether `logins` says what the app uses, where the store alone can't. */
    look?: (unchanged: string) => Promise<void>;
  },
): Promise<CloudRotation> {
  const { plugin, store, outputs, logins, dualUsers, command } = input;
  const { active, other } = logins;
  const { instance } = managedAddresses(outputs).database ?? {};
  const account = await requireManagedAccount(deps, plugin, store.connector);
  const hash = sha256Hex(
    canonicalJson({
      rotation: "database-remove-login",
      target: plugin.id,
      app: plan.app.name,
      environment: deps.paths.environment,
      account,
      region: store.region,
      instance,
      uses: active,
      removes: other,
    }),
  );
  await requestApproval(deps, {
    title: `Remove the old login ${other} of the database of ${plan.app.name} (${store.region})`,
    details: `Deletes the login ${other} of ${instance} in ${account}. The app's values in ${store.store} have ${active}, so every container that a deploy starts from now on signs in with that one. A container from before the last rotation still signs in as ${other} and loses its database at once: approve this only when a deploy after that rotation has finished. No password changes in this run, and no data is touched.`,
    hash,
    refused: {
      plan: "removal of the old login",
      unchanged: "Nothing was removed.",
      again: command,
    },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, store.connector, account);
  // Another computer may have rotated while the question was open.
  await input.look?.("Nothing was removed.");
  if ((await dualLogins(plan, store, outputs))?.active !== active) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The login that the app uses changed since this was approved. Nothing was removed.",
      { hint: `Run \`${command}\` again.` },
    );
  }
  await dualUsers.remove(other);
  await deps.audit.append({
    at: deps.clock.now().toISOString(),
    kind: "provider-call",
    actor: "opscrew",
    action: `${store.provider}-remove-database-login`,
    target: hash,
    decision: "approved",
    detail: `Removed the login ${other} of ${instance}; the app uses ${active}`,
  });
  return {
    hash,
    names: [],
    summary: `Removed the old login ${other}. The app's database has ${active} alone now.`,
    next: `the password didn't change: run \`${command}\` again when you want a new one.`,
  };
}

/**
 * Makes a new password for the cloud's database of an app on a host there, whose settings go with
 * its deploy (`isCloudHost`). Nothing changes at the cloud: the next provision sets the password in
 * its approved apply and gives it to the deploy workflow, so the app waits for one deploy alone. A
 * database with two logins gets it on the one the app doesn't use, and the old one goes in a run of
 * its own, as elsewhere.
 * @throws OpsCrewError `PHASE_PRECONDITION` where OpsCrew connects the app to no database, and where
 * the database has two logins and this computer doesn't know which one the app uses.
 */
export async function rotateHostDatabase(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { engine?: IacEngine; flags?: string; github?: () => Promise<DatedRepository> } = {},
): Promise<CloudRotation> {
  const plugin = await cloudOfPlan(plan).plugin(deps);
  const { database } = managedAppServices(plugin, plan.target);
  if (database === undefined) throw noDatabase(plan);
  await requireManagedDatabase(deps, plan, { database }, await appFacts(deps));
  if (database.iamAuth === true) return byRole(deps);
  const engine = options.engine ?? (await chooseEngine(deps, plan.infra.engine));
  const outputs = await previousOutputs(engine, resolve(deps.paths.root, plan.infra.dir), deps.env);
  if (managedAddresses(outputs).database === undefined) throw await noAddress(deps, plan);
  await requireNoRestore(deps, plan, engine, outputs);
  const { store } = await cloudStore(deps, plan, engine);
  const logins = await dualLogins(plan, store, outputs);
  const command = `opscrew rotate ${CLOUD_DATABASE}${options.flags ?? ""}`;
  const addresses = managedAddresses(outputs).database;
  const dualUsers =
    logins === undefined || addresses === undefined
      ? undefined
      : store.connector.databaseDualUsers?.({
          region: store.region,
          instance: addresses.instance,
          databaseName: addresses.name,
        });
  const look = (unchanged: string) =>
    requireNewestLogin(deps, plan, options.github, { again: command, unchanged });
  if (logins?.made === true) await look("Nothing was changed.");
  if (logins?.spare === true && dualUsers !== undefined) {
    const removal = { plugin, store, outputs, logins, dualUsers, command, look };
    return removeOldLogin(deps, plan, removal);
  }
  await keepDatabasePassword(deps, database.engine, await newCloudValue(deps, CLOUD_DATABASE));
  await forgetCloudCandidates(deps, [CLOUD_DATABASE]);
  if (logins?.made === true) {
    return {
      names: [],
      next: `run \`${await provisionCommand(deps)}\` and approve it: it gives the new password to the database's other login, ${logins.other}, and stores that for the deploy. The running app goes on with ${logins.active} until then. Then run the ${posix.basename(plan.cicd.workflowPath)} workflow in GitHub (or push to ${plan.cicd.branch}), and once that deploy has finished, run \`${command}\` once more to remove ${logins.active}.`,
    };
  }
  return {
    names: [],
    next: `run \`${await provisionCommand(deps)}\` and approve it: it gives the database its new password and stores it for the deploy. Then run the ${posix.basename(plan.cicd.workflowPath)} workflow in GitHub (or push to ${plan.cicd.branch}) at once: until that deploy the running app can't open a new connection to its database.`,
  };
}

/** @throws OpsCrewError `PHASE_PRECONDITION` while a restore of the database hasn't ended. */
async function requireNoRestore(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine: IacEngine,
  outputs: Readonly<Record<string, unknown>>,
): Promise<void> {
  await requireNoUnfinishedRestore(
    deps,
    plan,
    "change the database's password",
    {
      database: () => databaseAt(deps, plan, engine),
      outputs: async () =>
        withLiveLogin(deps, plan, { at: await databaseAt(deps, plan, engine), engine, outputs }),
    },
    { strict: true },
  );
}

/** What `opscrew analyze` found of the app, if it ran. */
async function appFacts(deps: PhaseDeps) {
  const found = await readOptionalArtifact("architecture", deps.paths.files.architecture).catch(
    () => undefined,
  );
  return found?.facts;
}

async function noAddress(deps: PhaseDeps, plan: DeployPlan): Promise<OpsCrewError> {
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew doesn't know the address of the app's database on ${cloud}. Nothing was changed.`,
    {
      hint: `Run \`${await provisionCommand(deps)}\` first, on the computer that has the infrastructure's state.`,
    },
  );
}

function noDatabase(plan: DeployPlan): OpsCrewError {
  return notOnManagedCloud(
    plan,
    "rotate a database's password",
    "OpsCrew didn't connect the app to a database there. Change the password where the database is, then give the app its new address with `opscrew rotate app:<NAME>`.",
  );
}
