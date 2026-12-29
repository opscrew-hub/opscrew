import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  APP_SERVER,
  AutoscalePolicySchema,
  type ControllerInstallFacts,
  CrashLoopRollbackPolicySchema,
  checkAutoscalePolicyForPlan,
  controllerInstallIssues,
  DEFAULT_AUTOSCALE_COOLDOWN_SECONDS,
  DEFAULT_TRIGGER_SUSTAINED_SECONDS,
  DeployPlanSchema,
  imageRepositoryOf,
  PinnedReleaseDigestSchema,
  parseArtifact,
  SwarmAutoscalePolicySchema,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");
const key = () => randomBytes(32).toString("base64");

async function basePlan() {
  return parseArtifact("plan", await fixture("plan.yaml"), "fixture");
}

function networkFor(extraServers: readonly string[]) {
  return {
    range: "10.200.4.0/24",
    members: [
      { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: key() },
      ...extraServers.map((name, i) => ({
        name,
        address: `10.200.4.${i + 2}`,
        port: 51820,
        publicKey: key(),
      })),
    ],
  };
}

const CLEAN_ISOLATION: Omit<
  ControllerInstallFacts,
  "autoscale" | "crashLoop" | "fullPoolMonthlyCost"
> = {
  otherApps: [],
  sharedWithPreviews: false,
  otherAppRunner: false,
  copyKeyMisplaced: false,
  hasAlertPath: true,
};

describe("058 controller policy schemas (plan-schema)", () => {
  it("does NOT accept unimplemented scaling.autoscale or scaling.crashLoopRollback in DeployPlanSchema", async () => {
    const plan = await basePlan();
    const withAutoscale = DeployPlanSchema.safeParse({
      ...plan,
      scaling: {
        autoscale: {
          minCopies: 1,
          maxCopies: 2,
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        },
      },
    });
    expect(withAutoscale.success).toBe(false);

    const withCrashLoop = DeployPlanSchema.safeParse({
      ...plan,
      scaling: { crashLoopRollback: {} },
    });
    expect(withCrashLoop.success).toBe(false);
  });

  it("parses AutoscalePolicySchema with defaults (including billing) and enforces statelessCopies & maxCopies bounds", () => {
    const parsed = AutoscalePolicySchema.parse({
      app: "shop",
      environment: "prod",
      statelessCopies: ["web-2", "web-3"],
      minCopies: 1,
      maxCopies: 3,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 80, currency: "EUR" },
    });
    expect(parsed.billing).toBe("per-copy");
    expect(parsed.cooldownSeconds).toBe(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS);
    expect(parsed.allowScaleInRemoval).toBe(false);
    expect(parsed.triggers[0]?.sustainedSeconds).toBe(DEFAULT_TRIGGER_SUSTAINED_SECONDS);

    const kept = AutoscalePolicySchema.parse({
      app: "shop",
      environment: "prod",
      billing: "kept",
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 80, currency: "EUR" },
    });
    expect(kept.billing).toBe("kept");

    // Rejects maxCopies > 1 + statelessCopies.length
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 3,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/maxCopies/);

    // Servers on demand may have a maximum of 1: the pool then makes no server for a web copy.
    const web = {
      app: "shop",
      environment: "prod",
      statelessCopies: ["web-2"],
      minCopies: 1,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 80, currency: "EUR" as const },
    };
    const none = AutoscalePolicySchema.parse({ ...web, poolMode: "on-demand", maxCopies: 1 });
    expect(none.maxCopies).toBe(1);
    for (const refused of [
      { ...web, maxCopies: 1 },
      { ...web, poolMode: "on-demand", maxCopies: 2, minCopies: 2 },
      { ...web, poolMode: "on-demand", maxCopies: 1, minCopies: 2 },
      { ...web, poolMode: "on-demand", maxCopies: 0 },
    ]) {
      expect(() => AutoscalePolicySchema.parse(refused)).toThrow(/maxCopies/);
    }
    // Who lowers only the maximum reads what else to change.
    expect(() =>
      AutoscalePolicySchema.parse({ ...web, poolMode: "on-demand", maxCopies: 1, minCopies: 2 }),
    ).toThrow(/set minCopies to 1 too/);

    // Rejects primary "app" in statelessCopies
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["app", "web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/primary.*app/);

    // Rejects NaN / Infinity / oscillating triggers
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 50, scaleInBelow: 50 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      }),
    ).toThrow(/scaleInBelow/);
    expect(() =>
      AutoscalePolicySchema.parse({
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: Number.NaN, currency: "EUR" },
      }),
    ).toThrow();
  });

  it("checks statelessCopies against app.servers and refuses any server hosting a service", async () => {
    const base = await basePlan();
    const db = base.services.find((s) => s.kind === "postgres");
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2", "db-node"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
        {
          name: "db-node",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: db ? [{ ...db, server: "db-node" }] : [],
      network: networkFor(["web-2", "db-node"]),
    });

    // Valid: web-2 is in app.servers and hosts no services
    const valid = checkAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["web-2"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.policy.statelessCopies).toEqual(["web-2"]);
    }

    // Refused: db-node hosts postgres
    const hostingDb = checkAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["db-node"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(hostingDb.ok).toBe(false);
    if (!hostingDb.ok) {
      expect(hostingDb.issues.join(" ")).toContain("hosts stateful service");
    }

    // Refused: "db" is not in app.servers
    const unknownCopy = checkAutoscalePolicyForPlan(
      {
        app: "shop",
        environment: "prod",
        statelessCopies: ["db"],
        minCopies: 1,
        maxCopies: 2,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
        monthlyBudgetCap: { amount: 80, currency: "EUR" },
      },
      plan,
    );
    expect(unknownCopy.ok).toBe(false);
    if (!unknownCopy.ok) {
      expect(unknownCopy.issues.join(" ")).toContain("not declared in app.servers");
    }
  });

  it("parses CrashLoopRollbackPolicySchema (recorded-digest only) and PinnedReleaseDigestSchema", () => {
    const policy = CrashLoopRollbackPolicySchema.parse({ app: "shop", environment: "prod" });
    expect(policy).toEqual({
      app: "shop",
      environment: "prod",
      restartThreshold: 3,
      observationWindowSeconds: 300,
      previousReleaseSource: "recorded-digest",
    });
    expect(
      CrashLoopRollbackPolicySchema.safeParse({
        app: "shop",
        environment: "prod",
        previousReleaseSource: "opscrew-previous-tag",
      }).success,
    ).toBe(false);

    const digest = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
    expect(PinnedReleaseDigestSchema.parse(digest)).toBe(digest);
    expect(imageRepositoryOf(digest)).toBe("ghcr.io/acme/shop");
    expect(PinnedReleaseDigestSchema.safeParse("attacker/image:latest").success).toBe(false);
    expect(PinnedReleaseDigestSchema.safeParse("ghcr.io/acme/shop@sha256:short").success).toBe(
      false,
    );
  });

  it("checks every ADR 0042 version 1 install refusal in controllerInstallIssues", async () => {
    const base = await basePlan();
    const validPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: [],
      scaling: { loadBalancer: { kind: "edge", policy: "least_conn" } },
      network: networkFor(["web-2"]),
      observability: { ...base.observability, check: { enabled: true } },
    });
    const validAutoscale = {
      app: validPlan.app.name,
      environment: "prod",
      billing: "kept" as const,
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 40, currency: "EUR" as const },
    };
    const validCrashLoop = {
      app: validPlan.app.name,
      environment: "prod",
      previousReleaseSource: "recorded-digest" as const,
    };

    // Valid cloud server install (both controllers) with inspected clean isolation -> zero issues
    expect(
      controllerInstallIssues(validPlan, {
        ...CLEAN_ISOLATION,
        autoscale: validAutoscale,
        crashLoop: validCrashLoop,
        fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
      }),
    ).toEqual([]);

    // FR-11201: provider load balancer + kept-server autoscaling -> zero issues
    expect(
      controllerInstallIssues(
        {
          ...validPlan,
          scaling: { loadBalancer: { kind: "provider" } },
        } as unknown as typeof validPlan,
        {
          ...CLEAN_ISOLATION,
          autoscale: validAutoscale,
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
      ),
    ).toEqual([]);

    // Missing isolation facts & alert path fail closed even when plan.observability.check.enabled is true
    const uninspected = controllerInstallIssues(validPlan, {
      crashLoop: validCrashLoop,
    } as unknown as ControllerInstallFacts);
    expect(uninspected.join(" ")).toMatch(/inspect the servers first/i);
    expect(uninspected.join(" ")).toMatch(/hasAlertPath/);

    // Home server allows crash-loop alone, refuses autoscale
    const homePlan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        home: { ipv4: true },
        edge: "caddy",
      },
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
        www: false,
      },
      security: { ...base.security, httpAllowedFrom: "edge" },
      environment: { deploySource: { from: "main" }, runner: "server" },
      services: [],
      observability: { ...base.observability, check: { enabled: true } },
    });
    expect(
      controllerInstallIssues(homePlan, { ...CLEAN_ISOLATION, crashLoop: validCrashLoop }),
    ).toEqual([]);
    expect(
      controllerInstallIssues(homePlan, {
        ...CLEAN_ISOLATION,
        autoscale: validAutoscale,
        fullPoolMonthlyCost: { amount: 0, currency: "EUR" },
      }).join(" "),
    ).toContain("home server");

    // Table of refusals (ADR 0042 follow-up PR 1)
    const table: Array<{
      name: string;
      plan: typeof validPlan;
      facts: ControllerInstallFacts;
      match: RegExp;
    }> = [
      {
        name: "shared server (otherApps)",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop, otherApps: ["blog"] },
        match: /shared with other app\(s\) \(blog\)/i,
      },
      {
        name: "shared with previews",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop, sharedWithPreviews: true },
        match: /pull-request previews/i,
      },
      {
        name: "other app runner",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop, otherAppRunner: true },
        match: /another app's deploy runner/i,
      },
      {
        name: "misplaced copy-control key",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop, copyKeyMisplaced: true },
        match: /copy-control SSH key/i,
      },
      {
        name: "no verified alert path",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, hasAlertPath: false, crashLoop: validCrashLoop },
        match: /alert path/i,
      },
      {
        name: "policy app mismatch",
        plan: validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: { ...validCrashLoop, app: "other-app" } },
        match: /crashLoop\.app.*does not match/i,
      },
      {
        name: "policy environment mismatch",
        plan: validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: { ...validAutoscale, environment: "staging" },
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /autoscale\.environment.*does not match/i,
      },
      {
        name: "preview environment",
        plan: {
          ...validPlan,
          environment: {
            name: "preview",
            deploySource: { from: "branch" },
            runner: "github",
            previews: {
              domain: "previews.example.com",
              cap: 3,
              lifetimeDays: 7,
              ttlHours: 168,
            },
          },
        } as unknown as typeof validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop },
        match: /preview environment/i,
      },
      {
        name: "non-server target (portainer)",
        plan: {
          ...validPlan,
          target: {
            provider: "portainer",
            mode: "portainer-stack",
            arch: "amd64",
            environment: "local",
            web: { mode: "caddy" },
            redeploy: "api",
          },
        } as unknown as typeof validPlan,
        facts: { ...CLEAN_ISOLATION, crashLoop: validCrashLoop },
        match: /not portainer/i,
      },
      {
        name: "provider load balancer kind with on-demand poolMode",
        plan: {
          ...validPlan,
          scaling: { loadBalancer: { kind: "provider" } },
        } as unknown as typeof validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: {
            ...validAutoscale,
            poolMode: "on-demand",
            billing: "per-copy",
            statelessCopies: ["pool-1"],
          },
          controllerTokenProbed: true,
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /on-demand.*provider load balancer/i,
      },
      {
        name: "provider load balancer kind with maxCopies below 1 + statelessCopies.length (B2)",
        plan: {
          ...validPlan,
          app: { ...validPlan.app, servers: ["web-2", "web-3"] },
          scaling: { loadBalancer: { kind: "provider" } },
        } as unknown as typeof validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: {
            ...validAutoscale,
            statelessCopies: ["web-2", "web-3"],
            maxCopies: 2,
          },
          fullPoolMonthlyCost: { amount: 40, currency: "EUR" },
        },
        match: /maxCopies \(2\) must equal 1 \+ statelessCopies\.length \(3\).*self-start/i,
      },
      {
        name: "provider load balancer kind with canary enabled",
        plan: {
          ...validPlan,
          scaling: { loadBalancer: { kind: "provider" }, canary: { enabled: true } },
        } as unknown as typeof validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: validAutoscale,
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /canary.*provider load balancer/i,
      },
      {
        name: "cloudflare load balancer kind on plan.scaling.loadBalancer",
        plan: {
          ...validPlan,
          scaling: { loadBalancer: { kind: "cloudflare" } },
        } as unknown as typeof validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: validAutoscale,
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /edge or provider load balancer \(not cloudflare\)/i,
      },
      {
        name: "a metric the autoscaler doesn't measure",
        plan: validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: {
            ...validAutoscale,
            triggers: [{ metric: "request_latency_ms", scaleOutAbove: 500, scaleInBelow: 200 }],
          } as unknown as typeof validAutoscale,
          fullPoolMonthlyCost: { amount: 30, currency: "EUR" },
        },
        match: /must be "cpu_percent" or "memory_percent"/,
      },
      {
        name: "full kept pool over monthlyBudgetCap",
        plan: validPlan,
        facts: {
          ...CLEAN_ISOLATION,
          autoscale: validAutoscale,
          fullPoolMonthlyCost: { amount: 45, currency: "EUR" },
        },
        match: /exceeds monthlyBudgetCap/i,
      },
    ];

    for (const row of table) {
      const issues = controllerInstallIssues(row.plan, row.facts);
      expect(issues.length, row.name).toBeGreaterThan(0);
      expect(issues.join(" "), row.name).toMatch(row.match);
    }
  });

  it("validates on-demand cloud pools against the pool's provider and its token's probe (ADR 0042 v2)", async () => {
    const base = await basePlan();
    // Written over the parsed plan: each policy below is passed beside it.
    const onDemandPlan = {
      ...DeployPlanSchema.parse({
        ...base,
        services: [],
        scaling: { loadBalancer: { kind: "edge", policy: "least_conn" } },
        network: networkFor([]),
        observability: { ...base.observability, check: { enabled: true } },
      }),
      scaling: {
        loadBalancer: { kind: "edge" as const, policy: "least_conn" as const },
        pool: {
          provider: "hetzner" as const,
          location: "fsn1",
          sizes: [
            {
              runs: "app",
              serverType: "cx22",
              hourlyPrice: {
                amount: 0.008,
                currency: "EUR" as const,
                asOf: "2026-12-23T10:00:00Z",
              },
            },
          ],
          slots: ["pool-1", "pool-2"].map((name, i) => ({ name, address: `10.200.4.${i + 20}` })),
        },
      },
    };
    const planWithServer = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: [],
      scaling: { loadBalancer: { kind: "edge", policy: "least_conn" } },
      network: networkFor(["web-2"]),
      observability: { ...base.observability, check: { enabled: true } },
    });
    const onDemandPolicy = {
      app: onDemandPlan.app.name,
      environment: "prod",
      poolMode: "on-demand" as const,
      billing: "per-copy" as const,
      statelessCopies: ["pool-1", "pool-2"],
      minCopies: 1,
      maxCopies: 3,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
      monthlyBudgetCap: { amount: 40, currency: "EUR" as const },
      allowScaleInRemoval: true,
    };

    expect(
      controllerInstallIssues(onDemandPlan, {
        ...CLEAN_ISOLATION,
        autoscale: onDemandPolicy,
        controllerTokenProbed: true,
        fullPoolMonthlyCost: { amount: 12, currency: "EUR" },
      }),
    ).toEqual([]);

    // Fails closed without controllerTokenProbed
    expect(
      controllerInstallIssues(onDemandPlan, {
        ...CLEAN_ISOLATION,
        autoscale: onDemandPolicy,
        fullPoolMonthlyCost: { amount: 12, currency: "EUR" },
      }).join(" "),
    ).toContain("nothing else");

    // The pool's provider counts, not the app's (amendment of 2026-12-23, point 8)
    const onContabo = (part: "target" | "pool") =>
      ({
        ...onDemandPlan,
        ...(part === "target"
          ? { target: { ...onDemandPlan.target, provider: "contabo" } }
          : {
              scaling: {
                ...onDemandPlan.scaling,
                pool: { ...onDemandPlan.scaling.pool, provider: "contabo" },
              },
            }),
      }) as unknown as typeof onDemandPlan;
    const facts = {
      ...CLEAN_ISOLATION,
      autoscale: onDemandPolicy,
      controllerTokenProbed: true,
      fullPoolMonthlyCost: { amount: 12, currency: "EUR" as const },
    };
    expect(controllerInstallIssues(onContabo("target"), facts)).toEqual([]);
    expect(controllerInstallIssues(onContabo("pool"), facts).join(" ")).toContain(
      'scaling.pool.provider can\'t be "contabo"',
    );

    // Refuses a plan without the pool's fields, and says it once
    expect(
      controllerInstallIssues({ ...onDemandPlan, scaling: {} }, facts).filter((issue) =>
        issue.startsWith("scaling.pool is required"),
      ),
    ).toHaveLength(1);

    // Refuses the environment of pull-request previews
    const withPreviews = {
      ...onDemandPlan,
      environment: { previews: { cap: 3, lifetimeDays: 7, domain: "pr.example.com" } },
    } as unknown as typeof onDemandPlan;
    expect(controllerInstallIssues(withPreviews, facts)).toContainEqual(
      expect.stringMatching(/^scaling\.pool is refused in the environment of/),
    );

    // Refuses copy name colliding with persistent plan.servers
    expect(
      controllerInstallIssues(planWithServer, {
        ...CLEAN_ISOLATION,
        autoscale: { ...onDemandPolicy, statelessCopies: ["web-2"], maxCopies: 2 },
        controllerTokenProbed: true,
        fullPoolMonthlyCost: { amount: 12, currency: "EUR" },
      }).join(" "),
    ).toContain("already in servers");

    // Refuses billing: "kept" on an on-demand pool
    expect(
      controllerInstallIssues(onDemandPlan, {
        ...CLEAN_ISOLATION,
        autoscale: { ...onDemandPolicy, billing: "kept" as const },
        controllerTokenProbed: true,
        fullPoolMonthlyCost: { amount: 12, currency: "EUR" },
      }).join(" "),
    ).toContain('billing: "per-copy"');
  });
});

describe("113 Swarm autoscaling policy schema & controllerInstallIssues (ADR 0042 Swarm amendment)", () => {
  async function swarmPlan(provider: "own" | "portainer" = "own") {
    const plan = await basePlan();
    return {
      ...plan,
      target:
        provider === "own"
          ? {
              provider: "own" as const,
              mode: "vps-compose" as const,
              arch: "amd64" as const,
              access: "public" as const,
              swarm: true as const,
            }
          : {
              provider: "portainer" as const,
              mode: "portainer-stack" as const,
              environmentId: 2,
              arch: "amd64" as const,
              redeploy: "updater" as const,
              web: { mode: "caddy" as const },
              swarm: true as const,
            },
      deploy: { ...plan.deploy, strategy: "rolling" as const },
      storage: undefined,
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            count: 1,
            enabled: true,
            source: "user" as const,
            stopGraceSeconds: 30,
          },
          {
            name: "scheduler",
            command: "node scheduler.js",
            count: 1,
            single: true as const,
            enabled: true,
            source: "user" as const,
            stopGraceSeconds: 30,
          },
          {
            name: "paused",
            command: "node paused.js",
            count: 1,
            enabled: false,
            source: "user" as const,
            stopGraceSeconds: 30,
          },
        ],
        cron: [
          {
            name: "nightly",
            schedule: "0 2 * * *",
            command: "node nightly.js",
            enabled: true,
          },
        ],
      },
    };
  }

  const validWebPolicy = {
    app: "acme-web",
    environment: "prod",
    billing: "kept" as const,
    monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
    web: {
      minCopies: 2,
      maxCopies: 6,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 30 }],
      allowScaleInRemoval: true,
    },
  };

  const validWorkerEntry = {
    worker: "jobs",
    minCopies: 0,
    maxCopies: 5,
    backlog: {
      command: "node queue-depth.js",
      unit: "jobs" as const,
      scaleOutAbove: 20,
      scaleInBelow: 2,
    },
    allowScaleInRemoval: true,
  };

  it("parses SwarmAutoscalePolicySchema with defaults, enforces billing: 'kept', and requires web or workers", () => {
    const parsed = SwarmAutoscalePolicySchema.parse({
      app: "demo",
      environment: "prod",
      monthlyBudgetCap: { amount: 50, currency: "EUR" },
      web: {
        minCopies: 1,
        maxCopies: 4,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30 }],
      },
    });
    expect(parsed.billing).toBe("kept");
    expect(parsed.web?.cooldownSeconds).toBe(DEFAULT_AUTOSCALE_COOLDOWN_SECONDS);
    expect(parsed.web?.allowScaleInRemoval).toBe(false);
    expect(parsed.web?.triggers[0]?.sustainedSeconds).toBe(DEFAULT_TRIGGER_SUSTAINED_SECONDS);

    // Refuses billing: "per-copy"
    expect(
      SwarmAutoscalePolicySchema.safeParse({
        ...validWebPolicy,
        billing: "per-copy",
      }).success,
    ).toBe(false);

    // Refuses neither web nor workers
    expect(
      SwarmAutoscalePolicySchema.safeParse({
        app: "demo",
        environment: "prod",
        monthlyBudgetCap: { amount: 50, currency: "EUR" },
      }).success,
    ).toBe(false);

    // Refuses maxCopies <= minCopies
    expect(
      SwarmAutoscalePolicySchema.safeParse({
        ...validWebPolicy,
        web: { ...validWebPolicy.web, minCopies: 3, maxCopies: 3 },
      }).success,
    ).toBe(false);

    // Refuses duplicate worker names
    expect(
      SwarmAutoscalePolicySchema.safeParse({
        app: "demo",
        environment: "prod",
        monthlyBudgetCap: { amount: 50, currency: "EUR" },
        workers: [validWorkerEntry, validWorkerEntry],
      }).success,
    ).toBe(false);
  });

  it("accepts scaling.swarmAutoscale on Own Swarm and Portainer Swarm in DeployPlanSchema", async () => {
    for (const provider of ["own", "portainer"] as const) {
      const plan = await swarmPlan(provider);
      const parsed = DeployPlanSchema.safeParse({
        ...plan,
        scaling: {
          swarmAutoscale: {
            ...validWebPolicy,
            workers: [validWorkerEntry],
          },
        },
      });
      expect(parsed.success ? [] : parsed.error.issues, provider).toEqual([]);
    }
  });

  it("refuses scaling.swarmAutoscale on non-Swarm targets and refuses Compose autoscale on Swarm", async () => {
    const serverPlan = await basePlan();
    const swarmOnServer = DeployPlanSchema.safeParse({
      ...serverPlan,
      scaling: { swarmAutoscale: validWebPolicy },
    });
    expect(swarmOnServer.success).toBe(false);
    if (!swarmOnServer.success) {
      expect(swarmOnServer.error.issues.map((i) => i.message).join(" ")).toContain(
        "Docker Swarm target",
      );
    }

    const swarm = await swarmPlan("own");
    const composeOnSwarm = DeployPlanSchema.safeParse({
      ...swarm,
      scaling: {
        autoscale: {
          app: "acme-web",
          environment: "prod",
          statelessCopies: ["web-2"],
          minCopies: 1,
          maxCopies: 2,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30 }],
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
        },
      },
    });
    expect(composeOnSwarm.success).toBe(false);
    if (!composeOnSwarm.success) {
      expect(composeOnSwarm.error.issues.map((i) => i.message).join(" ")).toContain(
        "scaling.swarmAutoscale",
      );
    }
  });

  it("refuses single-instance, recreate, local volume, and mode: host services under scaling.swarmAutoscale", async () => {
    const swarm = await swarmPlan("own");

    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      [
        "app.single",
        {
          ...swarm,
          app: { ...swarm.app, single: true },
          scaling: { swarmAutoscale: validWebPolicy },
        },
        /app\.single/,
      ],
      [
        "deploy.strategy recreate",
        {
          ...swarm,
          deploy: { ...swarm.deploy, strategy: "recreate" },
          scaling: { swarmAutoscale: validWebPolicy },
        },
        /recreate/,
      ],
      [
        "storage.sqlite",
        {
          ...swarm,
          storage: { sqlite: { dir: "data" } },
          scaling: { swarmAutoscale: validWebPolicy },
        },
        /storage\.sqlite/,
      ],
      [
        "storage.volumes",
        {
          ...swarm,
          storage: { volumes: [{ name: "uploads", dir: "uploads" }] },
          scaling: { swarmAutoscale: validWebPolicy },
        },
        /storage\.volumes/,
      ],
      [
        "mode: host publicPorts",
        {
          ...swarm,
          app: {
            ...swarm.app,
            publicPorts: [{ port: 25565, protocol: "tcp", publishMode: "host" }],
          },
          scaling: { swarmAutoscale: validWebPolicy },
        },
        /publishMode "host"/,
      ],
      [
        "single worker",
        {
          ...swarm,
          scaling: {
            swarmAutoscale: {
              app: "acme-web",
              environment: "prod",
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              workers: [{ ...validWorkerEntry, worker: "scheduler" }],
            },
          },
        },
        /single/,
      ],
      [
        "cron job as worker",
        {
          ...swarm,
          scaling: {
            swarmAutoscale: {
              app: "acme-web",
              environment: "prod",
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              workers: [{ ...validWorkerEntry, worker: "nightly" }],
            },
          },
        },
        /cron/,
      ],
      [
        "disabled worker",
        {
          ...swarm,
          scaling: {
            swarmAutoscale: {
              app: "acme-web",
              environment: "prod",
              monthlyBudgetCap: { amount: 50, currency: "EUR" },
              workers: [{ ...validWorkerEntry, worker: "paused" }],
            },
          },
        },
        /enabled: false/,
      ],
    ];

    for (const [label, candidate, pattern] of cases) {
      const res = DeployPlanSchema.safeParse(candidate);
      expect(res.success, label).toBe(false);
      if (!res.success) {
        expect(res.error.issues.map((i) => i.message).join(" "), label).toMatch(pattern);
      }
    }

    // mode: ingress publicPorts is allowed for web autoscaling
    const ingressOk = DeployPlanSchema.safeParse({
      ...swarm,
      app: {
        ...swarm.app,
        publicPorts: [{ port: 8080, protocol: "tcp", publishMode: "ingress" }],
      },
      scaling: { swarmAutoscale: validWebPolicy },
    });
    expect(ingressOk.success ? [] : ingressOk.error.issues).toEqual([]);
  });

  it("enforces ADR 0042 Swarm amendment isolation and alert-path rules in controllerInstallIssues", async () => {
    const ownSwarm = DeployPlanSchema.parse(await swarmPlan("own"));
    const portainerSwarm = DeployPlanSchema.parse(await swarmPlan("portainer"));
    const baseFacts: ControllerInstallFacts = {
      ...CLEAN_ISOLATION,
      // Per ADR 0042 Swarm amendment point 7 (Option B), other stacks on the Swarm are allowed.
      otherApps: ["other-stack"],
      swarmAutoscale: validWebPolicy,
      fullPoolMonthlyCost: { amount: 0, currency: "EUR" },
    };

    expect(controllerInstallIssues(ownSwarm, baseFacts)).toEqual([]);
    expect(controllerInstallIssues(portainerSwarm, baseFacts)).toEqual([]);

    // Refuses missing alert path
    expect(
      controllerInstallIssues(ownSwarm, { ...baseFacts, hasAlertPath: false }).join(" "),
    ).toContain("alert path");

    // Refuses manager shared with PR previews or another app's runner
    expect(
      controllerInstallIssues(ownSwarm, { ...baseFacts, sharedWithPreviews: true }).join(" "),
    ).toContain("pull-request previews");
    expect(
      controllerInstallIssues(ownSwarm, { ...baseFacts, otherAppRunner: true }).join(" "),
    ).toContain("deploy runner");

    // Refuses budget exceeded
    expect(
      controllerInstallIssues(ownSwarm, {
        ...baseFacts,
        fullPoolMonthlyCost: { amount: 60, currency: "EUR" },
      }).join(" "),
    ).toContain("exceeds monthlyBudgetCap");

    // Refuses swarmAutoscale on a non-Swarm server target
    const serverPlan = await basePlan();
    expect(controllerInstallIssues(serverPlan, baseFacts).join(" ")).toContain(
      "Docker Swarm target",
    );

    // Refuses Compose autoscale on a Swarm target
    expect(
      controllerInstallIssues(ownSwarm, {
        ...CLEAN_ISOLATION,
        autoscale: {
          app: "acme-web",
          environment: "prod",
          statelessCopies: ["web-2"],
          minCopies: 1,
          maxCopies: 2,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 80, scaleInBelow: 30 }],
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
        },
        fullPoolMonthlyCost: { amount: 0, currency: "EUR" },
      }).join(" "),
    ).toContain("scaling.swarmAutoscale");
  });
});
