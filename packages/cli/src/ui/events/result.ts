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
const planHashes = new WeakMap<CliContext, string>();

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

/** Keeps the plan hash a `--plan-only` run printed, for its `result` line. */
export function recordPlanHash(ctx: CliContext, planHash: string): void {
  planHashes.set(ctx, planHash);
}

/**
 * The `result` line of a run that ended with `exitCode` (the terminal's for the same outcome).
 * A success carries the plan hash of a `--plan-only` run; a failure carries the code, message and
 * hint of the error the run ended with, masked, and never a stack. An unexpected error (not an
 * OpsCrew one) is `INTERNAL`.
 */
export function resultLine(ctx: CliContext, exitCode: number): ResultLine {
  if (exitCode === 0) {
    const planHash = planHashes.get(ctx);
    return { type: "result", ok: true, exitCode, ...(planHash === undefined ? {} : { planHash }) };
  }
  const failure = failures.get(ctx);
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
