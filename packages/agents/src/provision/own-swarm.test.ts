import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ApprovalRecord,
  ApprovalRequest,
  CommandResult,
  RemoteExec,
} from "@opscrew/contracts";
import { Redactor, resolveProjectPaths } from "@opscrew/core";
import { DeployPlanSchema, parseArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { requireDataEncryptionSupported } from "../design/data-encryption";
import { withDesignedSnapshots } from "../design/snapshots";
import { destroyOwnSwarm } from "../destroy/own-swarm";
import { ownSwarmDrift } from "../drift/own-swarm";
import { answersToOwnServer } from "../interview/own-server";
import { readOwnSwarmPin, recordOwnSwarmPin } from "../own/swarm";
import { recordOwnServer } from "../shared";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { provisionOwnSwarm } from "./own-swarm";

const NODE_A = "aaaaaaaaaaaaaaaaaaaaaaaaa";
const NODE_B = "bbbbbbbbbbbbbbbbbbbbbbbbb";
const CLUSTER_1 = "cluster-11111111111111111";
const HOST_KEY_LINE =
  "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const HOST_KEY_FP = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

const PLAN_FIXTURE = new URL("../../../plan-schema/src/__fixtures__/plan.yaml", import.meta.url);

function swarmInspectStdout(opts: {
  active?: boolean;
  controlAvailable?: boolean;
  clusterId?: string;
  nodeId?: string;
  managers?: number;
  nodes?: number;
  stacks?: { Name: string; Services: number }[];
  services?: { ID: string; Name: string; Replicas: string; Ports: string }[];
}): string {
  const swarm = {
    LocalNodeState: opts.active === false ? "inactive" : "active",
    ControlAvailable: opts.controlAvailable ?? true,
    NodeID: opts.nodeId ?? NODE_A,
    Nodes: opts.nodes ?? 1,
    Managers: opts.managers ?? 1,
    Cluster: { ID: opts.clusterId ?? CLUSTER_1 },
  };
  return [
    "---OPSCREW_SWARM_INFO---",
    JSON.stringify(swarm),
    "---OPSCREW_SWARM_STACKS---",
    ...(opts.stacks ?? []).map((s) => JSON.stringify(s)),
    "---OPSCREW_SWARM_SERVICES---",
    ...(opts.services ?? []).map((s) => JSON.stringify(s)),
    "",
  ].join("\n");
}

function makeFakeRemote(inspectOut: string): {
  remote: RemoteExec;
  calls: { cmd: string; input?: string }[];
} {
  const calls: { cmd: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.10",
    async run(command, options): Promise<CommandResult> {
      calls.push({
        cmd: command,
        ...(options?.input !== undefined ? { input: options.input } : {}),
      });
      if (command.includes("swarm-inspect")) {
        return { exitCode: 0, stdout: inspectOut, stderr: "", timedOut: false };
      }
      if (command.includes("id -u")) {
        return { exitCode: 0, stdout: "0\n", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
  return { remote, calls };
}

async function makeDeps(dir: string, approve = true): Promise<PhaseDeps> {
  const paths = resolveProjectPaths(dir);
  const redactor = new Redactor();
  const audit = { append: async () => {} } as unknown as PhaseDeps["audit"];
  await recordOwnServer(paths, {
    host: "203.0.113.10",
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
    serve: "dns-only",
    hostKey: HOST_KEY_FP,
    swarm: true,
  });
  return {
    paths,
    redactor,
    audit,
    clock: { now: () => new Date("2026-12-14T00:00:00Z") },
    interactive: true,
    approvals: {
      async request(req: ApprovalRequest): Promise<ApprovalRecord> {
        return {
          id: "test-approval",
          kind: req.kind,
          title: req.title,
          approved: approve,
          approver: "test",
          decidedAt: "2026-12-14T00:00:00Z",
          ...(req.planHash !== undefined ? { planHash: req.planHash } : {}),
          ...(approve ? {} : { reason: "refused" }),
        };
      },
    } as unknown as PhaseDeps["approvals"],
    reporter: {
      step() {},
      info() {},
      warn() {},
      success() {},
      error() {},
    },
    env: {},
    fetch: globalThis.fetch,
    state: {} as PhaseDeps["state"],
    costs: {} as PhaseDeps["costs"],
    version: "0.2.15",
    runner: {
      async run(cmd, args) {
        if (cmd === "ssh-keyscan") {
          return {
            exitCode: 0,
            stdout: `${HOST_KEY_LINE}\n`,
            stderr: "",
            timedOut: false,
          };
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

async function makeOwnSwarmPlan() {
  const base = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "plan.yaml");
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, env: [] },
    dns: { ...base.dns, proxied: false },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
      swarm: true,
    },
    deploy: { ...base.deploy, snapshots: false },
  });
}

describe("own Swarm lifecycle: interview, design, provision, verify, drift, destroy (T7507 / ADR 0045)", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses server.swarm in interview and refuses server.swarm with server.home", () => {
    const ok = answersToOwnServer(
      {
        values: {
          host: "203.0.113.10",
          home: "no",
          port: "22",
          user: "root",
          key: "agent",
          reachable: "yes",
          serve: "dns-only",
          swarm: "yes",
        },
        unknown: [],
      },
      { cloudflareDomain: false },
    );
    expect(ok.swarm).toBe(true);

    expect(() =>
      answersToOwnServer(
        {
          values: {
            host: "192.168.1.50",
            home: "yes",
            port: "22",
            user: "root",
            key: "agent",
            serve: "dns-only",
            swarm: "yes",
          },
          unknown: [],
        },
        { cloudflareDomain: false },
      ),
    ).toThrow(/server\.swarm/i);
  });

  it("design disables snapshots and refuses dataEncryption on own Swarm", async () => {
    const plan = await makeOwnSwarmPlan();
    const withSnaps = withDesignedSnapshots(plan, undefined, { dataCriticality: "important" });
    expect(withSnaps.deploy.snapshots).toBe(false);
    expect(withSnaps.snapshots).toBeUndefined();

    expect(() =>
      requireDataEncryptionSupported({
        provider: "own",
        swarm: true,
        services: [],
      }),
    ).toThrow(/Docker Swarm on your own server/i);
  });

  it("provisions with --plan-only then applies, streams secrets via stdin, and records .opscrew/own-swarm.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-life-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({ managers: 3, nodes: 3 }));

    const preview = await provisionOwnSwarm(deps, plan, {
      planOnly: true,
      services: { own: { remote: () => remote } },
    });
    expect(preview.applied).toBe(false);
    expect(preview.stackPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();

    const applied = await provisionOwnSwarm(deps, plan, {
      approveHashes: [preview.stackPlanHash ?? ""],
      services: { own: { remote: () => remote } },
    });
    expect(applied.applied).toBe(true);
    expect(applied.stackApplied).toBe(true);
    expect(await readOwnSwarmPin(deps.paths)).toEqual({
      clusterId: CLUSTER_1,
      dataNodeId: NODE_A,
    });
    const deployCall = calls.find((c) => c.cmd.includes("swarm-deploy"));
    expect(deployCall).toBeDefined();
    expect(deployCall?.input).toBeDefined();
    expect(deployCall?.cmd).not.toContain("POSTGRES_PASSWORD=");
  });

  it("refuses provision when SSH reaches a different manager node than the recorded data-node pin (L1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-pin-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const { remote } = makeFakeRemote(swarmInspectStdout({ nodeId: NODE_B }));
    await expect(
      provisionOwnSwarm(deps, plan, { services: { own: { remote: () => remote } } }),
    ).rejects.toThrow(/never moves the app's data/i);
  });

  it("verifies healthy and unhealthy Swarm stacks and detects drift", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-vd-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const healthyRemote = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 2 }],
        services: [
          { ID: "s1", Name: `opscrew-${plan.app.name}_app`, Replicas: "1/1", Ports: "" },
          {
            ID: "s2",
            Name: `opscrew-${plan.app.name}_caddy`,
            Replicas: "1/1",
            Ports: "*:80->80/tcp",
          },
        ],
      }),
    ).remote;

    const checks = await verifyOwnSwarmStack(deps, plan, { own: { remote: () => healthyRemote } });
    expect(checks.every((c) => c.status === "pass")).toBe(true);

    const cleanDrift = await ownSwarmDrift(deps, plan, {
      services: { own: { remote: () => healthyRemote } },
    });
    expect(cleanDrift.clean).toBe(true);

    const driftedRemote = makeFakeRemote(
      swarmInspectStdout({
        nodeId: NODE_B,
        stacks: [],
        services: [],
      }),
    ).remote;
    const dirtyDrift = await ownSwarmDrift(deps, plan, {
      services: { own: { remote: () => driftedRemote } },
    });
    expect(dirtyDrift.clean).toBe(false);
    expect(dirtyDrift.host?.differences.some((d) => d.area === "record")).toBe(true);
    expect(dirtyDrift.host?.differences.some((d) => d.area === "app")).toBe(true);
  });

  it("destroys the Swarm stack with typed confirmation and cleans up .opscrew/own-swarm.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-rm-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const { remote, calls } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 2 }],
      }),
    );

    const result = await destroyOwnSwarm(deps, plan, {
      services: { own: { remote: () => remote } },
    });
    expect(result.stackPlan).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.some((c) => c.cmd.includes("swarm-remove"))).toBe(true);
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();
  });

  it("refuses destroy when approval is declined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-deny-"));
    dirs.push(dir);
    const deps = await makeDeps(dir, false);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const { remote, calls } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 2 }],
      }),
    );

    await expect(
      destroyOwnSwarm(deps, plan, { services: { own: { remote: () => remote } } }),
    ).rejects.toThrow(/not approved/i);
    expect(calls.some((c) => c.cmd.includes("swarm-remove"))).toBe(false);
  });
});
