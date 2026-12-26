// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
// An app that brings its own database (#617): the owner of a companion's new folder (T7011), shared
// memory and the order companions start in (T7013, T7010), on every target.
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { onThisComputer } from "../edge/__fixtures__/localhost";
import { renderPortainerStack } from "../portainer-target";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderSwarmStack } from "../swarm";
import { renderWorkflowFiles } from "../workflow";
import { withOwnDatabase } from "../workflow/__fixtures__/own-database";
import { withBuild } from "../workflow/__fixtures__/plans";
import {
  COMPANION_FOLDERS_SERVICE,
  companionFolderLines,
  companionFolders,
  isDatabaseCompanion,
} from "./companion-folders";
import { companionsInOrder } from "./companions";
import { renderCompose } from "./index";

const NODE = { language: "node", version: "22" } as const;
const BASE = withBuild(testPlan(), "railpack", NODE);
const SERVER = withOwnDatabase(BASE);
const image = (repository: string) => ({
  repository,
  tag: "1",
  digest: `sha256:${"c".repeat(64)}`,
});

describe("isDatabaseCompanion", () => {
  it.each([
    "postgres",
    "docker.io/library/postgres",
    "pgvector/pgvector",
    "bitnami/postgresql",
    "timescale/timescaledb-ha",
    "library/mariadb",
    "mongo",
    "mcr.microsoft.com/mssql/server",
  ])("knows %s", (repository) => {
    expect(isDatabaseCompanion({ image: image(repository) })).toBe(true);
  });

  it.each(["example/postgres-exporter", "dpage/pgadmin4", "example/server", "nginx"])(
    "does not take %s for one",
    (repository) => {
      expect(isDatabaseCompanion({ image: image(repository) })).toBe(false);
    },
  );
});

describe("companionFolders", () => {
  it("gives each read-write folder the user of a database first, then of the first companion", () => {
    expect(companionFolders(SERVER)).toEqual([
      { key: "vol_pgdata", user: "999:999", database: true },
      { key: "vol_scratch", user: "999:999", database: true },
    ]);
    const mount = [{ volume: "pgdata", target: "/data" }];
    const plan = withOwnDatabase(SERVER, {
      companions: [
        { name: "first", image: image("example/a"), memoryMb: 64, user: "1000", volumes: mount },
        { name: "second", image: image("example/b"), memoryMb: 64, user: "2000", volumes: mount },
      ],
    });
    expect(companionFolders(plan)).toEqual([{ key: "vol_pgdata", user: "1000", database: false }]);
    const db = { name: "db2", image: image("mysql"), memoryMb: 64, user: "999", volumes: mount };
    expect(
      companionFolders(withOwnDatabase(SERVER, { companions: [...(plan.companions ?? []), db] })),
    ).toEqual([{ key: "vol_pgdata", user: "999", database: true }]);
  });

  it("gives none for a companion without a user, or one that only reads", () => {
    const plan = withOwnDatabase(SERVER, {
      companions: [
        {
          name: "root",
          image: image("postgres"),
          memoryMb: 64,
          volumes: [{ volume: "pgdata", target: "/data" }],
        },
        {
          name: "reader",
          image: image("example/a"),
          memoryMb: 64,
          user: "1000",
          volumes: [{ volume: "pgdata", target: "/data", readOnly: true }],
        },
      ],
    });
    expect(companionFolders(plan)).toEqual([]);
    expect(companionFolderLines(plan)).toEqual([]);
  });
});

describe("the owner of a new folder", () => {
  it("is set after Compose made the volumes and before a deploy starts the companions", () => {
    for (const plan of [SERVER, withOwnDatabase(onThisComputer(BASE))]) {
      const lines = companionFolderLines(plan);
      const own = lines.find((line) => line.includes("docker compose up --no-start")) ?? "";
      expect(own).toContain("docker compose up --no-start --no-deps indexer pg idle || ");
      expect(own).toContain('-v "$_folders_of"_vol_pgdata:/f0');
      expect(own).toContain("--network none");
      // One name is enough, and an error of find's counts as content (#621).
      expect(own).toContain('find "$1" -mindepth 1 -maxdepth 1 2>&1 | head -n 1');
      expect(own).not.toContain("ls -A");
    }
    const deploy = renderWorkflowFiles(SERVER, testContext())
      .map((file) => file.content)
      .join("\n");
    const at = deploy.indexOf("docker compose up --no-start --no-deps indexer pg idle");
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(deploy.indexOf("docker compose up -d --wait indexer pg idle"));
  });

  it("is a one-off service in Portainer, which the companions with a folder wait for", () => {
    const plan = withOwnDatabase(withBuild(portainerTestPlan(), "railpack", NODE), {
      volumes: [
        { name: "pgdata", dir: "pgdata" },
        { name: "scratch", dir: "scratch", snapshot: "none" },
      ],
    });
    const { services } = parse(renderPortainerStack(plan, testContext()).content);
    expect(services[COMPANION_FOLDERS_SERVICE]).toMatchObject({
      restart: "no",
      user: "0:0",
      volumes: ["vol_pgdata:/f0", "vol_scratch:/f1"],
    });
    expect(services.pg.depends_on).toMatchObject({
      [COMPANION_FOLDERS_SERVICE]: { condition: "service_completed_successfully" },
    });
    expect(services.idle.depends_on).toBeUndefined();
    expect(services.pg.shm_size).toBe("128m");
  });

  it("is a service of its own on a Swarm, whose shared memory is a tmpfs", () => {
    const base = withBuild(
      portainerTestPlan({ postgres: false, web: { mode: "caddy" } }),
      "railpack",
      NODE,
    );
    const plan = withOwnDatabase(base, {
      deploy: { snapshots: false },
      volumes: [
        { name: "pgdata", dir: "pgdata" },
        { name: "scratch", dir: "scratch" },
      ],
    });
    const { stack } = renderSwarmStack(plan, testContext(), {
      configs: "file",
      dataNodeId: "x7g2m9k4p1q8r5t3v6w0y2z4a",
    });
    const { services } = parse(stack.content);
    expect(services[COMPANION_FOLDERS_SERVICE].deploy.placement).toEqual(
      services.pg.deploy.placement,
    );
    // It goes on looking after its first ten minutes: an image may take longer to download (#621).
    expect(services[COMPANION_FOLDERS_SERVICE].entrypoint.at(-1)).toContain(
      "else sleep 60; fi; done",
    );
    expect(services.pg.shm_size).toBeUndefined();
    expect(services.pg.volumes).toContainEqual({
      type: "tmpfs",
      target: "/dev/shm",
      tmpfs: { size: 128 * 1024 * 1024 },
    });
  });
});

describe("companions", () => {
  it("get their shared memory in Compose, and none without the field", () => {
    const { services } = parse(renderCompose(SERVER).content);
    expect(services.pg.shm_size).toBe("128m");
    expect(services.idle).not.toHaveProperty("shm_size");
  });

  it("start after those they need, else in the plan's order", () => {
    expect(companionsInOrder(SERVER).map((each) => each.name)).toEqual(["pg", "indexer", "idle"]);
    const chain = DeployPlanSchema.parse({
      ...SERVER,
      companions: [
        { name: "c", image: image("example/c"), memoryMb: 64, dependsOn: ["b"] },
        { name: "b", image: image("example/b"), memoryMb: 64, dependsOn: ["a"] },
        { name: "a", image: image("example/a"), memoryMb: 64 },
      ],
    });
    expect(companionsInOrder(chain).map((each) => each.name)).toEqual(["a", "b", "c"]);
  });
});
