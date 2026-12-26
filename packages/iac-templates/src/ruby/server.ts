/**
 * Feature 085's Ruby runtimes on a server, a Portainer stack and Swarm (T8504): what the app's
 * Compose service and kamal-proxy change for a plan that sets `app.build.rubyRuntime`, as feature
 * 084's do for a Python runtime.
 *
 * Caddy terminates TLS and passes each request to the app's kamal-proxy, which forwards Caddy's
 * `X-Forwarded-*` headers (`--forward-headers`); Rails trusts them for the client's address only
 * from private and loopback addresses. Docker's stop grace is the drain plus
 * `RUBY_STOP_BUFFER_SECONDS`, so the server's graceful shutdown ends before Docker kills it. On the
 * image OpsCrew writes, the app gets a `/tmp` only its user can open ({@link RUBY_TMPFS}), the
 * drain the entrypoint passes to the server ({@link rubyEntrypointEnv}) and the plan's memory for
 * the worker sizer. The image runs as uid 10001 (its `USER`), so Compose sets no `user:`, as for
 * feature 084's.
 *
 * A plan without `rubyRuntime` gets none of it, so its files stay byte for byte as they were
 * (SC-8501).
 */
import type { DeployPlan, RubyRuntime } from "@opscrew/plan-schema";
import { RUBY_TMPFS, rubyEntrypointEnv } from "./entrypoint";

/** The plan's Ruby runtime (`app.build.rubyRuntime`); undefined for any other app. */
export function rubyRuntimeOf(plan: DeployPlan): RubyRuntime | undefined {
  return plan.app.build?.rubyRuntime;
}

/** True when the app's image is the one OpsCrew writes for its Ruby runtime. */
function rubyImage(plan: DeployPlan): boolean {
  return rubyRuntimeOf(plan) !== undefined && plan.app.build?.builder === "generated-dockerfile";
}

/**
 * The environment every container of the app's image gets on the image OpsCrew writes for a Ruby
 * runtime: the drain the entrypoint checks and passes to the server's graceful shutdown, and the
 * plan's memory (`app.memoryMb`), which the worker sizer takes where the container's cgroup sets no
 * memory limit (the sizer's plan step; the plan holds no CPU count, so the sizer counts the
 * server's CPUs itself). Empty for any other app.
 */
export function rubyRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  if (!rubyImage(plan)) return {};
  return {
    ...rubyEntrypointEnv(plan.deploy.drainSeconds),
    OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(plan.app.memoryMb),
  };
}

/**
 * The app service's `tmpfs` on the image OpsCrew writes for a Ruby runtime ({@link RUBY_TMPFS});
 * nothing for the user's own Dockerfile, whose user OpsCrew does not set, or for any other app.
 */
export function rubyTmpfs(plan: DeployPlan): { tmpfs?: string[] } {
  return rubyImage(plan) ? { tmpfs: [RUBY_TMPFS] } : {};
}

/**
 * The flags a Ruby runtime adds to `kamal-proxy deploy`: `--forward-headers`, so kamal-proxy
 * passes on the `X-Forwarded-For` and `X-Forwarded-Proto` Caddy set. kamal-proxy already does that
 * while its TLS is off, as OpsCrew runs it; the flag pins it, so a later `--tls` can't turn it off.
 * Empty for any other app.
 */
export function rubyKamalProxyFlags(plan: DeployPlan): string {
  return rubyRuntimeOf(plan) === undefined ? "" : " --forward-headers";
}

/**
 * The variables of OpsCrew's own that the image it writes for a Ruby runtime works with, which the
 * entrypoint and the worker sizer read. Empty for any other app.
 */
export function rubyImageVariables(plan: DeployPlan): readonly string[] {
  return rubyImage(plan) ? RUBY_IMAGE_VARIABLES : [];
}

const RUBY_IMAGE_VARIABLES = [
  "OPSCREW_RUBY_DRAIN_SECONDS",
  "OPSCREW_RUBY_FALLBACK_CPUS",
  "OPSCREW_RUBY_FALLBACK_MEMORY_MB",
  "OPSCREW_RUBY_FIXED_WORKERS",
];
