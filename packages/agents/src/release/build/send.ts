/**
 * Sends an image this computer built to the server (feature 123, D3a): `docker save`'s archive into
 * `docker load`, over the same pinned SSH login as everything else, with the image's id compared on
 * both sides.
 */
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { NodeStreamRunner, OpsCrewError } from "@opscrew/core";
import { loadImageCommand } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import type { ReleaseServer } from "../server";
import { harmless } from "../show";
import type { BuiltImage } from "./computer";

const MB = 1024 * 1024;
/** Beside the image itself: Docker unpacks the archive before it keeps the image. */
const SPARE_MB = 1024;
/** How long ssh may take to say why it ended once its input broke. */
const LAST_WORDS_MS = 5_000;

const NOT_RELEASED = "The running version was not touched.";

/** Sends `image`, and returns its id in the server's Docker. */
export async function sendImage(
  deps: Pick<PhaseDeps, "streams" | "reporter" | "redactor">,
  server: Pick<ReleaseServer, "ssh">,
  plan: DeployPlan,
  /** The release's id. */
  run: string,
  image: BuiltImage,
  freeDiskMb: number,
): Promise<string> {
  const sizeMb = Math.ceil(image.bytes / MB);
  if (freeDiskMb < 2 * sizeMb + SPARE_MB) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The image is ${sizeMb} MB, and unpacking it on the server needs ${2 * sizeMb + SPARE_MB} MB of disk: it has ${freeDiskMb} MB free. ${NOT_RELEASED}`,
      { hint: "Free some of the server's disk (`opscrew status` shows it), then release again." },
    );
  }
  deps.reporter.step(`Sending the image to the server (${sizeMb} MB, compressed on the way)`);
  const ssh = (deps.streams ?? new NodeStreamRunner()).open("ssh", [
    ...server.ssh,
    loadImageCommand(plan, run),
  ]);
  let output = "";
  ssh.stream.on("data", (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-4096);
  });
  const broken = await pipeline(
    createReadStream(image.archive),
    createGzip({ level: 1 }),
    ssh.stream,
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  const timer = broken === undefined ? undefined : setTimeout(() => ssh.kill(), LAST_WORDS_MS);
  const ended = await ssh.exit.finally(() => clearTimeout(timer));
  if (ended.exitCode !== 0 || broken !== undefined) {
    const reason = harmless(
      deps.redactor.redact(ended.stderr).trim().split("\n").at(-1) ?? "",
    ).replace(/\.$/, "");
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The image did not arrive on the server in full${reason === "" ? "" : ` (${reason})`}, so the server kept none of it. ${NOT_RELEASED}`,
      {
        hint: "Run `opscrew release` again: this computer's Docker still has the build's steps, so only the sending starts over.",
      },
    );
  }
  const id = output.trim();
  if (!image.ids.includes(id)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The server's Docker has another image than this computer built, so it was not released. ${NOT_RELEASED}`,
      { hint: "Release again. If this happens every time, update Docker on both sides." },
    );
  }
  return id;
}
