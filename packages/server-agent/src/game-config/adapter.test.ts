import { describe, expect, it } from "vitest";
import { SHARED_FIXTURES } from "./__fixtures__/shared";
import {
  decodeConfigText,
  encodeConfigText,
  isConfigRefusal,
  lineAt,
  MAX_CONFIG_BYTES,
  MAX_CONFIG_SETTINGS,
} from "./adapter";
import { iniAdapter } from "./ini";
import { jsonAdapter } from "./json";
import { keyValueAdapter } from "./keyvalue";
import { propertiesAdapter } from "./properties";

describe("decodeConfigText", () => {
  it("sets a byte order mark aside and writes it back", () => {
    const bytes = SHARED_FIXTURES["bom.json"]();
    const decoded = decodeConfigText(bytes);
    if (isConfigRefusal(decoded)) throw new Error("expected text");
    expect(decoded.bom).toBe(true);
    expect(decoded.text.startsWith("{")).toBe(true);
    expect(Buffer.from(encodeConfigText(decoded)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("gives back the same bytes for text without a byte order mark", () => {
    const bytes = new TextEncoder().encode('{"name": "Café ünïcode"}\r\n');
    const decoded = decodeConfigText(bytes);
    if (isConfigRefusal(decoded)) throw new Error("expected text");
    expect(decoded.bom).toBe(false);
    expect(Buffer.from(encodeConfigText(decoded)).equals(Buffer.from(bytes))).toBe(true);
  });

  it("refuses bytes that aren't UTF-8, with the line and no content", () => {
    expect(decodeConfigText(SHARED_FIXTURES["not-utf8.ini"]())).toEqual({
      code: "unsupported-content",
      line: 3,
    });
  });

  it("refuses a file over 1 MiB as too-large", () => {
    const bytes = SHARED_FIXTURES["too-large.json"]();
    expect(bytes.length).toBe(MAX_CONFIG_BYTES + 1);
    expect(decodeConfigText(bytes)).toEqual({ code: "too-large" });
    expect(isConfigRefusal(decodeConfigText(bytes.subarray(1)))).toBe(false);
  });
});

describe("lineAt", () => {
  it("counts lines from 1, for LF and CRLF alike", () => {
    expect(lineAt("a\nb\nc", 0)).toBe(1);
    expect(lineAt("a\nb\nc", 2)).toBe(2);
    expect(lineAt("a\r\nb\r\nc", 6)).toBe(3);
  });
});

describe("the most settings of a file", () => {
  it.each([
    ["json", (names: string[]) => `{${names.map((name) => `"${name}":1`).join(",")}}`],
    ["ini", (names: string[]) => names.map((name) => `${name}=1\n`).join("")],
    ["keyvalue", (names: string[]) => names.map((name) => `${name}=1\n`).join("")],
    ["properties", (names: string[]) => names.map((name) => `${name}=1\n`).join("")],
  ] as const)("is where a %s file becomes too-large", (format, write) => {
    const adapters = {
      json: jsonAdapter,
      ini: iniAdapter,
      keyvalue: keyValueAdapter,
      properties: propertiesAdapter,
    };
    const parse = (count: number) => {
      const names = Array.from({ length: count }, (_, at) => `a${at}`);
      return adapters[format].parse(new TextEncoder().encode(write(names)));
    };
    // A JSON object is an item too.
    expect("code" in parse(MAX_CONFIG_SETTINGS - 1)).toBe(false);
    expect(parse(MAX_CONFIG_SETTINGS + 1)).toEqual({ code: "too-large" });
  });
});
