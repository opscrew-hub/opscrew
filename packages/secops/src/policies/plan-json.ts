/** Readers of an engine plan's JSON (`show -json`) that several policy checks share. */
import { isRecord } from "@opscrew/core";

/**
 * What the plan JSON OpsCrew keeps and evaluates holds in place of every sensitive value (agents'
 * `maskSensitivePlanJson` writes it).
 */
export const SENSITIVE_VALUE = "(sensitive value)";

/**
 * What it holds in place of the root's sensitive `portainer_origin` (Portainer's address) and of a
 * planned value equal to it, so that the tunnel checks can tell a route to Portainer from one to
 * any other hidden address.
 */
export const PORTAINER_ORIGIN_VALUE = "(sensitive value of var.portainer_origin)";

/**
 * What it holds in place of the root's `portainer_origin` when that isn't the address OpsCrew
 * passed the engine (another variables file set it), so no route matches it.
 */
export const OTHER_ORIGIN_VALUE =
  "(sensitive value of var.portainer_origin, not the address OpsCrew passed)";

const MASKS: ReadonlySet<unknown> = new Set([
  SENSITIVE_VALUE,
  PORTAINER_ORIGIN_VALUE,
  OTHER_ORIGIN_VALUE,
]);

/** True for a text that stands in for a sensitive value in the plan JSON OpsCrew keeps. */
export function isMaskedValue(value: unknown): boolean {
  return MASKS.has(value);
}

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
 * The arguments' expressions the root module's call `module "<name>"` passes its module, from the
 * plan's `configuration` section, or `undefined` when it has none.
 */
export function moduleCallExpressions(
  planJson: unknown,
  name: string,
): Record<string, unknown> | undefined {
  if (!isRecord(planJson) || !isRecord(planJson.configuration)) return undefined;
  const root = planJson.configuration.root_module;
  const call = isRecord(root) && isRecord(root.module_calls) ? root.module_calls[name] : undefined;
  return isRecord(call) && isRecord(call.expressions) ? call.expressions : undefined;
}

/** The value the plan gives the root variable `name`, or `undefined` when it has none. */
export function rootVariable(planJson: unknown, name: string): unknown {
  if (!isRecord(planJson) || !isRecord(planJson.variables)) return undefined;
  const variable = planJson.variables[name];
  return isRecord(variable) ? variable.value : undefined;
}

/**
 * True when the root's boolean variable `name` is false. The engines write a value from
 * `terraform.tfvars.json` as a boolean and one passed as `-var`, as a Cloudflare move does, as text.
 */
export function rootVariableIsFalse(planJson: unknown, name: string): boolean {
  const value = rootVariable(planJson, name);
  return value === false || value === "false";
}

/**
 * True when the root holds its Access applications back (`access_applications = false`): Cloudflare
 * refuses them on a zone that is not active yet, during a Cloudflare account move.
 */
export function accessApplicationsHeldBack(planJson: unknown): boolean {
  return rootVariableIsFalse(planJson, "access_applications");
}
