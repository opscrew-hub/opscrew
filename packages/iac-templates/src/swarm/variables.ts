/**
 * The app's variables in a Swarm stack's environment. A stack has one environment for all its
 * services, which OpsCrew's own values (`OPSCREW_…`) share and which Docker Compose's settings
 * (`COMPOSE_…`) are read from. So an app variable with such a name goes there under another one,
 * and each service that gets it has it under its own (#670).
 */
import { type DeployPlan, RESERVED_PREFIXES } from "@opscrew/plan-schema";
import { jsImageVariables } from "../js/server";
import { phpImageVariables } from "../php/server";
import { pythonImageVariables } from "../python/server";
import { rubyImageVariables } from "../ruby/server";
import { SWARM_RELEASE_VARIABLE, SWARM_RUN_VARIABLE } from "./one-shot";

/** What the stack's environment puts before an app variable's name; none of OpsCrew's own has it. */
const APP_PREFIX = "OPSCREW_APPENV_";

/**
 * The name the app's variable `name` has in the stack's environment: its own, or behind
 * {@link APP_PREFIX} when it starts as OpsCrew's own or Docker Compose's settings do. No two
 * names share one: a name that starts with the prefix itself gets it once more.
 */
export function swarmAppVariable(name: string): string {
  const upper = name.toUpperCase();
  return RESERVED_PREFIXES.some(({ prefix }) => upper.startsWith(prefix))
    ? `${APP_PREFIX}${name}`
    : name;
}

/**
 * The variables OpsCrew sets itself in a container of `plan`'s app, of the names an app may use: the
 * two that tell the deploys of a stack apart, which OpsCrew reads on each of its services, and what
 * the image OpsCrew writes for the app's runtime works with.
 */
export function swarmOwnVariables(plan: DeployPlan): string[] {
  return [
    SWARM_RUN_VARIABLE,
    SWARM_RELEASE_VARIABLE,
    ...phpImageVariables(plan),
    ...pythonImageVariables(plan),
    ...rubyImageVariables(plan),
    ...jsImageVariables(plan),
  ];
}
