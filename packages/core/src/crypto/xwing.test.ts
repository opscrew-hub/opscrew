import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { agePostQuantumAvailable } from "./age";
import { xwingPublicKey } from "./xwing";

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
