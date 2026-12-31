/**
 * The replication readings (057, plan.md design 3. and 6.): fixed `SELECT`s with a mark after each
 * query, psql's answer parsed by fixed formats. A line that doesn't match is refused, never read as
 * healthy; no row for the standby's `application_name` is `notConnected`; `NULL` lags on an idle
 * database read as zero.
 */
import type { CommandResult } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  PRIMARY_QUERIES,
  parsePrimaryReading,
  parseStandbyReading,
  primaryScript,
  READING_MARK,
  readingCommand,
  STANDBY_QUERIES,
  standbyScript,
} from "./readings";

/** psql's tuples-only answer: fields split by a zero byte, a mark after each query's rows. */
function answer(parts: [string, string[][]][]): string {
  return parts
    .flatMap(([mark, rows]) => [...rows.map((r) => r.join("\0")), `${READING_MARK}${mark}`])
    .map((line) => `${line}\n`)
    .join("");
}

function ok(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

const STANDBY = { server: "standby", slot: "opscrew_standby" };

const STREAMING = answer([
  [
    "replication",
    [
      ["pg_basebackup", "backup", "", ""],
      ["standby", "streaming", "0.312", "122880"],
    ],
  ],
  [
    "slots",
    [
      ["opscrew_other", "f", "lost", "", ""],
      ["opscrew_standby", "t", "reserved", "8589934592", "16777216"],
    ],
  ],
  ["size", [["52428800"]]],
  ["wal", [["1073741824", "1764633600.5"]]],
]);

describe("the scripts", () => {
  it("reads the primary with fixed SELECTs, each followed by its mark", () => {
    expect(PRIMARY_QUERIES).toEqual({
      replication:
        "SELECT application_name, state, extract(epoch FROM replay_lag), pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint FROM pg_stat_replication;",
      slots:
        "SELECT slot_name, active, wal_status, safe_wal_size, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint FROM pg_replication_slots WHERE slot_type = 'physical';",
      size: "SELECT pg_database_size('app');",
      wal: "SELECT wal_bytes, extract(epoch FROM stats_reset) FROM pg_stat_wal;",
    });
    expect(primaryScript()).toBe(
      [
        PRIMARY_QUERIES.replication,
        `\\echo ${READING_MARK}replication`,
        PRIMARY_QUERIES.slots,
        `\\echo ${READING_MARK}slots`,
        PRIMARY_QUERIES.size,
        `\\echo ${READING_MARK}size`,
        PRIMARY_QUERIES.wal,
        `\\echo ${READING_MARK}wal`,
        "",
      ].join("\n"),
    );
  });

  it("reads the standby's recovery and last replay", () => {
    expect(STANDBY_QUERIES).toEqual({
      recovery: "SELECT pg_is_in_recovery(), extract(epoch FROM pg_last_xact_replay_timestamp());",
    });
    expect(standbyScript()).toBe(`${STANDBY_QUERIES.recovery}\n\\echo ${READING_MARK}recovery\n`);
  });

  it("runs them read-only in the database's container, bounded", () => {
    expect(readingCommand({ app: "shop", db: "db" })).toBe(
      "cd '/srv/apps/shop' && docker compose exec -T -e 'PGOPTIONS=-c search_path=pg_catalog -c role=none -c statement_timeout=3000 -c lock_timeout=500 -c idle_in_transaction_session_timeout=5000 -c default_transaction_read_only=on' 'db' psql -X -q -At -z -v ON_ERROR_STOP=1 -U app -d app",
    );
    expect(() => readingCommand({ app: "shop", db: "db x" })).toThrow(/database/);
  });
});

describe("parsePrimaryReading", () => {
  it("reads the standby's row, its slot, the size and the WAL written", () => {
    expect(parsePrimaryReading(ok(STREAMING), STANDBY)).toEqual({
      standby: { state: "streaming", replayLagSec: 0.312, lagBytes: 122880 },
      slot: {
        active: true,
        walStatus: "reserved",
        safeWalBytes: 8589934592,
        retainedBytes: 16777216,
      },
      databaseBytes: 52428800,
      walBytes: 1073741824,
      walSince: "2025-12-02T00:00:00.500Z",
    });
  });

  it("reads NULL lags on an idle database as zero", () => {
    const idle = STREAMING.replace(
      "standby\0streaming\x000.312\x00122880",
      "standby\0streaming\0\0",
    );
    expect(parsePrimaryReading(ok(idle), STANDBY).standby).toEqual({
      state: "streaming",
      replayLagSec: 0,
      lagBytes: 0,
    });
  });

  it("prefers the streaming row when the copy's backup row has the same name", () => {
    const both = answer([
      [
        "replication",
        [
          ["standby", "backup", "", ""],
          ["standby", "catchup", "2.5", "4096"],
        ],
      ],
      ["slots", []],
      ["size", [["1"]]],
      ["wal", [["0", ""]]],
    ]);
    expect(parsePrimaryReading(ok(both), STANDBY).standby).toEqual({
      state: "backup",
      replayLagSec: 0,
      lagBytes: 0,
    });
    const streaming = both.replace("catchup", "streaming");
    expect(parsePrimaryReading(ok(streaming), STANDBY).standby.state).toBe("streaming");
  });

  it("says notConnected when no row has the standby's application_name, with the slot kept", () => {
    const down = answer([
      ["replication", [["pg_basebackup", "backup", "", ""]]],
      ["slots", [["opscrew_standby", "f", "extended", "", "2254857830"]]],
      ["size", [["52428800"]]],
      ["wal", [["1073741824", ""]]],
    ]);
    expect(parsePrimaryReading(ok(down), STANDBY)).toEqual({
      standby: { state: "notConnected" },
      slot: { active: false, walStatus: "extended", retainedBytes: 2254857830 },
      databaseBytes: 52428800,
      walBytes: 1073741824,
    });
  });

  it("reads a lost slot, and no slot at all", () => {
    const lost = STREAMING.replace(
      "opscrew_standby\0t\0reserved\x008589934592\x0016777216",
      "opscrew_standby\0f\0lost\0\0",
    );
    expect(parsePrimaryReading(ok(lost), STANDBY).slot).toEqual({
      active: false,
      walStatus: "lost",
    });
    expect(parsePrimaryReading(ok(STREAMING), { ...STANDBY, slot: "opscrew_gone" }).slot).toBe(
      undefined,
    );
  });

  it.each([
    ["an unknown state", STREAMING.replace("\0streaming\0", "\0dancing\0")],
    ["an unknown wal_status", STREAMING.replace("\0reserved\0", "\0fine\0")],
    ["an empty wal_status", STREAMING.replace("\0reserved\0", "\0\0")],
    ["a word for a number", STREAMING.replace("52428800", "lots")],
    ["an empty size", STREAMING.replace("52428800", "")],
    ["a field too many", STREAMING.replace("52428800", "52428800\0x")],
    [
      "a boolean that is not t or f",
      STREAMING.replace("opscrew_standby\0t\0", "opscrew_standby\0yes\0"),
    ],
    ["two size rows", STREAMING.replace("52428800\n", "52428800\n1\n")],
    ["a missing mark", STREAMING.replace(`${READING_MARK}wal\n`, "")],
    ["nothing", ""],
  ])("refuses %s with a plain error", (_what, stdout) => {
    expect(() => parsePrimaryReading(ok(stdout), STANDBY)).toThrow(
      /could not read the replication state/,
    );
  });

  it("refuses an answer from a psql that failed", () => {
    expect(() =>
      parsePrimaryReading({ exitCode: 2, stdout: STREAMING, stderr: "" }, STANDBY),
    ).toThrow(/exit code 2/);
    expect(() =>
      parsePrimaryReading({ exitCode: 0, stdout: STREAMING, stderr: "", timedOut: true }, STANDBY),
    ).toThrow(/could not read/);
  });
});

describe("parseStandbyReading", () => {
  it("reads recovery and the last replayed transaction's time", () => {
    const stdout = answer([["recovery", [["t", "1764633600.25"]]]]);
    expect(parseStandbyReading(ok(stdout))).toEqual({
      inRecovery: true,
      lastReplayAt: "2025-12-02T00:00:00.250Z",
    });
  });

  it("leaves the time out when nothing was replayed yet", () => {
    const stdout = answer([["recovery", [["f", ""]]]]);
    expect(parseStandbyReading(ok(stdout))).toEqual({ inRecovery: false });
  });

  it.each([
    ["a boolean that is not t or f", answer([["recovery", [["true", ""]]]])],
    ["a word for a time", answer([["recovery", [["t", "yesterday"]]]])],
    ["no row", answer([["recovery", []]])],
    ["a missing mark", "t\0\n"],
  ])("refuses %s with a plain error", (_what, stdout) => {
    expect(() => parseStandbyReading(ok(stdout))).toThrow(/could not read the replication state/);
  });
});
