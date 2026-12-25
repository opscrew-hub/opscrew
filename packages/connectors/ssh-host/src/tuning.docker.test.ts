/**
 * The server's tuning (feature 106, T10606) with a real kernel: a Debian container with a network
 * namespace of its own is the server, and only the two settings that belong to that namespace are
 * tuned, so the machine the test runs on keeps its settings (the last case checks that). A restart
 * of the container gives a new namespace with the kernel's first values, as a server's restart
 * does; `sysctl -p` of OpsCrew's file then stands for systemd-sysctl. The settings of the whole
 * machine (`vm.*`, THP, the CPU governor and others) are tested on a simulated one in
 * tuning.test.ts. Runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { spawnSync } from "node:child_process";
import type { RemoteExec } from "@opscrew/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyHostPlan } from "./apply";
import { hostPlanHash } from "./hash";
import { inspectTuning, planTuning, TUNING_SYSCTL_FILE } from "./tuning";
import type { DesiredTuning } from "./tuning-settings";

const DEBIAN =
  "debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c";
const NAME = `opscrew-tuning-${process.pid}`;
const SOMAXCONN = "net.core.somaxconn";
const SYN = "net.ipv4.tcp_max_syn_backlog";
const KEYS = [SOMAXCONN, SYN] as const;

const docker = (args: string[], input?: string) => {
  const done = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 300_000,
    ...(input === undefined ? {} : { input }),
  });
  return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
};
const must = (args: string[], input?: string): string => {
  const done = docker(args, input);
  if (done.exitCode !== 0) throw new Error(`docker ${args.join(" ")}: ${done.stderr}`);
  return done.stdout.trim();
};

const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : docker(["info", "--format", "{{.OSType}}"]).stdout.trim() !== "linux"
      ? "no Docker engine for Linux containers is running"
      : undefined;
if (skipReason) console.warn(`[connector-ssh-host] skipping the tuning on Debian: ${skipReason}`);

const server: RemoteExec = {
  host: "the container",
  run: async (command, options) =>
    docker(["exec", "-i", NAME, "sh", "-c", command], options?.input ?? ""),
};
const sh = (command: string): string => must(["exec", NAME, "sh", "-c", command]);

const live = (): Record<string, number> =>
  Object.fromEntries(KEYS.map((key) => [key, Number(sh(`sysctl -n ${key}`))]));
const machine = (): string =>
  must([
    ...["run", "--rm", "--network", "host", DEBIAN, "sh", "-c"],
    "cat /proc/sys/net/core/somaxconn /proc/sys/net/ipv4/tcp_max_syn_backlog /proc/sys/vm/swappiness",
  ]);

/** What a restart does: the kernel's own values, then OpsCrew's file. */
const restart = (): void => {
  must(["restart", "-t", "0", NAME]);
  sh(`if [ -f ${TUNING_SYSCTL_FILE} ]; then sysctl -q -p ${TUNING_SYSCTL_FILE}; fi`);
};

const provision = async (app: string, desired: DesiredTuning | undefined) => {
  const plan = planTuning(await inspectTuning(server, "root"), app, desired);
  if (plan === undefined) throw new Error("no plan");
  return applyHostPlan(server, plan, {
    approvedHash: hostPlanHash(plan),
    command: "opscrew provision",
    verifyLogin: async () => true,
  });
};

describe.skipIf(skipReason !== undefined)("the server's tuning on a real kernel", () => {
  let first: Record<string, number>;
  let wanted: DesiredTuning;
  let machineBefore = "";

  beforeAll(() => {
    must(["pull", "-q", DEBIAN]);
    machineBefore = machine();
    // Its own /proc/sys must be writable, which Docker otherwise forbids; no further capability.
    must([
      ...["run", "-d", "--name", NAME, "--init"],
      ...["--security-opt", "systempaths=unconfined", "--security-opt", "apparmor=unconfined"],
      ...[DEBIAN, "sleep", "infinity"],
    ]);
    sh("apt-get -qq update && apt-get -qq install -y --no-install-recommends procps >/dev/null");
    // No systemd in the container, and these two settings need no unit.
    sh("printf '#!/bin/sh\\nexit 1\\n' >/usr/bin/systemctl && chmod 755 /usr/bin/systemctl");
  }, 300_000);
  afterAll(() => {
    docker(["rm", "-f", NAME]);
  });
  beforeEach(() => {
    sh(`rm -rf /etc/opscrew ${TUNING_SYSCTL_FILE} /usr/local/sbin/sysctl`);
    restart();
    first = live();
    wanted = {
      [SOMAXCONN]: String((first[SOMAXCONN] ?? 0) * 2),
      [SYN]: String((first[SYN] ?? 0) * 2),
    };
  }, 60_000);

  const doubled = () => Object.fromEntries(KEYS.map((key) => [key, Number(wanted[key])] as const));

  it("sets the values, keeps them after a restart, and gives back the first ones (SC-10603)", async () => {
    await provision("shop", wanted);
    expect(live()).toEqual(doubled());
    restart();
    expect(live()).toEqual(doubled());
    await provision("shop", undefined);
    expect(live()).toEqual(first);
    expect(sh(`ls -d /etc/opscrew/tuning ${TUNING_SYSCTL_FILE} 2>/dev/null || true`)).toBe("");
    restart();
    expect(live()).toEqual(first);
  }, 120_000);

  it("a cut between the two settings loses nothing: an undo gives back the first ones", async () => {
    // After the first setting is written, every process of the login dies, as in a power cut.
    sh(`cat >/usr/local/sbin/sysctl <<'EOF'
#!/bin/sh
/usr/sbin/sysctl "$@"
code=$?
if [ "$1" = -w ]; then kill -9 -1; fi
exit $code
EOF
chmod 755 /usr/local/sbin/sysctl`);
    await expect(provision("shop", wanted)).rejects.toThrow();
    restart();
    sh("rm -f /usr/local/sbin/sysctl");
    // The files are written before the first change, so the restart already gives both.
    expect(live()).toEqual(doubled());
    await provision("shop", undefined);
    expect(live()).toEqual(first);
  }, 180_000);

  it("leaves a value someone changed since, and names it", async () => {
    await provision("shop", wanted);
    const theirs = Number(wanted[SOMAXCONN]) + 1;
    sh(`sysctl -qw ${SOMAXCONN}=${theirs}`);
    const { notes } = await provision("shop", undefined);
    expect(notes?.join(" ")).toContain(`${SOMAXCONN} is ${theirs} now`);
    expect(live()).toEqual({ ...first, [SOMAXCONN]: theirs });
  }, 120_000);

  it("keeps what another app on the server still asks for", async () => {
    await provision("shop", wanted);
    const higher = Number(wanted[SOMAXCONN]) * 2;
    await provision("radio", { [SOMAXCONN]: String(higher) });
    expect(live()).toEqual({ ...doubled(), [SOMAXCONN]: higher });
    await provision("radio", undefined);
    expect(live()).toEqual(doubled());
    await provision("shop", undefined);
    expect(live()).toEqual(first);
  }, 120_000);

  it("changed nothing on the machine it runs on", () => {
    expect(machine()).toBe(machineBefore);
  }, 60_000);
});
