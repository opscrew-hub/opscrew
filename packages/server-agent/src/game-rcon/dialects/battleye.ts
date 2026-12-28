/**
 * BattlEye RCon dialect for Arma 3 (`arma3server`) and DayZ (`dayzserver`) (T9128, #634;
 * research.md R12): `bercon` over UDP, Docker + LinuxGSM.
 *
 * Player and ban ids are 32-hex BattlEye GUIDs. Acting commands read `players` (or `bans`) right
 * before inside the same session, resolve the current slot (or ban index) holding that exact GUID,
 * send `kick <slot> Kicked`, `ban <slot> <minutes> Banned`, `removeBan <banNum>` (+ `writeBans`),
 * and confirm against a fresh `players` or `bans` read. IP bans and every client IP address are
 * dropped and never listed, removable, logged, or leaked.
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

export const BATTLEYE_GUID_PATTERN = "^[0-9a-f]{32}$";
export const BATTLEYE_BAN_SECONDS_MIN = 60;
export const BATTLEYE_BAN_SECONDS_MAX = 31_536_000;

const GUID_PARAM = {
  type: "string",
  pattern: BATTLEYE_GUID_PATTERN,
  maxLength: 32,
} as const;
const PLAYER_PARAMS = {
  playerId: GUID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const BATTLEYE_DIALECT = {
  protocol: "bercon",
  transport: "udp",
  docker: true,
  nativeServerScripts: ["arma3server", "dayzserver"],
  playerId: GUID_PARAM,
  banId: GUID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban": {
      permission: "admin",
      params: {
        ...PLAYER_PARAMS,
        durationSeconds: {
          type: "integer",
          min: BATTLEYE_BAN_SECONDS_MIN,
          max: BATTLEYE_BAN_SECONDS_MAX,
        },
      },
    },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: GUID_PARAM } },
  },
  unsupported: ["announce"],
} as const satisfies RconDialectSpec;

export type BattlEyeHandlerId = keyof typeof BATTLEYE_DIALECT.handlers;

export interface BattlEyePlayer {
  readonly playerId: string;
  readonly slot: number;
  readonly name: string;
  readonly rawName: string;
}

export interface BattlEyeBan {
  readonly banNumber: number;
  readonly identityId: string;
  readonly permanent: boolean;
  readonly endedOrUnknown: boolean;
  readonly remaining: string;
}

export type ParseBattlEyePlayersResult =
  | { readonly ok: true; readonly players: readonly BattlEyePlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseBattlEyeBansResult =
  | { readonly ok: true; readonly bans: readonly BattlEyeBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const PLAYERS_H0 = "Players on server:";
const PLAYERS_H1 = "[#] [IP Address]:[Port] [Ping] [GUID] [Name]";
const DASH_RE = /^-{10,}$/;
const TOTAL_RE = /^\((\d+) players in total\)$/;
const LOBBY_SUFFIX = " (Lobby)";
const PLAYER_ROW_RE =
  /^\s*(\d+)\s+(\S+)\s+(-?\d+)\s+(?:([0-9a-fA-F]{32})\((?:OK|\?)\)|-\(\?\))\s+([^\r\n]*)$/;

const GUID_BANS_H0 = "GUID Bans:";
const GUID_BANS_H1 = "[#] [GUID] [Minutes left] [Reason]";
const IP_BANS_H0 = "IP Bans:";
const GUID_BAN_ROW_RE = /^\s*(\d+)\s+([0-9a-fA-F]{32})\s+(\d+|-|perm)(?:\s+([^\r\n]*))?$/;

/** Parses BattlEye `players` output, requiring `(N players in total)` and dropping all IP addresses. */
export function parseBattlEyePlayers(answer: string): ParseBattlEyePlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length < 4) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines[0] !== PLAYERS_H0 || lines[1] !== PLAYERS_H1 || !DASH_RE.test(lines[2] ?? "")) {
    return { ok: false, code: "ambiguous" };
  }
  const totalMatch = TOTAL_RE.exec(lines.at(-1) ?? "");
  if (totalMatch === null) return { ok: false, code: "ambiguous" };
  const expectedTotal = Number(totalMatch[1]);
  if (
    !Number.isSafeInteger(expectedTotal) ||
    expectedTotal < 0 ||
    expectedTotal > MAX_ROSTER_ENTRIES
  ) {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(3, -1);
  if (rows.length !== expectedTotal) return { ok: false, code: "ambiguous" };

  const seenSlots = new Set<number>();
  const seenGuids = new Set<string>();
  const players: BattlEyePlayer[] = [];

  for (const row of rows) {
    const m = PLAYER_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const slot = Number(m[1]);
    const adr = m[2] ?? "";
    const rawGuid = m[4];
    const parsedName = m[5] ?? "";
    const rawName =
      parsedName.length > LOBBY_SUFFIX.length && parsedName.endsWith(LOBBY_SUFFIX)
        ? parsedName.slice(0, -LOBBY_SUFFIX.length)
        : parsedName;
    if (
      !Number.isSafeInteger(slot) ||
      slot < 0 ||
      seenSlots.has(slot) ||
      !ADDRESS_RE.test(adr) ||
      suspiciousRowName(rawName)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenSlots.add(slot);
    if (rawGuid === undefined) continue;
    const guid = rawGuid.toLowerCase();
    if (seenGuids.has(guid)) return { ok: false, code: "ambiguous" };
    seenGuids.add(guid);
    players.push({ playerId: guid, slot, name: cleanText(rawName), rawName });
  }
  return { ok: true, players };
}

/**
 * Parses BattlEye `bans` output (`GUID Bans:` through `IP Bans:`). Drops all IP bans and addresses;
 * fails closed as `ambiguous` if a GUID appears twice or the `IP Bans:` marker is missing.
 */
export function parseBattlEyeBans(answer: string): ParseBattlEyeBansResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length < 4) return { ok: false, code: "ambiguous" };
  if (lines[0] !== GUID_BANS_H0 || lines[1] !== GUID_BANS_H1 || !DASH_RE.test(lines[2] ?? "")) {
    return { ok: false, code: "ambiguous" };
  }
  const ipIdx = lines.indexOf(IP_BANS_H0, 3);
  if (ipIdx < 3) return { ok: false, code: "ambiguous" };

  const rows = lines.slice(3, ipIdx).filter((line) => line !== "");
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seenNumbers = new Set<number>();
  const seenGuids = new Set<string>();
  const bans: BattlEyeBan[] = [];
  for (const row of rows) {
    const m = GUID_BAN_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const banNumber = Number(m[1]);
    const guid = (m[2] ?? "").toLowerCase();
    const rawMin = m[3] ?? "";
    if (
      !Number.isSafeInteger(banNumber) ||
      banNumber < 0 ||
      seenNumbers.has(banNumber) ||
      seenGuids.has(guid)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenNumbers.add(banNumber);
    seenGuids.add(guid);
    const permanent = rawMin === "perm";
    const endedOrUnknown = rawMin === "-";
    bans.push({
      banNumber,
      identityId: guid,
      permanent,
      endedOrUnknown,
      remaining: permanent ? "permanent" : endedOrUnknown ? "ended or unknown" : `${rawMin} min`,
    });
  }
  return { ok: true, bans };
}

export function createBattlEyeDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createBattlEyeDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(BATTLEYE_DIALECT.handlers, handler);

  return {
    id: "battleye",
    protocol: BATTLEYE_DIALECT.protocol,
    handlers: BATTLEYE_DIALECT.handlers,
    unsupported: BATTLEYE_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("battleye", BATTLEYE_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as BattlEyeHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(
          adapter,
          { command: "players" },
          parseBattlEyePlayers,
          redact,
          options,
        );
      }

      if (handlerId === "bans.list") {
        const [res] = await adapter.runSession([{ command: "bans" }], options);
        const fail = readFailureReply(res, "ban list");
        if (fail !== undefined) return fail;
        const answer = res?.answer ?? "";
        const parsed = parseBattlEyeBans(answer);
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
        const identityId = (args.identityId as string).toLowerCase();
        let banNumber: number | undefined;
        let otherPermanentGuids: string[] = [];
        let stopCode: string | undefined;

        const steps: RconStep[] = [
          {
            command: "bans",
            check: (res): RconCheck => {
              if (
                res.receipt !== "answered" ||
                res.answer === undefined ||
                res.truncated === true
              ) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const parsed = parseBattlEyeBans(res.answer);
              if (!parsed.ok) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const match = parsed.bans.find((b) => b.identityId === identityId);
              if (match === undefined) {
                stopCode = "ban-gone";
                return { stop: true, code: "ban-gone" };
              }
              banNumber = match.banNumber;
              otherPermanentGuids = parsed.bans
                .filter((b) => b.permanent && b.identityId !== identityId)
                .map((b) => b.identityId);
              return { stop: false };
            },
          },
          {
            get command() {
              return `removeBan ${banNumber ?? 0}`;
            },
          },
          { command: "writeBans" },
          { command: "bans" },
        ];

        const results = await adapter.runSession(steps, options);
        const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "ban list");
        if (fail !== undefined) return fail;
        const verify = results[3];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parseBattlEyeBans(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The removeBan command was sent, but the confirmation bans read was ambiguous; refresh the ban list.",
          };
        }
        const afterIds = new Set(after.bans.map((b) => b.identityId));
        if (afterIds.has(identityId) || otherPermanentGuids.some((guid) => !afterIds.has(guid))) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "ambiguous",
            error:
              "The ban list changed during removeBan or the GUID is still banned; refresh the ban list.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

      const playerId = (args.playerId as string).toLowerCase();
      const playerName = args.playerName as string;
      let matchedSlot: number | undefined;
      let stopCode: string | undefined;

      const checkRoster = (res: import("../receipt").RconResult): RconCheck => {
        const r = resolveRosterEntry(
          res,
          parseBattlEyePlayers,
          playerId,
          playerName,
          redact,
          false,
        );
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        matchedSlot = r.entry.slot;
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        const steps: RconStep[] = [
          { command: "players", check: checkRoster },
          {
            get command() {
              return `kick ${matchedSlot ?? 0} Kicked`;
            },
          },
          { command: "players" },
        ];
        const results = await adapter.runSession(steps, options);
        const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
        if (fail !== undefined) return fail;
        const verify = results[2];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parseBattlEyePlayers(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The kick command was sent, but the confirmation players read was ambiguous; read the roster to confirm.",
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

      const steps: RconStep[] = [
        { command: "players", check: checkRoster },
        {
          get command() {
            return `ban ${matchedSlot ?? 0} ${minutes} Banned`;
          },
        },
        ...(permanent ? [{ command: "writeBans" } satisfies RconStep] : []),
        { command: "bans" },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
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
              "The ban command was sent, but writeBans did not confirm saving bans; refresh the ban list.",
          };
        }
      }
      const verify = results.at(-1);
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseBattlEyeBans(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The ban command was sent, but the confirmation bans read was ambiguous; refresh the ban list.",
        };
      }
      const banEntry = after.bans.find((b) => b.identityId === playerId);
      if (banEntry === undefined || banEntry.endedOrUnknown || (permanent && !banEntry.permanent)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "ambiguous",
          error:
            "The ban command was sent, but the GUID does not appear as an active ban in bans; refresh the ban list.",
        };
      }
      return {
        ok: true,
        receipt: "answered",
        answerLength: lengthOf(verifyAnswer),
        identityId: playerId,
      };
    },
  };
}
