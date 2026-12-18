import { APP_SERVER, type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { designMove } from "./moves";

/** `plan` deployed, with each service running where `placement` says. */
function deployed(plan: DeployPlan, placement: Record<string, string>): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deployment: {
      lastApplyAt: "2026-12-17T08:00:00.000Z",
      firstDeployAt: "2026-12-17T09:00:00.000Z",
      placement,
    },
  });
}

/** `plan` on its game host alone: no extra servers or network, every service beside the game. */
function oneHost<P extends Pick<DeployPlan, "services" | "servers" | "network">>(plan: P): P {
  const { servers: _servers, network: _network, ...rest } = plan;
  return {
    ...rest,
    services: plan.services.map(({ server: _server, ...service }) => service),
  } as P;
}

describe("designMove of a native LinuxGSM game (093, D7)", () => {
  it("refuses a deployed service's change of server, with the hint to keep it as it was", () => {
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    // db runs on the game host; plan.yaml now places it on data.
    const previous = deployed(oneHost(plan), { db: APP_SERVER });
    expect(() => designMove(plan, previous, undefined)).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message:
          "db (PostgreSQL) runs on the app's server, and OpsCrew can't move a LinuxGSM game's service to server data yet: the game keeps running during a move and would go on using the old copy. plan.yaml was not changed.",
        hint: "Keep services[].server of db as it was (the app's server). A service the game has not deployed yet may go on any server.",
      }),
    );
  });

  it("refuses a move back to the game host too", () => {
    const { plan } = nativeServersPlan({ host: "own", game: "mcserver" });
    const previous = deployed(plan, { mysql: "data" });
    const next = oneHost(plan);
    expect(() => designMove(next, previous, undefined)).toThrow(
      /mysql \(MariaDB\) runs on server data, and OpsCrew can't move a LinuxGSM game's service to the app's server yet/,
    );
  });

  it("places a service that never ran on any server", () => {
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    // The game was deployed before db existed: nothing of db runs anywhere.
    const previous = deployed({ ...oneHost(plan), services: [] }, {});
    expect(designMove(plan, previous, undefined)).toEqual({ warnings: [] });
    // Nor before the first deployment.
    expect(designMove(plan, undefined, undefined)).toEqual({ warnings: [] });
  });

  it("keeps a service where it runs", () => {
    const { plan } = nativeServersPlan({ host: "own", game: "armarserver" });
    expect(designMove(plan, deployed(plan, { db: "data" }), undefined)).toEqual({ warnings: [] });
  });

  it("still plans a Docker app's move", () => {
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const { gameServer: _native, ...docker } = plan;
    const previous = deployed(oneHost(docker), { db: APP_SERVER });
    expect(designMove(docker, previous, undefined).move).toEqual({
      service: "db",
      from: APP_SERVER,
      to: "data",
      step: "started",
      copy: "dump",
    });
  });
});
