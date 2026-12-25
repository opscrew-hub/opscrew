/** What a target's app is connected to, and how its settings are named at Azure (issue #540). */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError, azureVaultSecretName } from "./connector";
import { azureReleaseRefusal } from "./release";

/**
 * Whether the app's image is in a registry of its own at Azure. A plan made before OpsCrew had one
 * has no `registry`, and stays with GitHub's until the next design.
 */
export function hasOwnRegistry(target: AzureTarget): boolean {
  return target.components.registry !== undefined;
}

/**
 * Whether the database takes only connections with TLS; `undefined` for one that OpsCrew made before
 * it knew the choice, which stays as Azure has it. From the internet always, whatever the plan says.
 * @throws AzureProviderError when the plan's value isn't true or false.
 */
export function azureDatabaseTls(target: AzureTarget): boolean | undefined {
  const { requireTls } = target.components.database?.config ?? {};
  if (requireTls === undefined) return undefined;
  if (typeof requireTls !== "boolean") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `database.requireTls is ${JSON.stringify(requireTls)}, and it can only be true or false.`,
    );
  }
  return requireTls || target.guardrails.privateDatabase === false;
}

/** The managed database and cache OpsCrew connects the app to. */
export function azureAppServices(target: AzureTarget): ManagedCloudAppServices {
  const { database, cache } = target.components;
  const releaseCommand = azureReleaseRefusal(target);
  return {
    ...(database === undefined
      ? {}
      : {
          database: {
            engine: database.service === "flexible-mysql" ? "mysql" : "postgres",
          } as const,
        }),
    ...(cache === undefined ? {} : { cache: { tls: true } }),
    ...(releaseCommand === undefined ? {} : { releaseCommand }),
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
