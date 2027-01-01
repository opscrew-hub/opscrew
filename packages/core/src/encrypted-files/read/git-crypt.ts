/**
 * Opens a file git-crypt encrypted, with the key file `git-crypt export-key` writes. As in
 * git-crypt 0.8.0's `key.cpp`, `crypto.cpp` and `commands.cpp`: AES-256 in CTR mode, whose nonce is
 * the start of an HMAC-SHA1 of the plain content, so that the content checks once it is decrypted.
 */
import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";
import { damagedFile, notAKey, notEncrypted, type Reader, wrongKey } from "./problems";

const FILE_HEADER = Buffer.from("\0GITCRYPT\0", "latin1");
const NONCE_BYTES = 12;
const KEY_HEADER = Buffer.from("\0GITCRYPTKEY", "latin1");
const KEY_FORMAT = 2;

/** The parts of a key file: each has an id, a length and a value. Those of an odd id must be known. */
const END = 0;
const KEY_NAME = 1;
const VERSION = 1;
const AES_KEY = 3;
const HMAC_KEY = 5;

interface RepositoryKey {
  aes: Buffer;
  hmac: Buffer;
}

/**
 * The repository's key in a key file. git-crypt marks no version in a file it encrypts and always
 * opens it with version 0, so that is the one; undefined when the file isn't a key file.
 */
function repositoryKey(bytes: Buffer): RepositoryKey | undefined {
  let at = KEY_HEADER.length + 4;
  if (bytes.length < at || !bytes.subarray(0, KEY_HEADER.length).equals(KEY_HEADER)) {
    return undefined;
  }
  if (bytes.readUInt32BE(KEY_HEADER.length) !== KEY_FORMAT) return undefined;
  /** The parts up to the next end, by id; undefined when one is cut off or unknown. */
  const parts = (known: readonly number[]): Map<number, Buffer> | undefined => {
    const found = new Map<number, Buffer>();
    while (at + 4 <= bytes.length) {
      const id = bytes.readUInt32BE(at);
      at += 4;
      if (id === END) return found;
      if (at + 4 > bytes.length) return undefined;
      const length = bytes.readUInt32BE(at);
      at += 4;
      if (at + length > bytes.length || (id % 2 === 1 && !known.includes(id))) return undefined;
      found.set(id, bytes.subarray(at, at + length));
      at += length;
    }
    return undefined;
  };
  if (parts([KEY_NAME]) === undefined) return undefined;
  let key: RepositoryKey | undefined;
  while (at < bytes.length) {
    const entry = parts([VERSION, AES_KEY, HMAC_KEY]);
    const version = entry?.get(VERSION);
    const aes = entry?.get(AES_KEY);
    const hmac = entry?.get(HMAC_KEY);
    if (version?.length !== 4 || aes?.length !== 32 || hmac?.length !== 64) return undefined;
    if (version.readUInt32BE(0) === 0) key = { aes, hmac };
  }
  return key;
}

export const readGitCrypt: Reader = ({ file, content, key }) => {
  if (!content.subarray(0, FILE_HEADER.length).equals(FILE_HEADER)) {
    throw notEncrypted(file, "git-crypt");
  }
  const start = FILE_HEADER.length + NONCE_BYTES;
  if (content.length < start) throw damagedFile(file);
  const keys = repositoryKey(key);
  if (keys === undefined) {
    throw notAKey(
      `The key file for ${file} isn't one that git-crypt wrote.`,
      "Write it with `git-crypt export-key <file>`, in a clone where the files are open.",
    );
  }
  const nonce = content.subarray(FILE_HEADER.length, start);
  const counter = Buffer.concat([nonce, Buffer.alloc(4)]);
  const decipher = createDecipheriv("aes-256-ctr", keys.aes, counter);
  const plain = Buffer.concat([decipher.update(content.subarray(start)), decipher.final()]);
  const check = createHmac("sha1", keys.hmac).update(plain).digest().subarray(0, NONCE_BYTES);
  if (!timingSafeEqual(check, nonce)) {
    throw wrongKey(
      `${file} can't be decrypted: the git-crypt key is another repository's, or the file is cut off or was changed.`,
      `Check that the key file is this repository's and that \`git-crypt unlock\` opens ${file}.`,
    );
  }
  return plain;
};
