/**
 * The list of a config file's settings (spec FR-8982 and FR-8984, plan.md D17), made on the user's
 * computer with the adapters the agents read and patch with. It has names and types, never a value.
 * What a plan may grant is the plan's own rules, which the caller applies to each pointer.
 */
import type { GameConfigAdapter, GameConfigField, GameConfigFormat, ParsedConfig } from "./adapter";
import { valueFromText } from "./lines";
import { outlineOf } from "./outline";
import { formatGameConfigPointer } from "./pointer";
import { checkRead, type ValueChecks } from "./values";

/** One value of a file, as a list names it. */
export type ListedValue =
  | {
      readonly state: "listed";
      readonly pointer: string;
      readonly tokens: readonly string[];
      /** The field a grant would have: its type, with limits that fit any game. */
      readonly field: GameConfigField;
      /** False for a value the agents can read but not write. */
      readonly writable: boolean;
      /** True for a name without a value: any stray word looks like one, a secret too. */
      readonly unset?: true;
    }
  | {
      /**
       * `hidden` for a value that is, holds or looks like a secret; `unplaced` for a list, and for
       * what the adapter doesn't read as one value.
       */
      readonly state: "hidden" | "unplaced";
      readonly pointer: string;
      readonly tokens: readonly string[];
    };

/** The limits of a setting nobody described: what the plan and JavaScript hold exactly. */
const ANY = { maxLength: 256, min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER } as const;

/**
 * The formats whose values are text, where only its look says what a value is. In the others a value
 * has a type of its own: there an agent doesn't write a text in a number's place (armacfg, sii, lua
 * and toml), or changes the value's type for the game by doing so (json and yaml).
 */
export const TEXT_FORMATS: ReadonlySet<GameConfigFormat> = new Set([
  "ini",
  "properties",
  "keyvalue",
  "cvars",
  "xml",
  "unturned",
  "miniyaml",
]);
/**
 * The formats whose `name=` is a setting with an empty value. A Base64 secret ends in one or two `=`
 * too, so a value of only `=` is none, and an empty one is only in a file with other values.
 */
const LINE_FORMATS: ReadonlySet<GameConfigFormat> = new Set(["ini", "properties", "keyvalue"]);
const PADDING = /^=+$/;

/** The formats with their own true and false, where a boolean takes no spellings. */
const OWN_BOOLEANS: ReadonlySet<GameConfigFormat> = new Set(["json", "toml", "lua"]);

const SPELLINGS: readonly (readonly [string, string])[] = [
  ["true", "false"],
  ["True", "False"],
  ["TRUE", "FALSE"],
  ["yes", "no"],
  ["Yes", "No"],
  ["YES", "NO"],
  ["on", "off"],
  ["On", "Off"],
  ["ON", "OFF"],
];

const WHOLE = /^(?:0|-?[1-9][0-9]*)$/;
const DECIMAL = /^-?(?:0|[1-9][0-9]*)\.[0-9]+$/;

type Base = { readonly pointer: string; readonly access: "read" };

/**
 * The field that reads `text` as what it looks like. A number that would come back another way
 * (`007`, or an id past what JavaScript holds exactly) stays text.
 */
function fieldOfText(base: Base, text: string): GameConfigField {
  const spelling = SPELLINGS.find((pair) => pair.includes(text));
  if (spelling !== undefined) return { ...base, type: "boolean", text: spelling };
  const { min, max } = ANY;
  if (WHOLE.test(text) && Number.isSafeInteger(Number(text))) {
    return { ...base, type: "integer", min, max };
  }
  if (DECIMAL.test(text) && Math.abs(Number(text)) <= max) {
    return { ...base, type: "number", min, max };
  }
  return { ...base, type: "string", maxLength: ANY.maxLength };
}

/** The fields that aren't text, in the order they are tried. */
function otherFields(base: Base, format: GameConfigFormat): GameConfigField[] {
  const { min, max } = ANY;
  return [
    ...(OWN_BOOLEANS.has(format)
      ? [{ ...base, type: "boolean" } as const]
      : SPELLINGS.map((text) => ({ ...base, type: "boolean", text }) as const)),
    { ...base, type: "integer", min, max },
    { ...base, type: "number", min, max },
  ];
}

/**
 * Every value of `doc`, which `adapter` parsed, each with the type the adapter reads it as.
 * `checks` say which values are secrets, as in a read.
 */
export function listGameConfig(
  adapter: GameConfigAdapter<ParsedConfig>,
  doc: ParsedConfig,
  checks: ValueChecks,
): ListedValue[] {
  const lines = LINE_FORMATS.has(adapter.id);
  /** The pointers of empty values, and whether the file has a value that isn't. */
  const empty = new Set<string>();
  let holdsValue = !lines;
  const values = outlineOf(doc).map(({ tokens, only }): ListedValue => {
    const pointer = formatGameConfigPointer(tokens);
    if (only === "kept") return { state: "unplaced", pointer, tokens };
    const base = { pointer, access: "read" } as const;
    const text: GameConfigField = { ...base, type: "string", maxLength: ANY.maxLength };
    // Its type isn't in the file, and both games read a value as text first.
    if (only === "unset") {
      return { state: "listed", pointer, tokens, field: text, writable: true, unset: true };
    }
    let field: GameConfigField = text;
    let [read] = adapter.read(doc, [text]);
    const writable = only !== "fixed";
    let padding = false;
    if (lines && read?.state === "set") {
      // Java keeps the spaces after a value.
      const held = String(read.value).trim();
      padding = PADDING.test(held);
      if (held === "") empty.add(pointer);
      else if (!padding) holdsValue = true;
    }
    if (read?.state === "set" && TEXT_FORMATS.has(adapter.id)) {
      field = fieldOfText(base, String(read.value));
      read = { pointer, ...valueFromText(field, String(read.value)) };
    } else if (read?.state === "invalid") {
      const fields = otherFields(base, adapter.id);
      const reads = adapter.read(doc, fields);
      const at = reads.findIndex((one) => one.state === "set");
      field = fields[at] ?? text;
      read = reads[at];
    }
    const state = read === undefined ? "invalid" : checkRead(field, read, checks).state;
    if (state === "sensitive" || state === "redacted") return { state: "hidden", pointer, tokens };
    if (state !== "set") return { state: "unplaced", pointer, tokens };
    return {
      state: "listed",
      pointer,
      tokens,
      field,
      writable,
      ...(padding ? { unset: true } : {}),
    };
  });
  if (holdsValue) return values;
  return values.map((value) =>
    value.state === "listed" && empty.has(value.pointer) ? { ...value, unset: true } : value,
  );
}
