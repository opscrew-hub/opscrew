import {
  GAME_AGENT_PROXY_SERVICE,
  GAME_AGENT_SERVICE,
  renderCompose,
  serviceSpec,
} from "@opscrew/iac-templates";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
  SelfHostedServiceKindSchema,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import {
  type AppControlHashInput,
  appControlHash,
  appControlRequest,
  isAppControlRequest,
  isDataService,
  type PlannedContainer,
  selection,
  servicesByServer,
  steps,
  targetRefusal,
} from "./plan";

const TEST_DIGEST = `sha256:${"a".repeat(64)}`;

function svc(
  kind: SelfHostedServiceKind,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const spec = serviceSpec(kind);
  return {
    kind,
    name,
    version: spec.defaultVersion,
    licence: spec.licence.id,
    reason: "Test service",
    enabled: true,
    memoryMb: Math.max(spec.memory.defaultMb, 256),
    ...extra,
  };
}

function extraTarget(base: DeployPlan) {
  const t = base.target as Record<string, unknown>;
  const { edge: _edge, ...rest } = t;
  return rest;
}

function multiServerPlan(): DeployPlan {
  const base = testPlan();
  const extra = extraTarget(base);
  return DeployPlanSchema.parse({
    ...base,
    environment: { name: "staging" },
    app: {
      ...base.app,
      name: `${base.app.name}-staging`,
      servers: ["web-2", "web-3"],
    },
    servers: [
      { name: "web-2", target: extra },
      { name: "web-3", target: extra },
      { name: "data", target: extra },
    ],
    network: {
      range: "10.200.4.0/24",
      members: [
        { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"A".repeat(42)}A=` },
        { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: `${"B".repeat(42)}A=` },
        { name: "web-3", address: "10.200.4.3", port: 51820, publicKey: `${"C".repeat(42)}A=` },
        { name: "data", address: "10.200.4.4", port: 51820, publicKey: `${"D".repeat(42)}A=` },
      ],
    },
    processes: {
      workers: [
        {
          name: "mailer",
          command: "node worker.js",
          enabled: true,
          source: "user",
          servers: ["web-2"],
        },
        { name: "disabled-w", command: "node off.js", enabled: false, source: "user" },
      ],
      cron: [{ name: "nightly", schedule: "0 2 * * *", command: "node cron.js", enabled: true }],
    },
    services: [
      svc("postgres", "db", {
        options: { pooler: "pgbouncer", logins: "separate" },
        replica: { server: "data" },
      }),
      svc("valkey", "cache", { server: "data", options: { mode: "cache" } }),
      svc("valkey", "queue", { server: "data", options: { mode: "queue" } }),
    ],
  });
}

function companionWithVolumesPlan(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    storage: {
      files: { dir: "uploads" },
      volumes: [{ name: "maildata", dir: "vmail", purpose: "Mail storage" }],
    },
    companions: [
      {
        name: "dovecot",
        image: { repository: "ghcr.io/example/dovecot", tag: "1.0", digest: TEST_DIGEST },
        memoryMb: 256,
        enabled: true,
        volumes: [{ volume: "maildata", target: "/var/vmail", readOnly: false }],
      },
      {
        name: "rspamd",
        image: { repository: "ghcr.io/example/rspamd", tag: "1.0", digest: TEST_DIGEST },
        memoryMb: 128,
        enabled: true,
      },
    ],
  });
}

describe("servicesByServer (T7902)", () => {
  it("lists planned services per server including copies, standbys, companions and never server agent or proxy", () => {
    const plan = multiServerPlan();
    const byServer = servicesByServer(plan);
    expect(byServer[APP_SERVER]).toEqual(["app", "mailer", "cron", "db", "db-pooler"]);
    expect(byServer["web-2"]).toEqual(["app", "mailer"]);
    expect(byServer["web-3"]).toEqual(["app"]);
    expect(byServer.data).toEqual(["cache", "queue", "db", "db-pooler"]);
    expect(servicesByServer(companionWithVolumesPlan())[APP_SERVER]).toEqual([
      "app",
      "dovecot",
      "rspamd",
      "db",
    ]);
    expect(Object.values(byServer).flat()).not.toContain("opscrew-agent");
    expect(Object.values(byServer).flat()).not.toContain("opscrew-agent-proxy");
    expect(Object.values(byServer).flat()).not.toContain("app-proxy");
    expect(Object.values(byServer).flat()).not.toContain("disabled-w");
  });

  it("includes the game-server agent services on app when enabled", () => {
    const base = testPlan();
    const { port: _p, healthPath: _h, ...restApp } = base.app;
    const gamePlan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...restApp,
        ...(base.app.build ? { build: { ...base.app.build, probe: "none" } } : {}),
        healthCheck: { kind: "process" },
      },
      gameServer: {
        agent: {
          enabled: true,
          allowedActions: ["restart"],
        },
      },
      dns: { provider: "none", proxied: false },
      deploy: { strategy: "recreate", drainSeconds: 30 },
    });
    expect(servicesByServer(gamePlan)[APP_SERVER]).toContain(GAME_AGENT_SERVICE);
    expect(servicesByServer(gamePlan)[APP_SERVER]).toContain(GAME_AGENT_PROXY_SERVICE);
  });
});

describe("isDataService (T7902)", () => {
  it.each(SelfHostedServiceKindSchema.options)(
    "classifies catalog kind %s accurately (cache-mode Redis-protocol is stateless, all others are data)",
    (kind) => {
      const base = testPlan();
      const isRedisKind = (REDIS_PROTOCOL_KINDS as readonly string[]).includes(kind);
      const plan = DeployPlanSchema.parse({
        ...base,
        services: [svc(kind, "svc", isRedisKind ? { options: { mode: "cache" } } : {})],
      });
      expect(isDataService(plan, "svc")).toBe(!isRedisKind);
    },
  );

  it.each(REDIS_PROTOCOL_KINDS)(
    "pins %s cache vs queue against rendered Compose (no disk persistence for cache only)",
    (kind) => {
      const base = testPlan();
      const cachePlan = DeployPlanSchema.parse({
        ...base,
        services: [svc(kind, "store", { options: { mode: "cache" } })],
      });
      const queuePlan = DeployPlanSchema.parse({
        ...base,
        services: [svc(kind, "store", { options: { mode: "queue" } })],
      });
      const cacheCompose = renderCompose(cachePlan).content;
      const queueCompose = renderCompose(queuePlan).content;
      const cacheFlag = kind === "dragonfly" ? "--cache_mode=true" : "--appendonly no";
      expect(cacheCompose).toContain(cacheFlag);
      expect(isDataService(cachePlan, "store")).toBe(false);
      expect(queueCompose).not.toContain(cacheFlag);
      expect(isDataService(queuePlan, "store")).toBe(true);
    },
  );

  it("classifies standby, companions with/without volumes, pooler, web process with files, workers and cron", () => {
    const plan = multiServerPlan();
    expect(isDataService(plan, "db")).toBe(true);
    expect(isDataService(plan, "queue")).toBe(true);
    expect(isDataService(plan, "cache")).toBe(false);
    expect(isDataService(plan, "db-pooler")).toBe(false);
    expect(isDataService(plan, "app")).toBe(false);
    expect(isDataService(plan, "mailer")).toBe(false);
    expect(isDataService(plan, "cron")).toBe(false);

    const compPlan = companionWithVolumesPlan();
    expect(isDataService(compPlan, "dovecot")).toBe(true);
    expect(isDataService(compPlan, "rspamd")).toBe(false);
    // Web process with storage.files & storage.volumes stays stateless (plan Q7).
    expect(isDataService(compPlan, "app")).toBe(false);
  });
});

describe("selection (T7902)", () => {
  it("refuses unknown service names with the full list of services", () => {
    const plan = multiServerPlan();
    expect(() => selection(plan, "stop", "nope")).toThrow(
      /nope is not a service of staging: its services are .*Nothing was changed\./,
    );
  });

  it("refuses single-service stop or restart of data services, but allows start", () => {
    const plan = multiServerPlan();
    const compPlan = companionWithVolumesPlan();
    for (const verb of ["stop", "restart"] as const) {
      expect(() => selection(plan, verb, "db")).toThrow(
        "db keeps the app's data (PostgreSQL), so OpsCrew doesn't stop or restart it alone, nothing was changed: stop or restart the whole app instead.",
      );
      expect(() => selection(compPlan, verb, "dovecot")).toThrow(
        /dovecot keeps the app's data .*, so OpsCrew doesn't stop or restart it alone, nothing was changed: stop or restart the whole app instead\./,
      );
    }
    const startDb = selection(plan, "start", "db");
    expect(startDb.wholeApp).toBe(false);
    expect(startDb.service).toBe("db");
    expect(startDb.byServer).toEqual({ app: ["db"], data: ["db"] });
  });

  it("allows single-service stop, start and restart of stateless services", () => {
    const plan = multiServerPlan();
    const sel = selection(plan, "restart", "mailer");
    expect(sel.wholeApp).toBe(false);
    expect(sel.byServer).toEqual({ app: ["mailer"], "web-2": ["mailer"] });
  });
});

describe("workers that scale on their queue (100)", () => {
  const plan: DeployPlan = {
    ...multiServerPlan(),
    scaling: {
      workerAutoscale: {
        poolMode: "kept",
        monthlyBudgetCap: { amount: 20, currency: "EUR" },
        workers: [
          {
            worker: "mailer",
            copies: ["web-2"],
            minCopies: 0,
            maxCopies: 2,
            cooldownSeconds: 300,
            backlog: {
              command: "node queue.js",
              unit: "jobs",
              scaleOutAbove: 100,
              scaleInBelow: 5,
              sustainedSeconds: 180,
              timeoutSeconds: 10,
            },
            monthlyShare: { amount: 10, currency: "EUR" },
            allowScaleInRemoval: true,
          },
        ],
      },
    },
  };
  const all = (verb: "stop" | "start" | "restart", activeWorkers?: Record<string, string[]>) =>
    steps(plan, verb, selection(plan, verb), activeWorkers ? { activeWorkers } : {});
  const startsMailer = (result: ReturnType<typeof steps>) =>
    result.actions
      .filter((a) => a.steps.some((s) => s.verb !== "stop" && s.services.includes("mailer")))
      .map((a) => a.server);

  it("refuses to stop only the worker, as the autoscaler starts it again", () => {
    expect(() => selection(plan, "stop", "mailer")).toThrow(/scaling\.workerAutoscale/);
    expect(selection(plan, "stop").byServer["web-2"]).toContain("mailer");
    expect(selection(multiServerPlan(), "stop", "mailer").services).toEqual(["mailer"]);
  });

  it("starts and restarts the whole app without the copies the autoscaler stopped", () => {
    for (const verb of ["start", "restart"] as const) {
      const result = all(verb, { mailer: ["app"] });
      expect(startsMailer(result)).toEqual(["app"]);
      expect(result.parkedWorkers).toEqual(["mailer on web-2"]);
      // No list yet: every copy, as a deploy does.
      expect(startsMailer(all(verb)).sort()).toEqual(["app", "web-2"]);
      expect(all(verb)).not.toHaveProperty("parkedWorkers");
    }
    // Everything still stops, also what the autoscaler starts meanwhile.
    expect(all("stop", { mailer: [] }).actions[0]?.steps[0]?.services).toContain("mailer");
  });

  it("takes the stopped marker away on a server with nothing else to start", () => {
    const [mailer, ...rest] = plan.processes.workers;
    if (mailer === undefined) throw new Error("no worker");
    const apart: DeployPlan = {
      ...plan,
      app: { ...plan.app, servers: ["web-3"] },
      processes: { ...plan.processes, workers: [mailer, ...rest] },
    };
    const result = steps(apart, "start", selection(apart, "start"), {
      activeWorkers: { mailer: [] },
    });
    expect(result.actions).toContainEqual({ server: "web-2", phase: "start", steps: [] });
  });

  it("restarts and starts one worker only where it runs, and says when it runs nowhere", () => {
    const one = (verb: "start" | "restart", mailer: string[]) =>
      steps(plan, verb, selection(plan, verb, "mailer"), { activeWorkers: { mailer } });
    for (const verb of ["start", "restart"] as const) {
      expect(one(verb, ["web-2"]).actions.map((a) => a.server)).toEqual(["web-2"]);
      expect(one(verb, ["web-2"]).parkedWorkers).toEqual(["mailer on app"]);
      expect(() => one(verb, [])).toThrow(/stopped every copy of mailer/);
    }
  });
});

describe("steps ordering and autoscaler parked copies (T7902)", () => {
  it("orders stop (app's processes -> copies -> app's services -> extras; stateless then data -t 120), start (extras -> app -> copies; data --wait then stateless) and restart", () => {
    const plan = multiServerPlan();
    const whole = selection(plan, "stop");

    const stopPlan = steps(plan, "stop", whole);
    expect(stopPlan.actions).toEqual([
      {
        server: "app",
        phase: "stop",
        steps: [{ verb: "stop", services: ["app", "mailer", "cron"] }],
      },
      { server: "web-2", phase: "stop", steps: [{ verb: "stop", services: ["app", "mailer"] }] },
      { server: "web-3", phase: "stop", steps: [{ verb: "stop", services: ["app"] }] },
      {
        server: "app",
        phase: "stop",
        steps: [
          { verb: "stop", services: ["db-pooler"] },
          { verb: "stop", services: ["db"], timeoutSeconds: 120 },
        ],
      },
      {
        server: "data",
        phase: "stop",
        steps: [
          { verb: "stop", services: ["cache", "db-pooler"] },
          { verb: "stop", services: ["queue", "db"], timeoutSeconds: 120 },
        ],
      },
    ]);

    // Without copies, one step on the app's server; one service, wherever it runs.
    const alone = steps(testPlan(), "stop", selection(testPlan(), "stop")).actions;
    expect(alone.map((a) => a.server)).toEqual(["app"]);
    expect(
      steps(plan, "stop", selection(plan, "stop", "mailer")).actions.map((a) => a.server),
    ).toEqual(["app", "web-2"]);

    // Start with web-3 parked by the autoscaler (only web-2 active).
    const startPlan = steps(plan, "start", selection(plan, "start"), { activeCopies: ["web-2"] });
    expect(startPlan.parkedCopies).toEqual(["web-3"]);
    expect(startPlan.actions).toEqual([
      {
        server: "data",
        phase: "start",
        steps: [
          { verb: "start", services: ["queue", "db"], wait: true },
          { verb: "start", services: ["cache", "db-pooler"] },
        ],
      },
      {
        server: "app",
        phase: "start",
        steps: [
          { verb: "start", services: ["db"], wait: true },
          { verb: "start", services: ["app", "mailer", "cron", "db-pooler"] },
        ],
      },
      { server: "web-2", phase: "start", steps: [{ verb: "start", services: ["app", "mailer"] }] },
      { server: "web-3", phase: "start", steps: [] },
    ]);

    // Whole-app restart on multi-server: stop phase then start phase.
    const restartPlan = steps(plan, "restart", selection(plan, "restart"), {
      activeCopies: ["web-2"],
    });
    expect(restartPlan.actions.map((a) => `${a.phase}:${a.server}`)).toEqual([
      "stop:web-2",
      "stop:web-3",
      "stop:app",
      "stop:data",
      "start:data",
      "start:app",
      "start:web-2",
      "start:web-3",
    ]);

    // One-service restart uses restart --no-deps.
    const oneRestart = steps(plan, "restart", selection(plan, "restart", "mailer"));
    expect(oneRestart.actions).toEqual([
      { server: "web-2", phase: "restart", steps: [{ verb: "restart", services: ["mailer"] }] },
      { server: "app", phase: "restart", steps: [{ verb: "restart", services: ["mailer"] }] },
    ]);
  });

  it("combines single-server whole-app restart into one atomic action", () => {
    const plan = testPlan();
    const restartPlan = steps(plan, "restart", selection(plan, "restart"));
    expect(restartPlan.actions).toHaveLength(1);
    expect(restartPlan.actions[0]?.phase).toBe("restart");
    expect(restartPlan.actions[0]?.steps.map((s) => s.verb)).toEqual([
      "stop",
      "stop",
      "start",
      "start",
    ]);
  });
});

describe("targetRefusal (T7902, FR-7907)", () => {
  const base = testPlan();
  const zeroCost = {
    monthly: { amount: 0, currency: "EUR" as const },
    breakdown: [],
    pricesIncludeVat: false,
    source: "static" as const,
    asOf: "2026-12-04T10:00:00.000Z",
  };

  it("allows cloud server providers, own, own with home, localhost and standalone Portainer", () => {
    const allowed: DeployPlan[] = [
      base,
      DeployPlanSchema.parse({
        ...base,
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
        cost: zeroCost,
      }),
      DeployPlanSchema.parse({
        ...base,
        environment: { runner: "server" },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "arm64",
          access: "public",
          home: { ipv4: true },
        },
        cost: zeroCost,
      }),
      DeployPlanSchema.parse({
        ...base,
        target: {
          provider: "localhost",
          mode: "local-compose",
          arch: "amd64",
          ports: { https: 443, http: 80 },
          image: "local-build",
        },
        dns: { provider: "none", proxied: false },
        cost: zeroCost,
      }),
      DeployPlanSchema.parse({
        ...base,
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 2,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "caddy" },
        },
        cost: zeroCost,
      }),
    ];
    for (const plan of allowed) {
      for (const verb of ["start", "stop", "restart"] as const) {
        expect(targetRefusal(plan, verb)).toBeUndefined();
      }
    }
  });

  it("refuses Docker Swarm, hosting, Cloudflare Workers/Pages, GitHub Pages, AWS, Azure and GCP", () => {
    const refused: [string, DeployPlan, RegExp, RegExp][] = [
      [
        "Portainer Swarm",
        DeployPlanSchema.parse({
          ...base,
          dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
          target: {
            provider: "portainer",
            mode: "portainer-stack",
            environmentId: 2,
            arch: "amd64",
            redeploy: "updater",
            web: { mode: "caddy" },
            swarm: true,
          },
          cost: zeroCost,
        }),
        /Stopping the app is not available on Docker Swarm in Portainer, nothing was changed\./,
        /Stacks →/,
      ],
      [
        "hosting",
        DeployPlanSchema.parse({
          ...base,
          dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
          target: {
            provider: "hosting",
            panel: "cpanel",
            app: "php",
            webRoot: "public",
            php: { version: "8.3", via: "handler" },
          },
          services: [],
          externalServices: [],
          security: { ...base.security, httpAllowedFrom: "any" },
          cost: zeroCost,
        }),
        /Stopping the app is not available on a hosting account, nothing was changed\./,
        /hosting panel/,
      ],
      [
        "cloudflare-workers",
        DeployPlanSchema.parse({
          ...base,
          dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true },
          target: {
            provider: "cloudflare-workers",
            mode: "workers-assets",
            worker: "acme-bot",
            render: "ssr",
            notFound: "none",
            workersDev: false,
            previewUrls: false,
            site: {
              tool: "node",
              packageManager: "pnpm",
              nodeVersion: "24",
              command: "pnpm run build",
              outputDir: "dist",
              entry: "dist/_worker.js/index.js",
              compatibilityFlags: ["nodejs_compat"],
            },
          },
          services: [],
          externalServices: [],
          cost: zeroCost,
        }),
        /Stopping the app is not available on Cloudflare's hosting, nothing was changed\./,
        /Cloudflare's dashboard/,
      ],
      [
        "github-pages",
        DeployPlanSchema.parse({
          ...base,
          target: {
            provider: "github-pages",
            mode: "pages-workflow",
            site: { tool: "hugo", command: "hugo --minify", outputDir: "public" },
          },
          services: [],
          externalServices: [],
          dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
          security: { ...base.security, wafCustomRules: false },
          cost: zeroCost,
        }),
        /Stopping the app is not available on GitHub Pages, nothing was changed\./,
        /Settings → Pages/,
      ],
      [
        "aws",
        DeployPlanSchema.parse({
          ...base,
          target: {
            provider: "aws",
            mode: "aws-managed",
            region: "us-east-1",
            preset: "lean",
            compute: "lightsail-containers",
            components: {
              compute: {
                service: "lightsail-containers",
                why: "Lean container",
                alternatives: [],
                monthlyCostUsd: 7,
                config: { power: "nano", scale: 1 },
              },
            },
          },
          services: [],
          externalServices: [],
          cost: zeroCost,
        }),
        /Stopping the app is not available on AWS, nothing was changed\./,
        /provider's console/,
      ],
      [
        "azure",
        DeployPlanSchema.parse({
          ...base,
          target: {
            provider: "azure",
            mode: "azure-managed",
            region: "westeurope",
            preset: "lean",
            compute: "container-apps",
            components: {
              compute: {
                service: "container-apps",
                why: "Lean container",
                alternatives: [],
                monthlyCostUsd: 8,
                config: { minReplicas: 0, maxReplicas: 3 },
              },
            },
          },
          services: [],
          externalServices: [],
          cost: zeroCost,
        }),
        /Stopping the app is not available on Azure, nothing was changed\./,
        /provider's console/,
      ],
      [
        "gcp",
        DeployPlanSchema.parse({
          ...base,
          target: {
            provider: "gcp",
            mode: "gcp-managed",
            region: "us-central1",
            preset: "lean",
            compute: "cloud-run",
            components: {
              compute: {
                service: "cloud-run",
                why: "Lean container",
                alternatives: [],
                monthlyCostUsd: 5,
                config: { minInstances: 0, maxInstances: 4 },
              },
            },
          },
          services: [],
          externalServices: [],
          cost: zeroCost,
        }),
        /Stopping the app is not available on Google Cloud, nothing was changed\./,
        /provider's console/,
      ],
    ];

    for (const [, plan, msgRe, hintRe] of refused) {
      const err = targetRefusal(plan, "stop");
      expect(err).toBeDefined();
      expect(err?.code).toBe("PHASE_PRECONDITION");
      expect(err?.message).toMatch(msgRe);
      expect(err?.hint).toMatch(hintRe);
    }
  });
});

describe("appControlHash, appControlRequest and isAppControlRequest (T7902, SC-7903)", () => {
  const c1: PlannedContainer = {
    id: "aaaaaaaaaaaa111111111111",
    service: "app",
    state: "running",
    startedAt: "2026-12-11T09:00:00Z",
    image: "sha256:111111111111abcdef",
  };
  const c2: PlannedContainer = {
    id: "bbbbbbbbbbbb222222222222",
    service: "db",
    state: "running",
    startedAt: "2026-12-11T09:00:05Z",
    image: "sha256:222222222222abcdef",
  };

  const baseInput: AppControlHashInput = {
    verb: "stop",
    app: "shop",
    environment: "staging",
    target: { provider: "hetzner" },
    servers: [{ name: "app", containers: [c1, c2] }],
  };

  it("changes when any single field changes, and is invariant to container order", () => {
    const baseHash = appControlHash(baseInput);
    expect(appControlHash({ ...baseInput, servers: [{ name: "app", containers: [c2, c1] }] })).toBe(
      baseHash,
    );

    const mutations: AppControlHashInput[] = [
      { ...baseInput, verb: "restart" },
      { ...baseInput, app: "blog" },
      { ...baseInput, environment: "prod" },
      { ...baseInput, target: { provider: "digitalocean" } },
      { ...baseInput, target: { provider: "portainer", stackId: 7 } },
      { ...baseInput, service: "app" },
      { ...baseInput, servers: [{ name: "data", containers: [c1, c2] }] },
      {
        ...baseInput,
        servers: [{ name: "app", containers: [{ ...c1, id: "cccccccccccc333333333333" }, c2] }],
      },
      { ...baseInput, servers: [{ name: "app", containers: [{ ...c1, service: "worker" }, c2] }] },
      { ...baseInput, servers: [{ name: "app", containers: [{ ...c1, state: "exited" }, c2] }] },
      {
        ...baseInput,
        servers: [{ name: "app", containers: [{ ...c1, startedAt: "2026-12-11T09:05:00Z" }, c2] }],
      },
      {
        ...baseInput,
        servers: [{ name: "app", containers: [{ ...c1, image: "sha256:999999999999" }, c2] }],
      },
    ];
    for (const mutated of mutations) {
      expect(appControlHash(mutated)).not.toBe(baseHash);
    }
  });

  it("builds valid requests and rejects tampered requests in isAppControlRequest", () => {
    const hash = appControlHash(baseInput);
    const stopReq = appControlRequest({
      verb: "stop",
      app: "shop",
      environment: "staging",
      planHash: hash,
      servers: [{ name: "app", containers: [c1, c2], otherApps: ["blog"] }],
      staleControllers: ["autoscale v1"],
    });
    expect(stopReq.kind).toBe("remote-exec");
    expect(stopReq.confirmPhrase).toBe("shop");
    expect(stopReq.details).toContain("volumes stay untouched");
    expect(stopReq.details).toContain("Other apps on app keep running: blog");
    expect(stopReq.details).toContain("opscrew provision");
    expect(isAppControlRequest(stopReq)).toBe(true);

    const restartReq = appControlRequest({
      verb: "restart",
      app: "shop",
      environment: "staging",
      planHash: hash,
      servers: [{ name: "app", containers: [c1, c2] }],
    });
    expect(restartReq.confirmPhrase).toBeUndefined();
    expect(restartReq.details).toContain("applies no change; deploy for that");
    expect(isAppControlRequest(restartReq)).toBe(true);

    // Tampered cases all return false.
    expect(isAppControlRequest({ ...stopReq, kind: "iac-apply" })).toBe(false);
    expect(isAppControlRequest({ ...stopReq, title: "Reboot server" })).toBe(false);
    expect(isAppControlRequest({ ...stopReq, allowDestroy: true })).toBe(false);
    expect(isAppControlRequest({ ...stopReq, planHash: "0".repeat(64) })).toBe(false);
    expect(isAppControlRequest({ ...stopReq, details: `${stopReq.details}\nextra` })).toBe(false);
    expect(isAppControlRequest({ ...stopReq, confirmPhrase: undefined })).toBe(false);
    expect(isAppControlRequest({ ...restartReq, confirmPhrase: "shop" })).toBe(false);
  });
});
