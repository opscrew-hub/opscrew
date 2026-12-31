/**
 * Advise's database rules (research R22, R23): each finding at its thresholds' edges, as a
 * Reliability finding with `now`/`soon`, its figures and the time of the one reading; the index
 * proposals name a table and a statement, never a column, and never apply anything.
 */
import { STANDBY_ALERTS } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { WalStatus } from "../../replica/readings";
import { testPlan, withLaptop } from "../../testing";
import type { DatabaseReading, Readings, ReplicaReading } from "../types";
import { THRESHOLDS } from "../types";
import { AT, GB, ids, reading, readingsOf, texts, validated } from "./__fixtures__/rule-readings";
import { databaseRules } from "./database";

const rules = validated(databaseRules);
const ONCE = "read once, at 2026-11-05 10:00 UTC";

/** A quiet database on the app's server, with `parts` instead. */
function db(parts: Partial<DatabaseReading> = {}): DatabaseReading {
  return {
    server: "app",
    service: "db",
    at: AT,
    blocked: [],
    sessions: [],
    connections: { count: 3, max: 100, reserved: 3 },
    statements: [],
    sizeBytes: 100 * 1024 ** 2,
    tables: [],
    ...parts,
  };
}

function readingsWith(databases: DatabaseReading[], more: Partial<Readings> = {}): Readings {
  return readingsOf(testPlan(), { databases, ...more });
}

const blocked = (waitedSec: number) => ({
  pid: 4321,
  user: "app",
  application: "worker",
  waitedSec,
  blockers: [4310],
  blockerApplication: "web",
});

const session = (state: string, openSec: number, querySec = openSec, pid = 4310) => ({
  pid,
  user: "app",
  application: "web",
  state,
  openSec,
  querySec,
});

describe("databaseRules", () => {
  it("proposes nothing for a quiet database, or without one", () => {
    expect(rules(readingsWith([db()]))).toEqual([]);
    expect(rules(readingsOf(testPlan()))).toEqual([]);
  });

  it("proposes a device's grant again while every login may create in public", () => {
    const base = withLaptop(testPlan());
    const at = (publicCreates: boolean, access?: "read-only" | "full") => {
      const grants = access === undefined ? [] : [{ device: "laptop", service: "db", access }];
      const plan = { ...base, network: { ...base.network, grants } } as DeployPlan;
      return rules(
        readingsOf(plan, { databases: [db({ publicCreates })], flags: " --env staging" }),
      );
    };
    expect(at(true)).toEqual([]);
    expect(at(false, "full")).toEqual([]);
    expect(at(true, "read-only")).toEqual([
      {
        id: "db.app.device-creates",
        category: "security",
        urgency: "soon",
        server: "app",
        title: "Run a device's grant to PostgreSQL db on server app again",
        reasons: [
          {
            text: "Every login may create functions in the schema `public`, a device's too, and the next restore or move would run them with more rights than the device has. Running one device's grant again takes that right from every login that wasn't given it by name",
            figure: ONCE,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: { kind: "command", command: "opscrew vpn grant laptop db --env staging" },
      },
    ]);
    expect(at(true, "full")[0]?.apply).toEqual({
      kind: "command",
      command: "opscrew vpn grant laptop db --env staging --full",
    });
  });

  it("flags a session waiting for a lock from 30 seconds, now from 5 minutes", () => {
    const at = (sec: number) => rules(readingsWith([db({ blocked: [blocked(sec)] })]));
    expect(at(THRESHOLDS.dbBlockedSec - 1)).toEqual([]);
    expect(at(THRESHOLDS.dbBlockedSec)).toEqual([
      {
        id: "db.app.blocked",
        category: "reliability",
        urgency: "soon",
        server: "app",
        title: "Find what holds the lock sessions wait for in PostgreSQL db on server app",
        reasons: [
          {
            text: "Session 4321 waits for a lock held by session 4310 (the app `web`)",
            figure: `waited 30 seconds, ${ONCE}`,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: {
          kind: "manual",
          text: "Find what the app does in a long transaction. Ending the blocking session is your decision (`SELECT pg_terminate_backend(4310);` as the database's owner)",
        },
      },
    ]);
    expect(at(THRESHOLDS.dbBlockedSecNow - 1)[0]?.urgency).toBe("soon");
    expect(at(THRESHOLDS.dbBlockedSecNow)[0]).toMatchObject({
      urgency: "now",
      reasons: [{ figure: `waited 5 minutes, ${ONCE}` }],
    });
  });

  it("flags a transaction left open from 5 minutes, now from an hour", () => {
    const at = (sec: number, state = "idle in transaction") =>
      rules(readingsWith([db({ sessions: [session(state, sec)] })]));
    expect(at(THRESHOLDS.dbIdleSec - 1)).toEqual([]);
    const soon = at(THRESHOLDS.dbIdleSec);
    expect(ids(soon)).toEqual(["db.app.idle-transaction"]);
    expect(soon[0]?.urgency).toBe("soon");
    expect(texts(soon[0])).toBe(
      `Session 4310 (the app \`web\`) left a transaction open: it holds locks and keeps vacuum from cleaning [open 5 minutes, ${ONCE}]`,
    );
    expect(soon[0]?.apply).toEqual({
      kind: "manual",
      text: "Look for code that opens a transaction and waits (for a web call, say). The database's `idle_in_transaction_session_timeout` setting ends them by itself",
    });
    expect(at(THRESHOLDS.dbIdleSecNow, "idle in transaction (aborted)")[0]?.urgency).toBe("now");
  });

  it("flags a query active from 5 minutes, now from 30, leaving a lock wait to its own finding", () => {
    const at = (sec: number) =>
      rules(readingsWith([db({ sessions: [session("active", sec, sec, 4400)] })]));
    expect(at(THRESHOLDS.dbQuerySec - 1)).toEqual([]);
    expect(at(THRESHOLDS.dbQuerySec)).toEqual([
      expect.objectContaining({
        id: "db.app.long-query",
        urgency: "soon",
        reasons: [
          {
            text: "A query of session 4400 (the app `web`) is still running",
            figure: `for 5 minutes, ${ONCE}`,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: {
          kind: "manual",
          text: "Find the query in the app's code. Ending it is your decision (`SELECT pg_cancel_backend(4400);` as the database's owner)",
        },
      }),
    ]);
    expect(at(THRESHOLDS.dbQuerySecNow)[0]?.urgency).toBe("now");
    const waiting = db({
      blocked: [blocked(400)],
      sessions: [session("active", 400, 400, 4321)],
    });
    expect(ids(rules(readingsWith([waiting])))).toEqual(["db.app.blocked"]);
  });

  it("flags connections from 80% of those the app may open, now from 95%", () => {
    // 100 allowed, 3 reserved for the superuser: 97 for the app.
    const at = (count: number) =>
      rules(readingsWith([db({ connections: { count, max: 100, reserved: 3 } })]));
    expect(at(77)).toEqual([]);
    const soon = at(78);
    expect(soon[0]).toMatchObject({ id: "db.app.connections", urgency: "soon" });
    expect(texts(soon[0])).toBe(
      `The app opens nearly all connections the database allows [78 of 97 (80%), ${ONCE}]`,
    );
    expect(at(92)[0]?.urgency).toBe("soon");
    expect(at(93)[0]?.urgency).toBe("now");
  });

  it("flags statements of 500 ms on average with 50 calls or more, now from 2 seconds", () => {
    const statement = (meanMs: number, calls = 50) => ({
      text: "SELECT * FROM orders WHERE status = $1",
      calls,
      meanMs,
      share: 0.62,
    });
    const at = (...statements: ReturnType<typeof statement>[]) =>
      rules(readingsWith([db({ statements })]));
    expect(at(statement(499), statement(5000, 49))).toEqual([]);
    const soon = at(statement(500));
    expect(soon[0]).toMatchObject({
      id: "db.app.slow-queries",
      urgency: "soon",
      apply: { kind: "manual", text: "Look at each statement's filters for a missing index" },
    });
    expect(texts(soon[0])).toBe(
      `The statement \`SELECT * FROM orders WHERE status = $1\` is slow [500 ms on average over 50 calls, 62% of the database's time, ${ONCE}]`,
    );
    expect(at(statement(2000))[0]?.urgency).toBe("now");
  });

  it("flags a database of half its disk, now with the disk itself 85% full", () => {
    const at = (sizeGb: number, diskShare: number) =>
      rules(
        readingsWith([db({ sizeBytes: sizeGb * GB })], {
          servers: { app: { now: reading({ disk: diskShare }) } },
        }),
      );
    // A 40 GB disk.
    expect(at(19.9, 0.6)).toEqual([]);
    const soon = at(20, 0.6);
    expect(soon[0]).toMatchObject({ id: "db.app.size", urgency: "soon" });
    expect(texts(soon[0])).toBe(
      `The database takes a large part of server app's disk; one reading shows no growth [20.0 GB of 40.0 GB (50%), ${ONCE}]`,
    );
    expect(at(20, 0.85)[0]?.urgency).toBe("now");
    // Without the server's figures there is no disk to compare with.
    expect(rules(readingsWith([db({ sizeBytes: 30 * GB })]))).toEqual([]);
  });

  it("says the database didn't answer in time, now, with what it read before", () => {
    const proposals = rules(
      readingsWith([db({ timedOut: true, blocked: [blocked(400)], sessions: undefined })], {
        flags: " --env staging",
      }),
    );
    expect(ids(proposals)).toEqual(["db.app.timeout", "db.app.blocked"]);
    expect(proposals[0]).toEqual({
      id: "db.app.timeout",
      category: "reliability",
      urgency: "now",
      server: "app",
      title: "PostgreSQL db on server app did not answer in time",
      reasons: [
        {
          text: "The database did not answer a simple question in 3 seconds, so advise stopped reading it. It is under strain now",
          figure: ONCE,
          basis: { kind: "one-reading", at: AT },
        },
      ],
      apply: { kind: "command", command: "opscrew status --env staging" },
    });
  });

  it("names a service other than db, and a database on an extra server", () => {
    const other = db({ server: "data", service: "pg", blocked: [blocked(60)] });
    expect(ids(rules(readingsWith([other])))).toEqual(["db.data.blocked-pg"]);
    expect(rules(readingsWith([other]))[0]?.title).toBe(
      "Find what holds the lock sessions wait for in PostgreSQL pg on server data",
    );
  });
});

describe("databaseRules: index proposals (R23)", () => {
  const table = (o: Partial<NonNullable<DatabaseReading["tables"]>[number]> = {}) => ({
    name: "orders",
    seqScan: 100,
    seqRows: 100 * 5000,
    idxScan: 9,
    liveRows: 10_000,
    ...o,
  });

  it("flags a large table read in full often against few index scans, at each edge", () => {
    const at = (t: ReturnType<typeof table>) => ids(rules(readingsWith([db({ tables: [t] })])));
    expect(at(table())).toEqual(["db.app.index-orders"]);
    expect(at(table({ liveRows: 9999 }))).toEqual([]);
    expect(at(table({ seqScan: 99, seqRows: 99 * 5000 }))).toEqual([]);
    expect(at(table({ seqRows: 100 * 5000 - 1 }))).toEqual([]);
    expect(at(table({ idxScan: 10 }))).toEqual([]);
  });

  it("names the table and its slowest statement, never a column, and applies nothing", () => {
    const statements = [
      { text: "SELECT id FROM customers WHERE email = $1", calls: 10, meanMs: 3, share: 0.5 },
      { text: "SELECT * FROM Orders WHERE status = $1", calls: 10, meanMs: 3, share: 0.3 },
      { text: "SELECT * FROM orders_archive", calls: 10, meanMs: 3, share: 0.1 },
    ];
    const [proposal] = rules(readingsWith([db({ tables: [table()], statements })]));
    expect(proposal).toEqual({
      id: "db.app.index-orders",
      category: "reliability",
      urgency: "when-convenient",
      server: "app",
      title: "Look for a missing index on the table `orders` of PostgreSQL db on server app",
      reasons: [
        {
          text: "`orders` is often read in full: an index on the column its queries filter on may help",
          figure: `100 full reads of 5000 rows each against 9 index scans, ${ONCE}`,
          basis: { kind: "one-reading", at: AT },
        },
        {
          text: "The statement that mentions it and takes the most time: `SELECT * FROM Orders WHERE status = $1`",
          basis: { kind: "one-reading", at: AT },
        },
      ],
      apply: {
        kind: "manual",
        text: "Look at the query's plan (`EXPLAIN`) to find the column, then add the index yourself with `CREATE INDEX CONCURRENTLY`. OpsCrew never adds one",
      },
    });
    // No statement mentions it: the table alone.
    const [alone] = rules(readingsWith([db({ tables: [table()], statements: [] })]));
    expect(alone?.reasons).toHaveLength(1);
  });
});

describe("databaseRules: a standby's slot (057)", () => {
  /** The standby of `db` on server `data`, on server `standby`, its slot at `walStatus`. */
  const replica = (walStatus: WalStatus, safeWalBytes?: number): ReplicaReading => ({
    server: "data",
    service: "db",
    standby: "standby",
    at: AT,
    state: "streaming",
    slot: {
      active: walStatus !== "lost",
      walStatus,
      ...(safeWalBytes === undefined ? {} : { safeWalBytes }),
    },
  });
  const replicaRules = (replicas: ReplicaReading[], flags = "") =>
    rules(readingsOf(testPlan(), { replicas, flags }));

  it("proposes nothing at reserved or extended", () => {
    expect(replicaRules([replica("reserved", 8 * GB), replica("extended", -1)])).toEqual([]);
  });

  it("takes a slot that is gone as lost, as status does: nothing catches up by itself", () => {
    for (const state of ["notConnected", "streaming"] as const) {
      const proposals = replicaRules([{ ...replica("reserved"), state, slot: undefined }]);
      expect(ids(proposals)).toEqual(["db.data.replica-lost"]);
      expect(proposals[0]?.apply).toEqual({
        kind: "command",
        command: "npx opscrew db replica rebuild",
      });
    }
  });

  it("says a standby that isn't connected stopped, in the scheduled check's words", () => {
    const stopped = { ...replica("reserved", 8 * GB), state: "notConnected" as const };
    expect(replicaRules([stopped], " --env staging")).toEqual([
      {
        id: "db.data.replica-stopped",
        category: "reliability",
        urgency: "soon",
        server: "data",
        title:
          "Check the standby (server standby) of PostgreSQL db on server data: it is not connected to its primary",
        reasons: [
          {
            text: STANDBY_ALERTS.stopped.what,
            figure: ONCE,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: {
          kind: "manual",
          text: "Check that server standby is on and that its database runs (`opscrew status --env staging` shows the replica's state). A standby that connects again catches up by itself",
        },
      },
    ]);
    // Its slot tells more: one finding, not two.
    expect(ids(replicaRules([{ ...replica("lost"), state: "notConnected" }]))).toEqual([
      "db.data.replica-lost",
    ]);
  });

  it("warns at unreserved with the bytes left and what to check", () => {
    expect(replicaRules([replica("unreserved", 512 * 1024 ** 2)], " --env staging")).toEqual([
      {
        id: "db.data.replica-unreserved",
        category: "reliability",
        urgency: "now",
        server: "data",
        title:
          "Check the standby (server standby) of PostgreSQL db on server data: it is falling too far behind",
        reasons: [
          {
            text: "The standby is so far behind that the primary keeps more changes for it than the replica's limit (`maxSlotWalKeepGb`) and may soon drop changes it still needs. Then the standby can no longer catch up",
            figure: `512.0 MB can still be written before that, ${ONCE}`,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: {
          kind: "manual",
          text: "Check that server standby is on and that its database runs (`opscrew status --env staging` shows the replica's state). A standby that connects again catches up by itself",
        },
      },
    ]);
    // Past its limit already: the next checkpoint may drop them.
    const [past] = replicaRules([replica("unreserved", -4096)]);
    expect(past?.reasons[0]?.figure).toBe(`the primary's next checkpoint may drop them, ${ONCE}`);
  });

  it("explains a lost slot with the rebuild command", () => {
    expect(replicaRules([replica("lost")], " --env staging")).toEqual([
      {
        id: "db.data.replica-lost",
        category: "reliability",
        urgency: "soon",
        server: "data",
        title: "Copy the standby (server standby) of PostgreSQL db on server data again",
        reasons: [
          {
            text: "The primary no longer keeps the changes the standby needs, so the standby can no longer catch up and must be copied again. The primary itself keeps running",
            figure: ONCE,
            basis: { kind: "one-reading", at: AT },
          },
        ],
        apply: { kind: "command", command: "npx opscrew db replica rebuild --env staging" },
      },
    ]);
  });
});
