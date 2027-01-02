/**
 * age keys in age's Bech32 forms, of two kinds: legacy X25519 keys (the identity
 * `AGE-SECRET-KEY-1…`, upper case, and the recipient `age1…`, lower case) and post-quantum hybrid
 * ML-KEM-768 with X25519 ones (`AGE-SECRET-KEY-PQ-1…` and `age1pq1…`, 1,959 characters). sops
 * embeds age, so these are all OpsCrew needs to make a key. {@link ageDecryptStream} opens an age
 * file encrypted to such a key, such as a snapshot's off-server copy (024 plan.md 6.).
 */
import * as nodeCrypto from "node:crypto";
import {
  createCipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import { OpsCrewError } from "../errors";
import { hpkeOpenBase, openChaCha20Poly1305, xwingDecapsulate, xwingPublicKey } from "./xwing";

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
/**
 * The start of an age identity's line, the legacy X25519 one (`AGE-SECRET-KEY-1…`) or the
 * post-quantum hybrid one (`AGE-SECRET-KEY-PQ-1…`), for registering a key with the redactor.
 */
export const AGE_IDENTITY_LINE = /^AGE-SECRET-KEY-(?:PQ-)?1/;

const IDENTITY_HRP = "age-secret-key-";
const RECIPIENT_HRP = "age";
const PQ_IDENTITY_HRP = "age-secret-key-pq-";
const PQ_RECIPIENT_HRP = "age1pq";
/** The kind of an age key: post-quantum hybrid (ML-KEM-768 with X25519) or legacy X25519. */
export type AgeKeyKind = "post-quantum" | "legacy";
/** Every form an age key takes: its HRP, its role, its kind and its payload's length. */
const KEY_FORMS: readonly {
  hrp: string;
  role: "identity" | "recipient";
  kind: AgeKeyKind;
  bytes: number;
}[] = [
  { hrp: IDENTITY_HRP, role: "identity", kind: "legacy", bytes: 32 },
  { hrp: PQ_IDENTITY_HRP, role: "identity", kind: "post-quantum", bytes: 32 },
  { hrp: RECIPIENT_HRP, role: "recipient", kind: "legacy", bytes: 32 },
  // The ML-KEM-768 encapsulation key (1,184 bytes), then the X25519 public key.
  { hrp: PQ_RECIPIENT_HRP, role: "recipient", kind: "post-quantum", bytes: 1216 },
];
/** PKCS#8 DER of an X25519 private key, up to its 32 raw bytes (RFC 8410). */
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) checksum ^= GENERATOR[i] as number;
  }
  return checksum;
}

function expandHrp(hrp: string): number[] {
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  return [...codes.map((c) => c >>> 5), 0, ...codes.map((c) => c & 31)];
}

function convertBits(data: Iterable<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >>> bits) & ((1 << to) - 1));
    }
  }
  if (pad && bits > 0) out.push((acc << (to - bits)) & ((1 << to) - 1));
  if (!pad && (bits >= from || ((acc << (to - bits)) & ((1 << to) - 1)) !== 0)) {
    throw new Error("Bech32 data has non-zero padding.");
  }
  return out;
}

/** Bech32 (BIP 173) of `bytes` under `hrp`, lower case, without BIP 173's 90-character limit. */
export function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const data = convertBits(bytes, 8, 5, true);
  const mod = polymod([...expandHrp(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((v) => CHARSET[v]).join("")}`;
}

/**
 * The human-readable part (lower case) and bytes of a Bech32 string, or `undefined` when it is not
 * valid Bech32 (mixed case, a bad character or a bad checksum).
 */
export function bech32Decode(text: string): { hrp: string; bytes: Uint8Array } | undefined {
  const lower = text.toLowerCase();
  if (text !== lower && text !== text.toUpperCase()) return undefined;
  const at = lower.lastIndexOf("1");
  if (at < 1 || lower.length - at - 1 < 6) return undefined;
  const hrp = lower.slice(0, at);
  if ([...hrp].some((c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126)) return undefined;
  const data = [...lower.slice(at + 1)].map((c) => CHARSET.indexOf(c));
  if (data.includes(-1) || polymod([...expandHrp(hrp), ...data]) !== 1) return undefined;
  try {
    return { hrp, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
  } catch {
    return undefined;
  }
}

function recipientOfScalar(scalar: Uint8Array): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, scalar]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return bech32Encode(RECIPIENT_HRP, new Uint8Array(spki.subarray(spki.length - 32)));
}

let postQuantumAvailable: boolean | undefined;

/**
 * Whether this Node.js can make and open post-quantum age keys (Node.js 24.15 or later): it derives
 * a key from a zero seed and looks for `crypto.decapsulate`, once per process.
 */
export function agePostQuantumAvailable(): boolean {
  if (postQuantumAvailable === undefined) {
    try {
      xwingPublicKey(new Uint8Array(32));
      postQuantumAvailable = typeof Reflect.get(nodeCrypto, "decapsulate") === "function";
    } catch {
      postQuantumAvailable = false;
    }
  }
  return postQuantumAvailable;
}

/** Stops when this Node.js can't make or derive a post-quantum key. */
function requirePostQuantum(): void {
  if (!agePostQuantumAvailable()) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "A post-quantum age key needs Node.js 24.15 or later, and this Node.js is older.",
      { hint: "Update Node.js to 24.15 or later, then run the command again." },
    );
  }
}

/**
 * A new age key: the identity (the private key) and its recipient. `random` supplies the 32 secret
 * bytes (tests pass known ones). `postQuantum` asks for a hybrid key (`AGE-SECRET-KEY-PQ-1…`,
 * `age1pq1…`) or a legacy X25519 one (`AGE-SECRET-KEY-1…`, `age1…`); unset, a post-quantum key
 * whenever this Node.js can make one ({@link agePostQuantumAvailable}, 078 design 1).
 * @throws OpsCrewError `PHASE_PRECONDITION` for a post-quantum key on Node.js older than 24.15.
 */
export function generateAgeIdentity(
  random: (size: number) => Uint8Array = randomBytes,
  options: { postQuantum?: boolean } = {},
): { identity: string; recipient: string } {
  const postQuantum = options.postQuantum ?? agePostQuantumAvailable();
  if (postQuantum) requirePostQuantum();
  const scalar = random(32);
  if (scalar.length !== 32) throw new Error("An age identity needs exactly 32 random bytes.");
  if (!postQuantum) {
    return {
      identity: bech32Encode(IDENTITY_HRP, scalar).toUpperCase(),
      recipient: recipientOfScalar(scalar),
    };
  }
  return {
    identity: bech32Encode(PQ_IDENTITY_HRP, scalar).toUpperCase(),
    recipient: bech32Encode(PQ_RECIPIENT_HRP, xwingPublicKey(scalar)),
  };
}

/** The age key whose form `text` has (no surrounding whitespace), or `undefined`. */
function keyForm(text: string): { role: "identity" | "recipient"; kind: AgeKeyKind } | undefined {
  const decoded = bech32Decode(text);
  if (decoded === undefined) return undefined;
  const form = KEY_FORMS.find((f) => f.hrp === decoded.hrp && f.bytes === decoded.bytes.length);
  if (form === undefined) return undefined;
  const cased = form.role === "identity" ? text.toUpperCase() : text.toLowerCase();
  return text === cased ? form : undefined;
}

/**
 * The kind of an age identity or recipient, by its form alone (HRP, case, checksum, length), or
 * `undefined` when `text` is neither. It runs on every supported Node.js.
 */
export function ageKeyKind(text: string): AgeKeyKind | undefined {
  return keyForm(text)?.kind;
}

/** True for an age identity of either kind, by its form alone: upper case, valid checksum. */
export function isAgeIdentity(text: string): boolean {
  return keyForm(text)?.role === "identity";
}

/** True for an age recipient of either kind, by its form alone: lower case, valid checksum. */
export function isAgeRecipient(text: string): boolean {
  return keyForm(text)?.role === "recipient";
}

/** The refusal of a text that is not an age identity; it never repeats the text. */
function notAnIdentity(): OpsCrewError {
  return new OpsCrewError("INVALID_INPUT", "That is not an age identity.", {
    hint: "An age identity is one line that starts with AGE-SECRET-KEY-PQ-1 or AGE-SECRET-KEY-1.",
  });
}

/** The 32 secret bytes of an age identity of either kind; surrounding whitespace is ignored. */
function identityScalar(identity: string): Uint8Array {
  const text = identity.trim();
  const decoded = bech32Decode(text);
  if (decoded === undefined || !isAgeIdentity(text)) throw notAnIdentity();
  return decoded.bytes;
}

/**
 * The recipient (`age1…` or `age1pq1…`) of an age identity of either kind; surrounding whitespace
 * is ignored.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a post-quantum identity on Node.js older than 24.15.
 */
export function ageRecipientOf(identity: string): string {
  const scalar = identityScalar(identity);
  if (ageKeyKind(identity.trim()) === "legacy") return recipientOfScalar(scalar);
  requirePostQuantum();
  return bech32Encode(PQ_RECIPIENT_HRP, xwingPublicKey(scalar));
}

/**
 * Every identity of an age key text (one, or a key file with age-keygen's comment lines; blank
 * lines skipped, CRLF accepted), each trimmed and checked by form. A text with no identity line is
 * checked whole.
 * @throws OpsCrewError `INVALID_INPUT` when an identity line, or the whole text, is not an identity.
 */
export function ageIdentities(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => AGE_IDENTITY_LINE.test(line));
  const identities = lines.length > 0 ? lines : [text.trim()];
  if (!identities.every(isAgeIdentity)) throw notAnIdentity();
  return identities;
}

/**
 * A recipient short enough for a message: a post-quantum one (1,959 characters) as its first 17
 * characters, `…` and its last 8 (the end of its checksum, to compare with a key file's
 * `# public key:` line); anything else whole.
 */
export function shortAgeRecipient(recipient: string): string {
  return recipient.startsWith(`${PQ_RECIPIENT_HRP}1`)
    ? `${recipient.slice(0, 17)}…${recipient.slice(-8)}`
    : recipient;
}

/** The first line of every age file (age-encryption.org/v1). */
export const AGE_VERSION = "age-encryption.org/v1";
/** SubjectPublicKeyInfo DER of an X25519 public key, up to its 32 raw bytes (RFC 8410). */
export const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
/** The X25519 stanza's HKDF info. */
export const X25519_INFO = "age-encryption.org/v1/X25519";
/** The mlkem768x25519 stanza's HPKE info. */
export const MLKEM768X25519_INFO = "age-encryption.org/mlkem768x25519";
/** A plaintext chunk of the payload's STREAM, and its Poly1305 tag. */
export const CHUNK_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const SEALED_CHUNK_BYTES = CHUNK_BYTES + TAG_BYTES;
/** The payload's nonce, after the header. */
const NONCE_BYTES = 16;
/** The most bytes a header may take: a file encrypted to a few recipients needs far fewer. */
const MAX_HEADER_BYTES = 64 * 1024;
/** Unpadded standard base64, as age writes it: a stanza body's line, the MAC. */
const BASE64 = /^[A-Za-z0-9+/]*$/;

/** A file that is not an age file OpsCrew can read whole: refused, nothing more is written. */
function damaged(why: string): OpsCrewError {
  return new OpsCrewError("ARTIFACT_INVALID", `The encrypted file ${why}, so it was not used.`, {
    hint: "The copy may be damaged or changed: use another copy, or take a new one.",
  });
}

/** `text` as unpadded base64 of exactly `bytes` bytes (any length when undefined). */
function base64Of(text: string, bytes?: number): Buffer {
  if (!BASE64.test(text)) throw damaged("has a damaged header");
  const decoded = Buffer.from(text, "base64");
  if (decoded.toString("base64").replace(/=+$/, "") !== text) throw damaged("has a damaged header");
  if (bytes !== undefined && decoded.length !== bytes) throw damaged("has a damaged header");
  return decoded;
}

/** HKDF-SHA-256 of `ikm` to 32 bytes. */
export function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));
}

/** An age stanza of the header: its type, its arguments and its body. */
interface Stanza {
  args: string[];
  body: Buffer;
}

/** The parsed header: its stanzas, its MAC, the bytes the MAC covers. */
interface Header {
  stanzas: Stanza[];
  mac: Buffer;
  covered: Buffer;
}

/** The header `text` (up to and including the footer line's newline), parsed strictly. */
function parseHeader(text: string): Header {
  const lines = text.split("\n");
  // The text ends with the footer's newline.
  lines.pop();
  if (lines[0] !== AGE_VERSION) throw damaged("is no age file (age-encryption.org/v1)");
  const stanzas: Stanza[] = [];
  let at = 1;
  while (at < lines.length && (lines[at] as string).startsWith("-> ")) {
    const args = (lines[at] as string).slice(3).split(" ");
    if (args.some((arg) => arg === "")) throw damaged("has a damaged header");
    at++;
    const body: string[] = [];
    for (;;) {
      const line = lines[at];
      if (line === undefined || line.length > 64) throw damaged("has a damaged header");
      body.push(line);
      at++;
      if (line.length < 64) break;
    }
    stanzas.push({ args, body: base64Of(body.join("")) });
  }
  const footer = lines[at];
  if (at !== lines.length - 1 || footer === undefined || !footer.startsWith("--- ")) {
    throw damaged("has a damaged header");
  }
  const end = text.length - footer.length - 1 + 3;
  return { stanzas, mac: base64Of(footer.slice(4), 32), covered: Buffer.from(text.slice(0, end)) };
}

/**
 * The file key an `X25519` stanza (`share`, `body`) wraps for the legacy identity `scalar` (age's
 * X25519 recipient type), or `undefined` when the stanza is for another key. A share of low order
 * is a damaged header, as age's `x25519_low_order` vector has it.
 */
function unwrapX25519(scalar: Uint8Array, share: Buffer, body: Buffer): Buffer | undefined {
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, scalar]),
    format: "der",
    type: "pkcs8",
  });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  let shared: Buffer;
  try {
    const publicKey = createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, share]),
      format: "der",
      type: "spki",
    });
    shared = diffieHellman({ privateKey, publicKey });
  } catch {
    // Node.js refuses the all-zero secret a share of low order gives.
    throw damaged("has a damaged header");
  }
  if (shared.every((byte) => byte === 0)) throw damaged("has a damaged header");
  const wrap = hkdf(shared, Buffer.concat([share, spki.subarray(spki.length - 32)]), X25519_INFO);
  return openChaCha20Poly1305(wrap, Buffer.alloc(12), body);
}

/**
 * The file key an `mlkem768x25519` stanza (`enc`, `body`) wraps for the post-quantum identity
 * `seed` (age's hybrid recipient type: X-Wing, then HPKE's base mode), or `undefined` when the
 * stanza is for another key. An X25519 share of low order in `enc` is a damaged header, as age's
 * `hybrid_low_order` vector has it.
 */
function unwrapHybrid(seed: Uint8Array, enc: Buffer, body: Buffer): Buffer | undefined {
  const sharedSecret = xwingDecapsulate(seed, enc);
  if (sharedSecret === undefined) throw damaged("has a damaged header");
  return hpkeOpenBase(sharedSecret, MLKEM768X25519_INFO, body);
}

/** The stanza each kind of identity reads: its type, its argument's bytes, how it unwraps. */
const STANZAS: Record<
  AgeKeyKind,
  {
    type: string;
    argBytes: number;
    unwrap: (secret: Uint8Array, arg: Buffer, body: Buffer) => Buffer | undefined;
  }
> = {
  legacy: { type: "X25519", argBytes: 32, unwrap: unwrapX25519 },
  "post-quantum": { type: "mlkem768x25519", argBytes: 1120, unwrap: unwrapHybrid },
};

/** An identity of a key text: its kind and its 32 secret bytes. */
interface Identity {
  kind: AgeKeyKind;
  secret: Uint8Array;
}

/** The identities of a key text that this Node.js can use, and whether it left any out. */
interface KeyText {
  identities: readonly Identity[];
  postQuantumLeftOut: boolean;
}

/**
 * The identities of `keyText` ({@link ageIdentities}).
 * @throws OpsCrewError `INVALID_INPUT` for a text that is no identity, `PHASE_PRECONDITION` when all
 * are post-quantum and this Node.js can't open their stanzas.
 */
function readKeyText(keyText: string): KeyText {
  const identities: Identity[] = [];
  let postQuantumLeftOut = false;
  for (const identity of ageIdentities(keyText)) {
    // ageIdentities checked the identity's form, so it has a kind.
    const kind = ageKeyKind(identity) as AgeKeyKind;
    if (kind === "legacy" || agePostQuantumAvailable()) {
      identities.push({ kind, secret: identityScalar(identity) });
    } else {
      postQuantumLeftOut = true;
    }
  }
  if (identities.length === 0) requirePostQuantum();
  return { identities, postQuantumLeftOut };
}

/** How many bytes the header at the start of `bytes` takes; undefined until all of it is there. */
function headerLength(bytes: Buffer): number | undefined {
  const footer = bytes.indexOf("\n--- ");
  const end = footer === -1 ? -1 : bytes.indexOf("\n", footer + 1);
  if (end !== -1) return end + 1;
  if (bytes.length > MAX_HEADER_BYTES) throw damaged("has no age header");
  return undefined;
}

/** The file key in the header `text`, whose MAC it checks. */
function openHeader(keys: KeyText, text: string): Buffer {
  const header = parseHeader(text);
  const fileKey = unwrapFileKey(keys.identities, header.stanzas);
  if (fileKey === undefined) {
    // A post-quantum identity left out may be the key of the file's post-quantum stanzas.
    const pqType = STANZAS["post-quantum"].type;
    if (keys.postQuantumLeftOut && header.stanzas.some(({ args }) => args[0] === pqType)) {
      requirePostQuantum();
    }
    throw new OpsCrewError(
      "SECRETS_KEY_REJECTED",
      "The age key cannot open the encrypted file: it is not one of the keys the file was encrypted to.",
      { hint: "Use the recovery copy's age key the copy was made with, or the backup key." },
    );
  }
  if (!timingSafeEqual(headerMac(fileKey, header.covered), header.mac)) {
    throw damaged("has a header that was changed");
  }
  return fileKey;
}

/** The MAC of a header over `covered`, its text up to and including `---`. */
function headerMac(fileKey: Uint8Array, covered: string | Uint8Array): Buffer {
  return createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
    .update(covered)
    .digest();
}

/** `bytes` as unpadded standard base64, as age writes it. */
const base64Text = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64").replace(/=+$/, "");

/** {@link ageHeaderFor}'s header, and how many bytes at the start of the file it replaces. */
export interface AgeHeader {
  header: string;
  replaces: number;
}

/**
 * A header that opens an age file with the key of `recipient` alone, in place of the file's own:
 * `start`, the file's first bytes with its whole header, is opened with `keyText` and the file's key
 * sealed again in a new `X25519` stanza (c2sp.org/age). What follows the header stays as it is, so
 * the file itself needn't be here. Whoever has the new header and its key can read this file and no
 * other. `recipient` is a legacy key's; `random` gives the 32 bytes of the one-time share.
 * @throws OpsCrewError as {@link ageDecryptStream} for the key, a header that is damaged, changed,
 * cut short or sealed to another key; `INVALID_INPUT` for another kind of recipient.
 */
export function ageHeaderFor(
  start: Uint8Array,
  keyText: string,
  recipient: string,
  random: (size: number) => Uint8Array = randomBytes,
): AgeHeader {
  const theirs = bech32Decode(recipient)?.bytes;
  if (!isAgeRecipient(recipient) || ageKeyKind(recipient) !== "legacy" || theirs === undefined) {
    throw new OpsCrewError("INVALID_INPUT", "That is not an X25519 age recipient.", {
      hint: "It is one line that starts with age1 and has 62 characters.",
    });
  }
  const bytes = Buffer.from(start);
  const replaces = headerLength(bytes);
  if (replaces === undefined) throw damaged("is cut short");
  const fileKey = openHeader(
    readKeyText(keyText),
    bytes.subarray(0, replaces).toString("latin1"),
  );

  const scalar = random(32);
  const share = bech32Decode(recipientOfScalar(scalar))?.bytes as Uint8Array;
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, scalar]),
      format: "der",
      type: "pkcs8",
    }),
    publicKey: createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, theirs]),
      format: "der",
      type: "spki",
    }),
  });
  const wrap = hkdf(shared, Buffer.concat([share, theirs]), X25519_INFO);
  // The key is used once, so age's nonce is all zeros.
  const cipher = createCipheriv("chacha20-poly1305", wrap, Buffer.alloc(12), {
    authTagLength: TAG_BYTES,
  });
  const body = Buffer.concat([cipher.update(fileKey), cipher.final(), cipher.getAuthTag()]);
  const covered = `${AGE_VERSION}\n-> X25519 ${base64Text(share)}\n${base64Text(body)}\n---`;
  return { header: `${covered} ${base64Text(headerMac(fileKey, covered))}\n`, replaces };
}

/**
 * The file key of the first stanza an identity opens, trying each identity in turn on the stanzas
 * of its kind (c2sp.org/age): `X25519` for a legacy identity, `mlkem768x25519` for a post-quantum
 * one. It skips stanzas of other types, refuses one of its type without exactly one argument in
 * canonical base64 of the type's length or with a body other than 32 bytes, and gives `undefined`
 * when no stanza is for any identity.
 */
function unwrapFileKey(
  identities: readonly Identity[],
  stanzas: readonly Stanza[],
): Buffer | undefined {
  for (const { kind, secret } of identities) {
    const { type, argBytes, unwrap } = STANZAS[kind];
    for (const { args, body } of stanzas) {
      if (args[0] !== type) continue;
      if (args.length !== 2 || body.length !== 32) throw damaged("has a damaged header");
      const fileKey = unwrap(secret, base64Of(args[1] as string, argBytes), body);
      if (fileKey !== undefined) return fileKey;
    }
  }
  return undefined;
}

/**
 * A stream that decrypts an age file (age-encryption.org/v1, research R3) with the identities of
 * `keyText`: one identity of either kind (`AGE-SECRET-KEY-1…` or `AGE-SECRET-KEY-PQ-1…`), or the
 * text of an age key file with one or more, whose comment lines are skipped, such as the recovery
 * copy's key the user keeps on this computer. Each identity is tried in turn. It holds at most two
 * of the payload's 64 KiB chunks at a time, so a file of any size streams through, and writes a
 * chunk only once its tag checks. It fails closed, writing nothing more: `SECRETS_KEY_REJECTED`
 * when the file is not encrypted to any identity, `ARTIFACT_INVALID` for a damaged header, a header
 * MAC or a chunk tag that doesn't check, and a truncated file. On a Node.js without post-quantum
 * support, post-quantum identities are left out and legacy ones still work; a file none of those
 * opens but that has post-quantum stanzas stops with `PHASE_PRECONDITION` (Node.js 24.15), since a
 * left-out identity may be its key.
 * @throws OpsCrewError at once: `INVALID_INPUT` when an identity line of `keyText`, or the whole
 * text, is no age identity; `PHASE_PRECONDITION` when its identities are all post-quantum and this
 * Node.js is older than 24.15.
 */
export function ageDecryptStream(keyText: string): Transform {
  const keys = readKeyText(keyText);
  let pending: Buffer = Buffer.alloc(0);
  let payloadKey: Buffer | undefined;
  let counter = 0;

  /** Reads the header off `pending` once it is all there; false until then. */
  function readHeader(): boolean {
    const end = headerLength(pending);
    if (end === undefined || pending.length < end + NONCE_BYTES) return false;
    const fileKey = openHeader(keys, pending.subarray(0, end).toString("latin1"));
    payloadKey = hkdf(fileKey, pending.subarray(end, end + NONCE_BYTES), "payload");
    pending = pending.subarray(end + NONCE_BYTES);
    return true;
  }

  /** The next chunk of the payload, opened; `last` for the final one. */
  function chunk(sealed: Buffer, last: boolean): Buffer {
    const nonce = Buffer.alloc(12);
    nonce.writeUIntBE(counter, 5, 6);
    nonce[11] = last ? 1 : 0;
    const plain = openChaCha20Poly1305(payloadKey as Buffer, nonce, sealed);
    if (plain === undefined) {
      throw damaged(last ? "is cut short or was changed" : "was changed");
    }
    if (last && plain.length === 0 && counter > 0) throw damaged("is damaged at its end");
    counter++;
    return plain;
  }

  return new Transform({
    transform(data: Buffer, _encoding: BufferEncoding, done: TransformCallback) {
      try {
        pending = pending.length === 0 ? data : Buffer.concat([pending, data]);
        if (payloadKey === undefined && !readHeader()) return done();
        // A full chunk is the last only when nothing follows it: keep the last one back.
        while (pending.length > SEALED_CHUNK_BYTES) {
          this.push(chunk(pending.subarray(0, SEALED_CHUNK_BYTES), false));
          pending = pending.subarray(SEALED_CHUNK_BYTES);
        }
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    flush(done: TransformCallback) {
      try {
        if (payloadKey === undefined && !readHeader()) throw damaged("is cut short");
        done(null, chunk(pending, true));
      } catch (error) {
        done(error as Error);
      }
    },
  });
}
