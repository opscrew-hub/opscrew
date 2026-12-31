import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { dockerApi } from "../docker/api";
import { type FakeEngine, FakeLogFeed, fakeEngine, muxFrame } from "../docker/fake";
import { type AgentMessage, AgentMessageSchema, LIMITS } from "../protocol";
import { EventLimiter } from "./events";
import { FakeClock, FakeConnection, filesUnder } from "./fakes";
import { EnvRedaction } from "./redaction";
import { startSession } from "./session";
import { splitOutput } from "./telemetry";

const SERVICES = ["app", "worker"];
const token = fakeSecret("generic-password", "agent-token");
const appSecret = fakeSecret("generic-password", "app-env");
const SECRETS = [token, appSecret];
/** The end of a key printed over several lines, its last one short. */
const keyBody = fakeSecret("private-key-pem", "telemetry").split("\n").slice(2, 4);
const KEY_LINES = [...keyBody, `${keyBody[0]?.slice(1, 22)}Q==`];
const KEY_MARKS = KEY_LINES.map(() => "[REDACTED:private-key-line]");
/** When the fake clock starts. */
const START = Date.parse("2026-11-26T10:00:00Z");

/** Every connection of this file, for the checks at its end. */
const connections: FakeConnection[] = [];

type Of<T extends AgentMessage["type"]> = Extract<AgentMessage, { type: T }>;

interface Harness {
  root: string;
  clock: FakeClock;
  engine: FakeEngine;
  /** Docker's event stream, which the test writes to. */
  events: FakeLogFeed;
  limiter: EventLimiter;
  messages(): AgentMessage[];
  of<T extends AgentMessage["type"]>(type: T): Of<T>[];
  /** Appends `.deploy-progress` lines and lets the follower poll them. */
  progress(...lines: [run: string, step: string, state: string, at: number][]): Promise<void>;
  /** Docker sends one event of `name`'s container, at the clock's time. */
  event(action: string, name: string, extra?: Record<string, string>): void;
  close(): void;
}

async function harness(
  options: {
    limiter?: EventLimiter;
    output?: string;
    scaled?: string[];
    start?: number;
    game?: string;
  } = {},
) {
  const root = await tempDir("agent-telemetry-");
  await mkdir(join(root, "env"));
  await writeFile(join(root, "env", "app.env"), `SESSION_SIGNING=${appSecret}\n`);
  await writeFile(join(root, "deploy-progress"), "");
  if (options.output !== undefined) await writeFile(join(root, "deploy-output"), options.output);
  const files = filesUnder(root);
  const clock = new FakeClock(options.start ?? START);
  const engine = fakeEngine();
  const events = new FakeLogFeed();
  engine.route("/events", events);
  engine.route("/containers/json", {
    json: ["app", "worker"].map((service) => ({
      Names: [`/shop-${service}-1`],
      Image: "ghcr.io/example/shop:1.4.0",
      Created: 1764150000,
      State: "running",
      Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": service },
    })),
  });
  for (const name of ["shop-app-1", "shop-worker-1"]) {
    engine.route(`/containers/${name}/json`, {
      json: {
        RestartCount: 2,
        State: { StartedAt: "2026-11-26T09:00:00.123456789Z", OOMKilled: false },
        HostConfig: { Memory: 0 },
      },
    });
    engine.route(`/containers/${name}/logs`, {
      chunks: [
        muxFrame(2, `2026-11-26T09:59:59.000000000Z Error: connect failed with ${appSecret}\n`),
        muxFrame(2, "2026-11-26T09:59:59.100000000Z FATAL: exiting\n"),
      ],
    });
  }
  const redaction = new EnvRedaction(files, token);
  await redaction.refresh();
  const limiter = options.limiter ?? new EventLimiter();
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
      agentVersion: "1.0.2",
      docker: dockerApi({ transport: engine, project: "shop", services: SERVICES }),
      hostMemory: () => ({ total: 0, available: 0 }),
      redaction,
      files,
      clock,
      limiter,
    },
    connection,
  );
  // The events stream opens once the progress was read.
  await until(() => engine.calls.some((call) => call.path.startsWith("/events?")));
  const h: Harness = {
    root,
    clock,
    engine,
    events,
    limiter,
    messages: () => connection.messages(),
    of: <T extends AgentMessage["type"]>(type: T) =>
      connection.messages().filter((m): m is Of<T> => m.type === type),
    async progress(...lines) {
      const text = lines.map(([run, step, state, at]) => `${run}\t${step}\t${state}\t${iso(at)}\n`);
      const before = h.of("deploy").length;
      await appendFile(join(root, "deploy-progress"), text.join(""));
      clock.advance(1000);
      await until(() => h.of("deploy").length === before + lines.length);
    },
    event(action, name, extra = {}) {
      const service = name.split("-")[1] ?? "";
      const at = clock.now();
      const line = JSON.stringify({
        Type: "container",
        Action: action,
        Actor: {
          ID: `id-${name}`,
          Attributes: {
            "com.docker.compose.project": "shop",
            "com.docker.compose.service": service,
            name,
            image: "ghcr.io/example/shop@sha256:abc",
            ...extra,
          },
        },
        time: Math.floor(at / 1000),
        timeNano: at * 1_000_000,
      });
      events.write(new TextEncoder().encode(`${line}\n`));
    },
    close: () => handlers.closed(),
  };
  return h;
}

async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error("not yet");
    },
    { timeout: 15_000, interval: 5 },
  );
}

/** Lets the session take every turn it has queued. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** `ms` as the deploy writes it: whole seconds, in UTC. */
function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const s = (seconds: number) => START + seconds * 1000;

function expectNoLeak(h: Harness): void {
  for (const message of h.messages()) {
    const text = JSON.stringify(message);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  }
}

describe("deploy_telemetry", () => {
  it("follows a deploy that ended done, with each step's state and time, and no output", async () => {
    const h = await harness({ output: `pulling\n${appSecret}\n` });
    await h.progress(
      ["700", "upload", "running", s(-60)],
      ["700", "upload", "done", s(-56)],
      ["700", "start", "running", s(-56)],
      ["700", "start", "done", s(-20)],
      ["700", "switch", "running", s(-20)],
    );
    expect(h.of("deploy_telemetry")).toEqual([]);
    await h.progress(["700", "switch", "done", s(-15)]);
    await until(() => h.of("deploy_telemetry").length === 1);

    expect(h.of("deploy_telemetry")).toEqual([
      {
        v: 1,
        type: "deploy_telemetry",
        deploy: "700",
        outcome: "done",
        at: iso(s(-15)),
        steps: [
          { name: "upload", state: "done", durationMs: 4000 },
          { name: "release", state: "skipped", durationMs: 0 },
          { name: "start", state: "done", durationMs: 36000 },
          { name: "switch", state: "done", durationMs: 5000 },
        ],
        oomKilled: false,
        outputBytes: 0,
      },
    ]);
    expect(h.of("deploy_output")).toEqual([]);
    // The deploy's line goes first.
    const types = h.messages().map((m) => m.type);
    expect(types.lastIndexOf("deploy")).toBeLessThan(types.indexOf("deploy_telemetry"));
    h.close();
  });

  it("follows a failed deploy with the service that died in it, then its output, masked, in parts", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `step ${i}: ${"x".repeat(40)}`);
    lines[5] = `export SESSION_SIGNING=${appSecret}`;
    lines[1995] = `Error: the worker could not log in with ${appSecret}`;
    const output = `${lines.join("\n")}\n`;
    const h = await harness({ output });
    await h.progress(
      ["800", "upload", "running", s(-60)],
      ["800", "upload", "done", s(-50)],
      ["800", "start", "running", s(-50)],
    );
    h.event("oom", "shop-worker-1");
    h.event("die", "shop-worker-1", { exitCode: "137" });
    await until(() =>
      h.engine.calls.some((call) => call.path === "/containers/shop-worker-1/json"),
    );
    await settle();
    // Nothing goes during the deploy.
    expect(h.of("container_event")).toEqual([]);
    await h.progress(["800", "start", "failed", s(1)]);
    await until(() => h.of("deploy_output").length > 0);
    await settle();

    const [telemetry] = h.of("deploy_telemetry");
    expect(telemetry).toMatchObject({
      deploy: "800",
      outcome: "failed",
      at: iso(s(1)),
      steps: [
        { name: "upload", state: "done", durationMs: 10000 },
        { name: "release", state: "skipped", durationMs: 0 },
        { name: "start", state: "failed", durationMs: 51000 },
        { name: "switch", state: "skipped", durationMs: 0 },
      ],
      service: "worker",
      exitCode: 137,
      oomKilled: true,
    });
    const parts = h.of("deploy_output");
    const masked = parts.map((part) => part.text).join("");
    expect(parts.map((p) => [p.part, p.parts])).toEqual(
      parts.map((_, i) => [i + 1, Math.ceil(Buffer.byteLength(masked) / LIMITS.outputPartBytes)]),
    );
    expect(parts.length).toBeGreaterThan(1);
    expect(telemetry?.outputBytes).toBe(Buffer.byteLength(masked));
    expect(masked).toBe(output.replaceAll(appSecret, "[REDACTED:SESSION_SIGNING]"));
    for (const part of parts) {
      expect(part.deploy).toBe("800");
      expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(LIMITS.outputPartBytes);
    }
    // Telemetry first, then the parts in order.
    const types = h.messages().map((m) => m.type);
    expect(types.indexOf("deploy_telemetry")).toBeLessThan(types.indexOf("deploy_output"));
    expectNoLeak(h);
    h.close();
  });

  it("names no service when none died in the deploy, and sends no output without the file", async () => {
    const h = await harness();
    // A death before the deploy, outside it, is a container_event, never the deploy's.
    h.event("die", "shop-app-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);
    await h.progress(["900", "upload", "running", s(5)], ["900", "release", "running", s(6)]);
    await h.progress(["900", "release", "failed", s(9)]);
    await until(() => h.of("deploy_telemetry").length === 1);
    await settle();

    expect(h.of("deploy_telemetry")[0]).toEqual({
      v: 1,
      type: "deploy_telemetry",
      deploy: "900",
      outcome: "failed",
      at: iso(s(9)),
      steps: [
        // A step left running counts as the deploy's outcome.
        { name: "upload", state: "failed", durationMs: 0 },
        { name: "release", state: "failed", durationMs: 3000 },
        { name: "start", state: "skipped", durationMs: 0 },
        { name: "switch", state: "skipped", durationMs: 0 },
      ],
      oomKilled: false,
      outputBytes: 0,
    });
    expect(h.of("deploy_output")).toEqual([]);
    h.close();
  });

  it("keeps only the last 256 KiB, without a line the server's cap cut", async () => {
    // The server's file at its cap: it starts in the middle of a value.
    const head = `${appSecret.slice(6)} was the start\n`;
    const body = "y".repeat(99);
    let output = head;
    while (Buffer.byteLength(output) < 300 * 1024) output += `${body}\n`;
    output += "the last line\n";
    const h = await harness({ output });
    await h.progress(["950", "start", "running", s(-5)], ["950", "start", "failed", s(-1)]);
    await until(() => h.of("deploy_output").length > 0);
    await settle();

    const parts = h.of("deploy_output");
    const text = parts.map((part) => part.text).join("");
    expect(parts.length).toBeLessThanOrEqual(8);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMITS.outputBytes);
    expect(h.of("deploy_telemetry")[0]?.outputBytes).toBe(Buffer.byteLength(text));
    expect(text.endsWith("the last line\n")).toBe(true);
    // Whole lines only.
    expect(
      text
        .split("\n")
        .slice(0, -2)
        .every((line) => line === body),
    ).toBe(true);
    expect(text).not.toContain(appSecret.slice(6));

    // A file exactly at the cap, as tail -c leaves it: its cut first line goes.
    const atCap = `${appSecret.slice(6)}\n${"z".repeat(LIMITS.outputBytes - appSecret.length + 4)}\n`;
    expect(Buffer.byteLength(atCap)).toBe(LIMITS.outputBytes);
    await writeFile(join(h.root, "deploy-output"), atCap);
    // No poll between the emptied file and the new lines: a poll still reading the empty file makes
    // the next one skip, and the test's clock brings no other (the agent's does, each second).
    await writeFile(join(h.root, "deploy-progress"), "");
    await h.progress(["951", "start", "running", s(0)], ["951", "start", "failed", s(1)]);
    await until(() => h.of("deploy_output").some((part) => part.deploy === "951"));
    await settle();
    const second = h
      .of("deploy_output")
      .filter((part) => part.deploy === "951")
      .map((part) => part.text)
      .join("");
    expect(second).toBe(`${"z".repeat(LIMITS.outputBytes - appSecret.length + 4)}\n`);
    expectNoLeak(h);
    h.close();
    // 300 KiB masked line by line, which took over 3 seconds once on a busy runner.
  }, 30_000);
});

describe("splitOutput", () => {
  it("masks the lines of a key in the output, one by one", async () => {
    const h = await harness({ output: ["cat key", ...KEY_LINES, "exit 1", ""].join("\n") });
    await h.progress(["810", "start", "running", s(-50)], ["810", "start", "failed", s(1)]);
    await until(() => h.of("deploy_output").length > 0);
    const text = h.of("deploy_output").map((part) => part.text);
    expect(text.join("")).toBe(["cat key", ...KEY_MARKS, "exit 1", ""].join("\n"));
    h.close();
  });

  it("keeps every part's message within 64 KiB when its JSON escapes would pass it", () => {
    for (const char of ['"', "\u001b", "é", "\u{1f600}"]) {
      const parts = splitOutput("1", char.repeat(200_000));
      expect(parts.length).toBeLessThanOrEqual(8);
      for (const part of parts) {
        expect(AgentMessageSchema.safeParse(part).success).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(LIMITS.messageBytes);
        expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(LIMITS.outputPartBytes);
        // Never half a character.
        expect(part.text).not.toContain("�");
      }
      const joined = parts.map((part) => part.text).join("");
      expect(char.repeat(200_000).endsWith(joined)).toBe(true);
    }
    expect(splitOutput("1", "")).toEqual([]);
  });
});

describe("container_event", () => {
  it("sends a death nobody asked for, masked, with its restarts, start and stderr's last lines", async () => {
    const h = await harness();
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);

    expect(h.of("container_event")).toEqual([
      {
        v: 1,
        type: "container_event",
        service: "worker",
        kind: "restart",
        at: new Date(START).toISOString(),
        exitCode: 1,
        restarts: 2,
        image: "ghcr.io/example/shop@sha256:abc",
        startedAt: "2026-11-26T09:00:00.123456789Z",
        stderrTail: "Error: connect failed with [REDACTED:SESSION_SIGNING]\nFATAL: exiting",
        suppressed: 0,
      },
    ]);
    const logs = h.engine.calls.find((call) => call.path.includes("/logs?"));
    expect(new URLSearchParams(logs?.path.split("?")[1]).get("stdout")).toBe("1");
    expectNoLeak(h);
    h.close();
  });

  it("masks a secret among a game's start parameters, in the game's own lines only", async () => {
    const line = "run ./game -port 1 -adminpassword sesame1";
    for (const game of ["app", undefined]) {
      const h = await harness({ output: `${line}\n`, ...(game && { game }) });
      for (const name of ["shop-app-1", "shop-worker-1"]) {
        h.engine.route(`/containers/${name}/logs`, {
          chunks: [muxFrame(2, `2026-11-26T09:59:59.000000000Z ${line}\n`)],
        });
        h.event("die", name, { exitCode: "1" });
      }
      await until(() => h.of("container_event").length === 2);
      const masked = game ? "run ./game -port 1 -adminpassword [REDACTED]" : line;
      const tails = h.of("container_event").map((m) => [m.service, m.stderrTail]);
      expect(Object.fromEntries(tails)).toEqual({ app: masked, worker: line });
      await h.progress(["800", "start", "failed", s(1)]);
      await until(() => h.of("deploy_output").length > 0);
      // Whichever container printed it.
      expect(h.of("deploy_output")[0]?.text.trimEnd()).toBe(
        "run ./game -port 1 -adminpassword [REDACTED]",
      );
      h.close();
    }
  });

  it("masks them too for a container whose own GAMESERVER is set, and always in a failed deploy's output", async () => {
    const line = "run ./game -port 1 -adminpassword sesame1";
    const masked = "run ./game -port 1 -adminpassword [REDACTED]";
    const h = await harness({ output: `${line}\n` });
    h.engine.route("/containers/shop-app-1/json", {
      json: {
        RestartCount: 2,
        State: { StartedAt: "2026-11-26T09:00:00.123456789Z", OOMKilled: false },
        HostConfig: { Memory: 0 },
        Config: { Env: ["GAMESERVER=pzserver"] },
      },
    });
    for (const name of ["shop-app-1", "shop-worker-1"]) {
      h.engine.route(`/containers/${name}/logs`, {
        chunks: [muxFrame(2, `2026-11-26T09:59:59.000000000Z ${line}\n`)],
      });
      h.event("die", name, { exitCode: "1" });
    }
    await until(() => h.of("container_event").length === 2);
    const tails = h.of("container_event").map((m) => [m.service, m.stderrTail]);
    expect(Object.fromEntries(tails)).toEqual({ app: masked, worker: line });
    await h.progress(["800", "start", "failed", s(1)]);
    await until(() => h.of("deploy_output").length > 0);
    expect(h.of("deploy_output")[0]?.text.trimEnd()).toBe(masked);
    h.close();
  });

  it("masks them in a stderr tail and a failed deploy's output when Docker can't say whether a game runs", async () => {
    const line = "run ./game -port 1 -adminpassword sesame1";
    const masked = "run ./game -port 1 -adminpassword [REDACTED]";
    const h = await harness({ output: `${line}\n` });
    h.engine.route("/containers/shop-worker-1/json", { status: 500, json: { message: "busy" } });
    h.engine.route("/containers/shop-worker-1/logs", {
      chunks: [muxFrame(2, `2026-11-26T09:59:59.000000000Z ${line}\n`)],
    });
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]?.stderrTail).toBe(masked);
    await h.progress(["800", "start", "failed", s(1)]);
    await until(() => h.of("deploy_output").length > 0);
    expect(h.of("deploy_output")[0]?.text.trimEnd()).toBe(masked);
    h.close();
  });

  it("masks a stderr tail when a game is behind the name by the time it is read", async () => {
    const h = await harness();
    const inspect = (env: string[]) => ({
      json: {
        RestartCount: 1,
        State: { StartedAt: "2026-11-26T09:00:00Z", OOMKilled: false },
        HostConfig: { Memory: 0 },
        Config: { Env: env },
      },
    });
    h.engine.route("/containers/shop-worker-1/json", inspect([]));
    h.engine.route("/containers/shop-worker-1/logs", {
      chunks: [muxFrame(2, "2026-11-26T09:59:59.000000000Z ./game -adminpassword sesame1\n")],
    });
    const request = h.engine.request.bind(h.engine);
    h.engine.request = (method, path, signal) => {
      if (path.startsWith("/containers/shop-worker-1/logs")) {
        h.engine.route("/containers/shop-worker-1/json", inspect(["GAMESERVER=pzserver"]));
      }
      return request(method, path, signal);
    };
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]?.stderrTail).toBe("./game -adminpassword [REDACTED]");
    h.close();
  });

  it("masks the lines of a key in stderr's last lines", async () => {
    const h = await harness();
    h.engine.route("/containers/shop-worker-1/logs", {
      chunks: [...KEY_LINES, "FATAL: exiting"].map((text, i) =>
        muxFrame(2, `2026-11-26T09:59:59.${i}00000000Z ${text}\n`),
      ),
    });
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]?.stderrTail).toBe(
      [...KEY_MARKS, "FATAL: exiting"].join("\n"),
    );
    h.close();
  });

  it("says oom for an OOM kill, from the oom event or Docker's OOMKilled", async () => {
    const h = await harness();
    h.event("oom", "shop-app-1");
    h.event("die", "shop-app-1", { exitCode: "137" });
    await until(() => h.of("container_event").length === 1);
    h.engine.route("/containers/shop-worker-1/json", {
      json: {
        RestartCount: 0,
        State: { StartedAt: "0001-01-01T00:00:00Z", OOMKilled: true },
        HostConfig: { Memory: 0 },
      },
    });
    h.event("die", "shop-worker-1", { exitCode: "137" });
    await until(() => h.of("container_event").length === 2);

    expect(h.of("container_event").map((m) => [m.service, m.kind, m.exitCode])).toEqual([
      ["app", "oom", 137],
      ["worker", "oom", 137],
    ]);
    expect(h.of("container_event")[1]?.startedAt).toBeUndefined();
    h.close();
  });

  it("sends nothing for a death during a deploy, or one a kill asked for", async () => {
    const h = await harness();
    await h.progress(["1000", "upload", "running", s(0)], ["1000", "start", "running", s(0)]);
    h.event("die", "shop-app-1", { exitCode: "1" });
    // The user's own docker compose restart, after the deploy.
    await h.progress(["1000", "switch", "done", s(1)]);
    h.event("kill", "shop-worker-1", { signal: "15" });
    h.event("die", "shop-worker-1", { exitCode: "143" });
    h.event("restart", "shop-worker-1");
    // Another service's death, not asked for, still goes.
    h.event("die", "shop-app-1", { exitCode: "2" });
    await until(() => h.of("container_event").length === 1);
    await settle();

    expect(h.of("container_event").map((m) => [m.service, m.exitCode])).toEqual([["app", 2]]);
    h.close();
  });

  /** `shop-worker-1`'s inspect with its stop settings. */
  function stopsWith(h: Harness, config: object): void {
    h.engine.route("/containers/shop-worker-1/json", {
      json: {
        RestartCount: 0,
        State: { StartedAt: "2026-11-26T09:00:00Z" },
        HostConfig: { Memory: 0 },
        Config: config,
      },
    });
  }
  /** A `kill` with `signal`, then the worker's death `after` seconds later; the events sent. */
  async function killedThenDied(config: object, signal: string, after: number): Promise<number> {
    const h = await harness();
    stopsWith(h, config);
    h.event("kill", "shop-worker-1", { signal });
    h.clock.advance(after * 1000);
    h.event("die", "shop-worker-1", { exitCode: "0" });
    // The app's own crash, handled after the worker's death.
    h.event("die", "shop-app-1", { exitCode: "2" });
    await until(() => h.of("container_event").some((m) => m.service === "app"));
    h.close();
    return h.of("container_event").filter((m) => m.service === "worker").length;
  }

  it("leaves alone a stop within the container's own grace period and a margin (feature 100)", async () => {
    // 600 seconds is the longest the plan allows a worker.
    expect(await killedThenDied({ StopTimeout: 600 }, "15", 599)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 600 }, "15", 629)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 600 }, "15", 631)).toBe(1);
    // A short or unset one keeps the two minutes.
    expect(await killedThenDied({ StopTimeout: 30 }, "15", 119)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 30 }, "15", 121)).toBe(1);
    expect(await killedThenDied({}, "15", 121)).toBe(1);
  });

  it("counts no grace period longer than the longest a plan gives, a PHP app's", async () => {
    expect(await killedThenDied({ StopTimeout: 3610 }, "15", 3639)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 3610 }, "15", 3641)).toBe(1);
    expect(await killedThenDied({ StopTimeout: 86_400 }, "15", 3639)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 86_400 }, "15", 3641)).toBe(1);
  });

  it("waits that long only after the container's own stop signal", async () => {
    // A reload's SIGHUP asks for no stop: a crash minutes later is one.
    expect(await killedThenDied({ StopTimeout: 600 }, "1", 300)).toBe(1);
    expect(await killedThenDied({ StopTimeout: 600, StopSignal: "SIGINT" }, "2", 300)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 600, StopSignal: "2" }, "2", 300)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 600, StopSignal: "SIGINT" }, "15", 300)).toBe(1);
  });

  it.each([
    ["sigint", "2"],
    ["int", "2"],
    ["SIGRTMIN", "34"],
    ["SIGRTMIN+3", "37"],
    ["rtmin+3", "37"],
    ["SIGRTMAX", "64"],
    ["SIGRTMAX-1", "63"],
  ])("knows the stop signal %s, as Docker accepts it", async (StopSignal, number) => {
    expect(await killedThenDied({ StopTimeout: 600, StopSignal }, number, 300)).toBe(0);
    expect(await killedThenDied({ StopTimeout: 600, StopSignal }, "15", 300)).toBe(1);
  });

  it("keeps the longer wait when another signal follows the stop", async () => {
    const h = await harness();
    stopsWith(h, { StopTimeout: 600 });
    h.event("kill", "shop-worker-1", { signal: "15" });
    h.clock.advance(10_000);
    h.event("kill", "shop-worker-1", { signal: "1" });
    h.clock.advance(400_000);
    h.event("die", "shop-worker-1", { exitCode: "0" });
    h.event("die", "shop-app-1", { exitCode: "2" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]?.service).toBe("app");
    h.close();
  });

  /** `shop-worker-1`'s inspect after its death, with Docker's `State` flags. */
  function diedWith(h: Harness, flags: { Running?: boolean; Restarting?: boolean }): void {
    h.engine.route("/containers/shop-worker-1/json", {
      json: {
        RestartCount: 0,
        State: { StartedAt: "2026-11-26T09:00:00Z", ...flags },
        HostConfig: { Memory: 0 },
      },
    });
  }

  it("leaves alone a worker autoscaling keeps stopped, though its kill came before this connection", async () => {
    const h = await harness({ scaled: ["worker"] });
    diedWith(h, { Running: false, Restarting: false });
    await mkdir(join(h.root, "active-workers"));
    await writeFile(join(h.root, "active-workers", "worker"), "w-2\n");
    h.event("die", "shop-worker-1", { exitCode: "0" });
    h.event("die", "shop-app-1", { exitCode: "2" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]?.service).toBe("app");
    // One that should run here is a crash.
    await writeFile(join(h.root, "active-workers", "worker"), "app\n");
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 2);
    expect(h.of("container_event")[1]?.service).toBe("worker");
    h.close();
  });

  it.each([
    ["Docker is starting it again", { Running: true, Restarting: true }],
    ["it runs again", { Running: true, Restarting: false }],
    ["Docker's answer doesn't say", {}],
  ])("reports a worker the list keeps stopped when %s", async (_, flags) => {
    const h = await harness({ scaled: ["worker"] });
    diedWith(h, flags);
    await mkdir(join(h.root, "active-workers"));
    await writeFile(join(h.root, "active-workers", "worker"), "");
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);
    expect(h.of("container_event")[0]).toMatchObject({ service: "worker", exitCode: 1 });
    h.close();
  });

  it("without an answer from Docker, trusts the list only after the stop signal", async () => {
    const h = await harness({ scaled: ["worker"] });
    h.engine.route("/containers/shop-worker-1/json", { status: 500, json: {} });
    await mkdir(join(h.root, "active-workers"));
    await writeFile(join(h.root, "active-workers", "worker"), "");
    /** A `kill` with `signal`, then the worker's death past the two minutes. */
    const killedLongAgo = (signal: string, exitCode: string) => {
      h.event("kill", "shop-worker-1", { signal });
      h.clock.advance(200_000);
      h.event("die", "shop-worker-1", { exitCode });
    };
    killedLongAgo("15", "3");
    killedLongAgo("1", "4");
    await until(() => h.of("container_event").length === 1);
    h.clock.advance(200_000);
    h.event("die", "shop-worker-1", { exitCode: "5" });
    await until(() => h.of("container_event").length === 2);
    expect(h.of("container_event").map((m) => m.exitCode)).toEqual([4, 5]);
    h.close();
  });

  /** One death of `name`'s container, handled before the clock moves on. */
  async function died(h: Harness, name: string, exitCode = "1"): Promise<void> {
    const reads = () => h.engine.calls.filter((call) => call.path.includes("/logs?")).length;
    const before = reads();
    h.event("die", name, { exitCode });
    await until(() => reads() > before);
    await settle();
  }
  /** Each event sent, by its service, its exit code and the deaths it stands for beside its own. */
  const sentEvents = (h: Harness) =>
    h.of("container_event").map((m) => [m.service, m.exitCode, m.suppressed]);
  /** How many deaths the events sent stand for. */
  const deaths = (...hs: Harness[]) =>
    hs.flatMap((h) => h.of("container_event")).reduce((sum, m) => sum + 1 + m.suppressed, 0);

  it("sends the newest of the deaths held back once the minute is over, with the others' count", async () => {
    const h = await harness();
    // Five deaths in 15 seconds, then none.
    for (const exitCode of ["1", "2", "3", "4", "5"]) {
      if (exitCode === "5") {
        h.engine.route("/containers/shop-worker-1/logs", {
          chunks: [muxFrame(2, `2026-11-26T10:00:14.000000000Z the last: ${appSecret}\n`)],
        });
      }
      await died(h, "shop-worker-1", exitCode);
      if (exitCode !== "5") h.clock.advance(3750);
    }
    // Another service has its own minute.
    await died(h, "shop-app-1");
    h.clock.advance(44_999);
    await settle();
    expect(sentEvents(h)).toEqual([
      ["worker", 1, 0],
      ["app", 1, 0],
    ]);
    h.clock.advance(1);
    await until(() => h.of("container_event").length === 3);

    // It is told as it happened, not as when it was sent.
    expect(h.of("container_event")[2]).toEqual({
      v: 1,
      type: "container_event",
      service: "worker",
      kind: "restart",
      at: new Date(START + 15_000).toISOString(),
      exitCode: 5,
      restarts: 2,
      image: "ghcr.io/example/shop@sha256:abc",
      startedAt: "2026-11-26T09:00:00.123456789Z",
      stderrTail: "the last: [REDACTED:SESSION_SIGNING]",
      suppressed: 3,
    });
    expect(deaths(h)).toBe(6);
    // Nothing more follows.
    h.clock.advance(60 * 60 * 1000);
    await settle();
    expect(h.of("container_event")).toHaveLength(3);
    expectNoLeak(h);
    h.close();
  });

  it("starts the service's next minute with the held event it sent", async () => {
    const h = await harness();
    await died(h, "shop-worker-1", "1");
    h.clock.advance(10_000);
    await died(h, "shop-worker-1", "2");
    h.clock.advance(50_000);
    await until(() => h.of("container_event").length === 2);
    await died(h, "shop-worker-1", "3");
    h.clock.advance(59_999);
    await settle();
    expect(h.of("container_event")).toHaveLength(2);
    h.clock.advance(1);
    await until(() => h.of("container_event").length === 3);
    expect(sentEvents(h)).toEqual([
      ["worker", 1, 0],
      ["worker", 2, 0],
      ["worker", 3, 0],
    ]);
    h.close();
  });

  it("sends what was held on the next connection, when this one closed first", async () => {
    const limiter = new EventLimiter();
    const first = await harness({ limiter });
    for (const exitCode of ["1", "2", "3"]) await died(first, "shop-worker-1", exitCode);
    first.close();
    // The held event's timer goes with the connection.
    expect(first.clock.pending).toBe(0);
    first.clock.advance(60_000);
    await settle();
    expect(sentEvents(first)).toEqual([["worker", 1, 0]]);

    // Back within the minute: the event waits for its end.
    const second = await harness({ limiter });
    second.clock.advance(10_000);
    await died(second, "shop-worker-1", "4");
    await settle();
    expect(sentEvents(second)).toEqual([]);
    second.close();

    // Back after it: the event goes at once, and hello still goes first.
    const third = await harness({ limiter, start: START + 90_000 });
    await until(() => third.of("container_event").length === 1);
    expect(sentEvents(third)).toEqual([["worker", 4, 2]]);
    expect(third.messages()[0]?.type).toBe("hello");
    expect(deaths(first, second, third)).toBe(4);
    third.close();
  });

  it("holds a death the connection closed on, for the next connection", async () => {
    const limiter = new EventLimiter();
    const first = await harness({ limiter });
    // stderr's lines are still coming when the connection closes.
    first.engine.route("/containers/shop-worker-1/logs", new FakeLogFeed());
    first.event("die", "shop-worker-1", { exitCode: "7" });
    await until(() => first.engine.calls.some((call) => call.path.includes("/logs?")));
    first.close();
    await settle();
    expect(first.of("container_event")).toEqual([]);

    const second = await harness({ limiter });
    await until(() => second.of("container_event").length === 1);
    expect(sentEvents(second)).toEqual([["worker", 7, 0]]);
    second.close();
  });

  it("sends a death held only after the next connection opened, Docker being slow to answer", async () => {
    const limiter = new EventLimiter();
    const first = await harness({ limiter });
    const { request } = first.engine;
    let asked = false;
    let answer = (): void => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    first.engine.request = async (method, path, signal) => {
      if (path === "/containers/shop-worker-1/json") {
        asked = true;
        await answered;
      }
      return request(method, path, signal);
    };
    first.event("die", "shop-worker-1", { exitCode: "7" });
    await until(() => asked);
    first.close();

    const second = await harness({ limiter });
    await settle();
    expect(second.of("container_event")).toEqual([]);
    answer();
    await until(() => second.of("container_event").length === 1);
    expect(sentEvents(second)).toEqual([["worker", 7, 0]]);
    expect(first.of("container_event")).toEqual([]);
    second.close();
    expect(second.clock.pending).toBe(0);
  });

  it("holds an event past the hour's 30 until one of them is an hour old", async () => {
    const HOUR = 60 * 60 * 1000;
    const limiter = new EventLimiter();
    // 29 other events, a second apart, the first 29 seconds before the test starts.
    for (let i = 0; i < 29; i += 1) limiter.take(`s${i}`, START - (29 - i) * 1000);
    const h = await harness({ limiter });
    await died(h, "shop-app-1", "1");
    await died(h, "shop-worker-1", "2");
    await died(h, "shop-app-1", "3");
    await died(h, "shop-worker-1", "4");
    h.clock.advance(HOUR - 29_001);
    await settle();
    expect(sentEvents(h)).toEqual([["app", 1, 0]]);
    // One may go: the service that has waited longer.
    h.clock.advance(1);
    await until(() => h.of("container_event").length === 2);
    h.clock.advance(999);
    await settle();
    expect(h.of("container_event")).toHaveLength(2);
    h.clock.advance(1);
    await until(() => h.of("container_event").length === 3);
    expect(sentEvents(h)).toEqual([
      ["app", 1, 0],
      ["worker", 4, 1],
      ["app", 3, 0],
    ]);
    expect(deaths(h)).toBe(4);
    h.close();
  });

  /** An event of `service` at `at`, as a watch hands it to the limiter. */
  const event = (service: string, at = START): Of<"container_event"> => ({
    v: 1,
    type: "container_event",
    service,
    kind: "restart",
    at: new Date(at).toISOString(),
    restarts: 0,
    image: "",
    stderrTail: "",
    suppressed: 0,
  });

  it("keeps the later death when an older one is held after it, and counts both", () => {
    const limiter = new EventLimiter();
    limiter.hold(event("worker", START + 2000));
    limiter.hold(event("worker", START + 1000));
    expect(limiter.takeHeld("worker", START + 3000)).toEqual({
      ...event("worker", START + 2000),
      suppressed: 1,
    });
  });

  it("waits no longer than its limits when the server's clock is set back", () => {
    const later = START + 30 * 24 * 60 * 60 * 1000;
    const limiter = new EventLimiter();
    for (let i = 0; i < 30; i += 1) limiter.take(`s${i}`, later + i);
    limiter.hold(event("s0", later));
    limiter.hold(event("other", later));
    // What was sent at a time that hasn't come yet limits nothing.
    expect(limiter.due(START)).toEqual([
      { service: "s0", inMs: 0 },
      { service: "other", inMs: 0 },
    ]);
    expect(limiter.takeHeld("s0", START)?.suppressed).toBe(0);
    limiter.hold(event("s0", START));
    expect(limiter.due(START + 1)).toContainEqual({ service: "s0", inMs: 59_999 });
  });

  it("is shared by the agent's connections: 30 an hour in all", () => {
    const limiter = new EventLimiter();
    const HOUR = 60 * 60 * 1000;
    /** What a watch does with an event: the count it goes with, or it is held. */
    const offer = (service: string, now: number): number | undefined => {
      const suppressed = limiter.take(service, now);
      if (suppressed === undefined) limiter.hold(event(service));
      return suppressed;
    };
    const sent = Array.from({ length: 40 }, (_, i) => offer(`s${i}`, START + i * 1000));
    expect(sent.filter((s) => s !== undefined)).toHaveLength(30);
    // An hour after the first, one more may go, with the count its service held back.
    expect(offer("s35", START + HOUR)).toBe(1);
    expect(offer("s36", START + HOUR + 1)).toBeUndefined();
    expect(limiter.takeHeld("s36", START + HOUR + 1)).toBeUndefined();
    expect(limiter.due(START + HOUR + 1)).toContainEqual({ service: "s36", inMs: 999 });
    expect(offer("s37", START + HOUR + 1000)).toBe(1);
    // The held event sent stands for itself and the one held before it.
    expect(limiter.takeHeld("s36", START + HOUR + 2000)).toEqual({
      ...event("s36"),
      suppressed: 1,
    });
    expect(limiter.takeHeld("s36", START + 2 * HOUR)).toBeUndefined();
  });

  it("keeps a stderr full of escapes within the message limit and 16 KiB", async () => {
    const h = await harness();
    const lines = Array.from(
      { length: 50 },
      (_, i) =>
        `2026-11-26T09:59:59.${String(i).padStart(9, "0")}Z ${"\u001b[31m".repeat(400)}line ${i}\n`,
    );
    h.engine.route("/containers/shop-worker-1/logs", {
      chunks: lines.map((line) => muxFrame(2, line)),
    });
    h.event("die", "shop-worker-1", { exitCode: "1" });
    await until(() => h.of("container_event").length === 1);

    const [event] = h.of("container_event");
    expect(Buffer.byteLength(event?.stderrTail ?? "")).toBeLessThanOrEqual(LIMITS.stderrTailBytes);
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(LIMITS.messageBytes);
    expect(event?.stderrTail.endsWith("line 49")).toBe(true);
    // Whole lines.
    expect(event?.stderrTail.startsWith("\u001b[31m")).toBe(true);
    h.close();
  });

  it("opens Docker's event stream again after it ended, and stops with the connection", async () => {
    const h = await harness();
    h.events.end();
    const opened = () => h.engine.calls.filter((call) => call.path.startsWith("/events?")).length;
    await settle();
    expect(opened()).toBe(1);
    h.clock.advance(5000);
    await until(() => opened() === 2);
    h.close();
    expect(h.clock.pending).toBe(0);
  });
});

describe("across this file", () => {
  it("sent only messages of the protocol, each within 64 KiB, and no secret", () => {
    const sent = connections.flatMap((connection) => connection.sent);
    expect(sent.length).toBeGreaterThan(20);
    for (const text of sent) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(LIMITS.messageBytes);
      expect(AgentMessageSchema.safeParse(JSON.parse(text)).success).toBe(true);
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    }
  });
});
