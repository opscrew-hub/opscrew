/**
 * Which tool encrypted a file, from its content (feature 116): what is readable in it, and which of
 * its values are plain text. Never decrypts anything.
 */
import { runInNewContext } from "node:vm";
import { z } from "zod";
import { isAgeRecipient } from "../crypto/age";
import { type Leaf, type ParsedFile, parseJson, parseLines, parseYaml } from "./formats";

export type EncryptionTool = "SOPS" | "dotenvx" | "git-crypt" | "git-secret" | "age";

/** A value of an encrypted file that anyone can read. */
export interface PlainValue {
  /** Its name, with the names it is inside of; empty for a line without one. */
  name: string;
  value: string;
  /** Its line, from 1. */
  line: number;
  /**
   * The file leaves it plain on purpose: by SOPS's settings (`unencrypted_suffix`,
   * `unencrypted_regex`, `encrypted_suffix`, `encrypted_regex`), by dotenvx's `_PLAIN`, or as a
   * comment. It can still be a secret put in the wrong place.
   */
  onPurpose: boolean;
}

/** An encrypted file, as far as it can be read without its key. */
export interface EncryptedFile {
  tool: EncryptionTool;
  /** How the names in it are written; absent when the whole content is encrypted. */
  format?: "dotenv" | "ini" | "json" | "yaml";
  /** The names in it, without the tool's own fields. */
  names: string[];
  plain: PlainValue[];
  /**
   * The setting of SOPS's that says which values stay plain, when OpsCrew can't read it: then no
   * value counts as plain on purpose.
   */
  unread?: string;
  /** Why the tool can't open it as it is, when that shows. */
  damage?: string;
}

const BASE64 = "(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)";
const SOPS_VALUE = new RegExp(
  `^ENC\\[AES256_GCM,data:${BASE64},iv:${BASE64},tag:${BASE64},type:(?:str|int|float|bool|bytes|comment)\\]$`,
);
const DOTENVX_VALUE = new RegExp(`^encrypted:(${BASE64})$`);
/** A dotenvx value is a public key (33 bytes or more), a nonce and a tag, before the content. */
const DOTENVX_MIN_BYTES = 65;

/** Whether `value` is one that SOPS or dotenvx encrypted, whole and undamaged. */
export function isEncryptedValue(value: string): boolean {
  if (SOPS_VALUE.test(value)) return true;
  const dotenvx = DOTENVX_VALUE.exec(value)?.[1];
  return dotenvx !== undefined && Buffer.byteLength(dotenvx, "base64") >= DOTENVX_MIN_BYTES;
}

const AGE_ARMOR =
  /^-----BEGIN AGE ENCRYPTED FILE-----\n[A-Za-z0-9+/=\n]+\n-----END AGE ENCRYPTED FILE-----\n?$/;
const PGP_ARMOR = /^-----BEGIN PGP MESSAGE-----\n[\w+/=:.() \n-]+\n-----END PGP MESSAGE-----\n?$/;

const GIT_CRYPT_HEADER = "\0GITCRYPT\0";
/**
 * An OpenPGP message to a public key, read as UTF-8, where its first byte is no character: that
 * packet's tag, one to three bytes of length, and version 3.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the packet's version is this byte.
const PGP_BINARY = /^\ufffd[\s\S]{1,3}\u0003/;

/** A file whose whole content is encrypted. */
function whole(path: string, text: string): EncryptedFile | undefined {
  const file = (tool: EncryptionTool, intact: boolean): EncryptedFile => ({
    tool,
    names: [],
    plain: [],
    ...(intact ? {} : { damage: "it is cut off or changed" }),
  });
  if (text.startsWith(GIT_CRYPT_HEADER)) {
    return file("git-crypt", text.length > GIT_CRYPT_HEADER.length);
  }
  if (text.startsWith("age-encryption.org/v1\n")) return file("age", text.includes("\n--- "));
  const armor = text.replaceAll("\r\n", "\n");
  if (armor.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n")) {
    return file("age", AGE_ARMOR.test(armor));
  }
  if (!/\.secret$/i.test(path)) return undefined;
  if (armor.startsWith("-----BEGIN PGP MESSAGE-----\n")) {
    return file("git-secret", PGP_ARMOR.test(armor));
  }
  return PGP_BINARY.test(text) ? file("git-secret", true) : undefined;
}

/** SOPS's own fields that aren't about a key, with what each holds. */
const SOPS_FIELDS: Readonly<Record<string, RegExp>> = {
  mac: SOPS_VALUE,
  version: /^\d+\.\d+\.\d+(?:-[\w.]+)?$/,
  lastmodified: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/,
  shamir_threshold: /^\d+$/,
  mac_only_encrypted: /^(?:true|false)$/,
  unencrypted_suffix: /^/,
  encrypted_suffix: /^/,
  unencrypted_regex: /^/,
  encrypted_regex: /^/,
  unencrypted_comment_regex: /^/,
  encrypted_comment_regex: /^/,
};
const SOPS_KEY_SOURCES = new Set([
  "age",
  "pgp",
  "kms",
  "gcp_kms",
  "azure_kv",
  "hc_vault",
  "hckms",
  "key_groups",
]);
/** The fields of one key; `context` holds names of the user's own. */
const SOPS_KEY_FIELDS =
  /^(?:recipient|fp|arn|role|aws_profile|created_at|resource_id|vault_url|name|version|vault_address|engine_path|key_name|key_id|key|context)$/;

/** Whether `fields` is what SOPS writes about a file it encrypted: its MAC and at least one key. */
function isSopsSection(fields: readonly Leaf[]): boolean {
  const found = new Set<string>();
  for (const { path, value } of fields) {
    const [field = "", ...inner] = path.slice(1).filter((name) => !/^\d+$/.test(name));
    const own = Object.hasOwn(SOPS_FIELDS, field) ? SOPS_FIELDS[field] : undefined;
    if (own !== undefined && inner.length === 0) {
      if (!own.test(value)) return false;
      found.add(field);
      continue;
    }
    if (!SOPS_KEY_SOURCES.has(field)) return false;
    if (isEmpty(value)) continue;
    const name = inner.at(-1) ?? "";
    if (name === "enc") {
      const key = value.replaceAll("\\n", "\n");
      if (!AGE_ARMOR.test(key) && !PGP_ARMOR.test(key) && !/^[\w+/=:.-]+$/.test(key)) return false;
      found.add("enc");
    } else if (!SOPS_KEY_FIELDS.test(name) && !inner.includes("context")) return false;
  }
  return ["mac", "version", "lastmodified", "enc"].every((name) => found.has(name));
}

/** A value without content; SOPS leaves these as they are. */
const isEmpty = (value: string) => /^(?:|null|~|\[\]|\{\})$/.test(value);

/** Longest that a pattern may take for all of a file's names; Go's own never takes long. */
const PATTERN_MS = 1000;
/**
 * What Go and JavaScript read differently, or Go refuses, that `u` doesn't make an error of; and what
 * {@link parseYaml} leaves of a pattern in quotes with escapes, or on several lines.
 */
const UNREADABLE_PATTERN = /\[:\^?\w+:\]|\(\?<?[=!]|\\[\\1-9]|^["']|\n/;

/** Those of `names` that `pattern`, in Go's syntax, matches; undefined when that can't be told. */
function matching(pattern: string, names: readonly string[]): ReadonlySet<string> | undefined {
  if (UNREADABLE_PATTERN.test(pattern)) return undefined;
  try {
    // Only a script of its own can be stopped when the pattern takes too long.
    const found: unknown = runInNewContext(
      `const regex = new RegExp(pattern, "u");
      JSON.stringify(JSON.parse(names).filter((name) => regex.test(name)));`,
      { pattern, names: JSON.stringify(names) },
      { timeout: PATTERN_MS },
    );
    return new Set(z.array(z.string()).parse(JSON.parse(String(found))));
  } catch {
    return undefined;
  }
}

/** Which of `values` SOPS's settings in `fields` leave plain, and the setting that can't be read. */
function sopsSettings(
  fields: readonly Leaf[],
  values: readonly Leaf[],
): { leavesPlain: (path: readonly string[]) => boolean; unread?: string } {
  const names = [...new Set(values.flatMap(({ path }) => path))];
  let unread: string | undefined;
  /** Whether a name matches the setting; undefined without the setting. */
  const matches = (
    setting: string,
    find: (written: string) => ReadonlySet<string> | undefined,
  ): ((path: readonly string[]) => boolean) | undefined => {
    const [first, ...more] = fields.filter(({ path }) => path.length === 2 && path[1] === setting);
    if (first === undefined || (more.length === 0 && isEmpty(first.value))) return undefined;
    const found = more.length === 0 ? find(first.value) : undefined;
    if (found === undefined) unread ??= setting;
    return (path) => path.some((name) => found?.has(name));
  };
  const suffix = (written: string) =>
    /["'\\\n]/.test(written) ? undefined : new Set(names.filter((name) => name.endsWith(written)));
  const regex = (written: string) => matching(written, names);
  const plain = [matches("unencrypted_suffix", suffix), matches("unencrypted_regex", regex)];
  const encrypted = [matches("encrypted_suffix", suffix), matches("encrypted_regex", regex)];
  return {
    leavesPlain: (path) =>
      unread === undefined &&
      (plain.some((match) => match?.(path)) || encrypted.some((match) => match?.(path) === false)),
    ...(unread === undefined ? {} : { unread }),
  };
}

const PUBLIC_KEY_NAME = /^DOTENV_PUBLIC_KEY(?:_|$)/;
const PUBLIC_KEY = /^(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/i;

/** The names and the plain values of `values` and `comments`. */
function readable(
  parsed: ParsedFile,
  values: readonly Leaf[],
  leftPlain: (path: readonly string[]) => boolean,
): Pick<EncryptedFile, "names" | "plain"> {
  const name = (path: readonly string[]) => path.join(".");
  const plain = (leaf: Leaf, onPurpose: boolean): PlainValue[] =>
    isEmpty(leaf.value) || isEncryptedValue(leaf.value)
      ? []
      : [{ name: name(leaf.path), value: leaf.value, line: leaf.line, onPurpose }];
  return {
    names: [...new Set(values.map(({ path }) => name(path)))].filter((found) => found !== ""),
    plain: [
      ...values.flatMap((leaf) => plain(leaf, leftPlain(leaf.path))),
      ...parsed.comments.flatMap((leaf) => plain(leaf, true)),
    ],
  };
}

function ofParsed(
  parsed: ParsedFile,
  format: NonNullable<EncryptedFile["format"]>,
  envName: boolean,
): EncryptedFile | undefined {
  const fields = parsed.values.filter(({ path }) => path[0] === "sops" && path.length > 1);
  const own = parsed.values.filter((leaf) => !fields.includes(leaf));
  const written = (prefix: string) => own.some(({ value }) => value.startsWith(prefix));
  if (fields.some(({ path }) => /^(?:mac|version|lastmodified)$/.test(path[1] ?? ""))) {
    const { leavesPlain, unread } = sopsSettings(fields, own);
    return {
      tool: "SOPS",
      format,
      ...readable(parsed, own, leavesPlain),
      ...(unread === undefined ? {} : { unread }),
      ...(isSopsSection(fields)
        ? {}
        : { damage: "what SOPS writes about its keys is damaged or not complete" }),
    };
  }
  // In a dotenv file every value is a variable, so one that is encrypted counts without them too.
  if (format !== "dotenv") return undefined;
  if (written("ENC[AES256_GCM,")) {
    return {
      tool: "SOPS",
      format,
      ...readable(parsed, own, () => false),
      damage: "what SOPS writes about its keys is missing",
    };
  }
  const keys = own.filter(({ path }) => PUBLIC_KEY_NAME.test(path[0] ?? ""));
  const values = own.filter((leaf) => !keys.includes(leaf));
  const goodKey = keys.length > 0 && keys.every(({ value }) => PUBLIC_KEY.test(value));
  const names = readable(parsed, values, ([name = ""]) => name.endsWith("_PLAIN"));
  const recognised = goodKey
    ? written("encrypted:") || names.plain.every(({ onPurpose }) => onPurpose)
    : envName && values.some(({ value }) => isEncryptedValue(value));
  if (!recognised) return undefined;
  return {
    tool: "dotenvx",
    format,
    ...names,
    ...(keys.length > 0 && !goodKey ? { damage: "its public key is damaged" } : {}),
  };
}

/** Something that every file SOPS or dotenvx encrypted has. */
const MARK = /ENC\[AES256_GCM,|encrypted:|DOTENV_PUBLIC_KEY/;
const ENV_NAME = /(?:^|\/)\.env(?:[.-][^/]*)?$|\.env(?:\.[^/]*)?$/i;

/**
 * What encrypted `text`, the content of the file at `path` read as UTF-8; undefined for a file that
 * isn't encrypted. The content decides. The name helps only where one content could be several
 * things: which format it is in, and an OpenPGP message, which is git-secret's when it ends in
 * `.secret`.
 */
export function encryptedFile(path: string, text: string): EncryptedFile | undefined {
  const all = whole(path, text);
  if (all !== undefined) return all;
  if (!MARK.test(text)) return undefined;
  const json = parseJson(text);
  if (json !== undefined) {
    const file = ofParsed(json, "json", false);
    // SOPS wraps a file in a format it doesn't know, such as `.env.production`, in one value.
    const wrapped = file?.names.length === 1 && file.names[0] === "data" && !/\.json$/i.test(path);
    if (!wrapped) return file;
    const { format: _, ...rest } = file;
    return { ...rest, names: [] };
  }
  const envName = ENV_NAME.test(path);
  if (envName) return ofParsed(parseLines(text), "dotenv", true);
  if (/\.ya?ml$/i.test(path)) return ofParsed(parseYaml(text), "yaml", false);
  if (/\.ini$/i.test(path)) return ofParsed(parseLines(text, true), "ini", false);
  if (/\.json$/i.test(path)) {
    return /"sops"\s*:/.test(text)
      ? { tool: "SOPS", format: "json", names: [], plain: [], damage: "it isn't valid JSON" }
      : undefined;
  }
  // Another name: only a file that is this format from its first line to its last, so that a
  // document or code that shows an example isn't taken for an encrypted file.
  for (const [format, parsed] of [
    ["dotenv", parseLines(text)],
    ["yaml", parseYaml(text)],
    ["ini", parseLines(text, true)],
  ] as const) {
    const file = parsed.stray ? undefined : ofParsed(parsed, format, false);
    if (file !== undefined) return file;
  }
  return undefined;
}

/** What SOPS writes about OpsCrew's recovery copy, which it encrypts to age keys, and nothing else. */
const RecoverySectionSchema = z.strictObject({
  mac: z.string().regex(SOPS_VALUE),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  lastmodified: z.iso.datetime({ offset: true }),
  age: z
    .array(
      z.strictObject({
        recipient: z.string().refine(isAgeRecipient),
        enc: z.string().regex(AGE_ARMOR),
      }),
    )
    .min(1),
  unencrypted_suffix: z.literal("_unencrypted").optional(),
  ...Object.fromEntries(
    ["kms", "gcp_kms", "azure_kv", "hc_vault", "hckms", "pgp"].map((name) => [
      name,
      z.union([z.null(), z.array(z.never())]).optional(),
    ]),
  ),
});

/** Words run together in one case with a number in them, such as `AUTH0CLIENTSECRET`. */
const NUMBERED_WORDS = /^(?:[A-Z]*\d{1,4}[A-Z]*|[a-z]*\d{1,4}[a-z]*)\d{0,2}$/;

/** Whether `name` has a long part of mixed letters and digits, as keys and tokens have. */
function isSecretShaped(name: string): boolean {
  return (name.match(/[A-Za-z0-9]{16,}/g) ?? []).some(
    (part) => /\d/.test(part) && /[A-Za-z]/.test(part) && !NUMBERED_WORDS.test(part),
  );
}

/** `name` for a message: only the start of one that could be a secret itself. */
export function shownValueName(name: string): string {
  return isSecretShaped(name) ? `${name.slice(0, 4)}…` : name.slice(0, 80);
}

/**
 * What keeps `text` from being a recovery copy of OpsCrew's (`secrets.sops.json`) with nothing
 * readable in it but the names; undefined when it is one. Stricter than {@link encryptedFile}: no
 * plain value on purpose, age keys only, and no name that looks like a secret.
 */
export function recoveryCopyProblem(text: string): string | undefined {
  const parsed = parseJson(text);
  if (parsed === undefined) return "it isn't a JSON object";
  const { sops } = JSON.parse(text) as { sops?: unknown };
  if (!RecoverySectionSchema.safeParse(sops).success) {
    return 'its "sops" part isn\'t what SOPS writes for age keys';
  }
  // Of two equal names SOPS reads only the last, so the first could hold anything.
  if (parsed.twice) return "a name is in it twice";
  for (const { path, value } of parsed.values.filter((leaf) => leaf.path[0] !== "sops")) {
    const shaped = path.findIndex(isSecretShaped);
    const shown = path.slice(0, shaped < 0 ? path.length : shaped + 1).map(shownValueName);
    if (shaped >= 0) return `the name "${shown.join(" > ")}" looks like a secret`;
    if (value !== "" && !SOPS_VALUE.test(value)) return `the value of "${shown.join(" > ")}"`;
  }
  return undefined;
}
