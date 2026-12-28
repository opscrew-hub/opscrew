/**
 * Feature 112 (T11204): Provision wiring, approval self-start disclosure, design warnings for
 * services on `app` (FR-11206), and `opscrew status` self-start reporting (FR-11204).
 */
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import {
  APP_COPY_HEALTH_GATE_PORT,
  LB_HEALTH_CHECK_RETRIES,
  loadBalancerHealthIntervalSeconds,
} from "@opscrew/iac-templates";
import { APP_SERVER, type CloudProvider, DeployPlanSchema } from "@opscrew/plan-schema";
import { cloudProvider } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { loadBalancerDesignLines } from "../design/scaling";
import { CONTROLLERS_MARK, parseControllersOutput } from "../status/controllers";
import { controllerStatusLines } from "../status/controllers-report";
import { createProject, createTestPhaseDeps, testPlan } from "../testing";
import { autoscaleApprovalDetails, desiredAutoscaleOf } from "./autoscale";
import {
  loadBalancerApprovalNote,
  loadBalancerHealthGateStageForRun,
  loadBalancerNextStepNote,
  recordedLoadBalancer,
  verifyLoadBalancerGateReady,
} from "./load-balancer";

const WG_KEY = (n: number) => `${"A".repeat(42)}${"AEIMQUYcgkosw048"[n % 16]}=`;
const COPY_KEY_SHA = "b".repeat(64);
const RECIPE_SHA = "c".repeat(64);
const LB_PROVIDERS = CLOUD_PROVIDER_DECLARATIONS.flatMap((decl) =>
  decl.loadBalancer === undefined
    ? []
    : [
        {
          id: decl.id as CloudProvider,
          lb: decl.loadBalancer,
          def: cloudProvider(decl.id as CloudProvider),
        },
      ],
);

function makeProviderLbPlan(options: {
  provider?: CloudProvider;
  withAutoscale?: boolean;
  dbOnApp?: boolean;
}) {
  const base = testPlan();
  const provider = options.provider ?? LB_PROVIDERS[0]?.id;
  if (provider === undefined) throw new Error("No provider with a managed load balancer");
  const entry = LB_PROVIDERS.find((p) => p.id === provider);
  if (entry === undefined) throw new Error(`Provider ${provider} has no managed load balancer`);
  const { lb: lbDecl, def } = entry;
  const currency = lbDecl.currency;
  const target = {
    provider,
    mode: "vps-compose" as const,
    location: def.samples.location,
    serverType: def.samples.serverType,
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
      httpAllowedFrom: lbDecl.sourceFiltering ? "edge" : "any",
    },
    scaling: {
      loadBalancer: {
        kind: "provider",
        policy: "least_conn",
        size: lbDecl.defaultSize,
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
  it("wires provider LB kind, shared healthCheckIntervalSeconds, default /health, and approval self-start details (L4, L5)", () => {
    const plan = makeProviderLbPlan({ provider: LB_PROVIDERS[0]?.id, withAutoscale: true });
    const desired = desiredAutoscaleOf(plan, { copyKeySha256: COPY_KEY_SHA });
    expect(desired).toBeDefined();
    expect(desired).toMatchObject({
      loadBalancerKind: "provider",
      healthCheckRetries: LB_HEALTH_CHECK_RETRIES,
      healthCheckIntervalSeconds: loadBalancerHealthIntervalSeconds(plan),
      healthCheckPath: "/api/health",
    });

    // L5: recorded deployment.loadBalancer.healthCheckIntervalSeconds is shared with drain wait.
    const recordedIntervalPlan = DeployPlanSchema.parse({
      ...plan,
      deployment: {
        ...plan.deployment,
        loadBalancer: {
          id: "lb-42",
          stage: "active",
          healthCheckIntervalSeconds: 25,
          healthGate: "active",
        },
      },
    });
    expect(desiredAutoscaleOf(recordedIntervalPlan, { copyKeySha256: COPY_KEY_SHA })).toMatchObject(
      { healthCheckIntervalSeconds: 25 },
    );

    // L4: when app.healthPath is omitted, desiredAutoscaleOf defaults to "/health" (matching LB).
    const { healthPath: _omit, ...appWithoutHealthPath } = plan.app;
    const defaultPathPlan = DeployPlanSchema.parse({ ...plan, app: appWithoutHealthPath });
    expect(desiredAutoscaleOf(defaultPathPlan, { copyKeySha256: COPY_KEY_SHA })).toMatchObject({
      healthCheckPath: "/health",
    });

    const details = autoscaleApprovalDetails(plan).join("\n");
    expect(details).toContain("self-start");
    expect(details).toContain("10 minutes");
    expect(details).toContain(String(APP_COPY_HEALTH_GATE_PORT));
    expect(details).toContain("no provider API key");
    expect(details).toContain("never stops anything");
  });

  it("upgrades an already-active provider LB to the :18091 health gate across two safe runs (L8)", async () => {
    const basePlan = makeProviderLbPlan({ provider: LB_PROVIDERS[0]?.id, withAutoscale: true });

    // Fresh LB (not active yet): healthGate is "active" immediately (no extra run).
    expect(loadBalancerHealthGateStageForRun(basePlan)).toBe("active");

    // Existing active provider LB without healthGate yet -> Run 1 MUST be "prepare"!
    const existingActiveLb = DeployPlanSchema.parse({
      ...basePlan,
      deployment: {
        ...basePlan.deployment,
        loadBalancer: {
          id: "lb-42",
          stage: "active",
          serverPrivateIps: { app: "10.10.1.10", web2: "10.10.1.11" },
        },
      },
    });
    expect(loadBalancerHealthGateStageForRun(existingActiveLb)).toBe("prepare");
    expect(
      loadBalancerApprovalNote(
        "active",
        undefined,
        undefined,
        existingActiveLb.deployment.loadBalancer,
        existingActiveLb.target.provider,
        "prepare",
      ),
    ).toContain("18091");
    expect(loadBalancerNextStepNote("active", "opscrew provision", "prepare")).toContain("18091");

    const afterRun1 = recordedLoadBalancer(existingActiveLb, "active", { healthGate: "prepare" });
    expect(afterRun1?.healthGate).toBe("prepare");

    // Run 2 (healthGate: "prepare" recorded) -> stage advances to "active" ONLY after verifying
    // port 18091 is listening on EVERY web server!
    const readyForRun2 = DeployPlanSchema.parse({
      ...existingActiveLb,
      deployment: { ...existingActiveLb.deployment, loadBalancer: afterRun1 },
    });
    expect(loadBalancerHealthGateStageForRun(readyForRun2)).toBe("active");

    const project = await createProject();
    const deps = await createTestPhaseDeps({ root: project.root });
    const recorded = readyForRun2.deployment.loadBalancer;
    expect(recorded).toBeDefined();
    if (!recorded) return;

    // Refuses to switch LB health check if web2 is not yet listening on :18091.
    await expect(
      verifyLoadBalancerGateReady(
        deps,
        readyForRun2,
        recorded,
        {
          checkLoadBalancerPortBound: async (server, _ip, port) =>
            port === APP_COPY_HEALTH_GATE_PORT && server === APP_SERVER,
        },
        "opscrew provision",
      ),
    ).rejects.toThrow(/not listening on port 18091 on web2/i);

    // Passes once every web server is listening on :18091.
    await expect(
      verifyLoadBalancerGateReady(
        deps,
        readyForRun2,
        recorded,
        {
          checkLoadBalancerPortBound: async (_server, _ip, port) =>
            port === APP_COPY_HEALTH_GATE_PORT,
        },
        "opscrew provision",
      ),
    ).resolves.toBeUndefined();
  });

  it("tells plainly what still stops with app and warns when a database sits on app (FR-11206)", () => {
    const withDbOnApp = makeProviderLbPlan({
      provider: LB_PROVIDERS[0]?.id,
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
      provider: LB_PROVIDERS[1]?.id ?? LB_PROVIDERS[0]?.id,
      withAutoscale: true,
      dbOnApp: false,
    });
    const linesOffApp = loadBalancerDesignLines(withDbOffApp).join("\n");
    expect(linesOffApp).toContain('What still stops if server "app" fails:');
    expect(linesOffApp).toContain("promoted by hand");
    expect(linesOffApp).not.toContain('will not survive server "app" failing');
  });

  it("parses and displays the copy's own selfStartedAt time in opscrew status (FR-11204, N1)", () => {
    const copyStartedEpoch = Math.floor(Date.parse("2026-12-27T12:10:00Z") / 1000);
    const actionLine = JSON.stringify({
      time: "2026-12-27T12:15:00Z",
      controller: "autoscale",
      recipeHash: RECIPE_SHA,
      action: "self-start",
      reason: "Copy web2 started itself after 10 minutes without controller contact.",
      copies: ["web2"],
      holder: "inv-1",
      alertOwner: false,
      selfStartedAt: copyStartedEpoch,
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
    // N1: shows when the copy started itself (12:10:00), not when the controller took over (12:15:00).
    expect(parsed.controllers[0]?.lastSelfStart).toEqual({
      at: "2026-12-27T12:10:00.000Z",
      reason: "Copy web2 started itself after 10 minutes without controller contact.",
      copies: ["web2"],
    });

    const lines = controllerStatusLines(
      { controllers: parsed.controllers, syncedAuditCount: 1 },
      "",
    ).join("\n");
    expect(lines).toContain("Self-start: 2026-12-27 12:10 UTC");
    expect(lines).toContain(
      "Copy web2 started itself after 10 minutes without controller contact.",
    );
  });
});
