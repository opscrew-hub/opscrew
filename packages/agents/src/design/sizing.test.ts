import { edgeMemoryMb } from "@opscrew/iac-templates";
import { serviceOf } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { makeFacts, makeRequirements, nextPostgresFacts, staticSpaFacts } from "../testing";
import { designComponents } from "./components";
import {
  containersText,
  designedCaddyMemoryMb,
  ownServerFreeDiskGb,
  ownServerMemory,
  regionLocations,
  sizeFor,
  smallServerWarnings,
} from "./sizing";

const CADDY_EDGE = edgeMemoryMb("caddy");

describe("smallServerWarnings", () => {
  const { services } = designComponents({
    facts: makeFacts({
      services: [
        { kind: "opensearch", evidence: ["dependency:@opensearch-project/opensearch"] },
        { kind: "meilisearch", evidence: ["dependency:meilisearch"] },
      ],
    }),
    requirements: makeRequirements(),
  }).components;

  it("warns below each engine's smallest server, naming it and what to do", () => {
    expect(smallServerWarnings(services, 2048)).toEqual([
      "OpenSearch (opensearch) runs comfortably only on a server with at least 4 GB of memory, and yours has 2 GB, so it may slow down or stop when memory runs out. Add memory to the server, or turn the service off in opscrew/plan.yaml (enabled: false) and give the app a hosted OpenSearch's address instead.",
    ]);
    expect(smallServerWarnings(services, 1024)).toHaveLength(2);
  });

  it("says nothing at or near the smallest server, or for a service turned off", () => {
    // A "4 GB" server reports a little less.
    expect(smallServerWarnings(services, 3900)).toEqual([]);
    expect(
      smallServerWarnings(
        services.map((service) => ({ ...service, enabled: false })),
        1024,
      ),
    ).toEqual([]);
  });
});

describe("ownServerMemory", () => {
  const blog = { name: "blog", memoryMb: 1024, tunnel: false };

  it("fits this app next to the other apps' recorded limits, the edge and the system", () => {
    // 4096 MB - 384 (system) - 192 (edge) - 1056 (blog and its proxy) leaves 2464 MB, 1440 of them
    // still free.
    expect(ownServerMemory(4096, 1024, [blog], CADDY_EDGE)).toBeUndefined();
    expect(ownServerMemory(4096, 2560, [], CADDY_EDGE)).toBeUndefined();
  });

  it("refuses limits that do not fit, saying how much the other apps take", () => {
    const result = ownServerMemory(
      2048,
      1024,
      [blog, { name: "news", memoryMb: 256, tunnel: false }],
      CADDY_EDGE,
    );
    expect(result?.refused?.message).toBe(
      'Your server has 2048 MB of memory. After 384 MB for the system and 192 MB for OpsCrew\'s edge, the other OpsCrew apps on it take 1344 MB of memory limits ("blog" 1024 MB and 32 MB for its proxy and "news" 256 MB and 32 MB for its proxy), which leaves 128 MB, and this app\'s containers have 1024 MB of memory limits. Nothing was written.',
    );
    expect(result?.refused?.hint).toBe(
      "Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), add memory to the server, or remove an app from it, then run `opscrew design` again.",
    );
    // Alone on a server too small for its limits.
    expect(ownServerMemory(1024, 640, [], CADDY_EDGE)?.refused?.message).toBe(
      "Your server has 1024 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, 448 MB are left, and this app's containers have 640 MB of memory limits. Nothing was written.",
    );
  });

  it("words a refusal for a command that changes the server: nothing changed, design and the command again", () => {
    const refused = ownServerMemory(2048, 1024, [blog], CADDY_EDGE, undefined, {
      again: "opscrew provision --env staging",
    })?.refused;
    expect(refused?.message).toMatch(/memory limits\. Nothing was changed\.$/);
    expect(refused?.hint).toBe(
      "Lower the memory limits in opscrew/plan.yaml (app.memoryMb, and those of the workers and services), add memory to the server, or remove an app from it, then run `opscrew design` and `opscrew provision --env staging` again.",
    );
  });

  it("warns below 15% free, with how much the other apps take", () => {
    // 4096 - 384 = 3712 MB usable; 1024 + 32 (proxy) + 2048 + 192 leaves 416 MB, 11.2% of it.
    expect(ownServerMemory(4096, 2048, [blog], CADDY_EDGE)?.warning).toBe(
      'Your server keeps only 11% of its memory free after the memory limits of this app (2048 MB) and of the other OpsCrew app on it (1056 MB: "blog" 1024 MB and 32 MB for its proxy), OpsCrew\'s edge and the system, so a container that grows can make the server run out of memory. Lower a memory limit in opscrew/plan.yaml, or add memory to the server.',
    );
  });

  it("counts the tunnel connector and per-app proxy of each other tunnelled app (the edge's figure holds one)", () => {
    // 2048 - 384 - 192 leaves 1472 MB; blog's 1024 MB, its proxy's 32 and its connector's 32 leave 384 MB.
    const tunnelled = { name: "blog", memoryMb: 1024, tunnel: true };
    expect(ownServerMemory(2048, 384, [tunnelled], CADDY_EDGE)?.refused).toBeUndefined();
    expect(ownServerMemory(2048, 416, [tunnelled], CADDY_EDGE)?.refused?.message).toBe(
      "Your server has 2048 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, the other OpsCrew app on it takes 1088 MB of memory limits (\"blog\" 1024 MB, 32 MB for its proxy and 32 MB for its tunnel connector), which leaves 384 MB, and this app's containers have 416 MB of memory limits. Nothing was written.",
    );
  });

  it("checks nothing when inspection could not read the server's memory", () => {
    expect(ownServerMemory(0, 1024, [blog], CADDY_EDGE)).toBeUndefined();
  });

  it("names an extra server, whose services there run with no edge of this app", () => {
    const refused = ownServerMemory(1024, 768, [], 0, "home");
    expect(refused?.refused).toEqual({
      message:
        "Server home has 1024 MB of memory. After 384 MB for the system, 640 MB are left, and this app's services there have 768 MB of memory limits. plan.yaml was not changed.",
      hint: "Lower the memory limits of the services on server home in opscrew/plan.yaml, add memory to the server, or place fewer services on it, then run `opscrew design` again.",
    });
    expect(ownServerMemory(1024, 600, [], 0, "home")?.warning).toBe(
      "Server home keeps only 6% of its memory free after the memory limits of this app (600 MB) and the system, so a container that grows can make the server run out of memory. Lower a memory limit in opscrew/plan.yaml, or add memory to the server.",
    );
  });

  it("counts the nginx edge's memory when the server runs nginx", () => {
    // 1024 - 384 - 192 leaves 448 MB.
    expect(ownServerMemory(1024, 448, [], edgeMemoryMb("nginx"))?.refused).toBeUndefined();
    expect(ownServerMemory(1024, 480, [], edgeMemoryMb("nginx"))?.refused?.message).toBe(
      "Your server has 1024 MB of memory. After 384 MB for the system and 192 MB for OpsCrew's edge, 448 MB are left, and this app's containers have 480 MB of memory limits. Nothing was written.",
    );
  });
});

describe("ownServerFreeDiskGb", () => {
  it("adds 20 GB for any service that keeps data, enabled, beside the app's 10 GB", () => {
    const sized = (kind: "postgres" | "mysql" | "redis") =>
      sizeFor(
        makeFacts({ services: [{ kind, evidence: [`dependency:${kind}`] }] }),
        makeRequirements(),
      );
    expect(ownServerFreeDiskGb({ services: [] })).toBe(10);
    for (const kind of ["postgres", "mysql"] as const) {
      const sizing = sized(kind);
      expect(
        sizing.services.map((s) => s.kind),
        kind,
      ).toEqual([kind]);
      expect(ownServerFreeDiskGb(sizing), kind).toBe(30);
      const off = sizing.services.map((service) => ({ ...service, enabled: false }));
      expect(ownServerFreeDiskGb({ services: off }), kind).toBe(10);
    }
    expect(ownServerFreeDiskGb(sized("redis"))).toBe(10);
  });
});

describe("regionLocations", () => {
  it("maps regions to Hetzner locations in preference order", () => {
    expect(regionLocations("eu-central")).toEqual(["nbg1", "fsn1"]);
    expect(regionLocations("eu-north")).toEqual(["hel1"]);
    expect(regionLocations("us-east")).toEqual(["ash"]);
    expect(regionLocations("us-west")).toEqual(["hil"]);
    expect(regionLocations("ap-southeast")).toEqual(["sin"]);
  });

  it("returns a copy", () => {
    regionLocations("eu-central").push("hel1");
    expect(regionLocations("eu-central")).toEqual(["nbg1", "fsn1"]);
  });
});

describe("designedCaddyMemoryMb", () => {
  it("gives a lone small site's Caddy 64 MB", () => {
    expect(designedCaddyMemoryMb("<1k", undefined, true)).toBe(64);
    // Design's own 64 MB from an earlier plan stays while the site is still alone and small.
    expect(designedCaddyMemoryMb("<1k", 64, true)).toBe(64);
  });

  it("leaves Caddy its 128 MB default for a bigger site or a shared edge", () => {
    expect(designedCaddyMemoryMb("1k-10k", undefined, true)).toBeUndefined();
    expect(designedCaddyMemoryMb(">100k", undefined, true)).toBeUndefined();
    expect(designedCaddyMemoryMb("<1k", undefined, false)).toBeUndefined();
    // Design's 64 MB goes once the site grows or shares its server.
    expect(designedCaddyMemoryMb("1k-10k", 64, true)).toBeUndefined();
    expect(designedCaddyMemoryMb("<1k", 64, false)).toBeUndefined();
  });

  it("keeps a value the user set", () => {
    expect(designedCaddyMemoryMb("<1k", 128, true)).toBe(128);
    expect(designedCaddyMemoryMb("<1k", 96, true)).toBe(96);
    expect(designedCaddyMemoryMb("10k-100k", 256, false)).toBe(256);
  });
});

describe("sizeFor", () => {
  it.each([
    // Under 1,000 users the row asks 1 GB, so the floor decides: the app's 512 MB, the edge and
    // the system's 384 MB (FR-8001, FR-8002).
    ["<1k", 1, (512 + CADDY_EDGE + 384) / 1024, 20],
    ["1k-10k", 2, 4, 40],
    ["10k-100k", 4, 8, 40],
    [">100k", 8, 16, 40],
  ] as const)("sizes a plain app for %s users", (users, vcpus, memoryGb, diskGb) => {
    const sizing = sizeFor(makeFacts(), makeRequirements({ expectedMonthlyUsers: users }));
    expect(sizing).toMatchObject({ vcpus, memoryGb, diskGb });
    expect(sizing.services).toEqual([]);
  });

  it("halves memory for static sites with a 1 GB minimum", () => {
    // A lone small site's Caddy gets 64 MB, so the limits (512 MB), the edge (128 MB) and the
    // system (384 MB) fit 1 GB.
    const requirements = makeRequirements({ expectedMonthlyUsers: "<1k" });
    const caddyMb = designedCaddyMemoryMb(requirements.expectedMonthlyUsers, undefined, true);
    expect(
      sizeFor(staticSpaFacts(), requirements, undefined, "caddy", undefined, undefined, caddyMb),
    ).toMatchObject({ vcpus: 1, memoryGb: 1, diskGb: 20 });
    // Caddy's default edge (192 MB) takes the site just over 1 GB: 512 + 192 + 384 = 1088 MB.
    expect(sizeFor(staticSpaFacts(), requirements).memoryGb).toBe((512 + CADDY_EDGE + 384) / 1024);
    expect(
      sizeFor(staticSpaFacts(), makeRequirements({ expectedMonthlyUsers: "10k-100k" })),
    ).toMatchObject({ vcpus: 4, memoryGb: 4 });
  });

  it("counts OpsCrew's agent in the floor when provision installs it", () => {
    // A lone small static site: its limits (512 MB), Caddy at 64 MB (128 MB of edge) and the
    // system (384 MB) fit 1 GB exactly; the agent's 96 MB take it over.
    const requirements = makeRequirements({ expectedMonthlyUsers: "<1k" });
    const sized = (agent: boolean) =>
      sizeFor(staticSpaFacts(), requirements, undefined, "caddy", undefined, undefined, 64, agent);
    expect(sized(false).memoryGb).toBe(1);
    expect(sized(true).memoryGb).toBe((512 + 128 + 384 + 96) / 1024);
  });

  it.each([
    // A small app with PostgreSQL: 1 vCPU, 2 GB and 30 GB (FR-8001).
    ["<1k", 1, 2, 30],
    ["1k-10k", 4, 8, 60],
    ["10k-100k", 6, 16, 60],
    [">100k", 10, 24, 60],
  ] as const)("adds self-hosted Postgres for %s users", (users, vcpus, memoryGb, diskGb) => {
    const sizing = sizeFor(nextPostgresFacts(), makeRequirements({ expectedMonthlyUsers: users }));
    expect(sizing).toMatchObject({ vcpus, memoryGb, diskGb });
    expect(serviceOf(sizing, "postgres")).toBeDefined();
    expect(sizing.externalServices).toEqual([]);
  });

  it.each([
    ["<1k", 30],
    ["1k-10k", 60],
    ["10k-100k", 60],
    [">100k", 60],
  ] as const)(
    "adds the data disk for another database that keeps data, for %s users",
    (users, diskGb) => {
      const mysql = makeFacts({ services: [{ kind: "mysql", evidence: ["dependency:mysql2"] }] });
      const sizing = sizeFor(mysql, makeRequirements({ expectedMonthlyUsers: users }));
      expect(sizing.services.map((s) => s.kind)).toEqual(["mysql"]);
      expect(sizing.diskGb).toBe(diskGb);
    },
  );

  it("lets the memory floor win over a small app's 2 GB (FR-8002)", () => {
    // The app at 1 GB and PostgreSQL's 512 MB, with the edge and the system: 2112 MB.
    const components = designComponents({
      facts: nextPostgresFacts(),
      requirements: makeRequirements(),
    }).components;
    const sizing = sizeFor(nextPostgresFacts(), makeRequirements(), {
      ...components,
      app: { ...components.app, memoryMb: 1024 },
    });
    expect(sizing.limitsMb).toBe(1024 + 512);
    expect(sizing).toMatchObject({ vcpus: 1, diskGb: 30 });
    expect(sizing.memoryGb).toBe((1024 + 512 + CADDY_EDGE + 384) / 1024);
    expect(sizing.memoryGb).toBeGreaterThan(2);
  });

  it("adds 0.5 GB for self-hosted Redis", () => {
    const facts = makeFacts({ services: [{ kind: "redis", evidence: ["dependency:ioredis"] }] });
    const sizing = sizeFor(facts, makeRequirements({ expectedMonthlyUsers: "1k-10k" }));
    expect(sizing).toMatchObject({ vcpus: 2, memoryGb: 4.5, diskGb: 40 });
    expect(sizing.services.map((s) => s.kind)).toEqual(["valkey"]);
  });

  it("adds the same for Redis 8 and Dragonfly, and gives Dragonfly 2 vCPUs and its smallest server", () => {
    const sized = (...evidence: string[]) =>
      sizeFor(makeFacts({ services: [{ kind: "redis", evidence }] }), makeRequirements());
    expect(sized("dependency:redis-om", "redis-modules:redis-om")).toMatchObject({
      vcpus: 1,
      memoryGb: 1.5,
    });
    const dragonfly = sized("dependency:ioredis", "compose-image:dragonfly");
    expect(dragonfly.services.map((s) => s.kind)).toEqual(["dragonfly"]);
    // Dragonfly's smallest server (2 GB) is above the 1.5 GB the small app's row gives.
    expect(dragonfly).toMatchObject({ vcpus: 2, memoryGb: 2 });
    expect(containersText(dragonfly)).toBe("the app and Dragonfly");
  });

  it("keeps an external database when the user asked for it", () => {
    const facts = nextPostgresFacts({
      services: [
        { kind: "postgres", evidence: ["dependency:pg"] },
        { kind: "supabase", evidence: ["dependency:@supabase/supabase-js"] },
        { kind: "redis", evidence: ["env:REDIS_URL"] },
        { kind: "stripe", evidence: ["dependency:stripe"] },
        { kind: "websocket", evidence: ["dependency:ws"] },
      ],
    });
    const kept = sizeFor(
      facts,
      makeRequirements({ keepExternalServices: { supabase: true, redis: true } }),
    );
    expect(kept.services).toEqual([]);
    expect(kept).toMatchObject({ vcpus: 1, memoryGb: (512 + CADDY_EDGE + 384) / 1024, diskGb: 20 });
    expect(kept.externalServices).toEqual(["postgres", "redis", "supabase", "stripe"]);

    // Supabase is kept unless the interview says otherwise.
    expect(sizeFor(facts, makeRequirements()).externalServices).toContain("supabase");
    const selfHosted = sizeFor(
      facts,
      makeRequirements({ keepExternalServices: { supabase: false } }),
    );
    expect(selfHosted.services.map((s) => s.kind)).toEqual(["postgres", "valkey"]);
    // A self-hosted Postgres replaces the external database providers.
    expect(selfHosted.externalServices).toEqual(["stripe"]);
  });

  it("holds the containers' memory limits, the edge and the system, and each service's smallest server (FR-1325)", () => {
    // Kafka (1 GB) and the app (512 MB) with the edge (192 MB) and the system (384 MB): 2112 MB,
    // a little over Kafka's smallest server (2 GB).
    const kafka = makeFacts({ services: [{ kind: "kafka", evidence: ["dependency:kafkajs"] }] });
    const sizing = sizeFor(kafka, makeRequirements({ expectedMonthlyUsers: "<1k" }));
    expect(sizing.limitsMb).toBe(512 + 1024);
    expect(sizing.memoryGb).toBe((512 + 1024 + CADDY_EDGE + 384) / 1024);
    // A worker and cron add their limits: 512 + 2 × 256 + 512 (cron) + 1024 = 2560 MB, and with
    // the edge and the system 3136 MB.
    const components = {
      ...sizing.components,
      processes: {
        workers: [
          {
            name: "worker",
            command: "node worker.js",
            source: "user" as const,
            count: 2,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 256,
            enabled: true,
          },
        ],
        cron: [{ name: "nightly", schedule: "@daily", command: "node nightly.js", enabled: true }],
      },
    };
    const busy = sizeFor(kafka, makeRequirements(), components);
    expect(busy.limitsMb).toBe(512 + 512 + 512 + 1024);
    expect(busy.memoryGb).toBe((2560 + CADDY_EDGE + 384) / 1024);
    expect(busy.edgeMb).toBe(CADDY_EDGE);
    // The OpenLiteSpeed edge's 256 MB (nginx's 192 MB equals Caddy's default edge):
    // 2560 + 256 + 384 = 3200 MB.
    const openlitespeed = sizeFor(kafka, makeRequirements(), components, "openlitespeed");
    expect(openlitespeed).toMatchObject({
      edge: "openlitespeed",
      edgeMb: 256,
      memoryGb: 3200 / 1024,
    });
    // Caddy at 512 MB (target.caddyMemoryMb), so the edge's 576 MB: 2560 + 576 + 384 = 3520 MB.
    const caddy = sizeFor(
      kafka,
      makeRequirements(),
      components,
      "caddy",
      undefined,
      undefined,
      512,
    );
    expect(caddy).toMatchObject({ edge: "caddy", edgeMb: 576, memoryGb: 3520 / 1024 });
    // Redpanda's smallest server is 2 GB, above what its limits need on a static site:
    // 512 + 768 + 192 (edge) + 384 (system) = 1856 MB.
    const redpanda = sizeFor(staticSpaFacts(), makeRequirements(), {
      ...sizing.components,
      services: sizing.components.services.map((s) => ({
        ...s,
        kind: "redpanda" as const,
        memoryMb: 768,
        options: { login: false },
      })),
    });
    expect(redpanda.memoryGb).toBe(2);
  });

  it("keeps postgres external when postgres itself is kept", () => {
    const sizing = sizeFor(
      nextPostgresFacts(),
      makeRequirements({ keepExternalServices: { postgres: true } }),
    );
    expect(serviceOf(sizing, "postgres")).toBeUndefined();
    expect(sizing.externalServices).toEqual(["postgres"]);
  });
});
