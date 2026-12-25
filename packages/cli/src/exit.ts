import { credentialsSetHint, type ErrorCode, isUserFacingError } from "@opscrew/core";
import type { CliContext } from "./context";
import { CREDENTIAL_TOKEN_NAMES } from "./credentials-names";
import { recordFailure } from "./ui/events/result";

/**
 * Thrown by a command to end the process with `exitCode` after it has printed its own output, or
 * `error` with `printError` (event mode's `result` line then carries that error; it is also the
 * error's `cause`, which the bug report reads).
 */
export class CliExit extends Error {
  constructor(
    readonly exitCode: number,
    readonly error?: unknown,
  ) {
    super(`exit ${exitCode}`, error === undefined ? undefined : { cause: error });
    this.name = "CliExit";
  }
}

/** Exit code when checks or policies failed, or an approval was refused. */
export const REFUSED_EXIT_CODE = 1;
/** Exit code when the command could not run (bad input, missing credentials, engine errors). */
export const ERROR_EXIT_CODE = 2;

/** Error codes that mean "stopped on purpose" (exit 1) rather than "could not run" (exit 2). */
const REFUSED_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "APPROVAL_REFUSED",
  "INTERACTIVE_REQUIRED",
  "PLAN_NOT_APPROVED",
  "PLAN_HASH_MISMATCH",
  "DESTROY_NOT_APPROVED",
  "PHASE_PRECONDITION",
  "DOCKERFILE_NOT_COMMITTED",
  "ARTIFACT_MISSING",
  "BENCHMARK_REPORT_MISSING",
]);

/**
 * Exit codes for every command: 0 done, 1 stopped on purpose (refused or cancelled approval,
 * failed policy or check, an earlier step not run yet), 2 could not run (bad input, missing credentials, engine or
 * unexpected errors).
 */
export function exitCodeFor(error: unknown): number {
  if (error instanceof CliExit) return error.exitCode;
  return isUserFacingError(error) && REFUSED_CODES.has(error.code as ErrorCode)
    ? REFUSED_EXIT_CODE
    : ERROR_EXIT_CODE;
}

/**
 * Prints `error` for the user on standard error: a user-facing error's message, then its hint
 * (once), and for a missing token with a credentials file to read, its
 * `npx opscrew credentials set <NAME>` command; anything else as `<unexpected>: <message>` with how
 * to see the details. The stack follows only with `OPSCREW_DEBUG=1`, and `extraHint` (advice for
 * this run) comes last. In event mode nothing is printed: the error goes in the run's `result` line
 * instead (`recordFailure`), when it is the one the run ends with (a {@link CliExit} thrown after
 * it names it).
 */
export function printError(
  ctx: CliContext,
  error: unknown,
  options: { unexpected?: string; extraHint?: string } = {},
): void {
  const stored =
    ctx.credentialsFile === undefined
      ? undefined
      : credentialsSetHint(error, CREDENTIAL_TOKEN_NAMES, "run the command again");
  if (ctx.ui === "events") {
    const extraHint = [stored, options.extraHint].filter(Boolean).join(" ");
    recordFailure(ctx, error, { ...options, ...(extraHint === "" ? {} : { extraHint }) });
    return;
  }
  const debug = ctx.env.OPSCREW_DEBUG === "1";
  if (isUserFacingError(error)) {
    ctx.reporter.error(error.message);
    if (error.hint && !error.message.includes(error.hint)) ctx.stderr(`  ${error.hint}\n`);
    if (stored !== undefined) ctx.stderr(`  ${stored}\n`);
  } else {
    const message = error instanceof Error ? error.message : String(error);
    ctx.reporter.error(`${options.unexpected ?? "Something went wrong"}: ${message}`);
    if (!debug) ctx.stderr("  Re-run with OPSCREW_DEBUG=1 to see the details.\n");
  }
  if (debug && error instanceof Error && error.stack !== undefined) {
    ctx.stderr(`${error.stack}\n`);
  }
  if (options.extraHint !== undefined && options.extraHint !== "") {
    ctx.stderr(`  ${options.extraHint}\n`);
  }
}
