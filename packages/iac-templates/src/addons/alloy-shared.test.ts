import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type GrafanaCloudSettings,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { renderAlloyCompose } from "./alloy";
import {
  ALLOY_COMPOSE_TEMPLATE_FILE,
  ALLOY_SERVER_CONFIG_FILE,
  ALLOY_SHARED_VERSION,
  alloyAppConfigFile,
  alloyAppKey,
  alloyAppNeeds,
  renderAppAlloyConfig,
  renderSharedAlloyComposeTemplate,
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
    expect(ALLOY_COMPOSE_TEMPLATE_FILE).toBe("compose.yaml.tmpl");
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

  it("prefixes app keys with app_ so digit-leading names are valid Alloy identifiers and prefix-related names never collide", () => {
    expect(alloyAppKey("my-shop")).toBe("app_my_shop");
    expect(alloyAppKey("1shop")).toBe("app_1shop");
    expect(alloyAppKey("a-b")).toBe("app_a_b");
    expect(alloyAppKey("a-b-host")).toBe("app_a_b_host");
    expect(alloyAppConfigFile("1shop")).toBe("app-1shop.alloy");

    const serverCfg = renderSharedAlloyServerConfig();
    const plans = [
      makePlan({
        name: "1shop",
        domain: "1shop.example.com",
        postgres: true,
        grafanaCloud: GRAFANA_CLOUD,
        monitoring: MONITORING,
      }),
      makePlan({
        name: "a-b",
        domain: "ab.example.com",
        postgres: true,
        grafanaCloud: GRAFANA_CLOUD,
        monitoring: MONITORING,
      }),
      makePlan({
        name: "a-b-host",
        domain: "abhost.example.com",
        postgres: true,
        grafanaCloud: GRAFANA_CLOUD,
        monitoring: MONITORING,
      }),
    ];

    const all = [
      ...declaredComponents(serverCfg),
      ...plans.flatMap((p) =>
        declaredComponents(
          renderAppAlloyConfig(p, APP_SERVER, {
            grafanaCloud: GRAFANA_CLOUD,
            monitoring: { address: "front" },
          }),
        ),
      ),
    ];
    expect(new Set(all).size).toBe(all.length);
    for (const decl of all) {
      const label = decl.match(/"([^"]+)"/)?.[1] ?? "";
      expect(label).toMatch(/^[a-zA-Z_][a-zA-Z0-9_]*$/);
    }
  });

  it("keeps service = 'db' labels and isolated credentials/filters when two apps both have a db service", () => {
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

    expect(shopCfg).toContain('filename       = "/rootfs/srv/apps/my-shop/mask.re"');
    expect(shopCfg).toContain('filename  = "/etc/alloy/apps/my-shop/grafana_cloud_credential"');
    expect(shopCfg).toContain('filename  = "/etc/alloy/apps/my-shop/postgres_monitor_credential"');
    expect(shopCfg).toContain('replacement  = "db"');
    expect(shopCfg).toContain("shop\\\\.example\\\\.com");
    expect(shopCfg).not.toContain("my-blog");

    expect(blogCfg).toContain('filename       = "/rootfs/srv/apps/my-blog/mask.re"');
    expect(blogCfg).toContain('filename  = "/etc/alloy/apps/my-blog/grafana_cloud_credential"');
    expect(blogCfg).toContain('filename  = "/etc/alloy/apps/my-blog/postgres_monitor_credential"');
    expect(blogCfg).toContain('replacement  = "db"');
    expect(blogCfg).toContain("blog\\\\.example\\\\.com");
    expect(blogCfg).toContain("rate = 0.25");
    expect(blogCfg).not.toContain("my-shop");
  });

  it("computes per-app needs and renders a hardened Compose template matching single-app hardening", () => {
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

    const tmpl = parse(renderSharedAlloyComposeTemplate()) as {
      services: Record<string, Record<string, unknown>>;
    };
    const single = parse(
      renderAlloyCompose(shop, APP_SERVER, { monitoring: { address: "front" } }),
    ) as {
      services: Record<string, Record<string, unknown>>;
    };

    // Template carries the exact same hardening controls as single-app renderAlloyCompose.
    for (const svc of ["alloy", "proxy"] as const) {
      expect(tmpl.services[svc]?.cap_drop).toEqual(single.services[svc]?.cap_drop);
      expect(tmpl.services[svc]?.security_opt).toEqual(single.services[svc]?.security_opt);
      expect(tmpl.services[svc]?.logging).toEqual(single.services[svc]?.logging);
      expect(tmpl.services[svc]?.read_only).toEqual(single.services[svc]?.read_only);
      expect(tmpl.services[svc]?.tmpfs).toEqual(single.services[svc]?.tmpfs);
      expect(tmpl.services[svc]?.memswap_limit).toBe(tmpl.services[svc]?.mem_limit);
    }
    expect(tmpl.services.alloy?.hostname).toBe("opscrew-alloy");
    expect(tmpl.services.alloy?.command).toContain("/etc/alloy/conf.d");
    expect(tmpl.services.alloy?.volumes).toContain("./conf.d:/etc/alloy/conf.d:ro");
    expect(tmpl.services.alloy?.volumes).toContain("./apps:/etc/alloy/apps:ro");
  });
});
