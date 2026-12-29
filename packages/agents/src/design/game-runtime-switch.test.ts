import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { portainerPlan } from "../testing";
import { checkDockerToNativeSwitch } from "./game-runtime-switch";
import { swarmPublicPortNotes } from "./run";

function swarmGamePlan(provider: "own" | "portainer") {
  const base = portainerPlan();
  const { port: _port, healthPath: _hp, ...restApp } = base.app;
  const target =
    provider === "own"
      ? {
          provider: "own" as const,
          mode: "vps-compose" as const,
          arch: "amd64" as const,
          access: "public" as const,
          swarm: true as const,
        }
      : {
          provider: "portainer" as const,
          mode: "portainer-stack" as const,
          environmentId: 2,
          arch: "amd64" as const,
          redeploy: "updater" as const,
          web: { mode: "proxy" as const, port: 8080 },
          swarm: true as const,
        };
  return DeployPlanSchema.parse({
    ...base,
    target,
    app: {
      ...restApp,
      healthCheck: { kind: "process" },
      publicPorts: [{ port: 25565, protocol: "tcp", purpose: "Game" }],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: { provider: "none", proxied: false },
    gameServer: { runtime: "docker" },
    deployment: { ...base.deployment, lastApplyAt: "2026-12-28T00:00:00.000Z" },
  });
}

describe("checkDockerToNativeSwitch on Docker Swarm (FR-11323)", () => {
  it("refuses switching a deployed containerized game on Own Swarm or Portainer Swarm to linuxgsm with plain-English next steps", () => {
    for (const [provider, expectedTarget] of [
      ["own", "a Docker Swarm server"],
      ["portainer", "a Portainer Docker Swarm"],
    ] as const) {
      const previous = swarmGamePlan(provider);
      expect(() =>
        checkDockerToNativeSwitch({
          previous,
          fresh: previous,
          gameServer: {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "mcserver" },
          },
        }),
      ).toThrow(new RegExp(`${expectedTarget}.*cannot switch to bare-metal LinuxGSM`));
    }
  });
});

describe("swarmPublicPortNotes (FR-11321, FR-11323)", () => {
  it("explains dataNodeId DNS targeting for mode: host and containerized game servers", () => {
    const game = swarmGamePlan("own");
    const notes = swarmPublicPortNotes(game);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("dataNodeId");
    expect(notes[0]).toContain("real client source IPs");
    expect(notes[0]).toContain("multi-node Swarm");
  });

  it("explains routing-mesh SNAT trade-off for mode: ingress ports", () => {
    const base = portainerPlan();
    const ingressPlan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      app: {
        ...base.app,
        publicPorts: [{ port: 9000, protocol: "tcp", publishMode: "ingress" }],
      },
    });
    const notes = swarmPublicPortNotes(ingressPlan);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("SNAT");
    expect(notes[0]).toContain('publishMode: "host"');
  });

  it("returns no notes on non-Swarm targets", () => {
    const base = portainerPlan();
    expect(swarmPublicPortNotes(base)).toEqual([]);
  });
});
