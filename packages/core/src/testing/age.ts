/**
 * age encryption for tests: what the servers' pinned age writes for a snapshot's off-server copy
 * (age-encryption.org/v1), so `ageDecryptStream` is tested against age's format with keys a test
 * generates, of both kinds. Production never encrypts on this computer. Only its HKDF differs from
 * `crypto/xwing.ts` (Node.js's `hkdfSync` here, HMAC there); the rest follows the same reading of
 * the specs, so a round trip doesn't check that reading. age's published test vectors (run in the
 * lead's review) and the live check with age 1.4 (T7811) do.
 */
import * as nodeCrypto from "node:crypto";
import {
  createCipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from "node:crypto";
import {
  AGE_VERSION,
  ageKeyKind,
  bech32Decode,
  CHUNK_BYTES,
  hkdf,
  isAgeRecipient,
  MLKEM768X25519_INFO,
  X25519_INFO,
  X25519_SPKI_PREFIX,
} from "../crypto/age";
import { OpsCrewError } from "../errors";

/**
 * Node.js 24's raw public keys and ML-KEM encapsulation, which @types/node 22 doesn't declare, read
 * through the namespace so this module still loads on Node.js 22.
 */
const raw = nodeCrypto as unknown as {
  createPublicKey(input: {
    key: Uint8Array;
    format: "raw-public";
    asymmetricKeyType: "ml-kem-768";
  }): KeyObject;
  encapsulate(key: KeyObject): { sharedKey: Buffer; ciphertext: Buffer };
};

/** `bytes` as unpadded standard base64, as age writes it. */
function base64Text(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64").replace(/=+$/, "");
}

/** ChaCha20-Poly1305's sealing of `plain`, its tag last. */
function seal(key: Uint8Array, nonce: Uint8Array, plain: Buffer): Buffer {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

/** The X25519 public key `raw32` (32 bytes) as a key object. */
function x25519PublicKey(raw32: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw32]),
    format: "der",
    type: "spki",
  });
}

/**
 * X-Wing's encapsulation (draft-connolly-cfrg-xwing-kem `Encapsulate`) to `publicKey` (1,216
 * bytes, an `age1pq1…` recipient's payload): `crypto.encapsulate` to ML-KEM-768's key (the first
 * 1,184 bytes), an ephemeral X25519 share to the last 32, and the shared secret
 * `SHA3-256(ss_M || ss_X || ct_X || pk_X || "\./" "/^\")`. `enc` is `ct_M || ct_X`, 1,120 bytes.
 * Needs Node.js 24.15 or later.
 */
export function xwingEncapsulate(publicKey: Uint8Array): { sharedSecret: Buffer; enc: Buffer } {
  const pkM = publicKey.subarray(0, 1184);
  const pkX = publicKey.subarray(1184);
  const { sharedKey: ssM, ciphertext: ctM } = raw.encapsulate(
    raw.createPublicKey({ key: pkM, format: "raw-public", asymmetricKeyType: "ml-kem-768" }),
  );
  const ephemeral = generateKeyPairSync("x25519");
  const ctX = ephemeral.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const ssX = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519PublicKey(pkX) });
  // XWingLabel, the 6 ASCII bytes `\./` then `/^\`.
  const label = Buffer.from("\\.//^\\");
  const sharedSecret = createHash("sha3-256")
    .update(Buffer.concat([ssM, ssX, ctX, pkX, label]))
    .digest();
  return { sharedSecret, enc: Buffer.concat([ctM, ctX]) };
}

/**
 * HPKE's single-shot `SealBase` (RFC 9180 sections 5.1, 5.2 and 6.1) after the KEM, for age's
 * suite (KEM `0x647a`, HKDF-SHA256, ChaCha20Poly1305): `plain` sealed as the first message with
 * empty associated data, under the key and base nonce base mode's key schedule derives from
 * `sharedSecret` and `info`.
 */
export function hpkeSealBase(sharedSecret: Uint8Array, info: string, plain: Buffer): Buffer {
  const suiteId = Buffer.from([0x48, 0x50, 0x4b, 0x45, 0x64, 0x7a, 0x00, 0x01, 0x00, 0x03]);
  const labeled = (label: string, data: Uint8Array) =>
    Buffer.concat([Buffer.from("HPKE-v1"), suiteId, Buffer.from(label), data]);
  const empty = Buffer.alloc(0);
  const extract = (label: string, ikm: Uint8Array) =>
    createHmac("sha256", empty).update(labeled(label, ikm)).digest();
  const context = Buffer.concat([
    Buffer.from([0]),
    extract("psk_id_hash", empty),
    extract("info_hash", Buffer.from(info)),
  ]);
  // hkdfSync is HKDF's Extract then Expand: LabeledExtract(sharedSecret, "secret", psk = ""),
  // then LabeledExpand of that secret.
  const expand = (label: string, length: number) => {
    const lengthBytes = Buffer.alloc(2);
    lengthBytes.writeUInt16BE(length);
    const labeledInfo = Buffer.concat([lengthBytes, labeled(label, context)]);
    return Buffer.from(
      hkdfSync("sha256", labeled("secret", empty), sharedSecret, labeledInfo, length),
    );
  };
  return seal(expand("key", 32), expand("base_nonce", 12), plain);
}

/** The stanza wrapping `fileKey` for an X25519 recipient's 32-byte public key. */
function x25519Stanza(theirs: Buffer, fileKey: Buffer): string {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const share = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const shared = diffieHellman({ privateKey, publicKey: x25519PublicKey(theirs) });
  const wrap = hkdf(shared, Buffer.concat([share, theirs]), X25519_INFO);
  return `-> X25519 ${base64Text(share)}\n${base64Text(seal(wrap, Buffer.alloc(12), fileKey))}\n`;
}

/** The stanza wrapping `fileKey` for a post-quantum recipient's 1,216-byte public key. */
function hybridStanza(theirs: Buffer, fileKey: Buffer): string {
  const { sharedSecret, enc } = xwingEncapsulate(theirs);
  const body = hpkeSealBase(sharedSecret, MLKEM768X25519_INFO, fileKey);
  return `-> mlkem768x25519 ${base64Text(enc)}\n${base64Text(body)}\n`;
}

/**
 * `plain` encrypted to `recipients` in age's format: a random file key wrapped for each recipient
 * (an `X25519` stanza for a legacy `age1…` one, an `mlkem768x25519` stanza for a post-quantum
 * `age1pq1…` one, in any mix), the header's MAC, a random nonce, and the payload in 64 KiB STREAM
 * chunks, the last one flagged. Whole in memory. A post-quantum recipient needs Node.js 24.15.
 * @throws OpsCrewError `INVALID_INPUT` for a recipient that is no age recipient.
 */
export function ageEncrypt(plain: Buffer, recipients: readonly string[]): Buffer {
  const fileKey = randomBytes(16);
  const stanzas = recipients.map((recipient) => {
    const decoded = bech32Decode(recipient);
    if (!isAgeRecipient(recipient) || decoded === undefined) {
      throw new OpsCrewError("INVALID_INPUT", "That is not an age recipient.", {
        hint: "An age recipient is one line that starts with age1.",
      });
    }
    const theirs = Buffer.from(decoded.bytes);
    return ageKeyKind(recipient) === "post-quantum"
      ? hybridStanza(theirs, fileKey)
      : x25519Stanza(theirs, fileKey);
  });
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
