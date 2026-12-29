import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { swarmPlan } from "../portainer/__fixtures__/swarm";
import { portainerPlan, sitePlan, testPlan } from "../testing";
import { requireMonitoringTarget } from "./settings";

describe("monitoring/settings requireMonitoringTarget (T11313, FR-11318)", () => {
  it("allows cloud servers, own servers, Own Swarm, and Portainer Swarm", () => {
    const cloud = testPlan();
    const own = { ...cloud, target: { provider: "own", access: "public" } } as DeployPlan;
    const ownSwarm = {
      ...cloud,
      target: { provider: "own", access: "public", swarm: true },
    } as DeployPlan;
    const ptSwarm = swarmPlan();
    for (const plan of [cloud, own, ownSwarm, ptSwarm]) {
      expect(() => requireMonitoringTarget(plan, "opscrew addon enable monitoring")).not.toThrow();
    }
  });

  it("refuses standalone Portainer (non-Swarm), localhost, and serverless sites", () => {
    expect(() =>
      requireMonitoringTarget(portainerPlan(), "opscrew addon enable monitoring"),
    ).toThrow(/in your Portainer/);
    expect(() =>
      requireMonitoringTarget(
        { ...testPlan(), target: { provider: "localhost" } } as unknown as DeployPlan,
        "opscrew addon enable monitoring",
      ),
    ).toThrow(/on this computer/);
    expect(() => requireMonitoringTarget(sitePlan(), "opscrew addon enable monitoring")).toThrow(
      /without a server of its own/,
    );
  });
});
