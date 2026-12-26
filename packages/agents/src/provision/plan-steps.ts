/** What a `--plan-only` run says of the plans it can't show, and its steps that may stop alone. */
import { type ErrorCode, errorText, isUserFacingError } from "@opscrew/core";
import type { PhaseDeps } from "../context";
import type { LaterPlan, NotChecked, PlanToCome } from "./types";

/**
 * Says why a plan follows only later, and keeps it for the run's result (`later`), which the last
 * line of a `--plan-only` run is printed from. Every such sentence goes through here.
 */
export function follows(
  deps: Pick<PhaseDeps, "reporter">,
  later: LaterPlan[] | undefined,
  plan: PlanToCome,
): void {
  deps.reporter.info(plan.why);
  later?.push(plan);
}

/**
 * What a `--plan-only` run leaves open besides the plans that wait: `later`, each plan
 * that can only be made after something else is done, and `notChecked`, one for each step it
 * could not look at, which may have nothing to change.
 */
export interface Unplanned {
  later: LaterPlan[];
  notChecked: NotChecked[];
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

/** Why a stopped step that makes no plan leaves none to follow. */
const NO_PLAN_STEP = "the step only looks; the plans it is for are named by their own steps";

/**
 * Runs one read-only step of a `--plan-only` run. One that stops with a plain reason doesn't take
 * the run's other plans with it: the reason and its hint are kept in `unplanned` instead. `what`
 * names the step's plan, as the start of a sentence; `noPlan` is for a step that makes none itself.
 */
export async function planStep<T>(
  deps: Pick<PhaseDeps, "reporter" | "redactor">,
  unplanned: Unplanned,
  what: string,
  step: () => Promise<T>,
  noPlan = false,
): Promise<T | undefined> {
  try {
    return await step();
  } catch (error) {
    const kind = isUserFacingError(error) ? STOPS[error.code as ErrorCode] : undefined;
    if (kind === undefined) throw error;
    const reason = deps.redactor.redact(errorText(error));
    const plan = `${what.charAt(0).toLowerCase()}${what.slice(1)}`;
    if (kind === "later" && noPlan) {
      const why = `${what} can't be made yet: ${reason}`;
      deps.reporter.info(why);
      unplanned.later.push({ why, noPlan: NO_PLAN_STEP });
    } else if (kind === "later") {
      const why = `${what} can't be made yet: ${reason}`;
      follows(deps, unplanned.later, { plan, why, when: "if it needs a change" });
    } else {
      const text = `${what} (${reason})`;
      deps.reporter.info(text);
      unplanned.notChecked.push(noPlan ? { text, noPlan: NO_PLAN_STEP } : { text, plan });
    }
    return undefined;
  }
}
