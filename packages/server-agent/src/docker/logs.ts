import { LIMITS } from "../protocol";

/** One log line, as Docker wrote it with `timestamps=1`. */
export interface LogLine {
  stream: "stdout" | "stderr";
  /** The RFC 3339 time Docker put in front of the line, unchanged. */
  ts: string;
  /** The line without its timestamp and its newline. */
  text: string;
  /**
   * Set when the line passed {@link HELD_BYTES} and its rest was left out: its end may hold the
   * start of a value the cap cut, which the redactor can no longer match.
   */
  capped?: true;
  /** How many parts Docker split the line into, when more than one. */
  parts?: number;
}

/** The multiplexed stream's types (stdin, 0, and Docker's own error, 3, are never lines). */
export const STDOUT = 1;
export const STDERR = 2;

const HEADER_BYTES = 8;

/** One frame of Docker's multiplexed stream: its type and its payload. */
export interface Frame {
  stream: number;
  payload: Buffer;
}

/**
 * Decodes Docker's multiplexed stream (a container without a TTY): frames of an 8-byte header,
 * `[STREAM_TYPE, 0, 0, 0, SIZE1…SIZE4]` with the size big-endian, then the payload. Bytes of a
 * frame not yet whole are kept until the next chunk.
 */
export class FrameDecoder {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): Frame[] {
    this.pending =
      this.pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.pending, chunk]);
    const frames: Frame[] = [];
    let offset = 0;
    while (this.pending.length - offset >= HEADER_BYTES) {
      const size = this.pending.readUInt32BE(offset + 4);
      const end = offset + HEADER_BYTES + size;
      if (end > this.pending.length) break;
      frames.push({
        stream: this.pending[offset] ?? 0,
        payload: this.pending.subarray(offset + HEADER_BYTES, end),
      });
      offset = end;
    }
    this.pending = this.pending.subarray(offset);
    return frames;
  }
}

/**
 * The RFC 3339 time Docker writes in front of each line with `timestamps=1`, then a space: its
 * whole seconds, its fraction and its offset.
 */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** Docker's RFC 3339 time in nanoseconds since the epoch, to order and count lines by it. */
export function tsNanos(ts: string): bigint {
  const match = ts.match(TIMESTAMP);
  if (match === null) return 0n;
  const wholeMs = Date.parse(`${match[1]}${match[3]}`);
  return BigInt(wholeMs) * 1_000_000n + BigInt((match[2] ?? "").slice(0, 9).padEnd(9, "0"));
}

/** How much of one line is held while Docker sends it in parts: twice the message limit. */
const HELD_BYTES = 2 * LIMITS.messageBytes;

/** The fewest bytes of every part of a long line but its last: a split character adds a few. */
const PART_BYTES = 16_384;

/**
 * A log Docker has rotated holds far more than this (OpsCrew's Compose files rotate at 10 MB). A
 * longer log that never rotated can lose its oldest lines without need.
 */
const WHOLE_CHARS = 2 * 1024 * 1024;

const NEWLINE = 0x0a;
const SPACE = 0x20;

/**
 * A line not ended yet: its first part's timestamp, its text's bytes so far, its parts, the bytes
 * of the last one, and the cap.
 */
interface Held {
  ts: string;
  bytes: Buffer;
  parts: number;
  last: number;
  capped?: true;
}

/**
 * A container's lines from its stdout and stderr frames. Docker splits a line longer than 16 KiB
 * into parts, each in a frame of its own with the line's timestamp, and only the last part ends
 * with a newline. A part is held, per stream, and the next parts' text (without their timestamps) is
 * joined to it, so the line is redacted and cut whole, with its first part's timestamp. A line is
 * held up to {@link HELD_BYTES}, cut at a character's start; the rest of it is left out, since no
 * more of it is sent, and the line is marked {@link LogLine.capped}. A container that stops can
 * leave last words without a newline: they end where a line with another timestamp follows.
 */
export class LineJoiner {
  private readonly held = new Map<"stdout" | "stderr", Held>();

  /** The lines `frame` ends, each split into its timestamp and its text. */
  push(frame: Frame): LogLine[] {
    const stream = frame.stream === STDOUT ? "stdout" : "stderr";
    const lines: LogLine[] = [];
    let start = 0;
    for (;;) {
      const end = frame.payload.indexOf(NEWLINE, start);
      const piece = parsePiece(frame.payload.subarray(start, end === -1 ? undefined : end));
      const words = this.held.get(stream);
      if (words !== undefined && words.last < PART_BYTES && piece && piece.ts !== words.ts) {
        this.held.delete(stream);
        lines.push(logLine(stream, words));
      }
      if (end === -1) {
        if (piece !== undefined) this.hold(stream, piece);
        return lines;
      }
      start = end + 1;
      if (piece === undefined) continue;
      const held = this.held.get(stream);
      this.held.delete(stream);
      lines.push(logLine(stream, held === undefined ? joined(piece) : joined(held, piece)));
    }
  }

  /**
   * Docker ended the stream: the lines still held, as they are, but not one whose last part is
   * full, since Docker had more of it to write.
   */
  end(): LogLine[] {
    const lines = [...this.held]
      .filter(([, held]) => held.last < PART_BYTES)
      .map(([stream, held]) => logLine(stream, held));
    this.held.clear();
    return lines;
  }

  private hold(stream: "stdout" | "stderr", piece: Held): void {
    const held = this.held.get(stream);
    this.held.set(stream, held === undefined ? joined(piece) : joined(held, piece));
  }
}

function logLine(stream: "stdout" | "stderr", held: Held): LogLine {
  return {
    stream,
    ts: held.ts,
    text: held.bytes.toString("utf8"),
    ...(held.capped && { capped: true }),
    ...(held.parts > 1 && { parts: held.parts }),
  };
}

/** The `tail` to ask Docker for to give `lines` of them: see {@link withoutCutStart}. */
export const askedFor = (lines: number) => lines + 2;

/**
 * `lines` without those whose start a tail of `asked` may have cut off: Docker counts parts, so the
 * tail can start inside a line. The parts read after such a line's start are those of the lines as
 * new as it, and of one older line the other stream was still writing: together `asked` of them.
 * A rotated log can start inside a line too: then every part read is counted. When nothing else is
 * left, the newest line says that it was left out. It can't see a `since` between the starts of two
 * long lines the tail starts inside: Docker leaves the older one out after the tail.
 */
export function withoutCutStart(lines: readonly LogLine[], asked: number): LogLine[] {
  const partsOf = ({ parts = 1 }: LogLine) => parts;
  let after = lines.reduce((sum, line) => sum + partsOf(line), 0);
  const chars = lines.reduce(
    (sum, line) =>
      sum + partsOf(line) * 32 + Math.max(line.text.length, (partsOf(line) - 1) * PART_BYTES),
    0,
  );
  const reach = chars > WHOLE_CHARS ? Math.min(asked, after) : asked;
  let longestOlder = 0;
  const cut = new Set<LogLine>();
  const byTime = lines.map((line) => ({ line, at: tsNanos(line.ts) }));
  byTime.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const { line } of byTime) {
    if (after + longestOlder >= reach) cut.add(line);
    after -= partsOf(line);
    longestOlder = Math.max(longestOlder, partsOf(line));
  }
  const newest = lines.at(-1);
  if (cut.size < lines.length || newest === undefined) return lines.filter((l) => !cut.has(l));
  const { stream, ts } = newest;
  return [{ stream, ts, text: "[OpsCrew left this line out: only a part of it could be read]" }];
}

/** `<timestamp> <text>` split in two; `undefined` for a piece without Docker's timestamp. */
function parsePiece(piece: Buffer): Held | undefined {
  const space = piece.indexOf(SPACE);
  const ts = (space === -1 ? piece : piece.subarray(0, space)).toString("latin1");
  if (!TIMESTAMP.test(ts)) return undefined;
  const bytes = space === -1 ? Buffer.alloc(0) : piece.subarray(space + 1);
  return { ts, bytes, parts: 1, last: bytes.length };
}

/**
 * `held` then `more`, up to {@link HELD_BYTES}, copied out of the frame. Past the cap, the rest
 * is left out from a character's start, so the line never ends in part of one.
 */
function joined(held: Held, more?: Held): Held {
  const { ts } = held;
  const parts = held.parts + (more?.parts ?? 0);
  const last = more?.last ?? held.last;
  if (held.capped) return { ...held, parts, last };
  const added = Buffer.concat([held.bytes, more?.bytes ?? Buffer.alloc(0)]);
  if (added.length <= HELD_BYTES) return { ts, bytes: added, parts, last };
  let end = HELD_BYTES;
  while (end > 0 && ((added[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { ts, bytes: added.subarray(0, end), parts, last, capped: true };
}
