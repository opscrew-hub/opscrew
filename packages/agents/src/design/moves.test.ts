import { readdir, readFile } from "node:fs/promises";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { createTestPhaseDeps, makeRequirements } from "../testing";
import { designMove } from "./moves";
import { designPlacement } from "./placement";
import { readPlanWithEdits } from "./placement-edits";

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

describe("design of a native LinuxGSM game whose live service the plan places elsewhere (093, D7)", () => {
  it.each([
    ["own", "mcserver", "mysql (MariaDB)"],
    ["hetzner", "armarserver", "db (PostgreSQL)"],
  ] as const)(
    "%s, %s: stops before it reads, connects to or prices any server, and writes nothing",
    async (host, game, service) => {
      const { plan } = nativeServersPlan({ host, game });
      const name = plan.services[0]?.name ?? "";
      // Deployed with the service on the game host; plan.yaml now places it on data.
      const edited = deployed(plan, { [name]: APP_SERVER });
      const deps = await createTestPhaseDeps();
      await writeArtifact("plan", deps.paths.files.plan, edited);
      const before = await readFile(deps.paths.files.plan, "utf8");
      const files = (await readdir(deps.paths.root, { recursive: true })).sort();
      const read = await readPlanWithEdits(deps.paths.files.plan);
      if (read === undefined) throw new Error("no plan");
      const calls: string[] = [];
      const record = (what: string) => () => {
        calls.push(what);
        throw new Error(`${what} was called`);
      };

      const error = await designPlacement(
        deps,
        {
          plan: read.plan,
          edits: read.edits,
          previous: read.plan,
          requirements: makeRequirements(),
          chosen: {} as DesignOption,
          edgeMb: 128,
          catalogFor: async () => record("catalog")(),
        },
        {
          askServerLogin: async () => record("login")(),
          extraServers: {
            remote: record("remote"),
            host: {
              inspect: async () => record("inspect")(),
              apply: async () => record("apply")(),
            },
          },
        },
      ).catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: `${service} runs on the app's server, and OpsCrew can't move a LinuxGSM game's service to server data yet: the game keeps running during a move and would go on using the old copy. plan.yaml was not changed.`,
      });
      expect(calls).toEqual([]);
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(before);
      expect((await readdir(deps.paths.root, { recursive: true })).sort()).toEqual(files);
    },
  );
});
