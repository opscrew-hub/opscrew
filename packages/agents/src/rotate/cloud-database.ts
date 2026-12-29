/**
 * `opscrew rotate database` for an app on AWS, Azure or Google Cloud (issue #540): a new password
 * for the user OpsCrew connects the app to its cloud's database with, set once its plan's hash is
 * approved, then written to the cloud's secret store in the variables that hold it. It is also how
 * a database whose password the user, or another computer, set comes to have one kept here.
 */
import { posix, resolve } from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { canonicalJson, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import { type DeployPlan, readOptionalArtifact } from "@opscrew/plan-schema";
import { cloudOfPlan } from "../clouds";
import type { PhaseDeps } from "../context";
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
import { databaseAt } from "../snapshot/cloud";
import { requireNoUnfinishedRestore } from "../snapshot/cloud-restore-record";
import { activeDualDatabaseUser } from "../values/record";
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
  const { database } = managedAddresses(outputs);
  if (database === undefined) {
    throw await noAddress(deps, plan);
  }
  await requireNoRestore(deps, plan, engine, outputs);
  const facts = await appFacts(deps);
  await requireManagedDatabase(deps, plan, managed, facts);

  // Wave 4 (T11415): MongoDB Atlas with MONGODB-AWS IAM role auth rotates automatically via AWS STS.
  if (managed.database.kind === "mongodb-atlas" && managed.database.iamAuth === true) {
    deps.reporter.info(
      "MongoDB Atlas is configured with MONGODB-AWS IAM role authentication: AWS STS short-lived credentials rotate automatically and there is no static database password to rotate.",
    );
    return {
      names: [],
      next: "no action needed: MONGODB-AWS IAM role credentials rotate automatically on every AWS STS token refresh.",
    };
  }

  // Wave 4 (T11415 & B4): MongoDB Atlas SCRAM-SHA-256 zero-downtime dual-user swap (`opscrew_a` <-> `opscrew_b`).
  // We read the currently active slot from recorded app values (falling back to Atlas users / output),
  // create or update the alternate slot, write MONGODB_URI with the alternate slot, and keep the
  // previous slot alive so running containers experience zero dropped connections until the next
  // deploy rolls out (the next `opscrew provision` or subsequent `opscrew rotate database` retires it).
  const dualUsers =
    managed.database.kind === "mongodb-atlas"
      ? store.connector.databaseDualUsers?.({
          region: store.region,
          instance: database.instance,
          databaseName: database.name,
        })
      : undefined;
  let targetUser = database.user;
  let retiredUser: string | undefined;
  let targetUserExisted = false;
  if (dualUsers !== undefined) {
    const existing = await dualUsers.list();
    const hasA = existing.some((u) => u.username === "opscrew_a");
    const hasB = existing.some((u) => u.username === "opscrew_b");
    const recordedActive = await activeDualDatabaseUser(deps);
    if (recordedActive !== undefined) {
      targetUser = recordedActive === "opscrew_a" ? "opscrew_b" : "opscrew_a";
      retiredUser = recordedActive;
    } else if (hasA && !hasB) {
      targetUser = "opscrew_b";
      retiredUser = "opscrew_a";
    } else if (hasB && !hasA) {
      targetUser = "opscrew_a";
      retiredUser = "opscrew_b";
    } else {
      targetUser = database.user === "opscrew_a" ? "opscrew_b" : "opscrew_a";
      retiredUser = targetUser === "opscrew_b" ? "opscrew_a" : "opscrew_b";
    }
    targetUserExisted = existing.some((u) => u.username === targetUser);
  }

  const password = await newCloudValue(deps, CLOUD_DATABASE);
  const rotatedOutputs =
    targetUser === database.user ? outputs : { ...outputs, database_user: targetUser };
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
      ...(retiredUser === undefined ? {} : { retireUser: retiredUser }),
      names,
      new: sha256Hex(password),
    }),
  );
  const isAurora = managed.database.kind === "aurora-serverless-v2";
  const auroraNotes = isAurora
    ? ` Uses ModifyDBCluster${managed.database.minAcu === 0 ? " (waking the 0 ACU writer if auto-paused, which can take ~15-30 seconds)" : ""}${managed.database.engine === "postgres" ? " and rotates the non-superuser PostgreSQL roles (app_owner and app_runtime)" : ""}.`
    : "";
  const dualUserNotes =
    dualUsers !== undefined && retiredUser !== undefined
      ? ` Zero-downtime dual-user swap on MongoDB Atlas: creates/updates ${targetUser} and updates ${listText(names)} in ${store.store} while keeping ${retiredUser} active so running containers stay connected until your next deploy; the next \`opscrew provision\` retires ${retiredUser}.`
      : "";
  await requestApproval(deps, {
    title: `Give the database of ${plan.app.name} on ${cloud} a new password (${store.region})`,
    details: `Sets a new password for the user ${targetUser} of ${database.instance} in ${account}, then writes ${listText(names)} to ${store.store}.${auroraNotes}${dualUserNotes} ${dualUsers !== undefined ? "Deploy right after so new containers switch to the rotated login." : "The app keeps its open connections, but can't open a new one until its next deploy, so deploy right after."} An app that uses a database of your own moves to this one, and no data is copied.`,
    hash,
    refused: { plan: "password rotation", unchanged: "Nothing was rotated.", again: command },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, store.connector, account);
  // Kept first: a run that stops after it is finished by the next provision, with this password.
  await keepDatabasePassword(deps, managed.database.engine, password);
  if (dualUsers !== undefined) {
    await dualUsers.upsert({ username: targetUser, password });
    try {
      await storeManagedValues(deps, {
        ...store,
        outputs: rotatedOutputs,
        values: {
          names,
          connected: { database: true },
          buildArgs: {},
          changes: async () => ({
            values,
            waiting: [],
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
    } catch (error) {
      // Secret store write failed: remove the newly created alternate user so the live user stays intact.
      if (!targetUserExisted) {
        await dualUsers.remove(targetUser).catch(() => undefined);
      }
      throw error;
    }
    await forgetCloudCandidates(deps, [CLOUD_DATABASE]);
    return {
      hash,
      names,
      next: `run the ${posix.basename(plan.cicd.workflowPath)} workflow in GitHub (or push to ${plan.cicd.branch}) now so containers switch from ${retiredUser ?? "the previous login"} to ${targetUser} with zero downtime; then run \`${await provisionCommand(deps)}\` to retire ${retiredUser ?? "the previous login"}.`,
    };
  }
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

/**
 * Makes a new password for the cloud's database of an app on a host there, whose settings go with
 * its deploy (`isCloudHost`). Nothing changes at the cloud: the next provision sets the password in
 * its approved apply and gives it to the deploy workflow, so the app waits for one deploy alone.
 * @throws OpsCrewError `PHASE_PRECONDITION` where OpsCrew connects the app to no database.
 */
export async function rotateHostDatabase(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: { engine?: IacEngine } = {},
): Promise<CloudRotation> {
  const plugin = await cloudOfPlan(plan).plugin(deps);
  const { database } = managedAppServices(plugin, plan.target);
  if (database === undefined) throw noDatabase(plan);
  await requireManagedDatabase(deps, plan, { database }, await appFacts(deps));
  const engine = options.engine ?? (await chooseEngine(deps, plan.infra.engine));
  const outputs = await previousOutputs(engine, resolve(deps.paths.root, plan.infra.dir), deps.env);
  if (managedAddresses(outputs).database === undefined) throw await noAddress(deps, plan);
  await requireNoRestore(deps, plan, engine, outputs);
  await keepDatabasePassword(deps, database.engine, await newCloudValue(deps, CLOUD_DATABASE));
  await forgetCloudCandidates(deps, [CLOUD_DATABASE]);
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
    { database: () => databaseAt(deps, plan, engine), outputs: async () => outputs },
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
