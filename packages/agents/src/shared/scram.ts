/**
 * Client-side PostgreSQL SCRAM-SHA-256 verifier generator (RFC 5802 / RFC 7677 / PostgreSQL
 * `pg_be_scram_build_secret`, Constitution IV): computes a pre-hashed verifier string
 * (`SCRAM-SHA-256$4096:<base64(salt)>$<base64(StoredKey)>:<base64(ServerKey)>`) locally so no
 * plaintext password ever appears in SQL statements or database logs (`log_statement = 'all'`).
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

const DEFAULT_ITERATIONS = 4096;
const SALT_BYTES = 16;
const KEY_BYTES = 32;

const PG_SCRAM_RE =
  /^SCRAM-SHA-256\$[1-9]\d*:[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/;

/**
 * Generates a PostgreSQL-compatible SCRAM-SHA-256 verifier string for `password`.
 * `salt` and `iterations` default to 16 cryptographically random bytes and 4096 iterations
 * (PostgreSQL's standard defaults), and may be supplied explicitly for deterministic tests.
 */
export function pgScramSha256Verifier(
  password: string,
  options?: { readonly salt?: Buffer; readonly iterations?: number },
): string {
  const iterations = options?.iterations ?? DEFAULT_ITERATIONS;
  const salt = options?.salt ?? randomBytes(SALT_BYTES);
  const normalized = password.normalize("NFKC");
  const saltedPassword = pbkdf2Sync(normalized, salt, iterations, KEY_BYTES, "sha256");
  const clientKey = createHmac("sha256", saltedPassword).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", saltedPassword).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** True when `value` matches PostgreSQL's pre-hashed `SCRAM-SHA-256` verifier format. */
export function isPgScramSha256Verifier(value: string): boolean {
  return PG_SCRAM_RE.test(value);
}
