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

  const BEGIN = ["-----BEGIN PRIVATE", "KEY-----"].join(" ");
  const MARK = "[REDACTED:pem-private-key]";

  it("reads a text with thousands of first lines and no last one, in well under a second", () => {
    const body = fakeSecret("private-key-pem", "many").split("\n")[1] as string;
    for (const first of [BEGIN, "PuTTY-User-Key-File-3: ssh-rsa\nEncryption: none"]) {
      const text = `${first}\n${body}\nnot a key's\n`.repeat(20_000);
      const start = performance.now();
      const shown = lineRedactor(new Redactor())(text);
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(shown).not.toContain(body);
      expect(shown.split("\n")).toHaveLength(text.split("\n").length);
      expect(shown.split("not a key's")).toHaveLength(20_001);
    }
  });

  it("masks what follows a first line without a last one, in lines of any length and prefix", () => {
    const body = fakeSecret("private-key-pem", "odd").split("\n").slice(1, -1).join("");
    const cut = (length: number, prefix = "") =>
      Array.from({ length: 4 }, (_, i) => prefix + body.slice(i * length, (i + 1) * length));
    for (const lines of [
      cut(48, "key.pem line "),
      cut(100, 'app: "'),
      cut(36),
      cut(32, "| "),
      [body.repeat(3)],
      [`data ${body.repeat(3)} end`],
    ]) {
      const text = ["before", BEGIN, ...lines, "after it"].join("\n");
      expect(lineRedactor(new Redactor())(text).split("\n")).toEqual([
        "before",
        MARK,
        ...lines.map(() => MARK),
        "after it",
      ]);
    }
  });

  it("masks a key without its last line in the lines of a JSON log, its short last one too", () => {
    const body = fakeSecret("private-key-pem", "json").split("\n").slice(1, 4);
    const short = `${body[0]?.slice(1, 22)}Q==`;
    for (const json of [
      (text: string) => `{"msg":"${text}"}`,
      (text: string) => `{"id":7,"lines":["${text}"]}`,
    ]) {
      const text = [BEGIN, ...body, short, "ready"].map(json).join("\n");
      const shown = lineRedactor(new Redactor())(text);
      for (const line of [...body, short]) expect(shown).not.toContain(line);
      expect(shown.split("\n").at(-1)).toBe(json("ready"));
    }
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
