/**
 * Feature 084's Python runtimes on a server, a Portainer stack and Swarm (T8404): what the app's
 * Compose service and kamal-proxy change for a plan that sets `app.build.pythonRuntime`.
 *
 * Caddy terminates TLS and passes each request to the app's kamal-proxy, which forwards Caddy's
 * `X-Forwarded-*` headers (`--forward-headers`), and the server trusts them only from private and
 * loopback addresses. Docker's stop grace is the drain plus `PYTHON_STOP_BUFFER_SECONDS`, so
 * the server's graceful shutdown ends before Docker kills it. On the image OpsCrew writes, the app
 * gets a `/tmp` only its user can open ({@link PYTHON_TMPFS}) and the drain the entrypoint passes
 * to the server ({@link pythonEntrypointEnv}).
 *
 * A plan without `pythonRuntime` gets none of it, so its files stay byte for byte as they were
 * (SC-8401).
 */
import type { DeployPlan, PythonRuntime } from "@opscrew/plan-schema";
import { PYTHON_TMPFS, pythonEntrypointEnv, pythonStopGraceSeconds } from "./entrypoint";

/** The seconds Docker's stop grace adds to the drain of an app without a Python runtime. */
const STOP_BUFFER_SECONDS = 5;

/** The plan's Python runtime (`app.build.pythonRuntime`); undefined for any other app. */
export function pythonRuntimeOf(plan: DeployPlan): PythonRuntime | undefined {
  return plan.app.build?.pythonRuntime;
}

/** True when the app's image is the one OpsCrew writes for its Python runtime. */
function pythonImage(plan: DeployPlan): boolean {
  return pythonRuntimeOf(plan) !== undefined && plan.app.build?.builder === "generated-dockerfile";
}

/**
 * The environment every container of the app's image gets on the image OpsCrew writes for a
 * Python runtime: the drain the entrypoint checks and passes to the server's graceful shutdown.
 * Empty for any other app.
 */
export function pythonRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  return pythonImage(plan) ? pythonEntrypointEnv(plan.deploy.drainSeconds) : {};
}

/**
 * The app service's `tmpfs` on the image OpsCrew writes for a Python runtime ({@link PYTHON_TMPFS});
 * nothing for the user's own Dockerfile or Railpack, whose users OpsCrew does not set, or for any
 * other app.
 */
export function pythonTmpfs(plan: DeployPlan): { tmpfs?: string[] } {
  return pythonImage(plan) ? { tmpfs: [PYTHON_TMPFS] } : {};
}

/**
 * How long Docker waits after SIGTERM before it kills the app: the drain plus
 * `PYTHON_STOP_BUFFER_SECONDS` on a Python runtime, plus 5 seconds for any other app.
 */
export function appStopGraceSeconds(plan: DeployPlan): number {
  const drain = plan.deploy.drainSeconds;
  return pythonRuntimeOf(plan) === undefined
    ? drain + STOP_BUFFER_SECONDS
    : pythonStopGraceSeconds(drain);
}

/**
 * The flags a Python runtime adds to `kamal-proxy deploy`: `--forward-headers`, so kamal-proxy
 * passes on the `X-Forwarded-For` and `X-Forwarded-Proto` Caddy set. kamal-proxy already does that
 * while its TLS is off, as OpsCrew runs it; the flag pins it, so a later `--tls` can't turn it off.
 * Empty for any other app.
 */
export function pythonKamalProxyFlags(plan: DeployPlan): string {
  return pythonRuntimeOf(plan) === undefined ? "" : " --forward-headers";
}
