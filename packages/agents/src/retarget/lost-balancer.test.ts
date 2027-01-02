/**
 * A lost main server behind a provider's load balancer (feature 126, T12605; FR-12609 to FR-12611,
 * SC-12604): the other servers go on serving while it is replaced, with one release throughout, and
 * the plan that makes the new server leaves theirs alone.
 */
import { readFile, writeFile } from "node:fs/promises";
import { findExecutable } from "@opscrew/core";
import { BALANCER_CHECK_PATH } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { APP, NEW_SERVERS, OLD_IPV4 } from "../testing";
import { crashAfter, crashOn, expectGated, trail } from "./__fixtures__/assert";
import { broken, expectUntouched, finish, planOf, snapshot } from "./__fixtures__/lost";
import {
  type Around,
  BALANCER_IPV4,
  type BalancedWorld,
  type BalancedWorldOptions,
  balancedWorld,
  release,
  swapped,
  WEB2_IPV4,
  WEB3_IPV4,
} from "./__fixtures__/lost-balancer";
import { NEWEST } from "./__fixtures__/lost-copies";
import type { RetargetResult } from "./types";

const git = findExecutable("git");
const NEW = NEW_SERVERS.hetzner.ipv4;

async function world(options: BalancedWorldOptions = {}): Promise<BalancedWorld> {
  const w = await balancedWorld(options);
  if (options.db === "promoted") await w.merge();
  else w.put(NEWEST);
  return w;
}

/** SC-12604: a client asked at every event, always got an answer, and always from one release. */
function expectServed(w: BalancedWorld): void {
  expect(w.got.length).toBeGreaterThan(20);
  expect(new Set(w.got)).toEqual(new Set([release("a")]));
}

/** The new server took the lost one's place behind the balancer, and nothing else moved. */
function expectReplaced(w: BalancedWorld): void {
  expect([...w.targets.keys()].sort()).toEqual(
    [NEW_SERVERS[w.lose.to].id, ...Object.values(w.ids)].sort(),
  );
  expect(w.touched).toEqual([]);
  expectGated(w.events);
  const applies = w.events.flatMap((event) => (event.type === "apply" ? [event] : []));
  const changed = applies.flatMap((each) => [...each.creates, ...each.updates, ...each.deletes]);
  expect(changed.filter((address) => address.startsWith("module.dns."))).toEqual([]);
  expect(changed.filter((address) => address.startsWith("module.server_web"))).toEqual([]);
}

const asked = (w: BalancedWorld, title: string) =>
  w.handler.requests.find((request) => request.title.startsWith(title));

describe.skipIf(!git || !SH_AVAILABLE)("a lost server behind its provider's load balancer", () => {
  it("is replaced while the other server serves every request", async () => {
    const w = await world();
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expectServed(w);
    expectReplaced(w);
    // Its database came back from the copy before the app started there.
    expect(w.hosts.host(NEW)).toMatchObject({ app: true, image: release("a") });
    expect(w.starts[0]).toBe(`db of ${NEWEST}`);
    // The other server got the new database's address once the new one served.
    expect(w.redeployed).toEqual([release("a")]);
    expect(w.hosts.host(WEB2_IPV4)).toMatchObject({ app: true, marker: undefined });
    // Only the balancer may use the app's port on the new server; the other one stays as it was.
    const filters = (ip: string) => w.net.facts[ip]?.network?.filters.map(({ name }) => name) ?? [];
    expect(filters(NEW)).toContain("lb-private");
    expect(filters(WEB2_IPV4)).not.toContain("lb-private");
    const plan = await planOf(w);
    expect(plan.deployment.loadBalancer).toMatchObject({ id: "lb-42", stage: "active" });
    expect(await finish(w)).toMatchObject({ done: true });
    expect((await planOf(w)).retarget).toBeUndefined();
    expectServed(w);
  });

  it("holds the other servers' own start while the data comes back", async () => {
    const w = await world();
    let marker: string | undefined = "never";
    w.breaks = (command) => {
      if (command.includes("'restore'")) marker = w.hosts.host(WEB2_IPV4).marker;
      return undefined;
    };
    await w.settle({ ...w.lose });
    expect(marker).toBe("waiting");
    const steps = trail(w.events);
    const back = steps.indexOf(`${WEB2_IPV4} remove marker`);
    expect(steps.indexOf(`${WEB2_IPV4} mark waiting`)).toBeLessThan(back);
    expect(steps.indexOf(`${NEW} start app`)).toBeLessThan(back);
  });

  it("says before the first approval what goes on serving and what gives errors", async () => {
    const w = await world({ copies: { web2: WEB2_IPV4, web3: WEB3_IPV4 } });
    await w.settle({ ...w.lose });
    const { details } = asked(w, "The app's server is lost:") ?? {};
    expect(details).toContain("The DNS records of shop.example.com stay at the load balancer.");
    expect(details).toContain(
      "Your visitors go on being served by web2 and web3, and the new server gets some",
    );
    expect(details).toContain("What needs db gives errors until it runs again on the new server");
    expect(details).toContain(
      `The app starts with the version that web2 and web3 run: ${release("a")}.`,
    );
    expectServed(w);
    expectReplaced(w);
  });

  it("starts nothing twice when the database runs on another server", async () => {
    const w = await world({ db: "promoted" });
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expectServed(w);
    expectReplaced(w);
    expect(trail(w.events)).not.toContain(`${WEB2_IPV4} mark waiting`);
    // The other server runs that release, and needs nothing on the new one.
    expect(w.redeployed).toEqual([]);
    expect(await finish(w)).toMatchObject({ done: true });
  });

  it("works with autoscaling on, whose controller is put on the new server last", async () => {
    const w = await world({ autoscale: true });
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expectServed(w);
    expectReplaced(w);
    // Its record says that every server has the gate, whose port the check then asks.
    expect(w.probes.at(-1)).toContain(" 18091/");
    expect((await planOf(w)).scaling?.autoscale).toBeDefined();
    const done = await finish(w);
    expect(done.done).toBe(true);
    expect(`${w.reporter.text()} ${done.next.join(" ")}`).toContain(
      "The autoscaler isn't on the new server yet: run `opscrew provision`.",
    );
  });

  it("with two releases running, the new server starts with the newest and all end on it", async () => {
    const w = await world({ copies: { web2: WEB2_IPV4, web3: WEB3_IPV4 }, db: "promoted" });
    const at = (ip: string, digit: string, finishedAtMs: number) =>
      w.releases.set(ip, { image: release(digit), finishedAtMs });
    at(WEB2_IPV4, "a", 1_000);
    at(WEB3_IPV4, "d", 2_000);
    await w.settle({ ...w.lose });
    expect(asked(w, "The app's server is lost:")?.details).toContain(
      "web2 runs another one, deployed earlier, and gets this one once the new server serves.",
    );
    for (const ip of [NEW, WEB2_IPV4, WEB3_IPV4]) {
      expect(w.hosts.host(ip).image, ip).toBe(release("d"));
    }
    expect(w.got).not.toContain(undefined);
  });

  it.each(["prepare", "rollback"] as const)(
    "at stage %s the domain moves to the new server, as without a balancer",
    async (stage) => {
      const w = await world({ stage });
      expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
      expect(w.engine.dnsServer()?.ipv4).toBe(NEW);
      expect((await planOf(w)).deployment.loadBalancer?.stage).toBe(stage);
      expect(await finish(w)).toMatchObject({ done: true });
    },
  );

  it("stops where the domain already leads to the balancer, and keeps it there once the plan says so", async () => {
    // A cutover that moved the domain and then failed: only its end records the stage.
    let recorded = false;
    const w = await world({
      stage: "prepare",
      leads: true,
      around: (...ids) => [
        ...swapped(...ids),
        ...(recorded
          ? []
          : [
              {
                address: "module.dns.cloudflare_dns_record.app",
                action: "update" as const,
                before: { content: BALANCER_IPV4 },
                after: { content: NEW },
              },
            ]),
      ],
    });
    const said = await broken(w, { ...w.lose });
    expect(said).toContain("already leads to the load balancer");
    expect(said).toContain("change `stage: prepare` to `stage: active`");
    expect(w.engine.applied).toEqual([]);
    expect(w.requests("iac-apply")).toEqual([]);

    const { plan } = w.paths.files;
    const text = await readFile(plan, "utf8");
    expect(text.match(/stage: prepare/g)).toHaveLength(1);
    await writeFile(plan, text.replace("stage: prepare", "stage: active"));
    recorded = true;
    expect(await w.settle({ identity: w.key.identity })).toMatchObject({
      step: "switched",
      done: true,
    });
    expectServed(w);
    expectReplaced(w);
  });

  it("keeps letting this computer check a balancer that is prepared", async () => {
    const w = await world({ provider: "digitalocean", stage: "prepare", allowedFrom: "edge" });
    w.services.detectPublicIpv4 = async () => "192.0.2.44";
    const given = new Set<string | undefined>();
    const { plan } = w.engine;
    w.engine.plan = (dir, file, options) => {
      // The read that proves the server gone changes nothing, so it needs no address.
      if (options?.refreshOnly !== true) given.add(options?.env?.TF_VAR_lb_probe_cidrs);
      return plan.call(w.engine, dir, file, options);
    };
    expect(await w.settle({ ...w.lose })).toMatchObject({ done: true });
    expect([...given]).toEqual(['["192.0.2.44/32"]']);
  });

  it("goes on when a rule of a prepared balancer is replaced for this computer's new address", async () => {
    const rule = "module.load_balancer.upcloud_loadbalancer_frontend_rule.allowed";
    const w = await world({
      stage: "prepare",
      around: (...ids) => [...swapped(...ids), { address: rule, action: "replace" }],
    });
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expect(w.engine.dnsServer()?.ipv4).toBe(NEW);
    expectGated(w.events);
  });

  it("waits until the balancer calls the new server healthy, and goes on with the same command", async () => {
    const w = await world();
    w.says.unhealthy.add(NEW_SERVERS.hetzner.id);
    const said = await broken(w, { ...w.lose });
    expect(said).toContain("the load balancer does not call the new server healthy yet");
    expect(said).toContain("Your other servers go on serving meanwhile.");
    expect(w.redeployed).toEqual([]);
    w.says.unhealthy.clear();
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.redeployed).toEqual([release("a")]);
    expectServed(w);
  });
});

describe.skipIf(!git || !SH_AVAILABLE)("stopped after any step, the same command goes on", () => {
  it.each(["started", "created", "deployed", "migrated", "switched"])(
    "after the step %s",
    async (step) => {
      const w = await world();
      crashAfter(w, step);
      let stops = 0;
      let options: Parameters<typeof w.move>[0] = { ...w.lose };
      for (let run = 0; run < 6; run++) {
        const result = await w.move(options).catch((error: unknown) => {
          if (!String(error).includes("interrupted")) throw error;
          stops++;
          return undefined;
        });
        if (result?.done === true) break;
        if ((await planOf(w)).retarget !== undefined) options = { identity: w.key.identity };
        await w.merge();
      }
      expect(stops).toBeLessThanOrEqual(1);
      expect((await planOf(w)).retarget?.step).toBe("switched");
      expectServed(w);
      expectReplaced(w);
      expect(w.hosts.host(WEB2_IPV4).marker).toBeUndefined();
      expect(w.hosts.host(NEW).app).toBe(true);
      expect(await finish(w)).toMatchObject({ done: true });
    },
  );

  it("before the other servers were deployed again", async () => {
    const w = await world();
    crashOn(w, "let the copy start by itself again");
    expect(await broken(w, { ...w.lose })).toContain("interrupted");
    expect(w.redeployed).toEqual([]);
    expect(await w.settle({})).toMatchObject({ done: true });
    expect(w.redeployed).toEqual([release("a")]);
    // Once a move: another run deploys nothing again.
    await w.move();
    expect(w.redeployed).toEqual([release("a")]);
    expectServed(w);
  });

  it("a script stops at each plan's hash, and every plan is approved by it", async () => {
    const w = await world({ interactive: false });
    let options: Parameters<typeof w.move>[0] = { ...w.lose };
    // The approval that gives the server up takes its hash and the typed name too.
    const answer = w.handler.answer;
    w.handler.answer = (request) =>
      request.kind === "remote-exec" && request.planHash !== undefined
        ? request.planHash === w.cli.approve && request.confirmPhrase === w.cli.confirm
        : answer(request);
    const hashes: string[] = [];
    const said: string[] = [];
    for (let run = 0; run < 14; run++) {
      const result: RetargetResult | (Error & { hint?: string }) = await w
        .move(options)
        .catch((error: Error & { hint?: string }) => error);
      const hash: string | undefined =
        result instanceof Error
          ? /--approve ([\da-f]{64})/.exec(result.hint ?? "")?.[1]
          : result.pendingPlanHash;
      if (result instanceof Error && hash === undefined) throw result;
      if (!(result instanceof Error) && result.done) break;
      await w.merge();
      const started = (await planOf(w)).retarget !== undefined;
      w.cli.approve = hash;
      // The lost server's name for the first approval, the app's name for a plan that deletes.
      w.cli.confirm = started ? APP : "app";
      options = {
        ...(started ? { identity: w.key.identity } : { ...w.lose }),
        ...(hash === undefined ? {} : { approvePlanHash: hash }),
      };
      if (hash !== undefined) hashes.push(hash);
      said.push(result instanceof Error ? result.message : result.next.join(" "));
    }
    expect((await planOf(w)).retarget?.step, said.join("\n---\n")).toBe("switched");
    expect(new Set(hashes).size).toBe(hashes.length);
    expectServed(w);
    expectReplaced(w);
  });
});

describe.skipIf(!git || !SH_AVAILABLE)("another web server is lost too, and was given up", () => {
  const ofItsOwn: BalancedWorldOptions["around"] = (...ids) => [
    ...swapped(...ids),
    { address: 'module.load_balancer.example_target.servers["worker1"]', action: "delete" },
    { address: 'module.private_network.example_nic.servers["worker1"]', action: "delete" },
  ];
  const inOneList: BalancedWorldOptions["around"] = (added, lost) => [
    {
      address: "module.load_balancer.digitalocean_loadbalancer.app",
      action: "update",
      before: { droplet_ids: [lost, "5002", "5004"] },
      after: { droplet_ids: [added, "5002"] },
    },
  ];

  it.each<[string, BalancedWorldOptions]>([
    ["a target of its own, by id", { provider: "hetzner", around: ofItsOwn }],
    ["a target of its own, by name", { provider: "upcloud", around: ofItsOwn, targetsBy: "name" }],
    ["an entry in the one list", { provider: "digitalocean", around: inOneList }],
  ])("the move takes it out of the balancer with the lost one: %s", async (_what, options) => {
    const w = await world({ worker: options.provider, ...options });
    await w.giveUpWorker();
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expectServed(w);
    expectReplaced(w);
    // Asked as the provider's check asks: where that has no port of its own, on OpsCrew's path.
    const path = options.provider === "upcloud" ? BALANCER_CHECK_PATH : w.plan.app.healthPath;
    expect(w.probes.at(-1)).toBe(`${w.newServer.ipv4} 18090${path}`);
    const [create] = w.requests("iac-apply");
    expect(create?.details).toContain("It takes server worker1, which you gave up, out of");
    if (options.around === ofItsOwn) {
      expect(create).toMatchObject({ allowDestroy: true, confirmPhrase: APP });
      expect(create?.details).toContain('example_target.servers["worker1"]');
    }
  });

  it("brings the app back when those two were its only web servers", async () => {
    const w = await world({ copies: {}, worker: "hetzner", around: ofItsOwn });
    await w.giveUpWorker();
    expect(await w.settle({ ...w.lose })).toMatchObject({ step: "switched", done: true });
    expect(w.got.at(-1)).toBeDefined();
    expect([...w.targets.keys()]).toEqual([NEW_SERVERS.hetzner.id]);
    expect(await finish(w)).toMatchObject({ done: true });
  });
});

describe.skipIf(!git || !SH_AVAILABLE)("the plan that makes the new server", () => {
  const change = (address: string, action: Around["action"], more: Partial<Around> = {}) => [
    { address, action, ...more },
  ];
  const ONE_LIST = "module.load_balancer.digitalocean_loadbalancer.this";

  it.each<[string, (added: string, lost: string) => Around[], string]>([
    [
      "takes a serving server out of the targets",
      () => change('module.load_balancer.hcloud_load_balancer_target.servers["web2"]', "delete"),
      "it belongs to web2, which serves your visitors now",
    ],
    [
      "makes the balancer anew",
      () => change("module.load_balancer.hcloud_load_balancer.this", "replace"),
      "the load balancer, which your other servers use",
    ],
    [
      "drops a serving server from the one list",
      (added, lost) =>
        change(ONE_LIST, "update", {
          before: { droplet_ids: [lost, "5002"] },
          after: { droplet_ids: [added] },
        }),
      "it changes the load balancer: droplet_ids",
    ],
  ])("is refused before its approval when it %s", async (_what, around, says) => {
    const w = await world({ around: (...ids) => [...swapped(...ids), ...around(...ids)] });
    const said = await broken(w, { ...w.lose });
    expect(said).toContain(says);
    expect(w.engine.applied).toEqual([]);
    expect(w.requests("iac-apply")).toEqual([]);
    expect(w.got).not.toContain(undefined);
    // Nobody is sent to a console to delete what serves the visitors.
    expect(said).toContain("Delete nothing at your provider");
    expect(said).not.toContain("delete it there");
  });

  it("may swap the lost server in the one list, known or not yet", async () => {
    for (const unknown of [false, true]) {
      const w = await world({
        around: (added, lost) =>
          change(ONE_LIST, "update", {
            before: { droplet_ids: [lost, "5002"] },
            after: unknown ? {} : { droplet_ids: [added, "5002"] },
            ...(unknown ? { unknown: { droplet_ids: true } } : {}),
          }),
      });
      expect(await w.settle({ ...w.lose })).toMatchObject({ done: true });
      expectServed(w);
    }
  });
});

describe.skipIf(!git || !SH_AVAILABLE)("it is refused with nothing changed", () => {
  it.each<[string, BalancedWorldOptions, string]>([
    ["the balancer isn't made yet", { without: "id" }, "which isn't made yet"],
    ["the plan turns it off", { without: "kind" }, "turns off the load balancer of shop"],
  ])("when %s", async (_what, options, says) => {
    const w = await world(options);
    const before = await snapshot(w);
    expect(await broken(w, { ...w.lose })).toContain(says);
    await expectUntouched(w, before);
  });

  it("when the new server would be at another provider", async () => {
    const w = await world();
    const before = await snapshot(w);
    const said = await broken(w, { ...w.lose, to: "digitalocean" });
    expect(said).toContain("a server somewhere else can't join them");
    expect(said).toContain("opscrew retarget --to hetzner --server-lost app");
    await expectUntouched(w, before);
  });

  it("when another server can't say which release it runs", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.hosts.fail = (host) => (host === WEB2_IPV4 ? new Error("connection timed out") : undefined);
    const said = await broken(w, { ...w.lose });
    expect(said).toContain("OpsCrew can't tell which version of shop runs on web2");
    expect(said).toContain("take it out of opscrew/plan.yaml");
    expect(said).toContain("opscrew provision --server-lost web2");
    w.hosts.fail = undefined;
    await expectUntouched(w, before);
  });

  it("while a canary runs on another server", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.canaries.add(WEB2_IPV4);
    const said = await broken(w, { ...w.lose });
    expect(said).toContain("A canary of shop runs on web2");
    expect(said).toContain("opscrew canary abort");
    await expectUntouched(w, before);
    w.canaries.clear();
    expect(await w.settle({ ...w.lose })).toMatchObject({ done: true });
  });

  it("when the server isn't lost at all", async () => {
    const w = await world();
    const before = await snapshot(w);
    w.ports.set(`${OLD_IPV4}:22`, "open");
    await broken(w, { ...w.lose });
    expect(await snapshot(w)).toBe(before);
    expect(w.engine.applied).toEqual([]);
  });
});
