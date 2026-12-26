import { type FollowingPlan, ServerBusyError } from "@opscrew/agents";
import { isUserFacingError } from "@opscrew/core";
import type { CliContext } from "../../context";
import type { EventLine } from "./protocol";
import type { CancelReason } from "./session";

/** The last line of a run in event mode: how it ended. */
export type ResultLine = Extract<EventLine, { type: "result" }>;

/** The error a run in event mode ended with, as `printError` was given it. */
interface Failure {
  error: unknown;
  unexpected?: string;
  extraHint?: string;
}

const failures = new WeakMap<CliContext, Failure>();
/** A plan a `--plan-only` run stopped before, as the terminal lists it. */
export interface PlannedResult {
  label: string;
  hash: string;
}

const following = new WeakMap<CliContext, readonly FollowingPlan[]>();

/** Keeps the plans that can only be made once this run's are applied, for the `result` line. */
export function recordMorePlans(ctx: CliContext, plans: readonly FollowingPlan[]): void {
  following.set(ctx, plans);
}

const planned = new WeakMap<CliContext, { plans: PlannedResult[]; approve?: string }>();

/**
 * Keeps `error` for the run's `result` line, which event mode sends in place of the terminal's
 * error text (`printError`). The `result` carries it only when it is the error the run ended with
 * (see {@link resultLine}).
 */
export function recordFailure(
  ctx: CliContext,
  error: unknown,
  options: { unexpected?: string; extraHint?: string } = {},
): void {
  failures.set(ctx, { error, ...options });
}

/**
 * Keeps the plans a `--plan-only` run stopped before (each needs its own approval), and the
 * command that applies exactly them when the terminal prints one, for the `result` line. A hash
 * already kept is not added again; a later `approve` replaces an earlier one.
 */
export function recordPlans(
  ctx: CliContext,
  plans: readonly PlannedResult[],
  approve?: string,
): void {
  const kept = planned.get(ctx) ?? { plans: [] };
  for (const { label, hash } of plans) {
    const known = kept.plans.some((plan) => plan.hash.toLowerCase() === hash.toLowerCase());
    if (!known) kept.plans.push({ label, hash });
  }
  if (approve !== undefined) kept.approve = approve;
  planned.set(ctx, kept);
}

/** How a run ended, besides its exit code. */
export interface RunEnd {
  /**
   * The error the run ended with, as `printError` showed it: the one `runProgram` caught, a
   * `CliExit`'s `error`, or the run report's. Absent when the command printed its own output.
   */
  ended?: unknown;
  /** Why the run's last question ended without an answer, if it did (`EventSession`). */
  cancelReason?: CancelReason;
}

/**
 * The `result` line of a run that ended with `exitCode` (the terminal's for the same outcome).
 * A success carries the plans of a `--plan-only` run and the command that applies them. A failure
 * carries the code, message and hint of the error the run ended with (`end.ended`, when
 * `recordFailure` kept it), and never a stack; an error kept from a step the run went on from is
 * left out. When something else is at work on the server, `running` says what. An unexpected error (not an OpsCrew one) is `INTERNAL`. When the last question timed
 * out and the run ended with that refusal (`APPROVAL_REFUSED`, or no error), the message and hint
 * say so. Everything shown is masked; plan hashes are left as they are.
 */
export function resultLine(ctx: CliContext, exitCode: number, end: RunEnd = {}): ResultLine {
  const { redact } = ctx.redactor;
  if (exitCode === 0) {
    const kept = planned.get(ctx);
    const more = following.get(ctx);
    if (kept === undefined || kept.plans.length === 0)
      return { type: "result", ok: true, exitCode };
    return {
      type: "result",
      ok: true,
      exitCode,
      plans: kept.plans.map(({ label, hash }) => ({ label: redact(label), hash })),
      ...(kept.approve === undefined ? {} : { approve: redact(kept.approve) }),
      ...(more === undefined
        ? {}
        : {
            morePlans: more.map(({ plan, certain, when }) => ({
              plan: redact(plan),
              certain,
              ...(when === undefined ? {} : { when: redact(when) }),
            })),
          }),
    };
  }
  const kept = failures.get(ctx);
  const failure = kept !== undefined && kept.error === end.ended ? kept : undefined;
  const refused =
    failure !== undefined &&
    isUserFacingError(failure.error) &&
    failure.error.code === "APPROVAL_REFUSED";
  if (end.cancelReason === "timeout" && (failure === undefined || refused)) {
    // The command saw a cancel; the client should learn that no answer came in time.
    return {
      type: "result",
      ok: false,
      exitCode,
      ...(refused ? { code: "APPROVAL_REFUSED" } : {}),
      message: "No answer came within the time limit, so OpsCrew stopped at that question.",
      hint: "Run the command again and answer each question within --ui-timeout minutes (15 by default).",
    };
  }
  if (failure === undefined) return { type: "result", ok: false, exitCode };
  const { error, unexpected, extraHint } = failure;
  const { code, message, hint } = isUserFacingError(error)
    ? {
        code: error.code,
        message: error.message,
        // As in the terminal, a hint the message already says isn't repeated.
        hint: error.hint !== undefined && !error.message.includes(error.hint) ? error.hint : "",
      }
    : {
        code: "INTERNAL",
        message: `${unexpected ?? "Something went wrong"}: ${error instanceof Error ? error.message : String(error)}`,
        hint: "Run the same command in a terminal with OPSCREW_DEBUG=1 to see the details.",
      };
  const hints = [hint, extraHint ?? ""].filter((text) => text !== "").join(" ");
  return {
    type: "result",
    ok: false,
    exitCode,
    code,
    message: redact(message),
    ...(hints === "" ? {} : { hint: redact(hints) }),
    ...(error instanceof ServerBusyError ? { running: error.running } : {}),
  };
}
