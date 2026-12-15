import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { noWebProcessPlan } from "../__fixtures__/plans";
import { renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";

const dir = mkdtempSync(join(tmpdir(), "opscrew-native-agent-"));
const endpoint = "wss://dashboard.example.com/game-agent";
const token = () => `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
const credentials = (value: string, url = endpoint) => `OPSCREW_GAME_AGENT_URL=${url}\nOPSCREW_GAME_AGENT_TOKEN=${value}\n`;
let createAgent: (input: object) => () => void;

// Exercise the exact generated module, injecting only I/O. No network or real sudo.
beforeAll(async () => {
  const script = renderNativeGameAgentScript();
  const main = script.indexOf("const tick = createAgent(");
  expect(main).toBeGreaterThan(0);
  expect(script).not.toMatch(/docker|\.sock|shell: true|eval\(/i);
  const file = join(dir, "agent.mjs");
  writeFileSync(file, script.slice(0, main) + "export { createAgent };\n");
  ({ createAgent } = await import(pathToFileURL(file).href));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(actions = ["status", "start", "stop", "restart", "console-command", "console-stream"]) {
  const plan = DeployPlanSchema.parse({
    ...noWebProcessPlan({ provider: "own" }),
    gameServer: {
      runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" },
      agent: { enabled: true, console: "linuxgsm", allowedActions: actions },
    },
  });
  const agentToken = token();
  const files = { bounds: renderGameAgentBounds(plan)?.content ?? "", credentials: credentials(agentToken) };
  const audit = vi.fn();
  const execute = vi.fn(async (_path: string, _args: string[], _timeout: number, _stdin?: string) => ({ code: 0, stdout: "active\n" }));
  const sockets: Socket[] = [];
  class Socket extends EventEmitter {
    frames: Record<string, unknown>[] = [];
    terminate = vi.fn();
    constructor(readonly url: string, readonly opts: object) { super(); sockets.push(this); }
    send(raw: string) { this.frames.push(JSON.parse(raw)); }
    async ask(action: string, extra = {}) {
      const handle = this.listeners("message")[0];
      await handle?.(Buffer.from(JSON.stringify({ requestId: "request-1", action, ...extra })), false);
      return this.frames.at(-1);
    }
  }
  const tick = createAgent({
    env: {
      OPSCREW_GAME_APP: "bot", OPSCREW_GAME_USER: "gamesrv-bot",
      OPSCREW_GAME_BOUNDS_FILE: "bounds", OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(files.bounds),
      OPSCREW_GAME_CREDENTIALS_FILE: "credentials", OPSCREW_GAME_AUDIT_LOG: "audit",
    },
    read: (key: keyof typeof files) => files[key], audit, execute, WebSocket: Socket,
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
  it("authenticates, announces approved actions only and invokes pinned commands without a shell", async () => {
    const s = setup(["status", "start", "stop", "restart"]);
    const socket = s.open();
    expect(socket.url).toBe(endpoint);
    expect(socket.opts).toMatchObject({ headers: { Authorization: `Bearer ${s.agentToken}` }, maxPayload: 65536, followRedirects: false });
    expect(socket.frames[0]).toEqual({ type: "hello", app: "bot", environment: "prod", actions: ["status", "start", "stop", "restart"] });
    s.execute.mockResolvedValueOnce({ code: 0, stdout: "active\n" }).mockResolvedValueOnce({ code: 0, stdout: "8\n" });
    expect(await socket.ask("status")).toMatchObject({ type: "result", requestId: "request-1", ok: true, status: "running" });
    for (const action of ["start", "stop", "restart"]) {
      expect(await socket.ask(action, { unit: "other.service" })).toMatchObject({ ok: true });
      expect(s.execute.mock.calls.at(-1)?.slice(0, 2)).toEqual(["/usr/bin/sudo", ["-n", "/usr/bin/systemctl", action, "opscrew-gamesrv-bot.service"]]);
    }
    expect(s.audit).toHaveBeenCalled();
    expect(JSON.stringify([s.audit.mock.calls, socket.frames, s.execute.mock.calls])).not.toContain(s.agentToken);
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

  it("stands by without credentials and refuses invalid endpoints, broken tokens and malformed files", () => {
    const s = setup();
    for (const text of ["", credentials("bad"), credentials(s.agentToken, "ws://example.org/game-agent"), credentials(s.agentToken, "wss://user@example.org/game-agent"), credentials(s.agentToken, "wss://example.org/agent"), s.files.credentials + "EXTRA=bad\n"]) {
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
    expect(await socket.ask("console-command", { command: "one\ntwo" })).toMatchObject({ ok: false });
    expect(s.execute).not.toHaveBeenCalled();
    const command = "say hello; players";
    expect(await socket.ask("console-command", { command })).toMatchObject({ ok: true, delivery: "console" });
    expect(s.execute.mock.calls[0]).toEqual(["/usr/bin/sudo", ["-n", "-u", "gamesrv-bot", "/usr/local/libexec/opscrew-linuxgsm-send-bot"], expect.any(Number), command + "\n"]);
    s.execute.mockResolvedValueOnce({ code: 0, stdout: "prior\nTOKEN=hidden\n" + s.agentToken + "\n" });
    const result = await socket.ask("console-stream", { tail: 2 });
    expect(result?.lines).toHaveLength(2);
    expect(JSON.stringify([s.audit.mock.calls, result])).not.toMatch(/prior|hidden|say hello/);
    expect(JSON.stringify([s.audit.mock.calls, result])).not.toContain(s.agentToken);
    s.execute.mockResolvedValueOnce({ code: 1, stdout: s.agentToken });
    expect(await socket.ask("stop")).toMatchObject({ ok: false });
    expect(JSON.stringify([s.audit.mock.calls, socket.frames])).not.toContain(s.agentToken);
  });
});
