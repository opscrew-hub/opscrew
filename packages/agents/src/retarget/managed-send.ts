/**
 * A database's dump on its way from the app's old server to a managed cloud (feature 104, plan.md
 * decision 10). The old server has no sign-in to the cloud: this computer asks the cloud for
 * addresses that take one part of the file each, for a few hours, and a one-off container on the old
 * server sends the parts there. Azure has no such addresses that OpsCrew would use: there the dump
 * goes, encrypted, into the app's container registry with a short sign-in. Addresses, sign-in and key
 * reach that container only in files of a folder in the server's memory, once it runs: never in its
 * command, its environment or its output, and never on the server's disk.
 */
import {
  ContainerLeftError,
  type ContainerSpec,
  type DockerClient,
  type OneOffResult,
  runOneOff,
  tarStream,
} from "@opscrew/connector-docker";
import type {
  ManagedCloudConnector,
  ManagedCloudDumpPlace,
  ManagedCloudSealedDump,
} from "@opscrew/contracts";
import { errorMessage, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import type { SideDocker } from "./sides/types";
import { asOpsCrewError } from "./window";

/** The container's folder in memory: where it finds what to send, and a file that isn't in the volume. */
export const MEMORY = "/opscrew";
const PARTS = `${MEMORY}/send.json`;
const GIVEN = `${MEMORY}/send.dump`;
/** The registry's sign-in, which is renewed while the container runs. */
const SIGN_IN = `${MEMORY}/send.token`;
export const MOUNT = "/dump";
/** The label of the volume's one-off containers, by which its removal finds one that was left. */
export const LABEL = "opscrew.move-dump";

/** The folder in memory gets its files only once the container runs: waits up to two minutes. */
export const COMES = `
const { createReadStream, readFileSync } = require("node:fs");
const comes = async (path, read) => {
  for (let time = 1; ; time++) {
    try {
      return read(readFileSync(path, "utf8"));
    } catch {
      if (time === 600) {
        console.log(JSON.stringify({ failed: 0, why: "NO_FILE" }));
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
};
`;

/**
 * The program: each part with one `PUT`, up to five times where the cloud or the line fails. It
 * prints one line for each part, and never an address, a header or an answer's text.
 */
export const SEND_PROGRAM = `${COMES}
const put = (file, { url, headers, offset, bytes }) =>
  new Promise((resolve, reject) => {
    const { request } = require(url.startsWith("https:") ? "node:https" : "node:http");
    const sent = request(url, { method: "PUT", headers: { ...headers, "content-length": String(bytes) } }, (answer) => {
      answer.on("error", reject);
      answer.on("end", () => resolve({ status: answer.statusCode, etag: answer.headers.etag, range: answer.headers.range }));
      answer.resume();
    });
    sent.setTimeout(120000, () => sent.destroy(Object.assign(new Error(), { code: "ETIMEDOUT" })));
    sent.on("error", reject);
    const body = createReadStream(file, { start: offset, end: offset + bytes - 1 });
    body.on("error", (error) => sent.destroy(error));
    body.pipe(sent);
  });
(async () => {
  const { file, parts } = await comes(process.argv[1], (text) => JSON.parse(text));
  for (const [part, one] of parts.entries()) {
    for (let time = 1; ; time++) {
      let why;
      let again = true;
      try {
        const { status, etag, range } = await put(file, one);
        // Google's answer to a part before the last one names what it kept, which may be less.
        const kept = status === 308 && Number(/-([0-9]+)$/.exec(range)?.[1]) >= one.offset + one.bytes - 1;
        if ((status >= 200 && status < 300) || kept) {
          console.log(JSON.stringify({ part, etag }));
          break;
        }
        why = String(status);
        again = status >= 500 || status === 308 || status === 408 || status === 429;
      } catch (error) {
        why = /^[A-Z_]+$/.test(error.code) ? error.code : "no answer";
        // This container's own fault, which stays.
        again = !/^(ERR_|ENOENT|EACCES)/.test(why);
      }
      if (!again || time === 5) {
        console.log(JSON.stringify({ failed: part, why }));
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, time * 2000));
    }
  }
})();
`;

/**
 * The program for a registry: seals the file (12 random bytes, AES-256-GCM's text, its 16-byte tag,
 * for the file's name) and pushes it as one blob, in chunks as Microsoft's own client does. A chunk
 * whose answer got lost goes on where the registry says it stands. It prints the blob's digest.
 */
export const SEAL_PROGRAM = `${COMES}
const { createCipheriv, createHash, randomBytes } = require("node:crypto");
const CHUNK = 4194304;
let registry;
let at;
let token = "";
const ask = (method, url, headers = {}, body = Buffer.alloc(0)) =>
  new Promise((resolve, reject) => {
    // It is renewed while this runs: a file that is only half there has no end of line.
    const kept = readFileSync(process.argv[2], "utf8");
    if (kept.endsWith("\\n")) token = kept.trim();
    const { request } = require(url.startsWith("https:") ? "node:https" : "node:http");
    const all = { authorization: "Bearer " + token, "content-length": String(body.length), ...headers };
    const sent = request(url, { method, headers: all }, (answer) => {
      answer.on("error", reject);
      answer.on("end", () => {
        const { location, range } = answer.headers;
        resolve({ status: answer.statusCode, location, end: Number(/-([0-9]+)$/.exec(range)?.[1] ?? 0) });
      });
      answer.resume();
    });
    sent.setTimeout(120000, () => sent.destroy(Object.assign(new Error(), { code: "ETIMEDOUT" })));
    sent.on("error", reject);
    sent.end(body);
  });
const stop = (why) => Object.assign(new Error(), { why });
const upTo5 = async (good, make) => {
  for (let time = 1; ; time++) {
    let why;
    let again = true;
    try {
      const answer = await make(time);
      if (answer.status === good) {
        if (good === 202) {
          const next = new URL(answer.location ?? "", registry);
          if (next.origin !== new URL(registry).origin) throw stop("another address");
          at = next.href;
        }
        return;
      }
      why = String(answer.status);
      again = answer.status >= 500 || [401, 408, 429].includes(answer.status);
    } catch (error) {
      if (error.why !== undefined) throw error;
      why = /^[A-Z_]+$/.test(error.code) ? error.code : "no answer";
      again = !/^(ERR_|ENOENT|EACCES)/.test(why);
    }
    if (!again || time === 5) throw stop(why);
    await new Promise((resolve) => setTimeout(resolve, time * 2000));
  }
};
const push = (chunk, offset) => {
  const end = offset + chunk.length - 1;
  return upTo5(202, async (time) => {
    let from = offset;
    if (time > 1) {
      const now = await ask("GET", at);
      if (now.status !== 204) return now;
      from = now.end === 0 ? 0 : now.end + 1;
      if (from < offset || from > end + 1) throw stop("another size");
      if (from === end + 1) return { status: 202, location: now.location ?? at };
    }
    const answer = await ask(
      "PATCH",
      at,
      { "content-type": "application/octet-stream", "content-range": from + "-" + end },
      chunk.subarray(from - offset),
    );
    if (answer.status === 202 && answer.end !== end) throw Object.assign(new Error(), { code: "CUT" });
    return answer;
  });
};
(async () => {
  const given = await comes(process.argv[1], (text) => JSON.parse(text));
  await comes(process.argv[2], (text) => {
    if (!text.endsWith("\\n")) throw new Error();
  });
  const { file, repository, name, key } = given;
  registry = given.registry;
  const blobs = registry + "/v2/" + repository + "/blobs/";
  const start = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64"), start);
  cipher.setAAD(Buffer.from(name));
  const hash = createHash("sha256");
  await upTo5(202, () => ask("POST", blobs + "uploads/"));
  let kept = [start];
  let size = start.length;
  let offset = 0;
  const flush = async (last) => {
    let bytes = Buffer.concat(kept);
    while (bytes.length >= CHUNK || (last && bytes.length > 0)) {
      const chunk = bytes.subarray(0, CHUNK);
      hash.update(chunk);
      await push(chunk, offset);
      offset += chunk.length;
      bytes = bytes.subarray(chunk.length);
    }
    kept = [bytes];
    size = bytes.length;
  };
  for await (const read of createReadStream(file, { highWaterMark: 1048576 })) {
    kept.push(cipher.update(read));
    size += read.length;
    if (size >= CHUNK) await flush(false);
  }
  kept.push(cipher.final(), cipher.getAuthTag());
  await flush(true);
  const digest = "sha256:" + hash.digest("hex");
  await upTo5(201, async (time) => {
    // The answer that was lost may have been the one that ended the upload.
    if (time > 1 && [200, 307].includes((await ask("HEAD", blobs + digest)).status)) return { status: 201 };
    const to = new URL(at);
    to.searchParams.set("digest", digest);
    return ask("PUT", to.href);
  });
  console.log(JSON.stringify({ part: 0, etag: digest }));
})().catch(async ({ why, code }) => {
  if (at !== undefined) await ask("DELETE", at).catch(() => undefined);
  console.log(JSON.stringify({ failed: 0, why: why ?? (/^[A-Z_]+$/.test(code) ? code : "no answer") }));
  process.exit(1);
});
`;

/**
 * What to send: a file of the dump's volume, or `data`, which goes the same way. A container of
 * `data` that a killed run left is removed with the volume that it `goesWith`.
 */
export type SentDump =
  | { readonly volume: string; readonly name: string }
  | { readonly data: Buffer; readonly goesWith?: string | undefined };

/** Runs `spec`, whose container `started` may give what the cloud's upload needs: never left behind. */
export async function oneOff(
  client: DockerClient,
  spec: Omit<ContainerSpec, "image">,
  started?: (id: string) => Promise<void>,
  holds = "",
  where = "on the old server",
): Promise<OneOffResult> {
  return runOneOff(client, { image: IMAGES.nodeAlpine.ref, ...spec }, undefined, started).catch(
    (error: unknown) => {
      if (!(error instanceof ContainerLeftError)) throw error;
      const short = error.id.slice(0, 12);
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `${errorMessage(error.cause).replace(/\.?$/, ".")} OpsCrew could not remove its one-off container ${short} ${where} either.${holds}`,
        {
          hint: `Remove it there with \`docker rm -f ${short}\`, then run the command again.`,
          cause: error,
        },
      );
    },
  );
}

/** The size of `dump` in bytes. */
async function sizeOf(client: DockerClient, dump: SentDump): Promise<number> {
  if ("data" in dump) return dump.data.length;
  const { volume, name } = dump;
  const { exitCode, stdout } = await oneOff(client, {
    cmd: ["stat", "-c", "%s", `${MOUNT}/${name}`],
    labels: { [LABEL]: volume },
    mounts: [{ type: "volume", source: volume, target: MOUNT, readOnly: true }],
    network: "none",
  });
  const bytes = Number(stdout.trim());
  if (exitCode === 0 && Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    "OpsCrew could not read how large the database's dump on the old server is.",
    { hint: "Check the free disk space there, then run the command again: it makes a new dump." },
  );
}

const own = { type: "file", mode: 0o600, uid: 0, gid: 0 } as const;

/** The archive with a sign-in to the registry, whose end of line says that it is whole. */
const signInFile = (token: string) =>
  tarStream([{ ...own, name: SIGN_IN.slice(1), data: Buffer.from(`${token}\n`) }]);

/**
 * Gives the container a new sign-in every 15 minutes, since Azure doesn't promise how long one
 * lives (its example has 75 minutes). One that fails is asked for again the next time. Returns the end.
 */
export function renewSignIn(
  client: Pick<DockerClient, "putArchive">,
  container: string,
  sealed: Pick<ManagedCloudSealedDump, "token">,
): () => void {
  const timer = setInterval(() => {
    sealed
      .token()
      .then((token) => client.putArchive(container, "/", signInFile(token)))
      .catch(() => undefined);
  }, 15 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

/** What the program printed for each part. */
function etagsOf(stdout: string, count: number): (string | undefined)[] {
  const etags = new Map<number, string | undefined>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const said = JSON.parse(line) as { part?: number; etag?: string };
    if (said.part !== undefined) etags.set(said.part, said.etag);
  }
  return Array.from({ length: count }, (_, part) => etags.get(part));
}

const hintOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "hint" in error && typeof error.hint === "string"
    ? error.hint
    : undefined;

/** Says that the database's copy is still at `cloud`, and why. */
const leftOf = (error: unknown, cloud: string): string =>
  `OpsCrew couldn't delete the database's copy at ${cloud} again: ${errorMessage(error).replace(/\.?$/, ".")}`;

/**
 * Sends `dump` from the old server to `place` at the cloud, which checks that it has all of it.
 * @throws OpsCrewError `COMMAND_FAILED` when the old server can't reach the cloud; what was sent is
 * deleted there.
 */
export async function sendDump(
  docker: Pick<SideDocker, "client">,
  connector: Required<Pick<ManagedCloudConnector, "startDumpUpload">>,
  place: ManagedCloudDumpPlace,
  dump: SentDump,
  /** The cloud's name, for messages. */
  cloud: string,
): Promise<void> {
  const { client } = docker;
  const bytes = await sizeOf(client, dump);
  const upload = await connector.startDumpUpload({ ...place, bytes });
  const { sealed } = upload;
  let renewed = () => {};
  try {
    const file = "data" in dump ? GIVEN : `${MOUNT}/${dump.name}`;
    const given =
      sealed === undefined
        ? { parts: upload.parts }
        : {
            registry: sealed.registry,
            repository: sealed.repository,
            name: sealed.name,
            key: sealed.key,
          };
    const result = await oneOff(
      client,
      {
        cmd: [
          "node",
          "-e",
          ...(sealed === undefined ? [SEND_PROGRAM, PARTS] : [SEAL_PROGRAM, PARTS, SIGN_IN]),
        ],
        memory: MEMORY,
        ...("data" in dump
          ? dump.goesWith === undefined
            ? {}
            : { labels: { [LABEL]: dump.goesWith } }
          : {
              labels: { [LABEL]: dump.volume },
              mounts: [{ type: "volume", source: dump.volume, target: MOUNT, readOnly: true }],
            }),
      },
      async (id) => {
        const files = [
          ...("data" in dump ? [{ ...own, name: GIVEN.slice(1), data: dump.data }] : []),
          { ...own, name: PARTS.slice(1), data: Buffer.from(JSON.stringify({ file, ...given })) },
        ];
        await client.putArchive(id, "/", tarStream(files));
        if (sealed === undefined) return;
        await client.putArchive(id, "/", signInFile(await sealed.token()));
        renewed = renewSignIn(client, id, sealed);
      },
      sealed === undefined
        ? " It holds addresses that take the database's copy for a few hours."
        : ` It holds the key of the database's copy, and a sign-in to the app's container registry on ${cloud} for about an hour.`,
    );
    if (result.exitCode !== 0) {
      const why = /"why":"([A-Za-z0-9_ ]+)"/.exec(result.stdout)?.[1];
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The old server could not send the database's copy to ${cloud}${why === undefined ? "" : ` (${why})`}.`,
        {
          hint: `Check that the old server reaches the internet over HTTPS (port 443)${sealed === undefined ? "" : ` and IPv4 (${cloud}'s container registry has no IPv6 address)`}, then run the command again.`,
        },
      );
    }
    await upload.finish(etagsOf(result.stdout, sealed === undefined ? upload.parts.length : 1));
  } catch (error) {
    const left = await upload.cancel().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    // An upload address's cloud deletes what is left by itself after a while; a registry doesn't.
    if (left === undefined || sealed === undefined) throw error;
    const { code, message, hint } = asOpsCrewError(error);
    throw new OpsCrewError(code, `${message} ${leftOf(left, cloud)}`, {
      hint: [hint, hintOf(left)].filter((one) => one !== undefined).join(" "),
      cause: error,
    });
  } finally {
    renewed();
  }
}
