import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONSOLE_RELAY_PIPE, CONSOLE_RELAY_REPLY } from "./console-relay-script";
import {
  GAME_AGENT_CONTAINER_BACKUP_DIR,
  GAME_AGENT_CONTAINER_CONSOLE_DIR,
  GAME_AGENT_CONTAINER_CONTROL_DIR,
  GAME_AGENT_CONTAINER_DATA_DIR,
  GAME_AGENT_UPDATE_REQUEST_FILE,
} from "./game-agent";
import { renderGameAgentScript } from "./game-agent-script";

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
          State: { Running: running, Status: running ? "running" : "exited", StartedAt: "t" },
          Config: { Env: [] },
        }),
      );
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
        writeFileSync(at("game-data/version.txt"), `build-${build + 1}\n`);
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
 * The generated script as a module: its container folders moved under the test's folder, the
 * relay's reply awaited for 300 ms, and `handleAction` exported in place of the outbound
 * connection `main()` would open.
 */
async function loadAgent(): Promise<Agent> {
  let script = renderGameAgentScript();
  const folders = [
    ["DATA_ROOT", GAME_AGENT_CONTAINER_DATA_DIR, "game-data"],
    ["BACKUP_ROOT", GAME_AGENT_CONTAINER_BACKUP_DIR, "game-backups"],
    ["CONTROL_ROOT", GAME_AGENT_CONTAINER_CONTROL_DIR, "game-control"],
    ["CONSOLE_ROOT", GAME_AGENT_CONTAINER_CONSOLE_DIR, "game-console"],
  ] as const;
  for (const [name, mount, folder] of folders) {
    const line = `const ${name} = ${JSON.stringify(mount)};`;
    expect(script).toContain(line);
    script = script.replace(line, `const ${name} = ${JSON.stringify(at(folder))};`);
  }
  const timeout = "const RELAY_REPLY_TIMEOUT_MS = 5_000;";
  expect(script).toContain(timeout);
  script = script.replace(timeout, "const RELAY_REPLY_TIMEOUT_MS = 300;");
  const main = script.indexOf("main().catch(");
  expect(main).toBeGreaterThan(-1);
  const file = at(`agent-${randomBytes(4).toString("hex")}.mjs`);
  writeFileSync(file, `${script.slice(0, main)}export { handleAction };\n`);
  return (await import(pathToFileURL(file).href)) as Agent;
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
    beforeEach(() => {
      vi.stubEnv("OPSCREW_GAME_CONSOLE", "linuxgsm");
    });

    it("writes the line to the console relay's pipe and replies ok on its exit 0, never attaching", async () => {
      const relay = fakeRelay();
      const agent = await loadAgent();
      const reply = await agent.handleAction(CONSOLE, command("cmd-3", "say $(id); rm -rf /"));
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
      const reply = await agent.handleAction(CONSOLE, command("cmd-4", "say hello"));
      relay.stop();
      expect(reply).toMatchObject({ ok: false, requestId: "cmd-4", delivery: "console" });
      expect(reply.error).toContain("exit 3");
      expect(audit().at(-1)).toMatchObject({ delivery: "console", exit: 3, outcome: "failed" });
    });

    it("replies an error, never ok, when the relay is not running or gives no reply", async () => {
      const agent = await loadAgent();
      const missing = await agent.handleAction(CONSOLE, command("cmd-5", "say hello"));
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
      const silent = await agent.handleAction(CONSOLE, command("cmd-6", "say hello"));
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
        agent.handleAction(CONSOLE, command("cmd-8", "say one")),
        agent.handleAction(CONSOLE, command("cmd-9", "say two")),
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
        const reply = await agent.handleAction(CONSOLE, command("cmd-7", line));
        expect(reply.ok, JSON.stringify(line)).toBe(false);
      }
      relay.stop();
      expect(relay.lines).toEqual([]);
    });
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
      vi.stubEnv("OPSCREW_GAME_CONSOLE", "linuxgsm");
      const relay = fakeRelay({ silent: true });
      mkfifo(`game-console/${CONSOLE_RELAY_REPLY}`);
      const agent = await loadAgent();
      const reply = await agent.handleAction(
        { ...BOUNDS, allowedActions: ["console-command"] },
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
    writeFileSync(at("game-data/.last-update"), "req-0010");
    const agent = await loadAgent();
    const reply = await agent.handleAction(BOUNDS, {
      requestId: "req-0010",
      action: "game-update",
    });
    expect(reply.ok).toBe(true);
    expect(reply.buildBefore).toBe(`${"y".repeat(128)}...[truncated]`);
    expect(reply.buildAfter).toBe(`${"y".repeat(128)}...[truncated]`);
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

describe("the game-server agent's game-update", () => {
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

  it("leaves no temp file behind when writing the request fails, and both writers share writeAtomic", async () => {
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
    // One temp-file writer, used by the update request and the config edit.
    const script = renderGameAgentScript();
    expect(script.match(/\.tmp-/g)).toHaveLength(1);
    expect(script.match(/writeAtomic\(/g)).toHaveLength(3);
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
