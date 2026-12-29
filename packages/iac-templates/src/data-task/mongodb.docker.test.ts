/**
 * The data task's own program on real MongoDB 8.0 (Feature 114, Wave 4, T11413): checks, dumps,
 * loads, and copies a MongoDB database using the digest-pinned `mongo:8.0` image without ever
 * exposing credentials in process argv or leaking collection/document values in output.
 *
 * Needs Docker, so it runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { DataTaskWorld, PASSWORD } from "./__fixtures__/world";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on MongoDB: ${reason}`);

const HOOK_MS = 300_000;
const DISK = String(20 * 1024 ** 3);

function parseFields(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of line.split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return out;
}

describe.skipIf(reason !== undefined)("the data task on MongoDB 8.0", () => {
  const world = new DataTaskWorld("mongodb", "mongo80");
  const live = "live";
  const copy = "copy";

  const mongosh = (host: string, evalJs: string) =>
    world.exec(host, ["mongosh", "--quiet", "--eval", evalJs], "", {
      MONGO_PASS: PASSWORD,
    });

  const seed = (host: string, count: number) => {
    mongosh(
      host,
      `
      const conn = new Mongo("mongodb://opscrew:" + encodeURIComponent(process.env.MONGO_PASS) + "@127.0.0.1:27017/app?authSource=admin");
      const db = conn.getDB("app");
      db.dropDatabase();
      if (${count} > 0) {
        const items = [];
        for (let i = 1; i <= ${count}; i++) {
          items.push({ _id: i, name: "secret-item-" + i, note: "confidential-" + i });
        }
        db.items.insertMany(items);
        db.orders.insertMany([{ _id: 1, itemId: 1, total: 42 }, { _id: 2, itemId: 1, total: 99 }]);
      }
      `,
    );
  };

  const docCount = (host: string, coll: string) =>
    Number(
      mongosh(
        host,
        `
        const conn = new Mongo("mongodb://opscrew:" + encodeURIComponent(process.env.MONGO_PASS) + "@127.0.0.1:27017/app?authSource=admin");
        print(conn.getDB("app").getCollection(${JSON.stringify(coll)}).countDocuments({}));
        `,
      ).trim(),
    );

  const run = (job: string, env: Record<string, string> = {}) =>
    world.task({
      DATA_JOB: job,
      DATA_HOST: live,
      DATA_PORT: "27017",
      DATA_NAME: "app",
      DATA_TLS: "0",
      ...env,
    });

  beforeAll(async () => {
    if (!hasImage(IMAGES.mongodb.ref)) {
      world.pull([IMAGES.mongodb.ref]);
    }
    for (const host of [live, copy]) {
      await world.start(
        host,
        IMAGES.mongodb.ref,
        {
          MONGO_INITDB_ROOT_USERNAME: "opscrew",
          MONGO_INITDB_ROOT_PASSWORD: PASSWORD,
        },
        ["mongosh", "--quiet", "--eval", "db.runCommand({ ping: 1 }).ok"],
      );
    }
  }, HOOK_MS);

  afterAll(() => {
    world.remove();
  }, HOOK_MS);

  it("checks, dumps, loads, and copies MongoDB collections with count-only redacted output", () => {
    seed(live, 5);
    seed(copy, 9);

    const looked = run("look");
    expect(looked.status).toBe(0);
    expect(parseFields(looked.last)).toMatchObject({
      job: "look",
      app: "in",
    });

    const checked = run("check");
    expect(checked.status).toBe(0);
    expect(parseFields(checked.last)).toMatchObject({
      job: "check",
      tables: "2",
      rows: "7",
    });
    expect(checked.output).not.toContain(PASSWORD);
    expect(checked.output).not.toContain("secret-item");
    expect(checked.output).not.toContain("confidential");

    const dumped = run("dump", { DATA_FILE: "snap.archive.gz" });
    expect(dumped.status).toBe(0);
    expect(parseFields(dumped.last)).toMatchObject({
      job: "dump",
      tables: "2",
      rows: "7",
    });

    const copied = run("copy", {
      DATA_RUN: "r1",
      DATA_SOURCE_HOST: copy,
      DATA_SOURCE_PORT: "27017",
      DATA_DISK_BYTES: DISK,
    });
    expect(copied.status).toBe(0);
    expect(parseFields(copied.last)).toMatchObject({
      job: "copy",
      tables: "2",
      rows: "11",
    });
    expect(docCount(live, "items")).toBe(9);

    const loaded = run("load", {
      DATA_RUN: "r2",
      DATA_FILE: "snap.archive.gz",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: "4096",
    });
    expect(loaded.status).toBe(0);
    expect(parseFields(loaded.last)).toMatchObject({
      job: "load",
      tables: "2",
      rows: "7",
    });
    expect(docCount(live, "items")).toBe(5);
  });
});
