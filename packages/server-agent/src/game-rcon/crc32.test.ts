import { crc32 as zlibCrc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32 } from "./crc32";

const bytes = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "latin1"));

describe("crc32", () => {
  it.each([
    ["", 0x00000000],
    ["a", 0xe8b7be43],
    ["123456789", 0xcbf43926],
    ["The quick brown fox jumps over the lazy dog", 0x414fa339],
  ])("matches the known vector for %j", (text, expected) => {
    expect(crc32(bytes(text))).toBe(expected);
  });

  it("returns an unsigned 32-bit number", () => {
    const value = crc32(bytes("123456789"));
    expect(value).toBeGreaterThan(0x7fffffff);
    expect(Number.isInteger(value)).toBe(true);
  });

  it("matches node:zlib's crc32 for every byte value and for a BERCon command's bytes", () => {
    const every = new Uint8Array(512).map((_, i) => i % 256);
    expect(crc32(every)).toBe(zlibCrc32(every));
    // 0xFF, then a command (0x01) with sequence number 0.
    const command = new Uint8Array(
      Buffer.concat([Buffer.of(0xff, 0x01, 0x00), Buffer.from("#players")]),
    );
    expect(crc32(command)).toBe(zlibCrc32(command));
  });

  it("reads only the view it is given", () => {
    const whole = bytes("xx123456789yy");
    expect(crc32(whole.subarray(2, 11))).toBe(0xcbf43926);
  });
});
