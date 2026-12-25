import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nativePlan } from "../workflow/__fixtures__/native-servers";
import { renderGameAgentBounds } from "./game-agent";
import { renderNativeGameAgentScript } from "./native-game-agent-script";
import { GAME_START_SCRIPT_MINUTES, gameLastStartPath } from "./native-game-start-script";

const NOW = Date.parse("2026-12-25T10:00:00.700Z");
const RECORD = gameLastStartPath("bot");
const SCRIPT = "scripts/install-mods.sh";

/** The same game with and without a start script. */
function plan(startScript: boolean): DeployPlan {
  const base = nativePlan();
  return DeployPlanSchema.parse({
    ...base,
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "armarserver",
        ...(startScript ? { startScript: { path: SCRIPT, files: ["mods.txt"] } } : {}),
      },
      agent: {
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
        worldDir: "world",
        backupLimits: { dir: "copies", minFreeDiskMb: 100, maxCount: 1 },
        updateLimits: {
          requireBackupFirst: true,
          minIntervalSeconds: 600,
          minFreeDiskMb: 100,
          buildMarkerPath: "version.txt",
        },
      },
    },
  });
}

const dir = mkdtempSync(join(tmpdir(), "opscrew-start-script-agent-"));
let createAgent: (input: object) => () => void;
beforeAll(async () => {
  const script = renderNativeGameAgentScript(plan(true));
  const main = script.indexOf("// Start the approved service or one of its fixed helpers.");
  const file = join(dir, "agent.mjs");
  writeFileSync(file, `${script.slice(0, main)}export { createAgent };\n`);
  ({ createAgent } = await import(pathToFileURL(file).href));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const record = (outcome: string, extra = "", started = "2026-12-25T10:00:00Z") =>
  `outcome=${outcome}\nscript=${SCRIPT}\nstarted=${started}\n${extra}`;

interface Answer {
  code: number;
  stdout: string;
}
/** A connected agent whose commands `answer` replies to. */
function connect(
  last: string | undefined | (() => string),
  answer: (args: string[]) => Answer | Promise<Answer>,
  waiting?: string,
  /** The service's state, for the look before a change. */
  service = "inactive",
) {
  const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
  const bounds = renderGameAgentBounds(plan(true))?.content ?? "";
  const files: Record<string, string | undefined> = {
    bounds,
    credentials: `OPSCREW_GAME_AGENT_URL=wss://dashboard.example.com/game-agent\nOPSCREW_GAME_AGENT_TOKEN=${token}\n`,
    "game-release.waiting": waiting,
  };
  const execute = vi.fn(async (_file: string, args: string[], _timeout: number) => answer(args));
  const audit = vi.fn();
  const sockets: Socket[] = [];
  class Socket extends EventEmitter {
    bufferedAmount = 0;
    frames: Record<string, unknown>[] = [];
    terminate = vi.fn();
    constructor() {
      super();
      sockets.push(this);
    }
    send(raw: string) {
      this.frames.push(JSON.parse(raw));
    }
  }
  createAgent({
    env: {
      OPSCREW_GAME_APP: "bot",
      OPSCREW_GAME_USER: "gamesrv-bot",
      OPSCREW_GAME_BOUNDS_FILE: "bounds",
      OPSCREW_GAME_BOUNDS_SHA256: sha256Hex(bounds),
      OPSCREW_GAME_CREDENTIALS_FILE: "credentials",
      OPSCREW_GAME_AUDIT_LOG: "audit",
    },
    read: (file: string, own: boolean) => {
      // Root's record is read as root's: never as a file of the agent's own user.
      expect(own).toBe(["credentials", "game-release.waiting"].includes(file));
      const text =
        file === RECORD
          ? (typeof last === "function" ? last() : last)?.replaceAll("{{TOKEN}}", token)
          : files[file];
      if (text === undefined) throw new Error("no such file");
      return text;
    },
    audit,
    // The look at the service before a change is no command of the action's own.
    execute: async (file: string, args: string[], timeout: number) =>
      args.includes("--property=Job")
        ? { code: 0, stdout: `ActiveState=${service}\n` }
        : execute(file, args, timeout),
    WebSocket: Socket,
    now: () => NOW,
    readKernel: () => {
      throw new Error("no such file");
    },
  })();
  const [socket] = sockets;
  socket?.emit("open");
  const send = async (action: string, requestId = "r-1") => {
    await socket?.listeners("message")[0]?.(
      Buffer.from(JSON.stringify({ requestId, action })),
      false,
    );
    return socket?.frames.find((frame) => frame.requestId === requestId);
  };
  return { send, execute, audit, token };
}
/** Asks the agent for one action; `answers` are the replies of the commands it runs, in order. */
async function ask(action: string, last: string | undefined, answers: Answer[], waiting?: string) {
  const { send, execute, audit, token } = connect(
    last,
    () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("one command too many");
      return answer;
    },
    waiting,
  );
  return {
    reply: await send(action),
    execute,
    audit: audit.mock.calls.map(([, e]) => e),
    token,
  };
}
const failed = { code: 1, stdout: "" };

describe("the native agent of a game with a start script (#609)", () => {
  it("is the same script as before for every other game, and the bounds never change", () => {
    const without = renderNativeGameAgentScript(plan(false));
    expect(without).toBe(renderNativeGameAgentScript());
    expect(without).not.toMatch(/startScript|last-start/);
    expect(renderNativeGameAgentScript(plan(true))).not.toBe(without);
    expect(renderGameAgentBounds(plan(true))).toEqual(renderGameAgentBounds(plan(false)));
  });

  it.each([
    ["start", 60_000 + GAME_START_SCRIPT_MINUTES * 60_000],
    ["restart", 125_000 + GAME_START_SCRIPT_MINUTES * 60_000],
    ["stop", 60_000],
  ])("waits long enough when it asks systemd to %s", async (action, timeout) => {
    const { reply, execute } = await ask(action, undefined, [{ code: 0, stdout: "" }]);
    expect(reply).toEqual({ type: "result", requestId: "r-1", ok: true, status: 204 });
    expect(execute.mock.calls[0]?.[2]).toBe(timeout);
  });

  it("says why the game didn't start: the script, its exit code and its masked last lines", async () => {
    const last = record(
      "failed",
      "ended=2026-12-25T10:01:00Z\nexit=9\n\ndownloading\npassword=hunter2\nwith {{TOKEN}}\n",
    );
    const { reply, audit, token } = await ask("restart", last, [failed]);
    expect(reply).toMatchObject({
      ok: false,
      error: `The game was not started: its start script ${SCRIPT} failed with exit code 9. Fix what its last lines name, then start the game again.`,
      startScript: {
        state: "failed",
        script: SCRIPT,
        exitCode: 9,
        startedAt: "2026-12-25T10:00:00Z",
        endedAt: "2026-12-25T10:01:00Z",
      },
    });
    expect(reply).toHaveProperty("startScript.lines.0", "downloading");
    expect(JSON.stringify(reply)).not.toContain("hunter2");
    expect(JSON.stringify(reply)).not.toContain(token);
    expect(audit.at(-1)).toMatchObject({
      outcome: "failed",
      startScript: "failed",
      startScriptExit: 9,
    });
    expect(JSON.stringify(audit)).not.toContain("downloading");
  });

  it.each([
    ["changed", "differs from the one approved for this server. Run opscrew provision"],
    ["missing-file", "Run the deploy workflow"],
    ["no-release", "Run the deploy workflow"],
    ["game-running", "already runs outside its service"],
  ])("names the next step when the server refused the script: %s", async (reason, text) => {
    const { reply } = await ask("start", record("refused", `reason=${reason}\n`), [failed]);
    expect(reply?.error).toContain(text);
    expect(reply?.startScript).toMatchObject({ state: "refused", reason });
  });

  it("doesn't blame the script for another failure", async () => {
    const usual = "The game action failed. Check the game service on the server.";
    const old = record("failed", "exit=9\n", "2026-12-25T09:59:59Z");
    for (const last of [old, record("ok", "exit=0\n"), undefined, "nonsense"]) {
      const { reply } = await ask("start", last, [failed]);
      expect(reply).toEqual({ type: "result", requestId: "r-1", ok: false, error: usual });
    }
    expect((await ask("stop", record("failed", "exit=9\n"), [failed])).reply).not.toHaveProperty(
      "startScript",
    );
  });

  it("waits longer for an update, and keeps its backup's id when the start then fails", async () => {
    const backupId = "2026-12-25T10-00-00-000Z-0123456789abcdef";
    const { reply, execute } = await ask("game-update", record("timeout", "exit=124\n"), [
      { code: 1, stdout: `${JSON.stringify({ ok: true, backupId, buildBefore: "1" })}\n` },
    ]);
    expect(execute.mock.calls[0]?.[2]).toBe((150 + GAME_START_SCRIPT_MINUTES) * 60_000);
    expect(reply?.error).toContain(`ran longer than ${GAME_START_SCRIPT_MINUTES} minutes`);
    expect(reply?.startScript).toMatchObject({ state: "timeout", exitCode: 124 });
  });

  it("shows the last run in a status reply, and one that never finished as interrupted", async () => {
    const status = async (state: string, last: string | undefined) =>
      (await ask("status", last, [{ code: 3, stdout: `${state}\n` }])).reply;
    expect(await status("activating", record("running"))).toMatchObject({
      status: "activating",
      startScript: { state: "running", script: SCRIPT },
    });
    expect(await status("failed", record("running"))).toMatchObject({
      startScript: { state: "interrupted" },
    });
    expect(await status("failed", record("refused", "reason=changed\n"))).toMatchObject({
      status: "failed",
      startScript: { state: "refused", reason: "changed" },
    });
    expect(await status("inactive", undefined)).not.toHaveProperty("startScript");
  });

  it("says that a newer script waits, whatever came of the last start", async () => {
    const note = `${"a".repeat(64)} ${SCRIPT} mods.txt\n${"b".repeat(64)}\n2026-12-25T09:00:00Z\n`;
    const startScriptWaiting = { deployedAt: "2026-12-25T09:00:00Z" };
    const idle = { code: 3, stdout: "inactive\n" };
    const { reply } = await ask("status", record("ok", "exit=0\n"), [idle], note);
    expect(reply).toMatchObject({ startScript: { state: "ok" }, startScriptWaiting });
    const done = { code: 0, stdout: "" };
    expect((await ask("restart", undefined, [done], note)).reply).toMatchObject({
      ok: true,
      startScriptWaiting,
    });
    expect((await ask("start", undefined, [failed], note)).reply).toMatchObject({
      ok: false,
      startScriptWaiting,
    });
    for (const [action, text] of [
      ["stop", note],
      ["start", "nonsense"],
    ] as const) {
      expect((await ask(action, undefined, [done], text)).reply).not.toHaveProperty(
        "startScriptWaiting",
      );
    }
  });

  /** An agent whose start-type action hangs until `end`, with systemd's word on the service. */
  function hanging(state: string) {
    let end: (answer: Answer) => void = () => {};
    const hang = new Promise<Answer>((resolve) => {
      end = resolve;
    });
    const agent = connect(record("stopped"), (args) => {
      if (args.includes("is-active")) return { code: 3, stdout: `${state}\n` };
      if (args.includes("stop")) {
        end(failed);
        return { code: 0, stdout: "" };
      }
      return hang;
    });
    return { ...agent, end };
  }

  it.each(["start", "restart"])("ends a %s whose script runs, at a stop", async (action) => {
    const { send } = hanging("activating");
    const waiting = send(action, "r-start");
    expect(await send("restart", "r-other")).toMatchObject({
      ok: false,
      error: "Another game action is in progress.",
    });
    expect(await send("stop", "r-stop")).toMatchObject({ ok: true, status: 204 });
    expect(await waiting).toMatchObject({
      ok: false,
      error: `The game was not started: its start script ${SCRIPT} was stopped before it finished. Start the game again when you want it.`,
      startScript: { state: "stopped" },
    });
    // Both are over, so the next change goes through.
    expect(await send("stop", "r-again")).toMatchObject({ ok: true });
  });

  it("changes nothing but by a stop while the service starts by itself, as after a reboot", async () => {
    const done = { code: 0, stdout: "" };
    const running = { code: 3, stdout: "activating\n" };
    for (const service of ["activating", "inactive\nJob=12"]) {
      const { send, execute } = connect(
        record("running"),
        (args) => (args.includes("is-active") ? running : done),
        undefined,
        service,
      );
      for (const action of ["start", "restart", "world-backup", "game-update"]) {
        expect(await send(action, `r-${action}`)).toMatchObject({
          ok: false,
          error: expect.stringContaining("The game is starting or stopping"),
        });
      }
      expect(execute).not.toHaveBeenCalled();
      expect(await send("status", "r-status")).toMatchObject({
        status: "activating",
        startScript: { state: "running" },
      });
      expect(await send("stop", "r-stop")).toMatchObject({ ok: true, status: 204 });
    }
  });

  it("names the memory the script used up", async () => {
    const reply = async (extra: string) =>
      (await ask("start", record("failed", `reason=memory\n${extra}`), [failed])).reply;
    expect(await reply("memory_mb=2048\n")).toMatchObject({
      error: expect.stringContaining("used up the game's memory limit of 2048 MB"),
      startScript: { state: "failed", reason: "memory", memoryMb: 2048 },
    });
    expect((await reply(""))?.error).toContain("ran out of memory");
  });

  it("cuts long lines only after it masked them", async () => {
    const last = record("failed", `exit=1\n\n${"y".repeat(495)} {{TOKEN}}\n`);
    const { reply, token } = await ask("start", last, [failed]);
    const line = (reply?.startScript as { lines: string[] } | undefined)?.lines[0] ?? "";
    expect(line).toHaveLength(500);
    expect(line).not.toContain(token.slice(0, 19));
  });

  it("waits for the script's end before it says what became of a cancelled start", async () => {
    const files = { last: record("running") };
    const { send } = connect(
      () => files.last,
      () => {
        setTimeout(() => {
          files.last = record("stopped");
        }, 300);
        return failed;
      },
    );
    expect(await send("start")).toMatchObject({ ok: false, startScript: { state: "stopped" } });
  });

  it("refuses a stop while an update hasn't come to its start", async () => {
    const { send, end, execute } = hanging("inactive");
    const update = send("game-update", "r-update");
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());
    expect(await send("stop", "r-stop")).toMatchObject({
      ok: false,
      error: "Another game action is in progress.",
    });
    end(failed);
    await update;
  });
});
