import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";

/** Stops a restore drill of a mail server: `command`, by hand or on a schedule. */
export function refuseMailDrill(
  plan: Pick<DeployPlan, "app" | "mailServer">,
  command: string,
  flags: string,
): void {
  refuseMailServer(
    plan,
    command,
    "OpsCrew can't run a second mailcow to try a snapshot in, because mailcow's containers and ports have fixed names",
    `\`opscrew restore <id>${flags}\` checks that every copy of the snapshot is whole before it changes anything.`,
  );
}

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
