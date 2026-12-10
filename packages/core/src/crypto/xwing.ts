/**
 * X-Wing (ML-KEM-768 with X25519), the KEM of age's post-quantum hybrid `mlkem768x25519` keys
 * (c2sp.org/age, draft-connolly-cfrg-xwing-kem), and HPKE's base-mode opening (RFC 9180) that age
 * wraps a file key with, over Node.js's own crypto. X-Wing needs Node.js 24.15 or later for the
 * `'raw-seed'` and `'raw-private'` key formats and `crypto.decapsulate`; the HPKE half runs anywhere.
 */
import * as nodeCrypto from "node:crypto";
import {
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  type KeyObject,
} from "node:crypto";

/**
 * Node.js 24's raw key formats and ML-KEM decapsulation, which @types/node 22 doesn't declare. They
 * are read through the namespace at each call, so this module still loads on Node.js 22.
 */
const raw = nodeCrypto as unknown as {
  createPrivateKey(input: {
    key: Uint8Array;
    format: "raw-seed" | "raw-private";
    asymmetricKeyType: "ml-kem-768" | "x25519";
  }): KeyObject;
  createPublicKey(input: {
    key: Uint8Array;
    format: "raw-public";
    asymmetricKeyType: "x25519";
  }): KeyObject;
  decapsulate(key: KeyObject, ciphertext: Uint8Array): Buffer;
};

/** The raw public key of `privateKey` (Node.js 24.15's `'raw-public'` export). */
function rawPublicKey(privateKey: KeyObject): Buffer {
  const publicKey = createPublicKey(privateKey) as unknown as {
    export(options: { format: "raw-public" }): Buffer;
  };
  return publicKey.export({ format: "raw-public" });
}

/**
 * X-Wing's `expandDecapsulationKey`: SHAKE256 expands the 32-byte seed to 96 bytes, ML-KEM-768
 * takes the first 64 (`d || z`) and X25519 the last 32.
 */
function expandDecapsulationKey(seed: Uint8Array): { mlkem: KeyObject; x25519: KeyObject } {
  const expanded = createHash("shake256", { outputLength: 96 }).update(seed).digest();
  return {
    mlkem: raw.createPrivateKey({
      key: expanded.subarray(0, 64),
      format: "raw-seed",
      asymmetricKeyType: "ml-kem-768",
    }),
    x25519: raw.createPrivateKey({
      key: expanded.subarray(64),
      format: "raw-private",
      asymmetricKeyType: "x25519",
    }),
  };
}

/**
 * The X-Wing public key (1,216 bytes: ML-KEM-768's encapsulation key, then the X25519 public key)
 * of a 32-byte seed.
 * @throws when this Node.js lacks the raw key formats (older than 24.15).
 */
export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  const { mlkem, x25519 } = expandDecapsulationKey(seed);
  return new Uint8Array(Buffer.concat([rawPublicKey(mlkem), rawPublicKey(x25519)]));
}

/** The 6 bytes X-Wing's combiner ends with: `\./` then `/^\`. */
const XWING_LABEL = Buffer.from("5c2e2f2f5e5c", "hex");

/**
 * X-Wing's decapsulation of `enc` (1,120 bytes: ML-KEM-768's ciphertext, then the sender's X25519
 * share) with the key of `seed`: the 32-byte `SHA3-256(ss_M || ss_X || ct_X || pk_X || label)`.
 * `undefined` when the X25519 share is of low order (Node.js refuses the all-zero secret it gives),
 * which age counts as a damaged header. A ciphertext for another key gives another secret (ML-KEM's
 * implicit rejection), which the AEAD then refuses.
 * @throws when this Node.js lacks ML-KEM (older than 24.15).
 */
export function xwingDecapsulate(seed: Uint8Array, enc: Uint8Array): Buffer | undefined {
  if (enc.length !== 1120) throw new Error("An X-Wing ciphertext is 1,120 bytes.");
  const { mlkem, x25519 } = expandDecapsulationKey(seed);
  const share = enc.subarray(1088);
  let ssX: Buffer;
  try {
    ssX = diffieHellman({
      privateKey: x25519,
      publicKey: raw.createPublicKey({
        key: share,
        format: "raw-public",
        asymmetricKeyType: "x25519",
      }),
    });
  } catch {
    return undefined;
  }
  const ssM = raw.decapsulate(mlkem, enc.subarray(0, 1088));
  return createHash("sha3-256")
    .update(Buffer.concat([ssM, ssX, share, rawPublicKey(x25519), XWING_LABEL]))
    .digest();
}

/** ChaCha20-Poly1305's tag. */
const TAG_BYTES = 16;

/**
 * ChaCha20-Poly1305's opening of `sealed` (its 16-byte tag last) with no associated data, or
 * `undefined` when the tag is wrong.
 */
export function openChaCha20Poly1305(
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
): Buffer | undefined {
  if (sealed.length < TAG_BYTES) return undefined;
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    return undefined;
  }
}

/**
 * RFC 9180's `suite_id` for age's stanza: `"HPKE"`, the KEM MLKEM768-X25519 (`0x647a`,
 * draft-ietf-hpke-pq-03), the KDF HKDF-SHA256 (`0x0001`) and the AEAD ChaCha20Poly1305 (`0x0003`).
 */
const HPKE_SUITE_ID = Buffer.concat([
  Buffer.from("HPKE"),
  Buffer.from([0x64, 0x7a, 0x00, 0x01, 0x00, 0x03]),
]);
const HPKE_V1 = Buffer.from("HPKE-v1");

/** RFC 9180's `LabeledExtract` over HKDF-SHA256's Extract: HMAC keyed with the salt (RFC 5869). */
function labeledExtract(salt: Uint8Array, label: string, ikm: Uint8Array): Buffer {
  return createHmac("sha256", salt)
    .update(Buffer.concat([HPKE_V1, HPKE_SUITE_ID, Buffer.from(label), ikm]))
    .digest();
}

/**
 * RFC 9180's `LabeledExpand` over HKDF-SHA256's Expand (RFC 5869), for at most 32 bytes: the first
 * block, `HMAC(prk, labeled_info || 0x01)`, cut to `length`.
 */
function labeledExpand(prk: Buffer, label: string, info: Uint8Array, length: number): Buffer {
  const labeledInfo = Buffer.concat([
    Buffer.from([0, length]), // I2OSP(length, 2)
    HPKE_V1,
    HPKE_SUITE_ID,
    Buffer.from(label),
    info,
  ]);
  return createHmac("sha256", prk)
    .update(Buffer.concat([labeledInfo, Buffer.from([1])]))
    .digest()
    .subarray(0, length);
}

/**
 * HPKE's single-shot `OpenBase` (RFC 9180 sections 5.1, 5.2 and 6.1) after the KEM: the key
 * schedule of base mode (no PSK) turns `sharedSecret` and `info` into a ChaCha20-Poly1305 key and
 * base nonce, which open `sealed`, the first message (sequence 0), with empty associated data.
 * `undefined` when its tag doesn't check.
 */
export function hpkeOpenBase(
  sharedSecret: Uint8Array,
  info: string,
  sealed: Uint8Array,
): Buffer | undefined {
  const empty = Buffer.alloc(0);
  const context = Buffer.concat([
    Buffer.from([0x00]), // mode_base
    labeledExtract(empty, "psk_id_hash", empty),
    labeledExtract(empty, "info_hash", Buffer.from(info)),
  ]);
  const secret = labeledExtract(sharedSecret, "secret", empty);
  const key = labeledExpand(secret, "key", context, 32);
  // Sequence 0: the nonce is the base nonce itself.
  const nonce = labeledExpand(secret, "base_nonce", context, 12);
  return openChaCha20Poly1305(key, nonce, sealed);
}
