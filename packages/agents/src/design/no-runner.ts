/**
 * Design's part of an environment its user releases (`environment.runner: none`, feature 123): the
 * limit only the server shows (no other app on it), and what the summary says of the setting.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";

/**
 * Stops `plan` when `others`, OpsCrew apps found on its server, run beside it: each is deployed with
 * the same login, so its pipeline could change what this app runs. Nothing to check on a plan with a
 * runner.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming them, before anything is written.
 */
export function requireAloneOnServer(
  plan: Pick<DeployPlan, "environment">,
  others: readonly string[],
): void {
  if (!releasedByUser(plan) || others.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This app's server also runs ${listText([...new Set(others)].map((app) => `"${app}"`))}, and with environment.runner "none" the app must be alone on its server for now: OpsCrew deploys every app there with the login deploy, so the other app's pipeline could change what this one runs. Nothing was written.`,
    {
      hint: "Give this app a server of its own, or remove environment.runner from its plan to keep deploying with a pipeline.",
    },
  );
}

/** What releasing from one's own computer means; none for a plan with a runner. */
export function releaseSummary(plan: Pick<DeployPlan, "environment">): string[] {
  if (!releasedByUser(plan)) return [];
  return [
    "Releases: from your own computer, with `opscrew release`. No pipeline deploys, so a push changes nothing on the server.",
    "Once the pipeline that deployed before is gone, whoever takes over the Git host can no longer change what runs on the server. They can still change the code you release: look at each commit before you release it.",
    "What a pipeline does between a push and a deploy, such as scanning the image, no longer happens by itself.",
  ];
}
