// id Software RCON dialects (T9121, #634): quake3, rtcw, enemy-territory, quake2, quakeworld.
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
const NO_BANS = [
  "announce",
  "players.ban",
  "players.ban-permanent",
  "bans.list",
  "bans.remove",
] as const;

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
  unsupported: [...NO_BANS],
});

export const QUAKE3_DIALECT = slotDialect(["q3server"]);
export const RTCW_DIALECT = slotDialect(["rtcwserver"]);
export const QUAKE2_DIALECT = slotDialect(["q2server"]);
export const ENEMY_TERRITORY_DIALECT = {
  protocol: "quake",
  transport: "udp",
  docker: false,
  nativeServerScripts: ["etlserver", "wetserver"],
  playerId: SLOT_ID,
  handlers: { "players.list": { permission: "monitor", params: {} } },
  unsupported: ["announce", "players.kick", ...NO_BANS.slice(1)],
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
  unsupported: [...NO_BANS],
} as const satisfies RconDialectSpec;

export interface IdGamePlayer {
  readonly playerId: number;
  readonly name: string;
}

export type ParseIdPlayersResult =
  | { readonly ok: true; readonly players: readonly IdGamePlayer[] }
  | { readonly ok: false; readonly code: "ambiguous" };

const Q3_MAP_RE = /^map: [^\r\n]+$/;
const Q3_HEADER = "num score ping name            lastmsg address               qport rate";
const Q3_SEP = "--- ----- ---- --------------- ------- --------------------- ----- -----";
const Q3_ROW_RE =
  /^ *(\d+) +(-?\d+) +(?:CNCT|ZMBI|-?\d+) +([^\r\n]+?) +(-?\d+) +(\S+) +(-?\d+) +(-?\d+)$/;

const Q2_MAP_RE = /^map {14}: [^\r\n]+$/;
const Q2_HEADER_RE = /^num score ping name {12}lastmsg address {15}qport ?$/;
const Q2_SEP = "--- ----- ---- --------------- ------- --------------------- ------";
const Q2_ROW_RE = /^ *(\d+) +(-?\d+) +(?:CNCT|ZMBI|-?\d+) +([^\r\n]+?) +(-?\d+) +(\S+) +(-?\d+)$/;

const QW_NET_RE = /^net address {6}: [^\r\n]+$/;
const QW_CPU_RE = /^cpu utilization {2}: *\d+%$/;
const QW_AVG_RE = /^avg response time: *\d+ ms$/;
const QW_PAK_RE = /^packets\/frame {4}: *\d+(?:\.\d+)? \(\d+\)$/;
const QW_H1 = "name               userid frags";
const QW_H2 = "  address          rate ping drop";
const QW_SEP = "  ---------------- ---- ---- -----";
const QW_LINE1_TAIL_RE = /^ *(\d+) +(-?\d+)(?: \(s\))?$/;
const QW_LINE2_RE = /^ {2}(\S+) +(?:CONNECTING|ZOMBIE|-?\d+ +-?\d+ +-?\d+(?:\.\d+)?)$/;

function parseTableRows(
  rows: readonly string[],
  rowRe: RegExp,
  withColorReset: boolean,
): ParseIdPlayersResult {
  if (rows.length > MAX_ROSTER_ENTRIES) return { ok: false, code: "ambiguous" };
  const seen = new Set<number>();
  const players: IdGamePlayer[] = [];
  for (const row of rows) {
    const match = rowRe.exec(row);
    if (match === null) return { ok: false, code: "ambiguous" };
    const playerId = Number(match[1]);
    const rawName = match[3] ?? "";
    const addr = match[5] ?? "";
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
    if (suspiciousRowName(name, withColorReset)) return { ok: false, code: "ambiguous" };
    seen.add(playerId);
    players.push({ playerId, name: cleanText(name) });
  }
  return { ok: true, players };
}

export function parseQ3FamilyStatus(answer: string, withColorReset: boolean): ParseIdPlayersResult {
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
  return parseTableRows(lines.slice(3), Q3_ROW_RE, withColorReset);
}

export function parseQuake2Status(answer: string): ParseIdPlayersResult {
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
  return parseTableRows(lines.slice(3), Q2_ROW_RE, false);
}

export function parseQuakeWorldStatus(answer: string): ParseIdPlayersResult {
  const lines = splitLines(answer);
  if (
    lines === undefined ||
    lines.length < 7 ||
    !QW_NET_RE.test(lines[0] ?? "") ||
    !QW_CPU_RE.test(lines[1] ?? "") ||
    !QW_AVG_RE.test(lines[2] ?? "") ||
    !QW_PAK_RE.test(lines[3] ?? "") ||
    lines[4] !== QW_H1 ||
    lines[5] !== QW_H2 ||
    lines[6] !== QW_SEP
  ) {
    return { ok: false, code: "ambiguous" };
  }
  const rows = lines.slice(7);
  if (rows.length % 2 !== 0 || rows.length / 2 > MAX_ROSTER_ENTRIES) {
    return { ok: false, code: "ambiguous" };
  }
  const seen = new Set<number>();
  const players: IdGamePlayer[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const l1 = rows[i] ?? "";
    const l2 = rows[i + 1] ?? "";
    if (l1.length < 18 || l1.slice(16, 18) !== "  ") return { ok: false, code: "ambiguous" };
    const t = QW_LINE1_TAIL_RE.exec(l1.slice(18));
    const a = QW_LINE2_RE.exec(l2);
    const playerId = Number(t?.[1]);
    if (
      t === null ||
      a === null ||
      !ADDRESS_RE.test(a[1] ?? "") ||
      !Number.isSafeInteger(playerId) ||
      playerId < 0 ||
      playerId > 2_147_483_647 ||
      seen.has(playerId)
    ) {
      return { ok: false, code: "ambiguous" };
    }
    const name = l1.slice(0, 16).trimEnd();
    if (suspiciousRowName(name, false) || name.startsWith("  ")) {
      return { ok: false, code: "ambiguous" };
    }
    seen.add(playerId);
    players.push({ playerId, name: cleanText(name) });
  }
  return { ok: true, players };
}

type IdVariant = "quake3" | "rtcw" | "enemy-territory" | "quake2" | "quakeworld";
const VARIANT_SPEC: Readonly<Record<IdVariant, RconDialectSpec>> = {
  quake3: QUAKE3_DIALECT,
  rtcw: RTCW_DIALECT,
  "enemy-territory": ENEMY_TERRITORY_DIALECT,
  quake2: QUAKE2_DIALECT,
  quakeworld: QUAKEWORLD_DIALECT,
};

function parseFor(v: IdVariant, answer: string): ParseIdPlayersResult {
  if (v === "quake3") return parseQ3FamilyStatus(answer, true);
  if (v === "rtcw" || v === "enemy-territory") return parseQ3FamilyStatus(answer, false);
  return v === "quake2" ? parseQuake2Status(answer) : parseQuakeWorldStatus(answer);
}

function createIdDialect(variant: IdVariant, { adapter, redact }: RconDialectOptions): RconDialect {
  requireRedact(`createIdDialect(${variant})`, redact);
  const spec = VARIANT_SPEC[variant];
  const supports = (handler: string): boolean => Object.hasOwn(spec.handlers, handler);
  const parse = (answer: string) => parseFor(variant, answer);

  return {
    id: variant,
    protocol: spec.protocol,
    handlers: spec.handlers,
    unsupported: spec.unsupported,
    supports,

    async run(handler, rawArgs, options): Promise<RconControlReply> {
      const checked = checkHandlerArgs(variant, spec, supports, handler, rawArgs);
      if (!checked.ok) return checked.reply;
      if (handler === "players.list") {
        return runRosterList(adapter, { command: "status" }, parse, redact, options);
      }

      const playerId = checked.args.playerId as number;
      const playerName = checked.args.playerName as string;
      let matchedName: string | undefined;
      let stopCode: string | undefined;
      const checkRoster = (res: RconResult): RconCheck => {
        const r = resolveRosterEntry(
          res,
          parse,
          playerId,
          playerName,
          redact,
          variant !== "quakeworld",
        );
        if (!r.ok) {
          stopCode = r.check.code;
          return r.check;
        }
        matchedName = r.entry.name;
        return { stop: false };
      };

      if (variant === "quake3" || variant === "rtcw") {
        const steps: RconStep[] = [
          { command: "status", check: checkRoster },
          {
            command: `clientkick ${playerId}`,
            check: (res): RconCheck => {
              if (res.receipt === "acknowledged") return { stop: false };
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
            code: stopCode,
            error: sent ? UNRECOGNIZED_REPLY_ERROR : refusalMessage(stopCode, "roster"),
          };
        }
        const fail = actingStepFailure(results.slice(0, 2), 2, undefined, "roster");
        if (fail !== undefined) return fail;
        const verify = results[2];
        const verifyAnswer = verify?.receipt === "answered" ? verify.answer : undefined;
        const after = verifyAnswer !== undefined ? parse(verifyAnswer) : undefined;
        if (!after?.ok || verifyAnswer === undefined) {
          return {
            ok: false,
            receipt: verify?.receipt === "answered" ? "answered" : "acknowledged",
            ...(verifyAnswer !== undefined ? { answerLength: lengthOf(verifyAnswer) } : {}),
            code: "ambiguous",
            error:
              "The kick was sent, but the confirmation roster read was ambiguous; read the roster to confirm.",
          };
        }
        if (
          after.players.some(
            (p) => p.playerId === playerId && formatPlayerName(p.name, redact).name === playerName,
          )
        ) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(verifyAnswer),
            code: "failed",
            error: "The player is still on the roster after clientkick.",
          };
        }
        return { ok: true, receipt: "answered", answerLength: lengthOf(verifyAnswer) };
      }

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
      if (act.receipt !== "answered") {
        return {
          ok: false,
          receipt: act.receipt,
          code: "ambiguous",
          error: UNRECOGNIZED_REPLY_ERROR,
        };
      }
      const lines = splitLines(answer);
      if (lines?.length === 1) {
        const line = lines[0] ?? "";
        if (
          (variant === "quakeworld" && line === `Couldn't find user number ${playerId}`) ||
          (variant === "quake2" &&
            (line === "Bad userid" || /^Client \d+ is not active$/.test(line)))
        ) {
          return {
            ok: false,
            receipt: "answered",
            answerLength: lengthOf(answer),
            code: "player-gone",
            error: refusalMessage("player-gone", "roster"),
          };
        }
        const name = matchedName ?? "";
        if (
          line === `${name} was kicked` ||
          (variant === "quakeworld" &&
            name.length === 16 &&
            line.startsWith(name) &&
            line.endsWith(" was kicked"))
        ) {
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
  };
}

export const createQuake3Dialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("quake3", o);
export const createRtcwDialect = (o: RconDialectOptions): RconDialect => createIdDialect("rtcw", o);
export const createEnemyTerritoryDialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("enemy-territory", o);
export const createQuake2Dialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("quake2", o);
export const createQuakeWorldDialect = (o: RconDialectOptions): RconDialect =>
  createIdDialect("quakeworld", o);
