/** Which text of a file is ciphertext, so that no rule takes it for a secret (feature 116). */
import { encryptedFile, isEncryptedValue } from "@opscrew/core";

/** Where a part of a line starts, and where it ends (exclusive). */
export interface Span {
  start: number;
  end: number;
}

const CANDIDATE = /ENC\[AES256_GCM,[^\]]*\]|encrypted:[A-Za-z0-9+/]+={0,2}/g;

/** The values in `line` that SOPS or dotenvx encrypted. */
export function encryptedSpans(line: string): Span[] {
  return [...line.matchAll(CANDIDATE)]
    .filter(([value]) => isEncryptedValue(value))
    .map(({ 0: value, index }) => ({ start: index, end: index + value.length }));
}

/** What is left of a line whose value is ciphertext: a name, quotes and separators. */
const ONLY_A_NAME = /^[\w\s./"'-]*[:=]?[\s"'`,]*$/;
/** A line the tool wrote about itself in a dotenv file. */
const OWN_FIELD = /^\s*(?:sops_\w+|DOTENV_PUBLIC_KEY\w*)\s*=/;

/**
 * Whether line `line` (from 1) of `text`, the content of the file at `path`, holds nothing but
 * ciphertext, its name, or what the tool that encrypted the file writes about itself.
 */
export function isCiphertextLine(path: string, text: string, line: number): boolean {
  const written = text.split(/\r?\n/)[line - 1] ?? "";
  const spans = encryptedSpans(written);
  if (spans.length > 0) {
    const rest = spans.reduceRight(
      (left, { start, end }) => left.slice(0, start) + left.slice(end),
      written,
    );
    return ONLY_A_NAME.test(rest);
  }
  const file = encryptedFile(path, text);
  if (file === undefined || file.damage !== undefined) return false;
  if (file.format === undefined) return file.plain.length === 0;
  return file.format === "dotenv" && OWN_FIELD.test(written);
}
