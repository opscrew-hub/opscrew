import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ApprovalRecord,
  ApprovalRequest,
  CommandResult,
  RemoteExec,
} from "@opscrew/contracts";
import { type OpsCrewError, Redactor, resolveProjectPaths } from "@opscrew/core";
import { serviceSpec } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, parseArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { requireDataEncryptionSupported } from "../design/data-encryption";
import { withDesignedSnapshots } from "../design/snapshots";
import { destroyOwnSwarm } from "../destroy/own-swarm";
import { ownSwarmDrift } from "../drift/own-swarm";
import { answersToOwnServer } from "../interview/own-server";
import {
  readOwnSwarmPin,
  recordOwnSwarmPin,
  requireNoOwnSwarmPin,
  requireNoOwnSwarmStackOnHost,
} from "../own/swarm";
import { recordOwnServer } from "../shared";
import { changeGenerated } from "../shared/app-secrets";
import { writeAppValues } from "../values/record";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { followingPlans } from "./more-plans";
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
  composeLines?: string[];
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
    ...(opts.composeLines === undefined
      ? []
      : ["---OPSCREW_SWARM_COMPOSE---", ...opts.composeLines]),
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
    ).toThrow(/Docker Swarm/i);
  });

  /** The stack's environment as the last deploy sent it, by name. */
  const sent = (calls: { cmd: string; input?: string }[]) =>
    Object.fromEntries(
      (calls.findLast(({ cmd }) => cmd.includes("swarm-deploy"))?.input ?? "")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [name = "", value = ""] = line.split("\t");
          return [name, Buffer.from(value, "base64").toString("utf8")];
        }),
    );
  const PASSWORD = "OPSCREW_DB_PASSWORD";

  /**
   * Provisions `plan` onto a Swarm whose stack runs `services` (each one's environment by name; an
   * empty listing with `true`), and answers what the deploy sent.
   */
  async function deployed(
    deps: PhaseDeps,
    plan: DeployPlan,
    services: Record<string, Record<string, string>> | boolean,
  ) {
    const stack = `opscrew-${plan.app.name}`;
    const stacks = services === false ? [] : [{ Name: stack, Services: 2 }];
    if (services !== false) {
      await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    }
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({ stacks }));
    const inspected: RemoteExec = {
      ...remote,
      run: async (command, options) => {
        const answer = await remote.run(command, options);
        if (!command.includes("swarm-service-env")) return answer;
        const lines = Object.entries(typeof services === "boolean" ? {} : services).map(
          ([name, env]) =>
            JSON.stringify({
              name: `${stack}_${name}`,
              env: Object.entries(env).map((one) => one.join("=")),
            }),
        );
        return { ...answer, stdout: lines.map((line) => `${line}\n`).join("") };
      },
    };
    await provisionOwnSwarm(deps, plan, { services: { own: { remote: () => inspected } } });
    return sent(calls);
  }

  /** The plan with `services` in place of its own, and `env` as the app's variables. */
  async function swarmPlanWith(
    kinds: readonly ("neo4j" | "kafka" | "redpanda")[],
    env: DeployPlan["app"]["env"] = [],
  ) {
    const base = await makeOwnSwarmPlan();
    return DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, env },
      services: kinds.map((kind) => {
        const { defaultVersion, memory, licence } = serviceSpec(kind);
        return {
          kind,
          name: kind,
          enabled: true,
          version: defaultVersion,
          memoryMb: memory.defaultMb,
          options: {},
          reason: "The app uses it.",
          licence: licence.id,
        };
      }),
    });
  }

  /** The error `work` stopped with, once nothing was asked. */
  async function stopped(deps: PhaseDeps, work: () => Promise<unknown>): Promise<OpsCrewError> {
    const asked: string[] = [];
    const { approvals } = deps;
    deps.approvals = {
      request: async (request: ApprovalRequest) => {
        asked.push(request.title);
        return approvals.request(request);
      },
    } as unknown as PhaseDeps["approvals"];
    const error = await work().then(
      () => new Error("it went on"),
      (e: unknown) => e as Error,
    );
    deps.approvals = approvals;
    expect(error.message).toContain("Nothing was changed");
    expect(asked).toEqual([]);
    return error as OpsCrewError;
  }

  it("keeps a password within other text, and needs none the stack never uses (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-kinds-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    // Kafka without a login has a generated password that nothing reads.
    const plan = await swarmPlanWith(["neo4j", "kafka"]);
    const values = await deployed(deps, plan, {
      app: {},
      kafka: { KAFKA_NODE_ID: "1" },
      neo4j: { NEO4J_AUTH: "neo4j/the-running-one" },
    });
    expect(values.OPSCREW_SVC_NEO4J_PASSWORD).toBe("the-running-one");
  });

  it("never replaces a database's password, and says where to read it (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-other-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await swarmPlanWith(["neo4j"]);
    const run = (auth: string) => () =>
      deployed(deps, plan, { app: {}, neo4j: { NEO4J_AUTH: auth } });
    // Another value than this computer keeps.
    await changeGenerated(deps, () => ({ services: { neo4j: { password: "an-older-one" } } }));
    const other = await stopped(deps, run("neo4j/the-running-one"));
    expect(other.message).toContain("the password of neo4j");
    expect(other.hint).toContain(`docker service inspect opscrew-${plan.app.name}_neo4j`);
    expect(other.hint).toContain("NEO4J_AUTH");
    expect(other.hint).toContain("generated_values.json");
    expect(`${other.message}${other.hint}`).not.toMatch(/the-running-one|an-older-one/);
    // One nothing can read, and that this computer doesn't have.
    await rm(join(deps.paths.projectHomeDir, "generated_values.json"));
    const unread = await stopped(deps, run("other/form"));
    expect(unread.hint).toContain("NEO4J_AUTH");
  });

  it("makes the password of a login the plan turns on, and compares one it can't read (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-login-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await swarmPlanWith(["redpanda"]);
    for (const service of plan.services) service.options = { ...service.options, login: true };
    const values = await deployed(deps, plan, { app: {}, redpanda: { OTHER: "1" } });
    const made = values.OPSCREW_SVC_REDPANDA_PASSWORD ?? "";
    expect(made).toMatch(/.{20}/);
    // Neo4j's in a form of its own, with this computer's password in it, then with another.
    const graph = await swarmPlanWith(["neo4j"]);
    await changeGenerated(deps, () => ({ services: { neo4j: { password: made } } }));
    const run = (auth: string) => () =>
      deployed(deps, graph, { app: {}, neo4j: { NEO4J_AUTH: auth } });
    expect((await run(`other/${made}`)()).OPSCREW_SVC_NEO4J_PASSWORD).toBe(made);
    const other = await stopped(deps, run("other/form"));
    expect(other.message).toContain("other values of the password of neo4j");
    expect(other.hint).toContain("NEO4J_AUTH");
  });

  it("keeps the password of a service that left the plan, for when it comes back (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-left-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await swarmPlanWith(["neo4j", "kafka"]);
    const first = (await deployed(deps, plan, false)).OPSCREW_SVC_NEO4J_PASSWORD;
    await deployed(deps, await swarmPlanWith(["kafka"]), { app: {}, neo4j: {}, kafka: {} });
    const again = await deployed(deps, plan, { app: {}, kafka: {} });
    expect(again.OPSCREW_SVC_NEO4J_PASSWORD).toBe(first);
  });

  it("asks before it replaces the app's own secret by this computer's (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-own-"));
    dirs.push(dir);
    const [deps, refusing] = [await makeDeps(dir), await makeDeps(dir, false)];
    const env = [{ name: "SESSION_SECRET", secret: true, source: "generated" as const }];
    const plan = await swarmPlanWith([], env);
    await changeGenerated(deps, () => ({ env: { SESSION_SECRET: "this-computers" } }));
    const running = { app: { SESSION_SECRET: "the-running-one" } };
    await expect(deployed(refusing, plan, running)).rejects.toThrow(
      /SESSION_SECRET.*Nothing was changed/s,
    );
    const script = await makeDeps(dir);
    script.interactive = false;
    const error = await stopped(script, () => deployed(script, plan, running));
    expect(error.message).toContain("SESSION_SECRET");
    expect((await deployed(deps, plan, running)).SESSION_SECRET).toBe("this-computers");
  });

  it("takes the running value over where only the app's record has one (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-record-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const env = [{ name: "SESSION_SECRET", secret: true, source: "generated" as const }];
    const plan = await swarmPlanWith([], env);
    await writeAppValues(deps, plan, { app: { SESSION_SECRET: "from-the-record" }, build: {} });
    const running = { app: { SESSION_SECRET: "the-running-one" } };
    expect((await deployed(deps, plan, running)).SESSION_SECRET).toBe("the-running-one");
    // It is kept as generated now, and one the stack doesn't show stays the recorded one.
    expect((await deployed(deps, plan, running)).SESSION_SECRET).toBe("the-running-one");
    await rm(join(deps.paths.projectHomeDir, "generated_values.json"));
    expect((await deployed(deps, plan, false)).SESSION_SECRET).toBe("from-the-record");
  });

  it("reads the values file from the project's folder, as its guard does (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-file-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const env = [{ name: "SESSION_SECRET", secret: true, source: "generated" as const }];
    deps.env = { OPSCREW_APP_ENV_FILE: "production.env" };
    await writeFile(join(dir, "production.env"), "SESSION_SECRET=from-the-file\n");
    const plan = await swarmPlanWith([], env);
    expect((await deployed(deps, plan, false)).SESSION_SECRET).toBe("from-the-file");
  });

  it("sends the same generated values with every deploy (#580)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-again-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    const provision = (running: boolean, service?: Record<string, string>) =>
      deployed(deps, plan, running && service !== undefined ? { db: service } : running);
    const first = await provision(false);
    expect(first[PASSWORD]).toMatch(/.{20}/);
    expect(await provision(true)).toEqual(first);

    // An app of an earlier OpsCrew, which kept no value: the running stack has them.
    const file = join(deps.paths.projectHomeDir, "generated_values.json");
    await rm(file);
    const running = { POSTGRES_PASSWORD: first[PASSWORD] ?? "" };
    expect((await provision(true, running))[PASSWORD]).toBe(first[PASSWORD]);
    expect((await provision(true))[PASSWORD]).toBe(first[PASSWORD]);

    // Nothing says what the stack has.
    await rm(file);
    const error = (await provision(true).catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/password of db.*Nothing was changed/s);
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
    expect(preview.swarmPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(followingPlans(preview)).toEqual([]);
    expect(preview.planHash).toBeUndefined();
    expect(preview.stackPlanHash).toBeUndefined();
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();

    const applied = await provisionOwnSwarm(deps, plan, {
      approveHashes: [preview.swarmPlanHash ?? ""],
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

  it("stops a game on a manager with Docker 29.4.2, warns another app, and verify warns too (#653)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-docker-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const said: string[] = [];
    deps.reporter.warn = (message) => void said.push(message);
    const app = await makeOwnSwarmPlan();
    const game = DeployPlanSchema.parse({
      ...app,
      deploy: { ...app.deploy, strategy: "recreate" },
      gameServer: { runtime: "docker" },
    });
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const old: RemoteExec = {
      ...remote,
      run: async (command, options) => {
        const answer = await remote.run(command, options);
        return command.startsWith("docker version") ? { ...answer, stdout: "29.4.2\n" } : answer;
      },
    };
    const own = { remote: () => old };
    await expect(provisionOwnSwarm(deps, game, { services: { own } })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Your Docker Swarm manager runs Docker 29.4.2"),
    });
    expect(calls.some(({ cmd }) => cmd.includes("swarm-deploy"))).toBe(false);
    expect(said).toEqual([]);
    await provisionOwnSwarm(deps, app, { planOnly: true, services: { own } });
    expect(said).toContainEqual(
      expect.stringContaining("Your Docker Swarm manager runs Docker 29.4.2"),
    );
    // Its provision never updates Docker, so verify gives the command itself.
    expect(await verifyOwnSwarmStack(deps, game, { own })).toContainEqual(
      expect.objectContaining({
        id: "docker-32-bit",
        status: "warn",
        remediation: expect.stringContaining("--only-upgrade docker-ce"),
      }),
    );
  });

  it("says that a plan for a stack that runs deploys it again, only then", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-again-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const said: string[] = [];
    deps.reporter.info = (message) => void said.push(message);
    const plan = await makeOwnSwarmPlan();
    const again = "deploys it again, also when nothing changed since the last deploy";
    const show = async (stacks: { Name: string; Services: number }[]) => {
      said.length = 0;
      const { remote, calls } = makeFakeRemote(swarmInspectStdout({ stacks }));
      const result = await provisionOwnSwarm(deps, plan, {
        planOnly: true,
        services: { own: { remote: () => remote } },
      });
      expect(result.swarmPlanHash).toMatch(/^[0-9a-f]{64}$/);
      expect(calls.some((call) => call.cmd.includes("swarm-deploy"))).toBe(false);
      return said.join("\n");
    };

    expect(await show([])).not.toContain(again);
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    await changeGenerated(deps, () => ({ dbPassword: "the-running-one" }));
    expect(await show([{ Name: `opscrew-${plan.app.name}`, Services: 2 }])).toContain(again);
  });

  it("asks for the approval of a plan whose hash it was given too: the hash alone approves nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-asks-"));
    dirs.push(dir);
    const deps = await makeDeps(dir, false);
    const plan = await makeOwnSwarmPlan();
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const services = { own: { remote: () => remote } };
    const preview = await provisionOwnSwarm(deps, plan, { planOnly: true, services });
    await expect(
      provisionOwnSwarm(deps, plan, { approveHashes: [preview.swarmPlanHash ?? ""], services }),
    ).rejects.toThrow(/was not approved/);
    expect(calls.some((c) => c.cmd.includes("swarm-deploy"))).toBe(false);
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

  it("refuses destroy against an inactive Swarm or mismatched node WITHOUT deleting .opscrew/own-swarm.json (L1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-rm-guard-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const inactiveRemote = makeFakeRemote(
      swarmInspectStdout({ active: false, controlAvailable: false, stacks: [] }),
    ).remote;
    await expect(
      destroyOwnSwarm(deps, plan, { services: { own: { remote: () => inactiveRemote } } }),
    ).rejects.toThrow(/not active/i);
    expect(await readOwnSwarmPin(deps.paths)).toEqual({ clusterId: CLUSTER_1, dataNodeId: NODE_A });

    const wrongNodeRemote = makeFakeRemote(
      swarmInspectStdout({ nodeId: NODE_B, stacks: [] }),
    ).remote;
    await expect(
      destroyOwnSwarm(deps, plan, { services: { own: { remote: () => wrongNodeRemote } } }),
    ).rejects.toThrow(/never moves the app's data/i);
    expect(await readOwnSwarmPin(deps.paths)).toEqual({ clusterId: CLUSTER_1, dataNodeId: NODE_A });
  });

  it("refuses tunnel provision BEFORE approval when CLOUDFLARE_TUNNEL_TOKEN is missing, and --plan-only never mutates even with --approve", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-tunnel-"));
    dirs.push(dir);
    let approvalCalled = false;
    const deps = await makeDeps(dir);
    deps.approvals = {
      async request(req: ApprovalRequest): Promise<ApprovalRecord> {
        approvalCalled = true;
        return {
          id: "test-approval",
          kind: req.kind,
          title: req.title,
          approved: true,
          approver: "test",
          decidedAt: "2026-12-14T00:00:00Z",
        };
      },
    } as unknown as PhaseDeps["approvals"];

    const base = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "plan.yaml");
    const tunnelPlan = DeployPlanSchema.parse({
      ...base,
      dns: { ...base.dns, proxied: true },
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "tunnel",
        swarm: true,
      },
      deploy: { ...base.deploy, snapshots: false },
    });

    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    await expect(
      provisionOwnSwarm(deps, tunnelPlan, { services: { own: { remote: () => remote } } }),
    ).rejects.toThrow(/CLOUDFLARE_TUNNEL_TOKEN/);
    expect(approvalCalled).toBe(false);

    // Now test --plan-only with --approve still never mutates
    const publicPlan = await makeOwnSwarmPlan();
    const envFile = join(dir, ".env.prod");
    await writeFile(
      envFile,
      `${publicPlan.app.env.map((v) => `${v.name}=test-value`).join("\n")}\n`,
      "utf8",
    );
    deps.env.OPSCREW_APP_ENV_FILE = envFile;
    const first = await provisionOwnSwarm(deps, publicPlan, {
      planOnly: true,
      services: { own: { remote: () => remote } },
    });
    const second = await provisionOwnSwarm(deps, publicPlan, {
      planOnly: true,
      approveHashes: [first.swarmPlanHash ?? ""],
      services: { own: { remote: () => remote } },
    });
    expect(second.applied).toBe(false);
    expect(calls.some((c) => c.cmd.includes("swarm-deploy"))).toBe(false);
  });

  it("reports drift (clean: false) when .opscrew/own-swarm.json is missing while the stack exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-nopin-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    const { remote } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 1 }],
        services: [{ ID: "s1", Name: `opscrew-${plan.app.name}_app`, Replicas: "1/1", Ports: "" }],
      }),
    );
    const report = await ownSwarmDrift(deps, plan, { services: { own: { remote: () => remote } } });
    expect(report.clean).toBe(false);
    expect(report.host?.differences.some((d) => d.area === "record")).toBe(true);
  });

  it("refuses destroy when .opscrew/own-swarm.json is absent for an existing stack (N2) or on cluster-only mismatch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-unowned-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    const { remote, calls } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 1 }],
      }),
    );
    await expect(
      destroyOwnSwarm(deps, plan, { services: { own: { remote: () => remote } } }),
    ).rejects.toThrow(/not recorded as owned by OpsCrew/i);
    expect(calls.some((c) => c.cmd.includes("swarm-remove"))).toBe(false);

    // Cluster-only mismatch (same nodeId, different clusterId) must also refuse without deleting pin
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const otherCluster = makeFakeRemote(
      swarmInspectStdout({
        clusterId: "cluster-99999999999999999",
        nodeId: NODE_A,
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 1 }],
      }),
    ).remote;
    await expect(
      destroyOwnSwarm(deps, plan, { services: { own: { remote: () => otherCluster } } }),
    ).rejects.toThrow(
      `This app is pinned to Docker Swarm cluster ${CLUSTER_1}, but SSH now reaches cluster cluster-99999999999999999.`,
    );
    expect(await readOwnSwarmPin(deps.paths)).toEqual({ clusterId: CLUSTER_1, dataNodeId: NODE_A });
  });

  it("surfaces Swarm deploy preflight port conflicts in drift (N1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-ports-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const { remote } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [
          { Name: `opscrew-${plan.app.name}`, Services: 1 },
          { Name: "other-stack", Services: 1 },
        ],
        services: [
          { ID: "s1", Name: `opscrew-${plan.app.name}_app`, Replicas: "1/1", Ports: "" },
          { ID: "s2", Name: "other-stack_web", Replicas: "1/1", Ports: "*:80->80/tcp" },
        ],
      }),
    );
    const report = await ownSwarmDrift(deps, plan, { services: { own: { remote: () => remote } } });
    expect(report.clean).toBe(false);
    expect(report.host?.differences.some((d) => d.title.includes("ports-taken"))).toBe(true);
  });

  it("reports no ports-taken drift for the ports the app's own stack publishes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-own-ports-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const { remote } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 1 }],
        services: [
          {
            ID: "s1",
            Name: `opscrew-${plan.app.name}_app`,
            Replicas: "1/1",
            Ports: "*:80->80/tcp, *:443->443/tcp",
          },
        ],
      }),
    );
    const report = await ownSwarmDrift(deps, plan, { services: { own: { remote: () => remote } } });
    expect(report.host?.differences.some((d) => d.title.includes("ports-taken"))).toBe(false);
  });

  it("blocks app.single Swarm provision when Compose app runs in /srv/apps/<app>, without blocking non-single apps or drift (#623)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-single-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const singlePlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
    });
    const composeRunning = swarmInspectStdout({
      composeLines: [`/srv/apps/${base.app.name}|`],
    });
    const { remote: rSingle, calls: cSingle } = makeFakeRemote(composeRunning);
    await expect(
      provisionOwnSwarm(deps, singlePlan, {
        planOnly: true,
        services: { own: { remote: () => rSingle } },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(`/srv/apps/${base.app.name}`),
      hint: expect.stringMatching(/docker compose down.*without `-v`/),
    });
    expect(cSingle.some((c) => c.cmd.includes("swarm-deploy"))).toBe(false);

    // Without app.single, provision proceeds cleanly.
    const { remote: rPlain } = makeFakeRemote(composeRunning);
    const planned = await provisionOwnSwarm(deps, base, {
      planOnly: true,
      services: { own: { remote: () => rPlain } },
    });
    expect(planned.swarmPlanHash).toMatch(/^[a-f0-9]{64}$/);

    // Drift does not report compose-app-running even for app.single.
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const { remote: rDrift } = makeFakeRemote(
      swarmInspectStdout({
        stacks: [{ Name: `opscrew-${base.app.name}`, Services: 1 }],
        services: [{ ID: "s1", Name: `opscrew-${base.app.name}_app`, Replicas: "1/1", Ports: "" }],
        composeLines: [`/srv/apps/${base.app.name}|`],
      }),
    );
    const report = await ownSwarmDrift(deps, singlePlan, {
      services: { own: { remote: () => rDrift } },
    });
    expect(report.clean).toBe(true);
  });

  it("refuses switching an own server from Swarm back to Compose while a pin, Swarm stack, or manager stack-check failure remains (#623)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-to-compose-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = await makeOwnSwarmPlan();
    const stackName = `opscrew-${plan.app.name}`;
    const flags = " --env staging --app api";

    // No pin, no stack -> allowed.
    await expect(requireNoOwnSwarmPin(deps.paths, plan, flags)).resolves.toBeUndefined();
    expect(() =>
      requireNoOwnSwarmStackOnHost(plan, { docker: { swarm: false } } as never, flags),
    ).not.toThrow();

    // Local pin present -> refused before any change, naming --env/--app flags, switching back to
    // server.swarm: no before provision, waiting on docker ps, and warning Compose starts empty.
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const pinErr = (await requireNoOwnSwarmPin(deps.paths, plan, flags).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(pinErr.code).toBe("PHASE_PRECONDITION");
    expect(pinErr.message).toContain(stackName);
    expect(pinErr.hint).toContain(`docker stack rm ${stackName}`);
    expect(pinErr.hint).toContain("wait until `docker ps` no longer shows its containers");
    expect(pinErr.hint).toContain(`opscrew interview${flags}`);
    expect(pinErr.hint).toContain(`opscrew destroy${flags}`);
    expect(pinErr.hint).toMatch(
      /set `server\.swarm` back to `no` in `opscrew interview --env staging --app api` and run `opscrew design --env staging --app api`\. Then run `opscrew provision --env staging --app api` again/,
    );
    expect(pinErr.hint).toContain("Compose starts empty");

    // Server still has the Swarm stack (no pin) -> offers only docker stack rm (not opscrew destroy).
    let stackErr: OpsCrewError | undefined;
    try {
      requireNoOwnSwarmStackOnHost(
        plan,
        { docker: { swarm: true, swarmStacks: [stackName] } } as never,
        flags,
      );
    } catch (e) {
      stackErr = e as OpsCrewError;
    }
    expect(stackErr?.code).toBe("PHASE_PRECONDITION");
    expect(stackErr?.message).toContain(stackName);
    expect(stackErr?.hint).toContain(`docker stack rm ${stackName}`);
    expect(stackErr?.hint).toContain("wait until `docker ps` no longer shows its containers");
    expect(stackErr?.hint).toContain(`opscrew provision${flags}`);
    expect(stackErr?.hint).toContain("Compose starts empty");
    expect(stackErr?.hint).not.toContain("opscrew destroy");

    // Active Swarm manager where docker stack ls failed -> refused fail-closed.
    expect(() =>
      requireNoOwnSwarmStackOnHost(
        plan,
        { docker: { swarm: true, swarmStacksCheckFailed: true } } as never,
        flags,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("docker stack ls"),
        hint: expect.stringContaining(`docker stack rm ${stackName}`),
      }),
    );
  });
});
