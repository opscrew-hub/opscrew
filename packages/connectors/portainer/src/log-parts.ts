/**
 * Whole lines from `docker logs --timestamps`, `docker service logs --raw --timestamps` and the
 * Docker API's `timestamps=1`. Docker keeps a line longer than 16 KiB as several entries: each has
 * the line's timestamp (the same one on every entry), and only the last ends with a newline. So
 * the text reads `<time> <16,384 bytes><time> <16,384 bytes><time> <rest>\n`, and between two
 * entries another stream's, or another Swarm task's, can stand.
 */
import { TRUNCATED_MARKER } from "@opscrew/core";
import type { ContainerLogLine } from "./docker";

/** The bytes of every entry of a long line but its last. */
const PART_BYTES = 16_384;

/** The most characters of unfinished lines held at once; past it, the oldest are left out. */
const HELD_CHARS = 16 * 1024 * 1024;

/**
 * A log file Docker has rotated holds far more than this (OpsCrew's Compose files rotate at 10 MB).
 * A longer log that never rotated can lose its oldest lines without need.
 */
const WHOLE_CHARS = 2 * 1024 * 1024;

/** Shown for a line whose start or end was not read. */
export const LINE_LEFT_OUT =
  "[OpsCrew left this line out: it is very long or not text, and only a part of it could be read; ask for more lines with --tail]";

const TIME = String.raw`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))`;
const LINE_TIME = new RegExp(`^${TIME} ?`);
const INNER_TIME = new RegExp(`${TIME} `, "g");
/** A timestamp in the form Docker always writes: nine digits after the seconds, in UTC. */
const DOCKER_TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z(?= )`;
const DOCKER_TIMES = new RegExp(DOCKER_TIME, "g");
/**
 * Docker's timestamp right after a word: last words without a newline, then the next start's first
 * line. A single `=` counts only after 16 characters, so an app's own `ts=<time>` stays as it is.
 */
const GLUED_TIME = new RegExp(
  `(?<=[A-Za-z0-9_+/-]|[A-Za-z0-9_+/-]{16}=|==)(?=${DOCKER_TIME})`,
  "g",
);

interface Part {
  time: string;
  text: string;
}

/**
 * True when `text` may be an entry Docker filled. A character split between two entries was read
 * as U+FFFD on both sides, each standing for one to three bytes.
 */
function isFull(text: string): boolean {
  if (text.length > PART_BYTES) return false;
  const most = Buffer.byteLength(text, "utf8");
  const least = most - 2 * (text.split("\uFFFD").length - 1);
  return least <= PART_BYTES && most >= PART_BYTES;
}

/** The entries in `text`, which has no newline; `undefined` when it has no Docker timestamp. */
function partsOf(text: string): Part[] | undefined {
  const first = LINE_TIME.exec(text);
  if (first === null) return undefined;
  const parts: Part[] = [];
  let time = first[1] as string;
  let start = first[0].length;
  for (const match of text.matchAll(INNER_TIME)) {
    if (match.index < start) continue;
    const before = text.slice(start, match.index);
    // Any other timestamp is the app's own text.
    if (match[1] !== time && !isFull(before)) continue;
    parts.push({ time, text: before });
    time = match[1] as string;
    start = match.index + match[0].length;
  }
  parts.push({ time, text: text.slice(start) });
  return parts;
}

interface Held {
  stream: ContainerLogLine["stream"];
  time: string;
  /** Each entry's text; none once {@link Held.dropped}. */
  texts: string[];
  chars: number;
  parts: number;
  /** A part of it was not read, or its text went past {@link HELD_CHARS}. */
  dropped: boolean;
}

/** Joins the entries of each line, by stream and timestamp, without the timestamps between them. */
export class LogLineJoiner {
  private readonly held = new Map<string, Held>();
  private heldChars = 0;
  /**
   * The streams whose last text the runner left out: the next line may have begun in it. Only that
   * one is left out, so a line that also began in it and ends later is still shown.
   */
  private readonly cut = new Set<ContainerLogLine["stream"]>();

  /**
   * The line that ends with `text` (one line of Docker's output, without its newline), or none
   * when its last entry is full, since Docker writes one more for the line's end. `undefined` when
   * `text` has no Docker timestamp.
   */
  push(stream: ContainerLogLine["stream"], text: string): ContainerLogLine[] | undefined {
    if (text === TRUNCATED_MARKER.trim()) {
      for (const held of this.held.values()) if (held.stream === stream) this.drop(held);
      this.cut.add(stream);
      return [];
    }
    const parts = partsOf(text);
    if (parts === undefined) return undefined;
    for (const part of parts) this.hold(stream, part);
    const last = parts.at(-1) as Part;
    if (isFull(last.text)) return [];
    const line = this.held.get(keyOf(stream, last.time)) as Held;
    if (this.cut.delete(stream)) this.drop(line);
    return [this.finish(line)];
  }

  /** Docker's output ended: {@link LINE_LEFT_OUT} for each line of `stream` whose end is missing. */
  end(stream: ContainerLogLine["stream"]): ContainerLogLine[] {
    return [...this.held.values()]
      .filter((held) => held.stream === stream)
      .map((held) => {
        this.drop(held);
        return this.finish(held);
      });
  }

  private hold(stream: ContainerLogLine["stream"], { time, text }: Part): void {
    const key = keyOf(stream, time);
    const held = this.held.get(key) ?? {
      stream,
      time,
      texts: [],
      chars: 0,
      parts: 0,
      dropped: false,
    };
    this.held.set(key, held);
    held.parts += 1;
    if (held.dropped) return;
    held.texts.push(text);
    held.chars += text.length;
    this.heldChars += text.length;
    for (const oldest of this.held.values()) {
      if (this.heldChars <= HELD_CHARS) return;
      this.drop(oldest);
    }
  }

  private drop(held: Held): void {
    this.heldChars -= held.chars;
    held.texts = [];
    held.chars = 0;
    held.dropped = true;
  }

  private finish(held: Held): ContainerLogLine {
    this.held.delete(keyOf(held.stream, held.time));
    this.heldChars -= held.chars;
    const { stream, time } = held;
    const text = joined(held.texts).replace(/\r$/, "");
    // Last words without a newline were an entry of their own, before each later start's line.
    const starts = text.match(DOCKER_TIMES)?.filter((start) => start > time).length ?? 0;
    const parts = held.parts + starts;
    const line = held.dropped ? LINE_LEFT_OUT : text.replace(GLUED_TIME, " ");
    return { stream, time, line, ...(parts > 1 && { parts }) };
  }
}

const keyOf = (stream: ContainerLogLine["stream"], time: string) => `${stream} ${time}`;

/**
 * A line's text from its entries'. A character split between two entries becomes one U+FFFD;
 * json-file keeps one for each byte.
 */
function joined(texts: readonly string[]): string {
  return texts
    .map((text, i) => {
      const start = texts[i - 1]?.endsWith("\uFFFD") ? text.replace(/^\uFFFD{1,3}/, "") : text;
      return i < texts.length - 1 ? start.replace(/\uFFFD{1,3}$/, "\uFFFD") : start;
    })
    .join("");
}

/** The lines of `text`, one whole answer of Docker's on `stream`; text without a timestamp is skipped. */
export function joinedLogLines(
  stream: ContainerLogLine["stream"],
  text: string,
): ContainerLogLine[] {
  const joiner = new LogLineJoiner();
  const lines = text.split("\n").flatMap((line) => joiner.push(stream, line) ?? []);
  return [...lines, ...joiner.end(stream)];
}

/** The `--tail` to ask for to show `lines` of them: see {@link withoutCutStart}. */
export const askedFor = (lines: number) => lines + 2;

/**
 * `lines`, oldest first, without those whose start `--tail <asked>` may have cut off: Docker counts
 * entries, so the tail can start inside a line. The entries read after such a line's start are
 * those of the lines as new as it, and of one older line another stream (or Swarm task) was still
 * writing: together `asked` of them. Fewer than `asked` can start inside a line too, when Docker
 * rotated the log or the runner cut the answer (`cut`): then every entry read is counted. When
 * nothing else is left, the newest line is {@link LINE_LEFT_OUT}.
 *
 * Two cases it can't see: a Swarm service whose tasks' logs were each rotated or cut (`--raw`
 * doesn't tell tasks apart, so only the oldest lines of all go), and a `--since` between the starts
 * of two long lines the tail starts inside, since Docker leaves the older one out after the tail.
 */
export function withoutCutStart(
  lines: readonly ContainerLogLine[],
  asked: number,
  cut = false,
): ContainerLogLine[] {
  const sorted = [...lines].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const partsIn = ({ parts = 1 }: ContainerLogLine) => parts;
  let entries = sorted.reduce((sum, line) => sum + partsIn(line), 0);
  // Each entry's timestamp too; a line left out was at least its full entries long.
  const chars = sorted.reduce((sum, line) => {
    const parts = partsIn(line);
    const least = line.line === LINE_LEFT_OUT ? (parts - 1) * PART_BYTES : line.line.length;
    return sum + parts * 32 + least;
  }, 0);
  const reach = cut || chars > WHOLE_CHARS ? Math.min(asked, entries) : asked;
  let longestOlder = 0;
  const kept = sorted.filter((line) => {
    const cutOff = entries + longestOlder >= reach;
    entries -= partsIn(line);
    longestOlder = Math.max(longestOlder, partsIn(line));
    return !cutOff;
  });
  const newest = sorted.at(-1);
  return kept.length > 0 || newest === undefined ? kept : [{ ...newest, line: LINE_LEFT_OUT }];
}
