import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerClient } from "@opscrew/connector-docker";
import { type FakeContainer, FakeDocker } from "@opscrew/connector-docker/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it } from "vitest";
import { SEND_PROGRAM, sendDump } from "./managed-send";

const SECRET_URL = "https://bucket.example/dumps/move.dump?X-Signature=0123";
const PLACE = { region: "eu-central-1", task: { bucket: "b" }, file: "move.dump" };

/** The old server's Docker with a dump of 12 bytes, and a cloud that takes it in two parts. */
function world(answer: (container: FakeContainer) => { exitCode: number; stdout?: string }) {
  const docker = new FakeDocker();
  docker.images.add(IMAGES.nodeAlpine.ref);
  const file = { type: "file", mode: 0o600, uid: 0, gid: 0 } as const;
  docker.addVolume("opscrew-move-dump-shop", {
    "app.dump": { ...file, data: Buffer.from("hello, cloud") },
  });
  const ran: FakeContainer[] = [];
  docker.onStart = (container) => {
    ran.push({ ...container });
    return container.cmd[0] === "stat" ? { exitCode: 0, stdout: "12\n" } : answer(container);
  };
  const said: unknown[] = [];
  const connector = {
    startDumpUpload: async (input: unknown) => {
      said.push(input);
      return {
        parts: [
          { url: `${SECRET_URL}&part=1`, headers: {}, offset: 0, bytes: 8 },
          { url: `${SECRET_URL}&part=2`, headers: {}, offset: 8, bytes: 4 },
        ],
        finish: async (etags: readonly (string | undefined)[]) => void said.push({ etags }),
        cancel: async () => void said.push("cancelled"),
      };
    },
  };
  const send = (dump: Parameters<typeof sendDump>[3]) =>
    sendDump({ client: dockerClient(docker) }, connector, PLACE, dump, "AWS");
  return { docker, ran, said, send };
}
const DUMP = { volume: "opscrew-move-dump-shop", name: "app.dump" };
const sent = '{"part":0,"etag":"\\"a\\""}\n{"part":1,"etag":"\\"b\\""}\n';

describe("a dump that the old server sends to a cloud (feature 104)", () => {
  it("goes in the parts the cloud asks for, whose addresses are in a file alone", async () => {
    const { docker, ran, said, send } = world(() => ({ exitCode: 0, stdout: sent }));
    await send(DUMP);
    expect(said).toEqual([{ ...PLACE, bytes: 12 }, { etags: ['"a"', '"b"'] }]);
    const [, sender] = ran;
    expect(sender?.mounts).toEqual([
      { type: "volume", source: DUMP.volume, target: "/dump", readOnly: true },
    ]);
    const { files, ...shown } = sender ?? {};
    expect(JSON.stringify(shown)).not.toContain("X-Signature");
    const given = files?.get("tmp/opscrew-send.json");
    expect(given?.mode).toBe(0o600);
    expect(given?.data?.toString()).toContain("X-Signature");
    expect([...docker.containers]).toEqual([]);
  });

  it("sends a small file that isn't in the volume the same way", async () => {
    const { ran, said, send } = world(() => ({ exitCode: 0, stdout: sent }));
    await send({ data: Buffer.from("-- nothing\n"), goesWith: "opscrew-move-dump-shop-mysql" });
    expect(said[0]).toEqual({ ...PLACE, bytes: 11 });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.mounts).toEqual([]);
    // By which a killed run's container goes with the volume.
    expect(ran[0]?.labels).toMatchObject({ "opscrew.move-dump": "opscrew-move-dump-shop-mysql" });
    expect(ran[0]?.files?.get("tmp/opscrew-send.dump")?.data?.toString()).toBe("-- nothing\n");
  });

  it("ends the upload when the old server can't send it, and says why without an address", async () => {
    const { said, send } = world(() => ({
      exitCode: 1,
      stdout: '{"failed":0,"why":"ECONNREFUSED"}\n',
    }));
    const error = await send(DUMP).catch((thrown: Error) => thrown);
    expect(error).toMatchObject({
      message: "The old server could not send the database's copy to AWS (ECONNREFUSED).",
      hint: expect.stringContaining("port 443"),
    });
    expect(said.at(-1)).toBe("cancelled");
  });

  it("says where a container with the addresses was left", async () => {
    const { docker, send } = world(() => ({ exitCode: 0, stdout: sent }));
    docker.fail("PUT", /archive/, 500, "disk full");
    docker.fail("DELETE", /containers\/0+2/, 500, "busy");
    await expect(send(DUMP)).rejects.toMatchObject({
      message: expect.stringContaining("holds addresses"),
      hint: expect.stringContaining("docker rm -f"),
    });
  });
});

describe("the program that sends it", () => {
  const folders: string[] = [];
  afterEach(async () => {
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  });

  it("puts each part, again where the cloud was busy, and prints no address", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-send-"));
    folders.push(folder);
    const got: { path: string; length: string | undefined; body: string }[] = [];
    let busy = true;
    const server = createServer((request, answer) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString();
        got.push({ path: request.url ?? "", length: request.headers["content-length"], body });
        answer.statusCode = busy ? 503 : 200;
        busy = false;
        answer.setHeader("etag", `"${body.length}"`);
        answer.end("an answer with a secret");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const file = join(folder, "app.dump");
    await writeFile(file, "hello, cloud");
    const part = (name: string, offset: number, bytes: number) => ({
      url: `http://127.0.0.1:${port}/${name}?signature=0123`,
      headers: { "x-kind": "dump" },
      offset,
      bytes,
    });
    const list = join(folder, "parts.json");
    await writeFile(list, JSON.stringify({ file, parts: [part("one", 0, 8), part("two", 8, 4)] }));
    const child = spawn(process.execPath, ["-e", SEND_PROGRAM, list]);
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        printed += chunk.toString();
      });
    }
    const code = await new Promise((resolve) => child.on("close", resolve));
    server.close();
    expect(printed).toBe('{"part":0,"etag":"\\"8\\""}\n{"part":1,"etag":"\\"4\\""}\n');
    expect(code).toBe(0);
    expect(got).toEqual([
      { path: "/one?signature=0123", length: "8", body: "hello, c" },
      { path: "/one?signature=0123", length: "8", body: "hello, c" },
      { path: "/two?signature=0123", length: "4", body: "loud" },
    ]);
  }, 20_000);

  it("sends a part again that Google's answer says it kept only in part", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-send-"));
    folders.push(folder);
    const answers = [
      { status: 308, range: "bytes=0-3" },
      { status: 308, range: "bytes=0-7" },
      { status: 200 },
    ];
    const got: (string | undefined)[] = [];
    const server = createServer((request, answer) => {
      request.resume();
      request.on("end", () => {
        got.push(request.headers["content-range"]);
        const { status, range } = answers.shift() ?? { status: 500 };
        answer.writeHead(status, range === undefined ? {} : { range }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const file = join(folder, "app.dump");
    await writeFile(file, "hello, cloud");
    const parts = [
      { offset: 0, bytes: 8, headers: { "content-range": "bytes 0-7/12" } },
      { offset: 8, bytes: 4, headers: { "content-range": "bytes 8-11/12" } },
    ].map((part) => ({ ...part, url: `http://127.0.0.1:${port}/up` }));
    const list = join(folder, "parts.json");
    await writeFile(list, JSON.stringify({ file, parts }));
    const child = spawn(process.execPath, ["-e", SEND_PROGRAM, list]);
    const status = await new Promise((resolve) => child.on("close", resolve));
    server.close();
    expect(status).toBe(0);
    expect(got).toEqual(["bytes 0-7/12", "bytes 0-7/12", "bytes 8-11/12"]);
  }, 20_000);

  it("ends with the part and the reason", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-send-"));
    folders.push(folder);
    const list = join(folder, "parts.json");
    const file = join(folder, "none.dump");
    // Asking again changes nothing here.
    const url = "ftp://127.0.0.1/one?signature=0123";
    await writeFile(
      list,
      JSON.stringify({ file, parts: [{ url, headers: {}, offset: 0, bytes: 8 }] }),
    );
    const { status, stdout } = spawnSync(process.execPath, ["-e", SEND_PROGRAM, list], {
      encoding: "utf8",
    });
    expect(status).toBe(1);
    expect(stdout).toBe('{"failed":0,"why":"ERR_INVALID_PROTOCOL"}\n');
  }, 20_000);
});
