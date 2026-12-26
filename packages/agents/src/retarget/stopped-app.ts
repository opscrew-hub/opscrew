/**
 * A run that ended while the edge's check (#607) had the old side's app stopped: the next run and
 * `--finish` start it before anything else.
 */
import { OpsCrewError, upperFirst } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { startAfterCheck, stoppedForCheck } from "./edge";
import { needsOldSide } from "./gave-up";
import { moveBase, moveOf } from "./session";

/**
 * Starts the old side's app again when an earlier run on this computer left it stopped for that
 * check. Users first: called before the session opens, since a missing or expired token must not
 * keep the app offline. Not for a side that is lost or given up.
 * @throws OpsCrewError `COMMAND_FAILED` when it doesn't start.
 */
export async function startStoppedApp(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: Parameters<typeof moveBase>[2],
): Promise<void> {
  if (moveOf({ plan }).lost !== undefined || (await stoppedForCheck(deps)) === undefined) return;
  const base = await moveBase(deps, plan, input);
  await needsOldSide(base, async () => {
    const offline = await startAfterCheck(base);
    if (offline === undefined) return;
    throw new OpsCrewError("COMMAND_FAILED", `${upperFirst(offline.problem)}.`, {
      hint: offline.hint,
    });
  });
}
