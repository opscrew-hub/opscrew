/**
 * The app's own server and one of its other servers are lost together (feature 105): the order the
 * guide gives, `opscrew provision --server-lost worker1` and then `opscrew retarget --server-lost
 * app`. No provision can run in between, as it needs the app's server, so what `worker1` left goes
 * with the move's own plans. And an ordinary move that such a server's rest is still in the way of.
 */
import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { readServerAddresses, updateServerAddresses } from "../shared";
import { APP, ED25519, freshFacts, type MoveHarness, moveHarness, OLD_IPV4 } from "../testing";
import { crashAfter, drive, expectGated, run } from "./__fixtures__/assert";
import { type LostWorld, lostWorld, planOf, SSH } from "./__fixtures__/lost";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import type { RetargetOptions } from "./types";

const git = findExecutable("git");
/** What `worker1` left at its provider, none of which holds data. */
const LEFT = [
  "module.server_worker1.hcloud_firewall.this",
  "module.server_worker1.hcloud_ssh_key.deploy",
];
const ITSELF = "module.server_worker1.hcloud_server.this";

const deletes = (h: Pick<MoveHarness, "events">) =>
  h.events.flatMap((e) => (e.type === "apply" ? e.deletes : []));
const workers = (h: Pick<MoveHarness, "events">) =>
  deletes(h)
    .filter((address) => address.startsWith("module.server_worker1."))
    .sort();

/** The same server set up anew by the user, at the address of the lost one. */
function anew(w: LostWorld): RetargetOptions {
  w.ports.set(SSH, "open");
  w.keys.at = [{ type: "ssh-ed25519", key: ED25519.replace(/.{8}$/, "AAAAAAAA") }];
  w.old.back = true;
  w.ownHost.facts = freshFacts({
    addresses: [{ interface: "eth0", family: "ipv4", address: OLD_IPV4, public: true }],
  });
  w.hosts.host(OLD_IPV4).db = "empty";
  return {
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
}

describe.skipIf(!git)("the app's server and worker1 are both lost", () => {
  it.each(["hetzner", "own"] as const)(
    "the app moves in the guide's order (its server: %s), and worker1's rest goes with it",
    async (from) => {
      const w = await lostWorld({ from, worker: true });
      await w.giveUpWorker();
      // It says what is next, as provision needs the server that is gone too.
      expect(w.reporter.text()).toContain(
        "`opscrew retarget --to <target> --server-lost app` next",
      );
      expect((await readServerAddresses(w.paths)).lostServers).toEqual(["worker1"]);
      expect(deletes(w)).toEqual([]);

      expect(await w.settle()).toMatchObject({ step: "switched", done: true });
      expect(workers(w)).toEqual(LEFT);
      const [create] = w.requests("iac-apply");
      expect(create).toMatchObject({ allowDestroy: true, confirmPhrase: APP });
      for (const address of LEFT) expect(create?.details).toContain(address);
      expect(create?.details).toContain("what server worker1 left");
      expect(w.hosts.host(w.newServer.ipv4)).toMatchObject({ app: true });
      expectGated(w.events);
      expect(w.touched).toEqual([]);
    },
  );

  it("its rest goes with the switch when the new side is the user's own server", async () => {
    const w = await lostWorld({ worker: true });
    await w.giveUpWorker();
    expect(await w.settle(anew(w))).toMatchObject({ step: "switched", done: true });
    expect(workers(w)).toEqual(LEFT);
    expect(w.requests("iac-apply")[0]?.details).toContain("what server worker1 left");
    expectGated(w.events);
  });

  it("never deletes worker1 itself when nobody proved that it is gone", async () => {
    const w = await lostWorld({ from: "hetzner", worker: true });
    const [extra] = w.engine.extras;
    if (extra === undefined) throw new Error("no worker1");
    // A token that sees nothing: the user says that it is off.
    extra.gone = false;
    w.engine.unseen = true;
    await w.giveUpWorker("worker1");
    w.engine.unseen = false;
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(workers(w)).toEqual(LEFT);
    expect(deletes(w)).not.toContain(ITSELF);
    expect(w.reporter.text()).toMatch(/server worker1 .*hcloud_server.*delete it there/);
  });

  it("a script is told to confirm the deletion by the app's name", async () => {
    const w = await lostWorld({ worker: true });
    await w.giveUpWorker();
    w.deps.interactive = false;
    const stopped = await w.move(w.lose);
    expect(stopped.pendingPlanHash).toBeDefined();
    expect(stopped.next.join("\n")).toContain(
      `opscrew retarget --confirm ${APP} --approve ${stopped.pendingPlanHash}`,
    );
  });

  it("the move is still undone before the new server exists", async () => {
    const w = await lostWorld({ from: "hetzner", worker: true });
    const before = await planOf(w);
    await w.giveUpWorker();
    const yes = w.handler.answer;
    w.handler.answer = (request) => (request.kind === "iac-apply" ? false : yes(request));
    await expect(w.move(w.lose)).rejects.toThrow();
    w.handler.answer = yes;
    const undone = await abortRetarget(w.deps, {
      services: w.services,
      confirm: async () => true,
    });
    expect(undone).toMatchObject({ step: "aborted", done: true });
    expect((await planOf(w)).target).toEqual(before.target);
    // The lost server is in the state again, and what worker1 left waits for the next plan.
    expect(w.engine.serverResources()).toEqual(
      expect.arrayContaining(["module.server.hcloud_server.this", ...LEFT]),
    );
    expect(deletes(w)).toEqual([]);
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(workers(w)).toEqual(LEFT);
  });
});

describe.skipIf(!git)("worker1 is given up while the app moves off a server that runs", () => {
  /** The user gave `worker1` up, and no provision took its rest out of the state since. */
  const givenUp = async (h: MoveHarness) => {
    h.engine.extras = [{ name: "worker1", provider: "hetzner", gone: true }];
    Object.assign(h.engine, { stateResources: async () => h.engine.serverResources() });
    await updateServerAddresses(h.paths, (current) => ({ ...current, lostServers: ["worker1"] }));
  };

  it.each([undefined, "renamed", "created", "deployed"])(
    "its rest goes with the move's next plan (given up after: %s)",
    async (step) => {
      const h = await moveHarness();
      if (step === undefined) await givenUp(h);
      else {
        crashAfter(h, step);
        await expect(run(h)).rejects.toThrow("interrupted");
        await givenUp(h);
      }
      expect(await run(h)).toMatchObject({ step: "switched", done: true });
      expect(workers(h)).toEqual(LEFT);
      expectGated(h.events);
    },
  );

  it.each(["finish", "abort"] as const)(
    "%s leaves it to the user, who reads what may still be there",
    async (how) => {
      const h = await moveHarness();
      if (how === "abort") crashAfter(h, "created");
      await run(h).catch(() => undefined);
      await givenUp(h);
      const options = { services: h.services, confirm: h.confirm };
      const done =
        how === "finish"
          ? await finishRetarget(h.deps, options)
          : await abortRetarget(h.deps, options);
      expect(done).toMatchObject({ done: true });
      expect(workers(h)).toEqual([]);
      expect(h.engine.serverResources().filter((each) => each.includes("worker1"))).toEqual([]);
      expect(h.reporter.text()).toMatch(/server worker1 .*hcloud_firewall.*delete it there/);
    },
  );

  it("an app that gave nothing up is asked for no name, and its plans say nothing of it", async () => {
    const h = await moveHarness({ interactive: false });
    const result = await drive(h, { allowDowntime: true });
    expect(result).toMatchObject({ step: "switched" });
    const asked = h.handler.requests.filter((request) => request.kind === "iac-apply");
    expect(asked.some((request) => request.confirmPhrase !== undefined)).toBe(false);
    expect(h.reporter.text()).not.toContain("you gave up");
  });
});
