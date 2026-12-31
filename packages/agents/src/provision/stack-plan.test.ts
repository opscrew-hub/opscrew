import type { PortainerFacts, StackPlan } from "@opscrew/connector-portainer";
import type { PortainerDeployTarget, PortainerWeb } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { portainerPlan } from "../testing";
import { describeStackPlan, requireUsableFacts } from "./stack-plan";

function target(web: PortainerWeb, swarm?: true): PortainerDeployTarget {
  const plan = portainerPlan({ web });
  return { ...plan.target, ...(swarm ? { swarm } : {}) } as PortainerDeployTarget;
}

const facts = (dockerVersion: string) =>
  ({
    findings: [],
    environment: { id: 3, name: "local", arch: "amd64", dockerVersion },
  }) as unknown as PortainerFacts;

describe("requireUsableFacts with web.ipv6", () => {
  it("stops on a Docker older than 27 and on a Swarm", () => {
    const ipv6 = target({ mode: "caddy", ipv6: true });
    const onSwarm = target({ mode: "caddy", ipv6: true }, true);
    expect(() => requireUsableFacts(facts("26.1.4"), ipv6)).toThrow(/target\.web\.ipv6/);
    expect(() => requireUsableFacts(facts("28.0.0"), onSwarm)).toThrow(/target\.web\.ipv6/);
    expect(() => requireUsableFacts(facts("27.0.3"), ipv6)).not.toThrow();
  });

  it("looks at neither without it", () => {
    expect(() => requireUsableFacts(facts("20.10.0"), target({ mode: "caddy" }))).not.toThrow();
  });
});

describe("describeStackPlan", () => {
  const plan = { changes: [], findings: [] } as unknown as StackPlan;
  const show = (t: PortainerDeployTarget) => describeStackPlan(plan, "a".repeat(64), "local", t);

  it("says who may reach the port of a Swarm stack behind the user's own proxy", () => {
    expect(show(target({ mode: "proxy", port: 8080 }, true))).toContain(
      "Only your own reverse proxy may be able to reach port 8080",
    );
    for (const other of [
      target({ mode: "proxy", port: 8080 }),
      target({ mode: "caddy" }, true),
      target({ mode: "tunnel" }, true),
    ]) {
      expect(show(other)).not.toContain("Only your own reverse proxy");
    }
  });
});
