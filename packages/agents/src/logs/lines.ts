/**
 * The lines `logs` returns (data-model.md "Log lines"): the ones read, then, when following, the
 * new ones as they arrive until the caller's signal aborts or it stops iterating.
 */

import { maskStartSecrets, type Redactor, redactKeyLinesIn } from "@opscrew/core";

/** One line of the app's logs. `text` has passed the redactor. */
export interface LogLine {
  /** When it was logged: Docker's timestamp (RFC 3339, UTC), or a deploy run's creation. */
  time: string;
  /** Its part: `app`, a worker, a cron job, a service, `edge`; `deploy` for a site's runs. */
  service: string;
  stream: "stdout" | "stderr" | "edge";
  text: string;
}

/** The most non-ASCII characters of a value that {@link addSplitLiterals} reads. */
const MOST_SPLITS = 256;

/**
 * Registers each known value again with one of its non-ASCII characters read as U+FFFD: Docker can
 * split a long line inside such a character. A value with over {@link MOST_SPLITS} of them is left
 * as it is: each would be one more text as long as the value.
 */
export function addSplitLiterals(redactor: Redactor): void {
  for (const [literal, placeholder] of redactor.literalsByLength()) {
    if (literal.includes("\uFFFD")) continue;
    const label = placeholder.slice("[REDACTED:".length, -1);
    const matches = [...literal.matchAll(/[\u{80}-\u{10ffff}]/gu)];
    if (matches.length > MOST_SPLITS) continue;
    for (const match of matches) {
      const after = match.index + match[0].length;
      const split = `${literal.slice(0, match.index)}\uFFFD${literal.slice(after)}`;
      // Eight units with an emoji become seven, which is too short for `addLiteral`.
      if (split.length < 8) redactor.addName(split, label);
      else redactor.addLiteral(split, label);
    }
  }
}

/** What a server's own log program writes after a line it cut short. */
export const CUT_SHORT = " [cut by OpsCrew]";

/**
 * `text`, a line cut short, without what the cut may have left of a secret: its last word, and the
 * start of a known value, which can hold spaces. A secret cut there matches no value or pattern.
 */
export function withoutOpenEnd(text: string, redactor: Redactor): string {
  if (!text.endsWith(CUT_SHORT)) return text;
  let body = text.slice(0, -CUT_SHORT.length).replace(/[^\s"'`,;{}()<>|]+$/u, "");
  for (const [literal] of redactor.literalsByLength()) {
    for (let length = literal.length - 1; length >= 4; length--) {
      if (!body.endsWith(literal.slice(0, length))) continue;
      body = body.slice(0, -length);
      break;
    }
  }
  return `${body}${CUT_SHORT}`;
}

/**
 * A line of `service` without the secrets among a game's start parameters: LinuxGSM or a game can
 * print its start command. Only the parts that run a game (`games`, from `gameServices`) print
 * one, so a database's lines stay whole. In a game's, everything after such a parameter goes, a
 * harmless port too: quoting makes the secret's end a guess, and hiding too much is the safe side.
 */
export function gameLineText(games: ReadonlySet<string>, service: string, line: string): string {
  return games.has(service) ? maskStartSecrets(line) : line;
}

/**
 * `lines` with each text redacted, and the lines of a key the app printed over several masked too,
 * also when the lines read start inside it.
 */
export function maskedLines(
  lines: readonly LogLine[],
  redact: (text: string) => string,
): LogLine[] {
  const texts = redactKeyLinesIn(lines.map((line) => redact(line.text)));
  return lines.map((line, i) => ({ ...line, text: texts[i] ?? "" }));
}

/** {@link maskedLines} for lines that arrive one at a time. */
export function lineMasker(redact: (text: string) => string): (line: LogLine) => LogLine {
  let before = "";
  return (line) => {
    const text = redact(line.text);
    const shown = redactKeyLinesIn([before, text])[1] ?? "";
    before = text;
    return { ...line, text: shown };
  };
}

/** One line as `opscrew logs` shows it: `<time> <service> <text>`. */
export function lineText(line: LogLine): string {
  return `${line.time} ${line.service} ${line.text}`;
}

/** What `readLogs` returns: its first line, then the lines when iterated. */
export interface LogRead extends AsyncIterable<LogLine> {
  /**
   * The first line to show: how far back the lines go, or why the host keeps none. Redacted.
   */
  readonly first: string;
}

/** Follows new lines, each to `push`, until `signal` aborts; resolves when nothing more comes. */
export type Follow = (push: (line: LogLine) => void, signal: AbortSignal) => Promise<void>;

/** Lines pushed by a follow, waited for by the iterator; ended by the follow or its stop. */
class LineQueue implements AsyncIterable<LogLine> {
  readonly #lines: LogLine[] = [];
  #ended = false;
  #error: unknown;
  #wake: (() => void) | undefined;

  push(line: LogLine): void {
    if (this.#ended) return;
    this.#lines.push(line);
    this.#wakeUp();
  }

  end(error?: unknown): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error;
    this.#wakeUp();
  }

  #wakeUp(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<LogLine> {
    for (;;) {
      const line = this.#lines.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (this.#ended) {
        if (this.#error !== undefined) throw this.#error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
    }
  }
}

/**
 * `past`, then what `follow` pushes until `signal` aborts or the caller stops iterating; the
 * iteration ends only once the follow has settled.
 */
async function* linesOf(
  past: readonly LogLine[],
  follow: Follow | undefined,
  signal: AbortSignal | undefined,
): AsyncGenerator<LogLine> {
  yield* past;
  if (follow === undefined || signal?.aborted === true) return;
  const stop = new AbortController();
  const queue = new LineQueue();
  const onAbort = () => stop.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  stop.signal.addEventListener("abort", () => queue.end(), { once: true });
  const settled = follow((line) => queue.push(line), stop.signal).then(
    () => queue.end(),
    (error: unknown) => queue.end(stop.signal.aborted ? undefined : error),
  );
  try {
    yield* queue;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // A caller that stops iterating stops the follow too (ssh, the runner, the polling, the
    // Worker's tail), and the iteration ends once the follow has: its cleanup is done.
    stop.abort();
    await settled;
  }
}

/** A {@link LogRead} of `first` and `past`, then what `follow` pushes until `signal` aborts. */
export function logRead(
  first: string,
  past: readonly LogLine[],
  follow?: Follow,
  signal?: AbortSignal,
): LogRead {
  return { first, [Symbol.asyncIterator]: () => linesOf(past, follow, signal) };
}
