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
});
