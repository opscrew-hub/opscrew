/**
 * X-Wing (ML-KEM-768 with X25519), the KEM of age's post-quantum hybrid `mlkem768x25519` keys
 * (c2sp.org/age, draft-connolly-cfrg-xwing-kem), over Node.js's own crypto. It needs Node.js 24.15
 * or later for the `'raw-seed'` and `'raw-private'` key formats.
 */
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

/** Node.js 24.15's raw private key input, which @types/node 22 doesn't declare. */
interface RawPrivateKeyInput {
  key: Uint8Array;
  format: "raw-seed" | "raw-private";
  asymmetricKeyType: "ml-kem-768" | "x25519";
}
const createRawPrivateKey = createPrivateKey as unknown as (input: RawPrivateKeyInput) => KeyObject;

/** The raw public key of `privateKey` (Node.js 24.15's `'raw-public'` export). */
function rawPublicKey(privateKey: KeyObject): Buffer {
  const publicKey = createPublicKey(privateKey) as unknown as {
    export(options: { format: "raw-public" }): Buffer;
  };
  return publicKey.export({ format: "raw-public" });
}

/**
 * The X-Wing public key (1,216 bytes: ML-KEM-768's encapsulation key, then the X25519 public key)
 * of a 32-byte seed: SHAKE256 expands it to 96 bytes, ML-KEM-768 takes the first 64 (`d || z`) and
 * X25519 the last 32 (X-Wing's `expandDecapsulationKey`).
 * @throws when this Node.js lacks the raw key formats (older than 24.15).
 */
export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  const expanded = createHash("shake256", { outputLength: 96 }).update(seed).digest();
  const mlkem = createRawPrivateKey({
    key: expanded.subarray(0, 64),
    format: "raw-seed",
    asymmetricKeyType: "ml-kem-768",
  });
  const x25519 = createRawPrivateKey({
    key: expanded.subarray(64),
    format: "raw-private",
    asymmetricKeyType: "x25519",
  });
  return new Uint8Array(Buffer.concat([rawPublicKey(mlkem), rawPublicKey(x25519)]));
}
