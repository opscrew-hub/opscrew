/**
 * Feature 087's Elixir / Phoenix runtime wiring on a server, Portainer stack, and Swarm (T8704):
 * what the app's Compose service and `kamal-proxy` change for a plan whose language is `"elixir"`.
 *
 * - Caddy terminates TLS and proxies to `kamal-proxy`, which passes `X-Forwarded-For` and
 *   `X-Forwarded-Proto` (`--forward-headers`) to Bandit or Plug.Cowboy.
 * - Docker's `stop_grace_period` is `deploy.drainSeconds + ELIXIR_STOP_BUFFER_SECONDS`, giving
 *   BEAM (`init:stop/0`) time to finish draining in-flight HTTP requests before `SIGKILL`.
 * - On OpsCrew's generated Mix Release image (`builder: "generated-dockerfile"`), containers run
 *   with `read_only: true`, `cap_drop: ["ALL"]`, `no-new-privileges`, `uid 10001`, and a private
 *   `/tmp` tmpfs (`mode=0700,uid=10001,gid=10001`) for `RELEASE_TMP=/tmp/elixir`.
 *
 * Every non-Elixir plan gets none of this, keeping existing plans byte-for-byte identical (SC-8701).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { ELIXIR_TMPFS } from "./dockerfile";

/** True when the plan builds an Elixir / Phoenix application. */
export function isElixirPlan(plan: DeployPlan): boolean {
  return plan.app.build?.runtime.language === "elixir";
}

/** True when the app uses OpsCrew's generated hardened Elixir Mix Release Dockerfile. */
export function isElixirGeneratedImage(plan: DeployPlan): boolean {
  return isElixirPlan(plan) && plan.app.build?.builder === "generated-dockerfile";
}

/**
 * Private `/tmp` tmpfs mount for OpsCrew's generated Elixir Mix Release image ({@link ELIXIR_TMPFS}),
 * where `RELEASE_TMP=/tmp/elixir` writes runtime state on a read-only rootfs. Empty for any other app
 * or user-supplied Dockerfile.
 */
export function elixirTmpfs(plan: DeployPlan): { tmpfs?: string[] } {
  return isElixirGeneratedImage(plan) ? { tmpfs: [ELIXIR_TMPFS] } : {};
}

/**
 * Read-only root filesystem (`read_only: true`) for OpsCrew's generated Elixir Mix Release image.
 * Empty for user-supplied Dockerfiles (whose writable paths OpsCrew cannot assume) and non-Elixir plans.
 */
export function elixirReadOnly(plan: DeployPlan): { read_only?: true } {
  return isElixirGeneratedImage(plan) ? { read_only: true } : {};
}

/**
 * Extra `kamal-proxy deploy` flags for Elixir / Phoenix apps: `--forward-headers`, so Bandit and
 * Plug.Cowboy receive `X-Forwarded-For` and `X-Forwarded-Proto` from Caddy. Empty for non-Elixir plans.
 */
export function elixirKamalProxyFlags(plan: DeployPlan): string {
  return isElixirPlan(plan) ? " --forward-headers" : "";
}
