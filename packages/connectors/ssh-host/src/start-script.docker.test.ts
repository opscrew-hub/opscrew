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
  linuxGsmTmuxDir,
  linuxGsmUnitName,
  linuxGsmUnitPath,
  linuxGsmUser,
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
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus tmux procps \\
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
if [ -e broken ]; then echo "the mod site said 404"; exit 9; fi
(exec -a leftover sleep 600) &
cp "$OPSCREW_RELEASE_FILES/mods.txt" "$OPSCREW_GAME_FILES/mods"
`;

const sh = (script: string, input?: string) =>
  docker(["exec", "-i", NAME, "sh", "-c", script], input);
const ok = (script: string, input?: string) =>
  must(["exec", "-i", NAME, "sh", "-c", script], input);
const file = (path: string) => ok(`cat ${path}`);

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
    expect(sh(`systemctl is-active ${UNIT}`).stdout.trim()).toMatch(/^(?:inactive|failed)$/);
    ok("for i in $(seq 10); do [ -s /tmp/started ] && break; sleep 1; done");
    expect(file("/tmp/started")).not.toBe("0");
    expect(file(`${HOME}/starts`)).toBe(starts);
    expect(sh(`pgrep -u ${USER}`).stdout).toBe("");
    expect(file(`${STATE}/last-start`)).toMatch(/^outcome=stopped\n/);
    expect(sh(`ls ${STATE}/run`).exitCode).not.toBe(0);
  }, 180_000);
});
