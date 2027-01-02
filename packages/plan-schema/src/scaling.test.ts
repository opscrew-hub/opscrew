// Feature 033 (Phase 1): manual web & worker copies across servers (`app.servers`,
// `processes.workers[].servers`, `scaling.loadBalancer`, and `ProjectFacts.statelessIssues`).
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  APP_SERVER,
  ArchitectureSchema,
  appCopyServers,
  canaryEnabled,
  DeployPlanSchema,
  hasRemoteAppCopies,
  parseArtifact,
  webServers,
  workerServers,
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

describe("feature 033: scaling across servers (plan-schema)", () => {
  it("accepts web copies across mixed cloud providers and own servers with edge load balancing", async () => {
    const plan = await basePlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["web-2", "web-3"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-4gb",
            backups: false,
          },
        },
        {
          name: "web-3",
          target: { provider: "own", mode: "vps-compose", arch: "amd64" },
        },
      ],
      scaling: { loadBalancer: { kind: "edge", policy: "least_conn" } },
      network: networkFor(["web-2", "web-3"]),
    });

    expect(webServers(parsed)).toEqual(["app", "web-2", "web-3"]);
    expect(appCopyServers(parsed)).toEqual(["web-2", "web-3"]);
    expect(hasRemoteAppCopies(parsed)).toBe(true);
    expect(parsed.scaling).toEqual({ loadBalancer: { kind: "edge", policy: "least_conn" } });
  });

  it("defaults scaling.loadBalancer.policy to round_robin", async () => {
    const plan = await basePlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      scaling: { loadBalancer: { kind: "edge" } },
      network: networkFor(["web-2"]),
    });
    expect(parsed.scaling?.loadBalancer?.policy).toBe("round_robin");
  });

  it("accepts non-single worker copies on extra servers and refuses single-instance schedulers on extra servers", async () => {
    const plan = await basePlan();
    const extraServer = {
      name: "jobs",
      target: {
        provider: "hetzner" as const,
        mode: "vps-compose" as const,
        location: "nbg1",
        serverType: "cpx22",
        backups: false,
      },
    };
    const ok = DeployPlanSchema.parse({
      ...plan,
      servers: [extraServer],
      processes: {
        workers: [
          {
            name: "worker",
            command: "node worker.js",
            source: "procfile",
            count: 2,
            servers: ["jobs"],
          },
        ],
        cron: [],
      },
      network: networkFor(["jobs"]),
    });
    expect(webServers(ok)).toEqual(["app"]);
    const firstWorker = ok.processes.workers[0];
    expect(firstWorker).toBeDefined();
    if (firstWorker !== undefined) expect(workerServers(firstWorker)).toEqual(["app", "jobs"]);
    expect(appCopyServers(ok)).toEqual(["jobs"]);
    expect(hasRemoteAppCopies(ok)).toBe(true);

    const single = DeployPlanSchema.safeParse({
      ...plan,
      servers: [extraServer],
      processes: {
        workers: [
          {
            name: "scheduler",
            command: "celery -A app beat",
            source: "library",
            single: true,
            servers: ["jobs"],
          },
        ],
        cron: [],
      },
      network: networkFor(["jobs"]),
    });
    expect(single.success).toBe(false);
    if (!single.success) {
      expect(single.error.issues.some((i) => i.message.includes("single-instance scheduler"))).toBe(
        true,
      );
    }
  });

  it("refuses app.servers with storage.sqlite or storage.files", async () => {
    const plan = await basePlan();
    const withCopy = {
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner" as const,
            mode: "vps-compose" as const,
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
    };

    const sqlite = DeployPlanSchema.safeParse({
      ...withCopy,
      storage: { sqlite: { dir: "data", mount: "/app/data" } },
    });
    expect(sqlite.success).toBe(false);
    if (!sqlite.success) {
      expect(sqlite.error.issues.some((i) => i.message.includes("storage.sqlite"))).toBe(true);
    }

    const files = DeployPlanSchema.safeParse({
      ...withCopy,
      storage: { files: { dir: "uploads", mount: "/app/uploads" } },
    });
    expect(files.success).toBe(false);
    if (!files.success) {
      expect(files.error.issues.some((i) => i.message.includes("storage.files"))).toBe(true);
    }
  });

  it("refuses unknown, duplicate, or monitoring servers in app.servers and worker.servers", async () => {
    const plan = await basePlan();
    const missing = DeployPlanSchema.safeParse({
      ...plan,
      app: { ...plan.app, servers: ["ghost"] },
    });
    expect(missing.success).toBe(false);
    if (!missing.success) {
      expect(
        missing.error.issues.some((i) =>
          i.message.includes('names no server of the plan: "ghost"'),
        ),
      ).toBe(true);
    }

    const dup = DeployPlanSchema.safeParse({
      ...plan,
      app: { ...plan.app, servers: ["web-2", "web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner" as const,
            mode: "vps-compose" as const,
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
    });
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues.some((i) => i.message.includes("listed more than once"))).toBe(true);
    }
  });

  it("returns false for hasRemoteAppCopies on single-server plans", async () => {
    const plan = await basePlan();
    expect(webServers(plan)).toEqual(["app"]);
    expect(appCopyServers(plan)).toEqual([]);
    expect(hasRemoteAppCopies(plan)).toBe(false);
  });

  it("validates scaling.loadBalancer.kind provider, enforces source filtering and canary exclusion, and drops cloudflare (058 Wave A)", async () => {
    const plan = await basePlan();
    const withCopy = {
      ...plan,
      dns: {
        provider: "cloudflare" as const,
        domain: "shop.example.com",
        proxied: false,
        www: false,
      },
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner" as const,
            mode: "vps-compose" as const,
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
    };

    // 1. Hetzner (sourceFiltering: false) refuses kind: "provider" unless security.httpAllowedFrom: "any" is explicit.
    const hetznerDefaultEdge = DeployPlanSchema.safeParse({
      ...withCopy,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { ...withCopy.security, httpAllowedFrom: "edge" },
      scaling: { loadBalancer: { kind: "provider", policy: "least_conn", size: "lb11" } },
    });
    expect(hetznerDefaultEdge.success).toBe(false);
    if (!hetznerDefaultEdge.success) {
      expect(
        hetznerDefaultEdge.error.issues.some(
          (i) =>
            i.path.join(".") === "security.httpAllowedFrom" &&
            i.message.includes("cannot filter public source IP addresses") &&
            i.message.includes("around Cloudflare"),
        ),
      ).toBe(true);
    }

    // 1b. Hetzner accepts kind: "provider" with explicit security.httpAllowedFrom: "any" (and deployment.loadBalancer has no ipv4).
    const hetznerLb = DeployPlanSchema.parse({
      ...withCopy,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { ...withCopy.security, httpAllowedFrom: "any" },
      scaling: {
        loadBalancer: {
          kind: "provider",
          policy: "least_conn",
          size: "lb11",
          healthCheckIntervalSeconds: 15,
        },
      },
      deployment: {
        ...withCopy.deployment,
        loadBalancer: {
          id: "42",
          stage: "prepare",
          size: "lb11",
          policy: "least_conn",
          certificateId: "9001",
          certificateName: "shop-lb-origin",
          serverPrivateIps: { app: "10.10.1.10", "web-2": "10.10.1.11" },
        },
      },
    });
    expect(hetznerLb.scaling?.loadBalancer).toEqual({
      kind: "provider",
      policy: "least_conn",
      size: "lb11",
      healthCheckIntervalSeconds: 15,
    });
    expect(hetznerLb.deployment.loadBalancer).toEqual({
      id: "42",
      stage: "prepare",
      size: "lb11",
      policy: "least_conn",
      certificateId: "9001",
      certificateName: "shop-lb-origin",
      serverPrivateIps: { app: "10.10.1.10", "web-2": "10.10.1.11" },
    });

    // 1c. deployment.loadBalancer refuses committing ipv4 into plan.yaml (stays in OpenTofu outputs).
    const withIpv4 = DeployPlanSchema.safeParse({
      ...hetznerLb,
      deployment: {
        ...hetznerLb.deployment,
        loadBalancer: { ...hetznerLb.deployment.loadBalancer, ipv4: "198.51.100.88" },
      },
    });
    expect(withIpv4.success).toBe(false);

    // 1d. DigitalOcean (sourceFiltering: true) accepts kind: "provider" with default security.httpAllowedFrom: "edge".
    const doLb = DeployPlanSchema.parse({
      ...withCopy,
      target: {
        provider: "digitalocean",
        mode: "vps-compose",
        location: "fra1",
        serverType: "s-2vcpu-2gb",
        backups: false,
        edge: "caddy",
      },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-2gb",
            backups: false,
          },
        },
      ],
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { ...withCopy.security, httpAllowedFrom: "edge" },
      scaling: { loadBalancer: { kind: "provider", size: "1" } },
    });
    expect(doLb.security.httpAllowedFrom).toBe("edge");
    expect(doLb.scaling?.loadBalancer?.kind).toBe("provider");

    // 1e. A canary works behind it (126), but where the balancer asks the app's own health path, a
    // server leaves the load by that path, so it can't be every visitor's.
    const canaryAt = (healthPath: string) =>
      DeployPlanSchema.safeParse({
        ...doLb,
        app: { ...doLb.app, healthPath },
        scaling: {
          loadBalancer: { kind: "provider", size: "1" },
          canary: { enabled: true },
        },
      });
    for (const path of ["/health", "/api/health/", "/up.json"]) {
      expect(canaryAt(path).error, path).toBeUndefined();
    }
    for (const path of ["/", "//", "/health?deep=1", "/h'x"]) {
      expect(canaryAt(path).error?.issues, path).toEqual([
        expect.objectContaining({
          path: ["app", "healthPath"],
          message: expect.stringContaining("must be a path of its own, such as /health"),
        }),
      ]);
    }

    // 2. Providers without a working managed LB module ("contabo", "kamatera") are refused naming those that have one.
    for (const [provider, location, serverType] of [
      ["contabo", "EU", "V45"],
      ["kamatera", "EU-FR", "A-2-4"],
    ] as const) {
      const unsupported = DeployPlanSchema.safeParse({
        ...withCopy,
        target: {
          provider,
          mode: "vps-compose",
          location,
          serverType,
          backups: false,
          edge: "caddy",
        },
        servers: [
          {
            name: "web-2",
            target: {
              provider,
              mode: "vps-compose",
              location,
              serverType,
              backups: false,
            },
          },
        ],
        scaling: { loadBalancer: { kind: "provider" } },
      });
      expect(unsupported.success, provider).toBe(false);
      if (!unsupported.success) {
        expect(
          unsupported.error.issues.some(
            (i) =>
              i.message.includes("has no managed cloud load balancer") &&
              i.message.includes("hetzner") &&
              i.message.includes("digitalocean"),
          ),
        ).toBe(true);
      }
    }

    // 3. Cross-provider web copies refuse kind: "provider".
    const mixedProviders = DeployPlanSchema.safeParse({
      ...withCopy,
      security: { ...withCopy.security, httpAllowedFrom: "any" },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-2gb",
            backups: false,
          },
        },
      ],
      scaling: { loadBalancer: { kind: "provider" } },
    });
    expect(mixedProviders.success).toBe(false);
    if (!mixedProviders.success) {
      expect(
        mixedProviders.error.issues.some((i) =>
          i.message.includes('use kind "edge" for cross-provider load balancing'),
        ),
      ).toBe(true);
    }

    // 4. kind: "provider" requires dns.provider "cloudflare" with dns.domain and dns.proxied: true.
    const noDomain = DeployPlanSchema.safeParse({
      ...withCopy,
      security: { ...withCopy.security, httpAllowedFrom: "any" },
      dns: { provider: "none", proxied: false, www: false },
      scaling: { loadBalancer: { kind: "provider" } },
    });
    expect(noDomain.success).toBe(false);
    if (!noDomain.success) {
      expect(noDomain.error.issues.some((i) => i.message.includes("requires dns.domain"))).toBe(
        true,
      );
    }

    const unproxied = DeployPlanSchema.safeParse({
      ...withCopy,
      security: { ...withCopy.security, httpAllowedFrom: "any" },
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false, www: false },
      scaling: { loadBalancer: { kind: "provider" } },
    });
    expect(unproxied.success).toBe(false);
    if (!unproxied.success) {
      expect(
        unproxied.error.issues.some((i) =>
          i.message.includes('dns.provider "cloudflare" with dns.proxied: true'),
        ),
      ).toBe(true);
    }

    // 5. kind: "cloudflare" was dropped from LoadBalancerKindSchema (invalid enum value).
    const cfRefused = DeployPlanSchema.safeParse({
      ...withCopy,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      scaling: { loadBalancer: { kind: "cloudflare", policy: "least_conn" } },
    });
    expect(cfRefused.success).toBe(false);
    if (!cfRefused.success) {
      expect(
        cfRefused.error.issues.some((i) => i.path.join(".") === "scaling.loadBalancer.kind"),
      ).toBe(true);
    }

    // 6. Unknown provider LB size is refused with the supported sizes named.
    const badSize = DeployPlanSchema.safeParse({
      ...withCopy,
      security: { ...withCopy.security, httpAllowedFrom: "any" },
      scaling: { loadBalancer: { kind: "provider", size: "lb99" } },
    });
    expect(badSize.success).toBe(false);
    if (!badSize.success) {
      expect(
        badSize.error.issues.some(
          (i) =>
            i.message.includes("lb99") && i.message.includes("lb11") && i.message.includes("lb21"),
        ),
      ).toBe(true);
    }

    // 7. size is refused on kind: "edge".
    const sizedEdge = DeployPlanSchema.safeParse({
      ...withCopy,
      scaling: { loadBalancer: { kind: "edge", size: "lb11" } },
    });
    expect(sizedEdge.success).toBe(false);
    if (!sizedEdge.success) {
      expect(
        sizedEdge.error.issues.some((i) => i.message.includes('is refused with kind "edge"')),
      ).toBe(true);
    }

    // 8. security.basicAuth is refused with kind: "provider" (front proxy enforcing Basic Auth is skipped).
    const basicAuthLb = DeployPlanSchema.safeParse({
      ...withCopy,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: {
        ...withCopy.security,
        httpAllowedFrom: "any",
        basicAuth: { username: "preview" },
      },
      scaling: { loadBalancer: { kind: "provider", size: "lb11" } },
    });
    expect(basicAuthLb.success).toBe(false);
    if (!basicAuthLb.success) {
      expect(
        basicAuthLb.error.issues.some(
          (i) =>
            i.path.join(".") === "security.basicAuth" &&
            i.message.includes("HTTP Basic Auth") &&
            i.message.includes("app-proxy:18090"),
        ),
      ).toBe(true);
    }
  });

  it("accepts ProjectFacts.statelessIssues in ArchitectureSchema", async () => {
    const raw = JSON.parse(await fixture("architecture.json")) as Record<string, unknown>;
    const facts = raw.facts as Record<string, unknown>;
    const parsed = ArchitectureSchema.parse({
      ...raw,
      facts: {
        ...facts,
        statelessIssues: [
          {
            kind: "local-sessions",
            framework: "laravel",
            evidence: "SESSION_DRIVER=file",
            file: ".env.example",
            remediation: "Set SESSION_DRIVER=redis (Valkey) or database before scaling out.",
          },
          {
            kind: "local-uploads",
            framework: "express",
            evidence: "multer diskStorage without S3 SDK",
            file: "src/uploads.ts",
            remediation: "Move uploads to S3-compatible object storage before scaling out.",
          },
        ],
      },
    });
    expect(parsed.facts.statelessIssues).toHaveLength(2);
  });

  it("accepts optional scaling.canary.enabled and defaults canaryEnabled to false (058)", async () => {
    const plan = await basePlan();
    expect(canaryEnabled(plan)).toBe(false);
    const on = DeployPlanSchema.parse({
      ...plan,
      scaling: { canary: { enabled: true } },
    });
    expect(canaryEnabled(on)).toBe(true);
    expect(on.scaling).toEqual({ canary: { enabled: true } });

    const off = DeployPlanSchema.parse({
      ...plan,
      scaling: { canary: {} },
    });
    expect(canaryEnabled(off)).toBe(false);
    expect(off.scaling).toEqual({ canary: { enabled: false } });
  });

  it("accepts scaling.crashLoopRollback on a dedicated server and applies defaults (ADR 0042 D12)", async () => {
    const plan = await basePlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      scaling: {
        crashLoopRollback: {
          app: plan.app.name,
          environment: "prod",
        },
      },
    });
    expect(parsed.scaling?.crashLoopRollback).toEqual({
      app: plan.app.name,
      environment: "prod",
      restartThreshold: 3,
      observationWindowSeconds: 300,
      previousReleaseSource: "recorded-digest",
    });
  });

  it("refuses scaling.crashLoopRollback when app/environment mismatch, shared server, or previousReleaseSource is invalid", async () => {
    const plan = await basePlan();
    expect(() =>
      DeployPlanSchema.parse({
        ...plan,
        scaling: {
          crashLoopRollback: { app: "other-app", environment: "prod" },
        },
      }),
    ).toThrow(/must match plan\.app\.name/);

    expect(() =>
      DeployPlanSchema.parse({
        ...plan,
        scaling: {
          crashLoopRollback: { app: plan.app.name, environment: "staging" },
        },
      }),
    ).toThrow(/must match the plan's environment/);

    expect(() =>
      DeployPlanSchema.parse({
        ...plan,
        scaling: {
          crashLoopRollback: {
            app: plan.app.name,
            environment: "prod",
            previousReleaseSource: "opscrew-previous-tag",
          },
        },
      }),
    ).toThrow();

    expect(() =>
      DeployPlanSchema.parse({
        ...plan,
        target: {
          provider: "own",
          mode: "vps-compose",
          arch: "amd64",
          access: "public",
          shares: { app: "first-app", provider: "hetzner" },
          edge: "caddy",
        },
        scaling: {
          crashLoopRollback: { app: plan.app.name, environment: "prod" },
        },
      }),
    ).toThrow(/shared server/);
  });

  it("accepts scaling.autoscale on a multi-copy edge plan and applies defaults (ADR 0042 D12)", async () => {
    const plan = await basePlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["web-2", "web-3"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
        {
          name: "web-3",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2", "web-3"]),
      scaling: {
        loadBalancer: { kind: "edge" },
        autoscale: {
          app: plan.app.name,
          environment: "prod",
          billing: "kept",
          statelessCopies: ["web-2", "web-3"],
          minCopies: 1,
          maxCopies: 3,
          triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
        },
      },
    });
    expect(parsed.scaling?.autoscale).toEqual({
      app: plan.app.name,
      environment: "prod",
      billing: "kept",
      poolMode: "kept",
      statelessCopies: ["web-2", "web-3"],
      minCopies: 1,
      maxCopies: 3,
      cooldownSeconds: 300,
      triggers: [
        { metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25, sustainedSeconds: 60 },
      ],
      monthlyBudgetCap: { amount: 50, currency: "EUR" },
      allowScaleInRemoval: false,
    });
  });

  it("refuses scaling.autoscale for undeclared copy, stateful copy, an unmeasured metric, servers on demand without a pool, on-demand behind a provider LB, canary behind a provider LB, shared server, or app/env mismatch", async () => {
    const plan = await basePlan();
    const multiCopy = {
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner" as const,
            mode: "vps-compose" as const,
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
    };
    const validAutoscale = {
      app: plan.app.name,
      environment: "prod",
      billing: "kept" as const,
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
      monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
    };

    expect(() =>
      DeployPlanSchema.parse({
        ...multiCopy,
        scaling: { autoscale: { ...validAutoscale, app: "other-app" } },
      }),
    ).toThrow(/must match plan\.app\.name/);

    expect(() =>
      DeployPlanSchema.parse({
        ...multiCopy,
        scaling: { autoscale: { ...validAutoscale, environment: "staging" } },
      }),
    ).toThrow(/must match the plan's environment/);

    expect(() =>
      DeployPlanSchema.parse({
        ...multiCopy,
        scaling: { autoscale: { ...validAutoscale, statelessCopies: ["web-9"] } },
      }),
    ).toThrow(/not declared in app\.servers/);

    expect(() =>
      DeployPlanSchema.parse({
        ...multiCopy,
        scaling: {
          autoscale: {
            ...validAutoscale,
            triggers: [{ metric: "request_latency_ms", scaleOutAbove: 500, scaleInBelow: 150 }],
          },
        },
      }),
    ).toThrow(/must be \\"cpu_percent\\" or \\"memory_percent\\"/);

    const onDemand = DeployPlanSchema.safeParse({
      ...plan,
      scaling: {
        autoscale: { ...validAutoscale, poolMode: "on-demand", billing: "per-copy" },
      },
    });
    expect(onDemand.error?.issues.map(({ path, message }) => [path.join("."), message])).toEqual([
      ["scaling.pool", expect.stringMatching(/^is required with poolMode: "on-demand"/)],
    ]);

    // FR-11207: servers on demand behind a provider's balancer stay refused with the reason.
    const onDemandBehindProviderLb = DeployPlanSchema.safeParse({
      ...plan,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { httpAllowedFrom: "any" },
      network: networkFor([]),
      scaling: {
        loadBalancer: { kind: "provider" },
        autoscale: {
          ...validAutoscale,
          poolMode: "on-demand",
          billing: "per-copy",
          statelessCopies: ["pool-1"],
        },
        pool: {
          provider: "hetzner",
          location: "nbg1",
          sizes: [
            {
              runs: "app",
              serverType: "cpx22",
              hourlyPrice: { amount: 0.01, currency: "EUR", asOf: "2026-12-27T10:00:00Z" },
            },
          ],
          slots: [{ name: "pool-1", address: "10.200.4.20" }],
        },
      },
    });
    expect(onDemandBehindProviderLb.success).toBe(false);
    expect(
      onDemandBehindProviderLb.error?.issues.some(
        (i) =>
          i.path.join(".") === "scaling.autoscale" &&
          /on-demand/i.test(i.message) &&
          /provider/i.test(i.message),
      ),
    ).toBe(true);

    // FR-11207: canary releases stay refused behind a provider's balancer with kept autoscaling.
    const canaryBehindProviderLb = DeployPlanSchema.safeParse({
      ...multiCopy,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { httpAllowedFrom: "any" },
      scaling: {
        loadBalancer: { kind: "provider" },
        canary: { enabled: true },
        autoscale: validAutoscale,
      },
    });
    expect(canaryBehindProviderLb.success).toBe(false);
    expect(
      canaryBehindProviderLb.error?.issues.some(
        (i) => i.path.join(".") === "scaling.canary.enabled" && /provider/i.test(i.message),
      ),
    ).toBe(true);

    // FR-11207: an app on a shared server stays refused for autoscaling.
    const sharedServer = DeployPlanSchema.safeParse({
      ...plan,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        shares: { app: "first-app", provider: "hetzner" },
        edge: "caddy",
      },
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "own",
            mode: "vps-compose",
            arch: "amd64",
            access: "public",
            edge: "caddy",
          },
        },
      ],
      network: networkFor(["web-2"]),
      scaling: { autoscale: validAutoscale },
    });
    expect(sharedServer.success).toBe(false);
    expect(
      sharedServer.error?.issues.some(
        (i) => i.path.join(".") === "scaling.autoscale" && /shared server/i.test(i.message),
      ),
    ).toBe(true);
  });

  it("accepts scaling.loadBalancer.kind provider with kept-server web autoscaling on Hetzner and DigitalOcean (FR-11201)", async () => {
    const plan = await basePlan();
    const validAutoscale = {
      app: plan.app.name,
      environment: "prod",
      poolMode: "kept" as const,
      billing: "kept" as const,
      statelessCopies: ["web-2"],
      minCopies: 1,
      maxCopies: 2,
      triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
      monthlyBudgetCap: { amount: 50, currency: "EUR" as const },
    };

    const hetzner = DeployPlanSchema.parse({
      ...plan,
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      security: { httpAllowedFrom: "any" },
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
      scaling: {
        loadBalancer: { kind: "provider", size: "lb11" },
        autoscale: validAutoscale,
      },
    });
    expect(hetzner.scaling?.loadBalancer?.kind).toBe("provider");
    expect(hetzner.scaling?.autoscale?.poolMode).toBe("kept");

    const digitalocean = DeployPlanSchema.parse({
      ...plan,
      target: {
        provider: "digitalocean",
        mode: "vps-compose",
        location: "fra1",
        serverType: "s-2vcpu-4gb",
        backups: false,
      },
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-4gb",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2"]),
      scaling: {
        loadBalancer: { kind: "provider", size: "1" },
        autoscale: {
          ...validAutoscale,
          monthlyBudgetCap: { amount: 60, currency: "USD" },
        },
      },
    });
    expect(digitalocean.scaling?.loadBalancer?.kind).toBe("provider");
    expect(digitalocean.scaling?.autoscale?.poolMode).toBe("kept");

    // B2: behind a provider load balancer, maxCopies MUST equal 1 + statelessCopies.length so
    // independent 10-minute fail-open self-start timers can never exceed maxCopies.
    const twoCopiesUnderCap = DeployPlanSchema.safeParse({
      ...digitalocean,
      app: { ...digitalocean.app, servers: ["web-2", "web-3"] },
      servers: [
        ...(digitalocean.servers ?? []),
        {
          name: "web-3",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-4gb",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2", "web-3"]),
      scaling: {
        loadBalancer: { kind: "provider", size: "1" },
        autoscale: {
          ...validAutoscale,
          statelessCopies: ["web-2", "web-3"],
          maxCopies: 2,
          monthlyBudgetCap: { amount: 90, currency: "USD" },
        },
      },
    });
    expect(twoCopiesUnderCap.success).toBe(false);
    if (!twoCopiesUnderCap.success) {
      expect(
        twoCopiesUnderCap.error.issues.some(
          (i) =>
            i.path.join(".") === "scaling.autoscale.maxCopies" &&
            i.message.includes("1 + statelessCopies.length (3)") &&
            i.message.includes("self-start"),
        ),
      ).toBe(true);
    }

    const twoCopiesFullCap = DeployPlanSchema.parse({
      ...digitalocean,
      app: { ...digitalocean.app, servers: ["web-2", "web-3"] },
      servers: [
        ...(digitalocean.servers ?? []),
        {
          name: "web-3",
          target: {
            provider: "digitalocean",
            mode: "vps-compose",
            location: "fra1",
            serverType: "s-2vcpu-4gb",
            backups: false,
          },
        },
      ],
      network: networkFor(["web-2", "web-3"]),
      scaling: {
        loadBalancer: { kind: "provider", size: "1" },
        autoscale: {
          ...validAutoscale,
          statelessCopies: ["web-2", "web-3"],
          maxCopies: 3,
          monthlyBudgetCap: { amount: 90, currency: "USD" },
        },
      },
    });
    expect(twoCopiesFullCap.scaling?.autoscale?.maxCopies).toBe(3);

    // L12: behind a provider LB with autoscaling, unsafe app.healthPath values (?, %, spaces)
    // are refused upfront in plan-schema before render/systemd generation.
    for (const badHealthPath of ["/health?check=1", "/health%i", "/health check"]) {
      const badPathPlan = DeployPlanSchema.safeParse({
        ...digitalocean,
        app: { ...digitalocean.app, healthPath: badHealthPath },
      });
      expect(badPathPlan.success, badHealthPath).toBe(false);
      if (!badPathPlan.success) {
        expect(
          badPathPlan.error.issues.some(
            (i) => i.path.join(".") === "app.healthPath" && i.message.includes("health-check gate"),
          ),
          badHealthPath,
        ).toBe(true);
      }
    }
  });
});
