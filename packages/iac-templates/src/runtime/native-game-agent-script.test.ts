import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { checkGameServerAgent, renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

const dir = mkdtempSync(join(tmpdir(), "opscrew-native-agent-"));
const endpoint = "wss://dashboard.example.com/game-agent";
const token = () => `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
const credentials = (value: string, url = endpoint) =>
  `OPSCREW_GAME_AGENT_URL=${url}\nOPSCREW_GAME_AGENT_TOKEN=${value}\n`;
let createAgent: (input: object) => () => void;
let read: (path: string, credentials: boolean) => string;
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
  writeFileSync(file, `${script.slice(0, main)}export { createAgent, read, runData };\n`);
  ({ createAgent, read, runData } = await import(pathToFileURL(file).href));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(
  actions = ["status", "start", "stop", "restart", "console-command", "console-stream"],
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
    bounds: renderGameAgentBounds(plan)?.content ?? "",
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
  const tick = createAgent({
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
  it("refuses bounds with a typed entry until the typed agent lands (feature 089)", () => {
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
