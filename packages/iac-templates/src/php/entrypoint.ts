/**
 * Feature 083's shared POSIX entrypoint (T8304c), the script every PHP runtime's image starts
 * through (after `tini`), for every process of the app's image.
 *
 * Without arguments, the image's default, it starts the web server: it stops at once when the
 * framework's key is missing (Laravel's `APP_KEY`, Symfony's `APP_SECRET`) or, for Symfony,
 * `APP_ENV` is set to anything but `prod`, sizes the workers
 * ({@link phpSizerSh}'s `opscrew_php_size`), prepares the framework's caches in `/tmp` before the
 * server forks its workers, and `exec`s the web command. With arguments, the command a queue
 * worker, Horizon, the scheduler or the release command runs, it makes the same checks and
 * `exec`s that
 * command as it is, without the web's steps. The renderers set the script as the image's
 * `ENTRYPOINT` and set no `CMD`: an `ENTRYPOINT` clears the base image's `CMD`, so the web service,
 * which sets no command, starts it without arguments.
 */
import type { PhpFramework } from "@opscrew/plan-schema";
import { phpSizerSh, type SizedPhpRuntime } from "./sizer";

/** What {@link phpEntrypointSh} starts. */
export interface PhpEntrypointOptions {
  runtime: SizedPhpRuntime;
  /** The app's PHP framework, `php` for none. */
  framework: PhpFramework;
  /**
   * `app.build.phpConfigCache`: false skips Laravel's `config:cache`, `route:cache` and
   * `event:cache`; absent means on. Other frameworks ignore it.
   */
  configCache?: boolean;
  /**
   * The web server's command, word by word, which the entrypoint `exec`s. A word holds only
   * letters, digits and `_@%+=:,./-`, and may read one of OpsCrew's own variables as
   * `${OPSCREW_…}`, such as `--workers=${OPSCREW_PHP_WORKERS}`, which `opscrew_php_size` exports;
   * no other variable, so no secret reaches the server's command line.
   */
  webCommand: readonly string[];
  /**
   * Whether the web command reads Octane's state file, as Octane's Swoole server does (the swoole
   * renderer's start writes it first). The entrypoint then exports `OCTANE_STATE_FILE` and checks
   * that the app resolves it to `/tmp/laravel/octane-server-state.json`. FrankenPHP
   * (`frankenphp run`) and RoadRunner (`rr serve`), started directly, never read one. Laravel on an
   * Octane runtime only.
   */
  stateFile?: boolean;
  /**
   * For WordPress whose own settings read `WP_SITEURL` from the environment (Bedrock's, the
   * Composer layout's): WordPress's own folder under the site's address, such as `/wp`. The
   * entrypoint then exports `WP_SITEURL` as `WP_HOME` followed by it, for every process, unless
   * the container sets `WP_SITEURL` itself. Segments of letters, digits, `.`, `-` and `_` only.
   */
  wordpressSiteUrlPath?: string;
}

/** {@link phpEntrypointEnv}'s options: {@link PhpEntrypointOptions.stateFile}. */
export interface PhpEntrypointEnvOptions {
  stateFile?: boolean;
}

/**
 * Where the entrypoint finds the app, the container's `/tmp` and the cgroup files. Only tests
 * change them, to point at fake folders; none can contain a single quote.
 */
export interface PhpEntrypointRoots {
  app: string;
  tmp: string;
  cgroup: string;
}

/** {@link PhpEntrypointOptions.wordpressSiteUrlPath}: `/wp`, `/wordpress`, `/cms/wp`. */
const SITE_URL_PATH = /^(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;

const ROOTS: PhpEntrypointRoots = { app: "/app", tmp: "/tmp", cgroup: "/sys/fs/cgroup" };

const OCTANE_RUNTIMES: ReadonlySet<SizedPhpRuntime> = new Set([
  "frankenphp-octane",
  "swoole",
  "roadrunner",
]);

/**
 * The environment the entrypoint exports for every process, so a worker and the web server read
 * the same caches: Laravel's config, route and event caches, its compiled views and, with
 * `stateFile`, Octane's state file, under `/tmp/laravel/` (`bootstrap/cache/{packages,services}.php`
 * stay baked in the image), and Symfony's cache and log folders under `/tmp/symfony/`. A renderer
 * may also set them as `ENV`, so a `docker exec` sees them, and passes them to
 * `checkPhpRuntimeConfig`. Throws when `stateFile` is set for anything but Laravel on an Octane
 * runtime.
 */
export function phpEntrypointEnv(
  runtime: SizedPhpRuntime,
  framework: PhpFramework,
  options: PhpEntrypointEnvOptions = {},
): Record<string, string> {
  return envOf(framework, ROOTS.tmp, stateFileOf(runtime, framework, options));
}

/** `options.stateFile`, refused for anything but Laravel on an Octane runtime. */
function stateFileOf(
  runtime: SizedPhpRuntime,
  framework: PhpFramework,
  options: PhpEntrypointEnvOptions,
): boolean {
  if (options.stateFile !== true) return false;
  if (framework !== "laravel" || !OCTANE_RUNTIMES.has(runtime)) {
    throw new Error(
      `Octane's state file is only for Laravel on an Octane runtime, not ${framework} on ${runtime}.`,
    );
  }
  return true;
}

/**
 * The entrypoint script (module comment) for `options`. It runs under `set -eu` and `umask 077`,
 * and every step fails closed: a cache command that fails stops the container with a plain
 * message, as does a missing key, which it names without its value (even under `sh -x`). For
 * Laravel it copies the
 * Blade views the build compiled (`/app/.laravel-views-prewarm`) into `/tmp/laravel/views`, then
 * runs `config:cache`, `route:cache` and `event:cache` (unless `configCache` is false); with
 * `stateFile` (a start that reads Octane's state file, Swoole's) it then boots the app once to
 * check that Octane's state file resolves to
 * `/tmp/laravel/octane-server-state.json` (the app's `config/octane.php` must read
 * `OCTANE_STATE_FILE`, as Octane 2.18 and later publish it), so two releases' containers sharing
 * `storage/` never share it. That probe writes the value to a file under `/tmp/laravel/` and sends
 * everything the app prints to stderr, so neither its output nor its errors are taken for the
 * value. For Symfony it copies the cache the build warmed (`/app/.symfony-cache-prewarm`, with
 * `phpSymfonyBuildWarmup`), when there is one, into `/tmp/symfony/cache` with its times, then runs
 * `cache:warmup --env=prod`. WordPress, plain PHP and standalone RoadRunner run no framework step.
 */
export function phpEntrypointSh(
  options: PhpEntrypointOptions,
  roots: PhpEntrypointRoots = ROOTS,
): string {
  const { runtime, framework, webCommand } = options;
  for (const [name, path] of Object.entries(roots)) {
    if (!PLAIN_PATH.test(path)) {
      throw new Error(`The ${name} root can hold only letters, digits and _@+=:,./-: ${path}`);
    }
  }
  if (webCommand.length === 0) throw new Error("The PHP web command can't be empty.");
  const laravel = framework === "laravel";
  const stateFile = stateFileOf(runtime, framework, options);
  const env = envOf(framework, roots.tmp, stateFile);
  const key = laravel ? "APP_KEY" : framework === "symfony" ? "APP_SECRET" : undefined;
  const lines = [
    "#!/bin/sh",
    `# OpsCrew's PHP entrypoint (feature 083): ${runtime}, ${framework}. Without arguments it`,
    "# starts the web server; with arguments (a queue worker, Horizon, the scheduler, the release",
    "# command) it runs them as they are.",
    "set -eu",
    "umask 077",
    `cd '${roots.app}'`,
    ...Object.entries(env).map(([name, value]) => `export ${name}='${value}'`),
  ];
  if (key !== undefined) {
    lines.push(
      // `:+set`, so a trace (`sh -x`) shows "set", never the value.
      `if [ -z "\${${key}:+set}" ]; then`,
      `  printf 'opscrew: ${key} is not set, so the app does not start. OpsCrew generates it on the first deploy; to make a new one, run npx opscrew rotate app:${key}\\n' >&2`,
      "  exit 1",
      "fi",
    );
  }
  const siteUrlPath = options.wordpressSiteUrlPath;
  if (siteUrlPath !== undefined) {
    if (framework !== "wordpress" || !SITE_URL_PATH.test(siteUrlPath)) {
      throw new Error(
        `WordPress's folder under the site's address must be a path such as /wp, for WordPress only: ${siteUrlPath}`,
      );
    }
    lines.push(
      "# WordPress's own folder under the site's address, for its settings that read WP_SITEURL.",
      `if [ -z "\${WP_SITEURL:-}" ] && [ -n "\${WP_HOME:-}" ]; then`,
      `  export WP_SITEURL="\${WP_HOME%/}${siteUrlPath}"`,
      "fi",
    );
  }
  if (framework === "symfony") {
    lines.push(
      "# The image's .env.local.php sets prod; a container value would override it.",
      `if [ -n "\${APP_ENV+set}" ] && [ "$APP_ENV" != prod ]; then`,
      `  printf '%s\\n' "opscrew: APP_ENV must be unset or prod for OpsCrew's Symfony image (its .env.local.php sets prod); remove it from the app's settings." >&2`,
      "  exit 1",
      "fi",
    );
  }
  lines.push('if [ "$#" -gt 0 ]; then', '  exec "$@"', "fi", "", phpSizerSh(roots.cgroup));
  lines.push("opscrew_php_size");
  if (laravel) lines.push(...laravelSteps(options.configCache !== false, stateFile, roots));
  if (framework === "symfony") {
    const prewarm = `${roots.app}/.symfony-cache-prewarm`;
    const cache = `${roots.tmp}/symfony/cache`;
    const copyErrors = `${roots.tmp}/symfony/cache-copy.err`;
    lines.push(
      "# The cache the build warmed, with phpSymfonyBuildWarmup, with the build's times. As uid",
      "# 10001, cp -p can't keep root's ownership, which it reports and which fails nothing: its",
      "# messages show only when the copy fails.",
      `if [ -d '${prewarm}' ]; then`,
      `  mkdir -p '${cache}'`,
      `  if ! cp -Rp '${prewarm}/.' '${cache}/' 2>'${copyErrors}'; then`,
      `    cat '${copyErrors}' >&2`,
      `    printf 'opscrew: the cache the build warmed could not be copied into ${cache}, so the app does not start; the errors are above.\\n' >&2`,
      "    exit 1",
      "  fi",
      `  rm -f '${copyErrors}'`,
      "fi",
      "if ! php bin/console cache:warmup --env=prod --no-interaction; then",
      "  printf 'opscrew: php bin/console cache:warmup failed, so the app does not start; fix what it reports above.\\n' >&2",
      "  exit 1",
      "fi",
    );
  }
  lines.push(`exec ${webCommand.map(shellWord).join(" ")}`);
  return `${lines.join("\n")}\n`;
}

function laravelSteps(
  configCache: boolean,
  stateFile: boolean,
  roots: PhpEntrypointRoots,
): string[] {
  const prewarm = `${roots.app}/.laravel-views-prewarm`;
  const views = `${roots.tmp}/laravel/views`;
  const lines = [
    `if [ ! -d '${prewarm}' ]; then`,
    `  printf 'opscrew: the image has no compiled Blade views at ${prewarm}; rebuild it with the Dockerfile OpsCrew renders.\\n' >&2`,
    "  exit 1",
    "fi",
    `mkdir -p '${views}'`,
    `cp -R '${prewarm}/.' '${views}/'`,
  ];
  if (configCache) {
    lines.push(
      "# Before the server forks its workers, which then share the caches.",
      "opscrew_php_cache() {",
      '  if ! php artisan "$1" --no-interaction; then',
      `    printf 'opscrew: php artisan %s failed, so the app does not start; fix what it reports above, or set build.phpConfigCache to false to start without the caches.\\n' "$1" >&2`,
      "    exit 1",
      "  fi",
      "}",
      "opscrew_php_cache config:cache",
      "opscrew_php_cache route:cache",
      "opscrew_php_cache event:cache",
    );
  }
  if (stateFile) {
    const state = `${roots.tmp}/laravel/octane-server-state.json`;
    const probe = `${roots.tmp}/laravel/octane-state-probe`;
    const why =
      "where the containers of two releases sharing storage/ cannot overwrite it. Add this line to config/octane.php, as Octane 2.18 and later publish it: %s\\n";
    const line = `"'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json')),"`;
    lines.push(
      "# Octane reads octane.state_file, which the app's config/octane.php takes from OCTANE_STATE_FILE.",
      "# The app boots to tell, writing the value to a file; what it prints goes to stderr.",
      `rm -f '${probe}'`,
      `if ! php -d display_errors=stderr -r 'require "vendor/autoload.php"; $app = require "bootstrap/app.php"; $app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap(); exit(file_put_contents("${probe}", (string) $app->make("config")->get("octane.state_file", "")) === false ? 1 : 0);' >&2 || [ ! -f '${probe}' ]; then`,
      "  printf 'opscrew: the app could not boot to read octane.state_file, so it does not start; fix what it reports above.\\n' >&2",
      "  exit 1",
      "fi",
      "_opscrew_state=",
      `read -r _opscrew_state < '${probe}' || :`,
      `rm -f '${probe}'`,
      'if [ -z "$_opscrew_state" ]; then',
      `  printf 'opscrew: config/octane.php has no state_file, so Octane would keep its state file at storage/logs/octane-server-state.json, not ${state}, ${why}' ${line} >&2`,
      "  exit 1",
      "fi",
      `if [ "$_opscrew_state" != '${state}' ]; then`,
      `  printf 'opscrew: Octane would keep its state file at "%s", not ${state}, ${why}' "$_opscrew_state" ${line} >&2`,
      "  exit 1",
      "fi",
    );
  }
  return lines;
}

function envOf(framework: PhpFramework, tmp: string, stateFile: boolean): Record<string, string> {
  if (framework === "symfony") {
    return { APP_CACHE_DIR: `${tmp}/symfony/cache`, APP_LOG_DIR: `${tmp}/symfony/log` };
  }
  if (framework !== "laravel") return {};
  return {
    APP_CONFIG_CACHE: `${tmp}/laravel/config.php`,
    APP_ROUTES_CACHE: `${tmp}/laravel/routes.php`,
    APP_EVENTS_CACHE: `${tmp}/laravel/events.php`,
    VIEW_COMPILED_PATH: `${tmp}/laravel/views`,
    ...(stateFile ? { OCTANE_STATE_FILE: `${tmp}/laravel/octane-server-state.json` } : {}),
  };
}

/**
 * A path that means nothing to a POSIX shell, in a PHP string or in a `printf` format (no `%`), so
 * it goes in any of them as it is.
 */
const PLAIN_PATH = /^[A-Za-z0-9_@+=:,./-]+$/;

/**
 * A word that means nothing to a POSIX shell, but for reads of OpsCrew's own variables
 * (`${OPSCREW_…}`): the server's command line is visible to every process in the container, so
 * no secret may reach it.
 */
const WEB_WORD = /^(?:[A-Za-z0-9_@%+=:,./-]|\$\{OPSCREW_[A-Z0-9_]+\})+$/;

/** `word` for the shell: as it is, or in double quotes when it reads a variable. */
function shellWord(word: string): string {
  if (!WEB_WORD.test(word)) {
    throw new Error(
      `The PHP web command's word "${word}" can hold only letters, digits, _@%+=:,./- and \${OPSCREW_…} variables.`,
    );
  }
  return word.includes("$") ? `"${word}"` : word;
}
