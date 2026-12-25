import type { RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { componentStatusLines } from "./components";
import { parseLastStart, readStartScriptStatus, startScriptStatusLines } from "./start-script";

const base = testPlan();
const plan = (startScript?: object): DeployPlan =>
  DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: { serverScript: "armarserver", ...(startScript ? { startScript } : {}) },
    },
  });
const withScript = plan({ path: "mods.sh" });

const record = (outcome: string, extra = "") =>
  `outcome=${outcome}\nscript=mods.sh\nstarted=2026-12-25T10:00:00Z\n${extra}`;
const commands: string[] = [];
const shell = (stdout: string, exitCode = 0): RemoteExec => ({
  host: "server",
  run: async (command) => {
    commands.push(command);
    return { exitCode, stdout, stderr: "" };
  },
});
const read = (stdout: string, exitCode = 0) =>
  readStartScriptStatus(shell(stdout, exitCode), withScript, (text) =>
    text.replaceAll("hunter2", "[redacted]"),
  );

describe("a native game's start script in opscrew status (#609)", () => {
  it("shows a failed run with its exit code and its last lines, redacted", async () => {
    const status = await read(
      `failed\n${record("failed", "ended=2026-12-25T10:01:00Z\nexit=9\n\nlogin hunter2\n\n404\n")}`,
    );
    expect(status).toEqual({
      state: "failed",
      script: "mods.sh",
      startedAt: "2026-12-25T10:00:00Z",
      endedAt: "2026-12-25T10:01:00Z",
      exitCode: 9,
      lines: ["login [redacted]", "", "404"],
    });
    const lines = componentStatusLines(withScript, {
      components: [],
      others: [],
      linuxGsm: "unconfirmed",
      ...(status === undefined ? {} : { linuxGsmStartScript: status }),
    });
    expect(lines.join("\n")).toContain(
      "    Start script mods.sh: failed with exit code 9 at 2026-12-25T10:01:00Z, so the game did not start. Its last lines:\n      login [redacted]",
    );
  });

  it("says what to do about a refused start", async () => {
    const lines = async (reason: string) => {
      const status = await read(`failed\n${record("refused", `reason=${reason}\n`)}`);
      return status === undefined ? "" : startScriptStatusLines(status).join("\n");
    };
    expect(await lines("changed")).toContain("Run `opscrew provision` and approve it");
    expect(await lines("missing-file")).toContain("Run the deploy workflow");
    expect(await lines("game-running")).toContain("Stop that game");
  });

  it("tells a running script from one that was cut short", async () => {
    expect((await read(`activating\n${record("running")}`))?.state).toBe("running");
    expect((await read(`inactive\n${record("running")}`))?.state).toBe("interrupted");
    expect((await read(`active\n${record("ok", "exit=0\n")}`))?.state).toBe("ok");
  });

  it("asks nothing for a game without one, and reads nothing from what isn't a record", async () => {
    commands.length = 0;
    expect(await readStartScriptStatus(shell(""), plan(), String)).toBeUndefined();
    expect(commands).toEqual([]);
    expect(await read("inactive\n", 1)).toBeUndefined();
    expect(parseLastStart("outcome=odd\nscript=x\nstarted=now\n")).toBeUndefined();
    expect(parseLastStart(record("failed").replace("mods.sh", "a;b"))).toBeUndefined();
  });
});
