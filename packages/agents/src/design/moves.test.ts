import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  DeployPlanSchema,
  type DesignOption,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { createProject, createTestPhaseDeps, euCatalog, makeRequirements } from "../testing";
import { designMove, withRanPlacement } from "./moves";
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

/** A native game deployed before 093: its plan records no placement (`deployment.placement`). */
function unrecorded(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deployment: {
      lastApplyAt: "2026-12-01T08:00:00.000Z",
      firstDeployAt: "2026-12-01T09:00:00.000Z",
    },
  });
}

/** A git project for `plan`, with real git: what `withRanPlacement` reads is the commit's. */
async function gitProject(plan: DeployPlan) {
  const project = await createProject(plan);
  const deps = await createTestPhaseDeps({ root: project.root, runner: new NodeCommandRunner() });
  return { ...project, deps };
}

type GitProject = Awaited<ReturnType<typeof gitProject>>;

/**
 * The game host's Compose file with `services` on the game host, as provision renders it:
 * committed, as the last provision left it, or only written (`commit: false`), as a `--plan-only`
 * or failed run leaves it.
 */
async function rendered(
  p: GitProject,
  services: readonly string[] | string,
  commit = true,
): Promise<void> {
  const dir = join(p.root, "opscrew", "runtime");
  await mkdir(dir, { recursive: true });
  const body =
    typeof services === "string"
      ? services
      : services.length === 0
        ? "services: {}\n"
        : `services:\n${services.map((name) => `  ${name}:\n    image: postgres:17\n`).join("")}`;
  await writeFile(
    join(dir, "compose.yaml"),
    `# Generated by OpsCrew from opscrew/plan.yaml; \`opscrew provision\` regenerates it.\n${body}`,
  );
  if (!commit) return;
  await p.git(p.root, "add", "opscrew/runtime/compose.yaml");
  await p.git(p.root, "commit", "-m", "chore(opscrew): deployment files");
}

describe.skipIf(!findExecutable("git"))(
  "where a native game deployed before 093 runs its services (093, D7)",
  () => {
    it("counts only the services in the committed Compose file of the game host", async () => {
      const plan = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const p = await gitProject(plan);
      await rendered(p, []);
      expect((await withRanPlacement(p.deps, plan))?.deployment.placement).toEqual({});
      await rendered(p, ["db"]);
      expect((await withRanPlacement(p.deps, plan))?.deployment.placement).toEqual({
        db: APP_SERVER,
      });
    });

    it("reads the Compose file from a project in a folder of the repository (review of T9305)", async () => {
      const plan = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const p = await gitProject(plan);
      const dir = join(p.root, "game", "opscrew", "runtime");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "compose.yaml"), "services:\n  db:\n    image: postgres:17\n");
      await p.git(p.root, "add", "game/opscrew/runtime/compose.yaml");
      await p.git(p.root, "commit", "-m", "chore(opscrew): deployment files");
      const deps = await createTestPhaseDeps({
        root: join(p.root, "game"),
        runner: new NodeCommandRunner(),
      });
      expect((await withRanPlacement(deps, plan))?.deployment.placement).toEqual({
        db: APP_SERVER,
      });
    });

    it("never counts a service a --plan-only or failed run only wrote into the working tree", async () => {
      const plan = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const p = await gitProject(plan);
      await rendered(p, []);
      await rendered(p, ["db"], false);
      expect((await withRanPlacement(p.deps, plan))?.deployment.placement).toEqual({});
    });

    it("fails closed without a committed, readable services map, and leaves recorded, undeployed and Docker plans", async () => {
      const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      const old = unrecorded(plan);
      const p = await gitProject(old);
      // Not committed yet.
      expect(await withRanPlacement(p.deps, old)).toBe(old);
      for (const unreadable of ["services: [\n", "name: shop\n", "services:\n", "services: []\n"]) {
        await rendered(p, unreadable);
        expect(await withRanPlacement(p.deps, old)).toBe(old);
      }
      await rendered(p, []);
      const recorded = deployed(plan, { db: APP_SERVER });
      expect(await withRanPlacement(p.deps, recorded)).toBe(recorded);
      expect(await withRanPlacement(p.deps, plan)).toBe(plan);
      const { gameServer: _native, ...docker } = old;
      expect(await withRanPlacement(p.deps, docker)).toBe(docker);
      expect(await withRanPlacement(p.deps, undefined)).toBeUndefined();
      // Outside a git checkout.
      const outside = await createTestPhaseDeps({ runner: new NodeCommandRunner() });
      expect(await withRanPlacement(outside, old)).toBe(old);
    });

    /** Design's placement over `plan` written as plan.yaml, the game host's Compose file as given. */
    async function designOver(plan: DeployPlan, compose: readonly string[] | undefined) {
      const p = await gitProject(plan);
      const { deps } = p;
      if (compose !== undefined) await rendered(p, compose);
      const read = await readPlanWithEdits(deps.paths.files.plan);
      if (read === undefined) throw new Error("no plan");
      return designPlacement(deps, {
        plan: read.plan,
        edits: read.edits,
        previous: read.plan,
        requirements: makeRequirements(),
        chosen: {
          target: {
            provider: "hetzner",
            location: "nbg1",
            serverType: "cx23",
            vcpus: 2,
            memoryGb: 4,
            diskGb: 40,
            cpuType: "shared",
            architecture: "x86",
          },
          backups: true,
          cost: plan.cost,
        } as DesignOption,
        edgeMb: 128,
        catalogFor: async () => euCatalog(),
      });
    }

    it("places a service that never ran on data, though no placement is recorded", async () => {
      const plan = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const designed = await designOver(plan, []);
      expect(designed.plan.move).toBeUndefined();
      expect(designed.plan.services.find((s) => s.name === "db")?.server).toBe("data");
    });

    it("still refuses moving a service that ran on the game host, recorded or not", async () => {
      const plan = unrecorded(nativeServersPlan({ host: "hetzner", game: "armarserver" }).plan);
      const message =
        "db (PostgreSQL) runs on the app's server, and OpsCrew can't move a LinuxGSM game's service to server data yet: the game keeps running during a move and would go on using the old copy. plan.yaml was not changed.";
      await expect(designOver(plan, ["db"])).rejects.toMatchObject({ message });
      // Unsure without the Compose file: every service counts as running on the game host.
      await expect(designOver(plan, undefined)).rejects.toMatchObject({ message });
    });
  },
);
