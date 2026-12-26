import { spawn } from "node:child_process";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { STORE_PROGRAM } from "./store-program";

const NAME = "move-window.dump";
const AT = "/v2/opscrew_move_dump";
const digestOf = (data: Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

/** Runs the program against a registry that takes uploads as Azure's does. */
async function store(
  plain: Buffer | undefined,
  answers: (request: IncomingMessage, answer: ServerResponse) => boolean = () => false,
) {
  const key = randomBytes(32);
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { layers: { digest: string; size: number }[] }>();
  const uploads: Buffer[] = [];
  const asked: { line: string; authorization: string | undefined }[] = [];
  const server = createServer((request, answer) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? "", "http://registry");
      const line = `${request.method} ${url.pathname}`;
      asked.push({ line, authorization: request.headers.authorization });
      if (answers(request, answer)) return;
      const upload = Number(/^\/v2\/up\/(\d+)$/.exec(url.pathname)?.[1] ?? Number.NaN);
      const held = uploads[upload] ?? Buffer.alloc(0);
      const location = (id: number) => `/v2/up/${id}?_state=a%2Bb`;
      if (line === `POST ${AT}/blobs/uploads/`) {
        const id = uploads.push(Buffer.alloc(0)) - 1;
        return void answer.writeHead(202, { location: location(id) }).end();
      }
      if (request.method === "PATCH" && upload in uploads) {
        const end = held.length + body.length - 1;
        if (request.headers["content-range"] !== `${held.length}-${end}`) {
          return void answer.writeHead(416).end();
        }
        uploads[upload] = Buffer.concat([held, body]);
        const range = `0-${end}`;
        return void answer.writeHead(202, { location: location(upload), range }).end();
      }
      if (request.method === "PUT" && upload in uploads) {
        const all = Buffer.concat([held, body]);
        const digest = url.searchParams.get("digest") ?? "";
        if (digestOf(all) !== digest) return void answer.writeHead(400).end();
        blobs.set(digest, all);
        return void answer.writeHead(201).end();
      }
      if (line === `PUT ${AT}/manifests/${NAME}`) {
        manifests.set(NAME, JSON.parse(body.toString()));
        return void answer.writeHead(201).end();
      }
      answer.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const folder = await mkdtemp(join(tmpdir(), "opscrew-store-"));
  onTestFinished(async () => {
    server.close();
    await rm(folder, { recursive: true, force: true });
  });
  if (plain !== undefined) await writeFile(join(folder, NAME), plain);
  const child = spawn(process.execPath, ["-e", STORE_PROGRAM], {
    env: {
      ...process.env,
      DUMP_REGISTRY: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      DUMP_REPOSITORY: "opscrew_move_dump",
      DUMP_TOKEN: "push",
      DUMP_KEY: key.toString("base64"),
      DUMP_PAUSE_MS: "1",
      DUMP_CHUNK_BYTES: "100000",
      DATA_FILE: NAME,
      DATA_DIR: folder,
    },
  });
  let printed = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      printed += chunk.toString();
    });
  }
  const code = await new Promise((resolve) => child.on("close", resolve));
  /** The file as whoever has the key reads it back. */
  const opened = () => {
    const [layer] = manifests.get(NAME)?.layers ?? [];
    const blob = blobs.get(layer?.digest ?? "") ?? Buffer.alloc(0);
    expect(layer?.size).toBe(blob.length);
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12))
      .setAAD(Buffer.from(NAME))
      .setAuthTag(blob.subarray(-16));
    return Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]);
  };
  return { code, printed, asked, blobs, manifests, opened };
}

const failed = (reason: string, answer = "") =>
  `opscrew-data failed job=dump step=store reason=${reason} app=in${answer}`;

describe("the program that sends a dump out of Azure's data task (feature 104)", () => {
  it.each([0, 5, 99_972, 99_988, 700_001])(
    "sends a file of %i bytes, sealed, under its name",
    async (bytes) => {
      const plain = randomBytes(bytes);
      const { code, printed, opened, blobs, asked } = await store(plain);
      expect(printed).toBe("");
      expect(code).toBe(0);
      expect(opened().equals(plain)).toBe(true);
      // The empty settings that the manifest names have to be there too.
      expect(blobs.has(digestOf(Buffer.from("{}")))).toBe(true);
      expect(new Set(asked.map(({ authorization }) => authorization))).toEqual(
        new Set(["Bearer push"]),
      );
    },
    20_000,
  );

  it("begins again where the registry fails, with another start of the seal", async () => {
    const plain = randomBytes(250_000);
    let patches = 0;
    const { code, opened, blobs } = await store(plain, (request, answer) => {
      if (request.method !== "PATCH" || ++patches !== 2) return false;
      answer.writeHead(503).end();
      return true;
    });
    expect(code).toBe(0);
    expect(opened().equals(plain)).toBe(true);
    expect(blobs.size).toBe(2);
  }, 20_000);

  it("says why it ended, without the answer's words, and names nothing then", async () => {
    const refused = await store(randomBytes(5), (_request, answer) => {
      answer.writeHead(401).end("secret words");
      return true;
    });
    expect(refused.printed.trim()).toBe(failed("registry", " answer=401"));
    expect(refused.code).toBe(1);
    expect(refused.asked).toHaveLength(1);
    let asked = 0;
    const down = await store(randomBytes(5), (request, answer) => {
      if (request.method !== "PATCH") return false;
      asked++;
      answer.writeHead(500).end("secret words");
      return true;
    });
    expect(down.printed.trim()).toBe(failed("registry", " answer=500"));
    expect(asked).toBe(5);
    expect(down.manifests.size).toBe(0);
    const elsewhere = await store(randomBytes(5), (_request, answer) => {
      answer.writeHead(202, { location: "http://other.example/up" }).end();
      return true;
    });
    expect(elsewhere.printed.trim()).toBe(failed("registry", " answer=address"));
    expect((await store(undefined)).printed.trim()).toBe(failed("error"));
  }, 40_000);
});
