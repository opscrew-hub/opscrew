import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Duplex, duplexPair } from "node:stream";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { fakeEngine, muxFrame } from "../docker/fake";
import { REFUSED_LOG, type Upgrade } from "../ws/client";
import { OPCODE } from "../ws/frames";
import { acceptFor } from "../ws/handshake";
import { type AgentDeps, runAgent } from "./agent";
import { AGENT_VARIABLES } from "./env";
import { FakeClock, filesUnder } from "./fakes";

const token = fakeSecret("generic-password", "agent-token");
const appSecret = fakeSecret("generic-password", "app-env");
const urlSecret = fakeSecret("github-token", "url");
const SECRETS = [token, appSecret, urlSecret];
const SOCKET = "/run/opscrew-docker-ro/docker.sock";

function agentEnv(): Record<string, string | undefined> {
  return {
    OPSCREW_AGENT_URL: "wss://example.com/agent",
    OPSCREW_AGENT_TOKEN: token,
    OPSCREW_APP: "shop",
    OPSCREW_ENVIRONMENT: "prod",
    OPSCREW_VERSION: "0.2.13",
    OPSCREW_PROJECT: "shop",
    OPSCREW_SERVICES: "app,worker",
    DOCKER_HOST: `unix://${SOCKET}`,
  };
}

/** A frame as the dashboard sends it: unmasked. */
function serverFrame(opcode: number, text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length >= 126) throw new Error("keep the test's frames short");
  return Buffer.concat([Buffer.from([0x80 | opcode, payload.length]), payload]);
}

/** The frames the agent sent, unmasked, from the dashboard's side. */
function agentFrames(bytes: Buffer): { opcode: number; payload: Buffer }[] {
  const frames: { opcode: number; payload: Buffer }[] = [];
  let at = 0;
  while (at + 2 <= bytes.length) {
    let size = (bytes[at + 1] ?? 0) & 0x7f;
    let offset = at + 2;
    if (size === 126) {
      size = bytes.readUInt16BE(offset);
      offset += 2;
    } else if (size === 127) {
      size = Number(bytes.readBigUInt64BE(offset));
      offset += 8;
    }
    const mask = bytes.subarray(offset, offset + 4);
    const payload = Buffer.from(bytes.subarray(offset + 4, offset + 4 + size));
    for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    frames.push({ opcode: (bytes[at] ?? 0) & 0x0f, payload });
    at = offset + 4 + size;
  }
  return frames;
}

interface Harness {
  deps: AgentDeps;
  logs: string[];
  opened: number;
  sockets: string[];
  stop: AbortController;
  /** The dashboard's side of each accepted connection, and what it received. */
  dashboards: { side: Duplex; received: () => Buffer }[];
  /** The agent's text messages on connection `n`, parsed. */
  messages(n?: number): { type: string; id?: string }[];
  /** Changes app.env, and from now on it can't be read. */
  breakEnv(): Promise<void>;
}

async function harness(
  answers: ("accept" | 401)[],
  env = agentEnv(),
  options: { envFiles?: boolean } = {},
): Promise<Harness> {
  const root = await tempDir("agent-run-");
  if (options.envFiles !== false) {
    await mkdir(join(root, "env"));
    await writeFile(join(root, "env", "app.env"), `SESSION_SIGNING=${appSecret}\n`);
  }
  const engine = fakeEngine();
  engine.route("/containers/json", {
    json: [
      {
        Names: ["/shop-app-1"],
        Image: "ghcr.io/example/shop:1.4.0",
        Created: 1764150000,
        State: "running",
        Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "app" },
      },
    ],
  });
  engine.route("/containers/shop-app-1/logs", {
    chunks: [muxFrame(1, `2026-11-26T09:00:00.000000001Z signing ${appSecret} token ${token}\n`)],
  });
  const stop = new AbortController();
  const files = filesUnder(root);
  let envBroken = false;
  const h: Harness = {
    logs: [],
    opened: 0,
    sockets: [],
    stop,
    dashboards: [],
    messages: (n = 0) => {
      const received = h.dashboards[n]?.received() ?? Buffer.alloc(0);
      return agentFrames(received)
        .filter((f) => f.opcode === OPCODE.text)
        .map((f) => JSON.parse(f.payload.toString("utf8")));
    },
    breakEnv: async () => {
      envBroken = true;
      await writeFile(join(root, "env", "app.env"), `SESSION_SIGNING=${appSecret}\nMORE=1\n`);
    },
    deps: undefined as unknown as AgentDeps,
  };
  h.deps = {
    env,
    agentVersion: "1.0.0",
    files: {
      ...files,
      readFile: (path) =>
        envBroken && path.startsWith("/run/opscrew/env/")
          ? Promise.reject(new Error(`EACCES: permission denied, open '${path}'`))
          : files.readFile(path),
    },
    engine: (socketPath) => {
      h.sockets.push(socketPath);
      return engine;
    },
    hostMemory: () => ({ total: 4096 * 1024 * 1024, available: 1024 * 1024 * 1024 }),
    open: async (_url, headers): Promise<Upgrade> => {
      h.opened += 1;
      const answer = answers.shift();
      if (answer === undefined) {
        stop.abort();
        throw Object.assign(new Error("no more answers"), { code: "ECONNREFUSED" });
      }
      if (answer === 401) return { status: 401, headers: {} };
      const [ours, theirs] = duplexPair();
      let received = Buffer.alloc(0);
      theirs.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
      });
      h.dashboards.push({ side: theirs, received: () => received });
      return {
        status: 101,
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-accept": acceptFor(headers["Sec-WebSocket-Key"] ?? ""),
        },
        socket: ours,
      };
    },
    clock: new FakeClock(),
    sleep: async () => {},
    random: () => 0.5,
    randomBytes: (size) => Uint8Array.from({ length: size }, (_, i) => i + 1),
    log: (line) => h.logs.push(line),
    signal: stop.signal,
  };
  return h;
}

/** The leak check over the agent's log and everything it sent. */
function expectNoLeak(h: Harness): void {
  const sent = h.dashboards.map((d) => d.received().toString("latin1")).join("");
  const frames = h.dashboards.flatMap((d) =>
    agentFrames(d.received()).map((f) => f.payload.toString("utf8")),
  );
  for (const secret of SECRETS) {
    expect(h.logs.join("\n")).not.toContain(secret);
    expect(frames.join("\n")).not.toContain(secret);
    expect(sent).not.toContain(secret);
  }
}

async function until(check: () => boolean): Promise<void> {
  await vi.waitFor(
    () => {
      if (!check()) throw new Error("not yet");
    },
    { timeout: 3000, interval: 5 },
  );
}

describe("runAgent", () => {
  it.each(AGENT_VARIABLES)("exits 1 without %s, naming it, before connecting", async (name) => {
    const h = await harness(["accept"], { ...agentEnv(), [name]: undefined });

    expect(await runAgent(h.deps)).toBe(1);

    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain(name);
    expect(h.opened).toBe(0);
    for (const value of Object.values(agentEnv())) expect(h.logs[0]).not.toContain(value);
    expectNoLeak(h);
  });

  it("exits 1 on a malformed variable without printing it", async () => {
    const h = await harness(["accept"], {
      ...agentEnv(),
      OPSCREW_AGENT_URL: `wss://agent:${urlSecret}@example.com/agent`,
    });

    expect(await runAgent(h.deps)).toBe(1);

    expect(h.logs[0]).toContain("OPSCREW_AGENT_URL");
    expect(h.opened).toBe(0);
    expectNoLeak(h);
  });

  it("exits 1 when it can't read its env files, before connecting", async () => {
    const h = await harness(["accept"], agentEnv(), { envFiles: false });

    expect(await runAgent(h.deps)).toBe(1);

    expect(h.logs.join("\n")).toContain("env files");
    expect(h.opened).toBe(0);
    expectNoLeak(h);
  });

  it("sends hello first, serves requests, and closes with 1001 when stopped", async () => {
    const h = await harness(["accept"]);
    const ran = runAgent(h.deps);
    await until(() => h.messages().length === 1);
    const dashboard = h.dashboards[0];
    dashboard?.side.write(
      serverFrame(OPCODE.text, JSON.stringify({ v: 1, type: "logs", id: "t1", service: "app" })),
    );
    dashboard?.side.write(
      serverFrame(OPCODE.text, JSON.stringify({ v: 1, type: "ping", id: "p1" })),
    );
    await until(() => h.messages().some((m) => m.type === "end"));

    h.stop.abort();
    expect(await ran).toBe(0);

    expect(h.sockets).toEqual([SOCKET]);
    expect(h.messages().map((m) => m.type)).toEqual(
      expect.arrayContaining(["hello", "pong", "log", "end"]),
    );
    expect(h.messages()[0]).toMatchObject({ type: "hello", agent: "1.0.0", app: "shop" });
    const frames = agentFrames(dashboard?.received() ?? Buffer.alloc(0));
    const close = frames.at(-1);
    expect(close?.opcode).toBe(OPCODE.close);
    expect(close?.payload.readUInt16BE(0)).toBe(1001);
    expect(h.opened).toBe(1);
    expectNoLeak(h);
  });

  it("exits 1, closing with 1001, once an env file can't be read any more", async () => {
    const h = await harness(["accept"]);
    const ran = runAgent(h.deps);
    await until(() => h.messages().length === 1);

    await h.breakEnv();
    (h.deps.clock as FakeClock).advance(10_000);

    expect(await ran).toBe(1);
    expect(h.logs.join("\n")).toContain("can't read app.env among its env files");
    const close = agentFrames(h.dashboards[0]?.received() ?? Buffer.alloc(0)).at(-1);
    expect(close?.opcode).toBe(OPCODE.close);
    expect(close?.payload.readUInt16BE(0)).toBe(1001);
    expect(h.opened).toBe(1);
    expectNoLeak(h);
  });

  it("says the token was refused and stays idle, without reconnecting, until stopped", async () => {
    const h = await harness([401, "accept"]);
    let done = false;
    const ran = runAgent(h.deps).then((code) => {
      done = true;
      return code;
    });
    await until(() => h.logs.includes(REFUSED_LOG));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(done).toBe(false);
    expect(h.opened).toBe(1);
    h.stop.abort();
    expect(await ran).toBe(0);
    expect(h.opened).toBe(1);
    expect((h.deps.clock as FakeClock).pending).toBe(0);
    expectNoLeak(h);
  });
});
