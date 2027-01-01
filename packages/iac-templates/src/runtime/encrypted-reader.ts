/**
 * OpsCrew's reader of repository files that dotenvx, git-crypt or age encrypted, as a deploy starts
 * it on the runner (feature 127, D1, D2). The program is generated in `@opscrew/server-agent` from
 * the code `provision` uses itself. It runs in the Node image OpsCrew already pins, so nothing is
 * installed on the runner, and the container has no network, no writable disk and no rights.
 */
import { ENCRYPTED_READER_SCRIPT } from "@opscrew/server-agent";
import { IMAGES } from "../pins";

/** The program's file name wherever it is stored. */
export const ENCRYPTED_READER_FILE = "read-encrypted.mjs";

/** The program's whole text. */
export function renderEncryptedReader(): string {
  return ENCRYPTED_READER_SCRIPT;
}

/** The shell function {@link encryptedReaderFunction} defines. */
export const READ_ENCRYPTED = "_opscrew_read";

/**
 * The shell lines that define `_opscrew_read <key> <argument>…`: it starts the program at `script`
 * (a path on the runner, as the inside of a double-quoted shell word) with the arguments of
 * `runEncryptedReader`. `<key>` is the absolute path of the tool's key file or folder of them, which
 * the program finds at `/key`; empty for none. The file goes in on standard input, and what comes
 * out on standard output stays empty when it fails. It ends with `READER_EXIT`'s codes, or with
 * Docker's own 125 to 127 when a path doesn't exist or the image can't be pulled.
 *
 * Docker would write the plain text into the container's log on the runner's disk, so it keeps none.
 * The program runs as the runner's user: without capabilities even root can't read that user's key.
 */
export function encryptedReaderFunction(script: string): string[] {
  const mount = (source: string, target: string) =>
    `--mount "type=bind,source=${source},target=${target},readonly"`;
  return [
    `${READ_ENCRYPTED}() {`,
    "  _opscrew_mount=$1",
    "  shift",
    "  docker run --rm -i --log-driver none --network none --read-only --cap-drop ALL \\",
    '    --security-opt no-new-privileges --user "$(id -u):$(id -g)" \\',
    `    ${mount(script, `/${ENCRYPTED_READER_FILE}`)} \\`,
    `    \${_opscrew_mount:+${mount("$_opscrew_mount", "/key")}} \\`,
    `    ${IMAGES.nodeAlpine.ref} node /${ENCRYPTED_READER_FILE} "$@"`,
    "}",
  ];
}
