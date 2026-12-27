/**
 * Counter-Strike 2 RCON dialect (T9127, #634; research.md R12): Source RCON over TCP, Docker +
 * LinuxGSM `cs2server`. Supports `players.list` and `players.kick` (`kickid <id>`, proven by a
 * second `status` read); no ban handlers (CS2 removed `banid`/`listid`).
 *
 * Uses `multiPacket: true, complete: isCs2StatusComplete` (`#end`) without `endProbe`, so only one
 * packet is ever in flight per step (CS2 stamps concurrent packet replies with the last packet's
 * id, research.md R12). Drops all IP addresses before returning.
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  ADDRESS_RE,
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
} from "./common";

/** CS2 uses `65535` for `[NoChan]` unconnected slots; active player slots are `0..65534`. */
export const CS2_PLAYER_ID_MAX = 65_534;

const SLOT_ID = { type: "integer", min: 0, max: CS2_PLAYER_ID_MAX } as const;
const PLAYER_PARAMS = {
  playerId: SLOT_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const CS2_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["cs2server"],
  playerId: SLOT_ID,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type Cs2HandlerId = keyof typeof CS2_DIALECT.handlers;

export interface Cs2Player {
  readonly playerId: number;
  readonly name: string;
  readonly rawName: string;
}

export type ParseCs2PlayersResult =
  | { readonly ok: true; readonly players: readonly Cs2Player[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const CS2_COMPLETE_RE = /(?:^|\n)#end\r?\n?$/;
const CS2_PLAYERS_COUNT_RE = /^players\s*:\s*(\d+)\s+humans?,\s*(\d+)\s+bots?\s+\(/;
const CS2_SECTION_RE = /^-+players-+$/;
const CS2_HEADER_RE = /^\s*id\s+time\s+ping\s+loss\s+state\s+rate\s+adr\s+name\s*$/;
const CS2_HUMAN_ROW_RE =
  /^\s*(\d+)\s+(\d+:\d{2}(?::\d{2})?)\s+(-?\d+)\s+(\d+)\s+(active|spawning|connecting|challenging|reconnecting)\s+(\d+)\s+(\S+)\s+'([^\r\n]*)'$/;
const CS2_BOT_ROW_RE =
  /^\s*(\d+)\s+BOT\s+(-?\d+)\s+(\d+)\s+(active|spawning|connecting|challenging|reconnecting)\s+(\d+)(?:\s+(?:loopback|none|bot))?\s+'([^\r\n]*)'$/;
const CS2_NOCHAN_ROW_RE =
  /^\s*65535\s+\[NoChan\]\s+(-?\d+)\s+(\d+)\s+(active|spawning|connecting|challenging|reconnecting)\s+(\d+)(?:\s+(\S+))?\s+'([^\r\n]*)'$/;

export function isCs2StatusComplete(answer: string): boolean {
  return CS2_COMPLETE_RE.test(answer);
}

/** Parses CS2 `status` output (`---------players--------` ... `#end`), dropping all IP addresses. */
export function parseCs2Status(answer: string): ParseCs2PlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.at(-1) !== "#end") return { ok: false, code: "ambiguous" };

  const sectionIdx = lines.findIndex((line) => CS2_SECTION_RE.test(line));
  if (sectionIdx < 1) return { ok: false, code: "ambiguous" };
  const headerIdx = sectionIdx + 1;
  if (!CS2_HEADER_RE.test(lines[headerIdx] ?? "")) return { ok: false, code: "ambiguous" };

  let expectedHumans: number | undefined;
  let expectedBots: number | undefined;
  for (const line of lines.slice(0, sectionIdx)) {
    const pm = CS2_PLAYERS_COUNT_RE.exec(line);
    if (pm === null) continue;
    if (expectedHumans !== undefined) return { ok: false, code: "ambiguous" };
    expectedHumans = Number(pm[1]);
    expectedBots = Number(pm[2]);
  }
  if (
    expectedHumans === undefined ||
    expectedBots === undefined ||
    !Number.isSafeInteger(expectedHumans) ||
    !Number.isSafeInteger(expectedBots) ||
    expectedHumans + expectedBots > MAX_ROSTER_ENTRIES
  ) {
    return { ok: false, code: "ambiguous" };
  }

  const rows = lines.slice(headerIdx + 1, -1);
  if (rows.length > MAX_ROSTER_ENTRIES * 2) return { ok: false, code: "ambiguous" };

  const seenSlots = new Set<number>();
  const players: Cs2Player[] = [];
  let humanCount = 0;
  let botCount = 0;

  for (const row of rows) {
    const nc = CS2_NOCHAN_ROW_RE.exec(row);
    if (nc !== null) {
      const adr = nc[5];
      if (adr !== undefined && !ADDRESS_RE.test(adr)) return { ok: false, code: "ambiguous" };
      continue;
    }
    const hm = CS2_HUMAN_ROW_RE.exec(row);
    if (hm !== null) {
      const slot = Number(hm[1]);
      const adr = hm[7] ?? "";
      const rawName = hm[8] ?? "";
      if (
        !Number.isSafeInteger(slot) ||
        slot < 0 ||
        slot > CS2_PLAYER_ID_MAX ||
        seenSlots.has(slot) ||
        !ADDRESS_RE.test(adr) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenSlots.add(slot);
      humanCount += 1;
      players.push({ playerId: slot, name: cleanText(rawName), rawName });
      continue;
    }
    const bm = CS2_BOT_ROW_RE.exec(row);
    if (bm !== null) {
      const slot = Number(bm[1]);
      const rawName = bm[6] ?? "";
      if (
        !Number.isSafeInteger(slot) ||
        slot < 0 ||
        slot > CS2_PLAYER_ID_MAX ||
        seenSlots.has(slot) ||
        suspiciousRowName(rawName)
      ) {
        return { ok: false, code: "ambiguous" };
      }
      seenSlots.add(slot);
      botCount += 1;
      continue;
    }
    return { ok: false, code: "ambiguous" };
  }

  if (humanCount !== expectedHumans || botCount !== expectedBots) {
    return { ok: false, code: "ambiguous" };
  }
  return { ok: true, players };
}

export function createCs2Dialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createCs2Dialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(CS2_DIALECT.handlers, handler);

  return {
    id: "cs2",
    protocol: CS2_DIALECT.protocol,
    handlers: CS2_DIALECT.handlers,
    unsupported: CS2_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("cs2", CS2_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as Cs2HandlerId;

      const statusStep = (
        check?: (res: import("../receipt").RconResult) => RconCheck,
      ): RconStep => ({
        command: "status",
        multiPacket: true,
        complete: isCs2StatusComplete,
        ...(check !== undefined ? { check } : {}),
      });

      if (handlerId === "players.list") {
        return runRosterList(adapter, statusStep(), parseCs2Status, redact, options);
      }

      const playerId = args.playerId as number;
      const playerName = args.playerName as string;
      let stopCode: string | undefined;
      let actStopCode: string | undefined;

      const steps: RconStep[] = [
        statusStep((res): RconCheck => {
          const r = resolveRosterEntry(res, parseCs2Status, playerId, playerName, redact, true);
          if (!r.ok) {
            stopCode = r.check.code;
            return r.check;
          }
          return { stop: false };
        }),
        {
          command: `kickid ${playerId}`,
          check: (res): RconCheck => {
            if (res.answer?.includes(`userid "${playerId}" not found`)) {
              actStopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            return { stop: false };
          },
        },
        statusStep(),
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
      const after = verifyAnswer !== undefined ? parseCs2Status(verifyAnswer) : undefined;
      if (!after?.ok || verifyAnswer === undefined) {
        return {
          ok: false,
          receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
          ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
          code: "ambiguous",
          error:
            "The kickid command was sent, but the confirmation status read was ambiguous; read the roster to confirm.",
        };
      }
      const slotAfter = after.players.find((p) => p.playerId === playerId);
      if (slotAfter !== undefined) {
        if (formatPlayerName(slotAfter.name, redact).name === playerName) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "failed",
            error: "The player is still on the roster after kickid.",
          };
        }
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(verifyAnswer),
          code: "ambiguous",
          error:
            "The kickid command was sent, but that slot is still occupied under a different name; read the roster to confirm.",
        };
      }
      return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
    },
  };
}
