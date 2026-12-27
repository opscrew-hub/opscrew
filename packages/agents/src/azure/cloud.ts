/** Azure, as the commands ask it (`../clouds`). */
import type { IacEngine } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import { outputTexts } from "../clouds/outputs";
import type { Cloud } from "../clouds/types";
import type { PhaseDeps } from "../context";
import { readOwnId } from "../shared/managed-address";
import { AZURE_FACTS } from "./facts";
import {
  loadAzurePlugin,
  requireAzureTarget,
  resolveAzureConnector,
  runAzureAdvise,
  runAzureDesign,
  runAzureDestroy,
  runAzureDrift,
  runAzureLogs,
  runAzureProvision,
  runAzureRotateSecrets,
  runAzureSnapshotList,
  runAzureSnapshotTake,
  runAzureStatus,
  runAzureVerify,
} from "./index";
import { azureApp, azureDatabase } from "./operations";
import { azureValueStore, withBinding } from "./provision";

/** The environment's own Key Vault, which a change goes to whatever the terminal names. */
function ownKeyVault(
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

export const AZURE_CLOUD: Cloud = {
  ...AZURE_FACTS,
  design: (deps, input) => runAzureDesign(deps, input),
  provision: (deps, input) =>
    runAzureProvision(deps, {
      ...input,
      githubRepo: input.githubRepo ?? `owner/${input.plan.app.name}`,
    }),
  destroy: (deps, input) => runAzureDestroy(deps, input),
  drift: (deps, input) => runAzureDrift(deps, input),
  status: (deps, input) => runAzureStatus(deps, input),
  verify: (deps, input) => runAzureVerify(deps, input),
  logs: async (deps, input) => {
    const { workspaceId, server, lines } = await runAzureLogs(deps, input);
    return server === undefined
      ? { store: `Azure Log Analytics (${workspaceId})`, lines, note: "" }
      : {
          store: `The server ${server}`,
          lines,
          note: ". Azure gives back 4 KB of a server's answer at most, so these are the newest lines that fit in it; --service shows one part's.",
        };
  },
  advise: (deps, input) => runAzureAdvise(deps, input),
  // The app has one store there.
  requireStoreInUse: async () => undefined,
  rotateSecrets: async (deps, { plan, secrets, engine }) => {
    const url = await ownKeyVault(deps, plan, engine);
    return runAzureRotateSecrets(
      { ...deps, env: { ...deps.env, AZURE_KEY_VAULT_URL: url } },
      { plan, secrets: secrets.map((value) => ({ store: "key-vault" as const, ...value })) },
    );
  },
  valueStore: async (deps, { plan, engine }) => {
    const plugin = await loadAzurePlugin(deps);
    const connector = resolveAzureConnector(plugin, deps, {
      envOverrides: { AZURE_KEY_VAULT_URL: await ownKeyVault(deps, plan, engine) },
    });
    const { region } = requireAzureTarget(plan);
    return { plugin, store: azureValueStore(connector, region) };
  },
  snapshotList: (deps, { plan }) => runAzureSnapshotList(deps, { plan }),
  snapshotTake: (deps, { plan }) => runAzureSnapshotTake(deps, { plan }),
  database: (deps, { plan }) => azureDatabase(deps, { plan }),
  running: (deps, { plan }) => azureApp(deps, { plan }),
  plugin: (deps) => loadAzurePlugin(deps),
  connector: async (deps) => resolveAzureConnector(await loadAzurePlugin(deps), deps),
  connectorHere: (deps, plugin) => resolveAzureConnector(plugin, deps),
  withHttps: (target) => target,
  // It looks for the domain by its CNAME, or over HTTP where that has an address (its zone's root),
  // and documents no other way for a Container App.
  bindLast: (target, named) => {
    if (target.provider !== "azure") return target;
    const bound = withBinding(target, !named);
    if (named) delete bound.components.compute?.config.customDomainValidation;
    return bound;
  },
  deploySignIn: ({ deploy_client_id }) => outputTexts({ clientIdVar: deploy_client_id }),
};
