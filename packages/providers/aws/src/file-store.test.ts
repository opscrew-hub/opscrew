import type { FetchLike, ManagedCloudFileVersion } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createAwsConnector } from "./connector";
import { AWS_MANAGED_PROVIDER, applyAwsOverrides, designAwsTarget } from "./index";

const BUCKET = {
  service: "s3-cloudfront-oac",
  why: "fixture",
  monthlyCostUsd: 0.5,
  config: {},
  alternatives: [],
};

/** The files of an app, with the bucket of an earlier design when `bucket` is set. */
function render(bucket: boolean, days?: number) {
  const { target } = applyAwsOverrides(
    designAwsTarget({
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
    }).target,
    [],
  );
  if (days !== undefined && target.components.database !== undefined) {
    target.components.database.config.backupRetentionDays = days;
  }
  const components = { ...target.components, ...(bucket ? { storage: BUCKET } : {}) };
  const files = AWS_MANAGED_PROVIDER.renderHcl?.({
    appName: "shop",
    environment: "prod",
    target: { ...target, components },
    githubRepo: "acme/shop",
    filesImage: "node@sha256:0",
  });
  return new Map(files?.map(({ path, content }) => [path.split("/").at(-1), content]));
}

describe("the old versions an S3 bucket keeps (feature 104)", () => {
  it("are kept as long as the database's backups, a week at least", () => {
    for (const [backups, kept] of [
      [1, 7],
      [7, 7],
      [30, 30],
    ]) {
      const files = render(true, backups);
      expect(files.get("storage.tf")).toMatch(new RegExp(`noncurrent_days = ${kept}\\n`));
      expect(files.get("outputs.tf")).toContain(`output "files_kept_days" {\n  value = ${kept}\n}`);
    }
    // The bucket's own resource is as before: nothing of it is replaced.
    expect(render(true).get("storage.tf")).toContain('status = "Enabled"');
  });

  it("change nothing for an app without a bucket", () => {
    const files = render(false);
    expect(files.has("storage.tf")).toBe(false);
    expect([...files.values()].join("\n")).not.toMatch(/files_kept_days|output "files"/);
  });
});

interface Stored {
  id: string;
  at: string;
  etag?: string;
  bytes?: number;
  storageClass?: string;
}
type Call = { method: string; url: URL; path: string; headers: Headers; body: string };

/** S3 with one bucket that keeps versions, newest first. `answers` comes before its own. */
function s3(
  objects: Record<string, Stored[]>,
  o: { page?: number; answers?: (call: Call, tries: number) => Response | undefined } = {},
) {
  const calls: Call[] = [];
  const uploads = new Map<string, { headers: Headers; parts: string[] }>();
  let made = 0;
  const error = (status: number, code: string) =>
    new Response(`<Error><Code>${code}</Code><Message>${code} it is</Message></Error>`, { status });
  const url = (text: string) => encodeURIComponent(text).replaceAll("%20", "+");
  const put = (key: string, from: Stored) => {
    const one = { ...from, id: `new-${++made}`, at: "2026-06-10T00:00:00.000Z" };
    objects[key] = [one, ...(objects[key] ?? [])];
  };
  function answer(call: Call): Response {
    const { method, url: at, headers } = call;
    const query = at.searchParams;
    if (at.pathname === "/uploads") {
      const all = Object.entries(objects)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([key, versions]) => versions.map((one, index) => ({ key, one, index })));
      const marker = query.get("key-marker");
      const from =
        marker === null
          ? 0
          : all.findIndex(
              ({ key, one }) => key === marker && one.id === query.get("version-id-marker"),
            ) + 1;
      const page = all.slice(from, from + (o.page ?? 1000));
      const last = page.at(-1);
      const more = last !== undefined && last !== all.at(-1);
      return new Response(
        `<?xml version="1.0"?><ListVersionsResult><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${url(last.key)}</NextKeyMarker><NextVersionIdMarker>${last.one.id}</NextVersionIdMarker>` : ""}${page
          .map(({ key, one, index }) => {
            const common = `<Key>${url(key)}</Key><VersionId>${one.id}</VersionId><IsLatest>${index === 0}</IsLatest><LastModified>${one.at}</LastModified>`;
            return one.etag === undefined
              ? `<DeleteMarker>${common}</DeleteMarker>`
              : `<Version>${common}<ETag>&quot;${one.etag}&quot;</ETag><Size>${one.bytes ?? 1}</Size><StorageClass>${one.storageClass ?? "STANDARD"}</StorageClass></Version>`;
          })
          .join("")}</ListVersionsResult>`,
      );
    }
    const key = decodeURIComponent(at.pathname.slice("/uploads/".length));
    const latest = objects[key]?.[0];
    const live = latest?.etag === undefined ? undefined : latest;
    const condition = () => {
      if (headers.get("if-none-match") === "*" && live !== undefined) return true;
      const etag = headers.get("if-match");
      return etag !== null && live !== undefined && etag !== `"${live.etag}"`;
    };
    const source = () => {
      const [path = "", id = ""] = (headers.get("x-amz-copy-source") ?? "").split("?versionId=");
      return objects[decodeURIComponent(path.slice("/uploads/".length))]?.find(
        (one) => one.id === decodeURIComponent(id),
      );
    };
    const uploadId = query.get("uploadId");
    if (method === "HEAD") {
      return new Response(null, {
        headers: {
          "content-type": "video/mp4",
          "x-amz-meta-owner": "7",
          "x-amz-tagging-count": "1",
          etag: "not copied",
        },
      });
    }
    if (method === "GET" && query.has("tagging")) {
      return new Response(
        "<Tagging><TagSet><Tag><Key>of</Key><Value>a &amp; b</Value></Tag></TagSet></Tagging>",
      );
    }
    if (method === "POST" && query.has("uploads")) {
      uploads.set("up-1", { headers, parts: [] });
      return new Response("<R><UploadId>up-1</UploadId></R>");
    }
    if (method === "DELETE" && uploadId !== null) {
      uploads.delete(uploadId);
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && uploadId !== null) {
      uploads.get(uploadId)?.parts.push(headers.get("x-amz-copy-source-range") ?? "");
      return new Response("<R><ETag>&quot;part&quot;</ETag></R>");
    }
    if (condition()) return error(412, "PreconditionFailed");
    if (headers.has("if-match") && live === undefined) return error(404, "NoSuchKey");
    if (method === "POST") {
      put(key, { id: "", at: "", etag: "in-parts-9", bytes: 9 });
      return new Response("<R/>");
    }
    if (method === "PUT") {
      const old = source();
      if (old === undefined) return error(404, "NoSuchVersion");
      put(key, { ...old, storageClass: headers.get("x-amz-storage-class") ?? "STANDARD" });
      return new Response("<CopyObjectResult/>");
    }
    objects[key] = [
      { id: `new-${++made}`, at: "2026-06-10T00:00:00.000Z" },
      ...(objects[key] ?? []),
    ];
    return new Response(null, { status: 204 });
  }
  const fetch: FetchLike = async (input, init) => {
    const at = new URL(String(input));
    const call = {
      method: String(init?.method),
      url: at,
      path: at.pathname + at.search,
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    return o.answers?.(call, calls.length) ?? answer(call);
  };
  const waits: number[] = [];
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  const store = connector.fileStore?.({ region: "eu-central-1", files: { bucket: "uploads" } });
  if (store === undefined) throw new Error("no store");
  const listed = async () => {
    const all: ManagedCloudFileVersion[] = [];
    for await (const one of store.versions()) all.push(one);
    return all;
  };
  return { store, listed, calls, uploads, objects, connector, waits };
}

const DAY = (day: number) => `2026-06-0${day}T00:00:00.000Z`;

describe("the files of an S3 bucket (feature 104)", () => {
  it("lists every version of every page, with its name as it is", async () => {
    const names = ["a b+c.txt", "a/žÿ 日本.png", "quote'(1)*&<x>.txt", "x\ny", "100%.txt"];
    const { listed, calls } = s3(
      Object.fromEntries(
        names.map((name) => [
          name,
          [
            { id: "v3", at: DAY(3) },
            { id: "v1", at: DAY(1), etag: "one", bytes: 5 },
          ],
        ]),
      ),
      { page: 3 },
    );
    const all = await listed();
    expect([...new Set(all.map(({ name }) => name))].sort()).toEqual([...names].sort());
    expect(all).toHaveLength(10);
    expect(calls).toHaveLength(4);
    expect(all.filter(({ name }) => name === "x\ny")).toEqual([
      { name: "x\ny", id: "v3", at: DAY(3), current: true, deletion: true, bytes: 0, checksum: "" },
      {
        name: "x\ny",
        id: "v1",
        at: DAY(1),
        current: false,
        bytes: 5,
        checksum: '"one"',
        storageClass: "STANDARD",
      },
    ]);
    expect(calls[0]?.headers.get("authorization")).toContain("/eu-central-1/s3/aws4_request");
  });

  it("copies an old version on top and deletes with a marker, and keeps every version", async () => {
    const name = "a b/ž+(1).txt";
    const { store, listed, objects, calls } = s3({
      [name]: [
        { id: "v2", at: DAY(5), etag: "two" },
        { id: "v1", at: DAY(1), etag: "one", storageClass: "STANDARD_IA" },
      ],
    });
    const [now, old] = await listed();
    if (now === undefined || old === undefined) throw new Error("no versions");
    expect(await store.putBack(old, now)).toBe("done");
    expect(objects[name]?.map(({ etag }) => etag)).toEqual(["one", "two", "one"]);
    // S3 would otherwise put the copy in its standard class.
    expect(objects[name]?.[0]?.storageClass).toBe("STANDARD_IA");
    const [back] = await listed();
    expect(await store.remove(back as ManagedCloudFileVersion)).toBe("done");
    expect(objects[name]).toHaveLength(4);
    // Never by a version's id: that would delete it for good.
    expect(calls.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual([
      "/uploads/a%20b/%C5%BE%2B%281%29.txt",
    ]);
  });

  it("leaves a file that something else wrote since the listing", async () => {
    const { store, listed, objects } = s3({
      a: [
        { id: "v2", at: DAY(5), etag: "two" },
        { id: "v1", at: DAY(1), etag: "one" },
      ],
    });
    const [now, old] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    objects.a?.unshift({ id: "v3", at: DAY(6), etag: "three" });
    expect(await store.putBack(old, now)).toBe("changed");
    expect(await store.putBack(old)).toBe("changed");
    expect(await store.remove(now)).toBe("changed");
    objects.a?.unshift({ id: "v4", at: DAY(7) });
    expect(await store.putBack(old, now)).toBe("changed");
    expect(objects.a).toHaveLength(4);
  });

  it("tries again what S3 is too busy for, also when it says so after a 200", async () => {
    const old = { name: "a", id: "v1", at: DAY(1), current: false, bytes: 1, checksum: '"one"' };
    const objects = () => ({
      a: [
        { id: "v2", at: DAY(2) },
        { id: "v1", at: DAY(1), etag: "one" },
      ],
    });
    const busy = (tries: number) =>
      [
        new Response("<Error><Code>SlowDown</Code></Error>", { status: 503 }),
        new Response("<Error><Code>InternalError</Code></Error>", { status: 200 }),
        new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", { status: 409 }),
      ][tries - 1];
    const some = s3(objects(), { answers: (_, tries) => busy(tries) });
    expect(await some.store.putBack(old)).toBe("done");
    expect(some.waits).toEqual([1000, 2000, 4000]);

    const always = s3(objects(), {
      answers: () => new Response("<Error><Code>InternalError</Code></Error>", { status: 200 }),
    });
    await expect(always.store.putBack(old)).rejects.toThrow(/S3 didn't copy the old version/);
    expect(always.calls).toHaveLength(7);

    const gone = s3(objects(), {
      answers: () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(gone.store.putBack(old)).rejects.toThrow("S3 didn't answer");
  });

  it("copies more than 5 GB in parts, with the file's properties and tags", async () => {
    const bytes = 5 * 1024 ** 3 + 1;
    const versions = () => ({ "big.mp4": [{ id: "v1", at: DAY(1), etag: "big", bytes }] });
    const { store, calls, uploads } = s3(versions());
    const old = { name: "big.mp4", id: "v1", at: DAY(1), bytes, checksum: '"big"' };
    const now = { ...old, current: true };
    expect(await store.putBack({ ...old, current: false, storageClass: "STANDARD_IA" }, now)).toBe(
      "done",
    );
    const upload = uploads.get("up-1");
    expect(upload?.parts).toHaveLength(11);
    expect(upload?.parts[0]).toBe("bytes=0-536870911");
    expect(upload?.parts.at(-1)).toBe(`bytes=${bytes - 1}-${bytes - 1}`);
    expect(upload?.headers.get("content-type")).toBe("video/mp4");
    expect(upload?.headers.get("x-amz-meta-owner")).toBe("7");
    expect(upload?.headers.get("x-amz-storage-class")).toBe("STANDARD_IA");
    expect(upload?.headers.get("x-amz-tagging")).toBe("of=a%20%26%20b");
    expect(upload?.headers.has("etag")).toBe(false);
    expect(calls.at(-1)?.body).toContain('<PartNumber>11</PartNumber><ETag>"part"</ETag>');
    expect(calls.at(-1)?.headers.get("if-match")).toBe('"big"');

    // A part that fails leaves nothing that costs storage.
    const failing = s3(versions(), {
      answers: ({ url }) =>
        url.searchParams.get("partNumber") === "3"
          ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })
          : undefined,
    });
    await expect(failing.store.putBack({ ...old, current: false }, now)).rejects.toMatchObject({
      hint: expect.stringContaining("s3:PutObject"),
    });
    expect(failing.uploads.size).toBe(0);
  });

  it("refuses a name that an address can't have, and an infrastructure without a bucket", async () => {
    const { store, calls, connector } = s3({});
    for (const name of ["a/../b", "./a", ".."]) {
      const version = { name, id: "v1", at: DAY(1), current: true, bytes: 1, checksum: "x" };
      await expect(store.putBack(version)).rejects.toThrow(/as a part of its path/);
      await expect(store.remove(version)).rejects.toThrow(/as a part of its path/);
    }
    expect(calls).toHaveLength(0);
    expect(() => connector.fileStore?.({ region: "eu-central-1", files: {} })).toThrow(
      /which bucket keeps its files/,
    );
  });

  it("names the permission that is missing", async () => {
    const { listed } = s3(
      {},
      {
        answers: () =>
          new Response("<Error><Code>AccessDenied</Code><Message>no</Message></Error>", {
            status: 403,
          }),
      },
    );
    await expect(listed()).rejects.toMatchObject({
      hint: expect.stringContaining("s3:ListBucketVersions"),
    });
  });
});
