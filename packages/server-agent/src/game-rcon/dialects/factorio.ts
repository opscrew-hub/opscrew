/**
 * Factorio (`fctrserver`) RCON dialect (T9133, #634; ADR 0043's 2026-12-26 #634 amendment;
 * research.md R12): Source RCON over TCP, Docker + LinuxGSM.
 *
 * Factorio acts only on player names. Callers identify entries solely by the 32-hex SHA-256 id
 * from {@link nameEntryId}; every name sent on a command line goes exclusively through T9123's
 * {@link resolveNameArg} (bare word without spaces, `^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$`,
 * compared case-insensitively). Every command starts with a fixed `/` command (`/players online`,
 * `/kick`, `/ban`, `/unban`) — never chat or Lua. `bans.list`, `players.ban-permanent`, and
 * `bans.remove` use `server-banlist.json`.
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  actingStepFailure,
  checkHandlerArgs,
  cleanText,
  formatPlayerName,
  lengthOf,
  MAX_ROSTER_ENTRIES,
  NAME_ID_PARAM,
  PLAYER_NAME_PARAM,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  type RconNameArgSpec,
  refusalMessage,
  requireRedact,
  runRosterList,
  splitLines,
  suspiciousRowName,
  unsupportedHandlerReply,
} from "./common";
import { type NameArgEntry, nameEntryId, resolveNameArg } from "./name-arg";

export const FACTORIO_MAX_BAN_LIST_ENTRIES = 1_000;
export const FACTORIO_BAN_LIST_FILE = "server-banlist.json";

export const FACTORIO_NAME_ARG = {
  allowedPattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,59}$",
  encode: { style: "bare" },
  compare: "case-insensitive",
} as const satisfies RconNameArgSpec;

const PLAYER_PARAMS = {
  playerId: NAME_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const FACTORIO_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["fctrserver"],
  playerId: NAME_ID_PARAM,
  banId: NAME_ID_PARAM,
  banListFile: FACTORIO_BAN_LIST_FILE,
  nameArg: FACTORIO_NAME_ARG,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: NAME_ID_PARAM } },
  },
  unsupported: ["announce", "players.ban"],
} as const satisfies RconDialectSpec;

export type FactorioHandlerId = keyof typeof FACTORIO_DIALECT.handlers;

export interface FactorioPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export interface FactorioBan {
  readonly identityId: string;
  readonly rawName: string;
  readonly name: string;
}

export type ParseFactorioPlayersResult =
  | { readonly ok: true; readonly players: readonly FactorioPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseFactorioBansResult =
  | { readonly ok: true; readonly bans: readonly FactorioBan[] }
  | { readonly ok: false; readonly code: "ambiguous" }
  | { readonly ok: false; readonly code: "too-large"; readonly count: number };

const ONLINE_HEADER_RE = /^Online players \((\d+)\):$/;
const ONLINE_ROW_RE = /^ {2}([^\r\n]+) \(online\)$/;

/** Parses Factorio `/players online` output; `playerId` is {@link nameEntryId}(rawName). */
export function parseFactorioPlayers(answer: string): ParseFactorioPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length === 0) return { ok: false, code: "ambiguous" };
  const hm = ONLINE_HEADER_RE.exec(lines[0] ?? "");
  if (hm === null) return { ok: false, code: "ambiguous" };
  const count = Number(hm[1]);
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ROSTER_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(1);
  if (rows.length !== count) return { ok: false, code: "ambiguous" };

  const players: FactorioPlayer[] = [];
  for (const row of rows) {
    const rm = ONLINE_ROW_RE.exec(row);
    const rawName = rm?.[1];
    if (rawName === undefined || suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    players.push({
      playerId: nameEntryId(rawName),
      name: cleanText(rawName),
      rawName,
    });
  }
  return { ok: true, players };
}

export function isFactorioPlayersComplete(answer: string): boolean {
  const parsed = parseFactorioPlayers(answer);
  if (!parsed.ok) return false;
  return parsed.players.length === 0 || answer.endsWith("\n");
}

/** Parses Factorio `server-banlist.json` (array of username strings or `{ username, reason }`). */
export function parseFactorioBans(text: string): ParseFactorioBansResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, code: "ambiguous" };
  }
  if (!Array.isArray(raw)) return { ok: false, code: "ambiguous" };
  if (raw.length > FACTORIO_MAX_BAN_LIST_ENTRIES) {
    return { ok: false, code: "too-large", count: raw.length };
  }
  const bans: FactorioBan[] = [];
  for (const item of raw) {
    let rawName: string | undefined;
    if (typeof item === "string") {
      rawName = item;
    } else if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const e = item as Record<string, unknown>;
      if (typeof e.username === "string") rawName = e.username;
    }
    if (rawName === undefined || rawName.length === 0 || suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    bans.push({
      identityId: nameEntryId(rawName),
      rawName,
      name: cleanText(rawName),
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
        error: `${FACTORIO_BAN_LIST_FILE} is not present in the game's folder, so this control is not offered.`,
      }
    : {
        ok: false,
        receipt: "none",
        code: "ambiguous",
        error: `${FACTORIO_BAN_LIST_FILE} could not be read safely (it must be a regular file of at most 1 MiB).`,
      };
}

export function createFactorioDialect({
  adapter,
  redact,
  readBanListFile,
  hasBanListFile,
}: RconDialectOptions): RconDialect {
  requireRedact("createFactorioDialect", redact);
  const supports = (handler: string): boolean => {
    if (!Object.hasOwn(FACTORIO_DIALECT.handlers, handler)) return false;
    if (handler === "bans.list" || handler === "bans.remove") {
      return readBanListFile !== undefined && (hasBanListFile === undefined || hasBanListFile());
    }
    return true;
  };

  return {
    id: "factorio",
    protocol: FACTORIO_DIALECT.protocol,
    handlers: FACTORIO_DIALECT.handlers,
    unsupported: FACTORIO_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("factorio", FACTORIO_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as FactorioHandlerId;

      const listStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
        command: "/players online",
        multiPacket: true,
        complete: isFactorioPlayersComplete,
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, listStep(), parseFactorioPlayers, redact, options);
      }

      if (handlerId === "bans.list") {
        if (readBanListFile === undefined) return unsupportedHandlerReply("factorio", handler);
        const file = await readBanListFile();
        if (!file.ok) return banFileError(file.code);
        const parsed = parseFactorioBans(file.text);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(file.text),
            code: "ambiguous",
            error:
              parsed.code === "too-large"
                ? `${FACTORIO_BAN_LIST_FILE} has ${parsed.count} entries, more than the ${FACTORIO_MAX_BAN_LIST_ENTRIES} a ban list reply can show; inspect the file on the server.`
                : refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: "answered",
          answerLength: lengthOf(file.text),
          bans: parsed.bans.map((b) => ({
            identityId: b.identityId,
            name: formatPlayerName(b.rawName, redact).name,
          })),
        };
      }

      if (handlerId === "bans.remove") {
        if (readBanListFile === undefined) return unsupportedHandlerReply("factorio", handler);
        const before = await readBanListFile();
        if (!before.ok) return banFileError(before.code);
        const parsedBefore = parseFactorioBans(before.text);
        if (!parsedBefore.ok) {
          return {
            ok: false,
            receipt: "none",
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const entries: NameArgEntry[] = parsedBefore.bans.map((b) => ({
          id: b.identityId,
          rawName: b.rawName,
        }));
        const resolved = resolveNameArg({
          spec: FACTORIO_NAME_ARG,
          entries,
          targetId: args.identityId as string,
          kind: "ban",
        });
        if (!resolved.ok) {
          return {
            ok: false,
            receipt: "none",
            code: resolved.code,
            error: refusalMessage(resolved.code, "ban list"),
          };
        }

        const results = await adapter.runSession(
          [{ command: `/unban ${resolved.encoded}` }],
          options,
        );
        const fail = actingStepFailure(results, 1, undefined, "ban list");
        if (fail !== undefined) return fail;
        const act = results[0];
        const receipt = act?.receipt ?? "acknowledged";
        const answerLength = act?.answer !== undefined ? lengthOf(act.answer) : undefined;

        const after = await readBanListFile();
        const parsedAfter = after.ok ? parseFactorioBans(after.text) : undefined;
        if (!after.ok || !parsedAfter?.ok) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The /unban command was sent, but server-banlist.json could not be checked afterwards; refresh the ban list.",
          };
        }
        const targetLower = resolved.entry.rawName.toLowerCase();
        if (parsedAfter.bans.some((b) => b.rawName.toLowerCase() === targetLower)) {
          return {
            ok: false,
            receipt,
            ...(answerLength !== undefined ? { answerLength } : {}),
            code: "ambiguous",
            error:
              "The /unban command was sent, but the player is still in server-banlist.json; refresh the ban list.",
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
      let encodedName = "";
      let matchedRawName = "";
      let stopCode: string | undefined;

      const checkRoster = (res: import("../receipt").RconResult): RconCheck => {
        if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
          stopCode = "ambiguous";
          return { stop: true, code: "ambiguous" };
        }
        const parsed = parseFactorioPlayers(res.answer);
        if (!parsed.ok) {
          stopCode = "ambiguous";
          return { stop: true, code: "ambiguous" };
        }
        const entries: NameArgEntry[] = parsed.players.map((p) => ({
          id: p.playerId,
          rawName: p.rawName,
        }));
        const resolved = resolveNameArg({
          spec: FACTORIO_NAME_ARG,
          entries,
          targetId: playerId,
          expectedName: playerName,
          redact,
          kind: "roster",
        });
        if (!resolved.ok) {
          stopCode = resolved.code;
          return { stop: true, code: resolved.code };
        }
        encodedName = resolved.encoded;
        matchedRawName = resolved.entry.rawName;
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        let actStopCode: string | undefined;
        const steps: RconStep[] = [
          listStep(checkRoster),
          {
            get command() {
              return `/kick ${encodedName} Kicked`;
            },
            check: (res): RconCheck => {
              if (res.answer?.includes("doesn't exist")) {
                actStopCode = "player-gone";
                return { stop: true, code: "player-gone" };
              }
              return { stop: false };
            },
          },
          listStep(),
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
        const after = verifyAnswer !== undefined ? parseFactorioPlayers(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The /kick command was sent, but the confirmation /players online read was ambiguous; read the roster to confirm.",
          };
        }
        const targetLower = matchedRawName.toLowerCase();
        if (after.players.some((p) => p.rawName.toLowerCase() === targetLower)) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "failed",
            error: "The player is still online after /kick.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

      // players.ban-permanent: proven by server-banlist.json
      if (readBanListFile === undefined) {
        return {
          ok: false,
          receipt: "none",
          code: "ambiguous",
          error: `${FACTORIO_BAN_LIST_FILE} reader is unavailable, so /ban cannot be verified.`,
        };
      }
      const steps: RconStep[] = [
        listStep(checkRoster),
        {
          get command() {
            return `/ban ${encodedName} Banned`;
          },
        },
      ];
      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results, 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const act = results[1];
      const receipt = act?.receipt ?? "acknowledged";
      const answerLength = act?.answer !== undefined ? lengthOf(act.answer) : undefined;

      const after = await readBanListFile();
      const parsedAfter = after.ok ? parseFactorioBans(after.text) : undefined;
      if (!after.ok || !parsedAfter?.ok) {
        return {
          ok: false,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          code: "ambiguous",
          error:
            "The /ban command was sent, but server-banlist.json could not be checked afterwards; refresh the ban list.",
        };
      }
      const targetLower = matchedRawName.toLowerCase();
      const banned = parsedAfter.bans.find((b) => b.rawName.toLowerCase() === targetLower);
      if (banned === undefined) {
        return {
          ok: false,
          receipt,
          ...(answerLength !== undefined ? { answerLength } : {}),
          code: "ambiguous",
          error:
            "The /ban command was sent, but the player does not appear in server-banlist.json; refresh the ban list.",
        };
      }
      return {
        ok: true,
        receipt,
        ...(answerLength !== undefined ? { answerLength } : {}),
        identityId: banned.identityId,
      };
    },
  };
}
