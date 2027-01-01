import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { newerVersions, pinsInSource, withTimeout } from "../scripts/outdated-pins-lib";
import {
  addEarlierPins,
  pinnedAs,
  SERVICE_PINS,
  setLinePin,
  versionInside,
} from "../scripts/service-pins-lib";
import { SERVICE_SPECS } from "./catalog";
import { EARLIER_PINS } from "./catalog/earlier-pins";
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

  it("tells a database's patch from its next release, however many numbers its versions have", () => {
    const line = (key: string) => SERVICE_PINS[key]?.line;
    const tags = ["17-alpine", "17.13-alpine", "17.13-alpine3.23", "18-alpine", "18.2-alpine"];
    expect(newerVersions("17.12-alpine", tags, line("postgres"))).toEqual({
      patch: "17.13-alpine",
      newest: "18.2-alpine",
    });
    for (const next of ["8.4.14", "8.4.13.2", "8.4.14.1"]) {
      expect(newerVersions("8.4.13.1", ["8", "8.4", "8.4.13", next], line("mysql"))).toEqual({
        patch: next,
      });
    }
    expect(newerVersions("8.4.13.1", ["8.4.13", "9.7", "9.7.1"], line("mysql"))).toEqual({
      newest: "9.7.1",
    });
    for (const [key, now, patch, newest] of [
      ["mariadb", "12.3.4", "12.3.5", "12.4.1"],
      ["mongodb", "8.0.40", "8.0.41", "8.3.2"],
      ["valkey", "8.1.13-alpine", "8.1.14-alpine", "9.0.1-alpine"],
    ] as const) {
      expect(newerVersions(now, [patch, newest], line(key))).toEqual({ patch, newest });
    }
  });

  it("finds nothing when the pin is the newest", () => {
    expect(newerVersions("1.2.3", ["1.2.2", "1.2.3"])).toEqual({});
  });
});

describe("the services' images", () => {
  const ref = (name: string, hex: string) => `${name}@sha256:${hex.repeat(64)}`;

  it("names every image of the catalog's services", () => {
    const images = [...SERVICE_SPECS.map(({ image }) => image), "pgvector", "postgis"];
    expect(Object.keys(SERVICE_PINS).sort()).toEqual([...new Set<string>(images)].sort());
  });

  it("reads the version inside from where each image has it", () => {
    const env = (...Env: string[]) => ({ config: { Env } });
    expect(
      versionInside(
        "pgvector",
        "1.0.0-pg17-trixie",
        env("PG_MAJOR=17", "PG_VERSION=17.12-1.pgdg13+1"),
      ),
    ).toBe("17.12");
    expect(
      versionInside("mysql", "8.4", env("MYSQL_MAJOR=8.4", "MYSQL_VERSION=8.4.13.1-1.el9")),
    ).toBe("8.4.13.1");
    expect(versionInside("mariadb", "12.3", env("MARIADB_VERSION=1:12.3.4+maria~ubu2404"))).toBe(
      "12.3.4",
    );
    expect(
      versionInside(
        "neo4j",
        "2026.09-community",
        env("NEO4J_TARBALL=neo4j-community-2026.09.0-unix.tar.gz"),
      ),
    ).toBe("2026.09.0");
    const label = { config: { Labels: { "org.opencontainers.image.version": "2.15.4" } } };
    expect(versionInside("nats", "2.15-alpine", label)).toBe("2.15.4");
    const built = { history: [{ created_by: "ENV X" }, { created_by: "ARG VERSION=26.3.77.6" }] };
    expect(versionInside("clickhouse", "26.3", built)).toBe("26.3.77.6");
    expect(versionInside("kafka", "4.3.2", {})).toBe("4.3.2");
    expect(() => versionInside("postgres", "17-alpine", {})).toThrow("doesn't say its version");
  });

  it("finds the tag a replaced image was pinned under, whatever was typed since", () => {
    const committed = `postgres: {\n ref: "${ref("postgres:17.12-alpine", "a")}",\n}, x: "${ref("postgis/postgis:17", "b")}"`;
    expect(pinnedAs(committed, "postgres", "a".repeat(64))).toBe(ref("postgres:17.12-alpine", "a"));
    expect(pinnedAs(committed, "postgres")).toBe(ref("postgres:17.12-alpine", "a"));
    expect(pinnedAs(committed, "postgres", "b".repeat(64))).toBeUndefined();
  });

  it("adds a replaced image to the list once, and keeps the line's pin current", () => {
    const list = readFileSync(
      fileURLToPath(new URL("./catalog/earlier-pins.ts", import.meta.url)),
      "utf8",
    );
    const pin = { ref: ref("postgres:17.12-alpine", "a"), version: "17.12" };
    const once = addEarlierPins(list, [pin], "2027-02-01");
    expect(once).toContain(
      `  // Replaced on 2027-02-01.\n  {\n    ref: "${pin.ref}",\n    version: "17.12",\n  },\n];`,
    );
    expect(once.indexOf(pin.ref)).toBeLessThan(once.indexOf("export const LINE_PINS"));
    expect(addEarlierPins(once, [pin], "2027-02-02")).toBe(once);
    // The same image under another tag is there already.
    const known = EARLIER_PINS[0] as (typeof EARLIER_PINS)[number];
    const again = { ...known, ref: known.ref.replace(/:[^@]+@/, ":other@") };
    expect(addEarlierPins(list, [again], "2027-02-01")).toBe(list);

    const line = { ref: ref("rabbitmq:4.3", "c"), version: "4.3.10" };
    const moved = setLinePin(list, line);
    expect(moved).toContain(`  {\n    ref: "${line.ref}",\n    version: "4.3.10",\n  },\n`);
    expect(moved).not.toContain('version: "4.3.9"');
    expect(moved.length).toBe(list.length + 1);
    expect(setLinePin(moved, line)).toBe(moved);
    expect(setLinePin(list, pin)).toBe(list);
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
