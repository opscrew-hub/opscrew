import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planSwarmDeploy, type SwarmHostFacts } from "@opscrew/connector-ssh-host";
import { OpsCrewError, resolveProjectPaths } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, parseArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatOwnSwarmDeployTag,
  isOwnSwarmPlan,
  ownSwarmPinFile,
  ownSwarmPublishedPorts,
  ownSwarmStack,
  readOwnSwarmPin,
  recordOwnSwarmPin,
  removeOwnSwarmPin,
  requireOwnSwarmDeploys,
  requireOwnSwarmStack,
  resolveOwnSwarmNode,
  swarmCloudflareAccessWarnings,
  swarmCompanionTmpfsWarnings,
  swarmCopiesWarnings,
  swarmEncryptionWarnings,
} from "./swarm";
import { swarmHealthyMinutes, swarmReplaceMinutes } from "./swarm-stages";

const NODE_A = "aaaaaaaaaaaaaaaaaaaaaaaaa";
const NODE_B = "bbbbbbbbbbbbbbbbbbbbbbbbb";
const CLUSTER_1 = "cluster-11111111111111111";
const CLUSTER_2 = "cluster-22222222222222222";

const PLAN_FIXTURE = new URL("../../../plan-schema/src/__fixtures__/plan.yaml", import.meta.url);

async function makeOwnSwarmPlan(overrides?: {
  access?: "public" | "tunnel";
  proxied?: boolean;
  snapshots?: boolean;
}) {
  const base = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "plan.yaml");
  return DeployPlanSchema.parse({
    ...base,
    // The fixture limits SSH, which a Swarm refuses (#670).
    security: { ...base.security, sshAllowedCidrs: ["0.0.0.0/0", "::/0"] },
    dns: {
      ...base.dns,
      proxied: overrides?.proxied ?? false,
    },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: overrides?.access ?? "public",
      swarm: true,
    },
    deploy: {
      ...base.deploy,
      snapshots: overrides?.snapshots ?? false,
    },
  });
}

function activeManagerFacts(overrides: Partial<SwarmHostFacts> = {}): SwarmHostFacts {
  return {
    active: true,
    controlAvailable: true,
    clusterId: CLUSTER_1,
    nodeId: NODE_A,
    nodes: 1,
    managers: 1,
    stacks: [],
    services: [],
    findings: [],
    ...overrides,
  };
}

describe("how long provision waits for the Swarm's services (#619)", () => {
  it("gives an app's own health check its start period and its tries on top, also to go back", async () => {
    const plan = await makeOwnSwarmPlan();
    expect(swarmHealthyMinutes(plan)).toBe(10);
    const { port: _port, healthPath: _path, ...app } = plan.app;
    const checked = (healthCheck: typeof plan.app.healthCheck) =>
      swarmHealthyMinutes({ ...plan, app: { ...app, healthCheck } });
    expect(checked({ kind: "process" })).toBe(10);
    expect(checked({ kind: "command", command: "true" })).toBe(15);
    expect(checked({ kind: "command", command: "true", startPeriodSeconds: 900 })).toBe(43);
  });

  it("counts deploy.healthTimeoutSeconds and the companions' own checks too", async () => {
    const plan = await makeOwnSwarmPlan();
    const slow = { ...plan, deploy: { ...plan.deploy, healthTimeoutSeconds: 900 } };
    expect(swarmHealthyMinutes(slow)).toBe(40);
    const image = { repository: "example/search", tag: "1", digest: `sha256:${"b".repeat(64)}` };
    const beside = DeployPlanSchema.parse({
      ...plan,
      companions: [{ name: "search", image, memoryMb: 128 }],
    });
    expect(swarmHealthyMinutes(beside)).toBe(20);
    expect(swarmHealthyMinutes({ ...beside, deploy: slow.deploy })).toBe(40);
  });

  it("gives each further copy of the app, or of the worker with the most, its own time (113)", async () => {
    const plan = await makeOwnSwarmPlan();
    const twenty = { ...plan, app: { ...plan.app, replicas: 20 } };
    // Swarm replaces them one after another, a minute each.
    expect(swarmHealthyMinutes(twenty)).toBe(10 + 19);
    const workers = ["mail", "video"].map((name) => ({
      name,
      command: "bin/worker",
      source: "library" as const,
      enabled: name === "mail",
      count: name === "mail" ? 4 : 9,
      single: false,
      stopGraceSeconds: 30,
      memoryMb: 256,
    }));
    const processes = { ...plan.processes, workers };
    expect(swarmHealthyMinutes({ ...plan, processes })).toBe(10 + 3);
    expect(swarmHealthyMinutes({ ...twenty, processes })).toBe(10 + 19);
    // Each may take as long to start as the app's check gives it.
    const slow = { ...twenty, deploy: { ...plan.deploy, healthTimeoutSeconds: 120 } };
    expect(swarmHealthyMinutes(slow)).toBe(10 + 4 + 19 * 3);
  });

  it("counts every copy's time the same way for how long a rotation's switch takes (113)", async () => {
    const plan = await makeOwnSwarmPlan();
    expect(swarmReplaceMinutes(plan)).toBe(1);
    const twenty = { ...plan, app: { ...plan.app, replicas: 20 } };
    expect(swarmReplaceMinutes(twenty)).toBe(20);
    const slow = { ...twenty, deploy: { ...plan.deploy, healthTimeoutSeconds: 120 } };
    expect(swarmReplaceMinutes(slow)).toBe(20 * 3);
    // The wait never ends before it.
    for (const each of [plan, twenty, slow]) {
      expect(swarmHealthyMinutes(each)).toBeGreaterThan(swarmReplaceMinutes(each));
    }
  });
});

describe("own Swarm helpers (T7507 / ADR 0045)", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  });

  it("deploys only what the environment's own workflow on GitHub built (#619)", async () => {
    const plan = await makeOwnSwarmPlan();
    expect(() => requireOwnSwarmDeploys(plan)).not.toThrow();
    const gitlab = { ...plan, cicd: { ...plan.cicd, provider: "gitlab-ci" as const } };
    expect(() => requireOwnSwarmDeploys(gitlab)).toThrow(/only from a repository on GitHub/);
    const environment = {
      name: "staging",
      deploySource: { from: "promote" as const, source: "prod" },
    };
    const promoted = { ...plan, environment } as typeof plan;
    expect(() => requireOwnSwarmDeploys(promoted)).toThrow(/staging takes the versions prod ran/);
    for (const own of [{ runner: "server" }, { runner: "host" }]) {
      const runner = { ...plan, environment: { name: "prod", ...own } } as unknown as typeof plan;
      expect(() => requireOwnSwarmDeploys(runner)).toThrow(/a runner of your own/);
    }
    // Any other target keeps both.
    const compose = { ...promoted, target: { ...plan.target, swarm: undefined } };
    expect(() => requireOwnSwarmDeploys(compose as typeof plan)).not.toThrow();
  });

  async function tempPaths() {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-own-swarm-"));
    dirs.push(dir);
    return resolveProjectPaths(dir, { env: { OPSCREW_HOME: join(dir, "home") } });
  }

  it("identifies own Swarm plans and records/reads/removes .opscrew/own-swarm.json", async () => {
    const paths = await tempPaths();
    const plan = await makeOwnSwarmPlan();
    expect(isOwnSwarmPlan(plan)).toBe(true);
    expect(await readOwnSwarmPin(paths)).toBeUndefined();

    await recordOwnSwarmPin(paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    expect(await readOwnSwarmPin(paths)).toEqual({ clusterId: CLUSTER_1, dataNodeId: NODE_A });

    await removeOwnSwarmPin(paths);
    expect(await readOwnSwarmPin(paths)).toBeUndefined();
  });

  it("stops on a damaged .opscrew/own-swarm.json instead of treating it as absent", async () => {
    const paths = await tempPaths();
    await recordOwnSwarmPin(paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });
    await writeFile(ownSwarmPinFile(paths), "{not-valid-json", "utf8");
    await expect(readOwnSwarmPin(paths)).rejects.toThrow(OpsCrewError);
  });

  it("refuses inactive Swarm, worker nodes, cluster mismatch, and data-node drift (L1)", async () => {
    const paths = await tempPaths();
    const plan = await makeOwnSwarmPlan();

    await expect(
      resolveOwnSwarmNode(
        paths,
        plan,
        activeManagerFacts({ active: false, controlAvailable: false }),
        "opscrew provision",
      ),
    ).rejects.toThrow(/not active/i);

    await expect(
      resolveOwnSwarmNode(
        paths,
        plan,
        activeManagerFacts({ controlAvailable: false }),
        "opscrew provision",
      ),
    ).rejects.toThrow(/worker node/i);

    await recordOwnSwarmPin(paths, { clusterId: CLUSTER_1, dataNodeId: NODE_A });

    await expect(
      resolveOwnSwarmNode(
        paths,
        plan,
        activeManagerFacts({ clusterId: CLUSTER_2 }),
        "opscrew provision",
      ),
    ).rejects.toThrow(/cluster/i);

    await expect(
      resolveOwnSwarmNode(paths, plan, activeManagerFacts({ nodeId: NODE_B }), "opscrew provision"),
    ).rejects.toThrow(/never moves the app's data/i);
  });

  it("allows multi-manager Swarms with a clear pin advisory (ADR 0045)", async () => {
    const paths = await tempPaths();
    const plan = await makeOwnSwarmPlan();
    const resolved = await resolveOwnSwarmNode(
      paths,
      plan,
      activeManagerFacts({ managers: 3, nodes: 5 }),
      "opscrew provision",
    );
    expect(resolved.clusterId).toBe(CLUSTER_1);
    expect(resolved.dataNodeId).toBe(NODE_A);
    expect(resolved.managers).toBe(3);
    expect(resolved.multiManagerNote).toContain("3 managers");
    expect(resolved.multiManagerNote).toContain(`node.id == ${NODE_A}`);
  });

  it("renders configs:file stack and refuses unsupported Swarm features", async () => {
    const publicPlan = await makeOwnSwarmPlan({ access: "public", proxied: false });
    expect(() => requireOwnSwarmStack(publicPlan)).not.toThrow();
    expect(ownSwarmPublishedPorts(publicPlan)).toEqual([80, 443]);

    const { rendered, configFiles, ports } = ownSwarmStack(publicPlan, {}, NODE_A);
    expect(ports).toEqual([80, 443]);
    expect(rendered.stack.content).toContain(`node.id == ${NODE_A}`);
    expect(configFiles.every((c) => c.path.startsWith("configs/"))).toBe(true);

    const proxiedPublic = await makeOwnSwarmPlan({ access: "public", proxied: true });
    expect(() => requireOwnSwarmStack(proxiedPublic)).toThrow(/origin TLS/i);

    const tunnelPlan = await makeOwnSwarmPlan({ access: "tunnel", proxied: true });
    expect(ownSwarmPublishedPorts(tunnelPlan)).toEqual([]);

    const withSnapshots = await makeOwnSwarmPlan({ snapshots: true });
    expect(() => requireOwnSwarmStack(withSnapshots)).not.toThrow();

    const withPorts = DeployPlanSchema.parse({
      ...publicPlan,
      app: { ...publicPlan.app, publicPorts: [{ port: 25565, protocol: "tcp", purpose: "Game" }] },
      deploy: { ...publicPlan.deploy, strategy: "recreate" },
    });
    expect(() => requireOwnSwarmStack(withPorts)).not.toThrow();
    expect(ownSwarmPublishedPorts(withPorts)).toEqual([80, 443, { port: 25565, protocol: "tcp" }]);

    // B1: containerized game (no web process) wires publicPorts into planSwarmDeploy conflict checks.
    const { port: _p, healthPath: _h, ...noWebApp } = publicPlan.app;
    const gamePlan = DeployPlanSchema.parse({
      ...publicPlan,
      app: {
        ...noWebApp,
        healthCheck: { kind: "process" },
        publicPorts: [{ port: 25565, protocol: "udp", purpose: "Game UDP" }],
      },
      deploy: { ...publicPlan.deploy, strategy: "recreate" },
      dns: { provider: "none", proxied: false },
      gameServer: { runtime: "docker" },
    });
    const gameStack = ownSwarmStack(gamePlan, {}, NODE_A);
    expect(gameStack.ports).toEqual([{ port: 25565, protocol: "udp" }]);
    const factsWithConflict = activeManagerFacts({
      stacks: [{ name: "other-game", services: 1 }],
      services: [
        {
          id: "svc-other",
          name: "other-game_app",
          stack: "other-game",
          replicas: "1/1",
          publishedPorts: [25565],
          publishedPortSpecs: [{ port: 25565, protocol: "udp" }],
        },
      ],
    });
    const conflictPlan = planSwarmDeploy(factsWithConflict, {
      app: gamePlan.app.name,
      stackContent: gameStack.rendered.stack.content,
      configFiles: gameStack.configFiles,
      ports: gameStack.ports,
    });
    expect(conflictPlan.findings.map((f) => f.code)).toEqual(["ports-taken"]);
    expect(conflictPlan.findings[0]?.message).toContain("25565/udp");

    const withSshCidrs = DeployPlanSchema.parse({
      ...publicPlan,
      security: { ...publicPlan.security, sshAllowedCidrs: ["203.0.113.4/32"] },
    });
    expect(() => requireOwnSwarmStack(withSshCidrs)).toThrow(/security\.sshAllowedCidrs/);
  });
});

describe("what a Swarm's copies and encrypted networks need (feature 113)", () => {
  it("says what target.overlayEncrypted needs of the nodes, and nothing without it (FR-11304)", async () => {
    const plan = await makeOwnSwarmPlan();
    expect(swarmEncryptionWarnings(plan)).toEqual([]);
    const encrypted = { target: { ...plan.target, overlayEncrypted: true } } as typeof plan;
    const [warning, ...more] = swarmEncryptionWarnings(encrypted);
    expect(more).toEqual([]);
    for (const said of [
      "IP protocol 50 (ESP)",
      "TCP 2377, TCP and UDP 7946 and UDP 4789",
      "Linux nodes only",
      "CPU time and 26 more bytes of every packet",
      "the app is down until the next deploy has finished",
    ]) {
      expect(warning).toContain(said);
    }
  });

  it("warns of several copies of an image the Swarm can't ask for the health path (FR-11305)", async () => {
    const plan = await makeOwnSwarmPlan();
    const built = (probe: string, replicas?: number) =>
      ({
        ...plan,
        app: {
          ...plan.app,
          build: { builder: "railpack", chosen: "auto", reason: "A Go app.", probe },
          ...(replicas === undefined ? {} : { replicas }),
        },
      }) as typeof plan;
    expect(swarmCopiesWarnings(built("none", 3))).toEqual([
      expect.stringMatching(/\/api\/health with.*30 seconds.*all 3 copies/),
    ]);
    expect(swarmCopiesWarnings(built("none"))).toEqual([]);
    expect(swarmCopiesWarnings(built("node", 3))).toEqual([]);
  });

  it("warns when a companion uses tmpfs on a Swarm that tmpfs counts toward memoryMb (FR-11315)", async () => {
    const plan = await makeOwnSwarmPlan();
    expect(swarmCompanionTmpfsWarnings(plan)).toEqual([]);
    const withTmpfs = {
      ...plan,
      companions: [
        {
          name: "worker-cache",
          image: { repository: "example/cache", tag: "1", digest: `sha256:${"a".repeat(64)}` },
          memoryMb: 256,
          enabled: true,
          tmpfs: ["/tmp", "/var/cache"],
        },
      ],
    } as typeof plan;
    expect(swarmCompanionTmpfsWarnings(withTmpfs)).toEqual([
      expect.stringMatching(/worker-cache.*tmpfs.*memoryMb.*deploy\.resources\.limits\.memory/),
    ]);
  });

  it("warns when security.cloudflareAccess is enabled on a public Swarm and not in tunnel mode (FR-11313)", async () => {
    const publicPlan = await makeOwnSwarmPlan({ access: "public", proxied: true });
    const withAccess = DeployPlanSchema.parse({
      ...publicPlan,
      security: {
        ...publicPlan.security,
        httpAllowedFrom: "edge",
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    expect(swarmCloudflareAccessWarnings(withAccess)).toEqual([
      expect.stringMatching(/ports 80 and 443.*Cloudflare IP/i),
    ]);

    const tunnelPlan = await makeOwnSwarmPlan({ access: "tunnel", proxied: true });
    const tunnelWithAccess = DeployPlanSchema.parse({
      ...tunnelPlan,
      security: {
        ...tunnelPlan.security,
        cloudflareAccess: { allowedEmails: ["ops@example.com"] },
      },
    });
    expect(swarmCloudflareAccessWarnings(tunnelWithAccess)).toEqual([]);
  });

  it("formats Own Swarm deploy tags in UTC matching GitHub Actions (T11311, FR-11317)", () => {
    const at = new Date("2026-12-28T09:05:07.000Z");
    expect(formatOwnSwarmDeployTag({ app: { name: "shop" } as DeployPlan["app"] }, at)).toBe(
      "deploy-20261228-090507",
    );
    expect(
      formatOwnSwarmDeployTag({ app: { name: "shop", key: "admin" } as DeployPlan["app"] }, at),
    ).toBe("deploy-admin-20261228-090507");
  });
});
