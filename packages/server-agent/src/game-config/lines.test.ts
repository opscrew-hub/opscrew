import { describe, expect, it } from "vitest";
import { SHARED_FIXTURES } from "./__fixtures__/shared";
import { type GameConfigField, MAX_CONFIG_BYTES } from "./adapter";
import { iniAdapter } from "./ini";
import { keyValueAdapter } from "./keyvalue";
import { rewriteLines, scanLines, textFromValue, valueFromText } from "./lines";

const utf8 = (text: string) => new TextEncoder().encode(text);
const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The shared fixtures made at test time (tasks.md "Fixtures"), and a lone CR at the very end. */
const refused: [string, Uint8Array, { code: string; line?: number }][] = [
  ["not-utf8.ini", SHARED_FIXTURES["not-utf8.ini"](), { code: "unsupported-content", line: 3 }],
  ["nul.properties", SHARED_FIXTURES["nul.properties"](), { code: "unsupported-content", line: 2 }],
  ["lone-cr.txt", SHARED_FIXTURES["lone-cr.txt"](), { code: "unsupported-content", line: 1 }],
  ["a trailing lone CR", utf8("a=1\r"), { code: "unsupported-content", line: 1 }],
  ["too-large.json", SHARED_FIXTURES["too-large.json"](), { code: "too-large" }],
];

describe("scanLines", () => {
  it.each(refused)("refuses %s", (_name, bytes, refusal) => {
    expect(scanLines(bytes)).toEqual(refusal);
  });

  it.each(refused)("refuses %s through both adapters", (_name, bytes, refusal) => {
    expect(iniAdapter.parse(bytes)).toEqual(refusal);
    expect(keyValueAdapter.parse(bytes)).toEqual(refusal);
  });

  it("accepts exactly 1 MiB", () => {
    const bytes = new Uint8Array(MAX_CONFIG_BYTES).fill(0x61);
    bytes.set(utf8("a="), 0);
    expect(scanLines(bytes)).not.toHaveProperty("code");
  });

  it("splits LF and CRLF lines and notes a missing final newline", () => {
    expect(scanLines(utf8("a=1\r\nb=2\r\nc=3"))).toEqual({
      bom: false,
      eol: "\r\n",
      lines: [
        { text: "a=1", eol: "\r\n" },
        { text: "b=2", eol: "\r\n" },
        { text: "c=3", eol: "" },
      ],
    });
    expect(scanLines(utf8("a=1\n\n"))).toEqual({
      bom: false,
      eol: "\n",
      lines: [
        { text: "a=1", eol: "\n" },
        { text: "", eol: "\n" },
      ],
    });
    expect(scanLines(new Uint8Array())).toEqual({ bom: false, eol: "\n", lines: [] });
  });

  it("writes the same bytes back, BOM included", () => {
    for (const bytes of [concat(BOM, utf8("a=ünï\r\nb=2")), utf8("x=1\n\n; c\n"), utf8("only")]) {
      const file = scanLines(bytes);
      if ("code" in file) throw new Error("refused");
      expect(rewriteLines(file, new Map(), new Map())).toEqual(bytes);
    }
  });
});

describe("rewriteLines", () => {
  it("replaces and inserts lines with the file's own line ending", () => {
    const file = scanLines(utf8("a=1\r\nb=2\r\n"));
    if ("code" in file) throw new Error("refused");
    const out = rewriteLines(file, new Map([[1, "b=3"]]), new Map([[1, ["n=0"]]]));
    expect(new TextDecoder().decode(out)).toBe("a=1\r\nn=0\r\nb=3\r\n");
  });

  it("keeps a missing final newline missing when a line goes at the end", () => {
    const file = scanLines(utf8("a=1\nb=2"));
    if ("code" in file) throw new Error("refused");
    const out = rewriteLines(file, new Map(), new Map([[2, ["c=3", "d=4"]]]));
    expect(new TextDecoder().decode(out)).toBe("a=1\nb=2\nc=3\nd=4");
  });
});

describe("field values in text", () => {
  const field = (type: GameConfigField["type"], extra: Partial<GameConfigField> = {}) =>
    ({ pointer: "/k", access: "read-write", type, ...extra }) as GameConfigField;

  it("reads each type, and anything else as invalid", () => {
    expect(valueFromText(field("string"), "a b")).toEqual({ state: "set", value: "a b" });
    expect(valueFromText(field("integer"), "-42")).toEqual({ state: "set", value: -42 });
    expect(valueFromText(field("integer"), "4.2")).toEqual({ state: "invalid" });
    expect(valueFromText(field("integer"), "12345678901234567890")).toEqual({ state: "invalid" });
    expect(valueFromText(field("number"), "0.200000")).toEqual({ state: "set", value: 0.2 });
    expect(valueFromText(field("number"), "1e-7")).toEqual({ state: "set", value: 1e-7 });
    expect(valueFromText(field("number"), "abc")).toEqual({ state: "invalid" });
    expect(valueFromText(field("number"), "")).toEqual({ state: "invalid" });
    expect(valueFromText(field("boolean"), "true")).toEqual({ state: "set", value: true });
    expect(valueFromText(field("boolean"), "True")).toEqual({ state: "invalid" });
    const yesNo = field("boolean", { text: ["True", "False"] });
    expect(valueFromText(yesNo, "False")).toEqual({ state: "set", value: false });
  });

  it("writes each type, and refuses a value of another type", () => {
    expect(textFromValue(field("string"), "x")).toBe("x");
    expect(textFromValue(field("string"), 1)).toBeUndefined();
    expect(textFromValue(field("integer"), 80)).toBe("80");
    expect(textFromValue(field("integer"), 1.5)).toBeUndefined();
    expect(textFromValue(field("integer"), 2 ** 53)).toBeUndefined();
    expect(textFromValue(field("number"), 0.5)).toBe("0.5");
    expect(textFromValue(field("number"), Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(textFromValue(field("boolean"), false)).toBe("false");
    expect(textFromValue(field("boolean", { text: ["1", "0"] }), true)).toBe("1");
    expect(textFromValue(field("boolean"), "true")).toBeUndefined();
  });
});
