/**
 * The tail-start rule for output read without timestamps. A container runtime keeps a long line as
 * several entries, and a tail counts entries, so it can start inside a line.
 */

/** The bytes of every entry of a long line but its last. */
const ENTRY_BYTES = 16_384;

/** A longer output may have lost its oldest entries to a rotated log. */
const WHOLE_CHARS = 2 * 1024 * 1024;

const LEFT_OUT =
  "[OpsCrew left this line out: it is very long, and only a part of it could be read]";

/**
 * The lines of `text`, the output of a tail of `asked` entries, without those whose start the tail
 * may have cut off. When nothing else is left, a note stands for the newest line.
 */
export function withoutCutFirstLines(text: string, asked: number): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const partsOf = (line: string) =>
    Math.max(1, Math.ceil(Buffer.byteLength(line, "utf8") / ENTRY_BYTES));
  let entries = lines.reduce((sum, line) => sum + partsOf(line), 0);
  const reach = text.length > WHOLE_CHARS ? Math.min(asked, entries) : asked;
  let longestOlder = 0;
  const kept = lines.filter((line) => {
    const cutOff = entries + longestOlder >= reach;
    entries -= partsOf(line);
    longestOlder = Math.max(longestOlder, partsOf(line));
    return !cutOff;
  });
  return kept.length > 0 || lines.length === 0 ? kept : [LEFT_OUT];
}
