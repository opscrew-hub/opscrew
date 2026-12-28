/** Which text of a file is ciphertext, so that no rule takes it for a secret (feature 116). */
import { encryptedFile, isEncryptedValue } from "@opscrew/core";

/** Where a part of a line starts, and where it ends (exclusive). */
export interface Span {
  start: number;
  end: number;
}

const CANDIDATE = /ENC\[AES256_GCM,[^\][]*\]|encrypted:[A-Za-z0-9+/]+={0,2}/g;

/** The values in `line` that SOPS or dotenvx encrypted. */
export function encryptedSpans(line: string): Span[] {
  return [...line.matchAll(CANDIDATE)]
    .filter(([value]) => isEncryptedValue(value))
    .map(({ 0: value, index }) => ({ start: index, end: index + value.length }));
}

/** What is left of a line whose value is ciphertext: a name, quotes and separators. */
const ONLY_A_NAME = /^[\w\s./"'-]*(?:[:=`,][\s"'`,]*)?$/;
/** A line the tool wrote about itself in a dotenv file. */
const OWN_FIELD = /^\s*(?:sops_\w+|DOTENV_PUBLIC_KEY\w*)\s*=/;
/** A line of the text that age and OpenPGP write their bytes as: base64 and nothing else. */
const ARMOR_LINE =
  /^(?:[A-Za-z0-9+/]{4}){0,18}(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)$/;

/**
 * Whether a line (from 1) of `text`, the content of the file at `path`, holds nothing but
 * ciphertext, its name, or what the tool that encrypted the file writes about itself.
 */
export function ciphertextLines(path: string, text: string): (line: number) => boolean {
  const lines = text.split(/\r?\n/);
  const file = encryptedFile(path, text);
  const read = (written: string): boolean => {
    const spans = encryptedSpans(written);
    if (spans.length > 0) {
      const around = [...spans, { start: written.length, end: written.length }];
      const rest = around.map(({ start }, i) => written.slice(spans[i - 1]?.end ?? 0, start));
      return ONLY_A_NAME.test(rest.join(""));
    }
    if (file === undefined || file.damage !== undefined) return false;
    if (file.format === undefined) return ARMOR_LINE.test(written);
    return file.format === "dotenv" && OWN_FIELD.test(written);
  };
  const known = new Map<number, boolean>();
  return (line) => {
    const answer = known.get(line) ?? read(lines[line - 1] ?? "");
    known.set(line, answer);
    return answer;
  };
}
