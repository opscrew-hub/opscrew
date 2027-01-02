/**
 * What the plan that creates a lost server's replacement may do (feature 105, plan 2.3): create the
 * new server and point the app's records at it, and delete what a lost server OpsCrew created left
 * behind. It never deletes a server, a volume or a snapshot, and it always creates a server.
 */
import { isCloudProvider } from "@opscrew/plan-schema";
import { destroyTexts } from "../destroy/texts";
import type { SavedPlan } from "../provision";
import { planStop } from "../shared";
import { moveProvider } from "../shared/vps-target";
import { listedAgain, lookById } from "./lost";
import { type BalancerBounds, balancerChange, servesUnrecorded } from "./lost-balancer";
import {
  askProvider,
  forgetGivenUp,
  isLeftoverResource,
  isServerOf,
  isServerResource,
  lostServerId,
} from "./lost-provider";
import { forgetLost } from "./lost-state";
import { planBounded } from "./plans";
import { type MoveSession, moveOf } from "./session";
import { sideWords } from "./sides";
import { AAAA_RECORD, EDGE_AAAA_RECORD, RUN_COMMAND } from "./texts";

const APP_MODULE = "module.server.";

/**
 * Right before that plan is made, off a server OpsCrew created: its provider is asked once more,
 * also by the server's id, and the lost server leaves OpsCrew's state, so the plan doesn't touch it.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the provider still has the lost server, or OpsCrew
 * can't tell.
 */
export async function beforeLostPlan(session: MoveSession): Promise<void> {
  const { deps, plan, services } = session;
  const { target } = moveOf(session).from;
  if (!isCloudProvider(target.provider)) return;
  const answer = await askProvider(deps, plan, target.provider, services, {
    id: await lostServerId(deps),
  });
  if (answer.kind === "listed") throw await listedAgain(session, { ...answer, kind: "answers" });
  // One its provider cancelled is still there until its term ends.
  if (answer.id === undefined) {
    const { confirmedOff } = session;
    // The files of that plan are written, and its `init` has run.
    const seen = await lookById(deps, target.provider, async () => session, { confirmedOff });
    if (seen.kind !== "lost") throw await listedAgain(session, seen);
  }
  // Before the state is noted as it is without the lost server.
  await forgetGivenUp(session, true);
  await forgetLost(session);
}

/** The check of that plan. `made`: an earlier run made the new server, whole or in part. */
export function lostPlanCheck(
  session: MoveSession,
  made: boolean,
  hint: string,
  /** What the app's provider network holds besides this server (126, `lost-balancer.ts`). */
  bounds?: BalancerBounds,
): (saved: Pick<SavedPlan, "changes" | "moves" | "planJson">) => void {
  const from = moveOf(session).from.target;
  const created = isCloudProvider(from.provider);
  const where = isCloudProvider(from.provider) ? destroyTexts(from.provider).console : "";
  // What serves the visitors now is never to be looked for in a console, let alone deleted there.
  const balanced = planBounded({
    lead: "The plan for the new server would also change what your other servers serve your visitors through, so OpsCrew stopped. Nothing was changed.",
    change: (c, planJson) => {
      const around = bounds === undefined ? undefined : balancerChange(c, planJson, bounds);
      return around ?? true;
    },
    move: () => true,
    hint: `Delete nothing at your provider: your app needs it. opscrew/plan.yaml says something else of the load balancer, the domain or another server than the last \`opscrew provision\` applied. Put that back, then run \`${RUN_COMMAND}\` again, and change it after the move's \`--finish\`. ${hint}`,
  });
  const bounded = planBounded({
    lead: "The plan for the new server would also change, replace or delete what may still exist, so OpsCrew stopped. Nothing was changed.",
    change: (c, planJson) => {
      if (bounds !== undefined && balancerChange(c, planJson, bounds) === true) return true;
      if (c.action === "create") return true;
      const own = c.address.startsWith(APP_MODULE);
      // A server there before the new one is made could only be the lost one.
      if (own && isServerResource(c) && !made) return false;
      if (c.action === "update") return true;
      if (c.action === "replace") return own && (made || (created && isLeftoverResource(c)));
      return (
        (c.action === "delete" &&
          (c.address === AAAA_RECORD || EDGE_AAAA_RECORD.test(c.address))) ||
        (created && own && isLeftoverResource(c))
      );
    },
    // State moves change nothing that runs.
    move: () => true,
    hint: created
      ? `Look at each of them in ${where}. When nothing in it is needed any more, delete it there yourself (OpsCrew deletes nothing that could hold data), then run \`${RUN_COMMAND}\` again. ${hint}`
      : hint,
  });
  return (saved) => {
    if (bounds !== undefined && servesUnrecorded(saved.planJson, bounds)) {
      const { dns, deployment } = session.plan;
      throw planStop(
        `${dns.domain} already leads to the load balancer, and your other servers serve your visitors behind it: an earlier \`opscrew provision\` moved the domain and stopped before it recorded that. The plan for the new server would take the domain away from them, so OpsCrew stopped. Nothing was changed.`,
        [],
        `In opscrew/plan.yaml, under \`deployment\` and \`loadBalancer\`, change \`stage: ${deployment.loadBalancer?.stage}\` to \`stage: active\`. Then run \`${RUN_COMMAND}\` again: the domain stays at the load balancer.`,
      );
    }
    balanced(saved);
    bounded(saved);
    if (!made) requireServerCreated(session, saved.changes);
  };
}

/**
 * Stops when the plan creates no server although none was made yet: the state still counts on the
 * lost one.
 */
export function requireServerCreated(session: MoveSession, changes: SavedPlan["changes"]): void {
  const provider = moveProvider(session.plan.target);
  if (
    isCloudProvider(provider) &&
    changes.some(
      (c) => c.action === "create" && c.address.startsWith(APP_MODULE) && isServerOf(provider, c),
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
