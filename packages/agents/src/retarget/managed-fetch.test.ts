import { spawn } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerClient } from "@opscrew/connector-docker";
import { type FakeContainer, FakeDocker, type FakeFile } from "@opscrew/connector-docker/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { FETCH_PROGRAM, fetchDump, OPEN_PROGRAM } from "./managed-fetch";

const URL_ = "https://bucket.example/dumps/move.dump?X-Signature=0123";
const PLACE = { region: "eu-central-1", task: { bucket: "b" }, file: "move.dump" };
const DUMP = { volume: "opscrew-move-dump-shop", name: "app.dump", bytes: 12 };

function world(
  answer: { exitCode: number; stdout?: string },
  sealed?: { name: string; key: string },
) {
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
      return {
        url: URL_,
        headers: { authorization: "a login" },
        ...(sealed === undefined ? {} : { sealed }),
      };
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

  it("opens an encrypted one, whose key is in memory alone too", async () => {
    const sealed = { name: "move.dump", key: "the key" };
    const { ran, fetch } = world({ exitCode: 0, stdout: '{"bytes":12}\n' }, sealed);
    await fetch();
    const { memory, ...shown } = ran[0] as (typeof ran)[number];
    expect(shown.cmd).toContain(OPEN_PROGRAM);
    expect(JSON.stringify(shown)).not.toContain("the key");
    expect(JSON.parse(memory?.get("fetch.json")?.data?.toString() ?? "")).toMatchObject({
      sealed,
      bytes: 12,
    });
    await expect(
      world({ exitCode: 1, stdout: '{"why":"401"}\n' }, sealed).fetch(),
    ).rejects.toMatchObject({ hint: expect.stringContaining("lasts about an hour") });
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

describe("the program that opens an encrypted one (feature 104)", () => {
  const NAME = "move.dump";

  /** Runs it against a registry that sends the reader on to a storage, which `storage` plays. */
  async function run(input: {
    plain: Buffer;
    damage?: (blob: Buffer) => Buffer;
    name?: string;
    storage?: (blob: Buffer, range: string | undefined, answer: ServerResponse) => boolean;
  }) {
    const key = randomBytes(32);
    const start = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, start).setAAD(Buffer.from(NAME));
    const right = Buffer.concat([
      start,
      cipher.update(input.plain),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const blob = input.damage?.(right) ?? right;
    const asked: [string | undefined, string | undefined, string | undefined][] = [];
    const server = createServer(({ url, headers }, answer) => {
      asked.push([url, headers.authorization, headers.range]);
      if (url === "/blob") return void answer.writeHead(307, { location: "/storage?sig=1" }).end();
      if (input.storage?.(blob, headers.range, answer) === true) return;
      const from = Number(/^bytes=(\d+)-$/.exec(headers.range ?? "")?.[1] ?? 0);
      answer.writeHead(from > 0 ? 206 : 200).end(blob.subarray(from));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const folder = await mkdtemp(join(tmpdir(), "opscrew-open-"));
    onTestFinished(async () => {
      server.close();
      await rm(folder, { recursive: true, force: true });
    });
    const file = join(folder, "app.dump");
    await writeFile(file, "an older dump");
    const from = join(folder, "from.json");
    const given = {
      file,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/blob`,
      headers: { authorization: "Bearer pull" },
      sealed: { name: input.name ?? NAME, key: key.toString("base64") },
      bytes: input.plain.length,
    };
    await writeFile(from, JSON.stringify(given));
    const child = spawn(process.execPath, ["-e", OPEN_PROGRAM, from]);
    let printed = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk: Buffer) => {
        printed += chunk.toString();
      });
    }
    const code = await new Promise((resolve) => child.on("close", resolve));
    return { code, printed: printed.trim(), asked, data: await readFile(file) };
  }

  it.each([0, 1, 700_001])(
    "writes a file of %i bytes as it was",
    async (bytes) => {
      const plain = randomBytes(bytes);
      const { code, printed, data, asked } = await run({ plain });
      expect({ code, printed }).toEqual({ code: 0, printed: `{"bytes":${bytes}}` });
      expect(data.equals(plain)).toBe(true);
      // The storage's address has its own sign-in.
      expect(asked).toEqual([
        ["/blob", "Bearer pull", undefined],
        ["/storage?sig=1", undefined, undefined],
      ]);
    },
    20_000,
  );

  it("goes on where the line broke off, also when all of it comes again", async () => {
    const plain = randomBytes(300_000);
    let time = 0;
    const { code, data, asked } = await run({
      plain,
      storage: (blob, range, answer) => {
        time++;
        const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
        // In the start of the seal, in the file, all of it again, and in the tag.
        const upTo = [7, 100_000, 200_000, blob.length - 5][time - 1];
        if (upTo === undefined) return false;
        const begin = time === 3 ? 0 : from;
        answer.writeHead(begin > 0 ? 206 : 200, { "content-length": String(blob.length - begin) });
        answer.write(blob.subarray(begin, upTo), () => setTimeout(() => answer.destroy(), 100));
        return true;
      },
    });
    expect(code).toBe(0);
    expect(data.equals(plain)).toBe(true);
    expect(asked.flatMap(([url, , range]) => (url === "/blob" ? [range] : []))).toEqual([
      undefined,
      "bytes=7-",
      "bytes=100000-",
      "bytes=200000-",
      "bytes=300023-",
    ]);
  }, 40_000);

  it.each([
    ["changed", (blob: Buffer) => Buffer.from(blob).fill((blob[40] ?? 0) ^ 1, 40, 41), "CHANGED"],
    ["longer", (blob: Buffer) => Buffer.concat([blob, Buffer.from("x")]), "SIZE"],
  ])(
    "never ends well with one that is %s",
    async (_what, damage, why) => {
      const { code, printed } = await run({ plain: randomBytes(5000), damage });
      expect({ code, printed }).toEqual({ code: 1, printed: `{"why":"${why}"}` });
    },
    20_000,
  );

  it("never ends well with another file's, and says only a refusal's number", async () => {
    const other = await run({ plain: randomBytes(5000), name: "other.dump" });
    expect(other.printed).toBe('{"why":"CHANGED"}');
    const refused = await run({
      plain: randomBytes(5000),
      storage: (_blob, _range, answer) => {
        answer.writeHead(403).end("<Error>the address</Error>");
        return true;
      },
    });
    expect(refused.printed).toBe('{"why":"403"}');
    expect(refused.code).toBe(1);
  }, 20_000);
});
