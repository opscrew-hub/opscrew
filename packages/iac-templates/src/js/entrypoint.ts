/**
 * Feature 086's shared POSIX entrypoint (T8603), the script every JavaScript runtime's image starts
 * through, after tini, for every process of the app's image.
 *
 * tini is PID 1 without `-g` ({@link JS_IMAGE_ENTRYPOINT}): the entrypoint `exec`s the app, which
 * is then tini's only child and gets SIGTERM itself, so it drains its requests. Without arguments,
 * the image's default, the entrypoint starts the app's server. With arguments (a worker, a cron
 * runner, the release command) it `exec`s that command as it is. On Node.js both get the heap size
 * of {@link nodeMemorySh} first. The image sets this `ENTRYPOINT` and no `CMD`.
 */
import type { JsRuntime } from "@opscrew/plan-schema";
import { nodeMemorySh } from "./memory";

/** Where the image keeps the entrypoint script. */
export const JS_ENTRYPOINT_PATH = "/usr/local/bin/opscrew-js-entrypoint";

/** The image's `ENTRYPOINT`: the pinned tini as PID 1, without `-g`, then the entrypoint script. */
export const JS_IMAGE_ENTRYPOINT: readonly string[] = [
  "/usr/local/bin/tini",
  "--",
  JS_ENTRYPOINT_PATH,
];

/** The user (`uid:gid`) the images OpsCrew writes for a JavaScript runtime run as. */
export const JS_RUNTIME_USER = "10001:10001";

/**
 * The `/tmp` of every container on a JavaScript runtime: in memory, open only to
 * {@link JS_RUNTIME_USER}. The rest of the image is read-only.
 */
export const JS_TMPFS = "/tmp:mode=0700,uid=10001,gid=10001";

/** Where a Next.js app keeps its image and fetch cache, which it writes while it runs. */
export const NEXT_CACHE = "/tmp/next-cache";

/**
 * The seconds Docker's stop grace gives the app beyond the drain (`requestDrainBuffer`): it closes
 * its server and its connections after the last request.
 */
export const JS_STOP_BUFFER_SECONDS = 10;

/** How long Docker waits after SIGTERM before it kills the app (`stop_grace_period`). */
export function jsStopGraceSeconds(drainSeconds: number): number {
  return drainSeconds + JS_STOP_BUFFER_SECONDS;
}

/** What {@link jsEntrypointSh} starts. */
export interface JsEntrypointOptions {
  runtime: JsRuntime;
  /** The folder of the image the server starts in. */
  folder: string;
  /**
   * The server's command, word by word, which the entrypoint `exec`s; or a string, a command of the
   * app's own that needs a shell.
   */
  web: readonly string[] | string;
  /** Folders in `/tmp` the server needs, made before it starts. */
  folders?: readonly string[];
}

/** Where the entrypoint finds `/tmp` and the cgroup files. Only tests change them. */
export interface JsEntrypointRoots {
  tmp: string;
  cgroup: string;
}

const ROOTS: JsEntrypointRoots = { tmp: "/tmp", cgroup: "/sys/fs/cgroup" };

/** Characters that mean nothing to a POSIX shell, in or out of quotes. */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** `word` for a POSIX shell: as it is when it means nothing there, else in single quotes. */
export function shWord(word: string): string {
  return PLAIN.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The entrypoint script (module comment) for `options`. It runs under `set -eu` and `umask 077`,
 * and stops the container with a plain message when `/tmp` is not a folder the app's user can write.
 */
export function jsEntrypointSh(
  options: JsEntrypointOptions,
  roots: JsEntrypointRoots = ROOTS,
): string {
  const { runtime, web, folder } = options;
  for (const [name, path] of Object.entries(roots)) {
    if (!PLAIN.test(path)) {
      throw new Error(`The ${name} root can hold only letters, digits and _@%+=:,./-: ${path}`);
    }
  }
  if (web.length === 0) throw new Error("The web command can't be empty.");
  const { tmp } = roots;
  const command =
    typeof web === "string" ? `exec sh -c ${shWord(web)}` : `exec ${web.map(shWord).join(" ")}`;
  const lines = [
    "#!/bin/sh",
    `# OpsCrew's JavaScript entrypoint (feature 086): ${runtime}. Without arguments it starts the app's`,
    "# server; with arguments (a worker, a cron runner, the release command) it runs them as they are.",
    "set -eu",
    "umask 077",
    ...(runtime === "node" ? ["", nodeMemorySh(roots.cgroup), "opscrew_node_memory"] : []),
    'if [ "$#" -gt 0 ]; then',
    '  exec "$@"',
    "fi",
    "",
    `if [ ! -d '${tmp}' ] || [ ! -w '${tmp}' ]; then`,
    `  printf '%s\\n' "opscrew: ${tmp} is not a folder the app's user can write, so the app does not start; OpsCrew's Compose file mounts it in memory (tmpfs mode=0700,uid=10001,gid=10001), so give the container a writable ${tmp}." >&2`,
    "  exit 1",
    "fi",
    ...(options.folders ?? []).map((made) => `mkdir -p ${shWord(made)}`),
    `cd ${shWord(folder)}`,
    command,
  ];
  return `${lines.join("\n")}\n`;
}
