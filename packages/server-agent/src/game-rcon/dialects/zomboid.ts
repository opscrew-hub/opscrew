/**
 * Project Zomboid (`pzserver`) RCON dialect (T9134, #634; ADR 0043's 2026-12-26 #634 amendment;
 * research.md R12): Source RCON over TCP, Docker + LinuxGSM.
 *
 * Project Zomboid acts only on player names. Callers identify players solely by the 32-hex SHA-256
 * id from {@link nameEntryId}; `kickuser` places the raw name exclusively through T9123's
 * {@link resolveNameArg} (double-quoted with no escape; `"`, `\`, `;`, control chars, slots, ids
 * and selectors are `name-unsafe`; compared by case-insensitive substring so any ambiguous match is
 * `name-shared`). Kicks are proven by a second `players` read. No ban handler (no RCON ban list).
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  actingStepFailure,
  checkHandlerArgs,
  cleanText,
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
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";
import { type NameArgEntry, nameEntryId, resolveNameArg } from "./name-arg";

export const ZOMBOID_NAME_ARG = {
  allowedPattern: '^[^\\x00-\\x1F\\x7F"\\\\;]{1,64}$',
  encode: { style: "quoted", quote: '"' },
  compare: "case-insensitive-substring",
  rejectPatterns: ["^-.*$"],
} as const satisfies RconNameArgSpec;

const PLAYER_PARAMS = {
  playerId: NAME_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const ZOMBOID_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["pzserver"],
  playerId: NAME_ID_PARAM,
  nameArg: ZOMBOID_NAME_ARG,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type ZomboidHandlerId = keyof typeof ZOMBOID_DIALECT.handlers;

export interface ZomboidPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export type ParseZomboidPlayersResult =
  | { readonly ok: true; readonly players: readonly ZomboidPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const PLAYERS_HEADER_RE = /^Players connected \((\d+)\): ?$/;
const PLAYER_ROW_RE = /^-([^\r\n]+)$/;

/** Parses Project Zomboid `players` output; preserves leading/trailing spaces in raw names. */
export function parseZomboidPlayers(answer: string): ParseZomboidPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length === 0) return { ok: false, code: "ambiguous" };
  const hm = PLAYERS_HEADER_RE.exec(lines[0] ?? "");
  if (hm === null) return { ok: false, code: "ambiguous" };
  const count = Number(hm[1]);
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ROSTER_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(1);
  if (rows.length !== count) return { ok: false, code: "ambiguous" };

  const players: ZomboidPlayer[] = [];
  for (const row of rows) {
    const rm = PLAYER_ROW_RE.exec(row);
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

export function isZomboidPlayersComplete(answer: string): boolean {
  const parsed = parseZomboidPlayers(answer);
  if (!parsed.ok) return false;
  return parsed.players.length === 0 || answer.endsWith("\n");
}

export function createZomboidDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createZomboidDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(ZOMBOID_DIALECT.handlers, handler);

  return {
    id: "zomboid",
    protocol: ZOMBOID_DIALECT.protocol,
    handlers: ZOMBOID_DIALECT.handlers,
    unsupported: ZOMBOID_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("zomboid", ZOMBOID_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as ZomboidHandlerId;

      const listStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
        command: "players",
        multiPacket: true,
        complete: isZomboidPlayersComplete,
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, listStep(), parseZomboidPlayers, redact, options);
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let encodedName = "";
      let matchedRawName = "";
      let stopCode: string | undefined;
      let actStopCode: string | undefined;

      const steps: RconStep[] = [
        listStep((res): RconCheck => {
          if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
            stopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          }
          const parsed = parseZomboidPlayers(res.answer);
          if (!parsed.ok) {
            stopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
          }
          const entries: NameArgEntry[] = parsed.players.map((p) => ({
            id: p.playerId,
            rawName: p.rawName,
          }));
          const resolved = resolveNameArg({
            spec: ZOMBOID_NAME_ARG,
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
        }),
        {
          get command() {
            return `kickuser ${encodedName} -r "Kicked"`;
          },
          check: (res): RconCheck => {
            if (res.receipt === "acknowledged") return { stop: false };
            if (res.receipt !== "answered" || res.answer === undefined || res.truncated === true) {
              actStopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            const line = res.answer.trim();
            if (line === `User ${matchedRawName} kicked.`) return { stop: false };
            if (line === `User ${matchedRawName} doesn't exist.`) {
              actStopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            if (line === "This user can't be kicked.") {
              actStopCode = "failed";
              return { stop: true, code: "failed" };
            }
            actStopCode = "ambiguous";
            return { stop: true, code: "ambiguous" };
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
          error:
            actStopCode === "failed"
              ? "The game refused to kick that user (protected or admin)."
              : actStopCode === "ambiguous"
                ? UNRECOGNIZED_REPLY_ERROR
                : refusalMessage(actStopCode, "roster"),
        };
      }
      const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
      if (fail !== undefined) return fail;

      const verify = results[2];
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseZomboidPlayers(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The kickuser command was sent, but the confirmation players read was ambiguous; read the roster to confirm.",
        };
      }
      if (after.players.some((p) => p.playerId === playerId)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "failed",
          error: "The player is still on the roster after kickuser.",
        };
      }
      return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
    },
  };
}
