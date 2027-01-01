import { describe, expect, it } from "vitest";
import { OpsCrewError } from "../../errors";
import { dotenvVariables } from "./values";

const FILE = "config/prod.env";
const SECRET = "the-plain-text-of-the-test";

/** The values in canonical output: one line each, with its four escapes. */
function valuesOf(text: string): Record<string, string> {
  return Object.fromEntries(
    dotenvVariables(FILE, Buffer.from(text))
      .toString()
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        const [, name = "", value = ""] = /^(\w+)="((?:[^"\\]|\\[\\"nr])*)"$/.exec(line) ?? [];
        expect(name, line).not.toBe("");
        return [
          name,
          value.replace(/\\(.)/g, (_, char: string) =>
            char === "n" ? "\n" : char === "r" ? "\r" : char,
          ),
        ];
      }),
  );
}

describe("dotenvVariables (T12704, FR-12704)", () => {
  it("reads every form a value can have", () => {
    const pem = "-----BEGIN TEST-----\nabc+/=\nQIDAQAB=\n-----END TEST-----";
    expect(
      valuesOf(
        [
          "\ufeff# A comment",
          "PLAIN=word",
          "  SPACED = two words  ",
          "export EXPORTED=yes",
          "INLINE=word # a comment",
          "HASH=a#b",
          "HASH_FIRST=#fff",
          "EMPTY=",
          "EMPTY_COMMENT= # nothing",
          'DOUBLE="a\\tb\\nc \\"d\\" \\\\n \\$HOME \\x" # a comment',
          "SINGLE='$HOME $(id) \\n # text'",
          'BACK=`it\'s "both"`',
          `PEM="${pem}"`,
          `PEM_SINGLE='${pem}'`,
          "DOLLAR=$HOME/${X}$$",
          "EQUALS=a=b==",
          "TWICE=one",
          "TWICE=two",
          "UNICODE=žćš 日本語 🙂",
          "LAST='no line end'",
        ].join("\n"),
      ),
    ).toEqual({
      PLAIN: "word",
      SPACED: "two words",
      EXPORTED: "yes",
      INLINE: "word",
      HASH: "a#b",
      HASH_FIRST: "#fff",
      EMPTY: "",
      EMPTY_COMMENT: "",
      DOUBLE: 'a\tb\nc "d" \\n \\$HOME \\x',
      SINGLE: "$HOME $(id) \\n # text",
      BACK: 'it\'s "both"',
      PEM: pem,
      PEM_SINGLE: pem,
      DOLLAR: "$HOME/${X}$$",
      EQUALS: "a=b==",
      TWICE: "two",
      UNICODE: "žćš 日本語 🙂",
      LAST: "no line end",
    });
  });

  it("reads Windows line ends", () => {
    expect(valuesOf("A=1\r\n\r\nB='x\r\ny'\r\n# c\r\nC=\"3\"\r\n")).toEqual({
      A: "1",
      B: "x\ny",
      C: "3",
    });
  });

  it.each([
    ["a line that is no variable", `A=1\n\n${SECRET}\n`, "line 3"],
    ["a value over several lines without quotes", `A=-----BEGIN\n${SECRET}/+a==\n`, "line 2"],
    ["a name with a dash", `A=1\n${SECRET}=1\n`, "line 2"],
    ["a name that starts with a digit", `1A=${SECRET}\n`, "line 1"],
    ["quotes that don't end", `A=1\nB="${SECRET}\nC=1\n`, "line 2"],
    ["text after the quotes", `A="1"${SECRET}\n`, "line 1"],
    ["a zero byte", `A=${SECRET}\0\n`, "zero byte"],
    ["bytes that aren't text", Buffer.from([0x41, 0x3d, 0xff, 0xfe]), "UTF-8"],
    ["no variable", "# only a comment\n", "no variable"],
    ["nothing", "", "no variable"],
  ])("stops for %s, without its text", (_what, content, says) => {
    let error: unknown;
    try {
      dotenvVariables(FILE, Buffer.from(content as string));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(OpsCrewError);
    const { code, message, hint } = error as OpsCrewError;
    expect(code).toBe("ARTIFACT_INVALID");
    expect(message).toContain(FILE);
    expect(message).toContain(says);
    expect(`${message}${hint}`).not.toContain(SECRET);
  });
});
