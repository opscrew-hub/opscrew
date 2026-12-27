/**
 * Rust RCON dialect (T9121 & T9132, #634; research.md R12): `webrcon` TCP on bare-metal
 * `rustserver`. Supports `players.list` (`playerlist`), `players.kick` (`kick <steamid> Kicked`,
 * proven by second `playerlist`), `players.ban-permanent` (`banid <steamid> "Player" "Banned"` +
 * `server.writecfg`, fixed word as name — never the player's name), `bans.list` (`banlistex`),
 * and `bans.remove` (`unban <steamid>` + `server.writecfg`). Timed `players.ban` is omitted.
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
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";

export const RUST_STEAM_ID_PATTERN = "^[0-9]{17}$";
const STEAM_ID_RE = new RegExp(RUST_STEAM_ID_PATTERN);
const RUST_PLAYER_ID = { type: "string", pattern: RUST_STEAM_ID_PATTERN, maxLength: 17 } as const;
const PLAYER_PARAMS = {
  playerId: RUST_PLAYER_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const RUST_DIALECT = {
  protocol: "webrcon",
  transport: "tcp",
  docker: false,
  nativeServerScripts: ["rustserver"],
  playerId: RUST_PLAYER_ID,
  banId: RUST_PLAYER_ID,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.list": { permission: "admin", params: {} },
    "bans.remove": { permission: "admin", params: { identityId: RUST_PLAYER_ID } },
  },
  unsupported: ["announce", "players.ban"],
} as const satisfies RconDialectSpec;

export type RustHandlerId = keyof typeof RUST_DIALECT.handlers;

export interface RustPlayer {
  readonly playerId: string;
  readonly name: string;
}

export interface RustBan {
  readonly identityId: string;
  readonly name: string;
  readonly remaining: string;
}

export type ParseRustPlayersResult =
  | { readonly ok: true; readonly players: readonly RustPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

export type ParseRustBansResult =
  | { readonly ok: true; readonly bans: readonly RustBan[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const BANLISTEX_ROW_RE = /^(\d+)\s+([0-9]{17})\s+"([^"\r\n]*)"\s+"([^"\r\n]*)"\s+(-?\d+)\s*$/;

export function parseRustPlayers(answer: string): ParseRustPlayersResult {
  let raw: unknown;
  try {
    raw = JSON.parse(answer);
  } catch {
    return { ok: false, code: "ambiguous" };
  }
  if (!Array.isArray(raw) || raw.length > MAX_ROSTER_ENTRIES)
    return { ok: false, code: "ambiguous" };
  const seen = new Set<string>();
  const players: RustPlayer[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "ambiguous" };
    }
    const e = item as Record<string, unknown>;
    if (
      typeof e.SteamID !== "string" ||
      !STEAM_ID_RE.test(e.SteamID) ||
      typeof e.DisplayName !== "string" ||
      e.DisplayName.length > 256 ||
      seen.has(e.SteamID)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(e.SteamID);
    players.push({ playerId: e.SteamID, name: cleanText(e.DisplayName) });
  }
  return { ok: true, players };
}

/**
 * Parses Rust `banlistex` rows (`1 76561198000000000 "Name" "reason" -1`). Names holding quotes
 * cannot match `[^"\r\n]*` and fail closed as `ambiguous`.
 */
export function parseRustBans(answer: string): ParseRustBansResult {
  if (answer.trim() === "") return { ok: true, bans: [] };
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: true, bans: [] };
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  if (lines.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seen = new Set<string>();
  const bans: RustBan[] = [];
  for (const row of lines) {
    const m = BANLISTEX_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const steamId = m[2] ?? "";
    const rawName = m[3] ?? "";
    const expiry = Number(m[5]);
    if (!Number.isSafeInteger(expiry) || seen.has(steamId) || suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(steamId);
    bans.push({
      identityId: steamId,
      name: cleanText(rawName),
      remaining: expiry === -1 ? "permanent" : String(expiry),
    });
  }
  return { ok: true, bans };
}

export function createRustDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createRustDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(RUST_DIALECT.handlers, handler);

  return {
    id: "rust",
    protocol: RUST_DIALECT.protocol,
    handlers: RUST_DIALECT.handlers,
    unsupported: RUST_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("rust", RUST_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as RustHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(adapter, { command: "playerlist" }, parseRustPlayers, redact, options);
      }

      if (handlerId === "bans.list") {
        const [res] = await adapter.runSession([{ command: "banlistex" }], options);
        if (!res || res.receipt === "none" || res.receipt === "unknown") {
          return {
            ok: false,
            receipt: res?.receipt ?? "none",
            code: res?.code ?? "unreachable",
            error: refusalMessage(res?.code, "ban list"),
          };
        }
        if (res.truncated === true) {
          return {
            ok: false,
            receipt: res.receipt,
            ...(res.answer !== undefined ? { answerLength: lengthOf(res.answer) } : {}),
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        const answer = res.answer ?? "";
        const parsed = parseRustBans(answer);
        if (!parsed.ok) {
          return {
            ok: false,
            receipt: res.receipt,
            ...(res.answer !== undefined ? { answerLength: lengthOf(res.answer) } : {}),
            code: "ambiguous",
            error: refusalMessage("ambiguous", "ban list"),
          };
        }
        return {
          ok: true,
          receipt: res.receipt,
          ...(res.answer !== undefined ? { answerLength: lengthOf(res.answer) } : {}),
          bans: parsed.bans.map((b) => ({
            identityId: b.identityId,
            name: formatPlayerName(b.name, redact).name,
            remaining: b.remaining,
          })),
        };
      }

      if (handlerId === "bans.remove") {
        const identityId = args.identityId as string;
        let stopCode: string | undefined;
        let actStopCode: string | undefined;

        const steps: RconStep[] = [
          {
            command: "banlistex",
            check: (res): RconCheck => {
              if (res.truncated === true) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              const parsed = parseRustBans(res.answer ?? "");
              if (!parsed.ok) {
                stopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              if (!parsed.bans.some((b) => b.identityId === identityId)) {
                stopCode = "ban-gone";
                return { stop: true, code: "ban-gone" };
              }
              return { stop: false };
            },
          },
          {
            command: `unban ${identityId}`,
            check: (res): RconCheck => {
              const text = res.answer ?? "";
              if (res.receipt !== "answered" || res.truncated === true) {
                actStopCode = "ambiguous";
                return { stop: true, code: "ambiguous" };
              }
              if (/not found/i.test(text)) {
                actStopCode = "ban-gone";
                return { stop: true, code: "ban-gone" };
              }
              if (/^Unbanned User\b/m.test(text)) return { stop: false };
              actStopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            },
          },
          { command: "server.writecfg" },
        ];

        const results = await adapter.runSession(steps, options);
        if (stopCode !== undefined) {
          return {
            ok: false,
            receipt: "none",
            code: stopCode,
            error: refusalMessage(stopCode, "ban list"),
          };
        }
        if (actStopCode !== undefined) {
          const act = results[1];
          return {
            ok: false,
            receipt: act?.receipt ?? "answered",
            ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
            code: actStopCode,
            error:
              actStopCode === "ambiguous"
                ? UNRECOGNIZED_REPLY_ERROR
                : refusalMessage(actStopCode, "ban list"),
          };
        }
        const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "ban list");
        if (fail !== undefined) return fail;
        const writeRes = results[2];
        if (
          writeRes === undefined ||
          writeRes.receipt === "none" ||
          writeRes.receipt === "unknown"
        ) {
          return {
            ok: false,
            receipt: writeRes?.receipt ?? "unknown",
            code: "ambiguous",
            error:
              "The unban command was sent, but server.writecfg did not confirm saving bans; refresh the ban list.",
          };
        }
        const act = results[1];
        return {
          ok: true,
          receipt: "answered",
          ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
        };
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;
      let actStopCode: string | undefined;

      const checkRoster = (res: import("../receipt").RconResult): RconCheck => {
        const r = resolveRosterEntry(res, parseRustPlayers, playerId, playerName, redact, false);
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        return { stop: false };
      };

      if (handlerId === "players.kick") {
        const steps: RconStep[] = [
          { command: "playerlist", check: checkRoster },
          {
            command: `kick ${playerId} Kicked`,
            check: (res): RconCheck => {
              if (res.answer !== undefined && /not found/i.test(res.answer)) {
                actStopCode = "player-gone";
                return { stop: true, code: "player-gone" };
              }
              return { stop: false };
            },
          },
          { command: "playerlist" },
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
        const after = verifyAnswer !== undefined ? parseRustPlayers(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
            code: "ambiguous",
            error:
              "The kick command was sent, but the confirmation playerlist read was ambiguous; read the roster to confirm.",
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

      // players.ban-permanent: fixed word "Player" as the name argument, followed by server.writecfg.
      const steps: RconStep[] = [
        { command: "playerlist", check: checkRoster },
        {
          command: `banid ${playerId} "Player" "Banned"`,
          check: (res): RconCheck => {
            const text = res.answer ?? "";
            if (res.receipt !== "answered" || res.truncated === true) {
              actStopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            if (/not found/i.test(text)) {
              actStopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            if (/^Banned User\b/m.test(text)) return { stop: false };
            actStopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          },
        },
        { command: "server.writecfg" },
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
          error:
            actStopCode === "ambiguous"
              ? UNRECOGNIZED_REPLY_ERROR
              : refusalMessage(actStopCode, "roster"),
        };
      }
      const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
      if (fail !== undefined) return fail;
      const writeRes = results[2];
      if (writeRes === undefined || writeRes.receipt === "none" || writeRes.receipt === "unknown") {
        return {
          ok: false,
          receipt: writeRes?.receipt ?? "unknown",
          code: "ambiguous",
          error:
            "The banid command was sent, but server.writecfg did not confirm saving bans; refresh the ban list.",
        };
      }
      const act = results[1];
      return {
        ok: true,
        receipt: "answered",
        ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
        identityId: playerId,
      };
    },
  };
}
