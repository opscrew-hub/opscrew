/**
 * Insurgency: Sandstorm (`inssserver`; `insserver` is the 2014 game) RCON dialect (T9131, #634;
 * research.md R12): Source RCON over TCP, Docker + LinuxGSM.
 *
 * Supports `players.list` (`listplayers`), `players.kick` (`kick <steamid64> "Kicked"`, proven by
 * a second `listplayers`), `players.ban-permanent` (`permban <steamid64> "Banned"`, proven by
 * `Insurgency/Config/Server/Bans.json`), `bans.list` (from `Bans.json`), and `bans.remove`
 * (`unban <steamid64>`, proven by `Bans.json`). Bots (`None:INVALID`) are never listed or chosen;
 * player IP addresses are dropped before returning.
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
  refusalMessage,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
  unsupportedHandlerReply,
} from "./common";

export const SANDSTORM_STEAM_ID_PATTERN = "^[0-9]{17}$";
export const SANDSTORM_MAX_BAN_LIST_ENTRIES = 1_000;
export const SANDSTORM_BAN_LIST_FILE = "Insurgency/Config/Server/Bans.json";

const STEAM_ID_RE = new RegExp(SANDSTORM_STEAM_ID_PATTERN);
const STEAM_ID_PARAM = {
  type: "string",
  pattern: SANDSTORM_STEAM_ID_PATTERN,
  maxLength: 17,
} as const;
const PLAYER_PARAMS = {
  playerId: STEAM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const SANDSTORM_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["inssserver"],
  playerId: STEAM_ID_PARAM,
  banId: STEAM_ID_PARAM,
  banListFile: SANDSTORM_BAN_LIST_FILE,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: STEAM_ID_PARAM } },
  },
  unsupported: ["announce", "players.ban"],
} as const satisfies RconDialectSpec;

export type SandstormHandlerId = keyof typeof SANDSTORM_DIALECT.handlers;

export interface SandstormPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export interface SandstormBan {
  readonly identityId: string;
  readonly remaining?: string;
  readonly rawEntry: string;
}

export type ParseSandstormPlayersResult =
  | { readonly ok: true; readonly players: readonly SandstormPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseSandstormBansResult =
  | { readonly ok: true; readonly bans: readonly SandstormBan[] }
  | { readonly ok: false; readonly code: "ambiguous" }
  | { readonly ok: false; readonly code: "too-large"; readonly count: number };

const EXPECTED_HEADER = ["ID", "Name", "NetID", "IP", "Score"];
const SEPARATOR_RE = /^[=-]{10,}$/;
const NON_NEG_INT_RE = /^\d+$/;
const INT_RE = /^-?\d+$/;
const STEAM_NWI_RE = /^SteamNWI:([0-9]{17})$/;

function splitCells(line: string): string[] {
  const parts = line.split("|");
  if (parts.length > 0 && parts.at(-1)?.trim() === "") parts.pop();
  return parts.map((cell) => cell.trim());
}

/**
 * Parses Sandstorm `listplayers` answers (horizontal or per-line 5-cell tuples behind `|`).
 * Bots (`None:INVALID`) are validated and omitted; IP addresses are validated and dropped.
 */
export function parseSandstormPlayers(answer: string): ParseSandstormPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length < 2) return { ok: false, code: "ambiguous" };
  if (lines[0]?.trim() === "Invalid gamestate") return { ok: false, code: "ambiguous" };

  const headerCells = splitCells(lines[0] ?? "");
  if (
    headerCells.length !== EXPECTED_HEADER.length ||
    headerCells.some((cell, i) => cell !== EXPECTED_HEADER[i])
  ) {
    return { ok: false, code: "ambiguous" };
  }
  if (!SEPARATOR_RE.test((lines[1] ?? "").trim())) return { ok: false, code: "ambiguous" };

  const dataLines = lines.slice(2).filter((line) => line.trim() !== "");
  const seenIds = new Set<string>();
  const players: SandstormPlayer[] = [];
  let totalEntries = 0;

  for (const line of dataLines) {
    const cells = splitCells(line);
    if (cells.length === 0 || cells.length % 5 !== 0) return { ok: false, code: "ambiguous" };
    for (let i = 0; i < cells.length; i += 5) {
      totalEntries += 1;
      if (totalEntries > MAX_ROSTER_ENTRIES * 2) return { ok: false, code: "ambiguous" };
      const rawId = cells[i] ?? "";
      const rawName = cells[i + 1] ?? "";
      const rawNetId = cells[i + 2] ?? "";
      const rawIp = cells[i + 3] ?? "";
      const rawScore = cells[i + 4] ?? "";

      if (!NON_NEG_INT_RE.test(rawId) || !INT_RE.test(rawScore) || suspiciousRowName(rawName)) {
        return { ok: false, code: "ambiguous" };
      }
      if (rawNetId === "None:INVALID") {
        // Bots have an empty IP or loopback; never list or allow choosing them.
        if (rawIp !== "" && !ADDRESS_RE.test(rawIp)) return { ok: false, code: "ambiguous" };
        continue;
      }
      const sm = STEAM_NWI_RE.exec(rawNetId);
      const steamId = sm?.[1];
      if (steamId === undefined || seenIds.has(steamId) || !ADDRESS_RE.test(rawIp)) {
        return { ok: false, code: "ambiguous" };
      }
      if (players.length >= MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
      seenIds.add(steamId);
      players.push({ playerId: steamId, name: cleanText(rawName), rawName });
    }
  }
  return { ok: true, players };
}

/** Parses `Insurgency/Config/Server/Bans.json` entries (<= 1 MiB, up to 1,000 entries). */
export function parseSandstormBans(text: string): ParseSandstormBansResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: "ambiguous" };
  }
  if (!Array.isArray(raw)) return { ok: false, code: "ambiguous" };
  if (raw.length > SANDSTORM_MAX_BAN_LIST_ENTRIES) {
    return { ok: false, code: "too-large", count: raw.length };
  }
  const seen = new Set<string>();
  const bans: SandstormBan[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "ambiguous" };
    }
    const e = item as Record<string, unknown>;
    if (typeof e.playerId !== "string" || !STEAM_ID_RE.test(e.playerId) || seen.has(e.playerId)) {
      return { ok: false, code: "ambiguous" };
    }
    let remaining: string | undefined;
    if (typeof e.duration === "string" || typeof e.duration === "number") {
      const dur = String(e.duration).trim();
      if (dur === "0" || dur === "-1") remaining = `duration ${dur}`;
      else if (/^\d+$/.test(dur)) remaining = `${dur} min`;
      else return { ok: false, code: "ambiguous" };
    }
    const rawEntry = JSON.stringify(
      Object.fromEntries(
        Object.keys(e)
          .sort()
          .map((k) => [k, e[k]]),
      ),
    );
    seen.add(e.playerId);
    bans.push({
      identityId: e.playerId,
      ...(remaining !== undefined ? { remaining } : {}),
      rawEntry,
    });
  }
  return { ok: true, bans };
}

function banFileError(code: string): RconControlReply {
  return code === "missing-file"
    ? {
        ok: false,
        receipt: "none",
        code: "no-handler",
        error: `${SANDSTORM_BAN_LIST_FILE} is not present in the game's folder, so this control is not offered.`,
      }
    : {
        ok: false,
        receipt: "none",
        code: "ambiguous",
        error: `${SANDSTORM_BAN_LIST_FILE} could not be read safely (it must be a regular file of at most 1 MiB).`,
      };
}

export function createSandstormDialect({
  adapter,
  redact,
  readBanListFile,
  hasBanListFile,
}: RconDialectOptions): RconDialect {
  requireRedact("createSandstormDialect", redact);
  const supports = (handler: string): boolean => {
    if (!Object.hasOwn(SANDSTORM_DIALECT.handlers, handler)) return false;
    if (handler === "bans.list" || handler === "bans.remove") {
      return readBanListFile !== undefined && (hasBanListFile === undefined || hasBanListFile());
    }
    return true;
  };

  return {
    id: "sandstorm",
    protocol: SANDSTORM_DIALECT.protocol,
    handlers: SANDSTORM_DIALECT.handlers,
    unsupported: SANDSTORM_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("sandstorm", SANDSTORM_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as SandstormHandlerId;

      const listStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
        command: "listplayers",
        multiPacket: true,
        endProbe: "response-value",
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, listStep(), parseSandstormPlayers, redact, options);
      }

      if (handlerId === "bans.list") {
        if (readBanListFile === undefined) return unsupportedHandlerReply("sandstorm", handler);
        const file = await readBanListFile();
        if (!file.ok) return banFileError(file.code);
        const parsed = parseSandstormBans(file.text);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(file.text),
            code: "ambiguous",
            error:
              parsed.code === "too-large"
                ? `${SANDSTORM_BAN_LIST_FILE} has ${parsed.count} entries, more than the ${SANDSTORM_MAX_BAN_LIST_ENTRIES} a ban list reply can show; inspect the file on the server.`
                : refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(file.text),
          bans: parsed.bans.map((b) => ({
            identityId: b.identityId,
            ...(b.remaining !== undefined ? { remaining: b.remaining } : {}),
          })),
        };
      }

      if (handlerId === "bans.remove") {
        if (readBanListFile === undefined) return unsupportedHandlerReply("sandstorm", handler);
        const before = await readBanListFile();
        if (!before.ok) return banFileError(before.code);
        const parsedBefore = parseSandstormBans(before.text);
        if (!parsedBefore.ok) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const identityId = args.identityId as string;
        if (!parsedBefore.bans.some((b) => b.identityId === identityId)) {
          return {
            ok: false,
            receipt: "none",
            code: "ban-gone",
            error: refusalMessage("ban-gone", "ban list"),
          };
        }

        const results = await adapter.runSession([{ command: `unban ${identityId}` }], options);
        const fail = actingStepFailure(results, 1, undefined, "ban list");
        if (fail !== undefined) return fail;
        const act = results[0];
        const receipt = act?.receipt ?? "acknowledged";
        const answerLength = act?.answer !== undefined ? lengthOf(act.answer) : undefined;

        const after = await readBanListFile();
        const parsedAfter = after.ok ? parseSandstormBans(after.text) : undefined;
        if (!after.ok || !parsedAfter?.ok) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The unban command was sent, but Bans.json could not be checked afterwards; refresh the ban list.",
          };
        }
        if (parsedAfter.bans.some((b) => b.identityId === identityId)) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The unban command was sent, but the Steam ID is still in Bans.json; refresh the ban list.",
          };
        }
        return {
          ok: true,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
        };
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;

      const checkRoster = (res: import("../receipt").RconResult): RconCheck => {
        const r = resolveRosterEntry(
          res,
          parseSandstormPlayers,
          playerId,
          playerName,
          redact,
          false,
        );
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        const steps: RconStep[] = [
          listStep(checkRoster),
          { command: `kick ${playerId} "Kicked"` },
          listStep(),
        ];
        const results = await adapter.runSession(steps, options);
        const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
        if (fail !== undefined) return fail;
        const verify = results[2];
        const verifyAnswer =
          verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parseSandstormPlayers(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The kick command was sent, but the confirmation listplayers read was ambiguous; read the roster to confirm.",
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

      // players.ban-permanent: read Bans.json before and after permban so an existing unchanged row
      // never counts as proof.
      if (readBanListFile === undefined) {
        return {
          ok: false,
          receipt: "none",
          code: "ambiguous",
          error: `${SANDSTORM_BAN_LIST_FILE} reader is unavailable, so permban cannot be verified.`,
        };
      }
      const before = await readBanListFile();
      let priorRawEntry: string | undefined;
      if (before.ok) {
        const parsedBefore = parseSandstormBans(before.text);
        if (!parsedBefore.ok) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error:
              parsedBefore.code === "too-large"
                ? `${SANDSTORM_BAN_LIST_FILE} has ${parsedBefore.count} entries, more than the ${SANDSTORM_MAX_BAN_LIST_ENTRIES} a ban list check can inspect.`
                : refusalMessage("ambiguous", "ban list"),
          };
        }
        priorRawEntry = parsedBefore.bans.find((b) => b.identityId === playerId)?.rawEntry;
      } else if (before.code !== "missing-file") {
        return banFileError(before.code);
      }

      const steps: RconStep[] = [
        listStep(checkRoster),
        { command: `permban ${playerId} "Banned"` },
      ];
      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results, 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const act = results[1];
      const receipt = act?.receipt ?? "acknowledged";
      const answerLength = act?.answer !== undefined ? lengthOf(act.answer) : undefined;

      const after = await readBanListFile();
      const parsedAfter = after.ok ? parseSandstormBans(after.text) : undefined;
      if (!after.ok || !parsedAfter?.ok) {
        return {
          ok: false,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          code: "ambiguous",
          error:
            "The permban command was sent, but Bans.json could not be checked afterwards; refresh the ban list.",
        };
      }
      const afterEntry = parsedAfter.bans.find((b) => b.identityId === playerId);
      if (afterEntry === undefined) {
        return {
          ok: false,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          code: "ambiguous",
          error:
            "The permban command was sent, but the Steam ID does not appear in Bans.json; refresh the ban list.",
        };
      }
      if (priorRawEntry !== undefined && afterEntry.rawEntry === priorRawEntry) {
        return {
          ok: false,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          code: "ambiguous",
          error:
            "The permban command was sent, but the existing Bans.json entry for that Steam ID did not change; refresh the ban list.",
        };
      }
      return {
        ok: true,
        receipt,
        ...(answerLength !== undefined ? { answerLength } : {}),
        identityId: playerId,
      };
    },
  };
}
