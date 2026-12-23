/**
 * Advise's one decision on capacity (100, T10010): what fills or idles each server first, then at
 * most one change up or down for a load, and nothing that adds beside something that removes.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeRequirements, offer, testPlan } from "../../testing";
import type { PriceList } from "../types";
import {
  figures,
  history,
  ids,
  MB,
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
import { costRules } from "./cost";
import { growthRules } from "./growth";
import { scalingRules } from "./scaling";

const capacity = validated(capacityRules);
const growth = validated(growthRules);
const scaling = validated(scalingRules);
const one = testPlan({ deployed: true });

/** Types with the same disk, so a smaller one can hold it: 2, 4 and 8 CPUs. */
const LINE: PriceList = {
  provider: "hetzner",
  location: "nbg1",
  offers: [
    offer({ id: "small", vcpus: 2, memoryGb: 4, diskGb: 80, price: 10 }),
    offer({ id: "mid", vcpus: 4, memoryGb: 8, diskGb: 80, price: 20 }),
    offer({ id: "big", vcpus: 8, memoryGb: 16, diskGb: 80, price: 40 }),
  ],
  extras: {
    ipv4Monthly: { amount: 0.5, currency: "EUR" },
    backupPercent: 20,
    pricesIncludeVat: false,
    source: "static",
    asOf: "2026-09-01T00:00:00.000Z",
  },
};

/** `plan` with every server of the type `serverType`. */
function allOf(plan: DeployPlan, serverType: string): DeployPlan {
  return {
    ...withServerType(plan, serverType),
    servers: plan.servers?.map((s) => ({ ...s, target: { ...s.target, serverType } })),
  } as DeployPlan;
}

const IDLE = { cpuP95: 0.25, memoryP95: 0.2, loadOverCpus: 0 };
const BUSY = { loadOverCpus: 0.35, cpuP95: 0.95 };
const jobs = (cpuP95: number, app = 0.1) => [
  { service: "app", cpuP95: app },
  { service: "jobs", cpuP95 },
];

describe("idle capacity is given back once", () => {
  const two = allOf(withServers(one, ["web2"]), "mid");
  const readings = readingsOf(two, {
    servers: figures({ app: IDLE, web2: IDLE }, 4),
    prices: [LINE],
  });

  it("takes a server away or makes them smaller, never both: 2 servers with 4 CPUs at 25%", () => {
    const proposals = capacity(readings);
    expect(ids(proposals)).toEqual(["cost.app.one-fewer-copy"]);
    // What the smaller types would save is compared in it: 20.50 less against 12 + 10 less.
    expect(texts(proposals[0])).toContain(
      "The other way to spend less is a smaller type instead (Move server app to small (2 vCPU, 4 GB memory, 80 GB disk); Move server web2 to small (2 vCPU, 4 GB memory, 80 GB disk)). Both ways count the same idle CPUs and memory, so do one of them, never both. They save this much a month",
    );
    expect(texts(proposals[0])).toMatch(/\[€20\.50 against €\d+\.\d\d\]/);
  });

  it("proposes one smaller server at a time among those that share a process", () => {
    const eight = readingsOf(allOf(two, "big"), {
      servers: figures({ app: { ...IDLE, loadOverCpus: 0.1 }, web2: IDLE }, 8),
      prices: [LINE],
    });
    expect(ids(capacity(eight))).toEqual(["size.app.smaller"]);
  });

  it("takes away one copy a run, of one process", () => {
    const plan = allOf(
      onServers(withWorker(withServers(one, ["jobs2", "mail2"], []), "jobs", 256), ["jobs2"]),
      "mid",
    );
    const [worker] = plan.processes.workers;
    if (worker === undefined) throw new Error("no worker");
    const twoWorkers: DeployPlan = {
      ...plan,
      processes: {
        ...plan.processes,
        workers: [worker, { ...worker, name: "mail", servers: ["mail2"] }],
      },
    };
    const idle = figures({ app: IDLE, jobs2: IDLE, mail2: IDLE }, 4);
    const given = readingsOf(twoWorkers, { servers: idle, prices: [LINE] });
    expect(ids(growth(given))).toEqual(["cost.app.worker-jobs-one-fewer-copy"]);
    expect(ids(capacity(given))).toEqual(["cost.app.worker-jobs-one-fewer-copy"]);
  });

  it("removes nothing while anything is short of capacity", () => {
    const plan = allOf(withServers(one, ["web2", "data"], ["web2"]), "mid");
    const apart: DeployPlan = {
      ...plan,
      services: plan.services.map((s) => (s.name === "db" ? { ...s, server: "data" } : s)),
    };
    const servers = figures({ app: IDLE, web2: IDLE, data: { ...BUSY, memoryP95: 0.2 } }, 4);
    expect(ids(capacity(readingsOf(apart, { servers, prices: [LINE] })))).toEqual([
      "size.data.larger",
    ]);
  });

  it("names it as a way under the budget", () => {
    const over = {
      ...readings,
      requirements: makeRequirements({ budgetMonthly: { amount: 30, currency: "EUR" } }),
    };
    const proposals = validated(costRules)(over);
    expect(texts(proposals.find((p) => p.id === "cost.env.budget"))).toContain(
      "cost.app.one-fewer-copy (saves €20.50)",
    );
  });
});

describe("a removal needs a full window with today's copies", () => {
  it("proposes no second removal from the figures of three servers after one of them went", () => {
    // app and web2 are left of three: 14 days at 20% hold what web3 did as well.
    const left = allOf(withServers(one, ["web2"]), "mid");
    const past = {
      ...IDLE,
      cpuP95: 0.2,
      unsettled: "server web3 had a copy of the web process in these days",
    };
    const readings = readingsOf(left, {
      servers: figures({ app: past, web2: past }, 4),
      prices: [LINE],
    });
    expect(capacity(readings)).toEqual([]);
    const { unsettled: _gone, ...settled } = past;
    expect(
      ids(capacity({ ...readings, servers: figures({ app: settled, web2: settled }, 4) })),
    ).toEqual(["cost.app.one-fewer-copy"]);
  });

  it("proposes none when the figures of one of the servers stopped", () => {
    const readings = readingsOf(allOf(withServers(one, ["web2"]), "mid"), {
      servers: figures({ app: IDLE, web2: { ...IDLE, unsettled: "its figures stopped" } }, 4),
      prices: [LINE],
    });
    expect(capacity(readings)).toEqual([]);
  });
});

describe("nothing goes while what it would move is in trouble", () => {
  const two = allOf(withServers(one, ["web2"]), "mid");
  const removals = (plan: DeployPlan, servers: Parameters<typeof figures>[0], cpus = 4) =>
    ids(capacity(readingsOf(plan, { servers: figures(servers, cpus), prices: [LINE] }))).filter(
      (id) => id.includes("fewer") || id.includes("smaller"),
    );
  /** The web process of an idle server, killed for memory 9 times. */
  const killed = {
    ...IDLE,
    containers: [{ service: "app", memoryMax: 512 * MB, limit: 512 * MB, oomKills: 9 }],
  };

  it("keeps both servers when the web process was killed for memory on one of them", () => {
    for (const servers of [
      { app: killed, web2: IDLE },
      { app: IDLE, web2: killed },
    ]) {
      expect(removals(two, servers)).toEqual([]);
      // The larger servers would take a smaller type, not a copy less.
      expect(removals(allOf(two, "big"), servers, 8)).toEqual([]);
    }
    expect(
      ids(
        capacity(
          readingsOf(two, {
            servers: figures({ app: killed, web2: IDLE }, 4),
            prices: [LINE],
          }),
        ),
      ),
    ).toEqual(["size.app.app-limit"]);
  });

  it("keeps them while the web process is at its limit, keeps restarting or a disk fills", () => {
    const web = (o: object) => ({ ...IDLE, containers: [{ service: "app", ...o }] });
    for (const past of [
      web({ memoryMax: 510 * MB, limit: 512 * MB }),
      web({ oomKills: 1 }),
      web({ restarts: 5 }),
      { ...IDLE, diskFullInDays: 5 },
    ]) {
      expect(removals(two, { app: IDLE, web2: past })).toEqual([]);
      expect(removals(allOf(two, "big"), { app: IDLE, web2: past }, 8)).toEqual([]);
    }
  });

  it("takes a worker's copy away while only another process is in trouble", () => {
    const plan = allOf(
      onServers(withWorker(withServers(one, ["jobs2"], []), "jobs", 256), ["jobs2"]),
      "mid",
    );
    const web = { ...IDLE, containers: [{ service: "app", restarts: 5 }] };
    expect(removals(plan, { app: web, jobs2: IDLE })).toEqual([
      "cost.app.worker-jobs-one-fewer-copy",
    ]);
  });
});

describe("one server more for one load", () => {
  /** Worker jobs on app and jobs2, both servers full of it. */
  const several = onServers(
    withWorker(withServers(withServerType(one, "small"), ["jobs2"], []), "jobs", 256),
    ["jobs2"],
  );
  const full = figures({
    app: { ...BUSY, containers: jobs(1.4) },
    jobs2: { ...BUSY, containers: jobs(1.8, 0) },
  });

  it("proposes the worker's copy alone when it fills the server of the web process too", () => {
    const readings = readingsOf(allOf(several, "small"), { servers: full, prices: [LINE] });
    expect(scaling(readings)).toEqual([]);
    expect(
      ids(capacity(readings)).filter((id) => id.startsWith("size.app.") && !id.endsWith(".larger")),
    ).toEqual(["size.app.worker-jobs-copy"]);
  });

  it("proposes no web server for a worker's load, whatever keeps the worker from a copy", () => {
    const [worker] = several.processes.workers;
    if (worker === undefined) throw new Error("no worker");
    const workers = (w: Partial<typeof worker>): DeployPlan => ({
      ...several,
      processes: { ...several.processes, workers: [{ ...worker, ...w }] },
    });
    for (const plan of [workers({ single: true, servers: [] }), workers({})]) {
      // Only app is full: jobs2 has room, so another copy of the worker isn't the answer either.
      const servers = figures({
        app: { ...BUSY, containers: jobs(1.4) },
        jobs2: { containers: jobs(0.2, 0) },
      });
      const found = ids(capacity(readingsOf(plan, { servers, prices: [LINE] })));
      expect(found).toEqual(["size.app.larger"]);
    }
  });

  it("proposes no web server when several web servers are full of a worker", () => {
    const plan = onServers(
      withWorker(withServers(withServerType(one, "small"), ["web2"]), "jobs", 256),
      ["web2"],
    );
    const servers = figures({
      app: { ...BUSY, containers: jobs(1.4) },
      web2: { ...BUSY, containers: jobs(1.4) },
    });
    expect(ids(growth(readingsOf(plan, { servers })))).toEqual(["size.app.worker-jobs-copy"]);
  });

  it("proposes no web server when the database fills the server", () => {
    const containers = [
      { service: "app", cpuP95: 0.3 },
      { service: "db", cpuP95: 1.4 },
    ];
    const readings = readingsOf(withServerType(one, "small"), {
      servers: figures({ app: { ...BUSY, containers } }),
      prices: [LINE],
    });
    expect(scaling(readings)).toEqual([]);
    expect(ids(capacity(readings))).toEqual(["size.app.larger"]);
  });

  it("says that a larger server and one more are two ways for one load, also without a price", () => {
    const kept = { ...withServerType(one, "small"), storage: { files: { dir: "uploads" } } };
    const proposals = capacity(
      readingsOf(kept as DeployPlan, { servers: figures({ app: BUSY }), prices: [LINE] }),
    );
    expect(ids(proposals)).toEqual(["size.app.larger", "size.app.scale-out-blocked"]);
    expect(texts(proposals[0])).toContain(
      "size.app.scale-out-blocked is the other way to more room for the same load: do one of the two",
    );
    expect(texts(proposals[1])).toContain(
      "size.app.larger is the other way to more room for the same load: do one of the two",
    );
  });
});

describe("what stands in the way of a second web server", () => {
  const busy = { servers: figures({ app: BUSY }), prices: [LINE] };
  const of = (change: object) =>
    scaling(readingsOf({ ...withServerType(one, "small"), ...change } as DeployPlan, busy));

  it("names public ports, a LinuxGSM game, a game server's agent and no web process", () => {
    for (const [change, words] of [
      [
        { app: { ...one.app, publicPorts: [{ port: 25565, protocol: "tcp" }] } },
        "The app publishes ports of its server (app.publicPorts)",
      ],
      [{ gameServer: { runtime: "linuxgsm" } }, "The game server runs with LinuxGSM"],
      [
        { gameServer: { runtime: "docker", agent: { enabled: true } } },
        "The game server's action agent",
      ],
      [{ app: { ...one.app, healthCheck: { command: "true" } } }, "The app has no web process"],
    ] as const) {
      const [blocked, ...more] = of(change);
      expect([blocked?.id, more]).toEqual(["size.app.scale-out-blocked", []]);
      expect(texts(blocked)).toContain(words);
    }
    expect(ids(of({}))).toEqual(["size.app.scale-out"]);
  });

  it("ends the id of one more web server with -blocked as well", () => {
    const plan = {
      ...withServers(withServerType(one, "small"), ["web2"]),
      storage: { files: { dir: "uploads" } },
    } as DeployPlan;
    const [blocked] = growth(readingsOf(plan, { servers: figures({ app: BUSY, web2: BUSY }) }));
    expect(blocked?.id).toBe("size.app.one-more-copy-blocked");
    expect(texts(blocked)).toContain("uploads");
    expect(blocked?.price).toBeUndefined();
  });
});

describe("memory", () => {
  it("counts every container of a worker, and proposes its copy, not a web server", () => {
    const plan = withWorker(withServerType(one, "small"), "jobs", 512, 3);
    const containers = [
      { service: "app", memoryP95: 600 * MB },
      { service: "jobs", memoryP95: 800 * MB },
    ];
    const servers = { app: server(reading({ cpus: 2 }), history({ memoryP95: 0.9, containers })) };
    expect(ids(scaling(readingsOf(plan, { servers, prices: [LINE] })))).toEqual([
      "size.app.worker-jobs-copy",
    ]);
  });
});
