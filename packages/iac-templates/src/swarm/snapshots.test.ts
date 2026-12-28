import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { withServices } from "../catalog/__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import {
  portainerSwarmScheduleRefusal,
  renderOwnSwarmSnapshotUnits,
  renderPortainerSwarmScheduleStack,
  renderSwarmDrillStack,
  renderSwarmStack,
  requireSwarmStackSupport,
  swarmOnlineExecDumpCommand,
} from "./index";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";

function portainerSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" } });
  return DeployPlanSchema.parse({
    ...base,
    target: { ...base.target, swarm: true },
    ...overrides,
  });
}

function ownSwarmPostgres(overrides: Record<string, unknown> = {}) {
  const base = portainerTestPlan({ postgres: true, web: { mode: "caddy" }, proxied: false });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    ...overrides,
  });
}

describe("Swarm snapshots, schedules, and drills templates (T11309, FR-11309..11311)", () => {
  it("enables snapshots in renderSwarmStack without setting attachable: true on internal", () => {
    const plan = portainerSwarmPostgres({
      deploy: { strategy: "rolling", snapshots: true },
      snapshots: { schedule: { every: "daily", keep: 4 } },
    });
    expect(() => requireSwarmStackSupport(plan, {})).not.toThrow();
    const rendered = renderSwarmStack(plan, testContext(), {
      configs: "external",
      dataNodeId: NODE,
    });
    const doc = parse(rendered.stack.content) as {
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, unknown>;
    };
    expect(doc.networks.internal).toEqual({ driver: "overlay", internal: true });
    expect(doc.networks.internal).not.toHaveProperty("attachable");
    expect(doc.volumes).toHaveProperty("snapshots");
  });

  it("renders Portainer Swarm static schedule & drill stack with NO Docker socket, NO PORTAINER_API_KEY, and external internal network", () => {
    const plan = portainerSwarmPostgres({
      snapshots: {
        schedule: { every: "daily", keep: 7 },
        drills: { schedule: "weekly" },
      },
    });
    const rendered = renderPortainerSwarmScheduleStack(plan, { dataNodeId: NODE });
    expect(rendered.stackName).toBe("opscrew-shop-snapshots");
    expect(rendered.parts).toEqual(["db"]);
    expect(rendered.drillParts).toEqual(["db"]);
    expect(rendered.compose).not.toContain("docker.sock");
    expect(rendered.compose).not.toContain("PORTAINER_API_KEY");
    expect(rendered.compose).not.toMatch(/^\s*ports\s*:/m);

    const doc = parse(rendered.compose) as {
      services: Record<string, Record<string, unknown>>;
      networks: Record<string, Record<string, unknown>>;
      volumes: Record<string, Record<string, unknown>>;
    };
    expect(doc.networks.app_internal).toEqual({ name: "opscrew-shop_internal", external: true });
    expect(doc.networks.drill_isolated).toEqual({ driver: "overlay", internal: true });
    expect(doc.volumes.snapshots).toEqual({ name: "opscrew-shop_snapshots", external: true });
    expect(doc.services["snapshot-db"]?.deploy).toMatchObject({
      replicas: 1,
      placement: { constraints: [`node.id == ${NODE}`] },
    });
    // Drill service stays completely isolated from app_internal and mounts snapshots read-only.
    expect(doc.services["drill-db"]?.networks).toEqual(["drill_isolated"]);
    expect(doc.services["drill-db"]?.volumes).toContain("snapshots:/snapshots:ro");
  });

  it("refuses scheduled snapshots on Portainer Swarm when SQLite, files, snapshotStop, or stopped volumes require stopping a service", () => {
    const withSqlite = portainerSwarmPostgres({
      deploy: { strategy: "recreate", snapshots: true },
      storage: { sqlite: { dir: "data" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withSqlite)?.problem).toContain("SQLite");
    expect(() => renderPortainerSwarmScheduleStack(withSqlite, { dataNodeId: NODE })).toThrow(
      /Docker socket/,
    );
    expect(() => requireSwarmStackSupport(withSqlite, {})).toThrow(
      expect.objectContaining({
        message: expect.stringContaining("Docker socket"),
        hint: expect.stringContaining("opscrew snapshot"),
      }),
    );

    const withFiles = portainerSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withFiles)?.problem).toContain("storage.files");

    const withStoppedVol = portainerSwarmPostgres({
      storage: { volumes: [{ name: "media", dir: "media", snapshot: "stopped" }] },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withStoppedVol)?.problem).toContain("media");

    const basePortainer = portainerSwarmPostgres();
    const withSnapshotStop = DeployPlanSchema.parse({
      ...basePortainer,
      services: [
        ...basePortainer.services,
        {
          name: "mq",
          kind: "rabbitmq",
          version: "4",
          memoryMb: 256,
          enabled: true,
          reason: "Queue",
          licence: "MPL-2.0",
          options: {},
        },
      ],
      deploy: { ...basePortainer.deploy, snapshotStop: ["mq"] },
      snapshots: { schedule: { every: "daily" } },
    });
    expect(portainerSwarmScheduleRefusal(withSnapshotStop)?.problem).toContain(
      "deploy.snapshotStop",
    );
  });

  it("renders Own Swarm systemd timer, SWARM_GUARD, crash-safe scale-to-0 record + trap, and drill units", () => {
    const plan = ownSwarmPostgres({
      storage: { files: { dir: "uploads" } },
      snapshots: {
        schedule: { every: "daily", keep: 5 },
        drills: { schedule: "weekly" },
      },
    });
    const units = renderOwnSwarmSnapshotUnits(plan, { clusterId: CLUSTER, dataNodeId: NODE });
    expect(units.serviceName).toBe("opscrew-swarm-snapshot-shop.service");
    expect(units.timerName).toBe("opscrew-swarm-snapshot-shop.timer");
    expect(units.script).toContain(`CLUSTER_ID="${CLUSTER}"`);
    expect(units.script).toContain(`DATA_NODE_ID="${NODE}"`);
    expect(units.script).toContain("trap restore_scaled EXIT INT TERM");
    expect(units.script).toContain("docker service scale --detach=true");
    expect(units.script).not.toContain("docker stop");
    expect(units.script).toContain("com.docker.swarm.service.name=opscrew-shop_db");
    expect(units.timerUnit).toContain("OnCalendar=daily");
    expect(units.drill?.serviceName).toBe("opscrew-swarm-drill-shop.service");
    expect(units.drill?.script).toContain("DRILL_STACK=\"opscrew-shop-drill\"");
  });

  it("renders isolated Swarm restore-drill stack with internal network, no ports, and read-only snapshots", () => {
    const plan = portainerSwarmPostgres();
    const drill = renderSwarmDrillStack(plan, { dataNodeId: NODE, snapshotId: "20261228T120000Z" });
    expect(drill.stackName).toBe("opscrew-shop-drill");
    expect(drill.compose).not.toMatch(/^\s*ports\s*:/m);
    expect(drill.compose).not.toContain("docker.sock");
    expect(drill.volumes).toEqual(["opscrew-shop-drill_db_data"]);
    expect(drill.external).toEqual(["opscrew-shop_snapshots"]);
    const doc = parse(drill.compose) as {
      networks: Record<string, Record<string, unknown>>;
      services: Record<string, Record<string, unknown>>;
    };
    expect(doc.networks.drill_internal).toEqual({ driver: "overlay", internal: true });
    expect(doc.services.db?.volumes).toContain("snapshots:/snapshots:ro");
  });

  it("provides online exec dump commands reading secrets from container env only", () => {
    for (const kind of ["postgres", "mysql", "mariadb", "mongodb", "valkey", "redis"] as const) {
      const cmd = swarmOnlineExecDumpCommand({
        name: "db",
        kind,
        file: "db.dump",
        online: true,
      });
      expect(cmd, kind).toBeDefined();
      expect(cmd).not.toContain("--password=secret");
    }
  });
});
