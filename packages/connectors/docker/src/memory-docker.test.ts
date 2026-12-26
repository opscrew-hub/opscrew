/**
 * A container's folder in memory against the local Docker (`ContainerSpec.memory`): what an archive
 * puts there once the container runs is on a tmpfs, never in the container's own layer or in the
 * volume's folder on the disk, and gone after a kill. It pulls the pinned busybox, so it runs only
 * with OPSCREW_DOCKER_TESTS=1, and removes what it made.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { NodeStreamRunner } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerClient } from "./client";
import { dialStdioTransport } from "./dial-stdio";
import { runOneOff } from "./one-off";
import { tarStream } from "./tar";

const BUSYBOX =
  "busybox:1.38.0@sha256:a46257e06c82ad85242d0d38077d0a52d9896389ca60a1a59d3463db586e5fa4";

const docker = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("docker", args, { encoding: "utf8" });
  if (status !== 0) throw new Error(stderr);
  return stdout;
};

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[connector-docker] skipping the folder in memory: ${reason}`);

describe.skipIf(reason !== undefined)("a container's folder in memory, against Docker", () => {
  const runner = new NodeStreamRunner();
  const transport = dialStdioTransport(() => runner.open("docker", ["system", "dial-stdio"]));
  const client = dockerClient(transport);
  const ids: string[] = [];
  const file = { type: "file", mode: 0o600, uid: 0, gid: 0 } as const;
  const word = randomBytes(24).toString("hex");
  const put = (id: string, text = word) =>
    client.putArchive(
      id,
      "/",
      tarStream([{ ...file, name: "opscrew/word", data: Buffer.from(`${text}\n`) }]),
    );

  beforeAll(async () => {
    await client.pullImage(BUSYBOX);
  }, 120_000);
  afterAll(async () => {
    for (const id of ids) await client.removeContainer(id).catch(() => {});
    await transport.close?.();
  }, 60_000);

  it("gives a running container the file on a tmpfs, and leaves no volume", async () => {
    let volume = "";
    const { exitCode, stdout } = await runOneOff(
      client,
      {
        image: BUSYBOX,
        cmd: [
          "sh",
          "-c",
          "until [ -s /opscrew/word ]; do sleep 0.1; done; cat /opscrew/word; stat -c '%a %u' /opscrew /opscrew/word; grep ' /opscrew ' /proc/mounts",
        ],
        memory: "/opscrew",
      },
      undefined,
      async (id) => {
        volume = docker("inspect", "-f", "{{range .Mounts}}{{.Name}}{{end}}", id).trim();
        await put(id);
      },
    );
    expect(exitCode).toBe(0);
    const [said, ...rest] = stdout.trim().split("\n");
    expect(said).toBe(word);
    expect(rest.slice(0, 2)).toEqual(["700 0", "600 0"]);
    expect(rest[2]).toMatch(/^tmpfs \/opscrew tmpfs /);
    expect(volume).toMatch(/^[0-9a-f]{64}$/);
    expect(await client.volumeExists(volume)).toBe(false);
  }, 120_000);

  it("has nothing on the disk while it runs, or after a kill", async () => {
    const id = await client.createContainer({
      image: BUSYBOX,
      cmd: ["sleep", "600"],
      memory: "/opscrew",
    });
    ids.push(id);
    await client.startContainer(id);
    await put(id, "first");
    await put(id);
    expect(docker("exec", id, "cat", "/opscrew/word").trim()).toBe(word);
    // The container's own layer has at most the mount's empty folder.
    expect(docker("diff", id)).not.toContain("word");
    const volume = docker("inspect", "-f", "{{range .Mounts}}{{.Name}}{{end}}", id).trim();
    docker("kill", id);
    // Mounted by its name alone: a fresh, empty tmpfs again.
    const left = docker("run", "--rm", "-v", `${volume}:/left`, BUSYBOX, "ls", "-A", "/left");
    expect(left.trim()).toBe("");
  }, 120_000);
});
