import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type DockerInfo,
  type PortainerClient,
  type ServiceLogResult,
  type SwarmServiceSummary,
  sinceAfter,
} from "@opscrew/connector-portainer";
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { PREVIEW_GATE_RUNNER_SERVICE } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ownSwarmPinFile, recordOwnSwarmPin } from "../own/swarm";
import { recordSwarmDataNode, swarmPinFile } from "../portainer/swarm";
import { recordOwnServer, recordPortainerConnection } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  fakeCertificate,
  gatePreviewTestPlan,
  OWN_IPV4,
  ownPlan,
  ownRunner,
  PORTAINER_HOST,
  PORTAINER_URL,
  portainerPlan,
} from "../testing";
import type { FakeLogLine } from "../testing/logs";
import type { LogLine, LogRead } from "./lines";
import { readLogs } from "./read";

const CLUSTER_ID = "jpofkc0i9uo9wtx1zesuk649w";
const NODE_ID = "x7g2m9k4p1q8r5t3v6w0y2z4a";
const OTHER_NODE_ID = "z9y8x7w6v5u4t3s2r1q0p9o8n";
const NOW_SECONDS = Date.parse("2026-10-11T12:00:00.000Z") / 1000;

/** A line logged at 11:mm:ss (UTC) on the test clock's day, with nanoseconds. */
function at(
  minute: number,
  text: string,
  stream: "stdout" | "stderr" = "stdout",
  second = 0,
): FakeLogLine {
  const mm = String(minute).padStart(2, "0");
  const ss = String(second).padStart(2, "0");
  return { time: `2026-10-11T11:${mm}:${ss}.000000123Z`, stream, text };
}

/** Nanoseconds since epoch for a Docker timestamp or `since` (`<s>` or `<s>.<ns>`). */
function nanos(value: string): bigint {
  const since = /^(\d+)(?:\.(\d{9}))?$/.exec(value);
  if (since !== null) return BigInt(since[1] as string) * 1_000_000_000n + BigInt(since[2] ?? 0);
  const time = /^(.+?)(?:\.(\d{1,9}))?Z$/.exec(value);
  if (time === null) throw new Error(`not a Docker timestamp: ${value}`);
  const seconds = BigInt(Date.parse(`${time[1]}Z`) / 1000);
  return seconds * 1_000_000_000n + BigInt((time[2] ?? "").padEnd(9, "0"));
}

async function collect(read: LogRead): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  for await (const line of read) lines.push(line);
  return lines;
}

interface FakeSwarmSvc {
  id: string;
  name: string;
  stack: string;
  replicas?: string;
  lines: FakeLogLine[];
}

/**
 * Fake Docker Swarm manager over SSH: answers `swarm-inspect` and `docker service logs` (including
 * `--follow` inside the SSH disconnect wrapper), records every command, and tracks open followers.
 */
class FakeSwarmSsh {
  readonly commands: string[] = [];
  unreachable = false;
  logsFailure: CommandResult | undefined;
  swarm: {
    LocalNodeState: string;
    ControlAvailable: boolean;
    Cluster?: { ID: string };
    NodeID?: string;
    Nodes?: number;
    Managers?: number;
  };
  readonly #followers = new Map<string, ((stream: "stdout" | "stderr", line: string) => void)[]>();

  constructor(
    readonly services: FakeSwarmSvc[],
    swarmOverrides: Partial<FakeSwarmSsh["swarm"]> = {},
  ) {
    this.swarm = {
      LocalNodeState: "active",
      ControlAvailable: true,
      Cluster: { ID: CLUSTER_ID },
      NodeID: NODE_ID,
      Nodes: 3,
      Managers: 1,
      ...swarmOverrides,
    };
  }

  get following(): number {
    return [...this.#followers.values()].reduce((sum, list) => sum + list.length, 0);
  }

  log(serviceName: string, line: FakeLogLine): void {
    const svc = this.services.find((s) => s.name === serviceName);
    if (svc === undefined) throw new Error(`no Swarm service ${serviceName}`);
    svc.lines.push(line);
    for (const send of this.#followers.get(serviceName) ?? []) {
      send(line.stream, `${line.time} ${line.text}`);
    }
  }

  /**
   * Returns lines of `serviceName` after `since`. In Docker Swarm, `docker service logs --tail N`
   * applies `N` per task across all nodes (so multi-task services return up to `N` lines per task,
   * interleaved out of time order, and `readLogs` sorts and trims to the newest `tail` lines).
   */
  linesOf(serviceName: string, _tail: number, since?: string): FakeLogLine[] {
    const svc = this.services.find((s) => s.name === serviceName);
    if (svc === undefined) return [];
    const after = since === undefined ? undefined : nanos(since);
    return svc.lines.filter((l) => after === undefined || nanos(l.time) >= after);
  }

  remote(host = OWN_IPV4): RemoteExec {
    return {
      host,
      run: async (command: string, options: RemoteRunOptions = {}) => {
        this.commands.push(command);
        if (this.unreachable) {
          return {
            exitCode: 255,
            stdout: "",
            stderr: "ssh: connect to host: Connection timed out",
          };
        }
        if (command === "true") return { exitCode: 0, stdout: "", stderr: "" };
        if (command.includes("opscrew-host: swarm-inspect")) {
          const stackCounts = new Map<string, number>();
          for (const svc of this.services) {
            stackCounts.set(svc.stack, (stackCounts.get(svc.stack) ?? 0) + 1);
          }
          const stacks = [...stackCounts].map(([Name, count]) => ({
            Name,
            Services: String(count),
          }));
          const rows = this.services.map((svc) => ({
            ID: svc.id,
            Name: svc.name,
            Replicas: svc.replicas ?? "1/1",
            Ports: "",
          }));
          const stdout = [
            "---OPSCREW_SWARM_INFO---",
            JSON.stringify(this.swarm),
            "---OPSCREW_SWARM_STACKS---",
            ...stacks.map((s) => JSON.stringify(s)),
            "---OPSCREW_SWARM_SERVICES---",
            ...rows.map((s) => JSON.stringify(s)),
          ].join("\n");
          return { exitCode: 0, stdout, stderr: "" };
        }
        const stripped = command.replace(/ & p=\$!; while kill -0 .*$/, "");
        const words = stripped.split(" ");
        if (words[0] !== "docker" || words[1] !== "service" || words[2] !== "logs") {
          throw new Error(`unexpected Swarm SSH command: ${command}`);
        }
        const value = (flag: string) => {
          const idx = words.indexOf(flag);
          return idx === -1 ? undefined : words[idx + 1];
        };
        const name = words.at(-1) as string;
        const lines = this.linesOf(name, Number(value("--tail")), value("--since"));
        if (!words.includes("--follow")) {
          if (this.logsFailure !== undefined) return this.logsFailure;
          const of = (stream: "stdout" | "stderr") =>
            lines
              .filter((l) => l.stream === stream)
              .map((l) => `${l.time} ${l.text}\n`)
              .join("");
          return { exitCode: 0, stdout: of("stdout"), stderr: of("stderr") };
        }
        const { onLine, signal } = options;
        if (onLine === undefined || signal === undefined) throw new Error("follow without signal");
        for (const l of lines) onLine(l.stream, `${l.time} ${l.text}`);
        const followers = this.#followers.get(name) ?? [];
        followers.push(onLine);
        this.#followers.set(name, followers);
        return new Promise((_resolve, reject) => {
          const stop = () => {
            followers.splice(followers.indexOf(onLine), 1);
            reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
          };
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        });
      },
    };
  }
}

/** An own-Swarm plan with worker, cron, separate-login Postgres (giving `db-init`), and releaseCommand. */
function ownSwarmPlan(
  overrides: { appName?: string; releaseCommand?: string; separateLogins?: boolean } = {},
): DeployPlan {
  const base = ownPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(overrides.appName === undefined ? {} : { name: overrides.appName }),
      ...(overrides.releaseCommand === undefined
        ? {}
        : { releaseCommand: overrides.releaseCommand }),
    },
    target: { ...base.target, swarm: true },
    processes: {
      workers: [{ name: "worker", command: "node worker.js", source: "procfile", count: 2 }],
      cron: [
        { name: "cleanup", schedule: "0 3 * * *", command: "node cleanup.js" },
        { name: "report", schedule: "0 4 * * *", command: "node report.js" },
      ],
    },
    services: base.services.map((svc) =>
      svc.kind === "postgres" && overrides.separateLogins === true
        ? { ...svc, options: { ...svc.options, logins: "separate" as const } }
        : svc,
    ),
    deploy: { ...base.deploy, snapshots: false },
  });
}

/** A Portainer-Swarm plan with worker, cron, separate-login Postgres, and releaseCommand. */
function portainerSwarmPlan(
  overrides: {
    appName?: string;
    web?: { mode: "tunnel" } | { mode: "caddy" } | { mode: "proxy"; port: number };
    releaseCommand?: string;
    separateLogins?: boolean;
  } = {},
): DeployPlan {
  const base = portainerPlan({ deployed: true, web: overrides.web ?? { mode: "tunnel" } });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      ...(overrides.appName === undefined ? {} : { name: overrides.appName }),
      ...(overrides.releaseCommand === undefined
        ? {}
        : { releaseCommand: overrides.releaseCommand }),
    },
    target: { ...base.target, swarm: true },
    processes: {
      workers: [{ name: "worker", command: "node worker.js", source: "procfile", count: 2 }],
      cron: [{ name: "cleanup", schedule: "0 3 * * *", command: "node cleanup.js" }],
    },
    services: base.services.map((svc) =>
      svc.kind === "postgres" && overrides.separateLogins === true
        ? { ...svc, options: { ...svc.options, logins: "separate" as const } }
        : svc,
    ),
    deploy: { ...base.deploy, snapshots: false },
  });
}

async function setupOwnSwarm(
  fake: FakeSwarmSsh,
  options: { pin?: { clusterId: string; dataNodeId: string } | null } = {},
) {
  const deps = await createTestPhaseDeps({ runner: ownRunner(), interactive: false });
  await recordOwnServer(deps.paths, {
    host: OWN_IPV4,
    port: 22,
    user: "root",
    agent: true,
    reachable: true,
  });
  if (options.pin !== null) {
    await recordOwnSwarmPin(
      deps.paths,
      options.pin ?? { clusterId: CLUSTER_ID, dataNodeId: NODE_ID },
    );
  }
  const services = { own: { remote: () => fake.remote(OWN_IPV4) } };
  return { deps, services };
}

interface PortainerServiceLogsCall {
  environmentId: number;
  serviceId: string;
  tail: number;
  since?: number | string;
}

async function setupPortainerSwarm(
  swarmServices: FakeSwarmSvc[],
  options: {
    info?: Partial<DockerInfo>;
    visible?: boolean;
    pin?: string | null;
    warning?: () => string | undefined;
  } = {},
) {
  const deps = await createTestPhaseDeps({
    env: { OPSCREW_HOME: join(await mkdtemp(join(tmpdir(), "opscrew-swarm-logs-")), "home") },
  });
  deps.env.PORTAINER_API_KEY = fakeSecret("generic-password", "portainer-swarm-logs");
  await recordPortainerConnection(deps.paths, {
    url: PORTAINER_URL,
    certFingerprint: fakeCertificate().fingerprint,
    environmentId: 3,
    environmentName: "swarm-prod",
    arch: "amd64",
  });
  if (options.pin !== null) {
    await recordSwarmDataNode(deps.paths, options.pin ?? NODE_ID);
  }
  const calls: PortainerServiceLogsCall[] = [];
  const client = {
    async dockerInfo(): Promise<DockerInfo> {
      return {
        architecture: "x86_64",
        serverVersion: "29.0.0",
        swarmActive: true,
        swarmId: CLUSTER_ID,
        swarmControlAvailable: true,
        swarmNodeId: NODE_ID,
        swarmNodes: 3,
        swarmManagers: 1,
        ...options.info,
      };
    },
    async listSwarmServices(): Promise<SwarmServiceSummary[]> {
      if (options.visible === false) return [];
      return swarmServices.map((svc) => ({
        id: svc.id,
        name: svc.name,
        stack: svc.stack,
        publishedPorts: [],
        configs: [],
      }));
    },
    async serviceLogs(
      environmentId: number,
      serviceId: string,
      query: { tail: number; since?: number | string },
    ): Promise<ServiceLogResult> {
      calls.push({ environmentId, serviceId, ...query });
      const svc = swarmServices.find((s) => s.id === serviceId);
      if (svc === undefined) throw new Error(`no Swarm service ${serviceId}`);
      const after = query.since === undefined ? undefined : nanos(String(query.since));
      const lines = svc.lines
        .filter((l) => after === undefined || nanos(l.time) >= after)
        .slice(-query.tail)
        .map((l) => ({ stream: l.stream, time: l.time, line: l.text }))
        .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
      const warning = options.warning?.();
      return { lines, ...(warning === undefined ? {} : { warning }) };
    },
  } as unknown as PortainerClient;
  return { deps, client: () => client, calls, swarmServices };
}

describe("readLogs on the user's own Docker Swarm over SSH (#619)", () => {
  it("reads web, worker (multi-node tasks), cron, backing services, edge, release and <service>-init", async () => {
    const fake = new FakeSwarmSsh([
      {
        id: "s-app",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        lines: [at(0, "listening on 3000"), at(1, "GET /api/health 200")],
      },
      {
        id: "s-worker",
        name: "opscrew-shop_worker",
        stack: "opscrew-shop",
        replicas: "2/2",
        // Tasks across nodes interleaved out of order; finished task included.
        lines: [at(3, "node2 job done"), at(1, "node1 job started"), at(2, "node2 finished task")],
      },
      {
        id: "s-cron",
        name: "opscrew-shop_cron",
        stack: "opscrew-shop",
        lines: [at(4, "cleanup ok")],
      },
      {
        id: "s-db",
        name: "opscrew-shop_db",
        stack: "opscrew-shop",
        lines: [at(0, "database system is ready", "stderr")],
      },
      {
        id: "s-caddy",
        name: "opscrew-shop_caddy",
        stack: "opscrew-shop",
        lines: [at(2, "GET / 200")],
      },
      {
        id: "s-release",
        name: "opscrew-shop_release",
        stack: "opscrew-shop",
        replicas: "1/1 (1/1 completed)",
        lines: [at(0, "running migration 0042"), at(1, "migration complete")],
      },
      {
        id: "s-db-init",
        name: "opscrew-shop_db-init",
        stack: "opscrew-shop",
        replicas: "1/1 (1/1 completed)",
        lines: [at(0, "created separate logins")],
      },
      {
        id: "s-other",
        name: "opscrew-blog_app",
        stack: "opscrew-blog",
        lines: [at(0, "another app's log")],
      },
    ]);
    const plan = ownSwarmPlan({ releaseCommand: "npm run migrate", separateLogins: true });
    const { deps, services } = await setupOwnSwarm(fake);

    const app = await readLogs(deps, plan, { services, hostKey: ED25519_FINGERPRINT });
    expect(app.first).toBe(
      "The oldest line here is from 2026-10-11 11:00 UTC. Swarm combines the service's tasks across all nodes, the finished ones Swarm still keeps included, and each keeps up to 30 MB of logs.",
    );
    expect((await collect(app)).map((l) => `${l.service} ${l.text}`)).toEqual([
      "app listening on 3000",
      "app GET /api/health 200",
    ]);
    expect(fake.commands.at(-1)).toBe(
      "docker service logs --raw --timestamps --tail 202 opscrew-shop_app",
    );

    const worker = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "worker",
      tail: 2,
    });
    expect((await collect(worker)).map((l) => l.text)).toEqual([
      "node2 finished task",
      "node2 job done",
    ]);

    const cronJob = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "cleanup",
    });
    expect(cronJob.first).toContain("The cron jobs run in one service (cron)");
    expect((await collect(cronJob)).map((l) => l.text)).toEqual(["cleanup ok"]);

    const db = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "db",
    });
    expect(await collect(db)).toEqual([
      expect.objectContaining({
        service: "db",
        stream: "stderr",
        text: "database system is ready",
      }),
    ]);

    const edge = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "edge",
    });
    expect(edge.first).toContain("The edge is the Caddy in the app's stack");
    expect((await collect(edge)).map((l) => l.text)).toEqual(["GET / 200"]);

    const rel = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "release",
    });
    expect((await collect(rel)).map((l) => l.text)).toEqual([
      "running migration 0042",
      "migration complete",
    ]);
    expect(fake.commands.at(-1)).toBe(
      "docker service logs --raw --timestamps --tail 202 opscrew-shop_release",
    );

    const init = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "db-init",
    });
    expect((await collect(init)).map((l) => l.text)).toEqual(["created separate logins"]);
    expect(fake.commands.at(-1)).toBe(
      "docker service logs --raw --timestamps --tail 202 opscrew-shop_db-init",
    );
    expect(JSON.stringify(deps.audit.entries)).not.toContain(OWN_IPV4);
  });

  it("scopes strictly to this environment's stack (opscrew-<app>-<env>)", async () => {
    const fake = new FakeSwarmSsh([
      {
        id: "s-prod",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        lines: [at(0, "prod line")],
      },
      {
        id: "s-stg",
        name: "opscrew-shop-staging_app",
        stack: "opscrew-shop-staging",
        lines: [at(0, "staging line")],
      },
    ]);
    const plan = ownSwarmPlan({ appName: "shop-staging" });
    const { deps, services } = await setupOwnSwarm(fake);

    const read = await readLogs(deps, plan, { services, hostKey: ED25519_FINGERPRINT });
    expect((await collect(read)).map((l) => l.text)).toEqual(["staging line"]);
    expect(fake.commands.at(-1)).toBe(
      "docker service logs --raw --timestamps --tail 202 opscrew-shop-staging_app",
    );
  });

  it("says plainly when a service (including release or db-init) isn't there now, listing only valid --service names", async () => {
    const fake = new FakeSwarmSsh([
      { id: "s-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [] },
      { id: "s-db", name: "opscrew-shop_db", stack: "opscrew-shop", lines: [] },
      { id: "s-caddy", name: "opscrew-shop_caddy", stack: "opscrew-shop", lines: [] },
      // Internal helpers and a removed worker must not be suggested as --service names.
      { id: "s-old", name: "opscrew-shop_oldworker", stack: "opscrew-shop", lines: [] },
      { id: "s-stamp", name: "opscrew-shop_stamp", stack: "opscrew-shop", lines: [] },
      { id: "s-status", name: "opscrew-shop_swarm-status", stack: "opscrew-shop", lines: [] },
      // Another stack's services must never appear.
      { id: "s-other", name: "opscrew-blog_release", stack: "opscrew-blog", lines: [] },
    ]);
    const plan = ownSwarmPlan({ releaseCommand: "npm run migrate", separateLogins: true });
    const { deps, services } = await setupOwnSwarm(fake);

    const relErr = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "release",
    }).catch((e: unknown) => e);
    expect(relErr).toBeInstanceOf(OpsCrewError);
    expect((relErr as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((relErr as OpsCrewError).message).toBe(
      "There is no Swarm service for the release command (release) on your server right now, so it has no lines. The services of opscrew-shop there now are app, db and edge.",
    );
    expect((relErr as OpsCrewError).hint).toContain(
      "It is added by the next deploy of a plan that needs it.",
    );
    expect((relErr as OpsCrewError).message).not.toContain("oldworker");

    const initErr = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "db-init",
    }).catch((e: unknown) => e);
    expect((initErr as OpsCrewError).message).toContain(
      "There is no Swarm service for PostgreSQL setup (db-init) on your server right now",
    );
    expect((initErr as OpsCrewError).message).toContain("app, db and edge");
  });

  it("refuses unknown service names before connecting", async () => {
    const fake = new FakeSwarmSsh([]);
    const plan = ownSwarmPlan({ releaseCommand: "npm run migrate", separateLogins: true });
    const { deps, services } = await setupOwnSwarm(fake);

    const error = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "payments",
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect((error as OpsCrewError).message).toBe(
      'The app has no part named "payments". --service takes app, worker, cron, db, cleanup, report, release, db-init and edge.',
    );
    expect(fake.commands).toEqual([]);
  });

  it("supports --since and --follow inside the SSH disconnect wrapper, and stops cleanly on abort", async () => {
    const fake = new FakeSwarmSsh([
      {
        id: "s-app",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        lines: [at(0, "old"), at(50, "recent")],
      },
    ]);
    const plan = ownSwarmPlan();
    const { deps, services } = await setupOwnSwarm(fake);

    const sinceRead = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      since: "15m",
    });
    expect((await collect(sinceRead)).map((l) => l.text)).toEqual(["recent"]);
    expect(fake.commands.at(-1)).toBe(
      `docker service logs --raw --timestamps --tail 202 --since ${NOW_SECONDS - 900} opscrew-shop_app`,
    );

    const controller = new AbortController();
    const followRead = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      follow: true,
      signal: controller.signal,
    });
    const seen: string[] = [];
    for await (const line of followRead) {
      seen.push(line.text);
      if (seen.length === 2) {
        setTimeout(() => fake.log("opscrew-shop_app", at(55, "GET /live 200")), 10);
      }
      if (seen.length === 3) controller.abort();
    }
    expect(seen).toEqual(["old", "recent", "GET /live 200"]);
    expect(fake.commands.at(-1)).toBe(
      `docker service logs --raw --timestamps --tail 10000 --since ${sinceAfter(at(50, "").time)} --follow opscrew-shop_app & p=$!; while kill -0 $PPID 2>/dev/null && kill -0 $p 2>/dev/null; do sleep 1; done; kill $p 2>/dev/null; wait $p`,
    );
    expect(fake.following).toBe(0);
    expect(deps.audit.entries.at(-1)).toMatchObject({ detail: "app, following" });
  });

  it("masks secrets, token-shaped values, multi-line PEM keys, and Docker error stderr", async () => {
    const session = "swarm-session-secret-not-token-shaped-0001";
    const token = fakeSecret("github-token", "swarm-ssh");
    const pem = fakeSecret("private-key-pem", "swarm-ssh").split("\n");
    const fake = new FakeSwarmSsh([
      {
        id: "s-app",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        lines: [
          at(0, `session=${session}`),
          at(1, `token=${token}`, "stderr"),
          ...pem.map((line, i) => at(2 + i, line)),
        ],
      },
    ]);
    const { deps, services } = await setupOwnSwarm(fake);
    const file = generatedValuesFile(deps);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({ env: { SESSION_SECRET: session } })}\n`);

    const lines = await collect(
      await readLogs(deps, ownSwarmPlan(), { services, hostKey: ED25519_FINGERPRINT }),
    );
    const all = JSON.stringify(lines);
    expect(all).not.toContain(session);
    expect(all).not.toContain(token);
    for (const inner of pem.slice(1, -1)) expect(all).not.toContain(inner);

    fake.logsFailure = {
      exitCode: 1,
      stdout: "",
      stderr: `${at(0, "").time} leaked ${token}\nError response from daemon: task unavailable\n`,
    };
    const err = await readLogs(deps, ownSwarmPlan(), {
      services,
      hostKey: ED25519_FINGERPRINT,
    }).catch((e: unknown) => e);
    expect((err as OpsCrewError).message).toBe(
      "Docker on your server could not read the app's logs (exit code 1): Error response from daemon: task unavailable.",
    );
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it("keeps valid lines and notes the missing node when one node is unavailable over SSH, ignoring timestamped app stderr lines", async () => {
    const token = fakeSecret("github-token", "swarm-ssh-partial");
    const fake = new FakeSwarmSsh([
      {
        id: "s-worker",
        name: "opscrew-shop_worker",
        stack: "opscrew-shop",
        lines: [at(0, "node-a one"), at(1, "node-a two")],
      },
    ]);
    const warning =
      "warning: incomplete log stream. some logs could not be retrieved for the following reasons: node n2 is not available";
    const appStderr = `${at(1, "").time} warning: incomplete log stream. some logs could not be retrieved for the following reasons: app fake ${token}\n`;
    const plan = ownSwarmPlan();
    const { deps, services } = await setupOwnSwarm(fake);

    // Real warning with exit 1: keeps valid lines and includes Docker's reason.
    fake.logsFailure = {
      exitCode: 1,
      stdout: `${at(0, "").time} node-a one\n${at(1, "").time} node-a two\n`,
      stderr: `${warning}\n`,
    };
    const partial = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "worker",
    });
    expect(partial.first).toContain("Some lines are missing: node n2 is not available.");
    expect((await collect(partial)).map((l) => l.text)).toEqual(["node-a one", "node-a two"]);

    // Timestamped app line with the phrase + dropped SSH (exit 255): fails as unreachable.
    fake.logsFailure = {
      exitCode: 255,
      stdout: `${at(0, "").time} node-a one\n`,
      stderr: `${appStderr}ssh: connect to host: Connection reset by peer\n`,
    };
    await expect(
      readLogs(deps, plan, { services, hostKey: ED25519_FINGERPRINT, service: "worker" }),
    ).rejects.toThrow(/did not answer over SSH/);

    // Timestamped app line with the phrase + another Docker error (exit 1): fails with that error.
    fake.logsFailure = {
      exitCode: 1,
      stdout: `${at(0, "").time} node-a one\n`,
      stderr: `${appStderr}Error response from daemon: task unavailable\n`,
    };
    await expect(
      readLogs(deps, plan, { services, hostKey: ED25519_FINGERPRINT, service: "worker" }),
    ).rejects.toThrow(/Error response from daemon: task unavailable/);

    // Real warning with timedOut: true fails rather than returning partial success.
    fake.logsFailure = {
      exitCode: 1,
      timedOut: true,
      stdout: `${at(0, "").time} node-a one\n`,
      stderr: `${warning}\n`,
    };
    await expect(
      readLogs(deps, plan, { services, hostKey: ED25519_FINGERPRINT, service: "worker" }),
    ).rejects.toThrow(/did not answer over SSH/);

    // Timestamped app line with the phrase + exit 0: gives no warning.
    fake.logsFailure = {
      exitCode: 0,
      stdout: `${at(0, "").time} node-a one\n`,
      stderr: appStderr,
    };
    const okRead = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "worker",
    });
    expect(okRead.first).not.toContain("Some lines are missing");
    expect((await collect(okRead)).map((l) => l.text)).toHaveLength(2);

    // Real Docker warning after a timestamped app line with the phrase: gives only Docker's reason
    // (masked via redactOutput, including private-key lines as well as tokens).
    const key = Buffer.from("0123456789abcdefABCDEF0123456789").toString("base64");
    fake.logsFailure = {
      exitCode: 1,
      stdout: `${at(0, "").time} node-a one\n`,
      stderr: `${appStderr}warning: incomplete log stream. some logs could not be retrieved for the following reasons: node ${token} private_key=${key} is not available\n`,
    };
    const afterApp = await readLogs(deps, plan, {
      services,
      hostKey: ED25519_FINGERPRINT,
      service: "worker",
    });
    expect(afterApp.first).toContain("Some lines are missing: node [REDACTED");
    expect(afterApp.first).toContain("[REDACTED:private-key-line]");
    expect(afterApp.first).not.toContain("app fake");
    expect(afterApp.first).not.toContain(token);
    expect(afterApp.first).not.toContain(key);
  });

  it("enforces Swarm manager state and recorded cluster/node pin with read-only guidance", async () => {
    const baseSvc: FakeSwarmSvc[] = [
      { id: "s-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [at(0, "ok")] },
    ];
    const plan = ownSwarmPlan();

    // Inactive Swarm
    const inactive = new FakeSwarmSsh(baseSvc, {
      LocalNodeState: "inactive",
      ControlAvailable: false,
    });
    const s1 = await setupOwnSwarm(inactive);
    await expect(
      readLogs(s1.deps, plan, { services: s1.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toThrow(/Docker Swarm is not active/);

    // Worker node
    const worker = new FakeSwarmSsh(baseSvc, { ControlAvailable: false });
    const s2 = await setupOwnSwarm(worker);
    const workerErr = (await readLogs(s2.deps, plan, {
      services: s2.services,
      hostKey: ED25519_FINGERPRINT,
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(workerErr.message).toContain("worker node, which cannot read Swarm service logs");
    expect(workerErr.hint).toBe(
      "Connect OpsCrew to a Swarm manager node, then run `opscrew logs` again.",
    );

    // Mismatched cluster ID
    const otherCluster = new FakeSwarmSsh(baseSvc, {
      Cluster: { ID: "othercluster0000000000000" },
    });
    const s3 = await setupOwnSwarm(otherCluster);
    const clusterErr = (await readLogs(s3.deps, plan, {
      services: s3.services,
      hostKey: ED25519_FINGERPRINT,
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(clusterErr.message).toContain(`pinned to Docker Swarm cluster ${CLUSTER_ID}`);
    expect(clusterErr.message).toContain("OpsCrew did not read logs from another Swarm.");
    expect(clusterErr.hint).toBe(
      `Connect OpsCrew back to a manager of cluster ${CLUSTER_ID}, then run \`opscrew logs\` again.`,
    );
    expect(clusterErr.hint).not.toContain("copy your volumes");

    // Mismatched data node ID
    const otherNode = new FakeSwarmSsh(baseSvc, { NodeID: OTHER_NODE_ID });
    const s4 = await setupOwnSwarm(otherNode);
    const nodeErr = (await readLogs(s4.deps, plan, {
      services: s4.services,
      hostKey: ED25519_FINGERPRINT,
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(nodeErr.message).toContain(`pinned to Swarm node ${NODE_ID}`);
    expect(nodeErr.message).toContain(`reaches node ${OTHER_NODE_ID}`);
    expect(nodeErr.hint).toBe(
      `Connect OpsCrew back to manager node ${NODE_ID}, then run \`opscrew logs\` again.`,
    );
    expect(nodeErr.hint).not.toContain("delete");
    expect(nodeErr.hint).not.toContain("pins the data");

    // Damaged pin file
    const damaged = new FakeSwarmSsh(baseSvc);
    const s5 = await setupOwnSwarm(damaged, { pin: null });
    await writeFile(ownSwarmPinFile(s5.deps.paths), "{not-json");
    await expect(
      readLogs(s5.deps, plan, { services: s5.services, hostKey: ED25519_FINGERPRINT }),
    ).rejects.toThrow(/damaged/);

    // Multi-manager Swarm with matching pin succeeds
    const multi = new FakeSwarmSsh(baseSvc, { Managers: 3, Nodes: 5 });
    const s6 = await setupOwnSwarm(multi);
    const multiRead = await readLogs(s6.deps, plan, {
      services: s6.services,
      hostKey: ED25519_FINGERPRINT,
    });
    expect((await collect(multiRead)).map((l) => l.text)).toEqual(["ok"]);
  });

  it("explains --failed on own Swarm without connecting", async () => {
    const fake = new FakeSwarmSsh([]);
    const { deps, services } = await setupOwnSwarm(fake);
    const read = await readLogs(deps, ownSwarmPlan(), {
      services,
      hostKey: ED25519_FINGERPRINT,
      failed: true,
    });
    expect(read.first).toContain("keeps no separate failed deploy's files");
    expect(read.first).toContain("the finished ones Swarm still keeps");
    expect(read.first).toContain("--service release");
    expect(await collect(read)).toEqual([]);
    expect(fake.commands).toEqual([]);
  });
});

describe("readLogs on a Docker Swarm in the user's Portainer (#619)", () => {
  it("reads web, worker, cron, db, edge (even in tunnel mode), release and <service>-init", async () => {
    const { deps, client, calls } = await setupPortainerSwarm([
      { id: "svc-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [at(0, "up")] },
      {
        id: "svc-worker",
        name: "opscrew-shop_worker",
        stack: "opscrew-shop",
        lines: [at(1, "worker task on node2")],
      },
      {
        id: "svc-cron",
        name: "opscrew-shop_cron",
        stack: "opscrew-shop",
        lines: [at(2, "cron done")],
      },
      {
        id: "svc-db",
        name: "opscrew-shop_db",
        stack: "opscrew-shop",
        lines: [at(0, "pg ready", "stderr")],
      },
      {
        id: "svc-caddy",
        name: "opscrew-shop_caddy",
        stack: "opscrew-shop",
        lines: [at(3, "GET / 200")],
      },
      {
        id: "svc-rel",
        name: "opscrew-shop_release",
        stack: "opscrew-shop",
        lines: [at(1, "migrated 3 tables")],
      },
      {
        id: "svc-init",
        name: "opscrew-shop_db-init",
        stack: "opscrew-shop",
        lines: [at(0, "separate logins configured")],
      },
      {
        id: "svc-other",
        name: "opscrew-blog_app",
        stack: "opscrew-blog",
        lines: [at(0, "other app")],
      },
    ]);
    const plan = portainerSwarmPlan({
      web: { mode: "tunnel" },
      releaseCommand: "npm run migrate",
      separateLogins: true,
    });
    const services = { portainer: { client } };

    const app = await readLogs(deps, plan, { services });
    expect(app.first).toContain("Swarm combines the service's tasks across all nodes");
    expect((await collect(app)).map((l) => l.text)).toEqual(["up"]);

    const edge = await readLogs(deps, plan, { services, service: "edge" });
    expect((await collect(edge)).map((l) => l.text)).toEqual(["GET / 200"]);

    const rel = await readLogs(deps, plan, { services, service: "release" });
    expect((await collect(rel)).map((l) => l.text)).toEqual(["migrated 3 tables"]);

    const init = await readLogs(deps, plan, { services, service: "db-init" });
    expect((await collect(init)).map((l) => l.text)).toEqual(["separate logins configured"]);

    expect(calls.map((c) => c.serviceId)).toEqual(["svc-app", "svc-caddy", "svc-rel", "svc-init"]);
    expect(deps.audit.entries).toContainEqual(
      expect.objectContaining({ kind: "remote-exec", target: "portainer" }),
    );
    expect(JSON.stringify(deps.audit.entries)).not.toContain(PORTAINER_HOST);
  });

  it("follows with an overlap window so a lagging node's earlier-timestamped line and equal lines aren't lost, reporting partial warnings once", async () => {
    const token = fakeSecret("github-token", "portainer-swarm-follow");
    const partialWarning = "Some lines are missing: node n2 is not available.";
    let poll = 0;
    const { deps, client, swarmServices } = await setupPortainerSwarm(
      [
        {
          id: "svc-app",
          name: "opscrew-shop_app",
          stack: "opscrew-shop",
          lines: [at(10, "node-a first", "stdout", 0)],
        },
      ],
      {
        // Polls 2 and 3 both report an unavailable node; it must be warned only once.
        warning: () => (poll >= 2 ? partialWarning : undefined),
      },
    );
    const warnings: string[] = [];
    deps.reporter.warn = (text: string) => {
      warnings.push(text);
    };
    const controller = new AbortController();
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      poll = sleeps.length;
      if (poll === 2) {
        // Node B's line arrives 2s earlier than Node A's newest (11:10:00), plus a second equal
        // line at 11:10:00 and a new line with a secret at 11:10:03.
        swarmServices[0]?.lines.push(
          at(9, "node-b earlier", "stdout", 58),
          at(10, "node-a first", "stdout", 0),
          at(10, `calling with ${token}`, "stdout", 3),
        );
      }
      if (poll === 4) controller.abort();
    };

    const read = await readLogs(deps, portainerSwarmPlan(), {
      services: { portainer: { client }, sleep },
      follow: true,
      signal: controller.signal,
    });
    const lines = await collect(read);
    expect(lines.map((l) => l.text)).toEqual([
      "node-a first",
      "node-b earlier",
      "node-a first",
      expect.stringMatching(/^calling with \[REDACTED[^\]]*\]$/),
    ]);
    expect(JSON.stringify(lines)).not.toContain(token);
    expect(sleeps).toEqual([2_000, 2_000, 2_000, 2_000]);
    expect(warnings).toEqual(["Some lines are missing: node n2 is not available."]);
  });

  it("never polls before --since during a Portainer Swarm follow", async () => {
    const { deps, client, calls, swarmServices } = await setupPortainerSwarm([
      {
        id: "svc-app",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        // Clock is 12:00:00, so --since 15m starts at 11:45:00. 11:44:58 is just outside the range,
        // while 11:45:02 is inside and within the 5-second overlap window of 11:45:00.
        lines: [at(44, "just outside since", "stdout", 58), at(45, "inside initial", "stdout", 2)],
      },
    ]);
    const controller = new AbortController();
    let poll = 0;
    const sleep = async () => {
      poll += 1;
      if (poll === 1) swarmServices[0]?.lines.push(at(45, "inside poll", "stdout", 4));
      if (poll === 2) controller.abort();
    };

    const read = await readLogs(deps, portainerSwarmPlan(), {
      services: { portainer: { client }, sleep },
      since: "15m",
      follow: true,
      signal: controller.signal,
    });
    const lines = await collect(read);
    expect(lines.map((l) => l.text)).toEqual(["inside initial", "inside poll"]);
    const floorNanos = BigInt(NOW_SECONDS - 900) * 1_000_000_000n;
    for (const call of calls) {
      expect(call.since).toBeDefined();
      expect(nanos(String(call.since))).toBeGreaterThanOrEqual(floorNanos);
    }
  });

  it("uses at least 1,000 tail for Portainer Swarm reads and polls so --tail 1 keeps bursts in --follow", async () => {
    const { deps, client, calls, swarmServices } = await setupPortainerSwarm([
      {
        id: "svc-app",
        name: "opscrew-shop_app",
        stack: "opscrew-shop",
        // Two lines within 5s: --tail 1 must show only the latest initially and never replay the older one.
        lines: [at(10, "older before tail", "stdout", 0), at(10, "initial latest", "stdout", 1)],
      },
    ]);
    const controller = new AbortController();
    let poll = 0;
    const sleep = async () => {
      poll += 1;
      if (poll === 1) {
        swarmServices[0]?.lines.push(
          at(10, "burst 1", "stdout", 2),
          at(10, "burst 2", "stdout", 3),
          at(10, "burst 3", "stdout", 4),
        );
      }
      if (poll === 2) controller.abort();
    };

    const read = await readLogs(deps, portainerSwarmPlan(), {
      services: { portainer: { client }, sleep },
      tail: 1,
      follow: true,
      signal: controller.signal,
    });
    const lines = await collect(read);
    expect(lines.map((l) => l.text)).toEqual(["initial latest", "burst 1", "burst 2", "burst 3"]);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((call) => call.tail === 1_002)).toBe(true);
  });

  it("includes a redacted partial-stream warning on the first line when Portainer reports an unavailable node", async () => {
    const { deps, client } = await setupPortainerSwarm(
      [
        {
          id: "svc-worker",
          name: "opscrew-shop_worker",
          stack: "opscrew-shop",
          lines: [at(0, "node-a line")],
        },
      ],
      { warning: () => "Some lines are missing: node n2 is not available." },
    );
    const read = await readLogs(deps, portainerSwarmPlan(), {
      services: { portainer: { client } },
      service: "worker",
    });
    expect(read.first).toContain("Some lines are missing: node n2 is not available.");
    expect((await collect(read)).map((l) => l.text)).toEqual(["node-a line"]);
  });

  it("says plainly when a service isn't in the stack now, or when no stack services are visible", async () => {
    const { deps, client } = await setupPortainerSwarm([
      { id: "svc-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [] },
      { id: "svc-db", name: "opscrew-shop_db", stack: "opscrew-shop", lines: [] },
      { id: "svc-caddy", name: "opscrew-shop_caddy", stack: "opscrew-shop", lines: [] },
      { id: "svc-stamp", name: "opscrew-shop_stamp", stack: "opscrew-shop", lines: [] },
    ]);
    const plan = portainerSwarmPlan({ releaseCommand: "npm run migrate", separateLogins: true });
    const err = await readLogs(deps, plan, {
      services: { portainer: { client } },
      service: "release",
    }).catch((e: unknown) => e);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message).toBe(
      "There is no Swarm service for the release command (release) in your Portainer right now, so it has no lines. The services of opscrew-shop there now are app, db and edge.",
    );

    const hidden = await setupPortainerSwarm(
      [{ id: "svc-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [] }],
      { visible: false },
    );
    await expect(
      readLogs(hidden.deps, plan, { services: { portainer: { client: hidden.client } } }),
    ).rejects.toThrow(/standard user's token sees only that user's own stacks/);
  });

  it("reads the services of a preview gate, whose environment runs no app (113, D7)", async () => {
    const stack = "opscrew-shop-preview-preview-gate";
    const { deps, client } = await setupPortainerSwarm([
      {
        id: "svc-gate",
        name: `${stack}_gate`,
        stack,
        lines: [at(10, "asked up 42")],
      },
      {
        id: "svc-runner",
        name: `${stack}_${PREVIEW_GATE_RUNNER_SERVICE}`,
        stack,
        lines: [at(11, "done up 42")],
      },
    ]);
    const plan = gatePreviewTestPlan();
    const read = (service?: string) =>
      readLogs(deps, plan, {
        services: { portainer: { client } },
        ...(service === undefined ? {} : { service }),
      });
    const gate = await read();
    expect(gate.first).toContain("`opscrew preview logs <n>` shows the lines of a preview.");
    expect((await collect(gate)).map((line) => line.text)).toEqual(["asked up 42"]);
    const runner = await collect(await read(PREVIEW_GATE_RUNNER_SERVICE));
    expect(runner.map((line) => line.text)).toEqual(["done up 42"]);
    const error = await read("app").catch((thrown: unknown) => thrown);
    expect((error as OpsCrewError).message).toContain("--service takes gate, ");
    expect((error as OpsCrewError).hint).toContain("opscrew preview logs <n>");
  });

  it("checks Swarm manager state and recorded node pin in Portainer", async () => {
    const svc = [{ id: "svc-app", name: "opscrew-shop_app", stack: "opscrew-shop", lines: [] }];
    const plan = portainerSwarmPlan();

    const inactive = await setupPortainerSwarm(svc, { info: { swarmActive: false } });
    await expect(
      readLogs(inactive.deps, plan, { services: { portainer: { client: inactive.client } } }),
    ).rejects.toThrow(/not an active Swarm now/);

    const worker = await setupPortainerSwarm(svc, { info: { swarmControlAvailable: false } });
    await expect(
      readLogs(worker.deps, plan, { services: { portainer: { client: worker.client } } }),
    ).rejects.toThrow(/worker node/);

    const moved = await setupPortainerSwarm(svc, { info: { swarmNodeId: OTHER_NODE_ID } });
    await expect(
      readLogs(moved.deps, plan, { services: { portainer: { client: moved.client } } }),
    ).rejects.toThrow(/Portainer now reaches the node/);

    const damaged = await setupPortainerSwarm(svc, { pin: null });
    await writeFile(swarmPinFile(damaged.deps.paths), "{bad");
    await expect(
      readLogs(damaged.deps, plan, { services: { portainer: { client: damaged.client } } }),
    ).rejects.toThrow(/damaged/);
  });

  it("explains --failed on Portainer Swarm without connecting", async () => {
    const { deps, client, calls } = await setupPortainerSwarm([]);
    const read = await readLogs(deps, portainerSwarmPlan(), {
      services: { portainer: { client } },
      failed: true,
    });
    expect(read.first).toContain(
      "Your Docker Swarm in Portainer keeps no separate failed deploy's files",
    );
    expect(await collect(read)).toEqual([]);
    expect(calls).toEqual([]);
  });
});
