/**
 * id Software & LinuxGSM engine RCON dialects (T9121, #634):
 * - `quake3` (`q3server`): id Software Quake III Arena 1.32c
 * - `rtcw` (`rtcwserver`): iortcw 1.51c (`iowolfded.x86_64`)
 * - `enemy-territory` (`wetserver` = id Software ET 2.60b, `etlserver` = ET: Legacy v2.86.2)
 * - `quake2` (`q2server`): id Software Quake 2 3.20
 * - `quakeworld` (`qwserver`): MVDSV 1.11
 *
 * Every parser validates and drops client IP addresses before anything leaves the parser.
 */
import type { RconControlReply } from "../../game-controls/dispatch";
import type { ControlParam } from "../../game-controls/handlers";
import type { RconCheck, RconStep } from "../adapter";
import type { RconResult } from "../receipt";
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
  UNRECOGNIZED_REPLY_ERROR,
} from "./common";

const SLOT_ID = { type: "integer", min: 0, max: 1023 } as const;
const QW_ID = { type: "integer", min: 0, max: 2_147_483_647 } as const;
const SLOT_PARAMS = {
  playerId: SLOT_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;
const QW_PARAMS = {
  playerId: QW_ID,
  playerName: PLAYER_NAME_PARAM,
} as const satisfies Readonly<Record<string, ControlParam>>;

const slotDialect = (scripts: readonly string[]): RconDialectSpec => ({
  protocol: "quake",
  transport: "udp",
  docker: false,
  nativeServerScripts: scripts,
  playerId: SLOT_ID,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: SLOT_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
});

export const QUAKE3_DIALECT = /* @__PURE__ */ slotDialect(["q3server"]);
export const RTCW_DIALECT = /* @__PURE__ */ slotDialect(["rtcwserver"]);
export const QUAKE2_DIALECT = /* @__PURE__ */ slotDialect(["q2server"]);
export const ENEMY_TERRITORY_DIALECT = {
  protocol: "quake",
  transport: "udp",
  docker: false,
  nativeServerScripts: ["etlserver", "wetserver"],
  playerId: SLOT_ID,
  handlers: { "players.list": { permission: "monitor", params: {} } },
  unsupported: [
    "announce",
    "players.kick",
    "players.ban",
    "players.ban-permanent",
    "bans.list",
    "bans.remove",
  ],
} as const satisfies RconDialectSpec;
export const QUAKEWORLD_DIALECT = {
  protocol: "quakeworld",
  transport: "udp",
  docker: false,
  nativeServerScripts: ["qwserver"],
  playerId: QW_ID,
  handlers: {
    "players.list": { permission: "monitor", params: {} },
    "players.kick": { permission: "admin", params: QW_PARAMS },
  },
  unsupported: ["announce", "players.ban", "players.ban-permanent", "bans.list", "bans.remove"],
} as const satisfies RconDialectSpec;

export type IdGameState = "active" | "connected" | "zombie" | "demo";

export interface IdGamePlayer {
  readonly playerId: number;
  readonly name: string;
  readonly rawName: string;
  readonly state: IdGameState;
  readonly spectator?: boolean;
}

export type ParseIdPlayersResult =
  | { readonly ok: true; readonly players: readonly IdGamePlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

// Quake III 1.32c & Wolfenstein: Enemy Territory 2.60b (`SV_Status_f`)
const Q3_MAP_RE = /^map: [^\r\n]+$/;
const Q3_HEADER = "num score ping name            lastmsg address               qport rate";
const Q3_SEP = "--- ----- ---- --------------- ------- --------------------- ----- -----";
const Q3_ROW_RE =
  /^ *(\d+) +(-?\d+) +(CNCT|ZMBI|-?\d+) ([^\r\n]*?) +(-?\d+) +(\S+) +(-?\d+) +(-?\d+)$/;

// iortcw 1.51c (`MP/code/server/sv_ccmds.c` `SV_Status_f`)
const IORTCW_HEADER_RE = /^cl score ping name {12}address {33}rate ?$/;
const IORTCW_SEP = "-- ----- ---- --------------- --------------------------------------- -----";
const IORTCW_ROW_RE = /^ *(\d+) +(-?\d+) +(CON|ZMB|-?\d+) ([^\r\n]*?) +\^7(\S+) +(-?\d+)$/;

// ET: Legacy v2.86.2 (`src/server/sv_ccmds.c` `SV_Status_f`)
const ETL_CPU_RE = /^cpu server utilization: -?\d+ %$/;
const ETL_AVG_RE = /^avg response time {5}: -?\d+ ms$/;
const ETL_SVTIME_RE = /^server time {11}: -?\d+$/;
const ETL_INTIME_RE = /^internal time {9}: -?\d+$/;
const ETL_MAP_RE = /^map {19}: [^\r\n]+$/;
const ETL_HEADER =
  "num score ping name                                lastmsg address               qport rate  lastConnectTime";
const ETL_SEP =
  "--- ----- ---- ----------------------------------- ------- --------------------- ----- ----- ---------------";
const ETL_ROW_RE =
  /^ *(\d+) +(-?\d+) +(DEMO|CNCT|ZMBI|-?\d+) ([^\r\n]*?) +(-?\d+) +(\S+) +(-?\d+) +(-?\d+) +(-?\d+)$/;

// Quake 2 3.20 (`server/sv_ccmds.c` `SV_Status_f`)
const Q2_MAP_RE = /^map {14}: [^\r\n]+$/;
const Q2_HEADER_RE = /^num score ping name {12}lastmsg address {15}qport ?$/;
const Q2_SEP = "--- ----- ---- --------------- ------- --------------------- ------";
const Q2_ROW_RE = /^ *(\d+) +(-?\d+) +(CNCT|ZMBI|-?\d+) ([^\r\n]*?) +(-?\d+) +(\S+) +(-?\d+)$/;

// MVDSV 1.11 (`src/sv_ccmds.c` `SV_Status_f`, `RD_PACKET` RCON branch)
const MVDSV_NET_RE = /^net address {17}: [^\r\n]+$/;
const MVDSV_CPU_ALL_RE = /^cpu utilization \(overall\) {3}: *-?\d+%$/;
const MVDSV_CPU_REC_RE = /^cpu utilization \(recording\) : *-?\d+%$/;
const MVDSV_AVG_RE = /^avg response time {11}: *-?\d+ ms$/;
const MVDSV_PAK_RE = /^packets\/frame {15}: *-?\d+(?:\.\d+)? \(\d+\)$/;
const MVDSV_H1 = "name               ping frags   id";
const MVDSV_H2 = "  address";
const MVDSV_H3 = "  real ip";
const MVDSV_SEP = "------------------ ---- ----- ------";
/**
 * MVDSV formats the userid with `Q_yelltext` (`'0'..'9'` -> bytes `0x12..0x1B`).
 * Format string: `%-18s %4i %5i %6s %s\n`.
 */
const MVDSV_ROW1_RE = /^([^\r\n]*?) +(-?\d+) +(-?\d+) +(\S{1,10}) ( \(s\))?$/;
const MVDSV_ADDR_LINE_RE = /^([A-Za-z0-9._:[\]-]+) *$/;
const MVDSV_IPV4_LINE_RE = /^\d{1,3}(?:\.\d{1,3}){3} *$/;

/** Bare IPv6 address as iortcw's `NET_AdrToString` prints it (without brackets). */
const BARE_IPV6_RE =
  /^(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?:(?<=:)\d{1,3}(?:\.\d{1,3}){3})?(?:%[A-Za-z0-9._-]+)?$/;

/** Every id / MVDSV `SV_Status_f` terminates with an empty line (`\n\n`); missing it means truncated UDP. */
const TRAILING_BLANK_LINE_RE = /\r?\n\r?\n$/;

function stateFromPing(ping: string): IdGameState {
  if (ping === "ZMBI" || ping === "ZMB") return "zombie";
  if (ping === "CNCT" || ping === "CON") return "connected";
  if (ping === "DEMO") return "demo";
  return "active";
}

function decodeYellowDigits(raw: string): number | undefined {
  let digits = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 18 || code > 27) return undefined;
    digits += String.fromCharCode(code - 18 + 48);
  }
  const n = Number(digits);
  return Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647 ? n : undefined;
}

function isMvdsvPlayerRow(line: string): boolean {
  const m = MVDSV_ROW1_RE.exec(line);
  return m !== null && decodeYellowDigits(m[4] ?? "") !== undefined;
}

function parseTableRows(
  rows: readonly string[],
  rowRe: RegExp,
  nameGroup: number,
  addrGroup: number,
  withColorReset: boolean,
): ParseIdPlayersResult {
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
  const seen = new Set<number>();
  const players: IdGamePlayer[] = [];
  for (const row of rows) {
    const match = rowRe.exec(row);
    if (match === null) return { ok: false, code: "ambiguous" };
    const playerId = Number(match[1]);
    const state = stateFromPing(match[3] ?? "");
    const rawName = match[nameGroup] ?? "";
    const addr = match[addrGroup] ?? "";
    if (
      !ADDRESS_RE.test(addr) ||
      !Number.isSafeInteger(playerId) ||
      playerId < 0 ||
      playerId > 1023 ||
      seen.has(playerId)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    let name = rawName.trimEnd();
    if (withColorReset) {
      if (!name.endsWith("^7")) return { ok: false, code: "ambiguous" };
      name = name.slice(0, -2);
    }
    if (suspiciousRowName(name)) return { ok: false, code: "ambiguous" };
    seen.add(playerId);
    players.push({ playerId, name: cleanText(name), rawName: name, state });
  }
  return { ok: true, players };
}

export function parseQ3FamilyStatus(answer: string, withColorReset: boolean): ParseIdPlayersResult {
  if (!TRAILING_BLANK_LINE_RE.test(answer)) return { ok: false, code: "ambiguous" };
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 3 ||
    !Q3_MAP_RE.test(lines[0] ?? "") ||
    lines[1] !== Q3_HEADER ||
    lines[2] !== Q3_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  return parseTableRows(lines.slice(3), Q3_ROW_RE, 4, 6, withColorReset);
}

/** Parses iortcw 1.51c (`rtcwserver`) `SV_Status_f` output. */
export function parseIortcwStatus(answer: string): ParseIdPlayersResult {
  if (!TRAILING_BLANK_LINE_RE.test(answer)) return { ok: false, code: "ambiguous" };
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 3 ||
    !Q3_MAP_RE.test(lines[0] ?? "") ||
    !IORTCW_HEADER_RE.test(lines[1] ?? "") ||
    lines[2] !== IORTCW_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(3);
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
  const seen = new Set<number>();
  const players: IdGamePlayer[] = [];
  for (const row of rows) {
    const match = IORTCW_ROW_RE.exec(row);
    if (match === null) return { ok: false, code: "ambiguous" };
    const playerId = Number(match[1]);
    const state = stateFromPing(match[3] ?? "");
    const rawName = (match[4] ?? "").trimEnd();
    const addr = match[5] ?? "";
    if (
      (!ADDRESS_RE.test(addr) && !BARE_IPV6_RE.test(addr)) ||
      !Number.isSafeInteger(playerId) ||
      playerId < 0 ||
      playerId > 1023 ||
      seen.has(playerId) ||
      suspiciousRowName(rawName)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(playerId);
    players.push({ playerId, name: cleanText(rawName), rawName, state });
  }
  return { ok: true, players };
}

/** Parses ET: Legacy v2.86.2 (`etlserver`) `SV_Status_f` output. */
export function parseEtLegacyStatus(answer: string): ParseIdPlayersResult {
  if (!TRAILING_BLANK_LINE_RE.test(answer)) return { ok: false, code: "ambiguous" };
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 8 ||
    !ETL_CPU_RE.test(lines[0] ?? "") ||
    !ETL_AVG_RE.test(lines[1] ?? "") ||
    !ETL_SVTIME_RE.test(lines[2] ?? "") ||
    !ETL_INTIME_RE.test(lines[3] ?? "") ||
    !ETL_MAP_RE.test(lines[4] ?? "") ||
    lines[5] !== "" ||
    lines[6] !== ETL_HEADER ||
    lines[7] !== ETL_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  return parseTableRows(lines.slice(8), ETL_ROW_RE, 4, 6, true);
}

/** Parses both ET: Legacy v2.86.2 (`etlserver`) and id Software ET 2.60b (`wetserver`). */
export function parseEnemyTerritoryStatus(answer: string): ParseIdPlayersResult {
  const lines = splitLines(answer);
  if (lines === undefined || lines.length === 0) return { ok: false, code: "ambiguous" };
  if (lines[0]?.startsWith("cpu server utilization: ")) return parseEtLegacyStatus(answer);
  if (lines[0]?.startsWith("map: ")) return parseQ3FamilyStatus(answer, false);
  return { ok: false, code: "ambiguous" };
}

export function parseQuake2Status(answer: string): ParseIdPlayersResult {
  if (!TRAILING_BLANK_LINE_RE.test(answer)) return { ok: false, code: "ambiguous" };
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 3 ||
    !Q2_MAP_RE.test(lines[0] ?? "") ||
    !Q2_HEADER_RE.test(lines[1] ?? "") ||
    lines[2] !== Q2_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  return parseTableRows(lines.slice(3), Q2_ROW_RE, 4, 6, false);
}

/** Parses MVDSV 1.11 (`qwserver`) `RD_PACKET` `SV_Status_f` output. */
export function parseQuakeWorldStatus(answer: string): ParseIdPlayersResult {
  if (!TRAILING_BLANK_LINE_RE.test(answer)) return { ok: false, code: "ambiguous" };
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 9 ||
    !MVDSV_NET_RE.test(lines[0] ?? "") ||
    !MVDSV_CPU_ALL_RE.test(lines[1] ?? "") ||
    !MVDSV_CPU_REC_RE.test(lines[2] ?? "") ||
    !MVDSV_AVG_RE.test(lines[3] ?? "") ||
    !MVDSV_PAK_RE.test(lines[4] ?? "") ||
    lines[5] !== MVDSV_H1 ||
    lines[6] !== MVDSV_H2 ||
    lines[7] !== MVDSV_H3 ||
    lines[8] !== MVDSV_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(9);
  const seen = new Set<number>();
  const players: IdGamePlayer[] = [];
  let i = 0;

  while (i < rows.length) {
    if (players.length >= MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
    const l1 = rows[i] ?? "";
    const m = MVDSV_ROW1_RE.exec(l1);
    if (m === null) return { ok: false, code: "ambiguous" };
    const rawName = (m[1] ?? "").trimEnd();
    const playerId = decodeYellowDigits(m[4] ?? "");
    const spectator = m[5] === " (s)";
    if (playerId === undefined || seen.has(playerId) || suspiciousRowName(rawName)) {
      return { ok: false, code: "ambiguous" };
    }
    i += 1;

    // Line 2 (required): address (`%-36s\n`), validated and dropped.
    const l2 = rows[i];
    if (l2 === undefined || !MVDSV_ADDR_LINE_RE.test(l2)) return { ok: false, code: "ambiguous" };
    i += 1;

    // Optional Line 3: real ip (`%-36s\n`, IPv4), only if not a player row or state line.
    if (
      i < rows.length &&
      rows[i] !== "CONNECTING" &&
      rows[i] !== "ZOMBIE" &&
      !isMvdsvPlayerRow(rows[i] ?? "") &&
      MVDSV_IPV4_LINE_RE.test(rows[i] ?? "")
    ) {
      i += 1;
    }

    // Optional state line (`CONNECTING` or `ZOMBIE`).
    let state: IdGameState = "active";
    if (i < rows.length && rows[i] === "CONNECTING") {
      state = "connected";
      i += 1;
    } else if (i < rows.length && rows[i] === "ZOMBIE") {
      state = "zombie";
      i += 1;
    }

    seen.add(playerId);
    players.push({ playerId, name: cleanText(rawName), rawName, state, spectator });
  }
  return { ok: true, players };
}

/**
 * Matches Quake III / iortcw `SV_SendServerCommand` console echo of `SV_DropClient(..., "was kicked")`.
 * Dedicated servers also emit `ClientDisconnect: <slot>` (and game events such as a dropped flag)
 * on additional lines inside the same RCON redirect, so any line matching the exact broadcast for
 * the matched player counts and the follow-up `status` read confirms the kick.
 */
function hasExactLine(answer: string, expected: string): boolean {
  return splitLines(answer)?.some((line) => line === expected) ?? false;
}

type IdKickRunner = (args: {
  readonly adapter: RconDialectOptions["adapter"];
  readonly redact: RconDialectOptions["redact"];
  readonly parse: (answer: string) => ParseIdPlayersResult;
  readonly playerId: number;
  readonly playerName: string;
  readonly options: Parameters<RconDialect["run"]>[2];
}) => Promise<RconControlReply>;

function makeRosterCheck(
  parse: (answer: string) => ParseIdPlayersResult,
  playerId: number,
  playerName: string,
  redact: RconDialectOptions["redact"],
  isSlot: boolean,
  onMatch: (entry: IdGamePlayer) => void,
  onStop: (code: string) => void,
): (res: RconResult) => RconCheck {
  return (res) => {
    const r = resolveRosterEntry(res, parse, playerId, playerName, redact, isSlot);
    if (!r.ok) {
      onStop(r.check.code);
      return r.check;
    }
    onMatch(r.entry);
    return { stop: false };
  };
}

function makeQ3FamilyKick(expectedBroadcast: (rawName: string) => string): IdKickRunner {
  return async ({ adapter, redact, parse, playerId, playerName, options }) => {
    let matchedRawName: string | undefined;
    let stopCode: string | undefined;
    const checkRoster = makeRosterCheck(
      parse,
      playerId,
      playerName,
      redact,
      true,
      (entry) => {
        matchedRawName = entry.rawName;
      },
      (code) => {
        stopCode = code;
      },
    );
    const steps: RconStep[] = [
      { command: "status", check: checkRoster },
      {
        command: `clientkick ${playerId}`,
        check: (res): RconCheck => {
          if (res.receipt === "acknowledged") return { stop: false };
          if (res.receipt === "answered" && res.truncated !== true && res.answer !== undefined) {
            const kickLines = splitLines(res.answer);
            if (kickLines?.length === 1 && kickLines[0] === `Client ${playerId} is not active`) {
              stopCode = "player-gone";
              return { stop: true, code: "player-gone" };
            }
            if (hasExactLine(res.answer, expectedBroadcast(matchedRawName ?? ""))) {
              return { stop: false };
            }
          }
          stopCode = "ambiguous";
          return { stop: true, code: "ambiguous" };
        },
      },
      { command: "status" },
    ];
    const results = await adapter.runSession(steps, options);
    if (stopCode !== undefined) {
      const sent = results.length >= 2 && results[1]?.receipt !== "none";
      return {
        ok: false,
        receipt: sent ? (results[1]?.receipt ?? "answered") : "none",
        ...(sent && results[1]?.answer !== undefined
          ? { answerLength: lengthOf(results[1].answer) }
          : {}),
        code: stopCode,
        error:
          sent && stopCode === "ambiguous"
            ? UNRECOGNIZED_REPLY_ERROR
            : refusalMessage(stopCode, "roster"),
      };
    }
    const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
    if (fail !== undefined) return fail;
    const verify = results[2];
    const verifyAnswer =
      verify?.receipt === "answered" && verify.truncated !== true ? verify.answer : undefined;
    const after = verifyAnswer !== undefined ? parse(verifyAnswer) : undefined;
    if (!after?.ok || verifyAnswer === undefined) {
      return {
        ok: false,
        receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
        ...(verify?.answer !== undefined ? { answerLength: lengthOf(verify.answer) } : {}),
        code: "ambiguous",
        error:
          "The kick was sent, but the confirmation roster read was ambiguous; read the roster to confirm.",
      };
    }
    // A kicked player either disappears, stays briefly as ZMBI/ZMB for sv_zombietime seconds,
    // or the slot is reused by a different player.
    const stillThere = after.players.some(
      (p) =>
        p.playerId === playerId &&
        p.state !== "zombie" &&
        formatPlayerName(p.name, redact).name === playerName,
    );
    if (stillThere) {
      return {
        ok: false,
        receipt: "answered",
        answerLength: lengthOf(verifyAnswer),
        code: "failed",
        error: "The player is still on the roster after clientkick.",
      };
    }
    return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
  };
}

async function runSingleStepKick(
  adapter: RconDialectOptions["adapter"],
  redact: RconDialectOptions["redact"],
  parse: (answer: string) => ParseIdPlayersResult,
  playerId: number,
  playerName: string,
  isSlot: boolean,
  options: Parameters<RconDialect["run"]>[2],
  evaluate: (
    lines: string[] | undefined,
    answer: string,
    matched: IdGamePlayer | undefined,
  ) => RconControlReply,
): Promise<RconControlReply> {
  let matched: IdGamePlayer | undefined;
  let stopCode: string | undefined;
  const checkRoster = makeRosterCheck(
    parse,
    playerId,
    playerName,
    redact,
    isSlot,
    (entry) => {
      matched = entry;
    },
    (code) => {
      stopCode = code;
    },
  );
  const steps: RconStep[] = [
    { command: "status", check: checkRoster },
    { command: `kick ${playerId}` },
  ];
  const results = await adapter.runSession(steps, options);
  const fail = actingStepFailure(results, 2, stopCode, "roster");
  if (fail !== undefined) return fail;
  const act = results[1];
  if (act === undefined) {
    return {
      ok: false,
      receipt: "none",
      code: "unreachable",
      error: refusalMessage("unreachable", "roster"),
    };
  }
  const answer = act.answer ?? "";
  if (act.receipt !== "answered" || act.truncated === true) {
    return {
      ok: false,
      receipt: act.receipt,
      ...(act.answer !== undefined ? { answerLength: lengthOf(act.answer) } : {}),
      code: "ambiguous",
      error: UNRECOGNIZED_REPLY_ERROR,
    };
  }
  return evaluate(splitLines(answer), answer, matched);
}

const runQuake2Kick: IdKickRunner = ({ adapter, redact, parse, playerId, playerName, options }) =>
  runSingleStepKick(
    adapter,
    redact,
    parse,
    playerId,
    playerName,
    true,
    options,
    (lines, answer, matched) => {
      const rawName = matched?.rawName ?? "";
      if (lines?.length === 1) {
        const line = lines[0] ?? "";
        if (line === "Bad userid" || /^Client \d+ is not active$/.test(line)) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(answer),
            code: "player-gone",
            error: refusalMessage("player-gone", "roster"),
          };
        }
        // Connecting client (before spawning): only `<name> was kicked`.
        if (line === `${rawName} was kicked`) {
          return { ok: true, receipt: "answered", answerLength: lengthOf(answer) };
        }
      }
      // Playing client: `SV_Kick_f` broadcasts `<name> was kicked` and `ClientDisconnect`
      // broadcasts `<name> disconnected`, both echoed to the dedicated console.
      if (
        lines?.length === 2 &&
        lines[0] === `${rawName} was kicked` &&
        lines[1] === `${rawName} disconnected`
      ) {
        return { ok: true, receipt: "answered", answerLength: lengthOf(answer) };
      }
      return {
        ok: false,
        receipt: "answered",
        answerLength: lengthOf(answer),
        code: "ambiguous",
        error: UNRECOGNIZED_REPLY_ERROR,
      };
    },
  );

const runQuakeWorldKick: IdKickRunner = ({
  adapter,
  redact,
  parse,
  playerId,
  playerName,
  options,
}) =>
  runSingleStepKick(
    adapter,
    redact,
    parse,
    playerId,
    playerName,
    false,
    options,
    (lines, answer, matched) => {
      const rawName = matched?.rawName ?? "";
      if (lines?.length === 1) {
        const line = lines[0] ?? "";
        if (line === `Couldn't find user number ${playerId}`) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(answer),
            code: "player-gone",
            error: refusalMessage("player-gone", "roster"),
          };
        }
        // MVDSV `SV_KickClient` calls `SV_BroadcastPrintf` (`Sys_Printf`, not RCON-redirected)
        // then `SV_DropClient` (`Con_Printf("Client %s removed\n")` or `"Spectator %s removed\n"`).
        const expected =
          matched?.spectator === true
            ? `Spectator ${rawName} removed`
            : `Client ${rawName} removed`;
        if (line === expected) {
          return { ok: true, receipt: "answered", answerLength: lengthOf(answer) };
        }
      }
      return {
        ok: false,
        receipt: "answered",
        answerLength: lengthOf(answer),
        code: "ambiguous",
        error: UNRECOGNIZED_REPLY_ERROR,
      };
    },
  );

function createIdDialect(
  id: string,
  spec: RconDialectSpec,
  parse: (answer: string) => ParseIdPlayersResult,
  runKick: IdKickRunner | undefined,
  { adapter, redact }: RconDialectOptions,
): RconDialect {
  requireRedact(`createIdDialect(${id})`, redact);
  const supports = (handler: string): boolean => Object.hasOwn(spec.handlers, handler);

  return {
    id,
    protocol: spec.protocol,
    handlers: spec.handlers,
    unsupported: spec.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(id, spec, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      if (handler === "players.list" || runKick === undefined) {
        return runRosterList(adapter, { command: "status" }, parse, redact, options);
      }
      return runKick({
        adapter,
        redact,
        parse,
        playerId: checked.args.playerId as number,
        playerName: checked.args.playerName as string,
        options,
      });
    },
  };
}

export const createQuake3Dialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect(
    "quake3",
    QUAKE3_DIALECT,
    (answer) => parseQ3FamilyStatus(answer, true),
    makeQ3FamilyKick((rawName) => `broadcast: print "${rawName}^7 was kicked\\n"`),
    o,
  );
export const createRtcwDialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect(
    "rtcw",
    RTCW_DIALECT,
    parseIortcwStatus,
    makeQ3FamilyKick((rawName) => `broadcast: print "[lof]${rawName}^7 [lon]was kicked\\n"`),
    o,
  );
export const createEnemyTerritoryDialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect(
    "enemy-territory",
    ENEMY_TERRITORY_DIALECT,
    parseEnemyTerritoryStatus,
    undefined,
    o,
  );
export const createQuake2Dialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("quake2", QUAKE2_DIALECT, parseQuake2Status, runQuake2Kick, o);
export const createQuakeWorldDialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("quakeworld", QUAKEWORLD_DIALECT, parseQuakeWorldStatus, runQuakeWorldKick, o);
