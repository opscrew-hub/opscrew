/**
 * OpsCrew's own reader of files that dotenvx, git-crypt and age encrypted (feature 127, D1). It runs
 * here, where `provision` checks that a key opens the committed file, and as the script
 * `read-encrypted.mjs` on the runner. Nothing in a file is ever run or expanded, and nothing of the
 * plain text comes out unless all of the file checks.
 */
import type { EncryptionTool } from "../tools";
import { readAge } from "./age";
import { dotenvxKeyIds, dotenvxKeys, readDotenvx } from "./dotenvx";
import { gitCryptKeys, readGitCrypt } from "./git-crypt";
import { badFile, type EncryptedInput, type Reader, type SharedKey } from "./problems";

export type { EncryptedInput, SharedKey } from "./problems";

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

/** A tool whose files are all opened with one key: each whose row says `key: "shared"`. */
export type SharedKeyTool = Exclude<ReaderTool, "age">;

const SHARED_KEYS: Readonly<
  Record<
    SharedKeyTool,
    {
      keys: (input: Pick<EncryptedInput, "file" | "key">) => SharedKey[];
      /** The ids of the keys that open a file, where the file itself names them. */
      named?: (file: string, content: Buffer) => string[];
    }
  >
> = {
  dotenvx: { keys: dotenvxKeys, named: dotenvxKeyIds },
  "git-crypt": { keys: gitCryptKeys },
};

export function isSharedKeyTool(tool: string): tool is SharedKeyTool {
  return Object.hasOwn(SHARED_KEYS, tool);
}

/**
 * The ids ({@link SharedKey}) of the keys a file says it is encrypted to; undefined for a tool whose
 * files don't say, and for a file that doesn't.
 * @throws OpsCrewError `ARTIFACT_INVALID` as {@link readEncryptedFile}.
 */
export function namedKeyIds(
  tool: SharedKeyTool,
  file: string,
  content: Buffer,
): string[] | undefined {
  const ids = SHARED_KEYS[tool].named?.(file, content);
  return ids === undefined || ids.length === 0 ? undefined : ids;
}

/**
 * The one key of those in the key file `key` that opens all of the file, alone in a key file of its
 * own: a runner gets no key it doesn't need. The plain content is read for that and goes nowhere.
 * @throws OpsCrewError as {@link readEncryptedFile}, when none does.
 */
export async function sharedKeyFor(
  tool: SharedKeyTool,
  input: EncryptedInput,
): Promise<SharedKey> {
  const opens = (key: Buffer) => readEncryptedFile(tool, { ...input, key });
  const keys = SHARED_KEYS[tool].keys(input);
  for (const shared of keys) {
    const opened = await opens(shared.key).then(
      (plain) => plain.fill(0) && true,
      () => false,
    );
    if (opened) return shared;
  }
  // What is wrong with the file, or with all of the keys.
  (await opens(input.key)).fill(0);
  throw badFile(
    `${input.file} has values that are encrypted to different keys.`,
    "Encrypt all of its values to one key.",
  );
}
