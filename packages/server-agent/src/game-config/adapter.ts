/**
 * The interface every typed config adapter implements (plan.md D3), and the types they share. The
 * shapes of {@link GameConfigField} copy `@opscrew/plan-schema`'s `GameConfigField`, which the
 * agents get from the bounds manifest; this package runs on servers and doesn't depend on it.
 */

/** The formats a typed `writableConfigs` entry may name (spec FR-8902, FR-8960, FR-8989 and FR-8990). */
export type GameConfigFormat =
  | "json"
  | "ini"
  | "properties"
  | "keyvalue"
  | "cvars"
  | "xml"
  | "yaml"
  | "armacfg"
  | "sii"
  | "toml"
  | "lua"
  | "unturned"
  | "miniyaml";

/** One value a field holds or a patch sets: a JSON scalar other than `null`. */
export type FieldValue = string | number | boolean;

/** Fields every granted field has (spec FR-8903). */
interface GameConfigFieldBase {
  /** RFC 6901 JSON Pointer to one scalar value, already checked by the plan's schema. */
  readonly pointer: string;
  /** `read-write` lets owners change the value; `read` only shows it. */
  readonly access: "read" | "read-write";
}

/** One granted field of a typed config file, as the bounds manifest carries it. */
export type GameConfigField =
  | (GameConfigFieldBase & {
      readonly type: "string";
      /** The longest value, in UTF-8 bytes. */
      readonly maxLength: number;
      readonly enum?: readonly string[];
    })
  | (GameConfigFieldBase & { readonly type: "integer"; readonly min: number; readonly max: number })
  | (GameConfigFieldBase & { readonly type: "number"; readonly min: number; readonly max: number })
  | (GameConfigFieldBase & {
      readonly type: "boolean";
      /** The spellings of true and false; never set for `json`, `toml` and `lua`. */
      readonly text?: readonly [string, string];
    });

/** Why an adapter or the edit core refuses a request (plan.md D3). Never carries content. */
export type RefusalCode =
  | "unsupported-format"
  | "unsupported-content"
  | "ambiguous"
  | "not-granted"
  | "read-only"
  | "sensitive"
  | "invalid-value"
  | "stale-revision"
  | "bad-request"
  | "missing-file"
  | "missing-folder"
  | "path-escape"
  | "not-regular-file"
  | "owner-mismatch"
  | "too-large"
  | "too-many-fields"
  | "game-running"
  | "busy"
  | "changed-during-write"
  | "changed-after-write"
  | "write-failed"
  | "no-recovery";

/** A refusal: a code and, for content, the 1-based line it concerns. Never the content itself. */
export interface ConfigRefusal {
  readonly code: RefusalCode;
  readonly line?: number;
}

/**
 * A document one adapter parsed. Only the adapter that made it reads its inside; it never has a
 * `code` member, which is how {@link isConfigRefusal} tells it from a refusal.
 */
export interface ParsedConfig {
  readonly format: GameConfigFormat;
}

/**
 * What an adapter finds at one granted pointer. `value` comes only with `set`; `invalid` is a wrong
 * type, an unsafe integer or a value the format can't place; `sensitive` is a value the file itself
 * names as a secret (an XML element whose `name` is secret-shaped). The edit core adds `sensitive`
 * for a value that holds one, `redacted` and the limits check.
 */
export type FieldRead =
  | { readonly pointer: string; readonly state: "set"; readonly value: FieldValue }
  | {
      readonly pointer: string;
      readonly state: "missing" | "invalid" | "ambiguous" | "sensitive";
    };

/** One format's parser and writer (plan.md D3, spec FR-8910 and FR-8911). */
export interface GameConfigAdapter<Doc extends ParsedConfig = ParsedConfig> {
  readonly id: GameConfigFormat;
  /** Bumps when parse or write behaviour changes; replies and the audit show `<id>@<version>`. */
  readonly version: number;
  /** Parses a file's bytes, or refuses with a code and a line number, never with content. */
  parse(bytes: Uint8Array): Doc | ConfigRefusal;
  /** Reads exactly the given fields, in their order, and nothing else. */
  read(doc: Doc, fields: readonly GameConfigField[]): FieldRead[];
  /**
   * Sets granted fields (`set` maps pointers to new values). The output differs from the input only
   * in the changed values' bytes and an added member or line for a missing leaf; the adapter parses
   * its own output and refuses unless that holds.
   */
  patch(
    doc: Doc,
    set: ReadonlyMap<string, FieldValue>,
    fields: readonly GameConfigField[],
  ): Uint8Array | ConfigRefusal;
  /**
   * A new file with only the settings of `set` and the blocks they are in (spec FR-8988), checked as
   * a patch's output is. Absent for a format that needs more than that around a setting.
   */
  create?(
    set: ReadonlyMap<string, FieldValue>,
    fields: readonly GameConfigField[],
  ): Uint8Array | ConfigRefusal;
  /** True when the file runs other files, which can override its settings (spec FR-8970). */
  runsOtherFiles?(doc: Doc): boolean;
}

/** {@link GameConfigAdapter.create} for a format whose patch can add a setting to an empty file. */
export function patchOfEmpty<Doc extends ParsedConfig>(
  adapter: GameConfigAdapter<Doc>,
  set: ReadonlyMap<string, FieldValue>,
  fields: readonly GameConfigField[],
): Uint8Array | ConfigRefusal {
  const doc = adapter.parse(new Uint8Array());
  return isConfigRefusal(doc) ? doc : adapter.patch(doc, set, fields);
}

/** True when an adapter's result is a refusal rather than a document or bytes. */
export function isConfigRefusal(value: object): value is ConfigRefusal {
  return "code" in value;
}

/** The largest config file any adapter parses (research.md R3). */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/**
 * The most lines, marks, names and values an adapter keeps of one file. In Docker the agent has
 * a 48 MiB heap, which a megabyte of one-character lines or tags would fill; no game's default file
 * comes near this.
 */
export const MAX_CONFIG_ITEMS = 16_000;

/**
 * The most escapes in a file: a text written in `\u` escapes has one for every character, so this
 * is more than {@link MAX_CONFIG_ITEMS}. The agent's heap test runs at it.
 */
const MAX_CONFIG_ESCAPES = 65_536;

/** The most settings: a name and its value are two items. */
export const MAX_CONFIG_SETTINGS = MAX_CONFIG_ITEMS / 2;

/** Why a scan stops: the file holds more than {@link MAX_CONFIG_ITEMS}. */
export class TooManyItems extends Error {
  constructor() {
    super("too many items");
  }
}

/** A list that throws {@link TooManyItems} rather than grow over {@link MAX_CONFIG_ITEMS}. */
export class ItemList<T> extends Array<T> {
  static override get [Symbol.species](): ArrayConstructor {
    return Array;
  }

  override push(...items: T[]): number {
    if (this.length + items.length > MAX_CONFIG_ITEMS) throw new TooManyItems();
    return super.push(...items);
  }
}

/**
 * Throws {@link TooManyItems} for a text with more escapes (`\` and a character, `''` or `""`) than
 * {@link MAX_CONFIG_ESCAPES}: resolving one takes many times the memory of its characters.
 */
export function checkEscapes(text: string): void {
  let left = MAX_CONFIG_ESCAPES;
  for (const _ of text.matchAll(/\\[\s\S]?|''|""/g)) if (--left < 0) throw new TooManyItems();
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

/** A file's text without its byte order mark, and whether it had one, so writing keeps it. */
export interface ConfigText {
  readonly text: string;
  readonly bom: boolean;
}

/**
 * Decodes a config file as strict UTF-8, setting a leading byte order mark aside. Refuses a file
 * over {@link MAX_CONFIG_BYTES} as `too-large` and one that isn't UTF-8 as `unsupported-content`.
 * Decoding is fatal, so {@link encodeConfigText} gives back the same bytes for the same text.
 */
export function decodeConfigText(bytes: Uint8Array): ConfigText | ConfigRefusal {
  if (bytes.length > MAX_CONFIG_BYTES) return { code: "too-large" };
  const bom = UTF8_BOM.every((byte, index) => bytes[index] === byte);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bom ? bytes.subarray(UTF8_BOM.length) : bytes,
    );
    return { text, bom };
  } catch {
    return { code: "unsupported-content", line: lineOfInvalidUtf8(bytes) };
  }
}

/** Encodes text as UTF-8, with the byte order mark when the file had one. */
export function encodeConfigText({ text, bom }: ConfigText): Uint8Array {
  const body = new TextEncoder().encode(text);
  if (!bom) return body;
  const out = new Uint8Array(UTF8_BOM.length + body.length);
  out.set(UTF8_BOM);
  out.set(body, UTF8_BOM.length);
  return out;
}

/** The 1-based line of the character at `offset` in `text`. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index++) {
    if (text.charCodeAt(index) === 0x0a) line++;
  }
  return line;
}

/** The 1-based line of the first byte that doesn't start valid UTF-8 in `bytes`. */
function lineOfInvalidUtf8(bytes: Uint8Array): number {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = 1;
  let start = 0;
  for (let index = 0; index <= bytes.length; index++) {
    if (index < bytes.length && bytes[index] !== 0x0a) continue;
    try {
      decoder.decode(bytes.subarray(start, index));
    } catch {
      return line;
    }
    line++;
    start = index + 1;
  }
  return line;
}
