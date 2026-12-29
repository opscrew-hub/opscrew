/**
 * Standalone target-enforced Docker Swarm scale-gate runtime CLI (Feature 113, B1, ADR 0042).
 *
 * Bundled into `src/generated/swarm-gate-bundle.ts` and deployed to:
 * - Own Swarm manager (`/usr/local/libexec/opscrew-swarm-gate.mjs`, invoked with `--once` under
 *   `flock -n .swarm.lock` by `opscrew-swarm-autoscale@<app>.service` or forced-command SSH);
 * - Portainer Swarm static non-Git stack `opscrew-<app>-scaler` (`/run/opscrew/swarm-gate.mjs`,
 *   invoked with `--loop`).
 *
 * Uses ONLY Node built-ins (`node:dns/promises`, `node:fs/promises`, `node:http`, `node:path`,
 * `node:process`) + `@opscrew/controllers` (`runSwarmScaleGateTick`, `runSwarmBacklogProbe`).
 * Zero external credentials; every mutation goes through `applySwarmReplicaChange`.
 */
import { resolve4 } from "node:dns/promises";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import process from "node:process";
import type {
  SwarmActionLogEntry,
  SwarmBacklogContainerSpec,
  SwarmBacklogExecResult,
  SwarmDockerApi,
  SwarmGateLock,
  SwarmGatePersistedState,
  SwarmGateStore,
  SwarmServiceInspect,
  SwarmServiceUpdateResult,
} from "./swarm-gate";
import {
  decodeDockerLogFrames,
  runSwarmBacklogProbeLite,
  runSwarmScaleGateTickLite,
  SWARM_GATE_LEASE_MS,
  SWARM_STACK_NAMESPACE_LABEL,
  verifySwarmScalerRecipeLite,
} from "./swarm-gate-runtime";

interface DockerTransport {
  request(
    method: string,
    path: string,
    body?: string,
    timeoutMs?: number,
  ): Promise<{ status: number; body: string; rawBody: Buffer }>;
}

function createDockerTransport(endpoint: string): DockerTransport {
  const isHttp = endpoint.startsWith("http://");
  const baseUrl = isHttp ? new URL(endpoint) : undefined;
  return {
    request(method, path, body, timeoutMs = 15_000) {
      return new Promise((resolve, reject) => {
        const opts: http.RequestOptions = isHttp
          ? {
              hostname: baseUrl?.hostname,
              port: baseUrl?.port ? Number(baseUrl.port) : 80,
              path,
              method,
              timeout: timeoutMs,
              headers: body
                ? {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(body, "utf8"),
                  }
                : undefined,
            }
          : {
              socketPath: endpoint,
              path,
              method,
              timeout: timeoutMs,
              headers: body
                ? {
                    "content-type": "application/json",
                    "content-length": Buffer.byteLength(body, "utf8"),
                  }
                : undefined,
            };
        const req = http.request(opts, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => {
            const rawBody = Buffer.concat(chunks);
            resolve({
              status: res.statusCode ?? 0,
              body: rawBody.toString("utf8"),
              rawBody,
            });
          });
        });
        req.on("timeout", () => {
          req.destroy(new Error("Docker request timed out"));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });
    },
  };
}

function createSwarmDockerApi(transport: DockerTransport): SwarmDockerApi {
  return {
    async inspectService(serviceFullName: string): Promise<SwarmServiceInspect | undefined> {
      const res = await transport.request(
        "GET",
        `/services/${encodeURIComponent(serviceFullName)}`,
      );
      if (res.status === 404) return undefined;
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`Docker inspectService failed (HTTP ${res.status})`);
      }
      return JSON.parse(res.body) as SwarmServiceInspect;
    },
    async updateService(
      serviceId: string,
      versionIndex: number,
      spec: SwarmServiceInspect["Spec"],
    ): Promise<SwarmServiceUpdateResult> {
      const res = await transport.request(
        "POST",
        `/services/${encodeURIComponent(serviceId)}/update?version=${versionIndex}`,
        JSON.stringify(spec),
      );
      if (res.status >= 200 && res.status < 300) return { ok: true };
      let message = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(res.body) as { message?: string };
        if (parsed.message) message = parsed.message;
      } catch {
        // Keep status text
      }
      if (res.status === 409) return { ok: false, status: 409, message };
      return { ok: false, status: res.status, message };
    },
    async runBacklogContainer(spec: SwarmBacklogContainerSpec): Promise<SwarmBacklogExecResult> {
      const createRes = await transport.request(
        "POST",
        "/containers/create",
        JSON.stringify({
          Image: spec.Image,
          Cmd: spec.Cmd,
          AttachStdout: true,
          AttachStderr: false,
          HostConfig: {
            ReadonlyRootfs: true,
            CapDrop: ["ALL"],
            NetworkMode: spec.HostConfig.NetworkMode,
            AutoRemove: false,
          },
        }),
      );
      if (createRes.status < 200 || createRes.status >= 300) {
        return { exitCode: 1, timedOut: false, truncated: false, stdout: "" };
      }
      const { Id: containerId } = JSON.parse(createRes.body) as { Id: string };
      try {
        const startRes = await transport.request(
          "POST",
          `/containers/${encodeURIComponent(containerId)}/start`,
        );
        if (startRes.status < 200 || startRes.status >= 300) {
          return { exitCode: 1, timedOut: false, truncated: false, stdout: "" };
        }
        let exitCode = 1;
        let timedOut = false;
        try {
          const waitRes = await transport.request(
            "POST",
            `/containers/${encodeURIComponent(containerId)}/wait`,
            undefined,
            spec.timeoutSeconds * 1000,
          );
          if (waitRes.status >= 200 && waitRes.status < 300) {
            const parsed = JSON.parse(waitRes.body) as { StatusCode?: number };
            exitCode = typeof parsed.StatusCode === "number" ? parsed.StatusCode : 1;
          }
        } catch {
          timedOut = true;
          await transport
            .request("POST", `/containers/${encodeURIComponent(containerId)}/kill`)
            .catch(() => {});
        }
        if (timedOut) {
          return { exitCode: 124, timedOut: true, truncated: false, stdout: "" };
        }
        const logRes = await transport.request(
          "GET",
          `/containers/${encodeURIComponent(containerId)}/logs?stdout=1&stderr=0`,
        );
        // L1-R2: decode Docker 8-byte multiplexed frames from raw Buffer bytes before UTF-8
        const text = decodeDockerLogFrames(logRes.rawBody);
        const truncated = Buffer.byteLength(text, "utf8") > spec.maxStdoutBytes;
        return {
          exitCode,
          timedOut: false,
          truncated,
          stdout: truncated ? text.slice(0, spec.maxStdoutBytes) : text,
        };
      } finally {
        await transport
          .request("DELETE", `/containers/${encodeURIComponent(containerId)}?force=1`)
          .catch(() => {});
      }
    },
  };
}

interface SampleTracker {
  metric: string;
  aboveSinceMs?: number;
  belowSinceMs?: number;
}

interface PersistedStateFile extends SwarmGatePersistedState {
  samples?: Record<string, SampleTracker>;
}

/**
 * Exclusive file lock with stale-lock recovery (B3-R2): reclaims locks whose mtime is older than
 * `staleMs` (default `SWARM_GATE_LEASE_MS * 2`) so SIGKILL/OOM/reboot never wedges scaling.
 */
export function createFileLock(
  stateDir: string,
  lockPath: string,
  options?: { readonly nowMs?: () => number; readonly staleMs?: number },
): SwarmGateLock {
  const staleMs = options?.staleMs ?? SWARM_GATE_LEASE_MS * 2;
  const now = options?.nowMs ?? (() => Date.now());
  const tryOpen = async (): Promise<(() => Promise<void>) | undefined> => {
    await mkdir(stateDir, { recursive: true });
    const fh = await open(lockPath, "wx");
    await fh.writeFile(`${process.pid}\n`, "utf8");
    await fh.close();
    return async () => {
      await unlink(lockPath).catch(() => {});
    };
  };
  return {
    async tryAcquire() {
      try {
        return await tryOpen();
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") return undefined;
        try {
          const st = await stat(lockPath);
          if (now() - st.mtimeMs <= staleMs) return undefined;
          await unlink(lockPath).catch(() => {});
          return await tryOpen();
        } catch {
          return undefined;
        }
      }
    },
  };
}

function createFileStore(stateDir: string): SwarmGateStore & {
  readSamples(): Promise<Record<string, SampleTracker>>;
  writeSamples(samples: Record<string, SampleTracker>): Promise<void>;
} {
  const statePath = join(stateDir, "swarm-autoscale.state.json");
  const logPath = join(stateDir, "actions.log");
  let cachedSamples: Record<string, SampleTracker> = {};

  return {
    async readState() {
      try {
        const raw = await readFile(statePath, "utf8");
        const parsed = JSON.parse(raw) as PersistedStateFile;
        const { samples: _s, ...rest } = parsed;
        return rest;
      } catch {
        return {};
      }
    },
    async writeState(next) {
      await mkdir(stateDir, { recursive: true });
      const tmp = `${statePath}.tmp.${process.pid}`;
      const body: PersistedStateFile = { ...next, samples: cachedSamples };
      await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, "utf8");
      await rename(tmp, statePath);
    },
    async readSamples() {
      try {
        const raw = await readFile(statePath, "utf8");
        const parsed = JSON.parse(raw) as PersistedStateFile;
        cachedSamples = parsed.samples ?? {};
      } catch {
        cachedSamples = {};
      }
      return cachedSamples;
    },
    async writeSamples(samples) {
      cachedSamples = samples;
      let existing: PersistedStateFile = {};
      try {
        existing = JSON.parse(await readFile(statePath, "utf8")) as PersistedStateFile;
      } catch {
        existing = {};
      }
      await mkdir(stateDir, { recursive: true });
      const tmp = `${statePath}.samples.tmp.${process.pid}`;
      await writeFile(tmp, `${JSON.stringify({ ...existing, samples }, null, 2)}\n`, "utf8");
      await rename(tmp, statePath);
    },
    async appendActionLog(entry: SwarmActionLogEntry) {
      await mkdir(stateDir, { recursive: true });
      await appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
    },
  };
}

async function fetchJsonHttp(url: string, timeoutMs = 5_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function readLocalWebStats(
  transport: DockerTransport,
  stackName: string,
): Promise<{ cpuPercent?: number; memoryPercent?: number }> {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`${SWARM_STACK_NAMESPACE_LABEL}=${stackName}`] }),
  );
  const res = await transport.request("GET", `/containers/json?filters=${filters}`);
  if (res.status < 200 || res.status >= 300) return {};
  const list = JSON.parse(res.body) as Array<{
    Id?: string;
    Labels?: Record<string, string>;
  }>;
  const appService = `${stackName}_app`;
  const cpus: number[] = [];
  const mems: number[] = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (c.Labels?.[SWARM_STACK_NAMESPACE_LABEL] !== stackName) continue;
    if (c.Labels?.["com.docker.swarm.service.name"] !== appService || !c.Id) continue;
    const statsRes = await transport.request(
      "GET",
      `/containers/${encodeURIComponent(c.Id)}/stats?stream=false`,
    );
    if (statsRes.status < 200 || statsRes.status >= 300) continue;
    const stats = JSON.parse(statsRes.body) as {
      cpu_stats?: {
        cpu_usage?: { total_usage?: number; percpu_usage?: unknown[] };
        system_cpu_usage?: number;
        online_cpus?: number;
      };
      precpu_stats?: {
        cpu_usage?: { total_usage?: number };
        system_cpu_usage?: number;
      };
      memory_stats?: { usage?: number; limit?: number };
    };
    const cpuDelta =
      (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) -
      (stats.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const sysDelta =
      (stats.cpu_stats?.system_cpu_usage ?? 0) - (stats.precpu_stats?.system_cpu_usage ?? 0);
    const onlineCpus =
      stats.cpu_stats?.online_cpus ?? stats.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1;
    if (sysDelta > 0 && cpuDelta >= 0) {
      cpus.push((cpuDelta / sysDelta) * onlineCpus * 100);
    }
    const memLimit = stats.memory_stats?.limit ?? 0;
    const memUsage = stats.memory_stats?.usage ?? 0;
    if (memLimit > 0) {
      mems.push((memUsage / memLimit) * 100);
    }
  }
  const avg = (arr: number[]) =>
    arr.length === 0 ? undefined : arr.reduce((a, b) => a + b, 0) / arr.length;
  const cpuPercent = avg(cpus);
  const memoryPercent = avg(mems);
  return {
    ...(cpuPercent === undefined ? {} : { cpuPercent }),
    ...(memoryPercent === undefined ? {} : { memoryPercent }),
  };
}

async function readGlobalWebStats(
  collectorHost: string,
  collectorPort: number,
  stackName: string,
): Promise<{ cpuPercent?: number; memoryPercent?: number }> {
  const ips = await resolve4(collectorHost).catch(() => [] as string[]);
  const appService = `${stackName}_app`;
  const cpus: number[] = [];
  const mems: number[] = [];
  for (const ip of ips) {
    try {
      const data = (await fetchJsonHttp(`http://${ip}:${collectorPort}/metrics`)) as {
        stack?: string;
        containers?: Array<{ service?: string; cpuPercent?: number; memoryPercent?: number }>;
      };
      if (data.stack !== stackName || !Array.isArray(data.containers)) continue;
      for (const c of data.containers) {
        if (c.service !== appService) continue;
        if (typeof c.cpuPercent === "number" && Number.isFinite(c.cpuPercent)) {
          cpus.push(c.cpuPercent);
        }
        if (typeof c.memoryPercent === "number" && Number.isFinite(c.memoryPercent)) {
          mems.push(c.memoryPercent);
        }
      }
    } catch {
      // Skip unreachable collector task
    }
  }
  const avg = (arr: number[]) =>
    arr.length === 0 ? undefined : arr.reduce((a, b) => a + b, 0) / arr.length;
  const cpuPercent = avg(cpus);
  const memoryPercent = avg(mems);
  return {
    ...(cpuPercent === undefined ? {} : { cpuPercent }),
    ...(memoryPercent === undefined ? {} : { memoryPercent }),
  };
}

function updateSustained(
  samples: Record<string, SampleTracker>,
  key: string,
  value: number,
  scaleOutAbove: number,
  scaleInBelow: number,
  nowMs: number,
): { value: number; sustainedSeconds: number } {
  const prev = samples[key] ?? { metric: key };
  let aboveSinceMs: number | undefined;
  let belowSinceMs: number | undefined;
  let sustainedSeconds = 0;

  if (value > scaleOutAbove) {
    aboveSinceMs = prev.aboveSinceMs ?? nowMs;
    sustainedSeconds = Math.floor((nowMs - aboveSinceMs) / 1000);
  } else if (value < scaleInBelow) {
    belowSinceMs = prev.belowSinceMs ?? nowMs;
    sustainedSeconds = Math.floor((nowMs - belowSinceMs) / 1000);
  }
  samples[key] = {
    metric: key,
    ...(aboveSinceMs === undefined ? {} : { aboveSinceMs }),
    ...(belowSinceMs === undefined ? {} : { belowSinceMs }),
  };
  return { value, sustainedSeconds };
}

async function runOnce(): Promise<void> {
  const { env } = process;
  const recipePath = env.OPSCREW_RECIPE_PATH;
  const expectedSha = env.OPSCREW_RECIPE_SHA256;
  const stateDir = env.OPSCREW_STATE_DIR ?? "/var/lib/opscrew-scaler";
  const dockerEndpoint = env.OPSCREW_DOCKER_SOCKET ?? "/var/run/docker.sock";
  const metricsMode = env.OPSCREW_METRICS_MODE ?? "local";
  const collectorHost = env.OPSCREW_COLLECTOR_HOST ?? "tasks.metrics-collector";
  const collectorPort = Number(env.OPSCREW_COLLECTOR_PORT ?? "9108");

  if (!recipePath || !expectedSha) {
    process.stderr.write("Missing OPSCREW_RECIPE_PATH or OPSCREW_RECIPE_SHA256.\n");
    process.exit(2);
    return;
  }

  const rawRecipe = await readFile(recipePath, "utf8");
  const transport = createDockerTransport(dockerEndpoint);
  const docker = createSwarmDockerApi(transport);
  const lock = createFileLock(stateDir, join(stateDir, "scaler.lock"));
  const store = createFileStore(stateDir);
  const nowMs = env.OPSCREW_NOW_MS ? Number(env.OPSCREW_NOW_MS) : Date.now();
  const holder = `swarm-gate-${process.pid}-${nowMs}`;

  const verified = verifySwarmScalerRecipeLite(rawRecipe, expectedSha);
  const samples = await store.readSamples();
  const webMetrics: Record<string, { value: number; sustainedSeconds: number }> = {};

  if (verified.ok && verified.recipe.policy.web !== undefined) {
    const rawStats =
      metricsMode === "global"
        ? await readGlobalWebStats(collectorHost, collectorPort, verified.recipe.stackName)
        : await readLocalWebStats(transport, verified.recipe.stackName);
    for (const trigger of verified.recipe.policy.web.triggers) {
      const val = trigger.metric === "cpu_percent" ? rawStats.cpuPercent : rawStats.memoryPercent;
      if (val !== undefined) {
        webMetrics[trigger.metric] = updateSustained(
          samples,
          `web:${trigger.metric}`,
          val,
          trigger.scaleOutAbove,
          trigger.scaleInBelow,
          nowMs,
        );
      }
    }
  }

  const tick = await runSwarmScaleGateTickLite({
    rawRecipe,
    expectedRecipeSha256: expectedSha,
    docker,
    lock,
    store,
    holder,
    nowMs,
    webMetrics,
    readWorkerBacklog: async (worker, image, command, timeoutSeconds) => {
      if (!verified.ok) return undefined;
      const entry = verified.recipe.policy.workers?.find((w) => w.worker === worker);
      if (entry === undefined) return undefined;
      const probed = await runSwarmBacklogProbeLite({
        docker,
        stackName: verified.recipe.stackName,
        image,
        command,
        timeoutSeconds,
      });
      if (!probed.ok) return undefined;
      return updateSustained(
        samples,
        `worker:${worker}`,
        probed.value,
        entry.backlog.scaleOutAbove,
        entry.backlog.scaleInBelow,
        nowMs,
      );
    },
  });
  // B2-R2 / L1-R3: persist BOTH web and worker sustained samples AFTER tick, but never when busy.
  if (tick.status !== "busy") {
    await store.writeSamples(samples);
  }
}

async function main(): Promise<void> {
  const loop = process.argv.includes("--loop");
  if (!loop) {
    await runOnce();
    return;
  }
  const intervalMs = Math.max(5, Number(process.env.OPSCREW_TICK_INTERVAL_SECONDS ?? "60")) * 1000;
  let stopped = false;
  process.on("SIGTERM", () => {
    stopped = true;
  });
  process.on("SIGINT", () => {
    stopped = true;
  });
  while (!stopped) {
    try {
      await runOnce();
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    }
    if (stopped) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// Only execute CLI loop when invoked as entrypoint (allows importing helpers in unit tests).
if (process.argv[1]?.endsWith(".mjs")) {
  await main();
}
