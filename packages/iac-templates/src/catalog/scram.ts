import { createHash, createHmac, pbkdf2Sync } from "node:crypto";

/** What PostgreSQL's own `password_encryption` uses. */
const ITERATIONS = 4096;

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text);

/**
 * What PostgreSQL keeps of `password` (RFC 5803's SCRAM-SHA-256). It takes that in the password's
 * place, and nobody can log in with it. The salt comes from the password, which OpsCrew made at
 * random, so a plan made again for the same one has the same hash.
 */
export function scramVerifier(
  password: string,
  salt: Buffer = hmac(password, "opscrew scram salt").digest().subarray(0, 16),
): string {
  const salted = pbkdf2Sync(password, salt, ITERATIONS, 32, "sha256");
  const stored = createHash("sha256").update(hmac(salted, "Client Key").digest());
  return `SCRAM-SHA-256$${ITERATIONS}:${salt.toString("base64")}$${stored.digest("base64")}:${hmac(salted, "Server Key").digest("base64")}`;
}
