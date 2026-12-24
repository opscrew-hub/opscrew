const KEY_LINE_PLACEHOLDER = "[REDACTED:private-key-line]";
/** The length of a key file's full lines: PEM and PuTTY 64, OpenSSH 70, older tools 76. */
const KEY_LINE_LENGTHS = new Set([64, 70, 76]);
/** How many other lines may stand between a key's lines, as in the log of several processes. */
const LINES_BETWEEN = 3;
/** A longer line holds more than one line of a key and what a tool writes around it. */
const MAX_KEY_TEXT_LINE = 2_000;

/** A run of Base64 long enough to be a key's line. */
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;
/**
 * A line with nothing but Base64 after what a tool writes before it (a path and a line number, a
 * diff's sign, `git blame`'s columns, a quote), and nothing but a quote or a comma after it.
 */
const BASE64_LINE =
  /^(?:.*[:\t)|[-])? *["'`]?([A-Za-z0-9+/]+={0,2})["'`]?(?:[ \t,;][ \t,+;]*)?\r?$/;
/** The last word of a line, when it is Base64. */
const BASE64_WORD = /(?:^|[\s"'`])([A-Za-z0-9+/]+={0,2})["'`]?[ \t,;\]}]*\r?$/;
/** What ends a text in a line of JSON. */
const JSON_TEXT_END = /["'][\]}]{1,8}[ \t,]{0,8}\r?$/;
const KEY_END = /-----END[A-Z0-9 ]*PRIVATE KEY-----|Private-MAC:/;
const WIREGUARD_KEY = /(?:private|preshared)_?key["']?[ \t]*[:=][ \t]*["']?([A-Za-z0-9+/]{43}=)/gi;

/** What stands for a line break or a Base64 character in JSON, a URL or a coloured terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colours start with ESC.
const ESCAPED = /\u001b\[[0-9;]*[A-Za-z]|(?<!\\)\\+[rn/]|%(?:2B|2F|3D|0A|0D|20)/gi;

/** What stands before a value that is not a private key: a checksum, or a public key's name. */
const HARMLESS_BEFORE =
  /(?:sha\d{3}-|h1:|public_?key["']?[ \t]*[:=][ \t]*["'`]?|(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp\d{3}|sk-ssh-ed25519|sk-ecdsa-sha2-nistp256)(?:-cert-v01)?(?:@openssh\.com)?[ \t]+)$/i;
/** The start of an SSH public key: its type's length and name. */
const SSH_PUBLIC_KEY = /^AAAA(?:B3NzaC1|C3NzaC1|E2VjZHNhLXNoYTIt|GnNr|InNr)/;
/**
 * A folder's or file's name made of words and numbers, as Base64 almost never is. Each word and
 * number is taken whole, so a long one is read in one way only.
 */
const NAME_OF_WORDS = /^(?:(?:[A-Z]?[a-z]{2,}(?![a-z])|\d+(?!\d))+|[A-Z]{2,})$/;

/** Letters of both cases and digits, as a run of Base64 this long nearly always has. */
const mixedCase = (run: string) =>
  /[a-z]/.test(run) && /[A-Z]/.test(run) && (/[0-9]/.test(run) || run.endsWith("="));
/** A single word or number, as other lines of a log can be. */
const WORD = /^(?:[A-Z]?[a-z]+|[A-Z]+|\d+)$/;

/** A path with several segments, each made of words. */
function isPath(run: string): boolean {
  const segments = run.split("/").filter((segment) => segment !== "");
  return segments.length > 2 && segments.every((segment) => NAME_OF_WORDS.test(segment));
}

/** Whether the form of `run`, or what stands before it, proves it is no private key. */
function isHarmless(before: string, run: string): boolean {
  return HARMLESS_BEFORE.test(before.slice(-80)) || SSH_PUBLIC_KEY.test(run) || isPath(run);
}

type Span = readonly [start: number, end: number];

/** `text` with {@link ESCAPED} read as what it stands for, and where a position of it was. */
function unescaped(text: string): { view: string; at: (position: number) => number } {
  let view = "";
  let cursor = 0;
  /** After each replaced part: where the view and the text go on. */
  const jumps: Array<readonly [view: number, text: number]> = [];
  for (const match of text.matchAll(ESCAPED)) {
    const [raw] = match;
    view += text.slice(cursor, match.index);
    if (raw.startsWith("\u001b")) view += " ";
    else if (raw.startsWith("%")) view += decodeURIComponent(raw);
    else if (raw.endsWith("/")) view += "/";
    else view += raw.endsWith("n") ? "\n" : "\r";
    cursor = match.index + raw.length;
    jumps.push([view.length, cursor]);
  }
  view += text.slice(cursor);
  let next = 0;
  let from: readonly [number, number] = [0, 0];
  // Asked in rising order only.
  const at = (position: number) => {
    for (let jump = jumps[next]; jump !== undefined && jump[0] <= position; jump = jumps[next]) {
      from = jump;
      next += 1;
    }
    return from[1] + position - from[0];
  };
  return { view, at };
}

/** How many of the plus signs before a line of a diff `run` starts with, by the length left. */
function signs(run: string, fits: (length: number) => boolean): number | undefined {
  const most = /^\+{0,2}/.exec(run)?.[0].length ?? 0;
  for (let n = 0; n <= most; n++) if (fits(run.length - n)) return n;
  return undefined;
}

/** Where a line's only Base64 is, without a diff's sign. */
function aloneIn(line: string): Span | undefined {
  const run = line.length > MAX_KEY_TEXT_LINE ? undefined : BASE64_LINE.exec(line)?.[1];
  if (run === undefined) return undefined;
  const start = line.lastIndexOf(run);
  const skip = signs(run, (length) => length % 4 === 0) ?? (run.startsWith("+") ? 1 : 0);
  return skip === run.length ? undefined : [start + skip, start + run.length];
}

/** What stands before a line's value, digits alike, so that two lines of one log have the same. */
const shapeOf = (before: string) => before.replace(/\d/g, "0");

/** The last word of `line` when what stands before it looks like `shape`. */
function wordAfter(line: string, shape: string): Span | undefined {
  const run = line.length > MAX_KEY_TEXT_LINE ? undefined : BASE64_WORD.exec(line)?.[1];
  if (run === undefined) return undefined;
  const start = line.lastIndexOf(run);
  return shapeOf(line.slice(0, start)) === shape ? [start, start + run.length] : undefined;
}

/** The spans of `line` that are a key's by themselves. */
function keySpans(line: string): Span[] {
  const spans: Span[] = [];
  for (const match of line.matchAll(WIREGUARD_KEY)) {
    const end = match.index + match[0].length;
    spans.push([end - (match[1] as string).length, end]);
  }
  if (spans.length > 0) return spans;
  const only = aloneIn(line);
  if (only !== undefined) {
    const run = line.slice(...only);
    const long = run.length >= 40 && run.length <= 76 && run.length % 4 === 0 && mixedCase(run);
    if (long && !isHarmless(line.slice(0, only[0]), run)) return [only];
  }
  for (const match of line.matchAll(BASE64_RUN)) {
    const [run] = match;
    const skip = signs(run, (length) => KEY_LINE_LENGTHS.has(length));
    if (skip === undefined || !mixedCase(run)) continue;
    if (isHarmless(line.slice(Math.max(0, match.index - 80), match.index), run.slice(skip))) {
      continue;
    }
    spans.push([match.index + skip, match.index + run.length]);
  }
  return spans;
}

/** A line of a key file that is not Base64. */
const KEY_HEADER =
  /^\s*(?:Proc-Type|DEK-Info|Encryption|Comment|Public-Lines|Private-Lines|Key-Derivation|Argon2-\w+): /;

/** A run of Base64 long enough to be a key's, right after its first line or another line of it. */
const RUN_AFTER_KEY = /[A-Za-z0-9+/]{32,}={0,2}/g;

/** Whether a line after a key's first one holds a part of the key, whatever stands around it. */
function holdsKeyPart(line: string, near: boolean): boolean {
  for (const { 0: run, index } of line.matchAll(RUN_AFTER_KEY)) {
    if (run.length < 40 && !near) continue;
    if (mixedCase(run) && !isHarmless(line.slice(Math.max(0, index - 80), index), run)) return true;
  }
  return false;
}

/**
 * How many of `lines` from `from` on, a key's first line, are the key's: those after it that are
 * only Base64, hold a long run of it, or are a header of a key file. For a key whose last line is
 * missing.
 */
export function keyLineCount(lines: readonly string[], from = 0): number {
  /** What a line is to a key: a full line, its short last one, a header, or nothing of it. */
  const kindOf = (line: string, near: boolean) => {
    if (KEY_HEADER.test(line)) return "header";
    if (line.trim() === "") return "blank";
    let kind = "other";
    for (const part of unescaped(line).view.split("\n")) {
      if (holdsKeyPart(part, near)) return "full";
      const span = aloneIn(part.replace(JSON_TEXT_END, ""));
      if (span === undefined) continue;
      const run = part.slice(...span);
      if (run.length >= 40 || (near && run.length >= 32 && !NAME_OF_WORDS.test(run))) return "full";
      if (!WORD.test(run)) kind = "short";
    }
    return kind;
  };
  let count = 1;
  let before = "header";
  for (let i = 1; from + i < lines.length; i++) {
    const kind = kindOf(lines[from + i] as string, before !== "short");
    if (kind === "other" || (kind === "short" && before !== "full")) break;
    if (kind !== "blank") {
      count = i + 1;
      before = kind;
    }
  }
  return count;
}

/**
 * `text` with the lines of a private key masked where its first line is not there: a part of a file,
 * a search result, a diff's hunk, the end of a log. The key rules of `Redactor.redact` start at a
 * key's first line, so use this on their result. A key's lines are known by their form and by the
 * lines around them, also in JSON, a URL or a coloured terminal; a certificate's lines have the same
 * form and are masked too. What its form proves to be something else (a checksum, a public key, a
 * path) stays. The text keeps its lines.
 */
export function redactKeyLines(text: string): string {
  const { view, at } = unescaped(text);
  if (!KEY_END.test(view) && !/[A-Za-z0-9+/]{40}/.test(view)) return text;
  const lines = view.split("\n");
  const spans: Span[][] = lines.map(keySpans);
  /** The short last line of a key: masked beside the key's other lines, or a few lines away. */
  const lastLine = (index: number, shape: string, near: boolean): boolean => {
    const line = lines[index] as string;
    const span = aloneIn(line) ?? wordAfter(line, shape);
    if (span === undefined || spans[index]?.length !== 0) return false;
    const run = line.slice(...span);
    if (near ? WORD.test(run) : !mixedCase(run) || isHarmless(line.slice(0, span[0]), run)) {
      return false;
    }
    spans[index] = [span];
    return true;
  };
  let last: { index: number; shape: string } | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const own = spans[i]?.at(-1);
    if (own !== undefined) {
      const full = own[1] - own[0] >= 64;
      last = full ? { index: i, shape: shapeOf(line.slice(0, own[0])) } : undefined;
    } else if (last !== undefined && i - last.index <= LINES_BETWEEN + 1) {
      if (lastLine(i, last.shape, i === last.index + 1)) {
        const [start, end] = spans[i]?.[0] ?? [0, 0];
        last = end - start >= 64 ? { index: i, shape: last.shape } : undefined;
      }
    }
    const end = KEY_END.exec(line);
    if (end === null) continue;
    const shape = shapeOf(line.slice(0, end.index));
    for (let back = 1; back <= LINES_BETWEEN + 1 && back <= i; back++) {
      if (spans[i - back]?.length !== 0 || lastLine(i - back, shape, back === 1)) break;
    }
    last = undefined;
  }
  let out = "";
  let cursor = 0;
  let offset = 0;
  lines.forEach((line, i) => {
    for (const [start, end] of spans[i] ?? []) {
      const from = at(offset + start);
      out += text.slice(cursor, from) + KEY_LINE_PLACEHOLDER;
      cursor = at(offset + end);
    }
    offset += line.length + 1;
  });
  return out + text.slice(cursor);
}

/** {@link redactKeyLines} on texts that follow each other, such as a log's lines or a patch's. */
export function redactKeyLinesIn(texts: readonly string[]): string[] {
  const lines = redactKeyLines(texts.join("\n")).split("\n");
  let next = 0;
  return texts.map((text) => {
    const start = next;
    next += text.split("\n").length;
    return lines.slice(start, next).join("\n");
  });
}

/**
 * What a command said, masked whole: `redact` (normally `Redactor.redact`), then
 * {@link redactKeyLines}. Take a line of it only afterwards: a line of a key alone looks like any
 * other text.
 */
export function redactOutput(text: string, redact: (text: string) => string): string {
  return redactKeyLines(redact(text));
}
