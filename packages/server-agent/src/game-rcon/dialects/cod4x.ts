/**
 * CoD4x RCON dialect (T9121, #634): Source RCON over TCP, Docker + LinuxGSM `cod4server`
 * (CoD4x 21.2, `callofduty4x/CoD4x_Server` @ `0223d6f330521abfd88690c46117fa9b7185b439`).
 *
 * Over Source RCON with the RCON password (`power >= 100`), `hl2rcon.c` intercepts `status` and
 * runs `HL2Rcon_StatusCommand`, which prints `players : <h> humans, <b> bots (<max>/<total>)`,
 * `# userid name uniqueid connected ping loss state rate adr`, rows with slot `userid` and Steam3
 * `[U:u:a]` `uniqueid`, and terminates with `#end` (proving multi-packet completeness).
 *
 * `playerId` is the online slot (`0..63`, CoD4x's max clients; keeping it <= 2 digits also ensures
 * `SV_GetPlayerByHandleInternal`'s `strlen < 3` guard never falls through to partial name matching
 * if the slot empties between `status` and the acting command). Online `kick`, `tempban`, and
 * `permban` take the online slot (passing a Steam3 ID runs an offline ban without kicking the
 * player) and verify the printed player id in the reply under both `sv_usesteam64id=1` (64-bit
 * decimal converted losslessly via `sapi.c`'s bit layout) and `sv_usesteam64id=0` (`[U:u:a]`).
 * `bans.remove` accepts only the full `[U:<1|32-39>:<accountid>]` form, never a short slot number.
 * `sv_legacymode` fails closed as `ambiguous`.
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
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";

/** Full Steam3 individual ID accepted by CoD4x `SV_SApiStringToID` + `SV_SApiSteamIDIndividual`. */
export const COD4X_BAN_ID_PATTERN = "^\\[U:(?:1|3[2-9]):(?:0|[1-9][0-9]{0,9})\\]$";
export const COD4X_BAN_SECONDS_MIN = 60;
export const COD4X_BAN_SECONDS_MAX = 2_592_000;

const SLOT_ID = { type: "integer", min: 0, max: 63 } as const;
const COD4X_BAN_ID_PARAM = {
  type: "string",
  pattern: COD4X_BAN_ID_PATTERN,
  maxLength: 20,
} as const;
const PLAYER_PARAMS = {
  playerId: SLOT_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

export const COD4X_DIALECT = {
  protocol: "source",
  transport: "tcp",
  docker: true,
  nativeServerScripts: ["cod4server"],
  playerId: SLOT_ID,
  banId: COD4X_BAN_ID_PARAM,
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
    "bans.remove": { permission: "admin", params: { identityId: COD4X_BAN_ID_PARAM } },
  },
  unsupported: ["announce", "bans.list"],
} as const satisfies RconDialectSpec;

export type Cod4xHandlerId = keyof typeof COD4X_DIALECT.handlers;

export interface Cod4xPlayer {
  readonly playerId: number;
  readonly uniqueId: string;
  readonly state: "active" | "primed" | "connected" | "zombie";
  readonly name: string;
  readonly rawName: string;
}

export type ParseCod4xPlayersResult =
  | { readonly ok: true; readonly players: readonly Cod4xPlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const STEAM3_INDIVIDUAL_RE = /^\[U:(1|3[2-9]):(0|[1-9][0-9]{0,9})\]$/;
const UNIQUE_ID_RE = /^(?:\[U:(?:1|3[2-9]):(?:0|[1-9][0-9]{0,9})\]|\[I:0:0\])$/;
const UINT32_MAX = 4_294_967_295;

const HL2_HEADER = "# userid name uniqueid connected ping loss state rate adr";
const HL2_PLAYERS_RE = /^players : (\d+) humans, (\d+) bots \((\d+)\/(\d+)\)$/;
const HL2_PREAMBLE_RE = /^(?:hostname|version |udp\/ip {2}|os {6}|type {4}|map {5}): [^\r\n]*$/;
const HL2_ROW_RE =
  /^# (\d+) "([^\r\n"]*)" (\[[A-Za-z]:\d+:\d+\]) (\d{2,}:\d{2}(?::\d{2})?) (-?\d+) (\d+) (active|primed|connected|zombie) (-?\d+) (\S+)$/;
const HL2_COMPLETE_RE = /(?:^|\n)#end\r?\n?$/;

/**
 * Lossless Steam3 `[U:u:a]` -> Steam64 decimal conversion matching CoD4x `src/sapi.c`
 * (`accounttype = 1`, `instance = 1`, `universe in {1, 32..39}`, `accountid` uint32).
 * Returns `undefined` if not a valid individual Steam3 ID.
 */
export function cod4xSteam3To64(uniqueId: string): string | undefined {
  const m = STEAM3_INDIVIDUAL_RE.exec(uniqueId);
  if (m === null) return undefined;
  const universe = Number(m[1]);
  const accountId = Number(m[2]);
  if (!Number.isSafeInteger(accountId) || accountId < 0 || accountId > UINT32_MAX) {
    return undefined;
  }
  const steam64 = (BigInt(universe) << 56n) | (1n << 52n) | (1n << 32n) | BigInt(accountId);
  return steam64.toString();
}

export function isCod4xStatusComplete(answer: string): boolean {
  return HL2_COMPLETE_RE.test(answer);
}

/** Parses `HL2Rcon_StatusCommand` output (`hl2rcon.c`), requiring `#end` and dropping `adr`. */
export function parseCod4xStatus(answer: string): ParseCod4xPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.at(-1) !== "#end") return { ok: false, code: "ambiguous" };
  const headerIdx = lines.indexOf(HL2_HEADER);
  if (headerIdx < 2) return { ok: false, code: "ambiguous" };

  const preamble = lines.slice(0, headerIdx);
  let expectedNonZombie: number | undefined;
  let sawMap = false;
  for (const line of preamble) {
    if (line === "") continue;
    const pm = HL2_PLAYERS_RE.exec(line);
    if (pm !== null) {
      if (expectedNonZombie !== undefined) return { ok: false, code: "ambiguous" };
      const humans = Number(pm[1]);
      const bots = Number(pm[2]);
      const total = Number(pm[4]);
      if (
        !Number.isSafeInteger(humans) ||
        !Number.isSafeInteger(bots) ||
        !Number.isSafeInteger(total) ||
        humans + bots !== total
      ) {
        return { ok: false, code: "ambiguous" };
      }
      expectedNonZombie = total;
      continue;
    }
    if (!HL2_PREAMBLE_RE.test(line)) return { ok: false, code: "ambiguous" };
    if (line.startsWith("map     : ")) sawMap = true;
  }
  if (!sawMap || expectedNonZombie === undefined) return { ok: false, code: "ambiguous" };

  const rows = lines.slice(headerIdx + 1, -1);
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
  const seenSlots = new Set<number>();
  const players: Cod4xPlayer[] = [];
  let nonZombieCount = 0;

  for (const row of rows) {
    const m = HL2_ROW_RE.exec(row);
    if (m === null) return { ok: false, code: "ambiguous" };
    const slot = Number(m[1]);
    const rawName = m[2] ?? "";
    const uniqueId = m[3] ?? "";
    const state = m[7] as Cod4xPlayer["state"];
    const addr = m[9] ?? "";
    if (
      !ADDRESS_RE.test(addr) ||
      !UNIQUE_ID_RE.test(uniqueId) ||
      !Number.isSafeInteger(slot) ||
      slot < 0 ||
      slot > 63 ||
      seenSlots.has(slot)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    if (uniqueId !== "[I:0:0]" && cod4xSteam3To64(uniqueId) === undefined) {
      return { ok: false, code: "ambiguous" };
    }
    if (suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    seenSlots.add(slot);
    if (state !== "zombie") nonZombieCount += 1;
    players.push({ playerId: slot, uniqueId, state, name: cleanText(rawName), rawName });
  }
  if (nonZombieCount !== expectedNonZombie) return { ok: false, code: "ambiguous" };
  return { ok: true, players };
}

function matchesPrintedId(printed: string, uniqueId: string): boolean {
  if (printed === uniqueId) return true;
  if (uniqueId === "[I:0:0]") return printed === "0";
  const steam64 = cod4xSteam3To64(uniqueId);
  return steam64 !== undefined && printed === steam64;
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
        return runRosterList(
          adapter,
          { command: "status", multiPacket: true, complete: isCod4xStatusComplete },
          parseCod4xStatus,
          redact,
          options,
        );
      }

      if (handlerId === "bans.remove") {
        const identityId = args.identityId as string;
        if (cod4xSteam3To64(identityId) === undefined) {
          return {
            ok: false,
            receipt: "none",
            code: "invalid-args",
            error: "identityId must be a valid CoD4x Steam3 id in [U:u:accountid] form.",
          };
        }
        const [res] = await adapter.runSession([{ command: `unban ${identityId}` }], options);
        const fail = actingStepFailure(res ? [res] : [], 1, undefined, "ban list");
        if (fail !== undefined) return fail;
        return res?.receipt === "acknowledged"
          ? {
              ok: true,
              receipt: "acknowledged",
              note: "The game took the unban command without saying what it did.",
            }
          : {
              ok: false,
              receipt: "answered",
              answerLength: lengthOf(res?.answer ?? ""),
              code: "ambiguous",
              error: UNRECOGNIZED_REPLY_ERROR,
            };
      }

      const playerId = args.playerId as number;
      const playerName = args.playerName as string;
      let matchedRawName = "";
      let matchedUniqueId = "";
      let stopCode: string | undefined;

      const steps: RconStep[] = [
        {
          command: "status",
          multiPacket: true,
          complete: isCod4xStatusComplete,
          check: (res): RconCheck => {
            const r = resolveRosterEntry(res, parseCod4xStatus, playerId, playerName, redact, true);
            if (!r.ok) {
              stopCode = r.check.code;
              return r.check;
            }
            if (
              (handlerId === "players.ban" || handlerId === "players.ban-permanent") &&
              cod4xSteam3To64(r.entry.uniqueId) === undefined
            ) {
              stopCode = "ambiguous";
              return { stop: true, code: "ambiguous" };
            }
            matchedRawName = r.entry.rawName;
            matchedUniqueId = r.entry.uniqueId;
            return { stop: false };
          },
        },
        {
          get command() {
            if (handlerId === "players.kick") return `kick ${playerId}`;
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
      const lines = splitLines(act.answer);
      const first = lines?.[0] ?? "";
      const second = lines?.[1] ?? "";
      const goneError =
        handlerId === "players.kick"
          ? "Error: This player is not online and can not be kicked"
          : "Error: This player can not be banned, no such player";
      const gone =
        first === goneError ||
        (first === `Player ${playerId} is not on the server` && second === goneError);
      if (gone) {
        return {
          ok: false,
          receipt: "answered",
          answerLength: lengthOf(act.answer),
          code: "player-gone",
          error: refusalMessage("player-gone", "roster"),
        };
      }
      const prefix =
        handlerId === "players.kick"
          ? `Player kicked: ${matchedRawName} ^7id: `
          : handlerId === "players.ban"
            ? `Banrecord added for player: ${matchedRawName} id: `
            : `attempting to add Banrecord for player: ${matchedRawName} id: `;
      const ok =
        first.startsWith(prefix) && matchesPrintedId(first.slice(prefix.length), matchedUniqueId);
      return ok
        ? {
            ok: true,
            receipt: "answered",
            answerLength: lengthOf(act.answer),
            ...(handlerId === "players.ban" || handlerId === "players.ban-permanent"
              ? { identityId: matchedUniqueId }
              : {}),
          }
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
