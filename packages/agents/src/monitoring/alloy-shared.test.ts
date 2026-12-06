import { ALLOY_NEEDS_FILE, renderAlloyNeedsEnv } from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { ALLOY_SERVER_CONFIG_FILE, alloyAppConfigFile } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { alloyDifferences } from "../drift/monitoring";
import { grafanaCloudSharedAlloy, monitoringAlloy } from "../provision/monitoring";

const GRAFANA_CLOUD = {
  enabled: true,
  version: "1.21.3",
  memoryMb: { alloy: 128, proxy: 32 },
  logSampling: 100,
  metrics: { url: "https://prometheus.example.com/api/prom/push", user: "123456" },
  logs: { url: "https://logs.example.com/loki/api/v1/push", user: "654321" },
};

const MONITORING = {
  enabled: true,
  where: { kind: "app" as const },
  versions: { prometheus: "3.11.2", loki: "3.6.7", grafana: "12.4.2", alloy: "1.21.3" },
  memoryMb: { prometheus: 256, loki: 256, grafana: 256, alloy: 192, proxy: 32 },
  retention: { metricsDays: 30, logsDays: 14, metricsMaxGb: 2 },
};

function ownPlan(name: string, domain: string): DeployPlan {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    app: { name, port: 3000, healthPath: "/health", env: [] },
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
    services: [
      {
        name: "db",
        kind: "postgres",
        version: "17",
        memoryMb: 512,
        enabled: true,
        options: {},
        licence: "PostgreSQL",
        reason: "Primary database",
      },
    ],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-06T00:00:00.000Z",
    },
    codeChanges: [],
    dns: { provider: "none", proxied: false, domain },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    observability: { grafanaCloud: GRAFANA_CLOUD, monitoring: MONITORING },
  });
}

describe("072: multi-app shared Alloy wiring in @opscrew/agents", () => {
  it("renders shared folder payloads for monitoringAlloy(shared=true) and grafanaCloudSharedAlloy", () => {
    const plan = ownPlan("shop", "shop.example.com");

    const mon = monitoringAlloy(plan, APP_SERVER, true);
    expect(mon.shared).toBeDefined();
    expect(mon.shared?.networks).toEqual([
      "opscrew-edge",
      "opscrew-monitoring-push",
      "shop_internal",
    ]);
    expect(Object.keys(mon.files).sort()).toEqual([
      ALLOY_SERVER_CONFIG_FILE,
      "Caddyfile",
      alloyAppConfigFile("shop"),
    ]);
    expect(mon.postgresHost).toBe("db");
    expect(mon.destinations).toEqual(["grafanaCloud", "monitoring"]);

    const cloud = grafanaCloudSharedAlloy(plan);
    expect(cloud.shared?.networks).toEqual([]);
    expect(cloud.destinations).toEqual(["grafanaCloud"]);
    expect(Object.keys(cloud.files).sort()).toEqual([
      ALLOY_SERVER_CONFIG_FILE,
      "Caddyfile",
      alloyAppConfigFile("shop"),
    ]);
  });

  it("checks only this app's config and destinations in alloyDifferences when shared Alloy is active", () => {
    const plan = ownPlan("shop", "shop.example.com");
    const planned = monitoringAlloy(plan, APP_SERVER, true);
    const appConfName = alloyAppConfigFile("shop");
    const needsEnv = renderAlloyNeedsEnv({
      alloyVersion: planned.shared!.alloyVersion,
      alloyImage: planned.shared!.image,
      proxyImage: planned.shared!.proxyImage,
      alloyMb: planned.shared!.alloyMb,
      proxyMb: planned.shared!.proxyMb,
      networks: planned.shared!.networks ?? [],
    });

    const inPlace = alloyDifferences(plan, APP_SERVER, {
      addons: {
        beszel: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
        alloy: {
          installed: true,
          // Different compose.yaml hash from another app sharing the server must NOT trigger drift!
          composeSha256: "f".repeat(64),
          running: true,
          secretFile: true,
          dataVolume: false,
          tunnelId: null,
        },
        monitoring: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
      },
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["grafanaCloud", "monitoring"],
        files: {},
        apps: {
          shop: {
            destinations: ["grafanaCloud", "monitoring"],
            files: {
              [appConfName]: sha256Hex(planned.files[appConfName]!),
              [ALLOY_NEEDS_FILE]: sha256Hex(needsEnv),
            },
            postgresHost: "db",
          },
          blog: {
            destinations: ["monitoring"],
            files: { "app-blog.alloy": "a".repeat(64) },
          },
        },
      },
    });
    expect(inPlace).toEqual([]);

    // Missing app entry reports drift cleanly.
    const missing = alloyDifferences(plan, APP_SERVER, {
      addons: {
        beszel: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
        alloy: {
          installed: true,
          composeSha256: "f".repeat(64),
          running: true,
          secretFile: true,
          dataVolume: false,
          tunnelId: null,
        },
        monitoring: {
          installed: false,
          composeSha256: null,
          running: false,
          secretFile: false,
          dataVolume: false,
          tunnelId: null,
        },
      },
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["monitoring"],
        files: {},
        apps: { blog: { destinations: ["monitoring"], files: {} } },
      },
    });
    expect(missing.map((d) => d.detail)).toEqual([
      "Grafana Alloy on this server has no configuration for this app.",
    ]);
  });
});
