/**
 * What a config file holds, by name: every value with the pointer that leads to it alone, for the
 * list `opscrew game settings` makes on the user's computer (spec FR-8982, plan.md D17). The game
 * agents have no list: nothing they embed imports this file.
 */
import type { Node } from "jsonc-parser";
import type { GameConfigFormat, ParsedConfig } from "./adapter";
import { type AssignmentScan, type Block, isBlock } from "./assignments";
import type { TreeEntry, TreeScan } from "./blocks";
import type { CvarScan } from "./cvars";
import { type IniDoc, SECTION } from "./ini";
import type { JsonConfig } from "./json";
import type { KeyValueDoc } from "./keyvalue";
import { parsePacked } from "./packed";
import type { PropertiesDoc } from "./properties";
import type { SpanDoc } from "./spans";
import { plainText, type XmlElement, type XmlScan } from "./xml";
import { isMapping, type YamlMapping, type YamlScan } from "./yaml";

/** One value of a file. */
export interface OutlinedValue {
  /** The names that lead to it, a pointer's tokens. */
  readonly tokens: readonly string[];
  /**
   * `kept` for what no pointer reads as one value: a list, a value the format keeps whole, or a
   * name the file has more than once. `fixed` for a value that can be read but not written, and
   * `unset` for a name whose value the file leaves to the game.
   */
  readonly only?: "kept" | "fixed" | "unset";
}

const kept = (...tokens: string[]): OutlinedValue => ({ tokens, only: "kept" });

/** The items by name, in the order each name first comes. */
function byName<T>(items: Iterable<T>, nameOf: (item: T) => string): Map<string, [T, ...T[]]> {
  const groups = new Map<string, [T, ...T[]]>();
  for (const item of items) {
    const name = nameOf(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

function* jsonValues(node: Node, path: readonly string[]): Generator<OutlinedValue> {
  if (node.type !== "object") {
    yield { tokens: path, ...(node.type === "array" ? { only: "kept" as const } : {}) };
    return;
  }
  const members = byName(node.children ?? [], ({ children }) => String(children?.[0]?.value));
  for (const [name, [member, ...more]] of members) {
    const value = member.children?.[1];
    if (more.length > 0 || value === undefined) yield kept(...path, name);
    else yield* jsonValues(value, [...path, name]);
  }
}

function* iniValues(doc: IniDoc): Generator<OutlinedValue> {
  /** Each section's name as its first header writes it. */
  const names = new Map<string, string>();
  for (const { text } of doc.file.lines) {
    const name = SECTION.exec(text.trim())?.[1];
    if (name !== undefined && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  const entries = byName(doc.entries, ({ scope, key }) =>
    JSON.stringify([scope, key.toLowerCase()]),
  );
  for (const [entry, ...more] of entries.values()) {
    const { scope, key, line, valueStart, valueEnd } = entry;
    const path = scope === "" ? [key] : [names.get(scope) ?? scope, key];
    if (more.length > 0 || entry.joined) {
      yield kept(...path);
      continue;
    }
    // A packed value is listed by its members; a global key's have no pointer.
    const raw = doc.file.lines[line]?.text.slice(valueStart, valueEnd) ?? "";
    const members = scope === "" ? undefined : parsePacked(raw);
    if (members === undefined || members.length === 0) {
      yield { tokens: path };
      continue;
    }
    for (const [member, ...same] of byName(members, ({ name }) => name.toLowerCase()).values()) {
      if (same.length > 0 || member.form === false) yield kept(...path, member.name);
      else yield { tokens: [...path, member.name] };
    }
  }
}

/** The `=` or `:` at the end of a properties line that gives its name an empty value. */
const SEPARATOR = /(?<!\\)[=:][ \t\f]*$/;

function* propertiesValues(doc: PropertiesDoc): Generator<OutlinedValue> {
  const groups = byName(doc.entries, ({ key }) => key);
  for (const one of lineValues(doc)) {
    const [entry] = groups.get(one.tokens[0] ?? "") ?? [];
    const bare = entry?.value === "" && !SEPARATOR.test(doc.file.lines[entry.index]?.text ?? "");
    // Java reads any line as a setting, so a name alone may be a stray word.
    if (bare && one.only !== "kept") yield { ...one, only: entry.continued ? "kept" : "unset" };
    else yield one;
  }
}

function* lineValues(doc: KeyValueDoc | PropertiesDoc): Generator<OutlinedValue> {
  const groups = byName<{ readonly key: string; readonly continued?: boolean }>(
    doc.entries,
    ({ key }) => key,
  );
  for (const [key, [entry, ...more]] of groups) {
    if (more.length > 0) yield kept(key);
    else yield { tokens: [key], ...(entry.continued ? { only: "fixed" as const } : {}) };
  }
}

function* cvarsValues({ text, scan }: SpanDoc<CvarScan>): Generator<OutlinedValue> {
  const seen = new Set<string>();
  for (const { id, start, end } of scan.marks) {
    if (id === "commands") yield kept();
    if (!id.startsWith("setting ")) continue;
    // A line that can't be placed is one mark; its name is at its start, after any `set`.
    const words = text.slice(start, end).replace(/"/g, "").split(/\s+/);
    const name = (/^setting set[asur]? /.test(id) ? words[1] : words[0]) ?? "";
    const known = name.toLowerCase().replace(/^(?:global\.)+/, "");
    if (seen.has(known)) continue;
    seen.add(known);
    const values = scan.settings.get(known) ?? [];
    if (values.length !== 1 || values[0] === undefined) yield kept(name);
    else yield { tokens: [name] };
  }
}

/** Attributes whose value names an element among others like it. */
const SELECTORS =
  /^(?:name|key|id|property|setting|option|variable|var|param|parameter|field|src)$/i;
/** What a selector's value may hold in a pointer. */
const SELECTABLE = /^[^[\]]+$/;

/** The step that names `element` by one of its attributes, when it has one. */
function selectorOf(text: string, element: XmlElement) {
  for (const [attribute, value] of element.attributes) {
    const plain = plainText(text, value) ?? "";
    if (SELECTORS.test(attribute) && SELECTABLE.test(plain)) {
      return { attribute, step: `${element.name}[@${attribute}=${plain}]` };
    }
  }
  return undefined;
}

const holdsText = ({ text }: XmlElement): boolean =>
  text?.inner !== undefined && text.inner.start < text.inner.end;

function* xmlValues(
  text: string,
  element: XmlElement,
  path: readonly string[],
  selector?: string,
): Generator<OutlinedValue> {
  const attributes = [...element.attributes.keys()].filter((name) => name !== selector);
  const own = holdsText(element) || (element.attributes.size === 0 && element.text !== undefined);
  if (own) yield { tokens: path };
  else if (element.text === undefined && element.children.length === 0) yield kept(...path);
  // A grant can't name an element's text and its attributes at once, so the text comes first.
  for (const name of attributes) {
    yield { tokens: [...path, `@${name}`], ...(own ? { only: "kept" as const } : {}) };
  }
  for (const [name, group] of byName(element.children, (child) => child.name)) {
    const steps = group.map((child) => selectorOf(text, child));
    const times = byName(steps, (one) => one?.step ?? "");
    for (const [index, child] of group.entries()) {
      const found = steps[index];
      const alone = group.length === 1;
      // `<property name="Port" value="1"/>`: the attribute says which setting it is. An element
      // that comes once with more in it is what its own name says, and its attributes are settings.
      const pair =
        child.children.length === 0 && child.attributes.size === (holdsText(child) ? 1 : 2);
      if (found !== undefined && (times.get(found.step)?.length ?? 0) === 1 && (!alone || pair)) {
        yield* xmlValues(text, child, [...path, found.step], found.attribute);
      } else if (alone) {
        yield* xmlValues(text, child, [...path, name]);
      } else {
        yield kept(...path, name);
      }
    }
  }
}

function* yamlValues(mapping: YamlMapping, path: readonly string[]): Generator<OutlinedValue> {
  for (const [name, [entry, ...more]] of mapping.entries) {
    const tokens = [...path, name];
    if (more.length > 0 || entry?.value === undefined) yield kept(...tokens);
    else if (isMapping(entry.value)) yield* yamlValues(entry.value, tokens);
    else yield { tokens };
  }
}

function* blockValues(block: Block, path: readonly string[]): Generator<OutlinedValue> {
  for (const [entry, ...more] of block.entries.values()) {
    if (entry === undefined) continue;
    const tokens = [...path, entry.name];
    const { value } = entry;
    // A Lua table without names is a list.
    if (more.length > 0 || value === undefined || (isBlock(value) && value.entries.size === 0)) {
      yield kept(...tokens);
    } else if (isBlock(value)) yield* blockValues(value, tokens);
    else yield { tokens };
  }
}

function* treeValues({ block }: TreeEntry, path: readonly string[]): Generator<OutlinedValue> {
  for (const [entry, ...more] of block?.values() ?? []) {
    if (entry === undefined) continue;
    const tokens = [...path, entry.name];
    const { value, slot, block: nested } = entry;
    // A block's name with no colon after it, which the game never writes, may be a stray word.
    const stray = nested !== undefined && slot?.before === ": ";
    if (more.length > 0 || stray || (value ?? slot ?? nested) === undefined) {
      yield kept(...tokens);
      continue;
    }
    if (value !== undefined) yield { tokens };
    else if (nested === undefined) yield { tokens, only: "unset" };
    if (nested !== undefined) yield* treeValues(entry, tokens);
  }
}

const OUTLINES: Record<GameConfigFormat, (doc: never) => Iterable<OutlinedValue>> = {
  json: ({ root }: JsonConfig) => (root.type === "object" ? jsonValues(root, []) : [kept()]),
  ini: iniValues,
  properties: propertiesValues,
  keyvalue: lineValues,
  cvars: cvarsValues,
  xml: ({ text, scan }: SpanDoc<XmlScan>) => xmlValues(text, scan.root, [scan.root.name]),
  yaml: ({ scan }: SpanDoc<YamlScan>) => yamlValues(scan.root, []),
  armacfg: ({ scan }: SpanDoc<AssignmentScan>) => blockValues(scan.root, []),
  sii: ({ scan }: SpanDoc<AssignmentScan>) => blockValues(scan.root, []),
  toml: ({ scan }: SpanDoc<AssignmentScan>) => blockValues(scan.root, []),
  lua: ({ scan }: SpanDoc<AssignmentScan>) => blockValues(scan.root, []),
  unturned: ({ scan }: SpanDoc<TreeScan>) => treeValues(scan.root, []),
  miniyaml: ({ scan }: SpanDoc<TreeScan>) => treeValues(scan.root, []),
};

/** Every value of a parsed file, each name once, in the file's order. */
export function outlineOf(doc: ParsedConfig): OutlinedValue[] {
  return [...OUTLINES[doc.format](doc as never)];
}
