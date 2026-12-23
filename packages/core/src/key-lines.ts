const KEY_LINE_PLACEHOLDER = "[REDACTED:private-key-line]";
/** The length of a key file's full lines: PEM and PuTTY 64, OpenSSH 70, older tools 76. */
const KEY_LINE_LENGTHS = new Set([64, 70, 76]);
/** A run of Base64 long enough to be a key's line. */
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;
/**
 * A line with nothing but Base64 after what a tool writes before it (a path and a line number, a
 * diff's sign, `git blame`'s columns, a quote), and nothing but a quote or a comma after it.
 */
const BASE64_LINE = /^(?:.*[:\t)|-])?[ \t]*["'`]?([A-Za-z0-9+/]+={0,2})(?:\\n)?["'`]?[ \t,+;]*\r?$/;
/** A longer line holds more than one line of a key and what a tool writes around it. */
const MAX_KEY_TEXT_LINE = 2_000;
const KEY_END = /-----END[A-Z0-9 ]*PRIVATE KEY-----|Private-MAC:/;

/** How many characters at the start of `run` a diff's signs or the `n` of a `\\n` can be. */
function beforeKey(run: string, previous: string | undefined): number[] {
  if (previous === "\\" && run.startsWith("n")) return [1];
  return run.startsWith("++") ? [0, 1, 2] : run.startsWith("+") ? [0, 1] : [0];
}

const mixedCase = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/**
 * `text` with the lines of a private key masked where its first line is not there: a part of a file,
 * a search result, a diff's hunk, the end of a log. The key rules of `Redactor.redact` start
 * at a key's first line, so use this on their result. It masks Base64 of a key line's length, a line
 * that holds only a long run of it, and the short last line after such a line or before the key's
 * end. A certificate's lines look the same and are masked too. The text keeps its lines. A key's
 * last line shorter than 40 characters with no other line of it beside it can't be told from
 * ordinary text and stays.
 */
export function redactKeyLines(text: string): string {
  if (!KEY_END.test(text) && !/[A-Za-z0-9+/]{40}/.test(text)) return text;
  const lines = text.split("\n");
  /** Where a line's only Base64 starts and ends. */
  const alone = (line: string): [number, number] | undefined => {
    const run = line.length > MAX_KEY_TEXT_LINE ? undefined : BASE64_LINE.exec(line)?.[1];
    if (run === undefined) return undefined;
    const start = line.lastIndexOf(run);
    if (/sha\d{3}-$/.test(line.slice(0, start))) return undefined;
    const before = beforeKey(run, line[start - 1]);
    const skip = before.find((n) => (run.length - n) % 4 === 0) ?? (before.at(-1) as number);
    if (skip === run.length) return undefined;
    return [start + skip, start + run.length];
  };
  const maskAt = (index: number, [start, end]: [number, number]) => {
    const line = lines[index] as string;
    lines[index] = line.slice(0, start) + KEY_LINE_PLACEHOLDER + line.slice(end);
  };
  let afterKeyLine = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const only = alone(line);
    const length = only === undefined ? 0 : only[1] - only[0];
    const long = only !== undefined && length >= 40 && length <= 76 && length % 4 === 0;
    const endsHere = KEY_END.test(lines[i + 1] ?? "");
    if (
      only !== undefined &&
      (afterKeyLine || endsHere || (long && mixedCase(line.slice(...only))))
    ) {
      maskAt(i, only);
      // Only a full line has another one after it.
      afterKeyLine = length >= 64;
      continue;
    }
    const masked = line.replace(BASE64_RUN, (run, offset: number) => {
      const skip = beforeKey(run, line[offset - 1]).find((n) =>
        KEY_LINE_LENGTHS.has(run.length - n),
      );
      if (skip === undefined || !mixedCase(run)) return run;
      return run.slice(0, skip) + KEY_LINE_PLACEHOLDER;
    });
    afterKeyLine = masked !== line;
    lines[i] = masked;
  }
  return lines.join("\n");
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
