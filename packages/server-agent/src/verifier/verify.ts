/**
 * Checks a signed storage link (spec FR-7617-FR-7621). Pure: the caller gives the method, the raw
 * request URI, the time and the keys. Every refusal before the MAC depends only on the link's form
 * and the key ids, never on a secret (SC-7602).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** One signing key from the keys file (FR-7622). */
export interface LinkKey {
  /** The 32 bytes the key's 64 hex characters encode. */
  secret: Buffer;
  /** Unix seconds after which the key is refused. */
  until?: number;
}

/** The keys by key id. */
export type LinkKeys = ReadonlyMap<string, LinkKey>;

/** Why a link was refused, in the order the checks run. */
export type RefusalReason =
  | "method"
  | "length"
  | "path"
  | "query"
  | "exp"
  | "expired"
  | "too-far"
  | "kid"
  | "unknown-key"
  | "key-expired"
  | "sig"
  | "mac";

export type LinkVerdict = { ok: true } | { ok: false; reason: RefusalReason };

/** The first line of every signed string; a new scheme gets a new one. */
export const SCHEME = "OPSCREW-STORAGE-1";
/** The longest path, in characters. */
const MAX_PATH = 2048;
/** Seconds a link stays valid past its `exp`. */
const SKEW = 30;
/** The longest lifetime the verifier honours, in seconds. */
const MAX_LIFETIME = 900;

const SEGMENT = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+$/;
/** Encoded `/`, `\`, `.`, NUL, the other control bytes and DEL. */
const FORBIDDEN_ESCAPE = /%(?:2F|5C|2E|[01][0-9A-F]|7F)/;
const EXP = /^[0-9]{1,12}$/;
const KID = /^[a-z0-9]{1,8}$/;
const SIG = /^[0-9a-f]{64}$/;

/** The UTF-8 string a link's `sig` signs (FR-7618): HEAD is signed as GET. */
export function signedString(path: string, exp: string): string {
  return [SCHEME, "GET", path, exp].join("\n");
}

/** HMAC-SHA256 of the signed string for `path` and `exp`, as 32 raw bytes. */
export function linkMac(secret: Buffer, path: string, exp: string): Buffer {
  return createHmac("sha256", secret).update(signedString(path, exp), "utf8").digest();
}

/** FR-7619: `/` then segments of unreserved characters or upper-case escapes. */
function pathFormOk(path: string): boolean {
  if (!path.startsWith("/")) return false;
  for (const segment of path.slice(1).split("/")) {
    if (!SEGMENT.test(segment) || segment === "." || segment === "..") return false;
  }
  return !FORBIDDEN_ESCAPE.test(path);
}

/** FR-7617: exactly `exp`, `kid` and `sig`, each once, in any order. */
function parseQuery(query: string): { exp: string; kid: string; sig: string } | undefined {
  const found = new Map<string, string>();
  for (const part of query.split("&")) {
    const at = part.indexOf("=");
    if (at < 0) return undefined;
    const name = part.slice(0, at);
    if ((name !== "exp" && name !== "kid" && name !== "sig") || found.has(name)) return undefined;
    found.set(name, part.slice(at + 1));
  }
  const exp = found.get("exp");
  const kid = found.get("kid");
  const sig = found.get("sig");
  if (exp === undefined || kid === undefined || sig === undefined) return undefined;
  return { exp, kid, sig };
}

/**
 * Checks a link: the method, the path's length and form, the query's shape, `exp` and the time,
 * the key id, `sig`'s form, then the MAC in constant time on its 32 raw bytes.
 * `uri` is the request's raw path and query as Caddy forwards it; `now` is Unix seconds.
 */
export function verifyLink(input: {
  method: string;
  uri: string;
  now: number;
  keys: LinkKeys;
}): LinkVerdict {
  const refuse = (reason: RefusalReason): LinkVerdict => ({ ok: false, reason });
  if (input.method !== "GET" && input.method !== "HEAD") return refuse("method");
  const mark = input.uri.indexOf("?");
  const path = mark < 0 ? input.uri : input.uri.slice(0, mark);
  if (path.length > MAX_PATH) return refuse("length");
  if (!pathFormOk(path)) return refuse("path");
  const query = mark < 0 ? undefined : parseQuery(input.uri.slice(mark + 1));
  if (query === undefined) return refuse("query");
  if (!EXP.test(query.exp)) return refuse("exp");
  const exp = Number(query.exp);
  if (input.now > exp + SKEW) return refuse("expired");
  if (exp > input.now + MAX_LIFETIME) return refuse("too-far");
  if (!KID.test(query.kid)) return refuse("kid");
  const key = input.keys.get(query.kid);
  if (key === undefined) return refuse("unknown-key");
  if (key.until !== undefined && input.now > key.until) return refuse("key-expired");
  if (!SIG.test(query.sig)) return refuse("sig");
  const given = Buffer.from(query.sig, "hex");
  const expected = linkMac(key.secret, path, query.exp);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return refuse("mac");
  return { ok: true };
}
