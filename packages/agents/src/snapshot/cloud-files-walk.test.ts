import type { ManagedCloudFileStore, ManagedCloudFileVersion } from "@opscrew/contracts";
import {
  FILE_CASE_MOMENT,
  FILE_CASE_THROUGH,
  FILE_CASES,
  type FileCase,
  outcomeOf,
} from "@opscrew/contracts/testing";
import { describe, expect, it } from "vitest";
import { shownName, walkFiles } from "./cloud-files-walk";

/** A day of June 2026, at noon. */
const day = (of: number) => new Date(Date.UTC(2026, 5, of, 12)).toISOString();
const ASK = { moment: day(10), through: day(20), complete: true, write: true };

/**
 * A bucket that keeps versions: S3's way (a deletion is a mark, the newest version comes first) or
 * Google Cloud's (a version says until when it was the file, the oldest comes first).
 */
class Bucket implements ManagedCloudFileStore {
  readonly files = new Map<string, ManagedCloudFileVersion[]>();
  writes = 0;
  atOnce = 0;
  most = 0;
  /** Called before each write. */
  before: (name: string) => void = () => {};
  private made = 0;

  constructor(
    readonly way: "marks" | "until",
    readonly now = day(21),
  ) {}

  /** Its clock, half a second into the time of its writes. */
  async time() {
    return new Date(Date.parse(this.now) + 500).toISOString();
  }
  live(name: string) {
    const last = this.files.get(name)?.findLast(({ current }) => current);
    return last?.deletion === true ? undefined : last;
  }
  private add(name: string, at: string, checksum?: string, bytes = 1) {
    const all = (this.files.get(name) ?? []).map((one) =>
      one.current
        ? { ...one, current: false, ...(this.way === "until" ? { until: at } : {}) }
        : one,
    );
    if (checksum !== undefined || this.way === "marks") {
      all.push({
        name,
        id: `v${++this.made}`,
        at,
        current: true,
        bytes: checksum === undefined ? 0 : bytes,
        checksum: checksum ?? "",
        ...(checksum === undefined ? { deletion: true as const } : {}),
      });
    }
    this.files.set(name, all);
  }
  put(name: string, at: number | string, checksum: string, bytes?: number) {
    this.add(name, typeof at === "number" ? day(at) : at, checksum, bytes);
    return this;
  }
  delete(name: string, at: number | string) {
    this.add(name, typeof at === "number" ? day(at) : at);
    return this;
  }
  /** Each file's content now. */
  contents() {
    return Object.fromEntries(
      [...this.files.keys()].flatMap((name) => {
        const live = this.live(name);
        return live === undefined ? [] : [[name, live.checksum]];
      }),
    );
  }
  async *versions() {
    for (const all of [...this.files.values()]) {
      yield* this.way === "marks" ? all.toReversed() : all;
    }
  }
  private async write(
    name: string,
    expected: ManagedCloudFileVersion | undefined,
    act: () => void,
  ) {
    this.most = Math.max(this.most, ++this.atOnce);
    try {
      await new Promise((done) => setImmediate(done));
      this.before(name);
      if (this.live(name)?.id !== expected?.id) return "changed" as const;
      act();
      this.writes++;
      return "done" as const;
    } finally {
      this.atOnce--;
    }
  }
  putBack(version: ManagedCloudFileVersion, current?: ManagedCloudFileVersion) {
    return this.write(version.name, current, () =>
      this.add(version.name, this.now, version.checksum, version.bytes),
    );
  }
  remove(current: ManagedCloudFileVersion) {
    return this.write(current.name, current, () => this.add(current.name, this.now));
  }
}

/** `one`'s file as it is before the run; S3 alone dates an upload in parts from its beginning. */
function fileOf(one: FileCase, way: Bucket["way"]) {
  const bucket = new Bucket(way);
  const puts: string[] = [];
  for (const event of one.events) {
    if ("deleted" in event) bucket.delete("a", event.at);
    else {
      const content = "put" in event ? event.put : (puts[event.copyOf] ?? "");
      const began = "put" in event && way === "marks" ? event.began : undefined;
      bucket.put("a", began ?? event.at, content);
      puts.push(content);
    }
  }
  return bucket;
}

const scene = (way: Bucket["way"]) =>
  new Bucket(way)
    .put("changed", 1, "old", 7)
    .put("changed", 8, "then", 5)
    .put("changed", 12, "bad")
    .put("deleted", 2, "gone", 3)
    .delete("deleted", 11)
    .put("deleted-before", 2, "x")
    .delete("deleted-before", 9)
    .put("made-again", 2, "x")
    .delete("made-again", 9)
    .put("made-again", 13, "y")
    .put("new", 15, "new")
    .put("new-and-gone", 12, "z")
    .delete("new-and-gone", 13)
    .put("same", 1, "same")
    .put("untouched", 1, "u")
    .put("written-back", 1, "w", 4)
    .put("written-back", 12, "other", 4)
    .put("written-back", 14, "w", 4);
const THEN = {
  changed: "then",
  deleted: "gone",
  same: "same",
  untouched: "u",
  "written-back": "w",
};
const o = { redact: (text: string) => text };

describe.each(["marks", "until"] as const)("the files at a moment, in a bucket with %s", (way) => {
  it.each(FILE_CASES)("follow the rules Azure's task has too: a file $name", async (one) => {
    const bucket = fileOf(one, way);
    let hours = 0;
    const clock = () => {
      if (one.late === true) hours += 2;
      return hours * 60 * 60 * 1000;
    };
    const result = await walkFiles(
      bucket,
      {
        moment: one.moment ?? FILE_CASE_MOMENT,
        through: FILE_CASE_THROUGH,
        complete: one.complete ?? true,
        write: true,
      },
      { ...o, clock },
    );
    expect(outcomeOf(result)).toBe(one.is);
    expect(bucket.contents()).toEqual(one.has === undefined ? {} : { a: one.has });
  });

  it("are counted first, then put back, and a second run finds nothing left", async () => {
    const bucket = scene(way);
    const counted = await walkFiles(bucket, { ...ASK, write: false }, o);
    expect(counted).toEqual({
      found: { change: 1, back: 1, remove: 2 },
      same: 3,
      unknown: 0,
      bytes: 8,
      first: [
        { name: "changed", what: "change" },
        { name: "deleted", what: "back" },
        { name: "made-again", what: "remove" },
        { name: "new", what: "remove" },
      ],
      done: { change: 0, back: 0, remove: 0 },
      newer: 0,
      failed: 0,
      firstFailed: [],
      through: ASK.through,
    });
    expect(bucket.writes).toBe(0);
    const before = [...bucket.files.values()].flat().map(({ id }) => id);
    const result = await walkFiles(bucket, ASK, o);
    expect(result).toEqual({ ...counted, done: counted.found, undo: "2026-06-21T11:59:59.000Z" });
    expect(bucket.contents()).toEqual(THEN);
    // Every version from before is still there.
    const after = [...bucket.files.values()].flat().map(({ id }) => id);
    expect(after).toEqual(expect.arrayContaining(before));
    const again = await walkFiles(bucket, { ...ASK, through: day(22) }, o);
    expect(again).toMatchObject({ found: { change: 0, back: 0, remove: 0 }, same: 5 });
  });

  it("can be undone by the moment the result names, also what was written until the run", async () => {
    const bucket = scene(way).put("changed", "2026-06-21T11:00:00.000Z", "after the plan");
    const before = bucket.contents();
    const { undo } = await walkFiles(bucket, ASK, o);
    expect(bucket.contents()).not.toEqual(before);
    await walkFiles(bucket, { ...ASK, moment: String(undo), through: day(22) }, o);
    expect(bucket.contents()).toEqual(before);
  });

  it("are counted up to now by the cloud's clock, and a run that writes nothing has no undo", async () => {
    const bucket = scene(way).put("changed", 22, "after the cloud's now");
    const { through: _, ...ask } = ASK;
    const counted = await walkFiles(bucket, { ...ask, write: false }, o);
    expect(counted).toMatchObject({ through: await bucket.time(), newer: 1 });
    const all = await walkFiles(bucket, { ...ASK, moment: day(23), through: day(23) }, o);
    expect(all.undo).toBeUndefined();
  });

  it("leave what was written or deleted since the plan", async () => {
    const bucket = scene(way).put("changed", 21, "just now").delete("untouched", 21);
    const result = await walkFiles(bucket, ASK, o);
    expect(result).toMatchObject({ newer: 2, done: { change: 0, back: 1, remove: 2 } });
    expect(bucket.contents()).toMatchObject({ changed: "just now" });
    expect(bucket.contents()).not.toHaveProperty("untouched");
  });

  it("leave a file that something writes during the run", async () => {
    const bucket = scene(way);
    bucket.before = (name) => {
      if (name === "changed") bucket.put(name, 21, "meanwhile");
    };
    expect(await walkFiles(bucket, ASK, o)).toMatchObject({ newer: 1, failed: 0 });
    expect(bucket.contents().changed).toBe("meanwhile");
  });

  it("leave a file without a version from then when the bucket may have lost it", async () => {
    const bucket = scene(way);
    const result = await walkFiles(bucket, { ...ASK, complete: false }, o);
    expect(result.done).toMatchObject({ change: 1, back: 1 });
    expect(result.unknown).toBeGreaterThanOrEqual(1);
    expect(bucket.contents().new).toBe("new");
  });

  it("go on past one that fails; a new run does the rest", async () => {
    const bucket = scene(way);
    bucket.before = (name) => {
      if (name === "deleted") throw new Error("busy\nand more");
    };
    expect(await walkFiles(bucket, ASK, o)).toMatchObject({
      done: { change: 1, back: 0, remove: 2 },
      failed: 1,
      firstFailed: [{ name: "deleted", why: "busy?and more" }],
    });
    bucket.before = () => {};
    await walkFiles(bucket, { ...ASK, through: day(22) }, o);
    expect(bucket.contents()).toEqual(THEN);
  });
});

describe("many files", () => {
  const many = (count: number) => {
    const bucket = new Bucket("until");
    for (let index = 0; index < count; index++) {
      bucket.put(`f${index}`, 1, "old").put(`f${index}`, 12, "new");
    }
    return bucket;
  };

  it("are written a few at once, with a word on how far it is", async () => {
    const bucket = many(30_000);
    const said: string[] = [];
    const result = await walkFiles(bucket, ASK, { ...o, progress: (text) => said.push(text) });
    expect(result.done.change).toBe(30_000);
    expect(result.first).toHaveLength(10);
    expect(bucket.most).toBe(16);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Looked at 50000 versions of files and wrote \d+ files so far$/);
  });

  it("stop when every one fails, and go on from there the next time", async () => {
    const bucket = many(500);
    bucket.before = () => {
      throw new Error("denied");
    };
    const result = await walkFiles(bucket, ASK, o);
    expect(result.stopped).toBe("20 files in a row failed");
    expect(result.failed).toBeLessThan(40);
    expect(result.firstFailed).toHaveLength(10);
    bucket.before = () => {};
    expect((await walkFiles(bucket, ASK, o)).done.change).toBe(500);
  });

  it("are not counted by half: a listing that breaks off fails the count and ends a run", async () => {
    const bucket = many(100);
    const broken: ManagedCloudFileStore = {
      putBack: (version, current) => bucket.putBack(version, current),
      remove: (current) => bucket.remove(current),
      time: () => bucket.time(),
      async *versions() {
        let count = 0;
        for await (const one of bucket.versions()) {
          if (++count > 100) throw new Error("the listing broke off");
          yield one;
        }
      },
    };
    await expect(walkFiles(broken, { ...ASK, write: false }, o)).rejects.toThrow("broke off");
    const result = await walkFiles(broken, ASK, o);
    // What it had started is finished and counted.
    expect(result).toMatchObject({ stopped: "the listing broke off", done: { change: 49 } });
    expect((await walkFiles(bucket, ASK, o)).done.change).toBe(51);
  });
});

it("a name shows no control characters, and not without an end", () => {
  expect(shownName("a\u001b[2Jb\n\u202ec")).toBe("a?[2Jb??c");
  expect(shownName("x".repeat(1024))).toHaveLength(200);
  expect(shownName("ž 日本.png")).toBe("ž 日本.png");
});
