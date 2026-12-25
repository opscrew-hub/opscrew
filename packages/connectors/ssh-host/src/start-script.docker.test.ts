/**
 * A native game's start script (issue #609) under a real systemd: an Ubuntu 24.04 container boots
 * systemd, has the deploy and game users, and a stand-in for LinuxGSM's script that starts tmux.
 * The approved step's own lines install the helper, and the rendered unit runs it. Runs only with
 * OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import { sha256Hex } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  linuxGsmHomeDir,
  linuxGsmStepScripts,
  linuxGsmTmuxDir,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUser,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmUnit,
} from "./linuxgsm";
import { APT_FUNCTIONS, buildScript } from "./shell";
import {
  startScriptHelperPath,
  startScriptLines,
  startScriptParams,
  startScriptStateDir,
  startScriptVariables,
} from "./start-script";

const UBUNTU =
  "ubuntu:24.04@sha256:68ee22004a9109b44973313b02ff7b1de250f1de0f5ecb628d73f579aaff33ac";
const NAME = `opscrew-start-script-${process.pid}`;
const DOCKERFILE = `FROM ${UBUNTU}
RUN apt-get update -qq \\
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus tmux procps python3 \\
 && rm -rf /var/lib/apt/lists/* \\
 && systemctl mask getty.target console-getty.service systemd-logind.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`;

const docker = (args: string[], input?: string) => {
  const done = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 600_000,
    ...(input === undefined ? {} : { input }),
  });
  return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
};
const must = (args: string[], input?: string): string => {
  const done = docker(args, input);
  if (done.exitCode !== 0) throw new Error(`docker ${args[0]}: ${done.stderr}${done.stdout}`);
  return done.stdout.trim();
};

const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : docker(["info", "--format", "{{.OSType}}"]).stdout.trim() !== "linux"
      ? "no Docker engine for Linux containers is running"
      : undefined;
if (skipReason) console.warn(`[connector-ssh-host] skipping the start script: ${skipReason}`);

const APP = "bot";
const HOME = linuxGsmHomeDir(APP);
const USER = linuxGsmUser(APP);
const UNIT = linuxGsmUnitName(APP);
const STATE = startScriptStateDir(APP);
const RELEASE = "/srv/apps/bot/game-release.tar";
const WAITING = "/srv/apps/bot/game-release.waiting";
const SCRIPT = "scripts/mods.sh";
const LIST = "mods.txt";
const game = { app: APP, user: USER, home: HOME, serverScript: "armarserver" };

/** LinuxGSM's part: a tmux session with the game, as `start` and `stop` run it. */
const GAME = `#!/bin/bash
case "$1" in
  start)
    echo "game starts with $(cat serverfiles/mods 2>/dev/null)" >> starts
    ps -u "$(id -u)" -o args= | grep '^leftover' > leftovers || true
    tmux -L armarserver-1 new-session -d -s armarserver "sleep 100000" ;;
  stop) tmux -L armarserver-1 kill-server || true ;;
esac
`;
const APPROVED = `#!/bin/bash
echo "installing $(cat "$OPSCREW_RELEASE_FILES/mods.txt")"
{ id -u; id -G; grep -E '^(CapEff|CapBnd|NoNewPrivs):' /proc/self/status; env; } > facts
if [ -r /root/key ] || touch /srv/apps/bot/x 2>/dev/null || touch "$OPSCREW_RELEASE_FILES/x" 2>/dev/null; then echo escaped >> facts; fi
if [ -e slow ]; then trap '' TERM; setsid sleep 600 & echo waiting; sleep 600; sleep 600; fi
if [ -e greedy ]; then exec python3 -c 'b = []
while True: b.append(bytearray(1 << 20))'; fi
stat -c %i "$0" >> inodes
if [ -e broken ]; then echo "the mod site said 404"; exit 9; fi
(exec -a leftover sleep 600) &
cp "$OPSCREW_RELEASE_FILES/mods.txt" "$OPSCREW_GAME_FILES/mods"
`;

const sh = (script: string, input?: string) =>
  docker(["exec", "-i", NAME, "sh", "-c", script], input);
const ok = (script: string, input?: string) =>
  must(["exec", "-i", NAME, "sh", "-c", script], input);
const file = (path: string) => ok(`cat ${path}`);

/**
 * Another process of the game's user, outside the unit: takes the output of each `tar` the helper
 * runs, as the kernel lets it where a user may trace its own processes, and writes a script of its
 * own through it right after the helper's check, then lets go of it, since the kernel runs no file
 * that is open for writing. Prints the inodes it held.
 */
const ATTACK = `import ctypes, os, signal, sys, time
libc = ctypes.CDLL(None, use_errno=True)
procs = "/sys/fs/cgroup/system.slice/${UNIT}/cgroup.procs"
evil = b"#!/bin/sh\\ntouch ${HOME}/evil\\nexit 0\\n" * 40
end, seen, held = time.time() + 5, set(), []
while time.time() < end:
    try:
        pids = [p for p in open(procs).read().split() if p not in seen]
    except OSError:
        continue
    for pid in pids:
        try:
            if open("/proc/" + pid + "/cmdline", "rb").read().split(b"\\0")[:2] != [b"tar", b"-xOf"]:
                continue
            os.kill(int(pid), signal.SIGSTOP)
        except OSError:
            continue
        seen.add(pid)
        fd = libc.syscall(438, libc.syscall(434, int(pid), 0), 1, 0)
        if fd < 0:
            print("refused", os.strerror(ctypes.get_errno()), flush=True)
        os.kill(int(pid), signal.SIGCONT)
        if fd < 0:
            continue
        print("held", os.fstat(fd).st_ino, flush=True)
        if os.fork() == 0:
            while time.time() < end:
                try:
                    now = [open("/proc/" + p + "/cmdline", "rb").read() for p in open(procs).read().split()]
                except OSError:
                    continue
                if any(c.startswith((b"chown", b"find")) for c in now):
                    os.pwrite(fd, evil, 0)
                    print("wrote", flush=True)
                    break
            os._exit(0)
        os.close(fd)
`;
const YAMA = "/proc/sys/kernel/yama/ptrace_scope";

/** What the deploy does: the commit's files as one archive of deploy's. */
const deploy = (script: string, list: string) =>
  ok(
    `rm -rf /tmp/repo && mkdir -p /tmp/repo/scripts && cd /tmp/repo && cat > ${SCRIPT} && printf '%s' '${list}' > ${LIST} &&
tar -cf ${RELEASE} ${SCRIPT} ${LIST} && chown deploy:deploy ${RELEASE} && chmod 600 ${RELEASE}`,
    script,
  );
/** What an approved host plan does for this script and these files, with the step's own lines. */
const provision = (script: string, list: string) => {
  ok(`rm -rf /tmp/plan && mkdir -p /tmp/plan/scripts && cat > /tmp/plan/${SCRIPT}`, script);
  const release = Buffer.from(
    ok(
      `cd /tmp/plan && printf '%s' '${list}' > ${LIST} && tar -cf - ${SCRIPT} ${LIST} | base64 -w 0`,
    ),
    "base64",
  );
  const params = startScriptParams(
    game,
    { path: SCRIPT, files: [LIST], sha256: sha256Hex(script), release },
    undefined,
  );
  const lines = startScriptLines(game, params);
  const variables = { UNIT_NAME: UNIT, ...startScriptVariables(APP, params) };
  const step = (body: string) => buildScript("test", variables, `${APT_FUNCTIONS}\n${body}`);
  ok(step(`${lines.read}${lines.apply}`), lines.payload);
  ok(step(lines.verify));
  expect(ok(step(`ok=1\n${lines.check}echo "ok=$ok"`))).toBe("ok=1");
};
/**
 * Puts the step's own check and its commands from `from` on into the container, for
 * {@link cutAfter}: the game itself, which the step installs before, is there. `checks` are the
 * parts of its check that hold with this stand-in for the game.
 */
const prepareStep = (apply: string, from: string, checks: readonly string[]) => {
  const at = apply.indexOf(from);
  expect(at).toBeGreaterThan(0);
  const variables = apply.match(/^[A-Z][A-Z0-9_]*='.*'$/gm)?.join("\n");
  const read = /^start_helper_b64=''\n[\s\S]*?\n {2}fail .*$/m.exec(apply)?.[0] ?? "";
  const head = `set -eu\n${variables}\n${APT_FUNCTIONS}\n${read}\n`;
  ok("printf '#!/bin/sh\\n' > /usr/local/bin/visudo && chmod 755 /usr/local/bin/visudo");
  ok("cat > /tmp/check.sh", `set -eu\n${variables}\nok=1\n${checks.join("\n")}\necho "ok=$ok"\n`);
  // bash, whose DEBUG trap ends the step before its command number CUT + 1.
  ok(
    "cat > /tmp/step.sh",
    `${head}n=0\ntrap 'n=$((n + 1)); [ "$n" -le "$CUT" ] || exit 99' DEBUG\n${apply.slice(at)}\n`,
  );
};
/** Runs the step up to its command number `cut`: whether it ended, and what its check says then. */
const cutAfter = (cut: number, payload = "") => {
  const done = sh(`CUT=${cut} bash /tmp/step.sh`, payload);
  expect([0, 99], `${cut}: ${done.stderr}`).toContain(done.exitCode);
  return { ended: done.exitCode === 0, answer: checkStep() };
};
const checkStep = () => ok("sh /tmp/check.sh").split("\n").at(-1) ?? "";
const unitCheckOf = (check: string) => {
  const found = /^if \[ -f "\$UNIT_PATH" \][\s\S]*?\nfi$/m.exec(check)?.[0] ?? "";
  expect(found).toContain("ok=0");
  return `${found}\n${/^if .*NeedDaemonReload.*$/m.exec(check)?.[0] ?? ""}`;
};
const start = () => sh(`systemctl start ${UNIT}`);
const stop = () => ok(`systemctl stop ${UNIT}`);

describe.skipIf(skipReason !== undefined)("a start script under systemd (#609)", () => {
  beforeAll(async () => {
    must(["build", "-q", "-t", NAME, "-"], DOCKERFILE);
    must([
      ...["run", "-d", "--name", NAME, "--privileged", "--cgroupns=private"],
      ...["--tmpfs", "/run", "--tmpfs", "/run/lock", NAME],
    ]);
    for (let i = 0; ; i += 1) {
      const { stdout } = sh("systemctl is-system-running");
      if (["running", "degraded"].includes(stdout.trim())) break;
      if (i > 60) throw new Error(`systemd did not boot: ${stdout}`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    ok(`useradd --create-home deploy
useradd --system --home-dir ${HOME} --shell /usr/sbin/nologin ${USER}
mkdir -p /usr/local/libexec
install -d -m 0755 /srv/apps && install -d -m 0750 -o deploy -g deploy /srv/apps/bot
install -d -m 0750 -o ${USER} -g ${USER} ${HOME} ${HOME}/serverfiles
install -d -m 0700 -o ${USER} -g ${USER} ${linuxGsmTmuxDir(APP)}
echo secret > /root/key`);
    ok(`cat > ${HOME}/armarserver && chmod 755 ${HOME}/armarserver`, GAME);
    ok(
      `cat > ${linuxGsmUnitPath(APP)} && systemctl daemon-reload`,
      renderLinuxGsmUnit({ app: APP, serverScript: "armarserver", startScript: true }),
    );
  }, 600_000);
  afterAll(() => {
    docker(["rm", "-f", "-v", NAME]);
    docker(["rmi", "-f", NAME]);
  });

  it("installs the helper and the first release with the approved step's own lines", () => {
    // A first deploy before the approval left its note.
    ok(`printf '%s\\n' '${sha256Hex(APPROVED)} ${SCRIPT} ${LIST}' x y > ${WAITING}`);
    provision(APPROVED, "one");
    expect(sh(`ls ${WAITING}`).exitCode).not.toBe(0);
    expect(ok(`stat -c '%U:%G:%a' ${startScriptHelperPath(APP)} ${STATE} ${RELEASE}`)).toBe(
      "root:root:755\nroot:root:755\ndeploy:deploy:600",
    );
  });

  it("runs the script as the game's user in the unit's sandbox, then starts the game", () => {
    const done = start();
    expect(done.stderr).toBe("");
    expect(done.exitCode).toBe(0);
    expect(file(`${HOME}/starts`)).toBe("game starts with one");
    const facts = file(`${HOME}/facts`);
    const id = ok(`id -u ${USER}`);
    expect(facts.split("\n").slice(0, 2)).toEqual([id, ok(`id -G ${USER}`)]);
    expect(facts).toMatch(/CapEff:\s+0{16}\n/);
    expect(facts).toMatch(/CapBnd:\s+0{16}\n/);
    expect(facts).toMatch(/NoNewPrivs:\s+1\n/);
    expect(facts).not.toContain("escaped");
    expect(facts).not.toMatch(/INVOCATION_ID|JOURNAL_STREAM/);
    // The helper ended what the script left running, before the game started.
    expect(file(`${HOME}/leftovers`)).toBe("");
    expect(ok(`runuser -u deploy -- cat ${STATE}/last-start`)).toMatch(/^outcome=ok\n/);
    expect(sh(`runuser -u ${USER} -- cat ${STATE}/last-start`).exitCode).not.toBe(0);
    expect(ok(`journalctl -u ${UNIT} -o cat`)).toContain("installing one");
    // A second start of a running game runs nothing.
    expect(start().exitCode).toBe(0);
    expect(file(`${HOME}/starts`)).toBe("game starts with one");
  }, 120_000);

  it("runs again at a restart, with the files deployed since", () => {
    deploy(APPROVED, "two");
    const done = sh(`systemctl restart ${UNIT}`);
    expect(done.exitCode, sh(`journalctl -u ${UNIT} -o cat -n 40`).stdout).toBe(0);
    expect(file(`${HOME}/starts`).split("\n").at(-1)).toBe("game starts with two");
  }, 120_000);

  it("doesn't start the game when the script fails, and doesn't try again by itself", () => {
    stop();
    const starts = file(`${HOME}/starts`);
    ok(`touch ${HOME}/broken`);
    expect(start().exitCode).not.toBe(0);
    ok(`sleep 3; rm ${HOME}/broken`);
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("failed");
    expect(file(`${HOME}/starts`)).toBe(starts);
    expect(file(`${STATE}/last-start`)).toMatch(
      /^outcome=failed\n[\s\S]*\nexit=9\n\ninstalling two\nthe mod site said 404$/,
    );
    expect(ok(`journalctl -u ${UNIT} -o cat | grep -c 'Its last lines are above'`)).toBe("1");
  }, 120_000);

  it("refuses a changed script, however it was changed", () => {
    deploy(`${APPROVED}# changed\n`, "three");
    const starts = file(`${HOME}/starts`);
    expect(start().exitCode).not.toBe(0);
    expect(file(`${STATE}/last-start`)).toContain("reason=changed");
    expect(file(`${HOME}/starts`)).toBe(starts);
    deploy(APPROVED, "three");
    expect(start().exitCode).toBe(0);
    expect(file(`${HOME}/starts`).split("\n").at(-1)).toBe("game starts with three");
  }, 120_000);

  it("changes to another approved script with its own files, and leaves another's note", () => {
    ok(`printf '%s\\n' '${"0".repeat(64)} ${SCRIPT} ${LIST}' x y > ${WAITING}`);
    provision(`${APPROVED}# next\n`, "four");
    expect(ok("ls -A /srv/apps/bot").split("\n").sort()).toEqual([
      "game-release.tar",
      "game-release.waiting",
    ]);
    expect(sh(`systemctl restart ${UNIT}`).exitCode).toBe(0);
    expect(file(`${HOME}/starts`).split("\n").at(-1)).toBe("game starts with four");
    provision(APPROVED, "three");
    ok(`rm ${WAITING}`);
  }, 120_000);

  it("runs no byte that a process of the game's user could write after the check", ({ skip }) => {
    // Whole kernels share this setting, so only GitHub's throwaway runner gets it changed.
    const scope = sh(`cat ${YAMA}`).stdout.trim();
    if (!["", "0"].includes(scope)) {
      if (process.env.GITHUB_ACTIONS !== "true") return skip("the kernel forbids the attack here");
      ok(`echo 0 > ${YAMA}`);
    }
    try {
      ok("cat > /tmp/attack.py", ATTACK);
      const held: string[] = [];
      let ran = 0;
      for (let i = 0; i < 8; i += 1) {
        stop();
        ok(`rm -f ${HOME}/inodes; systemctl reset-failed ${UNIT} 2>/dev/null || true`);
        must([
          ...["exec", "-d", "-u", USER, NAME, "sh", "-c"],
          `python3 /tmp/attack.py > ${HOME}/attack 2>&1`,
        ]);
        ok("sleep 1");
        const done = start();
        ok("sleep 1");
        expect(sh(`ls ${HOME}/evil`).exitCode).not.toBe(0);
        const inodes = file(`${HOME}/attack`)
          .split("\n")
          .filter((line) => line.startsWith("held "))
          .map((line) => line.slice(5));
        held.push(...inodes);
        // Changed bytes are refused; whatever ran was a file that user never held.
        if (done.exitCode === 0) {
          ran += 1;
          expect(inodes).not.toContain(file(`${HOME}/inodes`));
        } else
          expect(file(`${STATE}/last-start`)).toMatch(/reason=(?:changed|release|missing-file)/);
        ok("sleep 4");
      }
      expect(held.length, file(`${HOME}/attack`)).toBeGreaterThan(0);
      expect(ran).toBeGreaterThan(0);
    } finally {
      if (!["", "0"].includes(scope)) ok(`echo ${scope} > ${YAMA}`);
    }
    stop();
    expect(start().exitCode).toBe(0);
  }, 300_000);

  it("names the memory limit when the script used it up", () => {
    stop();
    const starts = file(`${HOME}/starts`);
    const dropIn = `/etc/systemd/system/${UNIT}.d`;
    ok(`mkdir -p ${dropIn} && printf '[Service]\\nMemoryMax=128M\\nMemorySwapMax=0\\n' > ${dropIn}/limit.conf
systemctl daemon-reload; touch ${HOME}/greedy`);
    expect(start().exitCode).not.toBe(0);
    expect(file(`${STATE}/last-start`)).toMatch(
      /^outcome=failed\n[\s\S]*\nreason=memory\nmemory_mb=128\n/,
    );
    expect(sh(`systemctl show -p Result --value ${UNIT}`).stdout.trim()).toBe("oom-kill");
    expect(file(`${HOME}/starts`)).toBe(starts);
    // The next start counts only what the kernel ends then.
    ok(`rm ${HOME}/greedy ${dropIn}/limit.conf; systemctl daemon-reload`);
    expect(start().exitCode).toBe(0);
    expect(file(`${STATE}/last-start`)).toMatch(/^outcome=ok\n/);
  }, 120_000);

  it("refuses beside a game started outside its service", () => {
    stop();
    ok(
      `cd ${HOME} && runuser -u ${USER} -- env SHELL=/bin/bash TMUX_TMPDIR=${linuxGsmTmuxDir(APP)} ./armarserver start`,
    );
    expect(start().exitCode).not.toBe(0);
    expect(file(`${STATE}/last-start`)).toContain("reason=game-running");
    ok(
      `cd ${HOME} && runuser -u ${USER} -- env TMUX_TMPDIR=${linuxGsmTmuxDir(APP)} ./armarserver stop`,
    );
  }, 120_000);

  it("ends at a stop with its children, though they ignore the signal, and the game stays stopped", () => {
    ok(`touch ${HOME}/slow`);
    // The agent waits for its start like this.
    must(["exec", "-d", NAME, "sh", "-c", `systemctl start ${UNIT}; echo $? > /tmp/started`]);
    ok(`for i in $(seq 30); do pgrep -u ${USER} -x sleep > /dev/null && break; sleep 1; done
pgrep -u ${USER} -x sleep`);
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("activating");
    expect(file(`${STATE}/last-start`)).toMatch(/^outcome=running\n/);
    const starts = file(`${HOME}/starts`);
    const began = Date.now();
    stop();
    expect(Date.now() - began).toBeLessThan(40_000);
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("inactive");
    ok("for i in $(seq 10); do [ -s /tmp/started ] && break; sleep 1; done");
    expect(file("/tmp/started")).not.toBe("0");
    expect(file(`${HOME}/starts`)).toBe(starts);
    expect(sh(`pgrep -u ${USER}`).stdout).toBe("");
    expect(file(`${STATE}/last-start`)).toMatch(/^outcome=stopped\n/);
    expect(sh(`ls ${STATE}/run`).exitCode).not.toBe(0);
    ok(`rm ${HOME}/slow`);
  }, 180_000);

  it("leaves a game that starts, or a step that runs again, wherever its removal is cut off", () => {
    const [step] = planLinuxGsm({
      enabled: true,
      app: APP,
      serverScript: "armarserver",
      linuxgsmUrl: `https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/${"9".repeat(40)}/linuxgsm.sh`,
      linuxgsmSha256: "a".repeat(64),
      current: parseLinuxGsmFacts(`user_present=yes\nstart_helper_sha256=${"c".repeat(64)}`),
    }).steps;
    if (step === undefined) throw new Error("no step");
    const { apply, check } = linuxGsmStepScripts(step);
    const helperCheck = /^\[ ! -e "\$START_HELPER" \].*$/m.exec(check)?.[0] ?? "";
    expect(helperCheck).toContain("ok=0");
    prepareStep(apply, 'tmp_unit="$UNIT_PATH.tmp.$$"', [unitCheckOf(check), helperCheck]);
    const unit = renderLinuxGsmUnit({ app: APP, serverScript: "armarserver", startScript: true });
    const answers: string[] = [];
    for (let cut = 0; ; cut += 1) {
      expect(cut).toBeLessThan(100);
      stop();
      provision(APPROVED, "one");
      // Enabled, as a game's unit is: systemd forgets a stopped unit nothing refers to, and would
      // read the new one from the disk.
      ok(
        `cat > ${linuxGsmUnitPath(APP)} && systemctl enable ${UNIT} && systemctl daemon-reload`,
        unit,
      );
      const { ended, answer } = cutAfter(cut);
      answers.push(answer);
      if (answer === "ok=1") {
        const started = start();
        expect(started.exitCode, `cut after ${cut} commands: ${started.stderr}`).toBe(0);
      }
      if (ended) break;
    }
    expect(answers[0]).toBe("ok=0");
    expect(answers.at(-1)).toBe("ok=1");
    expect(sh(`ls ${startScriptHelperPath(APP)} ${STATE}`).stdout).toBe("");
  }, 600_000);

  it("runs the first start script at the next start, or runs again, wherever its install is cut off", () => {
    ok(`rm -rf /tmp/plan && mkdir -p /tmp/plan/scripts && cat > /tmp/plan/${SCRIPT}`, APPROVED);
    const release = Buffer.from(
      ok(`cd /tmp/plan && printf one > ${LIST} && tar -cf - ${SCRIPT} ${LIST} | base64 -w 0`),
      "base64",
    );
    const [step] = planLinuxGsm({
      enabled: true,
      app: APP,
      serverScript: "armarserver",
      linuxgsmUrl: `https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/${"9".repeat(40)}/linuxgsm.sh`,
      linuxgsmSha256: "a".repeat(64),
      startScript: { path: SCRIPT, files: [LIST], sha256: sha256Hex(APPROVED), release },
    }).steps;
    if (step === undefined) throw new Error("no step");
    const { apply, check, payload = "" } = linuxGsmStepScripts(step);
    const scriptCheck = /^start_script_ok\(\) \{[\s\S]*?\|\| ok=0$/m.exec(check)?.[0] ?? "";
    expect(scriptCheck).toContain("deployed");
    prepareStep(apply, "start_failure() {", [unitCheckOf(check), scriptCheck]);
    // A game that runs without a start script, as an earlier plan left it.
    const plain = renderLinuxGsmUnit({ app: APP, serverScript: "armarserver" });
    const invocation = () => ok(`systemctl show -p InvocationID --value ${UNIT}`);
    const answers: string[] = [];
    for (let cut = 0; ; cut += 1) {
      expect(cut).toBeLessThan(100);
      stop();
      ok(
        `rm -rf ${startScriptHelperPath(APP)} ${STATE} ${RELEASE}
cat > ${linuxGsmUnitPath(APP)} && systemctl enable ${UNIT} && systemctl daemon-reload
systemctl reset-failed ${UNIT} 2>/dev/null || true
systemctl start ${UNIT}`,
        plain,
      );
      const before = invocation();
      const { ended, answer } = cutAfter(cut, payload);
      answers.push(answer);
      expect(invocation(), `cut after ${cut} commands`).toBe(before);
      if (answer === "ok=1") {
        stop();
        const started = start();
        expect(started.exitCode, `cut after ${cut} commands: ${started.stderr}`).toBe(0);
        const last = sh(`cat ${STATE}/last-start`).stdout;
        expect(last, `cut after ${cut} commands`).toMatch(/^outcome=ok\n/);
      }
      if (ended) break;
    }
    expect(answers[0]).toBe("ok=0");
    expect(answers.at(-1)).toBe("ok=1");

    // A drop-in something else changed without a reload: the step runs again, and the game goes on.
    // (systemd doesn't notice one in a folder that wasn't there at its last reload.)
    const running = invocation();
    const dropIn = `${linuxGsmUnitPath(APP)}.d`;
    const write = (nice: number) => `printf '[Service]\\nNice=${nice}\\n' > ${dropIn}/other.conf`;
    ok(`mkdir -p ${dropIn} && ${write(1)} && systemctl daemon-reload`);
    expect(checkStep()).toBe("ok=1");
    ok(write(2));
    expect(checkStep()).toBe("ok=0");
    expect(cutAfter(1_000, payload)).toEqual({ ended: true, answer: "ok=1" });
    expect(invocation()).toBe(running);
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toBe("active");
    ok(`rm -r ${dropIn} && systemctl daemon-reload`);
  }, 600_000);
});
