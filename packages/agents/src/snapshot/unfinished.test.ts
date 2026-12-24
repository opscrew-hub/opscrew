import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UnfinishedService } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SH_AVAILABLE } from "./__fixtures__/server";
import { takeHoldLines } from "./unfinished";

const EARLIER: UnfinishedService[] = [
  { server: "data", service: "db", mark: "copy", at: "20261107T120000Z" },
];
const ALL: UnfinishedService[] = [
  ...EARLIER,
  { server: "app", service: "cache", mark: "began", at: "20261108T120000Z" },
];

describe.skipIf(!SH_AVAILABLE)("the hold a restore takes (093)", () => {
  let dir = "";
  const held = () => readFileSync(join(dir, ".snapshots", ".held"), "utf8");
  const take = (hold: string, earlier = EARLIER) =>
    spawnSync("sh", ["-c", takeHoldLines(hold, earlier, ALL, { game: true })], { cwd: dir }).status;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-hold-"));
    mkdirSync(join(dir, ".snapshots"));
    writeFileSync(join(dir, ".snapshots", ".held"), "restore\ngame\ndata:db=20261107T120000Z\n");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names every service once it is taken", () => {
    expect(take(": > .snapshots/.held")).toBe(0);
    expect(held()).toBe("restore\ngame\ndata:db=20261107T120000Z\napp:cache@20261108T120000Z\n");
  });

  it.each([
    ["fails", "exit 3", 3],
    ["is cut off", "kill -TERM $$", 143],
  ])(
    "puts the names back when an older snapshot.sh emptied the hold and %s",
    (_what, end, code) => {
      expect(take(`: > .snapshots/.held; ${end}`)).toBe(code);
      expect(held()).toBe("restore\ngame\ndata:db=20261107T120000Z\n");
    },
  );

  it("leaves another's hold as it is", () => {
    const rotation = `rotation ${"a".repeat(64)}\n`;
    writeFileSync(join(dir, ".snapshots", ".held"), rotation);
    expect(take("exit 1")).toBe(1);
    expect(held()).toBe(rotation);
  });
});
