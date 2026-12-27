/**
 * The built-in cloud server providers (ADR 0029, ADR 0041): the one place OpsCrew reads provider
 * facts from. Every definition in the generated list is validated when this module loads.
 */
import type { CloudProviderDefinition } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { CLOUD_TARGET_PROVIDER_IDS } from "@opscrew/plan-schema";
import { CLOUD_PROVIDER_DEFINITIONS } from "./generated/definitions";
import { validateCloudProvider } from "./validate";

/** Read-only plain token creation instructions for a cloud provider, safe for non-terminal UIs. */
export interface ProviderTokenSteps {
  readonly providerId: string;
  readonly displayName: string;
  readonly createUrl: string;
  readonly tokenSteps: string;
  readonly envVars: readonly string[];
  readonly mode: CloudProviderDefinition["credentials"]["mode"];
}

/** Minimal provider shape needed to format terminal credential-setup instructions. */
export interface CredentialFixInput {
  readonly texts: {
    readonly init: {
      readonly fix: string;
      readonly scopeNote: string;
    };
  };
}

export interface FormatCredentialFixOptions {
  /** When true, appends `texts.init.scopeNote` (which starts with a space when non-empty). */
  readonly includeScopeNote?: boolean;
}

/** The built-in cloud server providers, in the generated list's order (ADR 0041). */
export const CLOUD_PROVIDERS: readonly CloudProviderDefinition[] = CLOUD_PROVIDER_DEFINITIONS.map(
  (definition) => validateCloudProvider(definition),
);

/** True when `id` is one of plan-schema's cloud target providers. */
const isCloudTargetId = (id: string) =>
  (CLOUD_TARGET_PROVIDER_IDS as readonly string[]).includes(id);

/**
 * True when the built-in cloud server provider `id` declares its servers set up by host plans
 * (ADR 0029, D15), so a plan names it only in an own target's `created`; false for any other id.
 */
export function setsUpByHostPlan(id: string): boolean {
  return CLOUD_PROVIDERS.some((provider) => provider.id === id) && !isCloudTargetId(id);
}

/**
 * True when the built-in cloud server provider `id` orders its servers in declared locations
 * (priced, with a public address) rather than on the user's own hardware: derived from the
 * definition's declared location coordinates, never from a provider id.
 */
export function ordersInLocation(id: string): boolean {
  const found = CLOUD_PROVIDERS.find((provider) => provider.id === id);
  return found !== undefined && Object.keys(found.regions.coordinates).length > 0;
}

/**
 * True when OpsCrew reads the provider's prices live: with the user's credentials
 * (`livePricesVar`), or from a price list the provider publishes (`livePricesPublic`).
 */
export function hasLivePrices({ texts }: Pick<CloudProviderDefinition, "texts">): boolean {
  return texts.design.livePricesVar !== undefined || texts.design.livePricesPublic === true;
}

/**
 * The built-in cloud server providers a plan may name as a cloud target, in order: every one but
 * those set up by host plans (ADR 0029, D15), as plan-schema's `CLOUD_TARGET_PROVIDER_IDS` says.
 */
export const CLOUD_TARGET_PROVIDERS: readonly CloudProviderDefinition[] = CLOUD_PROVIDERS.filter(
  (provider) => isCloudTargetId(provider.id),
);

/**
 * The built-in cloud providers whose buckets may hold the encrypted copies of an app's snapshots, in
 * order: those `declaration.json` says so of (`objectStorage.backups`, feature 119).
 */
export const BACKUP_STORAGE_CLOUDS: readonly CloudProviderDefinition[] = CLOUD_PROVIDERS.filter(
  (provider) => provider.objectStorage?.backups !== undefined,
);

/**
 * Each cloud provider's credential variables and its name, for help texts: the first variable
 * (`HCLOUD_TOKEN for Hetzner Cloud`), or every variable of a set all of which are needed
 * (`A, B, C and D for Contabo`).
 */
export const CLOUD_CREDENTIALS: string = CLOUD_PROVIDERS.map(
  ({ credentials, displayName }) =>
    `${credentials.mode === "all" ? listText(credentials.envVars) : credentials.envVars[0]} for ${displayName}`,
).join(", ");

/**
 * Single composer for terminal credential-setup instructions (issue #426).
 * Returns the provider's terminal `texts.init.fix`, optionally appending `texts.init.scopeNote`.
 */
export function formatCredentialFix(
  provider: CredentialFixInput,
  options: FormatCredentialFixOptions = {},
): string {
  const { fix, scopeNote } = provider.texts.init;
  return options.includeScopeNote ? `${fix}${scopeNote}` : fix;
}

/**
 * Read-only list of plain token steps for cloud server providers, in registry order.
 * Display only; must not be included in any hashed plan/approval payload.
 * Never reads environment variable values. Skips any provider whose `texts.init.tokenSteps`
 * is absent or blank (e.g. an external provider).
 */
export function listTokenSteps(
  providers: readonly CloudProviderDefinition[] = CLOUD_PROVIDERS,
): readonly ProviderTokenSteps[] {
  const result: ProviderTokenSteps[] = [];
  for (const { id, displayName, credentials, texts } of providers) {
    const tokenSteps = texts.init.tokenSteps;
    if (typeof tokenSteps !== "string" || tokenSteps.trim() === "") continue;
    result.push({
      providerId: id,
      displayName,
      createUrl: credentials.createUrl,
      tokenSteps,
      envVars: [...credentials.envVars],
      mode: credentials.mode,
    });
  }
  return result;
}

/** The definition of the cloud server provider `id`; throws `INVALID_INPUT` for any other id. */
export function cloudProvider(id: string): CloudProviderDefinition {
  const found = CLOUD_PROVIDERS.find((provider) => provider.id === id);
  if (found !== undefined) return found;
  throw new OpsCrewError("INVALID_INPUT", `OpsCrew does not create servers on "${id}".`, {
    hint: `Choose one of its cloud providers: ${listText(CLOUD_PROVIDERS.map((provider) => provider.id))}.`,
  });
}
