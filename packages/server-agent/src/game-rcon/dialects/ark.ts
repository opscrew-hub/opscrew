/**
 * ARK: Survival Evolved (`arkserver`) RCON dialect (T9130, #634; research.md R12): Source RCON
 * over TCP, Docker + LinuxGSM.
 *
 * Supports `players.list` (`ListPlayers`), `players.kick` (`KickPlayer <steamid64>`), and
 * `players.ban-permanent` (`BanPlayer <steamid64>`). Succeeds only on the exact replies
 * `<steamid64> Kicked` / `<steamid64> Banned`. No `bans.list` or `bans.remove` over RCON
 * (admins use `UnbanPlayer <steamid64>` on the console directly). Epic crossplay rows fail closed
 * as `ambiguous`.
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
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";

export const ARK_STEAM_ID_PATTERN = "^[0-9]{17}$";

const STEAM_ID_PARAM = {
  type: "string",
  pattern: ARK_STEAM_ID_PATTERN,
  maxLength: 17,
} as const;
const PLAYER_PARAMS = {
  playerId: STEAM_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const ARK_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["arkserver"],
  playerId: STEAM_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type ArkHandlerId = keyof typeof ARK_DIALECT.handlers;

export interface ArkPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export type ParseArkPlayersResult =
  | { readonly ok: true; readonly players: readonly ArkPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const ARK_EMPTY_RE = /^No Players Connected\s*$/;
const ARK_ROW_RE = /^(\d+)\. ([^\r\n]*), ([0-9]{17})\s*$/;

/** Parses ARK `ListPlayers` answers. Fails closed on Epic crossplay IDs or malformed rows. */
export function parseArkPlayers(answer: string): ParseArkPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  if (lines.length === 0) return { ok: false, code: "ambiguous" };
  if (lines.length === 1 && ARK_EMPTY_RE.test(lines[0] ?? "")) {
    return { ok: true, players: [] };
  }
  if (lines.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seenIds = new Set<string>();
  const players: ArkPlayer[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = ARK_ROW_RE.exec(lines[i] ?? "");
    if (m === null) return { ok: false, code: "ambiguous" };
    const idx = Number(m[1]);
    const rawName = m[2] ?? "";
    const steamId = m[3] ?? "";
    if (idx !== i || seenIds.has(steamId) || suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    seenIds.add(steamId);
    players.push({ playerId: steamId, name: cleanText(rawName), rawName });
  }
  return { ok: true, players };
}

export function createArkDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createArkDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(ARK_DIALECT.handlers, handler);

  return {
    id: "ark",
    protocol: ARK_DIALECT.protocol,
    handlers: ARK_DIALECT.handlers,
    unsupported: ARK_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("ark", ARK_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as ArkHandlerId;

      const listStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
        command: "ListPlayers",
        multiPacket: true,
        endProbe: "response-value",
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, listStep(), parseArkPlayers, redact, options);
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        listStep((res): RconCheck => {
          const r = resolveRosterEntry(res, parseArkPlayers, playerId, playerName, redact, false);
          if (!r.ok) {
            stopCode = r.check.code;
            return r.check;
          }
          return { stop: false };
        }),
        {
          command:
            handlerId === "players.kick" ? `KickPlayer ${playerId}` : `BanPlayer ${playerId}`,
        },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results, 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const act = results[1];
      if (
        act === undefined ||
        act.receipt !== "answered" ||
        act.answer === undefined ||
        act.truncated === true
      ) {
        return {
          ok: false,
          receipt: act?.receipt ?? "none",
          ...(act?.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
          code: "ambiguous",
          error: UNRECOGNIZED_REPLY_ERROR,
        };
      }
      const expected = handlerId === "players.kick" ? `${playerId} Kicked` : `${playerId} Banned`;
      if (act.answer.trim() === expected) {
        return { ok: true, receipt: "answered", answerLength: lengthOf(act.answer) };
      }
      return {
        ok: false,
        receipt: "answered",
        answerLength: lengthOf(act.answer),
        code: "ambiguous",
        error: UNRECOGNIZED_REPLY_ERROR,
      };
    },
  };
}
