import { appendFile, mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { dockerApi, type EngineTransport } from "../docker/api";
import { type FakeEngine, FakeLogFeed, fakeEngine, muxFrame } from "../docker/fake";
import { type AgentMessage, LIMITS } from "../protocol";
import type { Incoming } from "../ws/client";
import { EventLimiter } from "./events";
import { FakeClock, FakeConnection, filesUnder, type RecordingFiles } from "./fakes";
import { EnvRedaction } from "./redaction";
import { DEFAULT_TAIL, REFUSALS } from "./requests";
import { CUT_MARK } from "./send";
import { BINARY_REFUSAL, startSession } from "./session";

const SERVICES = ["app", "worker", "cron"];
const token = fakeSecret("generic-password", "agent-token");
const appSecret = fakeSecret("generic-password", "app-env");
const dbSecret = fakeSecret("generic-password", "db-env");
const SECRETS = [token, appSecret, dbSecret];
const MB = 1024 * 1024;
/** Where the lines' timestamps start; the fake clock starts an hour later. */
const BASE = Date.parse("2026-11-26T09:00:00Z");

/** Every Engine API call, file reader and connection of this file, for the checks at its end. */
const calls: { method: string; path: string }[] = [];
const readers: RecordingFiles[] = [];
const connections: FakeConnection[] = [];

interface Harness {
  root: string;
  /** The files the session read, with every path asked for. */
  files: RecordingFiles;
  clock: FakeClock;
  /** The Engine API for everything but followed logs. */
  engine: FakeEngine;
  /** Each followed log stream the session opened, in order, with the feed the test writes to. */
  streams: { path: string; feed: FakeLogFeed }[];
  /** The most tail logs calls, and inspect calls, Docker had in flight at once. */
  peaks: Record<"logs" | "inspect", number>;
  connection: FakeConnection;
  /** Sends one message from the dashboard, as JSON text. */
  message(value: unknown): void;
  /** Hands the session what the client read, as it is. */
  incoming(incoming: Incoming): void;
  /** Tells the session the connection sent what it held. */
  drained(): void;
  /** Tells the session the connection closed. */
  close(): void;
  messages(): AgentMessage[];
  /** The messages of request `id`. */
  of(id: string): AgentMessage[];
  /** Waits until no file read is in flight (the session's first look at the progress file). */
  idle(): Promise<void>;
  /** Changes app.env, and from now on it can't be read. */
  breakEnv(): Promise<void>;
}

async function harness(
  options: { progress?: string; scaled?: string[]; game?: string } = {},
): Promise<Harness> {
  const root = await tempDir("agent-session-");
  await mkdir(join(root, "env"));
  await writeFile(join(root, "env", "app.env"), `SESSION_SIGNING=${appSecret}\n`);
  await writeFile(join(root, "env", "db.env"), `POSTGRES_PASSWORD=${dbSecret}\n`);
  if (options.progress !== undefined) {
    await writeFile(join(root, "deploy-progress"), options.progress);
  }
  const recorded = filesUnder(root);
  readers.push(recorded);
  const reads = new Set<Promise<string>>();
  let envBroken = false;
  const files: RecordingFiles = {
    ...recorded,
    readFile(path) {
      const read =
        envBroken && path.startsWith("/run/opscrew/env/")
          ? Promise.reject(new Error(`EACCES: permission denied, open '${path}'`))
          : recorded.readFile(path);
      reads.add(read);
      read.then(
        () => reads.delete(read),
        () => reads.delete(read),
      );
      return read;
    },
  };
  const clock = new FakeClock();
  const engine = fakeEngine();
  engine.route("/containers/json", { json: [container("shop-app-1", "app")] });
  engine.route("/containers/shop-app-1/logs", { chunks: [] });
  const streams: Harness["streams"] = [];
  const inFlight = { logs: 0, inspect: 0 };
  const peaks = { logs: 0, inspect: 0 };
  const transport: EngineTransport = {
    async request(method, path, signal) {
      calls.push({ method, path });
      // Docker's events: a stream with none, which the tests here don't look at.
      if (path.startsWith("/events?")) return { status: 200, body: new FakeLogFeed().read(signal) };
      if (query(path).get("follow") === "1") {
        const feed = new FakeLogFeed();
        streams.push({ path, feed });
        return { status: 200, body: feed.read(signal) };
      }
      const kind = /\/logs\?/.test(path)
        ? "logs"
        : /^\/containers\/[^/?]+\/json/.test(path)
          ? "inspect"
          : undefined;
      if (kind === undefined) return engine.request(method, path, signal);
      inFlight[kind] += 1;
      peaks[kind] = Math.max(peaks[kind], inFlight[kind]);
      const response = await engine.request(method, path, signal);
      return {
        ...response,
        body: (async function* () {
          try {
            for await (const chunk of response.body) {
              // Docker takes a turn per chunk, so calls in flight at once overlap.
              await new Promise((resolve) => setImmediate(resolve));
              yield chunk;
            }
          } finally {
            inFlight[kind] -= 1;
          }
        })(),
      };
    },
  };
  const docker = dockerApi({ transport, project: "shop", services: SERVICES });
  const redaction = new EnvRedaction(files, token);
  await redaction.refresh();
  const connection = new FakeConnection();
  connections.push(connection);
  const handlers = startSession(
    {
      config: {
        app: "shop",
        environment: "prod",
        opscrew: "0.2.13",
        project: "shop",
        services: SERVICES,
        ...(options.scaled !== undefined && { scaled: options.scaled }),
        ...(options.game !== undefined && { game: options.game }),
      },
      agentVersion: "1.0.0",
      docker,
      hostMemory: () => ({ total: 3915.84 * MB, available: 1204.5 * MB }),
      redaction,
      files,
      clock,
      limiter: new EventLimiter(),
    },
    connection,
  );
  const messages = () => connection.messages();
  return {
    root,
    files: recorded,
    clock,
    engine,
    streams,
    peaks,
    connection,
    message: (value) => handlers.message({ kind: "text", text: JSON.stringify(value) }),
    incoming: (incoming) => handlers.message(incoming),
    drained: () => handlers.drained(),
    close: () => handlers.closed(),
    messages,
    of: (id) => messages().filter((m) => "id" in m && m.id === id),
    idle: async () => {
      while (reads.size > 0) await Promise.allSettled([...reads]);
      // Then the queue's turn, for what the read sent.
      await new Promise((resolve) => setImmediate(resolve));
    },
    breakEnv: async () => {
      envBroken = true;
      await writeFile(join(root, "env", "app.env"), `SESSION_SIGNING=${appSecret}\nMORE=1\n`);
    },
  };
}

function container(
  name: string,
  service: string,
  options: { state?: string; created?: number; image?: string } = {},
) {
  return {
    Names: [`/${name}`],
    Image: options.image ?? "ghcr.io/example/shop:1.4.0",
    Created: options.created ?? 1764150000,
    State: options.state ?? "running",
    Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service },
  };
}

function query(path: string): URLSearchParams {
  return new URL(path, "http://docker").searchParams;
}

/** Docker's timestamp `second` seconds after {@link BASE}, with `nanos`. */
function stamp(second: number, nanos = 0): string {
  return `${new Date(BASE + second * 1000).toISOString().slice(0, 19)}.${String(nanos).padStart(9, "0")}Z`;
}

/** One line as Docker sends it with `timestamps=1`. */
function frame(ts: string, text: string, stream: 1 | 2 = 1): Uint8Array {
  return muxFrame(stream, `${ts} ${text}\n`);
}

/** `count` lines in one chunk, at `second(i)` with `i` nanoseconds. */
function burst(count: number, second: (i: number) => number, text = "line"): Uint8Array {
  return Buffer.concat(
    Array.from({ length: count }, (_, i) => frame(stamp(second(i), i), `${text} ${i}`)),
  );
}

async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error("not yet");
    },
    { timeout: 3000, interval: 5 },
  );
}

function lines(messages: AgentMessage[]): string[] {
  return messages.flatMap((m) => (m.type === "log" ? [m.line] : []));
}

function finished(h: Harness, id: string): boolean {
  return h.of(id).some((m) => m.type === "end" || m.type === "error");
}

function last(h: Harness, id: string): AgentMessage | undefined {
  return h.of(id).at(-1);
}

function droppedCount(messages: AgentMessage[]): number {
  return messages.reduce((sum, m) => sum + (m.type === "dropped" ? m.count : 0), 0);
}

/** Docker's inspect of a running container whose own environment is `env`. */
function inspectAnswer(env: readonly string[]) {
  return {
    RestartCount: 0,
    State: { StartedAt: "2026-11-26T09:00:00Z" },
    HostConfig: { Memory: 0 },
    Config: { Env: env },
  };
}

/** The leak check: no secret in anything the session sent. */
function expectNoLeak(h: Harness): void {
  for (const text of h.connection.sent) {
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  }
}

/** A `.deploy-progress` line. */
function progressLine(run: string, step: string, state: string, at: string): string {
  return `${run}\t${step}\t${state}\t${at}\n`;
}

/** `ms` as the deploy writes it: whole seconds, in UTC. */
function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

describe("hello", () => {
  it("goes first, from the environment, with no id", async () => {
    const h = await harness();
    expect(h.messages()[0]).toEqual({
      v: 1,
      type: "hello",
      agent: "1.0.0",
      app: "shop",
      environment: "prod",
      opscrew: "0.2.13",
      services: SERVICES,
    });
    expectNoLeak(h);
  });
});

describe("status", () => {
  it("has one entry per offered service, from its newest container, missing without one", async () => {
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [
        container("shop-app-1", "app", { created: 100, image: "ghcr.io/example/shop:1.3.0" }),
        container("shop-app-2", "app", { created: 200 }),
        container("shop-worker-1", "worker", { state: "exited" }),
      ],
    });
    h.engine.route("/containers/shop-app-2/json", {
      json: {
        RestartCount: 2,
        State: { StartedAt: "2026-11-26T09:00:01.5Z", Health: { Status: "healthy" } },
        HostConfig: { Memory: 256 * MB },
        Config: { Env: [`SESSION_SIGNING=${appSecret}`, `TOKEN=${token}`] },
      },
    });
    h.engine.route("/containers/shop-app-2/stats", {
      json: {
        memory_stats: { usage: 100 * MB },
        networks: {
          eth0: { rx_bytes: 5000, rx_packets: 40, tx_bytes: 70_000, tx_packets: 60 },
          eth1: { rx_bytes: 1, rx_packets: 1, tx_bytes: 0, tx_packets: 0 },
        },
      },
    });
    h.engine.route("/containers/shop-worker-1/json", {
      json: {
        RestartCount: 0,
        State: { StartedAt: "0001-01-01T00:00:00Z" },
        HostConfig: { Memory: 0 },
      },
    });
    h.engine.route("/containers/shop-worker-1/stats", { json: { memory_stats: {} } });

    h.message({ v: 1, type: "status", id: "s1" });
    await until(() => finished(h, "s1") || h.of("s1").length > 0);

    expect(h.of("s1")).toEqual([
      {
        v: 1,
        type: "status",
        id: "s1",
        at: "2026-11-26T10:00:00.000Z",
        services: [
          {
            name: "app",
            state: "running",
            health: "healthy",
            restarts: 2,
            startedAt: "2026-11-26T09:00:01.5Z",
            memoryMb: 100,
            memoryLimitMb: 256,
            image: "ghcr.io/example/shop:1.4.0",
            network: { rxBytes: 5001, txBytes: 70_000 },
          },
          // Docker has no network figure for it: unknown, never zero.
          {
            name: "worker",
            state: "exited",
            restarts: 0,
            memoryMb: 0,
            image: "ghcr.io/example/shop:1.4.0",
          },
          { name: "cron", state: "missing", restarts: 0, memoryMb: 0, image: "" },
        ],
        host: { memoryMb: 3915.8, memoryAvailableMb: 1204.5 },
      },
    ]);
    expect(h.engine.calls.some((call) => call.path.startsWith("/containers/shop-app-1/"))).toBe(
      false,
    );
    expectNoLeak(h);
  });

  it("reports a container removed since the listing (Docker's 404) as missing", async () => {
    const h = await harness();
    h.engine.route("/containers/json", { json: [container("shop-worker-1", "worker")] });

    h.message({ v: 1, type: "status", id: "s1" });
    await until(() => h.of("s1").length > 0);

    const [reply] = h.of("s1");
    expect(reply?.type).toBe("status");
    expect(reply?.type === "status" && reply.services.map((s) => [s.name, s.state])).toEqual([
      ["app", "missing"],
      ["worker", "missing"],
      ["cron", "missing"],
    ]);
    expectNoLeak(h);
  });
});

describe("status of an app that scales (feature 100)", () => {
  /** The status reply's services with only their scaling fields. */
  async function scaling(h: Harness, id: string) {
    h.message({ v: 1, type: "status", id });
    await until(() => h.of(id).length > 0);
    const [reply] = h.of(id);
    if (reply?.type !== "status") throw new Error("no status");
    return reply.services.map(({ name, state, running, stoppedByAutoscaling }) => ({
      name,
      state,
      running,
      stoppedByAutoscaling,
    }));
  }

  it("counts each service's running containers and names a planned stop", async () => {
    const h = await harness({ scaled: ["app", "worker"] });
    await mkdir(join(h.root, "active-workers"));
    const list = join(h.root, "active-workers", "worker");
    const inspected = {
      json: { RestartCount: 0, State: { StartedAt: iso(BASE) }, HostConfig: { Memory: 0 } },
    };
    for (const name of ["shop-app-1", "shop-worker-1", "shop-worker-2"]) {
      h.engine.route(`/containers/${name}/json`, inspected);
      h.engine.route(`/containers/${name}/stats`, { json: { memory_stats: {} } });
    }
    const workers = (...states: string[]) =>
      h.engine.route("/containers/json", {
        json: [
          container("shop-app-1", "app"),
          ...states.map((state, i) => container(`shop-worker-${i + 1}`, "worker", { state })),
        ],
      });
    const app = { name: "app", state: "running", running: 1 };
    const cron = { name: "cron", state: "missing", running: 0 };

    // No list yet: every copy runs, and nothing is claimed.
    workers("running", "running");
    expect(await scaling(h, "s1")).toEqual([
      app,
      { name: "worker", state: "running", running: 2 },
      cron,
    ]);
    // The stop is sent, and one container still finishes its job.
    await writeFile(list, "");
    workers("exited", "running");
    expect((await scaling(h, "s2"))[1]).toMatchObject({ running: 1, stoppedByAutoscaling: true });
    workers("exited", "exited");
    expect((await scaling(h, "s3"))[1]).toEqual({
      name: "worker",
      state: "exited",
      running: 0,
      stoppedByAutoscaling: true,
    });
    // Its container is gone.
    workers();
    expect((await scaling(h, "s4"))[1]).toEqual({
      name: "worker",
      state: "missing",
      running: 0,
      stoppedByAutoscaling: true,
    });
    // It should run here, and doesn't.
    await writeFile(list, "app\nw-2\n");
    workers("restarting", "exited");
    expect((await scaling(h, "s5"))[1]).toMatchObject({ running: 0, stoppedByAutoscaling: false });
    // Half-written.
    await writeFile(list, "ap");
    expect((await scaling(h, "s6"))[1]?.stoppedByAutoscaling).toBeUndefined();
    expectNoLeak(h);
  });

  it("describes the next container when the newest went since the listing", async () => {
    const h = await harness({ scaled: ["app"] });
    // Docker answers 404 for the newer one.
    h.engine.route("/containers/json", {
      json: [
        container("shop-app-1", "app", { created: 100 }),
        container("shop-app-2", "app", { created: 200 }),
      ],
    });
    h.engine.route("/containers/shop-app-1/json", {
      json: { RestartCount: 0, State: { StartedAt: iso(BASE) }, HostConfig: { Memory: 0 } },
    });
    h.engine.route("/containers/shop-app-1/stats", { json: { memory_stats: {} } });
    expect((await scaling(h, "s1"))[0]).toEqual({ name: "app", state: "running", running: 1 });
  });

  it("reads no list for a service that doesn't scale", async () => {
    const h = await harness({ scaled: ["app"] });
    await mkdir(join(h.root, "active-workers"));
    await writeFile(join(h.root, "active-workers", "worker"), "");
    h.engine.route("/containers/json", { json: [] });
    expect((await scaling(h, "s1"))[1]).toEqual({ name: "worker", state: "missing", running: 0 });
    expect(h.files.opened).not.toContain("/run/opscrew/active-workers/worker");
  });
});

describe("logs", () => {
  it("without follow sends the tail, oldest first, then end done", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), "listening on :3000"), frame(stamp(2), "slow query", 2)],
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(h.of("t1")).toEqual([
      {
        v: 1,
        type: "log",
        id: "t1",
        service: "app",
        ts: stamp(1),
        stream: "stdout",
        line: "listening on :3000",
      },
      {
        v: 1,
        type: "log",
        id: "t1",
        service: "app",
        ts: stamp(2),
        stream: "stderr",
        line: "slow query",
      },
      { v: 1, type: "end", id: "t1", reason: "done" },
    ]);
    const logs = h.engine.calls.find((call) => call.path.includes("/logs"));
    expect(Object.fromEntries(query(logs?.path ?? ""))).toMatchObject({
      tail: String(DEFAULT_TAIL + 2),
      follow: "0",
    });
    expectNoLeak(h);
  });

  it("masks a secret among a game's start parameters in the game's own lines only", async () => {
    const line = "run ./game -port 1 -adminpassword sesame1";
    for (const [game, shown] of [
      ["app", "run ./game -port 1 -adminpassword [REDACTED]"],
      ["worker", line],
      [undefined, line],
    ] as const) {
      const h = await harness({ ...(game && { game }) });
      h.engine.route("/containers/shop-app-1/json", { json: inspectAnswer([]) });
      h.engine.route("/containers/shop-app-1/logs", {
        chunks: [muxFrame(1, `2026-11-26T09:59:59.000000000Z ${line}\n`)],
      });
      h.message({ v: 1, type: "logs", id: "t1", service: "app" });
      await until(() => finished(h, "t1"));
      expect(lines(h.of("t1"))).toEqual([shown]);
      h.close();
    }
  });

  it("masks them too in the lines of a container whose own GAMESERVER is set, and only there", async () => {
    const line = "run ./game -port 1 -adminpassword sesame1";
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [container("shop-app-1", "app"), container("shop-worker-1", "worker")],
    });
    for (const [name, env] of [
      ["shop-app-1", ["GAMESERVER=pzserver"]],
      ["shop-worker-1", ["NODE_ENV=production"]],
    ] as const) {
      h.engine.route(`/containers/${name}/json`, { json: inspectAnswer(env) });
      h.engine.route(`/containers/${name}/logs`, { chunks: [frame(stamp(1), line)] });
    }

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    h.message({ v: 1, type: "logs", id: "t2", service: "worker" });
    await until(() => finished(h, "t1") && finished(h, "t2"));

    expect(lines(h.of("t1"))).toEqual(["run ./game -port 1 -adminpassword [REDACTED]"]);
    expect(lines(h.of("t2"))).toEqual([line]);
    expectNoLeak(h);
  });

  it("masks them when a deploy puts a game behind the name between the two looks", async () => {
    const h = await harness();
    h.engine.route("/containers/json", { json: [container("shop-app-1", "app")] });
    h.engine.route("/containers/shop-app-1/json", { json: inspectAnswer([]) });
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), "run ./game -port 1 -adminpassword sesame1")],
    });
    const request = h.engine.request.bind(h.engine);
    h.engine.request = (method, path, signal) => {
      if (path.startsWith("/containers/shop-app-1/logs")) {
        const answer = { json: inspectAnswer(["GAMESERVER=pzserver"]) };
        h.engine.route("/containers/shop-app-1/json", answer);
      }
      return request(method, path, signal);
    };

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["run ./game -port 1 -adminpassword [REDACTED]"]);
  });

  it("masks them as a game's in the lines of a container Docker no longer finds", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/json", {
      status: 404,
      json: { message: "No such container" },
    });
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), "run ./game -port 1 -adminpassword sesame1")],
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["run ./game -port 1 -adminpassword [REDACTED]"]);
  });

  it("answers unavailable, with no line, when Docker can't say whether a container runs a game", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), "run ./game -adminpassword sesame1")],
    });
    h.engine.route("/containers/shop-app-1/json", { status: 500, json: { message: "busy" } });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual([]);
    expect(last(h, "t1")).toMatchObject({ type: "error", code: "unavailable" });
    expectNoLeak(h);
  });

  it("merges several containers' tails by ts, the tail counting across them", async () => {
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [container("shop-app-1", "app"), container("shop-app-2", "app")],
    });
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [1, 3, 5].map((s) => frame(stamp(s), `one ${s}`)),
    });
    h.engine.route("/containers/shop-app-2/logs", {
      chunks: [2, 4, 6].map((s) => frame(stamp(s), `two ${s}`)),
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 4, since: "10m" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["one 3", "two 4", "one 5", "two 6"]);
    const sent = h.engine.calls
      .filter((call) => call.path.includes("/logs"))
      .map((c) => query(c.path));
    expect(sent.map((q) => q.get("tail"))).toEqual(["6", "6"]);
    expect(sent[0]?.get("since")).toBe(String(Math.floor(h.clock.now() / 1000) - 600));
    expectNoLeak(h);
  });

  it("skips a container removed since the listing (Docker's 404 on its logs) in a tail", async () => {
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [container("shop-app-1", "app"), container("shop-app-2", "app")],
    });
    h.engine.route("/containers/shop-app-1/logs", { chunks: [frame(stamp(1), "still here")] });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["still here"]);
    expect(last(h, "t1")).toEqual({ v: 1, type: "end", id: "t1", reason: "done" });
    expect(h.engine.calls.some((call) => call.path.startsWith("/containers/shop-app-2/logs"))).toBe(
      true,
    );
    expectNoLeak(h);
  });

  it("gives Docker an RFC 3339 since as Unix seconds", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "t1", service: "app", since: "2026-11-26T09:30:00Z" });
    await until(() => finished(h, "t1"));

    const logs = h.engine.calls.find((call) => call.path.includes("/logs"));
    expect(query(logs?.path ?? "").get("since")).toBe(
      String(Date.parse("2026-11-26T09:30:00Z") / 1000),
    );
    expectNoLeak(h);
  });

  it("with follow sends the tail, then new lines, until cancel", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [frame(stamp(1), "before")] });

    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);
    const stream = h.streams[0];
    expect(query(stream?.path ?? "").get("since")).toBe(
      String(Math.floor(h.clock.now() / 1000) - 1),
    );
    // The tail's newest line comes again on the followed stream: it is sent once.
    stream?.feed.write(frame(stamp(1), "before"));
    stream?.feed.write(frame(stamp(2), `after ${appSecret}`));
    await until(() => lines(h.of("f1")).length === 2);
    h.message({ v: 1, type: "cancel", id: "f1" });
    h.message({ v: 1, type: "cancel", id: "unknown" });
    await until(() => finished(h, "f1"));

    expect(lines(h.of("f1"))).toEqual(["before", "after [REDACTED:SESSION_SIGNING]"]);
    expect(last(h, "f1")).toEqual({ v: 1, type: "end", id: "f1", reason: "cancelled" });
    expect(h.of("unknown")).toEqual([]);
    expectNoLeak(h);
  });

  it("masks a key the app prints over several lines, each container's own, as its lines come", async () => {
    const body = fakeSecret("private-key-pem", "session").split("\n").slice(1, -1);
    const full = (i: number) => body[i] as string;
    const short = `${full(0).slice(1, 22)}Q==`;
    const mark = "[REDACTED:private-key-line]";
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [container("shop-app-1", "app"), container("shop-app-2", "app")],
    });
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), full(1)), frame(stamp(9), full(2))],
    });
    h.engine.route("/containers/shop-app-2/logs", {
      chunks: [2, 3, 4, 5, 6, 7].map((s) => frame(stamp(s), `two ${s}`)),
    });

    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 2);
    const stream = h.streams.find((s) => s.path.includes("shop-app-1"));
    // Each line goes out before the next one comes.
    stream?.feed.write(frame(stamp(10), short));
    await until(() => lines(h.of("f1")).length === 9);
    stream?.feed.write(frame(stamp(11), "ready"));
    await until(() => lines(h.of("f1")).length === 10);
    h.message({ v: 1, type: "cancel", id: "f1" });
    await until(() => finished(h, "f1"));

    const two = [2, 3, 4, 5, 6, 7].map((s) => `two ${s}`);
    expect(lines(h.of("f1"))).toEqual([mark, ...two, mark, mark, "ready"]);
    expectNoLeak(h);
  });

  it("ends a follow after 30 minutes with limit", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);

    h.clock.advance(LIMITS.followMinutes * 60 * 1000 - 1);
    h.streams[0]?.feed.write(frame(stamp(5), "still here"));
    await until(() => lines(h.of("f1")).length === 1);
    expect(finished(h, "f1")).toBe(false);
    h.clock.advance(1);
    await until(() => finished(h, "f1"));

    expect(last(h, "f1")).toEqual({ v: 1, type: "end", id: "f1", reason: "limit" });
    expectNoLeak(h);
  });

  it("ends a follow with gone once every container of the service stopped", async () => {
    const h = await harness();
    h.engine.route("/containers/json", {
      json: [container("shop-app-1", "app"), container("shop-app-2", "app")],
    });
    h.engine.route("/containers/shop-app-2/logs", { chunks: [] });

    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 2);
    h.streams[0]?.feed.end();
    h.streams[1]?.feed.write(frame(stamp(3), "new copy"));
    await until(() => lines(h.of("f1")).length === 1);
    expect(finished(h, "f1")).toBe(false);
    h.streams[1]?.feed.end();
    await until(() => finished(h, "f1"));

    expect(last(h, "f1")).toEqual({ v: 1, type: "end", id: "f1", reason: "gone" });
    expectNoLeak(h);
  });

  it("refuses a fifth follow, and the four go on", async () => {
    const h = await harness();
    for (const id of ["f1", "f2", "f3", "f4"]) {
      h.message({ v: 1, type: "logs", id, service: "app", follow: true });
    }
    await until(() => h.streams.length === 4);

    h.message({ v: 1, type: "logs", id: "f5", service: "app", follow: true });
    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    // The follows reach Docker in any order; each stream feeds one of them.
    for (const stream of h.streams) stream.feed.write(frame(stamp(1), `${appSecret} goes on`));
    const follows = ["f1", "f2", "f3", "f4"];
    await until(() => finished(h, "t1") && follows.every((id) => lines(h.of(id)).length === 1));

    for (const id of follows) {
      expect(lines(h.of(id))).toEqual(["[REDACTED:SESSION_SIGNING] goes on"]);
      expect(finished(h, id)).toBe(false);
    }
    expect(h.of("f5")).toEqual([
      { v: 1, type: "error", id: "f5", code: "too_many_follows", message: REFUSALS.tooManyFollows },
    ]);
    expect(last(h, "t1")).toEqual({ v: 1, type: "end", id: "t1", reason: "done" });
    expect(h.streams).toHaveLength(4);
    expectNoLeak(h);
  });

  it("refuses an id already running, and the running request goes on", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);

    h.message({ v: 1, type: "logs", id: "f1", service: "worker" });
    h.message({ v: 1, type: "status", id: "f1" });
    h.streams[0]?.feed.write(frame(stamp(1), "goes on"));
    await until(() => lines(h.of("f1")).length === 1);

    const refusal = {
      v: 1,
      type: "error",
      id: "f1",
      code: "bad_request",
      message: REFUSALS.running,
    };
    expect(h.of("f1").filter((m) => m.type === "error")).toEqual([refusal, refusal]);
    expect(finished(h, "f1")).toBe(true); // the refusals, not an end
    expect(h.of("f1").some((m) => m.type === "end")).toBe(false);
    expectNoLeak(h);
  });

  it.each(["edge", "release", "opscrew-agent", "opscrew-agent-proxy"])(
    "answers no_such_service for %s, without asking Docker",
    async (service) => {
      const h = await harness();
      h.message({ v: 1, type: "logs", id: "x1", service, follow: true });

      expect(h.of("x1")).toEqual([
        { v: 1, type: "error", id: "x1", code: "no_such_service", message: REFUSALS.noSuchService },
      ]);
      expect(h.engine.calls).toEqual([]);
      expectNoLeak(h);
    },
  );

  it("answers unavailable when Docker fails, and keeps the connection", async () => {
    const h = await harness();
    h.engine.fail = "error";

    h.message({ v: 1, type: "status", id: "s1" });
    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1") && h.of("s1").length > 0);
    h.message({ v: 1, type: "ping", id: "p1" });

    const unavailable = (id: string) => ({
      v: 1,
      type: "error",
      id,
      code: "unavailable",
      message: REFUSALS.unavailable,
    });
    expect(h.of("s1")).toEqual([unavailable("s1")]);
    expect(h.of("t1")).toEqual([unavailable("t1")]);
    expect(h.of("p1")).toEqual([{ v: 1, type: "pong", id: "p1" }]);
    expect(h.connection.closes).toEqual([]);
    expectNoLeak(h);
  });

  it("answers unavailable when a followed stream fails, naming nothing Docker said", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);

    h.streams[0]?.feed.write(frame(stamp(1), "fine"));
    h.streams[0]?.feed.write(muxFrame(3, `error from daemon ${appSecret} ${token}`));
    await until(() => finished(h, "f1"));

    expect(lines(h.of("f1"))).toEqual(["fine"]);
    expect(last(h, "f1")).toMatchObject({ type: "error", code: "unavailable" });
    expectNoLeak(h);
  });
});

describe("the rate limit", () => {
  it("gives 200 logs and dropped counts adding up to 800 for 1,000 lines in a second, before end", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, () => 1)] });

    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 1000 });
    await until(() => finished(h, "t1"));

    const messages = h.of("t1");
    expect(lines(messages)).toEqual(Array.from({ length: 200 }, (_, i) => `line ${i}`));
    expect(droppedCount(messages)).toBe(800);
    expect(messages.at(-1)).toEqual({ v: 1, type: "end", id: "t1", reason: "done" });
    const firstDropped = messages.findIndex((m) => m.type === "dropped");
    expect(firstDropped).toBeGreaterThan(messages.findLastIndex((m) => m.type === "log"));
    expectNoLeak(h);
  });

  it("lets a tail spread over time through whole", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, (i) => i)] });

    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 1000 });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toHaveLength(1000);
    expect(droppedCount(h.of("t1"))).toBe(0);
    expectNoLeak(h);
  });

  it("holds lines out of order across streams to 200 a second too", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);

    // Docker stamps stdout and stderr apart: stderr's lines come in a second behind.
    h.streams[0]?.feed.write(
      Buffer.concat(
        Array.from({ length: 1000 }, (_, i) =>
          i % 2 === 0 ? frame(stamp(11, i), `out ${i}`) : frame(stamp(10, i), `err ${i}`, 2),
        ),
      ),
    );
    await until(() => lines(h.of("f1")).length === 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.message({ v: 1, type: "cancel", id: "f1" });
    await until(() => finished(h, "f1"));

    expect(lines(h.of("f1"))).toHaveLength(200);
    expect(droppedCount(h.of("f1"))).toBe(800);
    expectNoLeak(h);
  });

  it("sends a follow's flood at 200 lines a second, the count at most once a second", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);
    const feed = h.streams[0]?.feed;

    feed?.write(burst(1000, () => 10, `a ${appSecret}`));
    await until(() => lines(h.of("f1")).length === 200);
    expect(h.of("f1").some((m) => m.type === "dropped")).toBe(false);
    h.clock.advance(1000);
    feed?.write(burst(1000, () => 11, "b"));
    await until(() => lines(h.of("f1")).length === 400);
    h.message({ v: 1, type: "cancel", id: "f1" });
    await until(() => finished(h, "f1"));

    const messages = h.of("f1");
    expect(droppedCount(messages)).toBe(1600);
    expect(
      messages.filter((m) => m.type === "dropped").map((m) => m.type === "dropped" && m.count),
    ).toEqual([800, 800]);
    expect(messages.at(-1)).toEqual({ v: 1, type: "end", id: "f1", reason: "cancelled" });
    expectNoLeak(h);
  });
});

describe("turns", () => {
  it("reads 20 tails and 5 status replies one at a time, while a follow goes on alone", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [frame(stamp(1), "tail line")] });
    h.engine.route("/containers/shop-app-1/json", {
      json: {
        RestartCount: 0,
        State: { StartedAt: "2026-11-26T09:00:00Z" },
        HostConfig: { Memory: 0 },
      },
    });
    h.engine.route("/containers/shop-app-1/stats", { json: { memory_stats: { usage: MB } } });
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);

    const tails = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const statuses = tails.filter((_, i) => i % 4 === 0).map((id) => `s${id}`);
    for (const id of tails) {
      h.message({ v: 1, type: "logs", id, service: "app" });
      if (statuses.includes(`s${id}`)) h.message({ v: 1, type: "status", id: `s${id}` });
    }
    h.streams[0]?.feed.write(frame(stamp(2), "followed"));
    await until(
      () =>
        tails.every((id) => finished(h, id)) &&
        statuses.every((id) => h.of(id).length > 0) &&
        lines(h.of("f1")).length === 2,
    );

    expect(h.peaks).toEqual({ logs: 1, inspect: 1 });
    for (const id of tails) {
      expect(lines(h.of(id))).toEqual(["tail line"]);
      expect(last(h, id)).toEqual({ v: 1, type: "end", id, reason: "done" });
    }
    for (const id of statuses) expect(h.of(id)).toMatchObject([{ type: "status" }]);
    expect(lines(h.of("f1"))).toEqual(["tail line", "followed"]);
    expect(finished(h, "f1")).toBe(false);
    expectNoLeak(h);
  });
});

describe("a slow dashboard", () => {
  it("sends a tail at the connection's pace, in order, then end", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, (i) => i)] });
    h.connection.full = true;

    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 1000 });
    await until(() => lines(h.of("t1")).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lines(h.of("t1"))).toHaveLength(1);

    h.connection.full = false;
    h.drained();
    await until(() => finished(h, "t1"));
    expect(lines(h.of("t1"))).toEqual(Array.from({ length: 1000 }, (_, i) => `line ${i}`));
    expect(last(h, "t1")).toEqual({ v: 1, type: "end", id: "t1", reason: "done" });
    expectNoLeak(h);
  });

  it("sends a follow's end cancelled while the connection is full once it drained", async () => {
    const h = await harness();
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    await until(() => h.streams.length === 1);
    h.connection.full = true;
    h.streams[0]?.feed.write(frame(stamp(2), "sent"));
    await until(() => lines(h.of("f1")).length === 1);
    // This line waits for room, and the cancel comes while it waits.
    h.streams[0]?.feed.write(frame(stamp(3), "waiting"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.message({ v: 1, type: "cancel", id: "f1" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.of("f1")).toHaveLength(1);

    h.connection.full = false;
    h.drained();
    await until(() => finished(h, "f1"));
    expect(lines(h.of("f1"))).toEqual(["sent"]);
    expect(last(h, "f1")).toEqual({ v: 1, type: "end", id: "f1", reason: "cancelled" });
  });

  it("wakes a request waiting for room when the connection closes, and sends nothing more", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, (i) => i)] });
    h.connection.full = true;
    h.message({ v: 1, type: "logs", id: "f1", service: "app", tail: 1000, follow: true });
    await until(() => lines(h.of("f1")).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sent = h.connection.sent.length;

    h.close();
    // The follow's 30-minute timer goes once the request woke and stopped.
    await until(() => h.clock.pending === 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.connection.sent).toHaveLength(sent);
    expect(h.streams).toEqual([]);
  });
});

describe("pings", () => {
  it("answers a ping at once while the connection is full", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, (i) => i)] });
    h.connection.full = true;
    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 1000 });
    await until(() => lines(h.of("t1")).length === 1);

    h.message({ v: 1, type: "ping", id: "p1" });
    expect(h.messages().at(-1)).toEqual({ v: 1, type: "pong", id: "p1" });
    expect(lines(h.of("t1"))).toHaveLength(1);

    h.connection.full = false;
    h.drained();
    await until(() => finished(h, "t1"));
    expect(lines(h.of("t1"))).toHaveLength(1000);
  });

  it("answers a ping during a flood before the queued lines", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", { chunks: [burst(1000, (i) => i)] });
    let pinged = false;
    h.connection.onSend = (text) => {
      if (pinged || !text.includes('"type":"log"')) return;
      pinged = true;
      // Read from the socket between two turns of the queue.
      setImmediate(() => h.message({ v: 1, type: "ping", id: "p1" }));
    };

    h.message({ v: 1, type: "logs", id: "t1", service: "app", tail: 1000 });
    await until(() => finished(h, "t1"));

    const types = h.messages().map((m) => ("id" in m ? m.id : m.type));
    const pong = types.indexOf("p1");
    expect(pong).toBeGreaterThan(0);
    expect(types.slice(pong + 1).filter((id) => id === "t1").length).toBeGreaterThan(900);
    expectNoLeak(h);
  });
});

describe("size", () => {
  it("cuts a line that would pass 64 KiB, ending with …", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [
        frame(stamp(1), `${appSecret} ${"é".repeat(40_000)}😀${"x".repeat(30_000)} ${token}`),
      ],
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    const [line] = lines(h.of("t1"));
    expect(line?.startsWith("[REDACTED:SESSION_SIGNING] éé")).toBe(true);
    expect(line?.endsWith(CUT_MARK)).toBe(true);
    for (const text of h.connection.sent) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(LIMITS.messageBytes);
    }
    expectNoLeak(h);
  });
});

describe("redaction", () => {
  it("never sends a value of app.env, of db.env or the token, in lines or in Docker's errors", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/json", { json: inspectAnswer([]) });
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [
        frame(stamp(1), `app ${appSecret}`),
        frame(stamp(2), `db password=${dbSecret}`, 2),
        frame(stamp(3), `Authorization: Bearer ${token}`),
      ],
    });
    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));
    h.engine.route("/containers/json", {
      status: 500,
      json: { message: `listing failed for ${appSecret} with ${token}` },
    });
    h.message({ v: 1, type: "status", id: "s1" });
    await until(() => h.of("s1").length > 0);

    expect(lines(h.of("t1"))).toEqual([
      "app [REDACTED:SESSION_SIGNING]",
      "db password=[REDACTED:POSTGRES_PASSWORD]",
      "Authorization: Bearer [REDACTED:OPSCREW_AGENT_TOKEN]",
    ]);
    expect(h.of("s1")).toMatchObject([{ type: "error", code: "unavailable" }]);
    expectNoLeak(h);
  });

  it("answers unavailable without reading Docker once an env file can't be read", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), `app ${appSecret}`)],
    });
    await h.breakEnv();

    const ids = ["t1", "f1", "s1"];
    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    h.message({ v: 1, type: "logs", id: "f1", service: "app", follow: true });
    h.message({ v: 1, type: "status", id: "s1" });
    await until(() => ids.every((id) => h.of(id).length > 0));

    for (const id of ids) {
      expect(h.of(id)).toEqual([
        { v: 1, type: "error", id, code: "unavailable", message: REFUSALS.unmasked },
      ]);
    }
    expect(h.messages().some((m) => m.type === "log")).toBe(false);
    expect(h.engine.calls).toEqual([]);
    expect(h.streams).toEqual([]);
    expect(REFUSALS.unmasked).not.toMatch(/\/run|app\.env/);
    expectNoLeak(h);
  });

  it("masks a secret Docker split between two parts of a line", async () => {
    const h = await harness();
    const at = Math.floor(appSecret.length / 2);
    const [head, rest] = [appSecret.slice(0, at), appSecret.slice(at)];
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [
        muxFrame(1, `${stamp(1)} signing ${head}`),
        muxFrame(1, `${stamp(1)} ${rest} done\n`),
      ],
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["signing [REDACTED:SESSION_SIGNING] done"]);
    for (const text of h.connection.sent) {
      expect(text).not.toContain(head);
      expect(text).not.toContain(rest);
    }
    expectNoLeak(h);
  });

  it("sends no part of a value the cap on a joined line cut", async () => {
    const h = await harness();
    // Longer than its placeholder, so the masked line is short enough to reach the cap's end.
    const key = Array.from({ length: 4 }, (_, i) =>
      fakeSecret("generic-password", `key-${i}`),
    ).join("");
    await writeFile(join(h.root, "env", "keys.env"), `KEY=${key}\n`);
    const held = 2 * LIMITS.messageBytes;
    expect(held % key.length).toBeGreaterThan(0);
    // Docker's 16 KiB parts of one line of copies of the key, past the cap.
    const text = key.repeat(Math.ceil(held / key.length) + 2);
    const part = 16 * 1024;
    const parts: Uint8Array[] = [];
    for (let at = 0; at < text.length; at += part) {
      const newline = at + part >= text.length ? "\n" : "";
      parts.push(muxFrame(1, `${stamp(1, at)} ${text.slice(at, at + part)}${newline}`));
    }
    h.engine.route("/containers/shop-app-1/logs", { chunks: parts });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual(["[REDACTED:KEY]".repeat(Math.floor(held / key.length))]);
    for (const sent of h.connection.sent) expect(sent).not.toContain(key.slice(0, 8));
    expectNoLeak(h);
  });

  it("masks app.env's new value once the file changed", async () => {
    const h = await harness();
    const rotated = fakeSecret("generic-password", "rotated");
    const file = join(h.root, "env", "app.env");
    await writeFile(file, `SESSION_SIGNING=${rotated}\n`);
    await utimes(file, new Date("2026-11-26T11:00:00Z"), new Date("2026-11-26T11:00:00Z"));
    h.engine.route("/containers/shop-app-1/logs", {
      chunks: [frame(stamp(1), `new ${rotated}`), frame(stamp(2), `old ${appSecret}`)],
    });

    h.message({ v: 1, type: "logs", id: "t1", service: "app" });
    await until(() => finished(h, "t1"));

    expect(lines(h.of("t1"))).toEqual([
      "new [REDACTED:SESSION_SIGNING]",
      "old [REDACTED:SESSION_SIGNING]",
    ]);
    for (const text of h.connection.sent) expect(text).not.toContain(rotated);
    expectNoLeak(h);
  });
});

describe("bad input", () => {
  it("answers a binary or malformed message with bad_request, and keeps the connection", async () => {
    const h = await harness();

    h.incoming({ kind: "binary" });
    // The client hands the session the text it decoded, malformed UTF-8 included.
    h.incoming({ kind: "text", text: Buffer.from([0xff, 0xfe, 0x7b]).toString("utf8") });
    h.message({ v: 1, type: "shell", id: "x1", command: "rm -rf /" });
    h.message({ v: 2, type: "ping", id: "x2" });
    h.message({ v: 1, type: "logs", id: "x3", service: "app", tail: LIMITS.tail + 1 });
    h.message({ v: 1, type: "ping", id: "p1" });

    const errors = h.messages().filter((m) => m.type === "error");
    expect(errors.map((m) => [m.type === "error" && m.code, "id" in m ? m.id : undefined])).toEqual(
      [
        ["bad_request", undefined],
        ["bad_request", undefined],
        ["unknown_type", "x1"],
        ["unsupported_version", "x2"],
        ["bad_request", "x3"],
      ],
    );
    expect(errors[0]).toEqual({
      v: 1,
      type: "error",
      code: "bad_request",
      message: BINARY_REFUSAL,
    });
    expect(h.of("p1")).toEqual([{ v: 1, type: "pong", id: "p1" }]);
    expect(h.connection.closes).toEqual([]);
    expect(h.engine.calls).toEqual([]);
    expectNoLeak(h);
  });
});

describe("deploy progress", () => {
  it("sends a line appended to .deploy-progress within the next poll", async () => {
    const h = await harness({ progress: "" });
    await h.idle();
    await appendFile(
      join(h.root, "deploy-progress"),
      progressLine("1234567890", "upload", "running", iso(h.clock.now())),
    );
    await h.idle();
    expect(h.messages().filter((m) => m.type === "deploy")).toEqual([]);

    h.clock.advance(1000);
    await until(() => h.messages().some((m) => m.type === "deploy"));

    expect(h.messages().filter((m) => m.type === "deploy")).toEqual([
      {
        v: 1,
        type: "deploy",
        deploy: "1234567890",
        step: "upload",
        state: "running",
        at: iso(h.clock.now() - 1000),
      },
    ]);
    expectNoLeak(h);
  });

  it("skips a malformed line, and waits for a line still being written", async () => {
    const h = await harness({ progress: "" });
    await h.idle();
    const at = iso(h.clock.now());
    const file = join(h.root, "deploy-progress");
    await appendFile(
      file,
      [
        "garbage\n",
        progressLine("12x", "upload", "running", at),
        progressLine("12", "deploy", "running", at),
        progressLine("12", "upload", "started", at),
        progressLine("12", "upload", "running", "2026-11-26 10:00:00"),
        progressLine("12", "upload", "running", at),
        `12\tstart\trunning\t${at}`,
      ].join(""),
    );
    h.clock.advance(1000);
    await until(() => h.messages().some((m) => m.type === "deploy"));
    await h.idle();
    await appendFile(file, "\n");
    h.clock.advance(1000);
    await until(() => h.messages().filter((m) => m.type === "deploy").length === 2);

    expect(
      h
        .messages()
        .flatMap((m) => (m.type === "deploy" ? [`${m.deploy} ${m.step} ${m.state}`] : [])),
    ).toEqual(["12 upload running", "12 start running"]);
    expectNoLeak(h);
  });

  it("sends every line of the newest deploy again on a new connection, in order, when it ended under an hour ago", async () => {
    const now = Date.parse("2026-11-26T10:00:00Z");
    const older = [
      progressLine("100", "upload", "running", iso(now - 5 * 3600_000)),
      progressLine("100", "switch", "done", iso(now - 5 * 3600_000)),
    ];
    const newest = [
      progressLine("200", "upload", "running", iso(now - 90 * 60_000)),
      progressLine("200", "release", "running", iso(now - 80 * 60_000)),
      progressLine("200", "start", "running", iso(now - 40 * 60_000)),
      progressLine("200", "switch", "failed", iso(now - 30 * 60_000)),
    ];
    const h = await harness({ progress: [...older, ...newest].join("") });
    await until(() => h.messages().filter((m) => m.type === "deploy").length === 4);

    expect(h.messages()[0]?.type).toBe("hello");
    expect(
      h
        .messages()
        .flatMap((m) => (m.type === "deploy" ? [`${m.deploy} ${m.step} ${m.state}`] : [])),
    ).toEqual([
      "200 upload running",
      "200 release running",
      "200 start running",
      "200 switch failed",
    ]);
    expectNoLeak(h);
  });

  it("sends none again when the newest deploy started and ended over an hour ago", async () => {
    const now = Date.parse("2026-11-26T10:00:00Z");
    const h = await harness({
      progress: [
        progressLine("200", "upload", "running", iso(now - 3 * 3600_000)),
        progressLine("200", "switch", "done", iso(now - 61 * 60_000)),
      ].join(""),
    });
    await h.idle();
    h.clock.advance(1000);
    await h.idle();

    expect(h.files.opened.filter((path) => path === "/run/opscrew/deploy-progress")).toHaveLength(
      2,
    );
    expect(h.messages().filter((m) => m.type === "deploy")).toEqual([]);
    expectNoLeak(h);
  });

  it("reads a shorter file as a new deploy, from its start", async () => {
    const now = Date.parse("2026-11-26T10:00:00Z");
    const h = await harness({
      progress: [
        progressLine("300", "upload", "running", iso(now - 120_000)),
        progressLine("300", "start", "running", iso(now - 60_000)),
        progressLine("300", "switch", "done", iso(now - 30_000)),
      ].join(""),
    });
    await until(() => h.messages().filter((m) => m.type === "deploy").length === 3);

    await writeFile(
      join(h.root, "deploy-progress"),
      progressLine("301", "upload", "running", iso(now)),
    );
    h.clock.advance(1000);
    await until(() => h.messages().filter((m) => m.type === "deploy").length === 4);

    expect(h.messages().at(-1)).toMatchObject({ type: "deploy", deploy: "301", step: "upload" });
    expectNoLeak(h);
  });
});

describe("across this file", () => {
  it("the fake Docker API saw only GET, the session read only under /run/opscrew/, and no message passed 64 KiB", () => {
    expect(calls.length).toBeGreaterThan(30);
    expect(new Set(calls.map((call) => call.method))).toEqual(new Set(["GET"]));
    const paths = readers.flatMap((files) => files.opened);
    expect(paths.length).toBeGreaterThan(30);
    for (const path of paths) expect(path.startsWith("/run/opscrew/")).toBe(true);
    const sent = connections.flatMap((connection) => connection.sent);
    expect(sent.length).toBeGreaterThan(1000);
    for (const text of sent) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(LIMITS.messageBytes);
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    }
  });
});
