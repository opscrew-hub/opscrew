/**
 * A complete copy behind an old app that OpsCrew was starting again (feature 105, finding 13). The
 * way back to the old side first puts the move back to `deployed`, as a copy is out of date once the
 * old app takes writes again. If that app then never starts, because its server is gone, the copy on
 * the new side is still whole, and the last one there is. This computer's record keeps which window
 * made it, until the old app runs again: `--server-lost app` then goes on from it.
 */
import type { Retarget } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { readServerAddresses, updateServerAddresses } from "../shared";

type Deps = Pick<PhaseDeps, "paths">;

/** Notes that the window which stopped the old app at `stoppedAt` copied all of the app's data. */
export async function noteWholeCopy(deps: Deps, stoppedAt: string): Promise<void> {
  await updateServerAddresses(deps.paths, (current) => ({
    ...current,
    retarget: { ...current.retarget, copied: stoppedAt },
  }));
}

/** The old app runs again, so that copy is out of date. */
export async function dropWholeCopy(deps: Deps): Promise<void> {
  if ((await readServerAddresses(deps.paths)).retarget?.copied === undefined) return;
  await updateServerAddresses(deps.paths, (current) => {
    const { copied: _stoppedAt, ...move } = current.retarget ?? {};
    return { ...current, retarget: move };
  });
}

/** True when the new side has a whole copy although the move went back to `deployed`. */
export async function hasWholeCopy(
  deps: Deps,
  move: Pick<Retarget, "step" | "oldAppStoppedAt">,
): Promise<boolean> {
  if (move.step !== "deployed" || move.oldAppStoppedAt === undefined) return false;
  return (await readServerAddresses(deps.paths)).retarget?.copied === move.oldAppStoppedAt;
}

/** The move as its data stands: `migrated` with a whole copy, whatever step it went back to. */
export async function byItsData<M extends Pick<Retarget, "step" | "oldAppStoppedAt">>(
  deps: Deps,
  move: M,
): Promise<M> {
  return (await hasWholeCopy(deps, move)) ? { ...move, step: "migrated" } : move;
}
