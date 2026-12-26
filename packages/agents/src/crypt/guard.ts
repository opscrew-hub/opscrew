import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { NOTHING_CHANGED } from "../promote/shared";
import { READ_TIMEOUT_MS } from "../snapshot/hosts";
import { isDataEncrypted, movingTest, readUnlockedState, stateCommand, stateOf } from "./state";

export { isDataEncrypted, readUnlockedState } from "./state";

/** What a guard says it stopped, and for which environment. */
export interface CryptGuardOptions {
  what: string;
  environment?: string;
  flags?: string;
}

function refuseUnfinishedMove(options: CryptGuardOptions): never {
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `A move of the data of ${options.environment ?? "this environment"} into or out of its encrypted volume is unfinished, so OpsCrew cannot ${options.what}. ${NOTHING_CHANGED}`,
    { hint: `Run \`opscrew provision${options.flags ?? ""}\` to finish it, then try again.` },
  );
}

function refuseLocked(options: CryptGuardOptions): never {
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The encrypted data for ${options.environment ?? "this environment"} is locked after a restart, so OpsCrew cannot ${options.what}. ${NOTHING_CHANGED}`,
    { hint: `Run \`opscrew unlock${options.flags ?? ""}\` first, then try again.` },
  );
}

/**
 * Refuses with `PHASE_PRECONDITION` before any change when an encrypted environment's data is
 * locked after a server restart (FR-8118), or when a move of it is unfinished: which copy counts
 * is then only settled by `opscrew provision`. With `midMove` only the lock counts, for what
 * touches no data. Returns immediately for unencrypted environments.
 */
export async function requireUnlocked(
  plan: Pick<DeployPlan, "app" | "dataEncryption">,
  remote: RemoteExec,
  options: CryptGuardOptions & { midMove?: boolean },
): Promise<void> {
  if (!isDataEncrypted(plan)) return;
  const state = await readUnlockedState(remote, plan.app.name);
  if (state === "moving" && options.midMove !== true) refuseUnfinishedMove(options);
  if (state === "locked") refuseLocked(options);
}

/** The part of a `ScriptHost` the guards need. */
interface GuardHost {
  local: boolean;
  run(command: string, timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
}

/**
 * {@link requireUnlocked} adapter for a `ScriptHost` (snapshots, restores, drills). Skips local
 * computer hosts and unencrypted environments.
 */
export async function requireUnlockedHost(
  plan: Pick<DeployPlan, "app" | "dataEncryption">,
  host: GuardHost,
  options: CryptGuardOptions,
): Promise<void> {
  if (host.local || !isDataEncrypted(plan)) return;
  const state = stateOf(await host.run(stateCommand(plan.app.name), READ_TIMEOUT_MS));
  if (state === "moving") refuseUnfinishedMove(options);
  if (state === "locked") refuseLocked(options);
}

/**
 * Refuses while a move out of the encrypted volume is unfinished, for a plan that has no encryption
 * any more: what is restored now would go to one copy while the move still settles both.
 */
export async function requireNoUnfinishedMove(
  plan: Pick<DeployPlan, "app" | "dataEncryption">,
  host: GuardHost,
  options: CryptGuardOptions,
): Promise<void> {
  if (host.local || isDataEncrypted(plan)) return;
  const res = await host.run(
    `${movingTest(plan.app.name)}; else printf 'none\\n'; fi`,
    READ_TIMEOUT_MS,
  );
  if (stateOf(res) === "moving") refuseUnfinishedMove(options);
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
