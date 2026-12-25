import type { FetchLike, ManagedCloudFileVersion } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";
import { GCP_MANAGED_PROVIDER } from "./index";

/** The files of an app, with the bucket of an earlier design when `bucket` is set. */
function render(
  bucket: boolean,
  days?: number,
  more: { fileRules?: { yours: boolean; days?: number }; stateResources?: string[] } = {},
) {
  const target = GCP_MANAGED_PROVIDER.designTarget?.({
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
  }).target as { components: Record<string, { config: Record<string, unknown> } | undefined> };
  const { database } = target.components;
  if (days !== undefined && database !== undefined) database.config.backupRetentionDays = days;
  const storage = {
    service: "cloud-storage",
    why: "fixture",
    monthlyCostUsd: 0.5,
    config: {},
    alternatives: [],
  };
  const components = { ...target.components, ...(bucket ? { storage } : {}) };
  const files = GCP_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target: { ...target, components },
    githubRepo: "acme/shop",
    filesImage: "node@sha256:0",
    ...more,
  });
  return new Map(files?.map(({ path, content }) => [path.split("/").at(-1), content]));
}

describe("the old versions a Cloud Storage bucket keeps (feature 104)", () => {
  it("are kept as long as the database's backups, a week at least", () => {
    for (const [backups, kept] of [
      [1, 7],
      [30, 30],
    ]) {
      const files = render(true, backups);
      const bucket = files.get("storage.tf") ?? "";
      expect(bucket).toMatch(/versioning \{\n\s+enabled = true/);
      expect(bucket).toMatch(new RegExp(`days_since_noncurrent_time = ${kept}\\n`));
      expect(files.get("outputs.tf")).toContain(`output "files_kept_days" {\n  value = ${kept}\n}`);
    }
  });

  it("are known since the bucket was made, also when another takes its place", () => {
    expect(render(true).get("storage.tf")).toContain(
      "triggers_replace = google_storage_bucket.app.id",
    );
  });

  it("are the user's to end where the bucket has a rule of theirs, which stays", () => {
    const files = render(true, 7, {
      fileRules: { yours: true },
      stateResources: ["terraform_data.files_since"],
    });
    const bucket = files.get("storage.tf") ?? "";
    expect(bucket).toMatch(/versioning \{\n\s+enabled = true/);
    expect(bucket).not.toContain("lifecycle_rule {");
    expect(bucket).toContain("ignore_changes = [lifecycle_rule]");
    expect(bucket).toContain("from = terraform_data.files_since");
    expect(files.get("outputs.tf")).toContain('output "files_rules" {\n  value = "yours"\n}');
    expect(files.get("outputs.tf")).toContain("own_rules = true");
    expect(files.get("outputs.tf")).not.toMatch(/files_kept_days|files_since/);
    expect(files.get("outputs.tf")).not.toContain("files_rule_days");
    const beside = render(true, 7, { fileRules: { yours: true, days: 30 }, stateResources: [] });
    expect(beside.get("outputs.tf")).toContain('output "files_rule_days" {\n  value = 30\n}');
    const first = render(true, 7, { fileRules: { yours: true }, stateResources: [] });
    expect(first.get("storage.tf")).not.toContain("removed {");
  });

  it("change nothing for an app without a bucket", () => {
    const files = render(false);
    expect(files.has("storage.tf")).toBe(false);
    expect([...files.values()].join("\n")).not.toMatch(/files_since|files_kept_days/);
  });
});

interface Stored {
  generation: string;
  timeCreated: string;
  timeDeleted?: string;
  crc32c: string;
  size: string;
}
type Call = { method: string; url: URL };

/** Cloud Storage with one bucket that keeps generations. `answers` comes before its own. */
function storage(
  objects: Record<string, Stored[]>,
  o: {
    page?: number;
    /** How many calls one copy takes. */
    steps?: number;
    answers?: (call: Call, tries: number) => Response | undefined;
    /** Does what is asked, and the connection breaks before the answer. */
    lose?: (call: Call) => boolean;
  } = {},
) {
  const calls: Call[] = [];
  let made = 100;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const NOW = "2026-06-10T00:00:00.000Z";
  function answer({ method, url }: Call): Response {
    const query = url.searchParams;
    const base = "/storage/v1/b/shop-files/o";
    if (url.pathname === base) {
      const all = Object.entries(objects).flatMap(([name, all]) =>
        all.map((one) => ({ name, ...one })),
      );
      const from = Number(query.get("pageToken") ?? 0);
      const to = from + (o.page ?? 1000);
      return json({
        items: all.slice(from, to),
        ...(to < all.length ? { nextPageToken: String(to) } : {}),
      });
    }
    const [name = ""] = url.pathname
      .slice(base.length + 1)
      .split("/")
      .map(decodeURIComponent);
    const all = objects[name] ?? [];
    const live = all.find((one) => one.timeDeleted === undefined);
    if (method === "GET") return live === undefined ? json({}, 404) : json(live);
    if (method === "DELETE" && live === undefined) return json({}, 404);
    if (query.get("ifGenerationMatch") !== (live?.generation ?? "0")) return json({}, 412);
    const old = all.find((one) => one.generation === query.get("sourceGeneration"));
    if (method === "POST") {
      if (old === undefined) return json({}, 404);
      const step = Number(query.get("rewriteToken") ?? 0) + 1;
      if (step < (o.steps ?? 1)) return json({ done: false, rewriteToken: String(step) });
    }
    if (live !== undefined) live.timeDeleted = NOW;
    if (method === "POST" && old !== undefined) {
      const { timeDeleted: _, ...copy } = old;
      objects[name] = [...all, { ...copy, generation: String(++made), timeCreated: NOW }];
    }
    return json({ done: true });
  }
  const fetch: FetchLike = async (input, init) => {
    const call = { method: String(init?.method ?? "GET"), url: new URL(String(input)) };
    calls.push(call);
    const said = o.answers?.(call, calls.length) ?? answer(call);
    if (o.lose?.(call) === true) throw new TypeError("fetch failed");
    said.headers.set("date", "Wed, 10 Jun 2026 00:00:07 GMT");
    return said;
  };
  const waits: number[] = [];
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_OAUTH_ACCESS_TOKEN: "token", GOOGLE_CLOUD_PROJECT: "shop" },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  const store = connector.fileStore?.({ region: "europe-west1", files: { bucket: "shop-files" } });
  if (store === undefined) throw new Error("no store");
  const listed = async () => {
    const all: ManagedCloudFileVersion[] = [];
    for await (const one of store.versions()) all.push(one);
    return all;
  };
  return { store, listed, calls, objects, connector, waits };
}

const DAY = (day: number) => `2026-06-0${day}T00:00:00.000Z`;
const two = (): Stored[] => [
  { generation: "1", timeCreated: DAY(1), timeDeleted: DAY(5), crc32c: "one", size: "3" },
  { generation: "2", timeCreated: DAY(5), crc32c: "two", size: "4" },
];

describe("the files of a Cloud Storage bucket (feature 104)", () => {
  it("lists every generation of every page, with since and until when it was the file", async () => {
    const { listed, calls } = storage({ "a/b c?.txt": two(), "ž#.png": two() }, { page: 3 });
    const all = await listed();
    expect(all).toHaveLength(4);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url.searchParams.get("versions")).toBe("true");
    expect(all.slice(0, 2)).toEqual([
      {
        name: "a/b c?.txt",
        id: "1",
        at: DAY(1),
        until: DAY(5),
        current: false,
        bytes: 3,
        checksum: "one",
      },
      { name: "a/b c?.txt", id: "2", at: DAY(5), current: true, bytes: 4, checksum: "two" },
    ]);
  });

  it("copies an old generation on top and deletes the live one, and keeps every generation", async () => {
    const name = "a/../b c?#%.txt";
    const { store, listed, objects, calls } = storage({ [name]: two() }, { steps: 3 });
    const [old, now] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    expect(await store.putBack(old, now)).toBe("done");
    expect(objects[name]?.map(({ crc32c }) => crc32c)).toEqual(["one", "two", "one"]);
    // A large file takes several calls, each on the same conditions.
    const copies = calls.filter(({ method }) => method === "POST");
    expect(copies).toHaveLength(3);
    expect(copies.every(({ url }) => url.searchParams.get("ifGenerationMatch") === "2")).toBe(true);
    const live = (await listed()).find(({ current }) => current) as ManagedCloudFileVersion;
    expect(await store.remove(live)).toBe("done");
    expect(objects[name]).toHaveLength(3);
    expect(objects[name]?.every(({ timeDeleted }) => timeDeleted !== undefined)).toBe(true);
    // Never by its generation: that would delete it for good.
    const gone = calls.filter(({ method }) => method === "DELETE");
    expect(gone.map(({ url }) => url.searchParams.has("generation"))).toEqual([false]);
    expect(await store.putBack(old)).toBe("done");
  });

  it("leaves a file that something else wrote since the listing", async () => {
    const { store, listed, objects } = storage({ a: two() });
    const [old, now] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    const live = objects.a?.[1] as Stored;
    live.generation = "9";
    expect(await store.putBack(old, now)).toBe("changed");
    expect(await store.putBack(old)).toBe("changed");
    expect(await store.remove(now)).toBe("changed");
    live.timeDeleted = DAY(6);
    expect(await store.remove(now)).toBe("changed");
    expect(objects.a).toHaveLength(2);
  });

  it("knows its own write after the answer to it was lost, and not another's", async () => {
    let lost = 0;
    const { store, listed, objects } = storage(
      { a: two() },
      { lose: ({ method }) => method !== "GET" && ++lost % 2 === 1 },
    );
    const [old, now] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    expect(await store.putBack(old, now)).toBe("done");
    const live = (await listed()).find(({ current }) => current) as ManagedCloudFileVersion;
    expect(live.checksum).toBe("one");
    expect(await store.remove(live)).toBe("done");
    expect(objects.a).toHaveLength(3);

    const other = storage(
      { a: two() },
      {
        answers: ({ method }) =>
          method === "POST" ? new Response("{}", { status: 412 }) : undefined,
      },
    );
    expect(await other.store.putBack(old, now)).toBe("changed");
    let tries = 0;
    const busy = storage(
      { a: two() },
      {
        answers: ({ method }) =>
          method === "GET" ? undefined : new Response("{}", { status: tries++ === 0 ? 503 : 412 }),
      },
    );
    expect(await busy.store.putBack(old, now)).toBe("changed");
    tries = 0;
    expect(await busy.store.remove(now)).toBe("changed");
  });

  it("says the time by Google's clock", async () => {
    expect(await storage({}).store.time()).toBe("2026-06-10T00:00:07.000Z");
  });

  it("tells a lifecycle rule of the user's from its own", async () => {
    const mine = (days: number) => ({
      action: { type: "Delete" },
      condition: { daysSinceNoncurrentTime: days, isLive: false },
    });
    const look = (
      rule: unknown[] | undefined,
      outputs: Record<string, unknown> = {},
      status = 200,
    ) => {
      const { connector, calls } = storage(
        {},
        {
          answers: () =>
            new Response(JSON.stringify(rule === undefined ? {} : { lifecycle: { rule } }), {
              status,
            }),
        },
      );
      const own = connector.fileRules?.({
        region: "europe-west1",
        appName: "shop",
        environment: "prod",
        target: { components: {} },
        outputs,
      });
      return { own, calls };
    };
    expect(await look(undefined).own).toEqual({ yours: false });
    // Google's rules have no name: OpsCrew's is known by what it does.
    const { own, calls } = look([mine(7)]);
    expect(await own).toEqual({ yours: false, days: 7 });
    expect(calls[0]?.url.pathname).toMatch(/^\/storage\/v1\/b\/opscrew-shop-prod-assets/);
    expect(await look([mine(30)], { files_kept_days: 30 }).own).toEqual({
      yours: false,
      days: 30,
    });
    // Beside one of the user's, its days are kept, so that it is still known once theirs is gone.
    expect(await look([mine(30), mine(365)], { files_kept_days: 30 }).own).toEqual({
      yours: true,
      days: 30,
    });
    expect(await look([mine(30)], { files_rule_days: 30 }).own).toEqual({ yours: false, days: 30 });
    expect(await look([mine(365)]).own).toEqual({ yours: true });
  });

  it("knows its rule for unfinished uploads only on a bucket the app is connected to (109)", async () => {
    const abort = { action: { type: "AbortIncompleteMultipartUpload" }, condition: { age: 7 } };
    const look = async (config: Record<string, unknown>, rule: unknown) => {
      const { connector, calls } = storage(
        {},
        { answers: () => new Response(JSON.stringify({ lifecycle: { rule: [rule] } })) },
      );
      const found = await connector.fileRules?.({
        region: "europe-west1",
        appName: "shop",
        environment: "prod",
        target: { components: { storage: { config } } },
        outputs: { files: { bucket: "opscrew-files-abc" } },
      });
      return { yours: found?.yours, path: calls[0]?.url.pathname };
    };
    expect(await look({ appAccess: true }, abort)).toEqual({
      yours: false,
      path: "/storage/v1/b/opscrew-files-abc",
    });
    expect((await look({}, abort)).yours).toBe(true);
    const other = { ...abort, condition: { age: 2 } };
    expect((await look({ appAccess: true }, other)).yours).toBe(true);
    expect(await look([mine(7), mine(365)]).own).toEqual({ yours: true, days: 7 });
    const archive = {
      action: { type: "SetStorageClass", storageClass: "ARCHIVE" },
      condition: { age: 9 },
    };
    expect(await look([archive]).own).toEqual({ yours: true });
    expect(await look([{ ...mine(7), condition: { ...mine(7).condition, age: 1 } }]).own).toEqual({
      yours: true,
    });
    expect(await look(undefined, {}, 404).own).toEqual({ yours: false });
    await expect(look(undefined, {}, 403).own).rejects.toThrow(/lifecycle rules/);
  });

  it("tries again what Google is too busy for, then says so", async () => {
    const some = storage(
      { a: two() },
      {
        answers: (_, tries) =>
          tries === 1
            ? new Response("{}", { status: 429 })
            : tries === 2
              ? new Response("{}", { status: 503 })
              : undefined,
      },
    );
    expect(await some.listed()).toHaveLength(2);
    expect(some.waits).toEqual([1000, 2000]);
    const always = storage({}, { answers: () => new Response("{}", { status: 503 }) });
    await expect(always.listed()).rejects.toThrow(/didn't list the app's files/);
    expect(always.calls).toHaveLength(7);
  });

  it("says that an infrastructure without a bucket needs a provision", () => {
    const { connector } = storage({});
    expect(() => connector.fileStore?.({ region: "europe-west1", files: undefined })).toThrow(
      /doesn't keep old versions/,
    );
  });
});
