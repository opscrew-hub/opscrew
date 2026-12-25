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
function render(
  bucket: boolean,
  days?: number,
  more: { fileRules?: { yours: boolean }; stateResources?: string[] } = {},
) {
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
    ...more,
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

  it("are known since the bucket keeps them as OpsCrew's rule says, and anew for another bucket", () => {
    expect(render(true).get("storage.tf")).toContain("triggers_replace = aws_s3_bucket.uploads.id");
    expect(render(true).get("outputs.tf")).toContain("since  = terraform_data.files_since.output");
  });

  it("are the user's to end where the bucket has a rule of theirs, which stays", () => {
    const files = render(true, 7, {
      fileRules: { yours: true },
      stateResources: [
        "aws_s3_bucket_lifecycle_configuration.uploads",
        "terraform_data.files_since",
      ],
    });
    const storage = files.get("storage.tf") ?? "";
    expect(storage).toContain('resource "aws_s3_bucket_versioning" "uploads"');
    expect(storage).not.toContain('resource "aws_s3_bucket_lifecycle_configuration"');
    // One of OpsCrew's from before leaves the state, never S3: the user's is in it.
    expect(storage.match(/from = .*/g)).toEqual([
      "from = aws_s3_bucket_lifecycle_configuration.uploads",
      "from = terraform_data.files_since",
    ]);
    expect(storage.match(/destroy = false/g)).toHaveLength(2);
    expect(files.get("outputs.tf")).toContain('output "files_rules" {\n  value = "yours"\n}');
    expect(files.get("outputs.tf")).toContain("own_rules = true");
    expect(files.get("outputs.tf")).not.toMatch(/files_kept_days|files_since/);
    const first = render(true, 7, { fileRules: { yours: true }, stateResources: [] });
    expect(first.get("storage.tf")).not.toContain("removed {");
  });

  it("change nothing for an app without a bucket", () => {
    const files = render(false);
    expect(files.has("storage.tf")).toBe(false);
    expect([...files.values()].join("\n")).not.toMatch(
      /files_kept_days|files_since|output "files"/,
    );
  });
});

interface Stored {
  id: string;
  at: string;
  etag?: string;
  bytes?: number;
  storageClass?: string;
  /** The size of its first part, for a file uploaded in parts. */
  part?: number;
}
type Call = { method: string; url: URL; path: string; headers: Headers; body: string };

/** S3 with one bucket that keeps versions, newest first. `answers` comes before its own. */
function s3(
  objects: Record<string, Stored[]>,
  o: {
    page?: number;
    answers?: (call: Call, tries: number) => Response | undefined;
    /** Does what is asked, and the connection breaks before the answer. */
    lose?: (call: Call) => boolean;
  } = {},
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
    if (method === "HEAD" && !query.has("versionId")) {
      if (live === undefined) return new Response(null, { status: 404 });
      return new Response(null, {
        headers: { etag: `"${live.etag}"`, "content-length": String(live.bytes ?? 1) },
      });
    }
    if (method === "HEAD") {
      const old = objects[key]?.find(({ id }) => id === query.get("versionId"));
      const size = query.has("partNumber") ? old?.part : old?.bytes;
      return new Response(null, {
        headers: {
          "content-length": String(size ?? 1),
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
      // As S3 is known to make it: from its parts' content, so the same parts give the same one.
      const { parts = [] } = uploads.get(uploadId ?? "") ?? {};
      const whole = Object.values(objects)
        .flat()
        .find((one) => one.part !== undefined && parts[0] === `bytes=0-${one.part - 1}`);
      const bytes = Number(parts.at(-1)?.split("-").at(-1)) + 1;
      put(key, { id: "", at: "", etag: whole?.etag ?? `cut-${parts.length}`, bytes });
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
    const said = o.answers?.(call, calls.length) ?? answer(call);
    if (o.lose?.(call) === true) throw new TypeError("fetch failed");
    said.headers.set("date", "Wed, 10 Jun 2026 00:00:07 GMT");
    return said;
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

  const MIB = 1024 ** 2;
  /** `a`, once uploaded in parts of 8 MB and replaced since. */
  const inParts = (more: Partial<Stored> = {}) => ({
    a: [
      { id: "v2", at: DAY(5), etag: "two" },
      { id: "v1", at: DAY(1), etag: "sum-3", bytes: 20 * MIB, part: 8 * MIB, ...more },
    ],
  });

  it("copies a file that was uploaded in parts in the same parts, so that it counts as the same", async () => {
    const { store, listed, uploads } = s3(inParts());
    const [now, old] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    expect(await store.putBack(old, now)).toBe("done");
    expect(uploads.get("up-1")?.parts).toEqual([
      `bytes=0-${8 * MIB - 1}`,
      `bytes=${8 * MIB}-${16 * MIB - 1}`,
      `bytes=${16 * MIB}-${20 * MIB - 1}`,
    ]);
    expect((await listed())[0]).toMatchObject({ checksum: old.checksum, bytes: old.bytes });
  });

  it("copies it at once when its parts had different sizes", async () => {
    const { store, listed, uploads, calls } = s3(inParts({ part: 5 * MIB }));
    const [now, old] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    expect(await store.putBack(old, now)).toBe("done");
    expect(uploads.size).toBe(0);
    expect(calls.at(-1)?.headers.has("x-amz-copy-source")).toBe(true);
  });

  it("begins a copy in parts again when S3 says that another write got in its way", async () => {
    let conflicts = 0;
    const { store, listed, calls } = s3(inParts(), {
      answers: ({ method, url }) =>
        method === "POST" && url.searchParams.has("uploadId") && conflicts++ === 0
          ? new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", { status: 409 })
          : undefined,
    });
    const [now, old] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
    expect(await store.putBack(old, now)).toBe("done");
    const begun = calls.filter(({ url }) => url.searchParams.has("uploads"));
    expect(begun).toHaveLength(2);
    // The first is given up, which leaves nothing that costs storage.
    expect(calls.filter(({ method }) => method === "DELETE")).toHaveLength(1);
  });

  it("says when parts of a copy that it gave up stay in the bucket", async () => {
    for (const code of ["AccessDenied", "PreconditionFailed"]) {
      const { store, listed } = s3(inParts(), {
        answers: ({ method, url }) =>
          method === "DELETE"
            ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })
            : method === "POST" && url.searchParams.has("uploadId")
              ? new Response(`<Error><Code>${code}</Code></Error>`, {
                  status: code === "AccessDenied" ? 403 : 412,
                })
              : undefined,
      });
      const [now, old] = (await listed()) as [ManagedCloudFileVersion, ManagedCloudFileVersion];
      await expect(store.putBack(old, now)).rejects.toThrow(/parts of the copy.* cost storage/);
    }
  });

  it("asks S3 no more than seven times for one copy that always meets another write", async () => {
    const { store, listed, calls } = s3(
      { a: [{ id: "v1", at: DAY(1), etag: "old" }] },
      {
        answers: ({ method }) =>
          method === "PUT"
            ? new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", {
                status: 409,
              })
            : undefined,
      },
    );
    const [old] = (await listed()) as [ManagedCloudFileVersion];
    await expect(store.putBack(old)).rejects.toThrow(/S3 didn't copy the old version/);
    expect(calls.filter(({ method }) => method === "PUT")).toHaveLength(7);
  });

  it("knows its own write after the answer to it was lost", async () => {
    const objects = {
      ...inParts(),
      b: [
        { id: "v2", at: DAY(5), etag: "two" },
        { id: "v1", at: DAY(1), etag: "one" },
      ],
      c: [{ id: "v1", at: DAY(5), etag: "new" }],
    };
    const lost = new Set<string>();
    const { store, listed } = s3(objects, {
      lose: ({ method, url }) => {
        const write =
          (method === "PUT" && url.search === "") ||
          (method === "DELETE" && url.search === "") ||
          (method === "POST" && url.searchParams.has("uploadId"));
        if (!write || lost.has(url.pathname)) return false;
        lost.add(url.pathname);
        return true;
      },
    });
    const all = await listed();
    const [a2, a1, b2, b1, c] = all as [
      ManagedCloudFileVersion,
      ManagedCloudFileVersion,
      ManagedCloudFileVersion,
      ManagedCloudFileVersion,
      ManagedCloudFileVersion,
    ];
    expect(await store.putBack(a1, a2)).toBe("done");
    expect(await store.putBack(b1, b2)).toBe("done");
    expect(await store.remove(c)).toBe("done");
    expect(lost.size).toBe(3);
  });

  it("says the time by S3's clock", async () => {
    expect(await s3({}).store.time()).toBe("2026-06-10T00:00:07.000Z");
  });

  it("tells a lifecycle rule of the user's from its own", async () => {
    const look = (answer: Response) => {
      const { connector, calls } = s3({}, { answers: () => answer });
      const own = connector.fileRules?.({
        region: "eu-central-1",
        appName: "shop",
        environment: "prod",
        target: {},
        outputs: { uploads_bucket_name: "uploads" },
      });
      return { own, calls };
    };
    const rules = (...ids: string[]) =>
      new Response(
        `<LifecycleConfiguration>${ids.map((id) => `<Rule><ID>${id}</ID></Rule>`).join("")}</LifecycleConfiguration>`,
      );
    const { own, calls } = look(rules("old-versions"));
    expect(await own).toEqual({ yours: false });
    expect(calls[0]?.path).toBe("/uploads?lifecycle=");
    expect(await look(rules("archive")).own).toEqual({ yours: true });
    expect(await look(rules("old-versions", "archive")).own).toEqual({ yours: true });
    // A rule can have no id of its own.
    expect(await look(new Response("<L><Rule><Status>Enabled</Status></Rule></L>")).own).toEqual({
      yours: true,
    });
    const none = new Response("<Error><Code>NoSuchLifecycleConfiguration</Code></Error>", {
      status: 404,
    });
    expect(await look(none).own).toEqual({ yours: false });
    await expect(
      look(new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })).own,
    ).rejects.toMatchObject({ hint: expect.stringContaining("s3:GetLifecycleConfiguration") });
  });

  it("gives an address that reads one version of a file, and asks S3 nothing", () => {
    const { store, calls } = s3({});
    const version = { id: "v+1", at: DAY(1), current: true, bytes: 1, checksum: "x" };
    const read = store.open?.({ ...version, name: "a b/c.txt" });
    const url = new URL(read?.url ?? "");
    expect(url.pathname).toBe("/uploads/a%20b/c.txt");
    expect(url.searchParams.get("versionId")).toBe("v+1");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(read?.headers).toEqual({});
    expect(store.open?.({ ...version, name: "a b/c.txt", id: "v2" }).url).not.toBe(read?.url);
    expect(calls).toHaveLength(0);
    expect(() => store.open?.({ ...version, name: "a/../b" })).toThrow(/as a part of its path/);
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
