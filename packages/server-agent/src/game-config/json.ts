/**
 * The strict JSON adapter (research.md R3, spec FR-8910 to FR-8913). `jsonc-parser` gives every
 * value's offsets; a patch replaces only the changed values' spans and adds a missing leaf after
 * its object's last member, so every other byte stays.
 */
import { applyEdits, type Edit, type Node, parseTree, visit } from "jsonc-parser";
import {
  type ConfigRefusal,
  decodeConfigText,
  encodeConfigText,
  type FieldRead,
  type FieldValue,
  type GameConfigAdapter,
  type GameConfigField,
  isConfigRefusal,
  lineAt,
  MAX_CONFIG_ITEMS,
  type ParsedConfig,
  TooManyItems,
} from "./adapter";
import { formatGameConfigPointer, parseGameConfigPointer } from "./pointer";

/** A parsed JSON config: its text without the byte order mark, and its tree. */
export interface JsonConfig extends ParsedConfig {
  readonly format: "json";
  readonly text: string;
  readonly bom: boolean;
  readonly root: Node;
}

/** Steps a test can replace, to prove the self-check refuses what it doesn't expect. */
export interface JsonAdapterSteps {
  /** Applies text edits; `jsonc-parser`'s `applyEdits` unless replaced. */
  readonly applyEdits?: (text: string, edits: Edit[]) => string;
}

/** Where a pointer leads in a tree. */
type Located =
  | { readonly kind: "found"; readonly node: Node }
  /** The last member is missing from an object that exists. */
  | { readonly kind: "missing-leaf"; readonly parent: Node; readonly key: string }
  /** An object along the way is missing. */
  | { readonly kind: "missing-parent" }
  /** The way passes through an array or a scalar. */
  | { readonly kind: "not-object" }
  /** A member along the way, the last included, appears more than once. */
  | { readonly kind: "ambiguous" };

const UNSUPPORTED: ConfigRefusal = { code: "unsupported-content" };

/** True for the error a recursion too deep for the stack throws. */
const isStackOverflow = (error: unknown): boolean => error instanceof RangeError;

const STRICT = { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false };

/** Why the first pass over a JSON text stops: its first error. */
class NotJson extends Error {
  constructor(readonly offset: number) {
    super("not JSON");
  }
}

/**
 * Parses text as strict JSON: no comments, no trailing commas, nothing after the value. Nesting
 * too deep for the parser's recursion is refused on line 1, and more names and values than the agent keeps
 * are `too-large`: a first pass, which keeps nothing, counts them.
 */
function parseStrict(text: string): Node | ConfigRefusal {
  let items = 0;
  const count = () => {
    if (++items > MAX_CONFIG_ITEMS) throw new TooManyItems();
  };
  try {
    visit(
      text,
      {
        onObjectBegin: count,
        onObjectProperty: count,
        onArrayBegin: count,
        onLiteralValue: count,
        onError: (_error, offset) => {
          throw new NotJson(offset);
        },
      },
      STRICT,
    );
    return parseTree(text, [], STRICT) ?? { code: "unsupported-content", line: 1 };
  } catch (error) {
    if (error instanceof TooManyItems) return { code: "too-large" };
    if (error instanceof NotJson) {
      return { code: "unsupported-content", line: lineAt(text, error.offset) };
    }
    if (isStackOverflow(error)) return { code: "unsupported-content", line: 1 };
    throw error;
  }
}

/** The key and value nodes of an object's member. */
function member(property: Node): { key: Node; value: Node } {
  const [key, value] = property.children ?? [];
  if (key === undefined || value === undefined) throw new Error("a member without its value");
  return { key, value };
}

/** Follows `tokens` from `root`, through objects only. */
function locate(root: Node, tokens: readonly string[]): Located {
  let node = root;
  for (const [index, token] of tokens.entries()) {
    if (node.type !== "object") return { kind: "not-object" };
    const matches = (node.children ?? []).filter(
      (property) => member(property).key.value === token,
    );
    if (matches.length > 1) return { kind: "ambiguous" };
    const found = matches[0];
    if (found === undefined) {
      return index === tokens.length - 1
        ? { kind: "missing-leaf", parent: node, key: token }
        : { kind: "missing-parent" };
    }
    node = member(found).value;
  }
  return { kind: "found", node };
}

/** A node's source text. */
const raw = (text: string, node: Node): string =>
  text.slice(node.offset, node.offset + node.length);

const INTEGER_LITERAL = /^-?\d+$/;

/** The value a node holds as `field`'s type, or `undefined` for a wrong type or unsafe integer. */
function scalarOf(text: string, node: Node, field: GameConfigField): FieldValue | undefined {
  switch (field.type) {
    case "string":
      return node.type === "string" ? (node.value as string) : undefined;
    case "boolean":
      return node.type === "boolean" ? (node.value as boolean) : undefined;
    case "integer":
    case "number": {
      if (node.type !== "number") return undefined;
      const source = raw(text, node);
      const value = Number(source);
      if (INTEGER_LITERAL.test(source)) return Number.isSafeInteger(value) ? value : undefined;
      return field.type === "number" && Number.isFinite(value) ? value : undefined;
    }
  }
}

/** True when `value` has `field`'s type: a safe integer, a finite number, a string or a boolean. */
function fitsType(field: GameConfigField, value: FieldValue): boolean {
  switch (field.type) {
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
  }
}

/** What a read finds at `field`'s pointer. */
function readField(doc: JsonConfig, field: GameConfigField): FieldRead {
  const { pointer } = field;
  const located = locate(doc.root, parseGameConfigPointer(pointer));
  switch (located.kind) {
    case "found": {
      const value = scalarOf(doc.text, located.node, field);
      return value === undefined ? { pointer, state: "invalid" } : { pointer, state: "set", value };
    }
    case "missing-leaf":
    case "missing-parent":
      return { pointer, state: "missing" };
    case "not-object":
      return { pointer, state: "invalid" };
    case "ambiguous":
      return { pointer, state: "ambiguous" };
  }
}

/** JSON whitespace, the only text between tokens of strict JSON. */
const isWhitespace = (char: string | undefined): boolean =>
  char === " " || char === "\t" || char === "\n" || char === "\r";

/**
 * The edit that adds `members` to `parent`: after its last member, with that member's leading
 * whitespace and key-value separator, or inside an empty object as `{"key": value}`.
 */
function addMembers(
  text: string,
  parent: Node,
  members: readonly { key: string; value: FieldValue }[],
): Edit {
  const last = parent.children?.at(-1);
  if (last === undefined) {
    const content = members
      .map(({ key, value }) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(", ");
    return { offset: parent.offset + 1, length: 0, content };
  }
  const { key: lastKey, value: lastValue } = member(last);
  const separator = text.slice(lastKey.offset + lastKey.length, lastValue.offset);
  let start = last.offset;
  while (start > 0 && isWhitespace(text[start - 1])) start--;
  const lead = text.slice(start, last.offset);
  const content = members
    .map(({ key, value }) => `,${lead}${JSON.stringify(key)}${separator}${JSON.stringify(value)}`)
    .join("");
  return { offset: last.offset + last.length, length: 0, content };
}

/**
 * True when every value of `after` equals `before`'s byte for byte, except the values at `patched`
 * pointers and members added at their end whose pointers are in `patched`.
 */
function unchangedExcept(
  before: { text: string; node: Node },
  after: { text: string; node: Node },
  path: readonly string[],
  patched: ReadonlySet<string>,
): boolean {
  if (patched.has(formatGameConfigPointer(path))) return true;
  const { node: a } = before;
  const { node: b } = after;
  if (a.type !== b.type) return false;
  if (a.type === "object" || a.type === "array") {
    const aChildren = a.children ?? [];
    const bChildren = b.children ?? [];
    if (bChildren.length < aChildren.length) return false;
    if (a.type === "array" && bChildren.length !== aChildren.length) return false;
    return bChildren.every((bChild, index) => {
      const aChild = aChildren[index];
      if (a.type === "array") {
        if (aChild === undefined) return false;
        const next = [...path, String(index)];
        return unchangedExcept(
          { text: before.text, node: aChild },
          { text: after.text, node: bChild },
          next,
          patched,
        );
      }
      const bMember = member(bChild);
      const next = [...path, bMember.key.value as string];
      if (aChild === undefined) return patched.has(formatGameConfigPointer(next));
      const aMember = member(aChild);
      return (
        aMember.key.value === bMember.key.value &&
        unchangedExcept(
          { text: before.text, node: aMember.value },
          { text: after.text, node: bMember.value },
          next,
          patched,
        )
      );
    });
  }
  return raw(before.text, a) === raw(after.text, b);
}

/** Makes the JSON adapter; tests pass {@link JsonAdapterSteps} to fault its writing step. */
export function createJsonAdapter(steps: JsonAdapterSteps = {}): GameConfigAdapter<JsonConfig> {
  const apply = steps.applyEdits ?? applyEdits;
  return {
    id: "json",
    version: 1,

    parse(bytes) {
      const decoded = decodeConfigText(bytes);
      if (isConfigRefusal(decoded)) return decoded;
      const root = parseStrict(decoded.text);
      if (isConfigRefusal(root)) return root;
      return { format: "json", text: decoded.text, bom: decoded.bom, root };
    },

    read(doc, fields) {
      return fields.map((field) => readField(doc, field));
    },

    patch(doc, set, fields) {
      const edits: Edit[] = [];
      const additions = new Map<Node, { key: string; value: FieldValue }[]>();
      const patchedFields: GameConfigField[] = [];
      for (const [pointer, value] of set) {
        const field = fields.find((candidate) => candidate.pointer === pointer);
        if (field === undefined) return { code: "not-granted" };
        if (field.access === "read") return { code: "read-only" };
        if (!fitsType(field, value)) return { code: "invalid-value" };
        patchedFields.push(field);
        const located = locate(doc.root, parseGameConfigPointer(pointer));
        switch (located.kind) {
          case "ambiguous":
            return { code: "ambiguous" };
          case "not-object":
          case "missing-parent":
            return UNSUPPORTED;
          case "missing-leaf": {
            const list = additions.get(located.parent) ?? [];
            list.push({ key: located.key, value });
            additions.set(located.parent, list);
            break;
          }
          case "found": {
            const { node } = located;
            if (node.type === "object" || node.type === "array") return UNSUPPORTED;
            if (scalarOf(doc.text, node, field) === value) break;
            edits.push({
              offset: node.offset,
              length: node.length,
              content: JSON.stringify(value),
            });
          }
        }
      }
      for (const [parent, members] of additions) edits.push(addMembers(doc.text, parent, members));

      // The self-check (spec FR-8911): the output parses, each patched field reads back as its new
      // value, and every other value is unchanged.
      const text = apply(doc.text, edits);
      const root = parseStrict(text);
      if (isConfigRefusal(root)) return UNSUPPORTED;
      const after: JsonConfig = { format: "json", text, bom: doc.bom, root };
      for (const field of patchedFields) {
        const read = readField(after, field);
        if (read.state !== "set" || read.value !== set.get(field.pointer)) return UNSUPPORTED;
      }
      const patched = new Set(set.keys());
      try {
        const before = { text: doc.text, node: doc.root };
        if (!unchangedExcept(before, { text, node: root }, [], patched)) return UNSUPPORTED;
      } catch (error) {
        // Nesting the parser took but the comparison's own recursion can't.
        if (isStackOverflow(error)) return UNSUPPORTED;
        throw error;
      }
      return encodeConfigText(after);
    },
  };
}

/** The JSON adapter, `json@1`. */
export const jsonAdapter = createJsonAdapter();
