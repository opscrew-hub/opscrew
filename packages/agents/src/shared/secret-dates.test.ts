// When GitHub got each secret from this computer (#580).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keptSecretDate, readSecretDates, secretStored, storeDated } from "./secret-dates";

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
