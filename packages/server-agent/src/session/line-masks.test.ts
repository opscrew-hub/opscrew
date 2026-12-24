import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import type { LogLine } from "../docker/api";
import { LineMasks } from "./line-masks";

const MARK = "[REDACTED:private-key-line]";
const body = fakeSecret("private-key-pem", "agent-lines").split("\n").slice(1, -1);
const full = (i: number) => body[i] as string;
/** A key's last line, too short to be known without the line before it. */
const short = `${full(0).slice(1, 22)}Q==`;

function line(text: string, stream: LogLine["stream"] = "stdout"): LogLine {
  return { ts: "2026-11-26T09:00:00.000000001Z", stream, text };
}

function masks(): LineMasks {
  return new LineMasks((l) => l.text.replaceAll("hidden", "[REDACTED:VALUE]"));
}

describe("LineMasks", () => {
  it("masks a followed key's lines as they come, the short last one by those before it", () => {
    const m = masks();
    const shown = [full(1), full(2), short, "listening hidden"].map((text) => m.next(line(text)));
    expect(shown).toEqual([MARK, MARK, MARK, "listening [REDACTED:VALUE]"]);
  });

  it("goes on from the lines read before the follow", () => {
    const m = masks();
    expect(m.tail([line("start"), line(full(1))]).map((l) => l.text)).toEqual(["start", MARK]);
    expect(m.next(line(short))).toBe(MARK);
  });

  it("keeps stdout and stderr apart", () => {
    const m = masks();
    const read = m.tail([line(full(1)), line("one", "stderr"), line("two", "stderr")]);
    expect(read.map((l) => l.text)).toEqual([MARK, "one", "two"]);
    for (let i = 0; i < 6; i++) expect(m.next(line(`Error ${i}`, "stderr"))).toBe(`Error ${i}`);
    expect(m.next(line(short, "stderr"))).toBe(short);
    expect(m.next(line(short))).toBe(MARK);
  });

  it("counts a line that is not sent as one that came before", () => {
    const m = masks();
    m.skip(line(full(1)));
    expect(m.next(line(short))).toBe(MARK);
  });

  it("leaves a short line alone once the key is over", () => {
    const m = masks();
    const words = ["one", "two", "three", "four", "five"];
    m.next(line(full(1)));
    for (const word of words) m.next(line(`line ${word}`));
    expect(m.next(line(short))).toBe(short);
  });
});
