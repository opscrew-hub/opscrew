/**
 * The XML adapter (spec FR-8962, plan.md D10): attributes and the text of elements that hold
 * nothing else, by their path from the root. It is a scanner of tags, attributes, text and
 * comments, which checks that the document is well formed and keeps every byte it doesn't change.
 *
 * It refuses, with the line: a DOCTYPE, an entity it doesn't know, a processing instruction other
 * than the XML declaration, an encoding other than UTF-8, an attribute given twice, and tags that
 * don't match. It keeps CDATA and mixed content, and places no value in them.
 */
import { type ConfigRefusal, type GameConfigAdapter, ItemList } from "./adapter";
import { valueFromText } from "./lines";
import { parseGameConfigPointer } from "./pointer";
import {
  type Mark,
  refuseAt,
  type Scan,
  type SpanDoc,
  type SpanSpot,
  spanAdapter,
  trimmed,
} from "./spans";
import { isSecretConfigName } from "./values";

// ---------------------------------------------------------------------------------------------
// The pointer.
// ---------------------------------------------------------------------------------------------

/** One element step of a pointer: the element's name, and the attribute that picks it. */
interface XmlStep {
  readonly element: string;
  readonly where?: { readonly attribute: string; readonly value: string };
}

/** What a pointer names: an element's text, or with `attribute` that attribute's value. */
export interface XmlPath {
  readonly steps: readonly XmlStep[];
  readonly attribute?: string;
}

const ELEMENT_STEP = /^([A-Za-z_][A-Za-z0-9_.:-]*)(?:\[@([A-Za-z_][A-Za-z0-9_.:-]*)=([^[\]]+)\])?$/;
const ATTRIBUTE_STEP = /^@([A-Za-z_][A-Za-z0-9_.:-]*)$/;

/**
 * Reads a pointer's tokens, or `undefined` when they aren't an XML path: the same as
 * `@opscrew/plan-schema`'s `parseGameConfigXmlTokens`, which a test compares it with.
 */
export function parseXmlTokens(tokens: readonly string[]): XmlPath | undefined {
  const attribute = ATTRIBUTE_STEP.exec(tokens[tokens.length - 1] ?? "")?.[1];
  const elements = attribute === undefined ? tokens : tokens.slice(0, -1);
  const steps: XmlStep[] = [];
  for (const token of elements) {
    const [, element, by, value] = ELEMENT_STEP.exec(token) ?? [];
    if (element === undefined) return undefined;
    steps.push({
      element,
      ...(by !== undefined && value !== undefined ? { where: { attribute: by, value } } : {}),
    });
  }
  if (steps.length === 0) return undefined;
  return { steps, ...(attribute !== undefined ? { attribute } : {}) };
}

// ---------------------------------------------------------------------------------------------
// The scanner.
// ---------------------------------------------------------------------------------------------

/**
 * A value's place. An attribute's covers its quotes. A text's runs from the `>` of its element's
 * start tag to the end of the end tag, or is the ` />` of an empty one; `inner` is the text in it,
 * without the white space around it.
 */
interface XmlValue extends Mark {
  readonly attribute: boolean;
  readonly inner?: { readonly start: number; readonly end: number; readonly padded: boolean };
  readonly element: string;
}

export interface XmlElement {
  readonly name: string;
  readonly attributes: Map<string, XmlValue>;
  readonly children: XmlElement[];
  /** The element's text, when it holds nothing else. */
  text?: XmlValue;
}

export interface XmlScan extends Scan {
  readonly root: XmlElement;
}

const DECLARATION =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"utf-8"|'utf-8'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/i;
const NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const ATTRIBUTE = /[ \t\r\n]+([A-Za-z_][A-Za-z0-9_.:-]*)[ \t\r\n]*=[ \t\r\n]*(?=["'])/y;
const TAG_END = /[ \t\r\n]*(\/?)>/y;
const ENTITY = /&(?:(amp|lt|gt|quot|apos)|#([0-9]{1,7})|#x([0-9A-Fa-f]{1,6}));/y;
/** The characters XML 1.0 doesn't allow anywhere, not even as `&#n;`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|\p{Cs}/u;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** `raw` with its entities resolved, or the offset in it of one that isn't known. */
function unescapeXml(raw: string): string | { bad: number } {
  let out = "";
  for (let at = 0; at < raw.length; ) {
    const amp = raw.indexOf("&", at);
    if (amp === -1) return out + raw.slice(at);
    ENTITY.lastIndex = amp;
    const [all, name, decimal, hex] = ENTITY.exec(raw) ?? [];
    const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? "", 16);
    const char = ENTITIES[name ?? ""] ?? (code <= 0x10ffff ? String.fromCodePoint(code) : "");
    if (all === undefined || char === "" || NOT_XML.test(char)) return { bad: amp };
    out += raw.slice(at, amp) + char;
    at = amp + all.length;
  }
  return out;
}

/** `text` as an attribute's value in `quote`, or as an element's text without one. */
const escapeXml = (text: string, quote = ""): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/["']/g, (mark) => (mark !== quote ? mark : mark === '"' ? "&quot;" : "&apos;"));

function scan(text: string): XmlScan | ConfigRefusal {
  const refuse = (at: number) => refuseAt(text, at);
  const illegal = NOT_XML.exec(text);
  if (illegal !== null) return refuse(illegal.index);
  const marks: Mark[] = new ItemList();
  const stack: { element: XmlElement; textOnly: boolean; bodyStart: number }[] = [];
  let root: XmlElement | undefined;
  let at = 0;
  if (/^<\?xml\s/.test(text)) {
    const declaration = DECLARATION.exec(text)?.[0];
    if (declaration === undefined) return refuse(0);
    marks.push({ id: "declaration", start: 0, end: declaration.length });
    at = declaration.length;
  }
  while (at < text.length) {
    const parent = stack[stack.length - 1];
    if (text[at] !== "<") {
      const lt = text.indexOf("<", at);
      const end = lt === -1 ? text.length : lt;
      const run = text.slice(at, end);
      const content = trimmed(text, at, end);
      if (content.start < content.end) {
        const cdataEnd = run.indexOf("]]>");
        const unescaped = unescapeXml(run);
        if (parent === undefined) return refuse(content.start);
        if (cdataEnd !== -1) return refuse(at + cdataEnd);
        if (typeof unescaped !== "string") return refuse(at + unescaped.bad);
        // An element's whole text is one mark with its end tag, below.
        if (!parent.textOnly || !text.startsWith("</", end)) {
          marks.push({ id: "mixed text", start: at, end });
        }
      }
      at = end;
      continue;
    }
    if (text.startsWith("<!--", at)) {
      const dashes = text.indexOf("--", at + 4);
      if (dashes === -1 || text[dashes + 2] !== ">") return refuse(dashes === -1 ? at : dashes);
      marks.push({ id: "comment", start: at, end: dashes + 3 });
      if (parent) parent.textOnly = false;
      at = dashes + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", at)) {
      const close = text.indexOf("]]>", at);
      if (parent === undefined || close === -1) return refuse(at);
      marks.push({ id: "cdata", start: at, end: close + 3 });
      parent.textOnly = false;
      at = close + 3;
      continue;
    }
    if (text.startsWith("</", at)) {
      NAME.lastIndex = at + 2;
      const name = NAME.exec(text)?.[0];
      if (parent === undefined || name !== parent.element.name) return refuse(at);
      TAG_END.lastIndex = NAME.lastIndex;
      if (TAG_END.exec(text)?.[1] !== "") return refuse(at);
      const end = TAG_END.lastIndex;
      if (parent.textOnly) {
        const inner = trimmed(text, parent.bodyStart, at);
        const padded = inner.end - inner.start !== at - parent.bodyStart;
        const value: XmlValue = {
          id: `text of ${name}`,
          start: parent.bodyStart - 1,
          end,
          attribute: false,
          element: name,
          inner: { ...inner, padded },
        };
        marks.push(value);
        parent.element.text = value;
      } else {
        marks.push({ id: `end of ${name}`, start: at, end });
      }
      stack.pop();
      at = end;
      continue;
    }
    // A start tag: anything else, a DOCTYPE or a processing instruction, has no name here.
    NAME.lastIndex = at + 1;
    const name = NAME.exec(text)?.[0];
    if (name === undefined || (parent === undefined && root !== undefined)) return refuse(at);
    marks.push({ id: `element ${name}`, start: at, end: NAME.lastIndex });
    const element: XmlElement = { name, attributes: new Map(), children: [] };
    if (parent) {
      parent.element.children.push(element);
      parent.textOnly = false;
    } else {
      root = element;
    }
    at = NAME.lastIndex;
    for (;;) {
      ATTRIBUTE.lastIndex = at;
      const [all, attribute] = ATTRIBUTE.exec(text) ?? [];
      if (all === undefined || attribute === undefined) break;
      const start = at + all.length;
      const close = text.indexOf(text[start] ?? "", start + 1);
      const raw = text.slice(start + 1, close);
      if (close === -1 || element.attributes.has(attribute)) return refuse(start);
      const unescaped = unescapeXml(raw);
      const bad = typeof unescaped === "string" ? raw.indexOf("<") : unescaped.bad;
      if (bad !== -1) return refuse(start + 1 + bad);
      const value: XmlValue = {
        id: "value",
        start,
        end: close + 1,
        attribute: true,
        element: name,
        inner: { start: start + 1, end: close, padded: false },
      };
      marks.push({ id: `attribute ${attribute}`, start: at, end: start }, value);
      element.attributes.set(attribute, value);
      at = close + 1;
    }
    TAG_END.lastIndex = at;
    const close = TAG_END.exec(text);
    if (close === null) return refuse(at);
    const end = TAG_END.lastIndex;
    if (close[1] === "/") {
      const value = { id: `text of ${name}`, start: at, end, attribute: false, element: name };
      marks.push(value);
      element.text = value;
    } else {
      stack.push({ element, textOnly: true, bodyStart: end });
    }
    at = end;
  }
  if (root === undefined || stack.length > 0) return refuse(text.length);
  return { marks, root };
}

// ---------------------------------------------------------------------------------------------
// One value.
// ---------------------------------------------------------------------------------------------

export function plainText(text: string, value: XmlValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.inner === undefined) return "";
  const plain = unescapeXml(text.slice(value.inner.start, value.inner.end));
  return typeof plain === "string" ? plain : undefined;
}

/** Attributes and child elements that say what an element is about. */
const NAMING =
  /^(?:name|key|id|title|label|caption|type|kind|property|setting|option|field|variable|var|param|parameter)$/i;

/** Words that say how a server is listed, or what a plain element holds, as often as a secret. */
const NOT_ALWAYS_SECRET = /^(?:private|keys?|session|auth)$/i;
/** The longest text checked for a secret's name; a longer single word counts as one. */
const MAX_NAME = 1024;

/**
 * True when the file itself names `element`, or something next to `read` in it, as a secret:
 * `<property name="ServerPassword" value="…"/>`, say, reached without a selector. What a naming
 * attribute or child holds may have spaces (`Server Password`); any other attribute counts when it
 * holds a single word, so a sentence for players isn't taken for a name, and there and in a `type`
 * or `kind` the words of {@link NOT_ALWAYS_SECRET} alone don't count. The root's own `name` is the
 * server's title in most games, not a setting's.
 */
function namesSecret(text: string, element: XmlElement, read: XmlValue, isRoot: boolean): boolean {
  const secret = (name: string, value: XmlValue | undefined, naming: boolean): boolean => {
    if (value === undefined || value === read || (isRoot && /^name$/i.test(name))) return false;
    const plain = plainText(text, value)?.trim() ?? "";
    if (!(naming ? /^[\w.:/ -]+$/ : /^[\w.:/-]+$/).test(plain)) return false;
    if ((!naming || /^(?:type|kind)$/i.test(name)) && NOT_ALWAYS_SECRET.test(plain)) return false;
    return plain.length > MAX_NAME || isSecretConfigName(plain);
  };
  for (const [name, value] of element.attributes) {
    if (secret(name, value, NAMING.test(name))) return true;
  }
  return element.children.some(
    ({ name, text: value }) => NAMING.test(name) && secret(name, value, true),
  );
}

function locate(text: string, { root }: XmlScan, pointer: string): SpanSpot<XmlValue> {
  const path = parseXmlTokens(parseGameConfigPointer(pointer));
  if (path === undefined) {
    throw new Error(`"${pointer}" is not an XML pointer: use /<element>/<element>/@<attribute>.`);
  }
  let candidates: readonly XmlElement[] = [root];
  const elements: XmlElement[] = [];
  for (const { element: name, where } of path.steps) {
    const matches = candidates.filter(
      (element) =>
        element.name === name &&
        (where === undefined ||
          plainText(text, element.attributes.get(where.attribute)) === where.value),
    );
    if (matches.length > 1) return { kind: "ambiguous" };
    const [only] = matches;
    if (only === undefined) return { kind: "missing" };
    elements.push(only);
    candidates = only.children;
  }
  const last = elements[elements.length - 1] ?? root;
  const value = path.attribute === undefined ? last.text : last.attributes.get(path.attribute);
  if (value === undefined) return { kind: path.attribute === undefined ? "opaque" : "missing" };
  if (elements.some((element) => namesSecret(text, element, value, element === root))) {
    return { kind: "sensitive" };
  }
  // A value of several lines is more than one setting's, or a quote someone left out.
  const { start, end } = value.inner ?? value;
  if (text.slice(start, end).includes("\n")) return { kind: "opaque" };
  return { kind: "found", value };
}

/** The adapter of XML files, `xml@1`. It adds no missing attribute or element. */
export const xmlAdapter: GameConfigAdapter<SpanDoc<XmlScan>> = spanAdapter<XmlScan, XmlValue>({
  id: "xml",
  version: 1,
  scan,
  locate,
  read(text, value, field) {
    const plain = plainText(text, value);
    // Whether a game keeps the white space around a text is its own choice, so that isn't guessed.
    if (plain === undefined || (field.type === "string" && value.inner?.padded)) {
      return { state: "invalid" };
    }
    return valueFromText(field, plain);
  },
  write(text, _scan, value, _field, plain) {
    if (value === undefined || NOT_XML.test(plain)) return undefined;
    const { inner } = value;
    if (!value.attribute && plain !== plain.trim()) return undefined;
    if (inner !== undefined) {
      const before = text.slice(value.start, inner.start);
      const after = text.slice(inner.end, value.end);
      return `${before}${escapeXml(plain, value.attribute ? before : "")}${after}`;
    }
    return plain === ""
      ? text.slice(value.start, value.end)
      : `>${escapeXml(plain)}</${value.element}>`;
  },
});
