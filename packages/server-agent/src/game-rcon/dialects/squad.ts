/**
 * Squad (`squadserver`) and Squad 44 (`squad44server`) RCON dialect (T9129, #634; research.md R12):
 * Source RCON over TCP, Docker + LinuxGSM.
 *
 * Uses online ids (32-hex EOS id preferred, or 17-digit SteamID64) because `ID:` slot numbers are
 * reused. `ListPlayers` is joined across packets until the second header
 * (`----- Recently Disconnected Players [Max of N] -----`) proves the active list is complete;
 * disconnected players are never listed. `AdminKick` and `AdminBan` succeed only on the quoted
 * answer prefixes (`Kicked player ` and `Banned player `). No ban list, unban, or timed ban.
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
  refusalMessage,
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";

/** Squad EOS id (32 lowercase hex) or SteamID64 (17 digits). */
export const SQUAD_ONLINE_ID_PATTERN = "^(?:[0-9a-f]{32}|[0-9]{17})$";

const ONLINE_ID_PARAM = {
  type: "string",
  pattern: SQUAD_ONLINE_ID_PATTERN,
  maxLength: 32,
} as const;
const PLAYER_PARAMS = {
  playerId: ONLINE_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const SQUAD_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["squadserver", "squad44server"],
  playerId: ONLINE_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type SquadHandlerId = keyof typeof SQUAD_DIALECT.handlers;

export interface SquadPlayer {
  readonly playerId: string;
  readonly name: string;
  readonly rawName: string;
}

export type ParseSquadPlayersResult =
  | { readonly ok: true; readonly players: readonly SquadPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const ACTIVE_HEADER = "----- Active Players -----";
const DISCONNECTED_HEADER_RE = /^----- Recently Disconnected Players \[Max of \d+\] -----$/;
const SQUAD_COMPLETE_RE =
  /(?:^|\n)----- Recently Disconnected Players \[Max of \d+\] -----(?:\r?\n|$)/;

const SQUAD_ROW_RE =
  /^ID: (\d+) \| Online IDs: ([^|\r\n]+) \| Name: ([^\r\n]*) \| Team ID: (?:N\/A|\d+) \| Squad ID: (?:N\/A|\d+) \| Is Leader: (?:True|False) \| Role: ([^|\r\n]+)$/;
const SQUAD44_ROW_RE =
  /^ID: (\d+) \| SteamID: ([0-9]{17}) \| Name: ([^\r\n]*?)(?: \| Team ID: (?:N\/A|\d+) \| Squad ID: (?:N\/A|\d+) \| Is Leader: (?:True|False) \| Role: ([^|\r\n]+))?$/;

const EOS_ID_RE = /^[0-9a-fA-F]{32}$/;
const STEAM64_RE = /^[0-9]{17}$/;
const FORGED_FIELD_RE = / \| (?:Team ID|Squad ID|Online IDs|SteamID|Is Leader|Role): /;

function parseOnlineIds(raw: string): string | undefined {
  const tokens = raw.trim().split(/\s+/);
  if (tokens.length < 2 || tokens.length % 2 !== 0) return undefined;
  let eos: string | undefined;
  let steam: string | undefined;
  for (let i = 0; i < tokens.length; i += 2) {
    const key = tokens[i];
    const val = tokens[i + 1] ?? "";
    if (key === "EOS:") {
      if (eos !== undefined || !EOS_ID_RE.test(val)) return undefined;
      eos = val.toLowerCase();
    } else if (key === "steam:") {
      if (steam !== undefined || !STEAM64_RE.test(val)) return undefined;
      steam = val;
    } else {
      return undefined;
    }
  }
  return eos ?? steam;
}

export function isSquadListComplete(answer: string): boolean {
  return SQUAD_COMPLETE_RE.test(answer);
}

/**
 * Parses Squad and Squad 44 `ListPlayers` answers. Requires both `----- Active Players -----` and
 * `----- Recently Disconnected Players [Max of N] -----`; omits disconnected players.
 */
export function parseSquadPlayers(answer: string): ParseSquadPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines[0] !== ACTIVE_HEADER) return { ok: false, code: "ambiguous" };

  const discIdx = lines.findIndex((line, i) => i > 0 && DISCONNECTED_HEADER_RE.test(line));
  if (discIdx < 1) return { ok: false, code: "ambiguous" };

  const activeRows = lines.slice(1, discIdx).filter((line) => line !== "");
  if (activeRows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };

  const seenIds = new Set<string>();
  const players: SquadPlayer[] = [];

  for (const row of activeRows) {
    let onlineId: string | undefined;
    let rawName: string | undefined;

    const sm = SQUAD_ROW_RE.exec(row);
    if (sm !== null) {
      onlineId = parseOnlineIds(sm[2] ?? "");
      rawName = sm[3] ?? "";
    } else {
      const s44 = SQUAD44_ROW_RE.exec(row);
      if (s44 !== null) {
        onlineId = s44[2];
        rawName = s44[3] ?? "";
      }
    }

    if (
      onlineId === undefined ||
      rawName === undefined ||
      seenIds.has(onlineId) ||
      suspiciousRowName(rawName) ||
      FORGED_FIELD_RE.test(rawName)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenIds.add(onlineId);
    players.push({ playerId: onlineId, name: cleanText(rawName), rawName });
  }

  return { ok: true, players };
}

export function createSquadDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createSquadDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(SQUAD_DIALECT.handlers, handler);

  return {
    id: "squad",
    protocol: SQUAD_DIALECT.protocol,
    handlers: SQUAD_DIALECT.handlers,
    unsupported: SQUAD_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("squad", SQUAD_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as SquadHandlerId;

      const listStep = (check?: (res: import("../receipt").RconResult) => RconCheck): RconStep => ({
        command: "ListPlayers",
        multiPacket: true,
        complete: isSquadListComplete,
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, listStep(), parseSquadPlayers, redact, options);
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        listStep((res): RconCheck => {
          const r = resolveRosterEntry(res, parseSquadPlayers, playerId, playerName, redact, false);
          if (!r.ok) {
            stopCode = r.check.code;
            return r.check;
          }
          return { stop: false };
        }),
        {
          command:
            handlerId === "players.kick"
              ? `AdminKick "${playerId}" Kicked`
              : `AdminBan "${playerId}" 0 Banned`,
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
      const firstLine = splitLines(act.answer)?.[0] ?? "";
      const prefix = handlerId === "players.kick" ? "Kicked player " : "Banned player ";
      if (firstLine.startsWith(prefix)) {
        return { ok: true, receipt: "answered", answerLength: lengthOf(act.answer) };
      }
      if (/^(?:Failed to find|No player found)/i.test(firstLine)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(act.answer),
          code: "player-gone",
          error: refusalMessage("player-gone", "roster"),
        };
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
