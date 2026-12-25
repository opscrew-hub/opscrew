import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";

const LIVE = "opscrew-shop-prod-db";
const COPY = `${LIVE}-drill-abc`;
const MARKS = { "opscrew-copy": COPY, "opscrew-copy-of": LIVE, "opscrew-copy-for": "drill" };
const AT = { region: "europe-west1", service: "cloud-sql-postgres", instance: LIVE };
const INSTANCES = "https://sqladmin.googleapis.com/v1/projects/acme-123/instances";

const own = {
  name: LIVE,
  project: "acme-123",
  region: "europe-west1",
  databaseVersion: "POSTGRES_17",
  state: "RUNNABLE",
  settings: {
    tier: "db-f1-micro",
    edition: "ENTERPRISE",
    dataDiskSizeGb: "10",
    dataDiskType: "PD_SSD",
    availabilityType: "REGIONAL",
    deletionProtectionEnabled: true,
    userLabels: { app: "shop" },
    databaseFlags: [{ name: "max_connections", value: "50" }],
    backupConfiguration: { enabled: true, backupRetentionSettings: { retainedBackups: 7 } },
    ipConfiguration: {
      ipv4Enabled: true,
      privateNetwork: "projects/acme-123/global/networks/shop",
      sslMode: "ENCRYPTED_ONLY",
    },
  },
};
const copy = (labels: Record<string, string>, name = COPY) => ({
  ...own,
  name,
  createTime: "2026-12-25T10:00:00Z",
  settings: { ...own.settings, userLabels: labels },
  ipAddresses: [
    { type: "PRIMARY", ipAddress: "34.1.1.1" },
    { type: "PRIVATE", ipAddress: "10.1.0.9" },
  ],
});

/** Cloud SQL with `instances`; `answer` may answer a call instead. */
function cloudSql(
  instances: { name: string; [name: string]: unknown }[] = [own],
  answer: (call: string) => Response | undefined = () => undefined,
) {
  const calls: { call: string; body?: Record<string, unknown> }[] = [];
  let polls = 0;
  const fetch: FetchLike = async (input, init) => {
    const [url, method] = [String(input), init?.method ?? "GET"];
    const call = `${method} ${url.replace(INSTANCES, "").replace(/.*\/operations/, "operations")}`;
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ call, ...(body === undefined ? {} : { body }) });
    const its = answer(call);
    if (its !== undefined) return its;
    if (call.startsWith("GET operations")) {
      return Response.json({ name: "op", status: ++polls % 2 === 0 ? "DONE" : "RUNNING" });
    }
    if (method === "GET" && url === INSTANCES) return Response.json({ items: instances });
    if (method === "GET") {
      const found = instances.find(({ name }) => url === `${INSTANCES}/${name}`);
      return found === undefined ? new Response("{}", { status: 404 }) : Response.json(found);
    }
    if (method === "POST" && url === INSTANCES) {
      instances.push(copy(body.settings.userLabels, body.name));
    }
    return Response.json({ name: "op", status: "PENDING" });
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_CLOUD_PROJECT: "acme-123", GOOGLE_OAUTH_ACCESS_TOKEN: "ya29.test" },
    redactor: { addLiteral: () => undefined, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => undefined,
    maxPollAttempts: 12,
  });
  return { connector, calls, asked: () => calls.map(({ call }) => call) };
}

const make = {
  ...AT,
  snapshotId: "17",
  takenAt: "2026-12-25T03:00:00Z",
  copyId: COPY,
  marks: MARKS,
  task: {},
};

describe("the throwaway copy of a Cloud SQL database (feature 104)", () => {
  it("is a private instance of its own that the backup is restored into", async () => {
    const { connector, calls, asked } = cloudSql([own]);
    expect(await connector.makeDatabaseCopy?.(make)).toEqual({
      instance: COPY,
      host: "10.1.0.9",
      port: "5432",
    });
    expect(calls.find(({ call }) => call === "POST ")?.body).toEqual({
      name: COPY,
      region: "europe-west1",
      databaseVersion: "POSTGRES_17",
      settings: {
        tier: "db-f1-micro",
        edition: "ENTERPRISE",
        dataDiskSizeGb: "10",
        dataDiskType: "PD_SSD",
        databaseFlags: [{ name: "max_connections", value: "50" }],
        availabilityType: "ZONAL",
        activationPolicy: "ALWAYS",
        deletionProtectionEnabled: false,
        backupConfiguration: { enabled: false },
        userLabels: MARKS,
        ipConfiguration: {
          ipv4Enabled: false,
          privateNetwork: "projects/acme-123/global/networks/shop",
          sslMode: "ENCRYPTED_ONLY",
        },
      },
    });
    expect(calls.find(({ call }) => call === `POST /${COPY}/restoreBackup`)?.body).toEqual({
      restoreBackupContext: { backupRunId: "17", instanceId: LIVE, project: "acme-123" },
    });
    // Nothing is written to the app's own instance.
    expect(asked().filter((call) => !call.startsWith("GET") && call.includes(`/${LIVE}/`))).toEqual(
      [],
    );
  });

  it("is not made for a database on the internet", async () => {
    const open = {
      ...own,
      settings: { ...own.settings, ipConfiguration: { ipv4Enabled: true } },
    };
    const { connector, asked } = cloudSql([open]);
    await expect(connector.makeDatabaseCopy?.(make)).rejects.toThrow(/Nothing was made/);
    expect(asked().every((call) => call.startsWith("GET"))).toBe(true);
  });

  it("outlasts lost connections, and ends with what Google said of a failed restore", async () => {
    let lost = 0;
    const flaky = cloudSql([own], (call) => {
      if (call.startsWith("GET operations") && ++lost <= 5) throw new Error("reset");
      return undefined;
    });
    expect(await flaky.connector.makeDatabaseCopy?.(make)).toMatchObject({ instance: COPY });
    const failing = cloudSql([own], (call) =>
      call.startsWith("GET operations")
        ? Response.json({ status: "DONE", error: { errors: [{ message: "backup is damaged" }] } })
        : undefined,
    );
    await expect(failing.connector.makeDatabaseCopy?.(make)).rejects.toThrow(/backup is damaged/);
  });

  it("is found by its labels alone, never the app's own instance nor another's", async () => {
    const { connector } = cloudSql([
      copy(MARKS, LIVE),
      copy(MARKS),
      copy({}, `${LIVE}-drill-zzz`),
      copy({ ...MARKS, "opscrew-copy-for": "restore" }, "other"),
    ]);
    expect(await connector.listDatabaseCopies?.({ ...AT, marks: MARKS })).toEqual([
      { id: COPY, marks: MARKS, createdAt: "2026-12-25T10:00:00Z" },
    ]);
    expect(await connector.listDatabaseCopies?.({ ...AT, marks: {} })).toEqual([]);
  });

  it("is deleted only with its labels", async () => {
    const { connector, asked } = cloudSql([own, copy(MARKS), copy({}, "another")]);
    for (const copyId of ["another", LIVE]) {
      await connector.deleteDatabaseCopy?.({ ...AT, copyId, marks: MARKS });
    }
    expect(asked().some((call) => call.startsWith("DELETE"))).toBe(false);
    await connector.deleteDatabaseCopy?.({ ...AT, copyId: COPY, marks: MARKS });
    expect(asked().at(-1)).toBe(`DELETE /${COPY}`);
  });
});

describe("a Cloud SQL database's backups and price (feature 104)", () => {
  it("reads the instance's size, disk, days and price", async () => {
    const facts = await cloudSql().connector.readDatabase?.(AT);
    expect(facts).toMatchObject({ size: "db-f1-micro", storageGb: 10, keepsDays: 7 });
    expect(facts?.monthlyUsd).toBeGreaterThan(5);
  });

  it("deletes a backup and waits for it, or finds it gone", async () => {
    const there = cloudSql();
    const input = { ...AT, snapshotId: "17" };
    expect(await there.connector.deleteSnapshot?.(input)).toBe("deleted");
    expect(there.asked()[0]).toBe(`DELETE /${LIVE}/backupRuns/17`);
    const gone = cloudSql([own], () => new Response("{}", { status: 404 }));
    expect(await gone.connector.deleteSnapshot?.(input)).toBe("already gone");
  });

  it("names the permission that is missing", async () => {
    const { connector } = cloudSql([own], () => new Response("{}", { status: 403 }));
    await expect(connector.deleteSnapshot?.({ ...AT, snapshotId: "17" })).rejects.toMatchObject({
      hint: expect.stringContaining("cloudsql.backupRuns.delete"),
    });
  });
});
