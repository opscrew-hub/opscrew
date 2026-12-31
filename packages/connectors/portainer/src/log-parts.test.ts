import { describe, expect, it } from "vitest";
import { dockerFrames } from "./__fixtures__/fake-portainer";
import { logLines } from "./docker";
import { joinedLogLines, LINE_LEFT_OUT, LogLineJoiner, withoutCutStart } from "./log-parts";

// As Docker writes them: every entry of a line has the line's own timestamp.
const T1 = "2026-12-26T10:00:00.000000001Z";
const T2 = "2026-12-26T10:00:01.000000002Z";
const T3 = "2026-12-26T10:00:02.000000003Z";
const FULL = 16_384;

/** Docker's answer for `text`, one line of an app logged at `time`: its bytes in 16 KiB entries. */
function entries(time: string, text: string, newline = "\n"): Buffer[] {
  const bytes = Buffer.from(text);
  const out: Buffer[] = [];
  let start = 0;
  for (; bytes.length - start >= FULL; start += FULL) {
    out.push(Buffer.concat([Buffer.from(`${time} `), bytes.subarray(start, start + FULL)]));
  }
  const rest = bytes.subarray(start);
  out.push(Buffer.concat([Buffer.from(`${time} `), rest, Buffer.from(newline)]));
  return out;
}

const plain = (...buffers: Buffer[]) => Buffer.concat(buffers).toString("utf8");
const stdout = (time: string, line: string, parts?: number) => ({
  stream: "stdout" as const,
  time,
  line,
  ...(parts !== undefined && { parts }),
});
const MARK = `${"m".repeat(39)}W`;
/** A line with {@link MARK} over the 16,384th byte. */
const LONG = `${"a".repeat(FULL - 20)}${MARK} end`;

describe("joinedLogLines", () => {
  it("joins a line of two and of four entries without the timestamps between them", () => {
    const four = `${LONG}${"b".repeat(2 * FULL)}${MARK}`;
    const text = plain(...entries(T1, LONG), ...entries(T2, four), ...entries(T3, "short"));
    expect(joinedLogLines("stdout", text)).toEqual([
      stdout(T1, LONG, 2),
      stdout(T2, four, 4),
      stdout(T3, "short"),
    ]);
  });

  it("joins a line that ends with its last full entry", () => {
    const line = "e".repeat(FULL);
    expect(joinedLogLines("stdout", plain(...entries(T1, line)))).toEqual([stdout(T1, line, 2)]);
  });

  it("keeps an app's own timestamps, also right after Docker's", () => {
    const own = `${T3} started at ${T2} by ${T3} x`;
    const later = `${".".repeat(FULL)}${T3} own`;
    const text = plain(...entries(T1, own), ...entries(T2, later));
    expect(joinedLogLines("stdout", text)).toEqual([stdout(T1, own, 4), stdout(T2, later, 3)]);
  });

  it("reads a character split between two entries as one replacement character", () => {
    for (const char of ["é", "€", "😀"]) {
      for (let before = 1; before < Buffer.byteLength(char); before += 1) {
        const head = "a".repeat(FULL - before);
        const text = plain(...entries(T1, `${head}${char}b`));
        expect(joinedLogLines("stdout", text), char).toEqual([stdout(T1, `${head}\uFFFDb`, 2)]);
      }
    }
  });

  it("reads it so from the json-file driver, which keeps one for each byte of the split", () => {
    for (const [before, after] of [
      [1, 1],
      [2, 1],
      [1, 2],
      [3, 1],
    ] as const) {
      const head = "a".repeat(FULL - before);
      const text = `${T1} ${head}${"\uFFFD".repeat(before)}${T1} ${"\uFFFD".repeat(after)}b\n`;
      expect(joinedLogLines("stdout", text)).toEqual([stdout(T1, `${head}\uFFFDb`, 2)]);
    }
  });

  it("joins a line whose entries stand around another stream's or task's lines", () => {
    const [head, rest] = entries(T1, LONG) as [Buffer, Buffer];
    const text = plain(head, ...entries(T2, "other"), rest);
    expect(joinedLogLines("stdout", text)).toEqual([stdout(T2, "other"), stdout(T1, LONG, 2)]);
  });

  it("keeps last words without a newline, and leaves out a line whose end is missing", () => {
    expect(joinedLogLines("stdout", plain(...entries(T1, "bye", "")))).toEqual([stdout(T1, "bye")]);
    expect(joinedLogLines("stdout", plain(...entries(T1, LONG, "")))).toEqual([
      stdout(T1, LONG, 2),
    ]);
    const [head] = entries(T1, LONG) as [Buffer];
    expect(joinedLogLines("stdout", plain(head))).toEqual([stdout(T1, LINE_LEFT_OUT)]);
  });

  it("keeps last words apart from the next start's first line, which follows them directly", () => {
    const words = `id ${"K".repeat(20)}`;
    const text = plain(...entries(T1, words, ""), ...entries(T2, "starting"));
    expect(joinedLogLines("stdout", text)).toEqual([stdout(T1, `${words} ${T2} starting`, 2)]);
    for (const end of [`${"K".repeat(43)}=`, `${"K".repeat(22)}==`]) {
      const glued = plain(...entries(T1, end, ""), ...entries(T2, "starting"));
      expect(joinedLogLines("stdout", glued)[0]?.line).toBe(`${end} ${T2} starting`);
    }
  });

  it("keeps the times an app writes in its own fields as they are", () => {
    for (const own of [
      "ts=2026-12-26T10:00:05.123Z caller=x",
      "time=2026-12-26T10:00:05.123456789+01:00 level=info",
      "ts=2026-12-26T09:59:59.123456789Z caller=x",
      '{"ts":"2026-12-26T09:59:59.123456789Z "}',
    ]) {
      expect(joinedLogLines("stdout", plain(...entries(T1, own)))).toEqual([stdout(T1, own)]);
    }
  });

  it("skips text without Docker's timestamp", () => {
    expect(joinedLogLines("stderr", "Error response from daemon: no\n")).toEqual([]);
  });
});

describe("LogLineJoiner", () => {
  it("holds a bounded part of lines that never end", () => {
    const joiner = new LogLineJoiner();
    // Another task's lines come between the entries of an endless one.
    for (let index = 0; index < 1_100; index += 1) {
      const lines = joiner.push("stdout", `${T1} ${"x".repeat(FULL)}${T2} other`);
      expect(lines).toEqual([stdout(T2, "other")]);
    }
    expect(joiner.push("stdout", `${T1} end`)).toEqual([stdout(T1, LINE_LEFT_OUT, 1_101)]);
  });

  it("leaves out what may go on from a followed text the runner left out", () => {
    const [head, rest] = entries(T1, LONG) as [Buffer, Buffer];
    const joiner = new LogLineJoiner();
    expect(joiner.push("stdout", plain(head))).toEqual([]);
    expect(joiner.push("stdout", "[output truncated]")).toEqual([]);
    expect(joiner.push("stderr", `${T2} other`)).toHaveLength(1);
    // The rest of a line that began in it, then the line held before it, then a whole one.
    expect(joiner.push("stdout", `${T2} rest`)).toEqual([stdout(T2, LINE_LEFT_OUT)]);
    expect(joiner.push("stdout", plain(rest).trimEnd())).toEqual([stdout(T1, LINE_LEFT_OUT, 2)]);
    expect(joiner.push("stdout", `${T3} next`)).toEqual([stdout(T3, "next")]);
  });
});

describe("withoutCutStart", () => {
  it("leaves out a line whose first entries the tail may not have reached", () => {
    const next = [...entries(T2, "next"), ...entries(T3, "newest")];
    const rest = plain(...(entries(T1, LONG).slice(1) as Buffer[]), ...next);
    expect(withoutCutStart(joinedLogLines("stdout", rest), 3)).toEqual([stdout(T3, "newest")]);
    const all = joinedLogLines("stdout", plain(...entries(T1, LONG), ...next));
    expect(withoutCutStart(all, 5)).toEqual(all);
  });

  it("counts last words without a newline as an entry of their own", () => {
    const [, rest] = entries(T1, LONG) as [Buffer, Buffer];
    const restart = [...entries(T2, "bye", ""), ...entries(T3, "starting")];
    const after = [1, 2].map((n) => `2026-12-26T10:00:1${n}.000000000Z line ${n}\n`).join("");
    const lines = joinedLogLines("stdout", `${plain(rest, ...restart)}${after}`);
    expect(withoutCutStart(lines, 5).map((line) => line.line)).toEqual(["line 1", "line 2"]);
  });

  it("leaves out both lines the tail starts inside, in two streams or in one file", () => {
    const [, first] = entries(T1, LONG) as [Buffer, Buffer];
    const [, second] = entries(T2, LONG) as [Buffer, Buffer];
    const after = [1, 2, 3].map((n) => `2026-12-26T10:00:1${n}.000000000Z line ${n}\n`).join("");
    const streams = [
      ...joinedLogLines("stderr", plain(first)),
      ...joinedLogLines("stdout", `${plain(second)}${after}`),
    ];
    const file = joinedLogLines("stdout", `${plain(first, second)}${after}`);
    for (const lines of [streams, file]) {
      expect(withoutCutStart(lines, 5).map((line) => line.line)).toEqual([
        "line 1",
        "line 2",
        "line 3",
      ]);
    }
  });

  it("leaves out the oldest line of an answer that was cut, or as long as a rotated log's", () => {
    const [, rest] = entries(T1, LONG) as [Buffer, Buffer];
    const next = [...entries(T2, "next"), ...entries(T3, "newest")];
    const short = joinedLogLines("stdout", plain(rest, ...next));
    expect(withoutCutStart(short, 5_000)).toEqual(short);
    expect(withoutCutStart(short, 5_000, true)).toEqual([stdout(T3, "newest")]);
    const long = "x".repeat(3 * 1024 * 1024);
    const lines = joinedLogLines("stdout", plain(rest, ...entries(T2, "a"), ...entries(T3, long)));
    expect(withoutCutStart(lines, 5_000).map((line) => line.time)).toEqual([T3]);
  });

  it("says that the newest line was left out when nothing else was read", () => {
    const rest = plain(...(entries(T1, `${LONG}${"b".repeat(FULL)}`).slice(1) as Buffer[]));
    expect(withoutCutStart(joinedLogLines("stdout", rest), 2)).toEqual([
      stdout(T1, LINE_LEFT_OUT, 2),
    ]);
    expect(withoutCutStart([], 2)).toEqual([]);
  });
});

describe("logLines", () => {
  const frames = (stream: number, buffers: Buffer[]) =>
    buffers.map((bytes): [number, Uint8Array] => [stream, bytes]);

  it("joins the entries of framed lines, stdout and stderr interleaved", () => {
    const out = frames(1, entries(T1, LONG));
    const err = frames(2, entries(T1, `${LONG} err`));
    const body = dockerFrames(
      ...[0, 1].flatMap((i) => [out[i], err[i]] as [number, Uint8Array][]),
      ...frames(1, entries(T3, `${T2} own`)),
    );
    expect(logLines(body, (text) => text)).toEqual([
      stdout(T1, LONG, 2),
      { stream: "stderr", time: T1, line: `${LONG} err`, parts: 2 },
      stdout(T3, `${T2} own`),
    ]);
  });

  it("joins the entries of a TTY container's raw stream", () => {
    const body = Buffer.concat([...entries(T1, LONG, "\r\n"), ...entries(T2, "two", "\r\n")]);
    expect(logLines(body, (text) => text)).toEqual([stdout(T1, LONG, 2), stdout(T2, "two")]);
  });
});
