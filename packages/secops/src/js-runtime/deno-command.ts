/**
 * What a plan's own command (a worker's, a cron job's, the release command's) gives Deno, read in
 * full (feature 086, T8606). Such a command names its permissions itself, so it is accepted only in
 * a form this file understands from its first character to its last; anything else is refused,
 * whether it is harmful or not. The forms, joined by `&&`:
 *
 * - `cd <folder>`;
 * - `[NAME=value …] deno run|serve [flags of {@link SWITCH}, {@link SETTING}] <file> [arguments]`;
 * - `[NAME=value …] deno task <name> [arguments]`, for a task of the app's folder that is written
 *   in these forms, with the tasks that run before and after it.
 *
 * Deno's flags are those of the version OpsCrew's image has, read in its own parser
 * (`libs/cli_parser/src/defs.rs`): a flag whose value may be the next word is only taken as this
 * file reads it, so a value is never mistaken for the file that ends Deno's own flags.
 */
import { posix } from "node:path";

/** What `deno task` finds in the app's folder. */
export interface DenoTasks {
  /** `deno.json`'s tasks and package.json's scripts. */
  tasks: Readonly<Record<string, string>>;
  /** The tasks `deno.json` says run before one. */
  dependencies: Readonly<Record<string, readonly string[]>>;
  /** The app's folder, from the repository's root. */
  folder: string;
}

/** True when `command` has `deno` or `dx` as a word of its own, in quotes or a path too. */
export function namesDeno(command: string): boolean {
  return /(?<![\w-])(?:deno|dx)(?![\w-])/.test(command.replace(/\\\n|['"\\]/g, ""));
}

/** Words before a program's name in a command that are no program themselves. */
const BEFORE_PROGRAM = /^(?:[!{]|if|then|else|elif|while|until|do|[A-Za-z_]\w*=.*)$/s;
/**
 * Programs that start the one named after their own options, each with its options whose value is
 * the next word (`before`: how many more words come before that program).
 */
const STARTERS: ReadonlyMap<string, { valued?: RegExp; before?: number }> = new Map([
  ["command", {}],
  ["env", { valued: /^(?:-[uC]|--(?:unset|chdir))$/ }],
  ["exec", { valued: /^-[cl]*a$/ }],
  ["ionice", { valued: /^(?:-[cn]|--(?:class|classdata))$/ }],
  ["nice", { valued: /^(?:-n|--adjustment)$/ }],
  ["nohup", {}],
  ["setsid", {}],
  ["stdbuf", { valued: /^(?:-[ioe]|--(?:input|output|error))$/ }],
  ["time", { valued: /^(?:-[fo]|--(?:format|output))$/ }],
  ["timeout", { valued: /^(?:-[ks]|--(?:kill-after|signal))$/, before: 1 }],
  [
    "xargs",
    {
      valued:
        /^(?:-[adEILnPs]|--(?:arg-file|delimiter|max-args|max-chars|max-procs|process-slot-var))$/,
    },
  ],
]);
/** Programs that run the command given after `-c`. */
const SHELLS = new Set(["sh", "ash", "bash", "dash", "zsh"]);
/** A word of a shell line with its quotes, or what comes between two commands. */
const SHELL_TOKEN = /(?:'[^']*'|"(?:[^"\\]|\\.)*"|\$\([^)]*\)|\\.|[^\s;&|()'"\\])+|[;&|()\n]+/gs;

/** `token` without its quotes, as the program that is given it reads it. */
const unquoted = (token: string) =>
  token.replace(
    /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/gs,
    (_, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? "",
  );

/**
 * True when the name of a program `command` starts isn't written in it: a variable, a command's
 * output or a pattern gives it (`$RUN w.ts`, `den? run w.ts`), so it can be Deno. It looks behind
 * the programs that start another one ({@link STARTERS}) and into a shell's `-c` and `eval` too.
 */
export function hidesProgram(command: string): boolean {
  const commands: string[][] = [[]];
  for (const [token] of command.replace(/\\\n/g, "").matchAll(SHELL_TOKEN)) {
    if (/^[;&|()\n]/.test(token)) commands.push([]);
    else commands.at(-1)?.push(token);
  }
  return commands.some(hiddenIn);
}

/** {@link hidesProgram} for the words of one command. */
function hiddenIn(words: readonly string[]): boolean {
  let at = 0;
  for (;;) {
    while (BEFORE_PROGRAM.test(words[at] ?? "")) at++;
    const token = words[at++];
    // `[` alone is a program too.
    if (token === undefined || /^\[\[?$/.test(token)) return false;
    if (/[$`*?[]/.test(token.replace(/'[^']*'/g, ""))) return true;
    const name = posix.basename(unquoted(token));
    if (name === "eval") return hidesProgram(words.slice(at).map(unquoted).join(" "));
    if (SHELLS.has(name)) {
      const script = shellScript(words.slice(at));
      return script !== undefined && hidesProgram(script);
    }
    const starter = STARTERS.get(name);
    if (starter === undefined) return false;
    while (words[at]?.startsWith("-")) {
      const option = words[at++] as string;
      if (option === "--") break;
      if (starter.valued?.test(option)) at++;
    }
    at += starter.before ?? 0;
  }
}

/** The command a shell given `words` runs (`-c '<command>'`), or undefined without one. */
function shellScript(words: readonly string[]): string | undefined {
  let given = false;
  let at = 0;
  for (; /^[-+]/.test(words[at] ?? ""); at++) {
    const option = words[at] as string;
    if (/^-[A-Za-z]*c/.test(option)) given = true;
    // `-o pipefail`: the option's name is the next word.
    if (/^[-+][A-Za-z]*o$/.test(option)) at++;
  }
  const script = words[at];
  return given && script !== undefined ? unquoted(script) : undefined;
}

/** A word of a command; `plain` when nothing in it is filled in while the command runs. */
interface Word {
  text: string;
  plain: boolean;
}

const VARIABLE = String.raw`\$(?:\w+|\{\w+(?::?[-+=?][\w.\/:@%+,-]*)?\})`;
const QUOTED = /'([^'\n]*)'/y;
const DOUBLE_QUOTED = new RegExp(String.raw`"((?:[^"\\$\x60\n]|\\["\\$\x60]|${VARIABLE})*)"`, "y");
const UNQUOTED = /[\p{L}\p{N}_@%+=:,./^-]+/uy;
const UNQUOTED_VARIABLE = new RegExp(VARIABLE, "y");

/** The words of each command `&&` joins in `line`, or why it isn't such a line. */
function readLine(line: string): Word[][] | string {
  const commands: Word[][] = [[]];
  let word: Word | undefined;
  let at = 0;
  const take = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const match = pattern.exec(line);
    if (match === null) return undefined;
    at += match[0].length;
    return match[1] ?? match[0];
  };
  const add = (text: string, plain: boolean) => {
    word = { text: `${word?.text ?? ""}${text}`, plain: plain && (word?.plain ?? true) };
  };
  const endWord = () => {
    if (word !== undefined) commands.at(-1)?.push(word);
    word = undefined;
  };
  while (at < line.length) {
    const plain = take(UNQUOTED) ?? take(QUOTED);
    if (plain !== undefined) {
      add(plain, true);
      continue;
    }
    const quoted = take(DOUBLE_QUOTED);
    if (quoted !== undefined) {
      const text = quoted.replace(/\\(["\\$`])/g, "$1");
      add(text, !new RegExp(String.raw`(?<!\\)(?:\\\\)*${VARIABLE}`).test(quoted));
      continue;
    }
    const variable = take(UNQUOTED_VARIABLE);
    if (variable !== undefined) add(variable, false);
    else if (take(/[ \t]+/y) !== undefined) endWord();
    else if (take(/&&/y) !== undefined) {
      endWord();
      commands.push([]);
    } else {
      const char = line[at] as string;
      if (/[\r\n]/.test(char)) return "it has more than one line";
      if (/[;&|()<>!{}#]/.test(char)) {
        return "it joins, groups or redirects commands with something else than &&";
      }
      return "it has a character or a quote the shell reads in a special way";
    }
  }
  endWord();
  return commands.every((words) => words.length > 0) ? commands : "a command is missing beside &&";
}

/** Deno's own features that a flag turns on. */
const UNSTABLE =
  "bare-node-builtins|broadcast-channel|bundle|byonm|cron|detect-cjs|ffi|fs|http|kv|lazy-dynamic-imports|lockfile-v5|net|no-legacy-abort|node-globals|npm-lazy-caching|otel|process|raw-imports|sloppy-imports|subdomain-wildcards|temporal|tsgo|unsafe-proto|vsock|webgpu|worker-options";
/** Deno's flags without a value, or with one that is never the next word. */
const SWITCH = new RegExp(
  `^(?:--(?:cached-only|no-prompt|quiet|no-lock|no-remote|no-npm|no-config|no-check|check|no-code-cache|parallel|reload|frozen|frozen-lockfile|vendor|node-modules-dir|use-env-proxy|no-use-env-proxy|env-file|env|unstable(?:-(?:${UNSTABLE}))?|allow-(?:net|env|read|write)|deny-(?:net|env|read|write|run|ffi|sys|import)|ignore-(?:read|env))|-[NERWqr]+)$`,
);
/** Deno's flags with their value after `=`. */
const SETTING =
  /^(?:--(?:check|no-check|frozen|frozen-lockfile|vendor|node-modules-dir|node-modules-linker|reload|env-file|env|config|import-map|lock|location|seed|host|port|log-level|cert|v8-flags|ext|allow-(?:net|env|read|write)|deny-(?:net|env|read|write|run|ffi|sys|import)|ignore-(?:read|env))|-[NERWqr]*[NERW])=./s;
/** Deno's flags whose value is the next word. */
const VALUED = /^(?:--(?:config|import-map|location|seed|host|port|log-level|cert|ext)|-c|-L)$/;
/** The flags only one of `deno run` and `deno serve` takes: the other stops at them. */
const ONLY = {
  run: /^--(?:env|use-env-proxy|no-use-env-proxy)(?:=|$)/,
  serve: /^--(?:host|port|parallel)(?:=|$)/,
};
/** The values Deno takes for a flag that has a list of them. */
const VALUES: Readonly<Record<string, RegExp>> = {
  "--frozen": /^(?:true|false)$/,
  "--frozen-lockfile": /^(?:true|false)$/,
  "--vendor": /^(?:true|false)$/,
  "--node-modules-dir": /^(?:auto|true|manual|none|false)$/,
  "--node-modules-linker": /^(?:isolated|hoisted)$/,
  "--ext": /^(?:tsx?|jsx?|[mc][tj]s)$/,
  "--seed": /^\d+$/,
  "--port": /^\d+$/,
};

/** Variables of Deno's that give it nothing; every other `DENO_…` is refused. */
const DENO_SETTINGS =
  /^DENO_(?:ENV|JOBS|KV_ACCESS_TOKEN|NO_PROMPT|NO_UPDATE_CHECK|SERVE_ADDRESS|TLS_CA_STORE|USE_CGROUPS|V8_FLAGS)$/;
/** Variables that change which program or code is started. */
const LOADS_CODE = /^(?:PATH|NODE_OPTIONS|LD_\w+)$/;

/** Where the image keeps the repository, and where its commands start. */
const APP = "/app";
/** Where the image keeps Deno. */
const DENO = new Set(["deno", "/usr/local/bin/deno"]);
/** A file or package `deno run` is given; a word with neither could be a task's name. */
const MODULE = /\.(?:[cm]?[jt]sx?|wasm)$|^(?:https?|jsr|npm|file|data):|\//;

/** A flag's name for a message, without its value. */
const flagName = (flag: string) => /^--?[A-Za-z][\w-]*/.exec(flag)?.[0] ?? "a flag it can't read";

/** Why `deno run` or `deno serve` (`verb`) with `words` isn't read, or undefined. */
function unreadRun(
  verb: "run" | "serve",
  words: readonly Word[],
  { tasks }: DenoTasks,
): string | undefined {
  let at = 0;
  for (; words[at]?.text.startsWith("-"); at++) {
    const { text, plain } = words[at] as Word;
    if (!plain) return "a flag of Deno's is filled in from a variable";
    const name = flagName(text);
    if (ONLY[verb === "run" ? "serve" : "run"].test(text)) return `deno ${verb} has no ${name}`;
    if (SWITCH.test(text)) continue;
    let value = SETTING.test(text) ? text.slice(text.indexOf("=") + 1) : undefined;
    if (value === undefined) {
      if (!VALUED.test(text)) return `it gives Deno ${name}`;
      const next = words[++at];
      if (next?.plain !== true) return `the value of ${name} isn't written in it`;
      value = next.text;
    }
    if (VALUES[name]?.test(value) === false) return `Deno doesn't take the value of ${name}`;
  }
  const file = words[at];
  if (file === undefined) return "it names no file to run";
  if (!file.plain) return "the file to run is filled in from a variable";
  if (!MODULE.test(file.text) || Object.hasOwn(tasks, file.text)) {
    return "what it runs could be a task: name the file with its extension";
  }
  return undefined;
}

/** Why `deno task` with `words`, run in `folder`, isn't read, or undefined. */
function unreadTask(
  words: readonly Word[],
  folder: string,
  known: DenoTasks,
  seen: ReadonlySet<string>,
): string | undefined {
  const [name] = words;
  if (name === undefined || !name.plain || !/^\w[\w:./-]*$/.test(name.text)) {
    return "deno task has a flag, a pattern or no name after it";
  }
  if (posix.resolve(APP, known.folder) !== folder) {
    return "it runs a task outside the app's folder, where OpsCrew didn't read the tasks";
  }
  const { tasks, dependencies } = known;
  const one = (task: string): string | undefined => {
    if (seen.has(task)) return "a task runs itself";
    const command = Object.hasOwn(tasks, task) ? tasks[task] : undefined;
    const before = Object.hasOwn(dependencies, task) ? (dependencies[task] ?? []) : [];
    if (command === undefined && before.length === 0) {
      return "it runs a task the app's folder doesn't have";
    }
    const through = new Set([...seen, task]);
    for (const other of before) {
      const why = unreadTask([{ text: other, plain: true }], folder, known, through);
      if (why !== undefined) return why;
    }
    // A task can be nothing but those that run before it.
    return command === undefined ? undefined : unreadIn(command, folder, known, through);
  };
  // package.json's scripts run `pre<name>` and `post<name>` around them.
  for (const task of [`pre${name.text}`, name.text, `post${name.text}`]) {
    if (task !== name.text && !Object.hasOwn(tasks, task)) continue;
    const why = one(task);
    if (why !== undefined) return why;
  }
  return undefined;
}

function unreadIn(
  command: string,
  start: string,
  known: DenoTasks,
  seen: ReadonlySet<string>,
): string | undefined {
  const line = readLine(command.trim());
  if (typeof line === "string") return line;
  let folder = start;
  for (const words of line) {
    if (words[0]?.text === "cd") {
      const [, to, more] = words;
      if (to === undefined || more !== undefined || !to.plain || to.text.startsWith("-")) {
        return "its cd isn't to one folder";
      }
      folder = posix.resolve(folder, to.text);
      continue;
    }
    let at = 0;
    for (; at < words.length; at++) {
      const name = /^([A-Za-z_]\w*)=/.exec((words[at] as Word).text)?.[1];
      if (name === undefined) break;
      if (LOADS_CODE.test(name) || (name.startsWith("DENO_") && !DENO_SETTINGS.test(name))) {
        return `it sets ${name}`;
      }
    }
    const [program, verb, ...rest] = words.slice(at);
    if (program === undefined || !program.plain || !DENO.has(program.text)) {
      return program?.text === "dx"
        ? "dx gives a package every permission"
        : "a part of it starts something else than Deno";
    }
    const why =
      verb?.plain !== true
        ? "it isn't deno run, deno serve or deno task"
        : verb.text === "run" || verb.text === "serve"
          ? unreadRun(verb.text, rest, known)
          : verb.text === "task"
            ? unreadTask(rest, folder, known, seen)
            : "it isn't deno run, deno serve or deno task";
    if (why !== undefined) return why;
  }
  return undefined;
}

/**
 * Why `command`, which names Deno ({@link namesDeno}), isn't in a form this check reads in full
 * (module comment), in a sentence's words; undefined when it is. It names flags and variables, and
 * no other text of the command.
 */
export function unreadDenoCommand(command: string, known: DenoTasks): string | undefined {
  return unreadIn(command, APP, known, new Set());
}
