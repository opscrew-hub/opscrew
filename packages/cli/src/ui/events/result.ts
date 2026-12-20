import { isUserFacingError } from "@opscrew/core";
import type { CliContext } from "../../context";
import type { EventLine } from "./protocol";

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

const planned = new WeakMap<CliContext, { plans: PlannedResult[]; approve?: string }>();

/**
 * Keeps `error` for the run's `result` line, which event mode sends in place of the terminal's
 * error text (`printError`). The last error kept is the one the run ended with.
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

/**
 * The `result` line of a run that ended with `exitCode` (the terminal's for the same outcome).
 * A success carries the plans of a `--plan-only` run and the command that applies them; a failure carries the code, message and
 * hint of the error the run ended with, masked, and never a stack. An unexpected error (not an
 * OpsCrew one) is `INTERNAL`. After a question timed out (`cancelReason`), the message and hint
 * say so.
 */
export function resultLine(
  ctx: CliContext,
  exitCode: number,
  cancelReason?: "cancelled" | "timeout" | "closed",
): ResultLine {
  if (exitCode === 0) {
    const kept = planned.get(ctx);
    if (kept === undefined || kept.plans.length === 0)
      return { type: "result", ok: true, exitCode };
    return {
      type: "result",
      ok: true,
      exitCode,
      plans: kept.plans.map((plan) => ({ ...plan })),
      ...(kept.approve === undefined ? {} : { approve: kept.approve }),
    };
  }
  const failure = failures.get(ctx);
  if (cancelReason === "timeout") {
    // The command saw a cancel; the client should learn that no answer came in time.
    return {
      type: "result",
      ok: false,
      exitCode,
      ...(failure !== undefined && isUserFacingError(failure.error)
        ? { code: failure.error.code }
        : {}),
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
  const { redact } = ctx.redactor;
  return {
    type: "result",
    ok: false,
    exitCode,
    code,
    message: redact(message),
    ...(hints === "" ? {} : { hint: redact(hints) }),
  };
}
