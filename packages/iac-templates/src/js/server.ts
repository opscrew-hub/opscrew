/**
 * Feature 086's JavaScript runtimes on a server, a Portainer stack and Swarm (T8603): what the
 * app's containers and kamal-proxy change for a plan that sets `app.build.jsRuntime`.
 *
 * Caddy terminates TLS and passes each request to the app's kamal-proxy, which forwards Caddy's
 * `X-Forwarded-*` headers (`--forward-headers`). Docker's stop grace is the drain plus
 * `JS_STOP_BUFFER_SECONDS`. Every container of the image runs read-only with a `/tmp` only its user
 * can open; the image's own `USER` is uid 10001.
 *
 * A plan without `jsRuntime` gets none of it, so its files stay byte for byte as they were
 * (SC-8601).
 */
import type { DeployPlan, JsRuntime } from "@opscrew/plan-schema";
import { JS_TMPFS } from "./entrypoint";
import { nodeMemoryEnv } from "./memory";

/**
 * The plan's JavaScript runtime (`app.build.jsRuntime`); undefined for any other app. The schema
 * takes the field only with the Dockerfile OpsCrew writes, so the image is always OpsCrew's.
 */
export function jsRuntimeOf(plan: Pick<DeployPlan, "app">): JsRuntime | undefined {
  return plan.app.build?.jsRuntime;
}

/**
 * The environment every container of the app's image gets: on Node.js the plan's memory, for a
 * container whose cgroup sets no limit. Empty for any other app.
 */
export function jsRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  return jsRuntimeOf(plan) === "node" ? nodeMemoryEnv(plan.app.memoryMb) : {};
}

/**
 * The read-only root and the private `/tmp` of every container of the app's image (the app, its
 * workers, cron, the release command). Empty for any other app.
 */
export function jsRuntimeSecurity(plan: DeployPlan): { read_only?: true; tmpfs?: string[] } {
  return jsRuntimeOf(plan) === undefined ? {} : { read_only: true, tmpfs: [JS_TMPFS] };
}

/**
 * The flags a JavaScript runtime adds to `kamal-proxy deploy`: `--forward-headers`, so kamal-proxy
 * passes on the `X-Forwarded-For` and `X-Forwarded-Proto` Caddy set. Empty for any other app.
 */
export function jsKamalProxyFlags(plan: DeployPlan): string {
  return jsRuntimeOf(plan) === undefined ? "" : " --forward-headers";
}

/** The variables of OpsCrew's own that the image of a JavaScript runtime works with. */
export function jsImageVariables(plan: DeployPlan): readonly string[] {
  return Object.keys(jsRuntimeEnvironment(plan));
}
