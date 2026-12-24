/**
 * A lost server's data, back from its copy off the server (feature 105, US2; FR-10503, FR-10504).
 * Every test starts at the command, and what the app found at its first start on the new server is
 * what the world's `starts` says. SC-10502: each row of the plan's table of failures runs the
 * command again.
 */
import { existsSync } from "node:fs";
import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import { generateAgeIdentity } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import { writePromotion } from "../promote/record";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { BUILT_IMAGE } from "../testing";
import { caught, crashAfter, crashOn } from "./__fixtures__/assert";
import { abort, broken, expectUntouched, finish, planOf, snapshot } from "./__fixtures__/lost";
import {
  type CopiesWorld,
  type CopiesWorldOptions,
  copiesWorld,
  NEWEST,
  OLDER,
} from "./__fixtures__/lost-copies";
import { isServerLostRequest } from "./lost";
import { runRetarget } from "./run";

const DATA = `db of ${NEWEST}`;
const NO_ANSWER = { exitCode: 255, stdout: "", stderr: "Connection timed out" };

/** The world with two copies in the bucket, and the app's server lost with its database. */
async function world(options: CopiesWorldOptions = {}): Promise<CopiesWorld> {
  const w = await copiesWorld(options);
  w.put(OLDER);
  w.put(NEWEST);
  return w;
}

/** The same, with the app's own kept files on the lost server too. */
const withFiles = (plan: Parameters<NonNullable<CopiesWorldOptions["change"]>>[0]) => ({
  ...plan,
  storage: { ...plan.storage, files: { dir: "uploads" } } as DeployPlan["storage"],
});

const lostAsks = (w: CopiesWorld) => w.handler.requests.filter(isServerLostRequest);
const newHost = (w: CopiesWorld) => w.hosts.host(w.newServer.ipv4);

/** The app runs on `data`, which it found at its only start, and nothing holds it any more. */
function expectBack(w: CopiesWorld, data = DATA): void {
  expect(w.starts).toEqual([data]);
  expect(newHost(w)).toMatchObject({ app: true, caddy: true, db: data });
  expect(w.held()).toBe(false);
  expect(w.touched).toEqual([]);
}

/** The app is off on the new server, no deploy starts it, and it never ran. */
function expectOff(w: CopiesWorld): void {
  expect(w.starts).toEqual([]);
  expect(newHost(w)).toMatchObject({ app: false, marker: "waiting" });
}

describe.skipIf(!SH_AVAILABLE)("a lost server's copy", () => {
  it("is back before the app's first start, and the key never leaves this computer", async () => {
    const w = await world({ change: withFiles });
    await w.begin();
    const [first, ...more] = lostAsks(w);
    expect(more).toEqual([]);
    expect(first?.details).toContain(`from the copy ${NEWEST}`);
    expect(first?.details).toContain("Everything after that is lost");
    expect(first?.details).toMatch(/SHA-256 of the copy's record: [0-9a-f]{64}/);
    expect(first?.details).toContain(`Other copies there: ${OLDER}`);
    expect((await planOf(w)).retarget).toMatchObject({ empty: [], lost: { restore: NEWEST } });
    expect(w.starts).toEqual([]);

    expect(await w.go()).toMatchObject({ step: "switched", done: true });
    expectBack(w);
    expect(w.restored).toEqual([`db: ${DATA}`, `files: files of ${NEWEST}`]);
    expect(lostAsks(w)).toHaveLength(1);
    // The database first ran with the deploy that waited for its data, and the image is the copy's.
    expect(newHost(w).image).toBe(BUILT_IMAGE);
    const identity = w.key.identity;
    for (const said of [
      w.reporter.text(),
      JSON.stringify(w.events),
      JSON.stringify(w.audit.entries),
      JSON.stringify(w.handler.requests),
      JSON.stringify(w.bucket.calls),
    ]) {
      expect(said).not.toContain(identity);
    }
    // The script's own copy of the empty database goes; the copy itself stays there.
    expect(w.there()).toEqual([NEWEST]);

    expect(await finish(w)).toMatchObject({ step: "finished", done: true });
    expect((await planOf(w)).retarget).toBeUndefined();
  });

  it("takes the copy --restore names", async () => {
    const w = await world();
    await w.begin({ restore: OLDER });
    expect((await planOf(w)).retarget?.lost?.restore).toBe(OLDER);
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w, `db of ${OLDER}`);
  });

  it("skips a copy whose upload broke off, and says so", async () => {
    const w = await world();
    w.bucket.objects.delete(`${NEWEST}/db.dump.age`);
    await w.begin();
    expect((await planOf(w)).retarget?.lost?.restore).toBe(OLDER);
    expect(lostAsks(w)[0]?.details).toContain(
      `OpsCrew can't use the copy ${NEWEST}: db.dump is missing in the bucket.`,
    );
  });

  it("stops without the key once the server is there, and names what goes on", async () => {
    const w = await world();
    await w.begin();
    const stop = await w.move();
    expect(stop).toMatchObject({ step: "deployed", done: false });
    expect(stop.next.join(" ")).toContain("`opscrew retarget --key-file <file>`");
    expectOff(w);
    expect(w.restored).toEqual([]);
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w);
  });
});

describe.skipIf(!SH_AVAILABLE)("what stops before anything is created", () => {
  it.each<[string, (w: CopiesWorld) => Partial<CopiesWorld["lose"]>, RegExp]>([
    [
      "no key",
      () => ({ identity: undefined }),
      /open only with your age key\..*Nothing was changed\..*--server-lost app .*--key-file <file>`.*--empty db`/,
    ],
    ["another key", () => ({ identity: generateAgeIdentity().identity }), /key/],
    [
      "a copy that is not there",
      () => ({ restore: "20250101T000000Z" }),
      new RegExp(`no complete copy 20250101T000000Z.*It has ${NEWEST} and ${OLDER}`),
    ],
    [
      "an incomplete copy",
      (w) => {
        w.bucket.objects.delete(`${NEWEST}/db.dump.age`);
        return { restore: NEWEST };
      },
      new RegExp(`${NEWEST}.*can't be used: db\\.dump is missing.*The others there are ${OLDER}`),
    ],
    [
      "no copy at all",
      (w) => {
        w.bucket.objects.clear();
        return {};
      },
      /has no copy that brings .* back\..*--empty db`/,
    ],
    [
      "a copy without the database",
      (w) => {
        w.put(NEWEST, { data: {} });
        return { restore: NEWEST };
      },
      /can't bring back .*was empty, or was left out, when the copy was made.*--empty db`/,
    ],
    [
      "every part named empty too",
      () => ({ restore: NEWEST, empty: ["db"] }),
      /brings nothing back/,
    ],
    ["a Portainer as the new side", () => ({ to: "portainer" }), /can't put them into a Portainer/],
  ])("%s", async (_what, change, said) => {
    const w = await world();
    const more = change(w);
    const before = await snapshot(w);
    const error = await broken(w, { ...w.lose, ...more });
    expect(error).toMatch(said);
    expect(lostAsks(w)).toEqual([]);
    await expectUntouched(w, before);
  });

  it("another key is told as one", async () => {
    const w = await world();
    const error = await caught(w.move({ ...w.lose, identity: generateAgeIdentity().identity }));
    expect(error.code).toBe("SECRETS_KEY_REJECTED");
  });

  it("a copy the new server's first snapshot could delete, where nothing else keeps copies", async () => {
    const w = await copiesWorld({
      offsite: { provider: "digitalocean", region: "fra1", days: 10 },
    });
    w.put("20261005T030000Z");
    const before = await snapshot(w);
    expect(await broken(w, w.lose)).toMatch(
      /8 days old, and copies are kept for 10 days.*snapshots\.offsite\.days/,
    );
    await expectUntouched(w, before);
  });

  it("a part another copy has, without asking the user to start it empty", async () => {
    const w = await copiesWorld({ change: withFiles });
    w.put(OLDER);
    w.put(NEWEST, { data: { files: "the files" } });
    const before = await snapshot(w);
    const asked: string[] = [];
    const nameEmpty = async ({ owner }: { owner: string }) => {
      asked.push(owner);
      return true;
    };
    const error = await broken(w, { ...w.lose, nameEmpty });
    expect(asked).toEqual([]);
    expect(error).toContain(`The copy ${NEWEST}`);
    expect(error).toMatch(new RegExp(`${OLDER}.* has (?:it|db)`));
    expect(error).toContain(`--restore ${OLDER}`);
    expect(error).toContain("--empty db");
    await expectUntouched(w, before);
    await w.begin({ restore: OLDER, nameEmpty });
    expect(asked).toEqual([]);
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w, `db of ${OLDER}`);
  });

  it("asks for a part that no copy has", async () => {
    const w = await copiesWorld({ change: withFiles });
    w.put(OLDER, { data: { files: "older files" } });
    w.put(NEWEST, { data: { files: "the files" } });
    const asked: string[] = [];
    await w.begin({
      nameEmpty: async ({ owner }) => {
        asked.push(owner);
        return true;
      },
    });
    expect(asked).toEqual(["db"]);
    expect((await planOf(w)).retarget).toMatchObject({ empty: ["db"], lost: { restore: NEWEST } });
  });

  it("--restore and --key-file where no server is lost", async () => {
    const w = await world();
    const before = await snapshot(w);
    for (const more of [{ restore: NEWEST }, { identity: w.key.identity }]) {
      expect(await broken(w, { to: "digitalocean", ...more })).toContain("--server-lost app");
    }
    await expectUntouched(w, before);
  });

  it("--restore for an app that had no copies off the server", async () => {
    const w = await world();
    const { snapshots: _none, ...plan } = await planOf(w);
    await writeArtifact("plan", w.paths.files.plan, DeployPlanSchema.parse(plan));
    const before = await snapshot(w);
    expect(await broken(w, { ...w.lose, restore: NEWEST })).toContain(
      "had no copies off the server",
    );
    await expectUntouched(w, before);
  });
});

describe.skipIf(!SH_AVAILABLE)("a promoted database", () => {
  it("is never written to: only the app's own files come back", async () => {
    const w = await copiesWorld({ db: "promoted", change: withFiles });
    w.put(NEWEST, { data: { files: "the files" } });
    await w.merge();
    await w.move(w.lose);
    const details = lostAsks(w)[0]?.details ?? "";
    expect(details).toContain("db runs on");
    expect(details).toContain("The app's own files are older than db");
    await w.merge();
    expect(await w.go()).toMatchObject({ step: "switched", done: true });
    expect(w.restored).toEqual(["files: the files"]);
    expect(newHost(w)).toMatchObject({ app: true, db: "empty" });
    // Nothing of the move ran on the promoted database's server but its network plan.
    const there = w.events.flatMap((e) =>
      e.type === "remote" && e.host !== w.newServer.ipv4 ? [e.op] : [],
    );
    expect(there.join("\n")).not.toMatch(/restore|empty|dump|load|stop|start/);
  });

  it("can't be named empty, and the copy's older rows of it are left alone", async () => {
    const w = await copiesWorld({ db: "promoted", change: withFiles });
    w.put(NEWEST);
    await w.merge();
    expect(await broken(w, { ...w.lose, empty: ["db"] })).toContain("held nothing of that name");
    await w.move(w.lose);
    await w.merge();
    await w.go();
    expect(w.restored).toEqual([`files: files of ${NEWEST}`]);
  });
});

describe.skipIf(!SH_AVAILABLE)("a run that breaks off, and the next one (SC-10502)", () => {
  it("at the start: nothing is recorded, and the same command starts again", async () => {
    const w = await world();
    w.handler.answer = (request) => !isServerLostRequest(request);
    expect(await broken(w, w.lose)).toMatch(/--server-lost app .*--key-file <file>|--server-lost/);
    expect((await planOf(w)).retarget).toBeUndefined();
    expect(w.engine.applied).toEqual([]);
    w.handler.answer = () => true;
    await w.begin();
    await w.go();
    expectBack(w);
  });

  it("at the create plan: the copy that was approved stays the one", async () => {
    const w = await world();
    w.handler.answer = (request) => request.kind !== "iac-apply";
    const stop = await w.move(w.lose).catch(() => undefined);
    expect(stop?.done ?? false).toBe(false);
    expect(w.engine.applied).toEqual([]);
    expect((await planOf(w)).retarget?.lost?.restore).toBe(NEWEST);
    // A newer copy appears meanwhile: the approved one still comes back.
    w.put("20261013T110000Z");
    w.handler.answer = () => true;
    expect(await w.go()).toMatchObject({ done: true });
    expect(lostAsks(w)).toHaveLength(1);
    expectBack(w);
  });

  it("in the apply: the next run makes the server, then restores", async () => {
    const w = await world();
    w.engine.failApply = () => "Error: no capacity";
    await broken(w, w.lose);
    w.engine.failApply = undefined;
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w);
  });

  it("before the pull request is merged: the app isn't there yet, and nothing is restored", async () => {
    const w = await copiesWorld({ db: "promoted", change: withFiles });
    w.put(NEWEST);
    await w.merge();
    const stop = await w.move(w.lose);
    expect(stop).toMatchObject({ step: "created", done: false });
    expect(stop.next.join(" ")).toContain("`opscrew retarget --key-file <file>`");
    expect(await w.go()).toMatchObject({ step: "created", done: false });
    expect([w.starts, w.restored]).toEqual([[], []]);
    await w.merge();
    expect(await w.go()).toMatchObject({ done: true });
    expect(w.restored).toEqual([`files: files of ${NEWEST}`]);
    expect(w.starts).toHaveLength(1);
  });

  it("in the first deploy: the app stays off, and the next run restores", async () => {
    const w = await world();
    await w.begin();
    w.github.conclusion = "failure";
    await broken(w, { identity: w.key.identity });
    expect(w.starts).toEqual([]);
    expect(w.restored).toEqual([]);
    w.github.conclusion = "success";
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w);
  });

  it("while the copy is on its way: nothing of it stays, and it is copied again", async () => {
    const w = await world();
    await w.begin();
    const data = w.bucket.objects.get(`${NEWEST}/db.dump.age`) as Buffer;
    w.bucket.objects.delete(`${NEWEST}/db.dump.age`);
    const error = await broken(w, { identity: w.key.identity });
    expect(error).toContain("never starts on part of its data");
    expect(error).toContain("`opscrew retarget --key-file <file>`");
    expect(error).not.toContain(w.newServer.ipv4);
    expectOff(w);
    expect(w.there()).toEqual([]);
    expect(w.restored).toEqual([]);
    w.bucket.objects.set(`${NEWEST}/db.dump.age`, data);
    await w.go();
    expectBack(w);
  });

  it.each([
    ["put the data back as it was", "1"],
    ["left it half-changed", "5"],
  ])(
    "in the restore, whose script %s: the app stays off, and the next run restores from the start",
    async (_how, exit) => {
      const w = await world({ change: withFiles });
      await w.begin();
      await w.machine.write("restore.exit", `${exit}\n`);
      await w.machine.write("restore.stderr", "Free some space and run opscrew restore again.\n");
      const error = await broken(w, { identity: w.key.identity });
      expect(error).toContain("shop stays off");
      expect(error).toContain("`opscrew retarget --key-file <file>`");
      expect(error).toContain("--restore <id>");
      expect(error).toContain("--empty <name>");
      expect(error).not.toMatch(/opscrew restore again|opscrew restore 2026/);
      expectOff(w);
      // No restore's hold stays behind: the marker alone keeps the app off.
      expect(w.held()).toBe(false);
      // A push deploys meanwhile: only the services run.
      w.hosts.deploy(w.newServer.ipv4);
      expectOff(w);

      await w.machine.write("restore.exit", "0\n");
      expect(await w.go()).toMatchObject({ step: "switched", done: true });
      expectBack(w);
      expect(w.files.get("files")).toBe(`files of ${NEWEST}`);
      // The copy was there already, whole.
      const calls = w.bucket.calls.filter(({ args }) => args[0] === "cat");
      expect(calls.filter(({ args }) => args[1]?.endsWith("db.dump.age"))).toHaveLength(1);
    },
  );

  it("in the middle, when this computer dies: the hold ends with the next run", async () => {
    const w = await world({ change: withFiles });
    await w.begin();
    // The first part is back; the process dies at the second, and can't undo anything.
    w.breaks = (command) =>
      w.restored.length > 0 ? new Error(`interrupted at ${command.length}`) : undefined;
    await broken(w, { identity: w.key.identity });
    expect(w.held()).toBe(true);
    expectOff(w);
    // No deploy starts the app on part of its data.
    expect(w.hosts.deploy(w.newServer.ipv4)).toBe("failed");
    w.breaks = undefined;
    expect(await w.go()).toMatchObject({ done: true });
    expectBack(w);
    expect(w.restored).toEqual([`db: ${DATA}`, `db: ${DATA}`, `files: files of ${NEWEST}`]);
  });

  it("when the server stops answering in the restore: it counts as half-changed", async () => {
    const w = await world();
    await w.begin();
    w.breaks = (command) => (command.includes("'restore'") ? NO_ANSWER : undefined);
    const error = await broken(w, { identity: w.key.identity });
    expect(error).toContain("not whole");
    expectOff(w);
    w.breaks = undefined;
    await w.go();
    expectBack(w);
  });

  it("in the start on the data: the next run starts the app again, without the key, and restores nothing twice", async () => {
    const w = await world();
    w.hosts.release = true;
    await w.begin();
    let fails = true;
    const deploy = w.hosts.deploy;
    w.hosts.deploy = (ip, image) => {
      if (fails && w.hosts.host(ip).marker === "copied") return "failed";
      return deploy(ip, image);
    };
    const error = await broken(w, { identity: w.key.identity });
    expect(error).toContain("restores nothing twice");
    expect(error).toContain("--restore <id> --key-file <file>");
    expect(w.starts).toEqual([]);
    expect(w.restored).toHaveLength(1);
    fails = false;
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(w.restored).toHaveLength(1);
    expect(w.starts).toEqual([`${DATA} (migrated)`]);
  });

  it("in the check of the address: the data stays as the app left it", async () => {
    const w = await world();
    await w.begin();
    crashOn(w, "retarget migrated");
    await broken(w, { identity: w.key.identity });
    newHost(w).db = `${DATA}, and one more order`;
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(w.restored).toHaveLength(1);
    expect(newHost(w).db).toBe(`${DATA}, and one more order`);
  });

  it("on another computer: the copy is approved again there, by its record", async () => {
    const w = await world();
    await w.begin();
    await rmRecord(w);
    await w.go();
    const asks = lostAsks(w);
    expect(asks).toHaveLength(2);
    expect(asks[1]?.details).toContain("another computer may have started this move");
    expect(asks[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expectBack(w);
  });

  it("when the copy was replaced since: nothing is restored before it is approved anew", async () => {
    const w = await world();
    await w.begin();
    w.put(NEWEST, { data: { db: "other rows" } });
    w.handler.answer = (request) => !isServerLostRequest(request);
    const error = await broken(w, { identity: w.key.identity });
    expect(error).toContain("--confirm app --approve");
    expect(lostAsks(w).at(-1)?.details).toContain("changed since you approved it");
    expect(w.restored).toEqual([]);
    expectOff(w);
    w.handler.answer = () => true;
    await w.go();
    expectBack(w, "other rows");
  });

  it("before the server is made: --abort undoes it, and leaves the bucket alone", async () => {
    const w = await world();
    crashAfter(w, "renamed");
    await broken(w, w.lose);
    const objects = [...w.bucket.objects.keys()];
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect([...w.bucket.objects.keys()]).toEqual(objects);
    expect((await planOf(w)).target).toEqual(w.plan.target);
    // Nothing of it is left for a move started later.
    await expect(access(`${w.paths.stateDir}/retarget-restore.json`)).rejects.toThrow();
    expect(w.touched).toEqual([]);
  });
});

describe.skipIf(!SH_AVAILABLE)("another source, until the data is back", () => {
  /** A move whose restore failed, for good with this copy. */
  async function stuck(options: CopiesWorldOptions = {}): Promise<CopiesWorld> {
    const w = await world(options);
    await w.begin();
    await w.machine.write(`restore-${NEWEST}.exit`, "5\n");
    await w.machine.write(`restore-${NEWEST}.stderr`, "failed\n");
    await broken(w, { identity: w.key.identity });
    expectOff(w);
    return w;
  }

  it("is another copy, after its own approval", async () => {
    const w = await stuck();
    expect(await w.go({ restore: OLDER })).toMatchObject({ done: true });
    const asks = lostAsks(w);
    expect(asks).toHaveLength(2);
    expect(asks[1]?.details).toContain(`from the copy ${OLDER}`);
    expect(asks[1]?.details).toContain("is replaced");
    expect(asks[1]).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expectBack(w, `db of ${OLDER}`);
  });

  it("changes nothing when it is refused", async () => {
    const w = await stuck();
    w.handler.answer = (request) => !isServerLostRequest(request);
    const error = await broken(w, { identity: w.key.identity, restore: OLDER });
    expect(error).toContain(`--restore ${OLDER} --key-file <file>`);
    expect(error).toContain("--confirm app --approve");
    expect((await planOf(w)).retarget?.lost?.restore).toBe(NEWEST);
    expectOff(w);
  });

  it("is no copy at all: what was put back halfway goes, and the app starts empty", async () => {
    const w = await stuck();
    expect(newHost(w).db).toBe(`part of ${DATA}`);
    expect(await w.go({ empty: ["db"] })).toMatchObject({ done: true });
    const plan = await planOf(w);
    expect(plan.retarget).toMatchObject({ empty: ["db"] });
    expect(plan.retarget?.lost?.restore).toBeUndefined();
    expect(lostAsks(w)[1]?.details).toContain("You start each part empty");
    expectBack(w, "empty");
  });

  it("is one part empty, and the rest from the same copy", async () => {
    const w = await stuck({ change: withFiles });
    await w.machine.write(`restore-${NEWEST}.exit`, "0\n");
    await w.go({ empty: ["db"] });
    expectBack(w, "empty");
    expect(w.files.get("files")).toBe(`files of ${NEWEST}`);
  });

  it("replaces data the app failed to start on", async () => {
    const w = await world();
    await w.begin();
    const deploy = w.hosts.deploy;
    let fails = true;
    w.hosts.deploy = (ip, image) => {
      if (fails && w.hosts.host(ip).marker === "copied") return "failed";
      return deploy(ip, image);
    };
    await broken(w, { identity: w.key.identity });
    fails = false;
    expect(await w.go({ restore: OLDER })).toMatchObject({ done: true });
    expectBack(w, `db of ${OLDER}`);
  });

  it("is refused once the app runs on its data, with the way to put a copy back", async () => {
    const w = await world();
    await w.begin();
    crashOn(w, "retarget migrated");
    await broken(w, { identity: w.key.identity });
    const error = await broken(w, { identity: w.key.identity, restore: OLDER });
    expect(error).toContain("on the new server already");
    expect(error).toContain("opscrew restore <id> --from offsite --key-file <file>");
    expect(w.restored).toHaveLength(1);
  });

  it("is refused when every part started empty", async () => {
    const w = await world();
    await w.begin({ identity: undefined, empty: ["db"] });
    const error = await broken(w, { identity: w.key.identity, restore: NEWEST });
    expect(error).toContain("started with every part empty");
    expect(error).toContain(`opscrew restore ${NEWEST} --from offsite`);
  });

  it("before the first deploy is an ordinary start on empty data", async () => {
    const w = await world();
    await w.begin();
    expect(await w.go({ empty: ["db"] })).toMatchObject({ done: true });
    expect(w.restored).toEqual([]);
    expect(newHost(w)).toMatchObject({ app: true });
    expect(newHost(w).marker).toBeUndefined();
  });
});

describe.skipIf(!SH_AVAILABLE)("every part named empty after all", () => {
  it("starts the app when the first deploy ran already, held for its data", async () => {
    const w = await world();
    await w.begin();
    // The deploy brought the services up, and this computer went off before it was recorded.
    const deployed = join(w.paths.stateDir, "retarget-deployed.json");
    w.hosts.fail = () => (existsSync(deployed) ? new Error("interrupted") : undefined);
    await broken(w, { identity: w.key.identity });
    w.hosts.fail = undefined;
    expect(existsSync(deployed)).toBe(true);
    expect((await planOf(w)).retarget?.step).toBe("created");
    expect(w.starts).toEqual([]);
    expect(await w.go({ empty: ["db"] })).toMatchObject({ step: "switched", done: true });
    expect(w.starts).toEqual(["empty"]);
    expect(newHost(w)).toMatchObject({ app: true, caddy: true });
  });

  it("starts the app from another computer too, on nothing an earlier run put back", async () => {
    const w = await world({ change: withFiles });
    await w.begin();
    // The database is back, and the second part fails; then every part is to start empty.
    w.breaks = (command) =>
      w.restored.length > 0 && command.includes("'restore'") ? NO_ANSWER : undefined;
    await broken(w, { identity: w.key.identity });
    w.breaks = undefined;
    const append = w.audit.append.bind(w.audit);
    let armed = true;
    w.audit.append = async (entry) => {
      const kept = await append(entry);
      if (armed && entry.action === "retarget data source") {
        armed = false;
        // Approved and recorded there; it goes off before it touches the server.
        w.breaks = () => new Error("interrupted");
      }
      return kept;
    };
    await broken(w, { identity: w.key.identity, empty: ["db", "app"] });
    expect(armed).toBe(false);
    expect(w.starts).toEqual([]);
    w.breaks = undefined;
    await rmRecord(w);
    expect(await w.go()).toMatchObject({ step: "switched", done: true });
    expect(w.starts).toEqual(["empty"]);
    expect(newHost(w)).toMatchObject({ app: true });
    expect(w.held()).toBe(false);
  });
});

describe.skipIf(!SH_AVAILABLE)("the version the new server starts with", () => {
  const digest = (of: string) => `sha256:${of.repeat(64)}`;
  const promoted = (at: string) => ({
    digest: digest("a"),
    source: "staging",
    runUrl: "https://github.com/acme/shop/actions/runs/7",
    at,
    services: ["db"],
  });

  it.each([
    [
      "the copy's, when it was made after this computer's last promotion",
      "2026-10-01T10:00:00.000Z",
      "b",
    ],
    ["the promotion's, when it came after the copy", "2026-10-13T10:00:00.000Z", "a"],
  ])("is %s", async (_what, at, runs) => {
    const w = await copiesWorld({
      change: (plan) => ({
        ...plan,
        environment: DeployPlanSchema.parse({
          ...plan,
          environment: { deploySource: { from: "promote", source: "staging" } },
        }).environment,
      }),
    });
    await writeArtifact(
      "plan",
      environmentPaths(w.paths, "staging").files.plan,
      inEnvironment(w.plan, "staging"),
    );
    w.github.registry.build(digest("a"), { runId: 501, commit: "1".repeat(40) });
    w.github.registry.build(digest("b"), { runId: 502, commit: "2".repeat(40) });
    w.put(NEWEST, { version: digest("b") });
    await writePromotion(w.paths, promoted(at));
    w.handler.answer = () => false;
    await broken(w, w.lose);
    expect(lostAsks(w)[0]?.details).toContain(digest(runs));
  });

  it.each([
    { what: "only promotions, with the crash-loop rollback", promotes: true, goesBack: true },
    { what: "only promotions, without it", promotes: true, goesBack: false },
    { what: "a branch, with it", promotes: false, goesBack: true },
  ])("may be one the lost server went back from: $what", async ({ promotes, goesBack }) => {
    const w = await copiesWorld({
      change: (plan) => {
        const { environment, scaling } = DeployPlanSchema.parse({
          ...plan,
          ...(promotes
            ? { environment: { deploySource: { from: "promote", source: "staging" } } }
            : {}),
          ...(goesBack
            ? { scaling: { crashLoopRollback: { app: plan.app.name, environment: "prod" } } }
            : {}),
        });
        return { ...plan, environment, scaling };
      },
    });
    await writeArtifact(
      "plan",
      environmentPaths(w.paths, "staging").files.plan,
      inEnvironment({ ...w.plan, scaling: undefined }, "staging"),
    );
    w.github.registry.build(digest("a"), { runId: 501, commit: "1".repeat(40) });
    w.put(NEWEST);
    if (promotes) await writePromotion(w.paths, promoted("2026-10-13T10:00:00.000Z"));
    w.handler.answer = () => false;
    await broken(w, w.lose);
    const details = lostAsks(w)[0]?.details ?? "";
    expect(details).toContain("The app starts with ");
    expect(details.includes(digest("a"))).toBe(promotes);
    const said = [
      "may have gone back from that version by itself",
      "nobody can ask it now",
      "`opscrew retarget --finish --env prod`",
      "`opscrew rollback --list --env prod`",
      "`opscrew rollback --to <version> --env prod`",
    ];
    for (const text of said) expect(details.includes(text), text).toBe(promotes && goesBack);
  });
});

describe.skipIf(!SH_AVAILABLE)("the bucket's login", () => {
  it("is asked for before anything is created", async () => {
    const w = await world();
    delete w.deps.env.OPSCREW_OFFSITE_SECRET_ACCESS_KEY;
    const before = await snapshot(w);
    await expect(runRetarget(w.deps, { services: w.services, ...w.lose })).rejects.toThrow();
    await expectUntouched(w, before);
  });
});

/** Removes this computer's record of the restore, as on a computer that never had one. */
async function rmRecord(w: CopiesWorld): Promise<void> {
  await rm(`${w.paths.stateDir}/retarget-restore.json`);
}
