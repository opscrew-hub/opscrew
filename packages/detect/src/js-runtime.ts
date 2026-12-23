import { join, posix } from "node:path";
import { isRecord, readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { listProjectFiles } from "./files";
import { detectFrameworks } from "./frameworks";
import { findDependency, parseJson, type ReadText, readUnits } from "./manifests";
import { basenameRel, depthOf, dirnameRel, isWithin, joinRel, relativeTo } from "./paths";
import { parseJsonc } from "./release/context";
import { miseVersions, toolVersions } from "./runtime-evidence";
import { firstLine } from "./runtime-versions";
import { isNonAppEnvDir, isRuntimeCodeFile, isSourceFile } from "./sources";
import { MAX_SOURCE_FILES, stripComments } from "./trusted-proxy";

/** The program that runs a JavaScript or TypeScript app (feature 086). */
export type DetectedJsRuntime = "bun" | "deno" | "node";

/**
 * A fact that names a runtime. `start-script` and `dev-script` are package.json's
 * scripts (`start-script` is `start`, `start:prod` or `serve`),
 * `deno-task` is `deno.json`'s `start` task; `fresh`, `oak` and `hono` are the Deno builds of those
 * frameworks, imported by the app's code; `package.json` alone stands for Node.js, the default.
 * `bun-adapter` is a package that builds a framework's app for Bun, `bun-import` a `bun:` module
 * other than `bun:sqlite`.
 */
export type JsRuntimeMarker =
  | "bun-adapter"
  | "bun-import"
  | "bun-lockfile"
  | "Bun.serve"
  | "bun:sqlite"
  | "deno-config"
  | "deno-lockfile"
  | "deno-task"
  | "Deno.serve"
  | "dev-script"
  | "elysia"
  | "engines.bun"
  | "fresh"
  | "hono"
  | "oak"
  | "package.json"
  | "start-script";

/** A marker and the file it was found in, repo-relative. */
export interface JsRuntimeSignal {
  marker: JsRuntimeMarker;
  file: string;
}

/**
 * Which runtime a JavaScript or TypeScript app runs on, and how it starts (feature 086). Paths are
 * repo-relative.
 */
export interface JsRuntimeSignals {
  /** Absent when the app has no package.json, Deno files, or code for Bun or Deno. */
  runtime?: DetectedJsRuntime;
  /** What decided `runtime`, the strongest first. */
  signals: JsRuntimeSignal[];
  /** The version of `runtime` the app declares, as written (a range included), and where. */
  version?: { version: string; file: string };
  /** The script (package.json) or task (`deno.json`) that starts the app. */
  start?: { command: string; file: string };
  /**
   * The file the runtime is given: the one the start command (else the dev one) names, which may be
   * build output, else package.json's `module` or `main`, else the code that starts a server.
   */
  entry?: string;
  /** The start command is `deno serve`, which serves the entry file's default export. */
  serve?: true;
  /** For Deno, what `deno task <name>` runs: package.json's scripts, `deno.json`'s tasks over them. */
  tasks?: Record<string, string>;
  /** For Deno, the tasks `deno.json` says run before one, by its name. */
  taskDependencies?: Record<string, string[]>;
  /** For Deno, the package the app's code imports that can load pino, a logger. */
  logger?: "fastify" | "pino";
}

/** Packages that build a framework's app into a server for Bun. */
const BUN_ADAPTERS = ["@sveltejs/adapter-bun", "@nurodev/astro-bun", "svelte-adapter-bun"];
/** Frameworks with their own Node.js server that `detectFrameworks` doesn't name. */
const TANSTACK_START = ["@tanstack/react-start", "@tanstack/solid-start"];
const DENO_CONFIGS = ["deno.json", "deno.jsonc"];
const BUN_LOCKFILES = ["bun.lock", "bun.lockb"];

/** The Deno builds of the web frameworks, as an import's resolved specifier. */
const DENO_FRAMEWORKS: readonly [JsRuntimeMarker, RegExp][] = [
  ["fresh", /^(?:\$fresh\/|(?:jsr:)?@fresh\/core\b|https:\/\/deno\.land\/x\/fresh@)/],
  ["oak", /^(?:(?:jsr:)?@oak\/oak\b|npm:@oakserver\/oak\b|https:\/\/deno\.land\/x\/oak@)/],
  ["hono", /^(?:(?:jsr:)?@hono\/hono\b|npm:hono\b|https:\/\/deno\.land\/x\/hono@)/],
];

/** Packages that log with pino: Fastify only when its logger is on, the others always. */
const LOGGERS = /^(?:npm:)?(?:(fastify)|pino|pino-http|nestjs-pino|hono-pino)(?:[@/]|$)/;

/** Edge functions a hosted platform runs on Deno, never the app's own server. */
const EDGE_FUNCTIONS = /(?:^|\/)(?:supabase\/functions|netlify\/edge-functions)\//;

const IMPORT = /\b(?:from|import)\s*(?:\(\s*)?["']([^"']+)["']/g;
const BUN_SERVE = /\bBun\.serve\s*[(<]/;
const DENO_SERVE = /\bDeno\.serve\s*[(<]/;

/**
 * The runtime ({@link JsRuntimeSignals}) of the app in `appDir` (repo-relative, default the
 * repository root), read from the app's folder when it has a package.json or `deno.json`, else from
 * the repository root. Lockfiles and version files may also be at the root.
 *
 * The first of the scripts `start` and `start:prod` that is certain to run one decides, or `serve`
 * without either. Otherwise the markers of Deno and then Bun decide, and an app with neither runs
 * on Node.js. With a framework that has its own Node.js server (Next.js), `elysia` and
 * `engines.bun` are no markers. Elysia is a marker only when the app's code imports more than its types and the app
 * doesn't run on Node.js, by its adapter or its dev script. Next to a package.json, `deno.json`
 * and `deno.lock` may only be tooling, so they need a `start` task that runs Deno, or code for
 * Deno. A Bun lockfile only means that Bun installs the packages.
 */
export async function detectJsRuntime(root: string, appDir = "."): Promise<JsRuntimeSignals> {
  const dir = normalizeAppDir(appDir);
  const listed = await listProjectFiles(root);
  const files = new Set(listed.files);
  const read: ReadText = async (file) =>
    files.has(file) ? await readTextIfExists(join(root, ...file.split("/"))) : undefined;
  const folders = dir === "." ? ["."] : [dir, "."];
  const inFolders = (names: readonly string[]) =>
    folders.flatMap((f) => names.map((name) => joinRel(f, name))).find((file) => files.has(file));

  const manifestNames = ["package.json", ...DENO_CONFIGS];
  const folder =
    folders.find((f) => manifestNames.some((name) => files.has(joinRel(f, name)))) ?? dir;
  const packageFile = joinRel(folder, "package.json");
  const [unit] = await readUnits(files.has(packageFile) ? [packageFile] : [], read);
  const configFile = DENO_CONFIGS.map((name) => joinRel(folder, name)).find((f) => files.has(f));
  const config = parseJsonc(configFile === undefined ? undefined : await read(configFile));
  const commands: Commands = {
    scripts: unit?.packageJson?.scripts ?? {},
    tasks: denoTasks(config),
  };

  // The first of `start` and `start:prod` that is certain (`nest start` isn't, `node dist/main`
  // is). `serve` often runs a static or mock server beside them, so it counts only alone.
  const { start, "start:prod": startProd, serve } = commands.scripts;
  const certain = (command: string | undefined) => runs(command, commands).runtime !== undefined;
  const scriptStart =
    [start, startProd].find(certain) ?? start ?? startProd ?? (certain(serve) ? serve : undefined);
  const taskStart = commands.tasks.start;
  const script = runs(scriptStart, commands);
  const task = runs(taskStart, commands);
  const dev = runs(commands.scripts.dev, commands);

  // The import map of a Deno workspace is the root's, with the member's own over it.
  const imports = {
    ...(folder === "." ? {} : importsOf(parseJsonc(await firstText(DENO_CONFIGS, read)))),
    ...importsOf(config),
  };
  const code = await codeSignals(appCode(listed.files, dir), read, imports);

  const bun: JsRuntimeSignal[] = [];
  const deno: JsRuntimeSignal[] = [];
  if (script.runtime === "bun") bun.push({ marker: "start-script", file: packageFile });
  if (script.runtime === "deno") deno.push({ marker: "start-script", file: packageFile });
  if (task.runtime === "deno" && configFile !== undefined) {
    deno.push({ marker: "deno-task", file: configFile });
  }
  const npm = (name: string) =>
    unit === undefined ? undefined : findDependency(unit, "npm", name);
  // Next.js and the like serve their app on Node.js, with an Elysia route or `engines.bun` too:
  // only what can't run on Node.js, or runs the app's own file on Bun, outweighs them.
  const nodeFramework =
    unit !== undefined &&
    (TANSTACK_START.some((name) => npm(name) !== undefined) ||
      detectFrameworks(unit).some(
        ({ name, role }) => role === "ssr" || role === "astro" || name === "redwood",
      ));
  const enginesBun = enginesOf(parseJson(await read(packageFile))).bun;
  if (enginesBun !== undefined && !nodeFramework) {
    bun.push({ marker: "engines.bun", file: packageFile });
  }
  if (BUN_ADAPTERS.some((name) => npm(name) !== undefined)) {
    bun.push({ marker: "bun-adapter", file: packageFile });
  }
  // Elysia also runs on Node.js, with its adapter.
  const onNode = dev.runtime === "node" && dev.file !== undefined;
  const elysia =
    npm("elysia")?.dev === false &&
    npm("@elysiajs/node")?.dev !== false &&
    !onNode &&
    !nodeFramework;
  bun.push(...code.bun.filter(({ marker }) => marker !== "elysia" || elysia));
  deno.push(...code.deno);
  // A dev script counts only when it runs the app's own file: `bunx --bun vite` is a build tool.
  if (scriptStart === undefined && dev.file !== undefined) {
    if (dev.runtime === "bun") bun.push({ marker: "dev-script", file: packageFile });
    if (dev.runtime === "deno") deno.push({ marker: "dev-script", file: packageFile });
  }

  const denoLock = inFolders(["deno.lock"]);
  const denoFiles: JsRuntimeSignal[] = [
    ...(configFile === undefined ? [] : [{ marker: "deno-config" as const, file: configFile }]),
    ...(denoLock === undefined ? [] : [{ marker: "deno-lockfile" as const, file: denoLock }]),
  ];
  const bunLock = inFolders(BUN_LOCKFILES);

  const isDeno =
    unit === undefined
      ? deno.length + denoFiles.length > 0
      : deno.length > code.deno.length ||
        // Beside such a framework, Deno code can be a helper of its own.
        (!nodeFramework && code.deno.length > 0 && denoFiles.length > 0);
  const runtime =
    script.runtime ??
    (isDeno ? "deno" : bun.length > 0 ? "bun" : unit === undefined ? undefined : "node");
  if (runtime === undefined) return { signals: [] };

  const found: JsRuntimeSignals = { runtime, signals: [] };
  if (runtime === "deno") found.signals = [...deno, ...denoFiles];
  else if (runtime === "bun") {
    found.signals = [
      ...bun,
      ...(bunLock === undefined ? [] : [{ marker: "bun-lockfile" as const, file: bunLock }]),
    ];
  } else {
    const marker = script.runtime === "node" ? "start-script" : "package.json";
    found.signals = [{ marker, file: packageFile }];
  }

  const version = await declaredVersion(runtime, [...new Set([folder, "."])], read);
  if (version !== undefined) found.version = version;

  const useTask =
    taskStart !== undefined &&
    (scriptStart === undefined || (runtime === "deno" && script.runtime !== "deno"));
  if (useTask && configFile !== undefined) found.start = { command: taskStart, file: configFile };
  else if (scriptStart !== undefined) found.start = { command: scriptStart, file: packageFile };

  const run = [useTask ? task : script, dev].find(
    (run) => run.runtime === runtime && run.file !== undefined,
  );
  const written = run?.file;
  const named = written === undefined ? undefined : entryFile(folder, written, files);
  // `node .` runs package.json's `main` when it has one, which may be build output; `bun .` runs
  // its `module` first.
  const fields = strings(parseJson(await read(packageFile)));
  const main = (runtime === "bun" ? fields.module : undefined) ?? fields.main;
  const wholeFolder = written !== undefined && inRepo(folder, written) === inRepo(folder, ".");
  const entry =
    (wholeFolder && main !== undefined ? entryFile(folder, main, files) : named) ??
    (await packageEntry(packageFile, read, files)) ??
    (runtime === "node" ? undefined : code[runtime].find(startsServer)?.file) ??
    (runtime === "deno" ? code.deno[0]?.file : undefined);
  if (entry !== undefined) found.entry = entry;
  if (runtime === "deno") {
    if (run?.serve) found.serve = true;
    const tasks = { ...commands.scripts, ...commands.tasks };
    if (Object.keys(tasks).length > 0) found.tasks = tasks;
    const before = taskDependencies(config);
    if (Object.keys(before).length > 0) found.taskDependencies = before;
    if (code.logger !== undefined) found.logger = code.logger;
  }
  return found;
}

const startsServer = ({ marker }: JsRuntimeSignal) =>
  marker === "Bun.serve" || marker === "Deno.serve";

/** The text of the first of `names` at the repository root. */
async function firstText(names: readonly string[], read: ReadText): Promise<string | undefined> {
  for (const name of names) {
    const text = await read(name);
    if (text !== undefined) return text;
  }
  return undefined;
}

function strings(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

const importsOf = (config: unknown) => strings(isRecord(config) ? config.imports : undefined);
const enginesOf = (pkg: unknown) => strings(isRecord(pkg) ? pkg.engines : undefined);

/** `deno.json`'s tasks: a command, or an object with one. */
function denoTasks(config: unknown): Record<string, string> {
  const tasks = isRecord(config) ? config.tasks : undefined;
  if (!isRecord(tasks)) return {};
  return strings(
    Object.fromEntries(
      Object.entries(tasks).map(([name, task]) => [name, isRecord(task) ? task.command : task]),
    ),
  );
}

/** The tasks `deno.json` says run before one of its tasks. */
function taskDependencies(config: unknown): Record<string, string[]> {
  const tasks = isRecord(config) ? config.tasks : undefined;
  if (!isRecord(tasks)) return {};
  return Object.fromEntries(
    Object.entries(tasks).flatMap(([name, task]) => {
      const before = isRecord(task) && Array.isArray(task.dependencies) ? task.dependencies : [];
      return before.length === 0 ? [] : [[name, before.map(String)]];
    }),
  );
}

/** The app's own JavaScript and TypeScript, shallowest first, without another app's in a subfolder. */
function appCode(files: readonly string[], dir: string): string[] {
  const nested = files
    .filter((file) => ["package.json", ...DENO_CONFIGS].includes(basenameRel(file)))
    .map(dirnameRel)
    .filter((folder) => folder !== dir && isWithin(dir, folder));
  return files
    .filter((file) => {
      if (!isWithin(dir, file) || !isSourceFile(file) || !/\.[cm]?[jt]sx?$/.test(file))
        return false;
      const own = relativeTo(dir, file);
      return (
        isRuntimeCodeFile(own) &&
        !isNonAppEnvDir(own) &&
        !EDGE_FUNCTIONS.test(own) &&
        !nested.some((folder) => isWithin(folder, file))
      );
    })
    .sort((a, b) => depthOf(a) - depthOf(b) || (a < b ? -1 : 1))
    .slice(0, MAX_SOURCE_FILES);
}

/** The markers of Bun and Deno in `code`, each with the first file that has it, and its logger. */
async function codeSignals(
  code: readonly string[],
  read: ReadText,
  imports: Readonly<Record<string, string>>,
): Promise<{
  bun: JsRuntimeSignal[];
  deno: JsRuntimeSignal[];
  logger: JsRuntimeSignals["logger"];
}> {
  const bun = new Map<JsRuntimeMarker, string>();
  const deno = new Map<JsRuntimeMarker, string>();
  let logger: JsRuntimeSignals["logger"];
  const add = (to: Map<JsRuntimeMarker, string>, marker: JsRuntimeMarker, file: string) => {
    if (!to.has(marker)) to.set(marker, file);
  };
  for (const file of code) {
    const text = stripComments((await read(file)) ?? "", "js");
    if (BUN_SERVE.test(text)) add(bun, "Bun.serve", file);
    if (DENO_SERVE.test(text)) add(deno, "Deno.serve", file);
    let end = 0;
    for (const match of text.matchAll(IMPORT)) {
      const [statement, written = ""] = match;
      // `import "x"` and `import("x")` have no names; `from "x"` has them before it.
      const names = statement.startsWith("from")
        ? importedValues(text.slice(end, match.index))
        : ["*"];
      end = match.index + statement.length;
      if (written === "bun" && names.includes("serve")) add(bun, "Bun.serve", file);
      if (written === "elysia" && names.length > 0) add(bun, "elysia", file);
      // Bun's test runner often tests an app that runs on Node.js.
      if (written.startsWith("bun:") && written !== "bun:test" && names.length > 0) {
        add(bun, written === "bun:sqlite" ? "bun:sqlite" : "bun-import", file);
      }
      const specifier = resolveImport(written, imports);
      for (const [framework, pattern] of DENO_FRAMEWORKS) {
        if (pattern.test(specifier)) add(deno, framework, file);
      }
      const logs = names.length === 0 ? null : LOGGERS.exec(specifier);
      if (logs !== null && logger !== "pino") logger = logs[1] === undefined ? "pino" : "fastify";
    }
  }
  const list = (from: Map<JsRuntimeMarker, string>) =>
    [...from].map(([marker, file]) => ({ marker, file }));
  return { bun: list(bun), deno: list(deno), logger };
}

/**
 * The names an import or re-export takes as values, from the text between the import before it and
 * its `from`: none for `import type { A }` or `import { type A }`.
 */
function importedValues(text: string): string[] {
  const clause = text.split(/\b(?:import|export)\b/).at(-1) ?? "";
  if (/^\s*type\s*[\w$*{]/.test(clause)) return [];
  return clause
    .split(/[{},]/)
    .map((part) => part.trim())
    .filter((part) => part !== "" && !/^type\s/.test(part))
    .map((part) => part.split(/\s/)[0] ?? part);
}

/** What `specifier` stands for in an import map: its own entry, else the longest `prefix/` one. */
function resolveImport(specifier: string, imports: Readonly<Record<string, string>>): string {
  const key = Object.keys(imports)
    .filter((k) => k === specifier || (k.endsWith("/") && specifier.startsWith(k)))
    .sort((a, b) => b.length - a.length)[0];
  return key === undefined ? specifier : `${imports[key]}${specifier.slice(key.length)}`;
}

/** The app's named commands: package.json's scripts and `deno.json`'s tasks. */
interface Commands {
  scripts: Readonly<Record<string, string>>;
  tasks: Readonly<Record<string, string>>;
}

/** What a command runs: the runtime (absent when it can't be told) and the script file, as written. */
interface Run {
  runtime?: DetectedJsRuntime;
  file?: string;
  /** It is `deno serve`. */
  serve?: true;
}

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
/** A path without an extension: `.`, `./src` or `src/index`. */
const BARE_PATH = /^\.$|\/[^./]+\/?$/;
const REMOTE = /^(?:https?|jsr|npm):/;
/** Programs that always run the file they are given on Node.js. */
const NODE_PROGRAMS = new Set(["node", "nodejs", "nodemon", "ts-node", "ts-node-dev", "tsx"]);
/** Flags of the runtimes whose value is the next word. */
const VALUE_FLAGS = new Set([
  "-c",
  "-r",
  "--config",
  "--env-file",
  "--import",
  "--import-map",
  "--loader",
  "--preload",
  "--require",
]);
/** Flags that run a command in another folder or workspace package. */
const ELSEWHERE = /^(?:--(?:cwd|dir|filter|prefix|workspaces?)(?:=|$)|-[CFw]$)/;
/** Subcommands of Bun and Deno that never run the app. */
const TOOLING = new Set(
  "add bench build cache check compile fmt i install lint test upgrade".split(" "),
);

/**
 * What `command` runs, when that is certain: its last part (`build && node server.js`), through the
 * package scripts and Deno tasks it names (`seen`, those already followed), a wrapper's `--`,
 * `dotenv`, `env-cmd`, and `npx` before Bun or a Node.js program. Any other command, a package's own (`next start`) included, gives no runtime.
 */
function runs(
  command: string | undefined,
  commands: Commands,
  seen: ReadonlySet<string> = new Set(),
): Run {
  const last = command?.split(/&&|;/).at(-1) ?? "";
  // A quote left open: the split went through another program's argument (`concurrently "a && b"`).
  if ((last.match(/"/g)?.length ?? 0) % 2 === 1 || (last.match(/'/g)?.length ?? 0) % 2 === 1) {
    return {};
  }
  const words = last
    .split(/\s+/)
    .map((word) => word.replace(/^["']|["']$/g, ""))
    .filter((word) => word !== "");
  if (words.includes("&") || words.includes("||")) return {};
  const pipe = words.indexOf("|");
  const run = runsWords(pipe === -1 ? words : words.slice(0, pipe), commands, seen);
  // After `cd server &&` the file is relative to another folder.
  return /(?:^|[;&\s])cd\s/.test(command ?? "") && run.runtime ? { runtime: run.runtime } : run;
}

function runsWords(all: readonly string[], commands: Commands, seen: ReadonlySet<string>): Run {
  const start = all.findIndex((word) => !/^(?:\w+=.*|cross-env|env|exec)$/.test(word));
  const [program, ...args] = start === -1 ? [] : all.slice(start);
  if (program === undefined) return {};
  const follow = (kind: keyof Commands, name: string | undefined): Run => {
    const next = name === undefined ? undefined : commands[kind][name];
    const key = `${kind}:${name}`;
    return next === undefined || seen.has(key) ? {} : runs(next, commands, new Set([...seen, key]));
  };
  const on = (runtime: DetectedJsRuntime, file: string | undefined): Run =>
    file === undefined ? { runtime } : { runtime, file };

  if (NODE_PROGRAMS.has(program)) {
    // nodemon can run another program (`--exec bun`).
    if (args.includes("--exec") || args.includes("-x")) return {};
    return on("node", fileIn(positional(args)));
  }
  switch (program) {
    case "deno": {
      const [first, name] = positional(args);
      if (first !== undefined && TOOLING.has(first)) return {};
      if (first === "task") {
        // package.json's script of that name runs only when `deno.json` has no such task.
        const kind = name !== undefined && commands.tasks[name] !== undefined ? "tasks" : "scripts";
        const { file, serve } = follow(kind, name);
        return { ...on("deno", file), ...(serve ? { serve } : {}) };
      }
      return {
        ...on("deno", fileIn(positional(args))),
        ...(first === "serve" ? { serve: true } : {}),
      };
    }
    case "bun":
    case "bunx": {
      if (args.some((word) => ELSEWHERE.test(word))) return {};
      // Bun runs a package's command as its first line asks, on Node.js, unless `--bun` is given.
      const forced: Run = args.includes("--bun") ? { runtime: "bun" } : {};
      const [first] = positional(args);
      if (program === "bunx" || first === "x") return forced;
      if (first !== undefined && TOOLING.has(first)) return {};
      const target = targetOf(
        first === "run" ? args.slice(args.indexOf("run") + 1) : args,
        commands,
      );
      if (target !== undefined && isFile(target)) return on("bun", target);
      return { ...follow("scripts", target), ...forced };
    }
    case "npm":
    case "pnpm":
    case "yarn": {
      if (args.some((word) => ELSEWHERE.test(word))) return {};
      const [first, second] = positional(args);
      return follow("scripts", first === "run" ? second : first);
    }
    case "npx": {
      const at = args.findIndex((word) => !word.startsWith("-"));
      const name = args[at]?.replace(/@.*$/, "") ?? "";
      return name === "bun" || NODE_PROGRAMS.has(name)
        ? runsWords([name, ...args.slice(at + 1)], commands, seen)
        : {};
    }
    default: {
      const inner = args.indexOf("--");
      if (inner !== -1) return runsWords(args.slice(inner + 1), commands, seen);
      if (program !== "dotenv" && program !== "env-cmd") return {};
      // `dotenv -e .env node server.js`: the command starts at the first word that isn't a flag or
      // may be one's value.
      const at = args.findIndex(
        (word, index) => !word.startsWith("-") && !/^-[^=]*$/.test(args[index - 1] ?? ""),
      );
      return at === -1 ? {} : runsWords(args.slice(at), commands, seen);
    }
  }
}

const isFile = (word: string) =>
  !REMOTE.test(word) && (SCRIPT_FILE.test(word) || BARE_PATH.test(word));

/** The file among `words`: the first script, else the first path without an extension. */
const fileIn = (words: readonly string[]) =>
  words.find((word) => SCRIPT_FILE.test(word) && !REMOTE.test(word)) ?? words.find(isFile);

/**
 * The file or package script `bun` is given: the first word that isn't a flag. One after a flag may
 * be the flag's value (`--port 3000`), so it counts only as a file or a script of the app.
 */
function targetOf(args: readonly string[], { scripts }: Commands): string | undefined {
  return args.find((word, index) => {
    const before = args[index - 1] ?? "";
    if (word.startsWith("-") || VALUE_FLAGS.has(before)) return false;
    return !before.startsWith("-") || isFile(word) || scripts[word] !== undefined;
  });
}

/** The words of `args` that are neither flags nor the value of one. */
function positional(args: readonly string[]): string[] {
  return args.filter(
    (word, index) => !word.startsWith("-") && !VALUE_FLAGS.has(args[index - 1] ?? ""),
  );
}

/** `file` of `folder` as a repo-relative path; undefined outside the repository. */
function inRepo(folder: string, file: string): string | undefined {
  const path = posix.normalize(joinRel(folder, file));
  return path.startsWith("../") || path.startsWith("/") ? undefined : path;
}

/** The repo-relative file a command names, with its extension found when it is left out. */
function entryFile(folder: string, file: string, files: ReadonlySet<string>): string | undefined {
  const path = inRepo(folder, file)?.replace(/\/$/, "");
  if (path === undefined || SCRIPT_FILE.test(path)) return path;
  return [path, joinRel(path, "index")]
    .flatMap((name) => ["ts", "tsx", "js", "mjs", "mts"].map((ext) => `${name}.${ext}`))
    .find((candidate) => files.has(candidate));
}

/** package.json's `module`, else its `main`, when the file is in the repository. */
async function packageEntry(
  packageFile: string,
  read: ReadText,
  files: ReadonlySet<string>,
): Promise<string | undefined> {
  const { module, main } = strings(parseJson(await read(packageFile)));
  return [module, main]
    .map((file) => (file === undefined ? undefined : inRepo(dirnameRel(packageFile), file)))
    .find((file) => file !== undefined && files.has(file));
}

/** The files that hold only a version, by runtime. */
const VERSION_FILES: Record<DetectedJsRuntime, readonly string[]> = {
  bun: [".bun-version"],
  deno: [".dvmrc"],
  node: [".nvmrc", ".node-version"],
};

/**
 * The version of `runtime` declared in `folders`, nearest first: a version file, else package.json's
 * (`packageManager` then `engines.bun` for Bun, `volta` then `engines.node` for Node.js), else
 * `.tool-versions` or `mise.toml`.
 */
async function declaredVersion(
  runtime: DetectedJsRuntime,
  folders: readonly string[],
  read: ReadText,
): Promise<JsRuntimeSignals["version"]> {
  for (const name of VERSION_FILES[runtime]) {
    for (const folder of folders) {
      const file = joinRel(folder, name);
      const version = firstLine(await read(file));
      if (version !== undefined) return { version, file };
    }
  }
  for (const folder of runtime === "deno" ? [] : folders) {
    const file = joinRel(folder, "package.json");
    const pkg = parseJson(await read(file));
    if (!isRecord(pkg)) continue;
    const pinned =
      runtime === "bun"
        ? /^bun@([^+]+)/.exec(String(pkg.packageManager))?.[1]
        : strings(pkg.volta).node;
    const version = pinned ?? enginesOf(pkg)[runtime];
    if (version !== undefined) return { version, file };
  }
  for (const [name, versions] of [
    [".tool-versions", toolVersions],
    ["mise.toml", miseVersions],
  ] as const) {
    for (const folder of folders) {
      const file = joinRel(folder, name);
      const [version] = versions((await read(file)) ?? "", runtime);
      if (version !== undefined) return { version, file };
    }
  }
  return undefined;
}
