import { readFileSync } from "node:fs";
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
  renderSharedAlloyComposeTemplate,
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

  it("reads each owner's own destinations when monitoring turns off on a shared Alloy", () => {
    const facts: Pick<HostFacts, "alloy" | "record"> = {
      record: {
        schemaVersion: 1,
        apps: ["blog", "shop"],
        opscrewVersion: "0.2.15",
        changes: [],
        addons: { alloy: ["blog", "shop"] },
      },
      alloy: {
        shared: true,
        sharedVersion: 1,
        destinations: ["grafanaCloud", "monitoring"],
        files: {},
        apps: {
          blog: { destinations: ["grafanaCloud"], files: {} },
          shop: { destinations: ["monitoring"], files: {} },
        },
      },
    };
    // The union holds "monitoring", but blog's own part sends only to Grafana Cloud.
    const blogOff = ownPlan("blog", "blog.example.com", false);
    const shopOff = ownPlan("shop", "shop.example.com", false);
    expect(shouldRemoveMonitoringAlloy(blogOff, { own: true, facts })).toBe(false);
    expect(shouldRemoveMonitoringAlloy(shopOff, { own: true, facts })).toBe(true);
  });

  it("keeps the ssh-host test's Compose template fixture equal to the rendered template", () => {
    const fixture = readFileSync(
      new URL(
        "../../../connectors/ssh-host/src/__fixtures__/alloy-compose.yaml.tmpl",
        import.meta.url,
      ),
      "utf8",
    );
    expect(fixture).toBe(renderSharedAlloyComposeTemplate());
  });

  it("assembles compose.yaml.tmpl as the server does into YAML hardened like single-app renderAlloyCompose", () => {
    const shop = ownPlan("shop", "shop.example.com");
    const shared = monitoringAlloy(shop, APP_SERVER, true);
    const meta = shared.shared as NonNullable<typeof shared.shared>;
    const networks = [...new Set(meta.networks ?? [])].sort();
    const assembled = parseYaml(
      assembleLikeServer(shared.files[ALLOY_COMPOSE_TEMPLATE_FILE] ?? "", {
        proxyImage: meta.proxyImage,
        proxyMem: `${meta.proxyMb}m`,
        alloyImage: meta.image,
        alloyMem: `${meta.alloyMb}m`,
        goMem: `${Math.floor((meta.alloyMb * 80) / 100)}MiB`,
        networks,
      }),
    ) as ComposeDoc;
    const single = parseYaml(
      renderAlloyCompose(shop, APP_SERVER, {
        grafanaCloud: GRAFANA_CLOUD,
        monitoring: { address: "front" },
      }),
    ) as ComposeDoc;
    for (const svc of ["alloy", "proxy"] as const) {
      const got = assembled.services[svc];
      const want = single.services[svc];
      expect(got?.cap_drop).toEqual(want?.cap_drop);
      expect(got?.security_opt).toEqual(want?.security_opt);
      expect(got?.logging).toEqual(want?.logging);
      expect(got?.read_only).toEqual(want?.read_only);
      expect(got?.tmpfs).toEqual(want?.tmpfs);
      expect(got?.mem_limit).toBe(want?.mem_limit);
      expect(got?.memswap_limit).toBe(got?.mem_limit);
    }
    expect(assembled.services.alloy?.environment).toEqual(single.services.alloy?.environment);
    expect(assembled.services.alloy?.networks).toEqual(["default", ...networks]);
    expect([...((single.services.alloy?.networks as string[]) ?? [])].sort()).toEqual(
      ["default", ...networks].sort(),
    );
    expect(assembled.networks).toEqual(single.networks);
  });
});

interface ComposeDoc {
  services: Record<string, Record<string, unknown>>;
  networks?: Record<string, unknown>;
}

/**
 * The server's `assemble_compose` (ssh-host `alloy-shared.ts`) in TypeScript: fills the scalar
 * `@@...@@` placeholders, quotes included, and expands each `networks:` line followed by a
 * network placeholder into the sorted list (or drops both lines when there is none).
 */
function assembleLikeServer(
  tmpl: string,
  v: {
    proxyImage: string;
    proxyMem: string;
    alloyImage: string;
    alloyMem: string;
    goMem: string;
    networks: string[];
  },
): string {
  const scalars = (line: string) =>
    line
      .replace(/"?@@PROXY_IMAGE@@"?/g, v.proxyImage)
      .replace(/"?@@PROXY_MEM@@"?/g, v.proxyMem)
      .replace(/"?@@ALLOY_IMAGE@@"?/g, v.alloyImage)
      .replace(/"?@@ALLOY_MEM@@"?/g, v.alloyMem)
      .replace(/"?@@ALLOY_GOMEMLIMIT@@"?/g, v.goMem);
  const lines = tmpl.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const next = lines[i + 1] ?? "";
    if (line === "    networks:" && next.includes("@@ALLOY_SERVICE_NETWORKS@@")) {
      if (v.networks.length > 0) {
        out.push(line, "      - default", ...v.networks.map((n) => `      - ${n}`));
      }
      i++;
    } else if (line === "networks:" && next.includes("@@ALLOY_TOP_NETWORKS@@")) {
      if (v.networks.length > 0) {
        out.push(
          line,
          "  default: {}",
          ...v.networks.flatMap((n) => [`  ${n}:`, "    external: true"]),
        );
      }
      i++;
    } else {
      out.push(scalars(line));
    }
  }
  return out.join("\n");
}
