/**
 * Names from a game's server in the commands `opscrew game settings` prints (feature 089). The user
 * pastes such a command into a shell, and a setting can be called `$(id)`.
 */

/** What no name in a printed command may hold: something bash, PowerShell or cmd acts on in quotes. */
const ACTIVE = /["'\\$`!%;&|<>()^]/;
/** What Git Bash on Windows rewrites into a path of Windows, inside a word too. */
const REWRITTEN = /[:=]\/|:\.|^[^A-Za-z0-9]+\//;
/** A word that needs no quotes in any of the three. */
const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_./:~+-]*$/;

/**
 * `name` as one word of a printed command, in quotes when it needs them, or `undefined` when it isn't
 * safe in bash, PowerShell and cmd alike.
 */
export function commandWord(name: string): string | undefined {
  const safe =
    /^[\x20-\x7e]+$/.test(name) &&
    !ACTIVE.test(name) &&
    !REWRITTEN.test(name) &&
    // An option, or the start of a path that Git Bash rewrites.
    !/^[-/]/.test(name);
  if (!safe) return undefined;
  return PLAIN.test(name) ? name : `"${name}"`;
}

/** A setting as people write it: its pointer without the leading `/`, which Git Bash rewrites. */
export const settingName = (pointer: string): string => pointer.replace(/^\//, "");

/** The pointer `name` stands for, written with the leading `/` or without it. */
export const settingPointer = (name: string): string => (name.startsWith("/") ? name : `/${name}`);
