/**
 * Who else holds the app before a restore stops it (feature 100, ADR 0042's "one hold"): a
 * rotation, a move or a promotion is changing the app's data or settings, and a restore that took
 * its hold over would start the app in the middle of that and then remove the hold. Read here too,
 * since a server may still have a `snapshot.sh` that doesn't know every holder.
 */
import { describeHold, HOLD_FILE, holdTest, OpsCrewError, parseHold } from "@opscrew/core";
import { NOTHING_CHANGED } from "../promote/shared";
import { hostFailure, READ_TIMEOUT_MS, type ScriptHost } from "./hosts";
import type { SnapshotRun } from "./run";

/** True when `text`, what {@link HOLD_FILE} says (`undefined` without one), is someone else's hold. */
function isOther(text: string | undefined): text is string {
  return text !== undefined && parseHold(text).by !== "restore";
}

/**
 * Refuses while `text`, what {@link HOLD_FILE} says (`undefined` without one), is anyone's hold but
 * a restore's, whose own next run goes on with it.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming who holds the app and the command that ends it.
 */
export function refuseOtherHold(text: string | undefined, flags: string): void {
  if (!isOther(text)) return;
  const { who, end } = describeHold(parseHold(text), flags);
  throw new OpsCrewError("PHASE_PRECONDITION", `${who} holds the app. ${NOTHING_CHANGED}`, {
    hint: end,
  });
}

/** What {@link HOLD_FILE} says on `app`, or `undefined` when nothing holds the app. */
async function readHold(run: SnapshotRun, app: ScriptHost): Promise<string | undefined> {
  const read = await app.run(
    `if ${holdTest()}; then echo "held $(head -n 1 ${HOLD_FILE})"; fi`,
    READ_TIMEOUT_MS,
  );
  if (read.exitCode !== 0 || read.timedOut === true) {
    throw hostFailure(run, app, read, "see whether something else holds the app");
  }
  return /^held ?(.*)$/m.exec(read.stdout)?.[1];
}

/** {@link refuseOtherHold} on what the app's server (`app`), or this computer, says now. */
export async function requireNoOtherHold(run: SnapshotRun, app: ScriptHost): Promise<void> {
  refuseOtherHold(await readHold(run, app), run.flags);
}

/** True when the app's hold, if any, is a restore's; false too when it can't be read. */
export async function restoreMayResume(run: SnapshotRun, app: ScriptHost): Promise<boolean> {
  return readHold(run, app).then(
    (text) => !isOther(text),
    () => false,
  );
}
