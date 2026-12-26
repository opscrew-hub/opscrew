import { spawn, spawnSync } from "node:child_process";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerClient } from "@opscrew/connector-docker";
import { type FakeContainer, FakeDocker, type FakeFile } from "@opscrew/connector-docker/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renewSignIn, SEAL_PROGRAM, SEND_PROGRAM, sendDump } from "./managed-send";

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
  const ran: (FakeContainer & { memory: Map<string, FakeFile> })[] = [];
  docker.onStart = (container) => {
    const { source = "" } = container.mounts.find((mount) => mount.memory === true) ?? {};
    ran.push({ ...container, memory: new Map(docker.volumes.get(source)?.files) });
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
const IN_MEMORY = {
  type: "volume",
  source: expect.any(String),
  target: "/opscrew",
  memory: true,
};
const DUMP = { volume: "opscrew-move-dump-shop", name: "app.dump" };
const sent = '{"part":0,"etag":"\\"a\\""}\n{"part":1,"etag":"\\"b\\""}\n';

describe("a dump that the old server sends to a cloud (feature 104)", () => {
  it("goes in the parts the cloud asks for, whose addresses are in a file in memory alone", async () => {
    const { docker, ran, said, send } = world(() => ({ exitCode: 0, stdout: sent }));
    await send(DUMP);
    expect(said).toEqual([{ ...PLACE, bytes: 12 }, { etags: ['"a"', '"b"'] }]);
    const [, sender] = ran;
    expect(sender?.mounts).toEqual([
      { type: "volume", source: DUMP.volume, target: "/dump", readOnly: true },
      IN_MEMORY,
    ]);
    const { memory: files, ...shown } = sender ?? {};
    // Nothing of it is in the container's own file system, which is on the server's disk.
    expect([...(sender?.files ?? [])]).toEqual([]);
    expect(JSON.stringify(shown)).not.toContain("X-Signature");
    const given = files?.get("send.json");
    expect(given?.mode).toBe(0o600);
    expect(given?.data?.toString()).toContain("X-Signature");
    expect([...docker.containers]).toEqual([]);
  });

  it("sends a small file that isn't in the volume the same way", async () => {
    const { ran, said, send } = world(() => ({ exitCode: 0, stdout: sent }));
    await send({ data: Buffer.from("-- nothing\n"), goesWith: "opscrew-move-dump-shop-mysql" });
    expect(said[0]).toEqual({ ...PLACE, bytes: 11 });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.mounts).toEqual([IN_MEMORY]);
    // By which a killed run's container goes with the volume.
    expect(ran[0]?.labels).toMatchObject({ "opscrew.move-dump": "opscrew-move-dump-shop-mysql" });
    expect(ran[0]?.memory.get("send.dump")?.data?.toString()).toBe("-- nothing\n");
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

  it("waits for its file, which comes once the container runs", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-send-"));
    folders.push(folder);
    const list = join(folder, "parts.json");
    const child = spawn(process.execPath, ["-e", SEND_PROGRAM, list]);
    const ended = new Promise((resolve) => child.on("close", resolve));
    await new Promise((resolve) => setTimeout(resolve, 500));
    await writeFile(list, '{"file":"x","par');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(child.exitCode).toBeNull();
    await writeFile(list, JSON.stringify({ file: "x", parts: [] }));
    expect(await ended).toBe(0);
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

describe("a dump that goes into the app's registry on Azure", () => {
  const KEY = randomBytes(32).toString("base64");
  const DIGEST = `sha256:${"a".repeat(64)}`;

  function registry(
    answer: { exitCode: number; stdout: string },
    cancel: () => Promise<void> = async () => undefined,
  ) {
    const one = world(() => answer);
    const finished: unknown[] = [];
    const connector = {
      startDumpUpload: async () => ({
        parts: [],
        sealed: {
          registry: "https://shop.azurecr.io",
          repository: "opscrew_move_dump",
          name: "move.dump",
          key: KEY,
          token: async () => "a-sign-in",
        },
        finish: async (etags: readonly (string | undefined)[]) => void finished.push(etags),
        cancel,
      }),
    };
    const send = () =>
      sendDump({ client: dockerClient(one.docker) }, connector, PLACE, DUMP, "Microsoft Azure");
    return { ...one, finished, send };
  }

  it("gives the key and the sign-in to the container in files in memory alone", async () => {
    const { finished, ran, send } = registry({
      exitCode: 0,
      stdout: `{"part":0,"etag":"${DIGEST}"}\n`,
    });
    await send();
    expect(finished).toEqual([[DIGEST]]);
    const { memory: files, ...shown } = ran[1] ?? {};
    expect([...(ran[1]?.files ?? [])]).toEqual([]);
    expect(JSON.stringify(shown)).not.toContain(KEY);
    expect(JSON.stringify(shown)).not.toContain("a-sign-in");
    expect(files?.get("send.json")?.data?.toString()).toContain(KEY);
    expect(files?.get("send.token")).toMatchObject({ mode: 0o600 });
    expect(files?.get("send.token")?.data?.toString()).toBe("a-sign-in\n");
  });

  it("says what is left there, and that the registry has no IPv6 address", async () => {
    const { send } = registry({ exitCode: 1, stdout: '{"failed":0,"why":"ENETUNREACH"}\n' }, () =>
      Promise.reject(Object.assign(new Error("It is busy"), { hint: "Remove it with `az acr`." })),
    );
    await expect(send()).rejects.toMatchObject({
      message: expect.stringMatching(/ENETUNREACH.*couldn't delete.*It is busy\./),
      hint: expect.stringMatching(/IPv6.*`az acr`/),
    });
  });

  it("renews the sign-in while the container runs, also after a failure", async () => {
    vi.useFakeTimers();
    try {
      const put = vi.fn(async (_id: string, _path: string, _archive: unknown) => undefined);
      const token = vi.fn(async () => "next").mockRejectedValueOnce(new Error("busy"));
      const end = renewSignIn({ putArchive: put }, "abc", { token });
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(put).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(put).toHaveBeenCalledOnce();
      expect(put.mock.calls[0]?.slice(0, 2)).toEqual(["abc", "/"]);
      end();
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(token).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the program that seals it", () => {
  const CHUNK = 4 * 1024 * 1024;
  const NAME = "move-window.dump";

  /** Runs the program against a registry that `fault` breaks, by the number of the request. */
  async function push(
    plain: Buffer,
    fault: (n: number, line: string) => "cut" | "half" | "lost" | number | undefined = () =>
      undefined,
  ) {
    const key = randomBytes(32);
    const lines: string[] = [];
    let blob = Buffer.alloc(0);
    let done: string | undefined;
    const folder = await mkdtemp(join(tmpdir(), "opscrew-seal-"));
    const signIn = join(folder, "token");
    const server = createServer((request, answer) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const { method, headers } = request;
        const url = new URL(request.url ?? "", "http://registry");
        const at = "/v2/opscrew_move_dump/blobs/uploads/";
        const line = `${method} ${url.pathname.replace(at, "")}${headers["content-range"] === undefined ? "" : ` ${headers["content-range"]}`}`;
        lines.push(line);
        const wrong = fault(lines.length, line);
        if (wrong === "cut") return request.socket.destroy();
        if (typeof wrong === "number") {
          if (wrong === 401) await writeFile(signIn, "second\n");
          return answer.writeHead(wrong).end("an answer with a secret");
        }
        if (headers.authorization === undefined) return answer.writeHead(401).end();
        const body = Buffer.concat(chunks);
        const state = () => ({
          location: `${at}one?_state=${blob.length}`,
          range: `0-${Math.max(0, blob.length - 1)}`,
        });
        if (method === "POST") return answer.writeHead(202, state()).end();
        if (method === "GET") return answer.writeHead(204, state()).end();
        if (method === "HEAD") {
          return answer
            .writeHead(done !== undefined && url.pathname.endsWith(done) ? 200 : 404)
            .end();
        }
        if (method === "PATCH") {
          const [from] = (headers["content-range"] ?? "").split("-").map(Number);
          if (from !== blob.length) return answer.writeHead(416).end();
          blob = Buffer.concat([blob, wrong === "half" ? body.subarray(0, body.length / 2) : body]);
          if (wrong !== undefined) return request.socket.destroy();
          return answer.writeHead(202, state()).end();
        }
        if (method === "PUT") {
          const digest = url.searchParams.get("digest") ?? "";
          const own = `sha256:${createHash("sha256").update(blob).digest("hex")}`;
          if (digest !== own) return answer.writeHead(400).end();
          done = digest;
          if (wrong === "lost") return request.socket.destroy();
          return answer.writeHead(201).end();
        }
        answer.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const file = join(folder, "app.dump");
      const list = join(folder, "send.json");
      await writeFile(file, plain);
      await writeFile(signIn, "first\n");
      const registry = `http://127.0.0.1:${port}`;
      const given = { file, registry, repository: "opscrew_move_dump", name: NAME };
      await writeFile(list, JSON.stringify({ ...given, key: key.toString("base64") }));
      const child = spawn(process.execPath, ["-e", SEAL_PROGRAM, list, signIn]);
      let printed = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          printed += chunk.toString();
        });
      }
      const code = await new Promise((resolve) => child.on("close", resolve));
      const opened = () => {
        const open = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
        open.setAAD(Buffer.from(NAME)).setAuthTag(blob.subarray(-16));
        return Buffer.concat([open.update(blob.subarray(12, -16)), open.final()]);
      };
      return { code, done, lines, opened, printed };
    } finally {
      server.closeAllConnections();
      server.close();
      await rm(folder, { recursive: true, force: true });
    }
  }

  it("pushes the sealed file in chunks and prints its digest alone", async () => {
    const plain = randomBytes(CHUNK + 1000);
    const { code, done, lines, opened, printed } = await push(plain);
    expect(printed).toBe(`{"part":0,"etag":"${done}"}\n`);
    expect(code).toBe(0);
    expect(opened().equals(plain)).toBe(true);
    expect(lines).toEqual([
      "POST ",
      `PATCH one 0-${CHUNK - 1}`,
      `PATCH one ${CHUNK}-${CHUNK + 1027}`,
      "PUT one",
    ]);
  }, 30_000);

  it.each([
    ["a chunk that never came", "cut", `PATCH one 0-${CHUNK - 1}`],
    ["half a chunk", "half", `PATCH one ${CHUNK / 2}-${CHUNK - 1}`],
    ["an answer that got lost", "lost", `PATCH one ${CHUNK}-${CHUNK + 1027}`],
    ["a busy registry", 503, `PATCH one 0-${CHUNK - 1}`],
    ["a sign-in that ran out", 401, `PATCH one 0-${CHUNK - 1}`],
  ] as const)(
    "goes on after %s",
    async (_what, fault, next) => {
      const plain = randomBytes(CHUNK + 1000);
      const { code, lines, opened } = await push(plain, (n) => (n === 2 ? fault : undefined));
      expect(code).toBe(0);
      expect(opened().equals(plain)).toBe(true);
      expect(lines.slice(2, 4)).toEqual(["GET one", next]);
    },
    30_000,
  );

  it("knows the blob whose last answer got lost", async () => {
    const { code, lines, done } = await push(Buffer.from("rows"), (_n, line) =>
      line.startsWith("PUT") ? "lost" : undefined,
    );
    expect(code).toBe(0);
    expect(lines.at(-1)).toBe(`HEAD /v2/opscrew_move_dump/blobs/${done}`);
  }, 30_000);

  it("ends the upload it can't go on with, and says why without the answer", async () => {
    const { code, lines, printed } = await push(Buffer.from("rows"), (_n, line) =>
      line.startsWith("PATCH") ? 403 : undefined,
    );
    expect(code).toBe(1);
    expect(printed).toBe('{"failed":0,"why":"403"}\n');
    expect(lines.at(-1)).toBe("DELETE one");
  }, 30_000);
});
