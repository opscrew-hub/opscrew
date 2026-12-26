// CoD4x RCON dialect (T9121, #634): Source TCP, Docker + cod4server, refuses sv_legacymode.
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import {
  ADDRESS_RE,
  acknowledgedNote,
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

export const COD4X_PLAYER_ID_PATTERN = "^[0-9]{1,20}$";
export const COD4X_BAN_SECONDS_MIN = 60;
export const COD4X_BAN_SECONDS_MAX = 2_592_000;

const COD4X_ID_PARAM = {
  type: "string",
  pattern: COD4X_PLAYER_ID_PATTERN,
  maxLength: 20,
} as const;
const PLAYER_PARAMS = {
  playerId: COD4X_ID_PARAM,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const COD4X_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["cod4server"],
  playerId: COD4X_ID_PARAM,
  banId: COD4X_ID_PARAM,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: PLAYER_PARAMS },
    "players.ban": {
      permission: "admin",
      params: {
        ...PLAYER_PARAMS,
        durationSeconds: {
          type: "integer",
          min: COD4X_BAN_SECONDS_MIN,
          max: COD4X_BAN_SECONDS_MAX,
        },
      },
    },
    "players.ban-permanent": { permission: "admin", params: PLAYER_PARAMS },
    "bans.remove": { permission: "admin", params: { identityId: COD4X_ID_PARAM } },
  },
  unsupported: ["announce", "bans.list"],
} as const satisfies RconDialectSpec;

export type Cod4xHandlerId = keyof typeof COD4X_DIALECT.handlers;

export interface Cod4xPlayer {
  readonly slot: number;
  readonly playerId: string;
  readonly name: string;
}

export type ParseCod4xPlayersResult =
  | { readonly ok: true; readonly players: readonly Cod4xPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const COD4X_HEADER =
  "num score ping playerid            steamid           name                             lastmsg address                                              qport rate";
const COD4X_SEP =
  "--- ----- ---- ------------------- ----------------- -------------------------------- ------- ---------------------------------------------------- ----- -----";
const COD4X_ROW_RE =
  /^ *(\d+) +(-?\d+) +(?:CNCT|ZMBI|PRIM|-?\d+) +([0-9]{1,20}) +([0-9]{1,20}) +([^\r\n]+?) +(-?\d+) +(\S+) +(-?\d+) +(-?\d+)$/;
const PREAMBLE_RE = /^(?:hostname|version |udp\/ip {2}|os {6}|type {4}|map {5}): [^\r\n]*$/;

export function parseCod4xStatus(answer: string): ParseCod4xPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined) return { ok: false, code: "ambiguous" };
  const headerIdx = lines.indexOf(COD4X_HEADER);
  if (headerIdx < 1 || lines[headerIdx + 1] !== COD4X_SEP) return { ok: false, code: "ambiguous" };
  const preamble = lines.slice(0, headerIdx);
  if (
    !preamble.every((l) => l === "" || PREAMBLE_RE.test(l)) ||
    !preamble.some((l) => l.startsWith("map     : "))
  ) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(headerIdx + 2);
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
  const seenSlots = new Set<number>();
  const seenIds = new Set<string>();
  const players: Cod4xPlayer[] = [];
  for (const row of rows) {
    const m = COD4X_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const slot = Number(m[1]);
    const playerId = m[3] ?? "";
    const rawName = (m[5] ?? "").trimEnd();
    const addr = m[7] ?? "";
    if (
      !ADDRESS_RE.test(addr) ||
      !Number.isSafeInteger(slot) ||
      slot < 0 ||
      slot > 1023 ||
      playerId === "0" ||
      seenSlots.has(slot) ||
      seenIds.has(playerId) ||
      !rawName.endsWith("^7")
    ) {
      return { ok: false, code: "ambiguous" };
    }
    const name = rawName.slice(0, -2);
    if (suspiciousRowName(name, true)) return { ok: false, code: "ambiguous" };
    seenSlots.add(slot);
    seenIds.add(playerId);
    players.push({ slot, playerId, name: cleanText(name) });
  }
  return { ok: true, players };
}

export function createCod4xDialect({ adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact("createCod4xDialect", redact);
  const supports = (handler: string): boolean => Object.hasOwn(COD4X_DIALECT.handlers, handler);

  return {
    id: "cod4x",
    protocol: COD4X_DIALECT.protocol,
    handlers: COD4X_DIALECT.handlers,
    unsupported: COD4X_DIALECT.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs("cod4x", COD4X_DIALECT, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      const args = checked.args;
      const handlerId = handler as Cod4xHandlerId;

      if (handlerId === "players.list") {
        return runRosterList(adapter, { command: "status" }, parseCod4xStatus, redact, options);
      }

      if (handlerId === "bans.remove") {
        const [res] = await adapter.runSession(
          [{ command: `unban ${args.identityId as string}` }],
          options,
        );
        const fail = actingStepFailure(res ? [res] : [], 1, undefined, "ban list");
        if (fail !== undefined) return fail;
        return res?.receipt === "acknowledged"
          ? { ok: true, receipt: "acknowledged", note: acknowledgedNote("ban list") }
          : {
              ok: false,
              receipt: "answered",
              answerLength: lengthOf(res?.answer ?? ""),
              code: "ambiguous",
              error: UNRECOGNIZED_REPLY_ERROR,
            };
      }

      const playerId = args.playerId as string;
      const playerName = args.playerName as string;
      let matchedSlot = 0;
      let matchedName = "";
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "status",
          check: (res): RconCheck => {
            const r = resolveRosterEntry(
              res,
              parseCod4xStatus,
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
            matchedName = r.entry.name;
            return { stop: false };
          },
        },
        {
          get command() {
            if (handlerId === "players.kick") return `kick ${matchedSlot}`;
            if (handlerId === "players.ban") {
              const minutes = Math.max(
                1,
                Math.min(43_200, Math.ceil((args.durationSeconds as number) / 60)),
              );
              return `tempban ${playerId} ${minutes}m Banned`;
            }
            return `permban ${playerId} Banned`;
          },
        },
      ];

      const results = await adapter.runSession(steps, options);
      const fail = actingStepFailure(results, 2, stopCode, "roster");
      if (fail !== undefined) return fail;
      const act = results[1];
      if (act === undefined || act.receipt !== "answered" || act.answer === undefined) {
        return {
          ok: false,
          receipt: act?.receipt ?? "none",
          code: "ambiguous",
          error: UNRECOGNIZED_REPLY_ERROR,
        };
      }
      const first = splitLines(act.answer)?.[0] ?? "";
      const gone =
        handlerId === "players.kick"
          ? first === "Error: This player is not online and can not be kicked"
          : first === "Error: This player can not be banned, no such player";
      if (gone) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(act.answer),
          code: "player-gone",
          error: refusalMessage("player-gone", "roster"),
        };
      }
      const ok =
        handlerId === "players.kick"
          ? first === `Player kicked: ${matchedName} ^7id: ${playerId}`
          : handlerId === "players.ban"
            ? first === `Banrecord added for player: ${matchedName} id: ${playerId}` ||
              first === `Banrecord added for id: ${playerId}`
            : first === `attempting to add Banrecord for player: ${matchedName} id: ${playerId}` ||
              first === `Banrecord added for id: ${playerId}`;
      return ok
        ? { ok: true, receipt: "answered", answerLength: lengthOf(act.answer) }
        : {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(act.answer),
            code: "ambiguous",
            error: UNRECOGNIZED_REPLY_ERROR,
          };
    },
  };
}
