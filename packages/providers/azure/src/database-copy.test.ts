import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAzureConnector } from "./connector";

const LIVE = "opscrew-shop-prod-0a1b2c3d-db";
const COPY = `${LIVE}-drill-abc`;
const MARKS = { "opscrew-copy": COPY, "opscrew-copy-of": LIVE, "opscrew-copy-for": "drill" };
const KINDS = [
  ["flexible-postgres", "Microsoft.DBforPostgreSQL", "pointInTimeUTC", "postgresql", "5432"],
  ["flexible-mysql", "Microsoft.DBforMySQL", "restorePointInTime", "mysql", "3306"],
] as const;

/** Azure with the app's server and `servers`; `answer` may answer a call instead. */
function azure(o: {
  service?: string;
  servers?: Record<string, { tags: Record<string, string> }>;
  answer?: (call: string) => Response | undefined;
  network?: Record<string, unknown>;
}) {
  const { service = "flexible-postgres" } = o;
  const [, namespace] = KINDS.find(([name]) => name === service) ?? KINDS[0];
  const base = `https://management.azure.com/subscriptions/sub-123/resourceGroups/rg-opscrew-shop-prod/providers/${namespace}/flexibleServers`;
  const show = (name: string, tags: Record<string, string>) => ({
    id: `${base.slice("https://management.azure.com".length)}/${name}`,
    name,
    location: "westeurope",
    tags,
    sku: { name: "Standard_B1ms", tier: "Burstable" },
    systemData: { createdAt: "2026-12-25T10:00:00Z" },
    properties: {
      state: "Ready",
      version: "16",
      fullyQualifiedDomainName: `${name}.example`,
      storage: { storageSizeGB: 32 },
      backup: { backupRetentionDays: 7 },
      network: o.network ?? {
        delegatedSubnetResourceId: "/subnets/db",
        privateDnsZoneArmResourceId: "/zones/postgres",
        privateDnsZoneResourceId: "/zones/mysql",
      },
    },
  });
  const first: NonNullable<typeof o.servers> = { [LIVE]: { tags: { app: "shop" } }, ...o.servers };
  const servers = new Map(Object.entries(first).map(([name, its]) => [name, show(name, its.tags)]));
  const calls: { call: string; body?: Record<string, unknown> }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const [url, method] = [String(input), init?.method ?? "GET"];
    const path = (url.split("?")[0] ?? "").replace(base, "");
    const call = `${method} ${path}`;
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ call, ...(body === undefined ? {} : { body }) });
    const its = o.answer?.(call);
    if (its !== undefined) return its;
    const name = path.slice(1);
    if (url.includes("/operations/")) return Response.json({ status: "Succeeded" });
    if (method === "GET" && path === "") return Response.json({ value: [...servers.values()] });
    if (method === "GET") {
      const found = servers.get(name);
      return found === undefined ? new Response("{}", { status: 404 }) : Response.json(found);
    }
    if (method === "PUT") servers.set(name, show(name, body.tags));
    return new Response("{}", {
      status: 202,
      headers: { "azure-asyncoperation": "https://management.azure.com/operations/1" },
    });
  };
  const connector = createAzureConnector({
    fetch,
    env: { AZURE_SUBSCRIPTION_ID: "sub-123", AZURE_ACCESS_TOKEN: "tok-arm-test" },
    redactor: { addLiteral: () => undefined, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => undefined,
    maxPollAttempts: 12,
  });
  const at = { region: "westeurope", service, instance: LIVE };
  return { connector, calls, at, asked: () => calls.map(({ call }) => call) };
}

const make = {
  snapshotId: "backup-1",
  takenAt: "2026-12-25T03:00:00Z",
  copyId: COPY,
  marks: MARKS,
  task: {},
};

describe("the throwaway copy of an Azure Flexible Server (feature 104)", () => {
  it.each(KINDS)(
    "is a private server from the backup's time (%s)",
    async (service, _namespace, field, kind, port) => {
      const { connector, calls, at } = azure({ service });
      expect(await connector.makeDatabaseCopy?.({ ...at, ...make })).toEqual({
        instance: `rg-opscrew-shop-prod/${kind}/${COPY}`,
        host: `${COPY}.example`,
        port,
      });
      expect(calls.find(({ call }) => call === `PUT /${COPY}`)?.body).toEqual({
        location: "westeurope",
        tags: MARKS,
        sku: { name: "Standard_B1ms", tier: "Burstable" },
        properties: {
          createMode: "PointInTimeRestore",
          sourceServerResourceId: expect.stringMatching(new RegExp(`flexibleServers/${LIVE}$`)),
          [field]: "2026-12-25T03:00:00Z",
          network: {
            publicNetworkAccess: "Disabled",
            delegatedSubnetResourceId: "/subnets/db",
            ...(service === "flexible-mysql"
              ? { privateDnsZoneResourceId: "/zones/mysql" }
              : { privateDnsZoneArmResourceId: "/zones/postgres" }),
          },
        },
      });
    },
  );

  it("says what became of its request, and stops when told to", async () => {
    const run = async (o: Parameters<typeof azure>[0], stop?: AbortSignal) => {
      const said: string[] = [];
      const { connector, at, asked } = azure(o);
      const made = connector.makeDatabaseCopy?.({
        ...at,
        ...make,
        onRequest: (what) => said.push(what),
        ...(stop === undefined ? {} : { stop }),
      });
      const ended = await made?.then(
        () => "made",
        (thrown: Error) => thrown.message,
      );
      return { said, ended, asked: asked() };
    };
    const put = (status: number) => (call: string) =>
      call.startsWith("PUT") ? new Response("{}", { status }) : undefined;
    expect(await run({})).toMatchObject({ said: ["sent"], ended: "made" });
    expect((await run({ answer: put(409) })).said).toEqual(["sent", "refused"]);
    expect((await run({ answer: put(503) })).said).toEqual(["sent"]);
    const before = await run({}, AbortSignal.abort());
    expect(before.said).toEqual([]);
    expect(before.asked.some((call) => call.startsWith("PUT"))).toBe(false);
    // While Azure makes it, the wait ends.
    const controller = new AbortController();
    const during = await run(
      {
        answer: (call) => {
          if (call.startsWith("PUT")) controller.abort();
          return undefined;
        },
      },
      controller.signal,
    );
    expect(during.ended).toContain("stopped waiting");
  });

  it("is not made for a database on the internet", async () => {
    const { connector, asked, at } = azure({ network: { publicNetworkAccess: "Enabled" } });
    await expect(connector.makeDatabaseCopy?.({ ...at, ...make })).rejects.toThrow(
      /Nothing was made/,
    );
    expect(asked().every((call) => call.startsWith("GET"))).toBe(true);
  });

  it("outlasts lost connections, and ends with what Azure said of a failed restore", async () => {
    let lost = 0;
    const flaky = azure({
      answer: (call) => {
        if (call.includes("/operations/") && ++lost <= 5) throw new Error("reset");
        return undefined;
      },
    });
    const copy = await flaky.connector.makeDatabaseCopy?.({ ...flaky.at, ...make });
    expect(copy).toMatchObject({ host: `${COPY}.example` });
    const failing = azure({
      answer: (call) =>
        call.includes("/operations/")
          ? Response.json({ status: "Failed", error: { message: "no capacity" } })
          : undefined,
    });
    await expect(failing.connector.makeDatabaseCopy?.({ ...failing.at, ...make })).rejects.toThrow(
      /no capacity/,
    );
  });

  it("is found by its tags alone, never the app's own server nor another's", async () => {
    const { connector, at } = azure({
      servers: {
        [LIVE]: { tags: MARKS },
        [COPY]: { tags: MARKS },
        [`${LIVE}-drill-zzz`]: { tags: {} },
        other: { tags: { ...MARKS, "opscrew-copy-for": "restore" } },
      },
    });
    expect(await connector.listDatabaseCopies?.({ ...at, marks: MARKS })).toEqual([
      { id: COPY, marks: MARKS, createdAt: "2026-12-25T10:00:00Z" },
    ]);
    const namePrefix = `${LIVE}-drill-`;
    const named = await connector.listDatabaseCopies?.({ ...at, marks: MARKS, namePrefix });
    expect(named?.map(({ id }) => id)).toEqual([COPY, `${LIVE}-drill-zzz`]);
    expect(await connector.listDatabaseCopies?.({ ...at, marks: {} })).toEqual([]);
  });

  it("is deleted only with its tags", async () => {
    const { connector, asked, at } = azure({
      servers: { [COPY]: { tags: MARKS }, another: { tags: {} } },
    });
    for (const copyId of ["another", LIVE]) {
      await connector.deleteDatabaseCopy?.({ ...at, copyId, marks: MARKS });
    }
    expect(asked().some((call) => call.startsWith("DELETE"))).toBe(false);
    await connector.deleteDatabaseCopy?.({ ...at, copyId: COPY, marks: MARKS });
    expect(asked().at(-1)).toBe(`DELETE /${COPY}`);
  });
});

describe("a Flexible Server's backups and price (feature 104)", () => {
  it("reads the server's size, disk, days, price and version", async () => {
    const { connector, at } = azure({});
    const facts = await connector.readDatabase?.(at);
    expect(facts).toMatchObject({
      size: "B_Standard_B1ms",
      storageGb: 32,
      keepsDays: 7,
      version: "16",
    });
    expect(facts?.monthlyUsd).toBeGreaterThan(5);
  });

  it("deletes a backup and waits for it, or finds it gone", async () => {
    const there = azure({});
    const input = { ...there.at, snapshotId: "backup-1" };
    expect(await there.connector.deleteSnapshot?.(input)).toBe("deleted");
    expect(there.asked()[0]).toBe(`DELETE /${LIVE}/backups/backup-1`);
    expect(there.asked()).toHaveLength(2);
    for (const status of [404, 204]) {
      const gone = azure({ answer: () => new Response(null, { status }) });
      expect(await gone.connector.deleteSnapshot?.(input)).toBe("already gone");
    }
  });

  it("asks for no deletion of a MySQL backup, which the API doesn't have", async () => {
    const { connector, at, asked } = azure({ service: "flexible-mysql" });
    await expect(connector.deleteSnapshot?.({ ...at, snapshotId: "b" })).rejects.toThrow(
      /Nothing was changed/,
    );
    expect(asked()).toEqual([]);
  });
});
