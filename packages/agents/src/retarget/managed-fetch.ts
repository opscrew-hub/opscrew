/**
 * A database's dump on its way from a managed cloud to the app's new server (feature 104, plan.md
 * decision 10), the other way round of `managed-send.ts`: the server has no sign-in to the cloud, so
 * this computer asks for an address that gives the one file for a few hours, and a one-off container
 * on the server reads it into the dump's volume. The address reaches that container only in a file of
 * a folder in the server's memory, once it runs: never in its command, its environment or its output,
 * and never on the server's disk.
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
  const given = JSON.stringify({ file: `${MOUNT}/${dump.name}`, ...from });
  const { exitCode, stdout } = await oneOff(
    docker.client,
    {
      cmd: ["node", "-e", FETCH_PROGRAM, FROM],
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
    " It holds an address that gives the database's copy for a few hours.",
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
