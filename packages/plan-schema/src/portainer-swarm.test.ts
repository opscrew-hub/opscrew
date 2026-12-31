import { describe, expect, it } from "vitest";
import { DeployPlanSchema } from "./plan";

const portainerTarget = {
  provider: "portainer",
  mode: "portainer-stack",
  environmentId: 2,
  arch: "amd64",
  redeploy: "updater",
  web: { mode: "caddy" },
};

function portainerPlan(target: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    createdAt: "2026-10-11T12:00:00.000Z",
    updatedAt: "2026-10-11T12:00:00.000Z",
    app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
    target,
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: {
      provider: "cloudflare",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: true,
    },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
  };
}

describe("target.web.ipv6 on a Portainer target", () => {
  const web = (value: unknown) =>
    DeployPlanSchema.safeParse(portainerPlan({ ...portainerTarget, web: value }));

  it("is absent, or true with Caddy's own ports", () => {
    const parsed = web({ mode: "caddy", ipv6: true });
    expect(parsed.data?.target).toMatchObject({ web: { mode: "caddy", ipv6: true } });
    expect(DeployPlanSchema.parse(portainerPlan(portainerTarget)).target).toEqual(portainerTarget);
    expect(web({ mode: "caddy", ipv6: false }).success).toBe(false);
  });
});

describe("target.swarm on a Portainer target (FR-7513)", () => {
  it("parses a plan without it as a standalone environment", () => {
    const plan = DeployPlanSchema.parse(portainerPlan(portainerTarget));
    expect(plan.target).toEqual(portainerTarget);
    expect("swarm" in plan.target).toBe(false);
  });

  it("parses swarm: true", () => {
    const plan = DeployPlanSchema.parse(portainerPlan({ ...portainerTarget, swarm: true }));
    expect(plan.target).toEqual({ ...portainerTarget, swarm: true });
  });

  it("refuses swarm: false, since absent already means standalone", () => {
    const result = DeployPlanSchema.safeParse(portainerPlan({ ...portainerTarget, swarm: false }));
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((i) => i.path.join(".") === "target.swarm")).toBe(true);
  });

  it("accepts target.edge (caddy, nginx, openlitespeed) on Portainer Swarm and refuses it on Portainer standalone (FR-11319)", () => {
    for (const edge of ["caddy", "nginx", "openlitespeed"] as const) {
      const parsed = DeployPlanSchema.parse(
        portainerPlan({ ...portainerTarget, swarm: true, edge }),
      );
      expect(parsed.target.provider === "portainer" && parsed.target.edge).toBe(edge);

      const standalone = DeployPlanSchema.safeParse(portainerPlan({ ...portainerTarget, edge }));
      expect(standalone.success, `standalone should refuse edge=${edge}`).toBe(false);
      expect(standalone.error?.issues.some((i) => i.path.join(".") === "target.edge")).toBe(true);
    }

    // caddyMemoryMb still works when target.edge is absent on Portainer Swarm, and is refused for nginx.
    expect(
      DeployPlanSchema.safeParse(
        portainerPlan({ ...portainerTarget, swarm: true, caddyMemoryMb: 256 }),
      ).success,
    ).toBe(true);
    const nginxWithCaddyMem = DeployPlanSchema.safeParse(
      portainerPlan({ ...portainerTarget, swarm: true, edge: "nginx", caddyMemoryMb: 256 }),
    );
    expect(nginxWithCaddyMem.success).toBe(false);
    expect(
      nginxWithCaddyMem.error?.issues.some((i) => i.path.join(".") === "target.caddyMemoryMb"),
    ).toBe(true);
  });
});

describe("the add-ons on a Portainer target (FR-11318)", () => {
  const swarm = { ...portainerTarget, swarm: true };
  const versions = { prometheus: "3.15.1", loki: "3.7.9", grafana: "13.3.0", alloy: "1.21.3" };
  const push = (host: string) => ({ url: `https://${host}.example.net/push`, user: "1" });
  const addons: [string, Record<string, unknown>][] = [
    ["observability.beszel", { observability: { beszel: { enabled: true, version: "0.21.1" } } }],
    [
      "observability.grafanaCloud",
      {
        observability: {
          grafanaCloud: {
            enabled: true,
            version: versions.alloy,
            metrics: push("metrics"),
            logs: push("logs"),
          },
        },
      },
    ],
    [
      "observability.monitoring",
      {
        observability: {
          monitoring: {
            enabled: true,
            where: { kind: "app" },
            versions,
            retention: { metricsDays: 15, logsDays: 7, metricsMaxGb: 5 },
          },
        },
      },
    ],
    [
      "gitea",
      {
        gitea: {
          enabled: true,
          version: "28.4.0",
          hostname: "git.example.com",
          adminEmail: "admin@example.com",
        },
      },
    ],
    [
      "headscale",
      {
        headscale: {
          enabled: true,
          version: "0.29.8",
          hostname: "mesh.example.com",
          baseDomain: "mesh.internal",
          adminUsers: ["admin@"],
        },
      },
    ],
  ];
  const parse = (target: Record<string, unknown>, fields: Record<string, unknown>) => {
    const plan = portainerPlan(target);
    return DeployPlanSchema.safeParse({
      ...plan,
      dns: { ...plan.dns, proxied: false },
      ...fields,
    });
  };
  const paths = (result: ReturnType<typeof parse>) =>
    result.error?.issues.map((issue) => issue.path.join("."));

  it.each(addons)("accepts %s on a Swarm, and refuses it without one", (path, fields) => {
    expect(paths(parse(swarm, fields))).toBeUndefined();
    const alone = parse(portainerTarget, fields);
    expect(paths(alone)).toEqual([`${path}.enabled`]);
    expect(alone.error?.issues[0]?.message).toContain("or a Swarm in your Portainer");
  });

  it("refuses the Portainer add-on on every Portainer target", () => {
    const fields = { portainer: { enabled: true, version: "2.45.2" } };
    for (const target of [swarm, portainerTarget]) {
      expect(paths(parse(target, fields))).toContain("portainer");
    }
  });

  it("takes Headscale beside an app behind Cloudflare, which doesn't carry Headscale", () => {
    const [, fields] = addons[4] ?? [];
    const plan = portainerPlan({ ...swarm, web: { mode: "tunnel" } });
    const result = DeployPlanSchema.safeParse({
      ...plan,
      dns: {
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
      },
      ...fields,
    });
    expect(result.error?.issues).toBeUndefined();
  });
});
