/**
 * Palworld (`pwserver`) RCON dialect (T9136, #634; research.md R12): native `source` TCP with
 * `zeroId: true` (passed on by `native-game-rcon.ts`). Note: Palworld's developer has deprecated
 * RCON.
 *
 * Parses `ShowPlayers` CSV (`name,playeruid,steamid`) by splitting from the right so names with
 * commas parse cleanly; any row without a whole `playeruid` and `steamid` fails closed as
 * `ambiguous`. Kicks with `KickPlayer <steamid>`, proven by a second `ShowPlayers`. No ban handlers.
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
  PLAYER_NAME_PARAM,
  type RconDialect,
  type RconDialectOptions,
  type RconDialectSpec,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
} from "./common";

/** SteamID64, with optional `steam_` prefix as printed by `ShowPlayers`. */
export const PALWORLD_STEAM_ID_PATTERN = "^(?:steam_)?[0-9]{17}$";
const STEAM_ID_RE = new RegExp(PALWORLD_STEAM_ID_PATTERN);
const PLAYER_UID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const STEAM_ID_PARAM = {
  type: "string",
  pattern: PALWORLD_STEAM_ID_PATTERN,
  maxLength: 23,
} as const;
const PLAYER_PARAMS = {
  playerId: STEAM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const PALWORLD_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: false,
  nativeServerScripts: ["pwserver"],
  playerId: STEAM_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type PalworldHandlerId = keyof typeof PALWORLD_DIALECT.handlers;

export interface PalworldPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export type ParsePalworldPlayersResult =
  | { readonly ok: true; readonly players: readonly PalworldPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

/** Parses Palworld `ShowPlayers` CSV by splitting from the right; fails closed on incomplete ids. */
export function parsePalworldPlayers(answer: string): ParsePalworldPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length === 0) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  if (lines.length === 0 || lines[0]?.trim() !== "name,playeruid,steamid") {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(1);
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seenIds = new Set<string>();
  const players: PalworldPlayer[] = [];
  for (const row of rows) {
    const lastComma = row.lastIndexOf(",");
    if (lastComma <= 0) return { ok: false, code: "ambiguous" };
    const prevComma = row.lastIndexOf(",", lastComma - 1);
    if (prevComma < 0) return { ok: false, code: "ambiguous" };

    const rawName = row.slice(0, prevComma);
    const playerUid = row.slice(prevComma + 1, lastComma).trim();
    const steamId = row.slice(lastComma + 1).trim();
    if (
      !PLAYER_UID_RE.test(playerUid) ||
      /^0+$/.test(playerUid) ||
      !STEAM_ID_RE.test(steamId) ||
      seenIds.has(steamId) ||
      suspiciousRowName(rawName)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenIds.add(steamId);
    players.push({ playerId: steamId, name: cleanText(rawName), rawName });
  }
  return { ok: true, players };
}

export function createPalworldDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createPalworldDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(PALWORLD_DIALECT.handlers, handler);

  return {
    id: "palworld",
    protocol: PALWORLD_DIALECT.protocol,
    handlers: PALWORLD_DIALECT.handlers,
    unsupported: PALWORLD_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("palworld", PALWORLD_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as PalworldHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(
          adapter,
          { command: "ShowPlayers" },
          parsePalworldPlayers,
          redact,
          options,
        );
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let lastOtherPlayerId: string | undefined;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "ShowPlayers",
          check: (res): RconCheck => {
            const r = resolveRosterEntry(
              res,
              parsePalworldPlayers,
              playerId,
              playerName,
              redact,
              false,
            );
            if (!r.ok) {
              stopCode = r.check.code;
              return r.check;
            }
            const before = parsePalworldPlayers(res.answer ?? "");
            if (before.ok) {
              lastOtherPlayerId = before.players
                .filter((p) => p.playerId !== playerId)
                .at(-1)?.playerId;
            }
            return { stop: false };
          },
        },
        { command: `KickPlayer ${playerId}` },
        { command: "ShowPlayers" },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const verify = results[2];
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parsePalworldPlayers(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The KickPlayer command was sent, but the confirmation ShowPlayers read was ambiguous; read the roster to confirm.",
        };
      }
      if (after.players.some((p) => p.playerId === playerId)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "failed",
          error: "The player is still on the roster after KickPlayer.",
        };
      }
      if (
        lastOtherPlayerId !== undefined &&
        !after.players.some((p) => p.playerId === lastOtherPlayerId)
      ) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "ambiguous",
          error:
            "The KickPlayer command was sent, but the confirmation ShowPlayers read may have stopped early (missing the last other player from before the kick); read the roster to confirm.",
        };
      }
      return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
    },
  };
}
