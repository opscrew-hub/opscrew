import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { newerVersions, pinsInSource, withTimeout } from "../scripts/outdated-pins-lib";
import { IMAGES } from "./pins";

const DIGEST = "a".repeat(64);
const OTHER = "b".repeat(64);
const COMMIT = "c".repeat(40);

describe("pinsInSource", () => {
  it("lists each image and action once, with every file that names it", () => {
    const pins = pinsInSource([
      { path: "a.ts", text: `ref: "ghcr.io/acme/app:1.2.3@sha256:${DIGEST}"` },
      {
        path: "b.ts",
        text: [
          `x("ghcr.io/acme/app:1.2.3@sha256:${DIGEST}", 'redis:8.10.5-alpine@sha256:${OTHER}')`,
          `"actions/cache/restore@${COMMIT} # v5.0.1"`,
        ].join("\n"),
      },
    ]);
    expect(pins).toEqual([
      {
        kind: "image",
        repo: "ghcr.io/acme/app",
        tag: "1.2.3",
        pinned: DIGEST,
        files: ["a.ts", "b.ts"],
      },
      { kind: "image", repo: "redis", tag: "8.10.5-alpine", pinned: OTHER, files: ["b.ts"] },
      { kind: "action", repo: "actions/cache", tag: "v5.0.1", pinned: COMMIT, files: ["b.ts"] },
    ]);
  });

  it("leaves out a digest that is not pinned in full", () => {
    expect(pinsInSource([{ path: "a.ts", text: '"redis:8@sha256:abc" "redis:8"' }])).toEqual([]);
  });
});

describe("newerVersions", () => {
  it("tells a patch of the same line from the newest release", () => {
    expect(newerVersions("2.11.7", ["2.11.6", "2.11.9", "2.11.10", "2.12.0", "3.0.0"])).toEqual({
      patch: "2.11.10",
      newest: "3.0.0",
    });
    expect(newerVersions("v1.55.0", ["v1.55.0", "v1.55.1"])).toEqual({ patch: "v1.55.1" });
  });

  it("compares only the same variant, and never a release candidate", () => {
    const tags = ["8.10.4", "8.10.5-alpine", "8.10.6-rc1-alpine", "8.10.9-trixie"];
    expect(newerVersions("8.10.2-alpine", tags)).toEqual({ patch: "8.10.5-alpine" });
  });

  it("takes a tag of one or two numbers as the line itself", () => {
    expect(newerVersions("8.4", ["8.4", "9.0", "8.4.13"])).toEqual({ newest: "9.0" });
    expect(newerVersions("17-alpine", ["17-alpine", "18-alpine"])).toEqual({
      newest: "18-alpine",
    });
  });

  it("lets a date in the tag move with the patch", () => {
    const next = "1.19.7-erlang-28.5.0.11-debian-bookworm-20261221-slim";
    expect(newerVersions("1.19.7-erlang-28.5.0.10-debian-bookworm-20261218-slim", [next])).toEqual({
      patch: next,
    });
  });

  it("finds nothing when the pin is the newest", () => {
    expect(newerVersions("1.2.3", ["1.2.2", "1.2.3"])).toEqual({});
  });
});

describe("images pinned a second time by a provider package", () => {
  // Provider packages cannot import this one, so each repeats the pins it needs.
  const copies = ["../../providers/aws/src/ec2-db.ts", "../../providers/azure/src/server.ts"];
  const known = new Map(
    Object.values(IMAGES).map(({ ref }) => {
      const [name = "", digest] = ref.split("@");
      return [name, digest];
    }),
  );

  it.each(copies)("%s has the digests of pins.ts", (path) => {
    const text = readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
    const pins = pinsInSource([{ path, text }]);
    expect(pins.length).toBeGreaterThan(0);
    for (const { repo, tag, pinned } of pins) {
      expect(known.get(`${repo}:${tag}`), `${repo}:${tag}`).toBe(`sha256:${pinned}`);
    }
  });
});

describe("withTimeout", () => {
  it("gives up on an answer that never comes, naming the address", async () => {
    const silent = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    await expect(withTimeout(silent, 20)("https://registry.example.com/v2/?n=1")).rejects.toThrow(
      "registry.example.com/v2/ did not answer within 0.02 seconds.",
    );
  });

  it("passes the request and the answer on, and names an address it can't reach", async () => {
    const seen: RequestInit[] = [];
    const answers = (async (_input: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response("ok");
    }) as typeof fetch;
    const init = { headers: { Accept: "application/json" } };
    expect(await (await withTimeout(answers, 1000)("https://example.com/a", init)).text()).toBe(
      "ok",
    );
    expect(seen[0]).toMatchObject(init);
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(withTimeout(down, 1000)("https://example.com/a")).rejects.toThrow(
      "example.com/a could not be reached (fetch failed).",
    );
  });
});
