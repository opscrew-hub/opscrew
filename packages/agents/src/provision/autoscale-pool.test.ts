import {
  type ApplyOptions,
  AUTOSCALE_V2_CREDENTIAL_DISCLOSURE,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, ControllerTokenProbeResult, VpsConnector } from "@opscrew/contracts";
import { AutoscalePolicySchema, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { CONTROLLERS_MARK, controllerStatusReport } from "../status/controllers";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  applyCloudAutoscalePool,
  destroyCloudAutoscalePool,
  reprobeAutoscalePoolToken,
  rotateAutoscaleControllerToken,
} from "./autoscale-pool";

const PROV_TOKEN = ["hcloud", "prov", "0123456789abcdef0123456789abcdef"].join("_");
const POOL_TOKEN = ["hcloud", "pool", "fedcba9876543210fedcba9876543210"].join("_");
const POOL_TOKEN_2 = ["hcloud", "pool", "11223344556677889900aabbccddeeff"].join("_");

/** A plan with a pool on demand, which the plan's schema refuses until T10008 (feature 100). */
function onDemandPlan(): DeployPlan {
  const base = DeployPlanSchema.parse({ ...testPlan(), services: [] });
  return {
    ...base,
    scaling: {
      loadBalancer: { kind: "edge", policy: "least_conn" },
      autoscale: AutoscalePolicySchema.parse({
        app: base.app.name,
        environment: "prod",
        poolMode: "on-demand",
        billing: "per-copy",
        statelessCopies: ["pool-1", "pool-2"],
        minCopies: 1,
        maxCopies: 3,
        triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 25 }],
        monthlyBudgetCap: { amount: 40, currency: "EUR" },
        allowScaleInRemoval: true,
      }),
    },
  };
}

function fakeConnector(result: ControllerTokenProbeResult): VpsConnector {
  return {
    id: "hetzner",
    displayName: "Hetzner Cloud",
    configured: true,
    credentials: { envVars: ["HCLOUD_TOKEN"], description: "", scopes: [], createUrl: "" },
    verifyCredentials: async () => ({ ok: true, message: "ok" }),
    catalog: () => ({
      provider: "hetzner",
      listOffers: async () => [],
      extras: async () => ({
        pricesIncludeVat: false,
        source: "static",
        asOf: "2026-12-06T00:00:00Z",
      }),
    }),
    servers: undefined,
    probeControllerToken: async () => result,
  };
}

describe("on-demand cloud pool provisioning, rotation, and teardown (ADR 0042 v2, #194)", () => {
  it("probes token, generates dedicated passphrase & static WireGuard peers, and applies hash-approved pool plan", async () => {
    const requests: ApprovalRequest[] = [];
    const deps = await createTestPhaseDeps({
      env: {
        HCLOUD_TOKEN: PROV_TOKEN,
        OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN,
      },
      approvalHandler: new ScriptedApprovalHandler((req) => {
        requests.push(req);
        return true;
      }),
    });
    const plan = onDemandPlan();
    const applies: Array<{ plan: HostPlan; options: ApplyOptions }> = [];

    const { outcome, publicPeers } = await applyCloudAutoscalePool(deps, plan, {
      remote: { host: "203.0.113.10", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      command: "opscrew provision",
      phase: "provision",
      connector: fakeConnector({ ok: true, foreignResources: [] }),
      apply: async (_remote, hostPlan, opts) => {
        expect(opts.approvedHash).toBe(hostPlanHash(hostPlan));
        applies.push({ plan: hostPlan, options: opts });
        return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
      },
    });

    expect(outcome.applied).toBe(true);
    expect(publicPeers).toHaveLength(2);
    expect(publicPeers[0]?.wgIp).toBe("10.88.0.50");
    expect(publicPeers[1]?.wgIp).toBe("10.88.0.51");

    expect(applies).toHaveLength(1);
    const applied = applies[0];
    expect(applied?.plan.steps[0]?.id).toBe("autoscale-pool");
    expect(JSON.stringify(applied?.plan)).not.toContain(POOL_TOKEN);
    expect(applied?.options.secrets?.controllerToken).toBe(POOL_TOKEN);
    expect(applied?.options.secrets?.poolStatePassphrase).toMatch(/^[0-9a-f]{64}$/);
    expect(applied?.options.secrets?.poolWireguardKeys).toContain("10.88.0.50");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.details).toContain(AUTOSCALE_V2_CREDENTIAL_DISCLOSURE);
    expect(requests[0]?.details).not.toContain(POOL_TOKEN);
  });

  it("refuses install when probeControllerToken reports foreign resources or missing token", async () => {
    const plan = onDemandPlan();
    const depsMissing = await createTestPhaseDeps({ env: { HCLOUD_TOKEN: PROV_TOKEN } });
    await expect(
      applyCloudAutoscalePool(depsMissing, plan, {
        remote: {
          host: "203.0.113.10",
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
        command: "opscrew provision",
        phase: "provision",
        connector: fakeConnector({ ok: true, foreignResources: [] }),
      }),
    ).rejects.toThrow(/OPSCREW_CONTROLLER_HCLOUD_TOKEN is missing/);

    const depsForeign = await createTestPhaseDeps({
      env: {
        HCLOUD_TOKEN: PROV_TOKEN,
        OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN,
      },
    });
    await expect(
      applyCloudAutoscalePool(depsForeign, plan, {
        remote: {
          host: "203.0.113.10",
          run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        },
        command: "opscrew provision",
        phase: "provision",
        connector: fakeConnector({
          ok: false,
          reason: 'Token sees foreign server "prod-db" (id 42).',
          foreignResources: [{ kind: "server", id: "42", name: "prod-db" }],
        }),
      }),
    ).rejects.toThrow(/prod-db/);
  });

  it("rotates controller token after probing and destroys pool before teardown", async () => {
    const deps = await createTestPhaseDeps({
      env: {
        HCLOUD_TOKEN: PROV_TOKEN,
        OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN_2,
      },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const plan = onDemandPlan();
    const applies: Array<{ plan: HostPlan; options: ApplyOptions }> = [];
    const fakeApply = async (_remote: unknown, hostPlan: HostPlan, opts: ApplyOptions) => {
      applies.push({ plan: hostPlan, options: opts });
      return { applied: hostPlan.steps.map((s) => s.id), skipped: [] };
    };

    const rotated = await rotateAutoscaleControllerToken(deps, plan, {
      remote: { host: "203.0.113.10", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      command: "opscrew rotate controller-token",
      phase: "provision",
      connector: fakeConnector({ ok: true, foreignResources: [] }),
      apply: fakeApply,
    });
    expect(rotated.outcome.applied).toBe(true);
    expect(applies[0]?.plan.steps[0]?.params.rotateTokenOnly).toBe(true);
    expect(applies[0]?.options.secrets?.controllerToken).toBe(POOL_TOKEN_2);

    const destroyed = await destroyCloudAutoscalePool(deps, plan, {
      remote: { host: "203.0.113.10", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      command: "opscrew destroy",
      phase: "provision",
      apply: fakeApply,
    });
    expect(destroyed.applied).toBe(true);
    expect(applies[1]?.plan.steps[0]?.params.remove).toBe(true);
    expect(applies[1]?.plan.deleteData).toBe(true);
  });

  it("re-probes controller token isolation in status/drift and surfaces foreign resources as alerts without leaking tokens", async () => {
    const plan = onDemandPlan();

    // 1. Token absent locally -> skipped cleanly with plain-English reason
    const depsNoToken = await createTestPhaseDeps({ env: { HCLOUD_TOKEN: PROV_TOKEN } });
    const skipped = await reprobeAutoscalePoolToken(depsNoToken, plan, {
      connector: fakeConnector({ ok: true, foreignResources: [] }),
    });
    expect(skipped?.status).toBe("skipped");
    expect(skipped?.status === "skipped" ? skipped.reason : "").toContain(
      "OPSCREW_CONTROLLER_HCLOUD_TOKEN",
    );

    // 2. Foreign floating IP added to pool project later -> reprobe fails and status surfaces poolIsolationAlert
    const depsForeign = await createTestPhaseDeps({
      env: {
        HCLOUD_TOKEN: PROV_TOKEN,
        OPSCREW_CONTROLLER_HCLOUD_TOKEN: POOL_TOKEN,
      },
    });
    const foreignConnector = fakeConnector({
      ok: false,
      reason: `Token ${POOL_TOKEN} sees foreign floating-ip "teammate-fip" (id 77).`,
      foreignResources: [{ kind: "floating-ip", id: "77", name: "teammate-fip" }],
    });
    const failed = await reprobeAutoscalePoolToken(depsForeign, plan, {
      connector: foreignConnector,
    });
    expect(failed?.status).toBe("failed");
    if (failed?.status === "failed") {
      expect(failed.detail).toContain("teammate-fip");
      expect(failed.detail).not.toContain(POOL_TOKEN);
    }

    const statusOut = [
      `${CONTROLLERS_MARK}present`,
      `${CONTROLLERS_MARK}crash-loop-hash`,
      "",
      `${CONTROLLERS_MARK}autoscale-hash`,
      "a".repeat(64),
      `${CONTROLLERS_MARK}crash-loop-state`,
      "",
      `${CONTROLLERS_MARK}autoscale-state`,
      JSON.stringify({ armed: true, activeStatelessCopies: [] }),
      `${CONTROLLERS_MARK}autoscale-recipe`,
      JSON.stringify({ cooldownSeconds: 300 }),
      `${CONTROLLERS_MARK}paused-present`,
      "",
      `${CONTROLLERS_MARK}paused`,
      "",
      `${CONTROLLERS_MARK}active-copies`,
      `${CONTROLLERS_MARK}actions`,
      "",
    ].join("\n");

    const statusReport = await controllerStatusReport(depsForeign, plan, statusOut, {
      connector: foreignConnector,
    });
    expect(statusReport.controllers?.poolIsolationAlert).toContain("teammate-fip");
    expect(statusReport.controllers?.poolIsolationAlert).not.toContain(POOL_TOKEN);
    expect(statusReport.lines.join("\n")).toContain("Pool token isolation alert:");
    expect(statusReport.lines.join("\n")).toContain("opscrew rotate");
    expect(statusReport.lines.join("\n")).not.toContain(POOL_TOKEN);
  });
});
