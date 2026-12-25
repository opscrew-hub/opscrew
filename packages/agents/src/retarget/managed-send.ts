/**
 * A database's dump on its way from the app's old server to a managed cloud (feature 104, plan.md
 * decision 10). The old server has no sign-in to the cloud: this computer asks the cloud for
 * addresses that take one part of the file each, for a few hours, and a one-off container on the old
 * server sends the parts there. The addresses reach that container only in a file written before it
 * starts, never in its command, its environment or its output.
 */
import {
  ContainerLeftError,
  type ContainerSpec,
  type DockerClient,
  type OneOffResult,
  runOneOff,
  tarStream,
} from "@opscrew/connector-docker";
import type { ManagedCloudConnector, ManagedCloudDumpPlace } from "@opscrew/contracts";
import { errorMessage, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import type { SideDocker } from "./sides/types";

/** Where the container finds what to send, and a file that isn't in the volume. */
const PARTS = "/tmp/opscrew-send.json";
const GIVEN = "/tmp/opscrew-send.dump";
export const MOUNT = "/dump";
/** The label of the volume's one-off containers, by which its removal finds one that was left. */
export const LABEL = "opscrew.move-dump";

/**
 * The program: each part with one `PUT`, up to five times where the cloud or the line fails. It
 * prints one line for each part, and never an address, a header or an answer's text.
 */
export const SEND_PROGRAM = `
const { createReadStream, readFileSync } = require("node:fs");
const { file, parts } = JSON.parse(readFileSync(process.argv[1], "utf8"));
const put = ({ url, headers, offset, bytes }) =>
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
  for (const [part, one] of parts.entries()) {
    for (let time = 1; ; time++) {
      let why;
      let again = true;
      try {
        const { status, etag, range } = await put(one);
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
 * What to send: a file of the dump's volume, or `data`, which goes the same way. A container of
 * `data` that a killed run left is removed with the volume that it `goesWith`.
 */
export type SentDump =
  | { readonly volume: string; readonly name: string }
  | { readonly data: Buffer; readonly goesWith?: string | undefined };

/** Runs `spec` with `files`, whose content may hold the cloud's addresses: never left behind. */
export async function oneOff(
  client: DockerClient,
  spec: Omit<ContainerSpec, "image">,
  files: Parameters<typeof tarStream>[0] = [],
  where = "on the old server",
  holds = "addresses that take the database's copy",
): Promise<OneOffResult> {
  return runOneOff(
    client,
    { image: IMAGES.nodeAlpine.ref, ...spec },
    files.length === 0 ? undefined : (id) => client.putArchive(id, "/", tarStream(files)),
  ).catch((error: unknown) => {
    if (!(error instanceof ContainerLeftError)) throw error;
    const short = error.id.slice(0, 12);
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${errorMessage(error.cause).replace(/\.?$/, ".")} OpsCrew could not remove its one-off container ${short} ${where} either. It holds ${holds} for a few hours.`,
      {
        hint: `Remove it there with \`docker rm -f ${short}\`, then run the command again.`,
        cause: error,
      },
    );
  });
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
  try {
    const file = "data" in dump ? GIVEN : `${MOUNT}/${dump.name}`;
    const own = { type: "file", mode: 0o600, uid: 0, gid: 0 } as const;
    const result = await oneOff(
      client,
      {
        cmd: ["node", "-e", SEND_PROGRAM, PARTS],
        ...("data" in dump
          ? dump.goesWith === undefined
            ? {}
            : { labels: { [LABEL]: dump.goesWith } }
          : {
              labels: { [LABEL]: dump.volume },
              mounts: [{ type: "volume", source: dump.volume, target: MOUNT, readOnly: true }],
            }),
      },
      [
        {
          ...own,
          name: PARTS.slice(1),
          data: Buffer.from(JSON.stringify({ file, parts: upload.parts })),
        },
        ...("data" in dump ? [{ ...own, name: GIVEN.slice(1), data: dump.data }] : []),
      ],
    );
    if (result.exitCode !== 0) {
      const why = /"why":"([A-Za-z0-9_ ]+)"/.exec(result.stdout)?.[1];
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The old server could not send the database's copy to ${cloud}${why === undefined ? "" : ` (${why})`}.`,
        {
          hint: `Check that the old server reaches the internet over HTTPS (port 443), then run the command again.`,
        },
      );
    }
    await upload.finish(etagsOf(result.stdout, upload.parts.length));
  } catch (error) {
    // The cloud deletes what is left of it by itself after a while.
    await upload.cancel().catch(() => undefined);
    throw error;
  }
}
