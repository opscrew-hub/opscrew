/** The app's S3 bucket as a whole: what a status shows of it, and its deletion (feature 109). */
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { awsFilesBucket } from "./bucket";
import { createAwsConnector } from "./connector";

const ACCOUNT = "123456789012";
const REGION = "eu-central-1";
const NAME = awsFilesBucket(ACCOUNT, REGION, { appName: "shop", environment: "prod" });
const MARKS = { ManagedBy: "opscrew", App: "shop", Environment: "prod" };
const error = (status: number, code: string) =>
  new Response(`<Error><Code>${code}</Code><Message>${code} it is</Message></Error>`, { status });

interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

/** An account with one bucket; `answers` comes before its own. */
function account(
  o: {
    exists?: boolean;
    tags?: Record<string, string>;
    /** Each version by its id, with the file's name. */
    versions?: Record<string, string>;
    /** Uploads that nobody finished, by their id. */
    uploads?: Record<string, string>;
    answers?: (call: Call) => Response | undefined;
  } = {},
) {
  const calls: Call[] = [];
  const there = {
    exists: o.exists ?? true,
    versions: new Map(Object.entries(o.versions ?? {})),
    uploads: new Map(Object.entries(o.uploads ?? {})),
  };
  const url = (text: string) => encodeURIComponent(text).replaceAll("%20", "+");
  function s3({ method, url: at, body }: Call): Response {
    const query = at.searchParams;
    if (!there.exists) return error(404, "NoSuchBucket");
    if (query.has("tagging")) {
      const tags = Object.entries(o.tags ?? MARKS);
      if (tags.length === 0) return error(404, "NoSuchTagSet");
      return new Response(
        `<Tagging><TagSet>${tags.map(([key, value]) => `<Tag><Key>${key}</Key><Value>${value}</Value></Tag>`).join("")}</TagSet></Tagging>`,
      );
    }
    if (query.has("publicAccessBlock")) {
      const all = ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy"];
      return new Response(
        `<P>${[...all, "RestrictPublicBuckets"].map((one) => `<${one}>true</${one}>`).join("")}</P>`,
      );
    }
    if (query.has("versions")) {
      const all = [...there.versions].map(
        ([id, name]) =>
          `<Version><Key>${url(name)}</Key><VersionId>${id}</VersionId><IsLatest>true</IsLatest><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&quot;e&quot;</ETag><Size>5</Size><StorageClass>STANDARD</StorageClass></Version>`,
      );
      return new Response(
        `<ListVersionsResult><IsTruncated>false</IsTruncated>${all.join("")}</ListVersionsResult>`,
      );
    }
    if (method === "GET" && query.has("uploads")) {
      // One a page.
      const all = [...there.uploads];
      const from = all.findIndex(([id]) => id === query.get("upload-id-marker")) + 1;
      const [id, name] = all[from] ?? [];
      const more = from + 1 < all.length;
      return new Response(
        `<L><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${url(name ?? "")}</NextKeyMarker><NextUploadIdMarker>${id}</NextUploadIdMarker>` : ""}${id === undefined ? "" : `<Upload><Key>${url(name ?? "")}</Key><UploadId>${id}</UploadId></Upload>`}</L>`,
      );
    }
    if (method === "POST" && query.has("delete")) {
      for (const [, id = ""] of body.matchAll(/<VersionId>([^<]*)</g)) there.versions.delete(id);
      return new Response("<DeleteResult></DeleteResult>");
    }
    if (method === "DELETE" && query.has("uploadId")) {
      const id = query.get("uploadId") ?? "";
      const path = decodeURIComponent(at.pathname.slice(NAME.length + 2));
      if (there.uploads.get(id) !== path) return error(404, "NoSuchUpload");
      there.uploads.delete(id);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      if (there.versions.size > 0) return error(409, "BucketNotEmpty");
      there.exists = false;
      return new Response(null, { status: 204 });
    }
    return new Response(null);
  }
  const fetch: FetchLike = async (input, init) => {
    const call = {
      method: String(init?.method ?? "GET"),
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    const said = o.answers?.(call);
    if (said !== undefined) return said;
    if (call.url.hostname.startsWith("sts")) {
      return new Response(`<R><Account>${ACCOUNT}</Account><Arn>arn</Arn></R>`);
    }
    if (call.url.hostname.startsWith("monitoring")) {
      const average = call.body.includes("NumberOfObjects") ? 12 : 3 * 1024 ** 3;
      return new Response(
        `<R><member><Timestamp>2026-12-23T00:00:00Z</Timestamp><Average>1</Average></member><member><Timestamp>2026-12-24T00:00:00Z</Timestamp><Average>${average}</Average></member></R>`,
      );
    }
    if (call.url.hostname.startsWith("iam")) return new Response("<R/>");
    return s3(call);
  };
  const connector = createAwsConnector({
    fetch,
    env: { AWS_ACCESS_KEY_ID: "id", AWS_SECRET_ACCESS_KEY: "key" },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => {},
  });
  const app = { region: REGION, appName: "shop", environment: "prod" };
  const own = { components: { storage: { config: { ownName: true } } } };
  return {
    there,
    calls,
    s3Calls: () => calls.filter(({ url }) => url.pathname.startsWith(`/${NAME}`)),
    look: (more = {}) => connector.bucket?.({ ...app, target: own, ...more }),
    empty: (remove: boolean) => connector.emptyBucket?.({ ...app, name: NAME, remove }),
    store: () => connector.fileStore?.({ region: REGION, files: { bucket: NAME } }),
  };
}

describe("109 what AWS shows of the app's bucket", () => {
  it("is its marks, its guard, the app's right to it and the daily count, from reads alone", async () => {
    const { look, calls, s3Calls } = account();
    expect(await look({ access: { identity: "app-role", right: "files" } })).toEqual({
      name: NAME,
      whose: "app",
      private: true,
      reachable: true,
      bytes: 3 * 1024 ** 3,
      files: 12,
      monthlyUsd: expect.any(Number),
    });
    expect(s3Calls().every(({ method }) => method === "GET")).toBe(true);
    // Another account's bucket of that name never answers for this one.
    expect(
      s3Calls().every(({ headers }) => headers.get("x-amz-expected-bucket-owner") === ACCOUNT),
    ).toBe(true);
    expect(calls.map(({ body }) => body).join()).toContain("GetRolePolicy");
  });

  it.each([
    ["no tags", {}, "unmarked"],
    ["only some of them", { ManagedBy: "opscrew" }, "unmarked"],
    ["another app's", { ...MARKS, App: "blog" }, "other"],
    ["another environment's", { ...MARKS, Environment: "staging" }, "other"],
  ])("isn't the app's with %s", async (_what, tags, whose) => {
    expect(await account({ tags }).look()).toMatchObject({ name: NAME, whose });
  });

  it("is closed when another account has it, and nothing without one", async () => {
    const closed = account({
      answers: ({ url }) =>
        url.pathname.startsWith("/opscrew-files") ? error(403, "AccessDenied") : undefined,
    });
    expect(await closed.look()).toEqual({ name: NAME, whose: "closed" });
    expect(await account({ exists: false }).look()).toBeUndefined();
  });

  it("asks nothing for a bucket whose name only AWS knows", async () => {
    const { look, calls } = account();
    expect(await look({ target: { components: { storage: { config: {} } } } })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("is told without what AWS refuses", async () => {
    const { look } = account({
      answers: ({ url }) =>
        /^(?:monitoring|iam)/.test(url.hostname) ? error(403, "AccessDenied") : undefined,
    });
    expect(await look({ access: { identity: "app-role", right: "files" } })).toEqual({
      name: NAME,
      whose: "app",
      private: true,
    });
  });
});

describe("109 emptying the app's bucket on AWS", () => {
  const FULL = { versions: { v1: "a & <b>.txt", v2: "a & <b>.txt", v3: "c.png" } };
  const UPLOADS = { "up-1": "film/one two.mp4", "up-2": "film/one two.mp4" };

  it("counts the uploads that nobody finished", async () => {
    expect(await account({ uploads: UPLOADS }).store()?.unfinished?.()).toBe(2);
    expect(await account().store()?.unfinished?.()).toBe(0);
  });

  it("deletes every version and unfinished upload, and leaves the bucket to the plan", async () => {
    const { there, empty } = account({ ...FULL, uploads: UPLOADS });
    await empty(false);
    expect([there.versions.size, there.uploads.size, there.exists]).toEqual([0, 0, true]);
  });

  it("deletes the bucket too, and is done where an earlier run was", async () => {
    const { there, empty, s3Calls } = account({ ...FULL, uploads: UPLOADS });
    await empty(true);
    expect([there.uploads.size, there.exists]).toEqual([0, false]);
    expect(
      s3Calls().every(({ headers }) => headers.get("x-amz-expected-bucket-owner") === ACCOUNT),
    ).toBe(true);
    await empty(true);
  });

  it("goes on with a file that came in meanwhile", async () => {
    let late = false;
    const made = account({
      ...FULL,
      answers: ({ method, url }) => {
        if (method === "DELETE" && !late && url.pathname === `/${NAME}` && url.search === "") {
          late = true;
          made.there.versions.set("v9", "late.txt");
        }
        return undefined;
      },
    });
    await made.empty(true);
    expect(made.there.exists).toBe(false);
  });

  it("keeps the bucket and says why when S3 refuses a file", async () => {
    const { there, empty } = account({
      ...FULL,
      answers: ({ url }) =>
        url.searchParams.has("delete")
          ? new Response(
              "<DeleteResult><Error><Key>c.png</Key><Code>AccessDenied</Code><Message>locked</Message></Error></DeleteResult>",
            )
          : undefined,
    });
    await expect(empty(true)).rejects.toThrow(/didn't delete some of the files.*locked/);
    expect(there.exists).toBe(true);
  });
});
