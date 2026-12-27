/**
 * Receipts (feature 091, spec FR-9130, research.md R7): what the agent knows about one RCON
 * command. Once a command has left, nothing sends it again, so a receipt is the whole truth.
 */

/**
 * - `none`: nothing reached the game; it is safe to send again.
 * - `unknown`: sent, no answer in time; it may have run.
 * - `acknowledged`: the game took it and gave no answer to read.
 * - `answered`: the game answered.
 */
export type Receipt = "none" | "unknown" | "acknowledged" | "answered";

/** Why a command got `none` or `unknown` (plan.md D2). */
export type RconRefusalCode =
  | "unreachable"
  | "login-refused"
  | "login-timeout"
  | "malformed"
  | "oversized"
  | "timeout-after-send"
  | "closed-after-send"
  /**
   * The game's one answer for a wrong password and for something outsiders can cause: too many
   * commands at once (QuakeWorld), or a challenge that a flood pushed out (Xonotic).
   */
  | "refused-or-limited"
  /**
   * A multi-packet answer ended (or had no configured end proof) without proving it was whole
   * (feature 091, T9124).
   */
  | "ambiguous";

/** One step's outcome. */
export interface RconResult {
  readonly receipt: Receipt;
  /** The answer's text, within the protocol's limit, with `answered` only. Never logged; redacted before it leaves. */
  readonly answer?: string;
  /** True when the transport cut the answer at its byte limit or missed a piece. */
  readonly truncated?: true;
  /**
   * With `none` or `unknown`: an adapter's {@link RconRefusalCode}, or the code a step's `check`
   * stopped the session with (for the steps it kept from running).
   */
  readonly code?: RconRefusalCode | (string & {});
}

/** Nothing reached the game. */
export function notSent(code: RconResult["code"]): RconResult {
  return { receipt: "none", code };
}

/** The command left, and nothing confirmed it. */
export function mayHaveRun(code: RconRefusalCode): RconResult {
  return { receipt: "unknown", code };
}

/** The game's answer: `acknowledged` when it is empty, `answered` otherwise. */
export function received(answer: string): RconResult {
  return answer === "" ? { receipt: "acknowledged" } : { receipt: "answered", answer };
}

/**
 * Ends a session's results: one `none` with `code` for each step that never ran, so the list
 * always has one result per step and the last one says what happened to the acting command.
 */
export function endSession(
  results: readonly RconResult[],
  steps: number,
  code: RconResult["code"],
): RconResult[] {
  return [...results, ...Array.from({ length: steps - results.length }, () => notSent(code))];
}
