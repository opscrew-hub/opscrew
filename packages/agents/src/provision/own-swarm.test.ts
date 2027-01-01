import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serializeSwarmScaleRecord } from "@opscrew/connector-ssh-host";
import type {
  ApprovalRecord,
  ApprovalRequest,
  CommandResult,
  IacEngine,
  RemoteExec,
} from "@opscrew/contracts";
import {
  type OpsCrewError,
  ProjectStateStore,
  Redactor,
  resolveProjectPaths,
  tfstateFile,
} from "@opscrew/core";
import { dotenvxFile, dotenvxValue, fakeSecret } from "@opscrew/core/testing";
import { EARLIER_POSTGRES_PINS, IMAGES, serviceSpec } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  parseArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { PhaseDeps } from "../context";
import { requireDataEncryptionSupported } from "../design/data-encryption";
import { withDesignedSnapshots } from "../design/snapshots";
import { plansOnly } from "../destroy/__fixtures__/plan-only";
import { destroyOwnSwarm } from "../destroy/own-swarm";
import { ownSwarmDrift } from "../drift/own-swarm";
import { answersToOwnServer } from "../interview/own-server";
import {
  readOwnSwarmPin,
  recordOwnSwarmPin,
  requireNoOwnSwarmPin,
  requireNoOwnSwarmStackOnHost,
} from "../own/swarm";
import { recordOwnServer, storageStateFile } from "../shared";
import { changeGenerated } from "../shared/app-secrets";
import { fakeCloudflare, fakeSharedCloudflare, writeFakeState } from "../testing";
import { writeAppValues } from "../values/record";
import { verifyOwnSwarmStack } from "../verify/own-swarm";
import { followingPlans } from "./more-plans";
import {
  ownSwarmNextVersion,
  provisionOwnSwarm as provisionForReal,
  resolveOwnSwarmAutoscaleReplicas,
} from "./own-swarm";
import type { OwnSwarmRepository } from "./own-swarm-repository";
import { pendingPlans } from "./pending-plans";
import { monitoringValues } from "./secrets";
import type { ProvisionOptions, ProvisionResult } from "./types";

const NODE_A = "aaaaaaaaaaaaaaaaaaaaaaaaa";
const NODE_B = "bbbbbbbbbbbbbbbbbbbbbbbbb";
const CLUSTER_1 = "cluster-11111111111111111";
const HOST_KEY_LINE =
  "203.0.113.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const HOST_KEY_FP = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU";

/** The image the deploy workflow built last. */
const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;

/** The app's repository whose workflow built {@link IMAGE}, and what was asked of it, in order. */
function fakeRepository(changes: Partial<OwnSwarmRepository> = {}) {
  const calls: string[] = [];
  const repository: OwnSwarmRepository = {
    image: IMAGE,
    build: undefined,
    private: false,
    write: async () => void calls.push("write"),
    publish: async () => {
      calls.push("publish");
      return {
        branch: "opscrew/deploy-setup",
        base: "main",
        published: true,
        pushed: true,
        storedNow: false,
      };
    },
    ...changes,
  };
  return { repository, calls };
}

/** The provisioning, which looks at the stack's state again at once instead of seconds later. */
const provisionWith: typeof provisionForReal = (deps, plan, options, repository) =>
  provisionForReal(
    deps,
    plan,
    { ...options, services: { sleep: async () => undefined, ...options.services } },
    repository,
  );

const provisionOwnSwarm = (deps: PhaseDeps, plan: DeployPlan, options: ProvisionOptions) =>
  provisionWith(deps, plan, options, fakeRepository().repository);

/** The plans `result` leaves to approve: what each is called, its hash and the names typed for it. */
const namedPlans = async (deps: PhaseDeps, plan: DeployPlan, result: ProvisionResult) =>
  (await pendingPlans(deps.paths, plan, result, { host: "", stack: "", local: "" })).map(
    ({ label, hash, confirm }) => [label, hash, confirm],
  );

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

/** What the manager says of the stack file `stack` once each of its services runs, or has ended. */
function runningState(name: string, stack: string): string {
  const { services } = parse(stack) as {
    services: Record<
      string,
      {
        environment?: Record<string, string>;
        deploy: { replicas?: number; restart_policy: { condition: string } };
      }
    >;
  };
  const lines = Object.entries(services).flatMap(([service, { environment, deploy }], index) => {
    const once = deploy.restart_policy.condition === "none";
    const said = {
      name: `${name}_${service}`,
      replicas: deploy.replicas ?? null,
      update: "",
      run: environment?.OPSCREW_RUN ?? "",
      release: environment?.OPSCREW_RELEASE ?? "",
    };
    const task = {
      id: String(index).padStart(25, "0"),
      state: once ? "complete" : "running",
      exit: once ? 0 : null,
      error: "",
    };
    return [
      `service ${JSON.stringify(said)}`,
      "spec now",
      `task ${JSON.stringify(task)}`,
      "made now",
    ];
  });
  return [...lines, "end"].join("\n");
}

function makeFakeRemote(
  inspectOut: string,
  /** Whether the manager can read the app's image, as it answers. */
  access = "ok",
): {
  remote: RemoteExec;
  calls: { cmd: string; input?: string }[];
} {
  const calls: { cmd: string; input?: string }[] = [];
  const files = new Map<string, string>();
  /** Each stack's file as it was last deployed: the app's, and the add-ons'. */
  const stacks = new Map<string, string>();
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
      if (command.includes("swarm-image-access")) {
        return { exitCode: 0, stdout: `${access}\n`, stderr: "", timedOut: false };
      }
      if (command.includes("id -u")) {
        return { exitCode: 0, stdout: "0\n", stderr: "", timedOut: false };
      }
      const param = (name: string) =>
        new RegExp(`^${name}='([^']*)'$`, "m").exec(command.replaceAll("'\\''", "'"))?.[1] ?? "";
      if (command.includes("swarm-write-file") || command.includes("swarm-addon-write")) {
        files.set(param("FILE"), String(options?.input ?? ""));
      }
      if (command.includes("swarm-deploy")) {
        stacks.set(param("STACK_NAME"), files.get(param("STACK_FILE")) ?? "");
      }
      if (command.includes("swarm-addon-deploy")) {
        stacks.set(param("STACK_NAME"), files.get(`${param("STACK_FILE")}.new`) ?? "");
      }
      if (command.includes("swarm-state")) {
        const stdout = runningState(param("STACK"), stacks.get(param("STACK")) ?? "services: {}");
        return { exitCode: 0, stdout, stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
  return { remote, calls };
}

/** The labels that an add-on's stack file puts on each of its services, as the manager lists them. */
function recordLabels(stack: string): string {
  const { services } = parse(stack) as {
    services: Record<string, { deploy: { labels: Record<string, string> } }>;
  };
  const [first] = Object.values(services);
  return Object.entries(first?.deploy.labels ?? {})
    .map((label) => label.join("="))
    .join(" ");
}

/** A Swarm with the add-ons' stacks and the apps that use them, as each deploy leaves it. */
function addonSwarm() {
  /** The add-ons that the services of each app's stack are labelled with. */
  const users = new Map<string, string[]>();
  /** Each add-on's stack file, by the stack's name, and what its last deploy sent. */
  const addons = new Map<string, { file: string; command: string; input: string }>();
  const secrets = new Set<string>();
  /** The stacks whose services never start. */
  const down = new Set<string>();
  const files = new Map<string, string>();
  const isAddon = (stack: string) =>
    /^opscrew-(monitoring|beszel|grafana-cloud|gitea|headscale|portainer)$/.test(stack);
  const says = (stdout = ""): CommandResult => ({
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
  });
  const fake = makeFakeRemote("");
  const remote = (): RemoteExec => {
    return {
      host: "203.0.113.10",
      async run(sent, options) {
        // A script of a login that isn't root is one quoted argument.
        const command = sent.replaceAll("'\\''", "'");
        if (command.includes("swarm-inspect")) {
          const stacks = [...users.keys(), ...addons.keys()];
          return says(
            swarmInspectStdout({ stacks: stacks.map((Name) => ({ Name, Services: 1 })) }),
          );
        }
        const input = String(options?.input ?? "");
        const param = (name: string) =>
          new RegExp(`^${name}='([^']*)'$`, "m").exec(command)?.[1] ?? "";
        if (command.includes("swarm-addon-users")) {
          return says(
            [
              ...[...users].map(([stack, on]) =>
                [stack, ...on.map((addon) => `dev.opscrew.addon.${addon}=true`)].join(" "),
              ),
              ...[...addons].map(([stack, { file }]) => `${stack} ${recordLabels(file)}`),
              ...[...secrets].map((name) => `@secret ${name.split("-")[1]} ${name}`),
            ].join("\n"),
          );
        }
        if (command.includes("swarm-addon-file")) {
          const addon = /_addons\/([a-z-]+)\//.exec(param("FILE"))?.[1];
          return says(addons.get(`opscrew-${addon}`)?.file);
        }
        if (command.includes("swarm-addon-write") || command.includes("swarm-write-file")) {
          files.set(param("FILE"), input);
        }
        const stack = param("STACK_NAME");
        if (command.includes("docker stack deploy") && isAddon(stack)) {
          const file = files.get(`${param("STACK_FILE")}.new`) ?? "";
          addons.set(stack, { file, command, input });
        } else if (command.includes("swarm-deploy")) {
          const file = files.get(param("STACK_FILE")) ?? "";
          users.set(stack, [
            ...new Set(
              [...file.matchAll(/dev\.opscrew\.addon\.([a-z-]+)/g)].map(([, a]) => a ?? ""),
            ),
          ]);
        }
        if (command.includes("docker stack rm")) (isAddon(stack) ? addons : users).delete(stack);
        if (command.includes("swarm-state") && down.has(param("STACK"))) return says("end");
        return fake.remote.run(sent, options);
      },
    };
  };
  return { users, addons, secrets, down, services: { own: { remote } } };
}

async function makeDeps(dir: string, approve = true): Promise<PhaseDeps> {
  const paths = resolveProjectPaths(dir, { env: { OPSCREW_HOME: join(dir, "home") } });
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
  await writeArtifact("plan", paths.files.plan, await makeOwnSwarmPlan());
  const clock = { now: () => new Date("2026-12-14T00:00:00Z") };
  return {
    paths,
    redactor,
    audit,
    clock,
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
      async assertApprovedPlan(planHash: string): Promise<ApprovalRecord> {
        return {
          id: "test-approval",
          kind: "iac-apply",
          title: "approved",
          approved: true,
          approver: "test",
          decidedAt: "2026-12-14T00:00:00Z",
          planHash,
        };
      },
      async assertApprovedCloudflarePlan(planHash: string): Promise<ApprovalRecord> {
        return {
          id: "test-approval",
          kind: "cloudflare-apply",
          title: "approved",
          approved: true,
          approver: "test",
          decidedAt: "2026-12-14T00:00:00Z",
          planHash,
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
    state: new ProjectStateStore(paths.files.state, clock),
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
    // The fixture limits SSH, which a Swarm refuses (#670).
    security: { ...base.security, sshAllowedCidrs: ["0.0.0.0/0", "::/0"] },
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

  it("design enables scheduled snapshots and still refuses dataEncryption on own Swarm (T11309)", async () => {
    const plan = await makeOwnSwarmPlan();
    const withSnaps = withDesignedSnapshots(plan, undefined, { dataCriticality: "important" });
    expect(withSnaps.snapshots?.schedule).toEqual({ every: "weekly", keep: 4 });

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

  it("keeps an app variable named OPSCREW_… apart in the stack, and takes it over from there (#670)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-named-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const name = "OPSCREW_SESSION_SECRET";
    const plan = await swarmPlanWith([], [{ name, secret: true, source: "generated" as const }]);
    const first = await deployed(deps, plan, false);
    const made = first[`OPSCREW_APPENV_${name}`] ?? "";
    expect(made).toMatch(/.{20}/);
    expect(first).not.toHaveProperty(name);
    // The app's container has it under its own name, and that value stays.
    await rm(join(deps.paths.projectHomeDir, "generated_values.json"));
    const again = await deployed(deps, plan, { app: { [name]: "the-running-one" } });
    expect(again[`OPSCREW_APPENV_${name}`]).toBe("the-running-one");
  });

  it("refuses unsupported Swarm features before reaching the server (#670)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-refuse-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      security: { ...base.security, sshAllowedCidrs: ["203.0.113.4/32"] },
    });
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    await expect(
      provisionOwnSwarm(deps, plan, { services: { own: { remote: () => remote } } }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("security.sshAllowedCidrs"),
      hint: expect.stringContaining("remove security.sshAllowedCidrs"),
    });
    expect(calls).toEqual([]);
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

  it("streams OPSCREW_BASIC_AUTH on stdin when security.basicAuth is enabled and refuses when missing (T11308)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-basicauth-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await swarmPlanWith([]);
    const plan = DeployPlanSchema.parse({
      ...base,
      security: {
        ...base.security,
        basicAuth: { username: "ops", realm: "Preview Area" },
      },
    });
    // Missing local secret -> refuses before touching the Swarm.
    await expect(deployed(deps, plan, false)).rejects.toThrow(/HTTP Basic Auth for "ops"/);

    // With local secret stored -> streamed on stdin via OPSCREW_BASIC_AUTH.
    const entry = `ops:$2b$10$${"a".repeat(53)}`;
    await changeGenerated(deps, () => ({ basicAuth: entry }));
    const sent = await deployed(deps, plan, false);
    expect(sent.OPSCREW_BASIC_AUTH).toBe(entry);
  });

  it("stops at an encrypted values file, and sends nothing (116)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-encrypted-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    deps.env = { OPSCREW_APP_ENV_FILE: "production.env" };
    const value = dotenvxValue("session");
    await writeFile(join(dir, "production.env"), dotenvxFile([`SESSION_SECRET=${value}`]));
    const plan = await swarmPlanWith(
      [],
      [{ name: "SESSION_SECRET", secret: true, source: "generated" as const }],
    );
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const error = await provisionOwnSwarm(deps, plan, {
      services: { own: { remote: () => remote } },
    }).catch((e: unknown) => e as OpsCrewError);
    expect(error).toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("production.env is encrypted with dotenvx"),
    });
    expect(JSON.stringify(calls)).not.toMatch(/swarm-write-file|swarm-deploy|encrypted:/);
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

  it("stops before anything changes when the live networks aren't encrypted as the plan asks (FR-11304)", async () => {
    const { deps, asked, said, plan } = await fresh();
    const wanted = DeployPlanSchema.parse({
      ...plan,
      target: { ...plan.target, overlayEncrypted: true },
    });
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const stack = `opscrew-${plan.app.name}`;
    const provision = async (of: DeployPlan, encrypted: boolean, planOnly = false) => {
      const { remote, calls } = makeFakeRemote(
        swarmInspectStdout({ stacks: [{ Name: stack, Services: 2 }] }),
      );
      const live: RemoteExec = {
        ...remote,
        run: async (command, options) => {
          const answer = await remote.run(command, options);
          if (command.includes("swarm-service-env")) {
            const db = { name: `${stack}_db`, env: ["POSTGRES_PASSWORD=the-running-one"] };
            return { ...answer, stdout: JSON.stringify(db) };
          }
          if (!command.includes("swarm-networks")) return answer;
          const network = {
            name: `${stack}_internal`,
            options: encrypted ? { encrypted: "true" } : {},
          };
          return { ...answer, stdout: JSON.stringify(network) };
        },
      };
      const error = await provisionOwnSwarm(deps, of, {
        planOnly,
        services: { own: { remote: () => live } },
      }).then(
        () => undefined,
        (e: unknown) => e as OpsCrewError,
      );
      return { error, deploys: calls.filter(({ cmd }) => cmd.includes("swarm-deploy")).length };
    };

    // With --plan-only nothing is kept, so the user first runs it without.
    const planned = await provision(wanted, false, true);
    expect(planned.error?.hint).toContain("without --plan-only");
    const kept = join(deps.paths.projectHomeDir, "generated_values.json");
    await expect(readFile(kept, "utf8")).rejects.toThrow();

    const on = await provision(wanted, false);
    expect(on.error?.code).toBe("PHASE_PRECONDITION");
    expect(on.error?.message).toContain(`(${stack}_internal) are not encrypted`);
    expect(on.error?.hint).toContain(`docker stack rm ${stack}`);
    // The stack may be the only place that had the password.
    expect(await readFile(kept, "utf8")).toContain("the-running-one");

    const off = await provision(plan, true);
    expect(off.error?.message).toContain(`(${stack}_internal) are encrypted`);
    expect(off.error?.hint).toContain("set target.overlayEncrypted to true");
    expect([planned, on, off].map(({ deploys }) => deploys)).toEqual([0, 0, 0]);
    expect(asked).toEqual([]);

    for (const [of, encrypted] of [
      [wanted, true],
      [plan, false],
    ] as const) {
      const same = await provision(of, encrypted);
      expect(same.error).toBeUndefined();
      expect(same.deploys).toBeGreaterThan(0);
    }
    expect(said.join("\n")).toContain("warn: target.overlayEncrypted encrypts");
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
      image: IMAGE,
    });
    const deployCall = calls.find((c) => c.cmd.includes("swarm-deploy"));
    expect(deployCall).toBeDefined();
    expect(deployCall?.input).toBeDefined();
    expect(deployCall?.cmd).not.toContain("POSTGRES_PASSWORD=");
  });

  /** A new app's folder, what it was asked and what it was told, in order. */
  async function fresh(approve = true) {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-image-"));
    dirs.push(dir);
    const deps = await makeDeps(dir, approve);
    const [asked, said]: [ApprovalRequest[], string[]] = [[], []];
    const { approvals } = deps;
    deps.approvals = {
      request: async (request: ApprovalRequest) => {
        asked.push(request);
        return approvals.request(request);
      },
    } as unknown as PhaseDeps["approvals"];
    deps.reporter.info = (message) => void said.push(message);
    deps.reporter.warn = (message) => void said.push(`warn: ${message}`);
    return { deps, asked, said, plan: await makeOwnSwarmPlan() };
  }

  it("deploys the image the workflow built, by its digest, under the hash the user approved (#619)", async () => {
    const { deps, asked, said, plan } = await fresh();
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const services = { own: { remote: () => remote } };
    const { repository, calls: steps } = fakeRepository();
    const newer = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
    const hashOf = async (image: string) =>
      (await provisionWith(deps, plan, { planOnly: true, services }, { ...repository, image }))
        .swarmPlanHash;
    const hash = await hashOf(IMAGE);
    // A newer image is another plan.
    expect(await hashOf(newer)).not.toBe(hash);
    expect(steps).toEqual([]);

    const result = await provisionWith(deps, plan, { services }, repository);
    expect(result).toMatchObject({ applied: true, stackApplied: true, base: "main" });
    // The workflow is written before the Swarm changes, and published after.
    expect(steps).toEqual(["write", "publish"]);
    expect(asked.map(({ planHash }) => planHash)).toEqual([hash]);
    expect(asked[0]?.details).toContain(`App image: ${IMAGE}`);
    const files = calls.filter(({ input }) => input?.includes("services:"));
    expect(files).toHaveLength(1);
    expect(files[0]?.input).toContain(`image: ${IMAGE}`);
    expect(said.join("\n")).toContain("A push deploys nothing by itself");
  });

  describe("the images the app's services run there (124)", () => {
    const earlier = EARLIER_POSTGRES_PINS[0] as string;
    const ours = IMAGES.postgres.ref;
    const other = (tag: string) => `postgres:${tag}@sha256:${"c".repeat(64)}`;

    /**
     * A stack whose database runs `image`, or whose images can't be read: the command fails (`null`),
     * or doesn't say the database's (`undefined`).
     */
    async function running(image: string | null | undefined) {
      const world = await fresh();
      const base = world.plan;
      const plan = DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, releaseCommand: "npm run migrate" },
        snapshots: { schedule: { every: "daily", keep: 2 }, drills: { schedule: "weekly" } },
      });
      await recordOwnSwarmPin(world.deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
      await changeGenerated(world.deps, () => ({ dbPassword: "the-running-one" }));
      const stack = `opscrew-${plan.app.name}`;
      const { remote, calls } = makeFakeRemote(
        swarmInspectStdout({
          stacks: [{ Name: stack, Services: 2 }],
          services: [{ ID: "db", Name: `${stack}_db`, Replicas: "1/1", Ports: "" }],
        }),
      );
      const own: RemoteExec = {
        ...remote,
        run: async (command, options) => {
          const answer = await remote.run(command, options);
          if (!command.includes("swarm-versions")) return answer;
          if (image === null) return { ...answer, exitCode: 1 };
          const services = {
            app: IMAGE,
            ...(image === undefined ? {} : { db: image, "db-init": image }),
          };
          const lines = Object.entries(services).map(([name, runs]) =>
            JSON.stringify({ name: `${stack}_${name}`, image: runs, update: "" }),
          );
          return { ...answer, stdout: lines.join("\n") };
        },
      };
      return { ...world, plan, calls, services: { own: { remote: () => own } } };
    }

    /** Every PostgreSQL image in what `provision` sent, and the approval and messages of it. */
    async function provisioned(image: string | null) {
      const { deps, plan, services, asked, said, calls } = await running(image);
      const preview = await provisionOwnSwarm(deps, plan, { planOnly: true, services });
      said.length = 0;
      await provisionOwnSwarm(deps, plan, { services });
      const deploy = asked.find(({ title }) => title.startsWith("Deploy Docker Swarm stack"));
      // The hash of the stack that is sent is the one shown and approved.
      expect(deploy?.planHash).toBe(preview.swarmPlanHash);
      const texts = calls.flatMap(({ cmd, input }) => [cmd, input ?? ""]);
      const decoded = texts.flatMap((text) => [
        text,
        ...[...text.matchAll(/[A-Za-z0-9+/]{200,}={0,2}/g)].map(([part]) =>
          Buffer.from(part, "base64").toString("utf8"),
        ),
      ]);
      const images = decoded.flatMap((text) => text.match(/postgres:[\w.-]+@sha256:\w{64}/g) ?? []);
      const stacks = texts.filter((text) => text.includes("services:") && text.includes(" db:"));
      return { images, stacks, details: deploy?.details ?? "", said: said.join("\n") };
    }

    it("moves an earlier release's database, in every stage, and the approval says it", async () => {
      const { images, stacks, details, said } = await provisioned(earlier);
      expect(stacks.length).toBeGreaterThan(1);
      expect(new Set(images)).toEqual(new Set([ours]));
      expect(details).toContain(
        "A service gets a new image and restarts once, with this deploy. The app can't reach it until it is up again. Its data stays where it is:\n  PostgreSQL db: 17.11 to 17.12\nWhat to know before: https://docs.opscrew.dev/supply-chain/#when-an-image-changes",
      );
      expect(said).not.toContain("Kept the image");
    });

    it("sends the running image on in every stage when it isn't older, without a restart", async () => {
      for (const image of [
        ours,
        `postgres:17-alpine@${ours.slice(ours.indexOf("@") + 1)}`,
        // A newer release of OpsCrew deployed it: this older one leaves it (SC-12405).
        other("17.13-alpine"),
        other("16.9-alpine"),
      ]) {
        const { images, stacks, details, said } = await provisioned(image);
        expect(stacks.length).toBeGreaterThan(1);
        expect(new Set(images), image).toEqual(new Set([image]));
        expect(details).not.toContain("restarts once");
        expect(said).not.toContain("Kept the image");
      }
    });

    it("keeps an unknown build of the release line, and says how to change it", async () => {
      const image = other("17-alpine");
      const { images, details, said } = await provisioned(image);
      expect(new Set(images)).toEqual(new Set([image]));
      expect(details).not.toContain("restarts once");
      expect(said).toContain("Kept the image of PostgreSQL db on your Docker Swarm: ");
      expect(said).toMatch(
        /run `docker service update --image postgres:17\.12-alpine@sha256:\w{64} opscrew-[\w-]+_db` on the manager/,
      );
    });

    it("stops before anything when it can't read the running images", async () => {
      // The command fails, or leaves out a database that the Swarm lists.
      for (const image of [null, undefined]) {
        for (const planOnly of [true, false]) {
          const { deps, plan, services, asked, calls } = await running(image);
          await expect(provisionOwnSwarm(deps, plan, { planOnly, services })).rejects.toMatchObject(
            {
              message: expect.stringMatching(
                /could not read which images .* Nothing was changed\.$/,
              ),
              hint: expect.stringMatching(
                /`docker service inspect` .* run `opscrew provision` again/,
              ),
            },
          );
          expect(asked).toEqual([]);
          const sent = calls.filter(({ cmd }) => /swarm-(write-file|deploy|hold)/.test(cmd));
          expect(sent).toEqual([]);
        }
      }
    });

    it("drift compares by the same rules", async () => {
      const drift = async (image: string | null | undefined) => {
        const { deps, plan, services } = await running(image);
        const report = await ownSwarmDrift(deps, plan, { services });
        return {
          images: report.host?.differences.filter(({ title }) => title.startsWith("Image of")),
          notes: (report.notes ?? []).join("\n"),
        };
      };
      expect((await drift(earlier)).images).toEqual([
        {
          area: "app",
          title: "Image of PostgreSQL db",
          detail:
            "Runs 17.11; this release of OpsCrew has 17.12. `opscrew provision` moves it, and it restarts once.",
          restoredByProvision: true,
        },
      ]);
      for (const image of [ours, other("17.13-alpine")]) {
        const { images, notes } = await drift(image);
        expect(images).toEqual([]);
        expect(notes).not.toContain("Kept the image");
      }
      const kept = await drift(other("17-alpine"));
      expect(kept.images).toEqual([]);
      expect(kept.notes).toContain("Kept the image of PostgreSQL db on your Docker Swarm");
      for (const image of [null, undefined]) {
        const { images, notes } = await drift(image);
        expect(images).toEqual([]);
        expect(notes).toContain("OpsCrew could not compare the images on your Docker Swarm");
        expect(notes).toContain("run `opscrew drift` again");
      }
    });
  });

  it("without an image it changes nothing on the Swarm: it writes the workflow and says what comes next (#619)", async () => {
    const { deps, asked, said, plan } = await fresh();
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const services = { own: { remote: () => remote } };
    const { repository, calls: steps } = fakeRepository({ image: undefined, private: true });
    const preview = await provisionWith(deps, plan, { planOnly: true, services }, repository);
    expect(preview).toMatchObject({
      applied: false,
      later: [{ why: expect.stringContaining("no image") }],
    });
    expect(followingPlans(preview)).toEqual([
      { plan: "the plan that deploys the app's image to your Swarm", certain: true },
    ]);
    expect(preview.swarmPlanHash).toBeUndefined();
    expect(steps).toEqual([]);

    const result = await provisionWith(deps, plan, { services }, repository);
    expect(result).toMatchObject({ applied: false, stackApplied: false });
    expect(steps).toEqual(["write", "publish"]);
    expect(asked).toEqual([]);
    expect(calls.some(({ cmd }) => cmd.includes("swarm-deploy"))).toBe(false);
    expect(await readOwnSwarmPin(deps.paths)).toBeUndefined();
    const text = said.join("\n");
    expect(text).toContain("Nothing runs on your Swarm yet");
    expect(text).toContain("docker login ghcr.io");

    // The deploy that follows sends the values this run made.
    const later = makeFakeRemote(swarmInspectStdout({}));
    const file = join(deps.paths.projectHomeDir, "generated_values.json");
    const kept = JSON.parse(await readFile(file, "utf8")).dbPassword;
    await provisionOwnSwarm(deps, plan, { services: { own: { remote: () => later.remote } } });
    expect(sent(later.calls)[PASSWORD]).toBe(kept);
  });

  it("stops before anything is approved when the manager can't pull the image (#619)", async () => {
    const run = async (access: string) => {
      const { deps, said, plan } = await fresh();
      const { remote, calls } = makeFakeRemote(swarmInspectStdout({}), access);
      const { repository, calls: steps } = fakeRepository();
      const services = { own: { remote: () => remote } };
      const work = () => provisionWith(deps, plan, { services }, repository);
      return { deps, said, calls, steps, work };
    };
    const denied = await run("denied");
    const refused = await stopped(denied.deps, denied.work);
    expect(refused.message).toContain("can't pull ghcr.io/acme/shop:");
    expect(refused.hint).toContain("docker login ghcr.io");
    expect(denied.steps).toEqual([]);
    const missing = await run("missing");
    const gone = await stopped(missing.deps, missing.work);
    expect(gone.message).toContain(IMAGE);
    // A login without access to the package gets the same answer as a deleted image.
    expect(gone.message).toContain("has no access to it, or the image was deleted");
    expect(gone.hint?.indexOf("docker login ghcr.io")).toBeGreaterThan(-1);
    expect(gone.hint?.indexOf("docker login ghcr.io")).toBeLessThan(
      gone.hint?.indexOf("run the deploy workflow again") ?? -1,
    );
    // A manager that can't ask is only a warning.
    const unknown = await run("unknown");
    expect(await unknown.work()).toMatchObject({ stackApplied: true });
    expect(unknown.said.join("\n")).toContain("warn: OpsCrew could not check");
  });

  it("names the step that puts a version live, whatever was published (#619)", () => {
    const setup = { branch: "opscrew/deploy-setup", base: "main", published: true };
    const url = "https://github.com/acme/shop/pull/1";
    const rerun = "opscrew provision --env prod";
    const first = ownSwarmNextVersion({ ...setup, prUrl: url }, rerun, "first");
    expect(first).toContain(`Merge ${url}, wait until the workflow has built the image`);
    expect(first).toContain("`opscrew provision --env prod`");
    expect(ownSwarmNextVersion(setup, rerun, "first")).toContain("Merge opscrew/deploy-setup");
    expect(ownSwarmNextVersion({ ...setup, published: false }, rerun, "first")).toContain(
      "Start the deploy workflow in GitHub Actions",
    );
    expect(ownSwarmNextVersion(setup, rerun, "deployed")).toContain(
      "GitHub has no login to your Swarm",
    );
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

  it.each([
    ["its stack", 2],
    ["no stack any more", undefined],
  ])(
    "forgets a restore that didn't finish when it destroys an app with %s, and says so",
    async (_what, count) => {
      const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-rm-half-"));
      dirs.push(dir);
      const deps = await makeDeps(dir);
      const plan = await makeOwnSwarmPlan();
      await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
      const { app } = plan;
      const stack = `opscrew-${app.name}`;
      const { remote, calls } = makeFakeRemote(
        swarmInspectStdout({
          stacks: count === undefined ? [] : [{ Name: stack, Services: count }],
        }),
      );
      const record = serializeSwarmScaleRecord({
        version: 1,
        stack,
        clusterId: CLUSTER_1,
        dataNodeId: NODE_A,
        recordedAt: "2026-12-28T12:00:00.000Z",
        reason: "restore",
        status: "partial-restore",
        partialVolumes: ["vol_pgdata"],
        services: { app: 2 },
      });
      const half: RemoteExec = {
        ...remote,
        run: async (command, options) => {
          const answer = await remote.run(command, options);
          return command.startsWith("if [ -f") && command.includes(".swarm-scale")
            ? { ...answer, stdout: record }
            : answer;
        },
      };
      const { remaining } = await destroyOwnSwarm(deps, plan, {
        services: { own: { remote: () => half } },
      });
      expect(remaining.join("\n")).toContain("The data of vol_pgdata is only half restored");
      const removed = calls.filter(({ cmd }) => /^rm -f .*/m.test(cmd)).map(({ cmd }) => cmd);
      expect(removed.some((cmd) => /\.swarm-scale/.test(cmd) && /-alive/.test(cmd))).toBe(true);
    },
  );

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
      security: { ...base.security, sshAllowedCidrs: ["0.0.0.0/0", "::/0"] },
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

    // The first run has no image yet and starts nothing beside that copy (#619).
    const first = await provisionWith(
      deps,
      singlePlan,
      {
        planOnly: true,
        services: { own: { remote: () => makeFakeRemote(composeRunning).remote } },
      },
      { ...fakeRepository().repository, image: undefined },
    );
    expect(first).toMatchObject({
      applied: false,
      later: [{ why: expect.stringContaining("no image") }],
    });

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

  it("applies and destroys the optional Cloudflare Access IaC root on Own Swarm and warns on public access (T11310, FR-11313)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-cfaccess-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      dns: {
        ...base.dns,
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
      },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    const warnings: string[] = [];
    deps.reporter = {
      ...deps.reporter,
      warn: (msg: string) => warnings.push(msg),
    };

    const engineCalls: string[] = [];
    const cfPlanHash = "c".repeat(64);
    // The engine keeps the state where init is told, else beside the code, and only reports a failure.
    let statePath = "";
    let fails = false;
    let holdsServer = false;
    const fakeEngine = {
      info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
      async init(d: string, options?: { backendConfig?: Record<string, string> }) {
        engineCalls.push(`init:${d}`);
        statePath = options?.backendConfig?.path ?? join(d, "terraform.tfstate");
      },
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async plan(_d: string, planFile: string, opts?: { destroy?: boolean }) {
        engineCalls.push(opts?.destroy ? "plan:destroy" : "plan:apply");
        return {
          engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
          dir: _d,
          planFile,
          planHash: cfPlanHash,
          createdAt: "2026-12-28T12:00:00.000Z",
          changes: [
            {
              address: "module.access.cloudflare_zero_trust_access_application.app[0]",
              type: "cloudflare_zero_trust_access_application",
              name: "app",
              provider: "cloudflare",
              action: opts?.destroy ? ("delete" as const) : ("create" as const),
            },
            ...(holdsServer
              ? [
                  {
                    address: "module.server.hcloud_server.this",
                    type: "hcloud_server",
                    name: "this",
                    provider: "hcloud",
                    action: "delete" as const,
                  },
                ]
              : []),
          ],
          counts: {
            create: opts?.destroy ? 0 : 1,
            update: 0,
            delete: opts?.destroy ? 1 : 0,
            replace: 0,
            noop: 0,
          },
          hasDestroy: opts?.destroy === true,
          planJson: {},
        };
      },
      async apply(_d: string, _pf: string, approval: { approvedPlanHash: string }) {
        if (fails) return { ok: false, outputs: {}, log: "Error: Access is not enabled" };
        engineCalls.push(`apply:${approval.approvedPlanHash}`);
        await mkdir(dirname(statePath), { recursive: true });
        await writeFile(statePath, JSON.stringify({ version: 4 }));
        return { ok: true, outputs: {}, log: "" };
      },
      async output() {
        return {};
      },
      async providerSchemas() {
        return {};
      },
      async listState() {
        return [];
      },
      async removeFromState() {},
      async importResource() {},
    } as unknown as IacEngine;

    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const sharedCloudflare = fakeSharedCloudflare();
    const cfApi = fakeCloudflare();

    // --plan-only plans Cloudflare Access and returns its hash without mutating anything.
    const planned = await provisionOwnSwarm(deps, plan, {
      planOnly: true,
      services: {
        own: { remote: () => remote },
        cloudflare: cfApi,
        sharedCloudflare,
        engine: async () => fakeEngine,
      },
    });
    expect(planned.applied).toBe(false);
    expect(planned.swarmPlanHash).toBeTruthy();
    expect(planned.cloudflarePlanHash ?? planned.planHash).toBeTruthy();
    // Access waits for the Cloudflare plan here, and the result says so.
    if (planned.planHash === undefined) expect(planned.later).toHaveLength(1);
    expect(engineCalls.some((c) => c.startsWith("apply:"))).toBe(false);

    // Without its login the app doesn't go up.
    fails = true;
    await expect(
      provisionOwnSwarm(deps, plan, {
        services: {
          own: { remote: () => remote },
          cloudflare: cfApi,
          sharedCloudflare,
          engine: async () => fakeEngine,
        },
      }),
    ).rejects.toMatchObject({
      code: "ENGINE_FAILED",
      message: expect.stringContaining("Access is not enabled"),
    });
    expect(calls.some(({ cmd }) => cmd.includes("swarm-deploy"))).toBe(false);
    fails = false;

    const res = await provisionOwnSwarm(deps, plan, {
      services: {
        own: { remote: () => remote },
        cloudflare: cfApi,
        sharedCloudflare,
        engine: async () => fakeEngine,
      },
    });
    expect(res.applied).toBe(true);
    expect(warnings.some((w) => /ports 80 and 443.*Cloudflare IP/i.test(w))).toBe(true);
    expect(engineCalls).toContain("plan:apply");
    expect(engineCalls).toContain(`apply:${cfPlanHash}`);
    // Where destroy looks for it, outside the repository.
    expect(statePath).toBe(tfstateFile(deps.paths));

    // Without the probe rule the shared Cloudflare plan deletes it: approving that needs the name.
    const fewer = await provisionOwnSwarm(
      deps,
      { ...plan, security: { ...plan.security, wafCustomRules: false } },
      {
        planOnly: true,
        services: {
          own: { remote: () => remote },
          cloudflare: cfApi,
          sharedCloudflare,
          engine: async () => fakeEngine,
        },
      },
    );
    expect(fewer.cloudflarePlanHash).toBeTruthy();
    expect(fewer.cloudflarePlanDeletes).toBe(true);

    // Now destroyOwnSwarm also tears down the optional Cloudflare Access IaC root.
    const { remote: destroyRemote, calls: destroyCalls } = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: "opscrew-example-app", Services: 2 }] }),
    );
    const applies = () => engineCalls.filter((call) => call.startsWith("apply:")).length;
    const applied = applies();
    // --plan-only shows it, applies nothing and keeps no plan of it.
    await plansOnly(dir, () =>
      destroyOwnSwarm(deps, plan, {
        planOnly: true,
        confirm: async () => true,
        services: { own: { remote: () => destroyRemote }, engine: async () => fakeEngine },
      }),
    );
    // A state with anything outside Cloudflare in it stops the run before it asks.
    holdsServer = true;
    await expect(
      destroyOwnSwarm(deps, plan, {
        services: { own: { remote: () => destroyRemote }, engine: async () => fakeEngine },
      }),
    ).rejects.toThrow(/other than the app's Cloudflare .*Nothing was changed\./);
    holdsServer = false;
    // It is asked for before the stack goes: a refusal changes nothing.
    const { request } = deps.approvals;
    deps.approvals.request = async (one) => ({
      ...(await request(one)),
      approved: !one.title.includes("Cloudflare Access"),
    });
    await expect(
      destroyOwnSwarm(deps, plan, {
        services: { own: { remote: () => destroyRemote }, engine: async () => fakeEngine },
      }),
    ).rejects.toThrow("Nothing was changed");
    deps.approvals.request = request;
    expect(applies()).toBe(applied);
    expect(destroyCalls.some(({ cmd }) => cmd.includes("swarm-remove"))).toBe(false);
    const destroyed = await destroyOwnSwarm(deps, plan, {
      services: {
        own: { remote: () => destroyRemote },
        engine: async () => fakeEngine,
      },
    });
    expect(engineCalls).toContain("plan:destroy");
    expect(
      destroyed.destroyed.some(
        (r) => r.address === "module.access.cloudflare_zero_trust_access_application.app[0]",
      ),
    ).toBe(true);
  });

  it("provisions storage.objectStorage via applyStorage, streams derived S3 env vars on stdin, and destroys on --delete-data (T11311, FR-11316)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-storage-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const accessKey = fakeSecret("generic-password", "r2-access-key-id");
    const secretKey = fakeSecret("generic-password", "r2-secret-access-key");
    deps.env = {
      OPSCREW_STORAGE_ACCESS_KEY_ID: accessKey,
      OPSCREW_STORAGE_SECRET_ACCESS_KEY: secretKey,
    };

    const base = await makeOwnSwarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        env: [
          { name: "S3_BUCKET", secret: false, source: "derived", optional: false },
          { name: "S3_ENDPOINT", secret: false, source: "derived", optional: false },
          { name: "AWS_ACCESS_KEY_ID", secret: true, source: "derived", optional: false },
          { name: "AWS_SECRET_ACCESS_KEY", secret: true, source: "derived", optional: false },
        ],
      },
      storage: {
        ...base.storage,
        objectStorage: {
          provider: "r2",
          bucket: "shop-uploads",
          region: "auto",
          cors: false,
          expected: { storageGb: 5, egressGbPerMonth: 10 },
          price: {
            monthly: 0,
            currency: "USD",
            source: "Cloudflare R2",
            checkedOn: "2026-12-01",
          },
        },
      },
    });

    const engineCalls: string[] = [];
    const storagePlanHash = "d".repeat(64);
    const fakeEngine = {
      info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
      async init(d: string) {
        engineCalls.push(`init:${d}`);
      },
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async plan(_d: string, planFile: string, opts?: { destroy?: boolean }) {
        engineCalls.push(opts?.destroy ? "plan:destroy" : "plan:apply");
        return {
          engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
          dir: _d,
          planFile,
          planHash: storagePlanHash,
          createdAt: "2026-12-28T12:00:00.000Z",
          changes: [
            {
              address: "cloudflare_r2_bucket.app",
              type: "cloudflare_r2_bucket",
              name: "app",
              provider: "cloudflare",
              action: opts?.destroy ? ("delete" as const) : ("create" as const),
            },
          ],
          counts: {
            create: opts?.destroy ? 0 : 1,
            update: 0,
            delete: opts?.destroy ? 1 : 0,
            replace: 0,
            noop: 0,
          },
          hasDestroy: opts?.destroy === true,
          planJson: {},
        };
      },
      async apply(_d: string, _pf: string, approval: { approvedPlanHash: string }) {
        engineCalls.push(`apply:${approval.approvedPlanHash}`);
        const statePath = storageStateFile(deps.paths);
        await mkdir(dirname(statePath), { recursive: true });
        await writeFile(
          statePath,
          JSON.stringify({ resources: [{ type: "cloudflare_r2_bucket" }] }),
        );
        return { ok: true, outputs: {}, log: "" };
      },
      async output() {
        return {};
      },
      async providerSchemas() {
        return {};
      },
      async listState() {
        return [];
      },
      async removeFromState() {},
      async importResource() {},
    } as unknown as IacEngine;

    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const res = await provisionOwnSwarm(deps, plan, {
      services: {
        own: { remote: () => remote },
        cloudflare: fakeCloudflare(),
        engine: async () => fakeEngine,
      },
    });
    expect(res.applied).toBe(true);
    expect(res.storagePlanHash).toBe(storagePlanHash);
    expect(engineCalls).toContain("plan:apply");
    expect(engineCalls).toContain(`apply:${storagePlanHash}`);

    // Derived S3 env vars are streamed on stdin to swarm-deploy (never in argv).
    const deployedEnv = sent(calls);
    expect(deployedEnv.S3_BUCKET).toBe("shop-uploads");
    expect(deployedEnv.S3_ENDPOINT).toMatch(/^https:\/\/.+\.r2\.cloudflarestorage\.com$/);
    expect(deployedEnv.AWS_ACCESS_KEY_ID).toBe(accessKey);
    expect(deployedEnv.AWS_SECRET_ACCESS_KEY).toBe(secretKey);
    expect(calls.map((c) => c.cmd).join("\n")).not.toContain(secretKey);

    // Without --delete-data, destroyOwnSwarm leaves the bucket intact and lists it in remaining.
    const { remote: keepRemote } = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: "opscrew-example-app", Services: 2 }] }),
    );
    const keptDestroy = await destroyOwnSwarm(deps, plan, {
      services: {
        own: { remote: () => keepRemote },
        engine: async () => fakeEngine,
      },
    });
    expect(engineCalls).not.toContain("plan:destroy");
    expect(keptDestroy.remaining.some((line) => line.includes("shop-uploads"))).toBe(true);

    // With --delete-data, destroyOwnSwarm plans and deletes the storage bucket root.
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const { remote: deleteRemote } = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: "opscrew-example-app", Services: 2 }] }),
    );
    engineCalls.length = 0;
    await plansOnly(dir, () =>
      destroyOwnSwarm(deps, plan, {
        planOnly: true,
        deleteData: true,
        confirm: async () => true,
        services: { own: { remote: () => deleteRemote }, engine: async () => fakeEngine },
      }),
    );
    expect(engineCalls.some((call) => call.startsWith("apply:"))).toBe(false);
    const deletedDestroy = await destroyOwnSwarm(deps, plan, {
      deleteData: true,
      services: {
        own: { remote: () => deleteRemote },
        engine: async () => fakeEngine,
      },
    });
    expect(engineCalls).toContain("plan:destroy");
    expect(deletedDestroy.destroyed.some((r) => r.address === "cloudflare_r2_bucket.app")).toBe(
      true,
    );
  });

  it("creates the deploy tag ONLY after waitSwarmHealthy succeeds, and never on failed deploys (T11311, FR-11317)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-tags-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      cicd: { ...base.cicd, deployTags: { enabled: true, release: true } },
    });

    // 1. Healthy deploy -> tagDeploy runs AFTER swarm-deploy and swarm-state.
    const events: string[] = [];
    const { remote: healthyBase } = makeFakeRemote(swarmInspectStdout({}));
    const healthyRemote: RemoteExec = {
      ...healthyBase,
      run: async (command, options) => {
        if (command.includes("swarm-deploy")) events.push("swarm-deploy");
        if (command.includes("swarm-state")) events.push("swarm-state");
        return healthyBase.run(command, options);
      },
    };
    const taggedInputs: { image: string; release: boolean; now: Date }[] = [];
    const { repository: healthyRepo } = fakeRepository({
      publish: async () => {
        events.push("publish");
        return {
          branch: "opscrew/deploy-setup",
          base: "main",
          published: true,
          pushed: true,
          storedNow: false,
        };
      },
      tagDeploy: async (input) => {
        events.push("tagDeploy");
        taggedInputs.push(input);
        return {
          tag: "deploy-20261214-000000",
          releaseUrl: "https://github.com/acme/shop/releases/tag/deploy-20261214-000000",
        };
      },
    });
    const ok = await provisionWith(
      deps,
      plan,
      { services: { own: { remote: () => healthyRemote } } },
      healthyRepo,
    );
    expect(ok.applied).toBe(true);
    expect(taggedInputs).toEqual([
      { image: IMAGE, release: true, now: new Date("2026-12-14T00:00:00Z") },
    ]);
    // L2: tagDeploy runs AFTER swarm-deploy, swarm-state, AND repository.publish.
    expect(events.indexOf("swarm-deploy")).toBeLessThan(events.indexOf("swarm-state"));
    expect(events.indexOf("swarm-state")).toBeLessThan(events.indexOf("publish"));
    expect(events.indexOf("publish")).toBeLessThan(events.indexOf("tagDeploy"));

    // L2: if deploy tagging throws after a healthy deploy, provision STILL succeeds and warns!
    const warnings: string[] = [];
    const dirWarn = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-tags-warn-"));
    dirs.push(dirWarn);
    const depsWarn = await makeDeps(dirWarn);
    depsWarn.reporter = { ...depsWarn.reporter, warn: (m: string) => warnings.push(m) };
    const { remote: warnRemote } = makeFakeRemote(swarmInspectStdout({}));
    const { repository: warnRepo } = fakeRepository({
      tagDeploy: async () => {
        throw new Error("GitHub 500 on tag");
      },
    });
    const warnRes = await provisionWith(
      depsWarn,
      plan,
      { services: { own: { remote: () => warnRemote } } },
      warnRepo,
    );
    expect(warnRes.applied).toBe(true);
    expect(warnings.some((w) => /could not create the deploy tag/i.test(w))).toBe(true);

    // 2. Unhealthy deploy -> waitSwarmHealthy fails and tagDeploy is NEVER called.
    const dir2 = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-tags-fail-"));
    dirs.push(dir2);
    const deps2 = await makeDeps(dir2);
    const { remote: failBase } = makeFakeRemote(swarmInspectStdout({}));
    const failingRemote: RemoteExec = {
      ...failBase,
      run: async (command, options) => {
        if (command.includes("swarm-state")) {
          const line = JSON.stringify({
            service: `opscrew-${plan.app.name}_app`,
            replicas: "0/1",
            update: { state: "rollback_completed", message: "healthcheck failed" },
            tasks: [{ id: "t1", state: "failed", desired: "shutdown", error: "non-zero exit" }],
          });
          return { exitCode: 0, stdout: `${line}\n`, stderr: "", timedOut: false };
        }
        return failBase.run(command, options);
      },
    };
    let failedTagCalls = 0;
    const { repository: failRepo } = fakeRepository({
      tagDeploy: async () => {
        failedTagCalls += 1;
        return { tag: "should-never-happen" };
      },
    });
    await expect(
      provisionWith(deps2, plan, { services: { own: { remote: () => failingRemote } } }, failRepo),
    ).rejects.toThrow(/doesn't run as it should/i);
    expect(failedTagCalls).toBe(0);
  });

  it("stops before repository.write() when Cloudflare Access was NOT applied (B5) and destroys stale Access when removed from plan (L3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-b5-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const withAccess = DeployPlanSchema.parse({
      ...base,
      dns: {
        ...base.dns,
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
      },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });

    // B5: simulate Cloudflare Access returning applied: false (e.g. cloudflare setup returns undefined via missing zone/token) -> MUST stop BEFORE repository.write().
    const { remote } = makeFakeRemote(swarmInspectStdout({}));
    const { repository, calls: repoCalls } = fakeRepository();
    const cfWithoutZone = {
      ...fakeCloudflare(),
      verifyToken: async () => ({ ok: true as const, id: "t", message: "ok" }),
      findZone: async () => undefined,
    };
    await expect(
      provisionWith(
        deps,
        withAccess,
        { services: { own: { remote: () => remote }, cloudflare: cfWithoutZone } },
        repository,
      ),
    ).rejects.toThrow();
    expect(repoCalls).toEqual([]);

    // L3: destroyOwnSwarm tears down existing Cloudflare Access state even when security.cloudflareAccess was dropped from plan.yaml.
    const dir3 = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-l3-"));
    dirs.push(dir3);
    const deps3 = await makeDeps(dir3);
    await recordOwnSwarmPin(deps3.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    await mkdir(join(deps3.paths.root, base.infra.dir), { recursive: true });
    await writeFile(join(deps3.paths.root, base.infra.dir, "main.tf"), "# access\n");
    const engineCalls: string[] = [];
    const fakeEngine = {
      info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
      async init() {},
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async plan(_d: string, planFile: string, opts?: { destroy?: boolean }) {
        engineCalls.push(opts?.destroy ? "plan:destroy" : "plan:apply");
        return {
          engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
          dir: _d,
          planFile,
          planHash: "e".repeat(64),
          createdAt: "2026-12-28T12:00:00.000Z",
          changes: [
            {
              address: "module.access.cloudflare_zero_trust_access_application.app[0]",
              type: "cloudflare_zero_trust_access_application",
              name: "app",
              provider: "cloudflare",
              action: "delete" as const,
            },
          ],
          counts: { create: 0, update: 0, delete: 1, replace: 0, noop: 0 },
          hasDestroy: true,
          planJson: {},
        };
      },
      async apply() {
        engineCalls.push("apply:destroy");
        return { ok: true, outputs: {}, log: "" };
      },
      async output() {
        return {};
      },
      async providerSchemas() {
        return {};
      },
      async listState() {
        return [];
      },
      async removeFromState() {},
      async importResource() {},
    } as unknown as IacEngine;

    const { remote: destroyRemote } = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: `opscrew-${base.app.name}`, Services: 2 }] }),
    );
    // Notice `baseNoAccess` has NO `security.cloudflareAccess`!
    const baseNoAccess = DeployPlanSchema.parse({
      ...base,
      infra: { ...base.infra, stateEncryption: false },
    });
    // Provisioning without it asks to remove it, so `--plan-only` names that plan and applies none.
    await writeFakeState(deps3.paths);
    const planned = await provisionOwnSwarm(deps3, baseNoAccess, {
      planOnly: true,
      services: { own: { remote: () => remote }, engine: async () => fakeEngine },
    });
    expect(planned.notChecked ?? planned.later).toBeUndefined();
    expect(await namedPlans(deps3, baseNoAccess, planned)).toContainEqual([
      "removal of the app's Cloudflare Access",
      "e".repeat(64),
      [baseNoAccess.app.name],
    ]);
    expect(engineCalls).toEqual(["plan:destroy"]);
    engineCalls.length = 0;
    const destroyed = await destroyOwnSwarm(deps3, baseNoAccess, {
      services: { own: { remote: () => destroyRemote }, engine: async () => fakeEngine },
    });
    expect(engineCalls).toContain("plan:destroy");
    expect(engineCalls).toContain("apply:destroy");
    expect(
      destroyed.destroyed.some(
        (r) => r.address === "module.access.cloudflare_zero_trust_access_application.app[0]",
      ),
    ).toBe(true);
  });

  it("installs Own Swarm snapshot & drill systemd timers in provisionOwnSwarm and removes them in destroyOwnSwarm (B1)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-sched-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      snapshots: {
        schedule: { every: "daily", keep: 4 },
        drills: { schedule: "weekly" },
      },
    });
    const { remote, calls } = makeFakeRemote(swarmInspectStdout({}));
    const res = await provisionOwnSwarm(deps, plan, {
      services: { own: { remote: () => remote } },
    });
    expect(res.applied).toBe(true);
    expect(
      calls.some((c) =>
        c.cmd.includes(`systemctl enable --now 'opscrew-swarm-snapshot-${plan.app.name}.timer'`),
      ),
    ).toBe(true);
    expect(
      calls.some((c) =>
        c.cmd.includes(`systemctl enable --now 'opscrew-swarm-drill-${plan.app.name}.timer'`),
      ),
    ).toBe(true);

    const { remote: destroyRemote, calls: destroyCalls } = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: `opscrew-${plan.app.name}`, Services: 2 }] }),
    );
    const destroyed = await destroyOwnSwarm(deps, plan, {
      services: { own: { remote: () => destroyRemote } },
    });
    expect(
      destroyCalls.some((c) =>
        c.cmd.includes(`systemctl disable --now 'opscrew-swarm-snapshot-${plan.app.name}.timer'`),
      ),
    ).toBe(true);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-snapshot-${plan.app.name}`,
      ),
    ).toBe(true);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-drill-${plan.app.name}`,
      ),
    ).toBe(true);
  });

  it("removes stale snapshot & drill systemd timers when schedule is turned off in provisionOwnSwarm AND in destroyOwnSwarm even with no schedule in plan.yaml (R3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-r3-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const planWithSched = DeployPlanSchema.parse({
      ...base,
      snapshots: { schedule: { every: "daily", keep: 4 }, drills: { schedule: "weekly" } },
    });
    const planNoSched = DeployPlanSchema.parse({ ...base, snapshots: undefined });

    // 0. Initial provision installs the stack, pin, generated DB values, and snapshot+drill timers.
    const initFake = makeFakeRemote(swarmInspectStdout({}));
    const initRes = await provisionOwnSwarm(deps, planWithSched, {
      services: { own: { remote: () => initFake.remote } },
    });
    expect(initRes.applied).toBe(true);
    const calls: { cmd: string; input?: string }[] = [];
    const baseFake = makeFakeRemote(
      swarmInspectStdout({ stacks: [{ Name: `opscrew-${planNoSched.app.name}`, Services: 2 }] }),
    );
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        calls.push({
          cmd: command,
          ...(options?.input === undefined ? {} : { input: options.input }),
        });
        if (command.includes("HAS_SNAPSHOT=1")) {
          return {
            exitCode: 0,
            stdout: "HAS_SNAPSHOT=1\nHAS_DRILL=1\n",
            stderr: "",
            timedOut: false,
          };
        }
        return baseFake.remote.run(command, options);
      },
    };

    // 1. --plan-only mentions the planned removal of stale timers without mutating.
    const planOnly = await provisionOwnSwarm(deps, planNoSched, {
      planOnly: true,
      services: { own: { remote: () => remote } },
    });
    expect(planOnly.applied).toBe(false);
    expect(calls.some((c) => c.cmd.includes("systemctl disable --now"))).toBe(false);

    // 2. Apply removes BOTH snapshot AND drill timers/units/scripts!
    const applied = await provisionOwnSwarm(deps, planNoSched, {
      services: { own: { remote: () => remote } },
    });
    expect(applied.applied).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.cmd.includes(
            `systemctl disable --now 'opscrew-swarm-snapshot-${planNoSched.app.name}.timer'`,
          ) &&
          c.cmd.includes(
            `systemctl disable --now 'opscrew-swarm-drill-${planNoSched.app.name}.timer'`,
          ),
      ),
    ).toBe(true);

    // 3. destroyOwnSwarm removes BOTH snapshot & drill timers even when plan.snapshots is absent!
    const destroyCalls: string[] = [];
    const destroyRemote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        destroyCalls.push(command);
        if (command.includes("HAS_SNAPSHOT=1")) {
          return {
            exitCode: 0,
            stdout: "HAS_SNAPSHOT=1\nHAS_DRILL=1\n",
            stderr: "",
            timedOut: false,
          };
        }
        return baseFake.remote.run(command, options);
      },
    };
    const destroyed = await destroyOwnSwarm(deps, planNoSched, {
      services: { own: { remote: () => destroyRemote } },
    });
    expect(
      destroyCalls.some(
        (c) =>
          c.includes(
            `systemctl disable --now 'opscrew-swarm-snapshot-${planNoSched.app.name}.timer'`,
          ) &&
          c.includes(`systemctl disable --now 'opscrew-swarm-drill-${planNoSched.app.name}.timer'`),
      ),
    ).toBe(true);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-drill-${planNoSched.app.name}`,
      ),
    ).toBe(true);
  });

  it("preserves nested module paths (modules/.../main.tf) in --plan-only Cloudflare Access preview dir without overwriting root main.tf (R6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-r6-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    deps.env = { CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token") };
    const base = await makeOwnSwarmPlan();
    const cfPlan = DeployPlanSchema.parse({
      ...base,
      dns: {
        ...base.dns,
        provider: "cloudflare",
        domain: "shop.example.com",
        zone: "example.com",
        proxied: true,
      },
      infra: { ...base.infra, stateEncryption: false },
      security: {
        ...base.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["owner@example.com"] },
      },
    });
    const { remote } = makeFakeRemote(swarmInspectStdout({}));
    let rootMainContent = "";
    let moduleMainContent = "";
    const fakeEngine = {
      info: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
      async init() {},
      async validate() {
        return { valid: true, diagnostics: [] };
      },
      async plan(planDir: string, planFile: string) {
        rootMainContent = await readFile(join(planDir, "main.tf"), "utf8");
        moduleMainContent = await readFile(
          join(planDir, "..", "modules", "cloudflare-access", "main.tf"),
          "utf8",
        );
        return {
          engine: { name: "tofu" as const, version: "1.8.0", binary: "tofu" },
          dir: planDir,
          planFile,
          planHash: "f".repeat(64),
          createdAt: "2026-12-28T12:00:00.000Z",
          changes: [
            {
              address: "module.access.cloudflare_zero_trust_access_application.app[0]",
              type: "cloudflare_zero_trust_access_application",
              name: "app",
              provider: "cloudflare",
              action: "create" as const,
            },
          ],
          counts: { create: 1, update: 0, delete: 0, replace: 0, noop: 0 },
          hasDestroy: false,
          planJson: {},
        };
      },
      async apply() {
        throw new Error("apply must not run in --plan-only");
      },
      async output() {
        return {};
      },
      async providerSchemas() {
        return {};
      },
      async listState() {
        return [];
      },
      async removeFromState() {},
      async importResource() {},
    } as unknown as IacEngine;

    const cf = fakeCloudflare();
    const zone = await cf.findZone("example.com");
    const sharedCf = fakeSharedCloudflare();
    await sharedCf.createAccessOrganization(zone?.accountId ?? "", "team.cloudflareaccess.com");
    await sharedCf.createOneTimePinProvider(zone?.accountId ?? "");
    const result = await provisionOwnSwarm(deps, cfPlan, {
      planOnly: true,
      services: {
        own: { remote: () => remote },
        engine: async () => fakeEngine,
        cloudflare: cf,
        sharedCloudflare: sharedCf,
      },
    });
    expect(result.applied).toBe(false);
    expect(result.planHash).toBe("f".repeat(64));
    // Named for its approval too: it has no saved plan of its own.
    expect(await namedPlans(deps, cfPlan, result)).toContainEqual([
      "Cloudflare Access for the app",
      "f".repeat(64),
      [],
    ]);
    // Root main.tf and nested modules/cloudflare-access/main.tf MUST BOTH exist and be distinct!
    expect(rootMainContent).toContain("cloudflare-access");
    expect(moduleMainContent).toContain("cloudflare_zero_trust_access_application");
    expect(rootMainContent).not.toBe(moduleMainContent);

    // Refused in the run that applies, one that deletes says which name approves it as well.
    const { approvals } = deps;
    deps.approvals = {
      ...approvals,
      request: async (request: ApprovalRequest) => ({
        ...(await approvals.request(request)),
        approved: request.kind !== "iac-apply",
      }),
    } as unknown as PhaseDeps["approvals"];
    const deleting = {
      ...fakeEngine,
      plan: async (planDir: string, planFile: string) => ({
        ...(await fakeEngine.plan(planDir, planFile)),
        hasDestroy: true,
      }),
    };
    await expect(
      provisionOwnSwarm(deps, cfPlan, {
        services: {
          own: { remote: () => remote },
          engine: async () => deleting,
          cloudflare: cf,
          sharedCloudflare: sharedCf,
        },
      }),
    ).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
      hint: expect.stringContaining(`--approve ${"f".repeat(64)} --confirm ${cfPlan.app.name}\``),
    });
  });

  it("removes stale snapshot & drill systemd timers in destroyOwnSwarm even when the Swarm stack is already absent (S3)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-s3-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    await recordOwnSwarmPin(deps.paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    const base = await makeOwnSwarmPlan();
    const planNoSched = DeployPlanSchema.parse({ ...base, snapshots: undefined });

    const calls: string[] = [];
    // Notice `stacks: []` — the Swarm stack is ALREADY gone on the manager!
    const baseFake = makeFakeRemote(swarmInspectStdout({ stacks: [] }));
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        calls.push(command);
        if (command.includes("HAS_SNAPSHOT=1")) {
          return {
            exitCode: 0,
            stdout: "HAS_SNAPSHOT=1\nHAS_DRILL=1\n",
            stderr: "",
            timedOut: false,
          };
        }
        return baseFake.remote.run(command, options);
      },
    };

    const destroyed = await destroyOwnSwarm(deps, planNoSched, {
      services: { own: { remote: () => remote } },
    });
    expect(
      calls.some(
        (c) =>
          c.includes(
            `systemctl disable --now 'opscrew-swarm-snapshot-${planNoSched.app.name}.timer'`,
          ) &&
          c.includes(`systemctl disable --now 'opscrew-swarm-drill-${planNoSched.app.name}.timer'`),
      ),
    ).toBe(true);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-snapshot-${planNoSched.app.name}`,
      ),
    ).toBe(true);
    expect(
      destroyed.destroyed.some(
        (r) => r.address === `systemd_timer.opscrew-swarm-drill-${planNoSched.app.name}`,
      ),
    ).toBe(true);
  });

  it("deploys dedicated Swarm add-on stacks, reuses them for a second app, and keeps them on disable/destroy while another app uses them (T11313, FR-11318)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-addons-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const withBeszel = DeployPlanSchema.parse({
      ...base,
      observability: {
        beszel: {
          enabled: true,
          version: "0.21.1",
          mode: "hub",
          access: "local",
          memoryMb: { hub: 192, agent: 64 },
        },
      },
    });
    const withoutBeszel = DeployPlanSchema.parse({ ...base, observability: undefined });

    const deployedAddons: { command: string; input?: string }[] = [];
    /** The Swarm secrets made for it, by name. */
    const secrets = new Map<string, string>();
    const removedAddons: string[] = [];
    const deployedApps = new Set<string>();
    let beszelPresent = false;
    let beszelStack = "";
    let serviceLabelLines: string[] = [];

    const makeAddonRemote = (): RemoteExec => {
      const baseFake = makeFakeRemote(
        swarmInspectStdout({
          stacks: [
            ...[...deployedApps].map((name) => ({ Name: name, Services: 1 })),
            ...(beszelPresent ? [{ Name: "opscrew-beszel", Services: 3 }] : []),
          ],
        }),
      );
      return {
        host: "203.0.113.10",
        async run(command, options) {
          if (command.includes('index .Spec.Labels "com.docker.stack.namespace"')) {
            const lines = [
              ...serviceLabelLines,
              ...[...secrets.keys()].map((name) => `@secret beszel ${name}`),
              ...(beszelPresent
                ? [
                    `opscrew-beszel ${recordLabels(beszelStack)} ${[...secrets.keys()].map((name) => `@uses=${name}`).join(" ")}`,
                  ]
                : []),
            ];
            return {
              exitCode: 0,
              stdout: lines.join("\n"),
              stderr: "",
              timedOut: false,
            };
          }
          if (command.includes("docker secret create")) {
            const name = /SECRET_NAME='([^']+)'/.exec(command)?.[1] ?? "";
            const [value = ""] = (options?.input ?? "").split("\n");
            secrets.set(name, Buffer.from(value, "base64").toString("utf8"));
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (command.includes("swarm-addon-write") && command.includes("swarm-stack.yaml")) {
            beszelStack = options?.input ?? "";
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (command.includes("swarm-addon-file")) {
            return { exitCode: 0, stdout: beszelStack, stderr: "", timedOut: false };
          }
          if (command.includes("docker stack deploy") && command.includes("'opscrew-beszel'")) {
            deployedAddons.push({
              command,
              ...(options?.input === undefined ? {} : { input: options.input }),
            });
            beszelPresent = true;
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          if (command.includes("docker stack rm") && command.includes("'opscrew-beszel'")) {
            removedAddons.push(command);
            beszelPresent = false;
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
          }
          const appDeploy = /STACK_NAME='(opscrew-[^']+)'/.exec(command);
          if (appDeploy?.[1] !== undefined && command.includes("docker stack deploy")) {
            deployedApps.add(appDeploy[1]);
          }
          if (appDeploy?.[1] !== undefined && command.includes("docker stack rm")) {
            deployedApps.delete(appDeploy[1]);
          }
          return baseFake.remote.run(command, options);
        },
      };
    };

    // 1. First provision deploys dedicated `opscrew-beszel` stack with real non-empty secrets streamed on stdin (B3).
    await provisionOwnSwarm(deps, withBeszel, {
      services: { own: { remote: makeAddonRemote } },
    });
    expect(deployedAddons).toHaveLength(1);
    expect(beszelPresent).toBe(true);
    const stdinMap = Object.fromEntries(
      (deployedAddons[0]?.input ?? "")
        .split("\n")
        .filter((l) => l.includes("\t"))
        .map((l) => {
          const [k, v = ""] = l.split("\t");
          return [k, Buffer.from(v, "base64").toString("utf8")];
        }),
    );
    expect(stdinMap.BESZEL_KEY).toMatch(/^ssh-ed25519 /);
    expect(stdinMap.BESZEL_USER_EMAIL).toBe("admin@opscrew.invalid");
    // The passwords and tokens are Swarm secrets made before it: the stack gets only their names.
    const secretFor = (key: string) => secrets.get(stdinMap[`${key}_SECRET`] ?? "") ?? "";
    expect(secretFor("BESZEL_TOKEN")).toMatch(/^[0-9a-f]{48}$/);
    expect(secretFor("BESZEL_PASSWORD").length).toBeGreaterThanOrEqual(24);
    expect(secretFor("BESZEL_HUB_KEY")).toContain("OPENSSH PRIVATE KEY");
    expect(secrets.size).toBe(3);
    // Registered with the redactor, and in no command or input of the deploy.
    for (const value of secrets.values()) {
      expect(JSON.stringify(deployedAddons)).not.toContain(value.split("\n")[1] ?? value);
      expect(deps.redactor.redact(`it is ${value}`)).not.toContain(value);
    }

    // Drift compares the stack that is there with the one the plan as it is now would deploy.
    const addonDrift = async (plan: DeployPlan) =>
      (
        await ownSwarmDrift(deps, plan, { services: { own: { remote: makeAddonRemote } } })
      ).host?.differences
        .map(({ title }) => title)
        .filter((title) => title.startsWith("Add-on stack") && !title.endsWith("run whole"));
    expect(await addonDrift(withBeszel)).toEqual([]);
    const beszelBlock = withBeszel.observability?.beszel;
    expect(
      await addonDrift(
        DeployPlanSchema.parse({
          ...withBeszel,
          observability: { beszel: { ...beszelBlock, memoryMb: { hub: 256, agent: 64 } } },
        }),
      ),
    ).toEqual(["Add-on stack opscrew-beszel differs from the plan"]);
    serviceLabelLines = [`opscrew-${base.app.name} dev.opscrew.addon.beszel=true`];
    expect(await addonDrift(withoutBeszel)).toEqual([
      "Add-on stack opscrew-beszel is still on the Swarm after it was turned off",
    ]);

    // 2. Second app on the same Swarm enables Beszel -> reuses existing `opscrew-beszel`.
    const dir2 = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-addons2-"));
    dirs.push(dir2);
    const deps2 = await makeDeps(dir2);
    const app2Plan = DeployPlanSchema.parse({
      ...withBeszel,
      app: { ...withBeszel.app, name: "shop2" },
    });
    await provisionOwnSwarm(deps2, app2Plan, {
      services: { own: { remote: makeAddonRemote } },
    });
    expect(deployedAddons).toHaveLength(1); // Reused — NOT redeployed!

    // 3. Turning Beszel off on app1 while `opscrew-shop2` still uses it keeps `opscrew-beszel`.
    serviceLabelLines = [
      `opscrew-${base.app.name} dev.opscrew.addon.beszel=true`,
      "opscrew-shop2 dev.opscrew.addon.beszel=true",
    ];
    await provisionOwnSwarm(deps, withoutBeszel, {
      services: { own: { remote: makeAddonRemote } },
    });
    expect(removedAddons).toHaveLength(0);
    expect(beszelPresent).toBe(true);

    // 4. Destroying app1 while `opscrew-shop2` still uses Beszel also keeps `opscrew-beszel`.
    await destroyOwnSwarm(deps, withBeszel, {
      services: { own: { remote: makeAddonRemote } },
    });
    expect(removedAddons).toHaveLength(0);
    expect(beszelPresent).toBe(true);

    // 5. Destroying app2 (the last user of Beszel) removes `opscrew-beszel` cleanly.
    serviceLabelLines = ["opscrew-shop2 dev.opscrew.addon.beszel=true"];
    const destroyed2 = await destroyOwnSwarm(deps2, app2Plan, {
      services: { own: { remote: makeAddonRemote } },
    });
    expect(removedAddons).toHaveLength(1);
    for (const name of secrets.keys()) expect(removedAddons[0]).toContain(name);
    expect(beszelPresent).toBe(false);
    expect(
      destroyed2.destroyed.some((r) => r.address === "docker_swarm_stack.opscrew-beszel"),
    ).toBe(true);
  });

  it("deploys the monitoring stack on the run that makes its password", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-monitoring-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const plan = DeployPlanSchema.parse({
      ...(await makeOwnSwarmPlan()),
      observability: {
        monitoring: {
          enabled: true,
          where: { kind: "app" },
          versions: { prometheus: "3.13.3", loki: "3.7.2", grafana: "13.0.2", alloy: "1.21.3" },
          retention: { metricsMaxGb: 10 },
        },
      },
    });
    const fake = makeFakeRemote(swarmInspectStdout({ stacks: [] }));
    const deployed: string[] = [];
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        const stack = /STACK_NAME='(opscrew-[^']+)'/.exec(command)?.[1];
        if (stack !== undefined && command.includes("docker stack deploy")) deployed.push(stack);
        return fake.remote.run(command, options);
      },
    };
    await provisionOwnSwarm(deps, plan, { services: { own: { remote: () => remote } } });
    expect(deployed).toEqual(["opscrew-monitoring"]);
    expect((await monitoringValues(deps))?.grafanaAdminPassword).toMatch(/^[A-Za-z0-9]{32}$/);
  });

  describe("an add-on that the apps of a Swarm share", () => {
    const grafana = (user: string, version = "1.21.3") => ({
      observability: {
        grafanaCloud: {
          enabled: true,
          version,
          metrics: { url: "https://prom.example.com/push", user },
          logs: { url: "https://logs.example.com/push", user },
        },
      },
    });

    /** A project on `swarm`: its runs, what it was asked to approve and what it was told. */
    async function project(swarm: ReturnType<typeof addonSwarm>, app: string) {
      const dir = await mkdtemp(join(tmpdir(), `opscrew-own-swarm-share-${app}-`));
      dirs.push(dir);
      const deps = await makeDeps(dir);
      const token = fakeSecret("generic-password", `grafana-${app}`);
      deps.env = { OPSCREW_GRAFANA_CLOUD_TOKEN: token };
      const said: string[] = [];
      const say = (text: string) => void said.push(text);
      deps.reporter = { ...deps.reporter, info: say, warn: say };
      const asked: ApprovalRequest[] = [];
      const refuse = new Set<string>();
      const { request } = deps.approvals;
      deps.approvals.request = async (one) => {
        asked.push(one);
        const answer = await request(one);
        const refused = [...refuse].some((stack) => one.title.includes(`"${stack}"`));
        return refused ? { ...answer, approved: false } : answer;
      };
      const base = await makeOwnSwarmPlan();
      const planOf = (settings: Record<string, unknown>) =>
        DeployPlanSchema.parse({ ...base, app: { ...base.app, name: app }, ...settings });
      return {
        token,
        refuse,
        /** Provisions, and returns what was asked and said of `stack`. */
        async provision(settings: Record<string, unknown>, stack: string, planOnly = false) {
          asked.length = 0;
          said.length = 0;
          await provisionOwnSwarm(deps, planOf(settings), { planOnly, services: swarm.services });
          return {
            asked: asked.filter(({ title }) => title.includes(`"${stack}"`)),
            said: said.filter((text) => text.includes(stack)).join("\n"),
          };
        },
        destroy: (settings: Record<string, unknown>) =>
          destroyOwnSwarm(deps, planOf(settings), { services: swarm.services }),
        drift: async (settings: Record<string, unknown>) =>
          (
            await ownSwarmDrift(deps, planOf(settings), { services: swarm.services })
          ).host?.differences.filter(
            ({ title }) => title.includes("Add-on stack") && !title.endsWith("run whole"),
          ) ?? [],
      };
    }

    it("leaves another project's Grafana Cloud account and Headscale policy as they are", async () => {
      const headscale = {
        headscale: { enabled: true, version: "0.29.8", hostname: "mesh.example.com" },
      };
      for (const [stack, first, second] of [
        ["opscrew-grafana-cloud", grafana("1234567"), grafana("7654321")],
        ["opscrew-headscale", headscale, headscale],
      ] as const) {
        const swarm = addonSwarm();
        const shop = await project(swarm, "shop");
        const blog = await project(swarm, "blog");
        expect((await shop.provision(first, stack)).asked).toHaveLength(1);
        const before = swarm.addons.get(stack);
        const run = await blog.provision(second, stack);
        expect(run.asked, stack).toEqual([]);
        expect(run.said).toContain("has the settings of opscrew-shop, whose project turned it on");
        expect(swarm.addons.get(stack)).toBe(before);
        expect(await blog.drift(second)).toEqual([
          expect.objectContaining({
            title: `Add-on stack ${stack} is not as this project's plan has it`,
            detail: expect.stringContaining("opscrew-shop"),
            restoredByProvision: false,
          }),
        ]);
        expect(await shop.drift(first)).toEqual([]);
      }
    });

    it("moves only the versions on for another project, and names who else uses the add-on", async () => {
      const stack = "opscrew-grafana-cloud";
      const swarm = addonSwarm();
      const shop = await project(swarm, "shop");
      const blog = await project(swarm, "blog");
      await shop.provision(grafana("1234567", "1.21.2"), stack);
      const { asked } = await blog.provision(grafana("7654321"), stack);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.details).toMatch(
        /Set up by opscrew-shop, whose settings and passwords stay\. Only its versions change: .*1\.21\.2 → 1\.21\.3/,
      );
      expect(asked[0]?.details).toContain("Also used by: opscrew-shop");
      const now = swarm.addons.get(stack);
      expect(now?.file).toContain("1234567");
      expect(now?.file).not.toContain("7654321");
      expect(recordLabels(now?.file ?? "")).toContain("dev.opscrew.addon-owner=opscrew-shop");
      // Its token stays on the server, and this project's isn't sent.
      expect(now?.command).toContain("KEPT='GRAFANA_API_KEY/alloy/GRAFANA_API_KEY'");
      expect(now?.input).not.toContain(Buffer.from(blog.token).toString("base64"));
      expect(now?.input).not.toContain(Buffer.from(shop.token).toString("base64"));
    });

    it("lets the next user take it over once the owner's app no longer uses it", async () => {
      const stack = "opscrew-grafana-cloud";
      const swarm = addonSwarm();
      const shop = await project(swarm, "shop");
      const blog = await project(swarm, "blog");
      await shop.provision(grafana("1234567"), stack);
      await blog.provision(grafana("7654321"), stack);
      swarm.users.delete("opscrew-shop");
      const { asked } = await blog.provision(grafana("7654321"), stack);
      expect(asked[0]?.details).toContain(
        "Set up by opscrew-shop, which has no service here that uses it",
      );
      const now = swarm.addons.get(stack);
      expect(now?.file).toContain("7654321");
      expect(recordLabels(now?.file ?? "")).toContain("dev.opscrew.addon-owner=opscrew-blog");
      expect(now?.input).toContain(Buffer.from(blog.token).toString("base64"));
    });

    it("warns when an add-on it deployed doesn't run, and goes on", async () => {
      const stack = "opscrew-grafana-cloud";
      const swarm = addonSwarm();
      const shop = await project(swarm, "shop");
      swarm.down.add(stack);
      const { said } = await shop.provision(grafana("1234567"), stack);
      expect(said).toMatch(/opscrew-grafana-cloud doesn't run whole\. .*alloy isn't on the Swarm/);
      expect(said).toContain(`\`docker stack ps --no-trunc ${stack}\` on the Swarm's manager`);
      expect(swarm.addons.has(stack)).toBe(true);
      // Reused as it is: nothing was deployed, so nothing is waited for.
      expect((await shop.provision(grafana("1234567"), stack)).said).not.toContain("run whole");
      swarm.down.clear();
      expect((await shop.provision(grafana("7654321"), stack)).said).not.toContain("run whole");
    });

    it("never takes data over with its own passwords when the ones it has aren't found", async () => {
      const stack = "opscrew-beszel";
      const swarm = addonSwarm();
      const shop = await project(swarm, "shop");
      const blog = await project(swarm, "blog");
      const beszel = (hub: number) => ({
        observability: {
          beszel: { enabled: true, version: "0.21.1", memoryMb: { hub, agent: 64, proxy: 32 } },
        },
      });
      await shop.provision(beszel(192), stack);
      const before = swarm.addons.get(stack);
      swarm.users.delete("opscrew-shop");
      // The fake's manager lists no Swarm secret of its services.
      for (const one of [blog, shop]) {
        const { asked, said } = await one.provision(beszel(256), stack);
        expect(asked).toEqual([]);
        expect(said).toContain("doesn't find the passwords and keys it was set up with");
        expect(swarm.addons.get(stack)).toBe(before);
      }
    });

    it("offers the owner a removal again that wasn't approved, and nobody else's app one", async () => {
      const stack = "opscrew-grafana-cloud";
      const swarm = addonSwarm();
      const shop = await project(swarm, "shop");
      const docs = await project(swarm, "docs");
      await shop.provision(grafana("1234567"), stack);
      shop.refuse.add(stack);
      const first = await shop.provision({}, stack);
      expect(first.asked).toHaveLength(1);
      expect(first.said).toContain("--plan-only");
      // Its app doesn't use it any more: the record says whose it is.
      expect(swarm.users.get("opscrew-shop")).toEqual([]);
      expect(await shop.drift({})).toEqual([
        expect.objectContaining({ title: expect.stringContaining("after it was turned off") }),
      ]);
      // An app that never used it, while the one it is for has no running service.
      expect((await docs.provision({}, stack)).asked).toEqual([]);
      expect(await docs.drift({})).toEqual([]);
      // Nor does its removal take the add-on along: it says whose it is, and that nobody uses it.
      expect((await docs.destroy({})).remaining).toContainEqual(
        expect.stringMatching(
          /^The add-on stack opscrew-grafana-cloud: no app on this Swarm uses it now, and the project of opscrew-shop set it up/,
        ),
      );
      expect(swarm.addons.has(stack)).toBe(true);
      // Both hashes, since the app's stack is asked for first.
      const shown = await shop.provision({}, stack, true);
      expect(shown.said).toMatch(
        /Approve it with the stack: `[^`]*--approve [0-9a-f]{64} --approve [0-9a-f]{64} --confirm opscrew-grafana-cloud`/,
      );
      shop.refuse.clear();
      expect((await shop.provision({}, stack)).asked).toHaveLength(1);
      expect(swarm.addons.has(stack)).toBe(false);
    });
  });

  it("validates required add-on secrets BEFORE deploying the app stack or mutating the Swarm (L4)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-addon-l4-"));
    dirs.push(dir);
    const deps = await makeDeps(dir);
    const base = await makeOwnSwarmPlan();
    const withGrafanaCloud = DeployPlanSchema.parse({
      ...base,
      observability: {
        grafanaCloud: {
          enabled: true,
          version: "1.21.3",
          metrics: { url: "https://prom.example.com/push", user: "123" },
          logs: { url: "https://logs.example.com/push", user: "456" },
        },
      },
    });
    const baseFake = makeFakeRemote(swarmInspectStdout({ stacks: [] }));
    const mutatingCalls: string[] = [];
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        if (command.includes("docker stack deploy") || command.includes("swarm-addon-write")) {
          mutatingCalls.push(command);
        }
        return baseFake.remote.run(command, options);
      },
    };
    await expect(
      provisionOwnSwarm(deps, withGrafanaCloud, {
        services: { own: { remote: () => remote } },
      }),
    ).rejects.toThrow(/missing required value \(OPSCREW_GRAFANA_CLOUD_TOKEN\)/);
    expect(mutatingCalls).toHaveLength(0);
  });

  it("preserves and clamps live Swarm replica counts for Own Swarm autoscaled deploys (T11322)", async () => {
    const base = await makeOwnSwarmPlan();
    const scaled = DeployPlanSchema.parse({
      ...base,
      storage: undefined,
      deploy: { ...base.deploy, strategy: "rolling" },
      processes: {
        workers: [
          {
            name: "jobs",
            command: "node worker.js",
            count: 1,
            enabled: true,
            source: "user",
            stopGraceSeconds: 30,
          },
        ],
        cron: [],
      },
      scaling: {
        swarmAutoscale: {
          app: base.app.name,
          environment: "prod",
          billing: "kept",
          monthlyBudgetCap: { amount: 50, currency: "EUR" },
          web: {
            minCopies: 2,
            maxCopies: 6,
            triggers: [{ metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30 }],
            allowScaleInRemoval: true,
          },
          workers: [
            {
              worker: "jobs",
              minCopies: 1,
              maxCopies: 4,
              backlog: {
                command: "node queue.js",
                unit: "jobs",
                scaleOutAbove: 10,
                scaleInBelow: 2,
              },
              allowScaleInRemoval: true,
            },
          ],
        },
      },
    });

    // First deploy (no live services) -> defaults to minCopies
    const first = resolveOwnSwarmAutoscaleReplicas(scaled, {});
    expect(first.env).toEqual({
      OPSCREW_APP_REPLICAS: "2",
      OPSCREW_WORKER_JOBS_REPLICAS: "1",
    });

    // Live counts inside bounds -> preserved verbatim
    const live = resolveOwnSwarmAutoscaleReplicas(scaled, { app: 4, jobs: 3 });
    expect(live.env).toEqual({
      OPSCREW_APP_REPLICAS: "4",
      OPSCREW_WORKER_JOBS_REPLICAS: "3",
    });

    // Out-of-bounds live counts -> clamped to [minCopies, maxCopies]
    const clamped = resolveOwnSwarmAutoscaleReplicas(scaled, { app: 10, jobs: 0 });
    expect(clamped.env).toEqual({
      OPSCREW_APP_REPLICAS: "6",
      OPSCREW_WORKER_JOBS_REPLICAS: "1",
    });
  });
});
