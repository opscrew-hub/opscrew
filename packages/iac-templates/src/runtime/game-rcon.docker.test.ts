/**
 * Feature 091 (T9116): the game controls and RCON in both runtimes, in containers.
 *
 * - **Docker:** the rendered controls-mode `game-agent.mjs` runs in `IMAGES.nodeAlpine` as uid 1000
 *   with a read-only root, on an `internal` network with a synthetic BERCon server named `app`. It
 *   lists the players, kicks one, kicks one whose acknowledgement never comes, and logs in with a
 *   wrong password. An agent of a plan without the new fields sends a console command to a
 *   synthetic Source server on another such network, and answers as it did before.
 * - **Native:** a Debian bookworm container gets `nodejs` and `sudo` from apt, then loses its
 *   network. The agent runs as `deploy`, and only through sudo and the root-owned data helper
 *   writes RCON's settings into the game's config. The BERCon server, in the same network
 *   namespace, starts with the settings read from that config and as the game's user, as the game
 *   would; one that another user runs on the port gets no login. The controls then
 *   run over loopback.
 *
 * - **A LinuxGSM image (#666):** the same agent sends a console command over Rust's and 7 Days to
 *   Die's and FiveM's protocols and to a Source server that answers with id 0 as Palworld does
 *   (`rcon.zeroId`), with the right password and with a wrong one.
 *
 * `__fixtures__/game-rcon-server.mjs` prints every packet it gets, which shows that each request
 * sent its command once. `__fixtures__/game-rcon-runner.mjs` calls the agents' handlers.
 *
 * It pulls the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1. It removes its
 * containers, networks and temp folders, pass or fail, and the images it pulled.
 */
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  linuxGsmHomeDir,
  linuxGsmSudoersPath,
  linuxGsmUser,
  nativeAgentFiles,
} from "@opscrew/connector-ssh-host";
import { expandFakeSecrets, fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  DOCKER_COMMAND_RCON_PROTOCOLS,
} from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebProcessPlan, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { renderGameAgentBounds, renderGameAgentFiles } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping game controls and RCON in containers (091): ${reason}`);
}

/** Debian 12's slim image, by its multi-arch index's digest (the one 089's test pins). */
const DEBIAN =
  "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
/** The run's id, in the name of everything Docker keeps for it. */
const RUN = randomBytes(3).toString("hex");
const DOCKER_ENV = { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" };
/** Every container this test starts gets these limits. */
const LIMITS = ["--cpus", "1", "--memory", "512m"];

const password = (seed: string) => fakeSecret("generic-password", seed).replaceAll("-", "");
/** RCON's password, one the server refuses, and another secret of the game's environment. */
const RCON = password("docker-rcon");
const WRONG = password("docker-rcon-wrong");
const OTHER = password("docker-rcon-other");
const RCON_PORT = 19999;
const SOURCE_PORT = 25575;
const COMMAND_PORT = 28016;

const CONTROLS = [
  { id: "players.list", version: 1, handler: "players.list" },
  { id: "players.kick", version: 2, handler: "players.kick" },
];
const BERCON = {
  port: RCON_PORT,
  passwordVar: "RCON_PASSWORD",
  protocol: "bercon",
  dialect: "arma-reforger",
};
/** The server's roster, as the dialect gives it. */
const PLAYERS = [
  { playerId: 1, name: "Player Alpha" },
  { playerId: 17, name: "Player Bravo" },
  { playerId: 42, name: "Player Charlie" },
];

/** A Docker plan whose agent has `agent`'s fields. */
function dockerPlan(agent: object): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env: [...base.app.env, { name: "RCON_PASSWORD", secret: true, source: "generated" }],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, ...agent } },
  });
}

/** The native Arma Reforger plan of the app `test`. `world-backup` brings the data helper. */
function nativePlan(): DeployPlan {
  const base = noWebProcessPlan({ provider: "own" });
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: "test" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "world-backup"],
        worldDir: "world",
        backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
        rcon: BERCON,
        controls: CONTROLS,
      },
    },
  });
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function boundsOf(plan: DeployPlan, schemaVersion: number): string {
  const content = renderGameAgentBounds(plan)?.content;
  if (content === undefined) throw new Error("The plan renders no bounds.");
  expect(JSON.parse(content)).toMatchObject({ schemaVersion });
  return content;
}

/** `script` as a module: the part before `marker` (its start), then `exports`. */
function moduleOf(script: string, marker: string, exports: string): string {
  const start = script.indexOf(marker);
  expect(start).toBeGreaterThan(0);
  return `${script.slice(0, start)}export { ${exports} };\n`;
}

/** Runs `script` with `sh` in `container` as `user` and returns its output, trimmed. */
function sh(container: string, user: string, script: string): string {
  return docker(["exec", "-u", user, container, "sh", "-c", script], { timeoutMs: 600_000 });
}

/** Everything a runner or a server printed, for the check that no secret is in it. */
const printed: (() => string)[] = [];

type Reply = Record<string, unknown>;

/** The runner in a container (`docker exec -i`): one request in, one JSON line out. */
class Runner {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: string[] = [];
  private waiting: { line(line: string): void; closed(): void } | undefined;
  private closed = false;
  private readonly exited: Promise<number | null>;
  private output = "";
  private id = 0;

  constructor(args: string[]) {
    this.child = spawn("docker", ["exec", "-i", ...args], { env: DOCKER_ENV });
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.output += chunk.toString("utf8");
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.output += `${line}\n`;
      const waiting = this.waiting;
      this.waiting = undefined;
      if (waiting) waiting.line(line);
      else this.lines.push(line);
    });
    this.exited = new Promise((resolve) => this.child.on("close", resolve));
    this.exited.then(() => {
      this.closed = true;
      this.waiting?.closed();
    });
    printed.push(() => this.output);
  }

  /** The runner's next line, parsed. */
  next(): Promise<Reply> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(JSON.parse(queued));
    return new Promise((resolve, reject) => {
      const fail = (what: string) => {
        this.waiting = undefined;
        clearTimeout(timer);
        reject(new Error(`The runner ${what}:\n${this.output}`));
      };
      // Below the tests' own limit, so a failure shows what the runner printed.
      const timer = setTimeout(() => fail("answered nothing in 50 s"), 50_000);
      this.waiting = {
        line: (line) => {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        },
        closed: () => fail("ended without an answer"),
      };
      if (this.closed) this.waiting.closed();
    });
  }

  ask(request: Reply): Promise<Reply> {
    this.child.stdin.write(`${JSON.stringify({ requestId: `r-${++this.id}`, ...request })}\n`);
    return this.next();
  }

  control(controlId: string, controlVersion: number, args: Reply = {}): Promise<Reply> {
    return this.ask({ action: "control", controlId, controlVersion, args });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.exited;
  }
}

const containers: string[] = [];
const networks: string[] = [];
const folders: string[] = [];
const pulled: string[] = [];

function pull(ref: string): void {
  if (hasImage(ref)) return;
  docker(["pull", "-q", ref]);
  pulled.push(ref);
}

/** A temp folder, forward slashes for Docker's bind mounts. */
function tempFolder(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `opscrew-t9116-${name}-`)).replaceAll("\\", "/");
  folders.push(dir);
  return dir;
}

function start(name: string, args: string[]): string {
  const container = `opscrew-t9116-${name}-${RUN}`;
  containers.push(container);
  docker(["run", "-d", "--name", container, ...LIMITS, ...args]);
  return container;
}

/** A network only the game and the agent join, as Compose's `game-rcon`: nothing on it gets out. */
function internalNetwork(name: string): string {
  const network = `opscrew-t9116-${name}-${RUN}`;
  networks.push(network);
  docker(["network", "create", "--internal", network]);
  return network;
}

const fixture = (name: string) => readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));

/** A synthetic RCON server, once it listens. */
async function rconServer(name: string, settings: object, network: string[]): Promise<Server> {
  const dir = tempFolder(name);
  // The server may run as another user than the test's.
  chmodSync(dir, 0o755);
  writeFileSync(`${dir}/server.mjs`, fixture("game-rcon-server.mjs"));
  writeFileSync(`${dir}/settings.json`, JSON.stringify(settings));
  const server = new Server(
    start(name, [
      ...network,
      "--read-only",
      "-v",
      `${dir}:/t9116:ro`,
      IMAGES.nodeAlpine.ref,
      "node",
      "/t9116/server.mjs",
      "/t9116/settings.json",
    ]),
  );
  for (let tries = 0; tries < 100; tries++) {
    if (server.log().some((packet) => packet.kind === "ready")) return server;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The RCON server ${name} did not start.`);
}

/** The server's packet log, read from its container. */
class Server {
  private seen = 0;
  constructor(readonly container: string) {
    printed.push(() => this.raw());
  }

  private raw(): string {
    return docker(["logs", this.container]);
  }

  log(): Reply[] {
    return this.raw()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Reply);
  }

  /** The packets since the last call: its logins, and its commands' texts, in order. */
  since(): { logins: unknown[]; commands: unknown[] } {
    const packets = this.log().slice(this.seen);
    this.seen += packets.length;
    // Only what the protocol has, in datagrams with the right header and CRC.
    for (const { kind } of packets) {
      expect(["ready", "login", "command", "message-ack", "logout"]).toContain(kind);
    }
    return {
      logins: packets.filter(({ kind }) => kind === "login").map(({ ok }) => ok),
      commands: packets.filter(({ kind }) => kind === "command").map(({ body }) => body),
    };
  }
}

/** The audit log's entries at `file` in `container`. */
function auditOf(container: string, file: string): Reply[] {
  const text = sh(container, "0", `cat ${file}`);
  printed.push(() => text);
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Reply);
}

function expectNoSecret(...secrets: string[]): void {
  const text = printed.map((read) => read()).join("\n");
  expect(text.length).toBeGreaterThan(500);
  for (const secret of secrets) expect(text).not.toContain(secret);
}

/** The controls both runtimes run against the BERCon server, each command sent once. */
async function runControls(runner: Runner, server: Server): Promise<void> {
  server.since();
  expect(await runner.control("players.list", 1)).toMatchObject({
    ok: true,
    controlId: "players.list",
    controlVersion: 1,
    receipt: "answered",
    players: PLAYERS,
  });
  expect(server.since()).toEqual({ logins: [true], commands: ["#players"] });

  expect(
    await runner.control("players.kick", 2, { playerId: 17, playerName: "Player Bravo" }),
  ).toMatchObject({ ok: true, receipt: "acknowledged" });
  expect(server.since()).toEqual({ logins: [true], commands: ["#players", "#kick 17"] });

  // Another player's name for that number: nothing but the roster's read is sent.
  expect(
    await runner.control("players.kick", 2, { playerId: 17, playerName: "Player Alpha" }),
  ).toMatchObject({ ok: false, receipt: "none", code: "player-changed" });
  expect(server.since()).toEqual({ logins: [true], commands: ["#players"] });

  // The server drops this kick's acknowledgement: it may have run, and isn't sent again.
  expect(
    await runner.control("players.kick", 2, { playerId: 42, playerName: "Player Charlie" }),
  ).toMatchObject({ ok: false, receipt: "unknown", code: "timeout-after-send" });
  expect(server.since()).toEqual({ logins: [true], commands: ["#players", "#kick 42"] });

  // Refused before RCON: an old version and a control the plan doesn't grant.
  expect(
    await runner.control("players.kick", 1, { playerId: 17, playerName: "Player Bravo" }),
  ).toMatchObject({ ok: false, code: "stale-version" });
  expect(await runner.control("players.ban", 1)).toMatchObject({ ok: false, code: "not-granted" });
  expect(server.since()).toEqual({ logins: [], commands: [] });
}

/** What {@link runControls} leaves in the action log: outcomes and receipts, never a name. */
function expectControlsAudited(entries: Reply[]): void {
  const controls = entries.filter((entry) => entry.controlId !== undefined);
  // Each control that ran has an entry before it, for a log that fills up meanwhile.
  const requested = { outcome: "requested", code: undefined, receipt: undefined };
  expect(controls.map(({ outcome, code, receipt }) => ({ outcome, code, receipt }))).toEqual([
    requested,
    { outcome: "ok", code: undefined, receipt: "answered" },
    requested,
    { outcome: "ok", code: undefined, receipt: "acknowledged" },
    requested,
    { outcome: "failed", code: "player-changed", receipt: "none" },
    requested,
    { outcome: "failed", code: "timeout-after-send", receipt: "unknown" },
    { outcome: "refused", code: "stale-version", receipt: undefined },
    { outcome: "refused", code: "not-granted", receipt: undefined },
  ]);
  expect(JSON.stringify(entries)).not.toMatch(/Player (?:Alpha|Bravo|Charlie)/);
}

type Inspect = "right" | "wrong";

/** A Docker agent's container for `plan` on `network`, and the runners that start in it. */
function dockerAgent(name: string, plan: DeployPlan, schemaVersion: number, network: string) {
  const bounds = boundsOf(plan, schemaVersion);
  const script = renderGameAgentFiles(plan).find((file) =>
    file.path.endsWith("/game-agent.mjs"),
  )?.content;
  if (script === undefined) throw new Error("The plan renders no game-agent.mjs.");
  const dir = tempFolder(name);
  mkdirSync(`${dir}/opt`);
  const exported = [
    "handleAction",
    "loadBounds",
    ...(schemaVersion === 3 ? ["controlsHello"] : []),
  ];
  writeFileSync(`${dir}/opt/agent.mjs`, moduleOf(script, "main().catch(", exported.join(", ")));
  writeFileSync(`${dir}/opt/runner.mjs`, fixture("game-rcon-runner.mjs"));
  writeFileSync(`${dir}/bounds.json`, bounds);
  /** The game's container as its inspect shows it: its RCON password and its start. */
  const game = (inspect: Inspect, rcon: string, startedAt: string) =>
    writeFileSync(
      `${dir}/opt/${inspect}.json`,
      JSON.stringify({
        State: { Status: "running", Running: true, StartedAt: startedAt },
        Config: { Env: [`RCON_PASSWORD=${rcon}`, `ADMIN_PASSWORD=${OTHER}`] },
      }),
    );
  game("right", RCON, "2026-12-20T10:00:00.000000000Z");
  game("wrong", WRONG, "2026-12-20T10:00:00.000000000Z");
  const container = start(name, [
    "--network",
    network,
    "--user",
    "1000:1000",
    "--read-only",
    "--tmpfs",
    "/run/opscrew-game-docker:mode=1777",
    "-e",
    `OPSCREW_PROJECT=${plan.app.name}`,
    "-e",
    "OPSCREW_GAME_BOUNDS_FILE=/etc/opscrew/game-agent.bounds.json",
    "-e",
    `OPSCREW_GAME_BOUNDS_SHA256=${sha256(bounds)}`,
    "-e",
    "OPSCREW_GAME_AUDIT_LOG=/var/log/opscrew/game-agent.audit.jsonl",
    // In memory: files uid 1000 wrote to a host folder, the test's user couldn't delete.
    "--tmpfs",
    "/var/log/opscrew:uid=1000,gid=1000,mode=0750",
    "-v",
    `${dir}/bounds.json:/etc/opscrew/game-agent.bounds.json:ro`,
    "-v",
    `${dir}/opt:/opt/t9116:ro`,
    IMAGES.nodeAlpine.ref,
    "tail",
    "-f",
    "/dev/null",
  ]);
  expect(sh(container, "1000", "id -u; touch /probe 2>/dev/null || echo read-only")).toBe(
    "1000\nread-only",
  );
  return {
    container,
    game,
    /** A new agent whose inspect of the game has the right RCON password, or a wrong one. */
    runner: (inspect: Inspect) =>
      new Runner([
        // A socket of its own: another runner in this container still listens on the first.
        "-e",
        `DOCKER_HOST=unix:///run/opscrew-game-docker/${inspect}.sock`,
        container,
        "node",
        "/opt/t9116/runner.mjs",
        "docker",
        "/opt/t9116/agent.mjs",
        `/opt/t9116/${inspect}.json`,
      ]),
    audit: () => auditOf(container, "/var/log/opscrew/game-agent.audit.jsonl"),
  };
}

afterAll(() => {
  const remove = (args: string[]) =>
    spawnSync("docker", args, { env: DOCKER_ENV, stdio: "ignore" });
  for (const name of containers.reverse()) remove(["rm", "-f", "-v", name]);
  for (const name of networks) remove(["network", "rm", name]);
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  for (const ref of pulled) remove(["image", "rm", ref]);
}, 120_000);

describe.skipIf(reason !== undefined)("controls and RCON in Docker (091, T9116)", () => {
  let server: Server;
  let agent: ReturnType<typeof dockerAgent>;
  let runner: Runner;

  beforeAll(async () => {
    pull(IMAGES.nodeAlpine.ref);
    const network = internalNetwork("bercon");
    server = await rconServer(
      "bercon",
      { protocol: "bercon", address: "0.0.0.0", port: RCON_PORT, password: RCON },
      ["--network", network, "--network-alias", "app"],
    );
    const plan = dockerPlan({
      console: "rcon",
      rcon: BERCON,
      allowedActions: ["status", "console-command"],
      controls: CONTROLS,
    });
    agent = dockerAgent("agent", plan, 3, network);
    runner = agent.runner("right");
  }, 600_000);

  afterAll(async () => {
    await runner?.close();
  });

  it("lists and kicks through BERCon on the private network, each command sent once", async () => {
    expect(await runner.next()).toEqual({
      type: "hello",
      controls: [
        { id: "players.list", version: 1 },
        { id: "players.kick", version: 2 },
      ],
      rcon: { protocol: "bercon", dialect: "arma-reforger", state: "ready" },
    });
    await runControls(runner, server);
    expectControlsAudited(agent.audit());
  }, 60_000);

  it("logs in once with a refused password, then not again until the game has started again", async () => {
    server.since();
    const wrong = agent.runner("wrong");
    await wrong.next();
    const asked = Date.now();
    expect(await wrong.control("players.list", 1)).toMatchObject({
      ok: false,
      receipt: "none",
      code: "login-refused",
    });
    // The game's refusal answers at once, well before the login's own 5 s limit.
    expect(Date.now() - asked).toBeLessThan(5_000);
    expect(server.since()).toEqual({ logins: [false], commands: [] });
    expect(await wrong.control("players.list", 1)).toMatchObject({
      ok: false,
      code: "rcon-refused",
    });
    expect(server.since()).toEqual({ logins: [], commands: [] });

    // The right password alone changes nothing: only the game's next start does.
    agent.game("wrong", RCON, "2026-12-20T10:00:00.000000000Z");
    expect(await wrong.control("players.list", 1)).toMatchObject({ code: "rcon-refused" });
    expect(server.since()).toEqual({ logins: [], commands: [] });
    agent.game("wrong", RCON, "2026-12-20T11:00:00.000000000Z");
    expect(await wrong.control("players.list", 1)).toMatchObject({ ok: true, players: PLAYERS });
    expect(server.since()).toEqual({ logins: [true], commands: ["#players"] });
    await wrong.close();
  }, 60_000);

  it("answers console-command over Source RCON as before for a plan without the new fields", async () => {
    const network = internalNetwork("source");
    const source = await rconServer(
      "source",
      { protocol: "source", address: "0.0.0.0", port: SOURCE_PORT, password: RCON },
      ["--network", network, "--network-alias", "app"],
    );
    const plan = dockerPlan({
      console: "rcon",
      rcon: { port: SOURCE_PORT, passwordVar: "RCON_PASSWORD" },
      allowedActions: ["status", "console-command"],
    });
    const legacy = dockerAgent("legacy", plan, 1, network);
    const old = legacy.runner("right");
    expect(await old.next()).toEqual({ type: "hello" });
    expect(await old.ask({ action: "console-command", command: "status" })).toEqual({
      ok: true,
      requestId: "r-1",
      delivery: "rcon",
      reply: "hostname: fixture",
    });
    expect(source.since()).toEqual({ logins: [true], commands: ["status"] });
    await old.close();
    const [entry] = legacy.audit();
    expect(entry).toMatchObject({ outcome: "ok", replyLength: "hostname: fixture".length });
    expect(entry).not.toHaveProperty("receipt");
  }, 120_000);

  it.each([
    ...DOCKER_COMMAND_RCON_PROTOCOLS.map((protocol) => [protocol, { protocol }] as const),
    ["zero-id", { protocol: "source", zeroId: true }] as const,
  ])(
    "answers a LinuxGSM image's console-command over %s, and refuses a wrong password (#666)",
    async (name, own) => {
      const { protocol } = own;
      const network = internalNetwork(name);
      const game = await rconServer(
        name,
        { ...own, address: "0.0.0.0", port: COMMAND_PORT, password: RCON },
        ["--network", network, "--network-alias", "app"],
      );
      const plan = dockerPlan({
        console: "linuxgsm",
        rcon: { port: COMMAND_PORT, passwordVar: "RCON_PASSWORD", ...own, commands: true },
        allowedActions: ["status", "console-command"],
      });
      const agent = dockerAgent(`agent-${name}`, plan, 3, network);
      const right = agent.runner("right");
      expect(await right.next()).toMatchObject({ rcon: { protocol, state: "ready" } });
      expect(await right.ask({ action: "console-command", command: "status" })).toMatchObject({
        ok: true,
        delivery: "rcon",
        receipt: "answered",
        reply: expect.stringMatching(/^hostname: fixture\n?$/),
      });
      expect(game.since()).toEqual({ logins: [true], commands: ["status"] });
      await right.close();

      const wrong = agent.runner("wrong");
      await wrong.next();
      for (const code of ["login-refused", "rcon-refused"]) {
        expect(await wrong.ask({ action: "console-command", command: "status" })).toMatchObject({
          ok: false,
          receipt: "none",
          code,
        });
      }
      expect(game.since()).toEqual({ logins: [false], commands: [] });
      await wrong.close();
    },
    120_000,
  );

  it("puts no password in any reply, audit line or log", () => {
    expectNoSecret(RCON, WRONG, OTHER);
  });
});

describe.skipIf(reason !== undefined)("controls and RCON on bare metal (091, T9116)", () => {
  const app = "test";
  const user = linuxGsmUser(app);
  const home = linuxGsmHomeDir(app);
  const config = `${home}/serverfiles/armarserver_config.json`;
  const appFolder = `/srv/apps/${app}`;
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  /** The shape of LinuxGSM's default: RCON on for every address, with a shared password. */
  const before = expandFakeSecrets(
    readFileSync(
      new URL(
        "../../../server-agent/src/game-config/__fixtures__/json/armar-server.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  let container: string;
  let runner: Runner;
  let server: Server;
  const bytes = () =>
    Buffer.from(sh(container, "0", `base64 -w 0 ${config}`), "base64").toString("utf8");
  /** systemd's record of the game's start, now, on the clock the agent reads. */
  const gameStarts = () =>
    sh(
      container,
      "0",
      `node -e 'process.stdout.write(String(process.hrtime.bigint() / 1000n))' > /tmp/started`,
    );

  beforeAll(async () => {
    pull(DEBIAN);
    pull(IMAGES.nodeAlpine.ref);
    const plan = nativePlan();
    const bounds = boundsOf(plan, 3);
    const script = renderNativeGameAgentScript(plan);
    // The data helper and the sudoers file exactly as the native `game-agent` step writes them.
    const real = nativeAgentFiles(app, "armarserver", { script, boundsJson: bounds });
    if (real.dataHelper === undefined) throw new Error("The bounds grant no data helper.");
    const runtime = `/run/opscrew-game-agent-${app}`;
    const agentDir = `/etc/opscrew/game-agent/${app}`;
    const helper = `/usr/local/libexec/opscrew-linuxgsm-data-${app}`;
    const dir = tempFolder("native");
    const files: Record<string, string | Buffer> = {
      "config.json": before,
      "agent.mjs": script,
      "bounds.json": bounds,
      "agent-module.mjs": moduleOf(
        script,
        "// Start the approved service or one of its fixed helpers.",
        "createAgent, read, audit, execute",
      ),
      "runner.mjs": fixture("game-rcon-runner.mjs"),
      "data-helper": real.dataHelper,
      sudoers: real.sudoers,
      // As the deploy writes them: the password is the third line.
      credentials: `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\nOPSCREW_GAME_RCON_PASSWORD=${RCON}\n`,
      // No systemd in a container: a stand-in that says the game runs, and since when.
      systemctl: `#!/bin/sh
case "$*" in
  is-active*) echo active ;;
  *ActiveEnterTimestampMonotonic*) printf 'ActiveState=active\\nActiveEnterTimestampMonotonic=%s\\n' "$(cat /tmp/started)" ;;
  show*) echo 1 ;;
  *) exit 1 ;;
esac
`,
    };
    for (const [name, content] of Object.entries(files)) writeFileSync(`${dir}/${name}`, content);
    container = start("native", ["-v", `${dir}:/t:ro`, DEBIAN, "tail", "-f", "/dev/null"]);
    sh(
      container,
      "0",
      `set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq --no-install-recommends nodejs sudo procps >/dev/null 2>&1
useradd -m -s /bin/sh deploy
mkdir -p /srv/gamesrv
useradd --system --create-home --home-dir ${home} --shell /bin/bash ${user}
chmod 0750 ${home}
install -d -m 0755 -o ${user} -g ${user} ${home}/serverfiles
install -m 0640 -o ${user} -g ${user} /t/config.json ${config}
install -d -m 0755 -o root -g root /etc/opscrew /etc/opscrew/game-agent ${agentDir} /usr/local/libexec /opt/t9116
install -m 0644 -o root -g root /t/agent.mjs ${agentDir}/agent.mjs
install -m 0644 -o root -g root /t/bounds.json ${agentDir}/bounds.json
# Stands in for the agent unit's read-only bind of ${agentDir} at ${runtime}.
ln -s ${agentDir} ${runtime}
install -m 0755 -o root -g root /t/data-helper ${helper}
install -m 0440 -o root -g root /t/sudoers ${linuxGsmSudoersPath(app)}
visudo -cf ${linuxGsmSudoersPath(app)} >/dev/null
install -m 0755 -o root -g root /t/systemctl /usr/bin/systemctl
install -m 0644 -o root -g root /t/agent-module.mjs /t/runner.mjs /opt/t9116/
install -d -m 0755 -o root -g root /srv/apps
install -d -m 0750 -o deploy -g deploy ${appFolder}
install -m 0600 -o deploy -g deploy /t/credentials ${appFolder}/game-agent.env`,
    );
    // From here on, only its loopback address.
    docker(["network", "disconnect", "bridge", container]);
    gameStarts();
    runner = new Runner([
      "-u",
      "deploy",
      "-e",
      `OPSCREW_GAME_APP=${app}`,
      "-e",
      `OPSCREW_GAME_USER=${user}`,
      "-e",
      `OPSCREW_GAME_BOUNDS_FILE=${runtime}/bounds.json`,
      "-e",
      `OPSCREW_GAME_BOUNDS_SHA256=${sha256(bounds)}`,
      "-e",
      `OPSCREW_GAME_CREDENTIALS_FILE=${appFolder}/game-agent.env`,
      "-e",
      `OPSCREW_GAME_AUDIT_LOG=${appFolder}/game-agent.audit.jsonl`,
      container,
      "node",
      "/opt/t9116/runner.mjs",
      "native",
      "/opt/t9116/agent-module.mjs",
    ]);
  }, 600_000);

  afterAll(async () => {
    await runner?.close();
  });

  it("writes RCON's four settings through the helper, changing no other byte", async () => {
    expect(await runner.next()).toMatchObject({
      type: "hello",
      controls: [
        { id: "players.list", version: 1 },
        { id: "players.kick", version: 2 },
      ],
      rcon: { protocol: "bercon", dialect: "arma-reforger", state: "restart-needed" },
    });
    const block =
      '"rcon": {\n        "address": "",\n        "port": 19999,\n        "password": "';
    const old = fakeSecret("generic-password", "rcon");
    const settings = `${block}${old}",\n        "permission": "monitor"`;
    expect(before.split(settings)).toHaveLength(2);
    expect(bytes()).toBe(
      before.replace(
        settings,
        settings
          .replace('"address": ""', '"address": "127.0.0.1"')
          .replace(old, RCON)
          .replace("monitor", "admin"),
      ),
    );
    const owner = sh(container, "0", `echo "$(id -u ${user}):$(id -g ${user}):640"`);
    expect(sh(container, "0", `stat -c '%u:%g:%a' ${config}`)).toBe(owner);
    expect(sh(container, "0", `ls -A ${home}/serverfiles`)).toBe("armarserver_config.json");
  }, 60_000);

  it("sends nothing until the game has started again with them", async () => {
    // Nothing listens on the port yet: anything sent would answer `unreachable`.
    expect(await runner.control("players.list", 1)).toMatchObject({
      ok: false,
      code: "restart-needed",
    });
  }, 60_000);

  /** The game's RCON server with the config's settings, as the user `uid`. */
  const gameRcon = (name: string, uid: string) => {
    const { rcon } = JSON.parse(bytes());
    return rconServer(
      name,
      { protocol: "bercon", address: rcon.address, port: rcon.port, password: rcon.password },
      ["--network", `container:${container}`, "--user", uid],
    );
  };

  it("sends no login to a port that nobody or another user of the server listens on", async () => {
    gameStarts();
    expect(await runner.control("players.list", 1)).toMatchObject({
      ok: false,
      receipt: "none",
      code: "rcon-not-listening",
    });
    const other = await gameRcon("other-user", sh(container, "0", "id -u deploy"));
    expect(await runner.control("players.list", 1)).toMatchObject({
      ok: false,
      receipt: "none",
      code: "rcon-port-taken",
    });
    expect(other.since()).toEqual({ logins: [], commands: [] });
    docker(["stop", "-t", "1", other.container]);
  }, 60_000);

  it("then runs the same controls over loopback, each command sent once", async () => {
    server = await gameRcon("loopback", sh(container, "0", `id -u ${user}`));
    const [first, ...entries] = await (async () => {
      const already = auditOf(container, `${appFolder}/game-agent.audit.jsonl`).length;
      await runControls(runner, server);
      const all = auditOf(container, `${appFolder}/game-agent.audit.jsonl`);
      return [all[0], ...all.slice(already)];
    })();
    expect(first).toMatchObject({ action: "rcon-config", outcome: "ok" });
    expectControlsAudited(entries as Reply[]);
  }, 60_000);

  it("shows RCON's password in no reply, audit line, log or process arguments", () => {
    const args = sh(container, "0", "ps -eo args");
    printed.push(() => args);
    expect(args).toContain("runner.mjs native");
    expectNoSecret(RCON, token, fakeSecret("generic-password", "rcon"));
  });
});
