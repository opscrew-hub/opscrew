/** Readers of an engine plan's JSON (`show -json`) that several policy checks share. */
import { isRecord } from "@opscrew/core";

/**
 * Every resource's configuration `expressions`, from the plan's `configuration` section (the root
 * module and its module calls), keyed by address without instance keys
 * (`module.access.cloudflare_zero_trust_access_application.ssh`).
 */
export function configResourceExpressions(
  planJson: unknown,
): ReadonlyMap<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!isRecord(planJson) || !isRecord(planJson.configuration)) return map;
  const root = planJson.configuration.root_module;
  const walk = (mod: unknown, prefix: string) => {
    if (!isRecord(mod)) return;
    if (Array.isArray(mod.resources)) {
      for (const res of mod.resources) {
        if (!isRecord(res) || typeof res.address !== "string") continue;
        const addr = prefix === "" ? res.address : `${prefix}.${res.address}`;
        if (isRecord(res.expressions)) map.set(addr, res.expressions);
      }
    }
    if (isRecord(mod.module_calls)) {
      for (const [name, call] of Object.entries(mod.module_calls)) {
        if (isRecord(call) && isRecord(call.module)) {
          walk(call.module, prefix === "" ? `module.${name}` : `${prefix}.module.${name}`);
        }
      }
    }
  };
  walk(root, "");
  return map;
}

/**
 * True when the root holds its Access applications back (`access_applications = false`): Cloudflare
 * refuses them on a zone that is not active yet, during a Cloudflare account move.
 */
export function accessApplicationsHeldBack(planJson: unknown): boolean {
  return (
    isRecord(planJson) &&
    isRecord(planJson.variables) &&
    isRecord(planJson.variables.access_applications) &&
    planJson.variables.access_applications.value === false
  );
}
