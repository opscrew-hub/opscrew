import { generateKeyPairSync, randomBytes } from "node:crypto";

/** A WireGuard key pair, each key the base64 of 32 bytes as `wg genkey` and `wg pubkey` print them. */
export interface WireGuardKeyPair {
  privateKey: string;
  publicKey: string;
}

/** Makes a new WireGuard key pair (default {@link x25519KeyPair}; tests inject a deterministic one). */
export type KeyMaker = () => WireGuardKeyPair;

/** Makes a new 256-bit WireGuard preshared key (default {@link wireGuardPresharedKey}). */
export type PskMaker = () => string;

/** base64url (a JWK field) to the standard base64 WireGuard uses. */
function base64(base64url: string): string {
  return Buffer.from(base64url, "base64url").toString("base64");
}

/**
 * A new WireGuard key pair from Node's `x25519`: the JWK's `d` and `x` turned from base64url into
 * base64, which `wg pubkey` agrees with (research R5a).
 */
export const x25519KeyPair: KeyMaker = () => {
  const { privateKey } = generateKeyPairSync("x25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (jwk.d === undefined || jwk.x === undefined) {
    throw new Error("Node's x25519 key has no private or public part.");
  }
  return { privateKey: base64(jwk.d), publicKey: base64(jwk.x) };
};

/**
 * A new 256-bit random WireGuard preshared key (`crypto.randomBytes(32).toString("base64")`),
 * matching `wg genpsk` for post-quantum defense-in-depth (#196).
 */
export const wireGuardPresharedKey: PskMaker = () => randomBytes(32).toString("base64");

/** Canonical unordered pair identifier (`a:b` sorted) shared by both ends of a WireGuard link. */
export function presharedPairKey(a: string, b: string): string {
  return a.localeCompare(b) <= 0 ? `${a}:${b}` : `${b}:${a}`;
}

/**
 * Generates fresh 256-bit preshared keys for every pair involving at least one name in `newNames`
 * against all names in `allNames` (skipping self-pairs and pairs already present in `existing`).
 */
export function generatePairPresharedKeys(
  allNames: readonly string[],
  newNames: ReadonlySet<string>,
  existing: Readonly<Record<string, string>> = {},
  makePsk: PskMaker = wireGuardPresharedKey,
): Record<string, string> {
  const created: Record<string, string> = {};
  const sorted = [...new Set(allNames)].sort();
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i] as string;
      const b = sorted[j] as string;
      if (!newNames.has(a) && !newNames.has(b)) continue;
      const pair = presharedPairKey(a, b);
      if (existing[pair] === undefined && created[pair] === undefined) {
        created[pair] = makePsk();
      }
    }
  }
  return created;
}

/**
 * Extracts the peer-name -> PSK map for `server` from a store of canonical pair PSKs (`a:b`).
 * Only peers present in `peerNames` with a recorded PSK are returned.
 */
export function serverPeerPresharedKeys(
  server: string,
  peerNames: readonly string[],
  presharedKeys: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const peer of peerNames) {
    const psk = presharedKeys[presharedPairKey(server, peer)];
    if (psk !== undefined) out[peer] = psk;
  }
  return out;
}
