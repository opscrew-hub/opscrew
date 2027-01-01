/**
 * Opens a dotenv file whose values dotenvx encrypted, without dotenvx: its own program runs the
 * commands it finds in values (`$(…)`), with no switch to turn that off. Here a value is data, and
 * one that dotenvx would run, expand or look up elsewhere stops the file (FR-12702, D7).
 *
 * As in `@dotenvx/primitives` 3.3.1, which dotenvx 2.38.2 uses: a value is `encrypted:` and the
 * base64 of an ephemeral secp256k1 key (65 bytes), a nonce (16), a tag (16) and the ciphertext of
 * AES-256-GCM. Its key is HKDF-SHA256 of the ephemeral key and the shared point, both uncompressed.
 */
import { createDecipheriv, createECDH, ECDH } from "node:crypto";
import { hkdf } from "../../crypto/age";
import { shownValueName } from "../names";
import {
  badFile,
  damagedFile,
  type EncryptedInput,
  notAKey,
  notEncrypted,
  type Reader,
  type SharedKey,
  wrongKey,
} from "./problems";

const CURVE = "secp256k1";
const PUBLIC_KEY_BYTES = 65;
const NONCE_BYTES = 16;
const TAG_BYTES = 16;
const PREFIX = "encrypted:";

const LINE = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/;
/** A value dotenvx wrote: in the quotes the plain one had, with the comment it had. */
const SEALED = /^(["'`]?)encrypted:([A-Za-z0-9+/]+={0,2})\1\s*(?:#.*)?$/;
const EMPTY = /^(?:""|''|``)?\s*(?:#.*)?$/;
const PUBLIC_KEY_VALUE = /^(["'`]?)(0[23][0-9a-fA-F]{64}|04[0-9a-fA-F]{128})\1\s*(?:#.*)?$/;
/** A name an environment variable can have everywhere the app's values go. */
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What dotenvx replaces with another variable's value, in its own words. */
const EXPANDED = /(?<!\\)\$\{[^{}]+\}|(?<!\\)\$[A-Za-z_][A-Za-z0-9_]*/;
/** What dotenvx gives to the program of 1Password or Bitwarden. */
const LOOKED_UP = /^(?:op|bw):\/\//;

interface SealedValue {
  name: string;
  /** In single quotes dotenvx takes a value as it is. */
  literal: boolean;
  /** Undefined for an empty one. */
  sealed: Buffer | undefined;
}

interface SealedFile {
  publicKeys: string[];
  values: SealedValue[];
}

const names = (found: readonly string[]) => [...new Set(found)].map(shownValueName).join(", ");
/** A public key in its short form; undefined when it is no point on the curve. */
function compressed(key: string): string | undefined {
  try {
    return ECDH.convertKey(key, CURVE, "hex", "hex", "compressed") as string;
  } catch {
    return undefined;
  }
}

/** The file's lines, each of which has to be one that dotenvx wrote: nothing is passed over. */
function parse(file: string, text: string): SealedFile {
  const parsed: SealedFile = { publicKeys: [], values: [] };
  const plain: string[] = [];
  // All that ends a line for the pattern dotenvx reads the file with.
  for (const [index, line] of text.split(/\r\n?|[\n\u2028\u2029]/).entries()) {
    if (/^\s*(?:#|$)/.test(line)) continue;
    const [, name, value = ""] = LINE.exec(line) ?? [];
    if (name === undefined) {
      throw damagedFile(file, `line ${index + 1} isn't a variable or a comment`);
    }
    if (name.startsWith("DOTENV_PUBLIC_KEY")) {
      const key = PUBLIC_KEY_VALUE.exec(value)?.[2];
      const publicKey = key === undefined ? undefined : compressed(key);
      if (publicKey === undefined) {
        throw damagedFile(file, `its ${shownValueName(name)} isn't a public key`);
      }
      parsed.publicKeys.push(publicKey);
      continue;
    }
    if (!VARIABLE.test(name)) {
      throw badFile(
        `${shownValueName(name)} in ${file} can't be the name of an environment variable.`,
        "Use letters, digits and _, and no digit first.",
      );
    }
    const [, quote, sealed] = SEALED.exec(value) ?? [];
    if (sealed !== undefined) {
      parsed.values.push({ name, literal: quote === "'", sealed: Buffer.from(sealed, "base64") });
    } else if (EMPTY.test(value)) {
      parsed.values.push({ name, literal: true, sealed: undefined });
    } else if (/^["'`]?encrypted:/.test(value)) {
      throw damagedFile(file, `the value of ${shownValueName(name)} is cut off or was changed`);
    } else plain.push(name);
  }
  const encrypted = parsed.publicKeys.length > 0 || parsed.values.some(({ sealed }) => sealed);
  if (!encrypted) throw notEncrypted(file, "dotenvx");
  if (plain.length > 0) {
    throw badFile(
      `${file} has plain text for ${names(plain)}.`,
      `Run \`dotenvx encrypt -f ${file}\`, and replace each of them that is a secret.`,
    );
  }
  return parsed;
}

/**
 * The private keys in a key file: each alone on a line, or as dotenvx writes them in `.env.keys`
 * (`DOTENV_PRIVATE_KEY_PRODUCTION="…"`), also several with commas between them.
 */
function privateKeys(file: string, text: string): Buffer[] {
  const keys = text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line !== "")
    .flatMap((line) =>
      line
        .replace(/^(?:export\s+)?DOTENV_PRIVATE_KEY\w*\s*=\s*/, "")
        .replace(/^(["'`])(.*)\1$/, "$2")
        .split(","),
    )
    .map((key) => key.trim());
  if (keys.length === 0 || !keys.every((key) => /^[0-9a-fA-F]{64}$/.test(key))) {
    throw notAKey(
      `The key file for ${file} holds no dotenvx private key.`,
      "A dotenvx private key is 64 characters from 0 to 9 and a to f, in .env.keys after DOTENV_PRIVATE_KEY.",
    );
  }
  return keys.map((key) => Buffer.from(key, "hex"));
}

/** `sealed` opened with the private key of `ecdh`; undefined when it is for another or changed. */
function open(ecdh: ECDH, sealed: Buffer): string | undefined {
  const body = PUBLIC_KEY_BYTES + NONCE_BYTES + TAG_BYTES;
  if (sealed.length < body) return undefined;
  const ephemeral = sealed.subarray(0, PUBLIC_KEY_BYTES);
  const nonce = sealed.subarray(PUBLIC_KEY_BYTES, PUBLIC_KEY_BYTES + NONCE_BYTES);
  const tag = sealed.subarray(PUBLIC_KEY_BYTES + NONCE_BYTES, body);
  let x: Buffer;
  try {
    x = ecdh.computeSecret(ephemeral);
  } catch {
    // Not a point on the curve.
    return undefined;
  }
  // Node gives only the shared point's x. Two points have it, and the tag tells which one it is.
  for (const sign of [2, 3]) {
    const point = ECDH.convertKey(
      Buffer.concat([Buffer.from([sign]), x]),
      CURVE,
      undefined,
      undefined,
      "uncompressed",
    ) as Buffer;
    const key = hkdf(Buffer.concat([ephemeral, point]), Buffer.alloc(0), "");
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    try {
      const plain = [decipher.update(sealed.subarray(body)), decipher.final()];
      return Buffer.concat(plain).toString("utf8");
    } catch {
      // The other point, or not this key.
    }
  }
  return undefined;
}

/** `value` as dotenvx gives it to the app; stops where dotenvx would give something else. */
function usable(file: string, { name, literal }: SealedValue, value: string): string {
  const shown = shownValueName(name);
  const inQuotes = `If that is meant as text, decrypt ${file}, write the value in single quotes, which dotenvx takes as it is, and encrypt it again.`;
  if (LOOKED_UP.test(value)) {
    throw badFile(
      `The value of ${shown} in ${file} is a reference to 1Password or Bitwarden, which OpsCrew doesn't look up.`,
      `Put the value itself in ${file} and encrypt it again.`,
    );
  }
  if (value.includes("\0")) {
    throw badFile(
      `The value of ${shown} in ${file} has a zero byte, which no environment variable can hold.`,
      "Write it in another form, such as base64.",
    );
  }
  if (literal) return value;
  if (value.includes("$(")) {
    throw badFile(
      `The value of ${shown} in ${file} has a command in $(…), which dotenvx would run. OpsCrew runs nothing in a file.`,
      inQuotes,
    );
  }
  if (EXPANDED.test(value)) {
    throw badFile(
      `The value of ${shown} in ${file} has the name of a variable after a $, which dotenvx would replace. OpsCrew expands nothing in a file.`,
      inQuotes,
    );
  }
  return value.replaceAll("\\$", "$");
}

/** One variable on one line, in double quotes with `\\`, `\"`, `\n` and `\r`, and nothing else. */
const line = (name: string, value: string) =>
  `${name}="${value.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"\n`;

/** The key pairs of a key file. */
function pairsIn({ file, key }: Pick<EncryptedInput, "file" | "key">): ECDH[] {
  return privateKeys(file, key.toString("utf8")).map((secret) => {
    const ecdh = createECDH(CURVE);
    try {
      ecdh.setPrivateKey(secret);
    } catch {
      throw notAKey(
        `The key file for ${file} holds no dotenvx private key.`,
        "Take the key from .env.keys, where dotenvx wrote it.",
      );
    }
    return ecdh;
  });
}

const publicKeyOf = (pair: ECDH) => pair.getPublicKey("hex", "compressed");

/** Each key of a key file by its public half, alone in a file of its own. */
export const dotenvxKeys = (input: Pick<EncryptedInput, "file" | "key">): SharedKey[] =>
  pairsIn(input).map((pair) => ({
    id: publicKeyOf(pair),
    key: Buffer.from(`${pair.getPrivateKey("hex").padStart(64, "0")}\n`),
  }));

/** The public keys a file names, each of whose private halves opens it; none for a file without. */
export const dotenvxKeyIds = (file: string, content: Buffer): string[] => [
  ...new Set(parse(file, content.toString("utf8")).publicKeys),
];

function keysFor(input: EncryptedInput, publicKeys: readonly string[]): ECDH[] {
  const { file } = input;
  const pairs = pairsIn(input);
  if (publicKeys.length === 0) return pairs;
  const own = pairs.filter((pair) => publicKeys.includes(publicKeyOf(pair)));
  if (own.length === 0) {
    throw wrongKey(
      `The dotenvx private key doesn't open ${file}: it belongs to another public key than the file's.`,
      `Take the key from the .env.keys file that \`dotenvx encrypt -f ${file}\` wrote.`,
    );
  }
  return own;
}

/**
 * The variables of the file as a dotenv file with one line for each, which every reader takes as
 * it is. The file's own fields (`DOTENV_PUBLIC_KEY…`) are left out. Of a name that is there twice
 * the last counts, as for dotenvx.
 */
export const readDotenvx: Reader = (input) => {
  const { file, content } = input;
  const { publicKeys, values } = parse(file, content.toString("utf8"));
  const pairs = keysFor(input, publicKeys);
  const found = new Map<string, string>();
  for (const value of values) {
    const { name, sealed } = value;
    if (sealed === undefined) {
      found.set(name, "");
      continue;
    }
    let plain: string | undefined;
    for (const pair of pairs) plain ??= open(pair, sealed);
    if (plain?.startsWith(PREFIX)) plain = undefined;
    if (plain === undefined) {
      const what = `the value of ${shownValueName(name)}`;
      if (publicKeys.length > 0) throw damagedFile(file, `${what} is cut off or was changed`);
      throw wrongKey(
        `${file} can't be decrypted: the dotenvx private key is another file's, or ${what} is cut off or was changed.`,
        `Take the key from the .env.keys file that \`dotenvx encrypt -f ${file}\` wrote.`,
      );
    }
    found.set(name, usable(file, value, plain));
  }
  return Buffer.from([...found].map(([name, value]) => line(name, value)).join(""));
};
