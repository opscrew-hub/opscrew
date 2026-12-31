import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createSocket as createUdpSocket, type Socket as UdpSocket } from "node:dgram";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import {
  DOCKER_COMMAND_RCON_PROTOCOLS,
  type DockerCommandRconProtocol,
  GAME_CONFIG_FORMATS,
  GAME_CONTROL_HANDLERS,
  GAME_QUERY_PROTOCOLS,
  GAME_RCON_DIALECTS,
  GAME_RCON_PROTOCOLS,
  type GameRconDialectId,
} from "@opscrew/plan-schema";
import {
  GAME_CONFIG_ADAPTERS,
  GAME_CONFIG_SCRIPT,
  GAME_CONTROLS_SCRIPT,
  GAME_QUERY_PROTOCOLS_SPOKEN,
  GAME_RCON_DIALECT_SCRIPTS,
  GameQuerySampleSchema,
} from "@opscrew/server-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyInConsole } from "../__fixtures__/key-in-console";
import { CONSOLE_RELAY_PIPE, CONSOLE_RELAY_REPLY } from "./console-relay-script";
import {
  GAME_AGENT_CONTAINER_BACKUP_DIR,
  GAME_AGENT_CONTAINER_CONSOLE_DIR,
  GAME_AGENT_CONTAINER_CONTROL_DIR,
  GAME_AGENT_CONTAINER_DATA_DIR,
  GAME_AGENT_CONTAINER_RECOVERY_DIR,
  GAME_AGENT_UPDATE_REQUEST_FILE,
} from "./game-agent";
import {
  GAME_CONFIG_CAPABILITY,
  GAME_CONFIG_EDIT_CHECKS,
  RUST_CLOSED,
  renderGameAgentScript,
  TELNET_SILENT,
} from "./game-agent-script";

type Reply = Record<string, unknown>;
interface Agent {
  handleAction(bounds: object, request: object): Promise<Reply>;
}

/** The bounds of an agent that may update the game, its build in `version.txt`. */
const BOUNDS = {
  schemaVersion: 1,
  app: "mc",
  environment: "prod",
  dataDir: "data",
  worldDir: "world",
  allowedActions: ["status", "world-backup", "game-update"],
  writableConfigs: [],
  updateLimits: {
    requireBackupFirst: true,
    minIntervalSeconds: 60,
    minFreeDiskMb: 1,
    buildMarkerPath: "version.txt",
  },
  backupLimits: { dir: "worlds", maxCount: 3, minFreeDiskMb: 1 },
};

let root = "";
let server: Server | undefined;
/** The fake Docker API's requests, `<method> <path>` each. */
let docker: string[] = [];
/** What the game's entrypoint found when the agent started it. */
let atStart: { request?: string; backups: string[] }[] = [];
/** The HTTP status the fake Docker API answers an attach with: 101 takes the stdin. */
let attachStatus = 101;
/** What the agent wrote to the game container's stdin, one entry per attach. */
let stdin: string[] = [];
/** The game container's environment in its inspect (`NAME=value` each). */
let gameEnv: string[] = [];
let gameCommand: string[] = [];
/** The game container's `State.StartedAt`; no time at all by default. */
let gameStart = "t";
/** What the game container printed, as Docker's logs answer it. */
let gameLogs: Buffer = Buffer.alloc(0);
/** When set, the fake entrypoint writes this build into `version.txt` on start. */
let nextBuild: string | undefined;

const at = (path: string) => `${root}/${path}`;
/** A file's text, or undefined when no file is there (a folder in its place counts as none). */
const read = (path: string) =>
  existsSync(at(path)) && statSync(at(path)).isFile() ? readFileSync(at(path), "utf8") : undefined;
const request = () => read(`game-control/${GAME_AGENT_UPDATE_REQUEST_FILE}`);
const audit = () =>
  (read("audit.jsonl") ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Reply);

/**
 * A fake Docker API on `socket` for the one game container, running at first: `stop` and `start`
 * it, its inspect, and `attach` to its stdin. On each start it plays a game image's entrypoint as
 * the guide describes it: it reads `update-request` and, for an id it has not applied yet, runs its
 * own update (the build in `version.txt` goes up) and keeps the id in its own data.
 */
async function fakeDocker(socket: string): Promise<void> {
  let running = true;
  server = createServer((req, res) => {
    const path = req.url ?? "";
    docker.push(`${req.method} ${path}`);
    if (req.method === "GET" && path.endsWith("/json")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Image: "sha256:game",
          State: { Running: running, Status: running ? "running" : "exited", StartedAt: gameStart },
          Config: { Env: gameEnv, Cmd: gameCommand },
        }),
      );
      return;
    }
    if (req.method === "GET" && path.includes("/logs?")) {
      res.writeHead(200).end(gameLogs);
      return;
    }
    if (req.method === "POST" && path.endsWith("/stop")) {
      running = false;
      res.writeHead(204).end();
      return;
    }
    if (req.method === "POST" && path.endsWith("/start")) {
      const wanted = request()?.trim();
      atStart.push({
        ...(wanted === undefined ? {} : { request: request() }),
        backups: readdirSync(at("game-backups")),
      });
      if (wanted !== undefined && wanted !== read("game-data/.last-update")) {
        const build = Number(read("game-data/version.txt")?.replace("build-", ""));
        writeFileSync(at("game-data/version.txt"), nextBuild ?? `build-${build + 1}\n`);
        writeFileSync(at("game-data/.last-update"), wanted);
      }
      running = true;
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, upgraded) => {
    docker.push(`${req.method} ${req.url ?? ""}`);
    if (attachStatus !== 101) {
      upgraded.end(`HTTP/1.1 ${attachStatus} Refused\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    upgraded.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    let written = "";
    upgraded.on("data", (chunk: Buffer) => {
      written += chunk.toString("utf8");
    });
    upgraded.on("end", () => {
      stdin.push(written);
      upgraded.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(socket, resolve));
}

/**
 * The generated script (`script`, the legacy-mode one by default) as a module: its container
 * folders moved under the test's folder, the relay's reply and RCON's answer awaited for 300 ms
 * (in controls mode, a server message for 100 ms), RCON reached on this computer, and
 * `handleAction` (and `extra` exports) in place of the outbound connection `main()` would open.
 */
async function loadAgent<T extends Agent = Agent>(
  script = renderGameAgentScript(),
  extra = "",
): Promise<T> {
  const folders = [
    ["DATA_ROOT", GAME_AGENT_CONTAINER_DATA_DIR, "game-data"],
    ["BACKUP_ROOT", GAME_AGENT_CONTAINER_BACKUP_DIR, "game-backups"],
    ["CONTROL_ROOT", GAME_AGENT_CONTAINER_CONTROL_DIR, "game-control"],
    ["CONSOLE_ROOT", GAME_AGENT_CONTAINER_CONSOLE_DIR, "game-console"],
    ...(script.includes("const RECOVERY_ROOT")
      ? ([["RECOVERY_ROOT", GAME_AGENT_CONTAINER_RECOVERY_DIR, "game-config-recovery"]] as const)
      : []),
  ] as const;
  for (const [name, mount, folder] of folders) {
    const line = `const ${name} = ${JSON.stringify(mount)};`;
    expect(script).toContain(line);
    script = script.replace(line, `const ${name} = ${JSON.stringify(at(folder))};`);
  }
  // In controls mode, the fragment's RCON limits in place of the legacy client's.
  const timeouts: [string, string][] = script.includes(
    "const GAME_CONTROLS = globalThis.OpsCrewGameControls;",
  )
    ? [
        ["commandTimeoutMs: 5e3,", "commandTimeoutMs: 300,"],
        ["messageWindowMs: 2e3", "messageWindowMs: 100"],
      ]
    : [["const RCON_TIMEOUT_MS = 5_000;", "const RCON_TIMEOUT_MS = 300;"]];
  const replacements: [string, string][] = [
    ["const RELAY_REPLY_TIMEOUT_MS = 5_000;", "const RELAY_REPLY_TIMEOUT_MS = 300;"],
    ...timeouts,
    ["const RCON_HOST = SERVICE;", 'const RCON_HOST = "127.0.0.1";'],
  ];
  for (const [line, local] of replacements) {
    expect(script).toContain(line);
    script = script.replace(line, local);
  }
  // In query mode, the game's query is reached on this computer too.
  script = script.replace("const QUERY_HOST = SERVICE;", 'const QUERY_HOST = "127.0.0.1";');
  const main = script.indexOf("main().catch(");
  expect(main).toBeGreaterThan(-1);
  const file = at(`agent-${randomBytes(4).toString("hex")}.mjs`);
  writeFileSync(file, `${script.slice(0, main)}export { handleAction };\n${extra}`);
  return (await import(pathToFileURL(file).href)) as T;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "opscrew-game-agent-")).replaceAll("\\", "/");
  for (const folder of ["game-data/world", "game-backups", "game-control", "game-console"]) {
    mkdirSync(at(folder), { recursive: true });
  }
  writeFileSync(at("game-data/world/level.dat"), "the world");
  writeFileSync(at("game-data/version.txt"), "build-1\n");
  docker = [];
  atStart = [];
  attachStatus = 101;
  stdin = [];
  gameEnv = [];
  gameStart = "t";
  gameLogs = Buffer.alloc(0);
  nextBuild = undefined;
  const socket =
    process.platform === "win32"
      ? `\\\\.\\pipe\\opscrew-game-agent-${randomBytes(6).toString("hex")}`
      : at("docker.sock");
  await fakeDocker(socket);
  vi.stubEnv("DOCKER_HOST", socket);
  vi.stubEnv("OPSCREW_PROJECT", "mc");
  vi.stubEnv("OPSCREW_GAME_AUDIT_LOG", at("audit.jsonl"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

/**
 * A fake console relay on the agent's console folder: a plain file stands in for the named pipe,
 * which Windows has none of. It takes each line the agent writes and, unless `silent`, answers
 * `<id> <exit>` in the reply file as the relay does.
 */
function fakeRelay(o: { exit?: number; silent?: boolean } = {}) {
  const pipe = at(`game-console/${CONSOLE_RELAY_PIPE}`);
  writeFileSync(pipe, "");
  const lines: string[] = [];
  const timer = setInterval(() => {
    const text = existsSync(pipe) ? readFileSync(pipe, "utf8") : "";
    if (text === "") return;
    writeFileSync(pipe, "");
    for (const line of text.split("\n").filter(Boolean)) {
      lines.push(line);
      const id = line.slice(0, line.indexOf(" "));
      if (!o.silent)
        writeFileSync(at(`game-console/${CONSOLE_RELAY_REPLY}`), `${id} ${o.exit ?? 0}\n`);
    }
  }, 10);
  return { lines, stop: () => clearInterval(timer) };
}

describe("the game-server agent's console-command", () => {
  const CONSOLE = { ...BOUNDS, allowedActions: ["console-command"] };
  const command = (requestId: string, line: string) => ({
    requestId,
    action: "console-command",
    command: line,
  });

  it("writes the line to the game container's stdin with attach, and replies that its delivery is unconfirmed", async () => {
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONSOLE, {
      requestId: "cmd-1",
      action: "console-command",
      command: "say hello",
    });
    expect(reply).toEqual({ ok: true, requestId: "cmd-1", status: 101, delivery: "unconfirmed" });
    await vi.waitFor(() => expect(stdin).toEqual(["say hello\n"]));
    expect(docker).toContain("POST /containers/mc-app-1/attach?stream=1&stdin=1");
    expect(audit().at(-1)).toMatchObject({
      requestId: "cmd-1",
      action: "console-command",
      command: "say hello",
      delivery: "unconfirmed",
      outcome: "ok",
    });
  });

  it("replies not ok when Docker refuses the attach", async () => {
    attachStatus = 403;
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONSOLE, command("cmd-2", "say hello"));
    expect(reply).toEqual({ ok: false, requestId: "cmd-2", status: 403, delivery: "unconfirmed" });
    expect(audit().at(-1)).toMatchObject({ delivery: "unconfirmed", outcome: "failed" });
  });

  describe("with console: linuxgsm", () => {
    const LINUXGSM = { ...CONSOLE, console: "linuxgsm" };

    it("writes the line to the console relay's pipe and replies ok on its exit 0, never attaching", async () => {
      const relay = fakeRelay();
      const agent = await loadAgent();
      const reply = await agent.handleAction(LINUXGSM, command("cmd-3", "say $(id); rm -rf /"));
      relay.stop();
      expect(reply).toEqual({ ok: true, requestId: "cmd-3", delivery: "console" });
      expect(relay.lines).toHaveLength(1);
      expect(relay.lines[0]).toMatch(/^[0-9a-f]{16} say \$\(id\); rm -rf \/$/);
      expect(docker.some((call) => call.includes("/attach"))).toBe(false);
      expect(audit().at(-1)).toMatchObject({
        requestId: "cmd-3",
        action: "console-command",
        command: "say $(id); rm -rf /",
        delivery: "console",
        outcome: "ok",
      });
    });

    it("replies an error when tmux did not take the command, naming the relay's exit", async () => {
      const relay = fakeRelay({ exit: 3 });
      const agent = await loadAgent();
      const reply = await agent.handleAction(LINUXGSM, command("cmd-4", "say hello"));
      relay.stop();
      expect(reply).toMatchObject({ ok: false, requestId: "cmd-4", delivery: "console" });
      expect(reply.error).toContain("exit 3");
      expect(audit().at(-1)).toMatchObject({ delivery: "console", exit: 3, outcome: "failed" });
    });

    it("replies an error, never ok, when the relay is not running or gives no reply", async () => {
      const agent = await loadAgent();
      const missing = await agent.handleAction(LINUXGSM, command("cmd-5", "say hello"));
      expect(missing).toMatchObject({ ok: false, requestId: "cmd-5", delivery: "console" });
      expect(missing.error).toContain("console relay is not running");
      expect(audit().at(-1)).toMatchObject({
        requestId: "cmd-5",
        action: "console-command",
        command: "say hello",
        delivery: "console",
        outcome: "failed",
        reason: missing.error,
      });

      const relay = fakeRelay({ silent: true });
      const silent = await agent.handleAction(LINUXGSM, command("cmd-6", "say hello"));
      relay.stop();
      expect(silent).toMatchObject({ ok: false, requestId: "cmd-6", delivery: "console" });
      expect(silent.error).toContain("no reply");
      expect(audit().at(-1)).toMatchObject({
        requestId: "cmd-6",
        delivery: "console",
        outcome: "failed",
        reason: silent.error,
      });
      expect(relay.lines).toHaveLength(1);
    });

    it("sends one line at a time, so two commands at once both reach the game in order", async () => {
      const relay = fakeRelay();
      const agent = await loadAgent();
      const replies = await Promise.all([
        agent.handleAction(LINUXGSM, command("cmd-8", "say one")),
        agent.handleAction(LINUXGSM, command("cmd-9", "say two")),
      ]);
      relay.stop();
      expect(replies).toEqual([
        { ok: true, requestId: "cmd-8", delivery: "console" },
        { ok: true, requestId: "cmd-9", delivery: "console" },
      ]);
      expect(relay.lines.map((line) => line.slice(line.indexOf(" ") + 1))).toEqual([
        "say one",
        "say two",
      ]);
    });

    it("refuses a newline or a control character before writing to the pipe", async () => {
      const relay = fakeRelay();
      const agent = await loadAgent();
      for (const line of ["say hi\nstop", "say\thi", "say \u001b[2J", "say \u0085hi", "\u009b2J"]) {
        const reply = await agent.handleAction(LINUXGSM, command("cmd-7", line));
        expect(reply.ok, JSON.stringify(line)).toBe(false);
      }
      relay.stop();
      expect(relay.lines).toEqual([]);
    });
  });
});

/** A Source RCON packet: size, id, type, the body and two NULs, little-endian. */
function rconPacket(id: number, type: number, body: string): Buffer {
  const text = Buffer.from(body, "utf8");
  const packet = Buffer.alloc(14 + text.length);
  packet.writeInt32LE(10 + text.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  text.copy(packet, 12);
  return packet;
}

interface FakeRcon {
  port: number;
  /** Each connection's packets from the agent, as `<type> <body>`. */
  connections: string[][];
}

/** A game whose answers don't carry the command's id: the id and type they have. */
const ZERO_ID = {
  /** Palworld: the login's own id, then id 0. */
  palworld: { login: undefined, answer: [0, 0] },
  /** Conan Exiles: id 0 for the login, then the login's id and type. */
  conan: { login: 0, answer: [1, 2] },
  /** HumanitZ: id 0 for both. */
  humanitz: { login: 0, answer: [0, 0] },
} as const;

/**
 * A fake game's RCON on this computer, as Valve's spec describes it: a login (type 3) with
 * `password` gets an empty answer (type 0) then the login's answer with its id (type 2), and with
 * another password the answer id -1 (or `loginId` in both cases); a command (type 2) gets `answer` with its id (type 0), or the
 * raw bytes `raw` in its place, nothing when `silent`, or the connection closed with `hangUp`.
 */
async function fakeRcon(o: {
  password: string;
  loginId?: number;
  answer?: (command: string) => string;
  raw?: Buffer;
  silent?: boolean;
  hangUp?: boolean;
}): Promise<FakeRcon> {
  const rcon: FakeRcon = { port: 0, connections: [] };
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    const packets: string[] = [];
    rcon.connections.push(packets);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
        const size = buffer.readInt32LE(0);
        const id = buffer.readInt32LE(4);
        const type = buffer.readInt32LE(8);
        const body = buffer.toString("utf8", 12, 4 + size - 2);
        buffer = buffer.subarray(4 + size);
        packets.push(`${type} ${body}`);
        if (type === 3) {
          socket.write(rconPacket(id, 0, ""));
          socket.write(rconPacket(o.loginId ?? (body === o.password ? id : -1), 2, ""));
        } else if (type === 2 && o.hangUp) {
          socket.end();
        } else if (type === 2 && !o.silent) {
          socket.write(o.raw ?? rconPacket(id, 0, o.answer?.(body) ?? ""));
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  rcon.port = typeof address === "object" && address !== null ? address.port : 0;
  closers.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return rcon;
}

/** What each test opened that its end closes. */
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("the game-server agent's console-command with console: rcon", () => {
  const PASSWORD = fakeSecret("generic-password", "rcon");
  const rconBounds = (port: number) => ({
    ...BOUNDS,
    allowedActions: ["console-command"],
    console: "rcon",
    rcon: { port, passwordVar: "RCON_PASSWORD" },
  });
  const command = (requestId: string, line: string) => ({
    requestId,
    action: "console-command",
    command: line,
  });

  beforeEach(() => {
    gameEnv = ["JAVA_OPTS=-Xmx2G", `RCON_PASSWORD=${PASSWORD}`];
  });

  it("logs in, sends the command and replies with the game's answer, one connection per command", async () => {
    expect(PASSWORD.length).toBeGreaterThanOrEqual(24);
    const answer = "There are 0 of a max of 20 players online:";
    const rcon = await fakeRcon({ password: PASSWORD, answer: () => answer });
    const agent = await loadAgent();
    const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-1", "list"));
    expect(reply).toEqual({ ok: true, requestId: "rc-1", delivery: "rcon", reply: answer });
    expect(rcon.connections).toEqual([[`3 ${PASSWORD}`, "2 list"]]);
    expect(docker.some((call) => call.includes("/attach"))).toBe(false);
    // The audit keeps the answer's length, never its text.
    expect(audit().at(-1)).toEqual({
      ts: expect.any(String),
      requestId: "rc-1",
      action: "console-command",
      command: "list",
      delivery: "rcon",
      outcome: "ok",
      replyLength: answer.length,
    });
    expect(read("audit.jsonl")).not.toContain("players online");

    await agent.handleAction(rconBounds(rcon.port), command("rc-2", "say hi"));
    expect(rcon.connections).toHaveLength(2);
    expect(rcon.connections[1]).toEqual([`3 ${PASSWORD}`, "2 say hi"]);
  });

  it("redacts an answer that ends with a part of the password", async () => {
    for (const length of [4, 12, PASSWORD.length - 1]) {
      const rcon = await fakeRcon({
        password: PASSWORD,
        answer: () => `You said: ${PASSWORD.slice(0, length)}`,
      });
      const agent = await loadAgent();
      const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-14", "list"));
      expect(reply).toMatchObject({ ok: true, reply: "You said: [REDACTED]" });
    }
    for (const after of ["\n", '"', '"\r\n', "' ", "`\n"]) {
      const rcon = await fakeRcon({
        password: PASSWORD,
        answer: () => `password: "${PASSWORD.slice(0, 12)}${after}`,
      });
      const agent = await loadAgent();
      const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-14", "list"));
      expect(reply).toMatchObject({ ok: true, reply: `password: "[REDACTED]${after}` });
    }
  });

  it("redacts a secret among the start parameters an answer repeats", async () => {
    const rcon = await fakeRcon({
      password: PASSWORD,
      answer: () => "started: ./game -port 1 -adminpassword sesame1\nready",
    });
    const agent = await loadAgent();
    expect(await agent.handleAction(rconBounds(rcon.port), command("rc-15", "list"))).toMatchObject(
      {
        ok: true,
        reply: "started: ./game -port 1 -adminpassword [REDACTED]\nready",
      },
    );
  });

  it("redacts the password from the reply and the audit, when the game echoes it or the command holds it", async () => {
    const rcon = await fakeRcon({ password: PASSWORD, answer: (line) => `You said: ${line}` });
    const agent = await loadAgent();
    const reply = await agent.handleAction(
      rconBounds(rcon.port),
      command("rc-3", `say ${PASSWORD}`),
    );
    expect(reply).toEqual({
      ok: true,
      requestId: "rc-3",
      delivery: "rcon",
      reply: "You said: say [REDACTED]",
    });
    expect(audit().at(-1)).toMatchObject({ command: "say [REDACTED]", outcome: "ok" });
    expect(read("audit.jsonl")).not.toContain(PASSWORD);
  });

  it("replies an error, never ok, when the game refuses the password, sending no command", async () => {
    const rcon = await fakeRcon({ password: `${PASSWORD}-other`, answer: () => "ran" });
    const agent = await loadAgent();
    const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-4", "stop"));
    expect(reply).toMatchObject({ ok: false, requestId: "rc-4", delivery: "rcon" });
    expect(reply.error).toContain("refused the password");
    expect(rcon.connections).toEqual([[`3 ${PASSWORD}`]]);
    expect(audit().at(-1)).toMatchObject({
      requestId: "rc-4",
      command: "stop",
      delivery: "rcon",
      outcome: "failed",
      reason: reply.error,
    });
    expect(read("audit.jsonl")).not.toContain(PASSWORD);
  });

  it("replies an error, sending no command, when the login's answer carries neither its id nor -1", async () => {
    const rcon = await fakeRcon({ password: PASSWORD, loginId: 7, answer: () => "ran" });
    const agent = await loadAgent();
    const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-11", "stop"));
    expect(reply).toMatchObject({ ok: false, requestId: "rc-11", delivery: "rcon" });
    expect(reply.error).toContain("unexpected id (7)");
    expect(rcon.connections).toEqual([[`3 ${PASSWORD}`]]);
  });

  it("refuses a line over 256 characters, a newline or a control character before connecting", async () => {
    const rcon = await fakeRcon({ password: PASSWORD, answer: () => "ran" });
    const agent = await loadAgent();
    for (const line of ["x".repeat(257), "say hi\nstop", "say\thi", "say \u001b[2J", "\u009b2J"]) {
      const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-12", line));
      expect(reply, JSON.stringify(line)).toMatchObject({ ok: false, requestId: "rc-12" });
    }
    expect(rcon.connections).toEqual([]);
  });

  it("replies an error when the game gives no answer in time, or closes the connection first", async () => {
    const rcon = await fakeRcon({ password: PASSWORD, silent: true });
    const agent = await loadAgent();
    const silent = await agent.handleAction(rconBounds(rcon.port), command("rc-5", "list"));
    expect(silent).toMatchObject({ ok: false, requestId: "rc-5", delivery: "rcon" });
    expect(silent.error).toContain("no answer within");
    expect(audit().at(-1)).toMatchObject({ requestId: "rc-5", outcome: "failed" });

    const hangUp = await fakeRcon({ password: PASSWORD, hangUp: true });
    const closed = await agent.handleAction(rconBounds(hangUp.port), command("rc-6", "list"));
    expect(closed).toMatchObject({ ok: false, requestId: "rc-6", delivery: "rcon" });
    expect(closed.error).toContain("closed the connection before it answered");
  });

  it("replies an error for an oversized or malformed packet, reading no answer from it", async () => {
    for (const size of [4096 + 11, 9, -1]) {
      const head = Buffer.alloc(12);
      head.writeInt32LE(size, 0);
      head.writeInt32LE(2, 4);
      const rcon = await fakeRcon({ password: PASSWORD, raw: head });
      const agent = await loadAgent();
      const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-7", "list"));
      expect(reply, String(size)).toMatchObject({ ok: false, requestId: "rc-7", delivery: "rcon" });
      expect(reply.error).toContain("malformed or oversized packet");
    }
    // A packet of a valid size that doesn't end with its two NULs.
    const unterminated = rconPacket(2, 0, "ran");
    unterminated.write("xy", unterminated.length - 2);
    const bad = await fakeRcon({ password: PASSWORD, raw: unterminated });
    const badReply = await (await loadAgent()).handleAction(
      rconBounds(bad.port),
      command("rc-13", "list"),
    );
    expect(badReply).toMatchObject({ ok: false, requestId: "rc-13", delivery: "rcon" });
    expect(badReply.error).toContain("does not end with the two NUL bytes");
    // A full answer of 4 KiB is taken.
    const longest = "x".repeat(4096);
    const rcon = await fakeRcon({ password: PASSWORD, answer: () => longest });
    const agent = await loadAgent();
    const reply = await agent.handleAction(rconBounds(rcon.port), command("rc-8", "list"));
    expect(reply).toMatchObject({ ok: true, reply: longest });
  });

  it("fails closed, connecting to nothing, when the game's environment lacks the password or holds a short one", async () => {
    const rcon = await fakeRcon({ password: PASSWORD, answer: () => "ran" });
    const agent = await loadAgent();
    gameEnv = ["JAVA_OPTS=-Xmx2G"];
    const missing = await agent.handleAction(rconBounds(rcon.port), command("rc-9", "list"));
    expect(missing).toMatchObject({ ok: false, requestId: "rc-9", delivery: "rcon" });
    expect(missing.error).toContain("has no RCON_PASSWORD in its environment");

    gameEnv = [`RCON_PASSWORD=${PASSWORD.slice(0, 23)}`];
    const short = await agent.handleAction(rconBounds(rcon.port), command("rc-10", "list"));
    expect(short).toMatchObject({ ok: false, requestId: "rc-10", delivery: "rcon" });
    expect(short.error).toContain("fewer than 24 characters");
    expect(rcon.connections).toEqual([]);
    expect(audit().at(-1)).toMatchObject({ requestId: "rc-10", outcome: "failed" });
  });
});

/** Makes a named pipe at `path` under the test's folder. */
function mkfifo(path: string): void {
  expect(spawnSync("mkfifo", [at(path)]).status).toBe(0);
}

// The game controls the tmux server the relay talks to, so the agent treats the files it reads
// there, and the game's data, as untrusted: a named pipe in a file's place never blocks it.
// Windows has no named pipes Node can open.
describe.skipIf(process.platform === "win32")(
  "the game-server agent's reads of untrusted files",
  () => {
    it("reads no reply from a named pipe in the reply's place, and replies that none came", async () => {
      const relay = fakeRelay({ silent: true });
      mkfifo(`game-console/${CONSOLE_RELAY_REPLY}`);
      const agent = await loadAgent();
      const reply = await agent.handleAction(
        { ...BOUNDS, allowedActions: ["console-command"], console: "linuxgsm" },
        { requestId: "cmd-10", action: "console-command", command: "say hello" },
      );
      relay.stop();
      expect(reply).toMatchObject({ ok: false, requestId: "cmd-10", delivery: "console" });
      expect(reply.error).toContain("no reply");
    });

    it("reads no build from a named pipe in the build marker's place", async () => {
      rmSync(at("game-data/version.txt"));
      mkfifo("game-data/version.txt");
      // The game has applied this id already, so its fake entrypoint writes no build.
      writeFileSync(at("game-data/.last-update"), "req-0009");
      const agent = await loadAgent();
      const reply = await agent.handleAction(BOUNDS, {
        requestId: "req-0009",
        action: "game-update",
      });
      expect(reply.ok).toBe(true);
      expect(reply).not.toHaveProperty("buildBefore");
      expect(reply).not.toHaveProperty("buildAfter");
    });

    it("refuses a config edit when a named pipe is in the config's place, without blocking", async () => {
      mkfifo("game-data/server.properties");
      const agent = await loadAgent();
      const reply = await agent.handleAction(
        {
          ...BOUNDS,
          allowedActions: ["config-edit"],
          writableConfigs: [{ path: "server.properties", allowedKeys: ["motd"] }],
        },
        {
          requestId: "cfg-1",
          action: "config-edit",
          path: "server.properties",
          updates: { motd: "hello" },
        },
      );
      expect(reply).toMatchObject({ ok: false, requestId: "cfg-1" });
      expect(reply.error).toContain("not a regular file");
    });
  },
);

describe("the game-server agent's reads of the build marker", () => {
  it("reads only the start of a huge marker, its first line cut to 128 characters and marked", async () => {
    writeFileSync(at("game-data/version.txt"), "y".repeat(1024 * 1024));
    nextBuild = "z".repeat(1024 * 1024);
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0010",
      action: "game-update",
    });
    expect(reply.ok).toBe(true);
    expect(reply.buildBefore).toBe(`${"y".repeat(128)}...[truncated]`);
    expect(reply.buildAfter).toBe(`${"z".repeat(128)}...[truncated]`);
  });
});

describe("the game-server agent's config-edit", () => {
  const CONFIG = {
    ...BOUNDS,
    allowedActions: ["config-edit"],
    writableConfigs: [
      { path: "serverfiles/server.properties", allowedKeys: ["motd", "max-players"] },
    ],
  };
  const file = "game-data/serverfiles/server.properties";
  const original = "# A server\nmotd=A server\npvp=true\n";
  const edit = (requestId: string, updates: Record<string, string>) => ({
    requestId,
    action: "config-edit",
    path: "serverfiles/server.properties",
    updates,
  });

  beforeEach(() => {
    mkdirSync(at("game-data/serverfiles"));
    writeFileSync(at(file), original);
    chmodSync(at(file), 0o640);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sets the allowlisted keys in place, keeping the file's owner, group and mode, with no blank line added", async () => {
    const before = statSync(at(file));
    const agent = await loadAgent();
    const first = await agent.handleAction(
      CONFIG,
      edit("cfg-1", { motd: "New", "max-players": "20" }),
    );
    expect(first).toEqual({ ok: true, requestId: "cfg-1" });
    const second = await agent.handleAction(CONFIG, edit("cfg-2", { motd: "Again" }));
    expect(second).toEqual({ ok: true, requestId: "cfg-2" });

    expect(read(file)).toBe("# A server\nmotd=Again\npvp=true\nmax-players=20\n");
    const after = statSync(at(file));
    expect([after.uid, after.gid, after.mode]).toEqual([before.uid, before.gid, before.mode]);
    expect(readdirSync(at("game-data/serverfiles"))).toEqual(["server.properties"]);
    expect(audit().at(-1)).toMatchObject({
      requestId: "cfg-2",
      action: "config-edit",
      target: "serverfiles/server.properties",
      keys: ["motd"],
      outcome: "ok",
    });
  });

  it.each([
    ["a command substitution", "$(x)"],
    ["a variable", "$HOME"],
    ["a backtick", "a`b"],
    ["a newline", "a\nb"],
    ["a carriage return", "a\rb"],
    ["a control character", "a\tb"],
    ["a line separator", "a\u2028b"],
    ["a paragraph separator", "a\u2029b"],
    ["a backslash at the end", "a\\"],
    ["a semicolon", "x; sv_cheats 1"],
    ["more than 1024 characters", "x".repeat(1025)],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a boolean", true],
    ["null", null],
    ["an object", { a: 1 }],
  ])("refuses a value with %s and writes nothing", async (_label, value) => {
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONFIG, {
      ...edit("cfg-4", {}),
      updates: { "max-players": "20", motd: value },
    });

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('Config value for "motd"');
    expect(reply.error).toContain("without control characters, $, ` or ;");
    expect(read(file)).toBe(original);
    expect(readdirSync(at("game-data/serverfiles"))).toEqual(["server.properties"]);
    expect(audit().at(-1)).toMatchObject({ requestId: "cfg-4", outcome: "refused" });
  });

  it("still sets plain values and finite numbers, MOTD punctuation included", async () => {
    const agent = await loadAgent();
    const motd = "Welcome! Ready? Rules: no griefing, be kind - see /rules (v2.1)_ok";
    let n = 0;
    for (const [value, written] of [
      ["My Server 2", "My Server 2"],
      ["100", "100"],
      ["true", "true"],
      [motd, motd],
      ["x".repeat(1024), "x".repeat(1024)],
      ["\u00a7cHello", "\u00a7cHello"],
      ["Bob's World", "Bob's World"],
      ["Tom & Jerry", "Tom & Jerry"],
      ['a|b<c>d"e', 'a|b<c>d"e'],
      ["C:\\games\\x", "C:\\games\\x"],
      [100, "100"],
      [2.5, "2.5"],
      [-3, "-3"],
    ] as const) {
      const id = `cfg-ok-${n++}`;
      expect(
        await agent.handleAction(CONFIG, { ...edit(id, {}), updates: { motd: value } }),
      ).toEqual({ ok: true, requestId: id });
      expect(read(file)).toBe(`# A server\nmotd=${written}\npvp=true\n`);
    }
  });

  it("refuses an edit with no keys or more than 50, and writes nothing", async () => {
    const keys = Array.from({ length: 51 }, (_, i) => `k${i}`);
    const agent = await loadAgent();
    const empty = await agent.handleAction(CONFIG, edit("cfg-11", {}));
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain("1 to 50 keys");
    const many = await agent.handleAction(
      {
        ...CONFIG,
        writableConfigs: [{ path: "serverfiles/server.properties", allowedKeys: keys }],
      },
      edit("cfg-12", Object.fromEntries(keys.map((key) => [key, "1"]))),
    );
    expect(many.ok).toBe(false);
    expect(many.error).toContain("1 to 50 keys");
    expect(read(file)).toBe(original);
  });

  it("refuses to edit a file with a line continued by a backslash", async () => {
    const continued = "motd=A long \\\n  server name\npvp=true\n";
    writeFileSync(at(file), continued);
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONFIG, edit("cfg-13", { "max-players": "20" }));
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("continued");
    expect(read(file)).toBe(continued);
  });

  it("refuses a file over 1 MiB before reading it, leaving it as it is", async () => {
    const big = `motd=${"x".repeat(1024 * 1024)}\n`;
    writeFileSync(at(file), big);
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONFIG, edit("cfg-16", { motd: "New" }));
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("1 MiB");
    expect(read(file)).toBe(big);
  });

  it("refuses a file that isn't valid UTF-8, leaving it as it is", async () => {
    const latin1 = Buffer.from("motd=Caf\xe9\npvp=true\n", "latin1");
    writeFileSync(at(file), latin1);
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONFIG, edit("cfg-17", { motd: "New" }));
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("UTF-8");
    expect(readFileSync(at(file)).equals(latin1)).toBe(true);
  });

  it("refuses a granted file that doesn't exist yet, creating nothing", async () => {
    rmSync(at(file));
    const agent = await loadAgent();
    const reply = await agent.handleAction(CONFIG, edit("cfg-14", { motd: "New" }));
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("doesn't exist");
    expect(readdirSync(at("game-data/serverfiles"))).toEqual([]);
  });

  it("still edits a game's config inside a dot-folder", async () => {
    const relPath = ".klei/DoNotStarveTogether/Cluster_1/cluster.ini";
    mkdirSync(at("game-data/.klei/DoNotStarveTogether/Cluster_1"), { recursive: true });
    writeFileSync(at(`game-data/${relPath}`), "cluster_name=old\n");
    const agent = await loadAgent();
    const reply = await agent.handleAction(
      { ...CONFIG, writableConfigs: [{ path: relPath, allowedKeys: ["cluster_name"] }] },
      {
        requestId: "cfg-15",
        action: "config-edit",
        path: relPath,
        updates: { cluster_name: "Bob's World" },
      },
    );
    expect(reply).toEqual({ ok: true, requestId: "cfg-15" });
    expect(read(`game-data/${relPath}`)).toBe("cluster_name=Bob's World\n");
  });

  it.each([
    "config-lgsm/x/common.cfg",
    "lgsm/config-lgsm/x/x.cfg",
    "secrets-common.cfg",
    ".tmux.conf",
    ".config/tmux/tmux.conf",
    ".config/systemd/user/game.conf",
    ".config/pip/pip.conf",
    ".pip/pip.conf",
    ".config/pip.conf",
    ".config/containers/a.conf",
    ".config/user-tmpfiles.d/a.conf",
    ".gnupg/gpg.conf",
  ])(
    "refuses an edit of LinuxGSM's own config file %j even when the bounds grant it",
    async (relPath) => {
      const folder = relPath.split("/").slice(0, -1).join("/");
      if (folder) mkdirSync(at(`game-data/${folder}`), { recursive: true });
      writeFileSync(at(`game-data/${relPath}`), "motd=old\n");
      const agent = await loadAgent();
      const reply = await agent.handleAction(
        { ...CONFIG, writableConfigs: [{ path: relPath, allowedKeys: ["motd"] }] },
        { requestId: "cfg-10", action: "config-edit", path: relPath, updates: { motd: "new" } },
      );

      expect(reply.ok).toBe(false);
      expect(reply.error).toContain("LinuxGSM");
      expect(read(`game-data/${relPath}`)).toBe("motd=old\n");
    },
  );

  it("grants no key through a typed entry until the typed agent lands (feature 089)", async () => {
    const agent = await loadAgent();
    const typed = {
      path: "serverfiles/server.properties",
      format: "properties",
      fields: [{ pointer: "/motd", access: "read-write", type: "string", maxLength: 64 }],
    };
    const reply = await agent.handleAction(
      { ...CONFIG, writableConfigs: [typed] },
      edit("cfg-11", { motd: "New" }),
    );

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("Config key not allowlisted: motd");
    expect(read(file)).toBe(original);
  });

  describe("in an .ini file, by the rules of INI values", () => {
    const ini = "serverfiles/Game.ini";
    const send = async (text: string, value: string) => {
      writeFileSync(at(`game-data/${ini}`), text);
      const agent = await loadAgent();
      return agent.handleAction(
        { ...CONFIG, writableConfigs: [{ path: ini, allowedKeys: ["Name"] }] },
        { requestId: "cfg-20", action: "config-edit", path: ini, updates: { Name: value } },
      );
    };

    it.each(["{", "}", "a{b}", "x\\", "a|[S]", "a|b=c"])("refuses the value %j", async (value) => {
      const text = "[S]\nName=old\nOther=1\n";
      const reply = await send(text, value);
      expect(reply.ok).toBe(false);
      expect(reply.error).toContain("in an .ini file also without { or }");
      expect(read(`game-data/${ini}`)).toBe(text);
    });

    it.each([
      "[S]\nName=old\nX={\nOther=1\n}\n",
      "[S]\n; {\nName=old\n",
      "[S]\nX={ // }\nName=old\n",
    ])("applies the value rules of .ini files to %j", async (text) => {
      const reply = await send(text, "new");
      expect(reply.ok).toBe(false);
      expect(reply.error).toContain("has continued lines");
      expect(read(`game-data/${ini}`)).toBe(text);
    });

    it("still sets a plain value beside braces that close on their line", async () => {
      expect(await send('[S]\nName=old\nX={1}\nY="{"\n', "[EU] A | B")).toMatchObject({ ok: true });
      expect(read(`game-data/${ini}`)).toBe('[S]\nName=[EU] A | B\nX={1}\nY="{"\n');
    });
  });

  it("leaves a file of another user as it is, since the agent's copy would change its owner", async () => {
    const agent = await loadAgent();
    // The game's own user owns the file: the edit's first fstat, the file's, reports its ids.
    const fstat = fs.fstatSync;
    vi.spyOn(fs, "fstatSync").mockImplementationOnce(((fd: number) =>
      Object.assign(fstat(fd), { uid: 4242, gid: 4343 })) as typeof fs.fstatSync);
    const reply = await agent.handleAction(CONFIG, edit("cfg-3", { motd: "New" }));

    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("belongs to uid 4242 and gid 4343");
    expect(reply.error).toContain("Make the game's files belong to the deploy user");
    expect(read(file)).toBe(original);
    expect(readdirSync(at("game-data/serverfiles"))).toEqual(["server.properties"]);
    expect(audit().at(-1)).toMatchObject({
      requestId: "cfg-3",
      action: "config-edit",
      target: "serverfiles/server.properties",
      outcome: "refused",
    });
  });
});

describe("the game-server agent's status times (feature 101)", () => {
  const NOW = "2026-12-23T10:00:00.250Z";
  const STATUS = { requestId: "t-1", action: "status" };
  const base = { ok: true, requestId: "t-1", image: "sha256:game", at: NOW };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("carries the agent's clock and the running container's start, as Docker gives it", async () => {
    gameStart = "2026-12-23T09:00:00.123456789Z";
    for (const script of [renderGameAgentScript(), renderGameAgentScript({ query: true })]) {
      const agent = await loadAgent(script);
      expect(await agent.handleAction(BOUNDS, STATUS)).toEqual({
        ...base,
        status: "running",
        startedAt: gameStart,
      });
    }
  });

  it("leaves the start out for a stopped game and for a start Docker doesn't know", async () => {
    const agent = await loadAgent();
    for (const unknown of ["0001-01-01T00:00:00Z", "t", ""]) {
      gameStart = unknown;
      expect(await agent.handleAction(BOUNDS, STATUS)).toEqual({ ...base, status: "running" });
    }
    gameStart = "2026-12-23T09:00:00Z";
    await agent.handleAction({ ...BOUNDS, allowedActions: ["stop"] }, { action: "stop" });
    expect(await agent.handleAction(BOUNDS, STATUS)).toEqual({ ...base, status: "exited" });
  });
});

describe("the game-server agent's game-update", () => {
  it.each([
    "config-lgsm/x/common.cfg",
    "lgsm/config-lgsm/x/x.cfg",
    "secrets-common.cfg",
    ".tmux.conf",
    ".config/tmux/tmux.conf",
  ])(
    "refuses an update whose build marker is LinuxGSM's own file %j, before stopping the game",
    async (marker) => {
      const agent = await loadAgent();
      const reply = await agent.handleAction(
        { ...BOUNDS, updateLimits: { ...BOUNDS.updateLimits, buildMarkerPath: marker } },
        { requestId: "req-0100", action: "game-update" },
      );
      expect(reply.ok).toBe(false);
      expect(reply.error).toContain("LinuxGSM");
      expect(docker.filter((call) => call.startsWith("POST"))).toEqual([]);
      expect(readdirSync(at("game-backups"))).toEqual([]);
      expect(request()).toBeUndefined();
    },
  );

  it("asks the game for its own update with the request's id, after the backup and before the start", async () => {
    writeFileSync(at(`game-control/${GAME_AGENT_UPDATE_REQUEST_FILE}`), "an-earlier-id\n");
    writeFileSync(at("game-data/.last-update"), "an-earlier-id");
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0001",
      action: "game-update",
    });
    expect(reply).toMatchObject({
      ok: true,
      requestId: "req-0001",
      buildBefore: "build-1",
      buildAfter: "build-2",
    });
    expect(docker.map((call) => call.replace(/^(\w+) .*\//, "$1 "))).toEqual([
      "GET json",
      "POST stop",
      "POST start",
      "GET json",
    ]);
    // The game found the new id at its start, with the world backup already taken.
    expect(atStart).toEqual([{ request: "req-0001\n", backups: [reply.backupId] }]);
    // Written as a temp file renamed into place: nothing else is left in the folder.
    expect(readdirSync(at("game-control"))).toEqual([GAME_AGENT_UPDATE_REQUEST_FILE]);
    expect(read(`game-backups/${reply.backupId}/level.dat`)).toBe("the world");
    expect(read("game-data/world/level.dat")).toBe("the world");
    expect(audit().at(-1)).toMatchObject({
      requestId: "req-0001",
      action: "game-update",
      backupId: reply.backupId,
      updateRequestId: "req-0001",
      buildBefore: "build-1",
      buildAfter: "build-2",
      outcome: "ok",
    });
  });

  it("replies with the build before and after, read from the build marker its bounds name", async () => {
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0005",
      action: "game-update",
    });
    expect(reply.ok).toBe(true);
    expect(reply.buildBefore).toBe("build-1");
    expect(reply.buildAfter).toBe("build-2");
  });

  it("leaves buildAfter out of reply and audit when the build marker is unchanged", async () => {
    writeFileSync(at("game-data/.last-update"), "req-0007");
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0007",
      action: "game-update",
    });
    expect(reply.ok).toBe(true);
    expect(reply.buildBefore).toBe("build-1");
    expect(reply).not.toHaveProperty("buildAfter");
    const entry = audit().at(-1);
    expect(entry).toMatchObject({
      requestId: "req-0007",
      action: "game-update",
      buildBefore: "build-1",
      outcome: "ok",
    });
    expect(entry).not.toHaveProperty("buildAfter");
  });

  it("leaves the builds out of its reply without a build marker, and the audit records the image and start", async () => {
    const { buildMarkerPath: _, ...updateLimits } = BOUNDS.updateLimits;
    const unmarked = { ...BOUNDS, updateLimits };
    // No marker path, then a marker path whose file is not there: neither names a build. The same
    // id both times, so the fake game updates once and writes no marker file the second time.
    for (const bounds of [unmarked, BOUNDS]) {
      rmSync(at("game-data/version.txt"), { force: true });
      const agent = await loadAgent();
      const reply = await agent.handleAction(bounds, {
        requestId: "req-0006",
        action: "game-update",
      });
      expect(reply.ok).toBe(true);
      expect(reply).not.toHaveProperty("buildBefore");
      expect(reply).not.toHaveProperty("buildAfter");
      expect(audit().at(-1)).toMatchObject({
        action: "game-update",
        buildBefore: "sha256:game@t",
        buildAfter: "sha256:game@t",
        outcome: "ok",
      });
    }
  });

  it("asks for no update when the backup fails, and starts the game again", async () => {
    writeFileSync(at(`game-control/${GAME_AGENT_UPDATE_REQUEST_FILE}`), "an-earlier-id\n");
    writeFileSync(at("game-data/.last-update"), "an-earlier-id");
    const agent = await loadAgent();
    const bounds = { ...BOUNDS, backupLimits: { ...BOUNDS.backupLimits, minFreeDiskMb: 10 ** 12 } };
    const reply = await agent.handleAction(bounds, {
      requestId: "req-0002",
      action: "game-update",
    });
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("Insufficient free disk");
    expect(request()).toBe("an-earlier-id\n");
    expect(readdirSync(at("game-control"))).toEqual([GAME_AGENT_UPDATE_REQUEST_FILE]);
    expect(atStart).toEqual([{ request: "an-earlier-id\n", backups: [] }]);
    expect(read("game-data/version.txt")).toBe("build-1\n");
    expect(docker.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /containers/mc-app-1/stop",
      "POST /containers/mc-app-1/start",
    ]);
    expect(audit().at(-1)).toMatchObject({
      requestId: "req-0002",
      action: "game-update",
      outcome: "refused",
    });
    expect(audit().at(-1)).not.toHaveProperty("updateRequestId");
  });

  it("leaves no temp file behind when writing the request fails, and every writer shares writeAtomic", async () => {
    // A folder where the request goes: the rename into place fails after the temp file is written.
    mkdirSync(at(`game-control/${GAME_AGENT_UPDATE_REQUEST_FILE}/held`), { recursive: true });
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0004",
      action: "game-update",
    });
    expect(reply.ok).toBe(false);
    expect(readdirSync(at("game-control"))).toEqual([GAME_AGENT_UPDATE_REQUEST_FILE]);
    expect(docker.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /containers/mc-app-1/stop",
      "POST /containers/mc-app-1/start",
    ]);
    // The game started again and found no request file: only the folder in its place.
    expect(atStart.map((start) => start.request)).toEqual([undefined]);
    // One temp-file writer, used by the update request, the config edit and the pin.
    const script = renderGameAgentScript();
    expect(script.match(/\.tmp-/g)).toHaveLength(1);
    expect(script.match(/writeAtomic\(/g)).toHaveLength(4);
  });

  it("refuses a request id that is not one safe line, or a missing control folder, before stopping the game", async () => {
    const agent = await loadAgent();
    for (const requestId of ["two\nlines", "../up", "", "x".repeat(129)]) {
      const reply = await agent.handleAction(BOUNDS, { requestId, action: "game-update" });
      expect(reply.ok, requestId).toBe(false);
      expect(reply.error).toContain("request id");
    }
    rmSync(at("game-control"), { recursive: true });
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0003",
      action: "game-update",
    });
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain("game-control");
    expect(docker.filter((call) => call.startsWith("POST"))).toEqual([]);
    expect(readdirSync(at("game-backups"))).toEqual([]);
    expect(existsSync(at("game-control"))).toBe(false);
  });
});

describe("the game-server agent's typed config-edit (feature 089)", () => {
  /** Arma Reforger's config in the shape of LinuxGSM's default (research.md R4), fake secrets in it. */
  const ARMA_TEXT = expandFakeSecrets(
    [
      "{",
      '    "bindAddress": "",',
      '    "bindPort": 2001,',
      '    "rcon": {',
      '        "address": "",',
      '        "port": 19999,',
      '        "password": "{{FAKE:generic-password:rcon}}",',
      '        "permission": "monitor"',
      "    },",
      '    "game": {',
      '        "name": "OpsCrew fixture server",',
      '        "password": "{{FAKE:generic-password:game}}",',
      '        "passwordAdmin": "{{FAKE:generic-password:admin}}",',
      '        "admins" : [],',
      '        "maxPlayers": 64,',
      '        "visible": true,',
      '        "gameProperties": {',
      '            "serverMaxViewDistance": 2500,',
      '            "disableThirdPerson": false',
      "        },",
      '        "mods": []',
      "    }",
      "}",
      "",
    ].join("\n"),
  );
  const SECRETS = ["rcon", "game", "admin"].map((seed) => fakeSecret("generic-password", seed));
  const ARMA_PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
  const ARMA_PATCHED = ARMA_TEXT.replace('"maxPlayers": 64', '"maxPlayers": 48').replace(
    '"disableThirdPerson": false',
    '"disableThirdPerson": true',
  );
  const ARMA_FILE = "serverfiles/armarserver_config.json";
  const ARMA = {
    path: ARMA_FILE,
    format: "json",
    fields: [
      { pointer: "/game/name", access: "read-write", type: "string", maxLength: 64 },
      { pointer: "/game/maxPlayers", access: "read-write", type: "integer", min: 1, max: 128 },
      { pointer: "/game/visible", access: "read-write", type: "boolean" },
      {
        pointer: "/game/gameProperties/disableThirdPerson",
        access: "read-write",
        type: "boolean",
      },
      { pointer: "/bindPort", access: "read", type: "integer", min: 1, max: 65535 },
    ],
  };
  const LEGACY_FILE = "serverfiles/server.properties";
  const LEGACY_TEXT = "# A server\nmotd=A server\npvp=true\n";
  const TYPED = {
    ...BOUNDS,
    schemaVersion: 2,
    allowedActions: ["status", "config-edit", "game-update"],
    writableConfigs: [ARMA, { path: LEGACY_FILE, allowedKeys: ["motd"] }],
  };
  const arma = () => read(`game-data/${ARMA_FILE}`);
  const temps = (folder: string) =>
    readdirSync(at(folder)).filter((name) => name.includes(".tmp-"));
  const configRequest = (op: string, more: Record<string, unknown> = {}) => ({
    requestId: `${op}-${randomBytes(3).toString("hex")}`,
    action: "config-edit",
    op,
    file: ARMA_FILE,
    ...more,
  });

  interface TypedAgent extends Agent {
    setUpdateInFlight(value: boolean): void;
    CONFIG_CAPABILITY: object;
  }
  const loadTyped = () =>
    loadAgent<TypedAgent>(
      renderGameAgentScript({ typedConfigs: true }),
      "export function setUpdateInFlight(value) { updateInFlight = value; }\nexport { CONFIG_CAPABILITY };\n",
    );
  const fixtureScript = () =>
    readFileSync(new URL("./__fixtures__/game-agent-0.2.17.mjs", import.meta.url), "utf8");

  /** Reads the Arma file and returns its revision. */
  async function revisionOf(agent: Agent): Promise<string> {
    const reply = await agent.handleAction(TYPED, configRequest("read"));
    expect(reply.ok).toBe(true);
    return reply.revision as string;
  }

  /** The FileHandle methods a test faults. */
  type HandleMethods = Record<
    "write" | "sync" | "stat",
    (this: unknown, ...args: unknown[]) => Promise<unknown>
  >;

  /** FileHandle's prototype, so a test can fault a handle's write, sync or stat. */
  async function handlePrototype(): Promise<HandleMethods> {
    const handle = await fsp.open(at("game-data/version.txt"));
    const proto = Object.getPrototypeOf(handle) as HandleMethods;
    await handle.close();
    return proto;
  }

  beforeEach(() => {
    mkdirSync(at("game-data/serverfiles"));
    mkdirSync(at("game-config-recovery"));
    writeFileSync(at(`game-data/${ARMA_FILE}`), ARMA_TEXT);
    writeFileSync(at(`game-data/${LEGACY_FILE}`), LEGACY_TEXT);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads the granted fields with a revision, holding back the secrets and sending no other field", async () => {
    const agent = await loadTyped();
    const reply = await agent.handleAction(TYPED, configRequest("read", { requestId: "read-1" }));
    expect(reply).toEqual({
      ok: true,
      requestId: "read-1",
      op: "read",
      file: ARMA_FILE,
      format: "json",
      adapter: "json@1",
      revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
      requireStopped: false,
      running: true,
      fields: [
        {
          pointer: "/game/name",
          type: "string",
          access: "read-write",
          state: "set",
          value: "OpsCrew fixture server",
        },
        {
          pointer: "/game/maxPlayers",
          type: "integer",
          access: "read-write",
          state: "set",
          value: 64,
        },
        {
          pointer: "/game/visible",
          type: "boolean",
          access: "read-write",
          state: "set",
          value: true,
        },
        {
          pointer: "/game/gameProperties/disableThirdPerson",
          type: "boolean",
          access: "read-write",
          state: "set",
          value: false,
        },
        { pointer: "/bindPort", type: "integer", access: "read", state: "set", value: 2001 },
      ],
    });
    expect(audit().at(-1)).toEqual({
      ts: expect.any(String),
      requestId: "read-1",
      action: "config-edit",
      op: "read",
      file: ARMA_FILE,
      adapter: "json@1",
      outcome: "ok",
    });
    for (const secret of SECRETS) {
      expect(JSON.stringify(reply)).not.toContain(secret);
      expect(read("audit.jsonl")).not.toContain(secret);
    }
  });

  it("sets a setting in an object named with digits, and nothing in an array", async () => {
    const file = "serverfiles/GameXishu.json";
    const text =
      '{\n  "10": { "ExpRatio": 1, "b": [ 1 ] },\n  "1": { "ExpRatio" : 2 },\n  "list": [ 5, 6 ],\n  "0": {}\n}\n';
    writeFileSync(at(`game-data/${file}`), text);
    const fields = ["/1/ExpRatio", "/list/0"].map((pointer) => ({
      ...{ pointer, access: "read-write", type: "integer", min: 0, max: 9 },
    }));
    const bounds = { ...TYPED, writableConfigs: [{ path: file, format: "json", fields }] };
    const agent = await loadTyped();
    const read1 = await agent.handleAction(bounds, configRequest("read", { file }));
    expect(read1.fields).toMatchObject([{ state: "set", value: 2 }, { state: "invalid" }]);
    const patch = (set: object) =>
      agent.handleAction(bounds, configRequest("patch", { file, revision: read1.revision, set }));
    expect(await patch({ "/list/0": 7 })).toMatchObject({ ok: false, code: "unsupported-content" });
    expect(read(`game-data/${file}`)).toBe(text);
    expect(await patch({ "/1/ExpRatio": 7 })).toMatchObject({ ok: true });
    expect(read(`game-data/${file}`)).toBe(text.replace('" : 2', '" : 7'));
  });

  it("patches two fields, changing only their bytes, keeps a recovery copy, and rolls back once", async () => {
    const agent = await loadTyped();
    const revision = await revisionOf(agent);
    const patched = await agent.handleAction(
      TYPED,
      configRequest("patch", { requestId: "patch-1", revision, set: ARMA_PATCH }),
    );
    expect(patched).toEqual({
      ok: true,
      requestId: "patch-1",
      op: "patch",
      revision: expect.stringMatching(/^r1\./),
      changed: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
      restartRequired: true,
    });
    expect(arma()).toBe(ARMA_PATCHED);
    expect(temps("game-data/serverfiles")).toEqual([]);
    const kept = readdirSync(at("game-config-recovery")).sort();
    expect(kept).toHaveLength(2);
    expect(kept.map((name) => name.replace(/^[0-9a-f]{64}/, ""))).toEqual([".copy", ".record"]);
    expect(audit().at(-1)).toEqual({
      ts: expect.any(String),
      requestId: "patch-1",
      action: "config-edit",
      op: "patch",
      file: ARMA_FILE,
      adapter: "json@1",
      pointers: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
      outcome: "ok",
      restartRequired: true,
    });
    // Strip `ts` so an ISO timestamp at minute/second `:48` never false-matches the patched value.
    const auditWithoutTs = JSON.stringify(audit().map(({ ts: _ts, ...rest }) => rest));
    expect(auditWithoutTs).not.toContain('"48"');
    expect(auditWithoutTs).not.toMatch(/:48\b/);

    // A stale revision changes nothing.
    const stale = await agent.handleAction(
      TYPED,
      configRequest("patch", { revision, set: { "/game/maxPlayers": 10 } }),
    );
    expect(stale).toMatchObject({ ok: false, op: "patch", code: "stale-revision" });
    expect(stale.error).toContain("Read it again");
    expect(arma()).toBe(ARMA_PATCHED);

    const back = await agent.handleAction(
      TYPED,
      configRequest("rollback", { requestId: "rollback-1", revision: patched.revision }),
    );
    expect(back).toEqual({
      ok: true,
      requestId: "rollback-1",
      op: "rollback",
      revision,
      changed: ["/game/maxPlayers", "/game/gameProperties/disableThirdPerson"],
      restartRequired: true,
    });
    expect(arma()).toBe(ARMA_TEXT);
    expect(readdirSync(at("game-config-recovery"))).toEqual([]);
    const again = await agent.handleAction(TYPED, configRequest("rollback", { revision }));
    expect(again).toMatchObject({ ok: false, code: "no-recovery" });
    expect(arma()).toBe(ARMA_TEXT);
  });

  it("changes a requireStopped file only while the game is stopped, and still reads it", async () => {
    const agent = await loadTyped();
    const bounds = {
      ...TYPED,
      allowedActions: [...TYPED.allowedActions, "stop"],
      writableConfigs: [{ ...ARMA, requireStopped: true }],
    };
    const read1 = await agent.handleAction(bounds, configRequest("read"));
    expect(read1).toMatchObject({ ok: true, requireStopped: true, running: true });
    const { revision } = read1;
    const patch = () =>
      agent.handleAction(bounds, configRequest("patch", { revision, set: ARMA_PATCH }));
    for (const reply of [
      await patch(),
      await agent.handleAction(bounds, configRequest("rollback", { revision })),
    ]) {
      expect(reply).toMatchObject({
        ok: false,
        code: "game-running",
        error: expect.stringContaining("Stop the game, then try again."),
      });
    }
    expect(arma()).toBe(ARMA_TEXT);
    await agent.handleAction(bounds, { requestId: "stop-1", action: "stop" });
    expect(await patch()).toMatchObject({ ok: true, restartRequired: false });
    expect(arma()).toBe(ARMA_PATCHED);
  });

  it("passes the edit core only the request's own keys, so an envelope field is no bad request", async () => {
    const agent = await loadTyped();
    const reply = await agent.handleAction(TYPED, {
      ...configRequest("read"),
      type: "request",
      id: "envelope-7",
      sentAt: "2026-12-17T10:00:00Z",
    });
    expect(reply).toMatchObject({ ok: true, op: "read", file: ARMA_FILE });
    // Its own keys stay strict: op with path or updates is a bad request.
    const mixed = await agent.handleAction(TYPED, configRequest("read", { path: ARMA_FILE }));
    expect(mixed).toMatchObject({ ok: false, code: "bad-request" });
  });

  it("never answers a request for the home folder with the data's file (Docker has no home)", async () => {
    const agent = await loadTyped();
    const revision = await revisionOf(agent);
    for (const request of [
      configRequest("read", { root: "home" }),
      configRequest("patch", { root: "home", revision, set: ARMA_PATCH }),
      configRequest("rollback", { root: "home", revision }),
    ]) {
      const reply = await agent.handleAction(TYPED, request);
      expect(reply).toMatchObject({ ok: false, code: "not-granted" });
      expect(audit().at(-1)).not.toHaveProperty("file");
    }
    expect(arma()).toBe(ARMA_TEXT);
    const data = await agent.handleAction(TYPED, configRequest("read", { root: "data" }));
    expect(data).toMatchObject({ ok: true, file: ARMA_FILE });
  });

  it("refuses a second change while one runs (busy), still serving a read, and writes once", async () => {
    const agent = await loadTyped();
    const revision = await revisionOf(agent);
    const proto = await handlePrototype();
    const sync = proto.sync;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    vi.spyOn(proto, "sync").mockImplementation(async function (this: unknown) {
      if (!entered) {
        entered = true;
        await gate;
      }
      return sync.call(this);
    });
    const first = agent.handleAction(
      TYPED,
      configRequest("patch", { revision, set: { "/game/maxPlayers": 48 } }),
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    const second = await agent.handleAction(
      TYPED,
      configRequest("patch", { revision, set: { "/game/maxPlayers": 32 } }),
    );
    expect(second).toMatchObject({ ok: false, code: "busy" });
    const rollback = await agent.handleAction(TYPED, configRequest("rollback", { revision }));
    expect(rollback).toMatchObject({ ok: false, code: "busy" });
    const reading = await agent.handleAction(TYPED, configRequest("read"));
    expect(reading).toMatchObject({ ok: true, revision });
    release();
    expect(await first).toMatchObject({ ok: true, changed: ["/game/maxPlayers"] });
    expect(arma()).toBe(ARMA_TEXT.replace('"maxPlayers": 64', '"maxPlayers": 48'));
  });

  it("refuses a patch or a rollback while a game update runs, writing nothing, and still serves a read", async () => {
    const agent = await loadTyped();
    const revision = await revisionOf(agent);
    agent.setUpdateInFlight(true);
    for (const request of [
      configRequest("patch", { requestId: "p-busy", revision, set: { "/game/maxPlayers": 48 } }),
      configRequest("rollback", { requestId: "r-busy", revision }),
    ]) {
      const reply = await agent.handleAction(TYPED, request);
      expect(reply).toMatchObject({
        ok: false,
        requestId: request.requestId,
        op: request.op,
        code: "busy",
      });
      expect(reply.error).toContain("game update is in progress");
      expect(audit().at(-1)).toMatchObject({
        requestId: request.requestId,
        action: "config-edit",
        op: request.op,
        file: ARMA_FILE,
        outcome: "refused",
        code: "busy",
      });
    }
    expect(arma()).toBe(ARMA_TEXT);
    expect(readdirSync(at("game-config-recovery"))).toEqual([]);
    expect(await agent.handleAction(TYPED, configRequest("read"))).toMatchObject({ ok: true });
    agent.setUpdateInFlight(false);
  });

  it("answers anything the edit core throws with a plain error and an audit entry", async () => {
    const agent = await loadTyped();
    const open = fsp.open;
    vi.spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).endsWith("armarserver_config.json")) {
        throw Object.assign(new Error("EIO: i/o error, open"), { code: "EIO" });
      }
      return open(...args);
    }) as typeof fsp.open);
    const reply = await agent.handleAction(TYPED, configRequest("read", { requestId: "boom-1" }));
    expect(reply).toEqual({
      ok: false,
      requestId: "boom-1",
      op: "read",
      error: expect.stringContaining("unexpected error on the server"),
    });
    expect(audit().at(-1)).toMatchObject({
      requestId: "boom-1",
      action: "config-edit",
      op: "read",
      file: ARMA_FILE,
      outcome: "failed",
      reason: expect.stringContaining("EIO"),
    });
  });

  describe("each injected fault leaves the file as it was and no temp file", () => {
    async function faulted(inject: (proto: HandleMethods) => Promise<void> | void) {
      const agent = await loadTyped();
      const revision = await revisionOf(agent);
      await inject(await handlePrototype());
      const reply = await agent.handleAction(
        TYPED,
        configRequest("patch", { revision, set: ARMA_PATCH }),
      );
      vi.restoreAllMocks();
      expect(temps("game-data/serverfiles")).toEqual([]);
      expect(temps("game-config-recovery")).toEqual([]);
      expect(readdirSync(at("game-config-recovery"))).toEqual([]);
      return reply;
    }
    const fault = () => Object.assign(new Error("EIO: i/o error"), { code: "EIO" });

    it("creating the temp file", async () => {
      const open = fsp.open;
      const reply = await faulted(() => {
        vi.spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
          if (String(args[0]).includes(".tmp-")) throw fault();
          return open(...args);
        }) as typeof fsp.open);
      });
      expect(reply).toMatchObject({ ok: false, code: "write-failed" });
      expect(arma()).toBe(ARMA_TEXT);
    });

    it.each(["write", "sync"])("%s on the temp file", async (method) => {
      const reply = await faulted((proto) => {
        vi.spyOn(proto, method as "write" | "sync").mockRejectedValueOnce(fault());
      });
      expect(reply).toMatchObject({ ok: false, code: "write-failed" });
      expect(arma()).toBe(ARMA_TEXT);
    });

    it("rename", async () => {
      const reply = await faulted(() => {
        vi.spyOn(fsp, "rename").mockRejectedValueOnce(fault());
      });
      expect(reply).toMatchObject({ ok: false, code: "write-failed" });
      expect(arma()).toBe(ARMA_TEXT);
    });

    it("an owner mismatch, refused with the owner named, as today", async () => {
      const reply = await faulted((proto) => {
        const stat = proto.stat;
        // The file's own stat, the first, reports the game's user.
        vi.spyOn(proto, "stat").mockImplementationOnce(async function (this: unknown) {
          return Object.assign((await stat.call(this)) as fs.Stats, { uid: 4242, gid: 4343 });
        });
      });
      expect(reply).toMatchObject({ ok: false, code: "owner-mismatch" });
      expect(reply.error).toContain("belongs to uid 4242 and gid 4343");
      expect(arma()).toBe(ARMA_TEXT);
    });

    it("the game's change before the rename, which keeps the game's bytes", async () => {
      const changed = `${ARMA_TEXT} `;
      const reply = await faulted((proto) => {
        const sync = proto.sync;
        vi.spyOn(proto, "sync").mockImplementationOnce(async function (this: unknown) {
          writeFileSync(at(`game-data/${ARMA_FILE}`), changed);
          return sync.call(this);
        });
      });
      expect(reply).toMatchObject({ ok: false, code: "changed-during-write" });
      expect(arma()).toBe(changed);
    });

    it.skipIf(process.platform !== "linux")(
      "a parent folder swapped for a link, caught after the open by /proc/self/fd",
      async () => {
        const agent = await loadTyped();
        const revision = await revisionOf(agent);
        // The game moves its folder away and leaves a link to another one in its place.
        fs.renameSync(at("game-data/serverfiles"), at("game-data/elsewhere"));
        fs.symlinkSync(at("game-data/elsewhere"), at("game-data/serverfiles"));
        const linked = await agent.handleAction(
          TYPED,
          configRequest("patch", { revision, set: ARMA_PATCH }),
        );
        expect(linked).toMatchObject({ ok: false, code: "path-escape" });
        // With the folder checks before the open passed, the open's own check still catches it.
        vi.spyOn(fsp, "realpath").mockImplementation((async (path: string) => path) as never);
        const raced = await agent.handleAction(
          TYPED,
          configRequest("patch", { revision, set: ARMA_PATCH }),
        );
        expect(raced).toMatchObject({ ok: false, code: "path-escape" });
        vi.restoreAllMocks();
        expect(read(`game-data/elsewhere/armarserver_config.json`)).toBe(ARMA_TEXT);
        expect(temps("game-data/elsewhere")).toEqual([]);
      },
    );
  });

  describe("legacy and typed requests", () => {
    const legacyEdit = (path: string) => ({
      requestId: "legacy-1",
      action: "config-edit",
      path,
      updates: { motd: "New" },
    });

    it("writes a legacy request on a legacy entry with the same bytes as the 0.2.17 agent", async () => {
      const older = await loadAgent(fixtureScript());
      const legacyBounds = {
        ...TYPED,
        schemaVersion: 1,
        writableConfigs: [TYPED.writableConfigs[1]],
      };
      expect(await older.handleAction(legacyBounds, legacyEdit(LEGACY_FILE))).toEqual({
        ok: true,
        requestId: "legacy-1",
      });
      const before = read(`game-data/${LEGACY_FILE}`);
      writeFileSync(at(`game-data/${LEGACY_FILE}`), LEGACY_TEXT);
      const agent = await loadTyped();
      expect(await agent.handleAction(TYPED, legacyEdit(LEGACY_FILE))).toEqual({
        ok: true,
        requestId: "legacy-1",
      });
      expect(read(`game-data/${LEGACY_FILE}`)).toBe(before);
      expect(before).toBe("# A server\nmotd=New\npvp=true\n");
    });

    it("refuses a legacy request on a typed entry, and a typed request on a legacy one", async () => {
      const agent = await loadTyped();
      const legacy = await agent.handleAction(TYPED, legacyEdit(ARMA_FILE));
      expect(legacy.ok).toBe(false);
      expect(legacy.error).toContain("granted as a typed file");
      expect(arma()).toBe(ARMA_TEXT);
      const typed = await agent.handleAction(TYPED, {
        ...configRequest("read"),
        file: LEGACY_FILE,
      });
      expect(typed).toMatchObject({ ok: false, code: "not-granted" });
      expect(read(`game-data/${LEGACY_FILE}`)).toBe(LEGACY_TEXT);
    });

    it("the 0.2.17 agent, given each typed request, writes nothing", async () => {
      const agent = await loadTyped();
      const revision = await revisionOf(agent);
      const older = await loadAgent(fixtureScript());
      for (const request of [
        configRequest("read"),
        configRequest("patch", { revision, set: ARMA_PATCH }),
        configRequest("rollback", { revision }),
      ]) {
        const reply = await older.handleAction(TYPED, request);
        expect(reply.ok, request.op).toBe(false);
      }
      expect(arma()).toBe(ARMA_TEXT);
      expect(readdirSync(at("game-data/serverfiles")).sort()).toEqual([
        "armarserver_config.json",
        "server.properties",
      ]);
      expect(readdirSync(at("game-config-recovery"))).toEqual([]);
    });
  });

  describe("the bounds' schema version", () => {
    /** `loadBounds` of `script`, given bounds of `schemaVersion`. */
    async function loadBoundsOf(script: string, schemaVersion: number): Promise<() => unknown> {
      const content = `${JSON.stringify({ ...TYPED, schemaVersion })}\n`;
      writeFileSync(at("bounds.json"), content);
      vi.stubEnv("OPSCREW_GAME_BOUNDS_FILE", at("bounds.json"));
      vi.stubEnv("OPSCREW_GAME_BOUNDS_SHA256", createHash("sha256").update(content).digest("hex"));
      const agent = await loadAgent<Agent & { loadBounds: () => unknown }>(
        script,
        "export { loadBounds };\n",
      );
      return agent.loadBounds;
    }

    it("loads only version 2 in typed mode, and says to apply the newest plan otherwise", async () => {
      const typed = renderGameAgentScript({ typedConfigs: true });
      expect((await loadBoundsOf(typed, 2))()).toMatchObject({ schemaVersion: 2 });
      expect(await loadBoundsOf(typed, 1)).toThrow(
        /has schema version 1, and this agent, which serves typed config grants, loads only version 2: the bounds and the agent come from different plans\. Apply the newest plan \(opscrew provision\), then deploy again\./,
      );
    });

    it("loads only version 1 in legacy mode, as the 0.2.17 agent does", async () => {
      for (const script of [renderGameAgentScript(), fixtureScript()]) {
        expect((await loadBoundsOf(script, 1))()).toMatchObject({ schemaVersion: 1 });
        // Its bytes are older than typed mode, so its refusal says only that the bounds are invalid.
        expect(await loadBoundsOf(script, 2)).toThrow(/Refusing to start: invalid bounds manifest/);
      }
    });
  });

  it("announces typed config-edit in its hello", async () => {
    const agent = await loadTyped();
    expect(agent.CONFIG_CAPABILITY).toEqual(GAME_CONFIG_CAPABILITY);
    expect(GAME_CONFIG_CAPABILITY).toEqual({
      protocol: 1,
      formats: { ...Object.fromEntries(GAME_CONFIG_FORMATS.map((format) => [format, 1])), ini: 2 },
      readPointers: 50,
      newFiles: [
        "ini",
        "properties",
        "keyvalue",
        "cvars",
        "yaml",
        "armacfg",
        "toml",
        "unturned",
        "miniyaml",
      ],
    });
  });

  it("announces the adapters' versions, and the formats that start from nothing", () => {
    const adapters = Object.values(GAME_CONFIG_ADAPTERS);
    expect(GAME_CONFIG_CAPABILITY.formats).toEqual(
      Object.fromEntries(adapters.map(({ id, version }) => [id, version])),
    );
    expect(GAME_CONFIG_CAPABILITY.newFiles).toEqual(
      adapters.filter(({ create }) => create !== undefined).map(({ id }) => id),
    );
  });

  it("answers up to 50 named fields of a file with 200, and asks for names otherwise (FR-8985)", async () => {
    const agent = await loadTyped();
    const fields = Array.from({ length: 200 }, (_, i) => ({
      pointer: `/k${i}`,
      access: "read-write",
      type: "integer",
      min: 0,
      max: 1000,
    }));
    const bounds = { ...TYPED, writableConfigs: [{ path: "big.json", format: "json", fields }] };
    writeFileSync(
      at("game-data/big.json"),
      JSON.stringify(Object.fromEntries(fields.map((_, i) => [`k${i}`, i]))),
    );
    const ask = (more: object) =>
      agent.handleAction(bounds, configRequest("read", { file: "big.json", ...more }));
    expect(await ask({})).toMatchObject({ ok: false, code: "too-many-fields" });
    const pointers = fields.slice(150).map((field) => field.pointer);
    const reply = await ask({ pointers });
    expect(reply).toMatchObject({ ok: true, op: "read" });
    expect((reply.fields as { value: number }[]).map((field) => field.value)).toEqual(
      pointers.map((pointer) => Number(pointer.slice(2))),
    );
    expect(await ask({ pointers: ["/k1", "/x"] })).toMatchObject({ code: "not-granted" });
    expect(await ask({ pointers: [...pointers, "/k1"] })).toMatchObject({ code: "bad-request" });
  });

  it("refuses the same LinuxGSM and system files as server-agent's edit core (NOT_GAME_FILE)", () => {
    /** The regular expression literal `NOT_GAME_FILE` is set to in `source`. */
    const literal = (source: string) => {
      const found = /\bNOT_GAME_FILE =\s*(\/.+\/[a-z]*);/.exec(source)?.[1];
      expect(found).toBeDefined();
      // `\/` and `/` mean the same in a regular expression literal.
      return (found ?? "").replaceAll("\\/", "/");
    };
    expect(literal(GAME_CONFIG_EDIT_CHECKS)).toBe(literal(GAME_CONFIG_SCRIPT));
  });

  it("refuses the same INI values as server-agent's edit core", () => {
    const own = /\bINI_VALUE_REFUSED = (\/.+\/);/.exec(GAME_CONFIG_EDIT_CHECKS)?.[1];
    const core = /\bINI_NOT_WRITABLE = (\/.+\/);/.exec(GAME_CONFIG_SCRIPT)?.[1];
    expect(own).toBeDefined();
    expect(own).toBe(core);
  });
});

describe("the game-server agent's game query in status (feature 090)", () => {
  /** A distinctive server name, folder and game, none of which may come out of the agent. */
  const HIDDEN = ["OpsCrew fixture hidden server", "hidden-folder", "Hidden Game"];
  const SCENARIO = "{ECC61978EDCC2B5A}Missions/23_Campaign.conf";
  const CHALLENGE = Buffer.from([0x0a, 0x0b, 0x0c, 0x0d]);
  const cstr = (text: string) => Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([0])]);
  /** Arma Reforger's A2S_INFO reply (research.md R3's layout): 0 of 64 players, its scenario. */
  const REFORGER = Buffer.concat([
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 17]),
    cstr(HIDDEN[0] ?? ""),
    cstr(SCENARIO),
    cstr(HIDDEN[1] ?? ""),
    cstr(HIDDEN[2] ?? ""),
    // App id 0, 0 players, 64 max, 0 bots, dedicated, Linux, public, no VAC.
    Buffer.from([0x00, 0x00, 0, 64, 0, 0x64, 0x6c, 0, 0]),
    cstr("1.2.76"),
  ]);
  /** A split reply, which reads as malformed. */
  const SPLIT = Buffer.from([0xff, 0xff, 0xff, 0xfe, 1, 0, 0, 0, 2, 0]);

  type Mode = "info" | "challenge" | "silent" | "malformed";
  interface FakeGame {
    port: number;
    datagrams: Buffer[];
  }
  let games: UdpSocket[] = [];

  /** A fake game answering A2S on the loopback address, recording every datagram it gets. */
  async function fakeGame(mode: Mode = "info"): Promise<FakeGame> {
    const socket = createUdpSocket("udp4");
    games.push(socket);
    const datagrams: Buffer[] = [];
    socket.on("message", (message, from) => {
      datagrams.push(message);
      const reply = (bytes: Buffer) => socket.send(bytes, from.port, from.address);
      if (mode === "silent") return;
      if (mode === "malformed") reply(SPLIT);
      else if (mode === "challenge" && !message.subarray(25).equals(CHALLENGE)) {
        reply(Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x41]), CHALLENGE]));
      } else reply(REFORGER);
    });
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    return { port: socket.address().port, datagrams };
  }

  afterEach(async () => {
    await Promise.all(
      games.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))),
    );
    games = [];
  });

  const STATUS = { ...BOUNDS, allowedActions: ["status", "stop"] };
  const boundsFor = (query: unknown) => ({ ...STATUS, query });
  const status = (requestId: string, more: Record<string, unknown> = {}) => ({
    requestId,
    action: "status",
    ...more,
  });
  const loadQuery = () =>
    loadAgent<Agent & { queryHello(bounds: object): object }>(
      renderGameAgentScript({ query: true }),
      "export { queryHello };\n",
    );
  const fixtureScript = () =>
    readFileSync(new URL("./__fixtures__/game-agent-0.2.17.mjs", import.meta.url), "utf8");
  /** The reply's query, checked against the readers' schema. */
  const sampleOf = (reply: Reply) => {
    expect(GameQuerySampleSchema.safeParse(reply.query).success, JSON.stringify(reply)).toBe(true);
    return reply.query as Record<string, unknown>;
  };

  it("speaks exactly the protocols the plan's schema allows", () => {
    expect([...GAME_QUERY_PROTOCOLS_SPOKEN]).toEqual([...GAME_QUERY_PROTOCOLS]);
  });

  it("adds an ok sample to status for a running game, recording only its state in the audit", async () => {
    const secret = fakeSecret("generic-password", "game-query");
    gameEnv = [`GAME_PASSWORD=${secret}`];
    const game = await fakeGame();
    const agent = await loadQuery();
    const reply = await agent.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-1"),
    );
    expect(reply).toEqual({
      ok: true,
      requestId: "q-1",
      status: "running",
      image: "sha256:game",
      at: expect.any(String),
      query: {
        v: 1,
        protocol: "a2s",
        state: "ok",
        sampledAt: expect.any(String),
        players: 0,
        maxPlayers: 64,
        bots: 0,
        map: SCENARIO,
      },
    });
    sampleOf(reply);
    expect(game.datagrams).toHaveLength(1);
    expect(audit().at(-1)).toEqual({
      ts: expect.any(String),
      requestId: "q-1",
      action: "status",
      outcome: "ok",
      query: "ok",
    });
    const everything = JSON.stringify([reply, audit()]);
    for (const text of [...HIDDEN, secret]) expect(everything).not.toContain(text);
  });

  it("answers the game's challenge once, with its key", async () => {
    const game = await fakeGame("challenge");
    const agent = await loadQuery();
    const reply = await agent.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-2"),
    );
    expect(sampleOf(reply)).toMatchObject({ state: "ok", players: 0, maxPlayers: 64 });
    expect(game.datagrams).toHaveLength(2);
    expect(game.datagrams[0]).toHaveLength(25);
    expect(game.datagrams[1]?.subarray(25)).toEqual(CHALLENGE);
  });

  it("gives unavailable within 1.5 seconds when the game doesn't answer, the rest of status unchanged", async () => {
    const game = await fakeGame("silent");
    const agent = await loadQuery();
    const started = Date.now();
    const reply = await agent.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-3"),
    );
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1400);
    expect(took).toBeLessThan(2500);
    expect(sampleOf(reply)).toEqual({
      v: 1,
      protocol: "a2s",
      state: "unavailable",
      sampledAt: expect.any(String),
    });
    const { query: _, ...rest } = reply;
    const legacy = await (await loadAgent()).handleAction(STATUS, status("q-3"));
    expect(rest).toEqual({ ...legacy, at: expect.any(String) });
    expect(audit().at(-2)).toMatchObject({ query: "unavailable", outcome: "ok" });
  });

  it("gives stopped for a stopped game, sending nothing", async () => {
    const game = await fakeGame();
    const agent = await loadQuery();
    const bounds = boundsFor({ protocol: "a2s", port: game.port });
    expect(await agent.handleAction(bounds, { requestId: "q-4", action: "stop" })).toMatchObject({
      ok: true,
    });
    const reply = await agent.handleAction(bounds, status("q-5"));
    expect(reply).toMatchObject({ ok: true, status: "exited" });
    expect(sampleOf(reply)).toEqual({
      v: 1,
      protocol: "a2s",
      state: "stopped",
      sampledAt: expect.any(String),
    });
    expect(game.datagrams).toEqual([]);
    expect(audit().at(-1)).toMatchObject({ requestId: "q-5", query: "stopped" });
  });

  it("gives malformed for a reply outside the limits", async () => {
    const game = await fakeGame("malformed");
    const agent = await loadQuery();
    const reply = await agent.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-6"),
    );
    expect(sampleOf(reply)).toEqual({
      v: 1,
      protocol: "a2s",
      state: "malformed",
      sampledAt: expect.any(String),
    });
    expect(audit().at(-1)).toMatchObject({ query: "malformed" });
  });

  it("queries only the bounds' port, whatever host, port or protocol the request names", async () => {
    const game = await fakeGame();
    const elsewhere = await fakeGame();
    const agent = await loadQuery();
    const reply = await agent.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-7", { host: "127.0.0.1", port: elsewhere.port, protocol: "minecraft" }),
    );
    expect(sampleOf(reply)).toMatchObject({ protocol: "a2s", state: "ok" });
    expect(game.datagrams).toHaveLength(1);
    expect(elsewhere.datagrams).toEqual([]);
  });

  it("gives unsupported for a protocol it doesn't speak, running or stopped, sending nothing", async () => {
    const game = await fakeGame();
    const agent = await loadQuery();
    const bounds = boundsFor({ protocol: "minecraft", port: game.port });
    const running = await agent.handleAction(bounds, status("q-8"));
    expect(sampleOf(running)).toEqual({
      v: 1,
      protocol: "minecraft",
      state: "unsupported",
      sampledAt: expect.any(String),
    });
    await agent.handleAction(bounds, { requestId: "q-9", action: "stop" });
    const stopped = await agent.handleAction(bounds, status("q-10"));
    expect(sampleOf(stopped)).toMatchObject({ state: "unsupported" });
    expect(game.datagrams).toEqual([]);
    expect(audit().at(-1)).toMatchObject({ requestId: "q-10", query: "unsupported" });
  });

  it("answers status with unsupported for a bad query in the bounds, never crashing or failing", async () => {
    const game = await fakeGame();
    const agent = await loadQuery();
    for (const [query, protocol] of [
      [{ protocol: "A2S", port: game.port }, "unknown"],
      [{ protocol: 17, port: game.port }, "unknown"],
      [{ protocol: "a2s", port: 0 }, "a2s"],
      [{ protocol: "a2s", port: 65536 }, "a2s"],
      [{ protocol: "a2s", port: "27016" }, "a2s"],
      [{}, "unknown"],
      [null, "unknown"],
      ["a2s", "unknown"],
    ] as const) {
      const reply = await agent.handleAction(boundsFor(query), status("q-11"));
      expect(reply, JSON.stringify(query)).toMatchObject({ ok: true, status: "running" });
      expect(sampleOf(reply)).toEqual({
        v: 1,
        protocol,
        state: "unsupported",
        sampledAt: expect.any(String),
      });
      expect(audit().at(-1)).toMatchObject({ requestId: "q-11", query: "unsupported" });
    }
    expect(game.datagrams).toEqual([]);
  });

  it("copies the shared sample into each reply, so no reply changes another", async () => {
    const game = await fakeGame();
    const agent = await loadQuery();
    const bounds = boundsFor({ protocol: "a2s", port: game.port });
    const first = await agent.handleAction(bounds, status("q-12"));
    const second = await agent.handleAction(bounds, status("q-13"));
    // One query in the reuse window: both replies hold its sample.
    expect(game.datagrams).toHaveLength(1);
    expect(second.query).toEqual(first.query);
    expect(second.query).not.toBe(first.query);
    expect(Object.isFrozen(first.query)).toBe(false);
    (first.query as Record<string, unknown>).players = 99;
    const third = await agent.handleAction(bounds, status("q-14"));
    expect(sampleOf(third)).toMatchObject({ players: 0 });
  });

  it("announces the query in its hello only with a query in the bounds", async () => {
    const agent = await loadQuery();
    expect(agent.queryHello(boundsFor({ protocol: "a2s", port: 17777 }))).toEqual({
      query: { v: 1, protocol: "a2s" },
    });
    expect(agent.queryHello(STATUS)).toEqual({});
    expect(renderGameAgentScript()).toContain(
      '{ type: "hello", app: bounds.app, environment: bounds.environment, runtime: "docker",',
    );
    expect(fixtureScript()).not.toContain('runtime: "docker"');
    expect(renderGameAgentScript({ query: true })).toContain(
      "actions: bounds.allowedActions, ...queryHello(bounds) }",
    );
    expect(renderGameAgentScript()).not.toContain("queryHello");
    expect(renderGameAgentScript({ typedConfigs: true, query: true })).toContain(
      "actions: bounds.allowedActions, config: CONFIG_CAPABILITY, ...queryHello(bounds) }",
    );
  });

  it("adds no field and sends nothing in query mode with bounds without query", async () => {
    const game = await fakeGame();
    const reply = await (await loadQuery()).handleAction(STATUS, status("q-15"));
    const queryAudit = audit().at(-1);
    const legacy = await (await loadAgent()).handleAction(STATUS, status("q-15"));
    expect(reply).toEqual({ ...legacy, at: expect.any(String) });
    expect(reply).not.toHaveProperty("query");
    expect({ ...queryAudit, ts: "" }).toEqual({ ...audit().at(-1), ts: "" });
    expect(game.datagrams).toEqual([]);
  });

  it("the 0.2.17 agent, given bounds with a query, answers status as before and sends nothing", async () => {
    const game = await fakeGame();
    const older = await loadAgent(fixtureScript());
    const reply = await older.handleAction(
      boundsFor({ protocol: "a2s", port: game.port }),
      status("q-16"),
    );
    expect(reply).toEqual({ ok: true, requestId: "q-16", status: "running", image: "sha256:game" });
    expect(audit().at(-1)).toEqual({
      ts: expect.any(String),
      requestId: "q-16",
      action: "status",
      outcome: "ok",
    });
    expect(game.datagrams).toEqual([]);
  });

  it("embeds the query only in query mode, with typed mode or without", async () => {
    // Both fragments in one script: it loads, and status queries the game.
    const game = await fakeGame();
    const both = await loadAgent(renderGameAgentScript({ typedConfigs: true, query: true }));
    const reply = await both.handleAction(
      { ...boundsFor({ protocol: "a2s", port: game.port }), schemaVersion: 2 },
      status("q-17"),
    );
    expect(sampleOf(reply)).toMatchObject({ state: "ok", players: 0, maxPlayers: 64 });
    for (const typedConfigs of [false, true]) {
      const query = renderGameAgentScript({ typedConfigs, query: true });
      expect(query).toContain('import dgram from "node:dgram";');
      expect(query).toContain("globalThis.OpsCrewGameQuery");
      expect(query).toContain("const QUERY_HOST = SERVICE;");
      const without = renderGameAgentScript({ typedConfigs });
      for (const text of ["node:dgram", "OpsCrewGameQuery", "QUERY_HOST", "query"]) {
        expect(without, text).not.toContain(text);
      }
    }
  });
});

describe("the game-server agent's controls and RCON protocols (feature 091)", () => {
  /** OpsCrew's RCON passwords are letters and digits alone. */
  const PASSWORD = fakeSecret("generic-password", "controls").replaceAll("-", "");
  /** A `#players` answer in research.md R4's synthetic shape. */
  const ROSTER_TEXT = [
    "Players on server:",
    "3 ; 00000000-0000-4000-8000-000000000003 ; Ada",
    "7 ; 00000000-0000-4000-8000-000000000007 ; Bo",
  ].join("\n");
  const STOP = { id: "gamesrv.stop-now", version: 1, handler: "stop" };
  const RESTART = { id: "gamesrv.restart-now", version: 1, handler: "restart" };
  const PING = {
    id: "gamesrv.ping",
    version: 2,
    handler: "test.ping",
    params: { note: { type: "string", pattern: "^[a-z]+$", maxLength: 8 } },
  };
  const ROSTER = { id: "players.roster", version: 1, handler: "players.list" };
  const KICK = { id: "players.boot", version: 3, handler: "players.kick" };
  /** A handler no agent has: the bounds can still name it, and nothing runs it. */
  const MUTE = { id: "players.mute", version: 1, handler: "players.mute" };
  const ADA = { playerId: 3, playerName: "Ada" };

  /** Arma Reforger's version 3 bounds in Docker: its controls, and BattlEye's RCON on `port`. */
  const controlsBounds = (port: number, more: Record<string, unknown> = {}) => ({
    ...BOUNDS,
    schemaVersion: 3,
    allowedActions: ["status", "stop", "console-command"],
    console: "rcon",
    rcon: { port, passwordVar: "RCON_PASSWORD", protocol: "bercon", dialect: "arma-reforger" },
    controls: [STOP, PING, ROSTER, KICK],
    ...more,
  });
  /** Version 3 bounds with console-command over Source RCON on `port`. */
  const sourceBounds = (port: number) => ({
    ...BOUNDS,
    schemaVersion: 3,
    allowedActions: ["console-command"],
    console: "rcon",
    rcon: { port, passwordVar: "RCON_PASSWORD", protocol: "source" },
  });
  const control = (
    requestId: string,
    controlId: string,
    controlVersion: number,
    args: Record<string, unknown> = {},
  ) => ({ requestId, action: "control", controlId, controlVersion, args });
  const command = (requestId: string, line: string) => ({
    requestId,
    action: "console-command",
    command: line,
  });
  const fixtureScript = () =>
    readFileSync(new URL("./__fixtures__/game-agent-0.2.17.mjs", import.meta.url), "utf8");

  type ControlsAgent = Agent & {
    controlsHello(bounds: object): { controls: unknown; rcon: unknown };
    setWindowCount(count: number): void;
    windowCountNow(): number;
    setUpdateInFlight(value: boolean): void;
    GAME_CONTROLS: {
      handlers: object;
      dialects: object;
      protocols: readonly string[];
      createCommandSessionAdapter: (
        protocol: string,
        run: (command: string, password: string) => Promise<unknown>,
      ) => unknown;
      createRconDialect: (
        dialect: string,
        options: { adapter: unknown; redact: (s: string) => string },
      ) => { run: unknown } | undefined;
    };
  };
  /** The controls-mode agent, with its hello, its fragment, and the shared window and update lock. */
  const loadControls = (
    typedConfigs = false,
    dialect: GameRconDialectId | null = "arma-reforger",
  ) =>
    loadAgent<ControlsAgent>(
      renderGameAgentScript({
        typedConfigs,
        controls: true,
        ...(dialect === null ? {} : { dialect }),
      }),
      [
        "export { controlsHello, GAME_CONTROLS };",
        "export function setWindowCount(count) { windowCount = count; }",
        "export function windowCountNow() { return windowCount; }",
        "export function setUpdateInFlight(value) { updateInFlight = value; }",
        "",
      ].join("\n"),
    );

  /**
   * A BERCon datagram (research.md R4): 'B', 'E', the CRC32 of 0xFF and the payload,
   * little-endian, then 0xFF and the payload.
   */
  const berconDatagram = (payload: Buffer): Buffer => {
    const bytes = Buffer.alloc(7 + payload.length);
    bytes.write("BE", 0, "latin1");
    bytes[6] = 0xff;
    payload.copy(bytes, 7);
    bytes.writeUInt32LE(crc32(bytes.subarray(6)), 2);
    return bytes;
  };

  interface FakeBercon {
    port: number;
    /** What the agent sent, in order: `login`, each command, `ack <seq>`. Never the password. */
    received: string[];
    /** Whether each login carried the game's password: one login a session. */
    logins: boolean[];
  }
  let berconSockets: UdpSocket[] = [];

  /**
   * A fake game's BattlEye RCON on the loopback address: a login with `password` is accepted, any
   * other refused; a command gets its acknowledgement with `answer(command)` as its text, or none
   * when that is undefined; `@logout` gets none, as the agent reads none.
   */
  async function fakeBercon(o: {
    password: string;
    answer?: (command: string) => string | undefined;
  }): Promise<FakeBercon> {
    const socket = createUdpSocket("udp4");
    berconSockets.push(socket);
    const game: FakeBercon = { port: 0, received: [], logins: [] };
    socket.on("error", () => {});
    socket.on("message", (message, from) => {
      if (
        message.length < 8 ||
        message.toString("latin1", 0, 2) !== "BE" ||
        message[6] !== 0xff ||
        message.readUInt32LE(2) !== crc32(message.subarray(6))
      ) {
        game.received.push("bad datagram");
        return;
      }
      const reply = (payload: Buffer) =>
        socket.send(berconDatagram(payload), from.port, from.address);
      const type = message[7];
      if (type === 0x00) {
        const accepted = message.toString("utf8", 8) === o.password;
        game.received.push("login");
        game.logins.push(accepted);
        reply(Buffer.of(0x00, accepted ? 0x01 : 0x00));
      } else if (type === 0x01) {
        const seq = message[8] ?? 0;
        const line = message.toString("utf8", 9);
        game.received.push(line);
        const answer = line === "@logout" ? undefined : o.answer?.(line);
        if (answer !== undefined) {
          reply(Buffer.concat([Buffer.of(0x01, seq), Buffer.from(answer, "utf8")]));
        }
      } else {
        game.received.push(`ack ${message[8]}`);
      }
    });
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    game.port = socket.address().port;
    return game;
  }
  /** The roster for `#players`, and an empty acknowledgement for anything else. */
  const rosterGame = () =>
    fakeBercon({
      password: PASSWORD,
      answer: (line) => (line === "#players" ? ROSTER_TEXT : ""),
    });

  beforeEach(() => {
    gameEnv = ["JAVA_OPTS=-Xmx2G", `RCON_PASSWORD=${PASSWORD}`];
  });

  afterEach(async () => {
    await Promise.all(
      berconSockets.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))),
    );
    berconSockets = [];
  });

  describe("the bounds' schema version", () => {
    /** `loadBounds` of `script`, given `bounds`. */
    async function loadBoundsOf(script: string, bounds: object): Promise<() => unknown> {
      const content = `${JSON.stringify(bounds)}\n`;
      writeFileSync(at("bounds.json"), content);
      vi.stubEnv("OPSCREW_GAME_BOUNDS_FILE", at("bounds.json"));
      vi.stubEnv("OPSCREW_GAME_BOUNDS_SHA256", createHash("sha256").update(content).digest("hex"));
      const agent = await loadAgent<Agent & { loadBounds: () => unknown }>(
        script,
        "export { loadBounds };\n",
      );
      return agent.loadBounds;
    }

    it("loads only version 3 in controls mode, and says to apply the newest plan otherwise", async () => {
      const controls = renderGameAgentScript({ controls: true, dialect: "arma-reforger" });
      expect((await loadBoundsOf(controls, controlsBounds(19999)))()).toMatchObject({
        schemaVersion: 3,
      });
      // Without a dialect fragment, bounds with no dialect load, and bounds naming a dialect fail closed.
      const dialectFree = renderGameAgentScript({ controls: true });
      const { rcon: _rcon, console: _console, ...noDialectBounds } = controlsBounds(19999);
      expect(
        (
          await loadBoundsOf(dialectFree, {
            ...noDialectBounds,
            controls: [{ id: "gamesrv.ping", version: 2, handler: "test.ping" }],
          })
        )(),
      ).toMatchObject({ schemaVersion: 3 });
      expect(await loadBoundsOf(dialectFree, controlsBounds(19999))).toThrow(
        /names RCON settings or controls this agent doesn't run together\. Apply the newest plan \(opscrew provision\), then deploy again\./,
      );
      for (const schemaVersion of [1, 2]) {
        expect(await loadBoundsOf(controls, { ...controlsBounds(19999), schemaVersion })).toThrow(
          new RegExp(
            `has schema version ${schemaVersion}, and this agent, which serves game controls and RCON protocols, loads only version 3: the bounds and the agent come from different plans\\. Apply the newest plan \\(opscrew provision\\), then deploy again\\.`,
          ),
        );
      }
      // A dialect with another protocol than its own keeps it down too.
      const mismatched = controlsBounds(19999, {
        rcon: { port: 19999, passwordVar: "RCON_PASSWORD", dialect: "arma-reforger" },
      });
      expect(await loadBoundsOf(controls, mismatched)).toThrow(
        /names RCON settings or controls this agent doesn't run together\. Apply the newest plan \(opscrew provision\), then deploy again\./,
      );
    });

    it("is refused by the legacy, typed and 0.2.17 agents", async () => {
      const v3 = controlsBounds(19999);
      for (const script of [renderGameAgentScript(), fixtureScript()]) {
        expect(await loadBoundsOf(script, v3)).toThrow(
          /Refusing to start: invalid bounds manifest/,
        );
      }
      expect(await loadBoundsOf(renderGameAgentScript({ typedConfigs: true }), v3)).toThrow(
        /has schema version 3, and this agent, which serves typed config grants, loads only version 2/,
      );
    });
  });

  it("the 0.2.17 agent, given a control and version 3 bounds, acts on neither", async () => {
    const game = await rosterGame();
    const older = await loadAgent(fixtureScript());
    const reply = await older.handleAction(
      controlsBounds(game.port),
      control("old-1", "gamesrv.stop-now", 1),
    );
    expect(reply).toEqual({
      ok: false,
      requestId: "old-1",
      error: 'Action "control" is outside the approved bounds.',
    });
    expect(docker).toEqual([]);
    expect(game.received).toEqual([]);
    expect(audit()).toEqual([
      {
        ts: expect.any(String),
        requestId: "old-1",
        action: "control",
        outcome: "refused",
        reason: "action-not-allowed",
      },
    ]);
  });

  it("runs exactly the handlers, dialects and protocols of the plan's schema, each dialect isolated to its own agent (T9138)", async () => {
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
    const coreOnly = await loadControls(false, null);
    expect(plain(coreOnly.GAME_CONTROLS.protocols)).toEqual([...GAME_RCON_PROTOCOLS]);
    expect(plain(coreOnly.GAME_CONTROLS.dialects)).toEqual({});
    const nonModerationHandlers = Object.fromEntries(
      Object.entries(GAME_CONTROL_HANDLERS).filter(([, h]) => !("moderation" in h && h.moderation)),
    );
    expect(plain(coreOnly.GAME_CONTROLS.handlers)).toEqual(nonModerationHandlers);

    const allDialects: Record<string, unknown> = {};
    const seenHandlerIds = new Set(Object.keys(nonModerationHandlers));
    const dialectIds = Object.keys(GAME_RCON_DIALECTS) as GameRconDialectId[];
    for (const id of dialectIds) {
      const spec = GAME_RCON_DIALECTS[id];
      const agent = await loadControls(false, id);
      const dialects = plain(agent.GAME_CONTROLS.dialects) as Record<string, unknown>;
      expect(dialects, id).toEqual({ [id]: spec });
      Object.assign(allDialects, dialects);
      const expectedHandlers = {
        ...nonModerationHandlers,
        ...Object.fromEntries(
          Object.entries(spec.handlers).map(([handlerId, handler]) => [
            handlerId,
            { moderation: true, params: handler.params },
          ]),
        ),
      };
      const agentHandlers = plain(agent.GAME_CONTROLS.handlers) as Record<string, unknown>;
      expect(agentHandlers, id).toEqual(expectedHandlers);
      for (const handlerId of Object.keys(agentHandlers)) seenHandlerIds.add(handlerId);
      // T9119 parity check over every dialect's id shape (<= 64 chars, anchored string pattern).
      for (const param of [spec.playerId, ...("banId" in spec ? [spec.banId] : [])]) {
        if (param.type === "string") {
          expect(param.pattern.startsWith("^") && param.pattern.endsWith("$"), id).toBe(true);
          expect(param.maxLength, id).toBeLessThanOrEqual(64);
        }
      }
      const adapter = agent.GAME_CONTROLS.createCommandSessionAdapter(spec.protocol, async () => ({
        receipt: "acknowledged",
      }));
      expect(
        typeof agent.GAME_CONTROLS.createRconDialect(id, { adapter, redact: (s: string) => s })
          ?.run,
      ).toBe("function");
      for (const other of dialectIds) {
        if (other !== id) {
          expect(
            agent.GAME_CONTROLS.createRconDialect(other, { adapter, redact: (s: string) => s }),
            `${id} must not instantiate ${other}`,
          ).toBeUndefined();
        }
      }
    }
    expect(allDialects).toEqual(GAME_RCON_DIALECTS);
    expect([...seenHandlerIds].sort()).toEqual(Object.keys(GAME_CONTROL_HANDLERS).sort());
  });

  describe("rcon.commands beside console: linuxgsm (#666)", () => {
    const commandBounds = (port: number, rcon: Record<string, unknown> = {}) => ({
      ...sourceBounds(port),
      console: "linuxgsm",
      rcon: { port, passwordVar: "RCON_PASSWORD", commands: true, ...rcon },
    });
    const loadCommands = (dialect?: GameRconDialectId) =>
      loadAgent<Agent & { checkControlBounds(bounds: object): void }>(
        renderGameAgentScript({
          controls: true,
          rconCommands: true,
          ...(dialect === undefined ? {} : { dialect }),
        }),
        "export { checkControlBounds };\n",
      );

    it("sends the command over RCON and returns the game's answer masked, never through the relay", async () => {
      const relay = fakeRelay();
      const rcon = await fakeRcon({ password: PASSWORD, answer: (line) => `Ran ${line}` });
      const agent = await loadCommands();
      const bounds = commandBounds(rcon.port);
      expect(await agent.handleAction(bounds, command("c-1", `say ${PASSWORD}`))).toEqual({
        ok: true,
        requestId: "c-1",
        delivery: "rcon",
        receipt: "answered",
        reply: "Ran say [REDACTED]",
      });
      expect(audit().at(-1)).toMatchObject({
        action: "console-command",
        command: "say [REDACTED]",
        delivery: "rcon",
        outcome: "ok",
      });
      // The console's bounds on a line are the same.
      for (const line of ["", "a\nb", "x".repeat(257)]) {
        expect(await agent.handleAction(bounds, command("c-2", line))).toMatchObject({ ok: false });
      }
      const denied = await agent.handleAction(
        { ...bounds, allowedActions: ["status"] },
        command("c-3", "list"),
      );
      expect(denied).toMatchObject({ ok: false });
      expect(rcon.connections).toHaveLength(1);
      relay.stop();
      expect(relay.lines).toEqual([]);
    });

    it("joins an answer the game splits, masks it whole, and says when it cut one or could not take it", async () => {
      const agent = await loadCommands();
      const answering = async (parts: string[]) => {
        const raw = Buffer.concat(parts.map((part) => rconPacket(2, 0, part)));
        const rcon = await fakeRcon({ password: PASSWORD, raw });
        // A dialect beside it changes nothing about a console command.
        const bounds = commandBounds(rcon.port, { protocol: "source", dialect: "minecraft-java" });
        return agent.handleAction(bounds, command("c-9", "list"));
      };
      // The password lies across two packets.
      const split = await answering([`a ${PASSWORD.slice(0, 9)}`, `${PASSWORD.slice(9)} b`, " c"]);
      expect(split).toMatchObject({ ok: true, receipt: "answered", reply: "a [REDACTED] b c" });
      expect(split).not.toHaveProperty("truncated");

      const long = await answering(Array.from({ length: 5 }, () => "é".repeat(2_000)));
      expect(long).toMatchObject({ ok: true, truncated: true, reply: "é".repeat(8_192) });
      expect(audit().at(-1)).toMatchObject({ outcome: "ok", replyLength: 10_000 });

      const huge = await answering(Array.from({ length: 17 }, () => "x".repeat(4_000)));
      expect(huge).toMatchObject({ ok: false, receipt: "unknown", code: "oversized" });
      expect(huge.error).toContain("too long for the agent to take, so it may have run");
    });

    it("speaks BattlEye's RCON too, without a dialect", async () => {
      const game = await fakeBercon({ password: PASSWORD, answer: () => "Players on server:" });
      const agent = await loadCommands();
      const bounds = commandBounds(game.port, { protocol: "bercon" });
      expect(await agent.handleAction(bounds, command("c-4", "players"))).toMatchObject({
        ok: true,
        delivery: "rcon",
        reply: "Players on server:",
      });
    });

    it("fails without falling back to the relay, and says that a command already sent may have run", async () => {
      const relay = fakeRelay();
      const agent = await loadCommands();
      const cut = await fakeRcon({ password: PASSWORD, hangUp: true });
      const after = await agent.handleAction(commandBounds(cut.port), command("c-5", "save"));
      expect(after).toMatchObject({ ok: false, delivery: "rcon", receipt: "unknown" });
      expect(after.error).toContain("so it may have run");
      expect(cut.connections).toEqual([[`3 ${PASSWORD}`, "2 save"]]);

      const gone = await agent.handleAction(commandBounds(1), command("c-6", "save"));
      expect(gone).toMatchObject({ ok: false, delivery: "rcon", receipt: "none" });
      expect(gone.error).toContain("could not reach the game's RCON on port 1");

      gameEnv = [];
      const noPassword = await agent.handleAction(commandBounds(1), command("c-7", "save"));
      expect(noPassword).toMatchObject({ ok: false, delivery: "rcon", receipt: "none" });
      relay.stop();
      expect(relay.lines).toEqual([]);
    });

    /** A game of the container test's fixture, as a process of its own: its packets, in order. */
    const fixtureGame = async (protocol: DockerCommandRconProtocol, password = PASSWORD) => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-rcon-game-"));
      const settings = join(dir, "settings.json");
      writeFileSync(
        settings,
        JSON.stringify({ protocol, address: [127, 0, 0, 1].join("."), port: 0, password }),
      );
      const server = fileURLToPath(new URL("./__fixtures__/game-rcon-server.mjs", import.meta.url));
      const child = spawn(process.execPath, [server, settings]);
      const ended = new Promise((resolve) => child.on("close", resolve));
      closers.push(async () => {
        child.kill();
        await ended;
        rmSync(dir, { recursive: true, force: true });
      });
      const packets: Reply[] = [];
      const port = await new Promise<number>((resolve, reject) => {
        child.on("close", () => reject(new Error("The game ended before it listened.")));
        createInterface({ input: child.stdout }).on("line", (line) => {
          const packet = JSON.parse(line);
          if (packet.kind === "ready") resolve(packet.port);
          else packets.push(packet);
        });
      });
      return { port, packets };
    };
    const loadClient = (rconClient: DockerCommandRconProtocol) =>
      loadAgent<Agent & { checkControlBounds(bounds: object): void }>(
        renderGameAgentScript({ controls: true, rconCommands: true, rconClient }),
        "export { checkControlBounds };\n",
      );

    it.each(DOCKER_COMMAND_RCON_PROTOCOLS)(
      "speaks %s through the bare-metal agent's client, and never tries a refused password twice",
      async (protocol) => {
        const relay = fakeRelay();
        const game = await fixtureGame(protocol);
        const agent = await loadClient(protocol);
        const bounds = commandBounds(game.port, { protocol });
        expect(await agent.handleAction(bounds, command("w-1", "status"))).toMatchObject({
          ok: true,
          delivery: "rcon",
          receipt: "answered",
          reply: expect.stringMatching(/^hostname: fixture\n?$/),
        });
        await vi.waitFor(() =>
          expect(game.packets.filter(({ kind }) => kind === "command")).toMatchObject([
            { body: "status" },
          ]),
        );

        const other = await fixtureGame(protocol, `${PASSWORD}x`);
        const wrong = commandBounds(other.port, { protocol });
        const refused = await agent.handleAction(wrong, command("w-2", "status"));
        expect(refused).toMatchObject({ ok: false, receipt: "none", code: "login-refused" });
        expect(await agent.handleAction(wrong, command("w-3", "status"))).toMatchObject({
          ok: false,
          receipt: "none",
          code: "rcon-refused",
        });
        await vi.waitFor(() => expect(other.packets).toEqual([{ kind: "login", ok: false }]));
        relay.stop();
        expect(relay.lines).toEqual([]);
        expect(read("audit.jsonl")).not.toContain(PASSWORD);
      },
      20_000,
    );

    it("says that FiveM's silence can mean a wrong password too, and sends the command once", async () => {
      const received: string[] = [];
      const silent = createUdpSocket("udp4", (message) =>
        received.push(message.toString("latin1")),
      );
      closers.push(() => new Promise((resolve) => silent.close(() => resolve())));
      await new Promise<void>((resolve) =>
        silent.bind(0, [127, 0, 0, 1].join("."), () => resolve()),
      );
      const agent = await loadClient("fivem");
      const bounds = commandBounds(silent.address().port, { protocol: "fivem" });
      const reply = await agent.handleAction(bounds, command("f-1", "status"));
      expect(reply).toMatchObject({ ok: false, receipt: "unknown", code: "timeout-after-send" });
      expect(reply.error).toContain("After several wrong passwords FiveM gives no answer");
      expect(received).toEqual([`\xff\xff\xff\xffrcon ${PASSWORD} status`]);
    }, 20_000);

    it("says that a wrong password looks the same where 7 Days to Die is silent and Rust hangs up, and only there", async () => {
      /** A game that takes a connection and says nothing, or closes it. */
      const tcpGame = async (hangUp: boolean) => {
        const sockets = new Set<Socket>();
        const server = createTcpServer((socket) => {
          sockets.add(socket);
          socket.on("error", () => {});
          if (hangUp) socket.destroy();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, [127, 0, 0, 1].join("."), () => resolve()),
        );
        // Nothing reads the silent game's sockets, so they never see the agent hang up by themselves.
        closers.push(() => {
          for (const socket of sockets) socket.destroy();
          return new Promise((resolve) => server.close(() => resolve()));
        });
        const address = server.address();
        return typeof address === "object" && address ? address.port : 0;
      };
      const silent = await tcpGame(false);
      const login = (port: number, more = "") =>
        `The game's RCON on port ${port} didn't answer the login. ${more}Check that RCON is on in the game and speaks the protocol gameServer.agent.rcon.protocol names. Nothing reached the game, so it is safe to send the command again once that is fixed.`;
      const gone = (port: number, more = "") =>
        `The agent could not reach the game's RCON on port ${port}. ${more}Check that the game is running and listens for RCON on that port. Nothing reached the game, so it is safe to send the command again once that is fixed.`;

      const telnet = await loadClient("telnet");
      const own = commandBounds(silent, { protocol: "telnet" });
      expect(await telnet.handleAction(own, command("p-1", "status"))).toMatchObject({
        receipt: "none",
        code: "login-timeout",
        error: login(silent, TELNET_SILENT),
      });
      const closed = commandBounds(1, { protocol: "telnet" });
      expect((await telnet.handleAction(closed, command("p-2", "status"))).error).toBe(gone(1));

      const closing = await tcpGame(true);
      const rust = await loadClient("webrcon");
      const web = commandBounds(closing, { protocol: "webrcon" });
      expect(await rust.handleAction(web, command("p-3", "status"))).toMatchObject({
        receipt: "none",
        code: "unreachable",
        error: gone(closing, RUST_CLOSED),
      });

      const others = await loadCommands();
      expect(
        (await others.handleAction(commandBounds(silent), command("p-4", "status"))).error,
      ).toBe(login(silent));
      expect((await others.handleAction(commandBounds(1), command("p-5", "status"))).error).toBe(
        gone(1),
      );
      const udp = createUdpSocket("udp4");
      closers.push(() => new Promise((resolve) => udp.close(() => resolve())));
      await new Promise<void>((resolve) => udp.bind(0, [127, 0, 0, 1].join("."), () => resolve()));
      const { port } = udp.address();
      const bercon = commandBounds(port, { protocol: "bercon" });
      expect((await others.handleAction(bercon, command("p-6", "status"))).error).toBe(login(port));
    }, 40_000);

    it("carries that client only for a game of its protocol, and starts only with that game's bounds", async () => {
      const plain = renderGameAgentScript({ controls: true, rconCommands: true });
      expect(plain).not.toContain("OpsCrewGameRcon");
      expect(renderGameAgentScript({ controls: true, rconClient: "telnet" })).not.toContain(
        "OpsCrewGameRcon",
      );
      for (const protocol of DOCKER_COMMAND_RCON_PROTOCOLS) {
        const script = renderGameAgentScript({
          controls: true,
          rconCommands: true,
          rconClient: protocol,
        });
        expect(script).toContain("globalThis.OpsCrewGameRcon");
        expect(script.includes("class RconWebSocket")).toBe(protocol === "webrcon");
        const agent = await loadClient(protocol);
        const check = (rcon: Record<string, unknown>) => () =>
          agent.checkControlBounds(commandBounds(25575, rcon));
        expect(check({ protocol })).not.toThrow();
        for (const another of ["source", "webrcon", "telnet", "fivem"].filter(
          (one) => one !== protocol,
        )) {
          expect(check({ protocol: another }), another).toThrow("doesn't run together");
        }
        expect(() =>
          agent.checkControlBounds({
            ...commandBounds(25575, { protocol }),
            console: "rcon",
          }),
        ).toThrow("rcon.commands without console: linuxgsm");
      }
    });

    it("goes through the relay unless the bounds grant it, and starts only with bounds that fit", async () => {
      const relay = fakeRelay();
      const rcon = await fakeRcon({ password: PASSWORD, answer: () => "" });
      const agent = await loadCommands();
      const dialect = { protocol: "bercon", dialect: "arma-reforger" };
      for (const more of [{ commands: undefined }, { commands: "true" }]) {
        const bounds = commandBounds(rcon.port, { ...dialect, ...more });
        expect(await agent.handleAction(bounds, command("c-8", "save"))).toMatchObject({
          ok: true,
          delivery: "console",
        });
      }
      relay.stop();
      expect(rcon.connections).toEqual([]);

      const check = (bounds: object) => () => agent.checkControlBounds(bounds);
      expect(check(commandBounds(25575))).not.toThrow();
      // Without a dialect fragment, bounds naming a dialect fail closed.
      expect(check(commandBounds(25575, dialect))).toThrow("doesn't run together");
      // Every dialect that runs in Docker may stand beside it when embedded, and no other.
      for (const [id, spec] of Object.entries(GAME_RCON_DIALECTS) as [
        GameRconDialectId,
        (typeof GAME_RCON_DIALECTS)[GameRconDialectId],
      ][]) {
        const withDialect = await loadCommands(id);
        const start = () =>
          withDialect.checkControlBounds(
            commandBounds(25575, { dialect: id, protocol: spec.protocol }),
          );
        if (spec.docker) expect(start, id).not.toThrow();
        else expect(start, id).toThrow("doesn't run together");
      }
      expect(check(commandBounds(25575, { commands: undefined }))).toThrow("doesn't run together");
      expect(check({ ...commandBounds(25575), console: "rcon" })).toThrow(
        "rcon.commands without console: linuxgsm",
      );
      expect(check(commandBounds(25575, { commands: false }))).toThrow(
        "rcon.commands without console: linuxgsm",
      );
    });
  });

  describe("console-command over RCON with rcon.zeroId (#505)", () => {
    const zeroBounds = (port: number, rcon: Record<string, unknown> = {}) => ({
      ...sourceBounds(port),
      rcon: { port, passwordVar: "RCON_PASSWORD", zeroId: true, ...rcon },
    });
    const loadZero = (rconCommands = false) =>
      loadAgent<Agent & { checkControlBounds(bounds: object): void }>(
        renderGameAgentScript({ controls: true, rconZeroId: true, rconCommands }),
        "export { checkControlBounds };\n",
      );

    it.each(Object.entries(ZERO_ID))(
      "takes the answers of a game like %s, masked, and never a refused password twice",
      async (_name, { login, answer }) => {
        const agent = await loadZero();
        const [id, type] = answer;
        const raw = Buffer.concat([
          rconPacket(id, type, `one ${PASSWORD.slice(0, 9)}`),
          rconPacket(id, type, `${PASSWORD.slice(9)} two`),
        ]);
        const game = await fakeRcon({
          password: PASSWORD,
          raw,
          ...(login === 0 ? { loginId: 0 } : {}),
        });
        expect(await agent.handleAction(zeroBounds(game.port), command("z-1", "Info"))).toEqual({
          ok: true,
          requestId: "z-1",
          delivery: "rcon",
          receipt: "answered",
          reply: "one [REDACTED] two",
        });
        expect(game.connections).toEqual([[`3 ${PASSWORD}`, "2 Info"]]);
        expect(read("audit.jsonl")).not.toContain(PASSWORD);

        const wrong = await fakeRcon({ password: PASSWORD, loginId: -1, raw });
        for (const code of ["login-refused", "rcon-refused"]) {
          expect(
            await agent.handleAction(zeroBounds(wrong.port), command("z-2", "Info")),
          ).toMatchObject({ ok: false, receipt: "none", code });
        }
        expect(wrong.connections).toHaveLength(1);
      },
    );

    it("sends rcon.commands' lines the same way, and says when an answer was cut", async () => {
      const relay = fakeRelay();
      const agent = await loadZero(true);
      const long = Buffer.concat(
        Array.from({ length: 5 }, () => rconPacket(0, 0, "é".repeat(2_000))),
      );
      const game = await fakeRcon({ password: PASSWORD, raw: long });
      const bounds = {
        ...zeroBounds(game.port, { protocol: "source", commands: true }),
        console: "linuxgsm",
      };
      expect(await agent.handleAction(bounds, command("z-3", "ShowPlayers"))).toMatchObject({
        ok: true,
        delivery: "rcon",
        truncated: true,
        reply: "é".repeat(8_192),
      });
      relay.stop();
      expect(relay.lines).toEqual([]);
    });

    it("leaves unasked packets with id 0 out without the field, as before", async () => {
      const agent = await loadAgent<Agent>(renderGameAgentScript({ controls: true }));
      const answering = async (raw: Buffer) => {
        const game = await fakeRcon({ password: PASSWORD, raw });
        return agent.handleAction(sourceBounds(game.port), command("z-4", "list"));
      };
      const chat = rconPacket(0, 0, "chat");
      expect(await answering(Buffer.concat([chat, rconPacket(2, 0, "players: 0")]))).toMatchObject({
        ok: true,
        reply: "players: 0",
      });
      expect(await answering(chat)).toMatchObject({
        ok: false,
        receipt: "unknown",
        code: "timeout-after-send",
      });
    }, 20_000);

    it("carries that client only then, and starts only with bounds that have the field", async () => {
      const without = renderGameAgentScript({ controls: true });
      expect(without).not.toContain("OpsCrewGameRcon");
      expect(without).not.toContain("zeroId");
      expect(renderGameAgentScript({ controls: true, rconZeroId: false })).toBe(without);
      expect(renderGameAgentScript({ rconZeroId: true })).toBe(renderGameAgentScript());

      const agent = await loadZero();
      expect(() => agent.checkControlBounds(zeroBounds(25575))).not.toThrow();
      for (const rcon of [{ zeroId: undefined }, { zeroId: "true" }, { protocol: "bercon" }]) {
        expect(() => agent.checkControlBounds(zeroBounds(25575, rcon))).toThrow(
          "doesn't run together",
        );
      }
    });
  });

  describe("console-command over RCON", () => {
    it("sends it over BattlEye's RCON once, replying with its receipt and the answer redacted", async () => {
      const game = await fakeBercon({
        password: PASSWORD,
        answer: (line) => (line.startsWith("say") ? "" : `You said: ${line}`),
      });
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      const answered = await agent.handleAction(bounds, command("cc-1", `#echo ${PASSWORD}`));
      expect(answered).toEqual({
        ok: true,
        requestId: "cc-1",
        delivery: "rcon",
        receipt: "answered",
        reply: "You said: #echo [REDACTED]",
      });
      await vi.waitFor(() => expect(game.received).toContain("@logout"));
      expect(game.received).toEqual(["login", `#echo ${PASSWORD}`, "@logout"]);
      expect(audit().at(-1)).toEqual({
        ts: expect.any(String),
        requestId: "cc-1",
        action: "console-command",
        command: "#echo [REDACTED]",
        delivery: "rcon",
        outcome: "ok",
        receipt: "answered",
        replyLength: `You said: #echo ${PASSWORD}`.length,
      });

      const acknowledged = await agent.handleAction(bounds, command("cc-2", "say -1 hello"));
      expect(acknowledged).toEqual({
        ok: true,
        requestId: "cc-2",
        delivery: "rcon",
        receipt: "acknowledged",
      });
      expect(game.logins).toEqual([true, true]);
      expect(read("audit.jsonl")).not.toContain(PASSWORD);
    });

    it("over Source RCON says whether the command reached the game, and never sends it twice", async () => {
      const rcon = await fakeRcon({
        password: PASSWORD,
        answer: (line) => (line === "list" ? "0 players" : ""),
      });
      const agent = await loadControls();
      expect(await agent.handleAction(sourceBounds(rcon.port), command("s-1", "list"))).toEqual({
        ok: true,
        requestId: "s-1",
        delivery: "rcon",
        receipt: "answered",
        reply: "0 players",
      });
      expect(await agent.handleAction(sourceBounds(rcon.port), command("s-2", "say hi"))).toEqual({
        ok: true,
        requestId: "s-2",
        delivery: "rcon",
        receipt: "acknowledged",
      });
      expect(rcon.connections).toEqual([
        [`3 ${PASSWORD}`, "2 list"],
        [`3 ${PASSWORD}`, "2 say hi"],
      ]);

      const silent = await fakeRcon({ password: PASSWORD, silent: true });
      const unknown = await agent.handleAction(sourceBounds(silent.port), command("s-3", "save"));
      expect(unknown).toMatchObject({
        ok: false,
        requestId: "s-3",
        delivery: "rcon",
        receipt: "unknown",
        code: "timeout-after-send",
      });
      expect(unknown.error).toContain("so it may have run");
      expect(silent.connections).toEqual([[`3 ${PASSWORD}`, "2 save"]]);
      expect(audit().at(-1)).toMatchObject({
        requestId: "s-3",
        outcome: "failed",
        receipt: "unknown",
        code: "timeout-after-send",
      });
    });

    it("after a refused login, logs in again only once the game's container has started again", async () => {
      const rcon = await fakeRcon({ password: `${PASSWORD}x`, answer: () => "" });
      const agent = await loadControls();
      const refused = await agent.handleAction(sourceBounds(rcon.port), command("r-1", "list"));
      expect(refused).toMatchObject({
        ok: false,
        requestId: "r-1",
        receipt: "none",
        code: "login-refused",
      });
      expect(refused.error).toContain("safe to send the command again");
      expect(rcon.connections).toEqual([[`3 ${PASSWORD}`]]);

      const again = await agent.handleAction(sourceBounds(rcon.port), command("r-2", "list"));
      expect(again).toMatchObject({ ok: false, receipt: "none", code: "rcon-refused" });
      expect(rcon.connections).toHaveLength(1);
      const down = { protocol: "source", state: "refused" };
      expect(agent.controlsHello(sourceBounds(rcon.port)).rcon).toEqual(down);
      const withStatus = { ...sourceBounds(rcon.port), allowedActions: ["status"] };
      const reported = await agent.handleAction(withStatus, { requestId: "r-s", action: "status" });
      expect(reported).toMatchObject({ ok: true, rcon: down });

      gameStart = "t2";
      const restarted = await agent.handleAction(sourceBounds(rcon.port), command("r-3", "list"));
      expect(restarted).toMatchObject({ ok: false, code: "login-refused" });
      expect(rcon.connections).toHaveLength(2);
    });

    it("sends nothing with a password that is missing, short, or not letters and digits alone", async () => {
      const game = await rosterGame();
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      for (const [env, text] of [
        [[], "has no RCON_PASSWORD in its environment"],
        [[`RCON_PASSWORD=${PASSWORD.slice(0, 23)}`], "fewer than 24 characters"],
        [[`RCON_PASSWORD=${PASSWORD.slice(0, 23)}-`], "isn't 24 to 128 letters and digits"],
      ] as const) {
        gameEnv = [...env];
        const reply = await agent.handleAction(bounds, command("pw-1", "#players"));
        expect(reply, text).toMatchObject({ ok: false, delivery: "rcon", receipt: "none" });
        expect(reply.error).toContain(text);
        const roster = await agent.handleAction(bounds, control("pw-2", "players.roster", 1));
        expect(roster, text).toMatchObject({ ok: false, receipt: "none", code: "rcon-off" });
        expect(roster.error).toContain(text);
      }
      expect(game.received).toEqual([]);
    });
  });

  describe("controls", () => {
    it("runs an action's control as the action runs, and test.ping's echo", async () => {
      const agent = await loadControls();
      const bounds = controlsBounds(19999);
      const ping = await agent.handleAction(
        bounds,
        control("c-1", "gamesrv.ping", 2, { note: "hello" }),
      );
      expect(ping).toEqual({
        ok: true,
        requestId: "c-1",
        controlId: "gamesrv.ping",
        controlVersion: 2,
        args: { note: "hello" },
      });
      expect(audit().at(-1)).toEqual({
        ts: expect.any(String),
        requestId: "c-1",
        action: "control",
        controlId: "gamesrv.ping",
        controlVersion: 2,
        handler: "test.ping",
        outcome: "ok",
        args: { note: { length: 5 } },
      });

      const stop = await agent.handleAction(bounds, control("c-2", "gamesrv.stop-now", 1));
      expect(stop).toEqual({
        ok: true,
        requestId: "c-2",
        status: 204,
        controlId: "gamesrv.stop-now",
        controlVersion: 1,
      });
      expect(docker).toContain("POST /containers/mc-app-1/stop");
      // The action's own audit entry, then the control's.
      expect(audit().slice(-2)).toEqual([
        { ts: expect.any(String), requestId: "c-2", action: "stop", outcome: "ok" },
        {
          ts: expect.any(String),
          requestId: "c-2",
          action: "control",
          controlId: "gamesrv.stop-now",
          controlVersion: 1,
          handler: "stop",
          outcome: "ok",
          args: {},
        },
      ]);
    });

    it("passes every control's reply through the redactor", async () => {
      const agent = await loadControls();
      const params = { note: { type: "string", pattern: "^[A-Za-z0-9]+$", maxLength: 64 } };
      const reply = await agent.handleAction(
        controlsBounds(19999, { controls: [{ ...PING, params }] }),
        control("c-3", "gamesrv.ping", 2, { note: PASSWORD }),
      );
      expect(reply).toMatchObject({ ok: true, args: { note: "[REDACTED]" } });
      expect(read("audit.jsonl")).not.toContain(PASSWORD);
    });

    it("routes the dialect's moderation handlers to its RCON: the roster, then a kick after a fresh roster", async () => {
      const game = await rosterGame();
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      const roster = await agent.handleAction(bounds, control("m-1", "players.roster", 1));
      expect(roster).toEqual({
        ok: true,
        requestId: "m-1",
        receipt: "answered",
        players: [
          { playerId: 3, name: "Ada" },
          { playerId: 7, name: "Bo" },
        ],
        controlId: "players.roster",
        controlVersion: 1,
      });
      await vi.waitFor(() => expect(game.received).toContain("@logout"));
      expect(game.received).toEqual(["login", "#players", "@logout"]);
      expect(audit().at(-1)).toEqual({
        ts: expect.any(String),
        requestId: "m-1",
        action: "control",
        controlId: "players.roster",
        controlVersion: 1,
        handler: "players.list",
        outcome: "ok",
        receipt: "answered",
        answerLength: ROSTER_TEXT.length,
        args: {},
      });

      game.received.length = 0;
      const kick = await agent.handleAction(bounds, control("m-2", "players.boot", 3, ADA));
      expect(kick).toEqual({
        ok: true,
        requestId: "m-2",
        receipt: "acknowledged",
        note: "The game took the command without saying what it did; read the roster to confirm.",
        controlId: "players.boot",
        controlVersion: 3,
      });
      await vi.waitFor(() => expect(game.received).toContain("@logout"));
      expect(game.received).toEqual(["login", "#players", "#kick 3", "@logout"]);
      // The player's id, and the name's length alone; no name and no password.
      expect(audit().at(-1)).toEqual({
        ts: expect.any(String),
        requestId: "m-2",
        action: "control",
        controlId: "players.boot",
        controlVersion: 3,
        handler: "players.kick",
        outcome: "ok",
        receipt: "acknowledged",
        args: { playerId: 3, playerName: { length: 3 } },
      });
      const log = read("audit.jsonl") ?? "";
      expect(log).not.toContain("Ada");
      expect(log).not.toContain(PASSWORD);
      expect(JSON.stringify([roster, kick])).not.toContain(PASSWORD);
    });

    it("replies unknown when the kick's acknowledgement never comes, having sent it once", async () => {
      const game = await fakeBercon({
        password: PASSWORD,
        answer: (line) => (line === "#players" ? ROSTER_TEXT : undefined),
      });
      const agent = await loadControls();
      const kick = await agent.handleAction(
        controlsBounds(game.port),
        control("u-1", "players.boot", 3, ADA),
      );
      expect(kick).toMatchObject({
        ok: false,
        requestId: "u-1",
        receipt: "unknown",
        code: "timeout-after-send",
        controlId: "players.boot",
        controlVersion: 3,
      });
      expect(kick.error).toContain("may have run; read the roster first");
      await vi.waitFor(() => expect(game.received).toContain("@logout"));
      expect(game.received.filter((line) => line.startsWith("#kick"))).toEqual(["#kick 3"]);
      expect(audit().at(-1)).toMatchObject({
        requestId: "u-1",
        outcome: "failed",
        code: "timeout-after-send",
        receipt: "unknown",
      });
    });

    it("refuses, sending nothing, each request plan.md D4 refuses in Docker", async () => {
      const game = await rosterGame();
      const agent = await loadControls();
      const bounds = controlsBounds(game.port, { controls: [STOP, PING, ROSTER, KICK, MUTE] });
      const refusals: [ReturnType<typeof control>, string][] = [
        [control("d-1", "players.unknown", 1), "not-granted"],
        [control("d-2", "players.boot", 2, ADA), "stale-version"],
        [control("d-3", "players.mute", 1), "no-handler"],
        [control("d-4", "players.boot", 3, { ...ADA, playerId: -1 }), "invalid-args"],
        [control("d-5", "players.boot", 3, { ...ADA, reason: "spam" }), "invalid-args"],
        [control("d-6", "players.boot", 3, { playerId: 3 }), "invalid-args"],
      ];
      for (const [request, code] of refusals) {
        const reply = await agent.handleAction(bounds, request);
        expect(reply, request.requestId).toMatchObject({
          ok: false,
          requestId: request.requestId,
          code,
        });
        expect(audit().at(-1), request.requestId).toMatchObject({
          requestId: request.requestId,
          action: "control",
          outcome: "refused",
          code,
        });
      }
      expect(
        (await agent.handleAction(bounds, control("d-2b", "players.boot", 2, ADA))).error,
      ).toBe("This server runs version 3 of the control; reload and use it.");

      // While a game update runs: busy.
      agent.setUpdateInFlight(true);
      const busy = await agent.handleAction(bounds, control("d-7", "players.boot", 3, ADA));
      expect(busy).toMatchObject({ ok: false, requestId: "d-7", code: "busy" });
      expect(audit().at(-1)).toMatchObject({ requestId: "d-7", outcome: "refused", code: "busy" });
      agent.setUpdateInFlight(false);

      // Past the 60-a-minute window it shares with every request: rate-limited, audited by the
      // WebSocket loop once a window, not here.
      agent.setWindowCount(61);
      const entries = audit().length;
      const limited = await agent.handleAction(bounds, control("d-8", "gamesrv.ping", 2, {}));
      expect(limited).toMatchObject({ ok: false, requestId: "d-8", code: "rate-limited" });
      expect(audit()).toHaveLength(entries);
      agent.setWindowCount(0);

      // A stopped game: game-stopped.
      await agent.handleAction(bounds, { requestId: "d-9", action: "stop" });
      const stopped = await agent.handleAction(bounds, control("d-10", "players.roster", 1));
      expect(stopped).toMatchObject({ ok: false, requestId: "d-10", code: "game-stopped" });

      expect(game.received).toEqual([]);
      expect(docker.filter((call) => call.startsWith("POST"))).toEqual([
        "POST /containers/mc-app-1/stop",
      ]);
    });

    it("reads the shared window without counting again", async () => {
      const agent = await loadControls();
      agent.setWindowCount(60);
      const ping = await agent.handleAction(
        controlsBounds(19999),
        control("w-1", "gamesrv.ping", 2, { note: "hi" }),
      );
      expect(ping).toMatchObject({ ok: true, requestId: "w-1" });
      expect(agent.windowCountNow()).toBe(60);
    });

    it("runs one control at a time: a second one while the first runs is busy", async () => {
      const game = await fakeBercon({
        password: PASSWORD,
        answer: (line) => (line === "#players" ? ROSTER_TEXT : undefined),
      });
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      const replies = await Promise.all([
        agent.handleAction(bounds, control("b-1", "players.boot", 3, ADA)),
        agent.handleAction(bounds, control("b-2", "players.boot", 3, ADA)),
      ]);
      expect(replies.map((reply) => reply.code).sort()).toEqual(["busy", "timeout-after-send"]);
      await vi.waitFor(() => expect(game.received).toContain("@logout"));
      expect(game.received.filter((line) => line.startsWith("#kick"))).toEqual(["#kick 3"]);
    });

    it("sends nothing its audit log can't record, and keeps a receipt when the log fills up later", async () => {
      // A folder in the log's place: no entry can be written, as with a full disk.
      const breakLog = () => {
        rmSync(at("audit.jsonl"), { force: true });
        mkdirSync(at("audit.jsonl"));
      };
      const game = await fakeBercon({
        password: PASSWORD,
        answer: (line) => {
          if (line === "#kick 3" || line === "say hi") breakLog();
          return line === "#players" ? ROSTER_TEXT : "";
        },
      });
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      breakLog();
      const refused = await agent.handleAction(bounds, control("a-1", "players.boot", 3, ADA));
      expect(refused).toMatchObject({ ok: false, code: "audit-unavailable" });
      const line = await agent.handleAction(bounds, command("a-2", "say hi"));
      expect(line).toMatchObject({ ok: false, receipt: "none", code: "audit-unavailable" });
      expect(line.error).toContain("nothing was sent");
      expect(game.received).toEqual([]);

      rmSync(at("audit.jsonl"), { recursive: true });
      const kick = await agent.handleAction(bounds, control("a-3", "players.boot", 3, ADA));
      expect(kick).toMatchObject({ ok: true, receipt: "acknowledged" });
      rmSync(at("audit.jsonl"), { recursive: true });
      const said = await agent.handleAction(bounds, command("a-4", "say hi"));
      expect(said).toMatchObject({ ok: true, delivery: "rcon", receipt: "acknowledged" });
      expect(game.received.filter((sent) => sent === "#kick 3" || sent === "say hi")).toEqual([
        "#kick 3",
        "say hi",
      ]);
    });

    it("takes a partly written entry for none", async () => {
      const game = await rosterGame();
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      const write = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
      const spy = vi.spyOn(fs, "writeSync").mockImplementation((...args: unknown[]) => {
        const text = String(args[1]);
        return text.startsWith('{"ts":') ? write(args[0], text.slice(0, 20)) : write(...args);
      });
      try {
        for (const request of [
          control("p-1", "players.boot", 3, ADA),
          control("p-2", "gamesrv.stop-now", 1),
          command("p-3", "say hi"),
        ]) {
          expect(await agent.handleAction(bounds, request), request.requestId).toMatchObject({
            ok: false,
            code: "audit-unavailable",
          });
        }
      } finally {
        spy.mockRestore();
      }
      expect(game.received).toEqual([]);
      expect(docker.filter((call) => call.startsWith("POST"))).toEqual([]);
    });

    it("answers an action as it ended when the log fills up while it runs", async () => {
      const agent = await loadControls();
      const bounds = controlsBounds(19999, {
        allowedActions: ["stop", "world-backup"],
        controls: [STOP, { id: "gamesrv.back-up", version: 1, handler: "world-backup" }],
      });
      const write = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
      /** How many more entries the log takes. */
      let room = 0;
      const spy = vi.spyOn(fs, "writeSync").mockImplementation((...args: unknown[]) => {
        if (String(args[1]).startsWith('{"ts":') && room-- <= 0) {
          throw new Error("ENOSPC: no space left on device");
        }
        return write(...args);
      });
      try {
        // Room for the control's requested entry; then the action fills the disk.
        room = 1;
        const backedUp = await agent.handleAction(bounds, control("f-1", "gamesrv.back-up", 1));
        expect(backedUp).toMatchObject({
          ok: true,
          requestId: "f-1",
          backupId: expect.stringMatching(/^world-/),
        });
        room = 1;
        const stopped = await agent.handleAction(bounds, control("f-2", "gamesrv.stop-now", 1));
        expect(stopped).toMatchObject({ ok: true, requestId: "f-2", status: 204 });
        // An action that fails says so too, and the same one without a control.
        rmSync(at("game-data/world"), { recursive: true, force: true });
        room = 1;
        const failed = await agent.handleAction(bounds, control("f-3", "gamesrv.back-up", 1));
        expect(failed).toMatchObject({ ok: false, requestId: "f-3" });
        expect(failed.error).not.toContain("ENOSPC");
        room = 0;
        const plain = await agent.handleAction(bounds, { requestId: "f-4", action: "stop" });
        expect(plain).toMatchObject({ ok: true, requestId: "f-4" });
      } finally {
        spy.mockRestore();
      }
    });

    it("after a refused login, refuses RCON's controls until the game's container has started again", async () => {
      const game = await fakeBercon({ password: `${PASSWORD}x`, answer: () => ROSTER_TEXT });
      const agent = await loadControls();
      const bounds = controlsBounds(game.port);
      const first = await agent.handleAction(bounds, control("x-1", "players.roster", 1));
      expect(first).toMatchObject({ ok: false, receipt: "none", code: "login-refused" });
      expect(audit().at(-1)).toMatchObject({
        requestId: "x-1",
        outcome: "failed",
        code: "login-refused",
        receipt: "none",
      });
      const second = await agent.handleAction(bounds, control("x-2", "players.roster", 1));
      expect(second).toMatchObject({ ok: false, code: "rcon-refused" });
      expect(audit().at(-1)).toMatchObject({ requestId: "x-2", outcome: "refused" });
      expect(game.logins).toEqual([false]);
      expect(agent.controlsHello(bounds).rcon).toMatchObject({ state: "refused" });

      gameStart = "t2";
      await agent.handleAction(bounds, control("x-3", "players.roster", 1));
      expect(game.logins).toEqual([false, false]);
    });
  });

  it("announces the controls it can run and RCON's state in its hello, in controls mode alone", async () => {
    const agent = await loadControls();
    const bounds = controlsBounds(19999, { controls: [STOP, RESTART, PING, ROSTER, KICK, MUTE] });
    // Not restart, whose action the bounds don't allow, nor the handler no agent has.
    expect(agent.controlsHello(bounds)).toEqual({
      controls: [
        { id: "gamesrv.stop-now", version: 1 },
        { id: "gamesrv.ping", version: 2 },
        { id: "players.roster", version: 1 },
        { id: "players.boot", version: 3 },
      ],
      rcon: { protocol: "bercon", dialect: "arma-reforger", state: "ready" },
    });
    // Without RCON, no moderation control, and RCON is off.
    const { rcon: _rcon, console: _console, ...noRcon } = bounds;
    expect(agent.controlsHello(noRcon)).toEqual({
      controls: [
        { id: "gamesrv.stop-now", version: 1 },
        { id: "gamesrv.ping", version: 2 },
      ],
      rcon: { state: "off" },
    });
    expect(renderGameAgentScript({ controls: true })).toContain(
      "actions: bounds.allowedActions, ...controlsHello(bounds) }",
    );
    for (const typedConfigs of [false, true]) {
      for (const query of [false, true]) {
        const without = renderGameAgentScript({ typedConfigs, query });
        for (const text of ["controlsHello", "OpsCrewGameControls", "GAME_CONTROLS"]) {
          expect(without, text).not.toContain(text);
        }
      }
    }
  });

  it("loads with typed mode and query mode too, the fragments sharing one require", async () => {
    const script = renderGameAgentScript({
      typedConfigs: true,
      query: true,
      controls: true,
      dialect: "arma-reforger",
    });
    expect(script.split("const require = createRequire(import.meta.url);")).toHaveLength(2);
    expect(script.split('import { createRequire } from "node:module";')).toHaveLength(2);
    const agent = await loadAgent(script);
    const ping = await agent.handleAction(
      controlsBounds(19999),
      control("t-1", "gamesrv.ping", 2, { note: "typed" }),
    );
    expect(ping).toMatchObject({ ok: true, requestId: "t-1", args: { note: "typed" } });
  });

  it("embeds only the plan's own dialect fragment, and none without a dialect (T9138)", () => {
    const markers: Record<GameRconDialectId, readonly string[]> = {
      "arma-reforger": ["armarserver_config.json", "setArmaReforgerRcon", "ARMA_REFORGER_DIALECT"],
      "minecraft-java": ["banned-players.json", "MINECRAFT_JAVA_DIALECT", "execute as "],
      quake3: ["q3server", "QUAKE3_DIALECT"],
      rtcw: ["rtcwserver", "RTCW_DIALECT", "parseIortcwStatus"],
      "enemy-territory": ["etlserver", "ENEMY_TERRITORY_DIALECT", "parseEnemyTerritoryStatus"],
      quake2: ["q2server", "QUAKE2_DIALECT", "parseQuake2Status"],
      quakeworld: ["qwserver", "QUAKEWORLD_DIALECT", "parseQuakeWorldStatus"],
      cod4x: ["cod4server", "COD4X_DIALECT", "cod4xSteam3To64"],
      rust: ["rustserver", "RUST_DIALECT", "parseRustPlayers"],
      "source-engine": [
        "SOURCE_ENGINE_DIALECT",
        "parseSourceEngineStatus",
        "parseSourceEngineListId",
      ],
      cs2: ["CS2_DIALECT", "parseCs2Status", "isCs2StatusComplete"],
      squad: ["SQUAD_DIALECT", "parseSquadPlayers", "isSquadListComplete"],
      ark: ["ARK_DIALECT", "parseArkPlayers", "BanPlayer "],
      sandstorm: [
        "SANDSTORM_DIALECT",
        "parseSandstormPlayers",
        "Insurgency/Config/Server/Bans.json",
      ],
      factorio: ["FACTORIO_DIALECT", "parseFactorioPlayers", "server-banlist.json"],
      zomboid: ["ZOMBOID_DIALECT", "parseZomboidPlayers", "kickuser "],
      goldsrc: ["GOLDSRC_DIALECT", "parseGoldSrcStatus", "parseGoldSrcListId"],
      battleye: ["BATTLEYE_DIALECT", "parseBattlEyePlayers", "parseBattlEyeBans"],
      conan: ["CONAN_DIALECT", "parseConanPlayers", "kickplayer platformid"],
      palworld: ["PALWORLD_DIALECT", "parsePalworldPlayers", "ShowPlayers"],
      "seven-days": ["SEVEN_DAYS_DIALECT", "parseSevenDaysPlayers", "Total of "],
    };
    const dialectIds = Object.keys(GAME_RCON_DIALECTS) as GameRconDialectId[];
    const withoutDialect = renderGameAgentScript({ controls: true });
    expect(withoutDialect).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
    for (const id of dialectIds) {
      const fragment = GAME_RCON_DIALECT_SCRIPTS[id];
      expect(fragment, id).toBeDefined();
      expect(withoutDialect, `no-dialect must not embed ${id}`).not.toContain(
        fragment?.trimEnd() ?? "",
      );
      for (const marker of markers[id]) {
        expect(withoutDialect, `no-dialect must not contain ${id}:${marker}`).not.toContain(marker);
      }
    }
    for (const id of dialectIds) {
      const withDialect = renderGameAgentScript({ controls: true, dialect: id });
      expect(withDialect).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
      expect(withDialect).toContain(GAME_RCON_DIALECT_SCRIPTS[id]?.trimEnd() ?? "");
      for (const other of dialectIds) {
        if (other === id) continue;
        expect(withDialect, `${id} must not embed ${other}`).not.toContain(
          GAME_RCON_DIALECT_SCRIPTS[other]?.trimEnd() ?? "",
        );
        for (const marker of markers[other]) {
          expect(withDialect, `${id} must not contain ${other}:${marker}`).not.toContain(marker);
        }
      }
    }
  });
});

describe("console-stream", () => {
  it("redacts a secret at the 64 KiB cut before cutting", async () => {
    const token = fakeSecret("github-token", "agent");
    vi.stubEnv("OPSCREW_GAME_AGENT_TOKEN", token);
    // The cut falls inside the token.
    const text = Buffer.from(`${`${"-".repeat(199)}\n`.repeat(327)}${"-".repeat(110)} ${token}\n`);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(text.length, 4);
    gameLogs = Buffer.concat([header, text]);
    const agent = await loadAgent();
    const reply = await agent.handleAction(
      { ...BOUNDS, allowedActions: ["console-stream"] },
      { requestId: "logs-1", action: "console-stream", tail: 500 },
    );
    expect(reply.ok).toBe(true);
    const lines = reply.lines as string[];
    expect(lines).toHaveLength(328);
    expect(lines.at(-1)).toContain("[REDACTED");
    expect(lines.join("\n")).not.toContain("ghp_");
    expect(Buffer.byteLength(lines.join("\n"))).toBeLessThanOrEqual(65_536);
  });

  it("masks a password among the game's start parameters, and its value elsewhere", async () => {
    const value = "Zq3x".repeat(8);
    gameCommand = ["./start", "-name", "x", "-password", value];
    const rows = [
      `./start -adminpassword other-${value.slice(0, 9)} -last`,
      `adminpwd='two words' start=1`,
      `said ${value} once`,
      "usage: -password",
      '"next"',
    ];
    const text = Buffer.from(`${rows.join("\n")}\n`);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(text.length, 4);
    gameLogs = Buffer.concat([header, text]);
    const agent = await loadAgent();
    const bounds = { ...BOUNDS, allowedActions: ["console-stream", "status"] };
    await agent.handleAction(bounds, { requestId: "status-1", action: "status" });
    const reply = await agent.handleAction(bounds, {
      requestId: "logs-3",
      action: "console-stream",
      tail: 500,
    });
    gameCommand = [];
    expect(reply.lines).toEqual([
      "./start -adminpassword [REDACTED]",
      "adminpwd=[REDACTED]",
      "said [REDACTED] once",
      "usage: -password",
      '"next"',
    ]);
  });

  it("masks each line of a key printed over several", async () => {
    const { lines, masked } = keyInConsole();
    const text = Buffer.from(`${lines.join("\n")}\n`);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(text.length, 4);
    gameLogs = Buffer.concat([header, text]);
    const agent = await loadAgent();
    const reply = await agent.handleAction(
      { ...BOUNDS, allowedActions: ["console-stream"] },
      { requestId: "logs-2", action: "console-stream", tail: 500 },
    );
    expect(reply.lines).toEqual(masked);
  });

  it("leaves out a frame the answer's own limit cut, which could end inside a secret", async () => {
    const frame = (text: string) => {
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(Buffer.byteLength(text), 4);
      return Buffer.concat([header, Buffer.from(text)]);
    };
    const { demuxDockerLogs } = await loadAgent<Agent & { demuxDockerLogs(body: Buffer): string }>(
      renderGameAgentScript(),
      "export { demuxDockerLogs };\n",
    );
    const whole = Buffer.concat([
      frame("started\n"),
      frame(`token ${fakeSecret("github-token", "frame")}\n`),
    ]);
    expect(demuxDockerLogs(whole)).toContain("ghp_");
    expect(demuxDockerLogs(whole.subarray(0, whole.length - 10))).toBe("started\n");
  });

  const frameOf = (stream: number, part: Buffer) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(part.length, 4);
    return Buffer.concat([header, part]);
  };
  let second = 0;
  /** Docker's frames for `text`, a later line without its newline, on `stream`: 16 KiB a part. */
  const partsOf = (stream: number, text: string, newline = "\n") => {
    second += 1;
    const time = `2026-12-26T10:${`${10 + second}`.slice(-2)}:00.000000000Z `;
    const bytes = Buffer.from(text);
    const frames: Buffer[] = [];
    for (let start = 0; start <= bytes.length; start += 16_384) {
      const last = bytes.length - start < 16_384;
      const end = Buffer.from(last ? newline : "");
      const part = [Buffer.from(time), bytes.subarray(start, start + 16_384), end];
      frames.push(frameOf(stream, Buffer.concat(part)));
    }
    return frames;
  };
  const consoleOf = async (frames: Buffer[], tail: number) => {
    gameLogs = Buffer.concat(frames);
    const agent = await loadAgent();
    const reply = await agent.handleAction(
      { ...BOUNDS, allowedActions: ["console-stream"] },
      { requestId: "logs-3", action: "console-stream", tail },
    );
    return reply.lines as string[];
  };

  it("joins the parts of a long line around the other stream's lines", async () => {
    const token = fakeSecret("github-token", "parts");
    vi.stubEnv("OPSCREW_GAME_AGENT_TOKEN", token);
    const [head, rest] = partsOf(1, `${"a".repeat(16_363)} ${token} end`) as [Buffer, Buffer];
    const lines = await consoleOf([head, ...partsOf(2, "an error"), rest], 100);
    expect(lines).toEqual(["an error", expect.stringMatching(/^a+ \[REDACTED\] end$/)]);
  });

  it("leaves out what a tail starts or ends inside, and ends last words before the next line", async () => {
    const cut = [...partsOf(2, "rest of one"), ...partsOf(1, "rest of another")];
    const next = [1, 2, 3].flatMap((n) => partsOf(1, `line ${n}`));
    expect(await consoleOf([...cut, ...next], 3)).toEqual(["line 1", "line 2", "line 3"]);
    expect(await consoleOf([...cut, ...next], 4)).toHaveLength(4);
    const [head] = partsOf(1, "b".repeat(20_000)) as [Buffer];
    expect(await consoleOf([...partsOf(1, "bye", ""), ...next, head], 100)).toEqual([
      "bye",
      "line 1",
      "line 2",
      "line 3",
    ]);
  });

  it("keeps the other stream's only line, and says when it could show none", async () => {
    const error = partsOf(2, "an error");
    const lines = [1, 2, 3, 4].flatMap((n) => partsOf(1, `line ${n}`));
    const frames = [...lines.slice(0, 3), ...error, ...lines.slice(3)];
    // The error's time is the oldest; a line older than it stands first in the tail.
    const oldest = frameOf(1, Buffer.from("2026-12-26T09:00:00.000000000Z rest of a line\n"));
    const older = frameOf(1, Buffer.from("2026-12-26T09:00:01.000000000Z older\n"));
    expect(await consoleOf([oldest, older, ...frames], 5)).toEqual([
      "line 1",
      "line 2",
      "line 3",
      "an error",
      "line 4",
    ]);
    const rest = partsOf(1, "c".repeat(60_000)).slice(1);
    expect(await consoleOf(rest, 1)).toEqual([
      "[OpsCrew left this line out: only a part of it could be read]",
    ]);
  });

  it("masks a value one of whose characters was split between two parts", async () => {
    const value = "sëssion-välue-0005";
    vi.stubEnv("OPSCREW_GAME_AGENT_TOKEN", value);
    // The json-file driver keeps U+FFFD for each byte of the split "ë".
    const frames = partsOf(1, `${"a".repeat(16_381)} ${value} end`).map((frame) =>
      frameOf(1, Buffer.from(frame.subarray(8).toString("utf8"))),
    );
    expect(Buffer.concat(frames).toString("utf8")).not.toContain(value);
    expect(await consoleOf(frames, 100)).toEqual([expect.stringMatching(/^a+ \[REDACTED\] end$/)]);
  });
});
