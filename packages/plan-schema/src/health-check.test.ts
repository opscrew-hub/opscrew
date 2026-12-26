import { readFile } from "node:fs/promises";
import { OpsCrewError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { checkHealthCheck } from "./health-check";
import {
  DeclaredAppSchema,
  DeployPlanSchema,
  HealthCheckSchema,
  parseArtifact,
  requireWebProcess,
  serializeArtifact,
  webProcessOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");

function issuesOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
}

describe("HealthCheckSchema (FR-6801)", () => {
  it("accepts process and a one-line command check, and refuses multi-line or blank commands", () => {
    expect(HealthCheckSchema.parse({ kind: "process" })).toEqual({ kind: "process" });
    expect(HealthCheckSchema.parse({ kind: "command", command: "python -m bot.health" })).toEqual({
      kind: "command",
      command: "python -m bot.health",
    });

    expect(
      issuesOf(HealthCheckSchema.safeParse({ kind: "command", command: "echo ok\necho two" })),
    ).toEqual([expect.objectContaining({ path: "command" })]);
    expect(issuesOf(HealthCheckSchema.safeParse({ kind: "command", command: "   " }))).toEqual([
      expect.objectContaining({ path: "command" }),
    ]);
    expect(HealthCheckSchema.safeParse({ kind: "process", extra: 1 }).success).toBe(false);
  });

  it("validates startPeriodSeconds bounds (0–900 whole seconds) on command checks only (#300)", () => {
    const omitted = HealthCheckSchema.parse({ kind: "command", command: "python -m bot.health" });
    expect(omitted).toEqual({ kind: "command", command: "python -m bot.health" });

    const zero = HealthCheckSchema.parse({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 0,
    });
    expect(zero).toEqual({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 0,
    });

    const max = HealthCheckSchema.parse({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 900,
    });
    expect(max).toEqual({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 900,
    });

    for (const bad of [-1, 901, 1.5, Number.NaN, "60"]) {
      expect(
        issuesOf(
          HealthCheckSchema.safeParse({
            kind: "command",
            command: "python -m bot.health",
            startPeriodSeconds: bad,
          }),
        ),
      ).toEqual([expect.objectContaining({ path: "startPeriodSeconds" })]);
    }

    expect(HealthCheckSchema.safeParse({ kind: "process", startPeriodSeconds: 60 }).success).toBe(
      false,
    );

    expect(
      DeclaredAppSchema.parse({
        schemaVersion: 1,
        app: {
          healthCheck: {
            kind: "command",
            command: "python -m bot.health",
            startPeriodSeconds: 300,
          },
        },
      }).app?.healthCheck,
    ).toEqual({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 300,
    });
  });
});

describe("app.healthCheck of kind linuxgsm (#650)", () => {
  const linuxgsm = { kind: "linuxgsm" } as const;
  const check = (installSeconds: unknown) =>
    HealthCheckSchema.safeParse({ ...linuxgsm, installSeconds });

  it("takes installSeconds from 300 to 7200, and none", () => {
    expect(HealthCheckSchema.parse(linuxgsm)).toEqual(linuxgsm);
    for (const good of [300, 5400, 7200])
      expect(check(good).data).toEqual({ ...linuxgsm, installSeconds: good });
    for (const bad of [299, 7201, 600.5, "600"]) {
      expect(issuesOf(check(bad))).toEqual([expect.objectContaining({ path: "installSeconds" })]);
    }
    expect(HealthCheckSchema.safeParse({ ...linuxgsm, command: "true" }).success).toBe(false);
    expect(
      DeclaredAppSchema.parse({ schemaVersion: 1, app: { healthCheck: linuxgsm } }).app
        ?.healthCheck,
    ).toEqual(linuxgsm);
  });

  it("needs the user's own Dockerfile, and a container that OpsCrew starts itself", async () => {
    const base = parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");
    const build = {
      ...base.app.build,
      ...{ builder: "own-dockerfile", chosen: "user", reason: "LinuxGSM", probe: "none" },
      runtime: { language: "other" },
    };
    const plan = { ...base, app: { ...base.app, healthCheck: linuxgsm, build } };
    expect(DeployPlanSchema.parse(plan).app.healthCheck).toEqual(linuxgsm);

    const refusal = (over: object) =>
      issuesOf(DeployPlanSchema.safeParse({ ...plan, ...over })).find(
        ({ path }) => path === "app.healthCheck.kind",
      )?.message;
    expect(refusal({ app: { ...plan.app, build: { ...build, builder: "railpack" } } })).toContain(
      "needs your own Dockerfile",
    );
    const own = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
    expect(refusal({ target: { ...own, swarm: true } })).toContain("Docker Swarm");
  });

  it("is refused for a game on bare metal", () => {
    const issues: { path?: PropertyKey[]; message?: string }[] = [];
    checkHealthCheck(
      {
        app: { healthCheck: linuxgsm },
        target: { provider: "own", access: "public" },
        dns: { provider: "none" },
        deploy: { strategy: "recreate" },
        gameServer: { runtime: "linuxgsm" },
      },
      { addIssue: (found: object) => issues.push(found) } as unknown as z.RefinementCtx,
    );
    expect(issues).toEqual([
      expect.objectContaining({ message: expect.stringContaining("bare metal") }),
    ]);
  });
});

describe("DeployPlan app.healthCheck rules (FR-6802, FR-6803)", () => {
  async function webPlan() {
    return parseArtifact("plan", await fixture("plan.yaml"), "plan.yaml");
  }

  async function noWebPlan() {
    return parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");
  }

  it("parses and round-trips the fixture plan without a web process, without filling healthPath", async () => {
    const plan = await noWebPlan();
    expect(plan.app.port).toBeUndefined();
    expect(plan.app.healthPath).toBeUndefined();
    expect(plan.app.healthCheck).toEqual({ kind: "process" });
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);

    const commandPlan = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, healthCheck: { kind: "command", command: "python -m bot.health" } },
    });
    expect(commandPlan.app.healthCheck).toEqual({
      kind: "command",
      command: "python -m bot.health",
    });
    expect(commandPlan.app.healthPath).toBeUndefined();
  });

  it("fills healthPath with /health only when port is set", async () => {
    const web = await webPlan();
    const { healthPath: _hp, ...appWithoutHealthPath } = web.app;
    const parsedWeb = DeployPlanSchema.parse({ ...web, app: appWithoutHealthPath });
    expect(parsedWeb.app.port).toBe(3000);
    expect(parsedWeb.app.healthPath).toBe("/health");
    // Field order preserved: healthPath right after port.
    const keys = Object.keys(parsedWeb.app);
    expect(keys.indexOf("healthPath")).toBe(keys.indexOf("port") + 1);
  });

  it("accepts a user's own server with access: public and no home", async () => {
    const plan = await noWebPlan();
    const ownPublic = DeployPlanSchema.safeParse({
      ...plan,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      cost: {
        monthly: { amount: 0, currency: "EUR" },
        breakdown: [],
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-12-04T10:00:00.000Z",
      },
    });
    expect(ownPublic.error?.issues ?? []).toEqual([]);
  });

  it("refuses neither port nor healthCheck, both together, and healthPath without port (FR-6802)", async () => {
    const web = await webPlan();
    const noWeb = await noWebPlan();

    const { port: _p, healthPath: _h, ...neither } = web.app;
    expect(issuesOf(DeployPlanSchema.safeParse({ ...web, app: neither }))).toContainEqual({
      path: "app.port",
      message:
        "is required: the port the app's web process listens on. An app without a web process (such as a chat bot) sets app.healthCheck instead.",
    });

    const { port: _p2, ...healthPathOnly } = web.app;
    const hpOnlyIssues = issuesOf(DeployPlanSchema.safeParse({ ...web, app: healthPathOnly }));
    expect(hpOnlyIssues).toContainEqual(
      expect.objectContaining({
        path: "app.port",
        message: expect.stringContaining("app.healthCheck"),
      }),
    );
    expect(hpOnlyIssues).toContainEqual(
      expect.objectContaining({
        path: "app.healthPath",
        message: expect.stringContaining("app.port"),
      }),
    );

    const bothIssues = issuesOf(
      DeployPlanSchema.safeParse({
        ...noWeb,
        app: { ...noWeb.app, port: 3000, healthCheck: { kind: "process" } },
      }),
    );
    expect(bothIssues).toContainEqual({
      path: "app.healthCheck",
      message:
        "is for an app without a web process; remove it, or remove app.port and app.healthPath",
    });

    const healthPathWithCheck = issuesOf(
      DeployPlanSchema.safeParse({
        ...noWeb,
        app: { ...noWeb.app, healthPath: "/health" },
      }),
    );
    expect(healthPathWithCheck).toContainEqual(
      expect.objectContaining({
        path: "app.healthPath",
        message: expect.stringContaining("remove app.healthPath"),
      }),
    );
  });

  it("refuses every unsupported target kind for an app without a web process (FR-6803)", async () => {
    const base = await noWebPlan();
    const zeroCost = {
      monthly: { amount: 0, currency: "EUR" as const },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static" as const,
      asOf: "2026-12-04T10:00:00.000Z",
    };
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      [
        "portainer",
        {
          target: {
            provider: "portainer",
            mode: "portainer-stack",
            environmentId: 2,
            arch: "amd64",
            redeploy: "updater",
            web: { mode: "caddy" },
          },
          cost: zeroCost,
        },
        "target.provider",
        "Portainer",
      ],
      [
        "localhost",
        {
          target: {
            provider: "localhost",
            mode: "local-compose",
            arch: "amd64",
            ports: { https: 443, http: 80 },
            image: "local-build",
            edge: "caddy",
          },
          cost: zeroCost,
        },
        "target.provider",
        "localhost",
      ],
      [
        "hosting",
        {
          target: {
            provider: "hosting",
            panel: "sftp",
            app: "static",
            webRoot: ".",
          },
          cost: zeroCost,
        },
        "target.provider",
        "hosting account",
      ],
      [
        "cloudflare-workers",
        {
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
          cost: zeroCost,
        },
        "target.provider",
        "Cloudflare hosting",
      ],
      [
        "github-pages",
        {
          target: {
            provider: "github-pages",
            mode: "pages-workflow",
            site: { tool: "hugo", command: "hugo --minify", outputDir: "public" },
          },
          cost: zeroCost,
        },
        "target.provider",
        "GitHub Pages",
      ],
      [
        "aws",
        {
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
          cost: zeroCost,
        },
        "target.provider",
        "managed cloud",
      ],
      [
        "azure",
        {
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
          cost: zeroCost,
        },
        "target.provider",
        "managed cloud",
      ],
      [
        "gcp",
        {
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
          cost: zeroCost,
        },
        "target.provider",
        "managed cloud",
      ],
      [
        "own tunnel",
        {
          target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
          cost: zeroCost,
        },
        "target.access",
        "public",
      ],
      [
        "own home",
        {
          target: {
            provider: "own",
            mode: "vps-compose",
            arch: "amd64",
            access: "public",
            home: { ipv4: true },
          },
          cost: zeroCost,
        },
        "target.home",
        "home",
      ],
    ];

    for (const [label, patch, expectedPath, expectedSnippet] of cases) {
      const issues = issuesOf(DeployPlanSchema.safeParse({ ...base, ...patch }));
      expect(issues, label).toContainEqual(
        expect.objectContaining({
          path: expectedPath,
          message: expect.stringContaining(expectedSnippet),
        }),
      );
    }
  });

  it("refuses domain, non-none DNS, edge, www, rolling strategy, app.servers, scaling, and previews (FR-6803)", async () => {
    const base = await noWebPlan();
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      [
        "dns.provider cloudflare",
        {
          dns: { provider: "cloudflare", domain: "bot.example.com", proxied: true, www: false },
        },
        "dns.provider",
        '"none"',
      ],
      [
        "dns.domain with none",
        { dns: { provider: "none", domain: "bot.example.com", proxied: false, www: false } },
        "dns.domain",
        "remove dns.domain",
      ],
      [
        "dns.edge",
        { dns: { provider: "none", proxied: false, www: false, edge: "fastly" } },
        "dns.edge",
        "remove dns.edge",
      ],
      ["dns.www", { dns: { provider: "none", proxied: false, www: true } }, "dns.www", "false"],
      [
        "deploy.strategy rolling",
        { deploy: { strategy: "rolling", drainSeconds: 30 } },
        "deploy.strategy",
        "recreate",
      ],
      [
        "app.servers",
        { app: { ...base.app, servers: ["web-2"] } },
        "app.servers",
        "remove app.servers",
      ],
      [
        "scaling",
        { scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } } },
        "scaling",
        "remove scaling",
      ],
      [
        "environment.previews",
        {
          environment: {
            name: "preview",
            previews: { domain: "preview.example.com", cap: 3, lifetimeDays: 7 },
          },
        },
        "environment.previews",
        "remove environment.previews",
      ],
      [
        "security.basicAuth",
        {
          security: {
            ...base.security,
            basicAuth: { username: "staging", realm: "Staging" },
          },
        },
        "security.basicAuth",
        "remove security.basicAuth",
      ],
      [
        "security.cloudflareAccess",
        {
          security: {
            ...base.security,
            cloudflareAccess: { allowedEmails: ["ops@example.com"] },
          },
        },
        "security.cloudflareAccess",
        "remove security.cloudflareAccess",
      ],
      [
        "processes.cron[].route",
        {
          processes: {
            cron: [{ name: "heartbeat", schedule: "*/5 * * * *", route: "/internal/tick" }],
          },
        },
        "processes.cron.0.route",
        "give the job a command instead",
      ],
    ];

    for (const [label, patch, expectedPath, expectedSnippet] of cases) {
      const issues = issuesOf(DeployPlanSchema.safeParse({ ...base, ...patch }));
      expect(issues, label).toContainEqual(
        expect.objectContaining({
          path: expectedPath,
          message: expect.stringContaining(expectedSnippet),
        }),
      );
    }
  });
});

describe("webProcessOf and requireWebProcess (FR-6804)", () => {
  it("returns port and healthPath for a web plan and undefined / INTERNAL throw without one", async () => {
    const web = parseArtifact("plan", await fixture("plan.yaml"), "plan.yaml");
    const noWeb = parseArtifact("plan", await fixture("plan-no-web.yaml"), "plan-no-web.yaml");

    expect(webProcessOf(web)).toEqual({ port: 3000, healthPath: "/api/health" });
    expect(webProcessOf(noWeb)).toBeUndefined();

    expect(requireWebProcess(web, "the Portainer stack")).toEqual({
      port: 3000,
      healthPath: "/api/health",
    });
    let thrown: unknown;
    try {
      requireWebProcess(noWeb, "the Portainer stack");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OpsCrewError);
    expect((thrown as OpsCrewError).code).toBe("INTERNAL");
    expect((thrown as OpsCrewError).message).toBe(
      "A plan without a web process reached the Portainer stack.",
    );
  });
});
