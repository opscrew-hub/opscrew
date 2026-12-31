import { readFile, writeFile } from "node:fs/promises";
import { HostFactsSchema } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import {
  type Architecture,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  type Requirements,
  readArtifact,
  serviceOf,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  createTestPhaseDeps,
  euCatalog,
  FakeHostServer,
  freshFacts,
  MemoryCatalog,
  makeRequirements,
  nextPostgresFacts,
  OWN_IPV4,
  ownRunner,
  type TestPhaseDeps,
  testKeyMaker,
  testPlan,
} from "../testing";
import { withCreatedCopies } from "../testing/on-demand";
import { placementEstimate } from "./placement";
import { runDesign } from "./run";
import {
  autoscaleDesignLines,
  autoscaleThresholdWarnings,
  checkPoolSize,
  copyLatencyWarnings,
  copyServerLimits,
  crashLoopDesignLines,
  loadBalancerDesignLines,
  pgBouncerScaling,
  statelessReadinessWarnings,
  withLoadBalancerCost,
} from "./scaling";

async function setup(
  facts: ProjectFacts = nextPostgresFacts(),
  requirements: Requirements = makeRequirements(),
  options: Parameters<typeof createTestPhaseDeps>[0] = {},
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps(options);
  const architecture: Architecture = {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  };
  await writeArtifact("architecture", deps.paths.files.architecture, architecture);
  await writeArtifact("requirements", deps.paths.files.requirements, requirements);
  return deps;
}

async function editPlan(
  deps: Pick<TestPhaseDeps, "paths">,
  edit: (raw: Record<string, unknown>) => void,
): Promise<void> {
  const file = deps.paths.files.plan;
  const raw = parse(await readFile(file, "utf8")) as Record<string, unknown>;
  edit(raw);
  await writeFile(file, stringify(raw));
}

function multiCopyPlan(overrides: Partial<DeployPlan> = {}): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web2"] },
    servers: [
      {
        name: "web2",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: true,
        },
      },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        {
          name: "app",
          address: "10.200.4.1",
          port: 51820,
          publicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        },
        {
          name: "web2",
          address: "10.200.4.2",
          port: 51820,
          publicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBA=",
        },
      ],
    },
    ...overrides,
  });
}

/** {@link testPlan} with a PostgreSQL 17 on a Swarm, with that many web copies. */
function swarmCopies(replicas: number): DeployPlan {
  const base = testPlan();
  const services = base.services.map((service) =>
    service.kind === "postgres" ? { ...service, version: "17", options: {} } : service,
  );
  const target = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
  return {
    ...base,
    app: { ...base.app, replicas },
    target: { ...target, edge: "caddy", swarm: true },
    services,
  } as DeployPlan;
}

describe("copyServerLimits", () => {
  it("counts the web process plus app-proxy (32 MB) on a web copy server", () => {
    const plan = multiCopyPlan();
    expect(copyServerLimits(plan, "web2")).toEqual([
      { name: "the web process", memoryMb: 512 },
      { name: "app-proxy", memoryMb: 32 },
    ]);
    expect(copyServerLimits(plan, "app")).toEqual([]);
  });

  it("counts enabled placed workers multiplied by count and skips disabled workers", () => {
    const base = testPlan();
    const plan = multiCopyPlan({
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            source: "procfile",
            count: 2,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 256,
            enabled: true,
            servers: ["web2"],
          },
          {
            name: "disabled",
            command: "node disabled.js",
            source: "procfile",
            count: 1,
            single: false,
            stopGraceSeconds: 30,
            memoryMb: 512,
            enabled: false,
            servers: ["web2"],
          },
        ],
        cron: [],
      },
    });
    expect(copyServerLimits(plan, "web2")).toEqual([
      { name: "the web process", memoryMb: 512 },
      { name: "app-proxy", memoryMb: 32 },
      { name: "worker jobs (×2)", memoryMb: 512 },
    ]);
    expect(copyServerLimits({ app: base.app, processes: plan.processes }, "web2")).toEqual([
      { name: "worker jobs (×2)", memoryMb: 512 },
    ]);
  });
});

describe("statelessReadinessWarnings", () => {
  const issues: NonNullable<ProjectFacts["statelessIssues"]> = [
    {
      kind: "local-sessions",
      framework: "laravel",
      file: ".env.example",
      evidence: "SESSION_DRIVER=file stores sessions on local disk",
      remediation: "Set SESSION_DRIVER=redis or database.",
    },
    {
      kind: "local-uploads",
      framework: "express",
      file: "src/upload.ts",
      evidence: "multer.diskStorage() writes uploads to local disk",
      remediation: "Stream uploads to S3-compatible object storage.",
    },
  ];

  it("warns on each detected stateless issue when app.servers is non-empty", () => {
    const plan = multiCopyPlan();
    const warnings = statelessReadinessWarnings(plan, { statelessIssues: issues });
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("local sessions");
    expect(warnings[0]).toContain("laravel");
    expect(warnings[0]).toContain(".env.example");
    expect(warnings[0]).toContain("SESSION_DRIVER=file");
    expect(warnings[0]).toContain("Set SESSION_DRIVER=redis");
    expect(warnings[0]).toContain("2 web servers");
    expect(warnings[1]).toContain("local file uploads");
    expect(warnings[1]).toContain("express");
    expect(warnings[1]).toContain("src/upload.ts");
    expect(warnings[1]).toContain("multer.diskStorage()");
  });

  it("warns of a Swarm's web copies too (113)", () => {
    const [first] = statelessReadinessWarnings(swarmCopies(3), { statelessIssues: issues });
    expect(first).toBe(
      "Web copies on a Docker Swarm (local sessions, laravel in .env.example): SESSION_DRIVER=file stores sessions on local disk. Across 3 copies, visitors routed to different copies can see inconsistent state. Set SESSION_DRIVER=redis or database.",
    );
  });

  it("stays silent on single-copy plans", () => {
    expect(statelessReadinessWarnings(testPlan(), { statelessIssues: issues })).toEqual([]);
  });
});

describe("pgBouncerScaling", () => {
  it("auto-enables pooler: pgbouncer with logins: separate on PG 15+ when webServers > 1", () => {
    const plan = multiCopyPlan();
    const result = pgBouncerScaling(plan, false);
    const db = result.plan.services.find((s) => s.kind === "postgres");
    expect(db?.kind === "postgres" && db.options.logins).toBe("separate");
    expect(db?.kind === "postgres" && db.options.pooler).toBe("pgbouncer");
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain("PgBouncer");
    expect(result.lines[0]).toContain("max_connections");
    expect(result.warnings).toEqual([]);

    // Idempotent once enabled.
    const again = pgBouncerScaling(result.plan, false);
    expect(again.lines).toEqual([]);
    expect(again.warnings).toEqual([]);
  });

  it("warns without modifying plan on PostgreSQL < 15 or legacy deployed DB without logins: separate", () => {
    const pg14 = multiCopyPlan({
      services: testPlan().services.map((s) =>
        s.kind === "postgres" ? { ...s, version: "14", options: {} } : s,
      ),
    });
    const oldResult = pgBouncerScaling(pg14, false);
    const oldDb = oldResult.plan.services.find((s) => s.kind === "postgres");
    expect(oldDb?.kind === "postgres" && oldDb.options.pooler).toBeUndefined();
    expect(oldResult.warnings).toHaveLength(1);
    expect(oldResult.warnings[0]).toContain("version 14");
    expect(oldResult.warnings[0]).toContain("max_connections");

    const deployedLegacy = multiCopyPlan({
      services: testPlan().services.map((s) => (s.kind === "postgres" ? { ...s, options: {} } : s)),
    });
    const legacyResult = pgBouncerScaling(deployedLegacy, true);
    expect(legacyResult.warnings).toHaveLength(1);
    expect(legacyResult.warnings[0]).toContain("pooler: pgbouncer");
  });

  it("counts a Swarm's web copies as several servers' (113), and one copy as none", () => {
    const several = pgBouncerScaling(swarmCopies(3));
    expect(serviceOf(several.plan, "postgres")?.options).toMatchObject({
      logins: "separate",
      pooler: "pgbouncer",
    });
    expect(several.lines).toEqual([expect.stringContaining("running 3 web copies multiplies")]);
    expect(pgBouncerScaling(swarmCopies(3), true).warnings).toEqual([
      expect.stringContaining("has no connection pooler while 3 web copies are planned"),
    ]);
    const one = swarmCopies(1);
    expect(pgBouncerScaling(one)).toEqual({ plan: one, lines: [], warnings: [] });
  });

  it("does nothing on single-server plans", () => {
    const result = pgBouncerScaling(testPlan(), false);
    expect(result.lines).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

describe("checkPoolSize (100, FR-10022)", () => {
  /** A plan whose PostgreSQL has the pooler with `poolSize`, a release command and `workers`. */
  const pooledPlan = (
    poolSize: number | undefined,
    o: { release?: boolean; workers?: object[] } = {},
  ): DeployPlan => {
    const base = multiCopyPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, ...(o.release ? { releaseCommand: "node migrate.js" } : {}) },
      processes: { workers: o.workers ?? [], cron: [] },
      services: base.services.map((service) =>
        service.kind === "postgres"
          ? {
              ...service,
              options: {
                logins: "separate",
                pooler: "pgbouncer",
                ...(poolSize === undefined ? {} : { poolSize, maxClients: 400 }),
              },
            }
          : service,
      ),
    });
  };
  const worker = (name: string, count: number, more: object = {}) => ({
    name,
    command: `node ${name}.js`,
    source: "user",
    count,
    ...more,
  });
  const refusal = (
    plan: DeployPlan,
    at: Partial<Parameters<typeof checkPoolSize>[1]> = {},
  ): OpsCrewError | undefined => {
    try {
      checkPoolSize(plan, { planFile: "opscrew/plan.yaml", flags: "", ...at });
      return undefined;
    } catch (error) {
      if (error instanceof OpsCrewError) return error;
      throw error;
    }
  };

  it("takes a pool that fits beside the release and every worker copy, and refuses one more", () => {
    const o = {
      release: true,
      workers: [
        worker("jobs", 3, { servers: ["web2"] }),
        worker("mail", 1),
        worker("off", 10, { enabled: false }),
      ],
    };
    // 100 - 3 reserved - 1 release - 3 on each of 2 servers - 1.
    expect(refusal(pooledPlan(89, o))).toBeUndefined();
    const refused = refusal(pooledPlan(90, o));
    expect(refused?.code).toBe("INVALID_INPUT");
    expect(refused?.message).toBe(
      "The pool of PostgreSQL db is too large: PostgreSQL takes 100 connections (max_connections) and keeps 3 for its superuser, which leaves 97, but the plan needs at least 98: 90 for PgBouncer (poolSize), 1 for the release command, 6 for worker jobs (3 on each of 2 servers) and 1 for worker mail. opscrew/plan.yaml was not changed.",
    );
    expect(refused?.hint).toBe(
      "Set poolSize under the options of db in opscrew/plan.yaml to 89 or less, or run fewer worker copies (count or servers under processes.workers), then run `opscrew design` again.",
    );
  });

  it("counts no web copy of a Swarm: they reach PostgreSQL through PgBouncer (113)", () => {
    const pooled = (poolSize: number) => {
      const { plan } = pgBouncerScaling(swarmCopies(50));
      const services = plan.services.map((service) =>
        service.kind === "postgres"
          ? { ...service, options: { ...service.options, poolSize } }
          : service,
      );
      const { releaseCommand: _release, ...app } = plan.app;
      return { ...plan, app, services, processes: { workers: [], cron: [] } } as DeployPlan;
    };
    const at = { planFile: "opscrew/plan.yaml", flags: "" };
    expect(() => checkPoolSize(pooled(97), at)).not.toThrow();
    expect(() => checkPoolSize(pooled(98), at)).toThrow(/too large/);
  });

  it("counts the pool alone without a release command or workers", () => {
    expect(refusal(pooledPlan(97))).toBeUndefined();
    expect(refusal(pooledPlan(98))?.hint).toBe(
      "Set poolSize under the options of db in opscrew/plan.yaml to 97 or less, then run `opscrew design` again.",
    );
  });

  it("names the environment's own command, and the plan its services and workers come from", () => {
    const plan = pooledPlan(97, { workers: [worker("jobs", 3, { servers: ["web2"] })] });
    expect(refusal(plan, { flags: " --env staging" })?.hint).toBe(
      "Set poolSize under the options of db in opscrew/plan.yaml to 91 or less, or run fewer worker copies (count or servers under processes.workers), then run `opscrew design --env staging` again.",
    );
    const source = {
      planFile: "opscrew/environments/staging/plan.yaml",
      flags: " --env staging",
    };
    expect(refusal(plan, { source })?.hint).toBe(
      "Set poolSize under the options of db in opscrew/environments/staging/plan.yaml to 91 or less, or run fewer worker copies (count under processes.workers there, or servers in opscrew/plan.yaml), then run `opscrew design --env staging` and `opscrew design`.",
    );
  });

  it("asks for fewer worker copies when they leave no connection, and only of a plan with poolSize", () => {
    const workers = Array.from({ length: 10 }, (_, i) => worker(`w${i}`, 10));
    expect(refusal(pooledPlan(1, { workers }))?.hint).toContain("run fewer worker copies");
    expect(refusal(pooledPlan(undefined, { workers }))).toBeUndefined();
  });
});

describe("autoscaleThresholdWarnings (100, T10016)", () => {
  const web = (scaleOutAbove: number, scaleInBelow: number) =>
    ({
      scaling: {
        autoscale: { triggers: [{ metric: "cpu_percent", scaleOutAbove, scaleInBelow }] },
      },
    }) as unknown as DeployPlan;

  it("warns from half of scaleOutAbove on, for web triggers and for a worker's backlog", () => {
    expect(autoscaleThresholdWarnings(web(70, 34))).toEqual([]);
    expect(autoscaleThresholdWarnings(web(70, 35))).toEqual([
      "The thresholds of cpu_percent in scaling.autoscale are close: scaleInBelow (35) is at least half of scaleOutAbove (70). When one of two copies stops, the other takes its work, so copies could start and stop in turn. Set scaleInBelow below 35.",
    ]);
    const workers = {
      scaling: {
        workerAutoscale: {
          workers: [{ worker: "mailer", backlog: { scaleOutAbove: 100, scaleInBelow: 60 } }],
        },
      },
    } as unknown as DeployPlan;
    expect(autoscaleThresholdWarnings(workers).join()).toMatch(
      /backlog of worker mailer.*below 50/,
    );
    expect(autoscaleThresholdWarnings(testPlan())).toEqual([]);
  });

  it("is part of what design says", async () => {
    const deps = await setup(
      nextPostgresFacts(),
      makeRequirements({ budgetMonthly: { amount: 200, currency: "EUR" } }),
    );
    const design = () => runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    await design();
    await editPlan(deps, (raw) => {
      const app = raw.app as Record<string, unknown>;
      app.servers = ["web2"];
      raw.servers = [{ name: "web2" }];
      raw.scaling = {
        loadBalancer: { kind: "edge" },
        autoscale: {
          app: app.name,
          environment: "prod",
          billing: "kept",
          statelessCopies: ["web2"],
          minCopies: 1,
          maxCopies: 2,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 40 }],
          monthlyBudgetCap: { amount: 200, currency: "EUR" },
        },
      };
    });
    expect((await design()).warnings.join("\n")).toContain("scaleInBelow (40) is at least half");
  });
});

describe("a design with web copies on demand (100, T10017)", () => {
  it("takes a pool with only a provider and a location, and adds the rest", async () => {
    const deps = await setup();
    const hourly = { amount: 0.01, currency: "EUR" as const };
    const catalog = new MemoryCatalog(
      euCatalog().offers.map((o) => ({ ...o, hourly })),
      {
        ipv4Monthly: { amount: 0.5, currency: "EUR" },
        ipv4Hourly: { amount: 0.001, currency: "EUR" },
        backupPercent: 20,
        pricesIncludeVat: false,
      },
    );
    const design = () => runDesign(deps, { catalog, keys: testKeyMaker() });
    await design();
    const designed = async (cap: number) => {
      await editPlan(deps, (raw) => {
        raw.scaling = {
          loadBalancer: { kind: "edge" },
          autoscale: {
            app: (raw.app as { name: string }).name,
            environment: "prod",
            poolMode: "on-demand",
            statelessCopies: ["web-9"],
            minCopies: 1,
            maxCopies: 2,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 20 }],
            monthlyBudgetCap: { amount: cap, currency: "EUR" },
          },
          pool: { provider: "hetzner", location: "nbg1" },
        };
      });
      return design();
    };
    await expect(designed(10)).rejects.toThrow("over monthlyBudgetCap");
    await designed(200);
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.scaling?.pool).toMatchObject({
      provider: "hetzner",
      location: "nbg1",
      sizes: [{ runs: "app", hourlyPrice: { currency: "EUR" } }],
      slots: [{ name: "web-9" }],
    });
    // The copies reach the app's server and its database over the plan's own network.
    expect(plan.network?.members.map((member) => member.name)).toContain("app");
  });
});

describe("copyLatencyWarnings", () => {
  it("stays silent when copy server and database share the same provider and region", () => {
    expect(copyLatencyWarnings(multiCopyPlan())).toEqual([]);
  });

  it("warns when a web copy runs in a different region on the same provider", () => {
    const plan = multiCopyPlan({
      servers: [
        {
          name: "web2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "hel1",
            serverType: "cx23",
            backups: true,
          },
        },
      ],
    });
    const warnings = copyLatencyWarnings(plan);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("web2");
    expect(warnings[0]).toContain("hel1");
    expect(warnings[0]).toContain("nbg1");
    expect(warnings[0]).toContain("different regions");
    expect(warnings[0]).toContain("WireGuard");
    expect(warnings[0]).toMatch(/about \d+ ms per round trip/);
  });

  it("warns when a web or worker copy runs on a different provider from the database", () => {
    const plan = multiCopyPlan({
      servers: [
        {
          name: "web2",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-1vcpu-2gb",
            backups: true,
          },
        },
      ],
    });
    const warnings = copyLatencyWarnings(plan);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("DigitalOcean (fra1)");
    expect(warnings[0]).toContain("Hetzner Cloud (nbg1)");
    expect(warnings[0]).toContain("different providers");
  });
});

describe("runDesign scaling integration", () => {
  it("keeps the pooler's limits across re-designs and refuses a pool too large, plan.yaml unchanged (100)", async () => {
    const deps = await setup();
    const design = () => runDesign(deps, { catalog: euCatalog(), keys: testKeyMaker() });
    const setLimits = (limits: object) =>
      editPlan(deps, (raw) => {
        for (const service of raw.services as Record<string, unknown>[]) {
          if (service.kind !== "postgres") continue;
          service.options = { logins: "separate", pooler: "pgbouncer", ...limits };
        }
      });
    await design();
    await setLimits({ poolSize: 40, maxClients: 400 });
    const { plan } = await design();
    expect(plan.services.find((s) => s.kind === "postgres")?.options).toEqual({
      logins: "separate",
      pooler: "pgbouncer",
      poolSize: 40,
      maxClients: 400,
    });

    await setLimits({ poolSize: 98, maxClients: 400 });
    const before = await readFile(deps.paths.files.plan, "utf8");
    await expect(design()).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("98 for PgBouncer (poolSize)"),
    });
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
  });

  it("preserves app.servers, worker servers, and scaling across re-designs, sizes copy servers, enables PgBouncer, and warns on statelessIssues", async () => {
    const facts: ProjectFacts = {
      ...nextPostgresFacts(),
      statelessIssues: [
        {
          kind: "local-sessions",
          framework: "express",
          file: "src/app.ts",
          evidence: "express-session uses in-memory MemoryStore by default",
          remediation: "Configure connect-redis or connect-pg-simple.",
        },
      ],
      workers: [
        {
          name: "jobs",
          command: "node worker.js",
          source: "procfile",
          single: false,
          evidence: ["Procfile"],
        },
      ],
    };
    const deps = await setup(
      facts,
      makeRequirements({ budgetMonthly: { amount: 100, currency: "EUR" } }),
    );
    const catalog = euCatalog();

    // First design: single server.
    await runDesign(deps, {
      catalog,
      keys: testKeyMaker(),
    });

    // User adds web2 + worker copy + scaling policy + large memory limit so sizing must pick 4 GB+ on web2.
    await editPlan(deps, (raw) => {
      const app = raw.app as Record<string, unknown>;
      app.memoryMb = 2048;
      app.servers = ["web2"];
      const processes = raw.processes as { workers: Record<string, unknown>[] };
      const firstWorker = processes.workers[0];
      if (firstWorker !== undefined) {
        firstWorker.memoryMb = 1024;
        firstWorker.servers = ["web2"];
      }
      raw.servers = [{ name: "web2" }];
      raw.scaling = { loadBalancer: { kind: "edge", policy: "least_conn" } };
    });

    const second = await runDesign(deps, {
      catalog,
      keys: testKeyMaker(),
    });

    expect(second.plan.app.servers).toEqual(["web2"]);
    expect(second.plan.processes.workers[0]?.servers).toEqual(["web2"]);
    expect(second.plan.scaling).toEqual({
      loadBalancer: { kind: "edge", policy: "least_conn" },
    });
    expect(second.plan.network?.members.map((m) => m.name)).toEqual(["app", "web2"]);

    // Sizing: web (2048) + app-proxy (32) + worker (1024) + system reserve (384) = 3488 MB, a 4 GB
    // type: cx13 in fsn1, where the app's server runs.
    const web2 = second.plan.servers?.find((s) => s.name === "web2");
    expect(web2?.target.provider).toBe("hetzner");
    if (web2?.target.provider === "hetzner") {
      expect(web2.target.serverType).toBe("cx13");
    }

    // PgBouncer enabled automatically on PostgreSQL.
    const db = second.plan.services.find((s) => s.kind === "postgres");
    expect(db?.kind === "postgres" && db.options.pooler).toBe("pgbouncer");
    expect(db?.kind === "postgres" && db.options.logins).toBe("separate");
    expect(second.lines.some((l) => l.includes("Enabled PgBouncer"))).toBe(true);

    // Stateless issue surfaced as a warning.
    expect(second.warnings.some((w) => w.includes("express-session"))).toBe(true);

    // Re-running design is idempotent and keeps all scaling fields.
    const third = await runDesign(deps, {
      catalog,
      keys: testKeyMaker(),
    });
    expect(third.plan.app.servers).toEqual(["web2"]);
    expect(third.plan.processes.workers[0]?.servers).toEqual(["web2"]);
    expect(third.plan.scaling).toEqual({
      loadBalancer: { kind: "edge", policy: "least_conn" },
    });
    const saved = await readArtifact("plan", deps.paths.files.plan);
    expect(saved.app.servers).toEqual(["web2"]);
    expect(saved.scaling).toEqual({ loadBalancer: { kind: "edge", policy: "least_conn" } });
  });

  it("sizes copy servers across mixed cloud providers and an own server, and warns on cross-provider DB latency", async () => {
    const facts: ProjectFacts = {
      ...nextPostgresFacts(),
      workers: [
        {
          name: "jobs",
          command: "node worker.js",
          source: "procfile",
          single: false,
          evidence: ["Procfile"],
        },
      ],
    };
    const deps = await setup(
      facts,
      makeRequirements({ budgetMonthly: { amount: 200, currency: "EUR" } }),
      { interactive: true, runner: ownRunner() },
    );
    const hetzner = euCatalog();

    await runDesign(deps, {
      catalog: hetzner,
      keys: testKeyMaker(),
    });

    await editPlan(deps, (raw) => {
      const app = raw.app as Record<string, unknown>;
      app.servers = ["web2"];
      const processes = raw.processes as { workers: Record<string, unknown>[] };
      const firstWorker = processes.workers[0];
      if (firstWorker !== undefined) {
        firstWorker.servers = ["w2"];
      }
      raw.servers = [
        { name: "web2", target: { provider: "digitalocean", location: "fra1" } },
        { name: "w2", target: { provider: "own" } },
      ];
    });

    const host = new FakeHostServer(HostFactsSchema.parse(freshFacts({ memoryGb: 4 })));
    const result = await runDesign(deps, {
      catalog: hetzner,
      keys: testKeyMaker(),
      askServerLogin: async () => ({
        "server.host": OWN_IPV4,
        "server.port": "22",
        "server.user": "root",
        "server.key": "agent",
      }),
      extraServers: { host },
    });

    const web2 = result.plan.servers?.find((s) => s.name === "web2");
    expect(web2?.target.provider).toBe("digitalocean");
    const w2 = result.plan.servers?.find((s) => s.name === "w2");
    expect(w2?.target.provider).toBe("own");

    // Cross-provider DB latency warnings for both DigitalOcean web2 and own server w2.
    expect(
      result.warnings.some(
        (w) =>
          w.includes("web2") &&
          w.includes("DigitalOcean (fra1)") &&
          w.includes("different providers"),
      ),
    ).toBe(true);
    expect(
      result.warnings.some(
        (w) =>
          w.includes("w2") && w.includes("your own server") && w.includes("different providers"),
      ),
    ).toBe(true);
  });

  it("refuses app.servers when local SQLite storage is configured without overwriting plan.yaml", async () => {
    const facts: ProjectFacts = {
      ...nextPostgresFacts(),
      services: [],
      sqlite: { dir: "data", paths: ["data/app.db"] },
    };
    const deps = await setup(facts);
    const catalog = euCatalog();

    await runDesign(deps, {
      catalog,
      keys: testKeyMaker(),
    });
    const before = await readFile(deps.paths.files.plan, "utf8");

    await editPlan(deps, (raw) => {
      const app = raw.app as Record<string, unknown>;
      app.servers = ["web2"];
      raw.servers = [{ name: "web2" }];
    });
    const edited = await readFile(deps.paths.files.plan, "utf8");

    const error = await runDesign(deps, {
      catalog,
      keys: testKeyMaker(),
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("INVALID_INPUT");
    expect((error as OpsCrewError).message).toContain("SQLite");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(edited);
    expect(edited).not.toBe(before);
  });
});

describe("withLoadBalancerCost (058 Wave A)", () => {
  it("adds a dated managed load balancer line without flipping live cost source/asOf, is idempotent, and flows through placementEstimate", async () => {
    const edgePlan = multiCopyPlan({
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false, www: false },
      scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
    });
    expect(withLoadBalancerCost(edgePlan, edgePlan.cost)).toEqual(edgePlan.cost);

    const liveCost = {
      ...edgePlan.cost,
      source: "live" as const,
      asOf: "2026-12-03T10:15:00.000Z",
    };
    const hetznerLbPlan = multiCopyPlan({
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { ...edgePlan.security, httpAllowedFrom: "any" },
      scaling: { loadBalancer: { kind: "provider", policy: "least_conn", size: "lb21" } },
      cost: liveCost,
    });
    const designLines = loadBalancerDesignLines(hetznerLbPlan);
    expect(designLines.some((l) => l.includes("around Cloudflare"))).toBe(true);
    expect(designLines.some((l) => l.includes("app-proxy:18090"))).toBe(true);
    const hetznerCost = withLoadBalancerCost(hetznerLbPlan, hetznerLbPlan.cost);
    expect(hetznerCost.monthly.amount).toBeCloseTo(liveCost.monthly.amount + 21.49, 2);
    expect(hetznerCost.breakdown.at(-1)).toMatchObject({
      item: "Hetzner Cloud load balancer (lb21)",
      provider: "hetzner",
      monthly: { amount: 21.49, currency: "EUR" },
      priceSource: "Hetzner Cloud published rate as of 2026-12-30",
    });
    // Keeps the estimate's live source and asOf intact (the LB line carries its own priceSource).
    expect(hetznerCost.source).toBe("live");
    expect(hetznerCost.asOf).toBe("2026-12-03T10:15:00.000Z");

    // Idempotent: calling again never double-counts the load balancer line.
    expect(withLoadBalancerCost(hetznerLbPlan, hetznerCost)).toEqual(hetznerCost);

    // Removing the managed load balancer removes the LB line and restores the server total.
    expect(withLoadBalancerCost(edgePlan, hetznerCost).monthly.amount).toBeCloseTo(
      liveCost.monthly.amount,
      2,
    );

    // placementEstimate includes the managed load balancer cost in total without double-counting.
    const estimateWithoutPriorLbLine = await placementEstimate({
      plan: hetznerLbPlan,
      service: "db",
      server: { provider: "own" },
    });
    expect(estimateWithoutPriorLbLine.total.amount).toBeCloseTo(liveCost.monthly.amount + 21.49, 2);

    const estimateWithPriorLbLine = await placementEstimate({
      plan: { ...hetznerLbPlan, cost: hetznerCost },
      service: "db",
      server: { provider: "own" },
    });
    expect(estimateWithPriorLbLine.total.amount).toBeCloseTo(liveCost.monthly.amount + 21.49, 2);
  });
});

describe("copies on servers created on demand (100, T10017)", () => {
  const plan = withCreatedCopies(multiCopyPlan());

  it("count for memory, connections, PgBouncer and the stateless warnings", () => {
    expect(copyServerLimits(plan, "web-9")).toEqual(copyServerLimits(plan, "web2"));
    expect(copyServerLimits(plan, "job-9")).toEqual([{ name: "worker mailer", memoryMb: 256 }]);
    expect(pgBouncerScaling(plan).lines.join()).toContain("3 web servers");
    const issue = {
      kind: "local-sessions" as const,
      framework: "laravel",
      evidence: "SESSION_DRIVER=file stores sessions on local disk",
      remediation: "Set SESSION_DRIVER=redis or database.",
    };
    const web = withCreatedCopies(testPlan(), { worker: false });
    expect(statelessReadinessWarnings(web, { statelessIssues: [issue] })[0]).toContain(
      "2 web servers",
    );
    // A worker's copy serves no request.
    const worker = withCreatedCopies(testPlan(), { web: false });
    expect(statelessReadinessWarnings(worker, { statelessIssues: [issue] })).toEqual([]);
  });

  it("warn of the delay to the database from the pool's own location", () => {
    const plan = withCreatedCopies(testPlan(), { worker: false });
    const { pool } = plan.scaling ?? {};
    if (pool === undefined || !("location" in plan.target)) throw new Error("no pool or location");
    const at = (location: string) =>
      copyLatencyWarnings({ ...plan, scaling: { ...plan.scaling, pool: { ...pool, location } } });
    expect(at("ash").join()).toContain("web-9");
    expect(at(plan.target.location)).toEqual([]);
  });
});

describe("crashLoopDesignLines (Feature 115, T11503)", () => {
  it("returns empty lines for single-server plans (SC-11504)", () => {
    const base = testPlan();
    const single = DeployPlanSchema.parse({
      ...base,
      scaling: {
        crashLoopRollback: {
          app: base.app.name,
          environment: "prod",
          restartThreshold: 3,
          observationWindowSeconds: 300,
          previousReleaseSource: "recorded-digest",
        },
      },
    });
    expect(crashLoopDesignLines(single)).toEqual([]);
  });

  it("discloses servers switched, D1 app-down note, FR-11507 bounds, and D4 credential scope for multi-server plans", () => {
    const plan = multiCopyPlan({
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { ...testPlan().security, httpAllowedFrom: "any" },
      scaling: {
        loadBalancer: { kind: "provider", policy: "least_conn", size: "lb11" },
        crashLoopRollback: {
          app: "shop",
          environment: "prod",
          restartThreshold: 3,
          observationWindowSeconds: 300,
          previousReleaseSource: "recorded-digest",
        },
      },
    });
    const text = crashLoopDesignLines(plan).join("\n");
    expect(text).toContain("app and web2");
    expect(text).toContain("provider load balancer health gate (:18091)");
    expect(text).toContain('if "app" itself is down nothing rolls back');
    expect(text).toContain("never runs a migration or release command");
    expect(text).toContain("copy command for this app");
    expect(loadBalancerDesignLines(plan).join("\n")).toContain("automatic crash-loop rollback");
  });
});

describe("Swarm autoscaling design wiring (113, T11324)", () => {
  function swarmAutoscalePlan(provider: "own" | "portainer") {
    const base = testPlan();
    return DeployPlanSchema.parse({
      ...base,
      target:
        provider === "own"
          ? {
              provider: "own",
              mode: "vps-compose",
              arch: "amd64",
              access: "public",
              swarm: true,
            }
          : {
              provider: "portainer",
              mode: "portainer-stack",
              environmentId: 2,
              arch: "amd64",
              redeploy: "updater",
              web: { mode: "proxy", port: 8080 },
              swarm: true,
            },
      deploy: { ...base.deploy, strategy: "rolling" },
      storage: undefined,
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            count: 1,
            enabled: true,
            source: "user",
            stopGraceSeconds: 30,
          },
        ],
        cron: [],
      },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 6,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
          workers: [
            {
              worker: "jobs",
              minCopies: 0,
              maxCopies: 5,
              backlog: {
                command: "node queue.js",
                unit: "jobs",
                scaleOutAbove: 20,
                scaleInBelow: 2,
              },
              allowScaleInRemoval: true,
            },
          ],
        },
      },
    });
  }

  it("counts Swarm autoscaler maxCopies in pgBouncerScaling and worker maxCopies in checkPoolSize", () => {
    const plan = swarmAutoscalePlan("own");
    const pooled = pgBouncerScaling(plan);
    expect(pooled.lines.join(" ")).toContain("up to 6 web copies");
    expect(pooled.plan.services[0]?.options).toMatchObject({ pooler: "pgbouncer" });

    // 97 free connections - 5 worker maxCopies = 92 max poolSize; poolSize: 93 must refuse
    const tooLarge = DeployPlanSchema.parse({
      ...pooled.plan,
      services: pooled.plan.services.map((s) =>
        s.kind === "postgres" ? { ...s, options: { ...s.options, poolSize: 93 } } : s,
      ),
    });
    expect(() => checkPoolSize(tooLarge, { planFile: "opscrew/plan.yaml", flags: "" })).toThrow(
      /5 for worker jobs/,
    );
  });

  it("emits mandatory ADR 0042 Swarm disclosure text and Portainer Git redeploy baseline note", () => {
    const ownLines = autoscaleDesignLines(swarmAutoscalePlan("own")).join("\n");
    expect(ownLines).toContain("/var/run/docker.sock");
    expect(ownLines).toContain("opscrew-swarm-autoscale@");
    expect(ownLines).not.toContain("Portainer Git redeploys");

    const portainerPlan = swarmAutoscalePlan("portainer");
    const portainerLines = autoscaleDesignLines(portainerPlan).join("\n");
    expect(portainerLines).toContain("/var/run/docker.sock");
    expect(portainerLines).toContain(`opscrew-${portainerPlan.app.name}-scaler`);
    expect(portainerLines).toContain(
      "Portainer Git redeploys briefly return autoscaled services to minCopies",
    );
  });
});
