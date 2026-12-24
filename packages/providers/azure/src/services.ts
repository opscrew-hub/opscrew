/** What a target's app is connected to, and how its settings are named at Azure (issue #540). */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError, azureVaultSecretName } from "./connector";

/**
 * Whether the app's image is in a registry of its own at Azure. A plan made before OpsCrew had one
 * has no `registry`, and stays with GitHub's until the next design.
 */
export function hasOwnRegistry(target: AzureTarget): boolean {
  return target.components.registry !== undefined && target.compute !== "vm-compose";
}

/** The managed database and cache OpsCrew connects the app to; none yet on a virtual machine. */
export function azureAppServices(target: AzureTarget): ManagedCloudAppServices {
  const { database, cache } = target.components;
  if (target.compute === "vm-compose") return {};
  return {
    ...(database === undefined
      ? {}
      : {
          database: {
            engine: database.service === "flexible-mysql" ? "mysql" : "postgres",
          } as const,
        }),
    ...(cache === undefined ? {} : { cache: { tls: true } }),
  };
}

/** One of the app's variables: its secret in the Key Vault, and the Container App's name for it. */
export interface AzureSecretReference {
  readonly variable: string;
  readonly vaultName: string;
  readonly appName: string;
}

/**
 * The references a deploy gives the app for its variables.
 * @throws AzureProviderError when two variables have one name at Azure, which knows no upper case
 * and no underscore.
 */
export function azureSecretReferences(names: readonly string[]): AzureSecretReference[] {
  const taken = new Map<string, string>();
  return [...new Set(names)].map((variable) => {
    const vaultName = azureVaultSecretName(variable);
    // A Container App's secret: lower-case letters, digits and dashes, none of them at an end.
    const appName = vaultName.toLowerCase().replace(/^-+|-+$/g, "");
    const other = taken.get(appName);
    if (other !== undefined || appName === "") {
      throw new AzureProviderError(
        "INVALID_INPUT",
        `Azure can't keep the variable ${variable}${other === undefined ? "" : ` beside ${other}: both are ${appName} there`}. Rename ${other === undefined ? "it" : "one of them"} in your code, then run opscrew analyze and opscrew design again.`,
      );
    }
    taken.set(appName, variable);
    return { variable, vaultName, appName };
  });
}
