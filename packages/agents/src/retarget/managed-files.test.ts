import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerClient } from "@opscrew/connector-docker";
import { FakeDocker } from "@opscrew/connector-docker/testing";
import type { ManagedCloudFileVersion } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { IMAGES } from "@opscrew/iac-templates";
import { afterEach, describe, expect, it } from "vitest";
import {
  copyFiles,
  currentFiles,
  FILES_PROGRAM,
  type FilesCopy,
  uncopyable,
} from "./managed-files";

const version = (name: string, more: Partial<ManagedCloudFileVersion> = {}) => ({
  name,
  id: `v1-${name}`,
  at: "2026-12-01T00:00:00.000Z",
  current: true,
  bytes: 5,
  checksum: "1",
  ...more,
});
const KEY = {
  accessKeyId: "KEYID",
  secretAccessKey: fakeSecret("aws-secret-access-key", "new bucket"),
};
const TARGET = { ...KEY, endpoint: "https://s3.example", region: "fsn1", bucket: "files" };

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const bodyOf = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
};

/** A bucket that lists two files a page. */
async function bucket(held: Record<string, string> = {}) {
  const files = new Map(Object.entries(held));
  const heads = new Map<string, IncomingMessage["headers"]>();
  const failing = { times: 0 };
  const asked: string[] = [];
  const at = await serve(async (request, response) => {
    const { method = "", url = "", headers } = request;
    asked.push(`${method} ${url}`);
    const body = await bodyOf(request);
    if (failing.times-- > 0) return void response.writeHead(503).end();
    const [path = "", search = ""] = url.split("?");
    const name = decodeURIComponent(path.replace(/^\/files\/?/, ""));
    if (method === "PUT") {
      files.set(name, body);
      heads.set(name, headers);
      return void response.end();
    }
    if (method === "DELETE") {
      files.delete(name);
      return void response.writeHead(204).end();
    }
    const query = new URLSearchParams(search);
    const from = query.get("continuation-token") ?? query.get("start-after") ?? "";
    const names = [...files.keys()].sort().filter((one) => one > from);
    const page = names.slice(0, 2);
    const more = names.length > page.length;
    response.end(
      `<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page[1]}</NextContinuationToken>` : ""}${page.map((one) => `<Contents><Key>${encodeURIComponent(one)}</Key><Size>${files.get(one)?.length}</Size></Contents>`).join("")}</ListBucketResult>`,
    );
  });
  return { at, files, heads, failing, asked };
}

/** Runs the program as the container does. */
async function program(job: object): Promise<{ code: number | null; out: string }> {
  const dir = await mkdtemp(join(tmpdir(), "opscrew-files-"));
  closing.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "files.json");
  await writeFile(file, JSON.stringify(job));
  const child = spawn(process.execPath, ["-e", FILES_PROGRAM, file]);
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  child.stderr.on("data", (chunk) => {
    out += chunk;
  });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out: out.trim() };
}

describe("the program that copies the app's files", () => {
  it("gives each file to the new bucket with what a browser is told of it", async () => {
    const paths: string[] = [];
    const from = await serve((request, response) => {
      paths.push(request.url ?? "");
      response
        .writeHead(200, {
          "content-type": "image/png",
          "cache-control": "max-age=60",
          "x-amz-meta-owner": "ada",
          "x-amz-version-id": "1",
          "content-length": 5,
        })
        .end("hello");
    });
    const to = await bucket();
    const names = ["a b/ü+(1).png", "x//../y.png"];
    const copy = names.map((name, i) => ({
      name,
      bytes: 5,
      url: `${from}/old/${i}/../f?sig=S${i}`,
    }));
    const { code, out } = await program({ target: { ...TARGET, endpoint: to.at }, copy });
    expect({ code, out }).toEqual({ code: 0, out: '{"missing":0,"differs":0}' });
    expect(paths.sort()).toEqual(["/old/0/../f?sig=S0", "/old/1/../f?sig=S1"]);
    expect([...to.files]).toEqual(expect.arrayContaining(names.map((name) => [name, "hello"])));
    const head = to.heads.get("x//../y.png");
    expect(head).toMatchObject({
      "content-type": "image/png",
      "cache-control": "max-age=60",
      "x-amz-meta-owner": "ada",
      "content-length": "5",
      authorization: expect.stringMatching(
        /^AWS4-HMAC-SHA256 Credential=KEYID\/\d{8}\/fsn1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-meta-owner, Signature=[0-9a-f]{64}$/,
      ),
    });
    expect(head).not.toHaveProperty("x-amz-version-id");
  });

  it("tries again where the line or the bucket fails", async () => {
    const from = await serve((_request, response) => void response.end("hello"));
    const to = await bucket();
    to.failing.times = 1;
    const copy = [{ name: "a", bytes: 5, url: `${from}/a` }];
    expect((await program({ target: { ...TARGET, endpoint: to.at }, copy })).code).toBe(0);
    expect(to.files.get("a")).toBe("hello");
  });

  it("says why it stopped, and no name, address or key", async () => {
    const from = await serve((_request, response) => void response.writeHead(403).end("SECRET"));
    const to = await bucket();
    const copy = [{ name: "private.txt", bytes: 5, url: `${from}/a?sig=S` }];
    const { code, out } = await program({ target: { ...TARGET, endpoint: to.at }, copy });
    expect({ code, out }).toEqual({ code: 1, out: '{"of":"old","why":"403"}' });
  });

  it("compares names and sizes over every page, and takes out what isn't wanted", async () => {
    const to = await bucket({
      a: "hello",
      b: "hello",
      c: "hell",
      e: "hello",
      f: "hello",
      z: "kept",
    });
    const target = { ...TARGET, endpoint: to.at };
    const files = [
      ["b", 5],
      ["c", 5],
      ["d", 5],
      ["f", 5],
    ];
    const { out } = await program({ target, check: { after: "a", upto: "f", files } });
    expect(JSON.parse(out)).toEqual({ missing: 1, differs: 1 });
    expect([...to.files.keys()]).toEqual(["a", "b", "c", "f", "z"]);
  });
});

function world() {
  const docker = new FakeDocker();
  docker.images.add(IMAGES.nodeAlpine.ref);
  const jobs: { copy?: { name: string; url: string }[]; check?: object }[] = [];
  const answer = { missing: 0, differs: 0 };
  const shown: string[] = [];
  docker.onStart = (container) => {
    const { source = "" } = container.mounts.find(({ memory }) => memory === true) ?? {};
    const text = docker.volumes.get(source)?.files.get("files.json")?.data?.toString() ?? "{}";
    jobs.push(JSON.parse(text));
    shown.push(JSON.stringify(container));
    return { exitCode: 0, stdout: `${JSON.stringify(answer)}\n` };
  };
  const copy = {
    docker: { client: dockerClient(docker) },
    store: {
      open: ({ name, id }: { name: string; id: string }) => ({
        url: `https://old/${name}?v=${id}`,
        headers: {},
      }),
    },
    target: TARGET,
    label: "opscrew-move-dump-shop",
    cloud: "AWS",
  } as unknown as FilesCopy;
  let kept = new Map<string, string>();
  const note = async (now: ReadonlyMap<string, string>) => {
    kept = new Map(now);
  };
  return { answer, copy, docker, jobs, note, shown, kept: () => kept };
}

describe("the copy of the app's files", () => {
  it("copies what isn't there yet, in parts, and checks every file", async () => {
    const { copy, docker, jobs, note, shown, kept } = world();
    const files = Array.from({ length: 501 }, (_, i) => version(`f${String(i).padStart(3, "0")}`));
    const there = new Map([
      ["f000", "v1-f000"],
      ["gone", "v1"],
    ]);
    await expect(copyFiles(copy, files, there, note)).resolves.toEqual({ copied: 500 });
    expect(jobs.map(({ copy: part, check }) => part?.length ?? Object.keys(check ?? {}))).toEqual([
      500,
      ["files"],
    ]);
    expect(jobs[0]?.copy?.[0]).toMatchObject({ name: "f001", url: "https://old/f001?v=v1-f001" });
    expect(kept().size).toBe(501);
    expect(kept().has("gone")).toBe(false);
    expect(shown.join()).not.toContain(KEY.secretAccessKey);
    expect(shown.join()).not.toContain("https://old");
    expect([...docker.containers]).toEqual([]);
  });

  it("notes what is there after 5 GB at the most", async () => {
    const { copy, jobs, note } = world();
    const files = ["a", "b", "c", "d"].map((name) => version(name, { bytes: 2 * 1024 ** 3 }));
    await copyFiles(copy, files, new Map(), note);
    expect(jobs.map(({ copy: part }) => part?.map(({ name }) => name))).toEqual([
      ["a", "b"],
      ["c", "d"],
      undefined,
    ]);
  });

  it("forgets what it copied when the new bucket hasn't got it", async () => {
    const { answer, copy, note, kept } = world();
    answer.missing = 1;
    await expect(copyFiles(copy, [version("a")], new Map(), note)).rejects.toThrow(
      "1 file missing and 0 of another size",
    );
    expect(kept().size).toBe(0);
  });

  it("reads the current files alone, in the order of a bucket", async () => {
    const all = [
      version("ï"),
      version("z"),
      version("a", { current: false }),
      version("b", { deletion: true }),
    ];
    const store = {
      async *versions() {
        yield* all;
      },
    };
    expect((await currentFiles(store)).map(({ name }) => name)).toEqual(["z", "ï"]);
  });

  it("names what can't be copied", () => {
    expect(uncopyable([version("a")])).toBeUndefined();
    expect(
      uncopyable([
        version("a", { bytes: 6 * 1024 ** 3 }),
        version("b", { storageClass: "GLACIER" }),
      ]),
    ).toMatch(/1 file over 5 GB.* and 1 file in an archive class/);
    expect(uncopyable([version("a/../b"), version("./c"), version("a..b/.d")])).toBe(
      '2 files with "." or ".." as a part of the name, which OpsCrew can\'t copy',
    );
  });
});
