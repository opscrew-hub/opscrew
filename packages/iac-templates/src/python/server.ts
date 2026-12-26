/**
 * Feature 084's Python runtimes on a server, a Portainer stack and Swarm (T8404): what the app's
 * Compose service and kamal-proxy change for a plan that sets `app.build.pythonRuntime`.
 *
 * Caddy terminates TLS and passes each request to the app's kamal-proxy, which forwards Caddy's
 * `X-Forwarded-*` headers (`--forward-headers`), and the server trusts them only from private and
 * loopback addresses. Docker's stop grace is the drain plus `PYTHON_STOP_BUFFER_SECONDS`, so
 * the server's graceful shutdown ends before Docker kills it. On the image OpsCrew writes, the app
 * gets a `/tmp` only its user can open ({@link PYTHON_TMPFS}), the drain the entrypoint passes
 * to the server ({@link pythonEntrypointEnv}) and, for a runtime with sized workers, the plan's
 * memory for the worker sizer.
 *
 * A plan without `pythonRuntime` gets none of it, so its files stay byte for byte as they were
 * (SC-8401).
 */
import type { DeployPlan, PythonRuntime } from "@opscrew/plan-schema";
import { compiledRuntimeLanguageOf, compiledStopGraceSeconds } from "../compiled/server";
import { elixirStopGraceSeconds } from "../elixir/dockerfile";
import { isElixirPlan } from "../elixir/server";
import { jsStopGraceSeconds } from "../js/entrypoint";
import { jsRuntimeOf } from "../js/server";
import { stopGraceSecondsOf } from "../php/server";
import { rubyStopGraceSeconds } from "../ruby/entrypoint";
import { rubyRuntimeOf } from "../ruby/server";
import { PYTHON_TMPFS, pythonEntrypointEnv, pythonStopGraceSeconds } from "./entrypoint";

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
 * Python runtime: the drain the entrypoint checks and passes to the server's graceful shutdown,
 * and for a runtime with sized workers the plan's memory (`app.memoryMb`), which the worker sizer
 * takes where the container's cgroup sets no memory limit (the sizer's plan step; the plan holds
 * no CPU count, so the sizer counts the server's CPUs itself). Empty for any other app.
 */
export function pythonRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  if (!pythonImage(plan)) return {};
  const runtime = pythonRuntimeOf(plan);
  const sized = runtime !== "daphne" && runtime !== "hypercorn";
  return {
    ...pythonEntrypointEnv(plan.deploy.drainSeconds),
    ...(sized ? { OPSCREW_PYTHON_FALLBACK_MEMORY_MB: String(plan.app.memoryMb) } : {}),
  };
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
 * `PYTHON_STOP_BUFFER_SECONDS` on a Python runtime, or `RUBY_STOP_BUFFER_SECONDS` on a Ruby one
 * (feature 085), or `JS_STOP_BUFFER_SECONDS` on a JavaScript one (feature 086), else feature 083's `stopGraceSecondsOf` (a PHP runtime's, or the drain plus 5
 * seconds for any other app).
 */
export function appStopGraceSeconds(plan: DeployPlan): number {
  if (pythonRuntimeOf(plan) !== undefined) {
    return pythonStopGraceSeconds(plan.deploy.drainSeconds);
  }
  if (rubyRuntimeOf(plan) !== undefined) return rubyStopGraceSeconds(plan.deploy.drainSeconds);
  if (jsRuntimeOf(plan) !== undefined) return jsStopGraceSeconds(plan.deploy.drainSeconds);
  if (isElixirPlan(plan)) return elixirStopGraceSeconds(plan.deploy.drainSeconds);
  if (compiledRuntimeLanguageOf(plan) !== undefined) {
    return compiledStopGraceSeconds(plan.deploy.drainSeconds);
  }
  return stopGraceSecondsOf(plan);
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

/**
 * The variables of OpsCrew's own that the image it writes for a Python runtime works with: what the
 * entrypoint and the worker sizer read, and what they export to the server. Empty for any other app.
 */
export function pythonImageVariables(plan: DeployPlan): readonly string[] {
  return pythonImage(plan) ? PYTHON_IMAGE_VARIABLES : [];
}

const PYTHON_IMAGE_VARIABLES = [
  "OPSCREW_PYTHON_CPU_MULTIPLIER",
  "OPSCREW_PYTHON_DRAIN_SECONDS",
  "OPSCREW_PYTHON_FALLBACK_CPUS",
  "OPSCREW_PYTHON_FALLBACK_MEMORY_MB",
  "OPSCREW_PYTHON_FIXED_WORKERS",
  "OPSCREW_PYTHON_PER_WORKER_MB",
  "OPSCREW_PYTHON_RESERVE_MB",
  "OPSCREW_PYTHON_WORKERS",
];
