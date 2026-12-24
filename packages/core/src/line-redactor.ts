import { keyLineCount, redactKeyLines } from "./key-lines";
import type { Redactor } from "./redact";

/** `placeholder` once for each line of `secret` that has text. */
function eachLine(secret: string, placeholder: string): string {
  return secret.replace(/[^\r\n]+/g, () => placeholder);
}

/** The end of a key, by which a rule for keys knows where it stops. */
const KEY_ENDS = /-----END[A-Z0-9 ]*PRIVATE KEY-----|Private-MAC:/;

/** A line that can be a key's first one. */
const KEY_START = /PRIVATE KEY-----|PuTTY-User-Key-File-/;
/** How far a rule for keys looks for what makes a line a key's first one. */
const KEY_START_CHARACTERS = 500;

/**
 * `text` with each match of `pattern` masked line by line. A key without its last line matches up to
 * the end of the text, so of that only the lines that look like a key's are masked: code that names
 * a key's first line stays readable.
 */
function maskBlocks(text: string, pattern: RegExp, placeholder: string): string {
  return text.replace(pattern, (match) => {
    if (!match.includes("\n")) return match;
    if (KEY_ENDS.test(match)) return eachLine(match, placeholder);
    return maskCutKeys(match, pattern, placeholder);
  });
}

/** `text`, which has no key's last line, with the lines of each key in it masked. */
function maskCutKeys(text: string, pattern: RegExp, placeholder: string): string {
  const lines = text.split("\n");
  let offset = 0;
  /** Up to where the lines belong to the key before. */
  let masked = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const start = offset;
    offset += line.length + 1;
    if (i < masked) {
      lines[i] = eachLine(line, placeholder);
      continue;
    }
    if (!KEY_START.test(line)) continue;
    const at = text.slice(start, start + line.length + KEY_START_CHARACTERS).search(pattern);
    if (at === -1 || at > line.length) continue;
    masked = i + keyLineCount(lines, i);
    lines[i] = line.slice(0, at) + eachLine(line.slice(at), placeholder);
  }
  return redactKeyLines(lines.join("\n"));
}

/**
 * `redactor.redact` for a text whose lines are counted, such as a file a part of which is shown: each
 * line of a secret that spans several (a key, a registered value) becomes the placeholder, so the
 * text keeps its lines.
 */
export function lineRedactor(redactor: Redactor): (text: string) => string {
  return (text) => {
    let out = text;
    for (const [literal, placeholder] of redactor.literalsByLength()) {
      if (out.includes(literal)) out = out.split(literal).join(eachLine(literal, placeholder));
    }
    for (const { rule, pattern } of redactor.rules) {
      // The rules that mask a whole block; a value beside a label is one line.
      if (rule.group !== undefined || rule.validate !== undefined) continue;
      out = maskBlocks(out, pattern, `[REDACTED:${rule.id}]`);
    }
    return redactor.redact(out);
  };
}
