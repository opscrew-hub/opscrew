/**
 * Feature 083's shared POSIX entrypoint (T8304c), the script every PHP runtime's image starts
 * through (after `tini`), for every process of the app's image.
 *
 * Without arguments, the image's default, it starts the web server: it stops at once when the
 * framework's key is missing (Laravel's `APP_KEY`, Symfony's `APP_SECRET`), sizes the workers
 * ({@link phpSizerSh}'s `opscrew_php_size`), prepares the framework's caches in `/tmp` before the
 * server forks its workers, and `exec`s the web command. With arguments, the command a queue
 * worker, Horizon, the scheduler or the release command runs, it checks the key and `exec`s that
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
   * letters, digits and `_@%+=:,./-`, and may read an environment variable as `${NAME}`, such as
   * `--workers=${OPSCREW_PHP_WORKERS}`, which `opscrew_php_size` exports.
   */
  webCommand: readonly string[];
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

const ROOTS: PhpEntrypointRoots = { app: "/app", tmp: "/tmp", cgroup: "/sys/fs/cgroup" };

const OCTANE_RUNTIMES: ReadonlySet<SizedPhpRuntime> = new Set([
  "frankenphp-octane",
  "swoole",
  "roadrunner",
]);

/**
 * The environment the entrypoint exports for every process, so a worker and the web server read
 * the same caches: Laravel's config, route and event caches, its compiled views and Octane's state
 * file under `/tmp/laravel/` (`bootstrap/cache/{packages,services}.php` stay baked in the image),
 * and Symfony's cache and log folders under `/tmp/symfony/`. A renderer may also set them as `ENV`,
 * so a `docker exec` sees them, and passes them to `checkPhpRuntimeConfig`.
 */
export function phpEntrypointEnv(
  runtime: SizedPhpRuntime,
  framework: PhpFramework,
): Record<string, string> {
  return envOf(runtime, framework, ROOTS.tmp);
}

/**
 * The entrypoint script (module comment) for `options`. It runs under `set -eu` and `umask 077`,
 * and every step fails closed: a cache command that fails stops the container with a plain
 * message, as does a missing key, which it names without its value. For Laravel it copies the
 * Blade views the build compiled (`/app/.laravel-views-prewarm`) into `/tmp/laravel/views`, then
 * runs `config:cache`, `route:cache` and `event:cache` (unless `configCache` is false); under
 * Octane it then checks that Octane's state file resolves to `/tmp/laravel/octane-server-state.json`
 * (the app's `config/octane.php` must read `OCTANE_STATE_FILE`, as Octane 2.18 and later publish
 * it), so two releases' containers sharing `storage/` never share it. For Symfony it runs
 * `cache:warmup --env=prod`. WordPress, plain PHP and standalone RoadRunner run no framework step.
 */
export function phpEntrypointSh(
  options: PhpEntrypointOptions,
  roots: PhpEntrypointRoots = ROOTS,
): string {
  const { runtime, framework, webCommand } = options;
  for (const [name, path] of Object.entries(roots)) {
    if (path.includes("'"))
      throw new Error(`The ${name} root can't contain a single quote: ${path}`);
  }
  if (webCommand.length === 0) throw new Error("The PHP web command can't be empty.");
  const laravel = framework === "laravel";
  const octane = laravel && OCTANE_RUNTIMES.has(runtime);
  const env = envOf(runtime, framework, roots.tmp);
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
      `if [ -z "\${${key}:-}" ]; then`,
      `  printf 'opscrew: ${key} is not set, so the app does not start. OpsCrew generates it on the first deploy; to set it yourself, run npx opscrew values set --redeploy ${key}\\n' >&2`,
      "  exit 1",
      "fi",
    );
  }
  lines.push('if [ "$#" -gt 0 ]; then', '  exec "$@"', "fi", "", phpSizerSh(roots.cgroup));
  lines.push("opscrew_php_size");
  if (laravel) lines.push(...laravelSteps(options.configCache !== false, octane, roots));
  if (framework === "symfony") {
    lines.push(
      "if ! php bin/console cache:warmup --env=prod --no-interaction; then",
      "  printf 'opscrew: php bin/console cache:warmup failed, so the app does not start; fix what it reports above.\\n' >&2",
      "  exit 1",
      "fi",
    );
  }
  lines.push(`exec ${webCommand.map(shellWord).join(" ")}`);
  return `${lines.join("\n")}\n`;
}

function laravelSteps(configCache: boolean, octane: boolean, roots: PhpEntrypointRoots): string[] {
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
  if (octane) {
    const state = `${roots.tmp}/laravel/octane-server-state.json`;
    lines.push(
      "# Octane reads octane.state_file, which the app's config/octane.php takes from OCTANE_STATE_FILE.",
      `_opscrew_state=$(php -d display_errors=stderr -r 'require "vendor/autoload.php"; $app = require "bootstrap/app.php"; $app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap(); echo $app->make("config")->get("octane.state_file", "");')`,
      `if [ "$_opscrew_state" != '${state}' ]; then`,
      `  printf 'opscrew: Octane would keep its state file at "%s", not ${state}, where the containers of two releases sharing storage/ cannot overwrite it. Add this line to config/octane.php, as Octane 2.18 and later publish it: %s\\n' "$_opscrew_state" "'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json'))," >&2`,
      "  exit 1",
      "fi",
    );
  }
  return lines;
}

function envOf(
  runtime: SizedPhpRuntime,
  framework: PhpFramework,
  tmp: string,
): Record<string, string> {
  if (framework === "symfony") {
    return { APP_CACHE_DIR: `${tmp}/symfony/cache`, APP_LOG_DIR: `${tmp}/symfony/log` };
  }
  if (framework !== "laravel") return {};
  return {
    APP_CONFIG_CACHE: `${tmp}/laravel/config.php`,
    APP_ROUTES_CACHE: `${tmp}/laravel/routes.php`,
    APP_EVENTS_CACHE: `${tmp}/laravel/events.php`,
    VIEW_COMPILED_PATH: `${tmp}/laravel/views`,
    ...(OCTANE_RUNTIMES.has(runtime)
      ? { OCTANE_STATE_FILE: `${tmp}/laravel/octane-server-state.json` }
      : {}),
  };
}

/** A word that means nothing to a POSIX shell, but for `${NAME}` variable reads. */
const WEB_WORD = /^(?:[A-Za-z0-9_@%+=:,./-]|\$\{[A-Za-z_][A-Za-z0-9_]*\})+$/;

/** `word` for the shell: as it is, or in double quotes when it reads a variable. */
function shellWord(word: string): string {
  if (!WEB_WORD.test(word)) {
    throw new Error(
      `The PHP web command's word "${word}" can hold only letters, digits, _@%+=:,./- and \${NAME} variables.`,
    );
  }
  return word.includes("$") ? `"${word}"` : word;
}
