/**
 * GoldSrc RCON dialect (T9126, #634; research.md R11, R12): Valve HLDS build 10211 (ReHLDS format
 * strings), over the bare-metal `goldsrc` UDP adapter (which joins split packets and never resends
 * a refused password).
 *
 * Commands use only integers and fixed words (`status`, `kick #<userid>`,
 * `banid <minutes> #<userid> kick`, `writeid`, `listid`, `removeid #<number>`). `bans.remove`
 * always reads `listid` right before and unbans by entry number (`removeid #<number>`), never by a
 * `STEAM_` string because GoldSrc's tokenizer splits on `:`. `cswonserver` and `hlwonserver`
 * (WON2) are excluded because no source confirms their format.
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

export const GOLDSRC_USERID_MAX = 2_147_483_647;
export const GOLDSRC_BAN_SECONDS_MIN = 60;
export const GOLDSRC_BAN_SECONDS_MAX = 31_536_000;
export const GOLDSRC_BAN_ID_PATTERN =
  "^(?:STEAM_[0-5]:[01]:[0-9]{1,10}|VALVE_[0-9A-Za-z_:-]{1,32})$";

const USER_ID = { type: "integer", min: 1, max: GOLDSRC_USERID_MAX } as const;
const BAN_ID_PARAM = {
  type: "string",
  pattern: GOLDSRC_BAN_ID_PATTERN,
  maxLength: 40,
} as const;
const PLAYER_PARAMS = {
  playerId: USER_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const GOLDSRC_DIALECT = {
  protocol: "goldsrc",
  transport: "udp",
  docker: false,
  nativeServerScripts: [
    "ahlserver",
    "bbserver",
    "bdserver",
    "csserver",
    "csczserver",
    "dmcserver",
    "dodserver",
    "hldmserver",
    "nsserver",
    "opforserver",
    "ricochetserver",
    "svenserver",
    "tfcserver",
    "tsserver",
    "vsserver",
  ],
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
          min: GOLDSRC_BAN_SECONDS_MIN,
          max: GOLDSRC_BAN_SECONDS_MAX,
        },
      },
    },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: BAN_ID_PARAM } },
  },
  unsupported: ["announce"],
} as const satisfies RconDialectSpec;

export type GoldSrcHandlerId = keyof typeof GOLDSRC_DIALECT.handlers;

export interface GoldSrcPlayer {
  readonly playerId: number;
  readonly uniqueId: string;
  readonly name: string;
  readonly rawName: string;
}

export interface GoldSrcBan {
  readonly entryNumber: number;
  readonly identityId: string;
  readonly permanent: boolean;
  readonly remaining: string;
}

export type ParseGoldSrcPlayersResult =
  | { readonly ok: true; readonly players: readonly GoldSrcPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseGoldSrcBansResult =
  | { readonly ok: true; readonly bans: readonly GoldSrcBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const ACTIVE_COUNT_RE = /^players\s*:\s*(\d+)\s+active\s+\(\d+\s+max\)\s*$/;
const HEADER_RE = /^#\s+name\s+userid\s+uniqueid\s+frag\s+time\s+ping\s+loss\s+adr\s*$/;
const FOOTER_RE = /^(\d+)\s+users?\s*$/;
const HUMAN_ROW_RE =
  /^#\s*(\d+)\s+"([^\r\n"]*)"\s+(\d+)\s+(STEAM_[0-5]:[01]:[0-9]{1,10}|VALVE_[0-9A-Za-z_:-]{1,32})\s+(-?\d+)\s+(\d+:\d{2}(?::\d{2})?)\s+(-?\d+)\s+(\d+)\s+(\S+)\s*$/;
const BOT_ROW_RE =
  /^#\s*(\d+)\s+"([^\r\n"]*)"\s+(\d+)\s+BOT(?:\s+-?\d+\s+\d+:\d{2}(?::\d{2})?(?:\s+-?\d+\s+\d+)?)?(?:\s+(?:loopback|bot|none))?\s*$/;

const LISTID_EMPTY_RE = /^UserID filter list: empty\s*$/;
const LISTID_COUNT_RE = /^UserID filter list: (\d+) entr(?:y|ies)\s*$/;
const LISTID_ROW_RE =
  /^(\d+)\s+(STEAM_[0-5]:[01]:[0-9]{1,10}|VALVE_[0-9A-Za-z_:-]{1,32})\s*:\s*(permanent|\d+(?:\.\d+)?\s+min)\s*$/;

/** Parses GoldSrc `status` (`Host_Status_f`), requiring `players : N active` and `N users`, dropping IPs. */
export function parseGoldSrcStatus(answer: string): ParseGoldSrcPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length < 3) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const footerMatch = FOOTER_RE.exec(lines.at(-1) ?? "");
  if (footerMatch === null) return { ok: false, code: "ambiguous" };
  const footerCount = Number(footerMatch[1]);

  const headerIdx = lines.findIndex((line) => HEADER_RE.test(line));
  if (headerIdx < 1) return { ok: false, code: "ambiguous" };

  let activeCount: number | undefined;
  for (const line of lines.slice(0, headerIdx)) {
    const am = ACTIVE_COUNT_RE.exec(line);
    if (am === null) continue;
    if (activeCount !== undefined) return { ok: false, code: "ambiguous" };
    activeCount = Number(am[1]);
  }
  if (
    activeCount === undefined ||
    !Number.isSafeInteger(activeCount) ||
    activeCount !== footerCount ||
    activeCount > MAX_ROSTER_ENTRIES
  ) {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(headerIdx + 1, -1);
  if (rows.length !== activeCount) return { ok: false, code: "ambiguous" };

  const seenUserIds = new Set<number>();
  const players: GoldSrcPlayer[] = [];
  for (const row of rows) {
    const hm = HUMAN_ROW_RE.exec(row);
    if (hm !== null) {
      const rawName = hm[2] ?? "";
      const userid = Number(hm[3]);
      const uniqueId = hm[4] ?? "";
      const adr = hm[9] ?? "";
      if (
        !Number.isSafeInteger(userid) ||
        userid < 1 ||
        userid > GOLDSRC_USERID_MAX ||
        seenUserIds.has(userid) ||
        !ADDRESS_RE.test(adr) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenUserIds.add(userid);
      players.push({ playerId: userid, uniqueId, name: cleanText(rawName), rawName });
      continue;
    }
    const bm = BOT_ROW_RE.exec(row);
    if (bm !== null) {
      const rawName = bm[2] ?? "";
      const userid = Number(bm[3]);
      if (
        !Number.isSafeInteger(userid) ||
        userid < 1 ||
        userid > GOLDSRC_USERID_MAX ||
        seenUserIds.has(userid) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenUserIds.add(userid);
      continue;
    }
    return { ok: false, code: "ambiguous" };
  }
  return { ok: true, players };
}

/** Parses GoldSrc `listid` output (`UserID filter list: empty` or `N entries`). */
export function parseGoldSrcListId(answer: string): ParseGoldSrcBansResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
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
  const bans: GoldSrcBan[] = [];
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

export function createGoldSrcDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createGoldSrcDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(GOLDSRC_DIALECT.handlers, handler);

  return {
    id: "goldsrc",
    protocol: GOLDSRC_DIALECT.protocol,
    handlers: GOLDSRC_DIALECT.handlers,
    unsupported: GOLDSRC_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("goldsrc", GOLDSRC_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as GoldSrcHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(adapter, { command: "status" }, parseGoldSrcStatus, redact, options);
      }

      if (handlerId === "bans.list") {
        const [res] = await adapter.runSession([{ command: "listid" }], options);
        const fail = readFailureReply(res, "ban list");
        if (fail !== undefined) return fail;
        const answer = res?.answer ?? "";
        const parsed = parseGoldSrcListId(answer);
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
          bans: parsed.bans.map((b) => ({ identityId: b.identityId, remaining: b.remaining })),
        };
      }

      if (handlerId === "bans.remove") {
        const identityId = args.identityId as string;
        let entryNumber: number | undefined;
        let otherPermanentIds: string[] = [];
        let stopCode: string | undefined;

        const steps: RconStep[] = [
          {
            command: "listid",
            check: (res): RconCheck => {
              if (
                res.receipt !== "answered" ||
                res.answer === undefined ||
                res.truncated === true
              ) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const parsed = parseGoldSrcListId(res.answer);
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
            },
          },
          {
            get command() {
              return `removeid #${entryNumber ?? 0}`;
            },
          },
          { command: "writeid" },
          { command: "listid" },
        ];

        const results = await adapter.runSession(steps, options);
        const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "ban list");
        if (fail !== undefined) return fail;
        const verify = results[3];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parseGoldSrcListId(verifyAnswer) : undefined;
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
        const r = resolveRosterEntry(res, parseGoldSrcStatus, playerId, playerName, redact, false);
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        matchedUniqueId = r.entry.uniqueId;
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        const steps: RconStep[] = [
          { command: "status", check: checkRoster },
          { command: `kick #${playerId}` },
          { command: "status" },
        ];
        const results = await adapter.runSession(steps, options);
        const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
        if (fail !== undefined) return fail;
        const verify = results[2];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parseGoldSrcStatus(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The kick command was sent, but the confirmation status read was ambiguous; read the roster to confirm.",
          };
        }
        if (after.players.some((p) => p.playerId === playerId)) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "failed",
            error: "The player is still on the roster after kick.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

      const permanent = handlerId === "players.ban-permanent";
      const minutes = permanent
        ? 0
        : Math.max(1, Math.min(525_600, Math.ceil((args.durationSeconds as number) / 60)));
      let actStopCode: string | undefined;

      const steps: RconStep[] = [
        { command: "status", check: checkRoster },
        {
          command: `banid ${minutes} #${playerId} kick`,
          check: (res): RconCheck => {
            if (res.answer?.includes(`Couldn't find #userid ${playerId}`)) {
              actStopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            return { stop: false };
          },
        },
        ...(permanent ? [{ command: "writeid" } satisfies RconStep] : []),
        { command: "listid" },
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
              "The banid command was sent, but writeid did not confirm saving permanent bans; check listid and banned.cfg.",
          };
        }
      }
      const verify = results.at(-1);
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseGoldSrcListId(verifyAnswer) : undefined;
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
