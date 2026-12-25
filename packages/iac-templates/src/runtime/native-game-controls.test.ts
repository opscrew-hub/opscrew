import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import {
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { GAME_CONTROLS_SCRIPT } from "@opscrew/server-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { checkGameServerAgent, renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

/** Feature 091 natively (T9112): the controls, Arma Reforger's RCON, its password and its config. */

const dir = mkdtempSync(join(tmpdir(), "opscrew-native-controls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LOOPBACK = [127, 0, 0, 1].join(".");
const CONFIG = "armarserver_config.json";
const MARKER = ".opscrew-rcon";
const SEND_HELPER = "/usr/local/libexec/opscrew-linuxgsm-send-bot";
const DATA_HELPER = "/usr/local/libexec/opscrew-linuxgsm-data-bot";
const secret = (seed: string) => fakeSecret("generic-password", seed).replaceAll("-", "");
const PASSWORD = secret("native-rcon");
const ROTATED = secret("native-rcon-rotated");
const [OLD, GAME] = [secret("native-old"), secret("native-game")];
/** The shape of LinuxGSM's Arma Reforger default: 4-space indents and `"admins" : []`. */
const CONFIG_TEXT = `{
    "bindAddress": "",
    "bindPort": 2001,
    "rcon": {
        "address": "",
        "port": 19990,
        "password": "${OLD}",
        "permission": "admin",
        "blacklist": []
    },
    "game": {
        "name": "Arma Reforger server",
        "password": "${GAME}",
        "admins" : []
    }
}
`;
const ROSTER_TEXT = [
  "Players on server:",
  "3 ; 00000000-0000-4000-8000-000000000003 ; Ada",
  "7 ; 00000000-0000-4000-8000-000000000007 ; Bo",
].join("\n");
const ADA = { playerId: 3, playerName: "Ada" };
const CONTROLS = [
  { id: "gamesrv.restart-now", version: 1, handler: "restart" },
  {
    id: "gamesrv.ping",
    version: 2,
    handler: "test.ping",
    params: { note: { type: "string", pattern: "^[A-Za-z0-9]+$", maxLength: 64 } },
  },
  { id: "players.roster", version: 1, handler: "players.list" },
  { id: "players.boot", version: 3, handler: "players.kick" },
];
const ACTION_CONTROLS = CONTROLS.slice(0, 2);

/** A native Arma Reforger plan; `rcon` sets RCON's port, and none leaves RCON out. */
function planOf(
  o: { rcon?: number; controls?: object[] | undefined; typed?: boolean; query?: boolean } = {},
): DeployPlan {
  const { rcon, typed } = o;
  const controls =
    "controls" in o ? o.controls : rcon === undefined ? ACTION_CONTROLS : [...CONTROLS];
  return DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: [
          "status",
          "restart",
          "console-command",
          "console-stream",
          "world-backup",
          ...(typed ? ["config-edit"] : []),
        ],
        worldDir: "world",
        backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
        ...(typed
          ? {
              writableConfigs: [
                {
                  path: CONFIG,
                  format: "json",
                  fields: [
                    {
                      pointer: "/bindPort",
                      type: "integer",
                      min: 1,
                      max: 65535,
                      access: "read",
                    },
                  ],
                },
              ],
            }
          : {}),
        ...(o.query ? { query: { protocol: "a2s", port: 17777 } } : {}),
        ...(rcon === undefined
          ? {}
          : {
              rcon: {
                port: rcon,
                passwordVar: "RCON_PASSWORD",
                protocol: "bercon",
                dialect: "arma-reforger",
              },
            }),
        ...(controls === undefined ? {} : { controls }),
      },
    },
  });
}
function boundsOf(plan: DeployPlan): string {
  const content = renderGameAgentBounds(plan)?.content;
  if (content === undefined) throw new Error("the plan renders no bounds");
  return content;
}

type Frame = Record<string, unknown>;
type Execute = (
  file: string,
  args: string[],
  timeout: number,
  input?: string,
) => Promise<{ code: number; stdout: string }>;
type Module = {
  createAgent: (input: object) => () => void;
  runData: (env: object, bounds: object, mode: string, input: object) => unknown;
};
async function load(script: string, name: string): Promise<Module> {
  const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
  expect(main).toBeGreaterThan(0);
  const file = join(dir, name);
  writeFileSync(file, `${script.slice(0, main)}export { createAgent, runData };\n`);
  return import(pathToFileURL(file).href);
}
const legacyScript = readFileSync(
  new URL("./__fixtures__/native-game-agent-0.2.17.mjs", import.meta.url),
  "utf8",
);
let native: Module;
let older: Module;
beforeAll(async () => {
  native = await load(renderNativeGameAgentScript(planOf({ rcon: 19999 })), "controls.mjs");
  older = await load(legacyScript, "older.mjs");
});

/** The agent's environment for `bounds`. */
const envOf = (bounds: string) => ({
  OPSCREW_GAME_APP: "bot",
  OPSCREW_GAME_USER: "gamesrv-bot",
  OPSCREW_GAME_BOUNDS_FILE: "bounds",
  OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(bounds),
  OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
  OPSCREW_GAME_AUDIT_LOG: "audit",
});

/** A game user's home with Arma Reforger's config, and the helper's environment. */
function home(text = CONFIG_TEXT) {
  const root = mkdtempSync(join(dir, "home-"));
  const data = join(root, "serverfiles");
  mkdirSync(data);
  writeFileSync(join(data, CONFIG), text);
  return {
    root,
    data,
    env: {
      OPSCREW_GAME_DATA_ROOT: data,
      OPSCREW_GAME_BACKUPS_ROOT: join(root, "game-backups"),
    },
    text: () => readFileSync(join(data, CONFIG), "utf8"),
  };
}
/** The config as the sync leaves it: four fields changed, every other byte as it was. */
const synced = (port: number, password = PASSWORD) =>
  CONFIG_TEXT.replace('"address": ""', `"address": "${LOOPBACK}"`)
    .replace("19990", String(port))
    .replace(OLD, password);

/** The agent's monotonic clock in these tests, in microseconds. */
const MONOTONIC = 10_000_000_000;
/** The game's start, 1000 seconds before the agent's. */
const STARTED = String(MONOTONIC - 1_000_000_000);
/** A start after anything the test has done until then. */
const RESTARTED = String(MONOTONIC + 60_000_000);

/** The game user's id on the server, and another app's. */
const GAME_UID = 998;
const OTHER_UID = 997;
/** One UDP socket as `/proc/net/udp` shows it: its local address in the kernel's hex, and its user. */
const udpRow = (port: number, uid: number, address = "0100007F") =>
  ` 1234: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} ${"0".repeat(address.length)}:0000 07 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 28911 2 0000000000000000 0`;
const udpTable = (...rows: string[]) =>
  `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n${rows.map((row) => `${row}\n`).join("")}`;

/** An agent over a real config, whose data helper runs in process. */
function agent(
  o: {
    plan?: DeployPlan;
    password?: string | undefined;
    home?: ReturnType<typeof home>;
    /** The game's systemd state: its ActiveState, and when it became active. */
    game?: { state: string; start: string };
    /** The agent's own files, which outlast it. */
    kept?: Record<string, string | undefined>;
  } = {},
) {
  const plan = o.plan ?? planOf({ rcon: 19999 });
  const password = "password" in o ? o.password : PASSWORD;
  const files = o.home ?? home();
  const game = o.game ?? { state: "active", start: STARTED };
  const bounds = boundsOf(plan);
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  const credentialsFor = (rcon?: string) =>
    `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n${rcon === undefined ? "" : `OPSCREW_GAME_RCON_PASSWORD=${rcon}\n`}`;
  const inputs = { bounds, credentials: credentialsFor(password) };
  const kept = o.kept ?? {};
  const audit = vi.fn();
  const rconPort = plan.gameServer?.agent?.rcon?.port ?? 19999;
  /** The kernel's files, and the users: at first, the game's user holds RCON's port. */
  const kernel: Record<string, string | undefined> = {
    "/etc/passwd": `root:x:0:0:root:/root:/bin/bash\ngamesrv-bot2:x:${OTHER_UID}:997::/srv/gamesrv/bot2:/bin/bash\ngamesrv-bot:x:${GAME_UID}:998::/srv/gamesrv/bot:/bin/bash\n`,
    "/proc/net/udp": udpTable(udpRow(53, 101, "3500007F"), udpRow(rconPort, GAME_UID)),
    "/proc/net/udp6": udpTable(),
  };
  /** The data helper's standard input, by request. */
  const stdin: string[] = [];
  const execute = vi.fn<Execute>(async (file, args, _timeout, input) => {
    if (file === "/usr/bin/systemctl") {
      if (args.includes("--property=ActiveEnterTimestampMonotonic")) {
        return {
          code: 0,
          stdout: `ActiveState=${game.state}\nActiveEnterTimestampMonotonic=${game.start}\n`,
        };
      }
      if (args[0] === "is-active") {
        return { code: game.state === "active" ? 0 : 3, stdout: `${game.state}\n` };
      }
      return { code: 0, stdout: "8\n" };
    }
    if (args.includes(DATA_HELPER)) {
      stdin.push(input ?? "");
      try {
        const out = await native.runData(
          files.env,
          JSON.parse(bounds),
          "--data",
          JSON.parse(input ?? ""),
        );
        return { code: 0, stdout: `${JSON.stringify(out)}\n` };
      } catch {
        return { code: 1, stdout: "" };
      }
    }
    if (args.includes("is-active")) return { code: 0, stdout: `${game.state}\n` };
    return { code: 0, stdout: "" };
  });
  const sockets: Socket[] = [];
  class Socket extends EventEmitter {
    bufferedAmount = 0;
    frames: Frame[] = [];
    terminate = vi.fn();
    constructor() {
      super();
      sockets.push(this);
    }
    send(raw: string) {
      this.frames.push(JSON.parse(raw));
    }
    async ask(request: Frame): Promise<Frame> {
      const [handle] = this.listeners("message");
      await handle?.(Buffer.from(JSON.stringify(request)), false);
      const reply = this.frames.findLast((frame) => frame.requestId === request.requestId);
      if (!reply) throw new Error("No reply.");
      return reply;
    }
  }
  const tick = native.createAgent({
    env: envOf(bounds),
    read: (key: string) => {
      const text = { ...inputs, ...kept }[key];
      if (text === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return text;
    },
    keep: (key: string, text?: string) => {
      kept[key] = text;
    },
    audit,
    execute,
    WebSocket: Socket,
    monotonic: () => MONOTONIC,
    readKernel: (file: string) => {
      const text = kernel[file];
      if (text === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return text;
    },
  });
  /** Ticks until the first sync is over and the agent has connected, then opens the connection. */
  async function open(): Promise<Socket> {
    await vi.waitFor(() => {
      tick();
      expect(sockets).toHaveLength(1);
    });
    const [socket] = sockets;
    if (!socket) throw new Error("No connection.");
    socket.emit("open");
    return socket;
  }
  const entries = (): Frame[] => audit.mock.calls.map(([, entry]) => entry);
  const setPassword = (next?: string) => {
    inputs.credentials = credentialsFor(next);
  };
  return { ...files, tick, open, execute, audit, entries, stdin, game, kernel, setPassword, token };
}

let ids = 0;
const control = (controlId: string, controlVersion: number, args: Frame = {}) => ({
  requestId: `control-${++ids}`,
  action: "control",
  controlId,
  controlVersion,
  args,
});
const ROSTER = () => control("players.roster", 1);
const KICK = () => control("players.boot", 3, ADA);
const rconOf = (frame: Frame | undefined) => frame?.rcon as Frame | undefined;

let games: UdpSocket[] = [];
afterEach(async () => {
  await Promise.all(
    games.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))),
  );
  games = [];
});
/** A BERCon datagram (research.md R4), framed apart from the adapter's own code. */
const berconDatagram = (...parts: (number | string)[]): Buffer => {
  const payload = Buffer.concat(
    parts.map((part) => (typeof part === "number" ? Buffer.of(part) : Buffer.from(part))),
  );
  const bytes = Buffer.alloc(7 + payload.length);
  bytes.write("BE", 0, "latin1");
  bytes[6] = 0xff;
  payload.copy(bytes, 7);
  bytes.writeUInt32LE(crc32(bytes.subarray(6)), 2);
  return bytes;
};
/** The game's RCON on the loopback address, which records what it gets, never the password. */
async function berconGame(
  password: string | (() => string),
  answer: (command: string) => string | Promise<string> = (command) =>
    command === "#players" ? ROSTER_TEXT : "",
) {
  const socket = createSocket("udp4");
  games.push(socket);
  const received: string[] = [];
  socket.on("message", async (message, from) => {
    const reply = (bytes: Buffer) => socket.send(bytes, from.port, from.address);
    if (message[7] === 0x00) {
      const current = typeof password === "string" ? password : password();
      const accepted = message.toString("utf8", 8) === current;
      received.push(accepted ? "login" : "refused login");
      reply(berconDatagram(0x00, accepted ? 0x01 : 0x00));
      return;
    }
    const command = message.toString("utf8", 9);
    received.push(command);
    if (command !== "@logout") reply(berconDatagram(0x01, message[8] ?? 0, await answer(command)));
  });
  await new Promise<void>((resolve) => socket.bind(0, LOOPBACK, resolve));
  return { port: socket.address().port, received };
}
/** An agent whose RCON is ready: the config already has the settings and the game has read them. */
async function readyAgent(port: number) {
  const a = agent({ plan: planOf({ rcon: port }), home: home(synced(port)) });
  writeFileSync(join(a.root, MARKER), "");
  a.game.start = RESTARTED;
  const socket = await a.open();
  return { ...a, socket };
}

describe("the native agent's controls mode (feature 091, T9112)", () => {
  it("renders only with the new fields; without them, the script of every other plan", () => {
    const { controls: _controls, ...agentOnly } = planOf().gameServer?.agent ?? {};
    const plan = planOf();
    const without = DeployPlanSchema.parse({
      ...plan,
      gameServer: { ...plan.gameServer, agent: agentOnly },
    });
    expect(renderNativeGameAgentScript(without)).toBe(renderNativeGameAgentScript());
    expect(renderNativeGameAgentScript()).not.toMatch(/OpsCrewGameControls|rcon/i);
    for (const plan of [
      planOf(),
      planOf({ rcon: 19999 }),
      planOf({ rcon: 19999, controls: undefined }),
    ]) {
      expect(renderNativeGameAgentScript(plan)).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
    }
  });

  it("adds no sudo call, fits the host step's 512 KiB and runs on Node 18.15", () => {
    const sudo = (text: string) => text.match(/execute\(SUDO, \[[^\]]*\]/g);
    for (const [name, typed, query] of [
      ["check-controls.mjs", false, false],
      ["check-all.mjs", true, true],
    ] as const) {
      const script = renderNativeGameAgentScript(planOf({ rcon: 19999, typed, query }));
      const without = renderNativeGameAgentScript(planOf({ typed, query, controls: undefined }));
      expect(sudo(script)).toEqual(sudo(without));
      expect(Buffer.byteLength(script)).toBeLessThan(524288);
      // The one address RCON is reached at.
      expect(script).toContain(`const RCON_ADDRESS = "${LOOPBACK}";`);
      expect(script.match(/createRconAdapter\(\{ [^}]*\}/g)).toEqual([
        "createRconAdapter({ protocol: bounds.rcon.protocol, host: RCON_ADDRESS, port: bounds.rcon.port }",
      ]);
      const file = join(dir, name);
      writeFileSync(file, script);
      const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      expect(checked.status, checked.stderr).toBe(0);
      expect(script).not.toMatch(
        /\.(toSorted|toReversed|toSpliced|with|groupBy|withResolvers|fromAsync|union|intersection|isWellFormed)\(|\bawait using\b|Symbol\.(dispose|asyncDispose)|import\.meta\.(dirname|filename)/,
      );
    }
  });

  it("loads only version 3 bounds, and only RCON the dialect has", async () => {
    const start = (module: Module, bounds: object) => {
      const text = JSON.stringify(bounds);
      return () => module.createAgent({ env: envOf(text), read: () => text });
    };
    const v3 = JSON.parse(boundsOf(planOf({ rcon: 19999 })));
    expect(v3.schemaVersion).toBe(3);
    expect(start(native, v3)).not.toThrow();
    for (const schemaVersion of [1, 2]) {
      expect(start(native, { ...v3, schemaVersion })).toThrow(
        "The game agent's approved bounds and its script come from different plans. Apply the newest plan",
      );
    }
    const typed = await load(
      renderNativeGameAgentScript(planOf({ typed: true, controls: undefined })),
      "typed-only.mjs",
    );
    expect(start(typed, v3)).toThrow("come from different plans");
    const legacy = await load(renderNativeGameAgentScript(), "legacy-only.mjs");
    expect(start(legacy, v3)).toThrow("Invalid approved actions.");
    for (const rcon of [
      { ...v3.rcon, protocol: "source" },
      { ...v3.rcon, dialect: "toString" },
      { ...v3.rcon, configFile: "../other_config.json" },
      { ...v3.rcon, port: 0 },
      { ...v3.rcon, permission: "owner" },
    ]) {
      expect(start(native, { ...v3, rcon }), JSON.stringify(rcon)).toThrow(
        "Invalid game data or action bounds.",
      );
    }
  });

  it("the 0.2.17 agent loads no version 3 bounds, and refuses a control sent to it", async () => {
    const v3 = boundsOf(planOf({ rcon: 19999 }));
    expect(() => older.createAgent({ env: envOf(v3), read: () => v3 })).toThrow(
      "Invalid approved actions.",
    );
    const f = home();
    expect(() =>
      older.runData(f.env, JSON.parse(v3), "--data", {
        action: "rcon-config",
        password: PASSWORD,
        startedAt: 0,
      }),
    ).toThrow();
    expect(f.text()).toBe(CONFIG_TEXT);
    const bounds = boundsOf(planOf({ controls: undefined }));
    const execute = vi.fn();
    const frames: Frame[] = [];
    const sockets: EventEmitter[] = [];
    class Socket extends EventEmitter {
      bufferedAmount = 0;
      constructor() {
        super();
        sockets.push(this);
      }
      send(raw: string) {
        frames.push(JSON.parse(raw));
      }
    }
    const credentials = `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=opscrew_game_agent_${randomBytes(32).toString("base64url")}\n`;
    older.createAgent({
      env: envOf(bounds),
      read: (key: string) => (key === "bounds" ? bounds : credentials),
      audit: vi.fn(),
      execute,
      WebSocket: Socket,
    })();
    const [handle] = sockets[0]?.listeners("message") ?? [];
    await handle?.(Buffer.from(JSON.stringify(control("gamesrv.restart-now", 1))), false);
    expect(frames.at(-1)).toMatchObject({ ok: false });
    expect(execute).not.toHaveBeenCalled();
  });

  it("needs world-backup or config-edit for RCON, whose settings their helper writes", () => {
    const plan = planOf({ rcon: 19999 });
    expect(() => checkGameServerAgent(plan)).not.toThrow();
    const only = (agentPart: object) =>
      DeployPlanSchema.parse({
        ...plan,
        gameServer: {
          ...plan.gameServer,
          agent: { ...plan.gameServer?.agent, allowedActions: ["status", "restart"], ...agentPart },
        },
      });
    expect(() => checkGameServerAgent(only({}))).toThrow(
      /gameServer\.agent\.rcon needs world-backup or config-edit in gameServer\.agent\.allowedActions/,
    );
    // Controls without RCON need neither.
    expect(() =>
      checkGameServerAgent(only({ rcon: undefined, controls: ACTION_CONTROLS })),
    ).not.toThrow();
  });
});

describe("RCON's settings in the game's config (spec FR-9113, FR-9114)", () => {
  it("syncs before the hello, the password on standard input alone, and says restart-needed until the game has started again", async () => {
    const a = agent();
    const socket = await a.open();
    expect(a.text()).toBe(synced(19999));
    expect(socket.frames[0]).toMatchObject({
      type: "hello",
      controls: CONTROLS.map(({ id, version }) => ({ id, version })),
      rcon: { protocol: "bercon", dialect: "arma-reforger", state: "restart-needed" },
    });
    expect(a.stdin.map((text) => JSON.parse(text))).toEqual([
      { action: "rcon-config", password: PASSWORD, startedAt: expect.any(Number) },
    ]);
    // In no argument, no audit entry and no frame; the real execute gives a fixed environment.
    expect(JSON.stringify(a.execute.mock.calls.map((call) => call.slice(0, 3)))).not.toContain(
      PASSWORD,
    );
    expect(a.entries()).toEqual([{ action: "rcon-config", outcome: "ok" }]);
    // No temporary file and no copy of the config stays.
    expect(readdirSync(a.data)).toEqual([CONFIG]);
    expect(readdirSync(a.root).sort()).toEqual([MARKER, "serverfiles"]);
    expect(readFileSync(join(a.root, MARKER), "utf8")).toBe("");

    const refused = await socket.ask(ROSTER());
    expect(refused).toMatchObject({ ok: false, code: "restart-needed" });
    const status = await socket.ask({ requestId: "status-1", action: "status" });
    expect(status).toMatchObject({
      ok: true,
      status: "running",
      rcon: { state: "restart-needed" },
    });

    // Another agent, started before the game was, still knows; the game's next start settles it.
    const again = agent({ home: a });
    expect(rconOf((await again.open()).frames[0])).toMatchObject({ state: "restart-needed" });
    expect(again.text()).toBe(synced(19999));
    a.game.start = RESTARTED;
    const after = await socket.ask({ requestId: "status-2", action: "status" });
    expect(rconOf(after)).toMatchObject({ state: "ready" });
    const later = agent({ home: a, game: { state: "active", start: RESTARTED } });
    expect(rconOf((await later.open()).frames[0])).toMatchObject({ state: "ready" });
    expect(JSON.stringify([socket.frames, a.entries()])).not.toContain(PASSWORD);
  });

  it("needs no restart for a game that isn't running, and answers its controls with game-stopped", async () => {
    const a = agent({ game: { state: "inactive", start: STARTED } });
    const socket = await a.open();
    expect(a.text()).toBe(synced(19999));
    expect(rconOf(socket.frames[0])).toMatchObject({ state: "ready" });
    expect(await socket.ask(ROSTER())).toMatchObject({ ok: false, code: "game-stopped" });
  });

  it("syncs again when the deploy delivers another password", async () => {
    const { port, received } = await berconGame(ROTATED);
    const a = await readyAgent(port);
    expect(rconOf(a.socket.frames[0])).toMatchObject({ state: "ready" });
    a.setPassword(ROTATED);
    a.tick();
    await vi.waitFor(() => expect(a.text()).toBe(synced(port, ROTATED)));
    await vi.waitFor(async () =>
      expect(await a.socket.ask(ROSTER())).toMatchObject({ code: "restart-needed" }),
    );
    expect(received).toEqual([]);
    a.game.start = String(Number(RESTARTED) + 1);
    expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: true, receipt: "answered" });
    expect(received.slice(0, 2)).toEqual(["login", "#players"]);
  });

  it("without a password, or with a config it can't change safely, RCON is off and nothing is sent", async () => {
    const none = agent({ password: undefined });
    const socket = await none.open();
    expect(rconOf(socket.frames[0])).toMatchObject({ state: "off" });
    expect(await socket.ask(ROSTER())).toMatchObject({ ok: false, code: "rcon-off" });
    expect(none.text()).toBe(CONFIG_TEXT);
    expect(none.stdin).toEqual([]);

    const broken = agent({ home: home('{"game": {}}') });
    const other = await broken.open();
    expect(rconOf(other.frames[0])).toMatchObject({ state: "off" });
    expect(broken.text()).toBe('{"game": {}}');
    broken.tick();
    // Tried again only after a minute, and audited once.
    expect(broken.stdin).toHaveLength(1);
    expect(broken.entries()).toEqual([{ action: "rcon-config", outcome: "failed" }]);
  });

  it("with rcon gone from the bounds, empties the password OpsCrew wrote, and only that one", async () => {
    const kept = agent({ plan: planOf(), password: undefined });
    expect((await kept.open()).frames[0]).toMatchObject({ rcon: { state: "off" } });
    expect(kept.text()).toBe(CONFIG_TEXT);

    const f = home();
    await agent({ home: f }).open();
    expect(existsSync(join(f.root, MARKER))).toBe(true);
    const removed = agent({ plan: planOf(), password: undefined, home: f });
    await removed.open();
    expect(f.text()).toBe(synced(19999, ""));
    expect(existsSync(join(f.root, MARKER))).toBe(false);
    expect(removed.stdin.map((text) => JSON.parse(text))).toEqual([
      { action: "rcon-config", startedAt: expect.any(Number) },
    ]);
  });

  it("the helper takes only the password and the start, answers changed alone, and keeps the file's mode", () => {
    const bounds = JSON.parse(boundsOf(planOf({ rcon: 19998, controls: CONTROLS.slice(0, 3) })));
    const f = home();
    chmodSync(join(f.data, CONFIG), 0o640);
    const request = { action: "rcon-config", password: PASSWORD, startedAt: 0 };
    const run = (input: object, b: object = bounds) => native.runData(f.env, b, "--data", input);
    for (const [name, input] of Object.entries({
      path: { ...request, path: "server.cfg" },
      address: { ...request, address: "0.0.0.0" },
      "a short password": { ...request, password: PASSWORD.slice(0, 23) },
      "a password with a quote": { ...request, password: `${PASSWORD}"` },
      "no password": { action: "rcon-config", startedAt: 0 },
      "no start": { action: "rcon-config", password: PASSWORD },
    })) {
      expect(() => run(input), name).toThrow("Invalid game data or action bounds.");
    }
    expect(() => run(request, { ...bounds, rcon: { ...bounds.rcon, dialect: "other" } })).toThrow();
    expect(f.text()).toBe(CONFIG_TEXT);
    expect(run(request)).toEqual({ changed: true });
    // Only reads are granted, so the game's own permission is the narrower one.
    expect(f.text()).toBe(
      synced(19998).replace('"permission": "admin"', '"permission": "monitor"'),
    );
    expect(run(request)).toEqual({ changed: false });
    if (process.platform !== "win32") {
      expect(statSync(join(f.data, CONFIG)).mode & 0o777).toBe(0o640);
    }
  });
});

describe("native controls (spec FR-9143 to FR-9146, FR-9162)", () => {
  it("runs an action's control as the action runs, and test.ping's echo, each audited", async () => {
    const a = await readyAgent(19999);
    const before = a.execute.mock.calls.length;
    const restart = await a.socket.ask(control("gamesrv.restart-now", 1));
    expect(restart).toMatchObject({
      ok: true,
      status: 204,
      controlId: "gamesrv.restart-now",
      controlVersion: 1,
    });
    expect(a.execute.mock.calls.slice(before).map((call) => call.slice(0, 2))).toContainEqual([
      "/usr/bin/sudo",
      ["-n", "/usr/bin/systemctl", "restart", "opscrew-gamesrv-bot.service"],
    ]);
    expect(a.entries().slice(-2)).toMatchObject([
      { action: "restart", outcome: "ok" },
      { action: "control", controlId: "gamesrv.restart-now", handler: "restart", outcome: "ok" },
    ]);
    const ping = await a.socket.ask(control("gamesrv.ping", 2, { note: "hello" }));
    expect(ping).toMatchObject({ ok: true, args: { note: "hello" } });
    // Whatever a control answers passes the redactor.
    const echoed = await a.socket.ask(control("gamesrv.ping", 2, { note: PASSWORD }));
    expect(echoed).toMatchObject({ ok: true, args: { note: "[REDACTED]" } });
    for (const [request, code] of [
      [control("players.unknown", 1), "not-granted"],
      [control("gamesrv.ping", 1, { note: "a" }), "stale-version"],
      [control("gamesrv.ping", 2, {}), "invalid-args"],
    ] as const) {
      expect(await a.socket.ask(request)).toMatchObject({ ok: false, code });
      expect(a.entries().at(-1)).toMatchObject({ action: "control", outcome: "refused", code });
    }
    expect(JSON.stringify(a.entries())).not.toContain(PASSWORD);
  });

  it("reads the roster and kicks over RCON on loopback, one command each, and never through the console", async () => {
    const { port, received } = await berconGame(PASSWORD);
    const a = await readyAgent(port);
    const roster = await a.socket.ask(ROSTER());
    expect(roster).toMatchObject({
      ok: true,
      receipt: "answered",
      players: [
        { playerId: 3, name: "Ada" },
        { playerId: 7, name: "Bo" },
      ],
    });
    await vi.waitFor(() => expect(received).toEqual(["login", "#players", "@logout"]));
    received.length = 0;
    const kick = await a.socket.ask(KICK());
    expect(kick).toMatchObject({ ok: true, receipt: "acknowledged" });
    await vi.waitFor(() => expect(received).toEqual(["login", "#players", "#kick 3", "@logout"]));
    expect(a.execute.mock.calls.some(([, args]) => args.includes(SEND_HELPER))).toBe(false);

    // And the other way round: console-command goes to the game's tmux, never to RCON.
    received.length = 0;
    const command = { requestId: "command-1", action: "console-command", command: "#players" };
    expect(await a.socket.ask(command)).toMatchObject({ ok: true, delivery: "console" });
    const sent = a.execute.mock.calls.filter(([, args]) => args.includes(SEND_HELPER));
    expect(sent.map((call) => call[3])).toEqual(["#players\n"]);
    expect(received).toEqual([]);
    expect(JSON.stringify([a.entries(), a.socket.frames])).not.toContain(PASSWORD);
    expect(JSON.stringify(a.entries())).not.toContain("Ada");
  });

  it("holds the agent during a kick, and not during a read", async () => {
    let release: () => void = () => {};
    let held = "#kick 3";
    const { port, received } = await berconGame(PASSWORD, async (command) => {
      if (command === held) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return command === "#players" ? ROSTER_TEXT : "";
    });
    const a = await readyAgent(port);
    const restart = (requestId: string) => a.socket.ask({ requestId, action: "restart" });
    const kick = a.socket.ask(KICK());
    await vi.waitFor(() => expect(received).toContain("#kick 3"));
    expect(await restart("restart-1")).toMatchObject({
      ok: false,
      error: "Another game action is in progress.",
    });
    expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: false, code: "busy" });
    release();
    expect(await kick).toMatchObject({ ok: true });

    held = "#players";
    received.length = 0;
    const read = a.socket.ask(ROSTER());
    await vi.waitFor(() => expect(received).toContain("#players"));
    expect(await restart("restart-2")).toMatchObject({ ok: true });
    release();
    expect(await read).toMatchObject({ ok: true });
  });

  it("after a refused login, logs in again only once the game has started again", async () => {
    const { port, received } = await berconGame(ROTATED);
    const a = await readyAgent(port);
    expect(await a.socket.ask(ROSTER())).toMatchObject({
      ok: false,
      receipt: "none",
      code: "login-refused",
    });
    expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: false, code: "rcon-refused" });
    expect(await a.socket.ask(KICK())).toMatchObject({ ok: false, code: "rcon-refused" });
    const status = await a.socket.ask({ requestId: "status-3", action: "status" });
    expect(rconOf(status)).toMatchObject({ state: "refused" });
    expect(received).toEqual(["refused login"]);
    // The agent's next look writes RCON's settings again; a control waits while it does.
    a.tick();
    await vi.waitFor(() => expect(a.stdin).toHaveLength(2));
    a.game.start = String(Number(RESTARTED) + 1);
    await vi.waitFor(async () =>
      expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: false, code: "login-refused" }),
    );
    expect(received).toEqual(["refused login", "refused login"]);
  });

  it("remembers a refused password when the agent itself restarts, without keeping it", async () => {
    let current = ROTATED;
    const { port, received } = await berconGame(() => current);
    const kept: Record<string, string | undefined> = {};
    const files = home(synced(port));
    writeFileSync(join(files.root, MARKER), "");
    const start = async (password: string, at: string) => {
      const game = { state: "active", start: at };
      const a = agent({ plan: planOf({ rcon: port }), home: files, password, game, kept });
      return { a, socket: await a.open() };
    };
    const first = await start(PASSWORD, RESTARTED);
    expect(await first.socket.ask(ROSTER())).toMatchObject({ code: "login-refused" });
    expect(Object.keys(kept)).toEqual(["game-agent.rcon-refused"]);
    const [text = ""] = Object.values(kept);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(sha256Hex(PASSWORD));

    const again = await start(PASSWORD, RESTARTED);
    expect(rconOf(again.socket.frames[0])).toMatchObject({ state: "refused" });
    expect(await again.socket.ask(ROSTER())).toMatchObject({ code: "rcon-refused" });
    expect(received).toEqual(["refused login"]);

    // The game's next start ends it, and so does another password.
    const later = String(Number(RESTARTED) + 1);
    const restarted = await start(PASSWORD, later);
    expect(await restarted.socket.ask(ROSTER())).toMatchObject({ code: "login-refused" });
    current = PASSWORD;
    const rotated = await start(ROTATED, later);
    expect(Object.values(kept)).toEqual([undefined]);
    expect(rconOf(rotated.socket.frames[0])?.state).not.toBe("refused");
  });

  it("after a refused login, writes the settings again, so that a restart is enough", async () => {
    // What the game read when it started: another password than the agent's.
    let current = ROTATED;
    const { port, received } = await berconGame(() => current);
    const a = await readyAgent(port);
    writeFileSync(join(a.data, CONFIG), synced(port, ROTATED));
    expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: false, code: "login-refused" });
    a.tick();
    await vi.waitFor(() => expect(a.text()).toBe(synced(port)));
    // Written, and still refused, not off: the running game hasn't read it.
    await vi.waitFor(async () =>
      expect(await a.socket.ask(ROSTER())).toMatchObject({
        ok: false,
        code: "rcon-refused",
        error: expect.stringContaining("restart the game"),
      }),
    );
    expect(received).toEqual(["refused login"]);
    a.game.start = String(Number(RESTARTED) + 1);
    current = PASSWORD;
    expect(await a.socket.ask(ROSTER())).toMatchObject({ ok: true, receipt: "answered" });
  });

  it("logs in only to a port the game's own user holds, checked before each login", async () => {
    const { port, received } = await berconGame(PASSWORD);
    const a = await readyAgent(port);
    const ALL = "0".repeat(8);
    const ALL6 = "0".repeat(32);
    const MAPPED = `${"0".repeat(16)}FFFF00000100007F`;
    const taken = "rcon-port-taken";
    const cases: [string, Record<string, string | undefined>, string][] = [
      ["nothing listens", { "/proc/net/udp": udpTable() }, "rcon-not-listening"],
      [
        "the game listens elsewhere only",
        {
          "/proc/net/udp": udpTable(udpRow(port, GAME_UID, "0A00000A"), udpRow(port + 1, GAME_UID)),
        },
        "rcon-not-listening",
      ],
      ["another user", { "/proc/net/udp": udpTable(udpRow(port, OTHER_UID)) }, taken],
      ["root", { "/proc/net/udp": udpTable(udpRow(port, 0)) }, taken],
      [
        "another user on every address",
        { "/proc/net/udp": udpTable(udpRow(port, OTHER_UID, ALL)) },
        taken,
      ],
      [
        "another user beside the game",
        { "/proc/net/udp": udpTable(udpRow(port, GAME_UID, ALL), udpRow(port, OTHER_UID)) },
        taken,
      ],
      [
        "another user over IPv6",
        { "/proc/net/udp6": udpTable(udpRow(port, OTHER_UID, ALL6)) },
        taken,
      ],
      ["the same, mapped", { "/proc/net/udp6": udpTable(udpRow(port, OTHER_UID, MAPPED)) }, taken],
      ["no such table", { "/proc/net/udp": undefined }, "rcon-port-unknown"],
      ["no such user", { "/etc/passwd": "root:x:0:0:root:/root:/bin/bash\n" }, "rcon-port-unknown"],
    ];
    const before = { ...a.kernel };
    for (const [name, change, code] of cases) {
      Object.assign(a.kernel, before, change);
      for (const request of [ROSTER(), KICK()]) {
        const reply = await a.socket.ask(request);
        expect(reply, name).toMatchObject({ ok: false, receipt: "none", code });
        expect(reply.error, name).toMatch(/nothing was sent|didn't send the password/);
      }
    }
    expect(received).toEqual([]);

    for (const [name, change] of [
      ["on the loopback address", {}],
      ["on every address", { "/proc/net/udp": udpTable(udpRow(port, GAME_UID, ALL)) }],
      [
        "over IPv6",
        { "/proc/net/udp": udpTable(), "/proc/net/udp6": udpTable(udpRow(port, GAME_UID, ALL6)) },
      ],
      ["on a server without IPv6", { "/proc/net/udp6": undefined }],
    ] as const) {
      Object.assign(a.kernel, before, change);
      expect(await a.socket.ask(ROSTER()), name).toMatchObject({ ok: true, receipt: "answered" });
    }
    expect(received.filter((line) => line === "login")).toHaveLength(4);
  });

  it("runs no control its audit log can't record, and keeps a receipt when the log fills up later", async () => {
    let full = true;
    const { port, received } = await berconGame(PASSWORD, (command) => {
      if (command === "#kick 3") full = true;
      return command === "#players" ? ROSTER_TEXT : "";
    });
    const a = await readyAgent(port);
    a.audit.mockImplementation(() => {
      if (full) throw new Error("ENOSPC: no space left on device");
    });
    const before = a.execute.mock.calls.length;
    for (const request of [KICK(), control("gamesrv.restart-now", 1)]) {
      expect(await a.socket.ask(request)).toMatchObject({ ok: false, code: "audit-unavailable" });
    }
    expect(received).toEqual([]);
    expect(a.execute.mock.calls.slice(before).some(([, args]) => args.includes("restart"))).toBe(
      false,
    );

    full = false;
    expect(await a.socket.ask(KICK())).toMatchObject({ ok: true, receipt: "acknowledged" });
    expect(received.filter((line) => line.startsWith("#kick"))).toEqual(["#kick 3"]);
  });

  it("answers an action as it ended when the log fills up while it runs", async () => {
    const plan = planOf({
      rcon: 19999,
      controls: [
        { id: "gamesrv.restart-now", version: 1, handler: "restart" },
        { id: "gamesrv.back-up", version: 1, handler: "world-backup" },
      ],
    });
    const a = agent({ plan });
    mkdirSync(join(a.data, "world"));
    writeFileSync(join(a.data, "world", "save"), "the world");
    mkdirSync(join(a.root, "game-backups"), { recursive: true });
    const socket = await a.open();
    /** How many more entries the log takes. */
    let room = 0;
    a.audit.mockImplementation(() => {
      if (room-- <= 0) throw new Error("ENOSPC: no space left on device");
    });
    // The control's requested entry and the action's own; then the action fills the disk.
    room = 2;
    const restarted = await socket.ask(control("gamesrv.restart-now", 1));
    expect(restarted).toMatchObject({ ok: true, controlId: "gamesrv.restart-now", status: 204 });
    room = 2;
    const backedUp = await socket.ask(control("gamesrv.back-up", 1));
    expect(backedUp).toMatchObject({ ok: true, backupId: expect.stringMatching(/^world-/) });
    // The same action without a control has one entry before it.
    room = 1;
    expect(await socket.ask({ requestId: "plain-1", action: "restart" })).toMatchObject({
      ok: true,
      status: 204,
    });
  });

  it("redacts RCON's password from the game's console", async () => {
    const a = await readyAgent(19999);
    const run = a.execute.getMockImplementation();
    a.execute.mockImplementation(async (file, args, timeout, input) =>
      args.some((arg) => arg.includes("linuxgsm-tail"))
        ? { code: 0, stdout: `RCON listens, ${PASSWORD} read\n` }
        : ((await run?.(file, args, timeout, input)) ?? { code: 1, stdout: "" }),
    );
    const stream = await a.socket.ask({ requestId: "tail-1", action: "console-stream" });
    expect(stream).toMatchObject({ ok: true, lines: ["RCON listens, [REDACTED] read"] });
  });

  it("runs actions' controls without RCON, and lists only those in the hello", async () => {
    const a = agent({ plan: planOf(), password: undefined });
    const socket = await a.open();
    expect(socket.frames[0]).toMatchObject({
      controls: [
        { id: "gamesrv.restart-now", version: 1 },
        { id: "gamesrv.ping", version: 2 },
      ],
      rcon: { state: "off" },
    });
    expect(await socket.ask(control("gamesrv.restart-now", 1))).toMatchObject({ ok: true });
  });
});
