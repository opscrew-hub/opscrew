/**
 * The look at the kernel's counters (feature 106, T10607) with a real kernel: a container whose
 * program doesn't answer loses UDP packets and connections and is near its limit of open files,
 * and the look finds that in its own network. It only reads the machine it runs on. It needs root
 * there, so it runs with OPSCREW_DOCKER_TESTS=1 on Linux with sudo, as on GitHub's machine.
 */
import { spawnSync } from "node:child_process";
import type { RemoteExec } from "@opscrew/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lookForTuning } from "./tuning-look";

const NODE =
  "node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53";
const NAME = `opscrew-look-${process.pid}`;

const run = (file: string, args: string[], input = "") => {
  const done = spawnSync(file, args, { encoding: "utf8", input, timeout: 300_000 });
  return { exitCode: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
};

const skipReason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : process.platform !== "linux" || run("sudo", ["-n", "docker", "info"]).exitCode !== 0
      ? "it needs Linux with Docker and sudo without a password"
      : undefined;
if (skipReason) console.warn(`[connector-ssh-host] skipping the look for tuning: ${skipReason}`);

const server: RemoteExec = {
  host: "this machine",
  run: async (command, options) => run("sh", ["-c", command], options?.input),
};

/** It never accepts and never receives; its child sends and connects all the time. */
const DEAF = `
const net = require("node:net"), dgram = require("node:dgram"), fs = require("node:fs");
if (process.argv[2] === "child") {
  const udp = dgram.createSocket("udp4");
  setInterval(() => {
    for (let i = 0; i < 200; i++) udp.send(Buffer.alloc(8000), 5000, "127.0.0.1");
    const sockets = Array.from({ length: 5 }, () => net.connect(6000, "127.0.0.1").on("error", () => {}));
    setTimeout(() => sockets.forEach((socket) => socket.destroy()), 1500);
  }, 500);
} else {
  for (let i = 0; i < 80; i++) fs.openSync("/dev/null");
  const udp = dgram.createSocket("udp4").bind(5000, "127.0.0.1", () =>
    net.createServer().listen({ port: 6000, host: "127.0.0.1", backlog: 1 }, () => {
      require("node:child_process").spawn(process.execPath, [__filename, "child"], { stdio: "inherit" });
      setTimeout(() => { for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); }, 500);
    }));
}`;

describe.skipIf(skipReason !== undefined)("the look for tuning on a real kernel", () => {
  beforeAll(() => {
    const started = run("docker", [
      ...["run", "-d", "--name", NAME, "--init", "--ulimit", "nofile=128:4096"],
      ...[
        "--label",
        "com.docker.compose.project=shop",
        "--label",
        "com.docker.compose.service=app",
      ],
      ...["--memory", "256m", NODE],
      ...["sh", "-c", 'printf %s "$1" >/tmp/deaf.js && exec node /tmp/deaf.js', "sh", DEAF],
    ]);
    if (started.exitCode !== 0) throw new Error(started.stderr);
    run("sleep", ["4"]);
  }, 300_000);
  afterAll(() => {
    run("docker", ["rm", "-f", NAME]);
  });

  it("finds the losses and the limit in the container's own network", async () => {
    const look = await lookForTuning(server, "sudo");
    const app = look.containers.find(({ project }) => project === "shop");
    expect(app).toMatchObject({ service: "app", image: NODE, memoryBytes: 256 * 1024 ** 2 });
    expect(app?.counts?.udpReceive).toBeGreaterThan(0);
    expect(app?.counts?.listenOverflows).toBeGreaterThan(0);
    expect(app?.counts?.sent).toBeGreaterThan(0);
    expect(app?.limits?.somaxconn).toBeGreaterThanOrEqual(128);
    expect(app?.limits?.longestQueue).toBe(1);
    expect(app?.limits?.ports).toMatchObject({ low: 32_768, high: 60_999 });
    expect(app?.limits?.ports.used).toBeGreaterThan(0);
    // Node raises its own soft limit to the hard one.
    expect(app?.files?.limit).toBe(4096);
    expect(app?.files?.used).toBeGreaterThan(80);
    expect(look.memoryFree).toBeGreaterThan(0);
    expect(look.memoryFree).toBeLessThan(1);
    expect(look.virtualization).toMatch(/^[a-z-]+$/);
    expect(look.host.limits?.somaxconn).toBeGreaterThanOrEqual(128);
    expect(look.conntrack?.max).toBeGreaterThan(0);
  }, 90_000);
});
