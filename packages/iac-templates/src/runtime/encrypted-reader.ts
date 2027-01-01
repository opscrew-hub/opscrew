/**
 * OpsCrew's reader of repository files that dotenvx, git-crypt or age encrypted, as a deploy starts
 * it on the runner (feature 127, D1, D2). The program is generated in `@opscrew/server-agent` from
 * the code `provision` uses itself. It runs in the Node image OpsCrew already pins, so nothing is
 * installed on the runner, and the container has no network, no writable disk and no rights.
 */
import type { ReaderTool } from "@opscrew/core";
import { ENCRYPTED_READER_SCRIPT } from "@opscrew/server-agent";
import { IMAGES } from "../pins";
import { shellQuote } from "./services";

/** The program's file name wherever it is stored. */
export const ENCRYPTED_READER_FILE = "read-encrypted.mjs";

/** The program's whole text. */
export function renderEncryptedReader(): string {
  return ENCRYPTED_READER_SCRIPT;
}

export interface EncryptedReaderRun {
  tool: ReaderTool;
  /** The file's path in the repository, which is all a message says of it. */
  file: string;
  /** Absolute path of the program on the runner. */
  script: string;
  /**
   * Absolute path of the tool's key file on the runner, or of a folder of them, of which the one that
   * opens the file counts. Only the runner's user can read it.
   */
  keyFile: string;
}

const mount = (source: string, target: string) =>
  shellQuote(`type=bind,source=${source},target=${target},readonly`);

/**
 * The shell command that reads the encrypted file on standard input and writes the plain one to
 * standard output, which stays empty when it fails. It ends with `READER_EXIT`'s codes, or with
 * Docker's own 125 when a path doesn't exist or the image can't be pulled.
 *
 * Docker would write the plain text into the container's log on the runner's disk, so it keeps none.
 * The program runs as the runner's user: without capabilities even root can't read that user's key.
 */
export function encryptedReaderCommand({
  tool,
  file,
  script,
  keyFile,
}: EncryptedReaderRun): string {
  return [
    "docker run --rm -i --log-driver none --network none --read-only --cap-drop ALL",
    '--security-opt no-new-privileges --user "$(id -u):$(id -g)"',
    `--mount ${mount(script, `/${ENCRYPTED_READER_FILE}`)} --mount ${mount(keyFile, "/key")}`,
    `${IMAGES.nodeAlpine.ref} node /${ENCRYPTED_READER_FILE} ${tool} /key ${shellQuote(file)}`,
  ].join(" ");
}
