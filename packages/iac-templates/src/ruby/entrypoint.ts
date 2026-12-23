/**
 * Feature 085's shared POSIX entrypoint (T8503), the script every Ruby runtime's image starts
 * through, after tini, for every process of the app's image.
 *
 * tini is PID 1 without `-g` ({@link RUBY_IMAGE_ENTRYPOINT}): once the entrypoint has `exec`d,
 * the server is tini's only child and gets SIGTERM itself, so it drains its workers instead of
 * every process stopping at once (as for features 083 and 084). Without arguments, the image's
 * default, the entrypoint starts the web server: it checks the drain seconds
 * (`OPSCREW_RUBY_DRAIN_SECONDS`, which the web command passes to the server's graceful shutdown)
 * and `/tmp`, sizes the workers ({@link rubySizerSh}'s `opscrew_ruby_size`, which exports
 * `WEB_CONCURRENCY`) and `exec`s the web command. With arguments, the command a Sidekiq, GoodJob
 * or Solid Queue worker, a cron runner or the release command runs, it `exec`s that command as it
 * is, without the web server's steps. The image sets this `ENTRYPOINT` and no `CMD`: an
 * `ENTRYPOINT` clears the base image's `CMD` (`irb`), so the web service, which sets no command,
 * starts it without arguments.
 */
import type { RubyRuntime } from "@opscrew/plan-schema";
import { rubySizerSh } from "./sizer";

/** Where the image keeps the entrypoint script. */
export const RUBY_ENTRYPOINT_PATH = "/usr/local/bin/opscrew-ruby-entrypoint";

/**
 * The image's `ENTRYPOINT`: the pinned tini as PID 1, without `-g`, then the entrypoint script
 * (module comment).
 */
export const RUBY_IMAGE_ENTRYPOINT: readonly string[] = [
  "/usr/local/bin/tini",
  "--",
  RUBY_ENTRYPOINT_PATH,
];

/** The user (`uid:gid`) the images OpsCrew writes for a Ruby runtime run as. */
export const RUBY_RUNTIME_USER = "10001:10001";

/**
 * The app's `/tmp` on a Ruby runtime from the Dockerfile OpsCrew writes: in memory, open only to
 * {@link RUBY_RUNTIME_USER}, off the image's overlay. The entrypoint refuses to start the web
 * server without a `/tmp` that user can write.
 */
export const RUBY_TMPFS = "/tmp:mode=0700,uid=10001,gid=10001";

/**
 * The container environment the entrypoint checks before it starts the web server: the drain
 * (`deploy.drainSeconds`, the time kamal-proxy gives the old copy) as
 * `OPSCREW_RUBY_DRAIN_SECONDS`, which the web command reads as its graceful-shutdown timeout.
 */
export function rubyEntrypointEnv(drainSeconds: number): Record<string, string> {
  if (!Number.isInteger(drainSeconds) || drainSeconds < 1) {
    throw new Error(
      `The drain must be a whole number of seconds of at least 1, not ${drainSeconds}.`,
    );
  }
  return { OPSCREW_RUBY_DRAIN_SECONDS: String(drainSeconds) };
}

/**
 * The seconds Docker's stop grace gives a Ruby server beyond the drain: after the requests in
 * flight, Puma's workers exit, then its master and Thruster; Falcon's workers, then its main process.
 */
export const RUBY_STOP_BUFFER_SECONDS = 10;

/**
 * How long Docker waits after SIGTERM before it kills the app (`stop_grace_period`): the drain
 * plus {@link RUBY_STOP_BUFFER_SECONDS}, so the server's graceful shutdown ends first.
 */
export function rubyStopGraceSeconds(drainSeconds: number): number {
  return drainSeconds + RUBY_STOP_BUFFER_SECONDS;
}

/** What {@link rubyEntrypointSh} starts. */
export interface RubyEntrypointOptions {
  runtime: RubyRuntime;
  /**
   * The web server's command, word by word, which the entrypoint `exec`s. A word holds only
   * letters, digits and `_@%+=:,./-`, and may read `${WEB_CONCURRENCY}` (the sizer's count),
   * `${RAILS_MAX_THREADS}` (the image's threads) and the variables OpsCrew sets for a Ruby
   * runtime as `${OPSCREW_RUBY_…}`; no other variable, OpsCrew's own secrets
   * (`OPSCREW_DB_PASSWORD` and the like) and the app's (`SECRET_KEY_BASE`) included, so no secret
   * reaches the server's command line. The entrypoint stops with a plain message when one it reads
   * is unset or empty.
   */
  webCommand: readonly string[];
}

/**
 * Where the entrypoint finds the container's `/tmp` and the cgroup files. Only tests change them,
 * to point at fake folders. The app's folder is the image's `WORKDIR` (`/app`), where the script
 * starts.
 */
export interface RubyEntrypointRoots {
  tmp: string;
  cgroup: string;
}

const ROOTS: RubyEntrypointRoots = { tmp: "/tmp", cgroup: "/sys/fs/cgroup" };

/**
 * The entrypoint script (module comment) for `options`. It runs under `set -eu` and `umask 077`,
 * and stops the container with a plain message when the drain is not a whole number of seconds
 * or `/tmp` is not a folder the app's user can write; it warns when `/tmp` is open to other users,
 * as it is without OpsCrew's tmpfs ({@link RUBY_TMPFS}).
 */
export function rubyEntrypointSh(
  options: RubyEntrypointOptions,
  roots: RubyEntrypointRoots = ROOTS,
): string {
  const { runtime, webCommand } = options;
  for (const [name, path] of Object.entries(roots)) {
    if (!PLAIN_PATH.test(path)) {
      throw new Error(`The ${name} root can hold only letters, digits and _@+=:,./-: ${path}`);
    }
  }
  if (webCommand.length === 0) throw new Error("The Ruby web command can't be empty.");
  const exec = `exec ${webCommand.map(shellWord).join(" ")}`;
  const tmp = roots.tmp;
  const lines = [
    "#!/bin/sh",
    `# OpsCrew's Ruby entrypoint (feature 085): ${runtime}. Without arguments it starts the web`,
    "# server; with arguments (a Sidekiq, GoodJob or Solid Queue worker, a cron runner, the release",
    "# command) it runs them as they are.",
    "set -eu",
    "umask 077",
    'if [ "$#" -gt 0 ]; then',
    '  exec "$@"',
    "fi",
    "",
    "# The web command passes the drain to the server's graceful shutdown; Docker's stop grace is longer.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not JavaScript.
    '_opscrew_drain="${OPSCREW_RUBY_DRAIN_SECONDS-}"',
    'case "$_opscrew_drain" in',
    "  '' | *[!0-9]* | 0* | ??????????*)",
    `    printf '%s\\n' "opscrew: OPSCREW_RUBY_DRAIN_SECONDS must be a whole number of seconds of at least 1 with fewer than 10 digits, not \\"$_opscrew_drain\\"; the web server drains for it, and OpsCrew renders it into the container's environment." >&2`,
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
    "",
    rubySizerSh(roots.cgroup),
    "opscrew_ruby_size",
  ];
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

/** A variable a web command word may read: OpsCrew's Ruby ones, and the sizes the image sets. */
const VARIABLE = /\$\{(OPSCREW_RUBY_[A-Z0-9_]+|WEB_CONCURRENCY|RAILS_MAX_THREADS)\}/g;

/**
 * A word that means nothing to a POSIX shell in double quotes, but for reads of {@link VARIABLE}:
 * the server's command line is visible to every process in the container, so no secret may reach
 * it, OpsCrew's own (`OPSCREW_DB_PASSWORD`, `OPSCREW_DATA_KEY`, …) included.
 */
const WEB_WORD = new RegExp(`^(?:[A-Za-z0-9_@%+=:,./-]|${VARIABLE.source})+$`);

/** The names of the variables `word` reads, in order. */
function variablesOf(word: string): string[] {
  return [...word.matchAll(VARIABLE)].map((match) => match[1] as string);
}

/** `word` for the shell: in double quotes when it reads a variable, otherwise as it is. */
function shellWord(word: string): string {
  if (!WEB_WORD.test(word)) {
    throw new Error(
      `The Ruby web command's word "${word}" can hold only letters, digits, _@%+=:,./- and the variables \${WEB_CONCURRENCY}, \${RAILS_MAX_THREADS} and \${OPSCREW_RUBY_…}.`,
    );
  }
  return word.includes("$") ? `"${word}"` : word;
}
