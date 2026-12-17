/**
 * Feature 084's shared POSIX entrypoint (T8403), the script every Python runtime's image starts
 * through, after tini, for every process of the app's image.
 *
 * tini is PID 1 without `-g` ({@link PYTHON_IMAGE_ENTRYPOINT}): once the entrypoint has `exec`d,
 * the server is tini's only child and gets SIGTERM itself, so it drains its workers instead of
 * every process stopping at once (the lead's decision for feature 083, `specs/083-php-runtimes/
 * plan.md`). Without arguments, the image's default, the entrypoint starts the web server: it
 * checks the drain seconds (`OPSCREW_PYTHON_DRAIN_SECONDS`, which the web command passes to the
 * server's graceful-shutdown setting) and `/tmp`, sizes the workers ({@link pythonSizerSh}'s
 * `opscrew_python_size`, except on Daphne, which runs one process, and Hypercorn, which runs one
 * worker) and `exec`s the web command. With arguments, the command a Celery or RQ worker, a cron
 * runner or the release command runs, it `exec`s that command as it is, without the web server's
 * steps. The renderers set the image's `ENTRYPOINT` and no `CMD`: an `ENTRYPOINT` clears the base
 * image's `CMD`, so the web service, which sets no command, starts it without arguments.
 */
import type { PythonRuntime } from "@opscrew/plan-schema";
import { pythonSizerSh } from "./sizer";

/** Where the image keeps the entrypoint script. */
export const PYTHON_ENTRYPOINT_PATH = "/usr/local/bin/opscrew-python-entrypoint";

/**
 * The image's `ENTRYPOINT`: the pinned tini as PID 1, without `-g`, then the entrypoint script
 * (module comment).
 */
export const PYTHON_IMAGE_ENTRYPOINT: readonly string[] = [
  "/usr/local/bin/tini",
  "--",
  PYTHON_ENTRYPOINT_PATH,
];

/** The user (`uid:gid`) the images OpsCrew writes for a Python runtime run as. */
export const PYTHON_RUNTIME_USER = "10001:10001";

/**
 * The app's `/tmp` on a Python runtime from the Dockerfile OpsCrew writes: in memory, open only
 * to {@link PYTHON_RUNTIME_USER}, where Gunicorn keeps its workers' heartbeat files
 * (`--worker-tmp-dir /tmp`), off the image's overlay. Production Compose doesn't make the root
 * read-only (feature 084's plan); the smoke tests run the image read-only to show it needs no more.
 */
export const PYTHON_TMPFS = "/tmp:mode=0700,uid=10001,gid=10001";

/**
 * The seconds Docker's stop grace adds to a Python runtime's drain, for the server to stop its
 * workers once the requests in flight finish.
 */
export const PYTHON_STOP_BUFFER_SECONDS = 10;

/**
 * The container environment the entrypoint checks before it starts the web server: the drain
 * (`deploy.drainSeconds`, the time kamal-proxy gives the old copy) as
 * `OPSCREW_PYTHON_DRAIN_SECONDS`, which the web command reads as its graceful-shutdown timeout.
 */
export function pythonEntrypointEnv(drainSeconds: number): Record<string, string> {
  if (!Number.isInteger(drainSeconds) || drainSeconds < 1) {
    throw new Error(
      `The drain must be a whole number of seconds of at least 1, not ${drainSeconds}.`,
    );
  }
  return { OPSCREW_PYTHON_DRAIN_SECONDS: String(drainSeconds) };
}

/**
 * How long Docker waits after SIGTERM before it kills the app (`stop_grace_period`): the drain
 * plus {@link PYTHON_STOP_BUFFER_SECONDS}, so the server's graceful shutdown ends first.
 */
export function pythonStopGraceSeconds(drainSeconds: number): number {
  return drainSeconds + PYTHON_STOP_BUFFER_SECONDS;
}

/** What {@link pythonEntrypointSh} starts. */
export interface PythonEntrypointOptions {
  runtime: PythonRuntime;
  /**
   * The web server's command, word by word, which the entrypoint `exec`s. A word holds only
   * letters, digits, `_@%+=:,./-` and parentheses (such as a Flask factory, `app:create_app()`),
   * and may read the variables OpsCrew sets for a Python runtime as `${OPSCREW_PYTHON_…}`, such as
   * `--workers=${OPSCREW_PYTHON_WORKERS}`; no other variable, OpsCrew's own secrets
   * (`OPSCREW_DB_PASSWORD` and the like) included, so no secret reaches the server's command line.
   * The entrypoint stops with a plain message when one it reads is unset or empty.
   */
  webCommand: readonly string[];
}

/**
 * Where the entrypoint finds the container's `/tmp` and the cgroup files. Only tests change them,
 * to point at fake folders. The app's folder is the image's `WORKDIR` (`/app`), where the script
 * starts.
 */
export interface PythonEntrypointRoots {
  tmp: string;
  cgroup: string;
}

const ROOTS: PythonEntrypointRoots = { tmp: "/tmp", cgroup: "/sys/fs/cgroup" };

/**
 * The entrypoint script (module comment) for `options`. It runs under `set -eu` and `umask 077`,
 * and stops the container with a plain message when the drain is not a whole number of seconds
 * or `/tmp` is not a folder the app's user can write; it warns when `/tmp` is open to other users,
 * as it is without OpsCrew's tmpfs ({@link PYTHON_TMPFS}).
 */
export function pythonEntrypointSh(
  options: PythonEntrypointOptions,
  roots: PythonEntrypointRoots = ROOTS,
): string {
  const { runtime, webCommand } = options;
  for (const [name, path] of Object.entries(roots)) {
    if (!PLAIN_PATH.test(path)) {
      throw new Error(`The ${name} root can hold only letters, digits and _@+=:,./-: ${path}`);
    }
  }
  if (webCommand.length === 0) throw new Error("The Python web command can't be empty.");
  const exec = `exec ${webCommand.map(shellWord).join(" ")}`;
  const tmp = roots.tmp;
  const lines = [
    "#!/bin/sh",
    `# OpsCrew's Python entrypoint (feature 084): ${runtime}. Without arguments it starts the web`,
    "# server; with arguments (a Celery or RQ worker, a cron runner, the release command) it runs",
    "# them as they are.",
    "set -eu",
    "umask 077",
    'if [ "$#" -gt 0 ]; then',
    '  exec "$@"',
    "fi",
    "",
    "# The web command passes the drain to the server's graceful shutdown; Docker's stop grace is longer.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not JavaScript.
    '_opscrew_drain="${OPSCREW_PYTHON_DRAIN_SECONDS-}"',
    'case "$_opscrew_drain" in',
    "  '' | *[!0-9]* | 0* | ??????????*)",
    `    printf '%s\\n' "opscrew: OPSCREW_PYTHON_DRAIN_SECONDS must be a whole number of seconds of at least 1 with fewer than 10 digits, not \\"$_opscrew_drain\\"; the web server drains for it, and OpsCrew renders it into the container's environment." >&2`,
    "    exit 1",
    "    ;;",
    "esac",
    `if [ ! -d '${tmp}' ] || [ ! -w '${tmp}' ]; then`,
    `  printf '%s\\n' "opscrew: ${tmp} is not a folder the app's user can write, so the app does not start; OpsCrew's Compose file mounts it in memory (tmpfs mode=0700,uid=10001,gid=10001), so give the container a writable ${tmp}." >&2`,
    "  exit 1",
    "fi",
    `case "$(ls -ld '${tmp}')" in`,
    "  drwx------*) ;;",
    `  *) printf '%s\\n' "opscrew: warning: ${tmp} is open to other users; OpsCrew's Compose file mounts it in memory with mode 0700 for uid 10001." >&2 ;;`,
    "esac",
  ];
  if (runtime !== "daphne" && runtime !== "hypercorn") {
    lines.push("", pythonSizerSh(roots.cgroup), "opscrew_python_size");
  }
  for (const name of new Set(webCommand.flatMap(variablesOf))) {
    lines.push(
      `: "\${${name}:?is not set or is empty: the web command reads it from the environment OpsCrew renders}"`,
    );
  }
  lines.push(exec);
  return `${lines.join("\n")}\n`;
}

/**
 * A path that means nothing to a POSIX shell, in single or double quotes, or in a `printf`
 * argument, so it goes in any of them as it is.
 */
const PLAIN_PATH = /^[A-Za-z0-9_@+=:,./-]+$/;

/**
 * A word that means nothing to a POSIX shell in double quotes, but for reads of the variables
 * OpsCrew sets for a Python runtime (`${OPSCREW_PYTHON_…}`): the server's command line is visible
 * to every process in the container, so no secret may reach it, OpsCrew's own (`OPSCREW_DB_PASSWORD`,
 * `OPSCREW_DATA_KEY`, …) included.
 */
const WEB_WORD = /^(?:[A-Za-z0-9_@%+=:,./()-]|\$\{OPSCREW_PYTHON_[A-Z0-9_]+\})+$/;

/** The names of the variables `word` reads, in order. */
function variablesOf(word: string): string[] {
  return [...word.matchAll(/\$\{(OPSCREW_PYTHON_[A-Z0-9_]+)\}/g)].map(
    (match) => match[1] as string,
  );
}

/**
 * `word` for the shell: in double quotes when it reads a variable, in single quotes when it holds
 * parentheses, otherwise as it is.
 */
function shellWord(word: string): string {
  if (!WEB_WORD.test(word)) {
    throw new Error(
      `The Python web command's word "${word}" can hold only letters, digits, _@%+=:,./-, parentheses and \${OPSCREW_PYTHON_…} variables.`,
    );
  }
  if (word.includes("$")) return `"${word}"`;
  return /[()]/.test(word) ? `'${word}'` : word;
}
