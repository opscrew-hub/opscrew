/**
 * `opscrew provision` never puts an empty server in the place of one that held the app's data by
 * itself (feature 105, plan 4.1): a plan that creates the app's own server again means that the one
 * it ran on is gone, and an app started there would find its databases empty. It stops and names
 * `opscrew retarget --server-lost app`, which asks whether that server is really gone and says what
 * comes back. An app that command can't move yet goes on here instead, once its name is typed.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { serverResourceAddress } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import {
  LOST_FLAG,
  lostParts,
  partWords,
  putCopyBack,
  refuseLostForGood,
} from "../retarget/lost-refusals";
import { placeWords } from "../retarget/sides";
import { hasDeployment } from "../shared/server-address";
import type { SavedPlan } from "./types";

/**
 * True when the app's server, one OpsCrew created, can have held data of the app. A plan that names
 * no first deploy counts too: older versions didn't record it, nor does a deploy that provision
 * never saw answer.
 */
export function heldData(plan: DeployPlan): boolean {
  return isCloudTarget(plan.target) && hasDeployment(plan) && lostParts(plan).length > 0;
}

/** True when `saved` creates the app's own server again, after the app ran on one with its data. */
export function remakesLostServer(plan: DeployPlan, saved: Pick<SavedPlan, "changes">): boolean {
  if (!heldData(plan)) return false;
  const server = serverResourceAddress(plan, APP_SERVER);
  return saved.changes.some(({ action, address }) => action === "create" && address === server);
}

/**
 * The approval's note for such a plan of an app `retarget` can't move ({@link refuseLostForGood}),
 * whose name is typed then; none for any other plan. `flags` are the environment's command flags.
 * @throws OpsCrewError `PHASE_PRECONDITION` for every other app, naming that command.
 */
export function lostServerNotes(
  plan: DeployPlan,
  saved: Pick<SavedPlan, "changes">,
  flags: string,
): string[] {
  if (!remakesLostServer(plan, saved)) return [];
  const { name } = plan.app;
  const parts = listText(lostParts(plan).map(partWords));
  const held = plan.deployment.firstDeployAt === undefined ? "It can have held" : "It held";
  try {
    refuseLostForGood(plan, flags);
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return [
      `The server ${name} ran on is gone from ${placeWords(plan.target)}, and this plan makes a new, empty one in its place. What was on it starts empty: ${parts}. If a copy was kept off that server, ${putCopyBack(plan, flags)}.`,
    ];
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server ${name} ran on is gone from ${placeWords(plan.target)}, and this plan would put a new, empty one in its place. ${held} ${parts}, so OpsCrew doesn't do that by itself. Nothing was changed.`,
    {
      hint: `Run \`opscrew retarget --to ${plan.target.provider} ${LOST_FLAG}${flags}\`: it makes sure that the old server is gone, tells you what comes back and what is lost, and then sets ${name} up on a new one.`,
    },
  );
}
