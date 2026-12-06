import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type GrafanaCloudSettings,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  ALLOY_SERVER_CONFIG_FILE,
  ALLOY_SHARED_VERSION,
  alloyAppConfigFile,
  alloyAppKey,
  alloyAppNeeds,
  renderAppAlloyConfig,
  renderSharedAlloyCompose,
  renderSharedAlloyServerConfig,
} from "./alloy-shared";

const GRAFANA_CLOUD: GrafanaCloudSettings = {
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
} as const;

function makePlan(overrides: {
  name: string;
  domain: string;
  postgres?: boolean;
  grafanaCloud?: typeof GRAFANA_CLOUD;
  monitoring?: typeof MONITORING;
}): DeployPlan {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    app: { name: overrides.name, port: 3000, healthPath: "/health", env: [] },
    target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
    services: overrides.postgres
      ? [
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
        ]
      : [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-12-06T00:00:00.000Z",
    },
    codeChanges: [],
    dns: { provider: "none", proxied: false, domain: overrides.domain },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    observability: {
      ...(overrides.grafanaCloud ? { grafanaCloud: overrides.grafanaCloud } : {}),
      ...(overrides.monitoring ? { monitoring: overrides.monitoring } : {}),
    },
  });
}

/** Extracts all `<component_type> "<label>"` declarations from an Alloy config text. */
function declaredComponents(config: string): string[] {
  const out: string[] = [];
  for (const match of config.matchAll(/^([a-z0-9_.]+)\s+"([^"]+)"\s*\{/gm)) {
    out.push(`${match[1]} "${match[2]}"`);
  }
  return out;
}

describe("072: shared multi-app Grafana Alloy templates", () => {
  it("renders a self-contained 00-server.alloy with host/cAdvisor/Docker discovery and no writers or secrets", () => {
    const server = renderSharedAlloyServerConfig();
    expect(ALLOY_SHARED_VERSION).toBeGreaterThanOrEqual(1);
    expect(ALLOY_SERVER_CONFIG_FILE).toBe("00-server.alloy");
    expect(declaredComponents(server)).toEqual([
      'prometheus.exporter.unix "host"',
      'prometheus.exporter.cadvisor "containers"',
      'discovery.docker "containers"',
    ]);
    expect(server).toContain('rootfs_path    = "/rootfs"');
    expect(server).toContain('sysfs_path     = "/sys"');
    expect(server).not.toContain("loki.write");
    expect(server).not.toContain("prometheus.remote_write");
    expect(server).not.toContain("local.file");
  });

  it("produces zero colliding component labels across 00-server.alloy and two apps on the same own server", () => {
    const shop = makePlan({
      name: "my-shop",
      domain: "shop.example.com",
      postgres: true,
      grafanaCloud: GRAFANA_CLOUD,
      monitoring: MONITORING,
    });
    const blog = makePlan({
      name: "my-blog",
      domain: "blog.example.com",
      postgres: true,
      grafanaCloud: { ...GRAFANA_CLOUD, logSampling: 25 },
      monitoring: MONITORING,
    });

    expect(alloyAppKey("my-shop")).toBe("my_shop");
    expect(alloyAppConfigFile("my-shop")).toBe("app-my-shop.alloy");

    const serverCfg = renderSharedAlloyServerConfig();
    const shopCfg = renderAppAlloyConfig(shop, APP_SERVER, {
      grafanaCloud: GRAFANA_CLOUD,
      monitoring: { address: "front" },
    });
    const blogCfg = renderAppAlloyConfig(blog, APP_SERVER, {
      grafanaCloud: { ...GRAFANA_CLOUD, logSampling: 25 },
      monitoring: { address: "10.200.0.2" },
    });

    const all = [
      ...declaredComponents(serverCfg),
      ...declaredComponents(shopCfg),
      ...declaredComponents(blogCfg),
    ];
    expect(new Set(all).size).toBe(all.length);

    // Each app references shared exporters, its own mask.re, its own credentials under apps/<app>/,
    // and filters Caddy strictly to its own hostname.
    expect(shopCfg).toContain('filename       = "/rootfs/srv/apps/my-shop/mask.re"');
    expect(shopCfg).toContain('filename  = "/etc/alloy/apps/my-shop/grafana_cloud_credential"');
    expect(shopCfg).toContain('filename  = "/etc/alloy/apps/my-shop/postgres_monitor_credential"');
    expect(shopCfg).toContain("shop\\\\.example\\\\.com");
    expect(shopCfg).not.toContain("my-blog");

    expect(blogCfg).toContain('filename       = "/rootfs/srv/apps/my-blog/mask.re"');
    expect(blogCfg).toContain('filename  = "/etc/alloy/apps/my-blog/grafana_cloud_credential"');
    expect(blogCfg).toContain('filename  = "/etc/alloy/apps/my-blog/postgres_monitor_credential"');
    expect(blogCfg).toContain("blog\\\\.example\\\\.com");
    expect(blogCfg).toContain("rate = 0.25");
    expect(blogCfg).not.toContain("my-shop");
  });

  it("unions external networks, max memory, and newest image version in renderSharedAlloyCompose", () => {
    const shop = makePlan({
      name: "shop",
      domain: "shop.example.com",
      postgres: true,
      monitoring: MONITORING,
    });
    const blog = makePlan({
      name: "blog",
      domain: "blog.example.com",
      grafanaCloud: { ...GRAFANA_CLOUD, version: "1.22.0", memoryMb: { alloy: 256, proxy: 48 } },
    });

    const shopNeeds = alloyAppNeeds(shop, APP_SERVER, { monitoring: { address: "front" } });
    const blogNeeds = alloyAppNeeds(blog, APP_SERVER, {
      grafanaCloud: { ...GRAFANA_CLOUD, version: "1.22.0", memoryMb: { alloy: 256, proxy: 48 } },
    });

    expect(shopNeeds.networks).toEqual([
      "opscrew-edge",
      "opscrew-monitoring-push",
      "shop_internal",
    ]);
    expect(blogNeeds.networks).toEqual([]);

    const compose = parse(renderSharedAlloyCompose([shopNeeds, blogNeeds])) as {
      services: {
        alloy: {
          image: string;
          hostname: string;
          command: string[];
          volumes: string[];
          mem_limit: string;
          networks: string[];
        };
        proxy: { mem_limit: string };
      };
      networks: Record<string, { external?: boolean }>;
    };

    expect(compose.services.alloy.hostname).toBe("opscrew-alloy");
    expect(compose.services.alloy.image).toContain("v1.22.0");
    expect(compose.services.alloy.mem_limit).toBe("256m");
    expect(compose.services.proxy.mem_limit).toBe("48m");
    expect(compose.services.alloy.command).toContain("/etc/alloy/conf.d");
    expect(compose.services.alloy.volumes).toContain("./conf.d:/etc/alloy/conf.d:ro");
    expect(compose.services.alloy.volumes).toContain("./apps:/etc/alloy/apps:ro");
    expect(compose.services.alloy.networks).toEqual([
      "default",
      "opscrew-edge",
      "opscrew-monitoring-push",
      "shop_internal",
    ]);
    expect(compose.networks).toEqual({
      default: {},
      "opscrew-edge": { external: true },
      "opscrew-monitoring-push": { external: true },
      shop_internal: { external: true },
    });
  });
});
