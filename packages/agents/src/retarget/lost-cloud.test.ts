/**
 * `opscrew retarget --server-lost app` where OpsCrew created the lost server (feature 105,
 * T10502): its provider's list says whether it is gone, and the plan that makes the new one deletes
 * no server, volume or snapshot. And the ways on from "can't tell": `--confirm-off app`, and the
 * user's own server set up anew at the same address.
 */
import { readdirSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, OpsCrewError, tfstateFile } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { readServerAddresses, updateServerAddresses } from "../shared";
import { ED25519, freshFacts, NEW_SERVERS, OLD_IPV4 } from "../testing";
import { caught, crashOn, expectGated } from "./__fixtures__/assert";
import {
  abort,
  broken,
  expectUntouched,
  finish,
  type LostWorld,
  lostWorld,
  planOf,
  SSH,
  snapshot,
} from "./__fixtures__/lost";
import { isServerLostRequest } from "./lost";
import type { RetargetOptions } from "./types";

const git = findExecutable("git");
const HTTP = `${OLD_IPV4}:80`;
const HTTPS = `${OLD_IPV4}:443`;
const ANOTHER_KEY = ED25519.replace(/.{8}$/, "AAAAAAAA");
/** What the lost Hetzner server leaves there, and what a Droplet needs. */
const LEFT = ["module.server.hcloud_ssh_key.deploy", "module.server.hcloud_firewall.this"];

const applies = (w: LostWorld) => w.events.flatMap((e) => (e.type === "apply" ? [e] : []));
const firstApproval = (w: LostWorld) => w.handler.requests.find(isServerLostRequest);

describe.skipIf(!git)("a lost server that OpsCrew created", () => {
  it("moves to another provider: the plan deletes only what the server left, by its typed name", async () => {
    const w = await lostWorld({ from: "hetzner" });
    // Servers of other apps in the same account are none of this app's.
    w.provider.lists = [{ id: "999", name: "blog", status: "running" }];
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });

    const first = firstApproval(w);
    expect(first).toMatchObject({ allowDestroy: true, confirmPhrase: "app" });
    expect(first?.details).toContain("so it is deleted");
    // It can't come back, so nobody is told what to do when it does.
    expect(first?.details).not.toContain("ever switched on again");
    expect(first?.details).toContain("deletes no server, volume or snapshot");
    const [made, ...later] = applies(w);
    expect([...(made?.deletes ?? [])].sort()).toEqual([...LEFT].sort());
    expect(made?.creates).toContain("module.server.digitalocean_droplet.this");
    expect(later.flatMap((each) => each.deletes)).toEqual([]);
    expect(w.requests("iac-apply")[0]?.details).toContain("What it deletes is only what");
    expect((await planOf(w)).retarget?.lost).toMatchObject({ proof: "deleted" });
    expect(w.engine.dnsServer()?.ipv4).toBe(w.newServer.ipv4);

    const asked = w.asked.length;
    const done = await finish(w);
    expect(done).toMatchObject({ step: "finished", done: true });
    expect(w.asked).toHaveLength(asked);
    expect(done.next.join("\n")).toContain("may still be in");
    expect(done.next.join("\n")).not.toContain("ever switched on again");
    expect((await planOf(w)).target.provider).toBe("digitalocean");
    expect((await readServerAddresses(w.paths)).retarget).toBeUndefined();
    expect(Object.keys(w.engine.state.servers)).toEqual(["server"]);
    expectGated(w.events);
    expect(w.touched).toEqual([]);
  });

  it("is made again at the same provider, with what it left there", async () => {
    const w = await lostWorld({ from: "hetzner" });
    expect(await w.settle({ ...w.lose, to: "hetzner" })).toMatchObject({
      step: "switched",
      done: true,
    });
    const [made] = applies(w);
    expect(made?.creates).toEqual(["module.server.hcloud_server.this"]);
    expect(made?.deletes).toEqual([]);
    expect(w.engine.state.servers.server?.id).toBe(NEW_SERVERS.hetzner.id);
    // The new server has the lost one's name there: it is not taken for it.
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.engine.state.servers.server?.id).toBe(NEW_SERVERS.hetzner.id);
    expect(applies(w).flatMap((each) => each.deletes)).toEqual([]);
    expect(w.reporter.text()).not.toContain("still exists. ");
    expectGated(w.events);
    expect(w.touched).toEqual([]);
  });

  it.each<{ what: string; lists: (w: LostWorld) => LostWorld["provider"]["lists"]; says: string }>([
    {
      what: "lists it switched off",
      lists: (w) => [w.server],
      says: "still lists your server shop",
    },
    {
      what: "lists it running, although nothing answers at its address",
      lists: (w) => [{ ...w.server, status: "running" }],
      says: "still lists your server shop",
    },
    {
      what: "lists it under another name",
      lists: (w) => [{ ...w.server, name: "old-shop" }],
      says: "still lists your server old-shop",
    },
    {
      what: "can't be asked",
      lists: () => new OpsCrewError("PROVIDER_ERROR", "The API answered HTTP 403."),
      says: "whether your old server still exists",
    },
  ])("is refused while the provider $what", async ({ lists, says }) => {
    const w = await lostWorld({ from: "hetzner" });
    w.provider.lists = lists(w);
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(says);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toBeDefined();
    expect(error.hint).not.toContain("--confirm-off");
    expect(w.handler.requests).toEqual([]);
    expect(w.asked).toEqual([]);
    await expectUntouched(w, before);
    // Once it is deleted there, the same command goes on.
    w.provider.lists = [];
    expect(await w.settle()).toMatchObject({ done: true });
  });

  it("goes on when it was cancelled, and leaves it to its provider", async () => {
    const w = await lostWorld({ from: "contabo" });
    w.engine.gone.clear();
    w.provider.lists = [{ ...w.server, status: "stopped", cancelledUntil: "2026-11-01" }];
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(firstApproval(w)?.details).toContain("is cancelled and ends on 2026-11-01");
    expect((await planOf(w)).retarget?.lost).toMatchObject({ proof: "silent" });
    expect(applies(w).flatMap((each) => each.deletes)).not.toContain(
      "module.server.contabo_instance.this",
    );
    expect(w.events.some((e) => e.type === "cancel")).toBe(false);
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.events.some((e) => e.type === "cancel")).toBe(false);
    expect(w.touched).toEqual([]);
  });

  it.each(["the first approval", "the plan's approval"])(
    "stops when it is listed again after %s, and the abort works",
    async (when) => {
      const w = await lostWorld({ from: "hetzner" });
      w.handler.answer = (request) => {
        if (isServerLostRequest(request) === (when === "the first approval")) {
          w.provider.lists = [w.server];
        }
        return true;
      };
      const error = await caught(w.move(w.lose));
      expect(error.message).toContain("The old server on Hetzner Cloud is not lost");
      expect(error.message).toContain("Nothing was created.");
      expect(error.hint).toContain("--abort");
      expect(w.engine.applied).toEqual([]);

      w.handler.answer = () => true;
      expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
      expect((await planOf(w)).target).toEqual(w.plan.target);
      expect(w.engine.applied).toEqual([]);
      expect(w.touched).toEqual([]);
    },
  );

  it.each<{ what: string; tamper: NonNullable<LostWorld["engine"]["tamper"]>; says: string }>([
    ...(["hcloud_server", "hcloud_volume", "hcloud_snapshot"] as const).map((type) => ({
      what: `deletes a ${type}`,
      tamper: ({ changes }: { changes: unknown[] }) => {
        changes.push({
          address: `module.server.${type}.data`,
          type,
          name: "data",
          provider: "registry.opentofu.org/hetznercloud/hcloud",
          action: "delete",
        });
      },
      says: "would also change, replace or delete what may still exist",
    })),
    {
      what: "creates no server",
      tamper: (effect) => {
        effect.changes = effect.changes.filter((c) => c.type !== "digitalocean_droplet");
      },
      says: "creates no new server",
    },
  ])("stops on a plan that $what", async ({ tamper, says }) => {
    const w = await lostWorld({ from: "hetzner" });
    w.engine.tamper = tamper;
    const said = await broken(w, w.lose);
    expect(said).toContain(says);
    expect(said).toContain("Nothing was changed.");
    expect(w.engine.applied).toEqual([]);
    expect(w.requests("iac-apply")).toEqual([]);
  });

  describe("when the apply stopped before the new server existed", () => {
    const halfMade = async () => {
      const w = await lostWorld({ from: "hetzner" });
      w.engine.failApply = () => {
        w.engine.failApply = undefined;
        w.engine.strays = [
          { provider: "digitalocean", resource: ["digitalocean_ssh_key", "deploy"] },
        ];
        w.engine.state.serial++;
        return "Error: rate limit exceeded";
      };
      await broken(w, w.lose);
      return w;
    };

    it("one more run makes the rest", async () => {
      const w = await halfMade();
      expect(await w.settle({})).toMatchObject({ done: true });
      expect(applies(w)[1]?.creates).not.toContain("module.server.digitalocean_ssh_key.deploy");
      expect(await finish(w)).toMatchObject({ done: true });
      expectGated(w.events);
      expect(w.touched).toEqual([]);
    });

    it("the abort deletes what was made and what the lost server left, and the move can start again", async () => {
      const w = await halfMade();
      expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
      expect([...(applies(w)[1]?.deletes ?? [])].sort()).toEqual(
        [...LEFT, "module.server.digitalocean_ssh_key.deploy"].sort(),
      );
      expect((await planOf(w)).target).toEqual(w.plan.target);
      expect(await w.settle()).toMatchObject({ done: true });
      expectGated(w.events);
      expect(w.touched).toEqual([]);
    });

    it("the abort deletes nothing when the old server is listed again, and says what stays", async () => {
      const w = await halfMade();
      w.provider.lists = [w.server];
      expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
      expect(applies(w)).toHaveLength(1);
      expect(w.engine.state.servers.server?.id).toBe(w.server.id);
      expect(w.reporter.text()).toContain("OpsCrew leaves it there: digitalocean_ssh_key");
    });
  });

  it("refuses the abort once the new server exists, also at the same provider", async () => {
    const w = await lostWorld({ from: "hetzner" });
    crashOn(w, "retarget created");
    await broken(w, { ...w.lose, to: "hetzner" });
    const error = await caught(abort(w));
    expect(error.message).toContain("Your old server is gone");
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.engine.state.servers.server?.id).toBe(NEW_SERVERS.hetzner.id);
  });
});

describe.skipIf(!git)("what shows that a created server is deleted", () => {
  const proofOf = async (w: LostWorld) => (await planOf(w)).retarget?.lost?.proof;

  it("is never an empty list alone: a server found by its id is there, renamed and off", async () => {
    const w = await lostWorld({ from: "hetzner" });
    // Someone renamed it and took its labels off, so the list doesn't have it.
    w.engine.gone.clear();
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("is not lost");
    expect(error.message).toContain(`still finds your server by its id (${w.server.id})`);
    expect(error.hint).toContain("delete the server there and run the same command again");
    expect(error.hint).not.toContain("--confirm-off");
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);
    w.engine.gone.add(w.server.id);
    expect(await w.settle()).toMatchObject({ done: true });
    expect(await proofOf(w)).toBe("deleted");
  });

  it("is looked for by its id again before the new one is planned", async () => {
    const w = await lostWorld({ from: "hetzner" });
    w.handler.answer = (request) => {
      if (isServerLostRequest(request)) w.engine.gone.clear();
      return true;
    };
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("is not lost");
    expect(error.message).toContain("Nothing was created.");
    expect(error.hint).toContain("--abort");
    expect(w.engine.applied).toEqual([]);
    // The state still has it, as nothing took it out.
    expect(w.engine.serverResources()).toContain("module.server.hcloud_server.this");
    expect(await abort(w)).toMatchObject({ done: true });
  });

  it("is not a token that sees nothing of the app there: only silence counts then", async () => {
    const w = await lostWorld({ from: "hetzner" });
    w.engine.unseen = true;
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
    expect(await proofOf(w)).toBe("silent");
    const details = firstApproval(w)?.details ?? "";
    expect(details).toContain("finds nothing else of the app there either");
    expect(details).toContain("ever switched on again");
    expect(details).not.toContain("so it is deleted");
    // So the later runs ask again, and the user reads what to do if it comes back.
    const asked = w.asked.length;
    const done = await finish(w);
    expect(w.asked.length).toBeGreaterThan(asked);
    expect(done.next.join("\n")).toContain("ever switched on again");
    expect(w.touched).toEqual([]);
  });

  it("is only silence where nothing else of the app is left at the provider", async () => {
    const w = await lostWorld({ from: "upcloud" });
    expect(await w.settle()).toMatchObject({ done: true });
    expect(await proofOf(w)).toBe("silent");
  });

  it("refuses when it can't look, and goes on by the user's word", async () => {
    const w = await lostWorld({ from: "hetzner" });
    w.engine.failLook = new OpsCrewError("ENGINE_FAILED", "The plan failed: HTTP 503.");
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("can't tell whether");
    expect(error.message).toContain("HTTP 503");
    expect(error.hint).toContain("--confirm-off app");
    await expectUntouched(w, before);
    expect(await w.settle({ ...w.lose, confirmOff: "app" })).toMatchObject({ done: true });
    expect(await proofOf(w)).toBe("silent");
    expect(firstApproval(w)?.details).toContain("You say that it is gone");
  });
});

describe.skipIf(!git)("a new server at the lost one's provider", () => {
  it("is told apart where a server's id is its name, also when its create stopped part way", async () => {
    const w = await lostWorld({ from: "kamatera" });
    const outputs = w.engine.state.outputs as { servers: Record<string, { id: string }> };
    if (outputs.servers.kamatera !== undefined) outputs.servers.kamatera.id = "shop";
    const kamatera = w.services.servers?.kamatera;
    if (kamatera !== undefined) {
      const { findAppServers } = kamatera;
      kamatera.findAppServers = async (...args) =>
        (await findAppServers(...args)).map((server) => ({ ...server, id: server.name }));
    }
    w.engine.failApply = () => {
      w.engine.failApply = undefined;
      w.engine.create("server", "kamatera");
      // An apply that stops still records the outputs of what it made.
      outputs.servers.kamatera = { ...NEW_SERVERS.kamatera };
      return "Error: timeout while waiting for the server";
    };
    await broken(w, { ...w.lose, to: "kamatera" });
    // It is billed: an abort that left it there would be the end of it.
    expect((await caught(abort(w))).message).toContain("Your old server is gone");
    expect(await w.settle({})).toMatchObject({ step: "switched", done: true });
    expect(await finish(w)).toMatchObject({ done: true });
    expect(w.reporter.text()).not.toContain("still exists. ");
    expect(applies(w).flatMap((each) => each.deletes)).toEqual([]);
    expect(w.touched).toEqual([]);
  });

  it("is never an old server someone restored there under a new id", async () => {
    const w = await lostWorld({ from: "hetzner" });
    w.handler.answer = (request) => {
      if (isServerLostRequest(request)) {
        w.provider.lists = [{ id: "777", name: "shop", status: "running" }];
      }
      return true;
    };
    const error = await caught(w.move({ ...w.lose, to: "hetzner" }));
    expect(error.message).toContain("still lists your server shop (id 777");
    expect(error.message).toContain("Nothing was created.");
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect(w.engine.applied).toEqual([]);
  });
});

describe.skipIf(!git)("OpsCrew's state of the lost server", () => {
  it("is as it was after an abort when nothing was created", async () => {
    const w = await lostWorld({ from: "hetzner" });
    const held = w.engine.serverResources();
    const text = readFileSync(tfstateFile(w.paths), "utf8");
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, w.lose);
    expect(w.engine.serverResources()).not.toContain("module.server.hcloud_server.this");
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect(w.engine.serverResources()).toEqual(held);
    expect(readFileSync(tfstateFile(w.paths), "utf8")).toBe(text);
    expect(readdirSync(w.paths.stateDir).filter((name) => name.includes("lost"))).toEqual([]);
    w.handler.answer = () => true;
    expect(await w.settle()).toMatchObject({ done: true });
    expect(await finish(w)).toMatchObject({ done: true });
    expect(readdirSync(w.paths.stateDir).filter((name) => name.includes("lost"))).toEqual([]);
  });
});

describe.skipIf(!git)("a machine at the old address that OpsCrew can't place", () => {
  const off: RetargetOptions = { confirmOff: "app" };

  it.each<{ what: string; put: (w: LostWorld) => void; says: string }>([
    {
      what: "refuses SSH connections",
      put: (w) => w.ports.set(SSH, "refused"),
      says: "refuses SSH connections",
    },
    {
      what: "answers the web with something unknown",
      put: (w) => w.webs.set(HTTP, { kind: "answered", status: 404 }),
      says: "Something is running at the old server's address",
    },
  ])("goes on with --confirm-off app when it $what", async ({ put, says }) => {
    const w = await lostWorld();
    put(w);
    const before = await snapshot(w);
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain(says);
    expect(error.hint).toContain("--confirm-off app");
    await expectUntouched(w, before);

    // What was said, and that the user says it is another machine, are part of what is approved.
    expect(await w.settle({ ...w.lose, ...off })).toMatchObject({ step: "switched", done: true });
    expect(firstApproval(w)?.details).toContain(says);
    expect(firstApproval(w)?.details).toContain("You say it isn't your old server");
    expect(w.touched).toEqual([]);
  });

  it.each<{ what: string; put: (w: LostWorld) => void }>([
    { what: "the recorded host key", put: (w) => w.ports.set(SSH, "open") },
    {
      what: "the app with its certificate",
      put: (w) => w.webs.set(HTTPS, { kind: "answered", status: 502, certified: true }),
    },
    {
      what: "both the app and a refused SSH port",
      put: (w) => {
        w.ports.set(SSH, "refused");
        w.webs.set(HTTP, { kind: "answered", status: 200 });
      },
    },
  ])("never counts against $what", async ({ put }) => {
    const w = await lostWorld();
    put(w);
    const before = await snapshot(w);
    const error = await caught(w.move({ ...w.lose, ...off }));
    expect(error.message).toContain("Your old server is not lost");
    expect(error.hint).not.toContain("--confirm-off");
    expect(w.handler.requests).toEqual([]);
    await expectUntouched(w, before);
  });

  it("never counts against this computer's own network", async () => {
    const w = await lostWorld();
    w.ports.set("github.com:22", "silent");
    const error = await caught(w.move({ ...w.lose, ...off }));
    expect(error.message).toContain("may be this computer's network");
    expect(error.hint).not.toContain("--confirm-off");
  });

  it("is asked for again by a run that still has to create the server", async () => {
    const w = await lostWorld();
    w.ports.set(SSH, "refused");
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, { ...w.lose, ...off });
    w.handler.answer = () => true;
    const error = await caught(w.move());
    expect(error.hint).toContain("--confirm-off app");
    expect(error.hint).toContain("--abort");
    expect(w.engine.applied).toEqual([]);
    expect(await w.settle(off)).toMatchObject({ done: true });
    expect(w.touched).toEqual([]);
  });

  it("is refused where it confirms nothing", async () => {
    const w = await lostWorld();
    const before = await snapshot(w);
    expect(await caught(w.move({ to: "digitalocean", ...off }))).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("needs --server-lost app"),
    });
    expect(await caught(w.move({ ...w.lose, confirmOff: "data" }))).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("--confirm-off data"),
    });
    expect(w.asked).toEqual([]);
    await expectUntouched(w, before);
  });
});

describe.skipIf(!git)("the command a stopped run names", () => {
  it("repeats the flags the move was started with", async () => {
    const w = await lostWorld();
    const start = { ...w.lose, startFlags: ["--answers answers.json", "--keep-bucket"] };
    const without = await caught(w.move({ ...start, empty: [] }));
    expect(without.hint).toContain(
      "opscrew retarget --to digitalocean --server-lost app --answers answers.json --keep-bucket --empty db",
    );
    w.handler.answer = () => false;
    const refused = await caught(w.move(start));
    // With the option it chose, so the second run approves the same plan.
    expect(refused.hint).toMatch(
      /--server-lost app --option \S+ --answers answers\.json --keep-bucket --empty db/,
    );
    expect(refused.hint).toMatch(/--approve [\da-f]{64}/);
    expect(refused.hint).toContain("--confirm app");
  });
});

describe.skipIf(!git)("the user's own server set up anew at the address of the lost one", () => {
  const anew = async (options: Parameters<typeof lostWorld>[0] = {}) => {
    const w = await lostWorld(options);
    // Another machine now: what reaches it reaches no old side.
    w.ports.set(SSH, "open");
    w.keys.at = [{ type: "ssh-ed25519", key: ANOTHER_KEY }];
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
    return { w, start };
  };
  const known = (w: LostWorld) => readFile(w.paths.files.knownHosts, "utf8");

  it.each(["cloudflare", "other"] as const)(
    "is the new side when its host key is another one (DNS: %s)",
    async (dns) => {
      const { w, start } = await anew({ dns });
      if (dns === "other") w.manual.ip = OLD_IPV4;
      expect(await w.settle(start)).toMatchObject({ step: "switched", done: true });
      expect(firstApproval(w)?.details).toContain("another machine answers");
      expect(firstApproval(w)?.details).toContain("set up anew");
      expect(w.requests("host-apply").length).toBeGreaterThan(0);
      expect(w.hosts.host(OLD_IPV4)).toMatchObject({ app: true, caddy: true });
      // The deploys trust the machine that is there now, not the lost one.
      expect(w.github.secrets.get("OPSCREW_SSH_KNOWN_HOSTS")).toContain(ANOTHER_KEY);
      expect(w.github.secrets.get("OPSCREW_SSH_KNOWN_HOSTS")).not.toContain(ED25519);
      // Only the new key is trusted there.
      expect(await known(w)).toContain(ANOTHER_KEY);
      expect(await known(w)).not.toContain(`${OLD_IPV4} ssh-ed25519 ${ED25519}`);
      // The records lead there already.
      expect(w.reporter.text()).not.toContain("Change these DNS records");

      const asked = w.asked.length;
      expect(await finish(w)).toMatchObject({ step: "finished", done: true });
      expect(w.asked).toHaveLength(asked);
      expect(w.ownHost.applies.map(({ plan }) => plan.purpose)).not.toContain("teardown");
      expect((await readServerAddresses(w.paths)).own?.host).toBe(OLD_IPV4);
      expect(await known(w)).toContain(ANOTHER_KEY);
      expectGated(w.events);
    },
  );

  it("is refused with a host key of the lost server", async () => {
    const { w, start } = await anew();
    // Silent when it was asked, back when it is inspected.
    w.ports.delete(SSH);
    w.keys.at = [{ type: "ssh-ed25519", key: ED25519 }];
    const before = await snapshot(w);
    const error = await caught(w.move({ ...start, confirmOff: "app" }));
    expect(error.message).toContain("isn't lost");
    expect(error.hint).toContain("ssh-keygen -A");
    await expectUntouched(w, before);
    expect(await known(w)).toContain(ED25519);
  });

  it("needs the user's word when no key of the lost server is known here", async () => {
    const { w, start } = await anew();
    await writeFile(w.paths.files.knownHosts, "");
    await updateServerAddresses(w.paths, ({ own, ...rest }) => {
      if (own === undefined) return rest;
      const { hostKey: _none, ...login } = own;
      return { ...rest, own: login };
    });
    const before = await snapshot(w);
    const error = await caught(w.move(start));
    expect(error.hint).toContain("--confirm-off app");
    await expectUntouched(w, before);
    expect(await w.settle({ ...start, confirmOff: "app" })).toMatchObject({ done: true });
    expect(await known(w)).toContain(ANOTHER_KEY);
  });

  it("starts over after a start that was cut off, and an abort gives the old login back", async () => {
    const { w, start } = await anew();
    const file = join(w.paths.stateDir, "server.json");
    let cut = "";
    const keys = await known(w);
    // The records as they were when the computer went off at the first approval.
    w.handler.answer = (request) => {
      if (isServerLostRequest(request)) cut = readFileSync(file, "utf8");
      return !isServerLostRequest(request);
    };
    await broken(w, start);
    expect(cut).toContain("fromOwn");
    await writeFile(file, cut);
    w.handler.answer = () => true;
    crashOn(w, "retarget renamed");
    await broken(w, start);
    expect((await planOf(w)).retarget?.step).toBe("renamed");
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect((await planOf(w)).target).toEqual(w.plan.target);
    expect((await readServerAddresses(w.paths)).own?.hostKey).toBe(w.oldHostKey);
    // Whatever answers there is held against the lost server's recorded key again.
    expect(await known(w)).not.toContain(ANOTHER_KEY);
    expect(keys).toContain(ED25519);
    expect(await w.settle(start)).toMatchObject({ done: true });
  });
});

describe.skipIf(!git)("a standby on the lost server that was taken out of the plan", () => {
  it("says which database keeps its log for it, and how that ends", async () => {
    const w = await lostWorld({
      db: "promoted",
      change: (plan) => ({
        ...plan,
        services: plan.services.map(({ replica: _none, ...service }) => service),
        deployment: { ...plan.deployment, replicas: { db: { server: "app", major: 17 } } },
      }),
    });
    w.github.variables.clear();
    await w.merge();
    const moved = await w.settle();
    expect(moved.next.join("\n")).toContain(
      "Run `opscrew provision` soon: db still keeps up to 10 GB of its log",
    );
    expect((await finish(w)).next.join("\n")).toContain("Run `opscrew provision` soon");
    expect(w.touched).toEqual([]);
  });
});
