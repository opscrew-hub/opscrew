/**
 * Whether an app's encrypted data is open (feature 081), as a server says it. This file imports nothing
 * of the other phases, so `verify`'s process check, which the moves read, may use it.
 */
import {
  appDirs,
  CRYPT_MOVE_FILE,
  cryptMountPoint,
  cryptUnlockedMarker,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";

/** How long the read may take. */
const READ_TIMEOUT_MS = 2 * 60_000;

/** True when `plan` has encryption at rest enabled (`dataEncryption`). */
export function isDataEncrypted(plan: Pick<DeployPlan, "dataEncryption">): boolean {
  return plan.dataEncryption !== undefined;
}

/** What the server says of the app's encrypted data. */
type CryptState = "unlocked" | "locked" | "moving";

/**
 * Prints `moving` while a move of the app's data into or out of the volume is unfinished. A damaged
 * record is none: no command could finish it.
 */
export const movingTest = (app: string) =>
  `if grep -qE '^opscrew-crypt-move ([2-9]|1 (in|out) (copying|switching|switched)$)' '${appDirs(app).app}/${CRYPT_MOVE_FILE}' 2>/dev/null; then printf 'moving\\n'`;

export function stateCommand(app: string): string {
  return `${movingTest(app)}; elif [ -f '${cryptUnlockedMarker(app)}' ] && mountpoint -q '${cryptMountPoint(app)}'; then printf 'unlocked\\n'; else printf 'locked\\n'; fi`;
}

export function stateOf(res: { exitCode: number; stdout: string }): CryptState {
  const said = res.exitCode === 0 ? res.stdout.trim() : "";
  return said === "unlocked" || said === "moving" ? said : "locked";
}

/**
 * Checks read-only over SSH whether the encrypted data of `app` is open, locked, or in the middle
 * of a move into or out of its volume.
 */
export async function readUnlockedState(remote: RemoteExec, app: string): Promise<CryptState> {
  return stateOf(await remote.run(stateCommand(app), { timeoutMs: READ_TIMEOUT_MS }));
}
