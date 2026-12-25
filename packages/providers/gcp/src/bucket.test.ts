/** The app's Cloud Storage bucket as a whole: a status, and its deletion (feature 109). */
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";

const NAME = "opscrew-files-of-the-shop";
const LABELS = { "managed-by": "opscrew", app: "shop", environment: "prod" };
const GUARD = {
  publicAccessPrevention: "enforced",
  uniformBucketLevelAccess: { enabled: true },
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

/** A project with one bucket; `answers` comes before its own. */
function project(
  o: {
    exists?: boolean;
    /** False: it is another project's. */
    ours?: boolean;
    labels?: Record<string, string>;
    guard?: unknown;
    versions?: Record<string, string>;
    uploads?: Record<string, string>;
    answers?: (method: string, url: URL) => Response | undefined;
  } = {},
) {
  const calls: { method: string; url: URL }[] = [];
  const there = {
    exists: o.exists ?? true,
    versions: new Map(Object.entries(o.versions ?? {})),
    uploads: new Map(Object.entries(o.uploads ?? {})),
  };
  const base = `/storage/v1/b/${NAME}`;
  function answer(method: string, url: URL): Response {
    const query = url.searchParams;
    if (url.hostname === "monitoring.googleapis.com") {
      const count = query.get("filter")?.includes("object_count");
      const value = count ? { int64Value: "12" } : { doubleValue: 3 * 1024 ** 3 };
      return json({ timeSeries: [{ points: [{ value }, { value: { int64Value: "1" } }] }] });
    }
    if (url.pathname === "/storage/v1/b") {
      const one = {
        name: NAME,
        labels: o.labels ?? LABELS,
        iamConfiguration: o.guard ?? GUARD,
      };
      const near = { ...one, name: `${NAME}-2` };
      return json({ items: there.exists && o.ours !== false ? [near, one] : [near] });
    }
    if (!there.exists) return json({}, 404);
    if (url.pathname === `/${NAME}` && query.has("uploads")) {
      const all = [...there.uploads];
      const from = all.findIndex(([id]) => id === query.get("upload-id-marker")) + 1;
      const [id, name = ""] = all[from] ?? [];
      const more = from + 1 < all.length;
      return new Response(
        `<L><IsTruncated>${more}</IsTruncated>${more ? `<NextKeyMarker>${encodeURIComponent(name)}</NextKeyMarker><NextUploadIdMarker>${id}</NextUploadIdMarker>` : ""}${id === undefined ? "" : `<Upload><Key>${encodeURIComponent(name)}</Key><UploadId>${id}</UploadId></Upload>`}</L>`,
      );
    }
    if (method === "DELETE" && query.has("uploadId")) {
      const id = query.get("uploadId") ?? "";
      if (there.uploads.get(id) !== decodeURIComponent(url.pathname.slice(NAME.length + 2))) {
        return json({}, 404);
      }
      there.uploads.delete(id);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === `${base}/iam`) {
      const role = "roles/storage.objectUser";
      return json({ bindings: [{ role, members: ["serviceAccount:app@shop"] }] });
    }
    if (url.pathname === `${base}/o`) {
      const items = [...there.versions].map(([generation, name]) => ({
        name,
        generation,
        timeCreated: "2026-12-01T00:00:00Z",
        size: "5",
        crc32c: "x",
      }));
      return json({ items });
    }
    if (method === "DELETE" && url.pathname.startsWith(`${base}/o/`)) {
      there.versions.delete(query.get("generation") ?? "");
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && url.pathname === base) {
      if (there.versions.size + there.uploads.size > 0) return json({}, 409);
      there.exists = false;
      return new Response(null, { status: 204 });
    }
    return o.ours === false ? json({}, 403) : json({ name: NAME });
  }
  const fetch: FetchLike = async (input, init) => {
    const call = { method: String(init?.method ?? "GET"), url: new URL(String(input)) };
    calls.push(call);
    return o.answers?.(call.method, call.url) ?? answer(call.method, call.url);
  };
  const connector = createGcpConnector({
    fetch,
    env: { GOOGLE_OAUTH_ACCESS_TOKEN: "token", GOOGLE_CLOUD_PROJECT: "shop" },
    redactor: { addLiteral() {}, redact: (text) => text, redactDeep: (value) => value },
    sleep: async () => {},
  });
  const app = { region: "europe-west1", appName: "Shop", environment: "prod" };
  return {
    there,
    calls,
    look: (more = {}) =>
      connector.bucket?.({ ...app, target: { components: {} }, name: NAME, ...more }),
    empty: (remove: boolean) => connector.emptyBucket?.({ ...app, name: NAME, remove }),
    store: () => connector.fileStore?.({ region: app.region, files: { bucket: NAME } }),
  };
}

describe("109 what Google Cloud shows of the app's bucket", () => {
  const access = { identity: "serviceAccount:app@shop", right: "roles/storage.objectUser" };

  it("is its labels, its guard, the app's right to it and the daily count, from reads", async () => {
    const { look, calls } = project();
    expect(await look({ access })).toEqual({
      name: NAME,
      whose: "app",
      private: true,
      reachable: true,
      bytes: 3 * 1024 ** 3,
      files: 12,
      monthlyUsd: expect.any(Number),
    });
    expect(calls.every(({ method }) => method === "GET")).toBe(true);
  });

  it("isn't the app's without the labels, and one can be open or out of the app's reach", async () => {
    expect(await project({ labels: {} }).look()).toMatchObject({ whose: "unmarked" });
    expect(await project({ labels: { ...LABELS, app: "blog" } }).look()).toMatchObject({
      whose: "unmarked",
    });
    const open = project({ guard: { publicAccessPrevention: "inherited" } });
    expect(
      await open.look({ access: { ...access, identity: "serviceAccount:other@shop" } }),
    ).toMatchObject({ private: false, reachable: false });
  });

  it("is closed in another project, and nothing without one", async () => {
    expect(await project({ ours: false }).look()).toEqual({ name: NAME, whose: "closed" });
    expect(await project({ exists: false }).look()).toBeUndefined();
  });

  it("is told without what Google refuses", async () => {
    const { look } = project({
      answers: (_method, url) =>
        url.hostname.startsWith("monitoring") || url.pathname.endsWith("/iam")
          ? json({}, 403)
          : undefined,
    });
    expect(await look({ access })).toEqual({ name: NAME, whose: "app", private: true });
  });
});

describe("109 emptying the app's bucket on Google Cloud", () => {
  const FULL = {
    versions: { "1": "a/b c.txt", "2": "a/b c.txt", "3": "d.png" },
    uploads: { "up-1": "film/one two.mp4", "up-2": "e.bin" },
  };

  it("counts the uploads that nobody finished", async () => {
    expect(await project(FULL).store()?.unfinished?.()).toBe(2);
    expect(await project().store()?.unfinished?.()).toBe(0);
  });

  it("deletes every version and unfinished upload, and the bucket only when asked to", async () => {
    const kept = project(FULL);
    await kept.empty(false);
    expect([kept.there.versions.size, kept.there.uploads.size]).toEqual([0, 0]);
    expect(kept.there.exists).toBe(true);
    const gone = project(FULL);
    await gone.empty(true);
    expect(gone.there.exists).toBe(false);
    await gone.empty(true);
  });

  it("keeps the bucket and names the permission when Google refuses a file", async () => {
    const { there, empty } = project({
      ...FULL,
      answers: (method, url) =>
        method === "DELETE" && url.pathname.includes("/o/") ? json({}, 403) : undefined,
    });
    await expect(empty(true)).rejects.toMatchObject({
      message: expect.stringContaining("didn't delete some of the files"),
      hint: expect.stringContaining("storage.objects.delete"),
    });
    expect(there.exists).toBe(true);
  });
});
