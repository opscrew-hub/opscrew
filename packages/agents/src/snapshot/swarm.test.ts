import { rm } from "node:fs/promises";
import {
  parseSwarmScaleRecordText,
  type SwarmScaleRecord,
  SwarmVolumePartialRestoreError,
  serializeSwarmScaleRecord,
} from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
import { snapshotStatusReport } from "../status/snapshots";
import { createTestPhaseDeps, ownPlan, ScriptedApprovalHandler } from "../testing";
import { drillSnapshot } from "./drill";
import { restoreSnapshot } from "./restore";
import {
  archiveSwarmVolume,
  ownSwarmScaleTransport,
  resumeSwarmScale,
  runSwarmScaledOperation,
  type SwarmScaleStep,
  type SwarmScaleTransport,
  takeOwnSwarmOnlinePart,
} from "./swarm";
import { takeSnapshot } from "./take";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";
const HOST_KEY_LINE =
  "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const HOST_KEY_FP = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function memoryTransport(live: Record<string, number>, events?: string[]): SwarmScaleTransport {
  let raw: string | undefined;
  return {
    async readRecord() {
      events?.push("read-record");
      if (raw === undefined) return undefined;
      return parseSwarmScaleRecordText(raw, ".swarm-scale");
    },
    async writeRecord(rec: SwarmScaleRecord) {
      events?.push("write-record");
      if (raw !== undefined) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          "An unfinished Swarm scale-to-0 record already exists.",
        );
      }
      raw = serializeSwarmScaleRecord(rec);
    },
    async rewriteRecord(rec: SwarmScaleRecord) {
      events?.push("rewrite-record");
      raw = serializeSwarmScaleRecord(rec);
    },
    async clearRecord() {
      events?.push("clear-record");
      raw = undefined;
    },
    async getReplicas(s) {
      return live[s] ?? 0;
    },
    async setReplicas(s, r) {
      events?.push(`scale:${s}=${r}`);
      live[s] = r;
    },
    async waitStopped(s) {
      events?.push(`wait:${s}`);
    },
  };
}

async function makeOwnSwarmDeps() {
  const baseDeps = await createTestPhaseDeps({
    approvalHandler: new ScriptedApprovalHandler(() => true),
  });
  return {
    ...baseDeps,
    runner: {
      async run(cmd: string, args: readonly string[]) {
        if (cmd === "ssh-keyscan") {
          return { exitCode: 0, stdout: `${HOST_KEY_LINE}\n`, stderr: "", timedOut: false };
        }
        if (cmd === "ssh-keygen" && args.includes("-lf")) {
          return {
            exitCode: 0,
            stdout: `256 ${HOST_KEY_FP} 203.0.113.10 (ED25519)\n`,
            stderr: "",
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    },
  };
}

describe("Swarm snapshots, crash-safe scale-to-0, restore, and drills (T11309)", () => {
  it("runs online dump on Own Swarm via docker exec on dataNodeId without attachable", async () => {
    const cmds: string[] = [];
    const remote: RemoteExec = {
      host: "swarm-manager.test",
      async run(cmd): Promise<CommandResult> {
        cmds.push(cmd);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await takeOwnSwarmOnlinePart(remote, {
      clusterId: CLUSTER,
      dataNodeId: NODE,
      stackName: "opscrew-shop",
      part: { name: "db", kind: "postgres", file: "db.dump", online: true },
      targetPath: "/srv/apps/shop/.snapshots/20261228T120000Z/db.dump",
    });
    expect(cmds[0]).toContain("com.docker.stack.namespace=opscrew-shop");
    expect(cmds[0]).toContain("com.docker.swarm.service.name=opscrew-shop_db");
    expect(cmds[0]).toContain("pg_dump");
    expect(cmds[0]).not.toContain("attachable");
  });

  it("writes replica counts BEFORE scaling to 0, and scales back on every error (FR-11310, R1)", async () => {
    const steps: SwarmScaleStep[] = [
      "after-record",
      "after-scale-down:app",
      "after-scale-down:worker",
      "after-wait-stopped:app",
      "after-wait-stopped:worker",
      "after-operation",
    ];

    for (const failAt of steps) {
      const live: Record<string, number> = { app: 3, worker: 2 };
      const order: string[] = [];
      const transport = memoryTransport(live, order);

      await expect(
        runSwarmScaledOperation(
          transport,
          {
            stack: "opscrew-shop",
            clusterId: CLUSTER,
            dataNodeId: NODE,
            reason: "restore",
            services: ["app", "worker"],
            onStep: (step) => {
              if (step === failAt) throw new Error(`stop at ${step}`);
            },
          },
          async () => {
            order.push("volume-op");
          },
        ),
      ).rejects.toThrow(`stop at ${failAt}`);

      // Record written BEFORE the first scale-down, and no service left at 0.
      const writeIdx = order.indexOf("write-record");
      const firstScaleIdx = order.findIndex((e) => e.startsWith("scale:"));
      if (firstScaleIdx !== -1) expect(writeIdx).toBeLessThan(firstScaleIdx);
      expect(live, `after thrown error at ${failAt}`).toEqual({ app: 3, worker: 2 });
      expect(await transport.readRecord()).toBeUndefined();
    }
  });

  it("recovers from a hard crash on normal records, and refuses to start services on partial-restore until restore completes (R1, B3)", async () => {
    const live: Record<string, number> = { app: 4, worker: 2 };
    const transport = memoryTransport(live);

    // 1. Normal crashed snapshot record (no partial-restore status) -> next run recovers cleanly.
    await transport.writeRecord({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "snapshot",
      services: { app: 4, worker: 2 },
    });
    live.app = 0;

    // A raw write must NEVER overwrite an existing unfinished record.
    await expect(
      transport.writeRecord({
        version: 1,
        stack: "opscrew-shop",
        clusterId: CLUSTER,
        dataNodeId: NODE,
        recordedAt: "2026-12-28T12:05:00.000Z",
        reason: "snapshot",
        services: { app: 0, worker: 2 },
      }),
    ).rejects.toThrow(/unfinished Swarm scale-to-0 record/);

    const resumed = await resumeSwarmScale(transport);
    expect(resumed).toEqual({ app: 4, worker: 2 });
    expect(live).toEqual({ app: 4, worker: 2 });
    expect(await transport.readRecord()).toBeUndefined();

    // 2. Partial-restore failure marks # status=partial-restore and keeps services at 0.
    await expect(
      runSwarmScaledOperation(
        transport,
        {
          stack: "opscrew-shop",
          clusterId: CLUSTER,
          dataNodeId: NODE,
          reason: "restore",
          services: ["app"],
        },
        async () => {
          throw new SwarmVolumePartialRestoreError("failed", "run opscrew restore");
        },
      ),
    ).rejects.toBeInstanceOf(SwarmVolumePartialRestoreError);
    expect(live.app).toBe(0);
    expect((await transport.readRecord())?.status).toBe("partial-restore");

    // 3. resumeSwarmScale MUST refuse on partial-restore and leave app at 0!
    await expect(resumeSwarmScale(transport)).rejects.toThrow(/stopped after modifying a volume/i);
    expect(live.app).toBe(0);

    // 4. Snapshot MUST refuse on partial-restore and leave app at 0!
    await expect(
      runSwarmScaledOperation(
        transport,
        {
          stack: "opscrew-shop",
          clusterId: CLUSTER,
          dataNodeId: NODE,
          reason: "snapshot",
          services: ["app"],
        },
        async () => "never",
      ),
    ).rejects.toThrow(/refuses to run a snapshot on half-restored data/i);
    expect(live.app).toBe(0);

    // 5. A subsequent completed restore clears partial-restore and restores ORIGINAL count (4, not 0)!
    const completed = await runSwarmScaledOperation(
      transport,
      {
        stack: "opscrew-shop",
        clusterId: CLUSTER,
        dataNodeId: NODE,
        reason: "restore",
        services: ["app"],
      },
      async () => "restored-ok",
    );
    expect(completed.recoveredPrevious).toBe(true);
    expect(completed.restored).toEqual({ app: 4 });
    expect(live.app).toBe(4);
    expect(await transport.readRecord()).toBeUndefined();
  });

  it("runs an Own Swarm stop-only backup over fake SSH using scale=0 -> wait -> tar -> scale-back", async () => {
    const live: Record<string, number> = { app: 2 };
    let recordOnHost: string | undefined;
    const cmds: string[] = [];
    const remote: RemoteExec = {
      host: "swarm-manager.test",
      async run(cmd, opts): Promise<CommandResult> {
        cmds.push(cmd);
        if (cmd.includes("cat >")) {
          if (recordOnHost !== undefined) return { exitCode: 8, stdout: "", stderr: "exists" };
          recordOnHost = opts?.input;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("rm -f") && cmd.includes(".swarm-scale")) {
          recordOnHost = undefined;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("if [ -f") && cmd.includes(".swarm-scale")) {
          return { exitCode: 0, stdout: recordOnHost ?? "", stderr: "" };
        }
        if (cmd.includes("docker service inspect")) {
          return { exitCode: 0, stdout: `${live.app}\n`, stderr: "" };
        }
        const scaleMatch = /opscrew-shop_app=(\d+)/.exec(cmd);
        if (scaleMatch?.[1] !== undefined) {
          live.app = Number.parseInt(scaleMatch[1], 10);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("docker service ps")) {
          return { exitCode: 0, stdout: "Shutdown 1s ago\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const place = {
      app: "shop",
      stackName: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
    };
    const res = await runSwarmScaledOperation(
      ownSwarmScaleTransport(remote, { ...place, sleep: async () => undefined }),
      {
        stack: place.stackName,
        clusterId: CLUSTER,
        dataNodeId: NODE,
        reason: "snapshot",
        services: ["app"],
      },
      () =>
        archiveSwarmVolume(remote, place, {
          volumeKey: "files",
          archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar",
        }),
    );
    expect(res.restored).toEqual({ app: 2 });
    expect(live.app).toBe(2);
    expect(recordOnHost).toBeUndefined();
    expect(
      cmds.some((c) => c.includes("docker service scale --detach=true 'opscrew-shop_app=0'")),
    ).toBe(true);
    expect(
      cmds.some((c) => c.includes("docker service scale --detach=true 'opscrew-shop_app=2'")),
    ).toBe(true);
    expect(cmds.every((c) => !c.includes("docker stop"))).toBe(true);
  });

  it("wires takeSnapshot, restoreSnapshot, drillSnapshot, and snapshotStatusReport end-to-end on Own Swarm — including R1 partial-restore guard, R5 readiness/pinned-image/cache-skip, and R7 failed service status", async () => {
    const deps = await makeOwnSwarmDeps();
    const base = ownPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
      services: [
        ...base.services,
        {
          name: "cache",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          reason: "Cache",
          licence: "BSD-3-Clause",
          options: { mode: "cache" },
        },
      ],
      storage: { files: { dir: "uploads" } },
      snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await recordOwnServer(deps.paths, {
      host: "203.0.113.10",
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: HOST_KEY_FP,
      swarm: true,
    });
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER, dataNodeId: NODE });

    const inspectOut = [
      "---OPSCREW_SWARM_INFO---",
      JSON.stringify({
        LocalNodeState: "active",
        ControlAvailable: true,
        NodeID: NODE,
        Nodes: 1,
        Managers: 1,
        Cluster: { ID: CLUSTER },
      }),
      "---OPSCREW_SWARM_STACKS---",
      JSON.stringify({ Name: "opscrew-shop", Services: 3 }),
      "---OPSCREW_SWARM_SERVICES---",
      "---OPSCREW_SWARM_COMPOSE---",
    ].join("\n");

    const cmds: string[] = [];
    let scaleFile: string | undefined;
    let holdFile: string | undefined;
    /** True while the run that holds the app has not ended. */
    let alive = false;
    const abouts: string[] = [];
    /** How many of the next restores of a volume fail after emptying it. */
    let failDeletes = 0;
    let serviceResult = "success";
    let drillServiceResult = "success";
    const live: Record<string, number> = { app: 2 };

    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(cmd, opts): Promise<CommandResult> {
        cmds.push(cmd);
        if (cmd.includes("swarm-inspect")) return { exitCode: 0, stdout: inspectOut, stderr: "" };
        if (cmd.includes("date -u +'time ")) {
          return { exitCode: 0, stdout: "time 2026-12-28T12:00:00Z\n", stderr: "" };
        }
        if (cmd.includes(".snapshots/.held") && cmd.includes("mv -f")) {
          const nextHolder = /printf '%s\\n' '([^']+)'/.exec(cmd)?.[1] ?? "held";
          if (holdFile !== undefined && alive) return { exitCode: 7, stdout: "", stderr: "held" };
          holdFile = nextHolder;
          alive = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes('rm -f "$_hold_dir/.held')) {
          // Let go, or left held with services stopped.
          if (cmd.includes('rm -f "$_hold_dir/.held" ')) holdFile = undefined;
          alive = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("df -Pk")) {
          return { exitCode: 0, stdout: "disk 104857600 52428800\ndata 1024\n", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("cat >")) {
          // Only writeSwarmScaleRecord checks `if [ -e ... ]; then ... exit 8`; rewriteSwarmScaleRecord overwrites.
          if (cmd.includes("exit 8") && scaleFile !== undefined) {
            return { exitCode: 8, stdout: "", stderr: "exists" };
          }
          scaleFile = opts?.input;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("rm -f")) {
          scaleFile = undefined;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("if [ -f")) {
          return { exitCode: 0, stdout: scaleFile ?? "", stderr: "" };
        }
        if (cmd.includes("find /data -mindepth 1 -delete") && failDeletes > 0) {
          failDeletes -= 1;
          return { exitCode: 11, stdout: "", stderr: "delete failed" };
        }
        if (cmd.includes("about.json.tmp")) {
          abouts.push(opts?.input?.trim() ?? "");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("---SERVICE_RESULT---")) {
          return {
            exitCode: 0,
            stdout: [
              "---TIMER---",
              "active",
              "---SERVICE_RESULT---",
              serviceResult,
              "---DRILL_TIMER---",
              "active",
              "---DRILL_SERVICE_RESULT---",
              drillServiceResult,
              "---DRILL_LOG---",
              "2026-12-28T12:00:00Z manual healthy id=20261228T120000Z",
              "---SNAPSHOTS---",
              ...abouts,
            ].join("\n"),
            stderr: "",
          };
        }
        if (cmd.includes("for d in ") && cmd.includes("about.json")) {
          return { exitCode: 0, stdout: `${abouts.join("\n")}\n`, stderr: "" };
        }
        if (cmd.includes("ContainerSpec.Image")) {
          const stdout = `image app ghcr.io/acme/shop@sha256:${"a".repeat(64)}\n`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        if (cmd.includes("docker service inspect"))
          return { exitCode: 0, stdout: `${live.app}\n`, stderr: "" };
        const scaleMatch = /opscrew-shop_app=(\d+)/.exec(cmd);
        if (scaleMatch?.[1] !== undefined) {
          live.app = Number.parseInt(scaleMatch[1], 10);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("docker service ps"))
          return { exitCode: 0, stdout: "Shutdown 1s ago\n", stderr: "" };
        if (cmd.includes("information_schema.tables"))
          return { exitCode: 0, stdout: "5\n", stderr: "" };
        if (cmd.includes("stat -c %s")) return { exitCode: 0, stdout: "1024\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const services = { remote: () => remote, github: null };

    // 1. Real takeSnapshot command on Own Swarm (lock acquired BEFORE reading .swarm-scale).
    const taken = await takeSnapshot(deps, { services });
    expect(taken.services.map((s) => s.name)).toEqual(
      expect.arrayContaining(["db", "cache", "files"]),
    );
    expect(live.app).toBe(2);
    expect(holdFile).toBeUndefined();
    expect(scaleFile).toBeUndefined();
    expect(cmds.every((c) => !c.includes("snapshot.sh") && !c.includes("docker stop"))).toBe(true);
    const holdIdx = cmds.findIndex(
      (c) => c.includes(".swarm.lock") && c.includes(".snapshots/.held"),
    );
    const readScaleIdx = cmds.findIndex((c) => c.includes(".swarm-scale") && c.includes("if [ -f"));
    expect(holdIdx).toBeGreaterThan(-1);
    expect(holdIdx).toBeLessThan(readScaleIdx);

    // 2. R1: `find /data -mindepth 1 -delete` fails (exit 11), and again when the copy goes back.
    failDeletes = 2;
    await expect(restoreSnapshot(deps, taken.id, { services })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SwarmVolumePartialRestoreError && !(err.hint ?? "").includes("--resume"),
    );
    expect(live.app).toBe(0);
    expect(scaleFile).toContain("# status=partial-restore");
    expect(scaleFile).toContain("app=2");
    expect(holdFile).toBeDefined();

    // 3. R1: subsequent takeSnapshot MUST refuse instead of starting services on half-restored data!
    await expect(takeSnapshot(deps, { services })).rejects.toThrow(
      /refuses to run a snapshot on half-restored data/i,
    );
    expect(live.app).toBe(0);
    expect(scaleFile).toContain("# status=partial-restore");
    expect(holdFile).toBeDefined();

    // 4. R1: subsequent completed restoreSnapshot clears partial-restore and restores ORIGINAL app=2!
    const restored = await restoreSnapshot(deps, taken.id, { services });
    expect(restored.id).toBe(taken.id);
    expect(live.app).toBe(2);
    expect(scaleFile).toBeUndefined();
    expect(holdFile).toBeUndefined();

    // 5. R5: real drillSnapshot on Own Swarm waits for DB readiness, uses pinned image ref, and skips Valkey .rdb!
    const beforeDrillCount = cmds.length;
    const drilled = await drillSnapshot(deps, taken.id, { services });
    expect(drilled.outcome).toBe("healthy");
    const drillCmds = cmds.slice(beforeDrillCount);
    const pgDrillCmd = drillCmds.find((c) => c.includes("docker run -d --network none"));
    expect(pgDrillCmd).toBeDefined();
    expect(pgDrillCmd).toContain("_tries=60");
    expect(pgDrillCmd).toContain("pg_isready");
    // Pinned image ref from serviceImageRef (contains @sha256:), NEVER bare unpinned postgres:17!
    expect(pgDrillCmd).toContain("@sha256:");
    // Valkey cache .rdb part MUST NOT be sent to tar -tf!
    expect(drillCmds.some((c) => c.includes("cache.rdb"))).toBe(false);
    // Files archive IS checked with tar -tf.
    expect(drillCmds.some((c) => c.includes("tar -tf") && c.includes("files.tar"))).toBe(true);

    expect(drilled.summary).toBe(
      `The snapshot ${taken.id}'s database restored: db with 5 tables. The copy of files can be read as an archive; the drill restored none of it. Not tested: cache.`,
    );
    expect(drilled.proves).toContain("the app itself wasn't started");

    // Without a database it restored nothing, which is never "healthy"; a cache alone tests nothing.
    const logged = () =>
      cmds.findLast((c) => c.includes("drills.log") && c.includes(" manual ")) ?? "";
    const folder = await drillSnapshot(deps, taken.id, { only: "files", services });
    expect(folder.outcome).toBe("skipped");
    expect(folder.summary).toBe(
      `The drill of the snapshot ${taken.id} restored nothing: it had no database to restore. The copy of files can be read as an archive; the drill restored none of it.`,
    );
    expect(logged()).toContain("manual skipped");
    expect(logged()).toContain("reason=nodatabase");
    const before = cmds.filter((c) => c.includes("drills.log")).length;
    await expect(drillSnapshot(deps, taken.id, { only: "cache", services })).rejects.toThrow(
      `A restore drill of snapshot ${taken.id} would test nothing: on a Docker Swarm it restores databases only, and this would drill cache. Nothing was changed.`,
    );
    expect(cmds.filter((c) => c.includes("drills.log"))).toHaveLength(before);

    // 6. R7: snapshotStatusReport reports failed systemd service Results even when timers are active!
    const healthyStatus = await snapshotStatusReport(deps, plan, services);
    expect(healthyStatus.snapshot?.last?.id).toBe(taken.id);
    // The restore took one of its own of the data before it.
    expect(abouts.map((about) => JSON.parse(about).id)).toContain(restored.saved.app);
    expect(restored.saved.app).not.toBe(taken.id);
    expect(healthyStatus.snapshot?.scheduledFailures).toEqual([]);
    expect(healthyStatus.drillLog).toContain("manual healthy");

    serviceResult = "exit-code";
    drillServiceResult = "failed";
    const failingStatus = await snapshotStatusReport(deps, plan, services);
    expect(failingStatus.snapshot?.scheduledFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          said: expect.stringContaining(
            "opscrew-swarm-snapshot-shop.service last run result: exit-code",
          ),
        }),
        expect.objectContaining({
          said: expect.stringContaining("opscrew-swarm-drill-shop.service last run result: failed"),
        }),
      ]),
    );
  });

  it("refuses manual takeSnapshot, restoreSnapshot, and drillSnapshot cleanly on Portainer Swarm with manual restore guide link (R4, S6)", async () => {
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const plan = DeployPlanSchema.parse({
      ...ownPlan(),
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 3,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
        swarm: true,
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);

    await expect(takeSnapshot(deps)).rejects.toThrow(/not supported on a Portainer Swarm/i);
    await expect(restoreSnapshot(deps, "20261228T120000Z")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof OpsCrewError &&
        /not supported on a Portainer Swarm/i.test(err.message) &&
        (err.hint ?? "").includes(
          "https://docs.opscrew.dev/docker-swarm/#restoring-a-scheduled-dump-on-a-portainer-swarm",
        ),
    );
    await expect(drillSnapshot(deps, "20261228T120000Z")).rejects.toThrow(
      /not supported on a Portainer Swarm/i,
    );
  });

  it("tracks exact # partial-volumes in .swarm-scale: refuses unrelated --only restore, keeps services at 0 until ALL partial volumes are restored, and rejects 0/empty/non-numeric manual drill counts (S1, S2)", async () => {
    const deps = await makeOwnSwarmDeps();
    const base = ownPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
      services: [
        ...base.services,
        {
          name: "jobs",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          reason: "Job queue",
          licence: "BSD-3-Clause",
          options: { mode: "queue" },
        },
      ],
      storage: {
        sqlite: { dir: "data" },
        files: { dir: "uploads" },
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, plan);
    await recordOwnServer(deps.paths, {
      host: "203.0.113.10",
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: HOST_KEY_FP,
      swarm: true,
    });
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER, dataNodeId: NODE });

    const inspectOut = [
      "---OPSCREW_SWARM_INFO---",
      JSON.stringify({
        LocalNodeState: "active",
        ControlAvailable: true,
        NodeID: NODE,
        Nodes: 1,
        Managers: 1,
        Cluster: { ID: CLUSTER },
      }),
      "---OPSCREW_SWARM_STACKS---",
      JSON.stringify({ Name: "opscrew-shop", Services: 2 }),
      "---OPSCREW_SWARM_SERVICES---",
      "---OPSCREW_SWARM_COMPOSE---",
    ].join("\n");

    let scaleFile: string | undefined;
    let holdFile: string | undefined;
    /** True while the run that holds the app has not ended. */
    let alive = false;
    const abouts: string[] = [];
    let failFilesRestores = 0;
    let drillCountStdout = "5\n";
    /** What the drill of the database, or the read of the files' archive, ends with. */
    let drillEnd: Partial<CommandResult> = {};
    let tarEnd: Partial<CommandResult> = {};
    const live: Record<string, number> = { app: 2 };

    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(cmd, opts): Promise<CommandResult> {
        if (cmd.includes("swarm-inspect")) return { exitCode: 0, stdout: inspectOut, stderr: "" };
        if (cmd.includes("date -u +'time ")) {
          return { exitCode: 0, stdout: "time 2026-12-28T12:00:00Z\n", stderr: "" };
        }
        if (cmd.includes(".snapshots/.held") && cmd.includes("mv -f")) {
          const nextHolder = /printf '%s\\n' '([^']+)'/.exec(cmd)?.[1] ?? "held";
          if (holdFile !== undefined && alive) return { exitCode: 7, stdout: "", stderr: "held" };
          holdFile = nextHolder;
          alive = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes('rm -f "$_hold_dir/.held')) {
          // Let go, or left held with services stopped.
          if (cmd.includes('rm -f "$_hold_dir/.held" ')) holdFile = undefined;
          alive = false;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("df -Pk")) {
          return { exitCode: 0, stdout: "disk 104857600 52428800\ndata 1024\n", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("cat >")) {
          if (cmd.includes("exit 8") && scaleFile !== undefined) {
            return { exitCode: 8, stdout: "", stderr: "exists" };
          }
          scaleFile = opts?.input;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("rm -f")) {
          scaleFile = undefined;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("if [ -f")) {
          return { exitCode: 0, stdout: scaleFile ?? "", stderr: "" };
        }
        if (
          cmd.includes("opscrew-shop_files:/data") &&
          cmd.includes("find /data") &&
          failFilesRestores > 0
        ) {
          failFilesRestores -= 1;
          return { exitCode: 11, stdout: "", stderr: "extraction failed" };
        }
        if (cmd.includes("about.json.tmp")) {
          abouts.push(opts?.input?.trim() ?? "");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("for d in ") && cmd.includes("about.json")) {
          return { exitCode: 0, stdout: `${abouts.join("\n")}\n`, stderr: "" };
        }
        if (cmd.includes("ContainerSpec.Image")) {
          const stdout = `image app ghcr.io/acme/shop@sha256:${"a".repeat(64)}\n`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        if (cmd.includes("docker service inspect"))
          return { exitCode: 0, stdout: `${live.app}\n`, stderr: "" };
        const scaleMatch = /opscrew-shop_app=(\d+)/.exec(cmd);
        if (scaleMatch?.[1] !== undefined) {
          live.app = Number.parseInt(scaleMatch[1], 10);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("docker service ps"))
          return { exitCode: 0, stdout: "Shutdown 1s ago\n", stderr: "" };
        if (cmd.includes("information_schema.tables"))
          return { exitCode: 0, stdout: drillCountStdout, stderr: "", ...drillEnd };
        if (cmd.includes(" tar -t")) return { exitCode: 0, stdout: "", stderr: "", ...tarEnd };
        if (cmd.includes("stat -c %s")) return { exitCode: 0, stdout: "1024\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const services = { remote: () => remote, github: null };

    const taken = await takeSnapshot(deps, { services });
    expect(taken.services.map((s) => s.name)).toEqual(
      expect.arrayContaining(["db", "sqlite", "files"]),
    );

    // 1. S1: `files` fails mid-restore, and so does putting its copy back -> records `# partial-volumes=files` and keeps app=0.
    failFilesRestores = 2;
    await expect(
      restoreSnapshot(deps, taken.id, { only: "files", services }),
    ).rejects.toBeInstanceOf(SwarmVolumePartialRestoreError);
    expect(live.app).toBe(0);
    expect(scaleFile).toContain("# status=partial-restore");
    expect(scaleFile).toContain("# partial-volumes=files");

    // 2. S1: restoring unrelated `--only sqlite` MUST refuse immediately, naming `files`, keeping app=0!
    await expect(restoreSnapshot(deps, taken.id, { only: "sqlite", services })).rejects.toThrow(
      /files.*partially restored/i,
    );
    expect(live.app).toBe(0);
    expect(scaleFile).toContain("# partial-volumes=files");

    // 3. S1: restoring `--only files` succeeds, clears record, releases hold, and brings app back to 2!
    await restoreSnapshot(deps, taken.id, { only: "files", services });
    expect(live.app).toBe(2);
    expect(scaleFile).toBeUndefined();
    expect(holdFile).toBeUndefined();

    // 4. S1: 2 partial volumes (`files` and `sqlite`) -> restoring 1 leaves the other in `# partial-volumes` and keeps app=0 until BOTH finish!
    scaleFile = serializeSwarmScaleRecord({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:00:00.000Z",
      reason: "restore",
      status: "partial-restore",
      partialVolumes: ["files", "sqlite"],
      services: { app: 2 },
    });
    holdFile = "opscrew-swarm-scale-shop";
    live.app = 0;

    await restoreSnapshot(deps, taken.id, { only: "sqlite", services });
    expect(live.app).toBe(0);
    // The restore worked, but the app is still stopped: the user is told so, and what to run.
    const told = deps.reporter.text();
    expect(told).toContain("The app stays stopped, because an earlier restore stopped partway");
    expect(told).toContain("--only files");
    expect(scaleFile).toContain("# status=partial-restore");
    expect(scaleFile).toContain("# partial-volumes=files");
    expect(scaleFile).not.toContain("sqlite");
    expect(holdFile).toBeDefined();

    await restoreSnapshot(deps, taken.id, { only: "files", services });
    expect(live.app).toBe(2);
    expect(scaleFile).toBeUndefined();
    expect(holdFile).toBeUndefined();

    // A queue can't be put back on a Swarm yet: alone it is refused before anything changes, and a
    // full restore leaves it as it is, says so, and doesn't list it as restored.
    await expect(restoreSnapshot(deps, taken.id, { only: "jobs", services })).rejects.toThrow(
      'Restoring valkey queue service "jobs"',
    );
    expect(scaleFile).toBeUndefined();
    expect(live.app).toBe(2);
    const full = await restoreSnapshot(deps, taken.id, { services });
    expect(full.services.map((s) => s.name)).toEqual(expect.arrayContaining(["db", "files"]));
    expect(full.services.map((s) => s.name)).not.toContain("jobs");
    expect(deps.reporter.text()).toContain('Left the queue "jobs" as it is');

    // 5. S2: manual Own Swarm drill MUST fail on "0", "", and "ERR" (only strictly > 0 passes).
    for (const bad of ["0\n", "\n", "ERR\n"]) {
      drillCountStdout = bad;
      const badDrill = await drillSnapshot(deps, taken.id, { only: "db", services });
      expect(badDrill.outcome, `manual drill with stdout=${JSON.stringify(bad)}`).toBe(
        "not-restored",
      );
    }
    drillCountStdout = "5\n";
    const okDrill = await drillSnapshot(deps, taken.id, { only: "db", services });
    expect(okDrill.outcome).toBe("healthy");

    // 6. Every copy that is bad is named, beside what else the drill found.
    const archived =
      "The copies of sqlite and files can be read as archives; the drill restored none of them.";
    const unread = "sqlite can't be read as an archive; files can't be read as an archive. ";
    drillEnd = { exitCode: 1 };
    const bad = await drillSnapshot(deps, taken.id, { services });
    expect(bad.summary).toContain(`The snapshot ${taken.id} did not pass: db did not restore. `);
    expect(bad.summary).toContain(archived);
    tarEnd = { exitCode: 1 };
    const both = await drillSnapshot(deps, taken.id, { services });
    expect(both).toMatchObject({ outcome: "not-restored", reason: "db" });
    expect(both.summary).toContain(`db did not restore; ${unread}`);
    expect(both.summary).not.toContain(archived);
    drillEnd = { exitCode: 77 };
    const unstarted = await drillSnapshot(deps, taken.id, { services });
    expect(unstarted).toMatchObject({ outcome: "not-restored", reason: "sqlite" });
    expect(unstarted.summary).toContain("since the drill's container did not start: db.");
    drillEnd = {};
    const files = await drillSnapshot(deps, taken.id, { services });
    expect(files.summary).toContain(`did not pass: ${unread}`);
    expect(files.summary).toContain("Restored: db with 5 tables.");
    tarEnd = {};

    // 7. A lost connection or a drill cut at its limit says nothing about the snapshot.
    const said = deps.reporter.text().length;
    for (const [end, words] of [
      [{ exitCode: 255 }, "stopped answering over SSH during the drill of db"],
      [{ exitCode: 124, timedOut: true }, "The drill of db did not end within 10 minutes"],
    ] as const) {
      drillEnd = end;
      const error = await drillSnapshot(deps, taken.id, { services }).catch((e: Error) => e);
      expect(error).toMatchObject({ code: "COMMAND_FAILED" });
      expect((error as Error).message).toContain(words);
      expect((error as Error).message).toContain("says nothing about the snapshot");
    }
    expect(deps.reporter.text().slice(said)).not.toContain("did not pass");
    // Beyond the parts it had found bad by then.
    drillEnd = { exitCode: 1 };
    tarEnd = { exitCode: 255 };
    const cut = await drillSnapshot(deps, taken.id, { services }).catch((e: Error) => e);
    expect(cut).toMatchObject({ code: "COMMAND_FAILED" });
    expect((cut as Error).message).toContain("over SSH during the drill of sqlite");
    expect((cut as Error).message).toContain(`${taken.id} is bad, since db did not restore.`);
    expect((cut as Error).message).not.toContain("says nothing");
  });
});
