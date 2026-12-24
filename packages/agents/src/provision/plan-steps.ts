/** What a `--plan-only` run says of the plans it can't show, and its steps that may stop alone. */
import { type ErrorCode, errorText, isUserFacingError } from "@opscrew/core";
import type { PhaseDeps } from "../context";

/** Says why a plan follows only later, and keeps it for the run's result (`later`). */
export function follows(
  deps: Pick<PhaseDeps, "reporter">,
  later: string[] | undefined,
  why: string,
): void {
  deps.reporter.info(why);
  later?.push(why);
}

/**
 * What a `--plan-only` run leaves open besides the plans that wait: `later`, a sentence for each
 * plan that can only be made after something else is done, and `notChecked`, one for each step it
 * could not look at, which may have nothing to change.
 */
export interface Unplanned {
  later: string[];
  notChecked: string[];
}

/** Where a stopped step's reason goes; an error with any other code stops the whole run. */
const STOPS: Partial<Record<ErrorCode, keyof Unplanned>> = {
  // Something has to be done first.
  ARTIFACT_INVALID: "later",
  ARTIFACT_MISSING: "later",
  INVALID_INPUT: "later",
  PHASE_PRECONDITION: "later",
  // OpsCrew could not look.
  COMMAND_FAILED: "notChecked",
  CREDENTIALS_INVALID: "notChecked",
  CREDENTIALS_MISSING: "notChecked",
  PROVIDER_ERROR: "notChecked",
};

/**
 * Runs one read-only step of a `--plan-only` run. One that stops with a plain reason doesn't take
 * the run's other plans with it: the reason and its hint are kept in `unplanned` instead. `what`
 * names the step's plan, as the start of a sentence.
 */
export async function planStep<T>(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  unplanned: Unplanned,
  what: string,
  step: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await step();
  } catch (error) {
    const kind = isUserFacingError(error) ? STOPS[error.code as ErrorCode] : undefined;
    if (kind === undefined) throw error;
    const reason = deps.redactor.redact(errorText(error));
    follows(
      deps,
      unplanned[kind],
      kind === "later" ? `${what} can't be made yet: ${reason}` : `${what} (${reason})`,
    );
    return undefined;
  }
}
