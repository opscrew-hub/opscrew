import { join, posix } from "node:path";
import { isRecord, readTextIfExists } from "@opscrew/core";
import { normalizeAppDir } from "./app-dir";
import { listProjectFiles } from "./files";
import { findDependency, parseJson, type ReadText, readUnits } from "./manifests";
import { basenameRel, depthOf, dirnameRel, isWithin, joinRel, relativeTo } from "./paths";
import { firstLine } from "./runtime-versions";
import { isNonAppEnvDir, isRuntimeCodeFile, isSourceFile } from "./sources";
import { MAX_SOURCE_FILES, stripComments } from "./trusted-proxy";

/** The program that runs a JavaScript or TypeScript app (feature 086). */
export type DetectedJsRuntime = "bun" | "deno" | "node";

/**
 * A fact that names a runtime. `start-script` and `dev-script` are package.json's scripts,
 * `deno-task` is `deno.json`'s `start` task; `fresh`, `oak` and `hono` are the Deno builds of those
 * frameworks, imported by the app's code; `package.json` alone stands for Node.js, the default.
 */
export type JsRuntimeMarker =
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
  /** The app's `start` script (package.json) or task (`deno.json`). */
  start?: { command: string; file: string };
  /**
   * The file the runtime is given: the one the start command (else the dev one) names, which may be
   * build output, else package.json's `module` or `main`, else the code that starts a server.
   */
  entry?: string;
}

const DENO_CONFIGS = ["deno.json", "deno.jsonc"];
const BUN_LOCKFILES = ["bun.lock", "bun.lockb"];

/** The Deno builds of the web frameworks, as an import's resolved specifier. */
const DENO_FRAMEWORKS: readonly [JsRuntimeMarker, RegExp][] = [
  ["fresh", /^(?:\$fresh\/|(?:jsr:)?@fresh\/core\b|https:\/\/deno\.land\/x\/fresh@)/],
  ["oak", /^(?:(?:jsr:)?@oak\/oak\b|npm:@oakserver\/oak\b|https:\/\/deno\.land\/x\/oak@)/],
  ["hono", /^(?:(?:jsr:)?@hono\/hono\b|npm:hono\b|https:\/\/deno\.land\/x\/hono@)/],
];

/** Edge functions a hosted platform runs on Deno, never the app's own server. */
const EDGE_FUNCTIONS = /(?:^|\/)(?:supabase\/functions|netlify\/edge-functions)\//;

const IMPORT = /\b(?:from|import)\s*(?:\(\s*)?["']([^"']+)["']/g;
const BUN_SERVE = /\bBun\.serve\s*[(<]|\bimport\s*\{[^{}]*\bserve\b[^{}]*\}\s*from\s*["']bun["']/;
const DENO_SERVE = /\bDeno\.serve\s*[(<]/;

/**
 * The runtime ({@link JsRuntimeSignals}) of the app in `appDir` (repo-relative, default the
 * repository root), read from the app's folder when it has a package.json or `deno.json`, else from
 * the repository root. Lockfiles and version files may also be at the root.
 *
 * A `start` script decides: what it runs is what production runs, and a package's own command
 * (`next start`) runs on Node.js. Without one (or when it runs a shell script or a binary), the
 * markers of Deno and then Bun do. Next to a package.json, `deno.json` and `deno.lock` may only be
 * tooling, so they need a `start` task that runs Deno, or code for Deno. A Bun lockfile only means
 * that Bun installs the packages.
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
    tasks: denoTasks(config.tasks),
  };

  const scriptStart = commands.scripts.start;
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
  const enginesBun = enginesOf(parseJson(await read(packageFile))).bun;
  if (enginesBun !== undefined) bun.push({ marker: "engines.bun", file: packageFile });
  const elysia = unit === undefined ? undefined : findDependency(unit, "npm", "elysia");
  if (elysia?.dev === false) bun.push({ marker: "elysia", file: packageFile });
  bun.push(...code.bun);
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
      : deno.length > code.deno.length || (code.deno.length > 0 && denoFiles.length > 0);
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

  const named = [useTask ? task : script, dev].find(
    (run) => run.runtime === runtime && run.file !== undefined,
  )?.file;
  const entry =
    (named === undefined ? undefined : inRepo(folder, named)) ??
    (await packageEntry(packageFile, read, files)) ??
    (runtime === "node" ? undefined : code[runtime].find(startsServer)?.file) ??
    (runtime === "deno" ? code.deno[0]?.file : undefined);
  if (entry !== undefined) found.entry = entry;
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

/** JSON with comments and trailing commas, as `deno.json` may hold; `{}` when it isn't an object. */
function parseJsonc(text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  const data = parseJson(
    stripComments(text, "js").replace(
      /("(?:\\.|[^"\\])*")|,(\s*[}\]])/g,
      (_match, quoted?: string, close?: string) => quoted ?? close ?? "",
    ),
  );
  return isRecord(data) ? data : {};
}

function strings(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

const importsOf = (config: Record<string, unknown>) => strings(config.imports);
const enginesOf = (pkg: unknown) => strings(isRecord(pkg) ? pkg.engines : undefined);

/** `deno.json`'s tasks: a command, or an object with one. */
function denoTasks(tasks: unknown): Record<string, string> {
  if (!isRecord(tasks)) return {};
  return strings(
    Object.fromEntries(
      Object.entries(tasks).map(([name, task]) => [name, isRecord(task) ? task.command : task]),
    ),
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

/** The markers of Bun and Deno in `code`, each with the first file that has it. */
async function codeSignals(
  code: readonly string[],
  read: ReadText,
  imports: Readonly<Record<string, string>>,
): Promise<{ bun: JsRuntimeSignal[]; deno: JsRuntimeSignal[] }> {
  const bun = new Map<JsRuntimeMarker, string>();
  const deno = new Map<JsRuntimeMarker, string>();
  const add = (to: Map<JsRuntimeMarker, string>, marker: JsRuntimeMarker, file: string) => {
    if (!to.has(marker)) to.set(marker, file);
  };
  for (const file of code) {
    const text = stripComments((await read(file)) ?? "", "js");
    if (BUN_SERVE.test(text)) add(bun, "Bun.serve", file);
    if (DENO_SERVE.test(text)) add(deno, "Deno.serve", file);
    for (const [, written = ""] of text.matchAll(IMPORT)) {
      if (written === "bun:sqlite") add(bun, "bun:sqlite", file);
      const specifier = resolveImport(written, imports);
      for (const [framework, pattern] of DENO_FRAMEWORKS) {
        if (pattern.test(specifier)) add(deno, framework, file);
      }
    }
  }
  const list = (from: Map<JsRuntimeMarker, string>) =>
    [...from].map(([marker, file]) => ({ marker, file }));
  return { bun: list(bun), deno: list(deno) };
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
}

const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
/** Flags of the runtimes whose value is the next word. */
const VALUE_FLAGS = new Set([
  "-c",
  "-r",
  "--config",
  "--cwd",
  "--env-file",
  "--import",
  "--import-map",
  "--loader",
  "--preload",
  "--require",
]);
/** Subcommands of Bun and Deno that never run the app. */
const TOOLING = new Set(
  "add bench build cache check compile fmt i install lint test upgrade".split(" "),
);

/**
 * What `command` runs, through the package scripts and Deno tasks it names (`seen`, those already
 * followed): its last part (`build && node server.js`), without variables set before it.
 */
function runs(
  command: string | undefined,
  commands: Commands,
  seen: ReadonlySet<string> = new Set(),
): Run {
  const words = (command?.split(/&&|;/).at(-1) ?? "")
    .split(/\s+/)
    .map((word) => word.replace(/^["']|["']$/g, ""))
    .filter((word) => word !== "");
  while (words[0] !== undefined && /^(?:\w+=.*|cross-env|env|exec)$/.test(words[0])) words.shift();
  const [program, ...args] = words;
  if (program === undefined) return {};
  const [first, second] = positional(args);
  const follow = (kind: keyof Commands, name: string | undefined): Run | undefined => {
    const next = name === undefined ? undefined : commands[kind][name];
    const key = `${kind}:${name}`;
    return next === undefined || seen.has(key)
      ? undefined
      : runs(next, commands, new Set([...seen, key]));
  };
  const withFile = (runtime: DetectedJsRuntime, file: string | undefined): Run =>
    file !== undefined && SCRIPT_FILE.test(file) && !/^(?:https?|jsr|npm):/.test(file)
      ? { runtime, file }
      : { runtime };

  switch (program) {
    case "deno": {
      if (first === undefined || TOOLING.has(first)) return {};
      if (first === "task") {
        return withFile("deno", (follow("tasks", second) ?? follow("scripts", second))?.file);
      }
      return withFile("deno", first === "run" || first === "serve" ? second : first);
    }
    case "bun":
    case "bunx": {
      // Bun runs a package's command on Node.js, as its first line asks, unless `--bun` is given.
      const forced = args.includes("--bun");
      const command: Run = { runtime: forced ? "bun" : "node" };
      if (program === "bunx" || first === "x") return command;
      if (first === undefined || TOOLING.has(first)) return {};
      const target = first === "run" ? second : first;
      if (target !== undefined && (SCRIPT_FILE.test(target) || target.startsWith("."))) {
        return withFile("bun", target);
      }
      const script = follow("scripts", target);
      if (script === undefined) return command;
      return forced ? { ...script, runtime: "bun" } : script;
    }
    case "npm":
    case "pnpm":
    case "yarn":
      return follow("scripts", first === "run" ? second : first) ?? { runtime: "node" };
    default:
      // A shell script or a program of the app's own (one `bun build --compile` made).
      if (/^(?:ba)?sh$|\.sh$/.test(program)) return {};
      if (/^\.{0,2}\//.test(program) && !program.includes("node_modules/.bin/")) return {};
      return withFile("node", first);
  }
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
 * (`packageManager` then `engines.bun` for Bun, `volta` then `engines.node` for Node.js).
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
  if (runtime === "deno") return undefined;
  for (const folder of folders) {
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
  return undefined;
}
