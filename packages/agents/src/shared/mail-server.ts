import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * Stops `command` for a mail server (feature 103), whose containers mailcow's own files define:
 * the commands that build, release or move an app of the repository have nothing to work on there.
 * @throws OpsCrewError `PHASE_PRECONDITION` with `instead` as what to do.
 */
export function refuseMailServer(
  plan: Pick<DeployPlan, "app" | "mailServer">,
  command: string,
  why: string,
  instead: string,
): void {
  if (plan.mailServer === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} is a mail server, and \`${command}\` does not work with one: ${why}. Nothing was changed.`,
    { hint: instead },
  );
}
