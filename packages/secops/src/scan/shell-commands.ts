/**
 * The simple commands of a shell line and the program each starts, for the checks that look for one
 * program wherever a command starts it: after `&&`, `;` or `(` with or without a space, after
 * `if`, `then` or `!`, behind a wrapper (`timeout 300`, `env -u NAME`), and in `sh -c '…'`.
 *
 * It finds commands; it doesn't prove there are no others. A check that must be sure of the whole
 * line reads it with a grammar of its own (`js-runtime/deno-command.ts`).
 */
import { SHELLS, shellScript } from "./start-commands";
import { basename } from "./text";

/** Where the `$(…)` or backquoted command that starts at `start` ends, its last character included. */
function substitutionEnd(text: string, start: number): number {
  if (text[start] === "`") {
    const end = text.indexOf("`", start + 1);
    return end === -1 ? text.length : end + 1;
  }
  let depth = 0;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

const substitutes = (text: string, at: number) => text[at] === "`" || text.startsWith("$(", at);

/** A double-quoted text that starts at `start`: what the shell reads of it, and where it ends. */
function doubleQuoted(text: string, start: number): { value: string; end: number } {
  let value = "";
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "\\" && /["\\$`\n]/.test(text[i + 1] ?? "")) {
      if (text[i + 1] !== "\n") value += text[i + 1];
      i += 2;
    } else if (substitutes(text, i)) {
      const end = substitutionEnd(text, i);
      value += text.slice(i, end);
      i = end;
    } else value += text[i++];
  }
  return { value, end: i + 1 };
}

/**
 * The simple commands of `text`, each as its words without their quotes. A command in `$(…)` stays
 * part of its word, and a comment is left out.
 */
export function splitCommands(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const add = (part: string) => {
    word = `${word ?? ""}${part}`;
  };
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; ) {
    const char = text[i] as string;
    if (char === "\\") {
      if (text[i + 1] !== undefined && text[i + 1] !== "\n") add(text[i + 1] as string);
      i += 2;
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1);
      add(text.slice(i + 1, end === -1 ? undefined : end));
      i = end === -1 ? text.length : end + 1;
    } else if (char === '"') {
      const { value, end } = doubleQuoted(text, i);
      add(value);
      i = end;
    } else if (substitutes(text, i)) {
      const end = substitutionEnd(text, i);
      add(text.slice(i, end));
      i = end;
    } else if (char === "#" && word === undefined) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
    } else if (char === "&" && (text[i + 1] === ">" || word?.endsWith(">"))) {
      // A redirection: `2>&1`, `&>file`.
      add(char);
      i++;
    } else {
      if (/[;&|()\n]/.test(char)) endCommand();
      else if (/\s/.test(char)) endWord();
      else add(char);
      i++;
    }
  }
  endCommand();
  return commands;
}

/**
 * `words` as commands: a shell's `-c` script (`sh -c '…'`) and `eval`'s arguments are commands of
 * their own, down to any shell they start in turn; the outer command keeps the rest.
 */
export function commandsIn(words: readonly string[]): string[][] {
  const at = words.findIndex((word) => word === "eval" || SHELLS.has(basename(word)));
  if (at === -1) return [[...words]];
  if (words[at] === "eval") {
    return [words.slice(0, at + 1), ...shellCommands(words.slice(at + 1).join(" "))];
  }
  const script = shellScript(words, at);
  if (script === undefined) return [[...words]];
  return [
    [...words.slice(0, script), ...words.slice(script + 1)],
    ...shellCommands(words[script] as string),
  ];
}

/** Every simple command of the shell line `text`, those of the shells it starts included. */
export function shellCommands(text: string): string[][] {
  return splitCommands(text).flatMap(commandsIn);
}

/** Words of the shell's own that come before a command, or end a block. */
const KEYWORDS = new Set("if then elif else fi while until do done esac ! { }".split(" "));

/** A program that starts the command after its own options. */
interface Wrapper {
  /** Its options whose value is the next word. */
  valued?: readonly string[];
  /** The words it takes itself before the command: `timeout 300`, `gosu app`. */
  operands?: number;
}

const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map<string, Wrapper>([
  ["exec", { valued: ["-a"] }],
  ["env", { valued: ["-u", "--unset", "-C", "--chdir"] }],
  ["tini", { valued: ["-p", "-e"] }],
  ["docker-init", { valued: ["-p", "-e"] }],
  ["dumb-init", { valued: ["-r", "--rewrite"] }],
  ["nohup", {}],
  ["setsid", {}],
  ["nice", { valued: ["-n", "--adjustment"] }],
  ["ionice", { valued: ["-c", "--class", "-n", "--classdata"] }],
  ["stdbuf", { valued: ["-i", "--input", "-o", "--output", "-e", "--error"] }],
  ["time", { valued: ["-f", "--format", "-o", "--output"] }],
  ["timeout", { valued: ["-s", "--signal", "-k", "--kill-after"], operands: 1 }],
  [
    "xargs",
    {
      valued: "-a --arg-file -d --delimiter -E -I -L -n --max-args -P --max-procs -s".split(" "),
    },
  ],
  ["gosu", { operands: 1 }],
  ["su-exec", { operands: 1 }],
  ["sudo", { valued: ["-u", "--user", "-g", "--group"] }],
]);

/**
 * A simple command from the program it starts on: without the shell's keywords, assignments, and
 * wrappers with their options.
 */
export function startedProgram(words: readonly string[]): string[] {
  let rest = [...words];
  for (;;) {
    const [first, ...after] = rest;
    if (first === undefined) return [];
    if (KEYWORDS.has(first) || /^[A-Za-z_]\w*=/.test(first)) {
      rest = after;
      continue;
    }
    const name = basename(first);
    const wrapper = WRAPPERS.get(name);
    if (wrapper === undefined) return rest;
    let at = 0;
    let split: string[] = [];
    while (after[at]?.startsWith("-")) {
      const option = after[at++] as string;
      if (option === "--") break;
      if (name === "env" && (option === "-S" || option === "--split-string")) {
        split = splitCommands(after[at++] ?? "")[0] ?? [];
        break;
      }
      if (wrapper.valued?.includes(option)) at++;
    }
    rest = [...split, ...after.slice(at + (wrapper.operands ?? 0))];
  }
}

/** The program and arguments of every command the shell line `text` starts ({@link startedProgram}). */
export function startedCommands(text: string): string[][] {
  return shellCommands(text)
    .map(startedProgram)
    .filter((words) => words.length > 0);
}
