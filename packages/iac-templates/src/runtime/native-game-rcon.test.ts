import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { createServer, type Server, type Socket as TcpSocket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  GAME_RCON_DIALECTS,
  type GameRconDialect,
  type GameRconDialectId,
  LINUXGSM_RCON_GAMES,
  type LinuxGsmRconGame,
  type LinuxGsmRconWrite,
  linuxGsmRconToken,
} from "@opscrew/plan-schema";
import { GAME_CONTROLS_SCRIPT, GAME_RCON_DIALECT_SCRIPTS } from "@opscrew/server-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { checkGameServerAgent, gameAgentApprovalNote, renderGameAgentBounds } from "./game-agent";
import { RUST_CLOSED, TELNET_SILENT } from "./game-agent-script";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

/** RCON of bare-metal LinuxGSM games (#600): the settings' files, their states and the console. */

const dir = mkdtempSync(join(tmpdir(), "opscrew-native-rcon-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LOOPBACK = [127, 0, 0, 1].join(".");
const MARKER = ".opscrew-rcon";
const DATA_HELPER = "/usr/local/libexec/opscrew-linuxgsm-data-bot";
const secret = (seed: string) => fakeSecret("generic-password", seed).replaceAll("-", "");
const PASSWORD = secret("linuxgsm-rcon");
const ROTATED = secret("linuxgsm-rcon-rotated");
const linux = it.skipIf(process.platform === "win32");

const gameOf = (script: string) => LINUXGSM_RCON_GAMES[script] as LinuxGsmRconGame;
const ACTIONS = ["status", "restart", "console-command", "world-backup"];

/** A native plan of `script`; `rcon` sets RCON's port, and none leaves RCON out. */
function planOf(
  script: string,
  o: { rcon?: number; actions?: string[]; controls?: object[]; startScript?: object } = {},
): DeployPlan {
  const { protocol } = gameOf(script);
  return DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: script,
        ...(o.startScript === undefined ? {} : { startScript: o.startScript }),
      },
      agent: {
        enabled: true,
        console: o.rcon === undefined ? "linuxgsm" : "rcon",
        allowedActions: o.actions ?? ACTIONS,
        worldDir: "world",
        backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
        ...(o.rcon === undefined
          ? {}
          : {
              rcon: {
                port: o.rcon,
                passwordVar: "RCON_PASSWORD",
                ...(protocol === "source" ? {} : { protocol }),
              },
            }),
        ...(o.controls === undefined ? {} : { controls: o.controls }),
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
type Module = {
  createAgent: (input: object) => () => void;
  runData: (env: object, bounds: object, mode: string, input: object) => Frame;
};
async function load(plan: DeployPlan, name: string): Promise<Module> {
  const script = renderNativeGameAgentScript(plan);
  const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
  const file = join(dir, name);
  writeFileSync(file, `${script.slice(0, main)}export { createAgent, runData };\n`);
  return import(pathToFileURL(file).href);
}
let native: Module;
let withoutRcon: Module;
let withToken: Module;
beforeAll(async () => {
  native = await load(planOf("cssserver", { rcon: 27015 }), "rcon.mjs");
  withToken = await load(planOf("sfserver", { rcon: 7777 }), "token.mjs");
  withoutRcon = await load(planOf("cssserver", { controls: [] }), "without.mjs");
});

/** A file as the game or LinuxGSM ships it, with RCON's settings and others around them. */
function shipped(write: LinuxGsmRconWrite): string {
  const names = [write.enabled?.pointer, write.port, write.password, write.address]
    .filter((pointer) => pointer !== undefined)
    .map((pointer) =>
      pointer
        .slice(1)
        .split("/")
        .map((part) => part.replaceAll("~1", "/")),
    );
  const value = (name: string) => (/port/i.test(name) ? "1234" : /enab/i.test(name) ? "0" : "");
  switch (write.format) {
    case "cvars":
      return `// my server\nhostname "mine"\n${names[0]?.[0]} ""\n`;
    case "xml":
      return `<?xml version="1.0"?>\n<ServerSettings>\n\t<property name="ServerName" value="mine"/>\n${["TelnetEnabled", "TelnetPort", "TelnetPassword"].map((name) => `\t<property name="${name}" value="${name === "TelnetPort" ? "8081" : name === "TelnetEnabled" ? "false" : ""}"/>\n`).join("")}</ServerSettings>\n`;
    case "json":
      return `{\n  "serverName" : "mine"${names.map(([name = ""]) => `,\n  "${name}" : ${/port/i.test(name) ? 1234 : name.startsWith("run") ? false : '""'}`).join("")}\n}\n`;
    case "packed":
      return `[${names[0]?.[0]}]\n${names[0]?.[1]}=(ServerName="mine, (a)",${names.map(([, , name = ""]) => `${name}=${name === "AdminPassword" ? '""' : name === "RCONEnabled" ? "False" : "1234"}`).join(",")},PublicPort=8211)\n`;
    case "ini":
      return `; mine\n${(names[0]?.length ?? 1) > 1 ? `[Other]\nPort=1\n[${names[0]?.[0]}]\n` : "Port=1\n"}${names.map((parts) => `${parts.at(-1)}=${value(parts.at(-1) ?? "")}\n`).join("")}MaxPlayers=12\n`;
    default:
      return `# mine\nMaxPlayers=12\n${names.map(([name = ""]) => `${name}=${value(name)}\n`).join("")}`;
  }
}

/** A game user's home folder with the files of `script`, and the helper's environment. */
function home(script: string, o: { empty?: boolean } = {}) {
  const root = mkdtempSync(join(dir, "home-"));
  const data = join(root, "serverfiles");
  mkdirSync(data);
  const paths = gameOf(script).writes.map((write) =>
    join(write.root === "data" ? data : root, write.file),
  );
  for (const [index, write] of gameOf(script).writes.entries()) {
    const path = paths[index] as string;
    if (o.empty) continue;
    mkdirSync(dirname(path), { recursive: true });
    if (!write.create) writeFileSync(path, shipped(write), { mode: 0o644 });
  }
  const file = paths[0] as string;
  return {
    root,
    data,
    file,
    paths,
    env: {
      OPSCREW_GAME_DATA_ROOT: data,
      OPSCREW_GAME_BACKUPS_ROOT: join(root, "game-backups"),
    },
    text: (path = file) => readFileSync(path, "utf8"),
  };
}

/** The helper's request; `since` is the running game's start by the wall clock. */
const request = (since?: number, password: string | undefined = PASSWORD) => ({
  action: "rcon-config",
  ...(password === "" ? {} : { password }),
  running: since !== undefined,
  startedAt: since ?? 0,
});

const RCON_PORT = (script: string) => (gameOf(script).port === "own" ? 27020 : 27015);

/** Every game but the one whose console takes a token, which has nothing to write. */
const WRITTEN = Object.keys(LINUXGSM_RCON_GAMES).filter((script) => gameOf(script).token !== true);

describe.each(WRITTEN)("the settings of %s", (script) => {
  const game = gameOf(script);
  const on = () => JSON.parse(boundsOf(planOf(script, { rcon: RCON_PORT(script) })));
  const off = () => JSON.parse(boundsOf(planOf(script, { controls: [] })));

  it("go in, stay as they are, follow a new password, and are turned off again", () => {
    const f = home(script);
    const run = (input: object, bounds = on()) => native.runData(f.env, bounds, "--data", input);
    const before = f.paths.map((path) => (existsSync(path) ? f.text(path) : ""));
    expect(run(request())).toEqual({ state: "ready", changed: true });
    const written = f.paths.map((path) => f.text(path));
    expect(written.join("\n")).toContain(PASSWORD);
    if (game.port === "own") expect(written.join("\n")).toContain("27020");
    // What isn't RCON's is still there, line by line.
    for (const [index, old] of before.entries()) {
      for (const line of old.split("\n").filter((one) => /mine|MaxPlayers|^Port=1$/.test(one))) {
        if (game.writes[index]?.format !== "packed") {
          expect(written[index]?.split("\n")).toContain(line);
        } else expect(written[index]).toContain('ServerName="mine, (a)"');
      }
    }
    if (process.platform !== "win32") {
      for (const path of f.paths) expect(statSync(path).mode & 0o077).toBe(0);
    }
    expect(f.text(join(f.root, MARKER))).not.toContain(PASSWORD);

    expect(run(request())).toEqual({ state: "ready", changed: false });
    expect(f.paths.map((path) => f.text(path))).toEqual(written);

    expect(run(request(undefined, ROTATED))).toEqual({ state: "ready", changed: true });
    expect(f.paths.map((path) => f.text(path)).join("\n")).toContain(ROTATED);

    expect(run(request(undefined, ""), off())).toEqual({ state: "ready", changed: true });
    const left = f.paths.map((path) => f.text(path)).join("\n");
    expect(left).not.toContain(PASSWORD);
    expect(left).not.toContain(ROTATED);
    expect(existsSync(join(f.root, MARKER))).toBe(false);
    // And only a config OpsCrew wrote to is ever turned off.
    expect(run(request(undefined, ""), off())).toEqual({ state: "ready", changed: false });
    for (const folder of [f.root, ...f.paths.map((path) => dirname(path))]) {
      expect(readdirSync(folder).filter((name) => name.includes(".tmp-"))).toEqual([]);
    }
  });

  it("wait for a start or a stop, as the game reads and writes its files", () => {
    const f = home(script);
    const run = (since?: number) => native.runData(f.env, on(), "--data", request(since));
    const started = Date.now() - 60_000;
    if (game.whenStopped) {
      const before = f.paths.map((path) => existsSync(path) && f.text(path));
      expect(run(started)).toEqual({ state: "stop", changed: false });
      expect(f.paths.map((path) => existsSync(path) && f.text(path))).toEqual(before);
      expect(run()).toEqual({ state: "ready", changed: true });
    } else {
      expect(run(started)).toEqual({ state: "restart", changed: true });
      expect(run(started)).toEqual({ state: "restart", changed: false });
    }
    const past = new Date(started);
    utimesSync(join(f.root, MARKER), past, past);
    expect(run(Date.now())).toEqual({ state: "ready", changed: false });
  });

  it("refuse a missing folder, links and a file that isn't one", () => {
    const run = (f: ReturnType<typeof home>) => native.runData(f.env, on(), "--data", request());
    expect(run(home(script, { empty: true }))).toEqual({ state: "missing", changed: false });
    if (process.platform === "win32") return;
    for (const spoil of [
      (file: string, other: string) => symlinkSync(other, file),
      (file: string, other: string) => linkSync(other, file),
      (file: string) => mkdirSync(file),
    ]) {
      const f = home(script);
      const other = join(f.root, "other");
      writeFileSync(other, "mine\n");
      rmSync(f.file, { force: true });
      spoil(f.file, other);
      expect(() => run(f)).toThrow();
      expect(f.text(other)).toBe("mine\n");
    }
  });
});

describe("what the helper decides", () => {
  const bounds = (script: string) =>
    JSON.parse(boundsOf(planOf(script, { rcon: RCON_PORT(script) })));

  it("never replaces an admin password OpsCrew didn't write, and knows its own", () => {
    const f = home("arkserver");
    writeFileSync(f.file, "[ServerSettings]\nServerAdminPassword=mine\nRCONPort=1\n");
    const run = (password = PASSWORD) =>
      native.runData(f.env, bounds("arkserver"), "--data", request(undefined, password));
    expect(run()).toEqual({ state: "foreign", changed: false });
    expect(f.text()).toContain("ServerAdminPassword=mine\n");
    writeFileSync(f.file, "[ServerSettings]\nServerAdminPassword=\nRCONPort=1\n");
    expect(run()).toEqual({ state: "ready", changed: true });
    expect(run(ROTATED)).toEqual({ state: "ready", changed: true });
    expect(f.text()).toContain(`ServerAdminPassword=${ROTATED}\n`);
  });

  it("keeps a password somebody set for a public console, and replaces LinuxGSM's own", () => {
    for (const script of ["csserver", "q3server", "fivemserver", "qwserver", "xntserver"]) {
      const f = home(script);
      const name = gameOf(script).writes[0]?.password?.slice(1);
      const run = () => native.runData(f.env, bounds(script), "--data", request());
      writeFileSync(f.file, `${name} "mine"\n`);
      expect(run(), script).toEqual({ state: "foreign", changed: false });
      expect(f.text()).toBe(`${name} "mine"\n`);
      writeFileSync(f.file, `${name} "adminAb3_xYz9"\n`);
      expect(run(), script).toEqual({ state: "ready", changed: true });
      expect(f.text()).toBe(`${name} "${PASSWORD}"\n`);
    }
  });

  it("leaves a GoldSrc console off while the game sends its log, the password in it, away", () => {
    const f = home("csserver");
    const text = 'rcon_password ""\nlogaddress_add 192.0.2.1 7130\n';
    writeFileSync(f.file, text);
    const run = () => native.runData(f.env, bounds("csserver"), "--data", request());
    expect(run()).toEqual({ state: "logged", changed: false });
    expect(f.text()).toBe(text);
  });

  it("reads the configs a GoldSrc game runs from there too, and says when it can't", () => {
    const f = home("csserver");
    const run = (since?: number) =>
      native.runData(f.env, bounds("csserver"), "--data", request(since)).state;
    const away = "logaddress_add 192.0.2.1 7130\n";
    const cfg = (name: string, text?: string) => {
      const file = join(f.data, name);
      mkdirSync(dirname(file), { recursive: true });
      if (text === undefined) rmSync(file, { force: true });
      else writeFileSync(file, text);
    };
    writeFileSync(f.file, 'rcon_password ""\nexec banned.cfg\nexec more/Log.cfg\n');
    // A file that isn't there does nothing.
    expect(run()).toBe("ready");
    for (const name of [
      "cstrike/autoexec.cfg",
      "cstrike/banned.cfg",
      "cstrike/more/log.cfg",
      "valve/banned.cfg",
    ]) {
      cfg(name, away);
      expect(run(), name).toBe("logged");
      cfg(name);
      expect(run(), name).toBe("ready");
    }
    // The game finds its own folder's file first.
    cfg("cstrike/banned.cfg", "exec next.cfg\n");
    cfg("valve/banned.cfg", away);
    expect(run()).toBe("ready");
    cfg("cstrike/next.cfg", away);
    expect(run()).toBe("logged");
    cfg("cstrike/next.cfg", "exec next.cfg\n");
    expect(run()).toBe("ready");
    linkSync(join(f.data, "cstrike/next.cfg"), join(f.data, "cstrike/autoexec.cfg"));
    expect(run()).toBe("unread");
    cfg("cstrike/autoexec.cfg");
    cfg("cstrike/next.cfg", "exec ../other.cfg\n");
    expect(run()).toBe("unread");
    cfg("cstrike/next.cfg", "x".repeat(1_048_577));
    expect(run()).toBe("unread");
  });

  it("reads valve.rc too, and takes an empty or harmless config name for what it is", () => {
    const f = home("csserver");
    const run = () => native.runData(f.env, bounds("csserver"), "--data", request()).state;
    const away = "logaddress_add 192.0.2.1 7130\n";
    mkdirSync(join(f.data, "valve"));
    // The game runs valve.rc by itself when it starts.
    writeFileSync(join(f.data, "valve/valve.rc"), "exec started.cfg\n");
    expect(run()).toBe("ready");
    writeFileSync(join(f.data, "valve/started.cfg"), away);
    expect(run()).toBe("logged");
    rmSync(join(f.data, "valve/valve.rc"));
    expect(run()).toBe("ready");
    // The setting's own default, and a name the game refuses.
    writeFileSync(f.file, 'rcon_password ""\nmapchangecfgfile ""\nexec sub\\\\my.cfg\n');
    expect(run()).toBe("ready");
    for (const name of ["c++.cfg", "+plus.cfg", "-minus.cfg"]) {
      writeFileSync(f.file, `rcon_password ""\nexec ${name}\n`);
      expect(run(), name).toBe("ready");
      writeFileSync(join(dirname(f.file), name), away);
      expect(run(), name).toBe("logged");
    }
  });

  it("wants a restart after such a line has gone, since the running game still follows it", () => {
    const f = home("csserver");
    const run = (since?: number) =>
      native.runData(f.env, bounds("csserver"), "--data", request(since)).state;
    expect(run()).toBe("ready");
    const clean = f.text();
    const marker = join(f.root, MARKER);
    const since = Date.now() - 60_000;
    utimesSync(marker, new Date(since - 60_000), new Date(since - 60_000));
    expect(run(since)).toBe("ready");
    writeFileSync(f.file, `${clean}logaddress_add 192.0.2.1 7130\n`);
    expect(run(since)).toBe("logged");
    writeFileSync(f.file, clean);
    expect(run(since)).toBe("restart");
    expect(run(Date.now() + 1000)).toBe("ready");
  });

  it("keeps 7 Days to Die's console on without RCON, since LinuxGSM stops the game through it", () => {
    const f = home("sdtdserver");
    native.runData(f.env, bounds("sdtdserver"), "--data", request());
    const off = JSON.parse(boundsOf(planOf("sdtdserver", { controls: [] })));
    native.runData(f.env, off, "--data", request(undefined, ""));
    expect(f.text()).toContain('name="TelnetEnabled" value="true"');
    expect(f.text()).toMatch(/name="TelnetPassword" value="[0-9a-f]{48}"/);
  });

  it("leaves a file it can't read safely, and says so", () => {
    const f = home("cssserver");
    writeFileSync(f.file, 'rcon_password "a"\nrcon_password "b"\n');
    expect(native.runData(f.env, bounds("cssserver"), "--data", request())).toEqual({
      state: "unsafe",
      changed: false,
    });
    expect(f.text()).toBe('rcon_password "a"\nrcon_password "b"\n');
  });

  it("takes BattlEye's renamed copy for the config while the game runs", () => {
    const f = home("dayzserver");
    const run = (since?: number) =>
      native.runData(f.env, bounds("dayzserver"), "--data", request(since));
    expect(run()).toEqual({ state: "ready", changed: true });
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(f.root, MARKER), past, past);
    const copy = join(dirname(f.file), "beserver_x64_active_1a2b3c.cfg");
    renameSync(f.file, copy);
    expect(run(Date.now())).toEqual({ state: "ready", changed: false });
    expect(existsSync(f.file)).toBe(false);
    // Left behind by a game that was killed: the next start gets the config's own name again.
    expect(run()).toEqual({ state: "ready", changed: true });
    expect(f.text()).toContain(`RConPassword ${PASSWORD}\n`);
  });

  linux("takes the file from other users again when the game wrote it readable", () => {
    const f = home("mhserver");
    const run = () => native.runData(f.env, bounds("mhserver"), "--data", request());
    run();
    chmodSync(f.file, 0o644);
    expect(run()).toEqual({ state: "ready", changed: false });
    expect(statSync(f.file).mode & 0o777).toBe(0o600);
  });

  it("takes only its own request", () => {
    const f = home("cssserver");
    for (const input of [
      { ...request(), file: "other.cfg" },
      { ...request(), password: PASSWORD.slice(0, 20) },
      { ...request(), password: `${PASSWORD}"` },
      { ...request(), running: 1 },
      { ...request(), startedAt: -1 },
      request(undefined, ""),
    ]) {
      expect(() => native.runData(f.env, bounds("cssserver"), "--data", input)).toThrow();
    }
  });

  it("two games on one server write only in their own home folders", () => {
    const [a, b] = [home("cssserver"), home("cssserver")];
    const other = b.text();
    native.runData(a.env, bounds("cssserver"), "--data", request());
    expect(b.text()).toBe(other);
    expect(
      native.runData(b.env, bounds("cssserver"), "--data", request(undefined, ROTATED)),
    ).toEqual({ state: "ready", changed: true });
    expect(a.text()).toContain(PASSWORD);
    expect(a.text()).not.toContain(ROTATED);
  });
});

/** The agent's monotonic clock in these tests, in microseconds. */
const MONOTONIC = 10_000_000_000;
const STARTED = String(MONOTONIC - 1_000_000_000);
const RESTARTED = String(MONOTONIC + 60_000_000);
const GAME_UID = 998;
const OTHER_UID = 997;
const tcpRow = (port: number, uid: number, state = "0A") =>
  ` 1: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1\n`;
const HEAD = "  sl  local_address rem_address   st\n";

/** An agent over a real home folder, whose data helper runs in process. */
function agent(
  plan: DeployPlan,
  f: ReturnType<typeof home>,
  password: string | undefined,
  /** The agent's own files, which the next agent finds again. */
  files: Record<string, string | undefined> = {},
  /** Its own rendered script, and what a start waits for while the service is `activating`. */
  o: { module?: Module; starting?: () => Promise<void>; writing?: () => Promise<void> } = {},
) {
  const module =
    o.module ??
    (plan.gameServer?.agent?.rcon === undefined
      ? withoutRcon
      : linuxGsmRconToken(plan)
        ? withToken
        : native);
  const bounds = boundsOf(plan);
  const game = { state: "active", start: STARTED, tasks: "8" };
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  const credentialsFor = (rcon?: string) =>
    `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n${rcon === undefined ? "" : `OPSCREW_GAME_RCON_PASSWORD=${rcon}\n`}`;
  const inputs = { bounds, credentials: credentialsFor(password) };
  const audit = vi.fn();
  const port = plan.gameServer?.agent?.rcon?.port ?? 1;
  const kernel: Record<string, string | undefined> = {
    "/etc/passwd": `root:x:0:0:root:/root:/bin/bash\ngamesrv-bot:x:${GAME_UID}:998::/srv/gamesrv/bot:/bin/bash\n`,
    "/proc/net/tcp": HEAD + tcpRow(port, GAME_UID),
    "/proc/net/tcp6": HEAD,
    "/proc/net/udp": HEAD + tcpRow(port, GAME_UID, "07"),
    "/proc/net/udp6": HEAD,
  };
  let clock = Date.now();
  const calls: string[] = [];
  const shown = { screen: "" };
  const timeouts = new Map<string, number>();
  const execute = vi.fn(async (file: string, args: string[], timeout: number, input?: string) => {
    calls.push([file, ...args].join(" "));
    if (args.includes("--property=ActiveState")) {
      const stdout = `ActiveState=${game.state}\nActiveEnterTimestampMonotonic=${game.start}\n`;
      return { code: 0, stdout };
    }
    if (args.includes("is-active")) {
      return { code: game.state === "active" ? 0 : 3, stdout: `${game.state}\n` };
    }
    if (args.includes(DATA_HELPER)) {
      await o.writing?.();
      const out = module.runData(f.env, JSON.parse(bounds), "--data", JSON.parse(input ?? ""));
      return { code: 0, stdout: `${JSON.stringify(out)}\n` };
    }
    if (args.some((arg) => arg.includes("linuxgsm-tail"))) return { code: 0, stdout: shown.screen };
    timeouts.set(args.at(-2) ?? "", timeout);
    if (args.includes("start") && o.starting !== undefined) {
      game.state = "activating";
      await o.starting();
    }
    if (args.includes("stop")) game.state = "inactive";
    if (args.includes("start")) Object.assign(game, { state: "active", start: RESTARTED });
    return { code: 0, stdout: `${game.tasks}\n` };
  });
  const sockets: FakeSocket[] = [];
  class FakeSocket extends EventEmitter {
    static urls: string[] = [];
    bufferedAmount = 0;
    frames: Frame[] = [];
    terminate = vi.fn();
    constructor(url?: unknown) {
      super();
      FakeSocket.urls.push(String(url));
      sockets.push(this);
    }
    send(raw: string) {
      this.frames.push(JSON.parse(raw));
    }
    async ask(frame: Frame): Promise<Frame> {
      const [handle] = this.listeners("message");
      await handle?.(Buffer.from(JSON.stringify(frame)), false);
      const reply = this.frames.findLast((one) => one.requestId === frame.requestId);
      if (!reply) throw new Error("No reply.");
      return reply;
    }
  }
  const tick = module.createAgent({
    env: {
      OPSCREW_GAME_APP: "bot",
      OPSCREW_GAME_USER: "gamesrv-bot",
      OPSCREW_GAME_BOUNDS_FILE: "bounds",
      OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(bounds),
      OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
      OPSCREW_GAME_AUDIT_LOG: "audit",
    },
    read: (key: string) => {
      const text = key in inputs ? inputs[key as keyof typeof inputs] : files[key];
      if (text === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return text;
    },
    keep: (key: string, text?: string) => {
      files[key] = text;
    },
    audit,
    execute,
    WebSocket: FakeSocket,
    now: () => clock,
    monotonic: () => MONOTONIC,
    readKernel: (file: string) => {
      const text = kernel[file];
      if (text === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      return text;
    },
  });
  async function open() {
    await vi.waitFor(() => {
      tick();
      expect(sockets).toHaveLength(1);
    });
    const [socket] = sockets;
    if (!socket) throw new Error("No connection.");
    socket.emit("open");
    return socket;
  }
  return {
    open,
    tick,
    sockets,
    urls: FakeSocket.urls,
    game,
    kernel,
    calls,
    timeouts,
    set screen(text: string) {
      shown.screen = text;
    },
    entries: () => audit.mock.calls.map(([, entry]) => entry as Frame),
    /** Lets `ms` pass, then ticks until `check` holds. */
    later: async (ms: number, check: () => void) => {
      clock += ms;
      await vi.waitFor(() => {
        tick();
        check();
      });
    },
    setPassword: (next?: string) => {
      inputs.credentials = credentialsFor(next);
    },
  };
}

let ids = 0;
const command = (text: string) => ({
  requestId: `command-${++ids}`,
  action: "console-command",
  command: text,
});
const ask = (action: string) => ({ requestId: `ask-${++ids}`, action });
/** The service's actions and the data helper's runs among an agent's calls, in their order. */
const cycleOf = (calls: readonly string[]) =>
  calls.flatMap((call) =>
    (/(stop|start|restart|data-bot)(?: opscrew\S+)?$/.exec(call) ?? []).slice(1),
  );
const stateOf = async (socket: { ask: (frame: Frame) => Promise<Frame> }) =>
  (await socket.ask(ask("status"))).rcon as Frame;

let servers: Server[] = [];
afterEach(() => {
  for (const server of servers) server.close();
  servers = [];
});
const packet = (id: number, type: number, body: string): Buffer => {
  const bytes = Buffer.alloc(14 + Buffer.byteLength(body));
  bytes.writeInt32LE(bytes.length - 4, 0);
  bytes.writeInt32LE(id, 4);
  bytes.writeInt32LE(type, 8);
  bytes.write(body, 12);
  return bytes;
};
/** A Source RCON server that records what it gets, never the password. */
async function sourceGame(
  password: () => string,
  answer: (socket: TcpSocket, id: number, text: string) => void = (socket, id, text) =>
    socket.write(packet(id, 0, `ran ${text}`)),
) {
  const received: string[] = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
        const size = 4 + buffer.readInt32LE(0);
        const [id, type] = [buffer.readInt32LE(4), buffer.readInt32LE(8)];
        const text = buffer.toString("utf8", 12, size - 2);
        buffer = buffer.subarray(size);
        if (type === 3) {
          const right = text === password();
          received.push(right ? "login" : "refused login");
          socket.write(packet(right ? id : -1, 2, ""));
        } else {
          received.push(text);
          answer(socket, id, text);
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  return { port: typeof address === "object" && address ? address.port : 0, received };
}

describe("the agent of a game with console: rcon", () => {
  it("writes the settings, waits for the game's next start, then runs commands over RCON alone", async () => {
    const { port, received } = await sourceGame(() => PASSWORD);
    const f = home("cssserver");
    const a = agent(planOf("cssserver", { rcon: port }), f, PASSWORD);
    const socket = await a.open();
    expect(socket.frames[0]?.rcon).toEqual({ protocol: "source", state: "restart-needed" });
    const early = await socket.ask(command("status"));
    expect(early).toMatchObject({
      ok: false,
      delivery: "rcon",
      receipt: "none",
      code: "restart-needed",
    });
    expect(early.error).toContain("hasn't read RCON's settings yet");
    expect(received).toEqual([]);

    a.game.start = RESTARTED;
    expect(await stateOf(socket)).toEqual({ protocol: "source", state: "ready" });
    expect(await socket.ask(command("say hi"))).toMatchObject({
      ok: true,
      delivery: "rcon",
      receipt: "answered",
      reply: "ran say hi",
    });
    expect(received).toEqual(["login", "say hi"]);
    expect(a.entries().at(-1)).toMatchObject({
      action: "console-command",
      outcome: "ok",
      delivery: "rcon",
      receipt: "answered",
      replyLength: 10,
    });
    expect(a.calls.some((call) => call.includes("linuxgsm-send"))).toBe(false);
    expect(a.calls.some((call) => / (?:start|stop|restart) /.test(call))).toBe(false);
    expect(JSON.stringify([a.entries(), a.calls, socket.frames])).not.toContain(PASSWORD);
  });

  it("says what is known: acknowledged, unknown, redacted and not listening", async () => {
    const { port, received } = await sourceGame(
      () => PASSWORD,
      (socket, id, text) => {
        if (text === "drop") socket.destroy();
        else socket.write(packet(id, 0, text === "quiet" ? "" : `rcon_password = ${PASSWORD}`));
      },
    );
    const a = agent(planOf("cssserver", { rcon: port }), home("cssserver"), PASSWORD);
    const socket = await a.open();
    a.game.start = RESTARTED;
    expect(await socket.ask(command("quiet"))).toMatchObject({ ok: true, receipt: "acknowledged" });
    const unknown = await socket.ask(command("drop"));
    expect(unknown).toMatchObject({ ok: false, receipt: "unknown", code: "closed-after-send" });
    expect(unknown.error).toContain("may have run");
    expect(JSON.stringify(await socket.ask(command("rcon_password")))).not.toContain(PASSWORD);
    const before = received.length;
    for (const [table, code] of [
      [HEAD, "rcon-not-listening"],
      [HEAD + tcpRow(port, OTHER_UID), "rcon-port-taken"],
      [HEAD + tcpRow(port, GAME_UID, "01"), "rcon-not-listening"],
      [undefined, "rcon-port-unknown"],
    ] as const) {
      a.kernel["/proc/net/tcp"] = table;
      expect(await socket.ask(command("status")), code).toMatchObject({
        ok: false,
        receipt: "none",
        code,
      });
    }
    a.game.state = "inactive";
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "game-stopped" });
    expect(received).toHaveLength(before);
  });

  it("reads Palworld's answers, which all have id 0", async () => {
    const { port } = await sourceGame(
      () => PASSWORD,
      (socket) => socket.write(packet(0, 0, "Welcome to Pal Server")),
    );
    const f = home("pwserver");
    const a = agent(planOf("pwserver", { rcon: port }), f, PASSWORD);
    a.game.state = "inactive";
    const socket = await a.open();
    expect(f.text()).toContain(PASSWORD);
    Object.assign(a.game, { state: "active", start: RESTARTED });
    await a.later(11_000, () => {});
    await vi.waitFor(async () =>
      expect(await socket.ask(command("Info"))).toMatchObject({
        ok: true,
        receipt: "answered",
        reply: "Welcome to Pal Server",
      }),
    );
  });

  it("masks a secret among the start parameters an answer repeats", async () => {
    const { port } = await sourceGame(
      () => PASSWORD,
      (socket, id) => socket.write(packet(id, 0, "./game -port 1 +sv_setsteamaccount sesame1\nok")),
    );
    const a = agent(planOf("cssserver", { rcon: port }), home("cssserver"), PASSWORD);
    const socket = await a.open();
    a.game.start = RESTARTED;
    const { reply } = await socket.ask(command("status"));
    expect(reply).toBe("./game -port 1 +sv_setsteamaccount [REDACTED]\nok");
  });

  it("masks a long answer before it cuts it", async () => {
    const { port } = await sourceGame(
      () => PASSWORD,
      (socket, id) => {
        const text = `${"x".repeat(16_384 - 14)} ${PASSWORD} ${"y".repeat(4000)}`;
        for (let at = 0; at < text.length; at += 4000) {
          socket.write(packet(id, 0, text.slice(at, at + 4000)));
        }
      },
    );
    const a = agent(planOf("cssserver", { rcon: port }), home("cssserver"), PASSWORD);
    const socket = await a.open();
    a.game.start = RESTARTED;
    const reply = await socket.ask(command("cvarlist"));
    expect(reply).toMatchObject({ ok: true, truncated: true });
    expect(reply.reply).not.toContain(PASSWORD.slice(0, 4));
    expect(String(reply.reply).length).toBeLessThanOrEqual(16_384);
  });

  it("keeps a part of the password out of the console's lines", async () => {
    const plan = planOf("cssserver", { rcon: 27015, actions: [...ACTIONS, "console-stream"] });
    const a = agent(plan, home("cssserver"), PASSWORD);
    const socket = await a.open();
    a.screen = `${PASSWORD.slice(10)}" status\nrcon_password "${PASSWORD}"\nmap de_dust2\nrcon ${PASSWORD.slice(0, 12)}\n\n`;
    const { lines } = await socket.ask(ask("console-stream"));
    expect(lines).toEqual([
      '[REDACTED]" status',
      expect.not.stringContaining(PASSWORD),
      "map de_dust2",
      "rcon [REDACTED]",
    ]);
  });

  it("says for each game what may keep it from listening", () => {
    const hint = (script: string) =>
      renderNativeGameAgentScript(planOf(script, { rcon: RCON_PORT(script) }));
    const cs2Hint = hint("cs2server");
    expect(cs2Hint).not.toContain("only with -usercon");
    expect(cs2Hint).toContain("rcon_password in serverfiles/game/csgo/cfg/cs2server.cfg");
    expect(cs2Hint).toContain("try adding -usercon");
    expect(cs2Hint.indexOf("cs2server.cfg")).toBeLessThan(cs2Hint.indexOf("-usercon"));
    for (const script of ["cssserver", "sbserver"]) {
      expect(hint(script)).not.toContain("-usercon");
      expect(hint(script)).not.toContain("BattlEye is off");
    }
    expect(hint("arma3server")).toContain("serverfiles/battleye/launch");
    expect(hint("q3server")).toContain("listens on another port than the plan's");
  });

  it("logs in once with a refused password, then only after the game's next start", async () => {
    let current = ROTATED;
    const { port, received } = await sourceGame(() => current);
    const a = agent(planOf("cssserver", { rcon: port }), home("cssserver"), PASSWORD);
    const socket = await a.open();
    a.game.start = RESTARTED;
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "login-refused" });
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "rcon-refused" });
    expect(received).toEqual(["refused login"]);
    current = PASSWORD;
    a.game.start = String(Number(RESTARTED) + 1);
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true });
  });

  it("remembers a refused password when the agent itself restarts, without keeping it", async () => {
    const { port, received } = await sourceGame(() => ROTATED);
    const f = home("cssserver");
    const files: Record<string, string | undefined> = {};
    const plan = planOf("cssserver", { rcon: port });
    const start = async (password: string, at: string) => {
      const a = agent(plan, f, password, files);
      a.game.start = at;
      return { a, socket: await a.open() };
    };
    const first = agent(plan, f, PASSWORD, files);
    const socket = await first.open();
    first.game.start = RESTARTED;
    expect(await socket.ask(command("status"))).toMatchObject({ code: "login-refused" });
    expect(Object.keys(files)).toEqual(["game-agent.rcon-refused"]);
    const [kept = ""] = Object.values(files);
    expect(kept).not.toContain(PASSWORD);
    expect(kept).not.toContain(sha256Hex(PASSWORD));

    const again = await start(PASSWORD, RESTARTED);
    expect(again.socket.frames[0]?.rcon).toMatchObject({ state: "refused" });
    expect(await again.socket.ask(command("status"))).toMatchObject({ code: "rcon-refused" });
    expect(received).toEqual(["refused login"]);

    // The game's next start, or another password, ends it.
    const later = String(Number(RESTARTED) + 1);
    const restarted = await start(PASSWORD, later);
    expect(await restarted.socket.ask(command("status"))).toMatchObject({ code: "login-refused" });
    const rotated = await start(ROTATED, later);
    await vi.waitFor(() => expect(Object.values(files)).toEqual([undefined]));
    rotated.a.game.start = String(Number(later) + 1);
    expect(await rotated.socket.ask(command("status"))).toMatchObject({ ok: true });
  });

  it("remembers it for a game with a start script too (#609)", async () => {
    const { port, received } = await sourceGame(() => ROTATED);
    const f = home("cssserver");
    const files: Record<string, string | undefined> = {};
    const plan = planOf("cssserver", { rcon: port, startScript: { path: "mods.sh" } });
    const module = await load(plan, "start-script-refusal.mjs");
    const first = agent(plan, f, PASSWORD, files, { module });
    const socket = await first.open();
    first.game.start = RESTARTED;
    expect(await socket.ask(command("status"))).toMatchObject({ code: "login-refused" });
    const again = agent(plan, f, PASSWORD, files, { module });
    again.game.start = RESTARTED;
    const next = await again.open();
    expect(next.frames[0]?.rcon).toMatchObject({ state: "refused" });
    expect(await next.ask(command("status"))).toMatchObject({ code: "rcon-refused" });
    expect(received).toEqual(["refused login"]);
  });

  it("neither writes nor looks at any game's files beside a start script (#609)", async () => {
    // One per way in: GoldSrc, whose configs are also looked at before each command, Quake, Rust,
    // 7 Days to Die, Source, and a game that writes its files itself.
    for (const script of [
      "csserver",
      "q3server",
      "rustserver",
      "sdtdserver",
      "cssserver",
      "sbserver",
    ]) {
      const f = home(script);
      const plan = planOf(script, { rcon: 27020, startScript: { path: "mods.sh" } });
      const module = await load(plan, `start-script-${script}.mjs`);
      const a = agent(plan, f, PASSWORD, undefined, { module });
      a.game.state = "activating";
      const socket = await a.open();
      // Rust's file is OpsCrew's own, and not there yet.
      const text = () => (existsSync(f.file) ? f.text() : undefined);
      const before = text();
      for (const password of [PASSWORD, ROTATED, ROTATED]) {
        a.setPassword(password);
        await a.later(61_000, () => {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        const reply = await socket.ask(command("status"));
        expect(reply.error, script).toContain("The game is starting or stopping");
      }
      expect(cycleOf(a.calls), script).toEqual([]);
      expect(text(), script).toBe(before);
      // Once the game has started, the agent looks again.
      Object.assign(a.game, { state: "active", start: RESTARTED });
      await a.later(61_000, () => expect(cycleOf(a.calls), script).toContain("data-bot"));
    }
  });

  linux("keeps the refusal in a file only the agent's user reads", async () => {
    const script = renderNativeGameAgentScript(planOf("cssserver", { rcon: 27015 }));
    const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
    const file = join(dir, "keep.mjs");
    writeFileSync(file, `${script.slice(0, main)}export { keepFile };\n`);
    const { keepFile } = (await import(pathToFileURL(file).href)) as {
      keepFile: (file: string, text?: string) => void;
    };
    const kept = join(mkdtempSync(join(dir, "keep-")), "refused");
    const other = `${kept}-other`;
    writeFileSync(other, "mine");
    symlinkSync(other, `${kept}.new`);
    keepFile(kept, "one");
    keepFile(kept, "two");
    expect(readFileSync(kept, "utf8")).toBe("two");
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect(readFileSync(other, "utf8")).toBe("mine");
    keepFile(kept);
    keepFile(kept);
    expect(existsSync(kept)).toBe(false);
  });

  it("follows a rotated password, which the game reads at its next start", async () => {
    const { port } = await sourceGame(() => ROTATED);
    const f = home("cssserver");
    const a = agent(planOf("cssserver", { rcon: port }), f, PASSWORD);
    const socket = await a.open();
    a.setPassword(ROTATED);
    await a.later(0, () => expect(f.text()).toContain(ROTATED));
    await vi.waitFor(async () => expect((await stateOf(socket)).state).toBe("restart-needed"));
    a.game.start = RESTARTED;
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true });
  });

  it("writes a game's own config only once it is stopped, and never restarts it", async () => {
    const f = home("sbserver");
    const a = agent(planOf("sbserver", { rcon: 27020 }), f, PASSWORD);
    const socket = await a.open();
    expect(await stateOf(socket)).toEqual({
      protocol: "source",
      state: "restart-needed",
      reason: "stop-first",
    });
    expect((await socket.ask(command("status"))).error).toContain("a restart alone isn't enough");
    expect(f.text()).not.toContain(PASSWORD);
    a.game.state = "inactive";
    await a.later(11_000, () => expect(f.text()).toContain(PASSWORD));
    Object.assign(a.game, { state: "active", start: RESTARTED });
    await a.later(11_000, () => {});
    await vi.waitFor(async () => expect((await stateOf(socket)).state).toBe("ready"));
    // The game wrote its old settings over them at its start.
    writeFileSync(f.file, shipped(gameOf("sbserver").writes[0] as LinuxGsmRconWrite));
    await a.later(120_000, () => {});
    await vi.waitFor(async () =>
      expect(await stateOf(socket)).toMatchObject({
        state: "restart-needed",
        reason: "stop-first",
      }),
    );
    expect(a.calls.some((call) => / (?:start|stop|restart) opscrew/.test(call))).toBe(false);
  });

  it("turns an owner's restart into stop, write and start where stop and start are granted", async () => {
    const f = home("sbserver");
    const actions = [...ACTIONS, "start", "stop"];
    const a = agent(planOf("sbserver", { rcon: 27020, actions }), f, PASSWORD);
    const socket = await a.open();
    expect((await socket.ask(command("status"))).error).toContain("Restart it through this agent");
    a.calls.length = 0;
    expect(await socket.ask(ask("restart"))).toMatchObject({ ok: true, status: 204 });
    expect(f.text()).toContain(PASSWORD);
    expect(cycleOf(a.calls)).toEqual(["stop", "data-bot", "start"]);
  });

  it("changes Minecraft's properties only between a stop and a start", async () => {
    const f = home("mcserver");
    const old = f.text();
    const actions = [...ACTIONS, "start", "stop"];
    const a = agent(planOf("mcserver", { rcon: 27020, actions }), f, PASSWORD);
    const socket = await a.open();
    const stopFirst = { protocol: "source", state: "restart-needed", reason: "stop-first" };
    expect(await stateOf(socket)).toEqual(stopFirst);
    expect(f.text()).toBe(old);

    // The owner's stop, then the start, which writes before the game runs.
    expect(await socket.ask(ask("stop"))).toMatchObject({ ok: true });
    expect(f.text()).toBe(old);
    a.calls.length = 0;
    expect(await socket.ask(ask("start"))).toMatchObject({ ok: true });
    expect(cycleOf(a.calls)).toEqual(["data-bot", "start"]);
    const written = f.text();
    expect(written).toContain(`rcon.password=${PASSWORD}`);
    expect(written).toContain("enable-rcon=true");
    expect(written).toContain("rcon.port=27020");
    expect(await stateOf(socket)).toEqual({ protocol: "source", state: "ready" });

    // The game stores its old properties while RCON is ready: one restart brings them back.
    writeFileSync(f.file, old);
    expect(await stateOf(socket)).toEqual({ protocol: "source", state: "ready" });
    a.calls.length = 0;
    expect(await socket.ask(ask("restart"))).toMatchObject({ ok: true });
    expect(cycleOf(a.calls)).toEqual(["stop", "data-bot", "start"]);
    expect(f.text()).toBe(written);
    expect(await stateOf(socket)).toEqual({ protocol: "source", state: "ready" });
  });

  it("writes the settings before the start script runs, never beside it (#609)", async () => {
    const f = home("sbserver");
    const actions = [...ACTIONS, "start", "stop"];
    const plan = planOf("sbserver", { rcon: 27020, actions, startScript: { path: "mods.sh" } });
    let finish = () => {};
    const script = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const a = agent(plan, f, PASSWORD, undefined, {
      module: await load(plan, "start-script.mjs"),
      starting: () => script,
    });
    const socket = await a.open();
    expect(await stateOf(socket)).toMatchObject({ state: "restart-needed" });
    a.calls.length = 0;
    const restart = socket.ask(ask("restart"));
    await vi.waitFor(() => expect(cycleOf(a.calls)).toEqual(["stop", "data-bot", "start"]));
    expect(f.text()).toContain(PASSWORD);
    // While the script runs, not even another password is written.
    a.setPassword(ROTATED);
    for (let i = 0; i < 5; i += 1) {
      a.tick();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(cycleOf(a.calls)).toEqual(["stop", "data-bot", "start"]);
    finish();
    expect(await restart).toMatchObject({ ok: true, status: 204 });
    expect(a.timeouts.get("start")).toBe(31 * 60_000);
    expect(a.timeouts.get("stop")).toBe(60_000);
  });

  it("makes a stop wait while it writes the settings by itself, and refuses no one (#776)", async () => {
    for (const game of ["mcserver", "arma3server"]) {
      const f = home(game);
      let held: Promise<void> | undefined;
      const plan = planOf(game, { rcon: 27020, actions: [...ACTIONS, "start", "stop"] });
      const a = agent(plan, f, PASSWORD, {}, { writing: async () => held });
      const socket = await a.open();
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      a.calls.length = 0;
      a.setPassword(randomBytes(20).toString("hex"));
      await a.later(0, () => expect(cycleOf(a.calls)).toEqual(["data-bot"]));
      const stop = socket.ask(ask("stop"));
      await new Promise((resolve) => setImmediate(resolve));
      expect(cycleOf(a.calls)).toEqual(["data-bot"]);
      release();
      expect(await stop).toMatchObject({ ok: true });
      expect(cycleOf(a.calls)).toEqual(["data-bot", "stop"]);
    }
  });

  it("leaves Minecraft's restart to systemd where stop and start aren't granted", async () => {
    const f = home("mcserver");
    const old = f.text();
    const a = agent(planOf("mcserver", { rcon: 27020 }), f, PASSWORD);
    const socket = await a.open();
    a.calls.length = 0;
    expect(await socket.ask(ask("restart"))).toMatchObject({ ok: true });
    expect(cycleOf(a.calls)).toEqual(["restart"]);
    expect(f.text()).toBe(old);
    expect((await socket.ask(command("list"))).error).toContain("a restart alone isn't enough");
  });

  it("says why RCON is off: no config yet, or an admin password that isn't OpsCrew's", async () => {
    const f = home("arkserver", { empty: true });
    const a = agent(planOf("arkserver", { rcon: 27020 }), f, PASSWORD);
    const socket = await a.open();
    expect(await stateOf(socket)).toEqual({
      protocol: "source",
      state: "off",
      reason: "no-config",
    });
    expect((await socket.ask(command("status"))).error).toContain("start the game once");
    mkdirSync(dirname(f.file), { recursive: true });
    writeFileSync(f.file, "[ServerSettings]\nServerAdminPassword=mine\n");
    a.game.state = "inactive";
    await a.later(61_000, () => {});
    await vi.waitFor(async () =>
      expect(await stateOf(socket)).toMatchObject({ state: "off", reason: "password-in-use" }),
    );
    expect(a.entries().filter((entry) => entry.action === "rcon-config")).toMatchObject([
      { outcome: "failed", reason: "no-config" },
      { outcome: "failed", reason: "password-in-use" },
    ]);
    expect(f.text()).toContain("ServerAdminPassword=mine");
  });

  it("without RCON takes the settings back, and console-command goes to the game's session", async () => {
    const f = home("mcserver");
    // Minecraft stores its properties while it runs, so both changes wait until it is stopped.
    const first = agent(planOf("mcserver", { rcon: 27020 }), f, PASSWORD);
    first.game.state = "inactive";
    await first.open();
    expect(f.text()).toContain("enable-rcon=true");
    const a = agent(planOf("mcserver", { controls: [] }), f, undefined);
    a.game.state = "inactive";
    const socket = await a.open();
    expect(socket.frames[0]?.rcon).toEqual({ state: "off" });
    expect(f.text()).toContain("enable-rcon=false");
    expect(f.text()).not.toContain(PASSWORD);
    a.game.state = "active";
    expect(await socket.ask(command("list"))).toMatchObject({ ok: true, delivery: "console" });
  });
});

describe("the agent of a console on the game's public port, or with a protocol of its own", () => {
  let udp: UdpSocket[] = [];
  afterEach(() => {
    for (const socket of udp) socket.close();
    udp = [];
  });
  /** A game on UDP that answers `reply` of each packet; it keeps none with the password. */
  async function udpGame(reply: (text: string) => string | undefined) {
    const socket = createSocket("udp4");
    udp.push(socket);
    const received: string[] = [];
    socket.on("message", (message, from) => {
      const text = message.subarray(4).toString("latin1");
      received.push(text.replaceAll(PASSWORD, "<password>"));
      const answer = reply(text);
      if (answer === undefined) return;
      const bytes = Buffer.concat([Buffer.alloc(4, 255), Buffer.from(answer)]);
      socket.send(bytes, from.port, from.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, LOOPBACK, resolve));
    return { port: socket.address().port, received };
  }
  /** The agent of `script` with a game that has read its settings. */
  async function ready(script: string, port: number, password: string | undefined = PASSWORD) {
    const f = home(script);
    const a = agent(planOf(script, { rcon: port }), f, password);
    a.game.state = "inactive";
    const socket = await a.open();
    Object.assign(a.game, { state: "active", start: RESTARTED });
    await a.later(11_000, () => {});
    await vi.waitFor(async () => expect((await stateOf(socket)).state).toBe("ready"));
    return { a, f, socket };
  }

  it("runs a command over UDP on the server alone, and shows no password", async () => {
    const { port, received } = await udpGame((text) =>
      text.startsWith("challenge") ? "challenge rcon 42\n" : `lrcon_password is "${PASSWORD}"`,
    );
    const { a, socket } = await ready("csserver", port);
    const reply = await socket.ask(command("rcon_password"));
    expect(reply).toMatchObject({ ok: true, delivery: "rcon", receipt: "answered" });
    expect(received).toEqual(["challenge rcon\n", 'rcon 42 "<password>" rcon_password']);
    expect(JSON.stringify([a.entries(), a.calls, socket.frames])).not.toContain(PASSWORD);
  });

  it("never sends a refused password again until the game has started again", async () => {
    const { port, received } = await udpGame((text) =>
      text.startsWith("challenge") ? "challenge rcon 42\n" : "lBad rcon_password.\n",
    );
    const { a, socket } = await ready("csserver", port);
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "login-refused" });
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "rcon-refused" });
    expect(received).toHaveLength(2);
    a.game.start = String(Number(RESTARTED) + 1);
    expect(await socket.ask(command("status"))).toMatchObject({ code: "login-refused" });
  });

  it("runs a command on FiveM, and never sends its refused password again (#666)", async () => {
    let answer: string | undefined = "print hostname: mine\n";
    const { port, received } = await udpGame(() => answer);
    const { a, f, socket } = await ready("fivemserver", port);
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true, receipt: "answered" });
    expect(received).toEqual(["rcon <password> status"]);
    expect(f.text()).toContain('hostname "mine"');
    answer = undefined;
    const silent = await socket.ask(command("status"));
    expect(silent).toMatchObject({ ok: false, receipt: "unknown", code: "timeout-after-send" });
    expect(silent.error).toContain("After several wrong passwords FiveM gives no answer");
    answer = "print Invalid password.\n";
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "login-refused" });
    expect(await socket.ask(command("status"))).toMatchObject({ ok: false, code: "rcon-refused" });
    expect(received).toHaveLength(3);
    expect(JSON.stringify([a.entries(), a.calls, socket.frames])).not.toContain(PASSWORD);
  }, 20_000);

  it("counts a command as unconfirmed when outsiders may have caused the refusal", async () => {
    for (const [script, answer] of [
      ["qwserver", "nBad rcon_password.\n"],
      ["xntserver", "n^1server denied rcon access to x\n"],
    ] as const) {
      const { port, received } = await udpGame((text) =>
        text === "getchallenge" ? "challenge AbCdEfGhIjK\0" : answer,
      );
      const { socket } = await ready(script, port);
      for (let i = 0; i < 2; i++) {
        const reply = await socket.ask(command("status"));
        expect(reply).toMatchObject({ ok: false, receipt: "unknown", code: "refused-or-limited" });
        expect(reply.error).toContain("most likely didn't run");
        expect(reply.error).toContain("never sends a command twice");
      }
      expect(received).toHaveLength(script === "qwserver" ? 2 : 4);
    }
  });

  it("looks before each command whether the game's log goes to another server", async () => {
    const { port, received } = await udpGame((text) =>
      text.startsWith("challenge") ? "challenge rcon 42\n" : "lok",
    );
    const { a, f, socket } = await ready("csserver", port);
    // The game started a minute ago, long after the settings were written.
    const old = new Date(Date.now() - 7_200_000);
    utimesSync(join(f.root, MARKER), old, old);
    a.game.start = String(MONOTONIC - 60_000_000);
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true });
    const clean = f.text();
    writeFileSync(f.file, `${clean}logaddress_add 192.0.2.1 7130\n`);
    const refused = await socket.ask(command("status"));
    expect(refused).toMatchObject({ ok: false, receipt: "none", code: "rcon-off" });
    expect(refused.error).toContain("sends that log to another server");
    expect(await stateOf(socket)).toMatchObject({ state: "off", reason: "remote-log" });

    // The line has gone, but the running game still follows it.
    writeFileSync(f.file, clean);
    expect(await socket.ask(command("status"))).toMatchObject({ code: "restart-needed" });
    a.game.start = RESTARTED;
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true });

    // A config nobody can check isn't a clean one, and neither is a check that fails.
    writeFileSync(f.file, `${clean}exec ../x.cfg\n`);
    const unread = await socket.ask(command("status"));
    expect(unread.error).toContain("couldn't read every config");
    expect(await stateOf(socket)).toMatchObject({ state: "off", reason: "log-unchecked" });
    expect(received.filter((text) => !text.startsWith("challenge"))).toHaveLength(2);
  });

  it("looks again after each start of a game that logs the password", async () => {
    const { a, f, socket } = await ready("csserver", 27015);
    writeFileSync(join(dirname(f.file), "autoexec.cfg"), "logaddress_add 192.0.2.1 7130\n");
    a.game.start = String(Number(RESTARTED) + 1);
    await a.later(11_000, () =>
      expect(a.entries().at(-1)).toMatchObject({ action: "rcon-config", reason: "remote-log" }),
    );
    expect(await stateOf(socket)).toMatchObject({ state: "off", reason: "remote-log" });
  });

  it("sends nothing to a UDP port another user of the server holds", async () => {
    const { port, received } = await udpGame(() => "print\nok");
    const { a, socket } = await ready("q3server", port);
    expect(await socket.ask(command("status"))).toMatchObject({ ok: true, reply: "ok" });
    a.kernel["/proc/net/udp"] = HEAD + tcpRow(port, OTHER_UID, "07");
    expect(await socket.ask(command("status"))).toMatchObject({ code: "rcon-port-taken" });
    a.kernel["/proc/net/udp"] = HEAD;
    expect(await socket.ask(command("status"))).toMatchObject({ code: "rcon-not-listening" });
    expect(received).toHaveLength(1);
  });

  it("says why a public console stays off: a password somebody set, or a log sent away", async () => {
    for (const [text, reason, words] of [
      ['rcon_password "mine"\n', "password-in-use", "already has an RCON password"],
      ["logaddress 192.0.2.1 7130\n", "remote-log", "sends that log to another server"],
    ] as const) {
      const f = home("csserver");
      writeFileSync(f.file, text);
      const socket = await agent(planOf("csserver", { rcon: 27015 }), f, PASSWORD).open();
      expect(await stateOf(socket)).toEqual({ protocol: "goldsrc", state: "off", reason });
      expect((await socket.ask(command("status"))).error).toContain(words);
      expect(f.text()).toBe(text);
    }
  });

  it("takes a connection Rust closes for a refused password, before and after the command", async () => {
    for (const after of [false, true]) {
      const { a, socket } = await ready("rustserver", 27020);
      const first = socket.ask(command("playerlist"));
      await vi.waitFor(() => expect(a.sockets).toHaveLength(2));
      expect(a.urls[1]).toBe(`ws://${LOOPBACK}:27020/${PASSWORD}`);
      const web = a.sockets[1];
      web?.emit("open");
      if (after) await vi.waitFor(() => expect(web?.frames).toHaveLength(1), 3000);
      web?.emit("close");
      expect((await first).code).toBe(after ? "closed-after-send" : "login-refused");
      const next = await socket.ask(command("playerlist"));
      expect(next).toMatchObject({ receipt: "none", code: "rcon-refused" });
      expect(next.error).toContain("as it does with a wrong password");
      expect(a.sockets).toHaveLength(2);
    }
  });

  it("says that a wrong password looks the same where 7 Days to Die is silent and Rust hangs up, and only there", async () => {
    const silent = createServer((socket) => socket.on("error", () => {}));
    servers.push(silent);
    await new Promise<void>((resolve) => silent.listen(0, LOOPBACK, resolve));
    const address = silent.address();
    const port = typeof address === "object" && address ? address.port : 0;
    for (const [script, more] of [
      ["sdtdserver", TELNET_SILENT],
      ["cssserver", ""],
    ] as const) {
      const { socket } = await ready(script, port);
      expect(await socket.ask(command("status"))).toMatchObject({
        receipt: "none",
        code: "login-timeout",
        error: `The game's RCON on port ${port} didn't answer the login. ${more}Check the game's console log. Nothing was sent to the game.`,
      });
    }

    const { a, socket } = await ready("rustserver", 27020);
    const reply = socket.ask(command("playerlist"));
    await vi.waitFor(() => expect(a.sockets).toHaveLength(2));
    a.sockets[1]?.emit("error", new Error("socket hang up"));
    expect(await reply).toMatchObject({
      receipt: "none",
      code: "unreachable",
      error: `The agent couldn't reach the game's RCON on port 27020. ${RUST_CLOSED}The game may still be starting. Nothing was sent to the game.`,
    });
  }, 40_000);

  it("reports a command the game says failed as failed, with the game's reason", async () => {
    const token = `${Buffer.from('{"pl":"APIToken"}').toString("base64")}.${"AB12".repeat(32)}`;
    const a = agent(planOf("sfserver", { rcon: 7777 }), { ...home("cssserver") }, token);
    const socket = await a.open();
    vi.spyOn(https, "request").mockImplementation(((
      _: unknown,
      onResponse: (response: EventEmitter) => void,
    ) => {
      const request = new EventEmitter();
      return Object.assign(request, {
        destroy: () => {},
        end: () => {
          const response = Object.assign(new EventEmitter(), { statusCode: 400 });
          onResponse(response);
          const body = { errorCode: "wrong", errorMessage: `No such command ${token}` };
          response.emit("data", Buffer.from(JSON.stringify(body)));
          response.emit("end");
        },
      });
    }) as never);
    const reply = await socket.ask(command("nope"));
    vi.restoreAllMocks();
    expect(reply).toMatchObject({
      ok: false,
      delivery: "rcon",
      receipt: "answered",
      code: "command-failed",
    });
    expect(reply.error).toContain("The game says that the command failed: wrong: No such command");
    expect(a.entries().at(-1)).toMatchObject({ outcome: "failed", code: "command-failed" });
    expect(JSON.stringify([a.entries(), socket.frames])).not.toContain(token);
  });

  it("waits for the token of a game that makes it itself, and writes nothing", async () => {
    const f = { ...home("cssserver") };
    const token = `${Buffer.from('{"pl":"APIToken"}').toString("base64")}.${"AB12".repeat(32)}`;
    const a = agent(planOf("sfserver", { rcon: 7777 }), f, undefined);
    const socket = await a.open();
    expect(await stateOf(socket)).toEqual({
      protocol: "satisfactory",
      state: "off",
      reason: "no-token",
    });
    const early = await socket.ask(command("server.SaveGame"));
    expect(early.error).toContain("server.GenerateAPIToken");
    expect(early.error).toContain("opscrew values set RCON_PASSWORD");
    a.setPassword(token);
    await a.later(0, () => {});
    expect(await stateOf(socket)).toEqual({ protocol: "satisfactory", state: "ready" });
    a.kernel["/proc/net/tcp"] = HEAD;
    expect(await socket.ask(command("quit"))).toMatchObject({ code: "rcon-not-listening" });
    expect(a.calls.some((call) => call.includes(DATA_HELPER))).toBe(false);
    expect(existsSync(join(f.root, MARKER))).toBe(false);
    expect(JSON.stringify([a.entries(), a.calls, socket.frames])).not.toContain(token);
  });
});

describe("the bounds and the script", () => {
  it("carry the plan's own game alone, and no script takes another shape", () => {
    const text = boundsOf(planOf("mcserver", { rcon: 25575 }));
    const bounds = JSON.parse(text);
    expect(bounds).toMatchObject({ schemaVersion: 3, console: "rcon" });
    expect(bounds.rcon).toEqual({
      port: 25575,
      passwordVar: "RCON_PASSWORD",
      protocol: "source",
      game: { writes: gameOf("mcserver").writes, whenStopped: true },
    });
    const start = (b: object) => {
      const json = JSON.stringify(b);
      return () =>
        native.createAgent({
          env: {
            OPSCREW_GAME_APP: "bot",
            OPSCREW_GAME_USER: "gamesrv-bot",
            OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(json),
            OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
          },
          read: () => json,
        });
    };
    expect(start(bounds)).not.toThrow();
    const [write] = bounds.rcon.game.writes;
    for (const rcon of [
      { ...bounds.rcon, port: 0 },
      { ...bounds.rcon, protocol: "http" },
      { ...bounds.rcon, game: { writes: [write], token: true } },
      { ...bounds.rcon, dialect: "arma-reforger" },
      { ...bounds.rcon, game: undefined },
      { ...bounds.rcon, game: { writes: [] } },
      { ...bounds.rcon, game: { writes: [{ ...write, file: "../server.properties" }] } },
      { ...bounds.rcon, game: { writes: [{ ...write, file: "/etc/passwd" }] } },
      { ...bounds.rcon, game: { writes: [{ ...write, root: "etc" }] } },
      { ...bounds.rcon, game: { writes: [{ ...write, format: "shell" }] } },
    ]) {
      expect(start({ ...bounds, rcon }), JSON.stringify(rcon)).toThrow("Invalid game data");
    }
    expect(start({ ...bounds, console: "linuxgsm" })).toThrow("Invalid game data");
  });

  it("fits the host step's 512 KiB, parses, and never names the console's helper", () => {
    const plan = planOf("cs2server", { rcon: 27015 });
    const agentPart = plan.gameServer?.agent;
    const full = DeployPlanSchema.parse({
      ...plan,
      gameServer: {
        ...plan.gameServer,
        agent: {
          ...agentPart,
          allowedActions: [...(agentPart?.allowedActions ?? []), "config-edit"],
          writableConfigs: [
            {
              path: "game/csgo/cfg/cs2server.cfg",
              format: "cvars",
              fields: [
                { pointer: "/hostname", type: "string", maxLength: 64, access: "read-write" },
              ],
            },
          ],
          query: { protocol: "a2s", port: 27015 },
          controls: [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }],
        },
      },
    });
    const script = renderNativeGameAgentScript(full);
    expect(Buffer.byteLength(script)).toBeLessThan(524288);
    expect(script).not.toContain("opscrew-linuxgsm-send-");
    const file = join(dir, "full.mjs");
    writeFileSync(file, script);
    expect(spawnSync(process.execPath, ["--check", file], { encoding: "utf8" }).stderr).toBe("");
  });

  it("a game with a token has no file to write, and nothing to take back", () => {
    const on = JSON.parse(boundsOf(planOf("sfserver", { rcon: 7777 })));
    expect(on.rcon.game).toEqual({ writes: [], token: true });
    const off = planOf("sfserver", { controls: [] });
    expect(JSON.parse(boundsOf(off)).rconOff).toBeUndefined();
    expect(renderNativeGameAgentScript(off)).not.toContain("OpsCrewGameRcon");
  });

  it("the approval says that a console is on the public port, and what a leaked password does", () => {
    const publicOnes = Object.keys(LINUXGSM_RCON_GAMES).filter(
      (script) => gameOf(script).port === "public",
    );
    expect(publicOnes).toHaveLength(34);
    for (const script of Object.keys(LINUXGSM_RCON_GAMES)) {
      const text = gameAgentApprovalNote(planOf(script, { rcon: RCON_PORT(script) })) ?? "";
      const isPublic = publicOnes.includes(script);
      const reachable = isPublic || script === "cod4server";
      expect(text.includes("from anywhere on the internet"), script).toBe(reachable);
      expect(text.includes("the firewall is what keeps it private"), script).toBe(
        !reachable && gameOf(script).writes.every((write) => write.address === undefined),
      );
      if (!isPublic || script === "sfserver") continue;
      expect(text, script).toContain(
        "The console listens on the game's own public port, 27015/UDP, which players reach from the internet, so no firewall rule can keep it private",
      );
      expect(text, script).toContain("32 random letters and digits");
      expect(text, script).toMatch(
        /(Any other password|A password) already there (that OpsCrew didn't write )?stays/,
      );
      expect(text, script).toMatch(/The game takes (the password|with each command a hash)/);
    }
    const note = (script: string) =>
      gameAgentApprovalNote(planOf(script, { rcon: RCON_PORT(script) })) ?? "";
    // CoD4x: the agent's port is TCP, and the password works over UDP on the players' port (#637).
    expect(note("cod4server")).toContain("source over TCP on port 27015");
    expect(note("cod4server")).toContain(
      "the game takes the same password over UDP on its own public port, 27015/UDP, which players reach from the internet, so no firewall rule can keep the console private",
    );
    expect(note("cod4server")).toContain("readable in each command");
    expect(boundsOf(planOf("cod4server", { rcon: 27015 }))).not.toContain("alsoPublic");
    expect(note("csserver")).toContain("logaddress or logaddress_add");
    expect(note("csserver")).toContain("a plugin, the mod's own files");
    expect(note("csserver")).toContain("more than 32 configs, or one over 1 MiB");
    expect(note("csserver")).toContain("also after the agent itself restarts");
    expect(note("fivemserver")).toContain("it is OpsCrew that opens it to the internet");
    expect(note("fivemserver")).not.toContain("LinuxGSM's install usually turns this console on");
    expect(note("q3server")).toContain("LinuxGSM's install usually turns this console on");
    expect(note("qwserver")).toContain("send again within a minute");
    expect(note("xntserver")).toContain("that works once");
    expect(note("sfserver")).toContain("open to the internet with or without OpsCrew");
    expect(note("sfserver")).toContain("server.InvalidateAPITokens");
    expect(note("rustserver")).toContain("read it in the process list");
    expect(note("sdtdserver")).toContain("The game takes the password readable");
  });

  it("needs the helper for the game's files", () => {
    const plan = planOf("cssserver", { rcon: 27015, actions: ["status", "console-command"] });
    expect(() => checkGameServerAgent(plan)).toThrow("needs world-backup or config-edit");
  });

  it("the approval names the files, the reach and what a leaked token or password can do", () => {
    const note = (script: string) =>
      gameAgentApprovalNote(planOf(script, { rcon: RCON_PORT(script) })) ?? "";
    expect(note("cssserver")).toContain("serverfiles/cstrike/cfg/cssserver.cfg");
    expect(note("cssserver")).toContain("the firewall is what keeps it private");
    expect(note("cssserver")).toContain("a leaked agent token can run any RCON command");
    expect(note("sbserver")).toContain("on the server's loopback address alone");
    expect(note("sbserver")).toContain("only while the game is stopped");
    expect(note("arkserver")).toContain("the one players become admins with");
    expect(note("arkserver")).toContain("looks like LinuxGSM's own");
    expect(note("fctrserver")).toContain("read it in the process list");
    expect(note("pwserver")).toContain("deprecated its RCON");
    for (const script of Object.keys(LINUXGSM_RCON_GAMES)) {
      expect(note(script)).toContain("hasn't tried this game's RCON on a live server yet");
    }
  });
});

describe("bare-metal dialect helpers (findings 8, 9, 10, 11)", () => {
  it("allows rcon-banlist with bans.remove granted alone (without bans.list) and reads > 64 KiB banned-players.json (findings 8, 11)", async () => {
    const plan = DeployPlanSchema.parse({
      ...noWebProcessPlan({ provider: "own" }),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "mcserver" },
        agent: {
          enabled: true,
          console: "rcon",
          allowedActions: ["status", "restart", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
          rcon: {
            port: 25575,
            passwordVar: "RCON_PASSWORD",
            protocol: "source",
            dialect: "minecraft-java",
          },
          controls: [{ id: "bans.remove", version: 1, handler: "bans.remove" }],
        },
      },
    });
    const mod = await load(plan, "mc-unban-only.mjs");
    const bounds = JSON.parse(boundsOf(plan));
    const f = home("mcserver");
    // 500 ban entries (> 64 KiB, well under 1 MiB) to verify no 64 KiB truncation.
    const bigBans = JSON.stringify(
      Array.from({ length: 500 }, (_, i) => ({
        uuid: `550e8400-e29b-41d4-a716-${String(i + 1).padStart(12, "0")}`,
        name: `Banned_${i + 1}`,
        created: "2026-12-26 10:00:00 +0000",
        source: "Rcon",
        expires: "forever",
        reason: "Banned by an operator.",
      })),
    );
    expect(Buffer.byteLength(bigBans, "utf8")).toBeGreaterThan(65_536);
    writeFileSync(join(f.data, "banned-players.json"), bigBans);

    const res = mod.runData(f.env, bounds, "--data", { action: "rcon-banlist" });
    expect(res).toEqual({ ok: true, text: bigBans });

    // Refuses rcon-banlist when neither bans.list nor bans.remove is granted.
    const noBanBounds = {
      ...bounds,
      controls: [{ id: "players.list", version: 1, handler: "players.list" }],
    };
    expect(() => mod.runData(f.env, noBanBounds, "--data", { action: "rcon-banlist" })).toThrow();

    // The agent script passes a 2 MiB maxBuffer for rcon-banlist so 1 MiB files aren't cut at 64 KiB.
    const script = renderNativeGameAgentScript(plan);
    expect(script).toContain('dataHelper({ action: "rcon-banlist" }, 5000, 2 * 1024 * 1024)');
  });

  it("masks only known secrets before dialect parsing so key: x / key=1 names parse and are redacted afterwards (findings 9, 10)", () => {
    const rustPlan = DeployPlanSchema.parse({
      ...noWebProcessPlan({ provider: "own" }),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "rustserver" },
        agent: {
          enabled: true,
          console: "rcon",
          allowedActions: ["status", "restart", "world-backup"],
          worldDir: "world",
          backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
          rcon: {
            port: 28016,
            passwordVar: "RCON_PASSWORD",
            protocol: "webrcon",
            dialect: "rust",
          },
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
      },
    });
    const script = renderNativeGameAgentScript(rustPlan);
    // dialectAdapter raises Rust's WebRCON answer cap above 16 KiB and masks only known passwords/tokens.
    expect(script).toContain('const maxAnswerBytes = protocol === "webrcon" ? 131072 : 65536;');
    expect(script).not.toContain("const mask = (text) => redact(text, current?.token);");
    expect(script).toContain("redact: (text) => redact(text, current?.token)");
  });

  it("embeds only the game's own dialect fragment in native agents, none without a dialect, and stays under 512 KiB (T9138)", () => {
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

    // Native agents without a dialect (both non-RCON controls and LinuxGSM console: rcon) embed zero dialects.
    const noDialectPlans: readonly [string, DeployPlan][] = [
      [
        "vhserver (controls, no rcon)",
        DeployPlanSchema.parse({
          ...noWebProcessPlan({ provider: "own" }),
          gameServer: {
            runtime: "linuxgsm",
            linuxgsm: { serverScript: "vhserver" },
            agent: {
              enabled: true,
              console: "linuxgsm",
              allowedActions: ["status", "restart"],
              controls: [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }],
            },
          },
        }),
      ],
      ["cs2server (console: rcon, no dialect)", planOf("cs2server", { rcon: 27015 })],
    ];
    for (const [label, plan] of noDialectPlans) {
      const script = renderNativeGameAgentScript(plan);
      expect(script, label).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
      expect(Buffer.byteLength(script, "utf8"), label).toBeLessThan(524288);
      for (const id of dialectIds) {
        expect(script, `${label} must not embed ${id}`).not.toContain(
          GAME_RCON_DIALECT_SCRIPTS[id]?.trimEnd() ?? "",
        );
        for (const marker of markers[id]) {
          expect(script, `${label} must not contain ${id}:${marker}`).not.toContain(marker);
        }
      }
    }

    // One native agent per dialect: embeds ONLY its own dialect fragment, no other dialect's code,
    // and fits under 512 KiB even with typed config grants, query, startScript and LinuxGSM RCON.
    for (const id of dialectIds) {
      const spec: GameRconDialect = GAME_RCON_DIALECTS[id];
      const serverScript = spec.nativeServerScripts?.[0];
      expect(serverScript, id).toBeDefined();
      const usesLinuxGsmRcon = serverScript !== undefined && serverScript in LINUXGSM_RCON_GAMES;
      const plan = DeployPlanSchema.parse({
        ...noWebProcessPlan({ provider: "own" }),
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: {
            serverScript: serverScript ?? "armarserver",
            startScript: { path: "scripts/prepare.sh", files: ["scripts/data.txt"] },
          },
          agent: {
            enabled: true,
            console: usesLinuxGsmRcon ? "rcon" : "linuxgsm",
            allowedActions: ["status", "restart", "config-edit", "world-backup", "game-update"],
            worldDir: "world",
            backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
            updateLimits: { requireBackupFirst: true, minIntervalSeconds: 600, minFreeDiskMb: 100 },
            writableConfigs: [
              {
                path: "config.json",
                format: "json",
                fields: [{ pointer: "/name", type: "string", maxLength: 64, access: "read-write" }],
              },
            ],
            query: { protocol: "a2s", port: 27015 },
            rcon: {
              port: 25575,
              passwordVar: "RCON_PASSWORD",
              protocol: spec.protocol,
              dialect: id,
            },
            controls: [{ id: "players.list", version: 1, handler: "players.list" }],
          },
        },
      });
      const script = renderNativeGameAgentScript(plan);
      expect(script, id).toContain(GAME_CONTROLS_SCRIPT.trimEnd());
      expect(script, id).toContain(GAME_RCON_DIALECT_SCRIPTS[id]?.trimEnd() ?? "");
      expect(Buffer.byteLength(script, "utf8"), id).toBeLessThan(524288);
      for (const other of dialectIds) {
        if (other === id) continue;
        expect(script, `${id} must not embed ${other}`).not.toContain(
          GAME_RCON_DIALECT_SCRIPTS[other]?.trimEnd() ?? "",
        );
        for (const marker of markers[other]) {
          expect(script, `${id} must not contain ${other}:${marker}`).not.toContain(marker);
        }
      }
      const file = join(dir, `dialect-${id}.mjs`);
      writeFileSync(file, script);
      expect(spawnSync(process.execPath, ["--check", file], { encoding: "utf8" }).stderr, id).toBe(
        "",
      );
    }
  });

  it("routes zeroId native source dialects (Conan Exiles, Palworld) through GAME_RCON.runCommand with zeroId: true (T9135, T9136)", () => {
    for (const [scriptName, dialect] of [
      ["ceserver", "conan"],
      ["pwserver", "palworld"],
    ] as const) {
      const plan = DeployPlanSchema.parse({
        ...noWebProcessPlan({ provider: "own" }),
        gameServer: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: scriptName },
          agent: {
            enabled: true,
            console: "rcon",
            allowedActions: ["status", "restart", "world-backup"],
            worldDir: "world",
            backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
            rcon: {
              port: 25575,
              passwordVar: "RCON_PASSWORD",
              protocol: "source",
              dialect,
            },
            controls: [{ id: "players.list", version: 1, handler: "players.list" }],
          },
        },
      });
      const rendered = renderNativeGameAgentScript(plan);
      expect(rendered, dialect).toContain(
        'if ((protocol === "source" && rconGame.zeroId !== true) || protocol === "bercon")',
      );
      expect(rendered, dialect).toContain("zeroId: rconGame.zeroId === true");
    }
  });
});
