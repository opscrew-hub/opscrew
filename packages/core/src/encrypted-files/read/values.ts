/**
 * The variables of a dotenv file that was encrypted as a whole, once it is open (feature 127,
 * T12704). Every line has to be one that is understood: a deploy never guesses what a line means,
 * and a message has the line's number and never its text.
 */
import { badFile } from "./problems";

/** A name an environment variable can have everywhere the app's values go. */
export const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One variable on one line, in double quotes with `\\`, `\"`, `\n` and `\r`, and nothing else. */
export const variableLine = (name: string, value: string) =>
  `${name}="${value.replace(/[\\"]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"\n`;

const NAME = /(?:export[ \t]+)?([^\s=#'"`]+)[ \t]*=[ \t]*/y;
/** A value in quotes, which can go over several lines. Only in double quotes does `\` mean anything. */
const QUOTED = /"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'|`([^`]*)`/y;
/** What may follow a value in quotes: a comment, then the line's end. */
const REST = /[ \t]*(?:#[^\n]*)?(?:\n|$)/y;
const BLANK = /[ \t]*(?:#[^\n]*)?(?:\n|$)/y;
const LINE = /[^\n]*(?:\n|$)/y;

const ESCAPED: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

/**
 * `content` as a dotenv file with one {@link variableLine} for each variable. Of a name that is
 * there twice the last counts. `$` is text, and only `\n`, `\r`, `\t`, `\"` and `\\` in double
 * quotes are anything but text.
 * @throws OpsCrewError `ARTIFACT_INVALID` for content that isn't a dotenv file.
 */
export function dotenvVariables(file: string, content: Buffer): Buffer {
  const stop = (what: string, hint: string) =>
    badFile(`${file} isn't a dotenv file once it is decrypted: ${what}.`, hint);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw stop("it isn't UTF-8 text", "Encrypt it again from a text file in UTF-8.");
  }
  if (text.includes("\0")) {
    throw stop("it has a zero byte", "No environment variable can hold one. Write it as base64.");
  }
  text = text.replaceAll("\r\n", "\n");
  let at = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found !== null) at = pattern.lastIndex;
    return found;
  };
  const found = new Map<string, string>();
  while (at < text.length) {
    if (take(BLANK) !== null) continue;
    const line = text.slice(0, at).split("\n").length;
    take(/[ \t]*/y);
    const name = take(NAME)?.[1];
    if (name === undefined) {
      throw stop(
        `line ${line} isn't a variable or a comment`,
        "Write each variable as NAME=value, and a value of several lines in quotes.",
      );
    }
    if (!VARIABLE.test(name)) {
      throw stop(
        `the name on line ${line} can't be that of an environment variable`,
        "Use letters, digits and _, and no digit first.",
      );
    }
    if (/["'`]/.test(text.charAt(at))) {
      const [all, double, single, back] = take(QUOTED) ?? [];
      if (all === undefined || take(REST) === null) {
        throw stop(
          `the quotes on line ${line} don't end where the value does`,
          "Close them at the end of the value, or write a quote inside it in another kind of quotes.",
        );
      }
      const value = double?.replace(/\\([\s\S])/g, (pair, char: string) => ESCAPED[char] ?? pair);
      found.set(name, value ?? single ?? back ?? "");
    } else {
      // As for Docker Compose, a # starts a comment only after a space.
      const comment = /[ \t]/.test(text.charAt(at - 1)) ? /^#.*|[ \t]+#.*/ : /[ \t]+#.*/;
      found.set(name, (take(LINE)?.[0] ?? "").replace(comment, "").trim());
    }
  }
  if (found.size === 0) {
    throw stop("it has no variable", "Encrypt it again from the file with the app's values.");
  }
  return Buffer.from([...found].map(([name, value]) => variableLine(name, value)).join(""));
}
