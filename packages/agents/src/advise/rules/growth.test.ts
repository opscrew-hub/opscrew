/**
 * Advise's way from one larger server to several (100, T10010): another copy of a busy worker, one
 * copy more, one fewer, and the two ways to more room compared by price.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../../testing";
import {
  figures,
  hetznerPrices,
  history,
  ids,
  onServers,
  reading,
  readingsOf,
  server,
  texts,
  validated,
  withServers,
  withServerType,
  withWorker,
} from "./__fixtures__/rule-readings";
import { capacityRules } from "./capacity";
import { growthRules } from "./growth";
import { scalingRules } from "./scaling";
import { sizeRules } from "./size";

const one = testPlan({ deployed: true });
const growth = validated(growthRules);
const scaling = validated(scalingRules);
/** Size, scale-out and growth, decided and compared as `runAdvise` does. */
const compared = validated(capacityRules);

const BUSY = { loadOverCpus: 0.35, cpuP95: 0.95 };

describe("a larger server or a second one", () => {
  it("compares both prices over the same month and recommends the cheaper", () => {
    const proposals = compared(
      readingsOf(withServerType(one, "cx23"), { servers: figures({ app: BUSY }) }),
    );
    const larger = proposals.find((p) => p.id === "size.app.larger");
    const second = proposals.find((p) => p.id === "size.app.scale-out");
    if (larger?.price === undefined || second?.price === undefined) throw new Error("no prices");
    const more = {
      larger: larger.price.after - larger.price.before,
      second: second.price.after - second.price.before,
    };
    // The second server: a cx23 and its IPv4 address, without backups.
    expect(more.second).toBeCloseTo(5.99, 2);
    for (const proposal of [larger, second]) {
      expect(texts(proposal)).toContain(
        "A larger server (size.app.larger) and one server more (size.app.scale-out) both give the app more room, each for this much more a month",
      );
      expect(texts(proposal)).toContain(
        `[€${more.larger.toFixed(2)} against €${more.second.toFixed(2)}]`,
      );
      expect(texts(proposal)).toContain(
        "OpsCrew recommends the larger server: it costs no more, gives every part of the app more room",
      );
    }
  });

  it("recommends the second server when it costs less", () => {
    const prices = hetznerPrices();
    const dear = {
      ...prices,
      offers: prices.offers.map((o) =>
        o.id === "cx33" ? { ...o, monthly: { amount: 80, currency: "EUR" as const } } : o,
      ),
    };
    const proposals = compared(
      readingsOf(withServerType(one, "cx23"), {
        servers: figures({ app: BUSY }),
        prices: [dear],
      }),
    );
    const second = proposals.find((p) => p.id === "size.app.scale-out");
    expect(texts(second)).toContain(
      "OpsCrew recommends the server more: it costs less, and no server has to change its type. It takes web requests only",
    );
  });

  it("says a second server is the way when no larger type is there", () => {
    const proposals = compared(
      readingsOf(withServerType(one, "cx33"), {
        servers: { app: server(reading({ cpus: 4 }), history(BUSY)) },
      }),
    );
    expect(texts(proposals.find((p) => p.id === "size.app.scale-out"))).toContain(
      "No larger server type there holds the load, so one server more is the way to more room",
    );
    expect(JSON.stringify(proposals)).not.toContain("OpsCrew recommends");
  });

  it("says the price of a second server is unknown on a server without a price list", () => {
    const [second] = scaling(readingsOf(one, { servers: figures({ app: BUSY }), prices: [] }));
    expect(second).toMatchObject({ id: "size.app.scale-out" });
    expect(second?.price).toBeUndefined();
    expect(texts(second)).toContain("what one more costs is not known here");
  });
});

describe("the workers fill the server", () => {
  const worker = withWorker(withServerType(one, "cx23"), "jobs", 512);
  const containers = [
    { service: "app", cpuP95: 0.3, memoryP95: 200 },
    { service: "jobs", cpuP95: 1.3, memoryP95: 200 },
  ];

  it("proposes another copy of the worker, not a second web server", () => {
    const proposals = scaling(
      readingsOf(worker, { servers: figures({ app: { ...BUSY, containers } }) }),
    );
    expect(ids(proposals)).toEqual(["size.app.worker-jobs-copy"]);
    expect(proposals[0]).toMatchObject({
      title: "Run another copy of worker jobs, on a server of its own",
      urgency: "when-convenient",
      server: "app",
      apply: { kind: "manual", text: expect.stringContaining("`servers` of worker jobs") },
    });
    expect(texts(proposals[0])).toContain(
      "Worker jobs uses at least half of server app's CPU time at the 95th percentile [65%]",
    );
    expect((proposals[0]?.price?.after ?? 0) - (proposals[0]?.price?.before ?? 0)).toBeCloseTo(
      5.99,
      2,
    );
  });

  it("keeps the second web server when the web process is what fills it", () => {
    const web = [
      { service: "app", cpuP95: 1.4 },
      { service: "jobs", cpuP95: 0.2 },
    ];
    expect(
      ids(scaling(readingsOf(worker, { servers: figures({ app: { ...BUSY, containers: web } }) }))),
    ).toEqual(["size.app.scale-out"]);
  });

  it("names what the worker keeps on the server first", () => {
    const kept: DeployPlan = { ...worker, storage: { files: { dir: "uploads" } } } as DeployPlan;
    const [blocked] = scaling(
      readingsOf(kept, { servers: figures({ app: { ...BUSY, containers } }) }),
    );
    expect(blocked?.id).toBe("size.app.worker-jobs-copy-blocked");
    expect(texts(blocked)).toContain("uploads");
    expect(blocked?.price).toBeUndefined();
  });

  it("proposes no copy of anything when a worker that must run alone fills it", () => {
    const alone = {
      ...worker,
      processes: {
        ...worker.processes,
        workers: worker.processes.workers.map((w) => ({ ...w, single: true })),
      },
    };
    const readings = readingsOf(alone, { servers: figures({ app: { ...BUSY, containers } }) });
    expect(scaling(readings)).toEqual([]);
    const [larger, ...rest] = compared(readings);
    expect([larger?.id, ids(rest)]).toEqual(["size.app.larger", []]);
    expect(texts(larger)).toContain(
      "Worker jobs is what fills it, and it must run as one copy (`single: true`), so another server can't take a part of its work [65%]",
    );
  });
});

describe("an app with several copies", () => {
  const two = withServers(withServerType(one, "cx23"), ["web2"]);

  it("proposes one more web server when all are under load", () => {
    const proposals = growth(
      readingsOf(two, { servers: figures({ app: BUSY, web2: { ...BUSY, loadOverCpus: 0.3 } }) }),
    );
    expect(ids(proposals)).toEqual(["size.app.one-more-copy"]);
    expect(proposals[0]?.title).toBe("Add one more web server to the 2 that share the traffic");
    expect(texts(proposals[0])).toContain(
      "The 15-minute load was above the CPUs of every server with a copy of the web process (app and web2) [at least 30% of the time on each]",
    );
    expect(proposals[0]?.price).toBeDefined();
  });

  it("proposes none while one of them has room, or on less than a day of history", () => {
    expect(growth(readingsOf(two, { servers: figures({ app: BUSY, web2: {} }) }))).toEqual([]);
    const short = { ...BUSY, days: 0.5 };
    expect(growth(readingsOf(two, { servers: figures({ app: short, web2: short }) }))).toEqual([]);
    expect(growth(readingsOf(two, { servers: figures({ app: BUSY }) }))).toEqual([]);
  });

  it("proposes one fewer when all were idle and the rest hold the load", () => {
    const idle = { cpuP95: 0.12, loadOverCpus: 0, memoryP95: 0.25 };
    const proposals = growth(readingsOf(two, { servers: figures({ app: idle, web2: idle }) }));
    expect(ids(proposals)).toEqual(["cost.app.one-fewer-copy"]);
    const [fewer] = proposals;
    expect(fewer).toMatchObject({
      category: "cost",
      server: "web2",
      title: "Run the web process on 1 server instead of 2: take away server web2",
    });
    expect((fewer?.price?.before ?? 0) - (fewer?.price?.after ?? 0)).toBeCloseTo(5.99, 2);
    expect(texts(fewer)).toContain(
      "The CPUs and memory of server app hold all of it, and stay at or under 60% in use [about 24% of the CPUs and 50% of the memory]",
    );
  });

  it("proposes none fewer for a busy hour, a week not read yet, or a server that does more", () => {
    const idle = { cpuP95: 0.12, loadOverCpus: 0, memoryP95: 0.25 };
    for (const past of [
      { ...idle, days: 6 },
      { ...idle, loadOverCpus: 0.1 },
      { ...idle, cpuP95: 0.45 },
      { ...idle, memoryP95: 0.9 },
      // Each server has room for its own memory, but none for the other's as well.
      { ...idle, memoryP95: 0.4 },
    ]) {
      expect(growth(readingsOf(two, { servers: figures({ app: past, web2: past }) }))).toEqual([]);
    }
    const data: DeployPlan = {
      ...two,
      services: two.services.map((s) => (s.name === "db" ? { ...s, server: "web2" } : s)),
    };
    expect(growth(readingsOf(data, { servers: figures({ app: idle, web2: idle }) }))).toEqual([]);
  });

  it("counts the memory of each server that stays, which another one's room doesn't help", () => {
    const three = withServers(withServerType(one, "cx23"), ["web2", "web3"]);
    const idle = { cpuP95: 0.05, loadOverCpus: 0, memoryP95: 0.2 };
    const of = (app: number) =>
      ids(
        growth(
          readingsOf(three, {
            servers: figures({ app: { ...idle, memoryP95: app }, web2: idle, web3: idle }),
          }),
        ),
      );
    // web3's 20% goes to app and web2, half each: 60% of app at the most.
    expect(of(0.45)).toEqual(["cost.app.one-fewer-copy"]);
    expect(of(0.55)).toEqual([]);
  });

  it("never judges copies autoscaling keeps idle", () => {
    const scaled = {
      ...two,
      scaling: { autoscale: { statelessCopies: ["web2"], minCopies: 1, maxCopies: 2 } },
    } as unknown as DeployPlan;
    const idle = { cpuP95: 0.02, loadOverCpus: 0, memoryP95: 0.1 };
    const readings = readingsOf(scaled, { servers: figures({ app: idle, web2: idle }) });
    expect(growth(readings)).toEqual([]);
    // Nor by a smaller type for the server that waits.
    const larger = {
      ...scaled,
      servers: scaled.servers?.map((s) => ({ ...s, target: { ...s.target, serverType: "cx33" } })),
    } as DeployPlan;
    const smaller = sizeRules(readingsOf(larger, { servers: readings.servers }));
    expect(ids(smaller).filter((id) => id.includes("web2"))).toEqual([]);
  });

  it("proposes one more or one fewer copy of a worker on several servers", () => {
    const plan = onServers(
      withWorker(withServers(withServerType(one, "cx23"), ["jobs2"], []), "jobs", 512),
      ["jobs2"],
    );
    const containers = [{ service: "jobs", cpuP95: 1.5 }];
    const more = growth(
      readingsOf(plan, {
        servers: figures({ app: { ...BUSY, containers }, jobs2: { ...BUSY, containers } }),
      }),
    );
    expect(ids(more)).toEqual(["size.app.worker-jobs-copy"]);
    const idle = { cpuP95: 0.1, loadOverCpus: 0, memoryP95: 0.25 };
    const fewer = growth(readingsOf(plan, { servers: figures({ app: idle, jobs2: idle }) }));
    expect(ids(fewer)).toEqual(["cost.app.worker-jobs-one-fewer-copy"]);
    expect(fewer[0]?.server).toBe("jobs2");
  });
});
