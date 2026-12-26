/**
 * A database's dump on its way from a managed cloud to the app's new server (feature 104, plan.md
 * decision 10), the other way round of `managed-send.ts`: the server has no sign-in to the cloud, so
 * this computer asks for an address that gives the one file for a few hours, and a one-off container
 * on the server reads it into the dump's volume. The address reaches that container only in a file of
 * a folder in the server's memory, once it runs: never in its command, its environment or its output,
 * and never on the server's disk. From Azure the file comes encrypted out of the app's container
 * registry, and the container opens it as it arrives.
 */
import { tarStream } from "@opscrew/connector-docker";
import type { ManagedCloudConnector, ManagedCloudDumpPlace } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { COMES, LABEL, MEMORY, MOUNT, oneOff } from "./managed-send";
import type { SideDocker } from "./sides/types";

/** Where the container finds what to read. */
const FROM = `${MEMORY}/fetch.json`;

/**
 * The program: the file with one `GET`, and the rest of it again where the cloud or the line fails,
 * until five tries in a row brought nothing. It prints how many bytes it has or why it stopped, and
 * never the address, a header or an answer's text.
 */
export const FETCH_PROGRAM = `${COMES}
const { createWriteStream, rmSync, statSync } = require("node:fs");
const { pipeline } = require("node:stream/promises");
let file;
let url;
let headers;
const size = () => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};
const get = (from) =>
  new Promise((resolve, reject) => {
    const { request } = require(url.startsWith("https:") ? "node:https" : "node:http");
    const range = from > 0 ? { range: "bytes=" + from + "-" } : {};
    const asked = request(url, { headers: { ...headers, ...range } }, (answer) => {
      const { statusCode } = answer;
      if (statusCode !== 200 && !(from > 0 && statusCode === 206)) {
        answer.resume();
        resolve(statusCode);
        return;
      }
      const flags = statusCode === 206 ? "a" : "w";
      pipeline(answer, createWriteStream(file, { flags, mode: 0o600 })).then(() => resolve(0), reject);
    });
    asked.setTimeout(120000, () => asked.destroy(Object.assign(new Error(), { code: "ETIMEDOUT" })));
    asked.on("error", reject);
    asked.end();
  });
(async () => {
  ({ file, url, headers } = await comes(process.argv[1], (text) => JSON.parse(text)));
  // What an earlier run left is of another dump.
  rmSync(file, { force: true });
  for (let time = 1; ; time++) {
    const from = size();
    let why;
    let again = true;
    try {
      const status = await get(from);
      // 416: the file had arrived whole when the line broke off.
      if (status === 0 || (status === 416 && from > 0)) {
        console.log(JSON.stringify({ bytes: size() }));
        return;
      }
      why = String(status);
      again = status >= 500 || status === 408 || status === 429;
    } catch (error) {
      why = /^[A-Z_]+$/.test(error.code) ? error.code : "no answer";
      // This container's own fault, which stays.
      again = !/^(ERR_INVALID|ENOENT|EACCES|ENOSPC|EROFS)/.test(why);
    }
    if (size() > from) time = 0;
    if (!again || time === 5) {
      console.log(JSON.stringify({ why }));
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(time, 1) * 2000));
  }
})();
`;

/**
 * The program for an encrypted file (`ManagedCloudSealedDump`): the same, but it decrypts on the way,
 * so that the encrypted one needs no room of its own. The registry sends it on to an address of the
 * cloud's storage, which takes none of the headers. Where the line breaks off it asks for the rest
 * and goes on. It ends well only when the tag at the end fits.
 */
export const OPEN_PROGRAM = `${COMES}
const { createDecipheriv } = require("node:crypto");
const { open, rm } = require("node:fs/promises");
const [HEAD, TAIL] = [12, 16];
const stop = (code, stays) => Object.assign(new Error(), { code, stays });
const ask = (url, headers) =>
  new Promise((resolve, reject) => {
    const { request } = require(url.startsWith("https:") ? "node:https" : "node:http");
    const asked = request(url, { headers }, resolve);
    asked.setTimeout(120000, () => asked.destroy(stop("ETIMEDOUT")));
    asked.on("error", reject);
    asked.end();
  });
(async () => {
  const { file, url, headers, sealed, bytes } = await comes(process.argv[1], (text) => JSON.parse(text));
  const size = bytes + HEAD + TAIL;
  const end = size - TAIL;
  const head = Buffer.alloc(HEAD);
  const tail = Buffer.alloc(TAIL);
  let decipher;
  let at = 0;
  let out;
  const take = async (chunk) => {
    const from = at;
    if (from + chunk.length > size) throw stop("SIZE", true);
    const part = (start, stop) => chunk.subarray(Math.max(start - from, 0), Math.max(stop - from, 0));
    if (from < HEAD) part(0, HEAD).copy(head, from);
    if (from + chunk.length > end) part(end, size).copy(tail, Math.max(from - end, 0));
    at += chunk.length;
    if (at < HEAD) return;
    if (decipher === undefined) {
      decipher = createDecipheriv("aes-256-gcm", Buffer.from(sealed.key, "base64"), head);
      decipher.setAAD(Buffer.from(sealed.name));
    }
    // A piece that is lost here can't be asked for again: the decipher is past it.
    await out.writeFile(decipher.update(part(HEAD, end))).catch((error) => {
      throw stop(error.code, true);
    });
  };
  const get = async () => {
    const range = at > 0 ? { range: "bytes=" + at + "-" } : {};
    let answer = await ask(url, { ...headers, ...range });
    if (answer.statusCode >= 300 && answer.statusCode < 400) {
      answer.resume();
      const next = new URL(answer.headers.location ?? "", url);
      if (next.protocol !== new URL(url).protocol) throw stop("REDIRECT", true);
      answer = await ask(next.href, range);
    }
    const { statusCode } = answer;
    if (statusCode !== 200 && !(at > 0 && statusCode === 206)) {
      answer.resume();
      return statusCode;
    }
    // All of it again: what is here already is passed over.
    let over = statusCode === 206 ? 0 : at;
    for await (const chunk of answer) {
      const rest = chunk.subarray(over);
      over = Math.max(over - chunk.length, 0);
      if (rest.length > 0) await take(rest);
    }
    if (at < size) throw stop("CUT");
    return 0;
  };
  // What an earlier run left is of another dump.
  await rm(file, { force: true });
  let fails = 0;
  for (;;) {
    const from = at;
    let why;
    let again = true;
    try {
      out ??= await open(file, "w", 0o600);
      const status = await get();
      if (status === 0) {
        try {
          decipher.setAuthTag(tail);
          decipher.final();
        } catch {
          throw stop("CHANGED", true);
        }
        await out.close();
        console.log(JSON.stringify({ bytes: at - HEAD - TAIL }));
        return;
      }
      why = String(status);
      again = status >= 500 || status === 408 || status === 429;
    } catch (error) {
      why = /^[A-Z_]+$/.test(error.code) ? error.code : "no answer";
      again = error.stays !== true && !/^(ERR_INVALID|ENOENT|EACCES|ENOSPC|EROFS)/.test(why);
    }
    fails = at > from ? 1 : fails + 1;
    if (!again || fails === 5) {
      console.log(JSON.stringify({ why }));
      process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, fails * 2000));
  }
})();
`;

/** Where the dump goes on the new server: a file of its dump volume. */
export interface FetchedDump {
  readonly volume: string;
  readonly name: string;
  /** Its size at the cloud. */
  readonly bytes: number;
}

/**
 * Reads the dump at `place` into the new server's volume, which has to be there. Its content is
 * checked by whoever loads it.
 * @throws OpsCrewError `COMMAND_FAILED` when the server can't reach the cloud or got a part alone.
 */
export async function fetchDump(
  docker: Pick<SideDocker, "client">,
  connector: Required<Pick<ManagedCloudConnector, "openDump">>,
  place: ManagedCloudDumpPlace,
  dump: FetchedDump,
  /** The cloud's name, for messages. */
  cloud: string,
): Promise<void> {
  const from = await connector.openDump(place);
  const { sealed } = from;
  const given = JSON.stringify({
    file: `${MOUNT}/${dump.name}`,
    ...from,
    ...(sealed === undefined ? {} : { bytes: dump.bytes }),
  });
  const { exitCode, stdout } = await oneOff(
    docker.client,
    {
      cmd: ["node", "-e", sealed === undefined ? FETCH_PROGRAM : OPEN_PROGRAM, FROM],
      labels: { [LABEL]: dump.volume },
      memory: MEMORY,
      mounts: [{ type: "volume", source: dump.volume, target: MOUNT }],
    },
    (id) =>
      docker.client.putArchive(
        id,
        "/",
        tarStream([
          {
            type: "file",
            mode: 0o600,
            uid: 0,
            gid: 0,
            name: FROM.slice(1),
            data: Buffer.from(given),
          },
        ]),
      ),
    sealed === undefined
      ? " It holds an address that gives the database's copy for a few hours."
      : " It holds the key of the database's copy and a sign-in that reads it for about an hour.",
    "on the new server",
  );
  if (exitCode !== 0) {
    const why = /"why":"([A-Za-z0-9_ ]+)"/.exec(stdout)?.[1];
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The new server could not read the database's copy from ${cloud}${why === undefined ? "" : ` (${why})`}.`,
      {
        hint:
          why === "ENOSPC"
            ? "Its disk is full: make room there, then run the command again."
            : why === "401" && sealed !== undefined
              ? "The sign-in to read it lasts about an hour. If the new server's line is too slow for that, delete what the app no longer needs from its database first. Then run the command again."
              : why === "401"
                ? `Your sign-in to ${cloud} in this terminal ended while it read. Sign in again, then run the command again.`
                : "Check that the new server reaches the internet over HTTPS (port 443), then run the command again.",
      },
    );
  }
  const got = Number(/"bytes":([0-9]+)/.exec(stdout)?.[1]);
  if (got !== dump.bytes) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The database's copy on the new server isn't as large as the one on ${cloud}.`,
      { hint: "Run the command again: it makes and reads a new copy." },
    );
  }
}
