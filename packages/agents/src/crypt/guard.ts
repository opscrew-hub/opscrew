import { cryptMountPoint, cryptUnlockedMarker } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";

/** True when `plan` has encryption at rest enabled (`dataEncryption`). */
export function isDataEncrypted(plan: Pick<DeployPlan, "dataEncryption">): boolean {
  return plan.dataEncryption !== undefined;
}

/**
 * Checks read-only over SSH whether `/run/opscrew/unlocked/<app>` exists on the server.
 */
export async function readUnlockedState(
  remote: RemoteExec,
  app: string,
): Promise<"unlocked" | "locked"> {
  const marker = cryptUnlockedMarker(app);
  const mount = cryptMountPoint(app);
  const res = await remote.run(
    `if [ -f '${marker}' ] && mountpoint -q '${mount}'; then printf 'unlocked\\n'; else printf 'locked\\n'; fi`,
    { timeoutMs: READ_TIMEOUT_MS },
  );
  return res.exitCode === 0 && res.stdout.trim() === "unlocked" ? "unlocked" : "locked";
}

/**
 * Refuses with `PHASE_PRECONDITION` before any change when an encrypted environment's data is
 * locked after a server restart (FR-8118). Returns immediately for unencrypted environments.
 */
export async function requireUnlocked(
  plan: Pick<DeployPlan, "app" | "dataEncryption">,
  remote: RemoteExec,
  options: { what: string; environment?: string; flags?: string },
): Promise<void> {
  if (!isDataEncrypted(plan)) return;
  const state = await readUnlockedState(remote, plan.app.name);
  if (state === "unlocked") return;
  const envLabel = options.environment ?? "this environment";
  const flags = options.flags ?? "";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The encrypted data for ${envLabel} is locked after a restart, so OpsCrew cannot ${options.what}. ${NOTHING_CHANGED}`,
    {
      hint: `Run \`opscrew unlock${flags}\` first, then try again.`,
    },
  );
}

/**
 * {@link requireUnlocked} adapter for a `ScriptHost` (snapshots, restores, drills). Skips local
 * computer hosts and unencrypted environments.
 */
export async function requireUnlockedHost(
  plan: Pick<DeployPlan, "app" | "dataEncryption">,
  host: {
    local: boolean;
    run(command: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
  },
  options: { what: string; environment?: string; flags?: string },
): Promise<void> {
  if (host.local || !isDataEncrypted(plan)) return;
  const marker = cryptUnlockedMarker(plan.app.name);
  const mount = cryptMountPoint(plan.app.name);
  const res = await host.run(
    `if [ -f '${marker}' ] && mountpoint -q '${mount}'; then printf 'unlocked\\n'; else printf 'locked\\n'; fi`,
    READ_TIMEOUT_MS,
  );
  if (res.exitCode === 0 && res.stdout.trim() === "unlocked") return;
  const envLabel = options.environment ?? "this environment";
  const flags = options.flags ?? "";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The encrypted data for ${envLabel} is locked after a restart, so OpsCrew cannot ${options.what}. ${NOTHING_CHANGED}`,
    {
      hint: `Run \`opscrew unlock${flags}\` first, then try again.`,
    },
  );
}

/**
 * Refuses `opscrew retarget` and `opscrew provision --move` on an encrypted environment (FR-8118,
 * design 10), naming the safe way round. Returns immediately for unencrypted environments.
 */
export function refuseEncryptedMove(
  plan: Pick<DeployPlan, "dataEncryption">,
  options: { what: string; environment?: string; flags?: string },
): void {
  if (!isDataEncrypted(plan)) return;
  const envLabel = options.environment ?? "this environment";
  const flags = options.flags ?? "";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${envLabel} has encryption at rest enabled, so OpsCrew cannot ${options.what} while the data is encrypted. ${NOTHING_CHANGED}`,
    {
      hint: `Turn encryption off first (remove dataEncryption in opscrew/plan.yaml and run \`opscrew provision${flags}\`), complete the move, and then turn encryption back on — or provision a fresh encrypted environment and restore a snapshot.`,
    },
  );
}
