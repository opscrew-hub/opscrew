// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose interpolation in sample YAML, not JavaScript templates.
import type { RemoteExec } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  applySwarmPlan,
  inspectSwarmHost,
  parseSwarmInspectOutput,
  parseSwarmPublishedPorts,
  planSwarmDeploy,
  planSwarmRemove,
  SWARM_INSPECT_SCRIPT,
  swarmPlanHash,
  swarmStackFilePath,
  swarmStackName,
} from "./swarm";

const CLUSTER_ID = "jpofkc0i9uo9wtx1zesuk649w";
const SAMPLE_YAML = [
  'version: "3.8"',
  "services:",
  "  app:",
  `    image: ghcr.io/acme/shop@sha256:${"a".repeat(64)}`,
  "    environment:",
  "      DATABASE_URL: ${DATABASE_URL}",
  "networks:",
  "  internal:",
  "    driver: overlay",
  "    internal: true",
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

describe("parseSwarmPublishedPorts", () => {
  it("extracts sorted unique published ports from docker service ls Ports column", () => {
    expect(parseSwarmPublishedPorts("*:80->80/tcp, *:443->443/tcp, *:443->443/udp")).toEqual([
      80, 443,
    ]);
    expect(parseSwarmPublishedPorts("")).toEqual([]);
  });
});

describe("inspectSwarmHost", () => {
  it("parses an active Swarm manager with stacks and services cleanly", async () => {
    const stdout = inspectOutput({
      swarm: {
        LocalNodeState: "active",
        ControlAvailable: true,
        Nodes: 3,
        Managers: 1,
        Cluster: { ID: CLUSTER_ID },
      },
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
});

describe("planSwarmDeploy and applySwarmPlan", () => {
  const managerFacts = () =>
    parseSwarmInspectOutput(
      inspectOutput({
        swarm: {
          LocalNodeState: "active",
          ControlAvailable: true,
          Nodes: 3,
          Managers: 1,
          Cluster: { ID: CLUSTER_ID },
        },
        stacks: [{ Name: "traefik", Services: "1" }],
        services: [{ ID: "svc1", Name: "traefik_proxy", Replicas: "1/1", Ports: "*:80->80/tcp" }],
      }),
    );

  it("detects port conflicts and unowned stack name collisions", () => {
    const facts = managerFacts();
    const portPlan = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      envKeys: ["DATABASE_URL"],
      ports: [80, 443],
    });
    expect(portPlan.findings.map((f) => f.code)).toEqual(["ports-taken"]);

    const ownedFacts = parseSwarmInspectOutput(
      inspectOutput({
        swarm: {
          LocalNodeState: "active",
          ControlAvailable: true,
          Cluster: { ID: CLUSTER_ID },
        },
        stacks: [{ Name: "opscrew-shop", Services: "2" }],
      }),
    );
    const collisionPlan = planSwarmDeploy(ownedFacts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      envKeys: ["DATABASE_URL"],
      ownedByOpsCrew: false,
    });
    expect(collisionPlan.findings.map((f) => f.code)).toEqual(["stack-name-taken"]);
  });

  it("enforces SHA-256 approvedHash, verifies YAML digest, and streams secrets strictly over stdin", async () => {
    const facts = managerFacts();
    const plan = planSwarmDeploy(facts, {
      app: "shop",
      stackContent: SAMPLE_YAML,
      envKeys: ["DATABASE_URL"],
      ports: [8080],
    });
    expect(plan.findings).toEqual([]);
    expect(plan.stackName).toBe(swarmStackName("shop"));
    expect(plan.stackFilePath).toBe(swarmStackFilePath("shop"));
    const hash = swarmPlanHash(plan);

    const secretValue = "postgres://app:super-secret-pass@db:5432/shop";
    const { remote, calls } = fakeRemote(() => ({ exitCode: 0, stdout: "" }));

    // Hash mismatch refuses before any SSH call.
    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: "0".repeat(64),
        stackContent: SAMPLE_YAML,
        env: { DATABASE_URL: secretValue },
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(calls).toEqual([]);

    // Tampered YAML refuses before any SSH call.
    await expect(
      applySwarmPlan(remote, plan, {
        approvedHash: hash,
        stackContent: `${SAMPLE_YAML}\n# tampered`,
        env: { DATABASE_URL: secretValue },
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(calls).toEqual([]);

    // Approved apply writes YAML then streams base64 secrets over stdin only.
    const result = await applySwarmPlan(remote, plan, {
      approvedHash: hash,
      stackContent: SAMPLE_YAML,
      env: { DATABASE_URL: secretValue },
    });
    expect(result).toEqual({ action: "deploy", stackName: "opscrew-shop" });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.command).toContain("opscrew-host: swarm-write-stack");
    expect(calls[0]?.input).toBe(SAMPLE_YAML);
    expect(calls[1]?.command).toContain("opscrew-host: swarm-deploy");
    expect(calls[1]?.command).toContain("docker stack deploy -c");
    expect(calls[1]?.command).toContain("--with-registry-auth --prune --resolve-image always");
    // Secret value NEVER appears in command args or plain text on disk.
    expect(calls[1]?.command).not.toContain(secretValue);
    expect(calls[0]?.input).not.toContain(secretValue);
    expect(calls[1]?.input).toBe(
      `DATABASE_URL\t${Buffer.from(secretValue, "utf8").toString("base64")}\n`,
    );
  });

  it("requires allowDestroy and exact stackName confirmation for Swarm stack removal", async () => {
    const facts = parseSwarmInspectOutput(
      inspectOutput({
        swarm: {
          LocalNodeState: "active",
          ControlAvailable: true,
          Cluster: { ID: CLUSTER_ID },
        },
        stacks: [{ Name: "opscrew-shop", Services: "2" }],
      }),
    );
    const plan = planSwarmRemove(facts, { app: "shop", ownedByOpsCrew: true });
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
  });
});
