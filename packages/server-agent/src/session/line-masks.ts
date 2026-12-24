/**
 * The masking of one container's log lines that follow each other. A private key printed over
 * several lines has its start in one line and the rest in others, so a line is masked by its form
 * and by the lines of the same stream before it. No line waits for the ones after it.
 */
import { redactKeyLinesIn } from "@opscrew/core/key-lines";
import type { LogLine } from "../docker/api";

/** How many lines before a line decide with it: a key's short last line may come that late. */
const LINES_BEFORE = 4;
/** How much of the end of a line before is kept. */
const KEPT_CHARACTERS = 2_000;

export class LineMasks {
  /** Each stream's last lines: redacted, a key's lines as they were, or not redacted yet. */
  private readonly before: Record<LogLine["stream"], (string | LogLine)[]> = {
    stdout: [],
    stderr: [],
  };

  constructor(private readonly redact: (line: LogLine) => string) {}

  /** The lines read at once, masked. */
  tail(lines: readonly LogLine[]): LogLine[] {
    const texts = lines.map(this.redact);
    for (const stream of ["stdout", "stderr"] as const) {
      const at = [...lines.keys()].filter((i) => lines[i]?.stream === stream);
      const own = at.map((i) => texts[i] ?? "");
      redactKeyLinesIn(own).forEach((text, n) => {
        texts[at[n] ?? 0] = text;
      });
      for (const text of own.slice(-LINES_BEFORE)) this.keep(stream, text.slice(-KEPT_CHARACTERS));
    }
    return lines.map(({ stream, ts }, i) => ({ stream, ts, text: texts[i] ?? "" }));
  }

  /** The next line's text, masked. */
  next(line: LogLine): string {
    const text = this.redact(line);
    const before = this.before[line.stream].map((kept) =>
      typeof kept === "string" ? kept : this.redact(kept).slice(-KEPT_CHARACTERS),
    );
    const shown = redactKeyLinesIn([...before, text]).at(-1) ?? "";
    this.before[line.stream] = before;
    this.keep(line.stream, text.slice(-KEPT_CHARACTERS));
    return shown;
  }

  /** The next line, which is not sent: redacted only if one that is comes soon after it. */
  skip(line: LogLine): void {
    this.keep(line.stream, line);
  }

  private keep(stream: LogLine["stream"], line: string | LogLine): void {
    const before = this.before[stream];
    before.push(line);
    if (before.length > LINES_BEFORE) before.shift();
  }
}
