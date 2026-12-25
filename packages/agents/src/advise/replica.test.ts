/**
 * Advise's read of a standby (057, plan.md design 6.): the primary's replication state, read once
 * with the fixed `SELECT`s and audited, a warning at `unreserved` and an explanation at `lost`; an
 * unreachable primary is not read, with why, and the rest goes on.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { networked, splitPlan } from "../network/__fixtures__/plans";
import { primaryScript, READING_MARK, readingCommand } from "../replica/readings";
import { figuresOutput } from "../testing";
import { deployed, FakeAdviseGitHub, fakeServers, IPS, project } from "./__fixtures__/environment";
import { databaseCommand, databaseScript } from "./database";
import { runAdvise } from "./run";

/**
 * psql's answer to the primary's reading: OpsCrew's slot at `walStatus`, and the standby streaming
 * when `connected`.
 */
function reading(walStatus: string, safeWalSize: string, connected = false): string {
  const parts: [string, string[][]][] = [
    ["replication", connected ? [["app", "streaming", "0.1", "0"]] : []],
    ["slots", [["opscrew_app", "f", walStatus, safeWalSize, walStatus === "lost" ? "" : "999"]]],
    ["size", [["52428800"]]],
    ["wal", [["1073741824", "1764633600.5"]]],
  ];
  return parts
    .flatMap(([mark, rows]) => [...rows.map((r) => r.join("\0")), `${READING_MARK}${mark}`])
    .map((line) => `${line}\n`)
    .join("");
}

/** Postgres `db` on server `data`, its standby on server `app`, recorded as streaming. */
function replicaPlan(record: { fencedAt?: string } = {}): DeployPlan {
  const base = splitPlan();
  // Recorded before the first parse: a standby on the app's server needs its record.
  return deployed(
    networked({
      ...base,
      services: base.services.map((s) =>
        s.name === "db" ? { ...s, replica: { server: "app", maxSlotWalKeepGb: 8 } } : s,
      ),
      deployment: { ...base.deployment, replicas: { db: { server: "app", major: 17, ...record } } },
    }).plan,
  );
}

async function advise(plan: DeployPlan, data?: string) {
  const deps = await project({ plan, addresses: { app: IPS.app, servers: { data: IPS.data } } });
  const servers = fakeServers({
    [IPS.app]: { figures: figuresOutput("shop") },
    ...(data === undefined
      ? {}
      : { [IPS.data]: { figures: figuresOutput("shop"), replica: data } }),
  });
  const report = await runAdvise(deps, plan, {
    services: { remote: servers.remote },
    github: new FakeAdviseGitHub(),
    cloudflare: null,
  });
  return { deps, servers, report };
}

const ids = (report: { proposals: { id: string }[] }) =>
  report.proposals.map((p) => p.id).filter((id) => id.includes("replica"));

describe("runAdvise: a database's standby", () => {
  it("warns at unreserved, read once with SELECTs only on the primary's server", async () => {
    const { deps, servers, report } = await advise(
      replicaPlan(),
      reading("unreserved", "268435456"),
    );
    expect(ids(report)).toEqual(["db.data.replica-unreserved"]);
    expect(report.proposals.find((p) => p.id === "db.data.replica-unreserved")).toMatchObject({
      urgency: "now",
      reasons: [
        { figure: "256.0 MB can still be written before that, read once, at 2026-11-04 12:00 UTC" },
      ],
    });
    expect(report.checked).toContain("the replication state of PostgreSQL db on server data");
    // Only the fixed scripts reach psql, and each statement in them is a SELECT.
    // Beside the fixed reads of the kernel's settings, which are no SQL.
    const sql = servers.commands.filter(
      (c) => c.input !== undefined && !c.input.includes("# opscrew-host: "),
    );
    expect(sql.map((c) => [c.host, c.command, c.input])).toEqual(
      expect.arrayContaining([
        [IPS.data, readingCommand({ app: "shop", db: "db" }), primaryScript()],
        [IPS.data, databaseCommand("shop", "db"), databaseScript(17)],
      ]),
    );
    expect(sql).toHaveLength(2);
    for (const statement of primaryScript()
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("\\"))) {
      expect(statement).toMatch(/^SELECT /);
    }
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        action: "read the replication state of PostgreSQL db (read-only)",
        target: "server data",
      }),
    );
  });

  it("explains a lost slot with the rebuild command", async () => {
    const { report } = await advise(replicaPlan(), reading("lost", ""));
    expect(ids(report)).toEqual(["db.data.replica-lost"]);
    expect(report.proposals.find((p) => p.id === "db.data.replica-lost")?.apply).toEqual({
      kind: "command",
      command: "npx opscrew db replica rebuild",
    });
  });

  it("says a standby that isn't connected to its primary", async () => {
    const { report } = await advise(replicaPlan(), reading("reserved", "8589934592"));
    expect(ids(report)).toEqual(["db.data.replica-stopped"]);
  });

  it("proposes nothing for a connected one at reserved or extended", async () => {
    for (const answer of [
      reading("reserved", "8589934592", true),
      reading("extended", "-1", true),
    ]) {
      expect(ids((await advise(replicaPlan(), answer)).report)).toEqual([]);
    }
  });

  it("does not read a fenced old primary", async () => {
    const { servers, report } = await advise(
      replicaPlan({ fencedAt: "2026-11-03T08:00:00.000Z" }),
      reading("lost", ""),
    );
    expect(ids(report)).toEqual([]);
    expect(servers.commands.some((c) => c.input === primaryScript())).toBe(false);
  });

  it("says an unreachable primary's standby is not read, and goes on", async () => {
    const { report } = await advise(replicaPlan());
    expect(ids(report)).toEqual([]);
    expect(report.notRead).toContain(
      "the replication state of PostgreSQL db on server data: OpsCrew could not reach it (`opscrew status` says why)",
    );
    expect(JSON.stringify(report)).not.toContain(IPS.data);
  });
});
