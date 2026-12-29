import { portainerSwarmBindMountWarning } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import { portainerPlan, sitePlan, testPlan } from "../testing";
import { requireServerTarget } from "./settings";

function ownSwarmPlan(): DeployPlan {
  const base = testPlan();
  return {
    ...base,
    target: { provider: "own", access: "public", swarm: true },
  } as DeployPlan;
}

describe("addons/settings requireServerTarget (T11313, FR-11318)", () => {
  it("allows cloud servers, own servers, Own Swarm, and Portainer Swarm", () => {
    const cloud = testPlan();
    const own = { ...cloud, target: { provider: "own", access: "public" } } as DeployPlan;
    const ownSwarm = ownSwarmPlan();
    const ptSwarm = swarmPlan();
    for (const plan of [cloud, own, ownSwarm, ptSwarm]) {
      expect(() =>
        requireServerTarget(plan, "beszel", "opscrew addon enable beszel"),
      ).not.toThrow();
      expect(() =>
        requireServerTarget(plan, "grafana-cloud", "opscrew addon enable grafana-cloud"),
      ).not.toThrow();
    }
  });

  it("refuses standalone Portainer (non-Swarm), localhost, and serverless sites", () => {
    expect(() =>
      requireServerTarget(portainerPlan(), "beszel", "opscrew addon enable beszel"),
    ).toThrow(/in your Portainer/);
    expect(() =>
      requireServerTarget(
        { ...testPlan(), target: { provider: "localhost" } } as unknown as DeployPlan,
        "beszel",
        "opscrew addon enable beszel",
      ),
    ).toThrow(/on this computer/);
    expect(() =>
      requireServerTarget(sitePlan(), "grafana-cloud", "opscrew addon enable grafana-cloud"),
    ).toThrow(/without a server of its own/);
  });

  it("warns about AllowBindMountsForRegularUsers / Admin token on Portainer Swarm for bind-mount add-ons", () => {
    const ptSwarm: DeployPlan = {
      ...swarmPlan(),
      observability: {
        beszel: {
          enabled: true,
          version: "0.21.1",
          mode: "hub",
          access: "local",
          memoryMb: { hub: 192, agent: 64, proxy: 32 },
        },
      },
    };
    const warning = portainerSwarmBindMountWarning(ptSwarm);
    expect(warning).toBeDefined();
    expect(warning).toContain("AllowBindMountsForRegularUsers");
    expect(warning).toContain("Admin");
    expect(portainerSwarmBindMountWarning(ownSwarmPlan())).toBeUndefined();
  });
});
