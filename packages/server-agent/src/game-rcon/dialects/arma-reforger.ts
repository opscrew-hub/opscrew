/**
 * The Arma Reforger RCON dialect (feature 091, spec FR-9150 to FR-9156, plan.md D1 and D5).
 * Runs `#players`, `#kick`, `#ban create`, `#ban list` and `#ban remove` over BERCon (`bercon`).
 *
 * Every command is built solely from fixed words, bounded integers, and validated UUIDs — never
 * from player names or free text (spec FR-9153). Acting commands always read the live roster or
 * ban list inside the same session first, confirm the identity, and stop without acting when the
 * target is gone, renamed, or ambiguous (spec FR-9155).
 *
 * NOTE: The roster and ban list parsers currently match synthetic R4 shapes pending the founder's
 * live T9110 transcript capture. Unrecognized answers fail closed with `ambiguous`, never guessing.
 *
 * No imports outside `game-controls` and `game-rcon`: this is bundled into the agents' fragment.
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlHandler, ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import type { RconResult } from "../receipt";
import {
  acknowledgedNote,
  actingStepFailure,
  checkHandlerArgs,
  cleanText,
  lengthOf,
  MAX_ROSTER_ENTRIES,
  PLAYER_NAME_PARAM,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  type ReadKind,
  readFailureReply,
  refusalMessage,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  UUID_PARAM,
  UUID_PATTERN,
} from "./common";

export type { RconDialect };

export const ARMA_REFORGER_PLAYER_ID_MAX = 2_147_483_647;
export const ARMA_REFORGER_BAN_SECONDS_MIN = 60;
export const ARMA_REFORGER_BAN_SECONDS_MAX = 31_536_000;
export const ARMA_REFORGER_BAN_PAGE_MIN = 1;
export const ARMA_REFORGER_BAN_PAGE_MAX = 40;
export const ARMA_REFORGER_MAX_ENTRIES = MAX_ROSTER_ENTRIES;
export const ARMA_REFORGER_IDENTITY_ID_PATTERN = UUID_PATTERN;

const IDENTITY_ID_RE = new RegExp(ARMA_REFORGER_IDENTITY_ID_PATTERN);
const ARMA_PLAYER_ID = { type: "integer", min: 0, max: ARMA_REFORGER_PLAYER_ID_MAX } as const;
const PLAYER_PARAMS = {
  playerId: ARMA_PLAYER_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;
const BAN_PAGE_PARAM = {
  type: "integer",
  min: ARMA_REFORGER_BAN_PAGE_MIN,
  max: ARMA_REFORGER_BAN_PAGE_MAX,
} as const satisfies ControlParam;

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
    params: { identityId: UUID_PARAM, page: BAN_PAGE_PARAM },
  },
} as const satisfies Readonly<Record<string, ControlHandler & { readonly moderation: true }>>;

export type ArmaReforgerHandlerId = keyof typeof ARMA_REFORGER_HANDLERS;

export const ARMA_REFORGER_DIALECT = {
  protocol: "bercon",
  transport: "udp",
  docker: true,
  nativeServerScripts: ["armarserver"],
  configFile: "armarserver_config.json",
  playerId: ARMA_PLAYER_ID,
  banId: UUID_PARAM,
  handlers: {
    "players.list": {
      permission: "monitor",
      params: ARMA_REFORGER_HANDLERS["players.list"].params,
    },
    "players.kick": { permission: "admin", params: ARMA_REFORGER_HANDLERS["players.kick"].params },
    "players.ban": { permission: "admin", params: ARMA_REFORGER_HANDLERS["players.ban"].params },
    "players.ban-permanent": {
      permission: "admin",
      params: ARMA_REFORGER_HANDLERS["players.ban-permanent"].params,
    },
    "bans.list": { permission: "admin", params: ARMA_REFORGER_HANDLERS["bans.list"].params },
    "bans.remove": { permission: "admin", params: ARMA_REFORGER_HANDLERS["bans.remove"].params },
  },
  unsupported: ["announce"],
} as const satisfies RconDialectSpec;

export interface ArmaReforgerPlayer {
  readonly playerId: number;
  readonly name: string;
}

export interface ArmaReforgerBan {
  readonly identityId: string;
  readonly name?: string;
  readonly remaining?: string;
}

export type ParsePlayersResult =
  | { readonly ok: true; readonly players: readonly ArmaReforgerPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseBansResult =
  | { readonly ok: true; readonly page: number; readonly bans: readonly ArmaReforgerBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ArmaReforgerDialectOptions = Pick<RconDialectOptions, "adapter" | "redact">;

const PLAYERS_HEADER_RE = /^Players on server:(?:\s*0)?$/;
/** Exact ` ; ` delimiter per R4 fixture; the name may be empty so one odd row never hides others. */
const PLAYER_LINE_RE =
  /^(\d+) ; ([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}) ; ([^\r\n]*)$/;
const BANS_HEADER_RE = /^Ban list \(page (\d+)\):$/;
const BAN_LINE_RE =
  /^([0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})(?: ; ([^;]+?)(?: ; ([^\n]+))?)?$/;

/**
 * Parses a `#players` answer into `{ playerId, name }` entries (spec FR-9154).
 * Synthetic R4 shape pending T9110. Anything unrecognized, any out-of-range id, or more than 256
 * entries returns `{ ok: false, code: "ambiguous" }`.
 */
export function parseArmaReforgerPlayers(answer: string): ParsePlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  const [header, ...rows] = lines;
  if (
    header === undefined ||
    !PLAYERS_HEADER_RE.test(header) ||
    (header.endsWith("0") && rows.length > 0) ||
    rows.length > ARMA_REFORGER_MAX_ENTRIES
  ) {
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
    page > ARMA_REFORGER_BAN_PAGE_MAX ||
    (expectedPage !== undefined && page !== expectedPage) ||
    rows.length > ARMA_REFORGER_MAX_ENTRIES
  ) {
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

function resolveActingOutcome(
  expectedSteps: number,
  results: readonly RconResult[],
  stopCode: string | undefined,
  readKind: ReadKind,
): RconControlReply {
  const fail = actingStepFailure(results, expectedSteps, stopCode, readKind);
  if (fail !== undefined) return fail;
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
  return {
    ok: false,
    receipt: "answered",
    code: "ambiguous",
    error: `The command was sent, but the game returned unrecognized text; verify on the ${readKind} before trying again.`,
    ...(act.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
  };
}

export function createArmaReforgerDialect({
  adapter,
  redact,
}: ArmaReforgerDialectOptions): RconDialect {
  requireRedact("createArmaReforgerDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(ARMA_REFORGER_HANDLERS, handler);

  return {
    id: "arma-reforger",
    protocol: ARMA_REFORGER_DIALECT.protocol,
    handlers: ARMA_REFORGER_DIALECT.handlers,
    unsupported: ARMA_REFORGER_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(
        "arma-reforger",
        ARMA_REFORGER_DIALECT,
        supports,
        handler,
        rawArgs,
      );
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as ArmaReforgerHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(
          adapter,
          { command: "#players", match: isPlayersMessage },
          parseArmaReforgerPlayers,
          redact,
          options,
        );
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
            check: (res): RconCheck => {
              const r = resolveRosterEntry(
                res,
                parseArmaReforgerPlayers,
                playerId,
                playerName,
                redact,
                true,
              );
              if (!r.ok) {
                stopCode = r.check.code;
                return r.check;
              }
              return { stop: false };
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
        const fail = readFailureReply(res, "ban list");
        if (fail !== undefined) return fail;
        const answer = res?.answer ?? "";
        const parsed = parseArmaReforgerBans(answer, page);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(answer),
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(answer),
          page: parsed.page,
          bans: parsed.bans.map((entry) => ({
            identityId: entry.identityId,
            ...(entry.name !== undefined ? { name: redact(entry.name) } : {}),
            ...(entry.remaining !== undefined ? { remaining: redact(entry.remaining) } : {}),
          })),
        };
      }

      // Check `page` and its neighbours within 1..40 (at most 3 reads + 1 acting = 4 steps, matching
      // RCON_LIMITS.maxSteps) so a ban that shifted by one page between the list read and removal
      // is still confirmed, while a duplicate or missing UUID stops before `#ban remove`.
      const identityId = args.identityId as string;
      const targetLower = identityId.toLowerCase();
      const page = args.page as number;
      const pagesToCheck = [
        ...(page > ARMA_REFORGER_BAN_PAGE_MIN ? [page - 1] : []),
        page,
        ...(page < ARMA_REFORGER_BAN_PAGE_MAX ? [page + 1] : []),
      ];

      let foundId: string | undefined;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        ...pagesToCheck.map(
          (p, index): RconStep => ({
            command: `#ban list ${p}`,
            match: isBansMessage(p),
            check: (res): RconCheck => {
              if (res.receipt !== "answered" || res.answer === undefined) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const parsed = parseArmaReforgerBans(res.answer, p);
              if (!parsed.ok) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const matches = parsed.bans.filter(
                (entry) => entry.identityId.toLowerCase() === targetLower,
              );
              if (matches.length > 1) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const matched = matches[0];
              if (matched !== undefined) {
                if (foundId !== undefined) {
                  stopCode = "ambiguous";
                  return { stop: true, code: "ambiguous" };
                }
                foundId = matched.identityId;
              }
              if (index === pagesToCheck.length - 1 && foundId === undefined) {
                stopCode = "ban-gone";
                return { stop: true, code: "ban-gone" };
              }
              return { stop: false };
            },
          }),
        ),
        {
          get command() {
            return `#ban remove ${foundId ?? identityId}`;
          },
        },
      ];

      const results = await adapter.runSession(steps, options);
      return resolveActingOutcome(steps.length, results, stopCode, "ban list");
    },
  };
}
