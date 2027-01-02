/**
 * Design's part of an environment its user releases (`environment.runner: none`, feature 123): the
 * limit only the server shows (no other app on it), and what the summary says of the setting.
 */
import { listText, OpsCrewError } from "@opscrew/core";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";

/** Why an app its user releases must be alone on its server, which also runs `others`. */
export function notAlone(others: readonly string[]): string {
  return `This app's server also runs ${listText([...new Set(others)].map((app) => `"${app}"`))}, and with environment.runner "none" the app must be alone on its server for now: OpsCrew deploys every app there with the login deploy, so the other app's pipeline could change what this one runs.`;
}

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
  throw new OpsCrewError("PHASE_PRECONDITION", `${notAlone(others)} Nothing was written.`, {
    hint: "Give this app a server of its own, or remove environment.runner from its plan to keep deploying with a pipeline.",
  });
}

/** What releasing from one's own computer means; none for a plan with a runner. */
export function releaseSummary(plan: Pick<DeployPlan, "environment">): string[] {
  if (!releasedByUser(plan)) return [];
  return [
    "Releases: from your own computer, with `opscrew release`. OpsCrew writes no pipeline that deploys.",
    "A pipeline that deployed before goes on deploying each push until its file and its runner are gone. From then on, whoever takes over the Git host can no longer change what runs on the server. They can still change the code you release: look at each commit before you release it.",
    "The image is scanned for known vulnerabilities where `opscrew release` builds it, and the scan only reports. What else a pipeline does on a push, such as your tests, no longer stops a release.",
  ];
}
