/**
 * Internal helpers shared by the runtime checks (not exported from the package): the commands a
 * container runs when it starts and the environment it starts with, read from its Dockerfile and
 * scripts.
 */
import { envPairs, type Instruction, parseDockerfile, shellWords } from "../rules/config";
import { basename, splitLines } from "./text";

/** A file the runtime checks read: its path relative to the app's folder, and its text. */
export interface StartFile {
  path: string;
  content: string;
}

/** Where a value or command came from. */
export interface Where {
  file?: string;
  line?: number;
}

export interface EnvValue extends Where {
  value: string;
}

/** Where an environment variable was set: a Dockerfile's `ENV` line, else nowhere in a file. */
export const whereOf = ({ file, line }: EnvValue): Where => ({
  ...(file !== undefined ? { file } : {}),
  ...(line !== undefined ? { line } : {}),
});

/** A command the container runs when it starts. */
export interface Command extends Where {
  file: string;
  line: number;
  text: string;
  words: string[];
}

export const isDockerfile = (path: string) =>
  /^(?:dockerfile|containerfile)(?:\..+)?$|\.dockerfile$/i.test(basename(path));
export const isScript = (path: string) => /\.sh$/i.test(path);

export interface Stage {
  alias?: string;
  image: string;
  instructions: Instruction[];
}

export function stagesOf(text: string): Stage[] {
  const stages: Stage[] = [];
  for (const instruction of parseDockerfile(text)) {
    if (instruction.keyword === "FROM") {
      const words = shellWords(instruction.args).filter((word) => !word.startsWith("--"));
      const alias = words[1]?.toLowerCase() === "as" ? words[2]?.toLowerCase() : undefined;
      stages.push({
        image: (words[0] ?? "").toLowerCase(),
        instructions: [],
        ...(alias ? { alias } : {}),
      });
    } else {
      stages.at(-1)?.instructions.push(instruction);
    }
  }
  return stages;
}

/** The final stage and the stages it builds on (by alias), the first ancestor first. */
export function finalChain(stages: Stage[]): Stage[] {
  const chain: Stage[] = [];
  for (let stage = stages.at(-1); stage !== undefined; ) {
    chain.unshift(stage);
    const image = stage.image;
    stage = stages.slice(0, stages.indexOf(stage)).findLast((s) => s.alias === image);
  }
  return chain;
}

/** Shell lines with `\` continuations joined, comment lines left out, each with its first line. */
export function scriptLines(text: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = [];
  let current: { text: string; line: number } | undefined;
  for (const [index, raw] of splitLines(text).entries()) {
    if (current === undefined && /^\s*#/.test(raw)) continue;
    const continues = /\\\s*$/.test(raw);
    const part = continues ? raw.replace(/\\\s*$/, "") : raw;
    current = current
      ? { ...current, text: `${current.text} ${part.trim()}` }
      : { text: part.trim(), line: index + 1 };
    if (!continues) {
      if (current.text !== "") out.push(current);
      current = undefined;
    }
  }
  if (current && current.text !== "") out.push(current);
  return out;
}

/** An instruction's command words: exec form (`["a", "b"]`) as written, else split as a shell does. */
export function commandWords(args: string): string[] {
  const text = args.trim();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Not exec form after all: Docker runs it with a shell.
    }
  }
  return shellWords(text);
}

/** The shells whose `-c` script is a command. */
export const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "ash", "dash", "zsh"]);

/** Shell options that take the next word as their argument (`-o pipefail`, `--rcfile <file>`). */
const SHELL_OPTION_WITH_ARGUMENT = /^(?:[-+][oO]|--rcfile|--init-file)$/;

/**
 * Where the `-c` script of the shell at `shell` in `words` is, or undefined when it runs none. A
 * short-option group's `o` and `O` each take the next word (`-co pipefail '…'`), and a `--` or a
 * lone `-` after the `-c` group ends the options.
 */
export function shellScript(words: readonly string[], shell: number): number | undefined {
  for (let i = shell + 1; i < words.length; i++) {
    const word = words[i] as string;
    if (SHELL_OPTION_WITH_ARGUMENT.test(word)) {
      i++;
      continue;
    }
    if (word === "--" || word === "-" || !/^(?:[-+][a-zA-Z]+|--[a-z-]+)$/.test(word))
      return undefined;
    if (word.startsWith("--")) continue;
    const args = word.match(/[oO]/g)?.length ?? 0;
    if (!word.startsWith("-") || !word.includes("c")) {
      i += args;
      continue;
    }
    let at = i + 1 + args;
    if (words[at] === "--" || words[at] === "-") at++;
    return at < words.length ? at : undefined;
  }
  return undefined;
}

/**
 * `words` as commands: a shell's `-c` script (`sh -c '…'`, `bash -o pipefail -ec -- "…"`) and
 * `eval`'s joined arguments are commands of their own, checked the same way, down to any shell or
 * `eval` they run in turn; the outer command keeps the rest.
 */
export function commandsOf(where: { file: string; line: number }, words: string[]): Command[] {
  const whole = { ...where, words, text: words.join(" ") };
  const at = words.findIndex((word) => word === "eval" || SHELLS.has(basename(word)));
  if (at === -1) return [whole];
  if (words[at] === "eval") {
    const rest = words.slice(0, at + 1);
    return [
      { ...where, words: rest, text: rest.join(" ") },
      ...commandsOf(where, shellWords(words.slice(at + 1).join(" "))),
    ];
  }
  const script = shellScript(words, at);
  if (script === undefined) return [whole];
  const rest = [...words.slice(0, script), ...words.slice(script + 1)];
  return [
    { ...where, words: rest, text: rest.join(" ") },
    ...commandsOf(where, shellWords(words[script] as string)),
  ];
}

/** What a container runs when it starts, read from its files. */
export interface StartModel {
  env: Map<string, EnvValue>;
  commands: Command[];
  dockerfiles: { path: string; stages: Stage[] }[];
}

/**
 * The container's environment and start commands from `files`, told apart by name: a Dockerfile's
 * final stage and the stages it builds on (`ENV`, and `CMD`, `ENTRYPOINT` and `HEALTHCHECK`
 * commands) and `*.sh` scripts (every line). `extraEnv` is the container's environment besides the
 * Dockerfile's, which it overrides.
 */
export function startModel(
  files: readonly StartFile[],
  extraEnv: Readonly<Record<string, string>> = {},
): StartModel {
  const env = new Map<string, EnvValue>();
  const commands: Command[] = [];
  const dockerfiles: StartModel["dockerfiles"] = [];
  const add = (file: string, line: number, words: string[]) =>
    commands.push(...commandsOf({ file, line }, words));
  for (const { path, content } of files) {
    if (isDockerfile(path)) {
      const stages = stagesOf(content);
      dockerfiles.push({ path, stages });
      for (const { instructions } of finalChain(stages)) {
        for (const { keyword, args, line } of instructions) {
          if (keyword === "ENV") {
            for (const [name, value] of envPairs(keyword, args)) {
              env.set(name, { value: value ?? "", file: path, line });
            }
          } else if (keyword === "CMD" || keyword === "ENTRYPOINT") {
            add(path, line, commandWords(args));
          } else if (keyword === "HEALTHCHECK") {
            const command = /(?:^|\s)CMD\s+(.*)$/i.exec(args)?.[1];
            if (command !== undefined) add(path, line, commandWords(command));
          }
        }
      }
    } else if (isScript(path)) {
      for (const { text, line } of scriptLines(content)) add(path, line, shellWords(text));
    }
  }
  for (const [name, value] of Object.entries(extraEnv)) env.set(name, { value });
  return { env, commands, dockerfiles };
}

/** The value of `--name value` or `--name=value` among `words`. */
export function flagValue(words: readonly string[], name: string): string | undefined {
  for (const [index, word] of words.entries()) {
    if (word === name) return words[index + 1];
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
  }
  return undefined;
}

/**
 * A shell line's simple commands: its words split at `;`, `&&`, `||`, `|` and `&`, also where one
 * ends a word (`--reload;`), without the comment a word starting with `#` begins. The words come
 * with their quotes removed, so a quoted word starting with `#` (`echo "# boot"`) also ends the
 * line here: a rare miss, accepted over changing the shared word splitter.
 */
export function simpleCommands(words: readonly string[]): string[][] {
  const commands: string[][] = [];
  let current: string[] = [];
  for (const raw of words) {
    if (raw.startsWith("#")) break;
    const end = /(?:;;?|&&|\|\||\||&)$/.exec(raw);
    const word = end ? raw.slice(0, end.index) : raw;
    if (word !== "") current.push(word);
    if (end) {
      commands.push(current);
      current = [];
    }
  }
  commands.push(current);
  return commands.filter((command) => command.length > 0);
}

const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s;

/**
 * The variables a simple command sets for what it runs: leading `NAME=value` words, and those
 * of `export` and of `env` (after `exec`, too).
 */
export function assignedIn(words: readonly string[]): [name: string, value: string][] {
  const found: [string, string][] = [];
  let at = words[0] === "exec" ? 1 : 0;
  const first = words[at];
  const prefixed = first === "export" || (first !== undefined && basename(first) === "env");
  if (prefixed) at++;
  for (; at < words.length; at++) {
    const word = words[at] as string;
    const assignment = ASSIGNMENT.exec(word);
    if (assignment) found.push([assignment[1] as string, assignment[2] as string]);
    // `env`'s options (`-u NAME`, `--chdir=…`) and `export`'s bare names come between them.
    else if (!prefixed || !(word.startsWith("-") || words[at - 1] === "-u" || first === "export")) {
      break;
    }
  }
  return found;
}

/**
 * A Dockerfile's scripts: the body of each `COPY <<EOF` that starts with `#!`, as OpsCrew's
 * entrypoint is written, on the lines it has in the Dockerfile. `dockerfile` is the file without
 * any heredoc's body, which is not Dockerfile instructions.
 */
export function heredocs(file: StartFile): { dockerfile: StartFile; scripts: string[] } {
  const kept: string[] = [];
  const scripts: string[] = [];
  let open: { end: string; script: string[] | undefined } | undefined;
  for (const [index, line] of splitLines(file.content).entries()) {
    if (open === undefined) {
      kept.push(line);
      const start = /^\s*(RUN|COPY|ADD)\b.*(?<!<)<<-?(["']?)([A-Za-z_]\w*)\2/i.exec(line);
      if (start) {
        const copies = (start[1] as string).toUpperCase() === "COPY";
        open = {
          end: start[3] as string,
          script: copies ? new Array(index + 1).fill("") : undefined,
        };
      }
      continue;
    }
    kept.push("");
    if (line.trim() === open.end) {
      const body = open.script?.find((text) => text !== "");
      if (open.script !== undefined && body?.startsWith("#!")) scripts.push(open.script.join("\n"));
      open = undefined;
    } else {
      open.script?.push(line);
    }
  }
  return { dockerfile: { path: file.path, content: kept.join("\n") }, scripts };
}
