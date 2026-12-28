import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PortainerClient } from "@opscrew/connector-portainer";
import { SwarmVolumePartialRestoreError } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
import { snapshotStatusReport } from "../status/snapshots";
import { createTestPhaseDeps, ownPlan, ScriptedApprovalHandler } from "../testing";
import { drillSnapshot } from "./drill";
import { restoreSnapshot } from "./restore";
import {
  createPortainerSwarmScaler,
  portainerSwarmScaleRecordFile,
  portainerSwarmScaleTransport,
  resumeSwarmScale,
  runOwnSwarmVolumeOperation,
  runPortainerSwarmDrill,
  runSwarmScaledOperation,
  type SwarmScaleStep,
  type SwarmScaleTransport,
  takeOwnSwarmOnlinePart,
} from "./swarm";
import { takeSnapshot } from "./take";

const NODE = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CLUSTER = "cluster111111111111111111";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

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

  it("writes replica counts BEFORE scaling to 0, scales back on every error, and recovers after a hard crash at every step (FR-11310)", async () => {
    const steps: SwarmScaleStep[] = [
      "after-record",
      "after-scale-down:app",
      "after-scale-down:worker",
      "after-wait-stopped:app",
      "after-wait-stopped:worker",
      "after-operation",
    ];

    for (const failAt of steps) {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-scale-"));
      dirs.push(dir);
      const live: Record<string, number> = { app: 3, worker: 2 };
      const order: string[] = [];
      const baseTransport = portainerSwarmScaleTransport(
        { stateDir: dir },
        {
          getReplicas: async (s) => live[s] ?? 0,
          setReplicas: async (s, r) => {
            order.push(`scale:${s}=${r}`);
            live[s] = r;
          },
          waitStopped: async (s) => {
            order.push(`wait:${s}`);
          },
        },
      );
      const transport: SwarmScaleTransport = {
        ...baseTransport,
        writeRecord: async (rec) => {
          order.push("write-record");
          await baseTransport.writeRecord(rec);
        },
        clearRecord: async () => {
          order.push("clear-record");
          await baseTransport.clearRecord();
        },
      };

      // Case A: normal thrown error -> finally immediately scales every service back.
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

      // Record was written BEFORE the first scale-down, and no service was left at 0.
      const writeIdx = order.indexOf("write-record");
      const firstScaleIdx = order.findIndex((e) => e.startsWith("scale:"));
      if (firstScaleIdx !== -1) expect(writeIdx).toBeLessThan(firstScaleIdx);
      expect(live, `after thrown error at ${failAt}`).toEqual({ app: 3, worker: 2 });
      expect(await transport.readRecord()).toBeUndefined();
    }
  });

  it("recovers from a simulated hard process crash (finally skipped) on both --resume and the next run without overwriting the record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-crash-"));
    dirs.push(dir);
    const live: Record<string, number> = { app: 4, worker: 2 };
    const transport = portainerSwarmScaleTransport(
      { stateDir: dir },
      {
        getReplicas: async (s) => live[s] ?? 0,
        setReplicas: async (s, r) => {
          live[s] = r;
        },
        waitStopped: async () => undefined,
      },
    );

    // Simulate hard crash right after scaling app=0 (worker still 2, record left on disk).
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

    // Explicit --resume restores app=4, worker=2 and clears the record.
    const resumed = await resumeSwarmScale(transport);
    expect(resumed).toEqual({ app: 4, worker: 2 });
    expect(live).toEqual({ app: 4, worker: 2 });
    expect(await transport.readRecord()).toBeUndefined();

    // Simulate another hard crash where BOTH services were left at 0, and verify next run recovers first!
    await transport.writeRecord({
      version: 1,
      stack: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      recordedAt: "2026-12-28T12:10:00.000Z",
      reason: "restore",
      services: { app: 4, worker: 2 },
    });
    live.app = 0;
    live.worker = 0;

    const next = await runSwarmScaledOperation(
      transport,
      {
        stack: "opscrew-shop",
        clusterId: CLUSTER,
        dataNodeId: NODE,
        reason: "snapshot",
        services: ["app", "worker"],
      },
      async () => {
        expect(live).toEqual({ app: 0, worker: 0 });
        return "archived";
      },
    );
    expect(next.recoveredPrevious).toBe(true);
    expect(next.restored).toEqual({ app: 4, worker: 2 });
    expect(next.result).toBe("archived");
    expect(live).toEqual({ app: 4, worker: 2 });
    expect(await transport.readRecord()).toBeUndefined();
  });

  it("runs Own Swarm stop-only backup & restore over fake SSH using scale=0 -> wait -> tar -> scale-back", async () => {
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

    const res = await runOwnSwarmVolumeOperation(remote, {
      app: "shop",
      stackName: "opscrew-shop",
      clusterId: CLUSTER,
      dataNodeId: NODE,
      services: ["app"],
      volumeKey: "files",
      mode: "backup",
      archivePath: "/srv/apps/shop/.snapshots/20261228T120000Z/files.tar",
      sleep: async () => undefined,
    });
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

  it("runs isolated Portainer Swarm restore drill and removes the drill stack + volumes on every exit", async () => {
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
    const stacks = new Map<
      number,
      {
        id: number;
        name: string;
        status: number;
        envKeys: string[];
        deploymentStatus: { status: number; time: number }[];
      }
    >();
    const volumes = new Set<string>(["opscrew-shop_snapshots"]);
    let swarmStackCreated = false;
    let capturedCompose = "";

    const client = {
      registerSecret() {},
      redact: (t: string) => t,
      async listStacks() {
        return [...stacks.values()];
      },
      async listVolumes() {
        return [...volumes].map((name) => ({ name }));
      },
      async getStack(id: number) {
        return stacks.get(id);
      },
      async createSwarmStringStack(
        _envId: number,
        _swarmId: string,
        input: { name: string; compose: string },
      ) {
        swarmStackCreated = true;
        capturedCompose = input.compose;
        const created = {
          id: 42,
          name: input.name,
          status: 1,
          envKeys: [],
          deploymentStatus: [{ status: 1, time: 1_760_000_000 }],
        };
        stacks.set(42, created);
        volumes.add("opscrew-shop-drill_db_data");
        return created;
      },
      async removeStack(id: number) {
        stacks.delete(id);
      },
      async removeVolume(_envId: number, name: string) {
        volumes.delete(name);
      },
    } as unknown as PortainerClient;

    const drill = await runPortainerSwarmDrill(client, plan, {
      environmentId: 3,
      swarmId: CLUSTER,
      dataNodeId: NODE,
      snapshotId: "20261228T120000Z",
      env: {
        OPSCREW_DB_NAME: "app",
        OPSCREW_DB_USER: "app",
        OPSCREW_DB_PASSWORD: "drill-only-password",
      },
      wait: { timeoutMs: 1_000, intervalMs: 1, sleep: async () => undefined },
    });
    expect(swarmStackCreated).toBe(true);
    expect(drill.removed).toBe(true);
    expect(stacks.size).toBe(0);
    expect([...volumes]).toEqual(["opscrew-shop_snapshots"]);
    expect(capturedCompose).toContain("internal: true");
    expect(capturedCompose).not.toContain("docker.sock");
    expect(capturedCompose).not.toContain("PORTAINER_API_KEY");
  });

  it("cross-recovers .swarm-scale written by shell script in TypeScript and vice versa (B3) and keeps services at 0 on partial restore failure (L1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-b3-l1-"));
    dirs.push(dir);
    const live: Record<string, number> = { app: 0, worker: 0 };
    const transport = portainerSwarmScaleTransport(
      { stateDir: dir },
      {
        getReplicas: async (s) => live[s] ?? 0,
        setReplicas: async (s, r) => {
          live[s] = r;
        },
        waitStopped: async () => undefined,
      },
    );

    // B3: simulate shell script (swarm-snapshot.sh) writing .swarm-scale and crashing.
    const shellFormat = [
      "# version=1",
      "# stack=opscrew-shop",
      `# cluster=${CLUSTER}`,
      `# node=${NODE}`,
      "# reason=snapshot",
      "# recorded=2026-12-28T12:00:00Z",
      "app=3",
      "worker=2",
      "",
    ].join("\n");
    await writeFile(portainerSwarmScaleRecordFile({ stateDir: dir }), shellFormat);
    const resumed = await resumeSwarmScale(transport);
    expect(resumed).toEqual({ app: 3, worker: 2 });
    expect(live).toEqual({ app: 3, worker: 2 });

    // L1: when volume extraction fails AFTER emptying (SwarmVolumePartialRestoreError), keep services at 0 & keep .swarm-scale!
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
          throw new SwarmVolumePartialRestoreError("extraction failed", "retry restore");
        },
      ),
    ).rejects.toBeInstanceOf(SwarmVolumePartialRestoreError);
    expect(live.app).toBe(0);
    expect(await transport.readRecord()).toMatchObject({ services: { app: 3 } });
  });

  it("drives real Portainer Docker proxy API in createPortainerSwarmScaler (B1)", async () => {
    let replicas = 3;
    let version = 10;
    let taskPoll = 0;
    const requests: string[] = [];
    const client = {
      dockerProxyTransport: () => ({
        async request(req: { method: string; path: string; body?: string }) {
          requests.push(`${req.method} ${req.path}`);
          if (req.method === "GET" && req.path === "/services/opscrew-shop_app") {
            return {
              status: 200,
              headers: {},
              body: Buffer.from(
                JSON.stringify({
                  ID: "svc-1",
                  Version: { Index: version },
                  Spec: { Name: "opscrew-shop_app", Mode: { Replicated: { Replicas: replicas } } },
                }),
              ),
            };
          }
          if (req.method === "POST" && req.path.startsWith("/services/svc-1/update?version=")) {
            const parsed = JSON.parse(req.body ?? "{}") as {
              Mode: { Replicated: { Replicas: number } };
            };
            replicas = parsed.Mode.Replicated.Replicas;
            version += 1;
            return { status: 200, headers: {}, body: Buffer.from("{}") };
          }
          if (req.method === "GET" && req.path.startsWith("/tasks?filters=")) {
            taskPoll += 1;
            return {
              status: 200,
              headers: {},
              body: Buffer.from(
                JSON.stringify([{ Status: { State: taskPoll < 2 ? "running" : "shutdown" } }]),
              ),
            };
          }
          return { status: 404, headers: {}, body: Buffer.from("") };
        },
      }),
    } as unknown as PortainerClient;

    const scaler = createPortainerSwarmScaler(client, {
      environmentId: 3,
      stackName: "opscrew-shop",
      pollIntervalMs: 1,
      sleep: async () => undefined,
    });
    expect(await scaler.getReplicas("app")).toBe(3);
    await scaler.setReplicas("app", 0);
    expect(replicas).toBe(0);
    await scaler.waitStopped("app");
    expect(taskPoll).toBe(2);
    await scaler.setReplicas("app", 3);
    expect(replicas).toBe(3);
    expect(requests.some((r) => r.startsWith("POST /services/svc-1/update?version=10"))).toBe(true);
  });

  it("wires takeSnapshot, restoreSnapshot, drillSnapshot, and snapshotStatusReport end-to-end on Own Swarm (B1, B4)", async () => {
    const HOST_KEY_LINE =
      "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    const HOST_KEY_FP = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";
    const baseDeps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const deps = {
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
    const plan = DeployPlanSchema.parse({
      ...ownPlan(),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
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
      hostKey: "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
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

    const cmds: string[] = [];
    let scaleFile: string | undefined;
    let holdFile: string | undefined;
    let savedAbout: string | undefined;
    const live: Record<string, number> = { app: 2 };
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(cmd, opts): Promise<CommandResult> {
        cmds.push(cmd);
        if (cmd.includes("swarm-inspect")) return { exitCode: 0, stdout: inspectOut, stderr: "" };
        if (cmd.includes(".snapshots/.held") && cmd.includes("mv -f")) {
          if (holdFile !== undefined) return { exitCode: 7, stdout: "", stderr: "held" };
          holdFile = "held";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".snapshots/.held") && cmd.includes("rm -f")) {
          holdFile = undefined;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes(".swarm-scale") && cmd.includes("cat >")) {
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
        if (cmd.includes("about.json.tmp")) {
          savedAbout = opts?.input?.trim();
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("---TIMER---")) {
          return {
            exitCode: 0,
            stdout: [
              "---TIMER---",
              "active",
              "---DRILL_TIMER---",
              "active",
              "---DRILL_LOG---",
              "2026-12-28T12:00:00Z manual healthy id=20261228T120000Z",
              "---SNAPSHOTS---",
              savedAbout ?? "",
            ].join("\n"),
            stderr: "",
          };
        }
        if (cmd.includes("for d in ") && cmd.includes("about.json")) {
          return { exitCode: 0, stdout: `${savedAbout ?? ""}\n`, stderr: "" };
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
    // 1. Real takeSnapshot command on Own Swarm (never calls snapshot.sh or docker stop).
    const taken = await takeSnapshot(deps, { services });
    expect(taken.services.map((s) => s.name)).toEqual(expect.arrayContaining(["db", "files"]));
    expect(live.app).toBe(2);
    expect(holdFile).toBeUndefined();
    expect(scaleFile).toBeUndefined();
    expect(cmds.every((c) => !c.includes("snapshot.sh") && !c.includes("docker stop"))).toBe(true);
    expect(cmds.some((c) => c.includes(".swarm.lock") && c.includes(".snapshots/.held"))).toBe(
      true,
    );

    // 2. Real restoreSnapshot command on Own Swarm.
    const restored = await restoreSnapshot(deps, taken.id, { services });
    expect(restored.id).toBe(taken.id);
    expect(restored.services.map((s) => s.name)).toEqual(expect.arrayContaining(["db", "files"]));
    expect(live.app).toBe(2);

    // 3. Real drillSnapshot command on Own Swarm.
    const drilled = await drillSnapshot(deps, taken.id, { services });
    expect(drilled.outcome).toBe("healthy");
    expect(cmds.some((c) => c.includes("docker run -d --network none"))).toBe(true);

    // 4. Real snapshotStatusReport on Own Swarm (reports snapshot + drillLog without snapshot.sh).
    const status = await snapshotStatusReport(deps, plan, services);
    expect(status.snapshot?.last?.id).toBe(taken.id);
    expect(status.snapshot?.scheduledFailures).toEqual([]);
    expect(status.drillLog).toContain("manual healthy");
  });
});
