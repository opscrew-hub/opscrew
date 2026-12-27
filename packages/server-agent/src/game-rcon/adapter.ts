/**
 * One interface for every RCON protocol (feature 091, plan.md D2). A dialect builds the steps from
 * validated values; an adapter runs them over one login and never sends a command twice. No
 * imports but types: this is bundled into the agents' fragment.
 */
import { endSession, type RconResult } from "./receipt";

/** The bounds of one session (spec FR-9132). */
export const RCON_LIMITS = {
  /** How long the login, and then each command, may wait for its answer. */
  commandTimeoutMs: 5_000,
  /** The most answer text one command may get, in bytes; a full `bercon` roster passes 8 KiB. */
  maxAnswerBytes: { source: 8_192, bercon: 16_384 },
  /** The most commands in one session: the reads that resolve a player, then the one that acts. */
  maxSteps: 4,
  /** `bercon`: the most parts a split answer may have. */
  maxAnswerParts: 16,
  /** `bercon`: how long server messages may answer a step after its acknowledgement. */
  messageWindowMs: 2_000,
} as const;

/** A step's verdict on its answer: go on to the next step, or stop the session with a code. */
export type RconCheck = { readonly stop: false } | { readonly stop: true; readonly code: string };

/** One command in a session. */
export interface RconStep {
  /** The console line, built by a dialect from validated values. */
  readonly command: string;
  /** `bercon`: whether a server message in the window answers this step (else it is ignored). */
  match?(message: string): boolean;
  /**
   * `source`: join multiple answer packets with this step's id up to `maxAnswerBytes` (default
   * 64 KiB). Requires a proven end via `complete` and/or `endProbe`; without one, fails closed as
   * `ambiguous`.
   */
  readonly multiPacket?: boolean;
  /**
   * `source` with `multiPacket`: returns true once the joined answer is proven complete (such as
   * Minecraft's count, CoD4x's `#end`, or Squad's second header).
   */
  complete?(answer: string): boolean;
  /**
   * `source` with `multiPacket`: how the step ends when `complete` alone is not enough.
   * - `"response-value"`: sends an empty `SERVERDATA_RESPONSE_VALUE` (type 0) follow-up packet
   *   with a fresh id right after the command packet (Valve's Source RCON multi-packet sentinel).
   *   Because TCP is FIFO and type 0 executes nothing, the server's answer with that id proves
   *   all packets of the command's answer have arrived. Used by dialects.
   * - `"quiet-window"`: joins packets until 400 ms of silence (or clean socket close after at
   *   least one packet). Used ONLY for free-form human-read `console-command` output (#666),
   *   never by moderation dialects.
   */
  readonly endProbe?: "response-value" | "quiet-window";
  /**
   * `source`: maximum joined answer text in bytes for this step (default 65 536 for `multiPacket`,
   * capped at 65 536). Exceeding it fails closed as `oversized`.
   */
  readonly maxAnswerBytes?: number;
  /**
   * `source`: appends a trailing space to the command when the packet's low size byte would be
   * `0x16` (22, e.g. any 12-byte command), which causes Garry's Mod's RCON server to drop the
   * connection (research.md R12).
   */
  readonly padSizeByte?: boolean;
  /**
   * Called with this step's answer (`acknowledged` or `answered`) when another step follows. A stop
   * ends the session: the steps after this one never run and get `none` with the stop's code.
   */
  check?(result: RconResult): RconCheck;
}

/** What one session needs besides its steps. */
export interface RconRunOptions {
  /** The RCON password, read fresh for each session. Never in a result or an error. */
  readonly password: string;
}

/** An RCON protocol. */
export interface RconAdapter {
  readonly protocol: string;
  readonly version: number;
  /**
   * One session on a new socket: log in, then for each step send its command once and collect its
   * answer; a step's `check` may stop the session before the next. Then log out and close. Never
   * resends a command and never rejects for what the game or the network does. Resolves with one
   * result per step: a step that never ran gets `none` with the code that ended the session.
   */
  runSession(steps: readonly RconStep[], options: RconRunOptions): Promise<RconResult[]>;
}

/**
 * Adapts a single-command RCON runner (such as the native `quake`, `quakeworld`, or `webrcon`
 * clients) into an {@link RconAdapter} that runs steps one by one, stopping on failure or a
 * step's `check` refusal and never sending a command twice.
 */
export function createCommandSessionAdapter(
  protocol: string,
  runCommand: (command: string, password: string) => Promise<RconResult>,
): RconAdapter {
  return {
    protocol,
    version: 1,
    async runSession(steps, { password }): Promise<RconResult[]> {
      checkSteps(steps);
      const results: RconResult[] = [];
      for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i];
        if (!step) break;
        const result = await runCommand(step.command, password);
        results.push(result);
        if (i === steps.length - 1) break;
        if (result.receipt === "none" || result.receipt === "unknown") {
          return endSession(results, steps.length, result.code);
        }
        const verdict = step.check?.(result);
        if (verdict?.stop) {
          return endSession(results, steps.length, verdict.code);
        }
      }
      return results;
    },
  };
}

/** Refuses a session outside the bounds before anything is sent: one to four steps. */
export function checkSteps(steps: readonly RconStep[]): void {
  if (steps.length < 1 || steps.length > RCON_LIMITS.maxSteps) {
    throw new Error(
      `An RCON session takes one to ${RCON_LIMITS.maxSteps} commands, and this one has ${steps.length}, so nothing was sent.`,
    );
  }
}
