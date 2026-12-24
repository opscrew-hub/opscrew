/**
 * `opscrew provision` never puts an empty server in the place of one that held the app's data by
 * itself (feature 105, plan 4.1): a plan that creates the app's own server again means that the one
 * it ran on is gone, and an app started there would find its databases empty. It stops and names
 * `opscrew retarget --server-lost app`, which asks whether that server is really gone and says what
 * comes back. What that command can't set up again (an app it can't move yet, a preview environment,
 * and one nothing was promoted to) goes on here instead, once its name is typed.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { serverResourceAddress } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import { followsBranch } from "../environments/branches";
import {
  LOST_FLAG,
  lostParts,
  partWords,
  putCopyBack,
  refuseLostForGood,
} from "../retarget/lost-refusals";
import { placeWords } from "../retarget/sides";
import { hasDeployment } from "../shared/server-address";
import { removalConfirmPhrase } from "./servers";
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
 * The names typed to approve an infrastructure plan: those of what it deletes
 * ({@link removalConfirmPhrase}), and always the app's when it puts an empty server in the place of
 * a lost one, also beside an extra server's.
 */
export function infraConfirmPhrase(plan: DeployPlan, saved: Pick<SavedPlan, "changes">): string {
  const phrase = removalConfirmPhrase(plan, saved);
  const { name } = plan.app;
  return !remakesLostServer(plan, saved) || phrase.split(" ").includes(name)
    ? phrase
    : `${name} ${phrase}`;
}

/** What this computer knows of the environment beside its plan. */
export interface LostServerFacts {
  /** False when no promotion to it is on record here (`promotion.json`). */
  promoted?: boolean;
  /** True while a promotion to it waits here for the end of its deploy run. */
  pending?: boolean;
}

/**
 * True for an environment that takes only promotions while nothing shows that it ever got one:
 * `retarget` would have no version to start there.
 */
function neverPromoted(plan: DeployPlan, facts: LostServerFacts): boolean {
  return (
    facts.promoted === false &&
    facts.pending !== true &&
    !followsBranch(plan) &&
    plan.deployment.firstDeployAt === undefined &&
    plan.deployment.placement === undefined
  );
}

/**
 * The approval's note for such a plan of an app `retarget` can't move ({@link refuseLostForGood}),
 * of a preview environment and of one nothing was promoted to, whose name is typed then; none for
 * any other plan. `flags` are the environment's command flags.
 * @throws OpsCrewError `PHASE_PRECONDITION` for every other app, naming that command.
 */
export function lostServerNotes(
  plan: DeployPlan,
  saved: Pick<SavedPlan, "changes">,
  flags: string,
  facts: LostServerFacts = {},
): string[] {
  if (!remakesLostServer(plan, saved)) return [];
  const { name } = plan.app;
  const gone = `The server ${name} ran on is gone from ${placeWords(plan.target)}, and this plan makes a new, empty one in its place.`;
  if (plan.environment?.previews !== undefined) {
    return [
      `${gone} The previews that ran there are gone with their data. Each open pull request gets its preview again with its next push, once OpsCrew has set the new server up.`,
    ];
  }
  const elsewhere = `\`opscrew retarget --to ${plan.target.provider} ${LOST_FLAG}${flags}\``;
  if (neverPromoted(plan, facts)) {
    return [
      `${gone} ${name} takes only promoted versions, and as far as this computer knows nothing was promoted to it yet, so there is nothing to bring back; \`opscrew promote\` puts its first version there. If someone did promote one from another computer, don't approve this: run ${elsewhere} there.`,
    ];
  }
  const parts = listText(lostParts(plan).map(partWords));
  const held = plan.deployment.firstDeployAt === undefined ? "It can have held" : "It held";
  try {
    refuseLostForGood(plan, flags);
  } catch (error) {
    if (!(error instanceof OpsCrewError)) throw error;
    return [
      `${gone} What was on it starts empty: ${parts}. If a copy was kept off that server, ${putCopyBack(plan, flags)}.`,
    ];
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The server ${name} ran on is gone from ${placeWords(plan.target)}, and this plan would put a new, empty one in its place. ${held} ${parts}, so OpsCrew doesn't do that by itself. Nothing was changed.`,
    {
      hint: `${facts.pending === true && !followsBranch(plan) ? "Run the `opscrew promote` that started the last promotion again first: it records how its deploy run ended. Then r" : "R"}un ${elsewhere}: it makes sure that the old server is gone, tells you what comes back and what is lost, and then sets ${name} up on a new one.`,
    },
  );
}
