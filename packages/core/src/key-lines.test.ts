import { describe, expect, it } from "vitest";
import { redactKeyLines, redactKeyLinesIn } from "./key-lines";
import { fakeSecret } from "./testing";

const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

describe("redactKeyLines", () => {
  const body = fakeSecret("private-key-pem", "fragment").split("\n").slice(1, -1);
  const MARK = "[REDACTED:private-key-line]";
  const short = `${(body[0] as string).slice(1, 22)}Q==`;
  const end = `-----END ${PRIVATE_KEY}-----`;

  it("masks the lines of a key whose first line is not in the text, its short last one too", () => {
    expect(redactKeyLines([...body.slice(3, 6), short, end, "after"].join("\n"))).toBe(
      [MARK, MARK, MARK, MARK, end, "after"].join("\n"),
    );
    expect(redactKeyLines(`${short}\r\n${end}`)).toBe(`${MARK}\r\n${end}`);
    expect(redactKeyLines(`${body[2]}\n${short}\nafter it`)).toBe(`${MARK}\n${MARK}\nafter it`);
  });

  it.each([
    ["a search result", "certs/server.pem:12:"],
    ["a search result's context", "certs/server.pem-12-"],
    ["a numbered line", "    12\t"],
    ["an added line", "+"],
    ["a removed line", "-"],
    ["an unchanged line", " "],
    ["a merge's added line", "++"],
    ["git blame", "1f2e3d4c (Ann 2026-01-02 10:00:00 +0000 12) "],
    ["an indented value", "    "],
    ["a quoted string", 'const k = "'],
  ])("masks a key's line in %s and keeps what is before it", (_name, prefix) => {
    const out = redactKeyLines(`${prefix}${body[4]}`);
    expect(out).toBe(`${prefix}${MARK}`);
  });

  it("masks the lines of a key written on one line with \\n between them", () => {
    const out = redactKeyLines(`${body[1]}\\n${body[2]}\\n${body[3]}`);
    expect(out).toBe(`${MARK}\\n${MARK}\\n${MARK}`);
  });

  it("masks lines of 70 and 76 characters, as OpenSSH and older tools write them", () => {
    const long = `${body[0]}${body[1]}`;
    expect(redactKeyLines(long.slice(0, 70))).toBe(MARK);
    expect(redactKeyLines(long.slice(0, 76))).toBe(MARK);
  });

  it("leaves hashes, paths, code and prose as they are", () => {
    const text = [
      "3b".repeat(32),
      "1f2e3d4c".repeat(5),
      `sha256-${"Ab1+".repeat(11).slice(0, 43)}=`,
      `integrity sha512-${"Ab1/".repeat(22)}`,
      "packages/agents/src/provision/DeployTarget2/__fixtures__",
      "done",
      "const x = 1;",
      end,
    ].join("\n");
    expect(redactKeyLines(text)).toBe(text);
  });

  it("reads several texts as lines that follow each other, and keeps them apart", () => {
    const texts = [`+${body[0]}`, `+${short}`, "+after it", `one\n${body[3]}`];
    expect(redactKeyLinesIn(texts)).toEqual([`+${MARK}`, `+${MARK}`, "+after it", `one\n${MARK}`]);
    const plain = ["a", "b"];
    expect(redactKeyLinesIn(plain)).toEqual(plain);
  });
});
