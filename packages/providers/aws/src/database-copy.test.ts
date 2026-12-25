import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsConnector } from "./connector";
import { AWS_MANAGED_PROVIDER, applyAwsOverrides, designAwsTarget } from "./index";

const LIVE = "opscrew-shop-prod";
const COPY = `${LIVE}-drill-abc`;
const MARKS = { "opscrew-copy": COPY, "opscrew-copy-of": LIVE, "opscrew-copy-for": "drill" };
const AT = { region: "eu-central-1", service: "rds-postgres", instance: LIVE };
const TASK = { copy_security_group: "sg-copy", copy_subnet_group: "opscrew-shop-prod-db" };

interface Server {
  status: string;
  tags: Record<string, string>;
}

/** RDS with the app's server and `servers`; `answer` may answer a call instead. */
function rds(o: {
  servers?: Record<string, Server>;
  /** The state a restored server gets. */
  made?: string;
  answer?: (action: string) => string | undefined;
}) {
  const servers: Record<string, Server> = {
    [LIVE]: { status: "available", tags: { app: "shop" } },
    ...o.servers,
  };
  const calls: Record<string, string>[] = [];
  const xml = ([id, its]: [string, Server]) =>
    `<DBInstance><DBInstanceIdentifier>${id}</DBInstanceIdentifier><DBInstanceStatus>${its.status}</DBInstanceStatus><DBInstanceClass>db.t4g.micro</DBInstanceClass><AllocatedStorage>20</AllocatedStorage><EngineVersion>16.4</EngineVersion><BackupRetentionPeriod>7</BackupRetentionPeriod><InstanceCreateTime>2026-12-25T10:00:00Z</InstanceCreateTime><PendingModifiedValues><DBInstanceClass>db.t4g.small</DBInstanceClass><EngineVersion>17.5</EngineVersion></PendingModifiedValues>${its.status === "creating" ? "" : `<Endpoint><Address>${id}.rds</Address><Port>5432</Port></Endpoint>`}<TagList>${Object.entries(
      its.tags,
    )
      .map(([key, value]) => `<Tag><Key>${key}</Key><Value>${value}</Value></Tag>`)
      .join("")}</TagList></DBInstance>`;
  const error = (code: string, status = 400) =>
    new Response(`<Error><Code>${code}</Code></Error>`, { status });
  const fetch: FetchLike = async (_url, init) => {
    const call = Object.fromEntries(new URLSearchParams(String(init?.body)));
    calls.push(call);
    const id = call.DBInstanceIdentifier ?? "";
    const own = o.answer?.(call.Action ?? "");
    if (own !== undefined)
      return error(own, own === "AccessDenied" ? 403 : own === "InternalFailure" ? 500 : 400);
    switch (call.Action) {
      case "DescribeDBInstances": {
        const found = Object.entries(servers).filter(([name]) => id === "" || name === id);
        if (id !== "" && found.length === 0) return error("DBInstanceNotFound", 404);
        const answer = found.map(xml).join("");
        for (const [, its] of found)
          if (its.status === "creating") its.status = o.made ?? "available";
        return new Response(`<DBInstances>${answer}</DBInstances>`);
      }
      case "RestoreDBInstanceFromDBSnapshot":
        servers[id] = {
          status: "creating",
          tags: Object.fromEntries(
            [1, 2, 3].map((i) => [call[`Tags.Tag.${i}.Key`], call[`Tags.Tag.${i}.Value`]]),
          ),
        };
        return new Response("<ok/>");
      case "DeleteDBInstance":
        delete servers[id];
        return new Response("<ok/>");
      default:
        return new Response("<ok/>");
    }
  };
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" },
    redactor: { addLiteral: () => undefined, redact: (text) => text, redactDeep: (value) => value },
    now: () => new Date("2026-12-25T12:00:00.000Z"),
    sleep: async () => undefined,
    maxPollAttempts: 3,
  });
  return { connector, calls, servers, asked: () => calls.map((call) => call.Action) };
}

const make = { ...AT, snapshotId: "snap-1", takenAt: "2026-12-25T03:00:00Z", copyId: COPY };

describe("the throwaway copy of an RDS database (feature 104)", () => {
  it("is private, marked from its first moment, as large as the app's, and waited for", async () => {
    const { connector, calls } = rds({});
    const copy = await connector.makeDatabaseCopy?.({ ...make, marks: MARKS, task: TASK });
    expect(copy).toEqual({ instance: COPY, host: `${COPY}.rds`, port: "5432" });
    expect(calls.find((call) => call.Action?.startsWith("Restore"))).toMatchObject({
      DBInstanceIdentifier: COPY,
      DBSnapshotIdentifier: "snap-1",
      // What it is now, not a change that waits.
      DBInstanceClass: "db.t4g.micro",
      DBSubnetGroupName: "opscrew-shop-prod-db",
      "VpcSecurityGroupIds.VpcSecurityGroupId.1": "sg-copy",
      PubliclyAccessible: "false",
      MultiAZ: "false",
      DeletionProtection: "false",
      "Tags.Tag.1.Key": "opscrew-copy",
      "Tags.Tag.1.Value": COPY,
    });
  });

  it("says what became of its request, and stops when told to", async () => {
    const run = async (o: Parameters<typeof rds>[0], stop?: AbortSignal) => {
      const said: string[] = [];
      const { connector, asked } = rds(o);
      const error = await connector
        .makeDatabaseCopy?.({
          ...make,
          marks: MARKS,
          task: TASK,
          onRequest: (what) => said.push(what),
          ...(stop === undefined ? {} : { stop }),
        })
        .then(
          () => undefined,
          (thrown: Error) => thrown.message,
        );
      return { said, error, asked: asked() };
    };
    const only = (code: string) => (action: string) =>
      action.startsWith("Restore") ? code : undefined;
    expect(await run({})).toMatchObject({ said: ["sent"], error: undefined });
    expect((await run({ answer: only("InstanceQuotaExceeded") })).said).toEqual([
      "sent",
      "refused",
    ]);
    // A 500 says nothing of whether the server is made.
    expect((await run({ answer: only("InternalFailure") })).said).toEqual(["sent"]);
    expect((await run({ answer: () => "AccessDenied" })).said).toEqual([]);
    const stopped = await run({}, AbortSignal.abort());
    expect(stopped.said).toEqual([]);
    expect(stopped.asked).not.toContain("RestoreDBInstanceFromDBSnapshot");
    expect(stopped.error).toContain("stopped");
  });

  it("is not made without the infrastructure's network rule for it", async () => {
    const { connector, asked } = rds({});
    await expect(
      connector.makeDatabaseCopy?.({ ...make, marks: MARKS, task: {} }),
    ).rejects.toMatchObject({ hint: expect.stringContaining("opscrew provision") });
    expect(asked()).toEqual([]);
  });

  it("ends the wait for one that failed or that never finishes", async () => {
    for (const [status, said] of [
      ["incompatible-restore", /incompatible-restore/],
      ["backing-up", /two hours/],
    ] as const) {
      const { connector } = rds({ made: status });
      await expect(
        connector.makeDatabaseCopy?.({ ...make, marks: MARKS, task: TASK }),
      ).rejects.toThrow(said);
    }
  });

  it("is found by its marks alone, never the app's own server nor another's", async () => {
    const { connector } = rds({
      servers: {
        [LIVE]: { status: "available", tags: MARKS },
        [COPY]: { status: "available", tags: MARKS },
        [`${LIVE}-drill-zzz`]: { status: "available", tags: {} },
        other: { status: "available", tags: { ...MARKS, "opscrew-copy-for": "restore" } },
      },
    });
    expect(await connector.listDatabaseCopies?.({ ...AT, marks: MARKS })).toMatchObject([
      { id: COPY, marks: MARKS, createdAt: "2026-12-25T10:00:00Z" },
    ]);
    // By its name too when that is asked for: a copy can come without its marks.
    const named = await connector.listDatabaseCopies?.({
      ...AT,
      marks: MARKS,
      namePrefix: `${LIVE}-drill-`,
    });
    expect(named?.map(({ id }) => id)).toEqual([COPY, `${LIVE}-drill-zzz`]);
    // No mark never means every server.
    expect(await connector.listDatabaseCopies?.({ ...AT, marks: {} })).toEqual([]);
  });

  it("is deleted with its backups, once, and only with its marks", async () => {
    const { connector, calls, servers, asked } = rds({
      servers: { [COPY]: { status: "available", tags: MARKS }, own: { status: "x", tags: {} } },
    });
    for (const copyId of ["own", LIVE]) {
      await connector.deleteDatabaseCopy?.({ ...AT, copyId, marks: MARKS });
    }
    expect(asked()).not.toContain("DeleteDBInstance");
    await connector.deleteDatabaseCopy?.({ ...AT, copyId: COPY, marks: MARKS });
    expect(calls.at(-1)).toMatchObject({
      Action: "DeleteDBInstance",
      DBInstanceIdentifier: COPY,
      SkipFinalSnapshot: "true",
      DeleteAutomatedBackups: "true",
    });
    expect(Object.keys(servers).sort()).toEqual([LIVE, "own"]);
  });
});

describe("an RDS database's backups and price (feature 104)", () => {
  it("reads the server's size, disk, days, price and version", async () => {
    const facts = await rds({}).connector.readDatabase?.(AT);
    expect(facts).toMatchObject({
      size: "db.t4g.micro",
      storageGb: 20,
      keepsDays: 7,
      // Not the upgrade that waits.
      version: "16.4",
    });
    expect(facts?.monthlyUsd).toBeGreaterThan(5);
  });

  it.each([
    [undefined, "deleted"],
    ["DBSnapshotNotFound", "already gone"],
  ])("deletes a snapshot (%s)", async (code, outcome) => {
    const { connector, calls } = rds({ answer: () => code });
    expect(await connector.deleteSnapshot?.({ ...AT, snapshotId: "snap-1" })).toBe(outcome);
    expect(calls).toMatchObject([{ Action: "DeleteDBSnapshot", DBSnapshotIdentifier: "snap-1" }]);
  });

  it("names the permission that is missing", async () => {
    const { connector } = rds({ answer: () => "AccessDenied" });
    await expect(connector.deleteSnapshot?.({ ...AT, snapshotId: "snap-1" })).rejects.toMatchObject(
      { hint: expect.stringContaining("rds:DeleteDBSnapshot") },
    );
  });

  it("keeps the daily backups for the plan's days, and seven as before without them", () => {
    const target = designAwsTarget({
      facts: {
        appKind: "fullstack",
        languages: ["typescript"],
        services: [{ kind: "postgres", evidence: ["pg"] }],
        cronJobs: [],
      },
      requirements: {
        region: "us-east",
        expectedMonthlyUsers: "1k-10k",
        uptime: "standard",
        dataCriticality: "important",
        budgetMonthly: { amount: 200, currency: "USD" },
      },
      preset: "balanced",
    }).target;
    const kept = (design: unknown) =>
      AWS_MANAGED_PROVIDER.renderHcl?.({
        appName: "shop",
        environment: "prod",
        target: design,
        githubRepo: "acme/shop",
      })
        .map(({ content }) => /backup_retention_period\s*=\s*(\d+)/.exec(content)?.[1])
        .filter((days) => days !== undefined);
    expect(kept(target)).toEqual(["7"]);
    // What the design says, so that a later one keeps another number.
    expect(target.components.database?.config.backupRetentionDays).toBe(7);
    for (const [days, rendered] of [
      ["1", "1"],
      ["14", "14"],
      ["35", "35"],
      ["0", "7"],
      ["90", "7"],
      ["2.5", "7"],
    ]) {
      const { target: set } = applyAwsOverrides(target, [`database.backupRetentionDays=${days}`]);
      expect(kept(set)).toEqual([rendered]);
    }
  });
});
