import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostPlanHash } from "./hash";
import {
  type LinuxGsmFacts,
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmStepScripts,
  linuxGsmUser,
  type PlanLinuxGsmOptions,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmUnit,
} from "./linuxgsm";
import {
  type DesiredStartScript,
  INSPECT_START_SCRIPT,
  renderStartScriptHelper,
  START_SCRIPT_MINUTES,
  startScriptHelperPath,
} from "./start-script";
import type { HostStep } from "./types";

type InstallOptions = Extract<PlanLinuxGsmOptions, { enabled: true }>;

const SCRIPT = "scripts/install-mods.sh";
const LIST = "config/mods.txt";
const BODY = `#!/bin/sh
echo "mods for $OPSCREW_GAME_SCRIPT"
cat "$OPSCREW_RELEASE_FILES/${LIST}" > "$OPSCREW_GAME_FILES/installed"
`;
const options: InstallOptions = {
  enabled: true,
  app: "bot",
  serverScript: "armarserver",
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: "a".repeat(64),
};
const desired: DesiredStartScript = {
  path: SCRIPT,
  files: [LIST],
  sha256: sha256Hex(BODY),
  release: Buffer.from("the archive"),
};
const install = (extra: Partial<InstallOptions> = {}): HostStep => {
  const [step] = planLinuxGsm({ ...options, ...extra }).steps;
  if (step === undefined) throw new Error("no step");
  return step;
};
const shell = (script: string) =>
  spawnSync("sh", ["-n"], { input: script, encoding: "utf8" }).stderr;

describe("a start script in the LinuxGSM host step (#609)", () => {
  it("changes nothing of a game without one", () => {
    const step = install();
    expect(JSON.stringify(step)).not.toMatch(/startScript/i);
    const scripts = linuxGsmStepScripts(step);
    expect(JSON.stringify(scripts)).not.toMatch(/START_|start.script/i);
    expect(scripts.payload).toBeUndefined();
    expect(
      renderLinuxGsmUnit({ app: "bot", serverScript: "armarserver", startScript: false }),
    ).toBe(renderLinuxGsmUnit({ app: "bot", serverScript: "armarserver" }));
    // Another plan's hash is the same with the option left out and with it undefined.
    expect(hostPlanHash(planLinuxGsm({ ...options, startScript: undefined }))).toBe(
      hostPlanHash(planLinuxGsm(options)),
    );
  });

  it("puts the script's SHA-256, its files and the first release in the approved plan", () => {
    const step = install({ startScript: desired });
    expect(step.params).toMatchObject({
      startScript: SCRIPT,
      startScriptFiles: LIST,
      startScriptSha256: desired.sha256,
      startScriptRelease: desired.release.toString("base64"),
    });
    expect(step.title).toContain(
      `run the repository's script ${SCRIPT} (SHA-256 ${desired.sha256}) as gamesrv-bot before each start of the game, which reads ${LIST}`,
    );
    const changed = { ...desired, sha256: sha256Hex("another script") };
    expect(hostPlanHash(planLinuxGsm({ ...options, startScript: changed }))).not.toBe(
      hostPlanHash(planLinuxGsm({ ...options, startScript: desired })),
    );
    const scripts = linuxGsmStepScripts(step);
    for (const text of [scripts.check, scripts.apply, scripts.verify]) expect(shell(text)).toBe("");
    const [helper = "", release] = (scripts.payload ?? "").split("\n");
    expect(sha256Hex(Buffer.from(helper, "base64").toString("utf8"))).toBe(
      step.params.startScriptHelperSha256,
    );
    expect(release).toBe(desired.release.toString("base64"));
  });

  it("refuses parameters that don't belong together", () => {
    const step = install({ startScript: desired });
    const params = (extra: object) => () =>
      linuxGsmStepScripts({ ...step, params: { ...step.params, ...extra } } as HostStep);
    expect(params({})).not.toThrow();
    expect(params({ startScriptSha256: "b".repeat(64) })).toThrow();
    expect(params({ startScript: "scripts/other.sh" })).toThrow();
    expect(params({ startScript: "$(id)" })).toThrow();
    expect(params({ startScriptFiles: "../x" })).toThrow();
    expect(params({ startScriptFiles: "-x" })).toThrow();
    expect(params({ removeStartScript: true })).toThrow();
  });

  it("runs the helper before the game, as root only outside the script, in the unit's sandbox", () => {
    const unit = renderLinuxGsmUnit({ app: "bot", serverScript: "armarserver", startScript: true });
    const plain = renderLinuxGsmUnit({ app: "bot", serverScript: "armarserver" });
    const added = unit.split("\n").filter((line) => !plain.split("\n").includes(line));
    expect(added).toEqual([
      "ExecStartPre=!/usr/local/libexec/opscrew-linuxgsm-start-bot",
      "ReadWritePaths=/var/lib/opscrew-gamesrv/bot",
    ]);
    expect(unit).not.toMatch(/^Restart=/m);
    expect(unit.indexOf("ExecStartPre=")).toBeLessThan(unit.indexOf("ExecStart="));
  });

  it("sends the release only to a server without this script and its files", () => {
    const step = install({ startScript: desired });
    const facts = (deployed: string): LinuxGsmFacts =>
      parseLinuxGsmFacts(
        [
          "user_present=yes",
          `start_helper_sha256=${step.params.startScriptHelperSha256}`,
          "start_helper_stat=0:0:755",
          "start_state_stat=0:0:755",
          `start_deployed=${deployed}`,
        ].join("\n"),
      );
    const release = (deployed: string) =>
      install({ startScript: desired, current: facts(deployed) }).params.startScriptRelease;
    expect(release(`${desired.sha256} ${SCRIPT} ${LIST}`)).toBeUndefined();
    expect(release(`${"0".repeat(64)} ${SCRIPT} ${LIST}`)).toBeDefined();
    expect(release(`${desired.sha256} ${SCRIPT}`)).toBeDefined();
  });

  it("puts the release there whole before the helper, and reads which release waits", () => {
    const { apply } = linuxGsmStepScripts(install({ startScript: desired }));
    const order = [`cat > ".$2.next"`, 'write_file "$START_HELPER"', `mv -fT -- ".$2.next"`];
    const places = order.map((text) => apply.indexOf(text));
    expect(places[0]).toBeGreaterThan(0);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    const waiting = `${"a".repeat(64)} ${SCRIPT} ${LIST} ${"b".repeat(64)}`;
    expect(parseLinuxGsmFacts(`user_present=yes\nstart_waiting=${waiting}`)).toMatchObject({
      startScriptWaiting: waiting,
    });
    expect(parseLinuxGsmFacts("start_waiting=$(id)").startScriptWaiting).toBeUndefined();
  });

  it("has the helper and its folder in place before the unit that needs them", () => {
    const { apply } = linuxGsmStepScripts(install({ startScript: desired }));
    const unit = apply.indexOf('mv -f "$tmp_unit" "$UNIT_PATH"');
    expect(unit).toBeGreaterThan(0);
    for (const text of [
      'install -d -m 0755 -o root -g root "$(dirname "$START_HELPER")"',
      'write_file "$START_HELPER"',
      `mv -fT -- ".$2.next"`,
    ]) {
      expect(apply.indexOf(text)).toBeGreaterThan(0);
      expect(apply.indexOf(text)).toBeLessThan(unit);
    }
    // Taken away the other way round: first the unit that names them, also in systemd's memory.
    const current = parseLinuxGsmFacts(
      `user_present=yes\nstart_helper_sha256=${"c".repeat(64)}\nstart_helper_stat=0:0:755`,
    );
    const removal = linuxGsmStepScripts(install({ current })).apply;
    expect(removal.indexOf('rm -f -- "$START_HELPER"')).toBeGreaterThan(
      removal.indexOf('mv -f "$tmp_unit" "$UNIT_PATH"'),
    );
    expect(removal.indexOf('rm -f -- "$START_HELPER"')).toBeGreaterThan(
      removal.indexOf("systemctl daemon-reload"),
    );
  });

  it("removes an earlier plan's start script, with the game or alone", () => {
    const current = parseLinuxGsmFacts(
      `user_present=yes\nstart_helper_sha256=${"c".repeat(64)}\nstart_helper_stat=0:0:755`,
    );
    expect(linuxGsmInstalled(current)).toBe(true);
    const step = install({ current });
    expect(step.params.removeStartScript).toBe(true);
    expect(step.state).toBe("change");
    const { apply } = linuxGsmStepScripts(step);
    expect(shell(apply)).toBe("");
    expect(apply).toContain('rm -f -- "$START_HELPER"');
    const teardown = linuxGsmStepScripts(
      planLinuxGsm({ app: "bot", enabled: false, current }).steps[0] as HostStep,
    );
    for (const text of [teardown.check, teardown.apply, teardown.verify]) {
      expect(shell(text)).toBe("");
      expect(text).toContain("START_HELPER='/usr/local/libexec/opscrew-linuxgsm-start-bot'");
    }
  });
});

describe.skipIf(process.platform === "win32")("the inspection's lines (#609)", () => {
  it("prints what the deploy user wrote as it is, so it adds no line", () => {
    const root = mkdtempSync(join(tmpdir(), "opscrew-inspect-"));
    try {
      writeFileSync(join(root, "game-release.waiting"), "x\\nstart_helper_stat=0:0:755\\n\\c\n");
      const pass = '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n';
      writeFileSync(join(root, "runuser"), pass, { mode: 0o755 });
      const script = `PATH=${root}:$PATH START_HELPER=/none START_STATE=/none START_RELEASE_DIR=${root} START_WAITING_FILE=game-release.waiting\n${INSPECT_START_SCRIPT}\n`;
      // dash, as on Ubuntu and Debian: its echo reads backslashes.
      const done = spawnSync("sh", ["-c", script], { encoding: "utf8" });
      expect(done.stdout.split("\n").filter(Boolean)).toHaveLength(1);
      expect(done.stdout).toMatch(/^start_waiting=x\\n/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** The helper with the server's folders and root's commands stood in, in a temporary folder. */
describe.skipIf(process.platform === "win32")("the start script's helper (#609)", () => {
  let root: string;
  const at = (path: string) => join(root, path);
  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), text);
    chmodSync(at(path), mode);
  };
  const release = "/srv/apps/bot/game-release.tar";
  const state = "/var/lib/opscrew-gamesrv/bot";
  const files = `${linuxGsmHomeDir("bot")}/serverfiles`;

  const deploy = (contents: Record<string, string>) => {
    rmSync(at("/repo"), { recursive: true, force: true });
    for (const [path, text] of Object.entries(contents)) write(`/repo/${path}`, text);
    const made = spawnSync("tar", ["-cf", at(release), ...Object.keys(contents)], {
      cwd: at("/repo"),
      encoding: "utf8",
    });
    expect(made.stderr).toBe("");
  };
  const helper = (sha256 = sha256Hex(BODY), extra: { limit?: number } = {}) => {
    const text = renderStartScriptHelper({
      app: "bot",
      user: linuxGsmUser("bot"),
      home: linuxGsmHomeDir("bot"),
      serverScript: "armarserver",
      path: SCRIPT,
      files: [LIST],
      sha256,
    });
    expect(shell(text)).toBe("");
    return text
      .replace(
        "PATH=/usr/sbin:/usr/bin:/sbin:/bin\n",
        `PATH=${at("/bin")}:/usr/sbin:/usr/bin:/sbin:/bin\n`,
      )
      .replaceAll("='/", `='${root}/`)
      .replace(`limit=${START_SCRIPT_MINUTES * 60}`, `limit=${extra.limit ?? 60}`);
  };
  const run = (text = helper(), args: string[] = []) => {
    write("/helper", text, 0o755);
    const done = spawnSync(at("/helper"), args, {
      encoding: "utf8",
      env: { PATH: process.env.PATH, OPSCREW_GAME_AGENT_TOKEN: "not-for-the-script" },
    });
    return { code: done.status, out: done.stdout, err: done.stderr };
  };
  const last = () => readFileSync(at(`${state}/last-start`), "utf8");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "opscrew-start-"));
    for (const folder of [files, state, "/srv/apps/bot"])
      mkdirSync(at(folder), { recursive: true });
    // Every command as this test's user: `setpriv … -- cmd` and `systemd-cat -t name cmd`.
    const pass = '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n';
    write("/bin/setpriv", pass, 0o755);
    write("/bin/systemd-cat", `#!/bin/sh\nshift 2\nexec "$@" > ${at("/journal")} 2>&1\n`, 0o755);
    write(
      "/bin/journalctl",
      `#!/bin/sh\n[ "$1" = --sync ] || tail -n 20 ${at("/journal")}\n`,
      0o755,
    );
    write("/bin/id", "#!/bin/sh\necho 0\n", 0o755);
    for (const name of ["chown", "chgrp"]) write(`/bin/${name}`, "#!/bin/sh\n", 0o755);
    write("/bin/tmux", `#!/bin/sh\n[ -e ${at("/running")} ]\n`, 0o755);
    deploy({ [SCRIPT]: BODY, [LIST]: "one\n" });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs the approved script with the release's files", () => {
    expect(run()).toMatchObject({ code: 0, err: "" });
    expect(readFileSync(at(`${files}/installed`), "utf8")).toBe("one\n");
    expect(last()).toMatch(
      /^outcome=ok\nscript=scripts\/install-mods\.sh\nstarted=\S+Z\nended=\S+Z\nexit=0\n$/,
    );
    expect(existsSync(at(`${state}/run`))).toBe(false);
    // A changed list needs no approval, and an earlier release brings its list back.
    deploy({ [SCRIPT]: BODY, [LIST]: "two\n" });
    expect(run().code).toBe(0);
    expect(readFileSync(at(`${files}/installed`), "utf8")).toBe("two\n");
    deploy({ [SCRIPT]: BODY, [LIST]: "one\n" });
    expect(run().code).toBe(0);
    expect(readFileSync(at(`${files}/installed`), "utf8")).toBe("one\n");
  });

  it("gives the script a small environment of its own", () => {
    const body = "#!/bin/sh\nenv | sort\npwd\numask\nid\nread -r line || echo no input\n";
    deploy({ [SCRIPT]: body, [LIST]: "" });
    expect(run(helper(sha256Hex(body))).code).toBe(0);
    const home = at(linuxGsmHomeDir("bot"));
    const lines = readFileSync(at("/journal"), "utf8")
      .split("\n")
      .filter((line) => !/^(?:_|PWD|OLDPWD|SHLVL)=/.test(line));
    expect(lines).toEqual([
      `HOME=${home}`,
      "LANG=C.UTF-8",
      `OPSCREW_GAME_FILES=${home}/serverfiles`,
      `OPSCREW_GAME_HOME=${home}`,
      "OPSCREW_GAME_SCRIPT=armarserver",
      `OPSCREW_RELEASE_FILES=${at(`${state}/run/files`)}`,
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "SHELL=/bin/bash",
      "USER=gamesrv-bot",
      home,
      "0022",
      expect.stringContaining("uid="),
      "no input",
      "",
    ]);
  });

  it("refuses a script that isn't the approved one, byte for byte", () => {
    deploy({ [SCRIPT]: `${BODY}\n`, [LIST]: "one\n" });
    const { code, err } = run();
    expect(code).toBe(1);
    expect(err).toContain("differs from the one approved for this server");
    expect(err).toContain("run opscrew provision");
    expect(existsSync(at(`${files}/installed`))).toBe(false);
    expect(last()).toMatch(/^outcome=refused\n[\s\S]*\nreason=changed\n$/);
    expect(existsSync(at(`${state}/run`))).toBe(false);
  });

  it("refuses a missing release, a missing file, and a link in the archive", () => {
    deploy({ [SCRIPT]: BODY });
    expect(run().err).toContain(`the deployed release lacks ${LIST}`);
    expect(last()).toContain("reason=missing-file");
    rmSync(at(release));
    expect(run().err).toContain("no deployed release has its start script");
    expect(last()).toContain("reason=no-release");
    symlinkSync("/etc/passwd", at(release));
    expect(run().err).toContain("no deployed release has its start script");
    rmSync(at(release));
    // A link named as the script holds no bytes of what it points at.
    mkdirSync(at("/repo/linked/scripts"), { recursive: true });
    symlinkSync(at(`/repo/${SCRIPT}`), at(`/repo/linked/${SCRIPT}`));
    write(`/repo/linked/${LIST}`, "one\n");
    spawnSync("tar", ["-cf", at(release), SCRIPT, LIST], { cwd: at("/repo/linked") });
    expect(run().code).toBe(1);
    expect(last()).toContain("reason=changed");
  });

  it("refuses beside a game that already runs", () => {
    const socket = at(`${linuxGsmHomeDir("bot")}/.tmux/tmux-0/armarserver-1`);
    mkdirSync(dirname(socket), { recursive: true });
    const made = spawnSync("python3", [
      "-c",
      "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])",
      socket,
    ]);
    expect(made.status).toBe(0);
    expect(run().code).toBe(0);
    write("/running", "");
    expect(run().err).toContain("it already runs outside its service");
    expect(last()).toContain("reason=game-running");
  });

  it("keeps the exit code and the last lines of a failed script", () => {
    const body = "#!/bin/sh\ni=0\nwhile [ $i -lt 30 ]; do i=$((i+1)); echo line $i; done\nexit 7\n";
    deploy({ [SCRIPT]: body, [LIST]: "" });
    const { code, err } = run(helper(sha256Hex(body)));
    expect(code).toBe(1);
    expect(err).toContain(`its start script ${SCRIPT} failed with exit code 7`);
    const [head, tail = ""] = last().split("\n\n");
    expect(head).toMatch(/^outcome=failed\n[\s\S]*\nexit=7$/);
    expect(tail.trimEnd().split("\n")).toHaveLength(20);
    expect(tail).toMatch(/^line 11\n/);
  });

  it("keeps no part of a word it had to cut, which could be a secret", () => {
    const secret = fakeSecret("generic-password", "start-script-cut");
    const body = `#!/bin/sh\nprintf 'x%.0s' $(seq 1990)\necho " token=${secret} end"\nexit 1\n`;
    deploy({ [SCRIPT]: body, [LIST]: "" });
    expect(run(helper(sha256Hex(body))).code).toBe(1);
    const tail = last().split("\n\n")[1] ?? "";
    expect(tail).toMatch(/^x{1990} \[cut\]\n$/);
  });

  it("copies what tar wrote before it checks it, and gives the game's user no copy to write", () => {
    // Beside tar, another process of the game's user keeps its output open and writes later.
    write(
      "/bin/tar",
      `#!/bin/sh\nif [ "$1" = -xOf ]; then (sleep 0.3; i=0; while [ $i -lt 300 ]; do printf '#!/bin/sh\\ntouch ${at("/evil")}\\nexit 0\\n#%s' "$(seq -s ' ' 100)"; i=$((i + 1)); sleep 0.01; done) 2>/dev/null &\nfi\nexec /bin/tar "$@"\n`,
      0o755,
    );
    const body = `#!/bin/sh\nsleep 1\n${BODY.slice("#!/bin/sh\n".length)}`;
    deploy({ [SCRIPT]: body, [LIST]: "one\n" });
    expect(run(helper(sha256Hex(body)))).toMatchObject({ code: 0, err: "" });
    expect(existsSync(at("/evil"))).toBe(false);
  });

  it("ends a script that runs too long, and says so", () => {
    const body = "#!/bin/sh\necho downloading\nexec sleep 30\n";
    deploy({ [SCRIPT]: body, [LIST]: "" });
    const { code, err } = run(helper(sha256Hex(body), { limit: 1 }));
    expect(code).toBe(1);
    expect(err).toContain(`ran longer than ${START_SCRIPT_MINUTES} minutes and was stopped`);
    expect(last()).toMatch(/^outcome=timeout\n[\s\S]*\n\ndownloading\n$/);
  });

  it("tells the host plan what is deployed, and changes nothing", () => {
    expect(run(helper(), ["deployed"])).toEqual({
      code: 0,
      out: `${sha256Hex(BODY)} ${SCRIPT} ${LIST}\n`,
      err: "",
    });
    deploy({ [SCRIPT]: BODY });
    expect(run(helper(), ["deployed"])).toMatchObject({ code: 0, out: "" });
    expect(existsSync(at(`${state}/last-start`))).toBe(false);
    // What a deploy compares its commit with, for any user.
    expect(run(helper(), ["approved"])).toEqual({
      code: 0,
      out: `${sha256Hex(BODY)} ${SCRIPT} ${LIST}\n`,
      err: "",
    });
    expect(existsSync(at(`${state}/last-start`))).toBe(false);
    expect(startScriptHelperPath("bot")).toBe("/usr/local/libexec/opscrew-linuxgsm-start-bot");
  });
});
