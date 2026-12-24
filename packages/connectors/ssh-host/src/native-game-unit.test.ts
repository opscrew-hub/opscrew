import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommandResult, RemoteExec, RemoteRunOptions } from "@opscrew/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  nativeGameCommand,
  nativeGameUnitScripts,
  readNativeGame,
  setNativeGame,
} from "./native-game-unit";

const IMAGE = `caddy@sha256:${"a".repeat(64)}`;
const UNIT = "opscrew-gamesrv-shop.service";
const SH = spawnSync("sh", ["-c", "exit 0"]).status === 0;

/** `script` under `sh`, with `systemctl` as a function that answers from the variables. */
function run(
  script: string,
  state: {
    active: string;
    tasks: string;
    update?: string;
    rc?: number;
    after?: string;
    due?: "yes";
  },
) {
  const systemctl = [
    `tasks="${state.tasks}"`,
    "systemctl() {",
    `  case "$*" in`,
    `    "show -p ActiveState --value opscrew-game-update-shop.service") echo ${state.update ?? "inactive"} ;;`,
    `    "show -p ActiveState --value ${UNIT}") echo ${state.active} ;;`,
    `    "show -p TasksCurrent --value ${UNIT}") echo "$tasks" ;;`,
    `    "stop ${UNIT}" | "start ${UNIT}") return ${state.rc ?? 0} ;;`,
    `    "show -p NeedDaemonReload --value ${UNIT}") echo ${state.due ?? "no"} ;;`,
    "    daemon-reload) echo reloaded ;;",
    `    "restart ${UNIT}") echo restarted; tasks="${state.after ?? state.tasks}" ;;`,
    '    *) echo "unexpected: $*" >&2; exit 9 ;;',
    "  esac",
    "}",
  ].join("\n");
  const folder = `${root}/etc/systemd/system`;
  mkdirSync(folder, { recursive: true });
  const local = script.replaceAll("/etc/systemd/system", folder);
  const result = spawnSync("sh", ["-c", `${systemctl}\n${local}`], { encoding: "utf8" });
  return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

/** A login whose commands `answer` gets, with what each run was. */
function login(answer: () => CommandResult) {
  const calls: { command: string; options?: RemoteRunOptions }[] = [];
  const remote: RemoteExec = {
    host: "server",
    run: async (command, options) => {
      calls.push({ command, ...(options === undefined ? {} : { options }) });
      return answer();
    },
  };
  return { remote, calls };
}

const root = mkdtempSync(join(tmpdir(), "opscrew-game-unit-")).replaceAll("\\", "/");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const GUARD = `${root}/etc/systemd/system/${UNIT}.d/opscrew-restore.conf`;

describe.skipIf(!SH)("a native game's unit around a restore (093)", () => {
  const scripts = nativeGameUnitScripts("shop");

  it.each([
    ["running", { active: "active", tasks: "24" }],
    ["running", { active: "active", tasks: "[not set]" }],
    ["stopped", { active: "active", tasks: "0" }],
    ["stopped", { active: "inactive", tasks: "[not set]" }],
    ["stopped", { active: "failed", tasks: "[not set]" }],
    ["changing", { active: "activating", tasks: "3" }],
    ["changing", { active: "deactivating", tasks: "3" }],
    ["updating", { active: "inactive", tasks: "[not set]", update: "active" }],
  ] as const)("reads %s from %j", async (state, systemd) => {
    const { remote } = login(() => run(scripts.state, systemd));
    expect(await readNativeGame(remote, "shop")).toBe(state);
  });

  it("stops and starts only when the unit did", () => {
    expect(run(scripts.stop, { active: "inactive", tasks: "[not set]" }).exitCode).toBe(0);
    expect(run(scripts.stop, { active: "active", tasks: "9" }).stderr).toContain("still active");
    expect(run(scripts.start, { active: "active", tasks: "9" }).exitCode).toBe(0);
    expect(run(scripts.start, { active: "active", tasks: "0" }).stderr).toContain("does not run");
    expect(run(scripts.start, { active: "failed", tasks: "0", rc: 1 }).stderr).toContain(
      "could not start",
    );
  });

  it("starts a game that ended by itself, whose unit systemd still calls active", () => {
    const started = run(scripts.start, { active: "active", tasks: "0", after: "9" });
    expect(started.exitCode, started.stderr).toBe(0);
    expect(started.stdout).toContain("restarted");
    expect(run(scripts.start, { active: "active", tasks: "9" }).stdout).not.toContain("restarted");
  });

  it("keeps the unit from starting while a restore holds the app, a reboot included, until OpsCrew starts it", () => {
    // Its own script, so that a restore of a game its owner stopped writes it too.
    expect(run(scripts.stop, { active: "inactive", tasks: "[not set]" }).exitCode).toBe(0);
    expect(existsSync(GUARD)).toBe(false);
    expect(run(scripts.guard, { active: "inactive", tasks: "[not set]" }).stdout).toContain(
      "reloaded",
    );
    const guard = readFileSync(GUARD, "utf8");
    expect(guard).toContain("[Service]\nExecCondition=+/bin/sh -c '");
    // The unit stays enabled or disabled, as its owner left it.
    expect(Object.values(scripts).join("\n")).not.toMatch(/systemctl (enable|disable|mask)/);
    const condition = /sh -c '(.*)'$/m.exec(guard)?.[1] ?? "";
    expect(condition).toContain("/srv/apps/shop/.snapshots/.held");
    // systemd reads `%` and `$` itself.
    expect(condition).not.toMatch(/[%$]/);
    const file = `${root}/held`;
    const starts = () =>
      spawnSync("sh", ["-c", condition.replaceAll("/srv/apps/shop/.snapshots/.held", file)]).status;
    expect(starts()).toBe(0);
    writeFileSync(file, "restore\ngame\ndata:db=20261107T120000Z\n");
    expect(starts()).toBe(1);
    writeFileSync(file, `rotation ${"a".repeat(64)}\n`);
    expect(starts()).toBe(0);
    // An empty first line is a restore's hold too, as everywhere else.
    for (const hold of ["", "\n", "\nrestore\n"]) {
      writeFileSync(file, hold);
      expect(starts(), JSON.stringify(hold)).toBe(1);
    }

    expect(run(scripts.start, { active: "active", tasks: "9" }).stdout).toContain("reloaded");
    expect(existsSync(GUARD)).toBe(false);
    expect(run(scripts.start, { active: "active", tasks: "9" }).stdout).not.toContain("reloaded");
  });

  it("lets the unit start again without starting it", () => {
    const stopped = { active: "inactive", tasks: "[not set]", rc: 1 };
    expect(run(scripts.guard, stopped).exitCode).toBe(0);
    expect(existsSync(GUARD)).toBe(true);
    const released = run(scripts.release, stopped);
    expect(released.exitCode, released.stderr).toBe(0);
    expect(released.stdout).toBe("reloaded\n");
    expect(existsSync(dirname(GUARD))).toBe(false);
    expect(run(scripts.release, stopped).stdout).toBe("");
    // Another drop-in beside it stays.
    run(scripts.guard, stopped);
    const own = join(dirname(GUARD), "mine.conf");
    writeFileSync(own, "[Service]\n");
    expect(run(scripts.release, stopped).exitCode).toBe(0);
    expect(existsSync(GUARD)).toBe(false);
    expect(existsSync(own)).toBe(true);
  });

  it.each(["start", "release"] as const)(
    "%s makes up for a reload that failed after the file was gone",
    (action) => {
      expect(existsSync(GUARD)).toBe(false);
      const due = run(scripts[action], { active: "active", tasks: "9", due: "yes" });
      expect(due.exitCode, due.stderr).toBe(0);
      expect(due.stdout).toContain("reloaded");
    },
  );

  it("goes through the way the login becomes root already", async () => {
    const { remote, calls } = login(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    await setNativeGame(remote, "shop", "stop", { privilege: "docker", rootImage: IMAGE });
    await setNativeGame(remote, "shop", "start", { privilege: "sudo" });
    await setNativeGame(remote, "shop", "start", { privilege: "root" });
    expect(calls[0]?.command).toMatch(/^docker run --rm -i --privileged /);
    expect(calls[0]?.options?.input).toContain('systemctl stop "$UNIT"');
    expect(calls[1]?.command).toMatch(/^sudo -n sh -c /);
    expect(calls[2]?.command).toMatch(/^sh -c /);
  });

  it("says why it could not, or that the server did not answer", async () => {
    const failed = login(() => run(scripts.stop, { active: "active", tasks: "9" }));
    await expect(
      setNativeGame(failed.remote, "shop", "stop", { privilege: "root" }),
    ).rejects.toThrow(`could not stop the game (exit code 3): ${UNIT} is still active`);
    const silent = login(() => ({ exitCode: 255, stdout: "", stderr: "" }));
    await expect(readNativeGame(silent.remote, "shop")).rejects.toThrow("did not answer in time");
  });

  it("names a command that works on that server", () => {
    expect(nativeGameCommand("shop", "stop", { privilege: "root" })).toBe(`systemctl stop ${UNIT}`);
    expect(nativeGameCommand("shop", "stop", { privilege: "none", rootImage: IMAGE })).toBe(
      `sudo systemctl stop ${UNIT}`,
    );
    expect(nativeGameCommand("shop", "start", { privilege: "docker", rootImage: IMAGE })).toBe(
      `docker run --rm --privileged --pid=host --net=host --ipc=host --uts=host ${IMAGE} nsenter -t 1 -m -u -i -n -p -- systemctl restart ${UNIT}`,
    );
  });
});
