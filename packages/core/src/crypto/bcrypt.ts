/**
 * Local bcrypt password hashing for opt-in HTTP Basic Auth (feature 055), backed by `bcryptjs`.
 *
 * Security invariants:
 * - Passwords are hashed locally with `bcryptjs` (`genSaltSync` / `hashSync`, cost 10..12) so
 *   Caddy, nginx, and OpenLiteSpeed all accept the resulting `$2b$` hash.
 * - Rejects passwords containing a NUL byte (nginx/OpenLiteSpeed `crypt` truncate at NUL while
 *   Caddy does not), passwords shorter than 12 characters, and passwords over bcrypt's 72-byte
 *   UTF-8 limit.
 * - Never logs or includes the plaintext password in error messages.
 */
import bcrypt from "bcryptjs";
import { OpsCrewError } from "../errors";

export const BCRYPT_DEFAULT_COST = 10;
export const BCRYPT_MIN_COST = 10;
/** OpenLiteSpeed refuses logins whose bcrypt cost is above 12, and its config can't raise that. */
export const BCRYPT_MAX_COST = 12;
export const BCRYPT_MIN_PASSWORD_LENGTH = 12;
export const BCRYPT_MAX_PASSWORD_BYTES = 72;

const BCRYPT_HASH_RE = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
const HTPASSWD_USERNAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * True when `value` is a syntactically valid bcrypt hash (`$2a$`, `$2b$`, or `$2y$`) with cost
 * at least {@link BCRYPT_MIN_COST} (default 10).
 */
export function isBcryptHash(value: string, minCost = BCRYPT_MIN_COST): boolean {
  const match = BCRYPT_HASH_RE.exec(value);
  if (!match?.[1]) return false;
  const cost = Number(match[1]);
  return Number.isInteger(cost) && cost >= minCost && cost <= 31;
}

/**
 * Hashes `password` locally using `bcryptjs` (`$2b$`, default cost 10).
 * Rejects NUL bytes, passwords shorter than 12 characters, and passwords over 72 UTF-8 bytes.
 */
export function hashBasicAuthPassword(password: string, options: { cost?: number } = {}): string {
  const cost = options.cost ?? BCRYPT_DEFAULT_COST;
  if (!Number.isInteger(cost) || cost < BCRYPT_MIN_COST || cost > BCRYPT_MAX_COST) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Bcrypt cost must be an integer from ${BCRYPT_MIN_COST} to ${BCRYPT_MAX_COST} (got ${cost}).`,
    );
  }
  if (password.includes("\0")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "HTTP Basic Auth password must not contain a NUL byte.",
      { hint: "Choose a password without control characters." },
    );
  }
  if (password.length < BCRYPT_MIN_PASSWORD_LENGTH) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `HTTP Basic Auth password must be at least ${BCRYPT_MIN_PASSWORD_LENGTH} characters long.`,
      { hint: `Use a passphrase of at least ${BCRYPT_MIN_PASSWORD_LENGTH} characters.` },
    );
  }
  const bytes = Buffer.byteLength(password, "utf8");
  if (bytes > BCRYPT_MAX_PASSWORD_BYTES) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `HTTP Basic Auth password exceeds bcrypt's ${BCRYPT_MAX_PASSWORD_BYTES}-byte UTF-8 limit (${bytes} bytes).`,
      { hint: "Use a password of at most 72 UTF-8 bytes." },
    );
  }
  const salt = bcrypt.genSaltSync(cost);
  return bcrypt.hashSync(password, salt);
}

/**
 * Formats one htpasswd entry (`<username>:<bcrypt-hash>\n`) for `OPSCREW_BASIC_AUTH`, nginx,
 * and OpenLiteSpeed after validating both username and bcrypt hash.
 */
export function formatHtpasswdLine(username: string, passwordHash: string): string {
  if (!HTPASSWD_USERNAME_RE.test(username)) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid HTTP Basic Auth username "${username}".`, {
      hint: 'Use only letters, digits, ".", "_" and "-" (no colon or whitespace).',
    });
  }
  if (!isBcryptHash(passwordHash)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "HTTP Basic Auth requires a bcrypt password hash ($2a$, $2b$, or $2y$, cost >= 10).",
    );
  }
  return `${username}:${passwordHash}\n`;
}
