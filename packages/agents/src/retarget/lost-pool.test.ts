/**
 * `opscrew retarget --server-lost app` for an app with servers on demand (feature 105, from #555):
 * they are in the first approval with what they cost, go before anything is created, and a run that
 * was cut off asks for no server that is gone. The plan can't name a pool until feature 100's T10008,
 * so the commands here find it on this computer's record, and the functions get plans with one.
 */
import { canonicalJson, findExecutable, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { poolServers } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readPoolFile, writePoolRecord } from "../shared/pool-record";
import {
  createdServer,
  createTestPhaseDeps,
  ED25519,
  FakeServerPool,
  freshFacts,
  OLD_IPV4,
  POOL_ID,
  POOL_RECORD,
  testPlan,
} from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { caught, crashOn, expectGated } from "./__fixtures__/assert";
import {
  broken,
  expectUntouched,
  type LostWorld,
  type LostWorldOptions,
  lostWorld,
  SSH,
  snapshot,
  toPortainer,
  withCrashLoopRollback,
} from "./__fixtures__/lost";
import { copiesWorld } from "./__fixtures__/lost-copies";
import { isServerLostRequest, refuseUnsupportedLost } from "./lost";
import { planLostPool, withoutPoolKeys } from "./lost-pool";
import { lostData } from "./lost-source";
import type { RetargetOptions } from "./types";

const git = findExecutable("git");
const EMPTIED = { ...POOL_RECORD, emptied: true as const };
const TOKEN = "OPSCREW_CONTROLLER_HCLOUD_TOKEN";

/** An app whose lost server made web-9 and job-9, which still run. */
async function world(options: LostWorldOptions = {}) {
  const w = await lostWorld(options);
  const pool = new FakeServerPool([...createdServer("web-9", 1), ...createdServer("job-9", 11)]);
  w.services.serverPool = pool.open;
  await writePoolRecord(w.paths, POOL_RECORD);
  /** What had been created when each server on demand went. */
  const createdBefore: number[] = [];
  const remove = pool.delete.bind(pool);
  pool.delete = async (name) => {
    createdBefore.push(w.engine.applied.length);
    return remove(name);
  };
  return { ...w, pool, createdBefore };
}

const approvals = (w: LostWorld) => w.handler.requests.filter(isServerLostRequest);

describe.skipIf(!git)("the servers on demand of a lost server", () => {
  it("are in the first approval with their cost, and go before anything is created", async () => {
    const w = await world();
    const seen: string[][] = [];
    w.handler.answer = (request) => {
      if (isServerLostRequest(request)) seen.push([...w.pool.deleted]);
      return true;
    };
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });

    const [first, ...more] = approvals(w);
    expect(more).toEqual([]);
    expect(first).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    // What is kept of the approval names the deletion too.
    expect(first?.title).toBe(
      "The app's server is lost: set shop up again without it, and delete its servers on demand",
    );
    expect(first?.details).toContain("server web-9 (cx23, nbg1, id 1)");
    expect(first?.details).toContain("address of job-9 (id 12)");
    expect(first?.details).toMatch(/They cost money until they are deleted, at most .+ month\./);
    expect(first?.details).toMatch(/SHA-256 of that list: [0-9a-f]{64}/);
    expect(first?.details).toContain("before anything is created");
    expect(first?.details).toContain("If app still runs somewhere, its program can make servers");
    // Nothing went before the approval, and nothing was there when they went.
    expect(seen).toEqual([[]]);
    expect([...w.pool.deleted].sort()).toEqual(["job-9", "web-9"]);
    expect(w.createdBefore).toEqual([0, 0]);
    // No approval but the first one covers them.
    expect(w.requests("iac-apply").some((r) => r.details.includes("web-9"))).toBe(false);
    expect(w.touched).toEqual([]);
    expectGated(w.events);
    // It was only silent: the program there may still make some, so the record says so.
    expect(await readPoolFile(w.paths)).toEqual(EMPTIED);
  });

  it("are forgotten at once when the provider deleted the lost server", async () => {
    const w = await world({ from: "hetzner" });
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(approvals(w)[0]?.details).toContain("server web-9 (cx23, nbg1, id 1)");
    expect(approvals(w)[0]?.details).not.toContain("still runs somewhere");
    expect([...w.pool.deleted].sort()).toEqual(["job-9", "web-9"]);
    expect(await readPoolFile(w.paths)).toBe("gone");
  });

  // Another project of the user can have an app with the same name and environment.
  it("are told by the pool's id from others with the same names, which stay", async () => {
    const w = await world({ from: "hetzner" });
    w.pool.others = createdServer("web-9", 41);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(new Set(w.pool.opened)).toEqual(new Set([POOL_ID]));
    expect(approvals(w)[0]?.details).toContain("server web-9 (cx23, nbg1, id 1)");
    expect(approvals(w)[0]?.details).not.toContain("id 41");
    expect(w.pool.others).toHaveLength(2);
  });

  it("stay when the approval isn't given, and a script approves both by its one hash", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.handler.answer = () => false;
    const error = await caught(w.move(w.lose));
    const hash = approvals(w)[0]?.planHash;
    expect(error.hint).toContain(`--confirm app --approve ${hash}`);
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolFile(w.paths)).toEqual(POOL_RECORD);
    await expectUntouched(w, before);

    w.handler.answer = (request) => request.planHash === hash;
    await broken(w, w.lose);
    expect([...w.pool.deleted].sort()).toEqual(["job-9", "web-9"]);
  });

  it("stay when the plan has what the new side can't take: nothing is asked", async () => {
    const w = await world({ change: withCrashLoopRollback });
    const portainer = await toPortainer(w);
    const before = await snapshot(w);
    const error = await caught(w.move(portainer));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("shop can't move to your Portainer");
    expect(error.message).toContain("scaling is refused with a Portainer target");
    expect(error.message).toContain("remove scaling");
    expect(error.message).toContain("Nothing was changed.");
    // The lost server takes no provision any more.
    expect(error.hint).toContain("then run the same command again");
    expect(error.hint).not.toContain("opscrew provision");
    expect(w.handler.requests).toEqual([]);
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolFile(w.paths)).toEqual(POOL_RECORD);
    await expectUntouched(w, before);
  });

  it("need the pool's token, or the user's own hand", async () => {
    const w = await world();
    delete w.services.serverPool;
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.message).toContain("Nothing was deleted.");
    expect(error.hint).toContain(`Set ${TOKEN} on this computer`);
    expect(error.hint).toContain(
      "`opscrew retarget --to digitalocean --server-lost app --empty db` again",
    );
    expect(error.hint).toContain("delete the servers web-9 and job-9 with their addresses");
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);
  });

  it("stay when the lost server is back by the time the approval is given", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.handler.answer = () => {
      w.ports.set(SSH, "open");
      w.keys.at = [{ type: "ssh-ed25519", key: ED25519 }];
      w.old.back = true;
      return true;
    };
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("is not lost");
    expect(error.message).toContain("Nothing was changed.");
    expect(w.pool.deleted).toEqual([]);
    expect(await readPoolFile(w.paths)).toEqual(POOL_RECORD);
    await expectUntouched(w, before);
  });

  it("are never looked for on the user's own new server at the lost one's address", async () => {
    const w = await world();
    w.ports.set(SSH, "open");
    w.keys.at = [{ type: "ssh-ed25519", key: ED25519.replace(/.{8}$/, "AAAAAAAA") }];
    w.old.back = true;
    w.ownHost.facts = freshFacts({
      addresses: [{ interface: "eth0", family: "ipv4", address: OLD_IPV4, public: true }],
    });
    w.hosts.host(OLD_IPV4).db = "empty";
    const start: RetargetOptions = {
      ...w.lose,
      to: "own",
      ownServer: {
        host: OLD_IPV4,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
        serve: "dns-only",
      },
    };
    expect(await w.settle(start)).toMatchObject({ step: "switched", done: true });
    expect([...w.pool.deleted].sort()).toEqual(["job-9", "web-9"]);
    expect(await readPoolFile(w.paths)).toEqual(EMPTIED);
  });
});

describe.skipIf(!git)("a move that stopped at the servers on demand", () => {
  it("records nothing, and the next run asks only for what is left", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.pool.keeps.add("11");
    // The provider goes away once job-9 is all that is left.
    w.pool.onList = () => {
      if (w.pool.deleted.length > 0) throw new Error("socket hang up");
    };
    expect(await broken(w, w.lose)).not.toBe("");
    expect(await readPoolFile(w.paths)).toEqual(POOL_RECORD);
    await expectUntouched(w, before);

    w.pool.onList = () => undefined;
    w.pool.keeps.clear();
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    const [, second] = approvals(w);
    expect(second?.details).toContain("server job-9");
    expect(second?.details).not.toContain("server web-9");
    expect(await readPoolFile(w.paths)).toEqual(EMPTIED);
  });

  it.each([true, false])(
    "asks for no server once they are gone (the token is still there: %s)",
    async (token) => {
      const w = await world();
      const { success } = w.reporter;
      w.reporter.success = (message) => {
        success.call(w.reporter, message);
        if (message.includes("servers on demand are deleted")) throw new Error("interrupted");
      };
      const before = await snapshot(w);
      await broken(w, w.lose);
      await expectUntouched(w, before);
      expect(await readPoolFile(w.paths)).toEqual(EMPTIED);
      w.reporter.success = success;
      const { length } = w.pool.deleted;

      if (!token) delete w.services.serverPool;
      expect(await w.settle()).toMatchObject({ step: "switched", done: true });
      const [, second] = approvals(w);
      expect(second?.title).toBe("The app's server is lost: set shop up again without it");
      expect(second?.details).not.toContain("OpsCrew deletes these");
      expect(second?.details).toContain("Typing app confirms");
      expect(w.pool.deleted).toHaveLength(length);
      expect(await readPoolFile(w.paths)).toBe("gone");
    },
  );

  it("asks nothing about them once the move is on record", async () => {
    const w = await world();
    crashOn(w, "retarget started");
    await broken(w, w.lose);
    delete w.services.serverPool;
    expect(await w.settle({})).toMatchObject({ step: "switched", done: true });
    expect(approvals(w)).toHaveLength(1);
    expect(w.pool.deleted).toHaveLength(2);
  });
});

describe("a plan with a pool", () => {
  const plan = withCreatedCopies(testPlan({ deployed: true }), { installed: true });
  const how = { proof: "silent", command: "opscrew retarget", flags: " --env prod" } as const;

  it("is no reason to refuse, and stops for servers another computer had made", async () => {
    const deps = await createTestPhaseDeps({ env: { [TOKEN]: fakeSecret("hcloud-token") } });
    expect(() => refuseUnsupportedLost(plan, "app", "")).not.toThrow();
    const pool = new FakeServerPool(createdServer("web-9", 1));
    const services = { serverPool: pool.open };
    // The pool's id was lost with app, and only that computer's record still has it.
    const error = await caught(planLostPool(deps, plan, { ...how, services }));
    expect(error.message).toMatch(/server web-9 \(id 1\).*Nothing was deleted/s);
    expect(error.hint).toMatch(/computer that set.*delete the servers web-9 and job-9/s);
    // Once none is left there, the user's word is enough.
    pool.resources = [];
    const planned = await planLostPool(deps, plan, { ...how, services });
    expect(planned?.lines.join("\n")).toContain("Typing app confirms");
    expect(planned?.lines.join("\n")).toContain("`opscrew provision --env prod` after `--finish`");
    expect(pool.deleted).toEqual([]);
    // One that was never installed has made none.
    const fresh = withCreatedCopies(testPlan({ deployed: true }));
    expect(await planLostPool(deps, fresh, { ...how, services: {} })).toBeUndefined();
  });

  it.skipIf(!git)(
    "gets its data back from a copy: nothing on demand is left to write to it",
    async () => {
      const w = await copiesWorld();
      const input = { to: "digitalocean", again: () => "opscrew retarget" };
      const error = await caught(lostData(w.deps, withCreatedCopies(w.plan), {}, input, ""));
      // The next thing it needs, past the look at where the app runs.
      expect(error.message).toContain("open only with your age key");
    },
  );

  it("loses the keys the lost server knew, and nothing else", () => {
    const { scaling } = plan;
    if (scaling === undefined) throw new Error("The plan has no scaling.");
    const kept = withoutPoolKeys(scaling);
    const servers = poolServers({ ...plan, scaling: kept });
    expect(servers.map((server) => server.name)).toEqual(["web-9", "job-9"]);
    expect(servers.some((server) => server.publicKey !== undefined)).toBe(false);
    expect({ ...kept, pool: undefined }).toEqual({ ...scaling, pool: undefined });
  });

  it("goes only by an approval that allowed deleting", async () => {
    const deps = await createTestPhaseDeps();
    await writePoolRecord(deps.paths, POOL_RECORD);
    const pool = new FakeServerPool(createdServer("web-9", 1));
    const services = { serverPool: pool.open, sleep: async () => undefined };
    const planned = await planLostPool(deps, plan, { ...how, services });
    const details = planned?.lines.join("\n") ?? "";
    const bound = { details };
    const hash = sha256Hex(canonicalJson(bound));
    const approved = { kind: "remote-exec", hash, bound } as const;
    const run = () => caught(planned?.run(approved, async () => "silent") ?? Promise.resolve());
    expect((await run()).code).toBe("PLAN_NOT_APPROVED");
    await deps.approvals.request({ kind: "remote-exec", title: "A move", details, planHash: hash });
    expect((await run()).code).toBe("DESTROY_NOT_APPROVED");
    expect(pool.deleted).toEqual([]);
  });
});
