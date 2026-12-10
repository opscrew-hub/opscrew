import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { hpkeSealBase, xwingEncapsulate } from "../testing/age";
import { agePostQuantumAvailable, MLKEM768X25519_INFO } from "./age";
import { hpkeOpenBase, xwingDecapsulate, xwingPublicKey } from "./xwing";

/** Node.js 24.15's raw key formats and ML-KEM calls, which @types/node 22 doesn't declare. */
interface RawCrypto {
  createPrivateKey(input: { key: Uint8Array; format: string; asymmetricKeyType: string }): unknown;
  createPublicKey(input: { key: Uint8Array; format: string; asymmetricKeyType: string }): unknown;
  encapsulate(key: unknown): { sharedKey: Buffer; ciphertext: Buffer };
  decapsulate(key: unknown, ciphertext: Buffer): Buffer;
}
const raw = crypto as unknown as RawCrypto;
/** PKCS#8 DER of an X25519 private key, up to its 32 raw bytes (RFC 8410). */
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
/** X25519 points of low order (RFC 7748's u = 0, u = 1 and u = p - 1), little-endian. */
const LOW_ORDER = [
  Buffer.alloc(32),
  Buffer.from([1, ...new Array(31).fill(0)]),
  Buffer.from("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex"),
];

const hybrid = it.skipIf(!agePostQuantumAvailable());
const needs = "(needs Node.js 24.15 or later)";

describe("xwingPublicKey", () => {
  hybrid(`expands the seed with SHAKE256 into ML-KEM-768 then X25519 ${needs}`, () => {
    const seed = crypto.randomBytes(32);
    const key = xwingPublicKey(seed);
    expect(key.length).toBe(1216);
    expect(Buffer.from(xwingPublicKey(seed)).equals(Buffer.from(key))).toBe(true);
    const expanded = crypto.createHash("shake256", { outputLength: 96 }).update(seed).digest();

    // The X25519 half, through the PKCS#8 route that works on any Node.js.
    const x25519 = crypto
      .createPublicKey(
        crypto.createPrivateKey({
          key: Buffer.concat([X25519_PKCS8_PREFIX, expanded.subarray(64)]),
          format: "der",
          type: "pkcs8",
        }),
      )
      .export({ format: "der", type: "spki" })
      .subarray(-32);
    expect(Buffer.from(key.subarray(1184)).equals(x25519)).toBe(true);

    // The ML-KEM half: what is encapsulated to it, the seed's first 64 bytes decapsulate.
    const { sharedKey, ciphertext } = raw.encapsulate(
      raw.createPublicKey({
        key: key.subarray(0, 1184),
        format: "raw-public",
        asymmetricKeyType: "ml-kem-768",
      }),
    );
    const privateKey = raw.createPrivateKey({
      key: expanded.subarray(0, 64),
      format: "raw-seed",
      asymmetricKeyType: "ml-kem-768",
    });
    expect(raw.decapsulate(privateKey, ciphertext).equals(sharedKey)).toBe(true);
  });
});

describe("xwingDecapsulate", () => {
  hybrid(`agrees with an encapsulation from crypto.encapsulate and X25519 ${needs}`, () => {
    const seed = crypto.randomBytes(32);
    // The test encryptor's encapsulation: ML-KEM-768 to the key's first 1,184 bytes, an ephemeral
    // X25519 share to its last 32, and SHA3-256(ss_M || ss_X || ct_X || pk_X || label).
    const { sharedSecret, enc } = xwingEncapsulate(xwingPublicKey(seed));
    expect(enc.length).toBe(1120);
    expect(sharedSecret.length).toBe(32);
    expect(xwingDecapsulate(seed, enc)?.equals(sharedSecret)).toBe(true);

    // Another key gets another secret (ML-KEM's implicit rejection), not an error.
    const other = xwingDecapsulate(crypto.randomBytes(32), enc);
    expect(other?.length).toBe(32);
    expect(other?.equals(sharedSecret)).toBe(false);
    // So does a changed ML-KEM ciphertext or X25519 share.
    for (const at of [0, 1087, 1088, 1119]) {
      const changed = Buffer.from(enc);
      changed[at] = (changed[at] as number) ^ 1;
      expect(xwingDecapsulate(seed, changed)?.equals(sharedSecret), String(at)).toBe(false);
    }
  });

  hybrid(`counts an X25519 share of low order as no stanza for this key ${needs}`, () => {
    const seed = crypto.randomBytes(32);
    const { enc } = xwingEncapsulate(xwingPublicKey(seed));
    for (const share of LOW_ORDER) {
      expect(xwingDecapsulate(seed, Buffer.concat([enc.subarray(0, 1088), share]))).toBeUndefined();
    }
  });
});

describe("hpkeOpenBase", () => {
  it("opens what HPKE's base mode seals for the same shared secret and info", () => {
    const sharedSecret = crypto.randomBytes(32);
    const fileKey = crypto.randomBytes(16);
    const sealed = hpkeSealBase(sharedSecret, MLKEM768X25519_INFO, fileKey);
    expect(sealed.length).toBe(32);
    expect(hpkeOpenBase(sharedSecret, MLKEM768X25519_INFO, sealed)?.equals(fileKey)).toBe(true);
  });

  it("opens nothing for a changed byte, another shared secret or another info", () => {
    const sharedSecret = crypto.randomBytes(32);
    const sealed = hpkeSealBase(sharedSecret, MLKEM768X25519_INFO, crypto.randomBytes(16));
    for (const at of [0, 15, 16, 31]) {
      const changed = Buffer.from(sealed);
      changed[at] = (changed[at] as number) ^ 1;
      expect(hpkeOpenBase(sharedSecret, MLKEM768X25519_INFO, changed), String(at)).toBeUndefined();
    }
    expect(hpkeOpenBase(crypto.randomBytes(32), MLKEM768X25519_INFO, sealed)).toBeUndefined();
    expect(hpkeOpenBase(sharedSecret, "age-encryption.org/v1/X25519", sealed)).toBeUndefined();
    expect(hpkeOpenBase(sharedSecret, MLKEM768X25519_INFO, sealed.subarray(0, 15))).toBeUndefined();
  });
});
