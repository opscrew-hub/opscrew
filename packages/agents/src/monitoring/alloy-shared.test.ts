import {
  ALLOY_COMPOSE_TEMPLATE_FILE,
  ALLOY_NEEDS_FILE,
  type HostFacts,
  needsEnvOf,
  planAddon,
} from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import {
  ALLOY_SERVER_CONFIG_FILE,
  alloyAppConfigFile,
  renderAlloyCompose,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { alloyDifferences } from "../drift/monitoring";
import {
  grafanaCloudSharedAlloy,
  monitoringAlloy,
  shouldRemoveMonitoringAlloy,
} from "../provision/monitoring";
import { freshFacts } from "../testing";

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

function ownPlan(name: string, domain: string, monitoring = true): DeployPlan {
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
    observability: {
      grafanaCloud: GRAFANA_CLOUD,
      ...(monitoring ? { monitoring: MONITORING } : {}),
    },
  });
}

describe("072: multi-app shared Alloy wiring in @opscrew/agents", () => {
  it("renders shared folder payloads with compose.yaml.tmpl and container-name postgresHost for two apps both having db", () => {
    const shop = ownPlan("shop", "shop.example.com");
    const blog = ownPlan("blog", "blog.example.com");

    const shopMon = monitoringAlloy(shop, APP_SERVER, true);
    const blogMon = monitoringAlloy(blog, APP_SERVER, true);
    expect(shopMon.shared).toBeDefined();
    expect(shopMon.shared?.networks).toEqual([
      "opscrew-edge",
      "opscrew-monitoring-push",
      "shop_internal",
    ]);
    expect(Object.keys(shopMon.files).sort()).toEqual([
      ALLOY_SERVER_CONFIG_FILE,
      "Caddyfile",
      alloyAppConfigFile("shop"),
      ALLOY_COMPOSE_TEMPLATE_FILE,
    ]);
    expect(shopMon.postgresHost).toBe("shop-db-1");
    expect(blogMon.postgresHost).toBe("blog-db-1");
    expect(shopMon.destinations).toEqual(["grafanaCloud", "monitoring"]);

    const cloud = grafanaCloudSharedAlloy(shop);
    expect(cloud.shared?.networks).toEqual([]);
    expect(cloud.destinations).toEqual(["grafanaCloud"]);
    expect(Object.keys(cloud.files).sort()).toEqual([
      ALLOY_SERVER_CONFIG_FILE,
      "Caddyfile",
      alloyAppConfigFile("shop"),
      ALLOY_COMPOSE_TEMPLATE_FILE,
    ]);
  });

  it("checks only this app's config and destinations in alloyDifferences when shared Alloy is active", () => {
    const plan = ownPlan("shop", "shop.example.com");
    const planned = monitoringAlloy(plan, APP_SERVER, true);
    const appConfName = alloyAppConfigFile("shop");
    const appConf = planned.files[appConfName] ?? "";
    const needsEnv = needsEnvOf(planned.shared as NonNullable<typeof planned.shared>);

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
              [appConfName]: sha256Hex(appConf),
              [ALLOY_NEEDS_FILE]: sha256Hex(needsEnv),
            },
            postgresHost: "shop-db-1",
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

  it("plans partial shared Alloy removal (keepShared: true) when one of two owners turns monitoring off", () => {
    const blogOff = ownPlan("blog", "blog.example.com", false);
    const base = freshFacts();
    const facts: HostFacts = {
      ...base,
      record: {
        schemaVersion: 1,
        apps: ["blog", "shop"],
        opscrewVersion: "0.2.15",
        changes: [],
        addons: { alloy: ["blog", "shop"] },
      },
      addons: {
        ...base.addons,
        alloy: {
          installed: true,
          composeSha256: null,
          running: true,
          secretFile: true,
          dataVolume: false,
          tunnelId: null,
        },
      },
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["monitoring"],
        files: {},
        apps: {
          shop: { destinations: ["monitoring"], files: {} },
          blog: { destinations: ["monitoring"], files: {} },
        },
      },
    };

    // Turning monitoring off for blog when two owners ("blog", "shop") share Alloy triggers removal
    // for blog (not for unrelated app "wiki") and plans partial removal (keepShared: true).
    const wikiOff = ownPlan("wiki", "wiki.example.com", false);
    expect(shouldRemoveMonitoringAlloy(blogOff, { own: true, facts })).toBe(true);
    expect(shouldRemoveMonitoringAlloy(wikiOff, { own: true, facts })).toBe(false);

    const plan = planAddon("alloy", {
      app: blogOff.app.name,
      runAs: "root",
      facts,
      disable: {},
    });
    expect(plan.steps[0]?.params.shared).toBe(true);
    expect(plan.steps[0]?.params.keepShared).toBe(true);
  });

  it("ships a valid YAML compose.yaml.tmpl whose hardening matches single-app renderAlloyCompose", () => {
    const shop = ownPlan("shop", "shop.example.com");
    const shared = monitoringAlloy(shop, APP_SERVER, true);
    const tmpl = parseYaml(shared.files[ALLOY_COMPOSE_TEMPLATE_FILE] ?? "") as {
      services: Record<string, Record<string, unknown>>;
    };
    const single = parseYaml(
      renderAlloyCompose(shop, APP_SERVER, {
        grafanaCloud: GRAFANA_CLOUD,
        monitoring: { address: "front" },
      }),
    ) as { services: Record<string, Record<string, unknown>> };
    for (const svc of ["alloy", "proxy"] as const) {
      expect(tmpl.services[svc]?.cap_drop).toEqual(single.services[svc]?.cap_drop);
      expect(tmpl.services[svc]?.security_opt).toEqual(single.services[svc]?.security_opt);
      expect(tmpl.services[svc]?.logging).toEqual(single.services[svc]?.logging);
      expect(tmpl.services[svc]?.read_only).toEqual(single.services[svc]?.read_only);
      expect(tmpl.services[svc]?.tmpfs).toEqual(single.services[svc]?.tmpfs);
      expect(tmpl.services[svc]?.memswap_limit).toBe(tmpl.services[svc]?.mem_limit);
    }
  });
});
