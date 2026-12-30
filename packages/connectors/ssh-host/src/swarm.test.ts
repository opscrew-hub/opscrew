// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in sample YAML, not JavaScript templates.
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { canonicalJson, sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { SH_AVAILABLE } from "./__fixtures__/helpers";
import { ShellHarness } from "./__fixtures__/shell-harness";
import {
  applySwarmAddonPlan,
  applySwarmPlan,
  followSwarmServiceLogs,
  holdSwarmApp,
  inspectSwarmAddonState,
  inspectSwarmHost,
  lastSwarmRotation,
  parseSwarmInspectOutput,
  parseSwarmPublishedPorts,
  planSwarmAddonDeploy,
  planSwarmAddonRemove,
  planSwarmDeploy,
  planSwarmRemove,
  readSwarmServiceLogs,
  recordSwarmGeneration,
  releaseSwarmApp,
  requireSwarmTurn,
  SWARM_INSPECT_SCRIPT,
  type SwarmHostPlan,
  type SwarmTurn,
  swarmAddonPlanHash,
  swarmAddonUsers,
  swarmFileDigests,
  swarmImageAccess,
  swarmNetworks,
  swarmPlanHash,
  swarmServiceEnv,
  swarmServiceExec,
  swarmServiceLogsArgs,
  swarmServiceLogsCommand,
  swarmServiceName,
  swarmServiceStart,
  swarmServiceUses,
  swarmServiceVersions,
  swarmStackFilePath,
  swarmStackState,
  swarmStageFilePath,
  swarmTaskLogs,
} from "./swarm";

const CLUSTER_ID = "jpofkc0i9uo9wtx1zesuk649w";
const NODE_ID = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const CADDYFILE = { path: "configs/caddyfile", content: ":80 {\n  reverse_proxy app:3000\n}\n" };
const SAMPLE_YAML = [
  'version: "3.8"',
  "services:",
  "  app:",
  `    image: ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
  "    environment:",
  "      DATABASE_URL: ${DATABASE_URL}",
  "      APP_PREVIOUS_KEYS: null",
  "  db:",
  "    image: postgres:17",
  "    environment:",
  "      POSTGRES_PASSWORD: ${OPSCREW_DB_PASSWORD}",
  "    healthcheck:",
  '      test: ["CMD-SHELL", "pg_isready -U $${POSTGRES_USER}"]',
  "    deploy:",
  "      placement:",
  `        constraints: ["node.id == ${NODE_ID}"]`,
  "networks:",
  "  internal:",
  "    driver: overlay",
  "    internal: true",
  "configs:",
  "  caddyfile:",
  "    name: opscrew-shop-caddyfile-0123456789ab",
  "    file: ./configs/caddyfile",
].join("\n");

function inspectOutput(options: {
  swarm: Record<string, unknown>;
  stacks?: Record<string, unknown>[];
  services?: Record<string, unknown>[];
}): string {
  return [
    "---OPSCREW_SWARM_INFO---",
    JSON.stringify(options.swarm),
    "---OPSCREW_SWARM_STACKS---",
    ...(options.stacks ?? []).map((s) => JSON.stringify(s)),
    "---OPSCREW_SWARM_SERVICES---",
    ...(options.services ?? []).map((s) => JSON.stringify(s)),
  ].join("\n");
}

function fakeRemote(
  handler: (
    command: string,
    input?: string,
  ) => { exitCode: number; stdout: string; stderr?: string },
): { remote: RemoteExec; calls: { command: string; input?: string }[] } {
  const calls: { command: string; input?: string }[] = [];
  const remote: RemoteExec = {
    host: "203.0.113.10",
    async run(command, options) {
      calls.push({ command, ...(options?.input === undefined ? {} : { input: options.input }) });
      const res = handler(command, options?.input);
      return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr ?? "" };
    },
  };
  return { remote, calls };
}

const MANAGER = {
  NodeID: NODE_ID,
  LocalNodeState: "active",
  ControlAvailable: true,
  Nodes: 3,
  Managers: 1,
  Cluster: { ID: CLUSTER_ID },
};

const managerFacts = (stacks: Record<string, unknown>[] = [{ Name: "traefik", Services: "1" }]) =>
  parseSwarmInspectOutput(
    inspectOutput({
      swarm: MANAGER,
      stacks,
      services: [{ ID: "svc1", Name: "traefik_proxy", Replicas: "1/1", Ports: "*:80->80/tcp" }],
    }),
  );

const deployPlan = (stackContent = SAMPLE_YAML) =>
  planSwarmDeploy(managerFacts(), {
    app: "shop",
    stackContent,
    configFiles: [CADDYFILE],
    ports: [8080],
  });

/** A plan made by hand (not by `planSwarmDeploy`), with the hash it would be approved by. */
function handMade(plan: SwarmHostPlan): { plan: SwarmHostPlan; hash: string } {
  return { plan, hash: sha256Hex(canonicalJson(plan)) };
}

const secretValue = () => `postgres://app:${sha256Hex("db").slice(0, 24)}@db:5432/shop`;
const values = () => ({ DATABASE_URL: secretValue(), OPSCREW_DB_PASSWORD: sha256Hex("pw") });

describe("parseSwarmPublishedPorts", () => {
  it("extracts sorted unique (port, protocol) pairs from docker service ls Ports column (FR-11322)", () => {
    expect(parseSwarmPublishedPorts("*:80->80/tcp, *:443->443/tcp, *:443->443/udp")).toEqual([
      { port: 80, protocol: "tcp" },
      { port: 443, protocol: "tcp" },
      { port: 443, protocol: "udp" },
    ]);
    expect(parseSwarmPublishedPorts("*:25565->25565/tcp, *:25565->25565/udp")).toEqual([
      { port: 25565, protocol: "tcp" },
      { port: 25565, protocol: "udp" },
    ]);
    // Consecutive port ranges from `docker service ls` (B2).
    expect(parseSwarmPublishedPorts("*:7777-7778->7777-7778/udp")).toEqual([
      { port: 7777, protocol: "udp" },
      { port: 7778, protocol: "udp" },
    ]);
    expect(parseSwarmPublishedPorts("")).toEqual([]);
  });

  it("reads host-mode published ports from docker service inspect even when docker service ls Ports is empty (B2)", () => {
    const raw = [
      inspectOutput({
        swarm: MANAGER,
        stacks: [{ Name: "mc", Services: "1" }],
        services: [{ ID: "svc1", Name: "mc_game", Replicas: "1/1", Ports: "" }],
      }),
      "---OPSCREW_SWARM_SERVICE_PORTS---",
      JSON.stringify({
        ID: "svc1",
        EndpointPorts: [
          { PublishedPort: 25565, Protocol: "tcp", PublishMode: "host" },
          { PublishedPort: 25565, Protocol: "udp", PublishMode: "host" },
        ],
        SpecPorts: [{ PublishedPort: 25565, Protocol: "tcp", PublishMode: "host" }],
      }),
    ].join("\n");
    const facts = parseSwarmInspectOutput(raw);
    expect(facts.services[0]?.publishedPortSpecs).toEqual([
      { port: 25565, protocol: "tcp" },
      { port: 25565, protocol: "udp" },
    ]);
    const conflict = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      ports: [{ port: 25565, protocol: "udp" }],
    });
    expect(conflict.findings).toEqual([
      expect.objectContaining({
        code: "ports-taken",
        message: expect.stringContaining("Port 25565/udp is already published by mc"),
        hint: expect.stringContaining("app.publicPorts"),
      }),
    ]);
  });

  it("distinguishes tcp vs udp conflicts in planSwarmDeploy so the same port may open on both protocols (FR-11322)", () => {
    const facts = parseSwarmInspectOutput(
      inspectOutput({
        swarm: MANAGER,
        stacks: [{ Name: "mc", Services: "1" }],
        services: [{ ID: "svc1", Name: "mc_game", Replicas: "1/1", Ports: "*:25565->25565/tcp" }],
      }),
    );
    // UDP on 25565 does not conflict with TCP on 25565.
    const udpOk = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      ports: [{ port: 25565, protocol: "udp" }],
    });
    expect(udpOk.findings).toEqual([]);

    // TCP on 25565 conflicts with TCP on 25565.
    const tcpConflict = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      ports: [{ port: 25565, protocol: "tcp" }],
    });
    expect(tcpConflict.findings).toEqual([
      expect.objectContaining({
        code: "ports-taken",
        message: expect.stringContaining("25565/tcp"),
      }),
    ]);
  });
});

describe("inspectSwarmHost", () => {
  it("parses an active Swarm manager with stacks and services cleanly", async () => {
    const stdout = inspectOutput({
      swarm: MANAGER,
      stacks: [{ Name: "traefik", Services: "2" }],
      services: [
        {
          ID: "svc1",
          Name: "traefik_proxy",
          Replicas: "1/1",
          Ports: "*:80->80/tcp, *:443->443/tcp",
        },
      ],
    });
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout }));
    const facts = await inspectSwarmHost(remote);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-inspect");
    expect(SWARM_INSPECT_SCRIPT).not.toContain("swarm init");
    expect(facts.active).toBe(true);
    expect(facts.controlAvailable).toBe(true);
    expect(facts.clusterId).toBe(CLUSTER_ID);
    expect(facts.nodeId).toBe(NODE_ID);
    expect(facts.nodes).toBe(3);
    expect(facts.managers).toBe(1);
    expect(facts.findings).toEqual([]);
    expect(facts.stacks).toEqual([{ name: "traefik", services: 2 }]);
    expect(facts.services).toEqual([
      {
        id: "svc1",
        name: "traefik_proxy",
        stack: "traefik",
        replicas: "1/1",
        publishedPorts: [80, 443],
        publishedPortSpecs: [
          { port: 80, protocol: "tcp" },
          { port: 443, protocol: "tcp" },
        ],
      },
    ]);
  });

  it("reports swarm-inactive when Docker Swarm is not initialized", () => {
    const facts = parseSwarmInspectOutput(
      inspectOutput({ swarm: { LocalNodeState: "inactive", ControlAvailable: false } }),
    );
    expect(facts.active).toBe(false);
    expect(facts.findings.map((f) => f.code)).toEqual(["swarm-inactive"]);
    expect(facts.findings[0]?.hint).toContain("never initializes");
  });

  it("reports swarm-worker-node when connected to a worker node", () => {
    const facts = parseSwarmInspectOutput(
      inspectOutput({ swarm: { LocalNodeState: "active", ControlAvailable: false } }),
    );
    expect(facts.active).toBe(true);
    expect(facts.controlAvailable).toBe(false);
    expect(facts.findings.map((f) => f.code)).toEqual(["swarm-worker-node"]);
  });

  it("reports swarm-node-id-missing when an active manager reports no node id", () => {
    const { NodeID: _id, ...nodeless } = MANAGER;
    const facts = parseSwarmInspectOutput(inspectOutput({ swarm: nodeless }));
    expect(facts.nodeId).toBeUndefined();
    expect(facts.findings.map((f) => f.code)).toEqual(["swarm-node-id-missing"]);
  });
});

describe("swarmServiceEnv (#580)", () => {
  it("reads each service's environment, and shows none of it when it can't", async () => {
    const lines = [
      { name: "opscrew-shop_db", env: ["POSTGRES_PASSWORD=a=b", "EMPTY=", "odd"] },
      { name: "opscrew-shop_app", env: null },
    ].map((line) => JSON.stringify(line));
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: `${lines.join("\n")}\n` }));
    const services = await swarmServiceEnv(remote, "opscrew-shop");
    expect(calls[0]?.command).toContain("opscrew-host: swarm-service-env");
    expect([...services].map(([name, env]) => [name, Object.fromEntries(env)])).toEqual([
      ["opscrew-shop_db", { POSTGRES_PASSWORD: "a=b", EMPTY: "" }],
      ["opscrew-shop_app", {}],
    ]);
    const odd = fakeRemote(() => ({ exitCode: 0, stdout: "POSTGRES_PASSWORD=shown\n" }));
    const error = await swarmServiceEnv(odd.remote, "opscrew-shop").catch((e: unknown) => e);
    expect(String(error)).toContain("Nothing was changed");
    expect(String(error)).not.toContain("shown");
    const none = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    expect((await swarmServiceEnv(none.remote, "opscrew-shop")).size).toBe(0);
  });
});

describe("swarmServiceVersions (#619)", () => {
  it("reads each service's image and its last update, and stops when it can't", async () => {
    const image = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
    const lines = [
      { name: "opscrew-shop_app", image, update: "rollback_completed" },
      { name: "opscrew-shop_db", image: "postgres:17", update: "" },
    ].map((line) => JSON.stringify(line));
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: `${lines.join("\n")}\n` }));
    expect(await swarmServiceVersions(remote, "opscrew-shop")).toEqual([
      { name: "opscrew-shop_app", image, update: "rollback_completed" },
      { name: "opscrew-shop_db", image: "postgres:17" },
    ]);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-versions");
    const failed = fakeRemote(() => ({ exitCode: 1, stdout: "" }));
    await expect(swarmServiceVersions(failed.remote, "opscrew-shop")).rejects.toThrow(
      /could not read which version/,
    );
  });
});

describe("swarmServiceUses (#619)", () => {
  it("reads which services run, the volumes each writes to and its own labels, and stops when it can't", async () => {
    const lines = [
      {
        name: "opscrew-shop_pg",
        image: "postgres:17",
        replicas: 1,
        writes: "opscrew-shop_vol_pgdata opscrew-shop_vol_scratch ",
        labels: "com.docker.stack.image com.docker.stack.namespace opscrew.companion.new ",
      },
      { name: "opscrew-shop_old", image: "postgres:16", replicas: 0, writes: "", labels: "" },
      { name: "opscrew-shop_each", image: "agent:1", replicas: null, writes: "", labels: "" },
    ].map((line) => JSON.stringify(line));
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: `${lines.join("\n")}\n` }));
    expect(await swarmServiceUses(remote, "opscrew-shop")).toEqual([
      {
        name: "opscrew-shop_pg",
        image: "postgres:17",
        runs: true,
        writes: ["opscrew-shop_vol_pgdata", "opscrew-shop_vol_scratch"],
        labels: ["opscrew.companion.new"],
      },
      { name: "opscrew-shop_old", image: "postgres:16", runs: false, writes: [], labels: [] },
      { name: "opscrew-shop_each", image: "agent:1", runs: true, writes: [], labels: [] },
    ]);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-uses");
    for (const answer of [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "{" },
    ]) {
      await expect(
        swarmServiceUses(fakeRemote(() => answer).remote, "opscrew-shop"),
      ).rejects.toThrow(/could not read which of the app's Docker Swarm services run/);
    }
  });
});

describe("swarmNetworks (FR-11304)", () => {
  it("reads which of the stack's networks are encrypted, and stops when it can't", async () => {
    const lines = [
      {
        name: "opscrew-shop_edge",
        options: { "com.docker.network.driver.overlay.vxlanid": "4097" },
      },
      { name: "opscrew-shop_internal", options: { encrypted: "" } },
      { name: "opscrew-shop_status", options: { encrypted: "true" } },
      { name: "opscrew-shop_old", options: null },
    ].map((line) => JSON.stringify(line));
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: `${lines.join("\n")}\n` }));
    expect(await swarmNetworks(remote, "opscrew-shop")).toEqual([
      { name: "opscrew-shop_edge", encrypted: false },
      { name: "opscrew-shop_internal", encrypted: true },
      { name: "opscrew-shop_status", encrypted: true },
      { name: "opscrew-shop_old", encrypted: false },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-networks");
    expect(
      await swarmNetworks(fakeRemote(() => ({ exitCode: 0, stdout: "" })).remote, "x"),
    ).toEqual([]);
    for (const answer of [
      { exitCode: 1, stdout: "" },
      { exitCode: 0, stdout: "{" },
    ]) {
      await expect(swarmNetworks(fakeRemote(() => answer).remote, "opscrew-shop")).rejects.toThrow(
        /could not read the networks of the app's stack/,
      );
    }
  });
});

describe("swarmStackState and swarmTaskLogs (#619)", () => {
  const TASK = "t".repeat(25);

  it("reads one task's own lines only, and takes no other name", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "one\ntwo\n" }));
    expect(await swarmTaskLogs(remote, TASK, 60)).toBe("one\ntwo");
    expect(calls.map(({ command }) => command)).toEqual([
      `docker service logs --raw --tail 60 ${TASK} 2>&1`,
    ]);
    for (const [task, tail] of [
      ["opscrew-shop_app", 60],
      [`${"t".repeat(24)};`, 60],
      [TASK, 0],
    ] as const) {
      await expect(swarmTaskLogs(remote, task, tail), task).rejects.toThrow(/Not a task/);
    }
    expect(calls).toHaveLength(1);
    const failed = fakeRemote(() => ({ exitCode: 1, stdout: "no such task" }));
    expect(await swarmTaskLogs(failed.remote, TASK, 60)).toBe("");
  });

  it("answers nothing rather than half a state", async () => {
    const service = `service ${JSON.stringify({ name: "opscrew-shop_app", replicas: 1, update: "", run: "" })}`;
    for (const stdout of [
      "",
      `${service}\n`,
      `${service}\nspec a\ntask \nmade b\nend\n`,
      "service oops\nend\n",
    ]) {
      const { remote } = fakeRemote(() => ({ exitCode: 0, stdout }));
      expect(await swarmStackState(remote, "opscrew-shop"), stdout).toBeUndefined();
    }
    const cut = fakeRemote(() => ({ exitCode: 255, stdout: "end\n" }));
    expect(await swarmStackState(cut.remote, "opscrew-shop")).toBeUndefined();
    const none = fakeRemote(() => ({ exitCode: 0, stdout: "end\n" }));
    expect(await swarmStackState(none.remote, "opscrew-shop")).toEqual([]);
  });
});

describe("Swarm service log reads (#619)", () => {
  it("builds fixed, read-only docker service logs commands with --raw and --timestamps", () => {
    expect(swarmServiceName("opscrew-shop", "app")).toBe("opscrew-shop_app");
    expect(swarmServiceName("opscrew-shop-staging", "db-init")).toBe(
      "opscrew-shop-staging_db-init",
    );
    expect(swarmServiceName("opscrew-shop", "release")).toBe("opscrew-shop_release");
    expect(swarmServiceLogsArgs("opscrew-shop_app", { tail: 200 })).toEqual([
      "service",
      "logs",
      "--raw",
      "--timestamps",
      "--tail",
      "200",
      "opscrew-shop_app",
    ]);
    expect(
      swarmServiceLogsCommand("opscrew-shop_release", {
        tail: 50,
        since: "1761642000.000000124",
      }),
    ).toBe(
      "docker service logs --raw --timestamps --tail 50 --since 1761642000.000000124 opscrew-shop_release",
    );
    expect(
      swarmServiceLogsCommand("opscrew-shop_app", {
        tail: 200,
        since: "1761642000",
        follow: true,
      }),
    ).toBe(
      "docker service logs --raw --timestamps --tail 200 --since 1761642000 --follow opscrew-shop_app & p=$!; while kill -0 $PPID 2>/dev/null && kill -0 $p 2>/dev/null; do sleep 1; done; kill $p 2>/dev/null; wait $p",
    );
  });

  it("refuses unchecked stack names, service names, tail or since before building a command", () => {
    for (const bad of [
      "opscrew-shop; reboot",
      "$(reboot)",
      "`reboot`",
      "-v",
      "--follow",
      "shop app",
      "shop\nreboot",
      "",
    ]) {
      expect(() => swarmServiceName(bad, "app"), bad).toThrow(/Swarm stack name/);
      expect(() => swarmServiceName("opscrew-shop", bad), bad).toThrow(/Swarm service name/);
      expect(() => swarmServiceLogsArgs(bad, { tail: 10 }), bad).toThrow(/Swarm service name/);
    }
    for (const tail of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => swarmServiceLogsArgs("opscrew-shop_app", { tail }), String(tail)).toThrow(
        /tail/,
      );
    }
    for (const since of ["15m", "1761642000;id", "-5", "1761642000.1", ""]) {
      expect(() => swarmServiceLogsArgs("opscrew-shop_app", { tail: 10, since }), since).toThrow(
        /since/,
      );
    }
  });

  it("runs readSwarmServiceLogs and followSwarmServiceLogs over RemoteExec read-only", async () => {
    const received: { command: string; followSignal?: boolean; hasOnLine?: boolean }[] = [];
    const lines: [string, string][] = [];
    const remote: RemoteExec = {
      host: "203.0.113.10",
      async run(command, options) {
        received.push({
          command,
          followSignal: options?.signal !== undefined,
          hasOnLine: options?.onLine !== undefined,
        });
        options?.onLine?.("stdout", "2026-10-11T11:00:00.000000001Z live");
        return {
          exitCode: 0,
          stdout: "2026-10-11T11:00:00.000000001Z ready\n",
          stderr: "",
        };
      },
    };
    const read = await readSwarmServiceLogs(remote, "opscrew-shop", "db-init", {
      tail: 100,
      since: "1761642000",
    });
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toContain("ready");

    const controller = new AbortController();
    await followSwarmServiceLogs(
      remote,
      "opscrew-shop",
      "app",
      { tail: 200 },
      {
        onLine: (stream, line) => lines.push([stream, line]),
        signal: controller.signal,
      },
    );
    expect(lines).toEqual([["stdout", "2026-10-11T11:00:00.000000001Z live"]]);
    expect(received).toEqual([
      {
        command:
          "docker service logs --raw --timestamps --tail 100 --since 1761642000 opscrew-shop_db-init",
        followSignal: false,
        hasOnLine: false,
      },
      {
        command:
          "docker service logs --raw --timestamps --tail 200 --follow opscrew-shop_app & p=$!; while kill -0 $PPID 2>/dev/null && kill -0 $p 2>/dev/null; do sleep 1; done; kill $p 2>/dev/null; wait $p",
        followSignal: true,
        hasOnLine: true,
      },
    ]);
  });
});

describe("planSwarmDeploy", () => {
  it("detects port conflicts and unowned stack name collisions", () => {
    const portPlan = planSwarmDeploy(managerFacts(), {
      app: "shop",
      stackContent: SAMPLE_YAML,
      ports: [80, 443],
    });
    expect(portPlan.findings.map((f) => f.code)).toEqual(["ports-taken"]);

    const collisionPlan = planSwarmDeploy(managerFacts([{ Name: "opscrew-shop", Services: "2" }]), {
      app: "shop",
      stackContent: SAMPLE_YAML,
      ownedByOpsCrew: false,
    });
    expect(collisionPlan.findings.map((f) => f.code)).toEqual(["stack-name-taken"]);
  });

  it("binds the cluster, the data node, the files' digests and every variable the stack interpolates", () => {
    const plan = deployPlan();
    expect(plan.findings).toEqual([]);
    expect(plan.clusterId).toBe(CLUSTER_ID);
    expect(plan.nodeId).toBe(NODE_ID);
    expect(plan.stackFileSha256).toBe(sha256Hex(SAMPLE_YAML));
    expect(plan.configFiles).toEqual([
      { path: "configs/caddyfile", sha256: sha256Hex(CADDYFILE.content) },
    ]);
    // `${POSTGRES_USER}` is the container shell's, not the deploy's.
    expect(plan.envKeys).toEqual(["DATABASE_URL", "OPSCREW_DB_PASSWORD"]);
    // A rotation's previous value, named bare: given only once a rotation keeps one.
    expect(plan.optionalEnvKeys).toEqual(["APP_PREVIOUS_KEYS"]);
  });

  it("binds the stack files that go first, with their variables and nodes, and nothing without them (#619)", () => {
    const before = SAMPLE_YAML.replace("${DATABASE_URL}", "${OPSCREW_DB_OWNER_PASSWORD}");
    const stages = [
      { name: "before", content: before },
      { name: "release", content: SAMPLE_YAML },
    ] as const;
    const staged = (list: readonly { name: "before" | "release"; content: string }[]) =>
      planSwarmDeploy(managerFacts(), {
        app: "shop",
        stackContent: SAMPLE_YAML,
        stages: list,
        configFiles: [CADDYFILE],
        ports: [8080],
      });
    const plan = staged(stages);
    expect(plan.stages).toEqual([
      { name: "before", sha256: sha256Hex(before) },
      { name: "release", sha256: sha256Hex(SAMPLE_YAML) },
    ]);
    expect(plan.envKeys).toContain("OPSCREW_DB_OWNER_PASSWORD");
    // Without a stage, the plan is the one it always was.
    expect(staged([])).toEqual(deployPlan());
    expect(deployPlan()).not.toHaveProperty("stages");
    expect(() =>
      staged([{ name: "before", content: before.replace(NODE_ID, "othernode0000000000000000") }]),
    ).toThrow(/keeps data on the node othernode0000000000000000/);
    expect(() => staged([{ name: "before", content: " " }])).toThrow();
  });

  it("never plans a node it could not read, and still checks where the stack keeps its data", () => {
    const { NodeID: _id, ...nodeless } = MANAGER;
    const facts = parseSwarmInspectOutput(inspectOutput({ swarm: nodeless }));
    expect(() =>
      planSwarmDeploy(facts, { app: "shop", stackContent: SAMPLE_YAML, configFiles: [CADDYFILE] }),
    ).toThrow(/keeps data on the node x7g2m9k4p1q8r5t3v6w0y2z4a, and Docker did not report/);

    const stateless = SAMPLE_YAML.replace(/ {4}deploy:\n(.*\n){2}.*\n/, "");
    expect(stateless).not.toContain("node.id");
    const plan = planSwarmDeploy(facts, { app: "shop", stackContent: stateless });
    expect(plan).not.toHaveProperty("nodeId");
    expect(JSON.stringify(plan)).not.toContain("unavailable");
    expect(plan.findings.map((f) => f.code)).toEqual(["swarm-node-id-missing"]);
  });

  it("refuses a stack that keeps data on another node than the inspected manager", () => {
    expect(() => deployPlan(SAMPLE_YAML.replace(NODE_ID, "othernode0000000000000000"))).toThrow(
      /keeps data on the node othernode0000000000000000, not on the manager OpsCrew inspected/,
    );
  });

  it("refuses variables that would change how the deploy itself runs", () => {
    for (const name of ["DOCKER_HOST", "PATH", "LD_PRELOAD", "IFS", "https_proxy", "STACK_NAME"]) {
      expect(() => deployPlan(SAMPLE_YAML.replace("${DATABASE_URL}", `\${${name}}`)), name).toThrow(
        new RegExp(`uses the variable ${name}, which the deploy's shell or the Docker CLI`),
      );
    }
  });

  it("refuses a settings file outside configs/", () => {
    expect(() =>
      planSwarmDeploy(managerFacts(), {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [{ path: "../../etc/cron.d/x", content: "x" }],
      }),
    ).toThrow(/Invalid Swarm settings file path/);
  });

  it("says what to do about stack content it cannot take", () => {
    for (const stackContent of ["  ", "a\0b", "x".repeat(64 * 1024 + 1)]) {
      expect(() => planSwarmDeploy(managerFacts(), { app: "shop", stackContent })).toThrow(
        expect.objectContaining({ hint: expect.stringContaining("Render the stack again") }),
      );
    }
    expect(() =>
      planSwarmDeploy(managerFacts(), {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [{ path: "x", content: "x" }],
      }),
    ).toThrow(expect.objectContaining({ hint: expect.stringContaining("configs/<name>") }));
  });
});

describe("applySwarmPlan", () => {
  it("enforces SHA-256 approvedHash, verifies the files' digests, and streams secrets strictly over stdin", async () => {
    const plan = deployPlan();
    const hash = swarmPlanHash(plan);
    const env = values();
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    const deploy = (o: { hash?: string; stack?: string; files?: (typeof CADDYFILE)[] } = {}) =>
      applySwarmPlan(remote, plan, {
        approvedHash: o.hash ?? hash,
        stackContent: o.stack ?? SAMPLE_YAML,
        configFiles: o.files ?? [CADDYFILE],
        env,
      });

    // Hash mismatch, tampered YAML, a changed or missing settings file: refused before any SSH call.
    await expect(deploy({ hash: "0".repeat(64) })).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
    await expect(deploy({ stack: `${SAMPLE_YAML}\n# tampered` })).rejects.toMatchObject({
      code: "PLAN_HASH_MISMATCH",
    });
    await expect(
      deploy({ files: [{ ...CADDYFILE, content: `${CADDYFILE.content}# tampered\n` }] }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    await expect(deploy({ files: [] })).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    // A settings file the plan does not name is not written either.
    await expect(
      deploy({ files: [CADDYFILE, { path: "configs/extra", content: "x" }] }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(calls).toEqual([]);

    // Approved apply writes the YAML and its settings file, then streams base64 secrets over stdin.
    const result = await deploy();
    expect(result).toEqual({ action: "deploy", stackName: "opscrew-shop" });
    expect(calls).toHaveLength(3);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-write-file");
    expect(calls[0]?.command).toContain(swarmStackFilePath("shop"));
    expect(calls[0]?.input).toBe(SAMPLE_YAML);
    expect(calls[1]?.command).toContain("/srv/apps/shop/configs/caddyfile");
    expect(calls[1]?.input).toBe(CADDYFILE.content);
    expect(calls[2]?.command).toContain("opscrew-host: swarm-deploy");
    expect(calls[2]?.command).toContain("--with-registry-auth --prune --resolve-image always");
    // Every script that changes the Swarm checks first that it is still on the plan's Swarm.
    for (const call of calls) {
      expect(call.command).toContain(`CLUSTER_ID='\\''${CLUSTER_ID}'\\''`);
      expect(call.command).toContain('"active true $CLUSTER_ID"');
    }
    // Secret values NEVER appear in command args or plain text on disk.
    for (const call of calls) expect(call.command).not.toContain(env.DATABASE_URL);
    expect(calls[0]?.input).not.toContain(env.DATABASE_URL);
    expect(calls[2]?.input).toBe(
      [
        `DATABASE_URL\t${Buffer.from(env.DATABASE_URL).toString("base64")}`,
        `OPSCREW_DB_PASSWORD\t${Buffer.from(env.OPSCREW_DB_PASSWORD).toString("base64")}`,
        ".",
        "",
      ].join("\n"),
    );
  });

  it("refuses a plan with findings before any SSH call", async () => {
    const plan = planSwarmDeploy(managerFacts(), {
      app: "shop",
      stackContent: SAMPLE_YAML,
      configFiles: [CADDYFILE],
      ports: [80],
    });
    expect(plan.findings.map((f) => f.code)).toEqual(["ports-taken"]);
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: swarmPlanHash(plan),
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        env: values(),
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(calls).toEqual([]);
  });

  it("refuses values that are not exactly the plan's variables before any SSH call", async () => {
    const plan = deployPlan();
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    const deploy = (env: Record<string, string>) =>
      applySwarmPlan(remote, plan, {
        approvedHash: swarmPlanHash(plan),
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        env,
      });
    const { OPSCREW_DB_PASSWORD: _missing, ...withoutPassword } = values();
    // A missing `${OPSCREW_DB_PASSWORD}` would make Postgres's password an empty string.
    await expect(deploy(withoutPassword)).rejects.toMatchObject({
      message: expect.stringMatching(
        /Missing environment values required by the approved Swarm plan: OPSCREW_DB_PASSWORD/,
      ),
      hint: expect.stringContaining("Give every variable the plan names"),
    });
    await expect(deploy({ ...values(), EXTRA: "x" })).rejects.toMatchObject({
      message: expect.stringMatching(/Environment keys not in the approved Swarm plan: EXTRA/),
      hint: expect.stringContaining("Leave out"),
    });
    expect(calls).toEqual([]);
  });

  it("gives a rotation's previous value only when there is one", async () => {
    const plan = deployPlan();
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    const previous = sha256Hex("old-key");
    await applySwarmPlan(remote, plan, {
      approvedHash: swarmPlanHash(plan),
      stackContent: SAMPLE_YAML,
      configFiles: [CADDYFILE],
      env: { ...values(), APP_PREVIOUS_KEYS: previous },
    });
    expect(calls.at(-1)?.input).toContain(
      `APP_PREVIOUS_KEYS\t${Buffer.from(previous).toString("base64")}\n`,
    );
    for (const call of calls) expect(call.command).not.toContain(previous);
  });

  it("refuses every variable the deploy's script uses itself once it reads the values (#619)", async () => {
    const plan = deployPlan();
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await applySwarmPlan(remote, plan, {
      approvedHash: swarmPlanHash(plan),
      stackContent: SAMPLE_YAML,
      configFiles: [CADDYFILE],
      env: values(),
      turn: { run: 1, started: false, again: "opscrew provision" },
    });
    const script = calls.at(-1)?.command ?? "";
    const reads = script.slice(script.indexOf("while IFS="));
    const used = new Set(
      [
        ...reads.matchAll(/(?<![\w$-])([A-Za-z_]\w*)=/g),
        ...reads.matchAll(/\$\{?([A-Za-z_]\w*)/g),
        ...reads.matchAll(/\bread -r (\w+) (\w+)/g),
      ].flatMap(([, ...names]) => names),
    );
    expect([...used].sort()).toEqual(
      ["IFS", "STACK_FILE", "STACK_NAME", "_b64", "_k", "_out", "_try", "_v", "_whole"].sort(),
    );
    for (const name of used) {
      expect(() => deployPlan(SAMPLE_YAML.replace("${DATABASE_URL}", `\${${name}}`)), name).toThrow(
        new RegExp(`uses the variable ${name},`),
      );
    }
  });

  it("refuses a hand-made plan whose variables would change how the deploy runs", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    const required = handMade({
      ...deployPlan(),
      envKeys: ["DATABASE_URL", "DOCKER_HOST", "OPSCREW_DB_PASSWORD"],
    });
    // A name the stack gives bare is set in the deploy's shell all the same.
    const bare = handMade({
      ...deployPlan(),
      optionalEnvKeys: ["APP_PREVIOUS_KEYS", "LD_PRELOAD"],
    });
    for (const [{ plan, hash }, name, value] of [
      [required, "DOCKER_HOST", "tcp://198.51.100.7:2375"],
      [bare, "LD_PRELOAD", "/tmp/x.so"],
    ] as const) {
      await expect(
        applySwarmPlan(remote, plan, {
          approvedHash: hash,
          stackContent: SAMPLE_YAML,
          configFiles: [CADDYFILE],
          env: { ...values(), [name]: value },
        }),
      ).rejects.toThrow(new RegExp(`uses the variable ${name}`));
    }
    expect(calls).toEqual([]);

    // And a stack that names one bare is refused when it is planned.
    expect(() =>
      deployPlan(SAMPLE_YAML.replace("APP_PREVIOUS_KEYS: null", "DOCKER_HOST: null")),
    ).toThrow(/uses the variable DOCKER_HOST/);
  });

  it("stops with a plain refusal when the server is no longer a manager of the plan's Swarm", async () => {
    const plan = deployPlan();
    const { remote, calls } = fakeRemote(() => ({ exitCode: 3, stdout: "" }));
    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: swarmPlanHash(plan),
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        env: values(),
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(
        `no longer an active manager of the Docker Swarm ${CLUSTER_ID}`,
      ),
    });
    expect(calls).toHaveLength(1);
  });

  it("requires allowDestroy and exact stackName confirmation for Swarm stack removal", async () => {
    const plan = planSwarmRemove(managerFacts([{ Name: "opscrew-shop", Services: "2" }]), {
      app: "shop",
      ownedByOpsCrew: true,
    });
    expect(plan.findings).toEqual([]);
    const hash = swarmPlanHash(plan);

    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));

    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: false,
        confirmStackName: "opscrew-shop",
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });
    expect(calls).toEqual([]);

    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: hash,
        allowDestroy: true,
        confirmStackName: "wrong-name",
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });
    expect(calls).toEqual([]);

    const removed = await applySwarmPlan(remote, plan, {
      approvedHash: hash,
      allowDestroy: true,
      confirmStackName: "opscrew-shop",
    });
    expect(removed).toEqual({ action: "remove", stackName: "opscrew-shop" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toContain('docker stack rm "$STACK_NAME"');
    expect(calls[0]?.command).toContain('"active true $CLUSTER_ID"');
  });
});

describe("what a credential rotation asks of the manager (#631)", () => {
  const holder = `rotation ${"1".repeat(64)}`;
  const hold = { clusterId: CLUSTER_ID, stackName: "opscrew-shop", holder };
  const turn = { run: 3, again: "opscrew rotate db" };
  const db = { stackName: "opscrew-shop", service: "db", nodeId: NODE_ID };
  const pair = { old: `it's "${sha256Hex("old")}"`, new: `$HOME ${sha256Hex("new")}` };
  const base64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
  const STACK_FILE = swarmStackFilePath("shop");
  const files = new Map([[STACK_FILE, "a".repeat(64)]]);

  /** A manager that answers every script with `result`, and what it got. */
  function manager(result: Partial<CommandResult> = {}) {
    const sent: { script: string; input: unknown }[] = [];
    const remote: RemoteExec = {
      host: "203.0.113.10",
      run: async (command, options) => {
        sent.push({ script: command.replaceAll("'\\''", "'"), input: options?.input });
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...result };
      },
    };
    return { remote, sent };
  }

  it("sends a command's two values on its input alone, with a line that ends them", async () => {
    const { remote, sent } = manager({ stdout: "exit 0\n" });
    const command = ["sh", "-c", 'client "$OPSCREW_NEW"'];
    await swarmServiceExec(remote, hold, db, command, pair);
    expect(sent.map(({ input }) => input)).toEqual([
      `${base64(pair.old)}\n${base64(pair.new)}\n.\n`,
    ]);
    const script = sent[0]?.script ?? "";
    expect(script).toContain('docker exec -e OPSCREW_OLD -e OPSCREW_NEW "$_id" ');
    for (const value of [sha256Hex("old"), sha256Hex("new"), ...Object.values(pair).map(base64)]) {
      expect(script).not.toContain(value);
    }
  });

  it.each([
    ["none\n", undefined],
    ["exit 0\n", 0],
    ["exit 3\n", 3],
  ])("reads how the command ended from %j", async (stdout, code) => {
    const { remote } = manager({ stdout });
    expect(await swarmServiceExec(remote, hold, db, ["true"], pair)).toBe(code);
  });

  it.each<[string, Partial<CommandResult>]>([
    ["hold of the app on your Docker Swarm is gone, so OpsCrew changed nothing", { exitCode: 7 }],
    ["could not run a command in db on your Docker Swarm (exit code 1)", { exitCode: 1 }],
    ["(exit code 0)", { stdout: "" }],
    ["(timed out)", { stdout: "exit 0\n", timedOut: true }],
  ])("takes no command as done that says: %s", async (message, result) => {
    const { remote } = manager(result);
    await expect(swarmServiceExec(remote, hold, db, ["true"], pair)).rejects.toMatchObject({
      code: "COMMAND_FAILED",
      message: expect.stringContaining(message),
    });
  });

  it("takes the hold under the deploys' lock, once the turn and the files were checked", async () => {
    const { remote, sent } = manager();
    await holdSwarmApp(remote, hold, { ...turn, rotated: `${holder} 1` }, files);
    expect(sent).toHaveLength(1);
    const script = sent[0]?.script ?? "";
    for (const line of [
      `CLUSTER_ID='${CLUSTER_ID}'`,
      "STACK_NAME='opscrew-shop'",
      "LAST_RUN='2'",
      "STARTED='false'",
      `HOLDER='${holder}'`,
      "HOLD_FILE='/srv/apps/shop/.snapshots/.held'",
      "ROTATED_FILE='/srv/apps/shop/.snapshots/.rotated'",
      `ROTATED='${holder} 1'`,
      "LOCK_FILE='/srv/apps/shop/.swarm.lock'",
      `FILES='${"a".repeat(64)} ${STACK_FILE}'`,
    ]) {
      expect(script).toContain(`\n${line}\n`);
    }
    const order = [
      "until flock -n 9",
      'if [ -e "$HOLD_FILE" ]',
      '[ "$_rotated" = "$ROTATED" ]',
      'sha256sum < "$2"',
      'mv "$HOLD_FILE.tmp.$$" "$HOLD_FILE"',
    ].map((part) => script.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((one, other) => one - other));
  });

  it.each([
    [3, "no longer an active manager of the Docker Swarm"],
    [4, "stack on your Docker Swarm changed meanwhile"],
    [5, "release command of another deploy of this app still runs"],
    [6, "for over 60 seconds"],
    [7, "Another credential rotation of this app is unfinished"],
  ])("refuses with what stands in the hold's way (exit status %i)", async (exitCode, message) => {
    await expect(
      holdSwarmApp(manager({ exitCode }).remote, hold, turn, files),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(message),
    });
  });

  it("says how to end a hold whose computer is gone (113)", async () => {
    const mine = { run: 3, started: false, again: "opscrew provision" };
    const held = requireSwarmTurn(manager({ exitCode: 7 }).remote, hold.stackName, mine);
    await expect(held).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Another credential rotation of this app is unfinished"),
      hint: expect.stringMatching(
        /on the computer that began it.*`docker stack ps opscrew-shop`.*delete \/srv\/apps\/shop\/\.snapshots\/\.held there.*rotated again/,
      ),
    });
  });

  it("says so when the manager doesn't answer or a read fails", async () => {
    const results: Partial<CommandResult>[] = [{ timedOut: true }, { exitCode: 1 }];
    for (const result of results) {
      const { remote } = manager(result);
      for (const read of [
        () => swarmFileDigests(remote, [STACK_FILE]),
        () => swarmServiceStart(remote, db),
        () => lastSwarmRotation(remote, hold.stackName),
      ]) {
        await expect(read()).rejects.toMatchObject({
          code: "COMMAND_FAILED",
          message: expect.stringContaining("Nothing was changed."),
        });
      }
      for (const change of [
        () => holdSwarmApp(remote, hold, turn, files),
        () => releaseSwarmApp(remote, hold),
      ]) {
        await expect(change()).rejects.toMatchObject({
          code: "COMMAND_FAILED",
          message: expect.stringContaining(result.timedOut ? "(timed out)" : "(exit code 1)"),
        });
      }
    }
  });

  it("reads a start command and entrypoint, each only when the container has one", async () => {
    const start = (stdout: string) => swarmServiceStart(manager({ stdout }).remote, db);
    expect(await start('[["mysqld"],["docker-entrypoint.sh"]]\n')).toEqual({
      command: ["mysqld"],
      entrypoint: ["docker-entrypoint.sh"],
    });
    expect(await start('[null,["/server"]]\n')).toEqual({ entrypoint: ["/server"] });
    expect(await start("")).toBeUndefined();
  });
});

describe.skipIf(!SH_AVAILABLE)("the Swarm apply's scripts in a real shell (docker stubbed)", () => {
  /** docker: `info` prints `$S/swarm`; `stack deploy` keeps its environment in `$S/deploy-env`. */
  function harness(swarm: string): ShellHarness {
    const h = new ShellHarness();
    h.stub(
      "docker",
      `case "$1 $2" in
  "info --format") cat "$S/swarm" ;;
  "stack deploy") env > "$S/deploy-env" ;;
esac`,
    );
    h.write("/state/swarm", `${swarm}\n`);
    return h;
  }

  /** Runs every command the apply sends in the harness's shell. */
  const shellRemote = (h: ShellHarness): RemoteExec => ({
    host: "203.0.113.10",
    async run(command, options) {
      const result = h.run(command, options?.input);
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    },
  });

  const deploy = (h: ShellHarness, plan: SwarmHostPlan, env = values()) =>
    applySwarmPlan(shellRemote(h), plan, {
      approvedHash: swarmPlanHash(plan),
      stackContent: SAMPLE_YAML,
      configFiles: [CADDYFILE],
      env,
    });

  it("on the plan's Swarm writes the stack and its settings file and gives docker the values", async () => {
    const h = harness(`active true ${CLUSTER_ID}`);
    try {
      const env = { ...values(), APP_PREVIOUS_KEYS: sha256Hex("old-key") };
      await expect(deploy(h, deployPlan(), env)).resolves.toEqual({
        action: "deploy",
        stackName: "opscrew-shop",
      });
      expect(h.read("/srv/apps/shop/swarm-stack.yaml")).toBe(SAMPLE_YAML);
      expect(h.read("/srv/apps/shop/configs/caddyfile")).toBe(CADDYFILE.content);
      const deployed = h.read("/state/deploy-env") ?? "";
      expect(deployed).toContain(`DATABASE_URL=${env.DATABASE_URL}\n`);
      expect(deployed).toContain(`OPSCREW_DB_PASSWORD=${env.OPSCREW_DB_PASSWORD}\n`);
      // `APP_PREVIOUS_KEYS: null` takes its value from the deploy's environment.
      expect(deployed).toContain(`APP_PREVIOUS_KEYS=${env.APP_PREVIOUS_KEYS}\n`);
      expect(h.calls()).toContainEqual(
        `docker stack deploy -c ${h.root}/srv/apps/shop/swarm-stack.yaml --with-registry-auth --prune --resolve-image always opscrew-shop`,
      );
      expect(h.calls().join("\n")).not.toContain(env.DATABASE_URL);
    } finally {
      h.dispose();
    }
  });

  it("deploys nothing when the values arrive cut (#619)", async () => {
    const plan = deployPlan();
    for (const cut of [
      /\.\n$/,
      /\n\.\n$/,
      /[A-Za-z0-9+/=]{4}\n\.\n$/,
      /\nOPSCREW_DB[\s\S]*$/,
      /[\s\S]+/,
    ]) {
      const h = harness(`active true ${CLUSTER_ID}`);
      const shell = shellRemote(h);
      const remote: RemoteExec = {
        ...shell,
        run: (command, options) => {
          const input = String(options?.input ?? "");
          return shell.run(command, {
            ...options,
            input: command.includes("swarm-deploy") ? input.replace(cut, "") : input,
          });
        },
      };
      try {
        await expect(
          applySwarmPlan(remote, plan, {
            approvedHash: swarmPlanHash(plan),
            stackContent: SAMPLE_YAML,
            configFiles: [CADDYFILE],
            env: values(),
          }),
        ).rejects.toMatchObject({ code: "COMMAND_FAILED" });
        expect(h.calls().some((call) => call.startsWith("docker stack deploy"))).toBe(false);
      } finally {
        h.dispose();
      }
    }
  });

  /** A plan with both files that go first, and what sends one of its files. */
  function staged(h: ShellHarness) {
    const contents = {
      before: `${SAMPLE_YAML}\n# before\n`,
      release: `${SAMPLE_YAML}\n# release\n`,
    };
    const plan = planSwarmDeploy(managerFacts(), {
      app: "shop",
      stackContent: SAMPLE_YAML,
      stages: [
        { name: "before", content: contents.before },
        { name: "release", content: contents.release },
      ],
      configFiles: [CADDYFILE],
    });
    return {
      contents,
      send: (stage: "before" | "release", stackContent = contents[stage], turn?: SwarmTurn) =>
        applySwarmPlan(shellRemote(h), plan, {
          ...(turn === undefined ? {} : { turn }),
          approvedHash: swarmPlanHash(plan),
          stage,
          stackContent,
          configFiles: [CADDYFILE],
          env: values(),
        }),
    };
  }

  it("sends a file that goes first beside the stack's own, never with --prune, and only as approved (#619)", async () => {
    const h = harness(`active true ${CLUSTER_ID}`);
    try {
      const { contents, send } = staged(h);
      await send("release");
      const file = swarmStageFilePath("shop", "release");
      expect(file).toBe("/srv/apps/shop/swarm-stack.release.yaml");
      expect(h.read(file)).toBe(contents.release);
      expect(h.exists("/srv/apps/shop/swarm-stack.yaml")).toBe(false);
      expect(h.calls()).toContainEqual(
        `docker stack deploy -c ${h.root}${file} --with-registry-auth --resolve-image always opscrew-shop`,
      );
      h.clearCalls();
      // Another content than the approved one, the other stage's included.
      await expect(send("before", contents.release)).rejects.toMatchObject({
        code: "PLAN_HASH_MISMATCH",
      });
      const plain = deployPlan();
      await expect(
        applySwarmPlan(shellRemote(h), plain, {
          approvedHash: swarmPlanHash(plain),
          stage: "before",
          stackContent: contents.before,
          configFiles: [CADDYFILE],
          env: values(),
        }),
      ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
      expect(h.calls()).toEqual([]);
    } finally {
      h.dispose();
    }
  });

  it("tries again only while Swarm changes the service itself, five times at most (#619)", async () => {
    const h = harness(`active true ${CLUSTER_ID}`);
    try {
      h.stub("sleep", ":");
      h.stub(
        "docker",
        `case "$1 $2" in
  "info --format") cat "$S/swarm" ;;
  "stack deploy") echo x >> "$S/tries"
    [ "$(wc -l < "$S/tries")" -gt "$(cat "$S/refusals")" ] || { cat "$S/refusal" >&2; exit 1; } ;;
esac`,
      );
      const busy = "failed to update service: rpc error: update out of sequence";
      const { send } = staged(h);
      const tries = async (refusals: number, refusal: string) => {
        h.write("/state/tries", "");
        h.write("/state/refusals", `${refusals}`);
        h.write("/state/refusal", refusal);
        const error = await send("before").then(
          () => undefined,
          (e: unknown) => e,
        );
        return [(h.read("/state/tries") ?? "").split("\n").length - 1, error] as const;
      };
      expect(await tries(2, busy)).toEqual([3, undefined]);
      const [often, gaveUp] = await tries(9, busy);
      expect(often).toBe(5);
      expect(gaveUp).toMatchObject({ code: "COMMAND_FAILED" });
      const [once, refused] = await tries(9, "no such image");
      expect(once).toBe(1);
      expect(refused).toBeInstanceOf(Error);
    } finally {
      h.dispose();
    }
  });

  describe("another deploy of the same app at the same time (#619)", () => {
    /** A Swarm with the services `[id, run, release, tasks]` of the stack. */
    function busy(services: [string, string, string, string][]) {
      const h = harness(`active true ${CLUSTER_ID}`);
      h.stub(
        "docker",
        `case "$1 $2" in
  "info --format") cat "$S/swarm" ;;
  "service ls") cat "$S/services" ;;
  "service inspect") case "$4" in
    *OPSCREW_RUN*) cat "$S/$5.run" ;;
    *OPSCREW_RELEASE*) cat "$S/$5.release" ;;
    *Replicas*) cat "$S/copies" ;;
    *) echo '{"now":1}' ;;
  esac ;;
  "service ps") case "$3" in --quiet) cat "$S/made" ;; *) cat "$S/$5.tasks" ;; esac ;;
  "inspect --type") [ "$6" = gone ] && exit 1; echo "{\\"$6\\":1}" ;;
  "ps --quiet") cat "$S/containers" ;;
  "exec -e") env > "$S/exec-env"; echo a value; exit "$(cat "$S/exec-code")" ;;
  "inspect --format") echo '[["server","--now"],null]' ;;
esac`,
      );
      // Each task is named after the settings it was made with: `now` or an earlier one.
      h.write("/state/made", "earlier\nnow\n");
      h.write("/state/copies", "1\n");
      h.write("/state/services", services.map(([id]) => `${id}\n`).join(""));
      for (const [id, run, release, tasks] of services) {
        h.write(`/state/${id}.run`, `${run}\n`);
        h.write(`/state/${id}.release`, `${release}\n`);
        h.write(`/state/${id}.tasks`, `${tasks}\n`);
      }
      return h;
    }
    const idle = (run: string): [string, string, string, string][] => [
      ["db", "", "", "Running Running 2 hours ago"],
      ["init", run, "", "Shutdown Complete 1 hour ago"],
      ["release", run, "skip", "Shutdown Complete 1 hour ago"],
    ];
    const send = (h: ShellHarness, stage: "before" | "release", started: boolean) =>
      staged(h).send(stage, undefined, { run: 3, started, again: "opscrew provision" });
    const changed = (h: ShellHarness) =>
      h.calls().some((call) => call.startsWith("docker stack deploy"));

    it("goes on while its own run is the next one, then while it is the highest", async () => {
      for (const [run, started] of [
        ["2", false],
        ["3", true],
      ] as const) {
        const h = busy(idle(run));
        try {
          await send(h, "before", started);
          expect(changed(h)).toBe(true);
          await expect(
            requireSwarmTurn(shellRemote(h), "opscrew-shop", {
              run: 3,
              started,
              again: "opscrew provision",
            }),
          ).resolves.toBeUndefined();
        } finally {
          h.dispose();
        }
      }
    });

    it("writes and sends nothing once another deploy has its run or a later one", async () => {
      for (const [run, started] of [
        ["3", false],
        ["4", true],
        ["2", true],
      ] as const) {
        const h = busy(idle(run));
        try {
          await expect(send(h, "release", started)).rejects.toMatchObject({
            code: "PHASE_PRECONDITION",
            message: expect.stringContaining("Another deploy of this app"),
            hint: expect.stringContaining("`opscrew provision`"),
          });
          expect(h.exists(swarmStageFilePath("shop", "release"))).toBe(false);
          expect(changed(h)).toBe(false);
        } finally {
          h.dispose();
        }
      }
    });

    it("never stops another deploy's release command, but may stop its own", async () => {
      const running = (tasks: string): [string, string, string, string][] => [
        ["release", "2", "run", tasks],
      ];
      for (const tasks of ["Running Running 5 minutes ago", "Running Preparing 1 second ago"]) {
        const h = busy(running(tasks));
        try {
          await expect(send(h, "before", false)).rejects.toMatchObject({
            code: "PHASE_PRECONDITION",
            message: expect.stringContaining("still runs on your Docker Swarm"),
            hint: expect.stringContaining("docker service scale opscrew-shop_release=0"),
          });
          expect(h.exists(swarmStageFilePath("shop", "before"))).toBe(false);
          expect(changed(h)).toBe(false);
        } finally {
          h.dispose();
        }
      }
      for (const [tasks, run, started] of [
        ["Shutdown Failed 5 minutes ago", "2", false],
        ["Shutdown Complete 5 minutes ago", "2", false],
        ["Running Running 5 minutes ago", "3", true],
      ] as const) {
        const h = busy([["release", run, "run", tasks]]);
        try {
          await send(h, "before", started);
          expect(changed(h)).toBe(true);
        } finally {
          h.dispose();
        }
      }
    });

    it("waits for a release command whose task isn't made yet, and stops when it can't tell", async () => {
      const failed: [string, string, string, string][] = [
        ["release", "2", "run", "Shutdown Failed 5 minutes ago"],
      ];
      for (const [made, copies, runs] of [
        ["earlier\n", "1", true],
        ["", "1", true],
        ["earlier\nnow\n", "1", false],
        // Scaled to none, as the refusal says to stop one that hangs.
        ["", "0", false],
      ] as const) {
        const h = busy(failed);
        h.write("/state/made", made);
        h.write("/state/copies", `${copies}\n`);
        try {
          const sent = send(h, "before", false);
          if (runs) {
            await expect(sent).rejects.toMatchObject({
              message: expect.stringContaining("still runs on your Docker Swarm"),
            });
          } else await sent;
          expect(changed(h)).toBe(!runs);
        } finally {
          h.dispose();
        }
      }
      const h = busy(failed);
      h.write("/state/made", "gone\n");
      try {
        await expect(send(h, "before", false)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
        expect(changed(h)).toBe(false);
      } finally {
        h.dispose();
      }
    });

    it("gives up when another deploy holds the lock for a minute, and changes nothing", async () => {
      const h = busy(idle("2"));
      h.stub("flock", "exit 1");
      h.stub("sleep", "");
      try {
        await expect(send(h, "before", false)).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining("for over 60 seconds"),
        });
        expect(h.calls().filter((call) => call.startsWith("flock"))).toHaveLength(61);
        expect(h.exists(swarmStageFilePath("shop", "before"))).toBe(false);
        expect(changed(h)).toBe(false);
      } finally {
        h.dispose();
      }
    });

    it("sends only its own files, not those another deploy wrote after it", async () => {
      const h = busy(idle("2"));
      try {
        // The other deploy's file lands right after this one's was written.
        h.stub(
          "mv",
          'command -p mv "$@"; case "$2" in *before.yaml) echo "# another" >> "$2" ;; esac',
        );
        await expect(send(h, "before", false)).rejects.toMatchObject({
          message: expect.stringContaining("Another deploy of this app"),
        });
        expect(changed(h)).toBe(false);
      } finally {
        h.dispose();
      }
    });

    describe("while a credential rotation holds the app (#631)", () => {
      const MINE = `rotation ${"1".repeat(64)}`;
      const THEIRS = `rotation ${"2".repeat(64)}`;
      const HELD_FILE = "/srv/apps/shop/.snapshots/.held";
      const STACK_FILE = swarmStackFilePath("shop");
      const hold = { clusterId: CLUSTER_ID, stackName: "opscrew-shop", holder: MINE };
      const turn = { run: 3, again: "opscrew rotate db" };
      const files = new Map([[STACK_FILE, sha256Hex(SAMPLE_YAML)]]);
      const heldBy = (another: string) => ({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("Another credential rotation of this app is unfinished"),
        hint: expect.stringContaining(`\`${another}\``),
      });
      /** The app after its deploy of run 2, with its stack file on the manager. */
      function deployed(): ShellHarness {
        const h = busy(idle("2"));
        h.write(STACK_FILE, SAMPLE_YAML);
        return h;
      }

      it("lets only the rotation's own changes through, until it ends its hold", async () => {
        const h = deployed();
        const remote = shellRemote(h);
        const change = (holder?: string, rotated = "") => {
          const again = holder === undefined ? "opscrew provision" : "opscrew rotate cache";
          const mine = { run: 3, started: false, again, rotated, ...(holder && { holder }) };
          return [
            () => staged(h).send("before", undefined, mine),
            () => requireSwarmTurn(remote, "opscrew-shop", mine),
          ];
        };
        try {
          await holdSwarmApp(remote, hold, turn, files);
          expect(h.read(HELD_FILE)).toBe(`${MINE}\n`);
          // The same rotation run again keeps it.
          await holdSwarmApp(remote, hold, turn, files);
          for (const refused of change()) {
            await expect(refused()).rejects.toMatchObject(heldBy("opscrew provision"));
          }
          for (const refused of change(THEIRS)) {
            await expect(refused()).rejects.toMatchObject(heldBy("opscrew rotate cache"));
          }
          await expect(
            holdSwarmApp(remote, { ...hold, holder: THEIRS }, turn, files),
          ).rejects.toMatchObject(heldBy("opscrew rotate db"));
          expect(changed(h)).toBe(false);
          expect(h.exists(swarmStageFilePath("shop", "before"))).toBe(false);
          for (const allowed of change(MINE)) await allowed();
          expect(changed(h)).toBe(true);

          await releaseSwarmApp(remote, { ...hold, holder: THEIRS });
          expect(h.read(HELD_FILE)).toBe(`${MINE}\n`);
          await releaseSwarmApp(remote, hold);
          expect(h.exists(HELD_FILE)).toBe(false);
          await releaseSwarmApp(remote, hold);
          const ended = await lastSwarmRotation(remote, "opscrew-shop");
          for (const allowed of change(undefined, ended)) await allowed();
        } finally {
          h.dispose();
        }
      });

      it("stops a deploy planned before a rotation that has ended since (113)", async () => {
        const h = deployed();
        const remote = shellRemote(h);
        const last = () => lastSwarmRotation(remote, "opscrew-shop");
        const send = (rotated: string, started: boolean) => {
          const mine = { run: 3, started, again: "opscrew provision", rotated };
          return staged(h).send("before", undefined, mine);
        };
        try {
          const before = await last();
          expect(before).toBe("");
          await holdSwarmApp(remote, hold, turn, files);
          // Another rotation's release ends nothing, and leaves no trace.
          await releaseSwarmApp(remote, { ...hold, holder: THEIRS });
          expect(await last()).toBe("");
          await releaseSwarmApp(remote, hold);
          const after = await last();
          expect(after).toMatch(new RegExp(`^${MINE} \\d+$`));

          const overtaken = {
            code: "PHASE_PRECONDITION",
            message: expect.stringContaining("a rotation of its credentials ended"),
            hint: expect.stringContaining("`opscrew provision`"),
          };
          const mine = { run: 3, started: false, again: "opscrew provision", rotated: before };
          await expect(requireSwarmTurn(remote, "opscrew-shop", mine)).rejects.toMatchObject(
            overtaken,
          );
          await expect(send(before, false)).rejects.toMatchObject(overtaken);
          // A rotation planned before it holds nothing either.
          await expect(
            holdSwarmApp(remote, { ...hold, holder: THEIRS }, { ...turn, rotated: before }, files),
          ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
          expect(changed(h)).toBe(false);
          expect(h.exists(HELD_FILE)).toBe(false);

          await send(after, false);
          expect(changed(h)).toBe(true);
          h.write("/state/init.run", "3\n");
          await expect(send(before, true)).rejects.toMatchObject(overtaken);
        } finally {
          h.dispose();
        }
      });

      it("holds nothing once a deploy changed the stack, or while a release command runs", async () => {
        const another = "The app's stack on your Docker Swarm changed meanwhile";
        const refusals: [string, (h: ShellHarness) => void][] = [
          [another, (h) => h.write(STACK_FILE, `${SAMPLE_YAML}\n# another\n`)],
          [another, (h) => h.write("/state/init.run", "3\n")],
          [
            "still runs on your Docker Swarm",
            (h) => {
              h.write("/state/release.release", "run\n");
              h.write("/state/release.tasks", "Running Running 1 minute ago\n");
            },
          ],
        ];
        for (const [message, meanwhile] of refusals) {
          const h = deployed();
          try {
            meanwhile(h);
            await expect(holdSwarmApp(shellRemote(h), hold, turn, files)).rejects.toMatchObject({
              code: "PHASE_PRECONDITION",
              message: expect.stringContaining(message),
              hint: expect.stringContaining("`opscrew rotate db`"),
            });
            expect(h.exists(HELD_FILE)).toBe(false);
          } finally {
            h.dispose();
          }
        }
      });

      it("holds nothing while another deploy has the lock", async () => {
        const h = deployed();
        h.stub("flock", "exit 1");
        h.stub("sleep", "");
        try {
          await expect(holdSwarmApp(shellRemote(h), hold, turn, files)).rejects.toMatchObject({
            code: "PHASE_PRECONDITION",
            message: expect.stringContaining("for over 60 seconds"),
          });
          expect(h.exists(HELD_FILE)).toBe(false);
        } finally {
          h.dispose();
        }
      });

      it("goes with the stack when the app is removed", async () => {
        const h = deployed();
        const facts = managerFacts([{ Name: "opscrew-shop", Services: "3" }]);
        const plan = planSwarmRemove(facts, { app: "shop", ownedByOpsCrew: true });
        try {
          await holdSwarmApp(shellRemote(h), hold, turn, files);
          h.write("/srv/apps/shop/.snapshots/.rotated", `${THEIRS} 1\n`);
          await applySwarmPlan(shellRemote(h), plan, {
            approvedHash: swarmPlanHash(plan),
            allowDestroy: true,
            confirmStackName: "opscrew-shop",
          });
          expect(h.exists(HELD_FILE)).toBe(false);
          expect(h.exists("/srv/apps/shop/.snapshots/.rotated")).toBe(false);
        } finally {
          h.dispose();
        }
      });

      const db = { stackName: "opscrew-shop", service: "db", nodeId: NODE_ID };
      const command = ["sh", "-c", `printf "SET '%s'" "$OPSCREW_NEW" | client`];
      const pair = { old: `it's "${sha256Hex("old")}"`, new: `$HOME ${sha256Hex("new")}` };

      it("runs a command in the container Swarm labels, the values never on a command line", async () => {
        const h = deployed();
        h.write(HELD_FILE, `${MINE}\n`);
        h.write("/state/containers", "c1\nc2\n");
        h.write("/state/exec-code", "3");
        const sent: string[] = [];
        const remote: RemoteExec = {
          ...shellRemote(h),
          run: (script, options) => {
            sent.push(script);
            return shellRemote(h).run(script, options);
          },
        };
        try {
          expect(await swarmServiceExec(remote, hold, db, command, pair)).toBe(3);
          expect(h.calls().filter((call) => /^docker (ps|exec)/.test(call))).toEqual([
            `docker ps --quiet --no-trunc --filter status=running --filter label=com.docker.stack.namespace=opscrew-shop --filter label=com.docker.swarm.service.name=opscrew-shop_db --filter label=com.docker.swarm.node.id=${NODE_ID}`,
            `docker exec -e OPSCREW_OLD -e OPSCREW_NEW c1 ${command.join(" ")}`,
          ]);
          const env = h.read("/state/exec-env") ?? "";
          expect(env).toContain(`OPSCREW_OLD=${pair.old}\n`);
          expect(env).toContain(`OPSCREW_NEW=${pair.new}\n`);
          for (const value of [sha256Hex("old"), sha256Hex("new")]) {
            expect([...h.calls(), ...sent].join("\n")).not.toContain(value);
          }

          // Looked up again each time: none runs now.
          h.clearCalls();
          h.write("/state/containers", "");
          expect(await swarmServiceExec(remote, hold, db, command, pair)).toBeUndefined();
          expect(h.calls().some((call) => call.startsWith("docker exec"))).toBe(false);
        } finally {
          h.dispose();
        }
      });

      it("runs none without its hold, or with values that arrive cut", async () => {
        const h = deployed();
        h.write("/state/containers", "c1\n");
        h.write("/state/exec-code", "0");
        const cut: RemoteExec = {
          ...shellRemote(h),
          run: (script, options) =>
            shellRemote(h).run(script, {
              ...options,
              input: String(options?.input ?? "").replace(/\.\n$/, ""),
            }),
        };
        const gone = {
          message: expect.stringContaining("hold of the app on your Docker Swarm is gone"),
        };
        try {
          const run = (remote: RemoteExec) => swarmServiceExec(remote, hold, db, command, pair);
          await expect(run(shellRemote(h))).rejects.toMatchObject(gone);
          h.write(HELD_FILE, `${THEIRS}\n`);
          await expect(run(shellRemote(h))).rejects.toMatchObject(gone);
          h.write(HELD_FILE, `${MINE}\n`);
          await expect(run(cut)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
          expect(h.calls().some((call) => call.startsWith("docker exec"))).toBe(false);
          expect(await run(shellRemote(h))).toBe(0);
        } finally {
          h.dispose();
        }
      });

      it("records a service's generation for its snapshots, only while it holds the app", async () => {
        const h = deployed();
        const FILE = "/srv/apps/shop/.snapshots/generations";
        const record = (service: string, generation: number) =>
          recordSwarmGeneration(shellRemote(h), hold, {
            ...{ file: ".snapshots/generations", service, generation },
          });
        try {
          h.write(HELD_FILE, `${MINE}\n`);
          await record("mq", 2);
          await record("mq2", 2);
          await record("mq", 3);
          expect(h.read(FILE)).toBe("mq2 2\nmq 3\n");
          h.write(HELD_FILE, `${THEIRS}\n`);
          await expect(record("mq", 4)).rejects.toThrow(/Failed to record that mq was rotated/);
          expect(h.read(FILE)).toBe("mq2 2\nmq 3\n");
        } finally {
          h.dispose();
        }
      });

      it("reads how a service started, and the digests of the app's files", async () => {
        const h = deployed();
        const remote = shellRemote(h);
        try {
          h.write("/state/containers", "c1\n");
          expect(await swarmServiceStart(remote, db)).toEqual({ command: ["server", "--now"] });
          h.write("/state/containers", "");
          expect(await swarmServiceStart(remote, db)).toBeUndefined();
          const digests = await swarmFileDigests(remote, [
            STACK_FILE,
            "/srv/apps/shop/configs/caddyfile",
          ]);
          expect([...digests]).toEqual([[h.posix(STACK_FILE), sha256Hex(SAMPLE_YAML)]]);
          h.stub("docker", "exit 1");
          await expect(swarmServiceStart(remote, db)).rejects.toMatchObject({
            code: "COMMAND_FAILED",
          });
        } finally {
          h.dispose();
        }
      });
    });
  });

  it("reads each service's state and whether a task has its present settings (#619)", async () => {
    const h = new ShellHarness();
    const [old, now] = ["o".repeat(25), "n".repeat(25)];
    try {
      const secret = sha256Hex("owner");
      // Docker shows a service with its defaults, and a task as the file has it.
      const env = `{"ContainerSpec":{"Image":"app","Env":["OWNER=${secret}","OPSCREW_RUN=7"]`;
      const service = `${env},"StopGracePeriod":10000000000,"DNSConfig":{}},"Resources":{},"RestartPolicy":{"Condition":"none","Delay":5000000000,"MaxAttempts":1},"Placement":{},"ForceUpdate":0,"Runtime":"container"}`;
      const task = `${env}},"RestartPolicy":{"Condition":"none","MaxAttempts":1},"ForceUpdate":0}`;
      h.stub(
        "docker",
        `case "$1 $2" in
  "service ls") echo id1 ;;
  "service ps") printf '%s\\n' ${now} ${old} ;;
  "service inspect") case "$4" in
    '{{json .Spec.TaskTemplate}}') echo '${service}' ;;
    *) echo '{"name":"opscrew-shop_release","replicas":1,"update":"completed","run":"7","release":"run"}' ;;
  esac ;;
  "inspect --type") case "$5 $6" in
    '{{json .Spec}} ${now}') echo '${task}' ;;
    '{{json .Spec}} ${old}') echo '${task.replace("RUN=7", "RUN=6")}' ;;
    *${now}) echo '{"id":"${now}","state":"failed","exit":3,"error":"task: non-zero exit (3)"}' ;;
    *) echo '{"id":"${old}","state":"complete","exit":0,"error":""}' ;;
  esac ;;
esac`,
      );
      const seen: string[] = [];
      const remote: RemoteExec = {
        host: "203.0.113.10",
        async run(command) {
          const { status, stdout, stderr } = h.run(command);
          seen.push(stdout);
          return { exitCode: status ?? 1, stdout, stderr };
        },
      };
      expect(await swarmStackState(remote, "opscrew-shop")).toEqual([
        {
          name: "opscrew-shop_release",
          replicas: 1,
          update: "completed",
          run: "7",
          release: "run",
          tasks: [
            {
              id: now,
              state: "failed",
              exitCode: 3,
              error: "task: non-zero exit (3)",
              current: true,
            },
            { id: old, state: "complete", exitCode: 0, current: false },
          ],
        },
      ]);
      // The settings hold the owner's password: only their digest leaves the manager.
      expect(seen.join("")).not.toContain(secret);
      expect(h.calls()[0]).toContain("label=com.docker.stack.namespace=opscrew-shop");
    } finally {
      h.dispose();
    }
  });

  it("asks the registry for the image by its digest and tells why it can't be read (#619)", async () => {
    const image = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
    const h = new ShellHarness();
    try {
      h.stub("docker", `[ ! -s "$S/refusal" ] || { cat "$S/refusal" >&2; exit 1; }; echo "{}"`);
      const answers = [
        ["", "ok"],
        [`Get "https://ghcr.io/v2/acme/shop/manifests/sha256:aa": denied`, "denied"],
        ["unauthorized: authentication required", "denied"],
        ["manifest unknown", "missing"],
        ["dial tcp: lookup ghcr.io: no such host", "unknown"],
      ] as const;
      for (const [refusal, answer] of answers) {
        h.write("/state/refusal", refusal);
        expect(await swarmImageAccess(shellRemote(h), image), refusal).toBe(answer);
      }
      // It only reads: nothing is pulled and nobody is logged in.
      expect(new Set(h.calls())).toEqual(new Set([`docker manifest inspect ${image}`]));
    } finally {
      h.dispose();
    }
    const cut = fakeRemote(() => ({ exitCode: 255, stdout: "" }));
    expect(await swarmImageAccess(cut.remote, image)).toBe("unknown");
  });

  it("reads the services of the app's own stack only, and of none (#580)", async () => {
    const h = new ShellHarness();
    try {
      h.stub(
        "docker",
        `case "$1 $2" in
  "service ls") cat "$S/ids" ;;
  "service inspect") printf '{"name":"opscrew-shop_db","env":["A=1"]}\\n' ;;
esac`,
      );
      h.write("/state/ids", "id1\nid2\n");
      const services = await swarmServiceEnv(shellRemote(h), "opscrew-shop");
      expect(services.get("opscrew-shop_db")?.get("A")).toBe("1");
      const [list, inspect] = h.calls();
      expect(list).toContain("label=com.docker.stack.namespace=opscrew-shop");
      expect(inspect).toMatch(/ id1 id2$/);
      h.clearCalls();
      h.write("/state/ids", "");
      expect((await swarmServiceEnv(shellRemote(h), "opscrew-shop")).size).toBe(0);
      expect(h.calls()).toHaveLength(1);
    } finally {
      h.dispose();
    }
  });

  it("changes nothing on another Swarm, or once the server is no longer a manager", async () => {
    for (const swarm of [
      "active true otherclusterid000000000000",
      `active false ${CLUSTER_ID}`,
      "inactive false ",
    ]) {
      const h = harness(swarm);
      try {
        await expect(deploy(h, deployPlan()), swarm).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
        });
        expect(h.exists("/srv/apps/shop/swarm-stack.yaml"), swarm).toBe(false);
        expect(
          h.calls().some((call) => call.startsWith("docker stack")),
          swarm,
        ).toBe(false);
      } finally {
        h.dispose();
      }
    }
  });

  it("refuses deploying an app.single Swarm stack while a Compose app container runs in /srv/apps/<app>, and fails closed when docker ps fails (#623)", () => {
    expect(SWARM_INSPECT_SCRIPT).toContain("--filter 'label=com.docker.compose.service=app'");
    expect(SWARM_INSPECT_SCRIPT).toContain("com.docker.compose.project.working_dir");
    expect(SWARM_INSPECT_SCRIPT).not.toMatch(/docker ps.*\|\| true/);

    const stdout = [
      inspectOutput({ swarm: MANAGER, stacks: [{ Name: "opscrew-shop", Services: "2" }] }),
      "---OPSCREW_SWARM_COMPOSE---",
      "/srv/apps/shop|",
      "/srv/apps/other|swarm-svc-123",
      "/home/alice/shop|",
    ].join("\n");
    const facts = parseSwarmInspectOutput(stdout);
    expect(facts.composeAppDirs).toEqual(["/home/alice/shop", "/srv/apps/shop"]);
    expect(facts.composeCheckFailed).toBeUndefined();

    // Only app.single is blocked, and the hint gives only the working command (without -v).
    const singlePlan = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      configFiles: [CADDYFILE],
      ownedByOpsCrew: true,
      singleWeb: true,
    });
    expect(singlePlan.findings).toEqual([
      expect.objectContaining({
        code: "compose-app-running",
        message: expect.stringContaining("/srv/apps/shop"),
        hint: expect.stringMatching(
          /docker compose down.*\/srv\/apps\/shop.*without `-v`.*opscrew-shop_….*starts empty/,
        ),
      }),
    ]);
    expect(singlePlan.findings[0]?.hint).not.toContain("opscrew stop");
    expect(singlePlan.findings[0]?.hint).not.toContain("opscrew destroy");

    // Non-app.single deploys are NOT blocked.
    expect(
      planSwarmDeploy(facts, {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        ownedByOpsCrew: true,
      }).findings,
    ).toEqual([]);

    // Swarm removal (opscrew destroy) is NEVER blocked by a running Compose project.
    expect(planSwarmRemove(facts, { app: "shop", ownedByOpsCrew: true }).findings).toEqual([]);

    // An unrelated Compose project of the same app name outside /srv/apps/<app> is NOT blocked.
    const foreignDir = parseSwarmInspectOutput(
      [inspectOutput({ swarm: MANAGER }), "---OPSCREW_SWARM_COMPOSE---", "/home/alice/shop|"].join(
        "\n",
      ),
    );
    expect(
      planSwarmDeploy(foreignDir, {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        singleWeb: true,
      }).findings,
    ).toEqual([]);

    // A Swarm task (non-empty swarm service id) is NOT flagged as standalone Compose.
    const swarmOnly = parseSwarmInspectOutput(
      [
        inspectOutput({ swarm: MANAGER }),
        "---OPSCREW_SWARM_COMPOSE---",
        "/srv/apps/shop|svc-id-1",
      ].join("\n"),
    );
    expect(swarmOnly.composeAppDirs).toBeUndefined();
    expect(
      planSwarmDeploy(swarmOnly, {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        singleWeb: true,
      }).findings,
    ).toEqual([]);

    // When docker ps fails, parseSwarmInspectOutput sets composeCheckFailed and refuses app.single.
    const failedPs = parseSwarmInspectOutput(
      [
        inspectOutput({ swarm: MANAGER, stacks: [{ Name: "opscrew-shop", Services: "2" }] }),
        "---OPSCREW_SWARM_COMPOSE---",
        "---OPSCREW_SWARM_COMPOSE_FAILED---",
      ].join("\n"),
    );
    expect(failedPs.composeCheckFailed).toBe(true);
    expect(
      planSwarmDeploy(failedPs, {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        ownedByOpsCrew: true,
        singleWeb: true,
      }).findings,
    ).toEqual([
      expect.objectContaining({
        code: "compose-app-check-failed",
        message: expect.stringContaining("/srv/apps/shop"),
        hint: expect.stringContaining("docker compose down"),
      }),
    ]);
    // Non-app.single and Swarm removal are not blocked when compose check fails.
    expect(
      planSwarmDeploy(failedPs, {
        app: "shop",
        stackContent: SAMPLE_YAML,
        configFiles: [CADDYFILE],
        ownedByOpsCrew: true,
      }).findings,
    ).toEqual([]);
    expect(planSwarmRemove(failedPs, { app: "shop", ownedByOpsCrew: true }).findings).toEqual([]);
  });
});

describe("Own Swarm shared add-on stacks (Feature 113, T11313, FR-11318)", () => {
  const ADDON_YAML =
    'version: "3.8"\nservices:\n  gitea:\n    image: gitea/gitea:28.4.0-rootless\n';

  it("parses dev.opscrew.addon.<addon> labels across stacks via swarmAddonUsers", async () => {
    const { remote } = fakeRemote(() => ({
      exitCode: 0,
      stdout: [
        "opscrew-shop dev.opscrew.addon.beszel=true dev.opscrew.addon.gitea=true",
        "opscrew-blog dev.opscrew.addon.beszel=true",
        "opscrew-other unrelated=1",
      ].join("\n"),
    }));
    const users = await swarmAddonUsers(remote);
    expect(users).toEqual({
      beszel: ["opscrew-blog", "opscrew-shop"],
      gitea: ["opscrew-shop"],
    });
  });

  it("deploys opscrew-<addon> for first app, reuses for second app, keeps while another app uses it, and removes when unused", async () => {
    const emptyFacts = parseSwarmInspectOutput(inspectOutput({ swarm: MANAGER, stacks: [] }));
    const withAddonFacts = parseSwarmInspectOutput(
      inspectOutput({
        swarm: MANAGER,
        stacks: [{ Name: "opscrew-beszel", Services: "3" }],
      }),
    );

    // 1. First app plans deploy
    const deployPlan = planSwarmAddonDeploy(emptyFacts, {
      addon: "beszel",
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
      configFiles: [CADDYFILE],
      envKeys: ["BESZEL_KEY"],
    });
    expect(deployPlan.action).toBe("deploy");
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await expect(
      applySwarmAddonPlan(remote, deployPlan, {
        approvedHash: "0".repeat(64),
        stackContent: ADDON_YAML,
        configFiles: [CADDYFILE],
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    await applySwarmAddonPlan(remote, deployPlan, {
      approvedHash: swarmAddonPlanHash(deployPlan),
      stackContent: ADDON_YAML,
      configFiles: [CADDYFILE],
      env: { BESZEL_KEY: "test-key" },
    });
    expect(calls.some((c) => c.command.includes("swarm-addon-deploy"))).toBe(true);

    // 2. Second app sees opscrew-beszel already running -> reuses as-is (zero remote calls!)
    const reusePlan = planSwarmAddonDeploy(withAddonFacts, {
      addon: "beszel",
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
    });
    expect(reusePlan.action).toBe("reuse");
    const reuseRemote = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    expect(await applySwarmAddonPlan(reuseRemote.remote, reusePlan)).toEqual({
      action: "reuse",
      stackName: "opscrew-beszel",
      leftSecrets: [],
    });
    expect(reuseRemote.calls).toEqual([]);

    // 3. Removing when another app still labels dev.opscrew.addon.beszel -> kept!
    const keepPlan = planSwarmAddonRemove(withAddonFacts, {
      addon: "beszel",
      ownerStack: "opscrew-shop",
      users: ["opscrew-shop", "opscrew-blog"],
    });
    expect(keepPlan).toMatchObject({
      action: "keep",
      stackName: "opscrew-beszel",
      usedBy: ["opscrew-blog"],
    });
    const keepRemote = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    expect(await applySwarmAddonPlan(keepRemote.remote, keepPlan)).toEqual({
      action: "keep",
      stackName: "opscrew-beszel",
      leftSecrets: [],
    });
    expect(keepRemote.calls).toEqual([]);

    // 4. Removing once no other app uses it -> removes with allowDestroy + confirmStackName
    const removePlan = planSwarmAddonRemove(withAddonFacts, {
      addon: "beszel",
      ownerStack: "opscrew-blog",
      users: ["opscrew-blog"],
    });
    expect(removePlan.action).toBe("remove");
    const rmRemote = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await expect(
      applySwarmAddonPlan(rmRemote.remote, removePlan, {
        approvedHash: swarmAddonPlanHash(removePlan),
        allowDestroy: false,
        confirmStackName: "opscrew-beszel",
      }),
    ).rejects.toMatchObject({ code: "DESTROY_NOT_APPROVED" });
    expect(
      await applySwarmAddonPlan(rmRemote.remote, removePlan, {
        approvedHash: swarmAddonPlanHash(removePlan),
        allowDestroy: true,
        confirmStackName: "opscrew-beszel",
      }),
    ).toEqual({ action: "remove", stackName: "opscrew-beszel", leftSecrets: [] });
    expect(rmRemote.calls.some((c) => c.command.includes("docker stack rm"))).toBe(true);
  });

  it("fails closed on missing/empty add-on envKeys (B3), enforces managed marker (L2), and updates in place when specSha256 changes (L3)", async () => {
    const emptyFacts = parseSwarmInspectOutput(inspectOutput({ swarm: MANAGER, stacks: [] }));
    const withMonFacts = parseSwarmInspectOutput(
      inspectOutput({
        swarm: MANAGER,
        stacks: [{ Name: "opscrew-monitoring", Services: "5" }],
      }),
    );

    // B3: missing or empty required envKeys refuse to deploy before touching remote.
    const deployPlan = planSwarmAddonDeploy(emptyFacts, {
      addon: "monitoring",
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
      envKeys: ["OPSCREW_GRAFANA_PASSWORD"],
    });
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await expect(
      applySwarmAddonPlan(remote, deployPlan, {
        approvedHash: swarmAddonPlanHash(deployPlan),
        stackContent: ADDON_YAML,
        env: {},
      }),
    ).rejects.toThrow(/missing required environment value \(OPSCREW_GRAFANA_PASSWORD\)/);
    await expect(
      applySwarmAddonPlan(remote, deployPlan, {
        approvedHash: swarmAddonPlanHash(deployPlan),
        stackContent: ADDON_YAML,
        env: { OPSCREW_GRAFANA_PASSWORD: "" },
      }),
    ).rejects.toThrow(/OPSCREW_GRAFANA_PASSWORD/);
    expect(calls).toEqual([]);

    // L2: inspectSwarmAddonState parses managed markers & spec hashes; unmanaged stack is refused.
    const stateRemote = fakeRemote(() => ({
      exitCode: 0,
      stdout: [
        "opscrew-shop dev.opscrew.addon.monitoring=true",
        `opscrew-monitoring dev.opscrew.addon-stack=monitoring dev.opscrew.addon-spec-sha256=${"a".repeat(64)}`,
      ].join("\n"),
    }));
    const state = await inspectSwarmAddonState(stateRemote.remote);
    expect(state.users).toEqual({ monitoring: ["opscrew-shop"] });
    expect(state.managedStacks).toEqual({
      "opscrew-monitoring": { addon: "monitoring", specSha256: "a".repeat(64) },
    });

    expect(() =>
      planSwarmAddonDeploy(withMonFacts, {
        addon: "monitoring",
        dataNodeId: NODE_ID,
        stackContent: ADDON_YAML,
        specSha256: "a".repeat(64),
        managedStacks: {},
      }),
    ).toThrow(/managed add-on marker/);
    expect(() =>
      planSwarmAddonRemove(withMonFacts, {
        addon: "monitoring",
        ownerStack: "opscrew-shop",
        users: [],
        managedStacks: {},
      }),
    ).toThrow(/managed add-on marker/);

    // L3: managed stack with matching specSha256 reuses; changed specSha256 plans an in-place deploy update.
    expect(
      planSwarmAddonDeploy(withMonFacts, {
        addon: "monitoring",
        dataNodeId: NODE_ID,
        stackContent: ADDON_YAML,
        specSha256: "a".repeat(64),
        managedStacks: state.managedStacks,
      }).action,
    ).toBe("reuse");
    const updatePlan = planSwarmAddonDeploy(withMonFacts, {
      addon: "monitoring",
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
      specSha256: "b".repeat(64),
      managedStacks: state.managedStacks,
    });
    expect(updatePlan).toMatchObject({ action: "deploy", replacingExisting: true });
  });

  it("makes an add-on's secrets from standard input before its stack, and removes them with it", async () => {
    const value = `${"v".repeat(20)}-${Date.now()}`;
    const name = `opscrew-beszel-token-${sha256Hex(value).slice(0, 12)}`;
    const old = "opscrew-beszel-token-0123456789ab";
    const facts = (stacks: { Name: string; Services: string }[]) =>
      parseSwarmInspectOutput(inspectOutput({ swarm: MANAGER, stacks }));
    const running = facts([{ Name: "opscrew-beszel", Services: "3" }]);
    const state = await inspectSwarmAddonState(
      fakeRemote(() => ({
        exitCode: 0,
        stdout: [
          `opscrew-beszel dev.opscrew.addon-stack=beszel dev.opscrew.addon-spec-sha256=${"a".repeat(64)}`,
          `opscrew-beszel dev.opscrew.addon-owner=opscrew-shop dev.opscrew.addon-settings-sha256=${"c".repeat(64)} @uses=${old}`,
          `@secret beszel ${old}`,
        ].join("\n"),
      })).remote,
    );
    expect(state.secrets).toEqual({ beszel: [old] });
    expect(state.usedSecrets).toEqual({ "opscrew-beszel": [old] });
    expect(state.managedStacks["opscrew-beszel"]).toEqual({
      addon: "beszel",
      specSha256: "a".repeat(64),
      owner: "opscrew-shop",
      settingsSha256: "c".repeat(64),
    });
    expect(state.users).toEqual({});
    const input = {
      addon: "beszel" as const,
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
      envKeys: ["BESZEL_TOKEN_SECRET"],
      specSha256: "b".repeat(64),
      managedStacks: state.managedStacks,
      secretNames: [name],
      liveSecretNames: state.secrets.beszel ?? [],
    };
    const plan = planSwarmAddonDeploy(running, input);
    expect(plan).toMatchObject({
      action: "deploy",
      replacingExisting: true,
      secretNames: [name],
      oldSecretNames: [old],
    });
    const { remote, calls } = fakeRemote((command) => ({
      exitCode: 0,
      stdout: command.includes("docker stack deploy") ? `@left ${old}\n` : "",
    }));
    const given = {
      approvedHash: swarmAddonPlanHash(plan),
      stackContent: ADDON_YAML,
      env: { BESZEL_TOKEN_SECRET: name },
    };
    for (const secrets of [{}, { [name]: "another" }, { [name]: value, more: "x" }]) {
      await expect(applySwarmAddonPlan(remote, plan, { ...given, secrets })).rejects.toMatchObject({
        code: "PLAN_HASH_MISMATCH",
      });
    }
    expect(calls).toEqual([]);
    const applied = await applySwarmAddonPlan(remote, plan, {
      ...given,
      secrets: { [name]: value },
    });
    // One that a service still uses is said, not dropped.
    expect(applied.leftSecrets).toEqual([old]);
    const at = (what: string) => calls.findIndex(({ command }) => command.includes(what));
    expect(at("docker secret create")).toBeGreaterThanOrEqual(0);
    expect(at("docker secret create")).toBeLessThan(at("docker stack deploy"));
    expect(calls[at("docker stack deploy")]?.command).toContain(old);
    const encoded = Buffer.from(value).toString("base64");
    for (const { command } of calls) {
      expect(command).not.toContain(value);
      expect(command).not.toContain(encoded);
    }
    expect(calls[at("docker secret create")]?.input).toBe(`${encoded}\n.\n`);

    const remove = planSwarmAddonRemove(running, {
      addon: "beszel",
      ownerStack: "opscrew-shop",
      users: ["opscrew-shop"],
      managedStacks: state.managedStacks,
      liveSecretNames: [name],
    });
    expect(remove).toMatchObject({ action: "remove", secretNames: [name] });
  });

  it("binds the apps that share the stack and what stays to the plan's hash, and leaves one it must", async () => {
    const kept = "opscrew-gitea-admin-password-0123456789ab";
    const running = parseSwarmInspectOutput(
      inspectOutput({ swarm: MANAGER, stacks: [{ Name: "opscrew-gitea", Services: "3" }] }),
    );
    const input = {
      addon: "gitea" as const,
      dataNodeId: NODE_ID,
      stackContent: ADDON_YAML,
      envKeys: ["GITEA_ADMIN_PASSWORD_SECRET", "GITEA_ROOT_URL", "GITEA_SECRET_KEY"],
      specSha256: "b".repeat(64),
      managedStacks: { "opscrew-gitea": { addon: "gitea", specSha256: "a".repeat(64) } },
      liveSecretNames: [kept],
      keptSecretNames: [kept],
      keptValues: [
        { key: "GITEA_SECRET_KEY", service: "gitea", name: "GITEA__security__SECRET_KEY" },
      ],
      notes: ["Set up by opscrew-blog"],
    };
    const plan = planSwarmAddonDeploy(running, { ...input, usedBy: ["opscrew-docs"] });
    expect(plan).toMatchObject({
      keptSecretNames: [kept],
      keptValues: input.keptValues,
      usedBy: ["opscrew-docs"],
      notes: input.notes,
    });
    expect(plan).not.toHaveProperty("oldSecretNames");
    expect(swarmAddonPlanHash(plan)).not.toBe(
      swarmAddonPlanHash(planSwarmAddonDeploy(running, { ...input, usedBy: [] })),
    );
    expect(planSwarmAddonDeploy(running, { ...input, keep: { reason: "Another's." } })).toEqual(
      expect.objectContaining({ action: "reuse", reason: "Another's." }),
    );

    // What stays is read on the manager: this computer neither needs nor sends it.
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));
    await applySwarmAddonPlan(remote, plan, {
      approvedHash: swarmAddonPlanHash(plan),
      stackContent: ADDON_YAML,
      env: { GITEA_ADMIN_PASSWORD_SECRET: kept, GITEA_ROOT_URL: "https://git.example.com/" },
    });
    const deploy = calls.find(({ command }) => command.includes("docker stack deploy"));
    expect(deploy?.command).toContain("GITEA_SECRET_KEY/gitea/GITEA__security__SECRET_KEY");
    expect(deploy?.input).not.toContain("GITEA_SECRET_KEY");
    expect(deploy?.input).toContain("GITEA_ROOT_URL\t");
  });

  it("stops when a service can't be read, instead of taking it for unused", async () => {
    const { remote, calls } = fakeRemote(() => ({ exitCode: 1, stdout: "" }));
    await expect(inspectSwarmAddonState(remote)).rejects.toMatchObject({ code: "COMMAND_FAILED" });
    expect(calls[0]?.command).not.toContain("|| true");
  });
});
