import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sha256Hex } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { buildSwarmGateScript } from "../scripts/gen-swarm-gate-bundle";
import { SWARM_GATE_SCRIPT, SWARM_GATE_SHA256 } from "./generated/swarm-gate-bundle";
import {
  applySwarmReplicaChange,
  buildSwarmBacklogContainerSpec,
  parseSwarmBacklogResult,
  runSwarmBacklogProbe,
  runSwarmScaleGateTick,
  SWARM_BACKLOG_MAX_STDOUT_BYTES,
  SWARM_GATE_LEASE_MS,
  SWARM_STACK_NAMESPACE_LABEL,
  type SwarmActionLogEntry,
  type SwarmBacklogContainerSpec,
  type SwarmDockerApi,
  type SwarmGateLock,
  type SwarmGatePersistedState,
  type SwarmGateStore,
  type SwarmScalerRecipe,
  type SwarmServiceInspect,
  verifySwarmScalerRecipe,
} from "./swarm-gate";
import { createFileLock } from "./swarm-gate-cli";
import {
  decodeDockerLogFrames,
  parseSwarmBacklogResultLite,
  runSwarmScaleGateTickLite,
  verifySwarmScalerRecipeLite,
} from "./swarm-gate-runtime";

const NOW = 1_760_000_000_000;
const NOW_ISO = new Date(NOW).toISOString();

const RECIPE: SwarmScalerRecipe = {
  app: "shop",
  environment: "prod",
  stackName: "opscrew-shop",
  policy: {
    app: "shop",
    environment: "prod",
    billing: "kept",
    monthlyBudgetCap: { amount: 50, currency: "EUR" },
    web: {
      minCopies: 2,
      maxCopies: 5,
      cooldownSeconds: 120,
      triggers: [
        { metric: "cpu_percent", scaleOutAbove: 75, scaleInBelow: 30, sustainedSeconds: 60 },
      ],
      allowScaleInRemoval: true,
    },
    workers: [
      {
        worker: "jobs",
        minCopies: 0,
        maxCopies: 4,
        cooldownSeconds: 120,
        backlog: {
          command: "node queue.js",
          unit: "jobs",
          scaleOutAbove: 10,
          scaleInBelow: 2,
          sustainedSeconds: 60,
          timeoutSeconds: 15,
        },
        allowScaleInRemoval: true,
      },
    ],
  },
  pricing: { billing: "kept", monthlyTotal: 20, currency: "EUR" },
};

const RAW_RECIPE = JSON.stringify(RECIPE);
const RECIPE_HASH = sha256Hex(RAW_RECIPE);

function makeService(overrides: Partial<SwarmServiceInspect> = {}): SwarmServiceInspect {
  return {
    ID: "svc-app-1",
    Version: { Index: 42 },
    Spec: {
      Name: "opscrew-shop_app",
      Labels: {
        [SWARM_STACK_NAMESPACE_LABEL]: "opscrew-shop",
        "com.docker.stack.image": "ghcr.io/acme/shop@sha256:aaa",
      },
      Mode: { Replicated: { Replicas: 2 } },
      TaskTemplate: {
        ContainerSpec: {
          Image: "ghcr.io/acme/shop@sha256:aaa",
          Env: ["NODE_ENV=production"],
        },
      },
      EndpointSpec: { Ports: [] },
    },
    ...overrides,
  };
}

function makeMemoryStore(initial: SwarmGatePersistedState = {}): {
  store: SwarmGateStore;
  events: string[];
  logs: SwarmActionLogEntry[];
  getState: () => SwarmGatePersistedState;
} {
  let state: SwarmGatePersistedState = structuredClone(initial);
  const events: string[] = [];
  const logs: SwarmActionLogEntry[] = [];
  return {
    events,
    logs,
    getState: () => state,
    store: {
      async readState() {
        return structuredClone(state);
      },
      async writeState(next) {
        events.push(
          next.web?.lastScaleAtMs !== undefined ||
            Object.values(next.workers ?? {}).some((w) => w.lastScaleAtMs !== undefined)
            ? "writeState:lastScaleAtMs"
            : "writeState:lease",
        );
        state = structuredClone(next);
      },
      async appendActionLog(entry) {
        events.push(`log:${entry.action}`);
        logs.push(entry);
      },
    },
  };
}

describe("swarm-gate: target-enforced scale-gate runtime (T11321)", () => {
  it("verifies recipe SHA-256 and refuses tampered recipes, recording to actions.log", async () => {
    expect(verifySwarmScalerRecipe(RAW_RECIPE, RECIPE_HASH).ok).toBe(true);

    const tampered = RAW_RECIPE.replace('"maxCopies":5', '"maxCopies":50');
    const bad = verifySwarmScalerRecipe(tampered, RECIPE_HASH);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.action).toBe("recipe-changed");

    const { store, logs } = makeMemoryStore();
    let dockerTouched = false;
    const docker: SwarmDockerApi = {
      async inspectService() {
        dockerTouched = true;
        return undefined;
      },
      async updateService() {
        dockerTouched = true;
        return { ok: true };
      },
    };
    const lock: SwarmGateLock = {
      async tryAcquire() {
        return async () => {};
      },
    };

    const res = await runSwarmScaleGateTick({
      rawRecipe: tampered,
      expectedRecipeSha256: RECIPE_HASH,
      docker,
      lock,
      store,
      holder: "tick-1",
      nowMs: NOW,
    });
    expect(res).toMatchObject({ status: "refused", action: "recipe-changed" });
    expect(dockerTouched).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: "recipe-changed", controller: "swarm-autoscale" });
  });

  it("returns busy without writing actions.log when exclusive lock is held", async () => {
    const { store, logs } = makeMemoryStore();
    const lock: SwarmGateLock = {
      async tryAcquire() {
        return undefined;
      },
    };
    const docker: SwarmDockerApi = {
      async inspectService() {
        throw new Error("should not inspect while locked");
      },
      async updateService() {
        throw new Error("should not update while locked");
      },
    };

    const res = await runSwarmScaleGateTick({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker,
      lock,
      store,
      holder: "tick-busy",
      nowMs: NOW,
    });
    expect(res).toEqual({ status: "busy" });
    expect(logs).toEqual([]);
  });

  it("writes lastScaleAtMs BEFORE mutating Docker and modifies ONLY Spec.Mode.Replicated.Replicas", async () => {
    const { store, events, logs, getState } = makeMemoryStore();
    const original = makeService();
    let updatedPayload: SwarmServiceInspect["Spec"] | undefined;
    let updatedVersion: number | undefined;

    const docker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_app") return structuredClone(original);
        if (name === "opscrew-shop_jobs") {
          return makeService({
            ID: "svc-jobs-1",
            Spec: {
              ...original.Spec,
              Name: "opscrew-shop_jobs",
              Mode: { Replicated: { Replicas: 1 } },
            },
          });
        }
        return undefined;
      },
      async updateService(_id, versionIndex, spec) {
        events.push("docker:updateService");
        updatedVersion = versionIndex;
        updatedPayload = spec;
        return { ok: true };
      },
    };
    const lock: SwarmGateLock = {
      async tryAcquire() {
        return async () => {};
      },
    };

    const res = await runSwarmScaleGateTick({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker,
      lock,
      store,
      holder: "tick-2",
      nowMs: NOW,
      webMetrics: { cpu_percent: { value: 90, sustainedSeconds: 60 } },
      workerReadings: { jobs: { value: 5, sustainedSeconds: 60 } },
    });

    expect(res).toMatchObject({
      status: "scaled",
      retriedConflict: false,
      decision: { service: "app", action: "scale-out", targetCopies: 3 },
    });
    // Verify writeState(lastScaleAtMs) happened strictly BEFORE docker:updateService
    expect(events.indexOf("writeState:lastScaleAtMs")).toBeGreaterThan(-1);
    expect(events.indexOf("docker:updateService")).toBeGreaterThan(
      events.indexOf("writeState:lastScaleAtMs"),
    );
    expect(getState().web?.lastScaleAtMs).toBe(NOW);
    expect(updatedVersion).toBe(42);
    // Only Replicas changed; every other field is identical
    expect(updatedPayload).toEqual({
      ...original.Spec,
      Mode: { Replicated: { Replicas: 3 } },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: "scale-out",
      service: "app",
      fromCopies: 2,
      targetCopies: 3,
    });
  });

  it("retries once on HTTP 409 after re-inspecting, and refuses on a second 409", async () => {
    const { store, logs } = makeMemoryStore();
    let inspectCount = 0;
    let updateVersions: number[] = [];

    const dockerRetryOnce: SwarmDockerApi = {
      async inspectService() {
        inspectCount += 1;
        return makeService({ Version: { Index: inspectCount === 1 ? 10 : 11 } });
      },
      async updateService(_id, versionIndex) {
        updateVersions.push(versionIndex);
        if (updateVersions.length === 1) {
          return { ok: false, status: 409, message: "update out of sequence" };
        }
        return { ok: true };
      },
    };

    const ok = await applySwarmReplicaChange({
      docker: dockerRetryOnce,
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 3,
      holder: "tick-409",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(ok).toEqual({
      ok: true,
      service: "app",
      fromCopies: 2,
      targetCopies: 3,
      retriedConflict: true,
    });
    expect(inspectCount).toBe(2);
    expect(updateVersions).toEqual([10, 11]);

    // Second 409 must fail without retrying a third time
    updateVersions = [];
    const dockerAlways409: SwarmDockerApi = {
      async inspectService() {
        return makeService({ Version: { Index: 99 } });
      },
      async updateService(_id, versionIndex) {
        updateVersions.push(versionIndex);
        return { ok: false, status: 409, message: "update out of sequence" };
      },
    };
    const failed = await applySwarmReplicaChange({
      docker: dockerAlways409,
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 3,
      holder: "tick-409-fail",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(failed).toMatchObject({ ok: false, action: "refused-docker" });
    expect(updateVersions).toHaveLength(2);
    expect(logs.at(-1)?.action).toBe("refused-docker");
  });

  it("refuses out-of-stack service, non-allowlisted service, global service, and out-of-bounds target, logging each", async () => {
    const { store, logs } = makeMemoryStore();
    let updateCalled = false;
    const baseDocker = (svc: SwarmServiceInspect): SwarmDockerApi => ({
      async inspectService() {
        return svc;
      },
      async updateService() {
        updateCalled = true;
        return { ok: true };
      },
    });

    // 1. Non-allowlisted service (e.g. database)
    const nonAllowlisted = await applySwarmReplicaChange({
      docker: baseDocker(makeService()),
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "db",
      targetCopies: 2,
      holder: "h1",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(nonAllowlisted).toMatchObject({ ok: false, action: "refused-service" });

    // 2. Out-of-bounds target (> maxCopies and < minCopies)
    const tooHigh = await applySwarmReplicaChange({
      docker: baseDocker(makeService()),
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 6,
      holder: "h2",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(tooHigh).toMatchObject({ ok: false, action: "refused-bounds" });

    const tooLow = await applySwarmReplicaChange({
      docker: baseDocker(makeService()),
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 1,
      holder: "h3",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(tooLow).toMatchObject({ ok: false, action: "refused-bounds" });

    // 3. Out-of-stack service (wrong com.docker.stack.namespace)
    const wrongStack = await applySwarmReplicaChange({
      docker: baseDocker(
        makeService({
          Spec: {
            ...makeService().Spec,
            Labels: { [SWARM_STACK_NAMESPACE_LABEL]: "opscrew-other-app" },
          },
        }),
      ),
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 3,
      holder: "h4",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(wrongStack).toMatchObject({ ok: false, action: "refused-namespace" });

    // 4. Global service (Spec.Mode.Replicated is null / Global is set)
    const globalSvc = await applySwarmReplicaChange({
      docker: baseDocker(
        makeService({
          Spec: {
            ...makeService().Spec,
            Mode: { Replicated: null, Global: {} },
          },
        }),
      ),
      recipe: RECIPE,
      recipeHash: RECIPE_HASH,
      service: "app",
      targetCopies: 3,
      holder: "h5",
      nowIso: NOW_ISO,
      log: store,
    });
    expect(globalSvc).toMatchObject({ ok: false, action: "refused-mode" });

    expect(updateCalled).toBe(false);
    expect(logs.map((l) => l.action)).toEqual([
      "refused-service",
      "refused-bounds",
      "refused-bounds",
      "refused-namespace",
      "refused-mode",
    ]);
  });

  it("runs worker backlog commands in --read-only --cap-drop ALL --network <stack>_internal with 64-byte cap and never leaks raw stdout", async () => {
    let capturedSpec: SwarmBacklogContainerSpec | undefined;
    const docker: SwarmDockerApi = {
      async inspectService() {
        return undefined;
      },
      async updateService() {
        return { ok: true };
      },
      async runBacklogContainer(spec) {
        capturedSpec = spec;
        return { exitCode: 0, timedOut: false, truncated: false, stdout: "42\n" };
      },
    };

    const spec = buildSwarmBacklogContainerSpec({
      stackName: "opscrew-shop",
      image: "ghcr.io/acme/shop@sha256:aaa",
      command: "node queue.js",
      timeoutSeconds: 15,
    });
    expect(spec.HostConfig).toEqual({
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      NetworkMode: "opscrew-shop_internal",
      AutoRemove: true,
    });
    expect(spec.AttachStderr).toBe(false);
    expect(spec.maxStdoutBytes).toBe(SWARM_BACKLOG_MAX_STDOUT_BYTES);

    const ok = await runSwarmBacklogProbe({
      docker,
      stackName: "opscrew-shop",
      image: "ghcr.io/acme/shop@sha256:aaa",
      command: "node queue.js",
      timeoutSeconds: 15,
    });
    expect(ok).toEqual({ ok: true, value: 42 });
    expect(capturedSpec?.HostConfig.ReadonlyRootfs).toBe(true);

    // Non-numeric / secret-like stdout is refused WITHOUT echoing the raw stdout
    const secretLike = "SUPER_SECRET_DB_PASSWORD_12345";
    const badText = parseSwarmBacklogResult({
      exitCode: 0,
      timedOut: false,
      truncated: false,
      stdout: secretLike,
    });
    expect(badText.ok).toBe(false);
    if (!badText.ok) expect(badText.reason).not.toContain(secretLike);

    // Output > 64 bytes is refused
    const tooLong = parseSwarmBacklogResult({
      exitCode: 0,
      timedOut: false,
      truncated: false,
      stdout: "1".repeat(65),
    });
    expect(tooLong.ok).toBe(false);

    // Timeout is refused
    const timedOut = parseSwarmBacklogResult({
      exitCode: 124,
      timedOut: true,
      truncated: false,
      stdout: "",
    });
    expect(timedOut.ok).toBe(false);
  });

  it("bundled SWARM_GATE_SCRIPT executes a real --once tick against Docker Engine API and appends redacted actions.log (B1)", async () => {
    expect(sha256Hex(SWARM_GATE_SCRIPT)).toBe(SWARM_GATE_SHA256);
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-gate-e2e-"));
    const scriptPath = join(dir, "swarm-gate.mjs");
    const recipePath = join(dir, "recipe.json");
    const stateDir = join(dir, "state");

    const fastRecipe: SwarmScalerRecipe = {
      ...RECIPE,
      policy: {
        ...RECIPE.policy,
        web: {
          minCopies: 2,
          maxCopies: 5,
          cooldownSeconds: 60,
          triggers: [
            { metric: "cpu_percent", scaleOutAbove: 70, scaleInBelow: 20, sustainedSeconds: 60 },
          ],
          allowScaleInRemoval: true,
        },
        workers: undefined,
      },
    };
    const rawFast = JSON.stringify(fastRecipe);
    const fastHash = sha256Hex(rawFast);

    await writeFile(scriptPath, SWARM_GATE_SCRIPT, "utf8");
    await writeFile(recipePath, rawFast, "utf8");

    const updates: Array<{ url: string; body: SwarmServiceInspect["Spec"] }> = [];
    let cpuUsed = 900;
    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url.startsWith("/containers/json")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              Id: "c1234567890abcdef",
              Labels: {
                [SWARM_STACK_NAMESPACE_LABEL]: "opscrew-shop",
                "com.docker.swarm.service.name": "opscrew-shop_app",
              },
            },
          ]),
        );
        return;
      }
      if (req.method === "GET" && url.startsWith("/containers/c1234567890abcdef/stats")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            cpu_stats: {
              cpu_usage: { total_usage: cpuUsed },
              system_cpu_usage: 1000,
              online_cpus: 1,
            },
            precpu_stats: {
              cpu_usage: { total_usage: 100 },
              system_cpu_usage: 100,
            },
            memory_stats: { usage: 100, limit: 1000 },
          }),
        );
        return;
      }
      if (req.method === "GET" && url === "/services/opscrew-shop_app") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(makeService()));
        return;
      }
      if (req.method === "POST" && url.startsWith("/services/svc-app-1/update?version=42")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        updates.push({
          url,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as SwarmServiceInspect["Spec"],
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ Warnings: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const execFileAsync = promisify(execFile);
      const baseEnv = {
        ...process.env,
        OPSCREW_DOCKER_SOCKET: `http://127.0.0.1:${port}`,
        OPSCREW_RECIPE_PATH: recipePath,
        OPSCREW_RECIPE_SHA256: fastHash,
        OPSCREW_STATE_DIR: stateDir,
        OPSCREW_METRICS_MODE: "local",
      };
      // Tick 1: starts sustained high-CPU window (does not scale yet)
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: { ...baseEnv, OPSCREW_NOW_MS: String(NOW) },
        timeout: 15_000,
      });
      expect(updates).toHaveLength(0);

      // Tick 2: 70s later (> sustainedSeconds 60) -> scales out 2 -> 3
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: { ...baseEnv, OPSCREW_NOW_MS: String(NOW + 70_000) },
        timeout: 15_000,
      });

      expect(updates).toHaveLength(1);
      expect(updates[0]?.url).toBe("/services/svc-app-1/update?version=42");
      expect(updates[0]?.body.Mode?.Replicated?.Replicas).toBe(3);

      const logText = await readFile(join(stateDir, "actions.log"), "utf8");
      const lines = logText.trim().split(/\r?\n/);
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0] ?? "{}") as SwarmActionLogEntry;
      expect(entry).toMatchObject({
        controller: "swarm-autoscale",
        service: "app",
        action: "scale-out",
        fromCopies: 2,
        targetCopies: 3,
      });

      // Tick 3 finds another tick at work: it changes nothing, its own readings included.
      const statePath = join(stateDir, "swarm-autoscale.state.json");
      const lockPath = join(stateDir, "scaler.lock");
      const before = await readFile(statePath, "utf8");
      await writeFile(lockPath, "another tick\n", "utf8");
      cpuUsed = 110;
      const tick3 = { ...baseEnv, OPSCREW_NOW_MS: String(NOW + 140_000) };
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: tick3,
        timeout: 15_000,
      });
      expect(await readFile(statePath, "utf8")).toBe(before);
      expect(updates).toHaveLength(1);

      // Once the lock is free, the same reading is written down.
      await rm(lockPath);
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: tick3,
        timeout: 15_000,
      });
      expect(await readFile(statePath, "utf8")).not.toBe(before);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps SWARM_GATE_SCRIPT fresh and well under Docker Swarm's 500 KB config limit (B1-R2)", async () => {
    const built = await buildSwarmGateScript();
    expect(SWARM_GATE_SCRIPT).toBe(built);
    expect(sha256Hex(SWARM_GATE_SCRIPT)).toBe(SWARM_GATE_SHA256);
    expect(Buffer.byteLength(SWARM_GATE_SCRIPT, "utf8")).toBeLessThan(450 * 1024);
  });

  it("persists worker backlog sustained samples across ticks and scales out on Tick 2 (B2-R2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-worker-e2e-"));
    const scriptPath = join(dir, "swarm-gate.mjs");
    const recipePath = join(dir, "recipe.json");
    const stateDir = join(dir, "state");

    const workerRecipe: SwarmScalerRecipe = {
      ...RECIPE,
      policy: {
        ...RECIPE.policy,
        web: undefined,
        workers: [
          {
            worker: "jobs",
            minCopies: 0,
            maxCopies: 4,
            cooldownSeconds: 60,
            backlog: {
              command: "node queue.js",
              unit: "jobs",
              scaleOutAbove: 10,
              scaleInBelow: 2,
              sustainedSeconds: 60,
              timeoutSeconds: 15,
            },
            allowScaleInRemoval: true,
          },
        ],
      },
    };
    const rawWorker = JSON.stringify(workerRecipe);
    const workerHash = sha256Hex(rawWorker);

    await writeFile(scriptPath, SWARM_GATE_SCRIPT, "utf8");
    await writeFile(recipePath, rawWorker, "utf8");

    const updates: Array<{ url: string; body: SwarmServiceInspect["Spec"] }> = [];
    const server = http.createServer(async (req, res) => {
      const url = req.url ?? "";
      if (req.method === "GET" && url === "/services/opscrew-shop_jobs") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            makeService({
              ID: "svc-jobs-1",
              Version: { Index: 12 },
              Spec: {
                ...makeService().Spec,
                Name: "opscrew-shop_jobs",
                Mode: { Replicated: { Replicas: 1 } },
              },
            }),
          ),
        );
        return;
      }
      if (req.method === "POST" && url === "/containers/create") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ Id: "probe-1" }));
        return;
      }
      if (req.method === "POST" && url === "/containers/probe-1/start") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && url === "/containers/probe-1/wait") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ StatusCode: 0 }));
        return;
      }
      if (req.method === "GET" && url.startsWith("/containers/probe-1/logs")) {
        const payload = Buffer.from("25\n", "utf8");
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(payload.length, 4);
        res.writeHead(200);
        res.end(Buffer.concat([header, payload]));
        return;
      }
      if (req.method === "DELETE" && url.startsWith("/containers/probe-1")) {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && url.startsWith("/services/svc-jobs-1/update?version=12")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        updates.push({
          url,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as SwarmServiceInspect["Spec"],
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ Warnings: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const execFileAsync = promisify(execFile);
      const baseEnv = {
        ...process.env,
        OPSCREW_DOCKER_SOCKET: `http://127.0.0.1:${port}`,
        OPSCREW_RECIPE_PATH: recipePath,
        OPSCREW_RECIPE_SHA256: workerHash,
        OPSCREW_STATE_DIR: stateDir,
      };
      // Tick 1: starts sustained worker backlog window (does not scale yet)
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: { ...baseEnv, OPSCREW_NOW_MS: String(NOW) },
        timeout: 15_000,
      });
      expect(updates).toHaveLength(0);

      // Tick 2: 70s later (> sustainedSeconds 60) -> scales worker jobs 1 -> 2
      await execFileAsync(process.execPath, [scriptPath, "--once"], {
        env: { ...baseEnv, OPSCREW_NOW_MS: String(NOW + 70_000) },
        timeout: 15_000,
      });
      expect(updates).toHaveLength(1);
      expect(updates[0]?.body.Mode?.Replicated?.Replicas).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reclaims stale lockfiles older than 2x lease duration while refusing fresh locks (B3-R2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-swarm-lock-"));
    const lockPath = join(dir, "scaler.lock");
    try {
      const currentNow = NOW;
      const lock = createFileLock(dir, lockPath, { nowMs: () => currentNow });

      // Acquire fresh lock -> second concurrent acquire returns undefined
      const release1 = await lock.tryAcquire();
      expect(release1).toBeDefined();
      expect(await lock.tryAcquire()).toBeUndefined();

      // Simulate crashed process leaving lockfile with old mtime (> 2 * SWARM_GATE_LEASE_MS)
      const oldSec = Math.floor((NOW - SWARM_GATE_LEASE_MS * 2 - 5_000) / 1000);
      await utimes(lockPath, oldSec, oldSec);
      const release2 = await lock.tryAcquire();
      expect(release2).toBeDefined();
      await release2?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decodes Docker multiplexed log frames > 127 bytes from raw Buffer without UTF-8 corruption (L1-R2)", () => {
    const payload = "x".repeat(200);
    const header = Buffer.alloc(8);
    header[0] = 1; // stdout
    header.writeUInt32BE(payload.length, 4); // byte 7 is 0xC8 (> 127, invalid single-byte UTF-8)
    const raw = Buffer.concat([header, Buffer.from(payload, "utf8")]);
    expect(decodeDockerLogFrames(raw)).toBe(payload);
  });

  it("enforces stack-namespace/non-Global guard before worker backlog probe, wake-from-zero/keep-last-copy, budget refusal on scale-out only, and L3-R3 parity in swarm-gate-runtime (B2-R3, L3-R3)", async () => {
    const lock: SwarmGateLock = {
      async tryAcquire() {
        return async () => {};
      },
    };

    // B2-R3 (1): wrong namespace or Global mode must NOT call readWorkerBacklog
    let probeCalled = false;
    const foreignWorkerDocker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_jobs") {
          return makeService({
            Spec: {
              ...makeService().Spec,
              Name: "opscrew-shop_jobs",
              Labels: { [SWARM_STACK_NAMESPACE_LABEL]: "opscrew-other" },
            },
          });
        }
        return undefined;
      },
      async updateService() {
        return { ok: true };
      },
    };
    const { store: s1 } = makeMemoryStore();
    await runSwarmScaleGateTickLite({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker: foreignWorkerDocker,
      lock,
      store: s1,
      holder: "h-ns",
      nowMs: NOW,
      readWorkerBacklog: async () => {
        probeCalled = true;
        return { value: 50, sustainedSeconds: 120 };
      },
    });
    expect(probeCalled).toBe(false);

    const globalWorkerDocker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_jobs") {
          return makeService({
            Spec: {
              ...makeService().Spec,
              Name: "opscrew-shop_jobs",
              Mode: { Replicated: { Replicas: 1 }, Global: {} },
            },
          });
        }
        return undefined;
      },
      async updateService() {
        return { ok: true };
      },
    };
    await runSwarmScaleGateTickLite({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker: globalWorkerDocker,
      lock,
      store: s1,
      holder: "h-global",
      nowMs: NOW,
      readWorkerBacklog: async () => {
        probeCalled = true;
        return { value: 50, sustainedSeconds: 120 };
      },
    });
    expect(probeCalled).toBe(false);

    // B2-R3 (2a): wake-from-zero scales 0 -> 1 immediately when reading.value > 0 (even below scaleOutAbove & sustainedSeconds: 0)
    let updatedReplicas: number | undefined;
    const zeroWorkerDocker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_jobs") {
          return makeService({
            ID: "svc-jobs-1",
            Spec: {
              ...makeService().Spec,
              Name: "opscrew-shop_jobs",
              Mode: { Replicated: { Replicas: 0 } },
            },
          });
        }
        return undefined;
      },
      async updateService(_id, _v, spec) {
        updatedReplicas = spec.Mode?.Replicated?.Replicas;
        return { ok: true };
      },
    };
    const { store: s2 } = makeMemoryStore();
    const wakeRes = await runSwarmScaleGateTickLite({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker: zeroWorkerDocker,
      lock,
      store: s2,
      holder: "h-wake",
      nowMs: NOW,
      readWorkerBacklog: async () => ({ value: 1, sustainedSeconds: 0 }),
    });
    expect(wakeRes).toMatchObject({ status: "scaled", service: "jobs", targetCopies: 1 });
    expect(updatedReplicas).toBe(1);

    // B2-R3 (2b): keep last worker copy (1 -> 0 refused) while reading.value > 0
    updatedReplicas = undefined;
    const oneWorkerDocker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_jobs") {
          return makeService({
            ID: "svc-jobs-1",
            Spec: {
              ...makeService().Spec,
              Name: "opscrew-shop_jobs",
              Mode: { Replicated: { Replicas: 1 } },
            },
          });
        }
        return undefined;
      },
      async updateService(_id, _v, spec) {
        updatedReplicas = spec.Mode?.Replicated?.Replicas;
        return { ok: true };
      },
    };
    const { store: s3 } = makeMemoryStore();
    const keepLastRes = await runSwarmScaleGateTickLite({
      rawRecipe: RAW_RECIPE,
      expectedRecipeSha256: RECIPE_HASH,
      docker: oneWorkerDocker,
      lock,
      store: s3,
      holder: "h-keep",
      nowMs: NOW,
      readWorkerBacklog: async () => ({ value: 1, sustainedSeconds: 120 }),
    });
    expect(keepLastRes).toEqual({ status: "noop" });
    expect(updatedReplicas).toBeUndefined();

    // B2-R3 (3): budget cap exceeded blocks scale-out with refused-budget audit entry, but STILL allows scale-in
    const overBudgetRecipe: SwarmScalerRecipe = {
      ...RECIPE,
      pricing: { billing: "kept", monthlyTotal: 100, currency: "EUR" },
    };
    const rawOverBudget = JSON.stringify(overBudgetRecipe);
    const overBudgetHash = sha256Hex(rawOverBudget);
    const webAtThreeDocker: SwarmDockerApi = {
      async inspectService(name) {
        if (name === "opscrew-shop_app") {
          return makeService({
            Spec: { ...makeService().Spec, Mode: { Replicated: { Replicas: 3 } } },
          });
        }
        return undefined;
      },
      async updateService(_id, _v, spec) {
        updatedReplicas = spec.Mode?.Replicated?.Replicas;
        return { ok: true };
      },
    };
    const { store: s4, logs: budgetLogs } = makeMemoryStore();
    const outBlocked = await runSwarmScaleGateTickLite({
      rawRecipe: rawOverBudget,
      expectedRecipeSha256: overBudgetHash,
      docker: webAtThreeDocker,
      lock,
      store: s4,
      holder: "h-budget-out",
      nowMs: NOW,
      webMetrics: { cpu_percent: { value: 90, sustainedSeconds: 120 } },
    });
    expect(outBlocked).toMatchObject({ status: "refused", action: "refused-budget" });
    expect(budgetLogs.at(-1)?.action).toBe("refused-budget");

    const inAllowed = await runSwarmScaleGateTickLite({
      rawRecipe: rawOverBudget,
      expectedRecipeSha256: overBudgetHash,
      docker: webAtThreeDocker,
      lock,
      store: s4,
      holder: "h-budget-in",
      nowMs: NOW + 70_000,
      webMetrics: { cpu_percent: { value: 10, sustainedSeconds: 120 } },
    });
    expect(inAllowed).toMatchObject({ status: "scaled", service: "app", targetCopies: 2 });
    expect(updatedReplicas).toBe(2);

    // L3-R3: decimal backlog parsing and strict min<max / scaleInBelow<scaleOutAbove validation
    expect(
      parseSwarmBacklogResultLite({
        exitCode: 0,
        timedOut: false,
        truncated: false,
        stdout: "12.5\n",
      }),
    ).toEqual({ ok: true, value: 12.5 });

    const badBounds = JSON.stringify({
      ...RECIPE,
      policy: {
        ...RECIPE.policy,
        web: { ...RECIPE.policy.web, minCopies: 3, maxCopies: 3 },
      },
    });
    expect(verifySwarmScalerRecipeLite(badBounds, sha256Hex(badBounds)).ok).toBe(false);
  });

  /** One tick of the lite runtime over services with these copies; what it changed and logged. */
  async function liteTick(options: {
    copies: { app?: number; jobs?: number };
    recipe?: SwarmScalerRecipe;
    web?: number;
    backlog?: number;
    state?: SwarmGatePersistedState;
  }) {
    const raw = JSON.stringify(options.recipe ?? RECIPE);
    const changed: Record<string, number | undefined> = {};
    const memory = makeMemoryStore(options.state);
    const outcome = await runSwarmScaleGateTickLite({
      rawRecipe: raw,
      expectedRecipeSha256: sha256Hex(raw),
      docker: {
        async inspectService(name) {
          const service = name.replace("opscrew-shop_", "") as "app" | "jobs";
          const copies = options.copies[service];
          return copies === undefined
            ? undefined
            : makeService({
                ID: service,
                Spec: {
                  ...makeService().Spec,
                  Name: name,
                  Mode: { Replicated: { Replicas: copies } },
                },
              });
        },
        async updateService(id, _version, spec) {
          changed[id] = spec.Mode?.Replicated?.Replicas;
          return { ok: true };
        },
      },
      lock: { tryAcquire: async () => async () => {} },
      store: memory.store,
      holder: "tick",
      nowMs: NOW,
      ...(options.web !== undefined && {
        webMetrics: { cpu_percent: { value: options.web, sustainedSeconds: 120 } },
      }),
      readWorkerBacklog: async () =>
        options.backlog === undefined
          ? undefined
          : { value: options.backlog, sustainedSeconds: 120 },
    });
    return { outcome, changed, logs: memory.logs };
  }
  const OVER_BUDGET: SwarmScalerRecipe = {
    ...RECIPE,
    pricing: { billing: "kept", monthlyTotal: 100, currency: "EUR" },
  };

  it("scales a worker in although the budget refuses the web's scale-out in the same tick", async () => {
    const tick = await liteTick({
      recipe: OVER_BUDGET,
      copies: { app: 3, jobs: 2 },
      web: 90,
      backlog: 0,
    });
    expect(tick.outcome).toMatchObject({ status: "scaled", service: "jobs", targetCopies: 1 });
    expect(tick.changed).toEqual({ jobs: 1 });

    const refused = await liteTick({ recipe: OVER_BUDGET, copies: { app: 3, jobs: 1 }, web: 90 });
    expect(refused.outcome).toMatchObject({ status: "refused", action: "refused-budget" });
    expect(refused.changed).toEqual({});
  });

  it("brings a service outside its approved range straight to the bound", async () => {
    expect((await liteTick({ copies: { app: 7 }, web: 50 })).changed).toEqual({ app: 5 });
    expect((await liteTick({ copies: { app: 1 }, web: 50 })).changed).toEqual({ app: 2 });
    expect((await liteTick({ copies: { app: 3, jobs: 9 }, web: 50 })).changed).toEqual({ jobs: 4 });
  });

  it("leaves a web app its owner stopped at no copies", async () => {
    const tick = await liteTick({ copies: { app: 0 }, web: 90 });
    expect(tick.outcome).toEqual({ status: "noop" });
    expect(tick.changed).toEqual({});
  });

  it("lets web and workers take turns when both want a change", async () => {
    const both = { copies: { app: 3, jobs: 2 }, web: 90, backlog: 50 };
    const old = { lastScaleAtMs: NOW - 600_000, lastChange: "scale-out" as const };
    const older = { lastScaleAtMs: NOW - 900_000, lastChange: "scale-out" as const };
    expect(
      (await liteTick({ ...both, state: { web: older, workers: { jobs: old } } })).changed,
    ).toEqual({ app: 4 });
    expect(
      (await liteTick({ ...both, state: { web: old, workers: { jobs: older } } })).changed,
    ).toEqual({ jobs: 3 });
  });
});
