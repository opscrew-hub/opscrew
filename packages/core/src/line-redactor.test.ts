import { describe, expect, it } from "vitest";
import { lineRedactor } from "./line-redactor";
import { Redactor } from "./redact";
import { fakePpk, fakeSecret } from "./testing";

describe("lineRedactor", () => {
  it("turns each line of a key into the placeholder, so the text keeps its lines", () => {
    const key = fakeSecret("private-key-pem", "lines");
    const count = key.split("\n").length;
    for (const eol of ["\n", "\r\n"]) {
      const text = ["before", ...key.split("\n"), "after"].join(eol);
      const lines = lineRedactor(new Redactor())(text).split(eol);
      expect(lines).toEqual([
        "before",
        ...Array.from({ length: count }, () => "[REDACTED:pem-private-key]"),
        "after",
      ]);
    }
  });

  it("does the same for a PuTTY key and for a registered value with several lines", () => {
    const redactor = new Redactor();
    redactor.addLiteral("first line of it\n\nthird line of it", "MY_VALUE");
    expect(lineRedactor(redactor)("a\nx=first line of it\n\nthird line of it;\nb")).toBe(
      "a\nx=[REDACTED:MY_VALUE]\n\n[REDACTED:MY_VALUE];\nb",
    );
    const ppk = fakePpk().text;
    const shown = lineRedactor(redactor)(`a\n${ppk}\nb`);
    expect(shown.split("\n")).toHaveLength(`a\n${ppk}\nb`.split("\n").length);
    for (const line of ppk.split(/\r?\n/).filter((l) => /^[A-Za-z0-9+/]{60,}$/.test(l))) {
      expect(shown).not.toContain(line);
    }
  });

  it("is the same as redact for text with no secret of several lines", () => {
    const redactor = new Redactor();
    redactor.addName("nas");
    const text = `TOKEN=${fakeSecret("github-token", "lines")}\nhost nas\n`;
    expect(lineRedactor(redactor)(text)).toBe(redactor.redact(text));
  });

  it("masks nothing after a key's first line that is only named in code", () => {
    const begin = ["-----BEGIN PRIVATE", "KEY-----"].join(" ");
    const code = [
      `if (!pem.startsWith("${begin}")) {`,
      '  throw new Error("not a key");',
      "}",
      "export const next = 1;",
    ];
    const shown = lineRedactor(new Redactor())(code.join("\n")).split("\n");
    expect(shown).toHaveLength(code.length);
    expect(shown.slice(1)).toEqual(code.slice(1));
  });

  it("masks a key without its last line up to where its lines end", () => {
    const key = fakeSecret("private-key-pem", "cut").split("\n").slice(0, 5);
    const short = `${key[1]?.slice(1, 22)}Q==`;
    const mark = "[REDACTED:pem-private-key]";
    const text = [...key, short, "const after = true;", "last"].join("\n");
    expect(lineRedactor(new Redactor())(text).split("\n")).toEqual([
      ...key.map(() => mark),
      mark,
      "const after = true;",
      "last",
    ]);
    const headers = [key[0], "Proc-Type: 4,ENCRYPTED", "", ...key.slice(1), "after"].join("\n");
    const shown = lineRedactor(new Redactor())(headers).split("\n");
    expect(shown.at(-1)).toBe("after");
    expect(shown.filter((line) => line === mark)).toHaveLength(key.length + 1);
  });
});
