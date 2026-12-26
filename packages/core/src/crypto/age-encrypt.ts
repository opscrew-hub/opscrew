/**
 * age encryption (age-encryption.org/v1) to one X25519 recipient, whole in memory: for a small text
 * only one reader may open, such as a run's result in a log other people can read. Reading is
 * `ageDecryptStream`'s (`age.ts`).
 */
import {
  createCipheriv,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import { OpsCrewError } from "../errors";
import {
  AGE_VERSION,
  ageKeyKind,
  bech32Decode,
  CHUNK_BYTES,
  hkdf,
  isAgeRecipient,
  X25519_INFO,
  X25519_SPKI_PREFIX,
} from "./age";

/** `bytes` as unpadded standard base64, as age writes it. */
export function base64Text(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/=+$/, "");
}

/** ChaCha20-Poly1305's sealing of `plain`, its tag last. */
export function seal(key: Uint8Array, nonce: Uint8Array, plain: Buffer): Buffer {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** The X25519 public key `raw32` (32 bytes) as a key object. */
export function x25519PublicKey(raw32: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw32]),
    format: "der",
    type: "spki",
  });
}

/** The stanza wrapping `fileKey` for an X25519 recipient's 32-byte public key. */
export function x25519Stanza(theirs: Buffer, fileKey: Buffer): string {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const share = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const shared = diffieHellman({ privateKey, publicKey: x25519PublicKey(theirs) });
  const wrap = hkdf(shared, Buffer.concat([share, theirs]), X25519_INFO);
  return `-> X25519 ${base64Text(share)}\n${base64Text(seal(wrap, Buffer.alloc(12), fileKey))}\n`;
}

/**
 * The age file of `plain`: the header with `stanzas` (each wrapping `fileKey`) and its MAC, a random
 * nonce, and the payload in 64 KiB STREAM chunks, the last one flagged.
 */
export function ageFile(fileKey: Buffer, stanzas: readonly string[], plain: Buffer): Buffer {
  const covered = `${AGE_VERSION}\n${stanzas.join("")}---`;
  const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
    .update(covered)
    .digest();
  const nonce = randomBytes(16);
  const key = hkdf(fileKey, nonce, "payload");
  const count = Math.max(1, Math.ceil(plain.length / CHUNK_BYTES));
  const chunks = Array.from({ length: count }, (_, index) => {
    const chunkNonce = Buffer.alloc(12);
    chunkNonce.writeUIntBE(index, 5, 6);
    chunkNonce[11] = index === count - 1 ? 1 : 0;
    return seal(key, chunkNonce, plain.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES));
  });
  return Buffer.concat([Buffer.from(`${covered} ${base64Text(mac)}\n`), nonce, ...chunks]);
}

/** Whether `text` is an age recipient of the X25519 kind (`age1…`, not `age1pq1…`). */
export function isX25519Recipient(text: string): boolean {
  return isAgeRecipient(text) && ageKeyKind(text) === "legacy";
}

/**
 * `plain` as a binary age file only the key of `recipient` opens.
 * @throws OpsCrewError `INVALID_INPUT` when `recipient` is no X25519 age recipient; the message
 * never repeats it.
 */
export function ageEncryptTo(plain: Buffer, recipient: string): Buffer {
  const refused = () =>
    new OpsCrewError("INVALID_INPUT", "The key to encrypt to is not an age X25519 public key.", {
      hint: "Give one that starts with age1, not a post-quantum key (age1pq1) or a private key.",
    });
  const decoded = isX25519Recipient(recipient) ? bech32Decode(recipient) : undefined;
  if (decoded === undefined) throw refused();
  const fileKey = randomBytes(16);
  let stanza: string;
  try {
    stanza = x25519Stanza(Buffer.from(decoded.bytes), fileKey);
  } catch {
    // A point of low order has no usable shared secret: Node.js refuses it.
    throw refused();
  }
  return ageFile(fileKey, [stanza], plain);
}
