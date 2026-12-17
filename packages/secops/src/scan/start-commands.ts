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

const SHELLS = new Set(["sh", "bash", "ash", "dash", "zsh"]);

/** Shell options that take the next word as their argument (`-o pipefail`, `--rcfile <file>`). */
const SHELL_OPTION_WITH_ARGUMENT = /^(?:[-+][oO]|--rcfile|--init-file)$/;

/**
 * Where the `-c` script of the shell at `shell` in `words` is, or undefined when it runs none. A
 * short-option group's `o` and `O` each take the next word (`-co pipefail '…'`), and a `--` or a
 * lone `-` after the `-c` group ends the options.
 */
function shellScript(words: readonly string[], shell: number): number | undefined {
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
