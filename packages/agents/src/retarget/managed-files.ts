/**
 * The files of the app's bucket at a managed cloud on their way to the bucket of its new server's
 * design (feature 104, plan.md decision 10). The new server copies them: for each file it gets an
 * address that reads that one version for a few hours, and the key of the new bucket. Both reach the
 * one-off container only in a file of a folder in the server's memory, once it runs: never in its
 * command, its environment or its output, and never on the server's disk.
 */
import { tarStream } from "@opscrew/connector-docker";
import type { ManagedCloudFileStore, ManagedCloudFileVersion } from "@opscrew/contracts";
import { listText, OpsCrewError, plural } from "@opscrew/core";
import type { StorageLogin } from "../shared/app-env";
import { COMES, LABEL, MEMORY, oneOff } from "./managed-send";
import type { SideDocker } from "./sides/types";

/** Where the container finds what to do. */
const JOB = `${MEMORY}/files.json`;
/** The files of one container: their addresses fit in its folder in memory. */
const COPY_AT_ONCE = 500;
const CHECK_AT_ONCE = 5000;
/** One `PUT` takes no more; nor does one container, so that what is done is noted often enough. */
const MOST_BYTES = 5 * 1024 ** 3;
/** Storage classes whose files have to be restored before anyone reads them. */
const ARCHIVED = new Set(["GLACIER", "DEEP_ARCHIVE"]);

/**
 * The program. `copy`: each file from its address into the new bucket with one `PUT`, with what a
 * browser is told of it, eight at once and five tries each. `check`: the new bucket's files between
 * two names are the wanted ones with the same sizes; one that isn't wanted goes. It prints counts and
 * the reason of a failure, and never a file's name, an address, a key or an answer's text.
 */
export const FILES_PROGRAM = `${COMES}
const { createHash, createHmac } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const KEPT = /^(content-(type|disposition|encoding|language)|cache-control|expires|x-amz-meta-.+)$/;
const say = (what) => console.log(JSON.stringify(what));
const encode = (text) =>
  encodeURIComponent(text).replace(/[!'()*]/g, (one) => "%" + one.charCodeAt(0).toString(16).toUpperCase());
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// By hand: URL would change a path such as a//b/../c.
const parts = (url) => {
  const [, scheme, hostname, port, path] = /^(https?):\\/\\/([^/:]+)(?::(\\d+))?(\\/.*)?$/.exec(url);
  return { scheme, path: path ?? "", at: { hostname, ...(port === undefined ? {} : { port: Number(port) }) } };
};
const refused = (status, of) => Object.assign(new Error(), { status, of });
const ask = (scheme, options, of, send) =>
  new Promise((resolve, reject) => {
    const { request } = require(scheme === "https" ? "node:https" : "node:http");
    const asked = request(options, resolve);
    const failed = (error) => reject(Object.assign(error, { of: error.of ?? of }));
    asked.setTimeout(120000, () => asked.destroy(Object.assign(new Error(), { code: "ETIMEDOUT" })));
    asked.on("error", failed);
    if (send === undefined) asked.end();
    else send(asked).catch(failed);
  });
const textOf = async (answer) => {
  const chunks = [];
  for await (const chunk of answer) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};
let target;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
const signed = (method, name, query, extra) => {
  const { scheme, path: root, at } = parts(target.endpoint.replace(/\\/+$/, ""));
  const path = [root, encode(target.bucket), ...(name === undefined ? [] : name.split("/").map(encode))].join("/");
  const search = Object.keys(query).sort().map((key) => encode(key) + "=" + encode(query[key])).join("&");
  const date = new Date().toISOString().replace(/[-:]/g, "").replace(/\\.\\d{3}/, "");
  const scope = date.slice(0, 8) + "/" + target.region + "/s3/aws4_request";
  const headers = {
    ...extra,
    host: at.hostname + (at.port === undefined ? "" : ":" + at.port),
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
    "x-amz-date": date,
  };
  const names = Object.keys(headers).filter((one) => one === "host" || one.startsWith("x-amz-")).sort();
  const canonical = [
    method,
    path,
    search,
    ...names.map((one) => one + ":" + String(headers[one]).trim().replace(/ +/g, " ")),
    "",
    names.join(";"),
    "UNSIGNED-PAYLOAD",
  ].join("\\n");
  let key = "AWS4" + target.secretAccessKey;
  for (const part of scope.split("/")) key = hmac(key, part);
  const signature = createHmac("sha256", key)
    .update(["AWS4-HMAC-SHA256", date, scope, sha(canonical)].join("\\n"))
    .digest("hex");
  headers.authorization =
    "AWS4-HMAC-SHA256 Credential=" + target.accessKeyId + "/" + scope +
    ", SignedHeaders=" + names.join(";") + ", Signature=" + signature;
  return { scheme, options: { ...at, method, path: path + (search === "" ? "" : "?" + search), headers } };
};
const bucket = async (method, name, query = {}, extra = {}, send) => {
  const { scheme, options } = signed(method, name, query, extra);
  const answer = await ask(scheme, options, "new", send);
  const text = await textOf(answer);
  const { statusCode } = answer;
  if (statusCode >= 300 && !(method === "DELETE" && statusCode === 404)) throw refused(statusCode, "new");
  return text;
};
const copyOne = async ({ name, url, bytes }) => {
  const { scheme, path, at } = parts(url);
  const from = await ask(scheme, { ...at, path }, "old");
  try {
    if (from.statusCode !== 200) throw refused(from.statusCode, "old");
    if (Number(from.headers["content-length"]) !== bytes) throw refused("another size", "old");
    const kept = Object.fromEntries(Object.entries(from.headers).filter(([one]) => KEPT.test(one)));
    await bucket("PUT", name, {}, { ...kept, "content-length": bytes }, (to) =>
      bytes === 0 ? (to.end(), Promise.resolve()) : pipeline(from, to));
  } finally {
    from.destroy();
  }
};
const tried = async (run) => {
  for (let time = 1; ; time++) {
    try {
      return await run();
    } catch (error) {
      const { status, code } = error;
      const again =
        status === undefined
          ? !/^ERR_INVALID/.test(code ?? "")
          : status === "another size" || status >= 500 || status === 408 || status === 429;
      if (!again || time === 5) throw error;
      await wait(time * 1000);
    }
  }
};
const copy = async (files) => {
  let next = 0;
  let failed;
  const work = async () => {
    while (next < files.length && failed === undefined) {
      const file = files[next++];
      try {
        await tried(() => copyOne(file));
      } catch (error) {
        failed ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  if (failed !== undefined) throw failed;
};
const plain = (text) =>
  text.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-fA-F]+);/g, (all, one) =>
    one.startsWith("#")
      ? String.fromCodePoint(one[1] === "x" ? parseInt(one.slice(2), 16) : Number(one.slice(1)))
      : { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" }[one]);
const check = async ({ after, upto, files }) => {
  const wanted = new Map(files);
  let differs = 0;
  let more;
  do {
    const page = await tried(() =>
      bucket("GET", undefined, {
        "encoding-type": "url",
        "list-type": "2",
        ...(more === undefined ? {} : { "continuation-token": more }),
        ...(after === undefined ? {} : { "start-after": after }),
      }));
    const value = (text, tag) => new RegExp("<" + tag + ">([^<]*)</" + tag + ">").exec(text)?.[1];
    const url = value(page, "EncodingType") === "url";
    more = value(page, "IsTruncated") === "true" ? plain(value(page, "NextContinuationToken") ?? "") : undefined;
    for (const [, one] of page.matchAll(/<Contents>([^]*?)<\\/Contents>/g)) {
      const key = plain(value(one, "Key") ?? "");
      const name = url ? decodeURIComponent(key.replace(/\\+/g, " ")) : key;
      if (upto !== undefined && Buffer.compare(Buffer.from(name), Buffer.from(upto)) > 0) {
        more = undefined;
        break;
      }
      const bytes = wanted.get(name);
      if (bytes === undefined) await tried(() => bucket("DELETE", name));
      else if (bytes !== Number(value(one, "Size"))) differs++;
      wanted.delete(name);
    }
  } while (more !== undefined);
  return { missing: wanted.size, differs };
};
(async () => {
  const job = await comes(process.argv[1], (text) => JSON.parse(text));
  target = job.target;
  if (job.copy !== undefined) await copy(job.copy);
  say(job.check === undefined ? { missing: 0, differs: 0 } : await check(job.check));
})().catch(({ of, status, code }) => {
  say({ of, why: status === undefined ? (/^[A-Z_]+$/.test(code) ? code : "no answer") : "" + status });
  process.exit(1);
});
`;

/** The new bucket, as the server reaches it. */
export interface FilesTarget extends Pick<StorageLogin, "accessKeyId" | "secretAccessKey"> {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
}

/** What a copy needs of the server and the cloud. */
export interface FilesCopy {
  readonly docker: Pick<SideDocker, "client">;
  readonly store: Required<Pick<ManagedCloudFileStore, "open">>;
  readonly target: FilesTarget;
  /** The app's own network on the server, where Garage answers; absent for a bucket elsewhere. */
  readonly network?: string | undefined;
  /** The label by which a container that a killed run left is found. */
  readonly label: string;
  /** The cloud's name, for messages. */
  readonly cloud: string;
}

/** The files of the bucket as they are now. */
export async function currentFiles(
  store: Pick<ManagedCloudFileStore, "versions">,
): Promise<ManagedCloudFileVersion[]> {
  const files: ManagedCloudFileVersion[] = [];
  for await (const version of store.versions()) {
    if (version.current && version.deletion !== true) files.push(version);
  }
  const bytes = new Map(files.map((file) => [file, Buffer.from(file.name)]));
  // The order in which a bucket lists its files.
  const of = (file: ManagedCloudFileVersion) => bytes.get(file) ?? Buffer.alloc(0);
  return files.sort((x, y) => Buffer.compare(of(x), of(y)));
}

/** Why a file can't be copied as it is, if any can't: asked before the move begins, too. */
export function uncopyable(files: readonly ManagedCloudFileVersion[]): string | undefined {
  const large = files.filter(({ bytes }) => bytes > MOST_BYTES).length;
  const archived = files.filter(({ storageClass = "" }) => ARCHIVED.has(storageClass)).length;
  // An address with such a part in it leads elsewhere.
  const dots = files.filter(({ name }) =>
    name.split("/").some((part) => part === "." || part === ".."),
  ).length;
  const problems = [
    ...(large === 0 ? [] : [`${plural(large, "file")} over 5 GB, which OpsCrew doesn't copy`]),
    ...(archived === 0
      ? []
      : [
          `${plural(archived, "file")} in an archive class, which nobody can read before a restore`,
        ]),
    ...(dots === 0
      ? []
      : [
          `${plural(dots, "file")} with "." or ".." as a part of the name, which OpsCrew can't copy`,
        ]),
  ];
  return problems.length === 0 ? undefined : listText(problems);
}

const own = { type: "file", mode: 0o600, uid: 0, gid: 0 } as const;

/** Runs the program with `job` on the new server. */
async function run(copy: FilesCopy, job: object): Promise<{ missing: number; differs: number }> {
  const { docker, network, label, target, cloud } = copy;
  const { client } = docker;
  const data = Buffer.from(JSON.stringify({ target, ...job }));
  const { exitCode, stdout } = await oneOff(
    client,
    {
      cmd: ["node", "-e", FILES_PROGRAM, JOB],
      labels: { [LABEL]: label },
      memory: MEMORY,
      ...(network === undefined ? {} : { network }),
    },
    (id) => client.putArchive(id, "/", tarStream([{ ...own, name: JOB.slice(1), data }])),
    " It holds the key of the app's new bucket.",
    "on the new server",
  );
  const said = stdout.split("\n").findLast((line) => line.startsWith("{")) ?? "{}";
  const { missing, differs, of, why } = JSON.parse(said) as {
    missing?: number;
    differs?: number;
    of?: string;
    why?: string;
  };
  if (exitCode === 0 && missing !== undefined && differs !== undefined) return { missing, differs };
  const reason = why === undefined ? "" : ` (${why})`;
  throw new OpsCrewError(
    "COMMAND_FAILED",
    of === "old"
      ? `The new server could not read a file of the app's from ${cloud}${reason}.`
      : of === "new"
        ? `The app's new bucket didn't take a file or show its list${reason}.`
        : `The new server could not copy the app's files${reason}.`,
    {
      hint:
        of === "new"
          ? "Check that the bucket's key is valid and may read, write and delete there, then run the command again: it copies what is left."
          : "Check that the new server reaches the internet over HTTPS (port 443), then run the command again: it copies what is left.",
    },
  );
}

const pieces = <T>(all: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) =>
    all.slice(i * size, (i + 1) * size),
  );

/** The files of each container's copy: neither too many nor too large together. */
function batches(files: readonly ManagedCloudFileVersion[]): ManagedCloudFileVersion[][] {
  const all: ManagedCloudFileVersion[][] = [];
  let bytes = 0;
  for (const file of files) {
    const last = all.at(-1);
    bytes += file.bytes;
    if (last === undefined || last.length === COPY_AT_ONCE || bytes > MOST_BYTES) {
      all.push([file]);
      bytes = file.bytes;
    } else last.push(file);
  }
  return all;
}

/**
 * Makes the new bucket hold `files`, and nothing else, and checks their number, names and sizes
 * there. `copied` says which version of a file is there already; `note` keeps that after each part.
 * @throws OpsCrewError `COMMAND_FAILED` when a file didn't get there whole.
 */
export async function copyFiles(
  copy: FilesCopy,
  files: readonly ManagedCloudFileVersion[],
  copied: ReadonlyMap<string, string>,
  note: (copied: ReadonlyMap<string, string>) => Promise<void>,
): Promise<{ copied: number }> {
  const { store } = copy;
  const now = new Map(copied);
  const left = files.filter(({ name, id }) => now.get(name) !== id);
  for (const part of batches(left)) {
    // The addresses are made right before their use: they work for a few hours.
    await run(copy, {
      copy: part.map((file) => ({ name: file.name, url: store.open(file).url, bytes: file.bytes })),
    });
    for (const { name, id } of part) now.set(name, id);
    await note(now);
  }
  let missing = 0;
  let differs = 0;
  const parts = files.length === 0 ? [[]] : pieces(files, CHECK_AT_ONCE);
  for (const [i, part] of parts.entries()) {
    const after = parts[i - 1]?.at(-1)?.name;
    const upto = i === parts.length - 1 ? undefined : part.at(-1)?.name;
    const found = await run(copy, {
      check: { after, upto, files: part.map(({ name, bytes }) => [name, bytes]) },
    });
    missing += found.missing;
    differs += found.differs;
  }
  if (missing + differs > 0) {
    // What the record says isn't there: the next run copies every file again.
    await note(new Map());
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The app's new bucket doesn't have the files as they are on ${copy.cloud}: ${plural(missing, "file")} missing and ${differs} of another size.`,
      { hint: "Run the command again: it copies the files again and looks once more." },
    );
  }
  await note(new Map(files.map(({ name, id }) => [name, id])));
  return { copied: left.length };
}
