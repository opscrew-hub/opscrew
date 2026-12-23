/**
 * The `arma-reforger` RCON dialect (feature 091, T9107, spec FR-9150 to FR-9155, plan.md D5,
 * research.md R4 and R8): reads the roster and ban list, resolves a player or ban before acting,
 * and builds every command line strictly from fixed words, validated integers and checked UUIDs.
 * Player names are compared against the fresh roster and never placed on a console line.
 *
 * NOTE: The roster and ban list parsers currently match synthetic R4 shapes pending the founder's
 * live T9110 transcript capture. Anything outside the recognized shapes fails closed as
 * `ambiguous`. No Node built-in imports: this is bundled into the agents' fragment.
 */
import { checkControlArgs } from "../../game-controls/args";
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlHandler, ControlParam } from "../../game-controls/handlers";
import type { RconAdapter, RconCheck, RconRunOptions, RconStep } from "../adapter";
import type { RconResult } from "../receipt";

/** The largest `playerId` a moderation handler takes, 2^31 - 1 (spec FR-9151). */
export const ARMA_REFORGER_PLAYER_ID_MAX = 2_147_483_647;

/** The shortest temporary ban a `players.ban` control may run, in seconds (spec FR-9151). */
export const ARMA_REFORGER_BAN_SECONDS_MIN = 60;

/** The longest temporary ban a `players.ban` control may run: 365 days, in seconds (spec FR-9151). */
export const ARMA_REFORGER_BAN_SECONDS_MAX = 31_536_000;

/** The ban list page bounds (25 bans a page, 1 to 40; spec FR-9151). */
export const ARMA_REFORGER_BAN_PAGE_MIN = 1;
export const ARMA_REFORGER_BAN_PAGE_MAX = 40;

/** The most entries either parser accepts from a single roster or ban list answer (spec FR-9154). */
export const ARMA_REFORGER_MAX_ENTRIES = 256;

/**
 * The `identityId` pattern (provisional UUID pattern matching T9104, `maxLength` 36; T9110's
 * transcripts settle it).
 */
export const ARMA_REFORGER_IDENTITY_ID_PATTERN =
  "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$";

const IDENTITY_ID_RE = new RegExp(ARMA_REFORGER_IDENTITY_ID_PATTERN);
const CONTROL_CHARS_RE = /\p{Cc}/gu;

const PLAYER_PARAMS = {
  playerId: { type: "integer", min: 0, max: ARMA_REFORGER_PLAYER_ID_MAX },
  playerName: { type: "string", pattern: "^\\P{Cc}+$", maxLength: 64 },
} as const satisfies Readonly<Record<string, ControlParam>>;

const BAN_PAGE_PARAM = {
  type: "integer",
  min: ARMA_REFORGER_BAN_PAGE_MIN,
  max: ARMA_REFORGER_BAN_PAGE_MAX,
} as const satisfies ControlParam;

/**
 * The moderation handlers this dialect runs, with their fixed parameter bounds (spec FR-9151).
 * Matches `@opscrew/plan-schema`'s T9104 `GAME_CONTROL_HANDLERS` entries so parity tests compare
 * them directly.
 */
export const ARMA_REFORGER_HANDLERS = {
  "players.list": { moderation: true, params: {} },
  "players.kick": { moderation: true, params: PLAYER_PARAMS },
  "players.ban": {
    moderation: true,
    params: {
      ...PLAYER_PARAMS,
      durationSeconds: {
        type: "integer",
        min: ARMA_REFORGER_BAN_SECONDS_MIN,
        max: ARMA_REFORGER_BAN_SECONDS_MAX,
      },
    },
  },
  "players.ban-permanent": { moderation: true, params: PLAYER_PARAMS },
  "bans.list": { moderation: true, params: { page: BAN_PAGE_PARAM } },
  "bans.remove": {
    moderation: true,
    params: {
      identityId: {
        type: "string",
        pattern: ARMA_REFORGER_IDENTITY_ID_PATTERN,
        maxLength: 36,
      },
      page: BAN_PAGE_PARAM,
    },
  },
} as const satisfies Readonly<Record<string, ControlHandler & { readonly moderation: true }>>;

export type ArmaReforgerHandlerId = keyof typeof ARMA_REFORGER_HANDLERS;

/**
 * Dialect metadata (spec FR-9150): protocol, native LinuxGSM script, per-handler game permission,
 * and unsupported capabilities (`announce`). Matches `@opscrew/plan-schema`'s T9104
 * `GAME_RCON_DIALECTS["arma-reforger"]`.
 */
export const ARMA_REFORGER_DIALECT = {
  protocol: "bercon",
  nativeServerScript: "armarserver",
  handlers: {
    "players.list": { permission: "monitor" },
    "players.kick": { permission: "admin" },
    "players.ban": { permission: "admin" },
    "players.ban-permanent": { permission: "admin" },
    "bans.list": { permission: "admin" },
    "bans.remove": { permission: "admin" },
  },
  unsupported: ["announce"],
} as const;

/** One parsed player entry from `#players` (spec FR-9154). */
export interface ArmaReforgerPlayer {
  readonly playerId: number;
  readonly name: string;
}

/** One parsed ban entry from `#ban list <page>` (spec FR-9154). */
export interface ArmaReforgerBan {
  readonly identityId: string;
  readonly name?: string;
  readonly remaining?: string;
}

/** Result of parsing a `#players` answer. */
export type ParsePlayersResult =
  | { readonly ok: true; readonly players: readonly ArmaReforgerPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

/** Result of parsing a `#ban list <page>` answer. */
export type ParseBansResult =
  | { readonly ok: true; readonly page: number; readonly bans: readonly ArmaReforgerBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

/** A dialect runner plugged into an agent's RCON port. */
export interface RconDialect {
  readonly id: "arma-reforger";
  readonly protocol: "bercon";
  readonly handlers: typeof ARMA_REFORGER_DIALECT.handlers;
  readonly unsupported: readonly string[];
  supports(handler: string): boolean;
  run(
    handler: string,
    args: Readonly<Record<string, unknown>>,
    options: RconRunOptions,
  ): Promise<RconControlReply>;
}

/** What {@link createArmaReforgerDialect} needs. */
export interface ArmaReforgerDialectOptions {
  readonly adapter: RconAdapter;
  /**
   * Required redactor masking secrets in player and ban names before they leave the server
   * (spec FR-9154; Constitution IV). Never defaulted, so masking cannot fail open.
   */
  readonly redact: (text: string) => string;
}

const PLAYERS_HEADER_RE = /^Players on server:(?:\s*0)?$/;
/** The name may be empty, so one odd row never hides the others. */
const PLAYER_LINE_RE =
  /^(\d+) ; ([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}) ; ([^\n]*)$/;

const BANS_HEADER_RE = /^Ban list \(page (\d+)\):$/;
const BAN_LINE_RE =
  /^([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})(?: ; ([^;]+?)(?: ; ([^\n]+))?)?$/;

function splitLines(answer: string): string[] | undefined {
  if (answer.length === 0) return undefined;
  const normalized = answer.replace(/\r\n/g, "\n");
  // A loop: `/\n+$/` takes quadratic time on an answer full of newlines.
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === "\n") end -= 1;
  if (end === 0) return undefined;
  return normalized.slice(0, end).split("\n");
}

/**
 * A name as the dialect compares and replies with it: each control character becomes U+FFFD, so one
 * odd name never hides the roster. Two names may then read the same; the `playerId` still decides.
 */
const cleanText = (text: string): string => text.replace(CONTROL_CHARS_RE, "\uFFFD");

/**
 * Parses a `#players` answer into `{ playerId, name }` entries (spec FR-9154).
 * Synthetic R4 shape pending T9110. Anything unrecognized, any out-of-range id, or more than 256
 * entries returns `{ ok: false, code: "ambiguous" }`.
 */
export function parseArmaReforgerPlayers(answer: string): ParsePlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  const [header, ...rows] = lines;
  if (header === undefined || !PLAYERS_HEADER_RE.test(header)) {
    return { ok: false, code: "ambiguous" };
  }
  if (header.endsWith("0") && rows.length > 0) {
    return { ok: false, code: "ambiguous" };
  }
  if (rows.length > ARMA_REFORGER_MAX_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const players: ArmaReforgerPlayer[] = [];
  for (const row of rows) {
    const match = PLAYER_LINE_RE.exec(row);
    if (match === null) return { ok: false, code: "ambiguous" };
    const [, rawId, , name] = match;
    if (rawId === undefined || name === undefined) return { ok: false, code: "ambiguous" };
    const playerId = Number(rawId);
    if (!Number.isSafeInteger(playerId) || playerId < 0 || playerId > ARMA_REFORGER_PLAYER_ID_MAX) {
      return { ok: false, code: "ambiguous" };
    }
    players.push({ playerId, name: cleanText(name) });
  }
  return { ok: true, players };
}

/**
 * Parses a `#ban list <page>` answer into `{ identityId, name?, remaining? }` entries and the
 * page number (spec FR-9154). Synthetic R4 shape pending T9110. Anything unrecognized, a page
 * outside 1..40 or not matching `expectedPage`, or more than 256 entries returns `ambiguous`.
 */
export function parseArmaReforgerBans(answer: string, expectedPage?: number): ParseBansResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  const [header, ...rows] = lines;
  const headerMatch = header === undefined ? null : BANS_HEADER_RE.exec(header);
  if (headerMatch === null) return { ok: false, code: "ambiguous" };
  const page = Number(headerMatch[1]);
  if (
    !Number.isSafeInteger(page) ||
    page < ARMA_REFORGER_BAN_PAGE_MIN ||
    page > ARMA_REFORGER_BAN_PAGE_MAX
  ) {
    return { ok: false, code: "ambiguous" };
  }
  if (expectedPage !== undefined && page !== expectedPage) {
    return { ok: false, code: "ambiguous" };
  }
  if (rows.length > ARMA_REFORGER_MAX_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const bans: ArmaReforgerBan[] = [];
  for (const row of rows) {
    const match = BAN_LINE_RE.exec(row);
    if (match === null) return { ok: false, code: "ambiguous" };
    const [, identityId, remaining, name] = match;
    if (identityId === undefined || !IDENTITY_ID_RE.test(identityId)) {
      return { ok: false, code: "ambiguous" };
    }
    bans.push({
      identityId,
      ...(remaining !== undefined ? { remaining: cleanText(remaining) } : {}),
      ...(name !== undefined ? { name: cleanText(name) } : {}),
    });
  }
  return { ok: true, page, bans };
}

const isPlayersMessage = (message: string): boolean => parseArmaReforgerPlayers(message).ok;
const isBansMessage =
  (expectedPage: number) =>
  (message: string): boolean =>
    parseArmaReforgerBans(message, expectedPage).ok;

/** What a handler reads: the roster, or the ban list. */
type ReadKind = "roster" | "ban list";

function resolvePlayerCheck(
  result: RconResult,
  playerId: number,
  playerName: string,
  redact: (text: string) => string,
): RconCheck {
  if (result.receipt !== "answered" || result.answer === undefined) {
    return { stop: true, code: "ambiguous" };
  }
  const parsed = parseArmaReforgerPlayers(result.answer);
  if (!parsed.ok) return { stop: true, code: "ambiguous" };
  const matches = parsed.players.filter((entry) => entry.playerId === playerId);
  if (matches.length === 0) return { stop: true, code: "player-gone" };
  if (matches.length > 1) return { stop: true, code: "ambiguous" };
  const matched = matches[0];
  if (matched === undefined || redact(matched.name) !== playerName) {
    return { stop: true, code: "player-changed" };
  }
  return { stop: false };
}

/** Why a handler didn't succeed when its last command never left (or only read), by code. */
function refusalMessage(code: string | undefined, readKind: ReadKind): string {
  switch (code) {
    case "player-gone":
      return "That player is no longer on the roster; refresh the roster before trying again.";
    case "player-changed":
      return "That player id now belongs to a different player; refresh the roster and pick again.";
    case "ban-gone":
      return "That identity is no longer on the ban list; refresh the ban list to confirm.";
    case "ambiguous":
      return `The game's ${readKind} answer was ambiguous, so nothing was changed; refresh and try again.`;
    case "login-refused":
      return "The game refused the RCON password; restart the game before trying again.";
    case "login-timeout":
      return "The game did not answer the RCON login in time; check that RCON is enabled and running.";
    case "rcon-not-listening":
      return "The game isn't listening for RCON yet, so nothing was sent; wait until it has finished starting, then try again.";
    case "rcon-port-taken":
      return "Another program on the server uses the game's RCON port, so the agent didn't send the password; stop that program, restart the game, then try again.";
    case "rcon-port-unknown":
      return "The agent couldn't check which program uses the game's RCON port, so it didn't send the password; restart the agent's service on the server, then try again.";
    case "unreachable":
      return "The agent could not reach the game's RCON port; check that the game is running.";
    default:
      // The read before the acting command was sent and got no answer to use.
      return `The game didn't answer the ${readKind} read, so nothing was changed; try again.`;
  }
}

/** The game took an acting command and said nothing readable: a refusal may still have followed. */
const acknowledgedNote = (readKind: ReadKind): string =>
  `The game took the command without saying what it did; read the ${readKind} to confirm.`;

/** An answer's length in characters, for the audit entry (spec FR-9145). */
const lengthOf = (answer: string): number => [...answer].length;

/**
 * Turns a multi-step session's results into the acting command's reply.
 * Always verifies `results.length === expectedSteps` before reading the final step, surfaces any
 * prior stopping step's code without misreading a read step, and treats only `acknowledged` as
 * success, with a note to confirm it, until T9110 settles the replies' shapes. The text of a
 * failure follows the acting command's receipt first: `none` never says it was sent.
 */
function resolveActingOutcome(
  expectedSteps: number,
  results: readonly RconResult[],
  stopCode: string | undefined,
  readKind: ReadKind,
): RconControlReply {
  if (stopCode !== undefined) {
    return {
      ok: false,
      receipt: "none",
      code: stopCode,
      error: refusalMessage(stopCode, readKind),
    };
  }
  if (results.length !== expectedSteps) {
    const failedPrior = results.find(
      (step) => step.receipt === "none" || step.receipt === "unknown",
    );
    const code = failedPrior?.code ?? "ambiguous";
    return {
      ok: false,
      receipt: "none",
      code,
      error: refusalMessage(code, readKind),
    };
  }
  const act = results[expectedSteps - 1];
  if (act === undefined) {
    return {
      ok: false,
      receipt: "none",
      code: "unreachable",
      error: refusalMessage("unreachable", readKind),
    };
  }
  if (act.receipt === "acknowledged") {
    return { ok: true, receipt: "acknowledged", note: acknowledgedNote(readKind) };
  }
  if (act.receipt === "answered") {
    // Until T9110 confirms exact success text shapes, any non-empty body on an acting command
    // fails closed so error text from the server is never mistaken for success.
    return {
      ok: false,
      receipt: "answered",
      code: "ambiguous",
      error: `The command was sent, but the game returned unrecognized text; verify on the ${readKind} before trying again.`,
      ...(act.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
    };
  }
  const code = act.code ?? "unreachable";
  return {
    ok: false,
    receipt: act.receipt,
    code,
    error:
      act.receipt === "unknown"
        ? `The command was sent and may have run; read the ${readKind} first.`
        : refusalMessage(code, readKind),
  };
}

/** Creates the `arma-reforger` dialect runner over an injected {@link RconAdapter}. */
export function createArmaReforgerDialect({
  adapter,
  redact,
}: ArmaReforgerDialectOptions): RconDialect {
  if (typeof redact !== "function") {
    throw new Error(
      "createArmaReforgerDialect requires a redact function so player and ban names are always redacted.",
    );
  }
  const supports = (handler: string): boolean => Object.hasOwn(ARMA_REFORGER_HANDLERS, handler);

  return {
    id: "arma-reforger",
    protocol: ARMA_REFORGER_DIALECT.protocol,
    handlers: ARMA_REFORGER_DIALECT.handlers,
    unsupported: ARMA_REFORGER_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      if (!supports(handler)) {
        return {
          ok: false,
          receipt: "none",
          code: "no-handler",
          error:
            handler === "announce"
              ? "The arma-reforger dialect does not support announce; remove this control."
              : "The arma-reforger dialect does not support this handler; remove or replace this control.",
        };
      }
      const handlerId = handler as ArmaReforgerHandlerId;
      const checked = checkControlArgs(ARMA_REFORGER_HANDLERS[handlerId].params, rawArgs);
      if (!checked.ok) {
        return {
          ok: false,
          receipt: "none",
          code: "invalid-args",
          error: checked.error,
        };
      }
      const args = checked.args;

      if (handlerId === "players.list") {
        const [res] = await adapter.runSession(
          [{ command: "#players", match: isPlayersMessage }],
          options,
        );
        if (!res || res.receipt === "none" || res.receipt === "unknown") {
          return {
            ok: false,
            receipt: res?.receipt ?? "none",
            code: res?.code ?? "unreachable",
            error: refusalMessage(res?.code, "roster"),
          };
        }
        if (res.receipt !== "answered" || res.answer === undefined) {
          return {
            ok: false,
            receipt: res.receipt,
            code: "ambiguous",
            error: refusalMessage("ambiguous", "roster"),
          };
        }
        const parsed = parseArmaReforgerPlayers(res.answer);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(res.answer),
            code: "ambiguous",
            error: refusalMessage("ambiguous", "roster"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(res.answer),
          players: parsed.players.map((entry) => ({
            playerId: entry.playerId,
            name: redact(entry.name),
          })),
        };
      }

      if (
        handlerId === "players.kick" ||
        handlerId === "players.ban" ||
        handlerId === "players.ban-permanent"
      ) {
        const playerId = args.playerId as number;
        const playerName = args.playerName as string;
        const actingCommand =
          handlerId === "players.kick"
            ? `#kick ${playerId}`
            : handlerId === "players.ban"
              ? `#ban create ${playerId} ${args.durationSeconds as number}`
              : `#ban create ${playerId} 0`;

        let stopCode: string | undefined;
        const steps: RconStep[] = [
          {
            command: "#players",
            match: isPlayersMessage,
            check: (res) => {
              const verdict = resolvePlayerCheck(res, playerId, playerName, redact);
              if (verdict.stop) stopCode = verdict.code;
              return verdict;
            },
          },
          { command: actingCommand },
        ];
        const results = await adapter.runSession(steps, options);
        return resolveActingOutcome(steps.length, results, stopCode, "roster");
      }

      if (handlerId === "bans.list") {
        const page = args.page as number;
        const [res] = await adapter.runSession(
          [{ command: `#ban list ${page}`, match: isBansMessage(page) }],
          options,
        );
        if (!res || res.receipt === "none" || res.receipt === "unknown") {
          return {
            ok: false,
            receipt: res?.receipt ?? "none",
            code: res?.code ?? "unreachable",
            error: refusalMessage(res?.code, "ban list"),
          };
        }
        if (res.receipt !== "answered" || res.answer === undefined) {
          return {
            ok: false,
            receipt: res.receipt,
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const parsed = parseArmaReforgerBans(res.answer, page);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(res.answer),
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(res.answer),
          page: parsed.page,
          bans: parsed.bans.map((entry) => ({
            identityId: entry.identityId,
            ...(entry.name !== undefined ? { name: redact(entry.name) } : {}),
            ...(entry.remaining !== undefined ? { remaining: redact(entry.remaining) } : {}),
          })),
        };
      }

      // bans.remove: read the given page and its neighbours (clamped to 1..40), then unban only if
      // the identityId appears on exactly one of them, once, using the server-listed casing.
      const identityId = args.identityId as string;
      const page = args.page as number;
      const needle = identityId.toLowerCase();
      const pagesToRead = [page - 1, page, page + 1].filter(
        (p) => p >= ARMA_REFORGER_BAN_PAGE_MIN && p <= ARMA_REFORGER_BAN_PAGE_MAX,
      );
      let foundCount = 0;
      let matchedIdentityId: string | undefined;
      let stopCode: string | undefined;
      const steps: RconStep[] = pagesToRead.map((readPage, index) => ({
        command: `#ban list ${readPage}`,
        match: isBansMessage(readPage),
        check: (res): RconCheck => {
          if (res.receipt !== "answered" || res.answer === undefined) {
            stopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          }
          const parsed = parseArmaReforgerBans(res.answer, readPage);
          if (!parsed.ok) {
            stopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          }
          const hits = parsed.bans.filter((entry) => entry.identityId.toLowerCase() === needle);
          foundCount += hits.length;
          if (foundCount > 1) {
            stopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          }
          if (hits.length === 1) matchedIdentityId = hits[0]?.identityId;
          if (index === pagesToRead.length - 1 && foundCount === 0) {
            stopCode = "ban-gone";
            return { stop: true, code: "ban-gone" };
          }
          return { stop: false };
        },
      }));
      steps.push({
        get command() {
          return `#ban remove ${matchedIdentityId ?? identityId}`;
        },
      });

      const results = await adapter.runSession(steps, options);
      return resolveActingOutcome(steps.length, results, stopCode, "ban list");
    },
  };
}
