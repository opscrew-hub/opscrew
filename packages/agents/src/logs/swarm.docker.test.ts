/**
 * Real two-node Docker Swarm test for `opscrew logs` (issue #619):
 * Starts two privileged `docker:28-dind` containers (one manager, one worker) on an isolated
 * bridge network, initializes a two-node Swarm, deploys a global `worker` service in stack
 * `opscrew-shop` logging a synthetic secret on both nodes, then stops the worker node and
 * verifies that BOTH the SSH path (`docker service logs`) and the Portainer API path
 * (`portainerClient.serviceLogs` against the manager's real Docker Engine API) still return the
 * surviving node's lines (redacted) and include the partial-stream warning on `read.first`.
 *
 * Gated: `OPSCREW_DOCKER_TESTS=1` with a running Docker daemon. Runs on GitHub Actions via
 * `docker-tests.yml` (`-f package=@opscrew/agents -f files="src/logs/swarm.docker.test.ts"`).
 * Every container, network and newly pulled image is removed in `afterAll`.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type PinnedRequest, portainerClient } from "@opscrew/connector-portainer";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordOwnSwarmPin } from "../own/swarm";
import { recordSwarmDataNode } from "../portainer/swarm";
import { recordOwnServer, recordPortainerConnection } from "../shared";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  fakeCertificate,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  PORTAINER_URL,
  portainerPlan,
} from "../testing";
import type { LogLine, LogRead } from "./lines";
import { readLogs } from "./read";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS !== "1" ? "set OPSCREW_DOCKER_TESTS=1 to run it" : undefined;
if (SKIP !== undefined) console.warn(`Skipping two-node Swarm logs Docker test: ${SKIP}.`);

const MINUTES = 60_000;
const DIND_IMAGE = "docker:28-dind";
const TASK_IMAGE = "busybox:1.37";
const RUN = `opscrew-619-logs-${randomBytes(4).toString("hex")}`;
const NET = `${RUN}-net`;
const MGR = `${RUN}-mgr`;
const WRK = `${RUN}-wrk`;

function execDocker(
  args: string[],
  options: { input?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "docker",
      args,
      { timeout: options.timeoutMs ?? 2 * MINUTES, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const code = typeof error.code === "number" ? error.code : 1;
        resolve({ exitCode: code, stdout, stderr, ...(error.killed ? { timedOut: true } : {}) });
      },
    );
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}

async function dockerOk(args: string[], options?: { input?: string; timeoutMs?: number }) {
  const res = await execDocker(args, options);
  if (res.exitCode !== 0) {
    throw new Error(`docker ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr}`);
  }
  return res.stdout;
}

async function imageIds(): Promise<Set<string>> {
  const out = await dockerOk(["image", "ls", "-a", "-q", "--no-trunc"]);
  return new Set(out.split(/\s+/).filter((id) => id !== ""));
}

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(1_500);
  }
}

async function collect(read: LogRead): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  for await (const line of read) lines.push(line);
  return lines;
}

async function nodeStatuses(): Promise<string[]> {
  const out = await dockerOk(["exec", MGR, "docker", "node", "ls", "--format", "{{.Status}}"]);
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/** Sends Docker Engine API requests (with Portainer's prefix stripped) to `127.0.0.1:<port>`. */
function dockerEngineRequest(port: number): PinnedRequest {
  return (init) =>
    new Promise((resolve, reject) => {
      const dockerPath = init.path.replace(/^\/api\/endpoints\/\d+\/docker/, "");
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: dockerPath,
          method: init.method,
          headers: init.headers,
          timeout: init.timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const buf = Buffer.concat(chunks);
            const status = res.statusCode ?? 500;
            resolve(
              init.raw === true
                ? {
                    status,
                    body: status >= 200 && status < 300 ? "" : buf.toString("utf8"),
                    bytes: new Uint8Array(buf),
                  }
                : { status, body: buf.toString("utf8") },
            );
          });
        },
      );
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error("Docker Engine API request timed out")));
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
}

describe.skipIf(SKIP !== undefined)("two-node Docker Swarm logs with a stopped node (#619)", () => {
  let beforeImages = new Set<string>();
  let mgrPort = 0;
  let clusterId = "";
  let nodeId = "";
  let tempHome: string | undefined;
  const secret = fakeSecret("github-pat", "swarm-dind-logs");

  beforeAll(async () => {
    beforeImages = await imageIds();
    await dockerOk(["network", "create", NET]);
    await dockerOk([
      "run",
      "-d",
      "--privileged",
      "--name",
      MGR,
      "--hostname",
      "swarm-mgr",
      "--network",
      NET,
      "-p",
      "127.0.0.1::2375",
      "-e",
      "DOCKER_TLS_CERTDIR=",
      DIND_IMAGE,
    ]);
    await dockerOk([
      "run",
      "-d",
      "--privileged",
      "--name",
      WRK,
      "--hostname",
      "swarm-wrk",
      "--network",
      NET,
      "-e",
      "DOCKER_TLS_CERTDIR=",
      DIND_IMAGE,
    ]);

    for (const name of [MGR, WRK]) {
      await until(`${name} dockerd`, 2 * MINUTES, async () => {
        const res = await execDocker(["exec", name, "docker", "info", "--format", "{{.ID}}"]);
        return res.exitCode === 0 && res.stdout.trim() !== "" ? true : undefined;
      });
    }

    const portLine = (await dockerOk(["port", MGR, "2375/tcp"])).trim();
    mgrPort = Number(portLine.split(":").at(-1));
    const mgrIp = (
      await dockerOk([
        "inspect",
        "-f",
        `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`,
        MGR,
      ])
    ).trim();

    await dockerOk(["exec", MGR, "docker", "swarm", "init", "--advertise-addr", mgrIp]);
    const joinToken = (
      await dockerOk(["exec", MGR, "docker", "swarm", "join-token", "-q", "worker"])
    ).trim();
    await dockerOk(["exec", WRK, "docker", "swarm", "join", "--token", joinToken, `${mgrIp}:2377`]);

    await until("two ready Swarm nodes", 2 * MINUTES, async () => {
      const statuses = await nodeStatuses();
      return statuses.filter((status) => status === "Ready").length === 2 ? true : undefined;
    });

    const swarmJson = JSON.parse(
      (await dockerOk(["exec", MGR, "docker", "info", "--format", "{{json .Swarm}}"])).trim(),
    ) as { NodeID: string; Cluster: { ID: string } };
    nodeId = swarmJson.NodeID;
    clusterId = swarmJson.Cluster.ID;

    const stackYaml = [
      'version: "3.8"',
      "services:",
      "  worker:",
      `    image: ${TASK_IMAGE}`,
      `    command: ["sh", "-c", "echo ready-from-node-token-${secret}; sleep 300"]`,
      "    deploy:",
      "      mode: global",
    ].join("\n");
    const deploy = ["exec", "-i", MGR, "docker", "stack", "deploy", "-c", "-", "opscrew-shop"];
    await dockerOk(deploy, { input: stackYaml });

    await until("worker logs from both nodes", 3 * MINUTES, async () => {
      const res = await execDocker([
        "exec",
        MGR,
        "docker",
        "service",
        "logs",
        "--raw",
        "--timestamps",
        "opscrew-shop_worker",
      ]);
      if (res.exitCode !== 0) return undefined;
      const ready = res.stdout.split(/\r?\n/).filter((line) => line.includes("ready-from-node-"));
      return ready.length >= 2 ? true : undefined;
    });
  }, 5 * MINUTES);

  afterAll(async () => {
    await execDocker(["rm", "-f", MGR, WRK]);
    await execDocker(["network", "rm", NET]);
    if (tempHome !== undefined) await rm(tempHome, { recursive: true, force: true });
    const afterImages = await imageIds().catch(() => new Set<string>());
    const added = [...afterImages].filter((id) => !beforeImages.has(id));
    if (added.length > 0) await execDocker(["image", "rm", "-f", ...added]);
  }, 2 * MINUTES);

  function managerRemote(): RemoteExec {
    return {
      host: OWN_IPV4,
      run: (command, options) =>
        execDocker(["exec", "-i", MGR, "sh", "-c", command], {
          ...(options?.input === undefined ? {} : { input: options.input }),
          ...(options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
            ? { timeoutMs: options.timeoutMs }
            : {}),
        }),
    };
  }

  function makeOwnPlan() {
    const base = ownPlan({ deployed: true });
    return DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      processes: {
        workers: [{ name: "worker", command: "node worker.js", source: "procfile", count: 2 }],
      },
      deploy: { ...base.deploy, snapshots: false },
    });
  }

  function makePortainerPlan() {
    const base = portainerPlan({ deployed: true });
    return DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, swarm: true },
      processes: {
        workers: [{ name: "worker", command: "node worker.js", source: "procfile", count: 2 }],
      },
      deploy: { ...base.deploy, snapshots: false },
    });
  }

  it(
    "reads both nodes' lines while healthy, then keeps the manager's lines with a partial warning when the worker stops",
    async () => {
      const ownDeps = await createTestPhaseDeps({ runner: ownRunner(), interactive: false });
      await recordOwnServer(ownDeps.paths, {
        host: OWN_IPV4,
        port: 22,
        user: "root",
        agent: true,
        reachable: true,
      });
      await recordOwnSwarmPin(ownDeps.paths, { clusterId, dataNodeId: nodeId });

      tempHome = await mkdtemp(join(tmpdir(), "opscrew-swarm-dind-"));
      const portainerDeps = await createTestPhaseDeps({
        env: { OPSCREW_HOME: join(tempHome, "home") },
      });
      portainerDeps.env.PORTAINER_API_KEY = fakeSecret("generic-password", "dind-portainer");
      await recordPortainerConnection(portainerDeps.paths, {
        url: PORTAINER_URL,
        certFingerprint: fakeCertificate().fingerprint,
        environmentId: 3,
        environmentName: "dind-swarm",
        arch: "amd64",
      });
      await recordSwarmDataNode(portainerDeps.paths, nodeId);

      const clientFactory = (
        endpoint: Parameters<typeof portainerClient>[0],
        token: string,
        deps: Parameters<typeof portainerClient>[2],
      ) => portainerClient(endpoint, token, { ...deps, request: dockerEngineRequest(mgrPort) });

      // 1. Both nodes up: SSH and Portainer both return 2 lines (one per node) with secret masked.
      const sshHealthy = await readLogs(ownDeps, makeOwnPlan(), {
        service: "worker",
        hostKey: ED25519_FINGERPRINT,
        services: { own: { remote: () => managerRemote() } },
      });
      const sshHealthyLines = await collect(sshHealthy);
      expect(sshHealthyLines.length).toBeGreaterThanOrEqual(2);
      expect(sshHealthy.first).not.toContain("Some lines are missing");
      expect(JSON.stringify(sshHealthyLines)).not.toContain(secret);

      const apiHealthy = await readLogs(portainerDeps, makePortainerPlan(), {
        service: "worker",
        services: { portainer: { client: clientFactory } },
      });
      const apiHealthyLines = await collect(apiHealthy);
      expect(apiHealthyLines.length).toBeGreaterThanOrEqual(2);
      expect(apiHealthy.first).not.toContain("Some lines are missing");
      expect(JSON.stringify(apiHealthyLines)).not.toContain(secret);

      // 2. Stop the worker node and wait until Swarm marks it Down.
      await dockerOk(["stop", WRK]);
      await until("worker node marked Down", 2 * MINUTES, async () => {
        const statuses = await nodeStatuses();
        return statuses.includes("Down") ? true : undefined;
      });

      // 3. Both SSH and Portainer still return the surviving manager's line + partial warning.
      const sshPartial = await readLogs(ownDeps, makeOwnPlan(), {
        service: "worker",
        hostKey: ED25519_FINGERPRINT,
        services: { own: { remote: () => managerRemote() } },
      });
      const sshPartialLines = await collect(sshPartial);
      expect(sshPartialLines.length).toBeGreaterThanOrEqual(1);
      expect(sshPartialLines.some((l) => l.text.includes("ready-from-node-"))).toBe(true);
      expect(sshPartial.first).toContain("Some lines are missing:");
      expect(sshPartial.first).toContain("is not available");
      expect(JSON.stringify([sshPartial.first, sshPartialLines])).not.toContain(secret);

      const apiPartial = await readLogs(portainerDeps, makePortainerPlan(), {
        service: "worker",
        services: { portainer: { client: clientFactory } },
      });
      const apiPartialLines = await collect(apiPartial);
      expect(apiPartialLines.length).toBeGreaterThanOrEqual(1);
      expect(apiPartialLines.some((l) => l.text.includes("ready-from-node-"))).toBe(true);
      expect(apiPartial.first).toContain("Some lines are missing:");
      expect(apiPartial.first).toContain("is not available");
      expect(JSON.stringify([apiPartial.first, apiPartialLines])).not.toContain(secret);
    },
    4 * MINUTES,
  );
});
