import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  applySwarmSnapshotSchedule,
  clearSwarmScaleRecord,
  inspectSwarmServiceReplicas,
  planSwarmSnapshotSchedule,
  readSwarmScaleRecord,
  scaleSwarmService,
  swarmOnlineDump,
  swarmScaleRecordPath,
  swarmSnapshotScheduleHash,
  swarmVolumeArchive,
  waitSwarmTasksStopped,
  writeSwarmScaleRecord,
} from "./swarm-snapshots";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";

function fakeRemote(
  handler: (cmd: string, options?: { input?: string }) => Partial<CommandResult>,
): { remote: RemoteExec; calls: { cmd: string; input?: string }[] } {
  const calls: { cmd: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: "swarm-manager.test",
    async run(cmd, options) {
      calls.push({ cmd, ...(options?.input === undefined ? {} : { input: options.input }) });
      const r = handler(cmd, options);
      return {
        exitCode: r.exitCode ?? 0,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
      };
    },
  };
  return { remote, calls };
}

describe("Own Swarm snapshots SSH connector (T11309, FR-11309..11311)", () => {
  it("writes, reads, refuses overwrite, and clears crash-safe scale records", async () => {
    let onDisk: string | undefined;
    const { remote } = fakeRemote((cmd, opts) => {
      if (cmd.includes("cat >")) {
        if (onDisk !== undefined) return { exitCode: 8, stderr: "exists" };
        onDisk = opts?.input;
        return { exitCode: 0 };
      }
      if (cmd.includes("rm -f")) {
        onDisk = undefined;
        return { exitCode: 0 };
      }
      return { exitCode: 0, stdout: onDisk ?? "" };
    });

    expect(swarmScaleRecordPath("shop")).toBe("/srv/apps/shop/.snapshots/.swarm-scale.json");
    expect(await readSwarmScaleRecord(remote, "shop")).toBeUndefined();

    const record = {
      version: 1 as const,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "snapshot" as const,
      services: { app: 3, mq: 1 },
    };
    await writeSwarmScaleRecord(remote, "shop", record);
    expect(await readSwarmScaleRecord(remote, "shop")).toEqual(record);

    // Refuses to overwrite an existing unfinished scale record.
    await expect(writeSwarmScaleRecord(remote, "shop", record)).rejects.toThrow(
      /unfinished Swarm scale-to-0 record/,
    );

    await clearSwarmScaleRecord(remote, "shop", { clusterId: CLUSTER, dataNodeId: NODE });
    expect(await readSwarmScaleRecord(remote, "shop")).toBeUndefined();
  });

  it("scales Swarm services (never docker stop) and waits until all tasks are terminal", async () => {
    let polls = 0;
    const { remote, calls } = fakeRemote((cmd) => {
      if (cmd.includes("docker service inspect")) return { stdout: "3\n" };
      if (cmd.includes("docker service ps")) {
        polls += 1;
        return {
          stdout:
            polls < 2 ? "Running 1m ago\nShutdown 5m ago\n" : "Shutdown 2s ago\nShutdown 5m ago\n",
        };
      }
      return { exitCode: 0 };
    });

    expect(await inspectSwarmServiceReplicas(remote, "opscrew-shop", "app")).toBe(3);
    await scaleSwarmService(remote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      serviceName: "app",
      replicas: 0,
    });
    expect(
      calls.some((c) => c.cmd.includes("docker service scale --detach=true 'opscrew-shop_app=0'")),
    ).toBe(true);
    expect(calls.every((c) => !c.cmd.includes("docker stop"))).toBe(true);

    await waitSwarmTasksStopped(remote, {
      stackName: "opscrew-shop",
      serviceName: "app",
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(polls).toBe(2);
  });

  it("runs online dumps via docker exec on dataNodeId by Swarm labels without attachable", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0 }));
    await swarmOnlineDump(remote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      serviceName: "db",
      dumpCommand: 'pg_dump -U "${POSTGRES_USER:-postgres}"',
      targetPath: "/srv/apps/shop/.snapshots/20261228T120000Z/db.dump",
    });
    expect(calls[0]?.cmd).toContain("label=com.docker.stack.namespace=opscrew-shop");
    expect(calls[0]?.cmd).toContain("label=com.docker.swarm.service.name=opscrew-shop_db");
    expect(calls[0]?.cmd).toContain("docker exec");
    expect(calls[0]?.cmd).not.toContain("attachable");
  });

  it("archives and restores volumes with --network none", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0 }));
    await swarmVolumeArchive(remote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      volumeKey: "files",
      mode: "backup",
      archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar",
      busyboxImage: "busybox:1.36",
    });
    expect(calls[0]?.cmd).toContain("docker run --rm --network none");
    expect(calls[0]?.cmd).toContain("opscrew-shop_files:/data:ro");
  });

  it("enforces SHA-256 plan hash and allowDestroy on systemd schedule & drill unit plans", async () => {
    const files = {
      script: "#!/bin/sh\necho snap\n",
      serviceUnit: "[Service]\nExecStart=/bin/sh /srv/apps/shop/swarm-snapshot.sh\n",
      timerUnit: "[Timer]\nOnCalendar=daily\n",
      drill: {
        script: "#!/bin/sh\necho drill\n",
        serviceUnit: "[Service]\nExecStart=/bin/sh /srv/apps/shop/swarm-drill.sh\n",
        timerUnit: "[Timer]\nOnCalendar=weekly\n",
      },
    };
    const plan = planSwarmSnapshotSchedule({
      action: "install",
      app: "shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      serviceName: "opscrew-swarm-snapshot-shop.service",
      timerName: "opscrew-swarm-snapshot-shop.timer",
      scriptPath: "/srv/apps/shop/swarm-snapshot.sh",
      files,
      drillMeta: {
        serviceName: "opscrew-swarm-drill-shop.service",
        timerName: "opscrew-swarm-drill-shop.timer",
        scriptPath: "/srv/apps/shop/swarm-drill.sh",
      },
    });
    const hash = swarmSnapshotScheduleHash(plan);
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0 }));

    // Wrong hash refused
    await expect(
      applySwarmSnapshotSchedule(remote, plan, { approvedHash: "0".repeat(64), files }),
    ).rejects.toThrow(/approved hash/);

    // Tampered file refused
    await expect(
      applySwarmSnapshotSchedule(remote, plan, {
        approvedHash: hash,
        files: { ...files, script: "#!/bin/sh\necho tampered\n" },
      }),
    ).rejects.toThrow(/do not match the approved plan digests/);

    // Valid hash + files succeeds
    await applySwarmSnapshotSchedule(remote, plan, { approvedHash: hash, files });
    expect(calls[0]?.cmd).toContain("systemctl enable --now 'opscrew-swarm-snapshot-shop.timer'");
    expect(calls[0]?.cmd).toContain("systemctl enable --now 'opscrew-swarm-drill-shop.timer'");

    // Removal requires allowDestroy + typed stack name
    const removePlan = planSwarmSnapshotSchedule({
      action: "remove",
      app: "shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      serviceName: "opscrew-swarm-snapshot-shop.service",
      timerName: "opscrew-swarm-snapshot-shop.timer",
      scriptPath: "/srv/apps/shop/swarm-snapshot.sh",
    });
    const removeHash = swarmSnapshotScheduleHash(removePlan);
    await expect(
      applySwarmSnapshotSchedule(remote, removePlan, { approvedHash: removeHash }),
    ).rejects.toThrow(/allowDestroy/);
    await applySwarmSnapshotSchedule(remote, removePlan, {
      approvedHash: removeHash,
      allowDestroy: true,
      confirmStackName: "opscrew-shop",
    });
    expect(calls.at(-1)?.cmd).toContain(
      "systemctl disable --now 'opscrew-swarm-snapshot-shop.timer'",
    );
  });
});
