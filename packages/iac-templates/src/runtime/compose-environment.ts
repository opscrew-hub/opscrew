/**
 * What a generated `compose.yaml` sets itself on the app's container. In a file of its own, so that
 * the pipeline's modules can read it without the whole runtime, which itself needs them.
 */
import { type DeployPlan, linuxGsmOf, webProcessOf } from "@opscrew/plan-schema";
import { compiledRuntimeEnvironment } from "../compiled/server";
import { jsRuntimeEnvironment } from "../js/server";
import { pythonRuntimeEnvironment } from "../python/server";
import { imageEnvironment } from "../railpack-laravel";
import { rubyRuntimeEnvironment } from "../ruby/server";
import { gameAgentAppEnvironment } from "./game-agent";

/**
 * Environment map the generated `compose.yaml` sets directly on the app container (`environment:`):
 * `PORT` for a web process, runtime tuning variables, and game-agent IDs.
 */
export function composeEnvironmentMap(plan: DeployPlan): Record<string, string> {
  const native = linuxGsmOf(plan) !== undefined;
  const web = native ? undefined : webProcessOf(plan);
  return {
    ...(web !== undefined ? { PORT: String(web.port) } : {}),
    ...imageEnvironment(plan),
    ...pythonRuntimeEnvironment(plan),
    ...rubyRuntimeEnvironment(plan),
    ...compiledRuntimeEnvironment(plan),
    ...jsRuntimeEnvironment(plan),
    ...gameAgentAppEnvironment(plan),
  };
}

/**
 * Variable names the generated `compose.yaml` sets in the app container's `environment:` map (such
 * as `PORT` or runtime tuning variables), which silently override `app.env` entries of the same
 * name (feature 116, L1).
 */
export function composeEnvironmentNames(plan: DeployPlan): string[] {
  return Object.keys(composeEnvironmentMap(plan)).sort();
}
