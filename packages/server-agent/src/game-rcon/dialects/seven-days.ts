/**
 * 7 Days to Die (`sdtdserver`) RCON dialect (T9137, #634; research.md R11, R12): bare-metal
 * `telnet` TCP adapter.
 *
 * Parses `lp` rows anchored around `id=` and `pos=(...)`, requires `Total of N in the game` to
 * equal the parsed rows, ignores interleaved server log lines, and drops all player IP addresses.
 * Kicks by entity id (`kick <entityId> "Kicked"`), proven by a second `lp`. No ban handlers.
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
  requireRedact,
  resolveRosterEntry,
  runRosterList,
  splitLines,
  suspiciousRowName,
} from "./common";

export const SEVEN_DAYS_ENTITY_ID_MAX = 2_147_483_647;
const ENTITY_ID = { type: "integer", min: 1, max: SEVEN_DAYS_ENTITY_ID_MAX } as const;
const PLAYER_PARAMS = {
  playerId: ENTITY_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const SEVEN_DAYS_DIALECT = {
  protocol: "telnet",
  transport: "tcp",
  docker: false,
  nativeServerScripts: ["sdtdserver"],
  playerId: ENTITY_ID,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type SevenDaysHandlerId = keyof typeof SEVEN_DAYS_DIALECT.handlers;

export interface SevenDaysPlayer {
  readonly playerId: number;
  readonly name: string;
  readonly rawName: string;
}

export type ParseSevenDaysPlayersResult =
  | { readonly ok: true; readonly players: readonly SevenDaysPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const LOG_LINE_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d \d+(?:[.,]\d+)? [A-Z]{3} /;
const TOTAL_RE = /^Total of (\d+) in the game\s*$/;
const LP_ROW_RE =
  /^(\d+)\.\s+id=(\d+),\s+([^\r\n]*?),\s+pos=\([^)\r\n]+\),[^\r\n]*,\s+ip=([^,\s]+),\s+ping=(-?\d+)\s*$/;
const BARE_IPV6_RE = /^(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?:\d{1,3}(?:\.\d{1,3}){3})?$/;

/** Parses 7D2D `lp` output, ignoring log lines, verifying `Total of N`, and dropping all IPs. */
export function parseSevenDaysPlayers(answer: string): ParseSevenDaysPlayersResult {
  const rawLines = splitLines(answer);
  if (rawLines === undefined) return { ok: false, code: "ambiguous" };
  const lines = rawLines.filter((line) => line.trim() !== "" && !LOG_LINE_RE.test(line));
  if (lines.length === 0) return { ok: false, code: "ambiguous" };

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

  const rows = lines.slice(0, -1);
  if (rows.length !== expectedTotal) return { ok: false, code: "ambiguous" };

  const seenIds = new Set<number>();
  const players: SevenDaysPlayer[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const m = LP_ROW_RE.exec(rows[i] ?? "");
    if (m === null) return { ok: false, code: "ambiguous" };
    const rowNum = Number(m[1]);
    const entityId = Number(m[2]);
    const rawName = m[3] ?? "";
    const ip = m[4] ?? "";
    if (
      rowNum !== i + 1 ||
      !Number.isSafeInteger(entityId) ||
      entityId < 1 ||
      entityId > SEVEN_DAYS_ENTITY_ID_MAX ||
      seenIds.has(entityId) ||
      (!ADDRESS_RE.test(ip) && !BARE_IPV6_RE.test(ip)) ||
      suspiciousRowName(rawName) ||
      (rows[i] ?? "").indexOf(", pos=(") !== (rows[i] ?? "").lastIndexOf(", pos=(")
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seenIds.add(entityId);
    players.push({ playerId: entityId, name: cleanText(rawName), rawName });
  }
  return { ok: true, players };
}

export function createSevenDaysDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createSevenDaysDialect", redact);
  const supports = (handler: string): boolean =>
    Object.hasOwn(SEVEN_DAYS_DIALECT.handlers, handler);

  return {
    id: "seven-days",
    protocol: SEVEN_DAYS_DIALECT.protocol,
    handlers: SEVEN_DAYS_DIALECT.handlers,
    unsupported: SEVEN_DAYS_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(
        "seven-days",
        SEVEN_DAYS_DIALECT,
        supports,
        handler,
        rawArgs,
      );
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as SevenDaysHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(adapter, { command: "lp" }, parseSevenDaysPlayers, redact, options);
      }

      const playerId = args.playerId as number;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "lp",
          check: (res): RconCheck => {
            const r = resolveRosterEntry(
              res,
              parseSevenDaysPlayers,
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
          },
        },
        { command: `kick ${playerId} "Kicked"` },
        { command: "lp" },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results.slice(0, 2), 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const verify = results[2];
      const verifyAnswer =
        verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
      const after = verifyAnswer !== undefined ? parseSevenDaysPlayers(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The kick command was sent, but the confirmation lp read was ambiguous; read the roster to confirm.",
        };
      }
      if (after.players.some((p) => p.playerId === playerId)) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "failed",
          error: "The player is still in the game after kick.",
        };
      }
      return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
    },
  };
}
