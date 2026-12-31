import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket as createUdpSocket, type Socket as UdpSocket } from "node:dgram";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeAgentFiles } from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  GAME_CONFIG_FORMAT_EXTENSIONS,
  GAME_CONFIG_FORMATS,
  GAME_CONFIG_LIMITS,
  gameConfigTakesBooleanText,
} from "@opscrew/plan-schema";
import {
  GAME_CONFIG_SCRIPT,
  GAME_QUERY_SCRIPT,
  GameQuerySampleSchema,
} from "@opscrew/server-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { keyInConsole } from "../__fixtures__/key-in-console";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { FORMAT_FILES, FORMAT_SECRETS } from "./__fixtures__/game-config-formats";
import { checkGameServerAgent, renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

const dir = mkdtempSync(join(tmpdir(), "opscrew-native-agent-"));
const endpoint = "wss://dashboard.example.com/game-agent";
const token = () => `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
const credentials = (value: string, url = endpoint) =>
  `OPSCREW_GAME_AGENT_URL=${url}\nOPSCREW_GAME_AGENT_TOKEN=${value}\n`;
let createAgent: (input: object) => () => void;
let read: (path: string, credentials: boolean) => string;
let readKernelFile: (path: string, limit?: number) => string;
let runData: (env: object, bounds: object, mode: string, input?: object) => Record<string, string>;
const dataBounds = {
  allowedActions: ["world-backup", "game-update", "config-edit"],
  writableConfigs: [{ path: "server.cfg", allowedKeys: ["name"] }],
  worldDir: "world",
  backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
  updateLimits: {
    requireBackupFirst: true,
    minIntervalSeconds: 600,
    minFreeDiskMb: 100,
    buildMarkerPath: "version.txt",
  },
};

// Exercise the exact generated module, injecting only I/O. No network or real sudo.
beforeAll(async () => {
  const script = renderNativeGameAgentScript();
  const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
  expect(main).toBeGreaterThan(0);
  expect(script).not.toMatch(/docker|\.sock|shell: true|eval\(/i);
  const file = join(dir, "agent.mjs");
  writeFileSync(
    file,
    `${script.slice(0, main)}export { createAgent, read, readKernelFile, runData };\n`,
  );
  ({ createAgent, read, readKernelFile, runData } = await import(pathToFileURL(file).href));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(
  actions = ["status", "start", "stop", "restart", "console-command", "console-stream"],
  options: {
    create?: typeof createAgent;
    bounds?: string;
    now?: () => number;
    readKernel?: (file: string) => string;
  } = {},
) {
  const plan = DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: { enabled: true, console: "linuxgsm", ...dataBounds, allowedActions: actions },
    },
  });
  const agentToken = token();
  const files = {
    bounds: options.bounds ?? renderGameAgentBounds(plan)?.content ?? "",
    credentials: credentials(agentToken),
  };
  const audit = vi.fn();
  const execute = vi.fn(
    async (_path: string, _args: string[], _timeout: number, _stdin?: string) => ({
      code: 0,
      stdout: "active\n",
    }),
  );
  const sockets: Socket[] = [];
  class Socket extends EventEmitter {
    bufferedAmount = 0;
    frames: Record<string, unknown>[] = [];
    terminate = vi.fn();
    constructor(
      readonly url: string,
      readonly opts: object,
    ) {
      super();
      sockets.push(this);
    }
    send(raw: string) {
      this.frames.push(JSON.parse(raw));
    }
    async ask(action: string, extra = {}) {
      const handle = this.listeners("message")[0];
      await handle?.(
        Buffer.from(JSON.stringify({ requestId: "request-1", action, ...extra })),
        false,
      );
      return this.frames.at(-1);
    }
  }
  const tick = (options.create ?? createAgent)({
    env: {
      OPSCREW_GAME_APP: "bot",
      OPSCREW_GAME_USER: "gamesrv-bot",
      OPSCREW_GAME_BOUNDS_FILE: "bounds",
      OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(files.bounds),
      OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
      OPSCREW_GAME_AUDIT_LOG: "audit",
    },
    read: (key: keyof typeof files) => files[key],
    audit,
    execute,
    WebSocket: Socket,
    now: options.now,
    // Never this computer's own processes.
    readKernel:
      options.readKernel ??
      (() => {
        throw new Error("no such file");
      }),
  });
  function open() {
    tick();
    const socket = sockets.at(-1);
    if (!socket) throw new Error("No connection.");
    socket.emit("open");
    return socket;
  }
  return { agentToken, files, tick, sockets, execute, audit, open };
}

describe("native LinuxGSM action agent (#381)", () => {
  function folders() {
    const root = mkdtempSync(join(dir, "game-"));
    const data = join(root, "serverfiles");
    const backups = join(root, "game-backups");
    mkdirSync(join(data, "world"), { recursive: true });
    mkdirSync(backups);
    writeFileSync(join(data, "world", "save"), "original");
    writeFileSync(join(data, "server.cfg"), "name=old\nother=preserved\n");
    writeFileSync(join(data, "version.txt"), "build1");
    const env = { OPSCREW_GAME_DATA_ROOT: data, OPSCREW_GAME_BACKUPS_ROOT: backups };
    return { data, backups, env };
  }
  it("edits only approved key/value pairs without sending file contents back", () => {
    const { data, env } = folders();
    const request = { action: "config-edit", path: "server.cfg", updates: { name: "new" } };
    expect(runData(env, dataBounds, "--data", request)).toEqual({ ok: true });
    for (const invalid of [
      { updates: { other: "bad" } },
      { updates: { name: "first\nother=bad" } },
      { path: "../server.cfg" },
      { path: "config.json" },
    ]) {
      expect(() => runData(env, dataBounds, "--data", { ...request, ...invalid })).toThrow();
    }
    expect(() =>
      runData(env, { ...dataBounds, allowedActions: ["world-backup"] }, "--data", request),
    ).toThrow();
    expect(readFileSync(join(data, "server.cfg"), "utf8")).toBe("name=new\nother=preserved\n");
  });
  it("refuses values that would break the line or expand, too long or not text, and writes nothing", async () => {
    const { data, env } = folders();
    const request = { action: "config-edit", path: "server.cfg" };
    const refused = [
      "$(x)",
      "$HOME",
      "a`b",
      "a\nb",
      "a\rb",
      "a\tb",
      "a\u2028b",
      "a\u2029b",
      "a\\",
      "x; sv_cheats 1",
    ];
    const notText = [Number.NaN, Number.POSITIVE_INFINITY, true, null, ["a"], { a: 1 }];
    for (const value of [...refused, "x".repeat(1025), ...notText]) {
      expect(
        () => runData(env, dataBounds, "--data", { ...request, updates: { name: value } }),
        String(value),
      ).toThrow();
    }
    expect(readFileSync(join(data, "server.cfg"), "utf8")).toBe("name=old\nother=preserved\n");
    const s = setup(dataBounds.allowedActions);
    const socket = s.open();
    for (const value of [...refused, ...notText]) {
      const reply = await socket.ask("config-edit", {
        path: "server.cfg",
        updates: { name: value },
      });
      expect(reply, String(value)).toMatchObject({ ok: false });
      expect(String(reply?.error)).toContain("without control characters, $, ` or ;");
    }
    expect(s.execute).not.toHaveBeenCalled();
  });
  it("follows the rules of INI values in an .ini file", async () => {
    const { data, env } = folders();
    const bounds = {
      ...dataBounds,
      writableConfigs: [{ path: "Game.ini", allowedKeys: ["Name"] }],
    };
    const send = (text: string, value: string) => {
      writeFileSync(join(data, "Game.ini"), text);
      const request = { action: "config-edit", path: "Game.ini", updates: { Name: value } };
      return runData(env, bounds, "--data", request);
    };
    const plain = "[S]\nName=old\nOther=1\n";
    for (const [text, value] of [
      ...["{", "}", "a{b}", "x\\", "a|[S]", "a|b=c"].map((one) => [plain, one] as const),
      ["[S]\nName=old\nX={\nOther=1\n}\n", "new"],
      ["[S]\n; {\nName=old\n", "new"],
    ] as const) {
      expect(() => send(text, value), JSON.stringify([text, value])).toThrow();
      expect(readFileSync(join(data, "Game.ini"), "utf8")).toBe(text);
    }
    expect(send('[S]\nName=old\nX={1}\nY="{"\n', "[EU] A | B")).toEqual({ ok: true });
    expect(readFileSync(join(data, "Game.ini"), "utf8")).toBe(
      '[S]\nName=[EU] A | B\nX={1}\nY="{"\n',
    );
  });
  it("still sets plain values and finite numbers, MOTD punctuation included", () => {
    const { data, env } = folders();
    const motd = "Welcome! Ready? Rules: no griefing, be kind - see /rules (v2.1)_ok";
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
      expect(
        runData(env, dataBounds, "--data", {
          action: "config-edit",
          path: "server.cfg",
          updates: { name: value },
        }),
      ).toEqual({ ok: true });
      expect(readFileSync(join(data, "server.cfg"), "utf8")).toBe(
        `name=${written}\nother=preserved\n`,
      );
    }
  });
  it("refuses bounds with a typed entry in the legacy-mode script (feature 089)", () => {
    const { env } = folders();
    const plan = DeployPlanSchema.parse({
      ...noWebProcessPlan({ provider: "own" }),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: {
          enabled: true,
          console: "linuxgsm",
          ...dataBounds,
          writableConfigs: [
            {
              path: "server.json",
              format: "json",
              fields: [{ pointer: "/game/maxPlayers", type: "integer", min: 1, max: 64 }],
            },
          ],
        },
      },
    });
    expect(() => checkGameServerAgent(plan)).not.toThrow();
    const bounds = JSON.parse(renderGameAgentBounds(plan)?.content ?? "");
    expect(() =>
      runData(env, bounds, "--data", {
        action: "config-edit",
        path: "server.json",
        updates: { maxPlayers: "10" },
      }),
    ).toThrow("Invalid game data or action bounds.");
  });

  it("refuses bounds granting LinuxGSM's own config files", () => {
    const { env } = folders();
    for (const path of [
      "config-lgsm/x/common.cfg",
      "lgsm/config-lgsm/x/x.cfg",
      "LGSM/x.cfg",
      "secrets-common.cfg",
      "sub/Secrets-x.cfg",
      ".tmux.conf",
      ".config/tmux/tmux.conf",
      ".config/environment.d/game.conf",
      ".config/systemd/user/game.conf",
      ".config/pip/pip.conf",
      ".pip/pip.conf",
      ".config/pip.conf",
      ".config/containers/a.conf",
      ".config/user-tmpfiles.d/a.conf",
      ".gnupg/gpg.conf",
    ]) {
      const bounds = { ...dataBounds, writableConfigs: [{ path, allowedKeys: ["name"] }] };
      expect(
        () =>
          runData(env, bounds, "--data", {
            action: "config-edit",
            path,
            updates: { name: "new" },
          }),
        path,
      ).toThrow("Invalid game data or action bounds.");
    }
  });
  it("still grants a game's config inside a dot-folder", () => {
    const { data, env } = folders();
    for (const path of [
      ".klei/DoNotStarveTogether/Cluster_1/cluster.ini",
      ".config/unity3d/Company/Game/prefs.txt",
    ]) {
      mkdirSync(join(data, ...path.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(data, path), "name=old\n");
      const bounds = { ...dataBounds, writableConfigs: [{ path, allowedKeys: ["name"] }] };
      expect(
        runData(env, bounds, "--data", { action: "config-edit", path, updates: { name: "new" } }),
      ).toEqual({ ok: true });
      expect(readFileSync(join(data, path), "utf8")).toBe("name=new\n");
    }
  });
  it("refuses bounds naming LinuxGSM's own file as the build marker", () => {
    const { backups, env } = folders();
    for (const marker of [
      "config-lgsm/x/common.cfg",
      "lgsm/config-lgsm/x/x.cfg",
      "secrets-common.cfg",
      ".tmux.conf",
      ".config/tmux/tmux.conf",
    ]) {
      const bounds = {
        ...dataBounds,
        updateLimits: { ...dataBounds.updateLimits, buildMarkerPath: marker },
      };
      for (const mode of ["--backup-before-update", "--build-after-update"]) {
        expect(() => runData(env, bounds, mode), marker).toThrow(
          "Invalid game data or action bounds.",
        );
      }
    }
    expect(readdirSync(backups)).toEqual([]);
  });
  it("isolates and rotates world copies, verifies disk budgets and fingerprints updates", () => {
    const { data, backups, env } = folders();
    const before = runData(env, dataBounds, "--backup-before-update");
    expect(before.backupId).toMatch(/^world-/);
    expect(before.buildBefore).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(readFileSync(join(backups, "copies", before.backupId ?? "", "save"), "utf8")).toBe(
      "original",
    );
    writeFileSync(join(data, "version.txt"), "build2");
    expect(runData(env, dataBounds, "--build-after-update").buildAfter).not.toBe(
      before.buildBefore,
    );
    const copy = runData(env, dataBounds, "--data", { action: "world-backup" });
    expect(readdirSync(join(backups, "copies"))).toEqual([copy.backupId]);
    for (const change of [{ requireBackupFirst: false }, { minFreeDiskMb: 2 ** 42 }]) {
      expect(() =>
        runData(
          env,
          { ...dataBounds, updateLimits: { ...dataBounds.updateLimits, ...change } },
          "--backup-before-update",
        ),
      ).toThrow();
    }
    expect(readFileSync(join(data, "world", "save"), "utf8")).toBe("original");
  });
  it.skipIf(process.platform === "win32")(
    "refuses a symlink at any level of the world or backup path",
    () => {
      const { data, backups, env } = folders();
      const link = join(data, "world", "external");
      symlinkSync(backups, link);
      expect(() => runData(env, dataBounds, "--backup-before-update")).toThrow();
      rmSync(link);
      const other = folders();
      symlinkSync(other.data, join(other.backups, "copies"));
      expect(() => runData(other.env, dataBounds, "--backup-before-update")).toThrow();
      rmSync(join(data, "server.cfg"));
      symlinkSync(join(data, "version.txt"), join(data, "server.cfg"));
      expect(() =>
        runData(env, dataBounds, "--data", {
          action: "config-edit",
          path: "server.cfg",
          updates: { name: "new" },
        }),
      ).toThrow();
      expect(readFileSync(join(data, "version.txt"), "utf8")).toBe("build1");
    },
  );
  it("allows a required pre-update backup without granting standalone backup or general data access", () => {
    const { env } = folders();
    const updateOnly = { ...dataBounds, allowedActions: ["game-update"] };
    expect(() => runData(env, updateOnly, "--data", { action: "world-backup" })).toThrow();
    expect(() => runData(env, updateOnly, "--data", { action: "game-update" })).toThrow();
    expect(() =>
      runData(env, { ...dataBounds, allowedActions: ["world-backup"] }, "--backup-before-update"),
    ).toThrow();
    expect(runData(env, updateOnly, "--backup-before-update")).toMatchObject({ ok: true });
  });
  it("rejects unapproved keys before invoking a helper and drops untrusted helper output", async () => {
    const s = setup(dataBounds.allowedActions);
    const socket = s.open();
    expect(
      await socket.ask("config-edit", { path: "server.cfg", updates: { other: "bad" } }),
    ).toMatchObject({ ok: false });
    expect(s.execute).not.toHaveBeenCalled();
    s.execute.mockResolvedValueOnce({
      code: 0,
      stdout: JSON.stringify({ ok: true, backupId: s.agentToken }),
    });
    expect(await socket.ask("world-backup")).toMatchObject({ ok: false });
    expect(JSON.stringify([s.audit.mock.calls, socket.frames])).not.toContain(s.agentToken);
  });
  it("preserves a validated pre-update backup ID in a failed result even if the second helper never replies", async () => {
    const s = setup(["game-update"]);
    const socket = s.open();
    const backupId = "world-2026-10-01T12-00-00-000Z-0123456789ab";
    const before = {
      ok: true,
      backupId,
      buildBefore: `sha256:${sha256Hex("before")}`,
      extra: "private-output",
    };
    for (const [code, stdout] of [
      [1, JSON.stringify(before)],
      [0, `${JSON.stringify(before)}\nprivate-output`],
    ] as const) {
      s.execute.mockResolvedValueOnce({ code, stdout });
      expect(await socket.ask("game-update")).toEqual({
        type: "result",
        requestId: "request-1",
        ok: false,
        error: expect.any(String),
        backupId,
      });
    }
    s.execute.mockResolvedValueOnce({
      code: 1,
      stdout: JSON.stringify({ ...before, backupId: "private-output" }),
    });
    expect(await socket.ask("game-update")).not.toHaveProperty("backupId");
    expect(JSON.stringify([s.audit.mock.calls, socket.frames])).not.toContain("private-output");
  });
  it("says why Steam refused an update, only for a game with a Steam login (#636)", async () => {
    const renderFor = (serverScript: string) =>
      renderNativeGameAgentScript(
        DeployPlanSchema.parse({
          ...noWebProcessPlan({ provider: "own" }),
          gameServer: {
            runtime: "linuxgsm",
            linuxgsm: { serverScript },
            agent: {
              enabled: true,
              console: "linuxgsm",
              ...dataBounds,
              allowedActions: ["game-update"],
            },
          },
        }),
      );
    const script = renderFor("arma3server");
    expect(renderFor("armarserver")).not.toMatch(/steam(?!account)/i);
    const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
    const file = join(dir, "steam-agent.mjs");
    writeFileSync(file, `${script.slice(0, main)}export { createAgent };\n`);
    const steam = await import(pathToFileURL(file).href);
    const s = setup(["game-update"], { create: steam.createAgent });
    const socket = s.open();
    const backupId = "world-2026-10-01T12-00-00-000Z-0123456789ab";
    const before = { ok: true, backupId, buildBefore: `sha256:${sha256Hex("before")}` };
    const answer = async (why: unknown) => {
      s.execute.mockResolvedValueOnce({
        code: 1,
        stdout: [before, { ok: false, steam: why }].map((part) => JSON.stringify(part)).join("\n"),
      });
      return socket.ask("game-update");
    };
    const why = "Steam asks for a Steam Guard code for the game's Steam account.";
    expect(await answer(why)).toEqual({
      type: "result",
      requestId: "request-1",
      ok: false,
      error: why,
      backupId,
    });
    expect(s.audit.mock.calls.at(-1)?.[1]).toMatchObject({ outcome: "failed", backupId });
    // Anything but the helper's own plain words gets the usual message.
    for (const odd of ["two\nlines", "x".repeat(601), 7]) {
      expect(await answer(odd)).toMatchObject({
        error: expect.stringContaining("The game data action failed."),
      });
    }
  });
  it("uses fixed data commands, audits backup and builds even when the updater fails, and never logs values", async () => {
    const s = setup(dataBounds.allowedActions);
    const socket = s.open();
    const updates = { name: "private-value" };
    s.execute.mockResolvedValueOnce({ code: 0, stdout: JSON.stringify({ ok: true }) });
    expect(await socket.ask("config-edit", { path: "server.cfg", updates })).toMatchObject({
      ok: true,
    });
    expect(s.execute.mock.calls[0]?.[1]).toEqual([
      "-n",
      "-u",
      "gamesrv-bot",
      "/usr/local/libexec/opscrew-linuxgsm-data-bot",
    ]);
    expect(JSON.parse(s.execute.mock.calls[0]?.[3] ?? "{}")).toEqual({
      action: "config-edit",
      path: "server.cfg",
      updates,
    });
    const backupId = "world-2026-10-01T12-00-00-000Z-0123456789ab";
    const buildBefore = `sha256:${sha256Hex("before")}`;
    const buildAfter = `sha256:${sha256Hex("after")}`;
    const stdout = [
      JSON.stringify({ ok: true, backupId, buildBefore }),
      JSON.stringify({ ok: true, buildAfter }),
    ].join("\n");
    s.execute.mockResolvedValueOnce({ code: 1, stdout });
    expect(await socket.ask("game-update")).toMatchObject({ ok: false, backupId });
    expect(s.execute.mock.calls.at(-1)?.[1]).toEqual([
      "-n",
      "/usr/local/libexec/opscrew-linuxgsm-update-bot",
    ]);
    // The update unit budgets 135 minutes to run and 6 minutes to stop,
    // including restoring the game after the 15 + 90 + 15 minute stages.
    expect(s.execute.mock.calls.at(-1)?.[2]).toBeGreaterThan((135 + 6) * 60_000);
    expect(s.audit.mock.calls.at(-1)?.[1]).toMatchObject({
      backupId,
      buildBefore,
      buildAfter,
      outcome: "failed",
    });
    s.execute.mockResolvedValueOnce({ code: 0, stdout });
    expect(await socket.ask("game-update")).toMatchObject({
      ok: true,
      backupId,
      buildBefore,
      buildAfter,
    });
    expect(JSON.stringify([s.audit.mock.calls, socket.frames])).not.toContain("private-value");
  });
  it.skipIf(process.platform === "win32")(
    "refuses group-readable, linked and oversized credentials",
    () => {
      const file = join(dir, "credentials");
      writeFileSync(file, "test", { mode: 0o600 });
      expect(read(file, true)).toBe("test");
      const link = join(dir, "link");
      symlinkSync(file, link);
      expect(() => read(link, true)).toThrow();
      chmodSync(file, 0o640);
      expect(() => read(file, true)).toThrow();
      chmodSync(file, 0o600);
      writeFileSync(file, "x".repeat(65537));
      expect(() => read(file, true)).toThrow();
    },
  );

  it("distinguishes inactive and empty oneshot units from a running game", async () => {
    const s = setup(["status"]);
    const socket = s.open();
    s.execute.mockResolvedValueOnce({ code: 3, stdout: "inactive\n" });
    expect(await socket.ask("status")).toMatchObject({ ok: true, status: "exited" });
    s.execute
      .mockResolvedValueOnce({ code: 0, stdout: "active\n" })
      .mockResolvedValueOnce({ code: 0, stdout: "0\n" });
    expect(await socket.ask("status")).toMatchObject({ ok: true, status: "exited" });
    s.execute.mockResolvedValueOnce({ code: 1, stdout: "unexpected" });
    expect(await socket.ask("status")).toMatchObject({ ok: false });
  });

  describe("the status reply's times (feature 101)", () => {
    const NOW = Date.parse("2026-12-23T10:00:00.250Z");
    const GROUP = "/system.slice/opscrew-gamesrv-bot.service";
    const BOOT = Date.parse("2026-12-20T00:00:00Z") / 1000;
    /** The kernel's files for `processes` (pid to command line and start tick) of the game's unit. */
    function kernel(processes: Record<string, readonly [string, number]>) {
      const files: Record<string, string> = {
        [`/sys/fs/cgroup${GROUP}/cgroup.procs`]: `${Object.keys(processes).join("\n")}\n`,
        "/proc/stat": `cpu  1 2 3\nbtime ${BOOT}\nprocesses 9\n`,
      };
      for (const [pid, [cmdline, ticks]] of Object.entries(processes)) {
        files[`/proc/${pid}/cmdline`] = cmdline;
        const before = Array.from({ length: 18 }, () => "0").join(" ");
        files[`/proc/${pid}/stat`] = `${pid} (a (b) c) S ${before} ${ticks} 7 8\n`;
      }
      return (file: string) => {
        const text = files[file];
        if (text === undefined) throw new Error(`ENOENT ${file}`);
        return text;
      };
    }
    const TMUX = ["tmux\0-L\0armarserver\0new-session\0", 100] as const;
    const LOG = ["cat\0", 110] as const;
    const GAME = ["./ArmaReforgerServer\0-config\0server.json\0", 8_640_050] as const;
    async function ask(
      readKernel: (file: string) => string,
      replies = ["active\n", "8\n", `${GROUP}\n`],
    ) {
      const s = setup(["status"], { now: () => NOW, readKernel });
      const socket = s.open();
      for (const stdout of replies) {
        s.execute.mockResolvedValueOnce({ code: stdout === "inactive\n" ? 3 : 0, stdout });
      }
      return { reply: await socket.ask("status"), execute: s.execute };
    }

    it("carries the agent's clock and the game process's own start, read without sudo", async () => {
      const { reply, execute } = await ask(kernel({ 11: TMUX, 12: LOG, 13: GAME }));
      expect(reply).toEqual({
        type: "result",
        requestId: "request-1",
        ok: true,
        status: "running",
        at: "2026-12-23T10:00:00.250Z",
        startedAt: "2026-12-21T00:00:00.000Z",
      });
      expect(execute.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        "/usr/bin/systemctl",
        ["show", "--property=ControlGroup", "--value", "opscrew-gamesrv-bot.service"],
      ]);
    });

    it("reads only the first 4 KB of a command line", async () => {
      const readKernel = vi.fn(kernel({ 11: TMUX, 13: GAME }));
      await ask(readKernel);
      const limits = readKernel.mock.calls.filter(([path]) => path.endsWith("/cmdline"));
      expect(limits).toEqual([
        ["/proc/11/cmdline", 4096],
        ["/proc/13/cmdline", 4096],
      ]);
      const file = join(dir, "cmdline");
      writeFileSync(file, `./game\0${"x".repeat(10_000)}`);
      expect(readKernelFile(file, 4096)).toBe(`./game\0${"x".repeat(4089)}`);
      expect(readKernelFile(file)).toHaveLength(10_007);
      writeFileSync(file, "./game\0");
      expect(readKernelFile(file, 4096)).toBe("./game\0");
    });

    it("looks past a shell wrapper to the game it runs", async () => {
      const wrapper = ["/bin/sh\0./srcds_run\0", 200] as const;
      const { reply } = await ask(kernel({ 11: TMUX, 12: LOG, 13: wrapper, 14: GAME }));
      expect(reply).toMatchObject({ startedAt: "2026-12-21T00:00:00.000Z" });
    });

    it("leaves startedAt out when it can't tell which process is the game, or can't read it", async () => {
      const unknown: Record<string, (file: string) => string> = {
        "two candidates": kernel({ 11: TMUX, 13: GAME, 14: ["./helper\0", 5] }),
        "no candidate": kernel({ 11: TMUX, 12: LOG }),
        "an ended process": kernel({ 11: TMUX, 13: ["", 5] }),
        "hidden processes": (file) => {
          if (file.endsWith("cgroup.procs")) return "11\n";
          throw new Error("EACCES");
        },
        "a pid that isn't one": () => "../../etc/passwd\n",
      };
      for (const [name, readKernel] of Object.entries(unknown)) {
        const { reply } = await ask(readKernel);
        expect(reply, name).toMatchObject({ ok: true, at: "2026-12-23T10:00:00.250Z" });
        expect(reply, name).not.toHaveProperty("startedAt");
      }
      const elsewhere = ["active\n", "8\n", "/system.slice/ssh.service\n"];
      expect((await ask(kernel({ 13: GAME }), elsewhere)).reply).not.toHaveProperty("startedAt");
    });

    it("tells a game that ended by itself from one whose unit was stopped", async () => {
      const at = "2026-12-23T10:00:00.250Z";
      const base = { type: "result", requestId: "request-1", ok: true, at };
      const readKernel = kernel({ 13: GAME });
      const ended = await ask(readKernel, ["active\n", "0\n"]);
      expect(ended.reply).toEqual({ ...base, status: "exited", endedByItself: true });
      const stopped = await ask(readKernel, ["inactive\n"]);
      expect(stopped.reply).toEqual({ ...base, status: "exited" });
      expect((await ask(readKernel)).reply).not.toHaveProperty("endedByItself");
      // The commands are the ones status had: no sudo beyond is-active.
      expect(ended.execute.mock.calls.map((call) => call.slice(0, 2))).toEqual([
        ["/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "is-active", "opscrew-gamesrv-bot.service"]],
        [
          "/usr/bin/systemctl",
          ["show", "--property=TasksCurrent", "--value", "opscrew-gamesrv-bot.service"],
        ],
      ]);
    });

    it("carries no start when the game isn't running", async () => {
      for (const replies of [["inactive\n"], ["active\n", "0\n"]]) {
        const { reply, execute } = await ask(kernel({ 13: GAME }), replies);
        expect(reply).toMatchObject({ status: "exited", at: "2026-12-23T10:00:00.250Z" });
        expect(reply).not.toHaveProperty("startedAt");
        expect(execute).toHaveBeenCalledTimes(replies.length);
      }
    });
  });

  it("blocks mutations if auditing fails and enforces the request budget", async () => {
    const s = setup(["restart"]);
    const socket = s.open();
    s.audit.mockImplementationOnce(() => {
      throw new Error(s.agentToken);
    });
    expect(await socket.ask("restart")).toMatchObject({ ok: false });
    for (let i = 0; i < 59; i++) await socket.ask("stop");
    expect(await socket.ask("restart")).toMatchObject({ ok: false, error: "Rate limit exceeded." });
    expect(s.execute).not.toHaveBeenCalled();
    expect(JSON.stringify(socket.frames)).not.toContain(s.agentToken);
  });
  it("authenticates, announces approved actions only and invokes pinned commands without a shell", async () => {
    const s = setup(["status", "start", "stop", "restart"]);
    const socket = s.open();
    expect(socket.url).toBe(endpoint);
    expect(socket.opts).toMatchObject({
      headers: { Authorization: `Bearer ${s.agentToken}` },
      maxPayload: 65536,
      followRedirects: false,
    });
    expect(socket.frames[0]).toEqual({
      type: "hello",
      app: "bot",
      environment: "prod",
      runtime: "linuxgsm",
      actions: ["status", "start", "stop", "restart"],
    });
    s.execute
      .mockResolvedValueOnce({ code: 0, stdout: "active\n" })
      .mockResolvedValueOnce({ code: 0, stdout: "8\n" });
    expect(await socket.ask("status")).toMatchObject({
      type: "result",
      requestId: "request-1",
      ok: true,
      status: "running",
    });
    for (const action of ["start", "stop", "restart"]) {
      expect(await socket.ask(action, { unit: "other.service" })).toMatchObject({
        ok: true,
        status: 204,
      });
      expect(s.execute.mock.calls.at(-1)?.slice(0, 2)).toEqual([
        "/usr/bin/sudo",
        ["-n", "/usr/bin/systemctl", action, "opscrew-gamesrv-bot.service"],
      ]);
    }
    expect(s.audit).toHaveBeenCalled();
    expect(JSON.stringify([s.audit.mock.calls, socket.frames, s.execute.mock.calls])).not.toContain(
      s.agentToken,
    );
  });

  it("fails closed on changes to bounds or credentials, including a stale socket", async () => {
    const s = setup(["status"]);
    const old = s.open();
    expect(await old.ask("restart")).toMatchObject({ ok: false });
    s.files.credentials = credentials(token());
    s.tick();
    expect(old.terminate).toHaveBeenCalled();
    expect(s.sockets).toHaveLength(2);
    await old.ask("status");
    const current = s.sockets[1];
    current?.emit("open");
    s.files.bounds += " ";
    await current?.ask("status");
    expect(current?.terminate).toHaveBeenCalled();
    expect(s.execute).not.toHaveBeenCalled();
  });

  it.each([
    "wss://example.org/agent",
    "wss://[::1]:8443/tenant/a%20b/game-agent/",
    "wss://example.org/",
  ])("connects to a custom secure path at %s", (url) => {
    const s = setup();
    s.files.credentials = credentials(s.agentToken, url);
    expect(s.open().url).toBe(url);
  });
  it("stands by without credentials and refuses invalid endpoints, broken tokens and malformed files", () => {
    const s = setup();
    for (const text of [
      "",
      credentials("bad"),
      credentials(s.agentToken, "ws://example.org/game-agent"),
      credentials(s.agentToken, "wss://user@example.org/game-agent"),
      credentials(s.agentToken, "wss://example.org/agent?secret=bad"),
      credentials(s.agentToken, "wss://example.org/agent#fragment"),
      credentials(s.agentToken, "wss://example.org/agent?"),
      credentials(s.agentToken, "wss://example.org/agent#"),
      credentials(s.agentToken, "wss://example.org/agent name"),
      credentials(s.agentToken, "wss://example.org\\@other.example/agent"),
      `${s.files.credentials}EXTRA=bad\n`,
    ]) {
      s.files.credentials = text;
      s.tick();
    }
    expect(s.sockets).toHaveLength(0);
    s.files.credentials = credentials(s.agentToken);
    const socket = s.open();
    s.files.credentials = "";
    s.tick();
    expect(socket.terminate).toHaveBeenCalled();
    expect(JSON.stringify(s.audit.mock.calls)).not.toContain(s.agentToken);
  });

  it("passes console lines only on stdin, bounds output and redacts audit and replies", async () => {
    const s = setup();
    const socket = s.open();
    expect(await socket.ask("console-command", { command: "one\ntwo" })).toMatchObject({
      ok: false,
    });
    expect(s.execute).not.toHaveBeenCalled();
    const command = "say hello; players";
    expect(await socket.ask("console-command", { command })).toMatchObject({
      ok: true,
      delivery: "console",
    });
    expect(s.execute.mock.calls[0]).toEqual([
      "/usr/bin/sudo",
      ["-n", "-u", "gamesrv-bot", "/usr/local/libexec/opscrew-linuxgsm-send-bot"],
      expect.any(Number),
      `${command}\n`,
    ]);
    // Before the console, the agent asks for the running game's processes.
    s.execute.mockResolvedValueOnce({ code: 0, stdout: "\n" });
    s.execute.mockResolvedValueOnce({
      code: 0,
      stdout: `prior\nTOKEN=hidden\n${s.agentToken}\n`,
    });
    const result = await socket.ask("console-stream", { tail: 2 });
    expect(result?.lines).toHaveLength(2);
    expect(JSON.stringify([s.audit.mock.calls, result])).not.toMatch(/prior|hidden|say hello/);
    expect(JSON.stringify([s.audit.mock.calls, result])).not.toContain(s.agentToken);
    s.execute.mockResolvedValueOnce({ code: 1, stdout: s.agentToken });
    expect(await socket.ask("stop")).toMatchObject({ ok: false });
    expect(JSON.stringify([s.audit.mock.calls, socket.frames])).not.toContain(s.agentToken);
  });
});

describe("while OpsCrew holds a game with services on other servers (093)", () => {
  const plan = DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
  });
  const remote = {
    ...plan,
    services: [{ kind: "postgres", name: "db", enabled: true, server: "data" }],
  } as unknown as DeployPlan;
  const actions = ["status", "start", "stop", "restart", "game-update"];
  let create: typeof createAgent;
  beforeAll(async () => {
    const script = renderNativeGameAgentScript(remote);
    const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
    const file = join(dir, "held.mjs");
    writeFileSync(file, `${script.slice(0, main)}export { createAgent };\n`);
    ({ createAgent: create } = await import(pathToFileURL(file).href));
  });

  it("refuses to start, restart or update the game, and still stops it and says its state", async () => {
    let hold: string | undefined = "restore";
    const paths: string[] = [];
    const s = setup(actions, {
      create: (input) =>
        create({
          ...input,
          readHold: (path: string) => {
            paths.push(path);
            return hold;
          },
        }),
    });
    const socket = s.open();
    for (const action of ["start", "restart", "game-update"]) {
      const reply = await socket.ask(action);
      expect(reply, action).toMatchObject({ ok: false });
      expect(String(reply?.error)).toContain("OpsCrew holds the game while it restores");
    }
    expect(s.execute).not.toHaveBeenCalled();
    expect(new Set(paths)).toEqual(new Set([".snapshots/.held"]));
    expect(await socket.ask("stop")).toMatchObject({ ok: true });
    s.execute.mockResolvedValueOnce({ code: 3, stdout: "inactive\n" });
    expect(await socket.ask("status")).toMatchObject({ ok: true, status: "exited" });
    // A hold that stops no start, then none.
    for (const free of ["encryption 1", undefined]) {
      hold = free;
      expect(await socket.ask("start"), String(free)).toMatchObject({ ok: true });
    }
  });

  it("renders nothing of it for a game without such services", () => {
    expect(renderNativeGameAgentScript(plan)).toBe(renderNativeGameAgentScript());
    expect(renderNativeGameAgentScript()).not.toContain(".snapshots");
  });
});

describe("console-stream with a key over several lines", () => {
  it("masks each of its lines, also when the lines asked for start inside it", async () => {
    const s = setup();
    const socket = s.open();
    const { lines, masked } = keyInConsole();
    s.execute.mockResolvedValueOnce({ code: 0, stdout: "\n" });
    s.execute.mockResolvedValueOnce({ code: 0, stdout: `${lines.join("\n")}\n` });
    expect((await socket.ask("console-stream", { tail: 200 }))?.lines).toEqual(masked);
    s.execute.mockResolvedValueOnce({ code: 0, stdout: "\n" });
    s.execute.mockResolvedValueOnce({ code: 0, stdout: `${lines.join("\n")}\n` });
    expect((await socket.ask("console-stream", { tail: 4 }))?.lines).toEqual(masked.slice(-4));
  });
});

// Feature 089 (T8909): typed config-edit through the native agent and its game-user data helper.
type HelperOutput = { reply: Record<string, unknown>; adapter?: string };
type Module = {
  createAgent: typeof createAgent;
  read: typeof read;
  runData: (env: object, bounds: object, mode: string, input?: object) => Promise<HelperOutput>;
  execute: (
    file: string,
    args: string[],
    timeout: number,
    input?: string,
  ) => Promise<{ code: unknown; stdout: string }>;
};
type Frame = Record<string, unknown> | undefined;

const ARMA = "armarserver_config.json";
const [RCON, GAME, ADMIN] = ["rcon", "game", "admin"].map((seed) =>
  fakeSecret("generic-password", seed),
);
/** The shape of LinuxGSM's Arma Reforger default: 4-space indents and `"admins" : []`. */
const ARMA_TEXT = `{
    "bindAddress": "",
    "bindPort": 2001,
    "publicAddress": "",
    "publicPort": 2001,
    "rcon": {
        "address": "",
        "port": 19999,
        "password": "${RCON}",
        "permission": "admin"
    },
    "game": {
        "name": "Arma Reforger server",
        "password": "${GAME}",
        "passwordAdmin": "${ADMIN}",
        "admins" : [],
        "scenarioId": "{ECC61978EDCC2B5A}Missions/23_Campaign.conf",
        "maxPlayers": 64,
        "visible": true,
        "gameProperties": {
            "serverMaxViewDistance": 2500,
            "disableThirdPerson": false,
            "fastValidation": true
        }
    }
}
`;
const ARMA_PATCHED = ARMA_TEXT.replace('"maxPlayers": 64', '"maxPlayers": 48').replace(
  '"disableThirdPerson": false',
  '"disableThirdPerson": true',
);
const ARMA_PATCH = { "/game/maxPlayers": 48, "/game/gameProperties/disableThirdPerson": true };
/** plan.md D5's grant. */
const ARMA_FIELDS = [
  { pointer: "/game/name", type: "string", maxLength: 64 },
  { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
  { pointer: "/game/visible", type: "boolean" },
  { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean" },
  { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
];
const KEY = "ab".repeat(32);
const FAILED =
  "The game config edit failed. Check the game's files and the server audit, then try again.";

function typedPlan(entry: Record<string, unknown> = {}, more: readonly object[] = []) {
  return DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: {
        enabled: true,
        console: "linuxgsm",
        ...dataBounds,
        writableConfigs: [
          ...dataBounds.writableConfigs,
          { path: ARMA, format: "json", fields: ARMA_FIELDS, ...entry },
          ...more,
        ],
      },
    },
  });
}
const legacyPlan = () =>
  DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver" },
      agent: { enabled: true, console: "linuxgsm", ...dataBounds },
    },
  });
/** The plan's manifest exactly as `renderGameAgentBounds` writes it (single-line JSON, version 2). */
function typedBoundsText(plan: DeployPlan = typedPlan()): string {
  const content = renderGameAgentBounds(plan)?.content;
  if (content === undefined) throw new Error("the typed plan renders no bounds");
  return content;
}
/** The same manifest, parsed. */
function typedBounds(plan: DeployPlan = typedPlan()): Record<string, unknown> {
  return JSON.parse(typedBoundsText(plan));
}
const boundsText = (bounds: object) => `${JSON.stringify(bounds, null, 2)}\n`;
const line = (value: object) => `${JSON.stringify(value)}\n`;

describe("native typed config-edit (feature 089)", () => {
  let typed: Module;
  let older: Module;
  const legacyScript = readFileSync(
    new URL("./__fixtures__/native-game-agent-0.2.17.mjs", import.meta.url),
    "utf8",
  );
  async function load(script: string, name: string): Promise<Module> {
    const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
    expect(main).toBeGreaterThan(0);
    const file = join(dir, name);
    writeFileSync(
      file,
      `${script.slice(0, main)}export { createAgent, read, runData, execute };\n`,
    );
    return import(pathToFileURL(file).href);
  }
  beforeAll(async () => {
    typed = await load(renderNativeGameAgentScript(typedPlan()), "typed.mjs");
    older = await load(legacyScript, "older.mjs");
  });

  function folders() {
    const root = mkdtempSync(join(dir, "arma-"));
    const data = join(root, "serverfiles");
    mkdirSync(data);
    writeFileSync(join(data, ARMA), ARMA_TEXT);
    writeFileSync(join(data, "server.cfg"), "name=old\nother=preserved\n");
    const env = { OPSCREW_GAME_DATA_ROOT: data, OPSCREW_GAME_BACKUPS_ROOT: join(root, "backups") };
    const text = (name = ARMA) => readFileSync(join(data, name), "utf8");
    return { root, data, env, text, recovery: join(root, ".opscrew-config-recovery") };
  }
  /** One run of the game user's data helper, as `--data` gets it on standard input. */
  async function helper(
    env: object,
    request: Record<string, unknown>,
    options: { bounds?: object; running?: boolean; key?: string } = {},
  ) {
    return typed.runData(env, options.bounds ?? typedBounds(), "--data", {
      action: "config-edit",
      revisionKey: options.key ?? KEY,
      running: options.running ?? false,
      request: { requestId: "request-1", action: "config-edit", file: ARMA, ...request },
    });
  }

  /** A typed agent whose data helper runs in process on real files. */
  function agent(plan = typedPlan(), state = { running: false }) {
    const bounds = typedBounds(plan);
    const s = setup(dataBounds.allowedActions, {
      create: typed.createAgent,
      bounds: typedBoundsText(plan),
    });
    const f = folders();
    const stdin: string[] = [];
    s.execute.mockImplementation(async (file, args, _timeout, input) => {
      if (file === "/usr/bin/systemctl") {
        if (args[0] !== "is-active") return { code: 0, stdout: "8\n" };
        return state.running ? { code: 0, stdout: "active\n" } : { code: 3, stdout: "inactive\n" };
      }
      stdin.push(input ?? "");
      const out = await typed.runData(f.env, bounds, "--data", JSON.parse(input ?? ""));
      return { code: 0, stdout: line(out) };
    });
    const socket = s.open();
    const ask = (extra: object): Promise<Frame> => socket.ask("config-edit", extra);
    return { ...s, ...f, socket, ask, stdin, bounds };
  }

  it("renders one script without a typed entry, and embeds the fragment only with one", () => {
    for (const plan of [undefined, noWebProcessPlan({ provider: "own" }), legacyPlan()]) {
      const script = renderNativeGameAgentScript(plan);
      expect(script).toBe(renderNativeGameAgentScript());
      expect(script).not.toContain("OpsCrewGameConfig");
    }
    const script = renderNativeGameAgentScript(typedPlan());
    expect(script).toContain(
      `const require = createRequire(import.meta.url);\n${GAME_CONFIG_SCRIPT}`,
    );
    expect(script).toContain("error?.message === STALE_BOUNDS ? STALE_BOUNDS :");
    // The host step installs a script of at most 512 KiB.
    expect(Buffer.byteLength(script)).toBeLessThan(524288);
    expect(script).not.toMatch(/docker|\.sock|shell: true|eval\(/i);
    // The running state needs no sudo: every sudo call is one that was there before.
    const sudo = (text: string) => text.match(/execute\(SUDO, /g)?.length;
    expect(sudo(script)).toBe((sudo(legacyScript) ?? 0) + 1);
    expect(script.match(/execute\(SUDO, \[[^\]]*\]/g)?.at(-1)).toBe(
      'execute(SUDO, ["-n", "-u", user, helper]',
    );
  });

  it("loads only version 2 bounds in typed mode and only version 1 in legacy mode", () => {
    const start = (module: Module, bounds: object) => {
      const text = boundsText(bounds);
      return () =>
        module.createAgent({
          env: {
            OPSCREW_GAME_APP: "bot",
            OPSCREW_GAME_USER: "gamesrv-bot",
            OPSCREW_GAME_BOUNDS_FILE: "bounds",
            OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(text),
          },
          read: () => text,
        });
    };
    const v2 = typedBounds();
    expect(start(typed, { ...v2, schemaVersion: 1 })).toThrow(
      "The game agent's approved bounds and its script come from different plans. Apply the newest plan",
    );
    expect(start(typed, v2)).not.toThrow();
    expect(v2.schemaVersion).toBe(2);
    // The manifest exactly as the plan renders it, not re-indented, loads in typed mode.
    const rendered = typedBoundsText();
    expect(() =>
      typed.createAgent({
        env: {
          OPSCREW_GAME_APP: "bot",
          OPSCREW_GAME_USER: "gamesrv-bot",
          OPSCREW_GAME_BOUNDS_FILE: "bounds",
          OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(rendered),
        },
        read: () => rendered,
      }),
    ).not.toThrow();
    // The legacy script is byte for byte today's, so it keeps today's error.
    expect(start(older, v2)).toThrow("Invalid approved actions.");
  });

  it("sets a setting in an object named with digits, and nothing in an array", async () => {
    const f = folders();
    const file = "GameXishu.json";
    const text =
      '{\n  "10": { "ExpRatio": 1, "b": [ 1 ] },\n  "1": { "ExpRatio" : 2 },\n  "list": [ 5, 6 ],\n  "0": {}\n}\n';
    writeFileSync(join(f.data, file), text);
    const fields = ["/1/ExpRatio", "/list/0"].map((pointer) => ({
      ...{ pointer, type: "integer", min: 0, max: 9 },
    }));
    const bounds = typedBounds(typedPlan({}, [{ path: file, format: "json", fields }]));
    const { reply } = await helper(f.env, { op: "read", file }, { bounds });
    expect(reply.fields).toMatchObject([{ state: "set", value: 2 }, { state: "invalid" }]);
    const patch = async (set: object) =>
      (await helper(f.env, { op: "patch", file, revision: reply.revision, set }, { bounds })).reply;
    expect(await patch({ "/list/0": 7 })).toMatchObject({ ok: false, code: "unsupported-content" });
    expect(f.text(file)).toBe(text);
    expect(await patch({ "/1/ExpRatio": 7 })).toMatchObject({ ok: true });
    expect(f.text(file)).toBe(text.replace('" : 2', '" : 7'));
  });

  it("reads, patches, refuses a stale patch and rolls back Arma Reforger's config as the game user", async () => {
    const f = folders();
    const read = await helper(f.env, { op: "read" });
    expect(read.adapter).toBe("json@1");
    expect(read.reply).toMatchObject({
      ok: true,
      op: "read",
      file: ARMA,
      format: "json",
      adapter: "json@1",
      requireStopped: false,
      running: false,
      revision: expect.stringMatching(/^r1\.[0-9a-f]{64}$/),
      fields: [
        {
          pointer: "/game/name",
          access: "read-write",
          state: "set",
          value: "Arma Reforger server",
        },
        { pointer: "/game/maxPlayers", state: "set", value: 64 },
        { pointer: "/game/visible", state: "set", value: true },
        { pointer: "/game/gameProperties/disableThirdPerson", state: "set", value: false },
        { pointer: "/bindPort", access: "read", state: "set", value: 2001 },
      ],
    });
    // Another key gives another revision, which the helper refuses as stale.
    const other = await helper(f.env, { op: "read" }, { key: "cd".repeat(32) });
    expect(other.reply.revision).not.toBe(read.reply.revision);
    const patch = { op: "patch", revision: read.reply.revision, set: ARMA_PATCH };
    expect((await helper(f.env, patch, { key: "cd".repeat(32) })).reply).toMatchObject({
      ok: false,
      code: "stale-revision",
    });
    const patched = await helper(f.env, patch);
    expect(patched.reply).toMatchObject({
      ok: true,
      op: "patch",
      changed: Object.keys(ARMA_PATCH),
      restartRequired: false,
    });
    expect(f.text()).toBe(ARMA_PATCHED);
    // Two patches against one revision write once.
    const second = await helper(f.env, { ...patch, set: { "/game/maxPlayers": 10 } });
    expect(second.reply).toMatchObject({ ok: false, code: "stale-revision" });
    expect(f.text()).toBe(ARMA_PATCHED);
    // The recovery copy is the game user's, beside serverfiles and outside it.
    expect(readdirSync(f.recovery)).toHaveLength(2);
    expect(readdirSync(f.data).sort()).toEqual([ARMA, "server.cfg"]);
    if (process.platform !== "win32") expect(statSync(f.recovery).mode & 0o777).toBe(0o700);
    const rollback = await helper(f.env, { op: "rollback", revision: patched.reply.revision });
    expect(rollback.reply).toMatchObject({
      ok: true,
      op: "rollback",
      changed: Object.keys(ARMA_PATCH),
    });
    expect(f.text()).toBe(ARMA_TEXT);
    const again = await helper(f.env, { op: "rollback", revision: rollback.reply.revision });
    expect(again.reply).toMatchObject({ ok: false, code: "no-recovery" });
    expect(f.text()).toBe(ARMA_TEXT);
    expect(JSON.stringify([read, patched, rollback])).not.toMatch(
      new RegExp([RCON, GAME, ADMIN].join("|")),
    );
  });

  it("reads, patches and rolls back a file of each format #565 added, end to end", async () => {
    const plan = typedPlan(
      {},
      FORMAT_FILES.map(({ grant }) => grant),
    );
    const a = agent(plan);
    mkdirSync(join(a.data, "formats"));
    for (const { grant, text } of FORMAT_FILES) writeFileSync(join(a.data, grant.path), text);
    for (const { grant, text, set, patched, runsOtherFiles } of FORMAT_FILES) {
      const file = grant.path;
      const read = await a.ask({ op: "read", file });
      expect(read, file).toMatchObject({
        ok: true,
        format: grant.format,
        adapter: `${grant.format}@1`,
        fields: grant.fields.map(({ pointer }) => ({ pointer, state: "set" })),
      });
      expect(read?.runsOtherFiles, file).toBe(runsOtherFiles ? true : undefined);
      const patch = await a.ask({ op: "patch", file, revision: read?.revision, set });
      expect(patch, file).toMatchObject({ ok: true, changed: Object.keys(set) });
      expect(a.text(file), file).toBe(patched);
      const rollback = await a.ask({ op: "rollback", file, revision: patch?.revision });
      expect(rollback, file).toMatchObject({ ok: true, op: "rollback" });
      expect(a.text(file), file).toBe(text);
    }
    expect(FORMAT_FILES.some(({ runsOtherFiles }) => runsOtherFiles)).toBe(true);
    const said = JSON.stringify([a.socket.frames, a.audit.mock.calls]);
    for (const secret of FORMAT_SECRETS) {
      expect(FORMAT_FILES.some(({ text }) => text.includes(secret))).toBe(true);
      expect(said).not.toContain(secret);
    }
  });

  it("accepts each format with exactly plan-schema's extensions and boolean spellings, as the host step does", async () => {
    const f = folders();
    const extensions = new Set(Object.values(GAME_CONFIG_FORMAT_EXTENSIONS).flat());
    const bounds = typedBounds();
    const legacy = (bounds.writableConfigs as object[])[0];
    const accepts = async (path: string, format: string, field: object) => {
      const grant = { path, format, fields: [{ pointer: "/a", access: "read", ...field }] };
      const own = { ...bounds, writableConfigs: [legacy, grant] };
      const native = await helper(f.env, { op: "read", file: path }, { bounds: own }).then(
        // A format that can start from nothing answers for a file that isn't there.
        ({ reply }) => (reply.fileMissing ? "missing-file" : reply.code),
        (error: Error) => error.message,
      );
      expect(["missing-file", "Invalid game data or action bounds."]).toContain(native);
      return native === "missing-file";
    };
    for (const format of GAME_CONFIG_FORMATS) {
      const own = GAME_CONFIG_FORMAT_EXTENSIONS[format];
      for (const extension of extensions) {
        for (const path of [`x${extension}`, `x${extension.toUpperCase()}`]) {
          expect(await accepts(path, format, { type: "boolean" }), `${format} ${path}`).toBe(
            own.includes(extension),
          );
        }
      }
      const spelled = { type: "boolean", text: ["On", "Off"] };
      expect(await accepts(`x${own[0]}`, format, spelled), format).toBe(
        gameConfigTakesBooleanText(format),
      );
      // The host step's own copy of the names takes each of them, and no other.
      const install = (name: string) => () =>
        nativeAgentFiles("bot", "armarserver", {
          script: "x",
          boundsJson: JSON.stringify({
            ...bounds,
            writableConfigs: [
              {
                path: "x",
                format: name,
                fields: [{ pointer: "/a", type: "boolean", access: "read" }],
              },
            ],
          }),
        });
      expect(install(format), format).not.toThrow();
      expect(install(`${format}x`), format).toThrow(/writableConfigs/);
    }
    expect(await accepts("x.json", "csv", { type: "boolean" })).toBe(false);
    expect(await accepts("x.json", "constructor", { type: "boolean" })).toBe(false);
  });

  describe("a file in the game user's home folder (FR-8965)", () => {
    const PATH = ".local/share/Euro Truck Simulator 2/server_config.sii";
    const TEXT = "SiiNunit\n{\nserver_config : _nameless.1 {\n max_players: 4\n}\n}\n";
    const HOME = {
      root: "home",
      path: PATH,
      format: "sii",
      fields: [{ pointer: "/server_config/max_players", type: "integer", min: 1, max: 8 }],
    };
    const put = (root: string, path: string, text: string) => {
      mkdirSync(join(root, ...path.split("/").slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...path.split("/")), text);
    };

    it("is read, patched and rolled back end to end, apart from the data's file of that path", async () => {
      const inData = { ...HOME, root: undefined, path: "same.sii" };
      const a = agent(typedPlan({}, [HOME, inData, { ...HOME, path: "same.sii" }]));
      put(a.root, PATH, TEXT);
      put(a.root, "same.sii", TEXT);
      put(a.data, "same.sii", TEXT.replace(": 4", ": 7"));
      const read = await a.ask({ op: "read", file: PATH, root: "home" });
      expect(read).toMatchObject({ ok: true, file: PATH, root: "home", fields: [{ value: 4 }] });
      const set = { "/server_config/max_players": 6 };
      const patch = await a.ask({
        op: "patch",
        file: PATH,
        root: "home",
        revision: read?.revision,
        set,
      });
      expect(patch).toMatchObject({ ok: true, changed: Object.keys(set) });
      expect(readFileSync(join(a.root, ...PATH.split("/")), "utf8")).toBe(
        TEXT.replace(": 4", ": 6"),
      );
      const undo = { op: "rollback", file: PATH, root: "home", revision: patch?.revision };
      expect(await a.ask(undo)).toMatchObject({ ok: true, op: "rollback" });
      expect(readFileSync(join(a.root, ...PATH.split("/")), "utf8")).toBe(TEXT);
      expect(a.audit).toHaveBeenLastCalledWith(
        "audit",
        expect.objectContaining({ op: "rollback", file: PATH, root: "home", outcome: "ok" }),
      );

      const data = await a.ask({ op: "read", file: "same.sii" });
      expect(data).toMatchObject({ ok: true, fields: [{ value: 7 }] });
      expect(data).not.toHaveProperty("root");
      expect(await a.ask({ op: "read", file: "same.sii", root: "home" })).toMatchObject({
        root: "home",
        fields: [{ value: 4 }],
      });
    });

    it("needs its root in the request, and takes no other", async () => {
      const a = agent(typedPlan({}, [HOME]));
      put(a.root, PATH, TEXT);
      expect(await a.ask({ op: "read", file: PATH })).toMatchObject({ code: "not-granted" });
      expect(await a.ask({ op: "read", file: ARMA, root: "home" })).toMatchObject({
        code: "not-granted",
      });
      expect(await a.ask({ op: "read", file: PATH, root: "etc" })).toMatchObject({
        code: "bad-request",
      });
      expect(a.stdin).toEqual([]);
    });

    it("is refused by the game user's helper wherever plan-schema refuses it", async () => {
      const f = folders();
      const bounds = typedBounds();
      const legacy = (bounds.writableConfigs as object[])[0];
      const run = (path: string, entry: object = {}) =>
        helper(
          f.env,
          { op: "read", file: path, root: "home" },
          { bounds: { ...bounds, writableConfigs: [legacy, { ...HOME, path, ...entry }] } },
        ).then(
          ({ reply }) => reply.code,
          (error: Error) => error.message,
        );
      const fields = [{ pointer: "/server_config/max_players", type: "boolean", access: "read" }];
      for (const path of [PATH, "a.sii", ".klei/a/b.cfg", ".config/a b/c.sii"]) {
        expect(await run(path, { fields }), path).toBe("missing-file");
      }
      for (const path of [
        "serverfiles/a.sii",
        "lgsm/a.cfg",
        "log/a.cfg",
        "backups/a.cfg",
        "game-backups/a.cfg",
        "opscrew/a.cfg",
        ".opscrew-config-recovery/a.cfg",
        ".hidden/a.cfg",
        ".ssh/a.cfg",
        ".config/systemd/a.cfg",
        ".config/autostart/a.cfg",
        "secrets/a.cfg",
        "../a.sii",
        "/a.sii",
        "a b.sii",
      ]) {
        expect(await run(path, { fields }), path).toBe("Invalid game data or action bounds.");
      }
      expect(await run("a.sii", { fields, root: "etc" })).toBe(
        "Invalid game data or action bounds.",
      );
      // In the data, a folder with a space stays refused.
      expect(await run("a b/c.sii", { fields, root: "data" })).toBe(
        "Invalid game data or action bounds.",
      );
    });

    it("installs through the host step, which knows no other root", () => {
      const install = (root: string) => () =>
        nativeAgentFiles("bot", "armarserver", {
          script: "x",
          boundsJson: JSON.stringify({
            ...typedBounds(),
            writableConfigs: [
              { ...HOME, root, fields: [{ pointer: "/a/b", type: "boolean", access: "read" }] },
            ],
          }),
        });
      expect(install("home")).not.toThrow();
      expect(install("data")).not.toThrow();
      expect(install("etc")).toThrow(/writableConfigs/);
    });
  });

  it("loads the bounds again and refuses any request or bounds outside them", async () => {
    const f = folders();
    const bounds = typedBounds();
    const read = await helper(f.env, { op: "read" });
    const revision = read.reply.revision;
    for (const [request, code] of [
      [{ file: "other.json", op: "read" }, "not-granted"],
      [{ file: "server.cfg", op: "read" }, "not-granted"],
      [{ op: "patch", revision, set: { "/bindPort": 2002 } }, "read-only"],
      [{ op: "patch", revision, set: { "/rcon/password": "x" } }, "not-granted"],
      [{ op: "patch", revision, set: { "/game/maxPlayers": 129 } }, "invalid-value"],
      [{ op: "read", path: ARMA }, "bad-request"],
    ] as const) {
      expect((await helper(f.env, request)).reply, JSON.stringify(request)).toMatchObject({
        ok: false,
        code,
      });
    }
    const configs = bounds.writableConfigs as Record<string, unknown>[];
    const entry = configs[1] as { fields: Record<string, unknown>[] };
    const field = entry.fields[0] as Record<string, unknown>;
    const { access: _access, ...noAccess } = field;
    const { maxLength: _max, ...noMax } = field;
    const swap = (changed: object) => ({ ...bounds, writableConfigs: [configs[0], changed] });
    for (const invalid of [
      swap({ ...entry, fields: [noAccess] }),
      swap({ ...entry, fields: [noMax] }),
      swap({ ...entry, fields: [{ ...field, pointer: '/game/"name' }] }),
      swap({ ...entry, fields: [{ ...field, access: "write" }] }),
      swap({ ...entry, fields: [field, field] }),
      swap({ ...entry, path: "armarserver_config.ini" }),
      swap({ ...entry, path: "lgsm/config-lgsm/x.json" }),
      swap({ ...entry, extra: true }),
      { ...bounds, writableConfigs: [configs[0], entry, entry] },
      {
        ...bounds,
        writableConfigs: Array.from({ length: 9 }, (_, i) => ({ ...entry, path: `c${i}.json` })),
      },
    ]) {
      await expect(async () => helper(f.env, { op: "read" }, { bounds: invalid })).rejects.toThrow(
        "Invalid game data or action bounds.",
      );
    }
    for (const input of [
      { revisionKey: "ab" },
      { revisionKey: KEY.toUpperCase() },
      { running: "no" },
      { request: null },
      { extra: true },
    ]) {
      await expect(async () =>
        typed.runData(f.env, bounds, "--data", {
          action: "config-edit",
          revisionKey: KEY,
          running: false,
          request: { action: "config-edit", op: "read", file: ARMA },
          ...input,
        }),
      ).rejects.toThrow("Invalid game data or action bounds.");
    }
    expect(f.text()).toBe(ARMA_TEXT);
  });

  it("refuses each injected fault and leaves the data folder as it was", async () => {
    const f = folders();
    const target = join(f.data, ARMA);
    const cases: [string, () => void, string][] = [
      ["missing", () => {}, "missing-file"],
      ["comment", () => writeFileSync(target, "{\n  // no\n}\n"), "unsupported-content"],
      ["large", () => writeFileSync(target, " ".repeat(1048577)), "too-large"],
    ];
    if (process.platform !== "win32") {
      cases.push([
        "link",
        () => symlinkSync(join(f.data, "server.cfg"), target),
        "not-regular-file",
      ]);
    }
    for (const [name, inject, code] of cases) {
      rmSync(target, { force: true });
      inject();
      const before = readdirSync(f.data).sort();
      const bytes = before.includes(ARMA) ? readFileSync(target) : undefined;
      expect((await helper(f.env, { op: "read" })).reply, name).toMatchObject({ ok: false, code });
      const revision = `r1.${"0".repeat(64)}`;
      const patch = await helper(f.env, { op: "patch", revision, set: ARMA_PATCH });
      expect(patch.reply, name).toMatchObject({ ok: false });
      expect(readdirSync(f.data).sort(), name).toEqual(before);
      if (bytes) expect(readFileSync(target).equals(bytes), name).toBe(true);
    }
    expect(f.text("server.cfg")).toBe("name=old\nother=preserved\n");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a folder that is a link on the way and a recovery folder that is a link",
    async () => {
      const f = folders();
      const outside = mkdtempSync(join(dir, "outside-"));
      writeFileSync(join(outside, ARMA), ARMA_TEXT);
      symlinkSync(outside, join(f.data, "sub"));
      const bounds = typedBounds(typedPlan({ path: `sub/${ARMA}` }));
      const swapped = await helper(f.env, { op: "read", file: `sub/${ARMA}` }, { bounds });
      expect(swapped.reply).toMatchObject({ ok: false, code: "path-escape" });
      const read = await helper(f.env, { op: "read" });
      symlinkSync(outside, f.recovery);
      const patch = await helper(f.env, {
        op: "patch",
        revision: read.reply.revision,
        set: ARMA_PATCH,
      });
      expect(patch.reply).toMatchObject({ ok: false, code: "path-escape" });
      expect(f.text()).toBe(ARMA_TEXT);
      expect(readdirSync(outside)).toEqual([ARMA]);
      expect(readdirSync(f.data).sort()).toEqual([ARMA, "server.cfg", "sub"]);
    },
  );

  it("writes a legacy request's bytes as the 0.2.17 script does, each route on its own entries", async () => {
    const f = folders();
    const old = folders();
    const request = { action: "config-edit", path: "server.cfg", updates: { name: "new" } };
    expect(await typed.runData(f.env, typedBounds(), "--data", request)).toEqual({ ok: true });
    expect(older.runData(old.env, dataBounds, "--data", request)).toEqual({ ok: true });
    expect(f.text("server.cfg")).toBe(old.text("server.cfg"));
    expect(f.text("server.cfg")).toBe("name=new\nother=preserved\n");
    // A legacy request on the typed entry, and a typed request on the legacy entry.
    await expect(async () =>
      typed.runData(f.env, typedBounds(), "--data", { ...request, path: ARMA }),
    ).rejects.toThrow("Invalid game data or action bounds.");
    expect((await helper(f.env, { file: "server.cfg", op: "read" })).reply).toMatchObject({
      ok: false,
      code: "not-granted",
    });
    expect(f.text()).toBe(ARMA_TEXT);
    const a = agent();
    const reply = await a.ask({ path: ARMA, updates: { name: "x" } });
    expect(reply).toMatchObject({ ok: false });
    expect(a.execute).not.toHaveBeenCalled();
  });

  it("the 0.2.17 agent refuses each typed request and writes nothing", async () => {
    const f = folders();
    const revision = `r1.${"0".repeat(64)}`;
    const requests = [
      { op: "read", file: ARMA },
      { op: "patch", file: ARMA, revision, set: ARMA_PATCH },
      { op: "rollback", file: ARMA, revision },
    ];
    for (const request of requests) {
      expect(() =>
        older.runData(f.env, dataBounds, "--data", { action: "config-edit", ...request }),
      ).toThrow();
    }
    const s = setup(dataBounds.allowedActions, {
      create: older.createAgent,
      bounds: renderGameAgentBounds(legacyPlan())?.content ?? "",
    });
    const socket = s.open();
    expect(socket.frames[0]).not.toHaveProperty("config");
    for (const request of requests) {
      expect(await socket.ask("config-edit", request)).toMatchObject({ ok: false });
    }
    expect(s.execute).not.toHaveBeenCalled();
    expect(f.text()).toBe(ARMA_TEXT);
    expect(f.text("server.cfg")).toBe("name=old\nother=preserved\n");
  });

  it("announces typed mode and runs typed requests through the helper, the key on standard input only", async () => {
    const a = agent();
    expect(a.socket.frames[0]).toMatchObject({
      type: "hello",
      config: {
        protocol: 1,
        formats: {
          ...Object.fromEntries(GAME_CONFIG_FORMATS.map((format) => [format, 1])),
          ini: 2,
        },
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
      },
    });
    // An envelope field doesn't make it a bad request.
    const read = await a.ask({ op: "read", file: ARMA, type: "request", sentAt: 1 });
    expect(read).toMatchObject({ type: "result", requestId: "request-1", ok: true, op: "read" });
    expect(Object.keys(read ?? {}).sort()).toEqual([
      "adapter",
      "fields",
      "file",
      "format",
      "ok",
      "op",
      "requestId",
      "requireStopped",
      "revision",
      "running",
      "type",
    ]);
    // An unprivileged systemctl, then the fixed helper through its existing sudo rule.
    expect(a.execute.mock.calls[0]?.slice(0, 2)).toEqual([
      "/usr/bin/systemctl",
      ["is-active", "opscrew-gamesrv-bot.service"],
    ]);
    expect(a.execute.mock.calls[1]?.slice(0, 2)).toEqual([
      "/usr/bin/sudo",
      ["-n", "-u", "gamesrv-bot", "/usr/local/libexec/opscrew-linuxgsm-data-bot"],
    ]);
    const input = JSON.parse(a.stdin[0] ?? "");
    expect(Object.keys(input).sort()).toEqual(["action", "request", "revisionKey", "running"]);
    expect(input.revisionKey).toMatch(/^[0-9a-f]{64}$/);
    expect(input.request).toEqual({
      requestId: "request-1",
      action: "config-edit",
      op: "read",
      file: ARMA,
    });
    expect(JSON.stringify(a.execute.mock.calls.map((call) => call.slice(0, 3)))).not.toContain(
      input.revisionKey,
    );
    // The real child process gets a fixed environment, and the input on standard input only.
    const child = await typed.execute(
      process.execPath,
      [
        "-e",
        'let d="";process.stdin.on("data",(c)=>{d+=c}).on("end",()=>process.stdout.write(JSON.stringify({argv:process.argv,env:process.env,stdin:d})))',
      ],
      10000,
      a.stdin[0],
    );
    const seen = JSON.parse(child.stdout);
    expect(seen.stdin).toContain(input.revisionKey);
    expect(JSON.stringify([seen.argv, seen.env])).not.toContain(input.revisionKey);
    expect(Object.keys(seen.env).some((name) => name.startsWith("OPSCREW"))).toBe(false);

    const patch = await a.ask({
      op: "patch",
      file: ARMA,
      revision: read?.revision,
      set: ARMA_PATCH,
    });
    expect(patch).toEqual({
      type: "result",
      requestId: "request-1",
      ok: true,
      op: "patch",
      revision: expect.stringMatching(/^r1\./),
      changed: Object.keys(ARMA_PATCH),
      restartRequired: false,
    });
    expect(a.text()).toBe(ARMA_PATCHED);
    const entry = {
      action: "config-edit",
      op: "patch",
      file: ARMA,
      pointers: Object.keys(ARMA_PATCH),
    };
    expect(a.audit.mock.calls.slice(-2).map((call) => call[1])).toEqual([
      expect.objectContaining({ ...entry, outcome: "requested" }),
      expect.objectContaining({
        ...entry,
        adapter: "json@1",
        outcome: "ok",
        restartRequired: false,
      }),
    ]);
    const rollback = await a.ask({ op: "rollback", file: ARMA, revision: patch?.revision });
    expect(rollback).toMatchObject({ ok: true, op: "rollback", changed: Object.keys(ARMA_PATCH) });
    expect(a.text()).toBe(ARMA_TEXT);
    expect(a.audit.mock.calls.at(-1)?.[1]).toMatchObject({
      op: "rollback",
      pointers: Object.keys(ARMA_PATCH),
      outcome: "ok",
    });
    expect(JSON.stringify(a.audit.mock.calls)).not.toMatch(
      new RegExp([RCON, GAME, ADMIN, "Arma Reforger server", input.revisionKey].join("|")),
    );
    expect(JSON.stringify(a.socket.frames)).not.toMatch(
      new RegExp([RCON, GAME, ADMIN, input.revisionKey].join("|")),
    );
  });

  it("checks each request's shape and grant before the helper runs", async () => {
    const a = agent();
    const revision = `r1.${"0".repeat(64)}`;
    const patch = (set: object) => ({ op: "patch", file: ARMA, revision, set });
    for (const [request, code] of [
      [{ op: "read", file: ARMA, path: ARMA }, "bad-request"],
      [{ op: "patch", file: ARMA, revision, updates: { name: "x" } }, "bad-request"],
      [{ file: ARMA }, "bad-request"],
      [{ set: { "/game/maxPlayers": 2 } }, "bad-request"],
      [{ op: "delete", file: ARMA }, "bad-request"],
      [{ op: "read", file: ARMA, revision }, "bad-request"],
      [{ op: "patch", file: ARMA, revision }, "bad-request"],
      [patch({}), "bad-request"],
      [{ op: "rollback", file: ARMA }, "bad-request"],
      [{ op: "read", file: "server.cfg" }, "not-granted"],
      [patch({ "/rcon/password": "x" }), "not-granted"],
      [patch({ "/bindPort": 2002 }), "read-only"],
      [patch({ "/game/maxPlayers": "10" }), "invalid-value"],
      [patch({ "/game/maxPlayers": 0 }), "invalid-value"],
      [patch({ "/game/name": "a\nb" }), "invalid-value"],
      [patch({ "/game/name": "a\ud800b" }), "invalid-value"],
      [patch({ "/game/name": "x".repeat(65) }), "invalid-value"],
      [patch({ "/game/name": `x ${a.agentToken}` }), "sensitive"],
    ] as const) {
      const reply = await a.ask(request);
      expect(reply, JSON.stringify(request)).toMatchObject({ ok: false, code });
      expect(String(reply?.error)).toMatch(/\.$/);
      expect(a.audit.mock.calls.at(-1)?.[1], JSON.stringify(request)).toMatchObject({
        action: "config-edit",
        outcome: "refused",
        code,
      });
    }
    expect(a.execute).not.toHaveBeenCalled();
    expect(JSON.stringify([a.audit.mock.calls, a.socket.frames])).not.toContain(a.agentToken);
  });

  it("refuses a second change, and a change during a game update, as busy; reads go on", async () => {
    const a = agent();
    const read = await a.ask({ op: "read", file: ARMA });
    const run = a.execute.getMockImplementation();
    let release = () => {};
    const held = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    a.execute.mockImplementation(async (file, args, timeout, input) => {
      if (args.at(-1)?.endsWith("update-bot")) {
        await held();
        return { code: 1, stdout: "" };
      }
      if (file === "/usr/bin/sudo" && JSON.parse(input ?? "{}").request?.op === "patch") {
        await held();
      }
      return run ? run(file, args, timeout, input) : { code: 1, stdout: "" };
    });
    const handle = a.socket.listeners("message")[0];
    const send = (body: object) => handle?.(Buffer.from(JSON.stringify(body)), false);
    const first = send({
      requestId: "first",
      action: "config-edit",
      op: "patch",
      file: ARMA,
      revision: read?.revision,
      set: ARMA_PATCH,
    });
    await vi.waitFor(() =>
      expect(a.execute.mock.calls.filter((call) => call[0] === "/usr/bin/sudo")).toHaveLength(2),
    );
    const second = {
      op: "patch",
      file: ARMA,
      revision: read?.revision,
      set: { "/game/visible": false },
    };
    expect(await a.ask(second)).toMatchObject({ ok: false, code: "busy" });
    expect(await a.ask({ op: "rollback", file: ARMA, revision: read?.revision })).toMatchObject({
      ok: false,
      code: "busy",
    });
    expect(await a.socket.ask("world-backup")).toMatchObject({ ok: false });
    // A read is no change, so it is served meanwhile.
    expect(await a.ask({ op: "read", file: ARMA })).toMatchObject({ ok: true, op: "read" });
    release();
    await first;
    expect(a.socket.frames.find((frame) => frame.requestId === "first")).toMatchObject({
      ok: true,
    });
    expect(a.text()).toBe(ARMA_PATCHED);
    const update = send({ requestId: "update", action: "game-update" });
    await vi.waitFor(() => expect(a.execute.mock.calls.at(-1)?.[1].at(-1)).toMatch(/update-bot$/));
    expect(await a.ask(second)).toMatchObject({ ok: false, code: "busy" });
    release();
    await update;
    expect(a.text()).toBe(ARMA_PATCHED);
  });

  it("reports the running state, refuses requireStopped files while the game runs and still reads them", async () => {
    const state = { running: true };
    const a = agent(typedPlan({ requireStopped: true }), state);
    const read = await a.ask({ op: "read", file: ARMA });
    expect(read).toMatchObject({ ok: true, running: true, requireStopped: true });
    const unit = "opscrew-gamesrv-bot.service";
    expect(a.execute.mock.calls.slice(0, 2).map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/systemctl", ["is-active", unit]],
      ["/usr/bin/systemctl", ["show", "--property=TasksCurrent", "--value", unit]],
    ]);
    const patch = { op: "patch", file: ARMA, revision: read?.revision, set: ARMA_PATCH };
    expect(await a.ask(patch)).toMatchObject({ ok: false, code: "game-running" });
    expect(a.text()).toBe(ARMA_TEXT);
    state.running = false;
    expect(await a.ask(patch)).toMatchObject({ ok: true, restartRequired: false });
    const b = agent(typedPlan(), { running: true });
    const again = await b.ask({ op: "read", file: ARMA });
    expect(await b.ask({ ...patch, revision: again?.revision })).toMatchObject({
      ok: true,
      restartRequired: true,
    });
  });

  it("reads and creates a granted file that isn't there, and undoes that (FR-8988)", async () => {
    const plan = typedPlan({
      path: "Saved/Game.ini",
      format: "ini",
      fields: [{ pointer: "/Rules/Lives", type: "integer", min: 0, max: 9 }],
    });
    const a = agent(plan);
    const file = "Saved/Game.ini";
    expect(await a.ask({ op: "read", file })).toMatchObject({ ok: false, code: "missing-folder" });
    mkdirSync(join(a.data, "Saved"));
    const read = await a.ask({ op: "read", file });
    expect(read).toMatchObject({ ok: true, fileMissing: true, fields: [{ state: "missing" }] });
    const set = { "/Rules/Lives": 3 };
    const patch = await a.ask({ op: "patch", file, revision: read?.revision, set });
    expect(patch).toMatchObject({ ok: true, changed: ["/Rules/Lives"] });
    expect(a.text(file)).toBe("[Rules]\nLives=3\n");
    const undone = await a.ask({ op: "rollback", file, revision: patch?.revision });
    expect(undone).toMatchObject({ ok: true, revision: read?.revision });
    expect(readdirSync(join(a.data, "Saved"))).toEqual([]);
  });

  it("returns only typed, validated fields of the helper's output", async () => {
    const a = agent();
    const read = await a.ask({ op: "read", file: ARMA });
    const { type: _type, requestId: _id, ...reply } = read ?? {};
    const good = { reply: { ...reply, extra: "private-output" }, adapter: "json@1" };
    const fields = (read?.fields ?? []) as Record<string, unknown>[];
    const answer = (stdout: string, code = 0) =>
      a.execute.mockImplementation(async (file) =>
        file === "/usr/bin/systemctl" ? { code: 3, stdout: "inactive\n" } : { code, stdout },
      );
    answer(line(good));
    const clean = await a.ask({ op: "read", file: ARMA });
    expect(clean).toMatchObject({ ok: true, fields: read?.fields });
    expect(JSON.stringify(clean)).not.toContain("private-output");
    const withField = (index: number, change: object) => ({
      ...good,
      reply: {
        ...good.reply,
        fields: fields.map((f, i) => (i === index ? { ...f, ...change } : f)),
      },
    });
    answer(line(withField(0, { value: a.agentToken })));
    const token = await a.ask({ op: "read", file: ARMA });
    expect((token?.fields as Record<string, unknown>[] | undefined)?.[0]).toEqual({
      pointer: "/game/name",
      type: "string",
      access: "read-write",
      state: "sensitive",
    });
    // Only a cvars file says that it runs others, and only as a plain yes.
    answer(line({ ...good, reply: { ...good.reply, runsOtherFiles: true } }));
    expect(await a.ask({ op: "read", file: ARMA })).not.toHaveProperty("runsOtherFiles");
    // Types and access come from the bounds, never from the helper.
    answer(line(withField(4, { access: "read-write", type: "string" })));
    expect(await a.ask({ op: "read", file: ARMA })).toMatchObject({
      fields: [{}, {}, {}, {}, { access: "read", type: "integer" }],
    });
    for (const [label, stdout, code] of [
      ["exit", line(good), 1],
      ["two lines", `${line(good)}${line(good)}`, 0],
      ["not JSON", "private-output\n", 0],
      ["value outside its limits", line(withField(1, { value: 500 })), 0],
      ["string with a line break", line(withField(0, { value: "a\nb" })), 0],
      ["another pointer", line(withField(0, { pointer: "/rcon/password" })), 0],
      ["unknown state", line(withField(0, { state: "private-output" })), 0],
      ["a missing json file", line({ ...good, reply: { ...good.reply, fileMissing: true } }), 0],
      ["fewer fields", line({ ...good, reply: { ...good.reply, fields: fields.slice(1) } }), 0],
      ["another adapter", line({ ...good, adapter: "ini@1" }), 0],
      ["another file", line({ ...good, reply: { ...good.reply, file: "other.json" } }), 0],
      ["a bare revision", line({ ...good, reply: { ...good.reply, revision: "x" } }), 0],
      ["unknown code", line({ reply: { ok: false, code: "private-output", error: "x." } }), 0],
      ["error with a line break", line({ reply: { ok: false, code: "busy", error: "a\nb" } }), 0],
      ["no code", line({ reply: { ok: false, error: "The game config edit failed." } }), 0],
    ] as const) {
      answer(stdout, code);
      expect(await a.ask({ op: "read", file: ARMA }), label).toEqual({
        type: "result",
        requestId: "request-1",
        ok: false,
        op: "read",
        error: FAILED,
      });
      expect(a.audit.mock.calls.at(-1)?.[1], label).toMatchObject({
        op: "read",
        file: ARMA,
        outcome: "failed",
      });
    }
    const refusal = { ok: false, code: "unsupported-content", error: "Fix it.", line: 3, more: 1 };
    answer(line({ reply: refusal }));
    expect(await a.ask({ op: "read", file: ARMA })).toEqual({
      type: "result",
      requestId: "request-1",
      ok: false,
      op: "read",
      code: "unsupported-content",
      error: "Fix it.",
      line: 3,
    });
    const revision = `r1.${"1".repeat(64)}`;
    const changed = { ok: true, op: "patch", revision, changed: ["/game/visible"] };
    answer(line({ reply: changed, adapter: "json@1" }));
    expect(
      await a.ask({ op: "patch", file: ARMA, revision, set: { "/game/maxPlayers": 2 } }),
    ).toMatchObject({ ok: false, error: FAILED });
    expect(JSON.stringify([a.audit.mock.calls, a.socket.frames])).not.toMatch(
      new RegExp(`private-output|${a.agentToken}`),
    );
  });

  it("replies and audits plainly when the edit core throws", async () => {
    const a = agent();
    const global = globalThis as Record<string, unknown>;
    const real = global.OpsCrewGameConfig as Record<string, unknown>;
    global.OpsCrewGameConfig = {
      ...real,
      createGameConfigEditor: () => ({
        handle: async () => {
          throw new Error(`private-output ${RCON}`);
        },
      }),
    };
    try {
      expect(await a.ask({ op: "read", file: ARMA })).toMatchObject({
        ok: false,
        op: "read",
        error: FAILED,
      });
    } finally {
      global.OpsCrewGameConfig = real;
    }
    expect(a.audit.mock.calls.at(-1)?.[1]).toMatchObject({
      op: "read",
      file: ARMA,
      outcome: "failed",
    });
    expect(JSON.stringify([a.audit.mock.calls, a.socket.frames])).not.toMatch(
      new RegExp(`private-output|${RCON}`),
    );
  });

  it("blocks a typed change when auditing fails", async () => {
    const a = agent();
    const read = await a.ask({ op: "read", file: ARMA });
    a.execute.mockClear();
    a.audit.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const patch = { op: "patch", file: ARMA, revision: read?.revision, set: ARMA_PATCH };
    expect(await a.ask(patch)).toMatchObject({ ok: false });
    expect(a.execute).not.toHaveBeenCalled();
    expect(a.text()).toBe(ARMA_TEXT);
  });

  it("answers up to 50 named fields of a file with 200, and asks for names otherwise (FR-8985)", async () => {
    const pointers = Array.from({ length: 200 }, (_, i) => `/k${i}`);
    const a = agent(
      typedPlan({
        fields: pointers.map((pointer) => ({ pointer, type: "integer", min: 0, max: 1000 })),
      }),
    );
    writeFileSync(
      join(a.data, ARMA),
      JSON.stringify(Object.fromEntries(pointers.map((_, i) => [`k${i}`, i]))),
    );
    const ask = (more: object) => a.ask({ op: "read", file: ARMA, ...more });
    const revisions = new Set<unknown>();
    for (let at = 0; at < 200; at += 50) {
      const named = pointers.slice(at, at + 50).reverse();
      const reply = await ask({ pointers: named });
      revisions.add(reply?.revision);
      expect(((reply?.fields ?? []) as object[]).map((field) => Object.values(field))).toEqual(
        named.map((p) => [p, "integer", "read-write", "set", Number(p.slice(2))]),
      );
      expect(a.audit.mock.calls.at(-1)?.[1]).toMatchObject({ op: "read", pointers: named });
    }
    expect(revisions.size).toBe(1);
    // The agent refuses these itself, before its helper runs.
    a.execute.mockClear();
    for (const [more, code] of [
      [{}, "too-many-fields"],
      [{ pointers: ["/k1", "/x"] }, "not-granted"],
      [{ pointers: ["/k1", "/k1"] }, "bad-request"],
      [{ pointers: pointers.slice(0, 51) }, "bad-request"],
      [{ pointers: [] }, "bad-request"],
      [{ pointers: "/k1" }, "bad-request"],
      [{ pointers: [1] }, "bad-request"],
      [{ op: "rollback", revision: "r1.x", pointers: ["/k1"] }, "bad-request"],
    ] as const) {
      expect(await ask(more), JSON.stringify(more)).toMatchObject({ ok: false, code });
    }
    expect(a.execute).not.toHaveBeenCalled();
    // A helper that answers for other fields than the ones asked isn't believed.
    const other = await helper(a.env, { op: "read", pointers: ["/k2"] }, { bounds: a.bounds });
    a.execute.mockImplementation(async (file) =>
      file === "/usr/bin/systemctl"
        ? { code: 3, stdout: "inactive\n" }
        : { code: 0, stdout: line(other) },
    );
    expect(await ask({ pointers: ["/k2"] })).toMatchObject({ ok: true });
    const wrong = await ask({ pointers: ["/k1"] });
    expect(wrong).toMatchObject({ ok: false });
    expect(wrong).not.toHaveProperty("fields");
  });

  it("holds one limit in the plan's schema, both agents, the edit core and the host's check (FR-8985)", async () => {
    const grant = (count: number) =>
      typedPlan({
        fields: Array.from({ length: count }, (_, i) => ({ pointer: `/k${i}`, type: "boolean" })),
      });
    const { fieldsPerFile, fieldsPerRequest } = GAME_CONFIG_LIMITS;
    expect([fieldsPerFile, fieldsPerRequest]).toEqual([200, 50]);
    const bounds = typedBounds(grant(fieldsPerFile));
    const install = (value: object) => () =>
      nativeAgentFiles("bot", "armarserver", { script: "x", boundsJson: JSON.stringify(value) });
    const over = structuredClone(bounds) as { writableConfigs: { fields?: object[] }[] };
    over.writableConfigs.at(-1)?.fields?.push({
      pointer: "/more",
      type: "boolean",
      access: "read",
    });
    expect(() => grant(fieldsPerFile + 1)).toThrow();
    expect(install(bounds)).not.toThrow();
    expect(install(over)).toThrow(/writableConfigs/);
    const f = folders();
    const named = { op: "read", pointers: ["/k199"] };
    expect((await helper(f.env, named, { bounds })).reply).toMatchObject({ ok: true });
    await expect(helper(f.env, named, { bounds: over })).rejects.toThrow();
  });

  it("fits the largest patch request and read reply in the 64 KiB limits", async () => {
    // 50 string fields at the longest pointers, each value 256 `"`, which JSON doubles.
    const pointers = Array.from({ length: 50 }, (_, i) => `/${`f${i}`.padEnd(255, "x")}`);
    const plan = typedPlan({
      fields: pointers.map((pointer) => ({ pointer, type: "string", maxLength: 256 })),
    });
    const a = agent(plan);
    const names = Object.fromEntries(pointers.map((pointer) => [pointer.slice(1), "x"]));
    writeFileSync(join(a.data, ARMA), `${JSON.stringify(names, null, 4)}\n`);
    const read = await a.ask({ op: "read", file: ARMA });
    const value = '"'.repeat(256);
    const request = {
      requestId: "request-1",
      action: "config-edit",
      op: "patch",
      file: ARMA,
      revision: read?.revision,
      set: Object.fromEntries(pointers.map((pointer) => [pointer, value])),
    };
    expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThan(65536);
    expect(await a.ask(request)).toMatchObject({ ok: true, changed: pointers });
    expect(Buffer.byteLength(a.stdin.at(-1) ?? "")).toBeLessThan(65536);
    const full = await a.ask({ op: "read", file: ARMA });
    const values = ((full?.fields ?? []) as Record<string, unknown>[]).map((field) => field.value);
    expect(values).toEqual(pointers.map(() => value));
    const out = await helper(a.env, { op: "read" }, { bounds: a.bounds });
    expect(Buffer.byteLength(line(out))).toBeLessThan(65536);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThan(65536);
  });
});

// Feature 090 (T9007): the game's player counts in status, from the native agent's own process.
describe("native game query in status (feature 090)", () => {
  type QueryModule = Module & {
    queryHello(bounds: object): object;
    gameQuerySample(bounds: object, running: boolean): Promise<Record<string, unknown>>;
  };
  let queried: QueryModule;
  let both: QueryModule;
  let older: Module;
  let plain: Module;
  const legacyScript = readFileSync(
    new URL("./__fixtures__/native-game-agent-0.2.17.mjs", import.meta.url),
    "utf8",
  );
  async function load<T>(script: string, name: string, extra = ""): Promise<T> {
    const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
    expect(main).toBeGreaterThan(0);
    const file = join(dir, name);
    writeFileSync(
      file,
      `${script.slice(0, main)}export { createAgent, read, runData, execute${extra} };\n`,
    );
    return import(pathToFileURL(file).href);
  }

  /** A distinctive server name, folder and game, none of which may come out of the agent. */
  const HIDDEN = ["OpsCrew native fixture server", "native-hidden-folder", "Native Hidden Game"];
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
    cstr("1.2.0"),
  ]);
  /** A split reply, which reads as malformed. */
  const SPLIT = Buffer.from([0xff, 0xff, 0xff, 0xfe, 1, 0, 0, 0, 2, 0]);

  /** The agent's clock (feature 101). */
  const NOW = "2026-12-23T10:00:00.250Z";

  type Mode = "info" | "challenge" | "silent" | "malformed";
  let games: UdpSocket[] = [];
  /** A fake game answering A2S on the loopback address, recording every datagram it gets. */
  async function fakeGame(mode: Mode = "info") {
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

  const ACTIONS = ["status", "stop", "world-backup", "game-update"];
  const QUERY = { protocol: "a2s", port: 17777 };
  /** A native plan with `query`, and a typed `writableConfigs` entry when `typed`. */
  function queryPlan(query: object | undefined = QUERY, typed = false) {
    const plan = typed ? typedPlan() : legacyPlan();
    const agent = plan.gameServer?.agent ?? {};
    return DeployPlanSchema.parse({
      ...plan,
      gameServer: {
        ...plan.gameServer,
        agent: { ...agent, allowedActions: typed ? [...ACTIONS, "config-edit"] : ACTIONS, query },
      },
    });
  }
  /** The manifest the plan renders, with `query` set by hand when given, or without one. */
  function queryBounds(
    port: number,
    options: { query?: unknown; noQuery?: boolean; typed?: boolean } = {},
  ) {
    const text = renderGameAgentBounds(
      queryPlan({ protocol: "a2s", port }, options.typed),
    )?.content;
    if (text === undefined) throw new Error("the query plan renders no bounds");
    if (!("query" in options) && !options.noQuery) return text;
    const { query: _, ...rest } = JSON.parse(text);
    return boundsText(options.noQuery ? rest : { ...rest, query: options.query });
  }
  /** Each systemd answer for a game unit in `state.active`, with live tasks. */
  const systemd =
    (state: { active: string }) =>
    async (_file: string, args: string[]): Promise<{ code: number; stdout: string }> => {
      if (args.includes("is-active")) {
        return state.active === "active"
          ? { code: 0, stdout: "active\n" }
          : { code: 3, stdout: `${state.active}\n` };
      }
      if (args[0] === "show") return { code: 0, stdout: "8\n" };
      return { code: 0, stdout: "" };
    };
  /** An agent of `module` on `bounds`, its game unit `active` unless said otherwise. */
  function start(module: Module, bounds: string, active = "active") {
    const state = { active };
    const s = setup(ACTIONS, { create: module.createAgent, bounds, now: () => Date.parse(NOW) });
    s.execute.mockImplementation(systemd(state));
    const socket = s.open();
    /** A request whose reply is found by its id, so several may run at once. */
    const ask = async (requestId: string, action = "status", extra = {}): Promise<Frame> => {
      await socket.listeners("message")[0]?.(
        Buffer.from(JSON.stringify({ requestId, action, ...extra })),
        false,
      );
      return socket.frames.find((frame) => frame.requestId === requestId);
    };
    const audits = () => s.audit.mock.calls.map((call) => call[1] as Record<string, unknown>);
    return { ...s, state, socket, ask, audits };
  }
  /** The reply's query, checked against the readers' schema. */
  const sampleOf = (reply: Frame) => {
    expect(GameQuerySampleSchema.safeParse(reply?.query).success, JSON.stringify(reply)).toBe(true);
    return reply?.query as Record<string, unknown>;
  };

  beforeAll(async () => {
    const extra = ", queryHello, gameQuerySample";
    queried = await load(renderNativeGameAgentScript(queryPlan()), "query.mjs", extra);
    both = await load(renderNativeGameAgentScript(queryPlan(QUERY, true)), "both.mjs", extra);
    older = await load(legacyScript, "older-query.mjs");
    plain = await load(renderNativeGameAgentScript(legacyPlan()), "plain-query.mjs");
  });

  it("adds an ok sample for an active unit with live tasks, recording only its state", async () => {
    const game = await fakeGame();
    const a = start(queried, queryBounds(game.port));
    const reply = await a.ask("q-1");
    expect(reply).toEqual({
      type: "result",
      requestId: "q-1",
      ok: true,
      status: "running",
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
      at: NOW,
    });
    sampleOf(reply);
    expect(game.datagrams).toHaveLength(1);
    expect(a.audits().at(-1)).toEqual({
      requestId: "q-1",
      action: "status",
      query: "ok",
      outcome: "ok",
    });
    const everything = JSON.stringify([reply, a.audits()]);
    for (const text of HIDDEN) expect(everything).not.toContain(text);
    // The status reply's own commands are the ones it had: no new sudo command.
    expect(a.execute.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "is-active", "opscrew-gamesrv-bot.service"]],
      [
        "/usr/bin/systemctl",
        ["show", "--property=TasksCurrent", "--value", "opscrew-gamesrv-bot.service"],
      ],
      [
        "/usr/bin/systemctl",
        ["show", "--property=ControlGroup", "--value", "opscrew-gamesrv-bot.service"],
      ],
    ]);
  });

  it("answers the game's challenge once, with its key", async () => {
    const game = await fakeGame("challenge");
    const reply = await start(queried, queryBounds(game.port)).ask("q-2");
    expect(sampleOf(reply)).toMatchObject({ state: "ok", players: 0, maxPlayers: 64 });
    expect(game.datagrams).toHaveLength(2);
    expect(game.datagrams[0]).toHaveLength(25);
    expect(game.datagrams[1]?.subarray(25)).toEqual(CHALLENGE);
  });

  it.each(["inactive", "failed"])("gives stopped for a %s unit, sending nothing", async (unit) => {
    const game = await fakeGame();
    const a = start(queried, queryBounds(game.port), unit);
    const reply = await a.ask("q-3");
    expect(reply).toMatchObject({ ok: true, status: unit === "inactive" ? "exited" : unit });
    expect(sampleOf(reply)).toEqual({
      v: 1,
      protocol: "a2s",
      state: "stopped",
      sampledAt: expect.any(String),
    });
    expect(game.datagrams).toEqual([]);
    expect(a.audits().at(-1)).toMatchObject({ requestId: "q-3", query: "stopped" });
  });

  it("gives unavailable within 1.5 seconds when the game doesn't answer, the rest of status unchanged", async () => {
    const game = await fakeGame("silent");
    const a = start(queried, queryBounds(game.port));
    const started = Date.now();
    const reply = await a.ask("q-4");
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1400);
    expect(took).toBeLessThan(2500);
    expect(sampleOf(reply)).toEqual({
      v: 1,
      protocol: "a2s",
      state: "unavailable",
      sampledAt: expect.any(String),
    });
    const { query: _, ...rest } = reply ?? {};
    const without = await start(plain, queryBounds(game.port, { noQuery: true })).ask("q-4");
    expect(rest).toEqual(without);
    expect(a.audits().at(-1)).toMatchObject({ query: "unavailable", outcome: "ok" });
  });

  it("gives malformed for a reply outside the limits", async () => {
    const game = await fakeGame("malformed");
    const a = start(queried, queryBounds(game.port));
    expect(sampleOf(await a.ask("q-5"))).toEqual({
      v: 1,
      protocol: "a2s",
      state: "malformed",
      sampledAt: expect.any(String),
    });
    expect(a.audits().at(-1)).toMatchObject({ query: "malformed" });
  });

  it("adds no query to a status that failed", async () => {
    const game = await fakeGame();
    const a = start(queried, queryBounds(game.port));
    a.execute.mockResolvedValueOnce({ code: 1, stdout: "unexpected" });
    const reply = await a.ask("q-6");
    expect(reply).toMatchObject({ ok: false });
    expect(reply).not.toHaveProperty("query");
    expect(game.datagrams).toEqual([]);
  });

  it("queries 127.0.0.1 at the bounds' port alone, whatever host, port or protocol the request names", async () => {
    const game = await fakeGame();
    const elsewhere = await fakeGame();
    const a = start(queried, queryBounds(game.port));
    const reply = await a.ask("q-7", "status", {
      host: "elsewhere.example",
      port: elsewhere.port,
      protocol: "minecraft",
      query: { protocol: "a2s", port: elsewhere.port },
    });
    expect(sampleOf(reply)).toMatchObject({ protocol: "a2s", state: "ok" });
    expect(game.datagrams).toHaveLength(1);
    expect(elsewhere.datagrams).toEqual([]);
    expect(renderNativeGameAgentScript(queryPlan())).toContain('const QUERY_HOST = "127.0.0.1";');
  });

  it("gives unsupported for a protocol it doesn't speak, running or stopped, sending nothing", async () => {
    const game = await fakeGame();
    for (const active of ["active", "inactive"]) {
      const bounds = queryBounds(game.port, { query: { protocol: "minecraft", port: game.port } });
      const a = start(queried, bounds, active);
      expect(sampleOf(await a.ask("q-8"))).toEqual({
        v: 1,
        protocol: "minecraft",
        state: "unsupported",
        sampledAt: expect.any(String),
      });
      expect(a.audits().at(-1)).toMatchObject({ requestId: "q-8", query: "unsupported" });
    }
    expect(game.datagrams).toEqual([]);
  });

  it("answers status with unsupported for a bad query in the bounds, never crashing or failing", async () => {
    const game = await fakeGame();
    for (const [query, protocol] of [
      [{ protocol: "A2S", port: game.port }, "unknown"],
      [{ protocol: 17, port: game.port }, "unknown"],
      [{ protocol: "a2s", port: 0 }, "a2s"],
      [{ protocol: "a2s", port: 65536 }, "a2s"],
      [{ protocol: "a2s", port: String(game.port) }, "a2s"],
      [{ protocol: "a2s", port: 1.5 }, "a2s"],
      [{}, "unknown"],
      [null, "unknown"],
      ["a2s", "unknown"],
    ] as const) {
      const a = start(queried, queryBounds(game.port, { query }));
      expect(a.socket.frames[0], JSON.stringify(query)).toMatchObject({
        type: "hello",
        query: { v: 1, protocol },
      });
      const reply = await a.ask("q-9");
      expect(reply, JSON.stringify(query)).toMatchObject({ ok: true, status: "running" });
      expect(sampleOf(reply)).toEqual({
        v: 1,
        protocol,
        state: "unsupported",
        sampledAt: expect.any(String),
      });
      expect(a.audits().at(-1)).toMatchObject({ requestId: "q-9", query: "unsupported" });
    }
    expect(game.datagrams).toEqual([]);
  });

  it("copies the shared sample into each reply, so no reply changes another", async () => {
    const game = await fakeGame();
    const bounds = JSON.parse(queryBounds(game.port));
    const first = await queried.gameQuerySample(bounds, true);
    const second = await queried.gameQuerySample(bounds, true);
    // One query in the reuse window: both hold its sample, each its own copy.
    expect(game.datagrams).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(false);
    first.players = 99;
    expect(await queried.gameQuerySample(bounds, true)).toMatchObject({ players: 0 });
  });

  it("shares one query between concurrent status calls, and answers status during a game update", async () => {
    const game = await fakeGame();
    const a = start(queried, queryBounds(game.port));
    const [one, two] = await Promise.all([a.ask("q-10"), a.ask("q-11")]);
    expect(sampleOf(one)).toMatchObject({ state: "ok", players: 0 });
    expect(two?.query).toEqual(one?.query);
    expect(game.datagrams).toHaveLength(1);

    // A game update holds the change lock until it ends; status isn't a change, so it answers.
    const later = await fakeGame();
    const b = start(queried, queryBounds(later.port));
    let finish: (value: { code: number; stdout: string }) => void = () => {};
    const run = systemd(b.state);
    b.execute.mockImplementation(async (file, args) =>
      args.some((arg) => arg.includes("opscrew-linuxgsm-update-"))
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : run(file, args),
    );
    const update = b.ask("q-12", "game-update");
    expect(await b.ask("q-13", "stop")).toMatchObject({
      ok: false,
      error: "Another game action is in progress.",
    });
    const reply = await b.ask("q-14");
    expect(sampleOf(reply)).toMatchObject({ state: "ok", maxPlayers: 64 });
    finish({ code: 1, stdout: "" });
    expect(await update).toMatchObject({ ok: false });
  });

  it("announces the query in its hello only with a query in the bounds", async () => {
    const game = await fakeGame();
    const hello = {
      type: "hello",
      app: "bot",
      environment: "prod",
      runtime: "linuxgsm",
      actions: ACTIONS,
    };
    expect(start(queried, queryBounds(game.port)).socket.frames[0]).toEqual({
      ...hello,
      query: { v: 1, protocol: "a2s" },
    });
    expect(start(queried, queryBounds(game.port, { noQuery: true })).socket.frames[0]).toEqual(
      hello,
    );
    expect(start(plain, queryBounds(game.port)).socket.frames[0]).toEqual(hello);
    expect(queried.queryHello({ query: QUERY })).toEqual({ query: { v: 1, protocol: "a2s" } });
    expect(queried.queryHello({})).toEqual({});
    const typed = start(both, queryBounds(game.port, { typed: true }));
    expect(typed.socket.frames[0]).toMatchObject({
      runtime: "linuxgsm",
      config: { protocol: 1 },
      query: { v: 1, protocol: "a2s" },
    });
  });

  it("adds no field and sends nothing in query mode with bounds without query", async () => {
    const game = await fakeGame();
    const bounds = queryBounds(game.port, { noQuery: true });
    const a = start(queried, bounds);
    const reply = await a.ask("q-15");
    const legacy = start(plain, bounds);
    expect(reply).toEqual(await legacy.ask("q-15"));
    expect(reply).not.toHaveProperty("query");
    expect(a.audits()).toEqual(legacy.audits());
    expect(game.datagrams).toEqual([]);
  });

  it("the 0.2.17 agent, given bounds with a query, answers status as before and sends nothing", async () => {
    const game = await fakeGame();
    const a = start(older, queryBounds(game.port));
    expect(a.socket.frames[0]).not.toHaveProperty("query");
    expect(a.socket.frames[0]).not.toHaveProperty("runtime");
    expect(await a.ask("q-16")).toEqual({
      type: "result",
      requestId: "q-16",
      ok: true,
      status: "running",
    });
    expect(a.audits().at(-1)).toEqual({ requestId: "q-16", action: "status", outcome: "ok" });
    expect(game.datagrams).toEqual([]);
  });

  it("queries in typed mode too, with version 2 bounds", async () => {
    const game = await fakeGame();
    const bounds = queryBounds(game.port, { typed: true });
    expect(JSON.parse(bounds)).toMatchObject({ schemaVersion: 2, query: { port: game.port } });
    const reply = await start(both, bounds).ask("q-17");
    expect(sampleOf(reply)).toMatchObject({ state: "ok", players: 0, maxPlayers: 64 });
  });

  it("embeds the query only in query mode, and only adds to the script without it", () => {
    const sudo = (text: string) => text.match(/execute\(SUDO, /g)?.length ?? 0;
    for (const typed of [false, true]) {
      const query = renderNativeGameAgentScript(queryPlan(QUERY, typed));
      const without = renderNativeGameAgentScript(typed ? typedPlan() : legacyPlan());
      expect(query).toContain('import dgram from "node:dgram";\n');
      expect(query).toContain(GAME_QUERY_SCRIPT.replace(/\n$/, ""));
      expect(query).toContain("const GAME_QUERY = globalThis.OpsCrewGameQuery;");
      expect(query).toContain(", ...queryHello(bounds) }));");
      for (const text of ["node:dgram", "OpsCrewGameQuery", "QUERY_HOST", "query"]) {
        expect(without, text).not.toContain(text);
      }
      // No new sudo call, no shell, under the host step's 512 KiB.
      expect(sudo(query)).toBe(sudo(without));
      expect(query).not.toMatch(/docker|\.sock|shell: true|eval\(/i);
      expect(Buffer.byteLength(query)).toBeLessThan(524288);
      // Query mode only adds: without its parts, the script is the one without a query.
      const stripped = query
        .replace('import dgram from "node:dgram";\n', "")
        .replace(
          /\n\/\/ Game query \(feature 090\)[\s\S]*?\nfunction queryHello\(bounds\) \{\n[\s\S]*?\n\}/,
          "",
        )
        .replace(/ {8}if \(bounds\.query !== undefined && result\.ok\) \{\n[\s\S]*?\n {8}\}\n/, "")
        .replace(", ...queryHello(bounds)", "");
      expect(stripped).toBe(without);
    }
  });

  it("passes node --check and uses nothing newer than Node 18.15", () => {
    for (const [name, typed] of [
      ["check-query.mjs", false],
      ["check-both.mjs", true],
    ] as const) {
      const script = renderNativeGameAgentScript(queryPlan(QUERY, typed));
      const file = join(dir, name);
      writeFileSync(file, script);
      const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      expect(checked.status, checked.stderr).toBe(0);
      // Built-ins added after Node 18.15 (ES2023's change-array-by-copy, ES2024 and later).
      expect(script).not.toMatch(
        /\.(toSorted|toReversed|toSpliced|with|groupBy|withResolvers|fromAsync|union|intersection|isWellFormed)\(|\bawait using\b|Symbol\.(dispose|asyncDispose)|import\.meta\.(dirname|filename)/,
      );
    }
  });
});
