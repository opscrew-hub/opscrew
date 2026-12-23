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
});
