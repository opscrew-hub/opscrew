/**
 * Source engine RCON dialect (T9125, #634; research.md R12): TF2 (`tf2server`), CS: Source
 * (`cssserver`), CS:GO legacy build 1.38.8 (`csgoserver`), Garry's Mod (`gmodserver`), and
 * Left 4 Dead 2 (`l4d2server`). Left 4 Dead (`l4dserver`) is intentionally not offered.
 *
 * Every command carries only integers and fixed words (`status`, `kickid <userid> Kicked`,
 * `banid <minutes> <userid> kick`, `writeid`, `listid`, `removeid <entryNumber>`). All commands
 * set `padSizeByte: true` so Garry's Mod never drops a 12-byte command (size byte `0x16`), and
 * `status`/`listid` use Valve's `endProbe: "response-value"` multi-packet sentinel.
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  ADDRESS_RE,
  actingStepFailure,
  checkHandlerArgs,
  cleanText,
  lengthOf,
  MAX_ROSTER_ENTRIES,
  PLAYER_NAME_PARAM,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  readFailureReply,
  refusalMessage,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
} from "./common";

export const SOURCE_ENGINE_USERID_MAX = 2_147_483_647;
export const SOURCE_ENGINE_BAN_SECONDS_MIN = 60;
export const SOURCE_ENGINE_BAN_SECONDS_MAX = 31_536_000;
/** Steam3 `[U:u:a]` or Steam2 `STEAM_x:y:z` unique id printed by `status` and `listid`. */
export const SOURCE_ENGINE_BAN_ID_PATTERN =
  "^(?:\\[U:[0-9]{1,2}:[0-9]{1,10}\\]|STEAM_[0-5]:[01]:[0-9]{1,10})$";

const USER_ID = { type: "integer", min: 1, max: SOURCE_ENGINE_USERID_MAX } as const;
const BAN_ID_PARAM = {
  type: "string",
  pattern: SOURCE_ENGINE_BAN_ID_PATTERN,
  maxLength: 32,
} as const;
const PLAYER_PARAMS = {
  playerId: USER_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const SOURCE_ENGINE_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["tf2server", "cssserver", "csgoserver", "gmodserver", "l4d2server"],
  playerId: USER_ID,
  banId: BAN_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban": {
      permission: "admin",
      params: {
        ...PLAYER_PARAMS,
        durationSeconds: {
          type: "integer",
          min: SOURCE_ENGINE_BAN_SECONDS_MIN,
          max: SOURCE_ENGINE_BAN_SECONDS_MAX,
        },
      },
    },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: BAN_ID_PARAM } },
  },
  unsupported: ["announce"],
} as const satisfies RconDialectSpec;

export type SourceEngineHandlerId = keyof typeof SOURCE_ENGINE_DIALECT.handlers;

export interface SourceEnginePlayer {
  readonly playerId: number;
  readonly uniqueId: string;
  readonly name: string;
  readonly rawName: string;
}

export interface SourceEngineBan {
  readonly entryNumber: number;
  readonly identityId: string;
  readonly permanent: boolean;
  readonly remaining: string;
}

export type ParseSourceEnginePlayersResult =
  | { readonly ok: true; readonly players: readonly SourceEnginePlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseSourceEngineBansResult =
  | { readonly ok: true; readonly bans: readonly SourceEngineBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const CSGO_LOG_LINE_RE = /^L \d{2}\/\d{2}\/\d{4} - \d{2}:\d{2}:\d{2}: [^\r\n]*$/;
const PLAYERS_COUNT_RE = /^players\s*:\s*(\d+)\s+humans?,\s*(\d+)\s+bots?\s+\(/;
const STATUS_HEADER_RE =
  /^#\s+userid\s+name\s+uniqueid\s+connected\s+ping\s+loss\s+state(?:\s+rate)?\s+adr\s*$/;
const HUMAN_NO_RATE_RE =
  /^#\s+(\d+)\s+"([^\r\n"]*)"\s+(\[U:[0-9]{1,2}:[0-9]{1,10}\]|STEAM_[0-5]:[01]:[0-9]{1,10})\s+(\d+:\d{2}(?::\d{2})?)\s+(-?\d+)\s+(\d+)\s+(active|spawning|connecting|challenging)\s+(\S+)\s*$/;
const HUMAN_WITH_RATE_RE =
  /^#\s+(\d+)(?:\s+\d+)?\s+"([^\r\n"]*)"\s+(\[U:[0-9]{1,2}:[0-9]{1,10}\]|STEAM_[0-5]:[01]:[0-9]{1,10})\s+(\d+:\d{2}(?::\d{2})?)\s+(-?\d+)\s+(\d+)\s+(active|spawning|connecting|challenging)\s+(\d+)\s+(\S+)\s*$/;
const BOT_ROW_RE =
  /^#\s+(\d+)(?:\s+\d+)?\s+"([^\r\n"]*)"\s+BOT(?:\s+\d+:\d{2}(?::\d{2})?\s+-?\d+\s+\d+)?\s+(active|spawning|connecting|challenging)(?:\s+\d+(?:\s+(?:loopback|bot|none))?)?\s*$/;

const LISTID_EMPTY_RE = /^ID filter list: empty\s*$/;
const LISTID_COUNT_RE = /^ID filter list: (\d+) entr(?:y|ies)\s*$/;
const LISTID_ROW_RE =
  /^(\d+)\s+(\[U:[0-9]{1,2}:[0-9]{1,10}\]|STEAM_[0-5]:[01]:[0-9]{1,10})\s*:\s*(permanent|\d+(?:\.\d+)?\s+min)\s*$/;

/** Drops CS:GO's appended `L MM/DD/YYYY - HH:MM:SS: rcon from ...` log lines and trailing blanks. */
function cleanSourceLines(answer: string): string[] | undefined {
  const lines = splitLines(answer);
  if (lines === undefined) return undefined;
  const filtered = lines.filter((line) => !CSGO_LOG_LINE_RE.test(line));
  while (filtered.length > 0 && filtered.at(-1) === "") filtered.pop();
  return filtered.length > 0 ? filtered : undefined;
}

/** Parses Source engine `status` across TF2, CS:S, CS:GO, GMod, and L4D2; drops all IP addresses. */
export function parseSourceEngineStatus(answer: string): ParseSourceEnginePlayersResult {
  const lines = cleanSourceLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  if (lines.at(-1) === "#end") {
    lines.pop();
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  }
  const headerIdx = lines.findIndex((line) => STATUS_HEADER_RE.test(line));
  if (headerIdx < 1) return { ok: false, code: "ambiguous" };
  const hasRate = /\brate\s+adr\s*$/.test(lines[headerIdx] ?? "");

  let expectedHumans: number | undefined;
  let expectedBots: number | undefined;
  for (const line of lines.slice(0, headerIdx)) {
    const pm = PLAYERS_COUNT_RE.exec(line);
    if (pm === null) continue;
    if (expectedHumans !== undefined) return { ok: false, code: "ambiguous" };
    expectedHumans = Number(pm[1]);
    expectedBots = Number(pm[2]);
  }
  if (
    expectedHumans === undefined ||
    expectedBots === undefined ||
    !Number.isSafeInteger(expectedHumans) ||
    !Number.isSafeInteger(expectedBots) ||
    expectedHumans + expectedBots > MAX_ROSTER_ENTRIES
  ) {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(headerIdx + 1);
  if (rows.length !== expectedHumans + expectedBots) return { ok: false, code: "ambiguous" };

  const seenUserIds = new Set<number>();
  const players: SourceEnginePlayer[] = [];
  let humanCount = 0;
  let botCount = 0;

  for (const row of rows) {
    const hm = (hasRate ? HUMAN_WITH_RATE_RE : HUMAN_NO_RATE_RE).exec(row);
    if (hm !== null) {
      const userid = Number(hm[1]);
      const rawName = hm[2] ?? "";
      const uniqueId = hm[3] ?? "";
      const adr = hasRate ? (hm[9] ?? "") : (hm[8] ?? "");
      if (
        !Number.isSafeInteger(userid) ||
        userid < 1 ||
        userid > SOURCE_ENGINE_USERID_MAX ||
        seenUserIds.has(userid) ||
        !ADDRESS_RE.test(adr) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenUserIds.add(userid);
      humanCount += 1;
      players.push({ playerId: userid, uniqueId, name: cleanText(rawName), rawName });
      continue;
    }
    const bm = BOT_ROW_RE.exec(row);
    if (bm !== null) {
      const userid = Number(bm[1]);
      const rawName = bm[2] ?? "";
      if (
        !Number.isSafeInteger(userid) ||
        userid < 1 ||
        userid > SOURCE_ENGINE_USERID_MAX ||
        seenUserIds.has(userid) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenUserIds.add(userid);
      botCount += 1;
      continue;
    }
    return { ok: false, code: "ambiguous" };
  }

  if (humanCount !== expectedHumans || botCount !== expectedBots) {
    return { ok: false, code: "ambiguous" };
  }
  return { ok: true, players };
}

/** Parses Source engine `listid` output (`ID filter list: empty` or `N entries`). */
export function parseSourceEngineListId(answer: string): ParseSourceEngineBansResult {
  const lines = cleanSourceLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  const first = lines[0] ?? "";
  if (LISTID_EMPTY_RE.test(first)) {
    return lines.length === 1 ? { ok: true, bans: [] } : { ok: false, code: "ambiguous" };
  }
  const cm = LISTID_COUNT_RE.exec(first);
  if (cm === null) return { ok: false, code: "ambiguous" };
  const count = Number(cm[1]);
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ROSTER_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(1);
  if (rows.length !== count) return { ok: false, code: "ambiguous" };

  const seenNumbers = new Set<number>();
  const seenIds = new Set<string>();
  const bans: SourceEngineBan[] = [];
  for (const row of rows) {
    const m = LISTID_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const entryNumber = Number(m[1]);
    const identityId = m[2] ?? "";
    const remaining = m[3] ?? "";
    if (
      !Number.isSafeInteger(entryNumber) ||
      entryNumber < 1 ||
      seenNumbers.has(entryNumber) ||
      seenIds.has(identityId)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenNumbers.add(entryNumber);
    seenIds.add(identityId);
    bans.push({
      entryNumber,
      identityId,
      permanent: remaining === "permanent",
      remaining,
    });
  }
  return { ok: true, bans };
}

const statusStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
  command: "status",
  multiPacket: true,
  endProbe: "response-value",
  padSizeByte: true,
  ...(check !== undefined ? { check } : {}),
});

const listIdStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
  command: "listid",
  multiPacket: true,
  endProbe: "response-value",
  padSizeByte: true,
  ...(check !== undefined ? { check } : {}),
});

function hasUserIdNotFound(answer: string | undefined, playerId: number): boolean {
  if (answer === undefined) return false;
  const lines = cleanSourceLines(answer);
  return lines?.some((line) => line.trim() === `userid "${playerId}" not found`) ?? false;
}

export function createSourceEngineDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createSourceEngineDialect", redact);
  const supports = (handler: string): boolean =>
    Object.hasOwn(SOURCE_ENGINE_DIALECT.handlers, handler);

  return {
    id: "source-engine",
    protocol: SOURCE_ENGINE_DIALECT.protocol,
    handlers: SOURCE_ENGINE_DIALECT.handlers,
    unsupported: SOURCE_ENGINE_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(
        "source-engine",
        SOURCE_ENGINE_DIALECT,
        supports,
        handler,
        rawArgs,
      );
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as SourceEngineHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(adapter, statusStep(), parseSourceEngineStatus, redact, options);
      }

      if (handlerId === "bans.list") {
        const [res] = await adapter.runSession([listIdStep()], options);
        const fail = readFailureReply(res, "ban list");
        if (fail !== undefined) return fail;
        const answer = res?.answer ?? "";
        const parsed = parseSourceEngineListId(answer);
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
          bans: parsed.bans.map((b) => ({
            identityId: b.identityId,
            remaining: b.remaining,
          })),
        };
      }

      if (handlerId === "bans.remove") {
        const identityId = args.identityId as string;
        let entryNumber: number | undefined;
        let otherPermanentIds: string[] = [];
        let stopCode: string | undefined;

        const steps: RconStep[] = [
          listIdStep((res): RconCheck => {
            if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
              stopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            const parsed = parseSourceEngineListId(res.answer);
            if (!parsed.ok) {
              stopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            const match = parsed.bans.find((b) => b.identityId === identityId);
            if (match === undefined) {
              stopCode = "ban-gone";
              return { stop: true, code: "ban-gone" };
            }
            entryNumber = match.entryNumber;
            otherPermanentIds = parsed.bans
              .filter((b) => b.permanent && b.identityId !== identityId)
              .map((b) => b.identityId);
            return { stop: false };
          }),
          {
            get command() {
              return `removeid ${entryNumber ?? 0}`;
            },
            padSizeByte: true,
          },
          { command: "writeid", padSizeByte: true },
          listIdStep(),
        ];

        const results = await adapter.runSession(steps, options);
        const preFail = actingStepFailure(results.slice(0, 2), 2, stopCode, "ban list");
        if (preFail !== undefined) return preFail;

        const verify = results[3];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after =
          verifyAnswer !== undefined ? parseSourceEngineListId(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The removeid command was sent, but the confirmation listid read was ambiguous; refresh the ban list.",
          };
        }
        const afterIds = new Set(after.bans.map((b) => b.identityId));
        if (afterIds.has(identityId) || otherPermanentIds.some((id) => !afterIds.has(id))) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "ambiguous",
            error:
              "The ban list changed during removeid or the Steam ID is still in listid; refresh the ban list.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

      const playerId = args.playerId as number;
      const playerName = args.playerName as string;
      let matchedUniqueId: string | undefined;
      let stopCode: string | undefined;

      const checkRoster = (res: import("../receipt").RconResult): RconCheck => {
        const r = resolveRosterEntry(
          res,
          parseSourceEngineStatus,
          playerId,
          playerName,
          redact,
          false,
        );
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        matchedUniqueId = r.entry.uniqueId;
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        let actStopCode: string | undefined;
        const steps: RconStep[] = [
          statusStep(checkRoster),
          {
            command: `kickid ${playerId} Kicked`,
            padSizeByte: true,
            check: (res): RconCheck => {
              if (hasUserIdNotFound(res.answer, playerId)) {
                actStopCode = "player-gone";
                return { stop: true, code: "player-gone" };
              }
              return { stop: false };
            },
          },
          statusStep(),
        ];
        const results = await adapter.runSession(steps, options);
        if (stopCode !== undefined) {
          return {
            ok: false,
            receipt: "none",
            code: stopCode,
            error: refusalMessage(stopCode, "roster"),
          };
        }
        if (actStopCode !== undefined) {
          const act = results[1];
          return {
            ok: false,
            receipt: act?.receipt ?? "answered",
            ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
            code: actStopCode,
            error: refusalMessage(actStopCode, "roster"),
          };
        }
        const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
        if (fail !== undefined) return fail;
        const verify = results[2];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after =
          verifyAnswer !== undefined ? parseSourceEngineStatus(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The kickid command was sent, but the confirmation status read was ambiguous; read the roster to confirm.",
          };
        }
        if (after.players.some((p) => p.playerId === playerId)) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "failed",
            error: "The player is still on the roster after kickid.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

      // players.ban (timed) or players.ban-permanent
      const permanent = handlerId === "players.ban-permanent";
      const minutes = permanent
        ? 0
        : Math.max(1, Math.min(525_600, Math.ceil((args.durationSeconds as number) / 60)));
      let actStopCode: string | undefined;

      const steps: RconStep[] = [
        statusStep(checkRoster),
        {
          command: `banid ${minutes} ${playerId} kick`,
          padSizeByte: true,
          check: (res): RconCheck => {
            if (hasUserIdNotFound(res.answer, playerId)) {
              actStopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            return { stop: false };
          },
        },
        ...(permanent ? [{ command: "writeid", padSizeByte: true } satisfies RconStep] : []),
        listIdStep(),
      ];

      const results = await adapter.runSession(steps, options);
      if (stopCode !== undefined) {
        return {
          ok: false,
          receipt: "none",
          code: stopCode,
          error: refusalMessage(stopCode, "roster"),
        };
      }
      if (actStopCode !== undefined) {
        const act = results[1];
        return {
          ok: false,
          receipt: act?.receipt ?? "answered",
          ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
          code: actStopCode,
          error: refusalMessage(actStopCode, "roster"),
        };
      }
      const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
      if (fail !== undefined) return fail;
      if (permanent) {
        const writeRes = results[2];
        if (
          writeRes === undefined ||
          writeRes.receipt === "none" ||
          writeRes.receipt === "unknown"
        ) {
          return {
            ok: false,
            receipt: results[1]?.receipt ?? "unknown",
            code: "ambiguous",
            error:
              "The banid command was sent, but writeid did not confirm saving permanent bans; check listid and banned_user.cfg.",
          };
        }
      }
      const verify = results.at(-1);
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseSourceEngineListId(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined || matchedUniqueId === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The banid command was sent, but the confirmation listid read was ambiguous; refresh the ban list.",
        };
      }
      const banEntry = after.bans.find((b) => b.identityId === matchedUniqueId);
      if (banEntry === undefined || (permanent && !banEntry.permanent)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "ambiguous",
          error:
            "The banid command was sent, but the Steam ID does not appear in listid; refresh the ban list.",
        };
      }
      return {
        ok: true,
        receipt: "answered",
        answerLength: lengthOf(verifyAnswer),
        identityId: matchedUniqueId,
      };
    },
  };
}
