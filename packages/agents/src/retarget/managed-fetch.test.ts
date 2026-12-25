import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerClient } from "@opscrew/connector-docker";
import { type FakeContainer, FakeDocker, type FakeFile } from "@opscrew/connector-docker/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it } from "vitest";
import { FETCH_PROGRAM, fetchDump } from "./managed-fetch";

const URL_ = "https://bucket.example/dumps/move.dump?X-Signature=0123";
const PLACE = { region: "eu-central-1", task: { bucket: "b" }, file: "move.dump" };
const DUMP = { volume: "opscrew-move-dump-shop", name: "app.dump", bytes: 12 };

function world(answer: { exitCode: number; stdout?: string }) {
  const docker = new FakeDocker();
  docker.images.add(IMAGES.nodeAlpine.ref);
  docker.addVolume(DUMP.volume, {});
  const ran: (FakeContainer & { memory: Map<string, FakeFile> })[] = [];
  docker.onStart = (container) => {
    const { source = "" } = container.mounts.find((mount) => mount.memory === true) ?? {};
    ran.push({ ...container, memory: new Map(docker.volumes.get(source)?.files) });
    return answer;
  };
  const asked: unknown[] = [];
  const connector = {
    openDump: async (input: unknown) => {
      asked.push(input);
      return { url: URL_, headers: { authorization: "a login" } };
    },
  };
  const fetch = () => fetchDump({ client: dockerClient(docker) }, connector, PLACE, DUMP, "AWS");
  return { docker, ran, asked, fetch };
}

describe("a dump that the new server reads from a cloud (feature 104)", () => {
  it("goes into the volume, with the address in a file in memory alone", async () => {
    const { docker, ran, asked, fetch } = world({ exitCode: 0, stdout: '{"bytes":12}\n' });
    await fetch();
    expect(asked).toEqual([PLACE]);
    const [reader] = ran;
    expect(reader?.mounts).toMatchObject([
      { type: "volume", source: DUMP.volume, target: "/dump" },
      { type: "volume", target: "/opscrew", memory: true },
    ]);
    // By which a killed run's container goes with the volume.
    expect(reader?.labels).toMatchObject({ "opscrew.move-dump": DUMP.volume });
    const { memory: files, ...shown } = reader ?? {};
    expect(JSON.stringify(shown)).not.toContain("X-Signature");
    expect(JSON.stringify(shown)).not.toContain("a login");
    const given = files?.get("fetch.json");
    expect(given?.mode).toBe(0o600);
    expect(JSON.parse(given?.data?.toString() ?? "")).toEqual({
      file: "/dump/app.dump",
      url: URL_,
      headers: { authorization: "a login" },
    });
    expect([...docker.containers]).toEqual([]);
  });

  it("says why it couldn't, without the address", async () => {
    await expect(world({ exitCode: 1, stdout: '{"why":"403"}\n' }).fetch()).rejects.toMatchObject({
      message: "The new server could not read the database's copy from AWS (403).",
      hint: expect.stringContaining("port 443"),
    });
    await expect(
      world({ exitCode: 1, stdout: '{"why":"ENOSPC"}\n' }).fetch(),
    ).rejects.toMatchObject({ hint: expect.stringContaining("disk is full") });
  });

  it("refuses a part of the file", async () => {
    await expect(world({ exitCode: 0, stdout: '{"bytes":8}\n' }).fetch()).rejects.toThrow(
      "isn't as large",
    );
  });

  it("says where a container with the address was left", async () => {
    const { docker, fetch } = world({ exitCode: 0, stdout: '{"bytes":12}\n' });
    docker.fail("PUT", /archive/, 500, "disk full");
    docker.fail("DELETE", /containers\/0+1/, 500, "busy");
    await expect(fetch()).rejects.toMatchObject({
      message: expect.stringContaining("on the new server either. It holds an address that gives"),
    });
  });
});

describe("the program that reads it", () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  });

  /** Runs the program against `listener`, with what is in the file before. */
  async function run(listener: RequestListener, before?: string) {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-fetch-"));
    folders.push(folder);
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const file = join(folder, "app.dump");
    if (before !== undefined) await writeFile(file, before);
    const from = join(folder, "from.json");
    const url = `http://127.0.0.1:${port}/dump?signature=0123`;
    await writeFile(from, JSON.stringify({ file, url, headers: { "x-kind": "dump" } }));
    const child = spawn(process.execPath, ["-e", FETCH_PROGRAM, from]);
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        printed += chunk.toString();
      });
    }
    const code = await new Promise((resolve) => child.on("close", resolve));
    server.close();
    return { code, printed, text: await readFile(file, "utf8").catch(() => undefined) };
  }

  it("asks for the rest where the line broke off, over what an earlier run left", async () => {
    const got: (string | undefined)[] = [];
    const { code, printed, text } = await run((request, answer) => {
      got.push(request.headers.range);
      expect(request.headers["x-kind"]).toBe("dump");
      if (got.length === 1) {
        answer.writeHead(200, { "content-length": "12" });
        answer.write("hello, c", () => setTimeout(() => answer.destroy(), 100));
      } else if (got.length === 2) {
        answer.writeHead(503).end("an answer with a secret");
      } else {
        answer.writeHead(206).end("loud");
      }
    }, "an older and longer dump");
    expect(got).toEqual([undefined, "bytes=8-", "bytes=8-"]);
    expect({ code, printed, text }).toEqual({
      code: 0,
      printed: '{"bytes":12}\n',
      text: "hello, cloud",
    });
  }, 30_000);

  it("begins again where the cloud sends all of it", async () => {
    let asked = 0;
    const { text } = await run((_request, answer) => {
      asked++;
      answer.writeHead(200, { "content-length": "12" });
      if (asked > 1) answer.end("hello, cloud");
      else answer.write("hel", () => setTimeout(() => answer.destroy(), 100));
    });
    expect(text).toBe("hello, cloud");
  }, 30_000);

  it("ends at once where the address no longer works, and says only that", async () => {
    let asked = 0;
    const { code, printed } = await run((_request, answer) => {
      asked++;
      answer.writeHead(403).end("<Error>the address</Error>");
    });
    expect({ code, printed, asked }).toEqual({ code: 1, printed: '{"why":"403"}\n', asked: 1 });
  }, 30_000);
});
