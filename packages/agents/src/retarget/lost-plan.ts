/**
 * What the plan that creates a lost server's replacement may do (feature 105, plan 2.3): create the
 * new server and point the app's records at it, and delete what a lost server OpsCrew created left
 * behind. It never deletes a server, a volume or a snapshot, and it always creates a server.
 */
import { isCloudProvider } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { destroyTexts } from "../destroy/texts";
import type { SavedPlan } from "../provision";
import { planStop } from "../shared";
import { moveProvider } from "../shared/vps-target";
import { listedAgain } from "./lost";
import {
  askProvider,
  forgetCancelled,
  isLeftoverType,
  isServerType,
  lostServerId,
} from "./lost-provider";
import { planBounded } from "./plans";
import { type MoveSession, moveOf } from "./session";
import { sideWords } from "./sides";
import { AAAA_RECORD, RUN_COMMAND } from "./texts";

const APP_MODULE = "module.server.";

/**
 * Right before that plan is made, off a server OpsCrew created: its provider is asked once more,
 * and a server it cancelled leaves OpsCrew's state, so the plan doesn't touch it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the provider lists the lost server again.
 */
export async function beforeLostPlan(session: MoveSession): Promise<void> {
  const { deps, plan, services } = session;
  const { target } = moveOf(session).from;
  if (!isCloudProvider(target.provider)) return;
  const answer = await askProvider(deps, plan, target.provider, services, {
    id: await lostServerId(deps),
  });
  if (answer.kind === "listed") throw await listedAgain(session, answer);
  await forgetCancelled(session, answer);
}

/** The check of that plan. `made`: an earlier run made the new server, whole or in part. */
export function lostPlanCheck(
  session: MoveSession,
  made: boolean,
  hint: string,
): (saved: Pick<SavedPlan, "changes" | "moves">) => void {
  const from = moveOf(session).from.target;
  const created = isCloudProvider(from.provider);
  const where = isCloudProvider(from.provider) ? destroyTexts(from.provider).console : "";
  const bounded = planBounded({
    lead: "The plan for the new server would also change, replace or delete what may still exist, so OpsCrew stopped. Nothing was changed.",
    change: (c) => {
      if (c.action === "create") return true;
      const own = c.address.startsWith(APP_MODULE);
      // A server there before the new one is made could only be the lost one.
      if (own && isServerType(c.type) && !made) return false;
      if (c.action === "update") return true;
      if (c.action === "replace") return own && (made || (created && isLeftoverType(c.type)));
      return (
        (c.action === "delete" && c.address === AAAA_RECORD) ||
        (created && own && isLeftoverType(c.type))
      );
    },
    // State moves change nothing that runs.
    move: () => true,
    hint: created
      ? `Look at each of them in ${where}. When nothing in it is needed any more, delete it there yourself (OpsCrew deletes nothing that could hold data), then run \`${RUN_COMMAND}\` again. ${hint}`
      : hint,
  });
  return (saved) => {
    bounded(saved);
    if (!made) requireServerCreated(session, saved.changes);
  };
}

/**
 * Stops when the plan creates no server although none was made yet: the state still counts on the
 * lost one.
 */
export function requireServerCreated(session: MoveSession, changes: SavedPlan["changes"]): void {
  const spec = cloudProvider(moveProvider(session.plan.target)).terraform.serverResourceType;
  const type = spec.split(".")[0];
  if (
    changes.some(
      (c) => c.action === "create" && c.type === type && c.address.startsWith(APP_MODULE),
    )
  ) {
    return;
  }
  const from = moveOf(session).from.target;
  const words = sideWords(from, "old");
  throw planStop(
    `The plan creates no new server, as if ${words} still ran, so OpsCrew stopped. Nothing was changed.`,
    [],
    isCloudProvider(from.provider)
      ? `Look for ${words} in ${destroyTexts(from.provider).console}: if it is still there, it isn't lost. Otherwise run \`${RUN_COMMAND}\` again in a few minutes.`
      : `Run \`${RUN_COMMAND}\` again.`,
  );
}
