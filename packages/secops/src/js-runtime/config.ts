/**
 * Feature 086's static check of a Bun or Deno image, and of a hardened Node.js one (T8606): the
 * Dockerfile that builds it, the commands its containers start with (OpsCrew's entrypoint
 * included) and its environment. `opscrew scan` runs it on every Dockerfile that uses Bun or Deno,
 * design on the plan's own commands, and OpsCrew's renderers on every image they write, where any
 * finding is a fault of OpsCrew's.
 *
 * - `js-runtime/deno-allow-all` (high): Deno started with every permission (`-A`, `--allow-all`,
 *   `deno eval`, or `deno x` without any of its own);
 * - `js-runtime/deno-sandbox-escape` (medium): `--allow-run`, `--allow-ffi` or `--allow-sys`;
 * - `js-runtime/deno-command` (high), only of a plan's own commands: one that names Deno in a form
 *   that isn't read in full (`deno-command.ts`), so it could do either. In the user's Dockerfiles
 *   only the known ways are looked for;
 * - `js-runtime/hidden-program` (medium), only of a Deno plan's own commands: one whose program's
 *   name isn't written in it, so it could be Deno;
 * - `js-runtime/uncached-imports` (medium): a server that may download code while it runs: Deno
 *   without `--cached-only`, Bun with auto-install turned on, or `bunx` without `--no-install`;
 * - `js-runtime/unfrozen-install` (medium): `bun install`, `deno install` or `deno cache` that may
 *   take other versions than the lockfile's;
 * - `js-runtime/node-env`: `NODE_ENV` set to something else than `production` (medium), or not set
 *   for Bun or Node.js (low); not asked of a development image, nor when its value can't be told.
 *
 * A finding names flags, files and variables; it holds no other text from a file.
 */
import type { Finding, Severity } from "@opscrew/contracts";
import type { JsRuntime } from "@opscrew/plan-schema";
import { envPairs, parseDockerfile } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import { commandsIn, shellCommands, startedProgram } from "../scan/shell-commands";
import {
  assignedIn,
  commandWords,
  finalChain,
  heredocs,
  isDockerfile,
  isScript,
  type Stage,
  type StartFile,
  scriptLines,
  startModel,
  type Where,
  whereOf,
} from "../scan/start-commands";
import { basename } from "../scan/text";
import { type DenoTasks, hidesProgram, namesDeno, unreadDenoCommand } from "./deno-command";

/** What {@link checkJsRuntimeConfig} checks. */
export interface JsRuntimeConfigInput {
  /** The runtime the plan chose; left out, only the commands that run Bun or Deno are checked. */
  runtime?: JsRuntime;
  /** Dockerfiles and `*.sh` scripts, told apart by name; every script runs when it starts. */
  files?: readonly StartFile[];
  /** Commands of the plan that run in the image, such as a worker's, and what to call each. */
  commands?: readonly { name: string; command: string }[];
  /** `deno.json`'s tasks, which `deno task <name>` runs with the flags written there. */
  tasks?: Readonly<Record<string, string>>;
  /** The tasks `deno.json` runs before one, by its name. */
  taskDependencies?: Readonly<Record<string, readonly string[]>>;
  /** The folder of the app `tasks` are of, from the repository's root. */
  taskFolder?: string;
}

const SOURCE = "opscrew-js-runtime";

/** The findings that say by themselves why a plan's command is refused. */
const OPENS_SANDBOX = new Set(["js-runtime/deno-allow-all", "js-runtime/deno-sandbox-escape"]);

interface Hit extends Where {
  ruleId: string;
  severity: Severity;
  title: string;
  description: string;
  remediation: string;
}

const toFinding = (hit: Hit): Finding =>
  createFinding({
    ...hit,
    category: "config",
    source: SOURCE,
    rawMatch: hit.ruleId,
  });

/** Deno's flags whose value is the next word. */
const VALUE_FLAGS =
  /^(?:-[cL]|--(?:config|log-level|import-map|preload|import|require|cert|host|port|location|seed|ext|conditions|cwd|package))$/;
/** The module `deno run` is given: what follows it is the app's own. */
const MODULE = /\.(?:[cm]?[jt]sx?|wasm)$|^(?:https?|jsr|npm|file|data):|^\.{0,2}\//;

const given = (flags: readonly string[], ...names: string[]) =>
  flags.some((flag) => names.includes(flag.replace(/=.*$/, "")) && !flag.endsWith("=false"));

/** Every permission: `-A` (`-qA`, `-A=true`), `--allow-all` or `--allow-all=true`. */
const allowsAll = (flags: readonly string[]) =>
  given(flags, "--allow-all") || flags.some((flag) => /^-[A-Za-z]*A/.test(flag));

/** Deno's own `flags` in `words`, its subcommand (`x` for `dx`) and what that is given. */
function denoCall(words: readonly string[]) {
  const flags: string[] = [];
  let at = 0;
  const next = () => {
    for (; words[at]?.startsWith("-"); at++) {
      flags.push(words[at] as string);
      if (VALUE_FLAGS.test(words[at] as string)) at++;
    }
    return words[at++];
  };
  const verb = next();
  if (verb === undefined) return { flags };
  // `deno main.ts` runs the module as `deno run` does.
  if (MODULE.test(verb)) return { flags, verb: "run", target: verb };
  return { flags, verb, target: next() };
}

/** The findings of a command that starts Deno; `place` says where it is. */
function denoHits(
  words: readonly string[],
  where: Where,
  place: string,
  tasks: Readonly<Record<string, string>>,
): Hit[] {
  const { flags, verb, target } = denoCall(words);
  if (verb === "task") {
    const task = target === undefined ? undefined : tasks[target];
    if (task === undefined) return [];
    // A task may run another; each is read once.
    const others = Object.fromEntries(Object.entries(tasks).filter(([key]) => key !== target));
    return commandHits(task, where, `${place} runs the task "${target}", which`, others);
  }
  if (!/^(?:run|serve|watch|eval|repl|x)$/.test(verb ?? "")) return [];
  // `deno x --install-alias` and `deno x --help` start no package.
  if (verb === "x" && target === undefined) return [];
  const hits: Hit[] = [];
  // `deno x` gives a package every permission unless it is given some.
  const open =
    verb === "x" &&
    !flags.some((flag) => /^(?:--(?:allow|deny|permission)-|-[A-Za-z]*[NERWSIP])/.test(flag));
  if (verb === "eval" || open || allowsAll(flags)) {
    hits.push({
      ruleId: "js-runtime/deno-allow-all",
      severity: "high",
      title: "Deno runs the app with every permission",
      description: `${place} starts Deno with every permission (-A, --allow-all, deno eval, or deno x without permissions of its own), which turns its sandbox off: a hijacked dependency can read every file and secret and run programs.`,
      remediation:
        'Start it with deno run and list only what the app needs, such as --allow-net=0.0.0.0:3000 --allow-env=PORT. In a plan with jsRuntime "deno", those are app.build.denoPermissions.',
      ...where,
    });
  }
  const escapes = ["run", "ffi", "sys"].filter(
    (name) =>
      given(flags, `--allow-${name}`) ||
      (name === "sys" && flags.some((f) => /^-[A-Za-z]*S/.test(f))),
  );
  if (escapes.length > 0) {
    hits.push({
      ruleId: "js-runtime/deno-sandbox-escape",
      severity: "medium",
      title: "Deno may leave its sandbox",
      description: `${place} gives Deno ${escapes.map((name) => `--allow-${name}`).join(", ")}. A program or native library it starts has none of Deno's limits, and sys shows details of the machine.`,
      remediation: `Remove ${escapes.map((name) => `--allow-${name}`).join(", ")}, and use a package that needs neither.`,
      ...where,
    });
  }
  const downloads = !given(flags, "--cached-only") || given(flags, "--reload", "-r");
  if (verb !== "eval" && verb !== "repl" && downloads) {
    hits.push({
      ruleId: "js-runtime/uncached-imports",
      severity: "medium",
      title: "Deno may download code when the app starts",
      description: `${place} starts Deno without --cached-only, so a module missing from the image is downloaded while the app runs: it may be another version than you tested, and the start fails without a network.`,
      remediation:
        "Cache the modules in the build (deno cache --frozen <entry file>) and start with deno run --cached-only --frozen.",
      ...where,
    });
  }
  return hits;
}

/**
 * The findings of a plan's command that names Deno in a form OpsCrew doesn't read in full, or, in
 * Deno's own image (`denoImage`), whose program's name isn't written in it.
 */
function unreadHit(command: string, place: string, known: DenoTasks, denoImage: boolean): Hit[] {
  const names = namesDeno(command);
  if (!names && denoImage && hidesProgram(command)) {
    return [
      {
        ruleId: "js-runtime/hidden-program",
        severity: "medium",
        title: "OpsCrew can't tell which program a command starts",
        description: `${place} takes the name of a program from a variable or a pattern, so OpsCrew can't check it. If it is Deno, it could turn Deno's sandbox off.`,
        remediation:
          "Write the program's name in the command, such as `deno run --cached-only <file>`.",
      },
    ];
  }
  const why = names ? unreadDenoCommand(command, known) : undefined;
  if (why === undefined) return [];
  return [
    {
      ruleId: "js-runtime/deno-command",
      severity: "high",
      title: "OpsCrew can't tell what Deno may do",
      description: `${place} runs Deno in a form OpsCrew doesn't read: ${why}. Such a command could turn Deno's sandbox off.`,
      remediation:
        "Write it as `deno run --cached-only --frozen --allow-net --allow-env=<NAME> <file>`, or as `deno task <name>` for a task of the app that is written so. Before it may come `cd <folder> &&` and NAME=value. The other flags it may have are in OpsCrew's guide to JavaScript runtimes.",
    },
  ];
}

/** The findings of a command that starts Bun, or `bunx` (`x`). */
function bunHits(words: readonly string[], x: boolean, where: Where, place: string): Hit[] {
  const end = words.findIndex((word) => MODULE.test(word));
  const flags = end === -1 ? words : words.slice(0, end);
  const hit = {
    ruleId: "js-runtime/uncached-imports",
    severity: "medium",
    title: "Bun may download packages while the app runs",
    ...where,
  } as const;
  if (flags.some((flag) => flag === "-i" || /^--install=(?:auto|fallback|force)$/.test(flag))) {
    return [
      {
        ...hit,
        description: `${place} turns Bun's auto-install on, so a package missing from the image is downloaded while the app runs, at a version nobody tested.`,
        remediation:
          "Install the packages in the build (bun install --frozen-lockfile --production) and start with bun --no-install.",
      },
    ];
  }
  const verb = words.findIndex((word) => !word.startsWith("-"));
  if (!x && words[verb] !== "x") return [];
  const own = x ? words : words.slice(verb + 1);
  const tool = own.findIndex((word) => !word.startsWith("-"));
  if (tool === -1 || own.slice(0, tool).includes("--no-install")) return [];
  return [
    {
      ...hit,
      description: `${place} runs bunx without --no-install, so a tool missing from the image is downloaded when the command starts, at a version nobody tested.`,
      remediation:
        "Add the tool's package to package.json and write bunx --no-install <tool> (or bun x --no-install <tool>).",
    },
  ];
}

/** The findings of one line of shell. */
function commandHits(
  text: string,
  where: Where,
  place: string,
  tasks: Readonly<Record<string, string>>,
): Hit[] {
  return shellCommands(text).flatMap((words) => wordsHits(words, where, place, tasks));
}

function wordsHits(
  words: readonly string[],
  where: Where,
  place: string,
  tasks: Readonly<Record<string, string>>,
): Hit[] {
  const [name, ...args] = startedProgram(words);
  switch (basename(name ?? "")) {
    case "deno":
      return denoHits(args, where, place, tasks);
    case "dx":
      return denoHits(["x", ...args], where, place, tasks);
    case "bun":
      return bunHits(args, false, where, place);
    case "bunx":
      return bunHits(args, true, where, place);
    default:
      return [];
  }
}

/** The runtime an official image starts when its Dockerfile sets no `ENTRYPOINT`. */
const imageRuntime = (image: string) =>
  /(?:^|\/)denoland\/deno(?:[:@]|$)/.test(image)
    ? "deno"
    : /(?:^|\/)oven\/bun(?:[:@]|$)/.test(image)
      ? "bun"
      : undefined;

/** An instruction's command as Docker starts it: exec form as written, else with a shell. */
function dockerWords(args: string): string[] {
  const text = args.trim();
  return isJsonArray(text) ? commandWords(text) : ["/bin/sh", "-c", text];
}

function isJsonArray(text: string): boolean {
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * What the image runs when it starts, as Docker joins it: an exec-form `ENTRYPOINT` with the `CMD`
 * as its arguments, or the official image's own entrypoint before a `CMD` that names no program.
 */
function startCommand(stages: Stage[]): { words: string[]; line: number } | undefined {
  const chain = finalChain(stages);
  const last = (keyword: string) =>
    chain.flatMap((stage) => stage.instructions).findLast((i) => i.keyword === keyword);
  const entrypoint = last("ENTRYPOINT");
  const cmd = last("CMD");
  const line = (cmd ?? entrypoint)?.line;
  if (line === undefined) return undefined;
  const cmdWords = cmd === undefined ? [] : dockerWords(cmd.args);
  if (entrypoint !== undefined) {
    return { words: [...dockerWords(entrypoint.args), ...cmdWords], line };
  }
  const runtime = imageRuntime(chain[0]?.image ?? "");
  const own =
    runtime !== undefined &&
    /^(?:-|(?:run|serve|task|eval|x)$)|\.[cm]?[jt]sx?$/.test(cmdWords[0] ?? "");
  return { words: own ? [runtime, ...cmdWords] : cmdWords, line };
}

/** The final stage, and every stage it builds on or copies from, however far back. */
function imageStages(stages: readonly Stage[]): Stage[] {
  const used = new Set<Stage>();
  const visit = (stage: Stage) => {
    if (used.has(stage)) return;
    used.add(stage);
    const before = stages.slice(0, stages.indexOf(stage));
    const from = (name: string) => {
      const found =
        before.findLast(({ alias }) => alias === name.toLowerCase()) ??
        (/^\d+$/.test(name) ? before[Number(name)] : undefined);
      if (found !== undefined) visit(found);
    };
    from(stage.image);
    for (const { keyword, args } of stage.instructions) {
      // `COPY --from=build`, `RUN --mount=type=bind,from=build`.
      if (!/^(?:COPY|ADD|RUN)$/.test(keyword)) continue;
      const flags = /^(?:--\S+\s+)*/.exec(args.trim())?.[0] ?? "";
      for (const [, name] of flags.matchAll(/(?:--|,)from=["']?([\w.-]+)/g)) from(name as string);
    }
  };
  const last = stages.at(-1);
  if (last !== undefined) visit(last);
  return stages.filter((stage) => used.has(stage));
}

/** What a value is once Docker or a shell filled in its variables; null when that can't be told. */
type Filled = string | null;

/** `text` with its variables filled in by `lookup`, and by their own `:-` fallback. */
function filled(text: string, lookup: (name: string) => string | null | undefined): Filled {
  let known = true;
  const value = text.replace(
    /\$(?:\{(\w+)(?:(:?[-+])([^}]*))?\}|(\w+))/g,
    (_all, braced: string | undefined, operator = "", other = "", bare: string | undefined) => {
      const found = lookup((braced ?? bare) as string) ?? undefined;
      if (operator.endsWith("-") && (found === undefined || (operator === ":-" && found === ""))) {
        if (other.includes("$")) known = false;
        return other;
      }
      if (found === undefined || operator.endsWith("+")) known = false;
      return found ?? "";
    },
  );
  return known && !/[$`]/.test(value) ? value : null;
}

/** The image's environment as its `ENV` lines set it, with the defaults of the `ARG`s they use. */
function imageEnv(dockerfile: string, stages: Stage[]): Map<string, Filled> {
  const instructions = parseDockerfile(dockerfile);
  const first = instructions.findIndex(({ keyword }) => keyword === "FROM");
  const env = new Map<string, Filled>();
  const globals = new Map<string, Filled>();
  const args = new Map<string, Filled>();
  for (const { keyword, args: text } of instructions.slice(0, Math.max(first, 0))) {
    if (keyword !== "ARG") continue;
    for (const [name, value] of envPairs(keyword, text)) {
      globals.set(name, value === undefined ? null : filled(value, (key) => globals.get(key)));
    }
  }
  const lookup = (name: string) => (env.has(name) ? env.get(name) : args.get(name));
  // A stage has the arguments and variables of those it builds on.
  for (const { keyword, args: text } of finalChain(stages).flatMap((s) => s.instructions)) {
    if (keyword !== "ARG" && keyword !== "ENV") continue;
    for (const [name, value] of envPairs(keyword, text)) {
      if (keyword === "ENV") env.set(name, filled(value ?? "", lookup));
      else
        args.set(name, value === undefined ? (globals.get(name) ?? null) : filled(value, lookup));
    }
  }
  return env;
}

/** A Dockerfile for development or tests, by its name: `Dockerfile.dev`, `.devcontainer/Dockerfile`. */
const isDevelopment = (path: string) =>
  /(?:^|\/)\.devcontainer\//.test(path) ||
  /(?:^|[._-])(?:dev|devel|develop|development|local|tests?|testing|ci)(?=[._-]|$)/i.test(
    basename(path),
  );

/** A `RUN` step's package installs that don't hold to the lockfile. */
function installHits(args: string, where: Where): Hit[] {
  const text = args.trim().replace(/^(?:--\S+\s+)+/, "");
  return commandsIn(dockerWords(text)).flatMap((command): Hit[] => {
    const at = command.findIndex((word) => /^(?:\/\S+\/)?(?:bun|deno)$/.test(word));
    if (at === -1) return [];
    const tool = basename(command[at] as string);
    const [verb, ...rest] = command.slice(at + 1);
    const flags = rest.filter((word) => word.startsWith("-"));
    // `-g` in a group too: `deno install -gArf`.
    if (given(flags, "--global") || flags.some((flag) => /^-[A-Za-z]*g/.test(flag))) return [];
    const frozen = given(flags, "--frozen", "--frozen-lockfile");
    const loose =
      tool === "bun"
        ? // `bun install <package>` adds one; `--production` holds to the lockfile too.
          (verb === "install" || verb === "i") &&
          rest.every((word) => word.startsWith("-")) &&
          !frozen &&
          !given(flags, "--production", "-p")
        : (verb === "install" || verb === "i" || verb === "cache") && !frozen;
    if (!loose) return [];
    const flag = tool === "bun" ? "--frozen-lockfile" : "--frozen";
    return [
      {
        ruleId: "js-runtime/unfrozen-install",
        severity: "medium",
        title: `The build may install other versions than ${tool === "bun" ? "bun.lock" : "deno.lock"}'s`,
        description: `A build step runs ${tool} ${verb} without ${flag}, so an out-of-date lockfile is changed in the build instead of stopping it, and the image can hold versions nobody tested.`,
        remediation: `Add ${flag} to it, and commit the lockfile.`,
        ...where,
      },
    ];
  });
}

const nodeEnvHit = (value: string | undefined, where: Where): Hit => ({
  ruleId: "js-runtime/node-env",
  severity: value === undefined ? "low" : "medium",
  title: "The app doesn't run with NODE_ENV=production",
  description:
    value === undefined
      ? "The image doesn't set NODE_ENV. Many packages then run in development mode: slower, and with error pages that show the app's code."
      : "The image sets NODE_ENV to something else than production. Many packages then run in development mode: slower, and with error pages that show the app's code.",
  remediation: "Set ENV NODE_ENV=production in the stage the app runs from.",
  ...where,
});

/** The findings of a Dockerfile, with the scripts its heredocs hold. */
function dockerfileHits(file: StartFile, input: JsRuntimeConfigInput): Hit[] {
  const { dockerfile, scripts } = heredocs(file);
  const model = startModel([{ path: "Dockerfile", content: dockerfile.content }]);
  const stages = model.dockerfiles[0]?.stages ?? [];
  const tasks = input.tasks ?? {};
  const hits: Hit[] = [];
  for (const { instructions } of imageStages(stages)) {
    for (const { keyword, args, line } of instructions) {
      if (keyword === "RUN") hits.push(...installHits(args, { file: file.path, line }));
    }
  }
  const start = startCommand(stages);
  const commands: { words: string[]; line: number }[] = [
    ...(start === undefined
      ? []
      : commandsIn(start.words).map((words) => ({ words, line: start.line }))),
    ...scripts.flatMap((script) => scriptCommands({ path: file.path, content: script })),
  ];
  const used = new Set<string>(input.runtime === undefined ? [] : [input.runtime]);
  const env = imageEnv(dockerfile.content, stages);
  let value = env.get("NODE_ENV");
  for (const { words, line } of commands) {
    const name = basename(startedProgram(words)[0] ?? "").replace(/^bunx$/, "bun");
    if (name === "bun" || name === "deno") used.add(name);
    const assigned = assignedIn(words).findLast(([key]) => key === "NODE_ENV")?.[1];
    if (assigned !== undefined) value = filled(assigned, (key) => env.get(key));
    hits.push(...wordsHits(words, { file: file.path, line }, file.path, tasks));
  }
  // Deno itself reads no NODE_ENV: only the npm packages of an app do.
  const needed = used.has("bun") || used.has("node");
  // A value that can't be told says nothing, and development images run development mode.
  const wrong = value === undefined ? needed : value !== null && value !== "production";
  if (used.size > 0 && wrong && !isDevelopment(file.path)) {
    const set = model.env.get("NODE_ENV");
    hits.push(
      nodeEnvHit(value ?? undefined, {
        file: file.path,
        line: set === undefined ? start?.line : whereOf(set).line,
      }),
    );
  }
  return hits;
}

const scriptCommands = (file: StartFile) =>
  scriptLines(file.content).flatMap(({ text, line }) =>
    shellCommands(text).map((words) => ({ words, line })),
  );

/** The findings of a JavaScript runtime's image and commands (module comment). */
export function checkJsRuntimeConfig(input: JsRuntimeConfigInput): Finding[] {
  const tasks = input.tasks ?? {};
  const hits = [
    ...(input.files ?? []).flatMap((file) => {
      if (isDockerfile(file.path)) return dockerfileHits(file, input);
      if (!isScript(file.path)) return [];
      return scriptCommands(file).flatMap(({ words, line }) =>
        wordsHits(words, { file: file.path, line }, file.path, tasks),
      );
    }),
    ...(input.commands ?? []).flatMap(({ name, command }) => {
      const found = commandHits(command, {}, name, tasks);
      // Bun's and Node.js's images have no Deno, and no sandbox to open.
      const deno = input.runtime === undefined || input.runtime === "deno";
      if (!deno || found.some(({ ruleId }) => OPENS_SANDBOX.has(ruleId))) return found;
      const { taskDependencies: dependencies = {}, taskFolder: folder = "." } = input;
      const known = { tasks, dependencies, folder };
      return [...found, ...unreadHit(command, name, known, input.runtime === "deno")];
    }),
  ];
  return sortFindings(hits.map(toFinding));
}
