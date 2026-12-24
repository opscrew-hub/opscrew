/**
 * When advise proposes a kernel setting (feature 106, T10607; FR-10612, FR-10615, decision 9): each
 * row with and without its evidence, each conflict, and one server seen from each of its apps.
 */
import type { TuningFacts, TuningLook, TuningLookContainer } from "@opscrew/connector-ssh-host";
import type { DeployPlan, TuningEntry } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { benchmarkReport, freshTuning, quietLook, quietNetwork, testPlan } from "../../testing";
import { ProposalSchema, type Readings } from "../types";
import { readingsOf, texts } from "./__fixtures__/rule-readings";
import { tuningAdvice } from "./tuning";

const base = testPlan({ deployed: true });

const withRedis = (plan: DeployPlan, name = "cache"): DeployPlan => {
  const [db] = plan.services;
  if (db === undefined) throw new Error("the fixture has a database");
  return {
    ...plan,
    services: [...plan.services, { ...db, name, kind: "valkey" } as typeof db],
  };
};
const { port: _port, healthPath: _health, ...noWeb } = base.app;
const bot = {
  ...base,
  app: { ...noWeb, mode: "no-port" } as unknown as DeployPlan["app"],
} as DeployPlan;
const game = { ...bot, gameServer: { agent: { query: { port: 27015 } } } } as unknown as DeployPlan;
const named = (plan: DeployPlan, name: string): DeployPlan => ({
  ...plan,
  app: { ...plan.app, name },
});

const container = (over: Partial<TuningLookContainer> = {}): TuningLookContainer => ({
  project: "shop",
  service: "app",
  image: "ghcr.io/example/shop:1",
  memoryBytes: 512 * 1024 ** 2,
  counts: quietNetwork(),
  limits: { somaxconn: 4096, synBacklog: 512, ports: { low: 32_768, high: 60_999, used: 5 } },
  files: { used: 20, limit: 1024 },
  ...over,
});
const valkey = container({ service: "cache", image: "valkey/valkey:8-alpine@sha256:ab" });
const postgres = container({ service: "db", image: "postgres:17-alpine" });

interface Scene {
  plan?: DeployPlan;
  look?: Partial<TuningLook>;
  live?: Record<string, string>;
  facts?: Partial<TuningFacts>;
  readings?: Partial<Readings>;
  server?: string;
}

function advise({ plan = base, look = {}, live, facts, readings, server = "app" }: Scene) {
  const advice = tuningAdvice(
    readingsOf(plan, {
      tuning: { [server]: { facts: { ...freshTuning(live), ...facts }, look: quietLook(look) } },
      ...readings,
    }),
  );
  for (const proposal of advice.proposals) {
    expect(ProposalSchema.parse(proposal)).toEqual(proposal);
    // What it is, what it risks and where that is from, on every one.
    const said = texts(proposal);
    expect(said).toContain("What it does: ");
    expect(said).toContain("What it risks: ");
    expect(said).toMatch(/Source: https:\/\//);
    for (const { text, figure } of proposal.reasons) {
      expect(text).not.toMatch(/\.$/);
      if (figure !== undefined) expect(text).not.toContain(figure);
    }
  }
  const entries = advice.proposals.flatMap(({ apply }) =>
    apply.kind === "plan" && apply.change.kind === "tuning" ? apply.change.entries : [],
  );
  const set = Object.fromEntries(
    entries.map((entry: TuningEntry) => [
      `${entry.service === undefined ? "" : `${entry.service} `}${entry.setting}`,
      entry.value,
    ]),
  );
  return { ...advice, set, entries };
}

const nothing = { proposals: [], notProposed: [], set: {}, entries: [] };

describe("tuningAdvice", () => {
  it("proposes nothing on a quiet server, or where nothing was read", () => {
    expect(advise({})).toEqual(nothing);
    expect(advise({ look: { containers: [container(), postgres] } })).toEqual(nothing);
    expect(advise({ readings: { tuning: undefined } as never })).toEqual(nothing);
  });

  describe("vm.overcommit_memory", () => {
    const plan = withRedis(base);
    const only = { "transparent-hugepages": "madvise" };
    it("for Redis or Valkey, with its old and new value and its source", () => {
      const { proposals, set, notProposed } = advise({
        plan,
        live: only,
        look: { containers: [container(), valkey, postgres] },
      });
      expect(set).toEqual({ "vm.overcommit_memory": 1 });
      expect(notProposed).toEqual([]);
      expect(proposals[0]).toMatchObject({
        id: "reliability.app.tuning-overcommit",
        category: "reliability",
        urgency: "when-convenient",
        server: "app",
        title: "Tune the app's server: vm.overcommit_memory from 0 to 1",
      });
      expect(texts(proposals[0])).toContain("https://redis.io/docs/");
    });
    it("not without Redis, nor when it is so already", () => {
      expect(advise({ live: only })).toEqual(nothing);
      expect(advise({ plan, live: { ...only, "vm.overcommit_memory": "1" } })).toEqual(nothing);
    });
    it.each([
      ["in a container without a memory limit", { containers: [{ ...postgres, memoryBytes: 0 }] }],
      ["on the server itself", { outside: ["postgres" as const] }],
    ])("not beside a PostgreSQL %s, and says why", (_where, look) => {
      const { proposals, notProposed } = advise({ plan, live: only, look });
      expect(proposals).toEqual([]);
      expect(notProposed).toEqual([
        expect.stringMatching(
          /^vm\.overcommit_memory on the app's server: cache wants 1 .*PostgreSQL.* wants 2 /,
        ),
      ]);
    });
    it("leaves the owner's 2, and says so", () => {
      const { proposals, notProposed } = advise({
        plan,
        live: { ...only, "vm.overcommit_memory": "2" },
      });
      expect(proposals).toEqual([]);
      expect(notProposed).toEqual([
        expect.stringContaining(
          "vm.overcommit_memory on the app's server is 2, which OpsCrew did not set",
        ),
      ]);
    });
  });

  describe("transparent huge pages", () => {
    const plan = withRedis(base);
    const live = { "vm.overcommit_memory": "1" };
    const old = { ...valkey, hugePages: true };
    it("madvise beside other programs, never when Redis is alone", () => {
      const beside = advise({ plan, live, look: { containers: [container(), old] } });
      expect(beside.set).toEqual({ "transparent-hugepages": "madvise" });
      expect(texts(beside.proposals[0])).toContain("OpsCrew uses madvise where other programs");
      const alone = advise({ plan, live, look: { containers: [old] } });
      expect(alone.set).toEqual({ "transparent-hugepages": "never" });
      expect(alone.proposals[0]?.title).toBe(
        "Tune the app's server: transparent-hugepages from always to never",
      );
    });
    it("not without Redis, nor when they are off for most already", () => {
      expect(advise({ live })).toEqual(nothing);
      const look = { containers: [old] };
      expect(advise({ plan, look, live: { ...live, "transparent-hugepages": "never" } })).toEqual(
        nothing,
      );
    });
    it("not for a Redis or Valkey that turned them off itself, or that didn't say", () => {
      for (const one of [{ ...valkey, hugePages: false }, valkey])
        expect(advise({ plan, live, look: { containers: [one] } })).toEqual(nothing);
      // Another app's Redis is that app's to speak for.
      const theirs = { ...old, project: "blog" };
      expect(advise({ plan, live, look: { containers: [valkey, theirs] } })).toEqual(nothing);
    });
    it.each([
      ["mongo:7.0.14", { "transparent-hugepages": "madvise" }],
      ["mongo:8.0", {}],
      ["mongo:latest", {}],
      ["registry.example.com:5000/mongo", {}],
    ])("beside %s, by what that version wants", (image, set) => {
      const docs = container({ service: "docs", image });
      expect(advise({ plan, live, look: { containers: [old, docs] } }).set).toEqual(set);
    });
    it.each([
      ["in a container", { containers: [old, container({ service: "docs", image: "mongo:8" })] }],
      ["on the server itself", { containers: [old], outside: ["mongodb" as const] }],
    ])("not beside a MongoDB %s, and says why", (_where, look) => {
      const { proposals, notProposed } = advise({ plan, live, look });
      expect(proposals).toEqual([]);
      expect(notProposed).toEqual([
        expect.stringMatching(
          /^transparent-hugepages on the app's server: cache wants them off .*MongoDB.* wants them on, /,
        ),
      ]);
    });
  });

  describe("net.core.rmem_max", () => {
    it("twice the live value when UDP packets were dropped, at most 8 MB", () => {
      const look = { containers: [container({ counts: quietNetwork({ udpReceive: 3 }) })] };
      const { set, proposals } = advise({ plan: game, look });
      expect(set).toEqual({ "net.core.rmem_max": 425_984 });
      expect(texts(proposals[0])).toContain("[3 dropped]");
      expect(texts(proposals[0])).toContain("OpsCrew's own choice");
      expect(advise({ look, live: { "net.core.rmem_max": "5000000" } }).set).toEqual({
        "net.core.rmem_max": 8_388_608,
      });
      const most = advise({ look, live: { "net.core.rmem_max": "8388608" } });
      expect(most.proposals).toEqual([]);
      expect(most.notProposed).toEqual([expect.stringContaining("too slow to read them")]);
    });
    it("after a benchmark that dropped some, until the plan has the setting", () => {
      const benchmarks = { app: benchmarkReport({}, { udpErrors: 12 }) };
      const after = advise({ plan: game, readings: { benchmarks } });
      expect(after.set).toEqual({ "net.core.rmem_max": 425_984 });
      expect(after.proposals[0]?.reasons[0]).toMatchObject({
        text: expect.stringContaining("the benchmark of 2026-12-24"),
        figure: "12 dropped",
        basis: { kind: "one-reading", at: "2026-12-24T12:00:00.000Z" },
      });
      const tuned = {
        ...game,
        tuning: [{ setting: "net.core.rmem_max", value: 425_984 } as const],
      };
      expect(advise({ plan: tuned, readings: { benchmarks } })).toEqual(nothing);
      expect(
        advise({ readings: { benchmarks: { app: benchmarkReport({}, { udpErrors: 0 }) } } }),
      ).toEqual(nothing);
    });
  });

  it("net.core.wmem_max: when UDP packets could not be sent, and only then", () => {
    const look = { host: { counts: quietNetwork({ udpSend: 2 }) } };
    const { set, proposals } = advise({ look });
    expect(set).toEqual({ "net.core.wmem_max": 425_984 });
    expect(texts(proposals[0])).toContain("send buffer or the network card's queue was full");
    expect(advise({ look, live: { "net.core.wmem_max": "8388608" } }).proposals).toEqual([]);
  });

  it("net.core.netdev_max_backlog: when packets were dropped before the CPU, at most 8000", () => {
    const look = { packetsDropped: 1 };
    expect(advise({ look }).set).toEqual({ "net.core.netdev_max_backlog": 2000 });
    expect(advise({ look, live: { "net.core.netdev_max_backlog": "5000" } }).set).toEqual({
      "net.core.netdev_max_backlog": 8000,
    });
    expect(advise({ look, live: { "net.core.netdev_max_backlog": "8000" } })).toMatchObject({
      proposals: [],
      notProposed: [expect.stringContaining("the CPU is too slow")],
    });
  });

  describe("net.core.somaxconn and tcp_max_syn_backlog", () => {
    const counts = quietNetwork({ listenOverflows: 4 });
    it("on the container whose connections were refused", () => {
      const copies = [container(), container({ counts })];
      const { set, proposals } = advise({ look: { containers: copies } });
      expect(set).toEqual({
        "app net.core.somaxconn": 8192,
        "app net.ipv4.tcp_max_syn_backlog": 1024,
      });
      expect(proposals).toHaveLength(1);
      expect(proposals[0]?.title).toBe(
        "Tune the container of app: net.core.somaxconn from 4096 to 8192 and net.ipv4.tcp_max_syn_backlog from 512 to 1024",
      );
      expect(texts(proposals[0])).toContain("[4 refused]");
    });
    it("on the server for a program outside the containers", () => {
      expect(advise({ look: { host: { counts } } }).set).toEqual({
        "net.core.somaxconn": 8192,
        "net.ipv4.tcp_max_syn_backlog": 1024,
      });
    });
    it("not when the program itself asked for a shorter queue, and says so", () => {
      const limits = {
        somaxconn: 4096,
        synBacklog: 512,
        ports: { low: 32_768, high: 60_999, used: 5 },
        longestQueue: 511,
      };
      for (const look of [
        { host: { counts, limits } },
        { containers: [container({ counts, limits })] },
      ]) {
        expect(advise({ look })).toMatchObject({
          proposals: [],
          notProposed: [expect.stringMatching(/asked for a queue of 511 itself.*backlog/)],
        });
      }
      const asked = { ...limits, longestQueue: 4096 };
      expect(advise({ look: { host: { counts, limits: asked } } }).proposals).toHaveLength(1);
    });
    it("not for the edge or a container that is not the app's", () => {
      const caddy = container({ project: "edge", service: "caddy", counts });
      expect(advise({ look: { containers: [caddy] } })).toEqual(nothing);
    });
  });

  it("nf_conntrack_max: above 75 % in use, soon", () => {
    const live = { "net.netfilter.nf_conntrack_max": "1000" };
    const { set, proposals } = advise({ live, look: { conntrack: { used: 751, max: 1000 } } });
    expect(set).toEqual({ "net.netfilter.nf_conntrack_max": 2000 });
    expect(proposals[0]).toMatchObject({ urgency: "soon" });
    expect(texts(proposals[0])).toContain("[751 of 1000]");
    expect(advise({ live, look: { conntrack: { used: 750, max: 1000 } } })).toEqual(nothing);
  });

  it("ip_local_port_range: a container that uses above 75 % of its ports", () => {
    const using = (used: number, low = 32_768, high = 60_999) => ({
      containers: [
        container({ limits: { somaxconn: 4096, synBacklog: 512, ports: { low, high, used } } }),
      ],
    });
    // 75 % of 28232 ports are 21174.
    const { set, proposals } = advise({ plan: bot, look: using(21_175) });
    expect(set).toEqual({ "app net.ipv4.ip_local_port_range": "15000 64999" });
    expect(proposals[0]).toMatchObject({ urgency: "soon" });
    expect(advise({ plan: bot, look: using(21_174) })).toEqual(nothing);
    expect(advise({ plan: bot, look: using(49_000, 15_000, 64_999) })).toEqual(nothing);
  });

  it("open files: a container above 75 % of its limit, that one alone", () => {
    const using = (used: number, limit = 1024) => ({
      containers: [container(), { ...postgres, files: { used, limit } }],
    });
    const { set, proposals } = advise({ look: using(769) });
    expect(set).toEqual({ "db open-files": 2048 });
    expect(texts(proposals[0])).toContain("[769 of 1024]");
    expect(advise({ look: using(768) })).toEqual(nothing);
    expect(advise({ look: using(1_048_000, 1_048_576) })).toEqual(nothing);
  });

  it("the CPU governor: for a game on bare metal", () => {
    const look = { virtualization: "none" };
    const live = { "cpu-governor": "schedutil" };
    expect(advise({ plan: game, look, live }).set).toEqual({ "cpu-governor": "performance" });
    expect(advise({ plan: game, live })).toEqual(nothing);
    expect(advise({ plan: base, look, live })).toEqual(nothing);
    expect(advise({ plan: game, look })).toEqual(nothing);
    expect(advise({ plan: game, look, live: { "cpu-governor": "performance" } })).toEqual(nothing);
  });

  describe("BBR with fq", () => {
    const lossy = (resent: number, sent = 1000) => ({
      containers: [
        container({ project: "edge", service: "caddy", counts: quietNetwork({ sent, resent }) }),
      ],
      host: { counts: quietNetwork({ sent: 0 }) },
    });
    const radio = {
      ...bot,
      app: { ...bot.app, publicPorts: [{ port: 8000, protocol: "tcp", purpose: "stream" }] },
    } as DeployPlan;
    it("for a web app or a radio whose network loses above 2 %", () => {
      for (const plan of [base, radio]) {
        const { set, proposals } = advise({ plan, look: lossy(21) });
        expect(set).toEqual({
          "net.ipv4.tcp_congestion_control": "bbr",
          "net.core.default_qdisc": "fq",
        });
        expect(proposals).toHaveLength(1);
        expect(texts(proposals[0])).toContain("[2.1 %]");
        expect(texts(proposals[0])).toContain("does nothing for a game's UDP");
      }
      expect(advise({ look: lossy(20) })).toEqual(nothing);
      // Too few to tell from chance.
      expect(advise({ look: lossy(500, 999) })).toEqual(nothing);
    });
    it("never for a game, nor on a kernel without it", () => {
      const udpAndTcp = { ...game, app: { ...radio.app } } as DeployPlan;
      expect(advise({ plan: game, look: lossy(100) })).toEqual(nothing);
      expect(advise({ plan: udpAndTcp, look: lossy(100) })).toEqual(nothing);
      expect(advise({ look: { ...lossy(100), bbr: false } })).toEqual(nothing);
    });
    it("leaves a scheduler the owner chose, and gives BBR alone", () => {
      const { set } = advise({ look: lossy(21), live: { "net.core.default_qdisc": "cake" } });
      expect(set).toEqual({ "net.ipv4.tcp_congestion_control": "bbr" });
    });
  });

  it("vm.swappiness: swapping while memory is free, and no compressed swap", () => {
    const look = { swappedPages: 256, memoryFree: 0.25 };
    const { set, proposals } = advise({ look });
    expect(set).toEqual({ "vm.swappiness": 10 });
    expect(texts(proposals[0])).toContain("the value 10 is OpsCrew's own choice");
    for (const not of [
      { ...look, swappedPages: 255 },
      { ...look, memoryFree: 0.24 },
      { ...look, compressedSwap: true },
    ]) {
      expect(advise({ look: not })).toEqual(nothing);
    }
    // The owner's own value.
    expect(advise({ look, live: { "vm.swappiness": "30" } })).toMatchObject({
      proposals: [],
      notProposed: [expect.stringContaining("is 30, which OpsCrew did not set")],
    });
    // Another one the user wrote in the plan already.
    const chosen = { ...base, tuning: [{ setting: "vm.swappiness", value: 20 } as const] };
    expect(advise({ plan: chosen, look })).toEqual(nothing);
  });

  it("names an extra server in the setting", () => {
    const { entries, proposals } = advise({ server: "data", look: { packetsDropped: 2 } });
    expect(entries).toEqual([
      { setting: "net.core.netdev_max_backlog", value: 2000, server: "data" },
    ]);
    expect(proposals[0]?.id).toBe("reliability.data.tuning-packet-queue");
  });

  describe("several apps on one server, seen from each", () => {
    const blog = named(base, "blog");
    const shop = withRedis(base);
    const apps = ["blog", "shop"];
    const live = { "vm.overcommit_memory": "1" };

    it("a service's need is proposed by the app that has the service", () => {
      const look = { apps, containers: [container(), { ...valkey, hugePages: true }] };
      expect(advise({ plan: shop, look, live }).set).toEqual({
        "transparent-hugepages": "madvise",
      });
      expect(advise({ plan: blog, look, live })).toEqual(nothing);
    });

    it("a container's losses by its own app, the server's by any", () => {
      const lost = container({ counts: quietNetwork({ udpReceive: 1, listenOverflows: 1 }) });
      const look = { apps, containers: [lost] };
      expect(Object.keys(advise({ look }).set)).toEqual([
        "net.core.rmem_max",
        "app net.core.somaxconn",
        "app net.ipv4.tcp_max_syn_backlog",
      ]);
      expect(advise({ plan: blog, look })).toEqual(nothing);
      const hosts = { apps, packetsDropped: 1 };
      for (const plan of [base, blog]) {
        expect(advise({ plan, look: hosts }).set).toEqual({ "net.core.netdev_max_backlog": 2000 });
      }
    });

    it("two apps that want different values get none, and each is told of the other", () => {
      const look = { apps, containers: [container(), { ...valkey, hugePages: true }] };
      const facts = {
        apps: [{ app: "blog", settings: { "transparent-hugepages": "never" } }],
      };
      const { proposals, notProposed } = advise({ plan: shop, look, live, facts });
      expect(proposals).toEqual([]);
      expect(notProposed).toEqual([
        expect.stringMatching(
          /would help "shop" at madvise, and "blog" on the same server asks for never/,
        ),
      ]);
    });

    it("another app's PostgreSQL or MongoDB stops a Redis' setting for the whole server", () => {
      const theirs = { project: "blog", memoryBytes: 0 };
      const { set, notProposed } = advise({
        plan: shop,
        look: {
          apps,
          containers: [
            { ...valkey, hugePages: true },
            { ...postgres, ...theirs },
            container({ ...theirs, image: "mongo:8" }),
          ],
        },
      });
      expect(set).toEqual({});
      expect(notProposed).toHaveLength(2);
    });

    it("nothing of the server's while a newer version of OpsCrew set something there", () => {
      const look = {
        apps,
        packetsDropped: 4,
        containers: [container({ files: { used: 900, limit: 1024 } })],
      };
      const { set, notProposed } = advise({ look, facts: { unknown: ["net.core.busy_poll"] } });
      expect(set).toEqual({ "app open-files": 2048 });
      expect(notProposed).toEqual([expect.stringMatching(/busy_poll.*Update OpsCrew/)]);
    });

    it("a setting that another app has already is not proposed again", () => {
      const facts: Partial<TuningFacts> = {
        apps: [{ app: "blog", settings: { "vm.swappiness": "10" } }],
        state: [{ key: "vm.swappiness", before: "60", set: ["10"] }],
      };
      const look = { apps, swappedPages: 9000 };
      expect(advise({ look, facts, live: { "vm.swappiness": "10" } })).toEqual(nothing);
    });
  });
});
