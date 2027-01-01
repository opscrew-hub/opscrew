// When GitHub got each secret from this computer (#580).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  endStoreMove,
  keepStoreVersion,
  keptSecretDate,
  keptStoreVersion,
  keptStoreVersions,
  laterSecretDates,
  readSecretDates,
  secretStored,
  storeDated,
} from "./secret-dates";

const PLACE = { name: "OPSCREW_APP_ENV" };

/** A repository whose secret something else may store too. */
class Repository {
  owner = "acme";
  repo = "shop";
  updatedAt: string | undefined;
  private seconds = 0;
  readonly api = { actionsSecretUpdatedAt: async () => this.updatedAt };
  readonly write = async () => {
    this.updatedAt = `2026-12-25T10:00:0${++this.seconds}Z`;
  };
}

describe("storeDated", () => {
  let paths: { projectHomeDir: string };
  beforeEach(async () => {
    paths = { projectHomeDir: await mkdtemp(join(tmpdir(), "opscrew-dates-")) };
  });
  afterEach(() => rm(paths.projectHomeDir, { recursive: true, force: true }));
  const kept = async (github: Repository) =>
    keptSecretDate(await readSecretDates(paths), github, PLACE)?.updatedAt;

  it("keeps the date whatever the letter case of the repository's name", async () => {
    const github = new Repository();
    await storeDated(paths, github, PLACE, "a", github.write);
    Object.assign(github, { owner: "Acme", repo: "Shop" });
    expect(await kept(github)).toBe(github.updatedAt);
    expect(await secretStored(paths, github, PLACE, "a")).toBe(true);
  });

  it("of settings from the server: keeps none while it had none", async () => {
    const github = new Repository();
    await github.write();
    await storeDated(paths, github, PLACE, "a", github.write, { fromServer: true });
    expect(await kept(github)).toBeUndefined();
  });

  it("of settings from the server: a new date only when nothing else stored the secret since", async () => {
    const github = new Repository();
    await storeDated(paths, github, PLACE, "a", github.write);
    await storeDated(paths, github, PLACE, "b", github.write, { fromServer: true });
    const mine = github.updatedAt;
    expect(await kept(github)).toBe(mine);
    // Another computer's.
    await github.write();
    await storeDated(paths, github, PLACE, "c", github.write, { fromServer: true });
    expect(await kept(github)).toBe(mine);
    expect(await secretStored(paths, github, PLACE, "c")).toBe(false);
  });
});

describe("the store's version during a move to another server (#774, D12)", () => {
  let paths: { projectHomeDir: string };
  beforeEach(async () => {
    paths = { projectHomeDir: await mkdtemp(join(tmpdir(), "opscrew-dates-")) };
  });
  afterEach(() => rm(paths.projectHomeDir, { recursive: true, force: true }));
  const set = (letter: string, minute: number) => ({
    version: letter.repeat(16),
    updatedAt: `2026-12-25T10:0${minute}:00Z`,
  });
  const [OLD, NEW, NEXT] = [set("a", 0), set("b", 1), set("c", 2)];
  const text = async () => JSON.stringify(await readSecretDates(paths));
  const onNew = { onNewServer: true };

  it("keeps the old server's aside, however often the new one is written", async () => {
    await keepStoreVersion(paths, OLD);
    await keepStoreVersion(paths, NEW, onNew);
    await keepStoreVersion(paths, NEXT, onNew);
    expect(await keptStoreVersion(paths)).toBe(NEXT.version);
    expect(await keptStoreVersions(paths)).toEqual([NEXT.version, OLD.version]);
  });

  it("puts it back on an abort and drops it at the finish, once", async () => {
    for (const [stays, left] of [
      ["old", OLD],
      ["new", NEW],
    ] as const) {
      await keepStoreVersion(paths, OLD);
      const before = await text();
      await keepStoreVersion(paths, NEW, onNew);
      for (let run = 0; run < 2; run++) {
        await endStoreMove(paths, stays);
        expect(await keptStoreVersions(paths)).toEqual([left.version]);
      }
      if (stays === "old") expect(await text()).toBe(before);
    }
  });

  it("keeps nothing after an abort when it knew no version of the old server's", async () => {
    await keepStoreVersion(paths, NEW, onNew);
    await keepStoreVersion(paths, NEXT, onNew);
    expect(await keptStoreVersions(paths)).toEqual([NEXT.version]);
    await endStoreMove(paths, "old");
    expect(await keptStoreVersions(paths)).toEqual([]);
    // The finish keeps the new server's.
    await keepStoreVersion(paths, NEW, onNew);
    await endStoreMove(paths, "new");
    expect(await keptStoreVersions(paths)).toEqual([NEW.version]);
  });

  it("goes through the recovery copy with both versions of one state", async () => {
    await keepStoreVersion(paths, OLD);
    const before = await text();
    await keepStoreVersion(paths, NEW, onNew);
    const during = await text();
    expect(JSON.parse(laterSecretDates(during, before))).toEqual(JSON.parse(during));
    expect(JSON.parse(laterSecretDates(during, undefined))).toEqual(JSON.parse(during));
    // An older copy during the move takes neither away.
    expect(JSON.parse(laterSecretDates(before, during))).toEqual(JSON.parse(during));
    await endStoreMove(paths, "new");
    const after = await text();
    expect(JSON.parse(laterSecretDates(after, during))).toEqual(JSON.parse(after));
  });
});
