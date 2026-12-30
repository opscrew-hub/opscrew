import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { requireSwarmTurn } from "./swarm";
import {
  acquireSwarmSnapshotHold,
  applySwarmSnapshotSchedule,
  clearSwarmScaleRecord,
  inspectOwnSwarmSnapshotSchedule,
  inspectSwarmServiceReplicas,
  planSwarmSnapshotSchedule,
  readOwnSwarmScheduleStatus,
  readSwarmScaleRecord,
  releaseSwarmSnapshotHold,
  rewriteSwarmScaleRecord,
  SwarmVolumePartialRestoreError,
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

    expect(swarmScaleRecordPath("shop")).toBe("/srv/apps/shop/.snapshots/.swarm-scale");
    expect(await readSwarmScaleRecord(remote, "shop")).toBeUndefined();

    const record = {
      version: 1 as const,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "snapshot" as const,
      services: { mq: 1, app: 3 },
    };
    await writeSwarmScaleRecord(remote, "shop", record);
    // Canonical line format shared with swarm-snapshot.sh (B3).
    expect(onDisk).toContain("# version=1\n# stack=opscrew-shop\n");
    // In the order they start again, not by name.
    expect(onDisk).toContain("mq=1\napp=3\n");
    expect(await readSwarmScaleRecord(remote, "shop")).toEqual(record);

    // Refuses to overwrite an existing unfinished scale record.
    await expect(writeSwarmScaleRecord(remote, "shop", record)).rejects.toThrow(
      /unfinished Swarm scale-to-0 record/,
    );

    await clearSwarmScaleRecord(remote, "shop", { clusterId: CLUSTER, dataNodeId: NODE });
    expect(await readSwarmScaleRecord(remote, "shop")).toBeUndefined();
  });

  it("acquires and releases .swarm.lock and .snapshots/.held and refuses foreign holders (B4)", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0 }));
    await acquireSwarmSnapshotHold(remote, {
      app: "shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      holder: "snapshot-20261228",
    });
    expect(calls[0]?.cmd).toContain(".swarm.lock");
    expect(calls[0]?.cmd).toContain(".snapshots/.held");
    expect(calls[0]?.cmd).toContain("flock -w 60 9");

    const { remote: busyRemote } = fakeRemote(() => ({ exitCode: 7, stderr: "held" }));
    await expect(
      acquireSwarmSnapshotHold(busyRemote, {
        app: "shop",
        clusterId: CLUSTER,
        dataNodeId: NODE,
        holder: "snapshot-20261228",
      }),
    ).rejects.toThrow(/currently holding "shop"/);

    await releaseSwarmSnapshotHold(remote, {
      app: "shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      holder: "snapshot-20261228",
    });
    expect(calls.at(-1)?.cmd).toContain("rm -f");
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

  it("archives atomically (.tmp -> integrity check -> mv) and checks archive integrity before emptying on restore (L1)", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "4096\n" }));
    const backed = await swarmVolumeArchive(remote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      volumeKey: "files",
      mode: "backup",
      archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar.gz",
      busyboxImage: "busybox:1.36",
    });
    expect(backed.size).toBe(4096);
    expect(calls[0]?.cmd).toContain("docker run --rm --network none");
    expect(calls[0]?.cmd).toContain("opscrew-shop_files:/data:ro");
    expect(calls[0]?.cmd).toContain("files.tar.gz.tmp");
    expect(calls[0]?.cmd).toContain("tar -tzf");
    expect(calls[0]?.cmd).toContain("mv -f");

    // Restore verifies integrity BEFORE emptying /data and never swallows delete errors.
    const { remote: restoreRemote, calls: restoreCalls } = fakeRemote(() => ({ exitCode: 0 }));
    await swarmVolumeArchive(restoreRemote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      volumeKey: "files",
      mode: "restore",
      archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar.gz",
      busyboxImage: "busybox:1.36",
    });
    const restoreCmd = restoreCalls[0]?.cmd ?? "";
    expect(restoreCmd.indexOf("tar -tzf")).toBeGreaterThan(-1);
    expect(restoreCmd.indexOf("tar -tzf")).toBeLessThan(
      restoreCmd.indexOf("find /data -mindepth 1 -delete"),
    );
    // R1: failed find -delete ALSO exits 11 so services stay scaled to 0.
    expect(restoreCmd).toContain("if ! find /data -mindepth 1 -delete; then");
    expect(restoreCmd).toContain("exit 11; fi");
    expect(restoreCmd).not.toContain("2>/dev/null || true");

    // Corrupt archive (exit 10) fails BEFORE emptying the volume.
    const { remote: corruptRemote } = fakeRemote(() => ({ exitCode: 10 }));
    await expect(
      swarmVolumeArchive(corruptRemote, {
        clusterId: CLUSTER,
        dataNodeId: NODE,
        stackName: "opscrew-shop",
        volumeKey: "files",
        mode: "restore",
        archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar.gz",
        busyboxImage: "busybox:1.36",
      }),
    ).rejects.toThrow(/live volume was not modified/i);

    // Failed emptying or extraction (exit 11) throws SwarmVolumePartialRestoreError (keepScaledDown)
    // and never suggests a nonexistent --resume flag (R1).
    const { remote: partialRemote } = fakeRemote(() => ({ exitCode: 11 }));
    await expect(
      swarmVolumeArchive(partialRemote, {
        clusterId: CLUSTER,
        dataNodeId: NODE,
        stackName: "opscrew-shop",
        volumeKey: "files",
        mode: "restore",
        archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar.gz",
        busyboxImage: "busybox:1.36",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SwarmVolumePartialRestoreError &&
        !(err.hint ?? "").includes("--resume") &&
        (err.hint ?? "").includes("opscrew restore"),
    );
  });

  it("marks # status=partial-restore, inspects stale schedules, and reads systemctl service Result (R1, R3, R7)", async () => {
    let onDisk = "";
    const { remote } = fakeRemote((cmd, opts) => {
      if (cmd.includes("cat >")) {
        onDisk = opts?.input ?? "";
        return { exitCode: 0 };
      }
      if (cmd.includes("HAS_SNAPSHOT=1")) {
        return { exitCode: 0, stdout: "HAS_SNAPSHOT=1\nHAS_DRILL=1\n" };
      }
      if (cmd.includes("---SERVICE_RESULT---")) {
        return {
          exitCode: 0,
          stdout: [
            "---TIMER---",
            "active",
            "---SERVICE_RESULT---",
            "exit-code",
            "---DRILL_TIMER---",
            "active",
            "---DRILL_SERVICE_RESULT---",
            "failed",
            "---DRILL_LOG---",
            "",
            "---SNAPSHOTS---",
            "",
          ].join("\n"),
        };
      }
      return { exitCode: 0, stdout: onDisk };
    });

    await rewriteSwarmScaleRecord(remote, "shop", {
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["sqlite", "files"],
      services: { app: 2 },
    });
    expect(onDisk).toContain("# status=partial-restore\n");
    expect(onDisk).toContain("# partial-volumes=files,sqlite\n");
    const parsed = await readSwarmScaleRecord(remote, "shop");
    expect(parsed?.status).toBe("partial-restore");
    expect(parsed?.partialVolumes).toEqual(["files", "sqlite"]);

    expect(await inspectOwnSwarmSnapshotSchedule(remote, "shop")).toEqual({
      hasSnapshot: true,
      hasDrill: true,
    });

    const status = await readOwnSwarmScheduleStatus(remote, "shop");
    expect(status.timerActive).toBe(true);
    expect(status.serviceResult).toBe("exit-code");
    expect(status.drillTimerActive).toBe(true);
    expect(status.drillServiceResult).toBe("failed");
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

    // Removal requires allowDestroy + typed stack name and also removes drill units when passed (R3)
    const removePlan = planSwarmSnapshotSchedule({
      action: "remove",
      app: "shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      serviceName: "opscrew-swarm-snapshot-shop.service",
      timerName: "opscrew-swarm-snapshot-shop.timer",
      scriptPath: "/srv/apps/shop/swarm-snapshot.sh",
      drillMeta: {
        serviceName: "opscrew-swarm-drill-shop.service",
        timerName: "opscrew-swarm-drill-shop.timer",
        scriptPath: "/srv/apps/shop/swarm-drill.sh",
      },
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
    expect(calls.at(-1)?.cmd).toContain("systemctl disable --now 'opscrew-swarm-drill-shop.timer'");
  });

  it("reports snapshot and partial-restore holds accurately in requireSwarmTurn instead of blaming credential rotation (S4)", async () => {
    const turn = { run: 1, started: false, again: "opscrew provision" };

    // 1. Partial restore hold -> names the partial volumes and points to `opscrew restore <id>` (never rotation / deleting .held).
    const { remote: partialRemote } = fakeRemote(() => ({
      exitCode: 7,
      stderr:
        "__OPSCREW_HELD_BY__=opscrew-swarm-scale-shop-0123456789ab\n__OPSCREW_PARTIAL_RESTORE__=files,sqlite\n",
    }));
    await expect(requireSwarmTurn(partialRemote, "opscrew-shop", turn)).rejects.toSatisfy(
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : "";
        const hint = (err as { hint?: string }).hint ?? "";
        return (
          msg.includes("files,sqlite") &&
          hint.includes("opscrew restore <id>") &&
          !msg.toLowerCase().includes("rotation") &&
          !hint.includes("delete")
        );
      },
    );

    // 2. Active snapshot/restore hold -> reports snapshot/restore (never rotation / deleting .held).
    const { remote: snapRemote } = fakeRemote(() => ({
      exitCode: 7,
      stderr: "__OPSCREW_HELD_BY__=scheduled-snapshot-1767052800-42\n",
    }));
    await expect(requireSwarmTurn(snapRemote, "opscrew-shop", turn)).rejects.toSatisfy(
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : "";
        const hint = (err as { hint?: string }).hint ?? "";
        return (
          msg.includes("snapshot or restore") &&
          !msg.toLowerCase().includes("rotation") &&
          !hint.includes("delete")
        );
      },
    );

    // 3. Real credential rotation hold -> keeps the credential rotation message.
    const { remote: rotRemote } = fakeRemote(() => ({
      exitCode: 7,
      stderr: "__OPSCREW_HELD_BY__=rotation-abc\n",
    }));
    await expect(requireSwarmTurn(rotRemote, "opscrew-shop", turn)).rejects.toThrow(
      /credential rotation/i,
    );
  });
});
