/**
 * A complete copy behind an old app that OpsCrew was starting again (feature 105, finding 13). The
 * way back to the old side first puts the move back to `deployed`, as a copy is out of date once the
 * old app takes writes again. If that app then never starts, because its server is gone, the copy on
 * the new side is still whole, and the last one there is. This computer's record keeps which window
 * made it, until the old app runs again: `--server-lost app` then goes on from it. Only the computer
 * that ran the window knows whether its copy is whole; any other one can't tell.
 */
import type { Retarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServerAddresses, updateServerAddresses } from "../shared";
import { LOST_FLAG } from "./lost-refusals";
import { ABORT_COMMAND, RUN_COMMAND } from "./texts";

type Deps = Pick<PhaseDeps, "paths">;
type CopiedMove = Pick<Retarget, "step" | "oldAppStoppedAt">;

/** Notes that this computer runs the window that stops the old app at `stoppedAt`. */
export async function noteWindow(deps: Deps, stoppedAt: string): Promise<void> {
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, window: stoppedAt },
  }));
}

/** Notes that the window which stopped the old app at `stoppedAt` copied all of the app's data. */
export async function noteWholeCopy(deps: Deps, stoppedAt: string): Promise<void> {
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, copied: stoppedAt },
  }));
}

/** The old app runs again: that copy is out of date, and the old side was not given up after all. */
export async function forgetWindow(deps: Deps): Promise<void> {
  const { copied, window, gaveUp } = (await readServerAddresses(deps.paths)).retarget ?? {};
  if (copied === undefined && window === undefined && gaveUp === undefined) return;
  await updateServerAddresses(deps.paths, (current) => {
    const { copied: _copied, window: _window, gaveUp: _word, ...move } = current.retarget ?? {};
    return { ...current, retarget: move };
  });
}

/**
 * What this computer knows of the copy on the new side while the move is at `deployed` and the old
 * app is stopped: whole, not whole, or `unknown` when another computer ran the window. `undefined`
 * at any other point of a move.
 */
async function copyOf(
  deps: Deps,
  { step, oldAppStoppedAt }: CopiedMove,
): Promise<"whole" | "part" | "unknown" | undefined> {
  if (step !== "deployed" || oldAppStoppedAt === undefined) return undefined;
  const { copied, window } = (await readServerAddresses(deps.paths)).retarget ?? {};
  if (copied === oldAppStoppedAt) return "whole";
  return window === oldAppStoppedAt ? "part" : "unknown";
}

/** True when the new side has a whole copy although the move went back to `deployed`. */
export const hasWholeCopy = async (deps: Deps, move: CopiedMove): Promise<boolean> =>
  (await copyOf(deps, move)) === "whole";

/**
 * The move as its data stands: `migrated` with a whole copy, whatever step it went back to, and
 * `copyUnknown` when this computer can't tell.
 */
export async function byItsData<M extends CopiedMove>(
  deps: Deps,
  move: M,
): Promise<M & { copyUnknown?: true }> {
  const copy = await copyOf(deps, move);
  if (copy === "whole") return { ...move, step: "migrated" };
  return copy === "unknown" ? { ...move, copyUnknown: true } : move;
}

/** The way on without the old side when this computer can't tell whether the copy is whole. */
export const copyKnownElsewhere = (flags: string): string =>
  `Run \`${RUN_COMMAND} ${LOST_FLAG}${flags}\` on the computer that ran the move: it knows, and goes on with that copy when it is whole. \`${ABORT_COMMAND} ${LOST_FLAG}${flags}\` undoes the move from here, but deletes that copy, which may be the last one.`;

/** The way out when the new side, which has the last copy, is gone as well. */
export const newSideGoneToo = (fresh: string, flags: string): string =>
  `If ${fresh} is gone for good too, \`${ABORT_COMMAND} ${LOST_FLAG}${flags}\` ends the move.`;
