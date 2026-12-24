import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigField } from "./adapter";
import { type KeyValueDoc, keyValueAdapter } from "./keyvalue";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

function fixtureText(name: string): string {
  return readFileSync(new URL(`./__fixtures__/keyvalue/${name}`, import.meta.url), "utf8");
}

function parsed(text: string): KeyValueDoc {
  const doc = keyValueAdapter.parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code}`);
  return doc;
}

const fields: GameConfigField[] = [
  { pointer: "/maxplayers", access: "read-write", type: "integer", min: 1, max: 255 },
  { pointer: "/motd", access: "read-write", type: "string", maxLength: 128 },
  { pointer: "/difficulty", access: "read-write", type: "integer", min: 0, max: 3 },
  { pointer: "/worldname", type: "string", maxLength: 32, access: "read" },
  { pointer: "/autocreate", access: "read-write", type: "integer", min: 1, max: 3 },
];

function patch(text: string, set: Record<string, FieldValue>, granted = fields) {
  return keyValueAdapter.patch(parsed(text), new Map(Object.entries(set)), granted);
}

function patched(text: string, set: Record<string, FieldValue>, granted = fields): string {
  const out = patch(text, set, granted);
  if ("code" in out) throw new Error(`refused: ${out.code}`);
  return decode(out);
}

describe("keyValueAdapter", () => {
  it("identifies itself", () => {
    expect(keyValueAdapter.id).toBe("keyvalue");
    expect(keyValueAdapter.version).toBe(1);
  });

  it("accepts blank, comment and key=value lines and reads the granted keys", () => {
    expect(keyValueAdapter.read(parsed(fixtureText("plain.txt")), fields)).toEqual([
      { pointer: "/maxplayers", state: "set", value: 8 },
      { pointer: "/motd", state: "set", value: "Welcome to the server" },
      { pointer: "/difficulty", state: "set", value: 1 },
      { pointer: "/worldname", state: "set", value: "World1" },
      { pointer: "/autocreate", state: "missing" },
    ]);
  });

  it("refuses mixed.cfg as unsupported-content with the line number", () => {
    expect(keyValueAdapter.parse(utf8(fixtureText("mixed.cfg")))).toEqual({
      code: "unsupported-content",
      line: 3,
    });
  });

  it("refuses a section header and a continued line", () => {
    expect(keyValueAdapter.parse(utf8("a=1\n[S]\n"))).toEqual({
      code: "unsupported-content",
      line: 2,
    });
    expect(keyValueAdapter.parse(utf8("a=1\nb=x\\\nc=2\n"))).toEqual({
      code: "unsupported-content",
      line: 2,
    });
  });

  it.each(["#", ";", "//"])("takes a %s comment that ends in a backslash", (mark) => {
    // LinuxGSM's default terrariaserver.txt has such a line, with a Windows folder.
    const text = `${mark}worldpath=C:\\Worlds\\\nmaxplayers=8\n  ${mark} x\\\n`;
    expect(keyValueAdapter.read(parsed(text), fields.slice(0, 1))).toEqual([
      { pointer: "/maxplayers", state: "set", value: 8 },
    ]);
    expect(patched(text, { "/maxplayers": 9 })).toBe(text.replace("=8", "=9"));
    // The check stays on a setting's own line, wherever it stands.
    expect(keyValueAdapter.parse(utf8(`${text}motd=x\\\n`))).toEqual({
      code: "unsupported-content",
      line: 4,
    });
  });

  it("never guesses whether // ends a value, in a file with // comments", () => {
    const text = "// Server\nmotd=hi // shown\nworldname=http://x\nmaxplayers=8\n";
    expect(keyValueAdapter.read(parsed(text), fields.slice(0, 2))).toEqual([
      { pointer: "/maxplayers", state: "set", value: 8 },
      { pointer: "/motd", state: "invalid" },
    ]);
    expect(patch(text, { "/motd": "x" })).toEqual({ code: "unsupported-content" });
    expect(patched(text, { "/maxplayers": 9 })).toBe(text.replace("=8", "=9"));
    expect(patch("// Server\nmotd=hi\n", { "/motd": "a // b" })).toEqual({ code: "invalid-value" });
    expect(patch("// Server\nmotd=hi\n", { "/motd": "http://x" })).toEqual({
      code: "invalid-value",
    });
    expect(patched("motd=hi // shown\n", { "/motd": "http://x // y" })).toBe(
      "motd=http://x // y\n",
    );
  });

  it("gives ambiguous for a repeated key", () => {
    const doc = parsed("maxplayers=1\nmaxplayers=2\nmotd=hi\n");
    expect(keyValueAdapter.read(doc, fields.slice(0, 2))).toEqual([
      { pointer: "/maxplayers", state: "ambiguous" },
      { pointer: "/motd", state: "set", value: "hi" },
    ]);
    expect(patch("maxplayers=1\nmaxplayers=2\n", { "/maxplayers": 3 })).toEqual({
      code: "ambiguous",
    });
  });

  it("changes only the patched values, keeping comments and the spacing around =", () => {
    const before = fixtureText("plain.txt");
    const after = patched(before, { "/difficulty": 2, "/motd": "Hello again" });
    expect(after).toBe(
      before
        .replace("difficulty = 1", "difficulty = 2")
        .replace("motd=Welcome to the server", "motd=Hello again"),
    );
  });

  it("adds a missing key at the end of the file", () => {
    const before = fixtureText("plain.txt");
    expect(patched(before, { "/autocreate": 2 })).toBe(`${before}autocreate=2\n`);
  });

  it("keeps the final newline, or keeps it missing", () => {
    expect(patched("maxplayers=8\n", { "/maxplayers": 9 })).toBe("maxplayers=9\n");
    expect(patched("maxplayers=8", { "/maxplayers": 9 })).toBe("maxplayers=9");
    expect(patched("maxplayers=8", { "/autocreate": 1 })).toBe("maxplayers=8\nautocreate=1");
    expect(patched("maxplayers=8\r\n", { "/autocreate": 1 })).toBe(
      "maxplayers=8\r\nautocreate=1\r\n",
    );
  });

  it.each([
    ["a$b", "a dollar sign"],
    ["a`b", "a backtick"],
    ["a;b", "a semicolon"],
    ["ends\\", "a trailing backslash"],
    ["two\nlines", "a line break"],
    ["bell\u0007", "a control character"],
    [" lead", "leading whitespace"],
    ["trail ", "trailing whitespace"],
  ])("refuses %j in a new value (%s)", (value) => {
    expect(patch("motd=hi\n", { "/motd": value })).toEqual({ code: "invalid-value" });
  });

  it("writes quotes as they are, with no escapes", () => {
    expect(patched("motd=hi\n", { "/motd": 'say "hi"' })).toBe('motd=say "hi"\n');
  });

  it("refuses an ungranted field, a read-only one and a value of the wrong type", () => {
    expect(patch("motd=hi\n", { "/password": "x" })).toEqual({ code: "not-granted" });
    expect(patch("worldname=a\n", { "/worldname": "b" })).toEqual({ code: "read-only" });
    expect(patch("maxplayers=1\n", { "/maxplayers": "2" })).toEqual({ code: "invalid-value" });
  });
});
