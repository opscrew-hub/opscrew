/**
 * Names from a game's server in the commands `opscrew game settings` prints (feature 089). The user
 * pastes such a command into a shell, and a setting can be called `$(id)`.
 */

/**
 * What no name in a printed command may hold: something bash, PowerShell or cmd acts on in quotes, or
 * a brace. `npx` starts the program through `sh -c`, and puts no quotes around a word for its braces.
 */
const ACTIVE = /["'\\$`!%;&|<>()^{}]/;
/** What Git Bash on Windows rewrites into a path of Windows, inside a word too. */
const REWRITTEN = /[:=][^A-Za-z0-9]*\/|:\.|^[^A-Za-z0-9]+\//;
/** The characters allowed here that `npx` does quote a word for, brackets in it included. */
const QUOTED_BY_NPX = /[ #*?~]/;
/**
 * What picks an XML element, in the name of an attribute. The project would need the same folders with
 * a file called `@value` in them for a shell to find one that the name matches.
 */
const XML_SELECTOR = /(?<=\/[^/[\]]+)\[@[^[\]]+=[^[\]]+\](?=\/(?:.*\/)?@[^/[\]]+$)/g;
/** The longest word. A command has two at most, and `npx.cmd` can't run a line of 6,500 characters. */
const MAX_WORD = 2000;
/** A word that needs no quotes in any of the three. */
const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_./:~+-]*$/;

/** Whether the shell that `npx` starts would put the files that `name` matches in its place. */
const isPattern = (name: string): boolean =>
  !QUOTED_BY_NPX.test(name) && /[[\]]/.test(name.replace(XML_SELECTOR, ""));

/** The length of `word` in the line that `npx.cmd` runs: a space or a quote takes four characters. */
const lengthOnWindows = (word: string): number => word.replace(/[ "]/g, "1234").length;

/**
 * `name` as one word of a printed command, in quotes when it needs them, or `undefined` when it isn't
 * safe in bash, PowerShell and cmd alike, or too long for a command.
 */
export function commandWord(name: string): string | undefined {
  const safe =
    /^[\x20-\x7e]+$/.test(name) &&
    !ACTIVE.test(name) &&
    !REWRITTEN.test(name) &&
    !isPattern(name) &&
    // An option, or the start of a path that Git Bash rewrites.
    !/^[-/]/.test(name);
  if (!safe) return undefined;
  const word = PLAIN.test(name) ? name : `"${name}"`;
  return lengthOnWindows(word) <= MAX_WORD ? word : undefined;
}

/** A setting as people write it: its pointer without the leading `/`, which Git Bash rewrites. */
export const settingName = (pointer: string): string => pointer.replace(/^\//, "");

/** The pointer `name` stands for, written with the leading `/` or without it. */
export const settingPointer = (name: string): string => (name.startsWith("/") ? name : `/${name}`);
