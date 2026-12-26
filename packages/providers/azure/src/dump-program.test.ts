import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { DUMP_PROGRAM } from "./dump-program";

const NAME = "move-window.dump";
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** `plain` as the contract's `ManagedCloudSealedDump` says it travels. */
function sealed(plain: Buffer, key: Buffer, name = NAME): Buffer {
  const head = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, head).setAAD(Buffer.from(name));
  return Buffer.concat([head, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** Runs the program against one server that is the identity, the registry and Azure's storage. */
async function bring(input: {
  plain: Buffer;
  /** What the storage has in the place of the sealed file. */
  damage?: (blob: Buffer) => Buffer;
  name?: string;
  sha?: string;
  answers?: (request: IncomingMessage, answer: ServerResponse) => boolean;
}) {
  const key = randomBytes(32);
  const right = sealed(input.plain, key, input.name);
  const blob = input.damage?.(right) ?? right;
  const asked: { line: string; authorization: string | undefined; body: string }[] = [];
  const server = createServer((request, answer) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const line = `${request.method} ${request.url}`;
      const { authorization } = request.headers;
      asked.push({ line, authorization, body: Buffer.concat(chunks).toString() });
      if (input.answers?.(request, answer) === true) return;
      const json = (value: unknown) => answer.end(JSON.stringify(value));
      const path = request.url ?? "";
      if (path.startsWith("/identity")) return json({ access_token: "own" });
      if (path === "/oauth2/exchange") return json({ refresh_token: "refresh" });
      if (path === "/oauth2/token") return json({ access_token: "pull" });
      if (path === `/v2/opscrew_move_dump/manifests/${NAME}`) {
        return json({ layers: [{ digest: "sha256:0", size: right.length }] });
      }
      if (path === "/v2/opscrew_move_dump/blobs/sha256:0") {
        return answer.writeHead(307, { location: "/storage?sig=1" }).end();
      }
      if (path === "/storage?sig=1") return answer.end(blob);
      answer.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const folder = await mkdtemp(join(tmpdir(), "opscrew-dump-"));
  onTestFinished(async () => {
    server.close();
    await rm(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const child = spawn(process.execPath, ["-e", DUMP_PROGRAM], {
    env: {
      ...process.env,
      IDENTITY_ENDPOINT: `${base}/identity`,
      IDENTITY_HEADER: "header",
      DUMP_REGISTRY: base,
      DUMP_REPOSITORY: "opscrew_move_dump",
      DUMP_IDENTITY: "/subscriptions/x/id",
      DUMP_KEY: key.toString("base64"),
      DUMP_PAUSE_MS: "1",
      DATA_FILE: NAME,
      DATA_SHA256: input.sha ?? sha256(input.plain),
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
  const files = await readdir(folder);
  const file = files.includes(NAME) ? await readFile(join(folder, NAME)) : undefined;
  return { code, printed, files, file, asked, base };
}

const failed = (reason: string) =>
  `opscrew-data failed job=load step=fetch reason=${reason} app=unknown`;

describe("the program that brings a move's dump to Azure's data task (feature 104)", () => {
  it("signs in as the task, for that repository alone, and leaves the plain file", async () => {
    // Larger than one piece of the network's, so that pieces end anywhere.
    const plain = randomBytes(700_001);
    const { code, printed, files, file, asked } = await bring({ plain });
    expect(printed).toBe("");
    expect(code).toBe(0);
    expect(files).toEqual([NAME]);
    expect(file?.equals(plain)).toBe(true);
    expect(asked[0]?.line).toContain("resource=https%3A%2F%2Fcontainerregistry.azure.net");
    expect(asked[0]?.line).toContain("mi_res_id=%2Fsubscriptions%2Fx%2Fid");
    expect(new URLSearchParams(asked[2]?.body).get("scope")).toBe(
      "repository:opscrew_move_dump:pull",
    );
    // The storage's address has its own sign-in.
    expect(asked.map(({ authorization }) => authorization)).toEqual([
      undefined,
      undefined,
      undefined,
      "Bearer pull",
      "Bearer pull",
      undefined,
    ]);
  }, 20_000);

  it("takes an empty file's seal as well", async () => {
    const { code, file } = await bring({ plain: Buffer.alloc(0) });
    expect(code).toBe(0);
    expect(file?.length).toBe(0);
  }, 20_000);

  it.each([
    ["changed", (blob: Buffer) => Buffer.from(blob).fill(blob.at(40) === 1 ? 2 : 1, 40, 41)],
    [
      "with another end",
      (blob: Buffer) =>
        Buffer.concat([blob.subarray(0, -1), Buffer.from([(blob.at(-1) ?? 0) ^ 1])]),
    ],
    ["longer", (blob: Buffer) => Buffer.concat([blob, Buffer.from("x")])],
  ])(
    "never leaves a file that is %s",
    async (_what, damage) => {
      const { code, printed, files } = await bring({ plain: randomBytes(5000), damage });
      expect(printed.trim()).toBe(failed("other-file"));
      expect(code).toBe(1);
      expect(files).toEqual([]);
    },
    20_000,
  );

  it("never leaves one that is cut, sealed under another name, or not the approved one", async () => {
    const plain = randomBytes(5000);
    const cut = await bring({ plain, damage: (blob) => blob.subarray(0, 3000) });
    expect(cut.printed.trim()).toBe(`${failed("registry")} answer=cut`);
    expect(cut.files).toEqual([]);
    const named = await bring({ plain, name: "move-trial.dump" });
    expect(named.printed.trim()).toBe(failed("other-file"));
    expect(named.files).toEqual([]);
    const other = await bring({ plain, sha: "0".repeat(64) });
    expect(other.printed.trim()).toBe(failed("other-file"));
    expect(other.files).toEqual([]);
  }, 40_000);

  it("waits for a role that was just given, and says what a registry without the file is", async () => {
    let refusals = 3;
    const late = await bring({
      plain: Buffer.from("data"),
      answers: (request, answer) => {
        if (request.url !== "/oauth2/exchange" || refusals-- <= 0) return false;
        answer.writeHead(401).end("secret words");
        return true;
      },
    });
    expect(late.printed).toBe("");
    expect(late.file?.toString()).toBe("data");
    const none = await bring({
      plain: Buffer.from("data"),
      answers: (request, answer) => {
        if (request.url?.includes("/manifests/") !== true) return false;
        answer.writeHead(404).end();
        return true;
      },
    });
    expect(none.printed.trim()).toBe(failed("no-file"));
    const never = await bring({
      plain: Buffer.from("data"),
      answers: (request, answer) => {
        if (request.url !== "/oauth2/token") return false;
        answer.writeHead(403).end("secret words");
        return true;
      },
    });
    expect(never.printed.trim()).toBe(`${failed("registry")} answer=403`);
  }, 40_000);
});
