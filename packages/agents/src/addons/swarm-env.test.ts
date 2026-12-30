import { readFile } from "node:fs/promises";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { renderSwarmAddonStack, type SwarmAddonKind } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { monitoringValues } from "../provision/secrets";
import { createTestPhaseDeps, ownPlan } from "../testing";
import { readBeszelSecrets, readGrafanaToken } from "./secrets";
import { resolveSwarmAddonValues } from "./swarm-env";

const NODE = "n0de1d0f7hemanager0000001";

function swarmPlan(more: Record<string, unknown>): DeployPlan {
  const base = ownPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, snapshots: false },
    target: { ...base.target, swarm: true },
    ...more,
  });
}

const rendered = (plan: DeployPlan, kind: SwarmAddonKind) =>
  renderSwarmAddonStack(plan, kind, { dataNodeId: NODE, configs: "file" });

describe("resolveSwarmAddonValues (Feature 113, B3)", () => {
  it("makes each add-on's own passwords once, gives those a container reads from a file as Swarm secrets, and shows none", async () => {
    const deps = await createTestPhaseDeps();
    const plan = swarmPlan({
      gitea: {
        enabled: true,
        version: "28.4.0",
        hostname: "git.example.com",
        adminEmail: "admin@example.com",
        appIntegration: { enabled: false },
      },
      observability: {
        beszel: { enabled: true, version: "0.21.1", mode: "hub", access: "local" },
        monitoring: {
          enabled: true,
          where: { kind: "app" },
          versions: { prometheus: "3.15.1", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.3" },
          retention: { metricsMaxGb: 5 },
        },
      },
    });
    for (const kind of ["monitoring", "gitea", "beszel"] as const) {
      const stack = rendered(plan, kind);
      const values = await resolveSwarmAddonValues(deps, plan, stack);
      expect(await resolveSwarmAddonValues(deps, plan, stack)).toEqual(values);
      expect(Object.keys(values.env).sort()).toEqual(stack.envKeys);
      expect(stack.secrets.map(({ variable }) => values.env[variable]).sort()).toEqual(
        Object.keys(values.secrets).sort(),
      );
      for (const [name, value] of Object.entries(values.secrets)) {
        expect(name.endsWith(`-${sha256Hex(value).slice(0, 12)}`)).toBe(true);
        expect(Object.values(values.env)).not.toContain(value);
        expect(deps.redactor.redact(`it is ${value}`)).not.toContain(value);
      }
    }
    const monitoring = await resolveSwarmAddonValues(deps, plan, rendered(plan, "monitoring"));
    const grafana = monitoring.env.OPSCREW_GRAFANA_PASSWORD ?? "";
    expect(grafana.length).toBeGreaterThanOrEqual(32);
    expect(deps.redactor.redact(`it is ${grafana}`)).not.toContain(grafana);
    // Where status says it is.
    expect((await monitoringValues(deps))?.grafanaAdminPassword).toBe(grafana);
    const gitea = await resolveSwarmAddonValues(deps, plan, rendered(plan, "gitea"));
    expect(gitea.env.GITEA_ROOT_URL).toBe("https://git.example.com/");
    expect(await readFile(deps.paths.files.giteaSecrets, "utf8")).toContain(
      Object.values(gitea.secrets)[0],
    );
  });

  it("fails closed without a token only the user has, and keeps the one it is given", async () => {
    const deps = await createTestPhaseDeps();
    const cloud = swarmPlan({
      observability: {
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/push", user: "123" },
          logs: { url: "https://logs.example.com/push", user: "456" },
        },
      },
    });
    const agent = swarmPlan({
      observability: {
        beszel: {
          enabled: true,
          version: "0.21.1",
          mode: "agent",
          hubUrl: "https://hub.example.com",
          hubKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${"A".repeat(48)}`,
        },
      },
    });
    await expect(
      resolveSwarmAddonValues(deps, cloud, rendered(cloud, "grafana-cloud")),
    ).rejects.toThrow(/missing required value \(OPSCREW_GRAFANA_CLOUD_TOKEN\)/);
    await expect(resolveSwarmAddonValues(deps, agent, rendered(agent, "beszel"))).rejects.toThrow(
      /missing required value \(OPSCREW_BESZEL_TOKEN\)/,
    );

    const apiKey = fakeSecret("generic-password", "grafana-cloud-key");
    const token = sha256Hex(`token ${apiKey}`).slice(0, 36);
    deps.env = { OPSCREW_GRAFANA_CLOUD_TOKEN: apiKey, OPSCREW_BESZEL_TOKEN: token };
    const first = await resolveSwarmAddonValues(deps, cloud, rendered(cloud, "grafana-cloud"));
    expect(first).toEqual({ env: { GRAFANA_API_KEY: apiKey }, secrets: {} });
    const beszel = await resolveSwarmAddonValues(deps, agent, rendered(agent, "beszel"));
    expect(Object.values(beszel.secrets)).toEqual([token]);
    for (const value of [apiKey, token]) {
      expect(deps.redactor.redact(`it is ${value}`)).not.toContain(value);
    }
    deps.env = {};
    expect(await readGrafanaToken(deps)).toBe(apiKey);
    expect(await readBeszelSecrets(deps)).toEqual({ mode: "agent", token });
    expect(await resolveSwarmAddonValues(deps, agent, rendered(agent, "beszel"))).toEqual(beszel);
  });
});
