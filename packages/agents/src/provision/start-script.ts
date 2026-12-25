import { createHash } from "node:crypto";
import {
  type DesiredStartScript,
  type LinuxGsmFacts,
  linuxGsmUser,
  START_SCRIPT_MINUTES,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { type DeployPlan, GAME_START_SCRIPT_LIMITS, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { planFile } from "../runners/words";

/** One file of the commit. */
interface CommittedFile {
  path: string;
  content: Buffer;
}

function refused(message: string, hint: string): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", `${message} Nothing was changed.`, { hint });
}

/** One entry of `git ls-tree -l`: the mode, the kind, the object's id and its size. */
const TREE_ENTRY = /^(\d{6}) (\w+) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)\t/;

/**
 * Reads one file as the checkout's commit has it, which is what a deploy uploads: a regular file
 * there, so no link, and byte for byte, checked against Git's own id of it.
 */
async function committedFile(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  path: string,
  setting: string,
): Promise<CommittedFile> {
  const git = async (args: readonly string[]) => {
    const result = await deps.runner.run("git", args, { cwd: deps.paths.root });
    return result.exitCode === 0 ? result.stdout : "";
  };
  const entry = TREE_ENTRY.exec(await git(["ls-tree", "-l", "HEAD", "--", path]));
  if (entry === null) {
    throw refused(
      `${path}, which ${setting} names, is not in the checkout's last commit.`,
      "Commit the file, or correct its path from the repository's root, then run the command again.",
    );
  }
  const [, mode = "", , id = "", size = ""] = entry;
  if (mode !== "100644" && mode !== "100755") {
    throw refused(
      `${path}, which ${setting} names, is a link or a folder.`,
      "Name a regular file of the repository there, then run the command again.",
    );
  }
  const { scriptBytes, totalBytes } = GAME_START_SCRIPT_LIMITS;
  if (Number(size) > totalBytes) {
    throw refused(
      `${path}, which ${setting} names, is larger than ${totalBytes / 1024} KiB.`,
      `The game's start script may hold up to ${scriptBytes / 1024} KiB, and together with its files ${totalBytes / 1024} KiB. Let the script download larger files.`,
    );
  }
  const content = Buffer.from(await git(["show", `HEAD:${path}`]), "utf8");
  const blob = createHash(id.length === 64 ? "sha256" : "sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
  if (blob !== id) {
    throw refused(
      `OpsCrew could not read ${path}, which ${setting} names, as the commit has it.`,
      "The game's start script and the files it reads must be UTF-8 text. Check the file, then run the command again.",
    );
  }
  return { path, content };
}

/** A tar archive (ustar) of the files, the same bytes for the same files. */
export function tarOf(files: readonly CommittedFile[]): Buffer {
  const blocks = files.flatMap(({ path, content }) => {
    const header = Buffer.alloc(512);
    const octal = (value: number, length: number) =>
      `${value.toString(8).padStart(length - 1, "0")}\0`;
    header.write(path, 0, 100, "latin1");
    header.write(octal(0o644, 8), 100);
    header.write(octal(0, 8), 108);
    header.write(octal(0, 8), 116);
    header.write(octal(content.length, 12), 124);
    header.write(octal(0, 12), 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return [header, content, Buffer.alloc((512 - (content.length % 512)) % 512)];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

/** The plan's start script and its files as the checkout's commit has them. */
export interface CommittedStartScript extends DesiredStartScript {
  /**
   * The SHA-256 of `sha256sum`'s lines for all the files, as a deploy notes it when its release
   * waits for an approval.
   */
  digest: string;
}

/**
 * The plan's start script (`gameServer.linuxgsm.startScript`, issue #609) from the checkout's
 * commit, for the host plan: its SHA-256, which the server checks before each start, and the
 * archive with the files it reads, for a server that has no such release yet. `undefined` for a
 * plan without one. Refuses, before any change, what the server couldn't run.
 */
export async function readStartScript(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  plan: DeployPlan,
): Promise<CommittedStartScript | undefined> {
  const script = linuxGsmOf(plan)?.startScript;
  if (script === undefined) return undefined;
  const setting = `gameServer.linuxgsm.startScript in ${planFile(plan)}`;
  const files: CommittedFile[] = [];
  for (const path of [script.path, ...(script.files ?? [])]) {
    files.push(await committedFile(deps, path, setting));
  }
  const { scriptBytes, totalBytes } = GAME_START_SCRIPT_LIMITS;
  const content = files[0]?.content ?? Buffer.alloc(0);
  const total = files.reduce((sum, file) => sum + file.content.length, 0);
  if (content.length > scriptBytes || total > totalBytes) {
    throw refused(
      `The game's start script ${script.path} has ${content.length} bytes, and ${total} together with the files it reads.`,
      `The script may hold up to ${scriptBytes / 1024} KiB, and all of them together ${totalBytes / 1024} KiB. Make them smaller, then run the command again.`,
    );
  }
  if (!/^#! ?\/[^\r\n]*\n/.test(content.toString("latin1", 0, 512))) {
    throw refused(
      `The server can't run the game's start script ${script.path}: its first line doesn't name the program that runs it, or it has Windows line endings.`,
      "Start it with a line such as `#!/bin/bash`, save it with LF line endings and commit it, then run the command again.",
    );
  }
  return {
    path: script.path,
    files: script.files ?? [],
    sha256: sha256Hex(content),
    release: tarOf(files),
    digest: sha256Hex(files.map((file) => `${sha256Hex(file.content)}  ${file.path}\n`).join("")),
  };
}

/**
 * Says when the plan installs this commit's files while the last deploy brought others that wait:
 * the approved ones run, so that deploy's files need another deploy.
 */
export function otherReleaseWaitsNote(
  script: CommittedStartScript | undefined,
  current: LinuxGsmFacts,
): string | undefined {
  const waiting = current.startScriptWaiting;
  if (script === undefined || waiting === undefined) return undefined;
  if (waiting === [script.sha256, script.path, ...script.files, script.digest].join(" ")) {
    return undefined;
  }
  return "Note: the last deploy has another version of the game's start script or its files than this commit. This plan is about this commit's. To use the deployed ones, check out that commit and run the command there; to use this commit's from now on, run the deploy workflow for it afterwards.";
}

/** What the approval of a host plan with a start script says; `undefined` without one. */
export function startScriptApprovalNote(plan: DeployPlan): string | undefined {
  const game = linuxGsmOf(plan);
  const script = game?.startScript;
  if (script === undefined) return undefined;
  const files = script.files ?? [];
  const { scriptBytes, totalBytes } = GAME_START_SCRIPT_LIMITS;
  const memory =
    game?.memoryMb === undefined
      ? "no memory limit of its own, since the plan sets none for the game"
      : `the game's memory limit of ${game.memoryMb} MB`;
  const limits = ` Its limits: up to ${START_SCRIPT_MINUTES} minutes for each start, during which the game waits; ${memory}; ${scriptBytes / 1024} KiB for the script and ${totalBytes / 1024} KiB together with its files. What it downloads and prints has no limit; its output goes to the server's log, and its last 20 lines are kept when it fails.`;
  const reads =
    files.length === 0
      ? ""
      : ` The files it reads (${files.join(", ")}) are not part of the approval: whoever can deploy this app can change them, and with them what the script does.`;
  return `Note: before each start of the game the server runs ${script.path} from this repository, as ${linuxGsmUser(plan.app.name)}, with internet access and access to all the game's files, but not as root and without OpsCrew's keys or the app's secrets. You approve exactly the script this commit has: after any change to it, the server goes on with this one and the files deployed with it until you approve the new one.${reads}${limits}`;
}
