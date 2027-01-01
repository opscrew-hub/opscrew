/**
 * OpsCrew's own reader of files that dotenvx, git-crypt and age encrypted (feature 127, D1). It runs
 * here, where `provision` checks that a key opens the committed file, and as the script
 * `read-encrypted.mjs` on the runner. Nothing in a file is ever run or expanded, and nothing of the
 * plain text comes out unless all of the file checks.
 */
import type { EncryptionTool } from "../tools";
import { readAge } from "./age";
import { readDotenvx } from "./dotenvx";
import { readGitCrypt } from "./git-crypt";
import type { EncryptedInput, Reader } from "./problems";

export type { EncryptedInput } from "./problems";

/** A tool whose files the reader opens: each whose row in `ENCRYPTION_TOOLS` says `reader`. */
export type ReaderTool = Exclude<EncryptionTool, "SOPS" | "git-secret">;

const READERS: Readonly<Record<ReaderTool, Reader>> = {
  dotenvx: readDotenvx,
  "git-crypt": readGitCrypt,
  age: readAge,
};

export function isReaderTool(tool: string): tool is ReaderTool {
  return Object.hasOwn(READERS, tool);
}

/**
 * The plain content of an encrypted file: byte for byte for git-crypt and age; for dotenvx a dotenv
 * file with `NAME="value"` on one line for each variable, where only `\\`, `\"`, `\n` and `\r` are
 * escapes.
 * @throws OpsCrewError `ARTIFACT_INVALID` for a file that is plain, damaged, or has a value dotenvx
 * would run or expand; `SECRETS_KEY_REJECTED` when the key doesn't open it (git-crypt can't tell
 * that from a changed file); `CREDENTIALS_INVALID` when `key` holds no key of the tool's. None
 * has a value or a key in it.
 */
export async function readEncryptedFile(tool: ReaderTool, input: EncryptedInput): Promise<Buffer> {
  return READERS[tool](input);
}
