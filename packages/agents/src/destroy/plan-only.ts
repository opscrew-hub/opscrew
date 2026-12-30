/**
 * How `opscrew destroy --plan-only` ends: it shows what a run asks for and removes, then stops
 * before anything changes, also when nothing is left to delete. It writes no record and no file
 * outside `.opscrew/plans`.
 */
import { OpsCrewError } from "@opscrew/core";

/** The stop itself, which is no failure. */
export class StoppedAfterPlanning extends OpsCrewError {
  constructor() {
    super("APPROVAL_REFUSED", "Stopped after showing the plan (--plan-only). Nothing was changed.");
  }
}

/** Said when nothing is left to delete, so there is no question to show. */
export const nothingLeftToDelete = (command: string) =>
  `Nothing is left to delete. Without --plan-only, \`${command}\` only clears what OpsCrew still keeps for this deployment and records that it is gone.`;
