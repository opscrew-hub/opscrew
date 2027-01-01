/** What stops the reader. Each names the file and never a value or a key (constitution IV). */
import { OpsCrewError } from "../../errors";

/** What the reader is given: the encrypted file's name for messages, its bytes, and its key. */
export interface EncryptedInput {
  file: string;
  content: Buffer;
  /** The key file's bytes, in the form the tool itself writes. */
  key: Buffer;
}

/** One key that everyone who reads a file holds, in the form the runner keeps it in. */
export interface SharedKey {
  /** What names it without giving it away: its public half, or the SHA-256 of `key`. */
  id: string;
  /** A key file with this key alone. */
  key: Buffer;
}

/** The plain bytes of a file, once all of it has checked. */
export type Reader = (input: EncryptedInput) => Buffer | Promise<Buffer>;

/** The file isn't what the tool writes, or a value in it can't be used. */
export const badFile = (message: string, hint: string) =>
  new OpsCrewError("ARTIFACT_INVALID", message, { hint });

/** A file that is something else, such as the plain one. */
export const notEncrypted = (file: string, tool: string) =>
  badFile(
    `${file} is not encrypted with ${tool}.`,
    "If it is plain text, encrypt it, and replace every secret that was in it.",
  );

/** A file that isn't all there, or that somebody changed. */
export const damagedFile = (file: string, what = "it is cut off or was changed") =>
  badFile(`${file} can't be decrypted: ${what}.`, "Encrypt it again from the plain file.");

/** The key is none of those the file is encrypted to. */
export const wrongKey = (message: string, hint: string) =>
  new OpsCrewError("SECRETS_KEY_REJECTED", message, { hint });

/** What was given as the key isn't one. */
export const notAKey = (message: string, hint: string) =>
  new OpsCrewError("CREDENTIALS_INVALID", message, { hint });
