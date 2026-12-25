import { createHash } from "node:crypto";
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
const shell = (stdout: string): RemoteExec => ({
  host: "server",
  run: async (command) => {
    commands.push(command);
    return { exitCode: 0, stdout, stderr: "" };
  },
});
const state = (stdout: string) =>
  readStartScriptStatus(shell(stdout), withScript, (text) =>
    text.replaceAll("hunter2", "[redacted]"),
  );
/** The last run, for the service's state and the record. */
const read = async (active: string, last: string) =>
  (await state(`${active}\n\n${last}`)).linuxGsmStartScript;

describe("a native game's start script in opscrew status (#609)", () => {
  it("shows a failed run with its exit code and its last lines, redacted", async () => {
    const status = await read(
      "failed",
      `${record("failed", "ended=2026-12-25T10:01:00Z\nexit=9\n\nlogin hunter2\n\n404\n")}`,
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

  it("masks a private key whose first line the last lines no longer hold, and cuts after that", async () => {
    const key = Array.from({ length: 5 }, (_, i) =>
      createHash("sha512").update(`line ${i}`).digest("base64").slice(0, 64),
    );
    const last = `${key.join("\n")}\n-----END PRIVATE KEY-----\n${"y".repeat(490)} hunter2\n`;
    const status = await read("failed", record("failed", `exit=1\n\n${last}`));
    expect(status?.lines?.slice(0, 5)).toEqual(key.map(() => "[REDACTED:private-key-line]"));
    expect(status?.lines?.at(-1)).toBe(`${"y".repeat(490)} [redacted`);
  });

  it("says that the script used up the memory", async () => {
    const lines = async (extra: string) => {
      const status = await read("failed", record("failed", `reason=memory\n${extra}`));
      return startScriptStatusLines({
        ...(status === undefined ? {} : { linuxGsmStartScript: status }),
      }).join("\n");
    };
    expect(await lines("memory_mb=2048\n")).toContain("used up the game's memory limit of 2048 MB");
    expect(await lines("")).toContain("ran out of memory");
  });

  it("says what to do about a refused start", async () => {
    const lines = async (reason: string) => {
      const status = await read("failed", record("refused", `reason=${reason}\n`));
      return startScriptStatusLines({
        ...(status === undefined ? {} : { linuxGsmStartScript: status }),
      }).join("\n");
    };
    expect(await lines("changed")).toContain("Run `opscrew provision` and approve it");
    expect(await lines("missing-file")).toContain("Run the deploy workflow");
    expect(await lines("game-running")).toContain("Stop that game");
  });

  it("tells a running script from one that was cut short", async () => {
    expect((await read("activating", record("running")))?.state).toBe("running");
    expect((await read("inactive", record("running")))?.state).toBe("interrupted");
    expect((await read("active", record("ok", "exit=0\n")))?.state).toBe("ok");
  });

  it("says that a newer script waits while the last approved one runs", async () => {
    const found = await state(`active\n2026-12-25T11:00:00Z\n${record("ok", "exit=0\n")}`);
    expect(found).toMatchObject({
      linuxGsmStartScript: { state: "ok" },
      linuxGsmStartScriptWaiting: { deployedAt: "2026-12-25T11:00:00Z" },
    });
    expect(startScriptStatusLines(found)[1]).toMatch(
      /deployed at 2026-12-25T11:00:00Z waits for your approval.*last approved script.*`opscrew provision`/,
    );
    expect(await state("inactive\n2026-12-25T11:00:00Z\n")).toEqual({
      linuxGsmStartScriptWaiting: { deployedAt: "2026-12-25T11:00:00Z" },
    });
  });

  it("says that an earlier plan's script still runs once the plan has none", async () => {
    commands.length = 0;
    const left = await readStartScriptStatus(
      shell(`${"a".repeat(64)} mods.sh list.txt\n`),
      plan(),
      String,
    );
    expect(left).toEqual({ linuxGsmStartScriptLeft: "mods.sh" });
    expect(startScriptStatusLines(left)[0]).toContain("`opscrew provision` to remove it");
    expect(commands).toHaveLength(1);
    expect(await readStartScriptStatus(shell(""), plan(), String)).toEqual({});
  });

  it("reads nothing from what isn't a record", async () => {
    expect(await state("inactive\n\n")).toEqual({});
    expect(parseLastStart("outcome=odd\nscript=x\nstarted=now\n")).toBeUndefined();
    expect(parseLastStart(record("failed").replace("mods.sh", "a;b"))).toBeUndefined();
  });
});
