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
