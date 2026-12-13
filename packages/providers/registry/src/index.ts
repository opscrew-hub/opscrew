/**
 * The built-in cloud server providers (ADR 0029, ADR 0041): the one place OpsCrew reads provider
 * facts from. Every definition in the generated list is validated when this module loads.
 */
import type { CloudProviderDefinition } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import { CLOUD_TARGET_PROVIDER_IDS } from "@opscrew/plan-schema";
import { CLOUD_PROVIDER_DEFINITIONS } from "./generated/definitions";
import { validateCloudProvider } from "./validate";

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
 * The built-in cloud server providers a plan may name as a cloud target, in order: every one but
 * those set up by host plans (ADR 0029, D15), as plan-schema's `CLOUD_TARGET_PROVIDER_IDS` says.
 */
export const CLOUD_TARGET_PROVIDERS: readonly CloudProviderDefinition[] = CLOUD_PROVIDERS.filter(
  (provider) => isCloudTargetId(provider.id),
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

/** The definition of the cloud server provider `id`; throws `INVALID_INPUT` for any other id. */
export function cloudProvider(id: string): CloudProviderDefinition {
  const found = CLOUD_PROVIDERS.find((provider) => provider.id === id);
  if (found !== undefined) return found;
  throw new OpsCrewError("INVALID_INPUT", `OpsCrew does not create servers on "${id}".`, {
    hint: `Choose one of its cloud providers: ${listText(CLOUD_PROVIDERS.map((provider) => provider.id))}.`,
  });
}
