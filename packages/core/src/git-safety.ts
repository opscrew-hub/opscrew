/**
 * How OpsCrew starts Git. A repository can track a folder that looks like a repository of its own
 * (`HEAD`, `objects/`, `refs/`, `config`); Git takes such a folder, when it is the one it runs in,
 * for a bare repository and reads its `config`, which can start a program (`core.fsmonitor`, with
 * `core.worktree`). The Git and `gh` that OpsCrew starts itself, through `NodeCommandRunner` or
 * {@link gitSync}, get `safe.bareRepository=explicit`, so Git opens a bare repository only when it
 * is named (`--git-dir`), and Git refuses such a folder; since Git before 2.38 ignores that
 * setting, OpsCrew also refuses to start Git there itself ({@link gitRefusal}). A Git that another
 * program starts (Docker, npm, OpenTofu, a shell) gets neither, but for the agents' own shell.
 */
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { OpsCrewError } from "./errors";
import { shownPath } from "./text";

type Env = Readonly<Record<string, string | undefined>>;

/** True for a command that runs Git: `git` or GitHub's `gh`, by name, path or with `.exe`. */
export function isGitCommand(command: string): boolean {
  return /^(?:git|gh)(?:\.exe)?$/i.test(command.split(/[\\/]/).at(-1) ?? "");
}

/**
 * `env` with `key=value` added after the settings its `GIT_CONFIG_COUNT` already gives. Unchanged
 * when that count isn't a number, which Git refuses to run with.
 */
function withGitConfig<V extends string | undefined>(
  env: Readonly<Record<string, V>>,
  key: string,
  value: string,
): Record<string, V | string> {
  const raw = env.GIT_CONFIG_COUNT ?? "";
  if (!/^\d*$/.test(raw)) return { ...env };
  const count = raw === "" ? 0 : Number(raw);
  return {
    ...env,
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: key,
    [`GIT_CONFIG_VALUE_${count}`]: value,
  };
}

/** `env` with `safe.bareRepository=explicit` added after the Git settings it already gives. */
export function withGitSafety<V extends string | undefined>(
  env: Readonly<Record<string, V>>,
): Record<string, V | string> {
  return withGitConfig(env, "safe.bareRepository", "explicit");
}

/** True when something is at `file`, without following a link. */
function present(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

/** True when `dir` holds what Git takes for a repository's own folder. */
export function looksBare(dir: string): boolean {
  const links = ["refs", "commondir"].some((name) => present(path.join(dir, name)));
  return links && present(path.join(dir, "HEAD"));
}

/** True when `file` is a file, or a link to one. A link Git can't follow is none. */
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The folder that Git, started in `folder`, would take for a bare repository of its own, whatever
 * its version: from `folder`'s real path up, until the first `.git` that is a file (a worktree's or
 * a submodule's) or a repository, a folder with a `HEAD` and `refs` or `commondir`. Any other `.git`
 * (an empty folder, a link that leads nowhere) doesn't stop Git, which then goes on with the files
 * beside it. Undefined when there is none, or when `folder` isn't there.
 */
export function plantedRepository(folder: string): string | undefined {
  let dir: string;
  try {
    dir = realpathSync.native(folder);
  } catch {
    return undefined;
  }
  for (;;) {
    const dotGit = path.join(dir, ".git");
    if (isFile(dotGit) || looksBare(dotGit)) return undefined;
    if (looksBare(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Git's own options that take the next argument as their value. */
const VALUED_OPTIONS = new Set([
  "-c",
  "--attr-source",
  "--config-env",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);

/** Git's own words when it refuses a bare repository it wasn't pointed at. */
function refusalText(folder: string): string {
  return `fatal: cannot use bare repository '${folder}' (safe.bareRepository is 'explicit')`;
}

/**
 * Git's refusal, in Git's own words, when `command` is Git (not `gh`) and `git <args>`, started in
 * `cwd` with `env`, would take a planted folder for its repository ({@link plantedRepository}):
 * each `-C` is followed in turn, from its real path. Undefined when it names its repository
 * (`--git-dir`, `--bare`, `GIT_DIR`), or would take none.
 */
export function gitRefusal(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Env,
): string | undefined {
  if (!/^git(?:\.exe)?$/i.test(command.split(/[\\/]/).at(-1) ?? "") || env.GIT_DIR) {
    return undefined;
  }
  let dir = cwd;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--bare" || arg === "--git-dir" || arg.startsWith("--git-dir=")) return undefined;
    if (arg === "-C") {
      try {
        dir = realpathSync.native(path.resolve(dir, args[++i] ?? ""));
      } catch {
        // Git can't go there either, and says so.
        return undefined;
      }
    } else if (VALUED_OPTIONS.has(arg)) {
      i++;
    } else if (!arg.startsWith("-")) {
      break;
    }
  }
  const planted = plantedRepository(dir);
  return planted === undefined ? undefined : refusalText(planted);
}

/** The folder Git named when it refused one for `safe.bareRepository`; undefined for any other failure. */
export function plantedRefusal(stderr: string): string | undefined {
  return /cannot use bare repository '(.*)' \(safe\.bareRepository/.exec(stderr)?.[1];
}

/** Git refused `folder`, which holds files that look like a repository of its own. */
export class PlantedRepositoryError extends OpsCrewError {
  constructor(folder: string) {
    super(
      "PHASE_PRECONDITION",
      `${shownPath(folder)} holds files that look like a Git repository of its own (HEAD, refs, objects, config), which could make Git run a program, so OpsCrew doesn't run Git there.`,
      {
        hint: "If you didn't put them there, remove or rename those files (they may have come with the repository), then run the command again.",
      },
    );
    this.name = "PlantedRepositoryError";
  }
}

/** Throws {@link PlantedRepositoryError} before a program that starts Git itself runs in `folder`. */
export function requireNoPlantedRepository(folder: string): void {
  const planted = plantedRepository(folder);
  if (planted !== undefined) throw new PlantedRepositoryError(planted);
}

/**
 * What `git <args>` prints, with {@link withGitSafety}; throws as `execFileSync` does, and with
 * Git's own words where {@link gitRefusal} refuses to start it.
 */
export function gitSync(
  args: readonly string[],
  options: {
    env?: Env;
    timeout: number;
    maxBuffer?: number;
  },
): string {
  return gitBytesSync(args, options).toString("utf8");
}

/** Variables that point Git at another repository or index, or change how it reads a path. */
const MISLEADING =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|PREFIX|OBJECT_DIRECTORY|(?:LITERAL|GLOB|NOGLOB|ICASE)_PATHSPECS)$/i;

/**
 * What `git <args>` prints in `dir`, whatever repository or index the environment names;
 * `undefined` when it fails.
 */
export function gitOutput(dir: string, ...args: readonly string[]): string | undefined {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !MISLEADING.test(name)),
  );
  try {
    return gitSync(["-C", dir, ...args], {
      env,
      timeout: 30_000,
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/** {@link gitSync} for what isn't text. */
export function gitBytesSync(
  args: readonly string[],
  options: Parameters<typeof gitSync>[1],
): Buffer {
  const env = options.env ?? process.env;
  const refusal = gitRefusal("git", args, process.cwd(), env);
  if (refusal !== undefined) throw new Error(refusal);
  return execFileSync("git", args, {
    env: withGitSafety(env),
    timeout: options.timeout,
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/**
 * The nearest folder from `folder`'s real path up that has a `.git`, file or folder: the top of the
 * checkout `folder` is in, as Git finds it, which Git can be pointed at (`--git-dir`,
 * `--work-tree`) instead of finding a repository itself. Undefined outside any checkout.
 */
export function checkoutTop(folder: string): string | undefined {
  let start: string;
  try {
    start = realpathSync.native(folder);
  } catch {
    start = path.resolve(folder);
  }
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (present(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * The options that point Git at the checkout whose top is `top`. Git doesn't check who owns a
 * repository it is pointed at, so its `core.fsmonitor`, which starts a program, is switched off.
 */
export function checkoutOptions(top: string): string[] {
  return [
    "-c",
    "core.fsmonitor=false",
    `--git-dir=${path.join(top, ".git")}`,
    `--work-tree=${top}`,
  ];
}

/** `env` with {@link checkoutOptions} as variables, for a call whose arguments stay Git's own. */
export function checkoutEnv(
  top: string,
  env: Env = process.env,
): Record<string, string | undefined> {
  return withGitConfig(
    { ...env, GIT_DIR: path.join(top, ".git"), GIT_WORK_TREE: top },
    "core.fsmonitor",
    "false",
  );
}
