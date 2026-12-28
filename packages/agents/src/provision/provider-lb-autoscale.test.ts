/**
 * Feature 112 (T11204): Provision wiring, approval self-start disclosure, design warnings for
 * services on `app` (FR-11206), and `opscrew status` self-start reporting (FR-11204).
 */
import { APP_COPY_HEALTH_GATE_PORT, LB_HEALTH_CHECK_RETRIES } from "@opscrew/iac-templates";
import { APP_SERVER, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { loadBalancerDesignLines } from "../design/scaling";
import { CONTROLLERS_MARK, parseControllersOutput } from "../status/controllers";
import { controllerStatusLines } from "../status/controllers-report";
import { testPlan } from "../testing";
import { autoscaleApprovalDetails, desiredAutoscaleOf } from "./autoscale";

const WG_KEY = (n: number) => `${"A".repeat(42)}${"AEIMQUYcgkosw048"[n % 16]}=`;
const COPY_KEY_SHA = "b".repeat(64);
const RECIPE_SHA = "c".repeat(64);

function makeProviderLbPlan(options: {
  provider?: "hetzner" | "digitalocean";
  withAutoscale?: boolean;
  dbOnApp?: boolean;
}) {
  const base = testPlan();
  const provider = options.provider ?? "hetzner";
  const currency = provider === "hetzner" ? ("EUR" as const) : ("USD" as const);
  const target =
    provider === "hetzner"
      ? {
          provider: "hetzner" as const,
          mode: "vps-compose" as const,
          location: "nbg1",
          serverType: "cpx22",
          backups: false,
        }
      : {
          provider: "digitalocean" as const,
          mode: "vps-compose" as const,
          location: "fra1",
          serverType: "s-2vcpu-4gb",
          backups: false,
        };
  const servers: Array<{ name: string; target: typeof target }> = [{ name: "web2", target }];
  const members = [
    { name: APP_SERVER, address: "10.200.4.1", port: 51820, publicKey: WG_KEY(1) },
    { name: "web2", address: "10.200.4.2", port: 51820, publicKey: WG_KEY(2) },
  ];
  if (options.dbOnApp === false) {
    servers.push({ name: "db1", target });
    members.push({ name: "db1", address: "10.200.4.3", port: 51820, publicKey: WG_KEY(3) });
  }
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      memoryMb: 512,
      servers: ["web2"],
    },
    target,
    servers,
    network: { range: "10.200.4.0/24", members },
    services:
      options.dbOnApp === undefined
        ? []
        : [
            {
              name: "db",
              kind: "postgres",
              version: "17",
              enabled: true,
              memoryMb: 512,
              reason: "App database",
              licence: "PostgreSQL License",
              ...(options.dbOnApp ? {} : { server: "db1" }),
            },
          ],
    dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
    security: {
      ...base.security,
      httpAllowedFrom: provider === "hetzner" ? "any" : "edge",
    },
    scaling: {
      loadBalancer: {
        kind: "provider",
        policy: "least_conn",
        size: provider === "hetzner" ? "lb11" : "1",
      },
      ...(options.withAutoscale
        ? {
            autoscale: {
              app: "shop",
              environment: "prod",
              poolMode: "kept" as const,
              billing: "kept" as const,
              statelessCopies: ["web2"],
              minCopies: 1,
              maxCopies: 2,
              triggers: [{ metric: "cpu_percent" as const, scaleOutAbove: 75, scaleInBelow: 25 }],
              monthlyBudgetCap: { amount: 60, currency },
              allowScaleInRemoval: true,
            },
          }
        : {}),
    },
    cost: {
      monthly: { amount: 30, currency },
      source: "static",
      pricesIncludeVat: false,
      asOf: "2026-12-27T00:00:00Z",
      breakdown: [
        {
          item: `${provider} app`,
          provider,
          monthly: { amount: 15, currency },
          priceSource: "catalog",
        },
        {
          item: `${provider} web2`,
          provider,
          monthly: { amount: 15, currency },
          priceSource: "catalog",
        },
      ],
    },
  });
}

describe("feature 112 (T11204): provision, design, and status", () => {
  it("wires provider LB kind + healthCheckRetries into desiredAutoscaleOf and names self-start in approval details", () => {
    const plan = makeProviderLbPlan({ provider: "hetzner", withAutoscale: true });
    const desired = desiredAutoscaleOf(plan, { copyKeySha256: COPY_KEY_SHA });
    expect(desired).toBeDefined();
    expect(desired).toMatchObject({
      loadBalancerKind: "provider",
      healthCheckRetries: LB_HEALTH_CHECK_RETRIES,
      healthCheckIntervalSeconds: 15,
    });

    const details = autoscaleApprovalDetails(plan).join("\n");
    expect(details).toContain("self-start");
    expect(details).toContain("10 minutes");
    expect(details).toContain(String(APP_COPY_HEALTH_GATE_PORT));
    expect(details).toContain("no provider API key");
    expect(details).toContain("never stops anything");
  });

  it("tells plainly what still stops with app and warns when a database sits on app (FR-11206)", () => {
    const withDbOnApp = makeProviderLbPlan({
      provider: "hetzner",
      withAutoscale: true,
      dbOnApp: true,
    });
    const linesWithDb = loadBalancerDesignLines(withDbOnApp).join("\n");
    expect(linesWithDb).toContain('What still stops if server "app" fails:');
    expect(linesWithDb).toContain("deploys");
    expect(linesWithDb).toContain("scheduled jobs");
    expect(linesWithDb).toContain("scaling");
    expect(linesWithDb).toContain("promoted by hand");
    expect(linesWithDb).toContain("db (postgres)");
    expect(linesWithDb).toContain('will not survive server "app" failing');
    expect(linesWithDb).toContain("services[].server");

    const withDbOffApp = makeProviderLbPlan({
      provider: "digitalocean",
      withAutoscale: true,
      dbOnApp: false,
    });
    const linesOffApp = loadBalancerDesignLines(withDbOffApp).join("\n");
    expect(linesOffApp).toContain('What still stops if server "app" fails:');
    expect(linesOffApp).toContain("promoted by hand");
    expect(linesOffApp).not.toContain('will not survive server "app" failing');
  });

  it("parses and displays the self-start status line in opscrew status (FR-11204)", () => {
    const actionLine = JSON.stringify({
      time: "2026-12-27T12:15:00Z",
      controller: "autoscale",
      recipeHash: RECIPE_SHA,
      action: "self-start",
      reason: "Copy web2 started itself after 10 minutes without controller contact.",
      copies: ["web2"],
      holder: "inv-1",
      alertOwner: false,
    });
    const stdout = [
      `${CONTROLLERS_MARK}present`,
      `${CONTROLLERS_MARK}autoscale-hash`,
      RECIPE_SHA,
      `${CONTROLLERS_MARK}autoscale-state`,
      JSON.stringify({
        armed: true,
        cooldownSeconds: 300,
        activeStatelessCopies: ["web2"],
        lastScaleAtMs: Date.parse("2026-12-27T12:15:00Z"),
      }),
      `${CONTROLLERS_MARK}active-copies`,
      "web2",
      `${CONTROLLERS_MARK}runs`,
      `${Math.floor(Date.parse("2026-12-27T12:16:00Z") / 1000)}`,
      `autoscale ${Math.floor(Date.parse("2026-12-27T12:15:00Z") / 1000)} ok ${Math.floor(Date.parse("2026-12-27T12:15:00Z") / 1000)}`,
      `${CONTROLLERS_MARK}actions`,
      actionLine,
    ].join("\n");

    const parsed = parseControllersOutput(stdout, {
      approvedHashes: { autoscale: RECIPE_SHA },
      nowMs: Date.parse("2026-12-27T12:16:00Z"),
    });
    expect(parsed.present).toBe(true);
    expect(parsed.controllers).toHaveLength(1);
    expect(parsed.controllers[0]?.lastSelfStart).toEqual({
      at: "2026-12-27T12:15:00Z",
      reason: "Copy web2 started itself after 10 minutes without controller contact.",
      copies: ["web2"],
    });

    const lines = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 1 },
      "",
    ).join("\n");
    expect(lines).toContain("Self-start:");
    expect(lines).toContain(
      "Copy web2 started itself after 10 minutes without controller contact.",
    );
  });
});
