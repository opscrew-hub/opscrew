/**
 * Feature 086's static check of a Bun or Deno image, and of a hardened Node.js one (T8606): the
 * Dockerfile that builds it, the commands its containers start with (OpsCrew's entrypoint
 * included) and its environment. `opscrew scan` runs it on every Dockerfile that uses Bun or Deno,
 * design on the plan's own commands, and OpsCrew's renderers on every image they write, where any
 * finding is a fault of OpsCrew's.
 *
 * - `js-runtime/deno-allow-all` (high): Deno started with every permission (`-A`, `--allow-all`);
 * - `js-runtime/deno-sandbox-escape` (medium): `--allow-run`, `--allow-ffi` or `--allow-sys`;
 * - `js-runtime/uncached-imports` (medium): a server that may download code while it runs: Deno
 *   without `--cached-only`, or Bun with auto-install turned on;
 * - `js-runtime/unfrozen-install` (medium): `bun install`, `deno install` or `deno cache` that may
 *   take other versions than the lockfile's;
 * - `js-runtime/node-env`: `NODE_ENV` set to something else than `production` (medium), or not set
 *   for Bun or Node.js (low).
 *
 * A finding names flags, files and variables; it holds no other text from a file.
 */
import type { Finding, Severity } from "@opscrew/contracts";
import type { JsRuntime } from "@opscrew/plan-schema";
import { shellWords } from "../rules/config";
import { createFinding, sortFindings } from "../scan/finding";
import {
  assignedIn,
  commandsOf,
  commandWords,
  finalChain,
  heredocs,
  isDockerfile,
  isScript,
  type Stage,
  type StartFile,
  scriptLines,
  simpleCommands,
  startModel,
  type Where,
  whereOf,
} from "../scan/start-commands";
import { basename } from "../scan/text";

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
}

const SOURCE = "opscrew-js-runtime";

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

/** Programs that start the command after their own options. */
const WRAPPERS = new Set(["exec", "env", "tini", "dumb-init", "nohup", "nice", "docker-init"]);

/** A simple command from its program on, without wrappers, their options and assignments. */
function program(words: readonly string[]): string[] {
  let at = 0;
  while (at < words.length) {
    const word = words[at] as string;
    const wrapper = WRAPPERS.has(basename(word));
    if (!wrapper && !/^[A-Za-z_]\w*=/.test(word) && !(at > 0 && word.startsWith("-"))) break;
    at++;
  }
  return words.slice(at);
}

/** Deno's flags whose value is the next word. */
const VALUE_FLAGS =
  /^(?:-[cL]|--(?:config|log-level|import-map|preload|import|require|cert|host|port|location|seed))$/;
/** The module `deno run` is given: what follows it is the app's own. */
const MODULE = /\.(?:[cm]?[jt]sx?|wasm)$|^(?:https?|jsr|npm|file|data):/;

/** The flags of Deno's own among `words`, up to the module it runs. */
function denoFlags(words: readonly string[]): string[] {
  const end = words.findIndex(
    (word, index) => MODULE.test(word) && !VALUE_FLAGS.test(words[index - 1] ?? ""),
  );
  return (end === -1 ? words : words.slice(0, end)).filter((word) => word.startsWith("-"));
}

const given = (flags: readonly string[], ...names: string[]) =>
  flags.some((flag) => names.includes(flag.replace(/=.*$/, "")) && !flag.endsWith("=false"));

/** The findings of a command that starts Deno; `place` says where it is. */
function denoHits(
  words: readonly string[],
  where: Where,
  place: string,
  tasks: Readonly<Record<string, string>>,
): Hit[] {
  const first = words.find(
    (word, index) => !word.startsWith("-") && !VALUE_FLAGS.test(words[index - 1] ?? ""),
  );
  if (first === "task") {
    const name = words.slice(words.indexOf("task") + 1).find((word) => !word.startsWith("-"));
    const task = name === undefined ? undefined : tasks[name];
    if (task === undefined) return [];
    // A task may run another; each is read once.
    const others = Object.fromEntries(Object.entries(tasks).filter(([key]) => key !== name));
    return commandHits(task, where, `${place} runs the task "${name}", which`, others);
  }
  const flags = denoFlags(words);
  // `deno main.ts` runs the module as `deno run` does.
  const runs = first !== undefined && (/^(?:run|serve|eval)$/.test(first) || MODULE.test(first));
  if (!runs) return [];
  const hits: Hit[] = [];
  if (
    first === "eval" ||
    flags.some((f) => f === "--allow-all" || /^-[A-Za-z]*A[A-Za-z]*$/.test(f))
  ) {
    hits.push({
      ruleId: "js-runtime/deno-allow-all",
      severity: "high",
      title: "Deno runs the app with every permission",
      description: `${place} starts Deno with every permission (-A, --allow-all or deno eval), which turns its sandbox off: a hijacked dependency can read every file and secret and run programs.`,
      remediation:
        'List only what the app needs, such as --allow-net=0.0.0.0:3000 --allow-env=PORT. In a plan with jsRuntime "deno", those are app.build.denoPermissions.',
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
  if (first !== "eval" && (!given(flags, "--cached-only") || given(flags, "--reload", "-r"))) {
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

/** The findings of a command that starts Bun. */
function bunHits(words: readonly string[], where: Where, place: string): Hit[] {
  const end = words.findIndex((word) => MODULE.test(word));
  const flags = end === -1 ? words : words.slice(0, end);
  if (!flags.some((flag) => flag === "-i" || /^--install=(?:auto|fallback|force)$/.test(flag))) {
    return [];
  }
  return [
    {
      ruleId: "js-runtime/uncached-imports",
      severity: "medium",
      title: "Bun may download packages while the app runs",
      description: `${place} turns Bun's auto-install on, so a package missing from the image is downloaded while the app runs, at a version nobody tested.`,
      remediation:
        "Install the packages in the build (bun install --frozen-lockfile --production) and start with bun --no-install.",
      ...where,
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
  return commandsOf({ file: "", line: 0 }, shellWords(text)).flatMap(({ words }) =>
    simpleCommands(words).flatMap((command) => wordsHits(command, where, place, tasks)),
  );
}

function wordsHits(
  words: readonly string[],
  where: Where,
  place: string,
  tasks: Readonly<Record<string, string>>,
): Hit[] {
  const [name, ...args] = program(words);
  if (name === undefined) return [];
  if (basename(name) === "deno") return denoHits(args, where, place, tasks);
  return basename(name) === "bun" ? bunHits(args, where, place) : [];
}

/** The runtime an official image starts when its Dockerfile sets no `ENTRYPOINT`. */
const imageRuntime = (image: string) =>
  /(?:^|\/)denoland\/deno(?:[:@]|$)/.test(image)
    ? "deno"
    : /(?:^|\/)oven\/bun(?:[:@]|$)/.test(image)
      ? "bun"
      : undefined;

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
  const cmdWords = cmd === undefined ? [] : commandWords(cmd.args);
  if (entrypoint !== undefined)
    return { words: [...commandWords(entrypoint.args), ...cmdWords], line };
  const runtime = imageRuntime(chain[0]?.image ?? "");
  const own =
    runtime !== undefined &&
    /^(?:-|(?:run|serve|task|eval)$)|\.[cm]?[jt]sx?$/.test(cmdWords[0] ?? "");
  return { words: own ? [runtime, ...cmdWords] : cmdWords, line };
}

/** A `RUN` step's package installs that don't hold to the lockfile. */
function installHits(args: string, where: Where): Hit[] {
  const text = args.trim().replace(/^(?:--\S+\s+)+/, "");
  const commands = commandsOf({ file: "", line: 0 }, commandWords(text)).flatMap(({ words }) =>
    simpleCommands(words),
  );
  return commands.flatMap((command): Hit[] => {
    // `then bun install` and `(bun install` start a command too.
    const at = command.findIndex((word) => /^(?:\(*)(?:\/\S+\/)?(?:bun|deno)$/.test(word));
    if (at === -1) return [];
    const tool = basename((command[at] as string).replace(/^\(+/, ""));
    const [verb, ...rest] = command.slice(at + 1).map((word) => word.replace(/\)+$/, ""));
    const flags = rest.filter((word) => word.startsWith("-"));
    if (given(flags, "-g", "--global")) return [];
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
  for (const { instructions } of stages) {
    for (const { keyword, args, line } of instructions) {
      if (keyword === "RUN") hits.push(...installHits(args, { file: file.path, line }));
    }
  }
  const start = startCommand(stages);
  const commands: { words: string[]; line: number }[] = [
    ...(start === undefined ? [] : commandsOf({ file: file.path, line: start.line }, start.words)),
    ...scripts.flatMap((script) => scriptCommands({ path: file.path, content: script })),
  ];
  const used = new Set<string>(input.runtime === undefined ? [] : [input.runtime]);
  let assigned: string | undefined;
  for (const { words, line } of commands) {
    for (const command of simpleCommands(words)) {
      const name = basename(program(command)[0] ?? "");
      if (name === "bun" || name === "deno") used.add(name);
      assigned = assignedIn(command).findLast(([key]) => key === "NODE_ENV")?.[1] ?? assigned;
      hits.push(...wordsHits(command, { file: file.path, line }, file.path, tasks));
    }
  }
  const set = model.env.get("NODE_ENV");
  const value = assigned ?? set?.value;
  // Deno itself reads no NODE_ENV: only the npm packages of an app do.
  const needed = used.has("bun") || used.has("node");
  if (used.size > 0 && value !== "production" && (value !== undefined || needed)) {
    hits.push(
      nodeEnvHit(value, {
        file: file.path,
        line: set === undefined ? start?.line : whereOf(set).line,
      }),
    );
  }
  return hits;
}

const scriptCommands = (file: StartFile) =>
  scriptLines(file.content).flatMap(({ text, line }) =>
    commandsOf({ file: file.path, line }, shellWords(text)),
  );

/** The findings of a JavaScript runtime's image and commands (module comment). */
export function checkJsRuntimeConfig(input: JsRuntimeConfigInput): Finding[] {
  const tasks = input.tasks ?? {};
  const hits = [
    ...(input.files ?? []).flatMap((file) => {
      if (isDockerfile(file.path)) return dockerfileHits(file, input);
      if (!isScript(file.path)) return [];
      return scriptCommands(file).flatMap(({ words, line }) =>
        simpleCommands(words).flatMap((command) =>
          wordsHits(command, { file: file.path, line }, file.path, tasks),
        ),
      );
    }),
    ...(input.commands ?? []).flatMap(({ name, command }) => commandHits(command, {}, name, tasks)),
  ];
  return sortFindings(hits.map(toFinding));
}
