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
import { loadAwsPlugin, requireAwsTarget, resolveAwsConnector } from "../aws/loader";
import { awsValueStore } from "../aws/provision";
import { loadAzurePlugin, resolveAzureConnector } from "../azure/loader";
import { azureValueStore } from "../azure/provision";
import type { PhaseDeps } from "../context";
import { loadGcpPlugin, resolveGcpConnector } from "../gcp/loader";
import { withOwnProject } from "../gcp/project";
import { gcpValueStore } from "../gcp/provision";
import {
  keepDatabasePassword,
  managedDatabaseValues,
  recordManagedValues,
  requireManagedDatabase,
  storeManagedValues,
} from "../provision/managed-values";
import { requestApproval } from "../shared/approvals";
import { chooseEngine } from "../shared/engine";
import { readOwnId } from "../shared/managed-address";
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
import { requireNoCutRestore, requireNoUnfinishedRestore } from "../snapshot/cloud-restore-record";
import type { CloudRotation } from "./cloud";
import { forgetCloudCandidates, newCloudValue } from "./cloud-candidates";

/** The name `opscrew rotate` takes for it. */
export const CLOUD_DATABASE = "database";

/** The environment's own Key Vault, which a change goes to whatever the terminal names. */
export function ownKeyVault(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine: IacEngine | undefined,
): Promise<string> {
  return readOwnId(deps, plan, {
    output: "key_vault_uri",
    variable: "AZURE_KEY_VAULT_URL",
    what: "Key Vault",
    change: true,
    engine,
  });
}

/** The cloud's package, and where the app's values go there: this environment's own store. */
async function cloudStore(deps: PhaseDeps, plan: DeployPlan, engine: IacEngine) {
  const { provider, region } = plan.target as { provider: string; region: string };
  if (provider === "aws") {
    const plugin = await loadAwsPlugin(deps, {});
    const connector = resolveAwsConnector(plugin, deps, {});
    return {
      plugin,
      store: awsValueStore(deps, { plan, target: requireAwsTarget(plan), connector }),
    };
  }
  if (provider === "azure") {
    const plugin = await loadAzurePlugin(deps, {});
    const connector = resolveAzureConnector(plugin, deps, {
      envOverrides: { AZURE_KEY_VAULT_URL: await ownKeyVault(deps, plan, engine) },
    });
    return { plugin, store: azureValueStore(connector, region) };
  }
  const plugin = await loadGcpPlugin(deps, {});
  const connector = resolveGcpConnector(plugin, await withOwnProject(deps, plan, engine, true), {});
  return {
    plugin,
    store: gcpValueStore(connector, region, { plan, environment: deps.paths.environment }),
  };
}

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
  const password = await newCloudValue(deps, CLOUD_DATABASE);
  const values = await managedDatabaseValues(plan, { managed, facts, outputs, password });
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
      user: database.user,
      names,
      new: sha256Hex(password),
    }),
  );
  await requestApproval(deps, {
    title: `Give the database of ${plan.app.name} on ${cloud} a new password (${store.region})`,
    details: `Sets a new password for the user ${database.user} of ${database.instance} in ${account}, then writes ${listText(names)} to ${store.store}. The app keeps its open connections, but can't open a new one until its next deploy, so deploy right after. An app that uses a database of your own moves to this one, and no data is copied.`,
    hash,
    refused: { plan: "password rotation", unchanged: "Nothing was rotated.", again: command },
  });
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, store.connector, account);
  // Kept first: a run that stops after it is finished by the next provision, with this password.
  await keepDatabasePassword(deps, managed.database.engine, password);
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
  const plugin = await loadAwsPlugin(deps, {});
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
  const what = "change the database's password";
  const at = await databaseAt(deps, plan, engine);
  await requireNoUnfinishedRestore(deps, plan, what, async () => at, { strict: true });
  await requireNoCutRestore(deps, plan, what, at, outputs);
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
