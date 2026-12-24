// biome-ignore-all lint/suspicious/noTemplateCurlyInString: POSIX shell script for the server.
/**
 * Feature 083 (T8312): WordPress's installer run through PHP CLI in the app's running container,
 * never over the web (the PHP-FPM image's nginx refuses `install.php`).
 *
 * - {@link readWordPressInstall}: read-only, whether WordPress calls the site installed.
 * - {@link installWordPress}: under `.start.lock` (`flock -n`), refusing a held app, and only in
 *   the exact container the approved plan named (the app's running `app` service), runs
 *   WordPress's own `wp_install()` with the admin's password.
 *
 * The PHP program is fixed text. Every setting, the password among them, reaches it as JSON on
 * standard input (the RemoteExec's `input`, through `docker exec -i`), never on a command line.
 * It runs through the image's entrypoint, so WordPress gets the web server's environment
 * (`WP_SITEURL` among it), and as a request for WordPress's `wp-admin/install.php` would, so
 * WordPress guesses its address with its folder; it refuses to install when that guess isn't
 * `WP_HOME`'s host with WordPress's folder. It loads WordPress with `WP_INSTALLING` (as WP-CLI's
 * `core install` does), so a site that isn't installed yet doesn't redirect to `install.php`,
 * turns `wp_die` (an unreachable database) into a message on standard error, and replaces the
 * pluggable `wp_new_blog_notification` with one that sends nothing, so no email is attempted.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { holdTest, OpsCrewError, Redactor } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";
import { AppNameSchema } from "./types";

/** The longest a run of the installer may take. */
const RUN_TIMEOUT_MS = 180_000;

/**
 * The image's entrypoint (`PHP_FPM_FILES.entrypoint` of `@opscrew/iac-templates`), which the
 * program runs through, as WP-Cron's job does: it exports what the web server's PHP gets, such as
 * WordPress's `WP_SITEURL` from `WP_HOME`, then runs the command it is given.
 */
export const WORDPRESS_ENTRYPOINT = "/usr/local/bin/opscrew-entrypoint.sh";

/** Where the app's container keeps `wp-load.php`: `/app`, then WordPress's own folder. */
const LoadPathSchema = z.string().regex(/^\/app(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\/wp-load\.php$/, {
  message: "must be wp-load.php in a folder under /app",
});

/** What {@link readWordPressInstall} needs: the app, its running container and WordPress's place. */
export const WordPressTargetSchema = z.object({
  app: AppNameSchema,
  /** The full id of the app's running `app` container, as `docker inspect` gives it. */
  container: z.string().regex(/^[a-f0-9]{64}$/, { message: "must be a full container id" }),
  load: LoadPathSchema,
  /** WordPress's folder under the site's address: `""`, Bedrock's `/wp`, `/wordpress`. */
  path: z.string().regex(/^(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/, {
    message: "must be a path such as /wp, or empty",
  }),
});
export type WordPressTarget = z.infer<typeof WordPressTargetSchema>;

/** What {@link installWordPress} needs: the target, the site's title and its admin. */
export const WordPressInstallParamsSchema = WordPressTargetSchema.extend({
  title: z
    .string()
    .min(1, { message: "must not be empty" })
    .max(100, { message: "must be at most 100 characters" })
    .regex(/^[^\p{Cc}]+$/u, { message: "must be one line of text" }),
  /** WordPress's strict user names: letters, digits, `.`, `_`, `-` and `@`. */
  user: z
    .string()
    .regex(/^[A-Za-z0-9._@-]{1,60}$/, { message: "must be 1 to 60 letters, digits, . _ - or @" }),
  email: z
    .email({ message: "must be an email address, such as ana@example.com" })
    .max(100, { message: "must be at most 100 characters" }),
  password: z
    .string()
    .regex(/^[A-Za-z0-9]{16,128}$/, { message: "must be 16 to 128 letters and digits" }),
});
export type WordPressInstallParams = z.infer<typeof WordPressInstallParamsSchema>;

/**
 * PHP's `opscrew_same_address($home, $guess, $path)`: whether `$guess`, the address WordPress
 * would record (`wp_guess_url()`), is `$home` (`WP_HOME`, parsed, scheme in lower case) with
 * WordPress's folder `$path`: the same scheme, the same port (the scheme's own when none is
 * given), the same host in any letter case, and the folder, with no user, password, query or
 * fragment. Exported for the image's Docker test.
 */
export const WORDPRESS_ADDRESS_CHECK = [
  "function opscrew_same_address($home, $guess, $path) {",
  "  $seen = parse_url($guess);",
  "  if (!is_array($seen) || !isset($seen['scheme'], $seen['host'])) { return false; }",
  "  if (isset($seen['user']) || isset($seen['pass']) || isset($seen['query']) || isset($seen['fragment'])) { return false; }",
  "  $scheme = strtolower($seen['scheme']);",
  "  $port = isset($seen['port']) ? (int) $seen['port'] : ($scheme === 'https' ? 443 : 80);",
  "  $home_port = isset($home['port']) ? (int) $home['port'] : ($home['scheme'] === 'https' ? 443 : 80);",
  "  return $scheme === $home['scheme'] && $port === $home_port",
  "    && strtolower($seen['host']) === strtolower($home['host'])",
  "    && rtrim($seen['path'] ?? '', '/') === $path;",
  "}",
].join("\n");

/**
 * The PHP program, fixed: it reads its settings as JSON on standard input. Its own exit codes are
 * 82 to 85, which neither the shell (2 for a failed `cd`) nor PHP (255 for a fatal error) use: 82
 * without settings, 83 when WordPress made no admin, 84 when WordPress stopped (`wp_die`, such as an
 * unreachable database; the message's first 300 characters, as text, on standard error), 85 when
 * `WP_HOME` is no http(s) address or WordPress would record another address than `WP_HOME` with
 * WordPress's folder ({@link WORDPRESS_ADDRESS_CHECK}). Its last line on standard output is
 * `opscrew-wordpress=<state>`, after a line break. Its variables start with `opscrew_wpi_`, since it
 * shares the global scope with the site's `wp-config.php`, OpsCrew's own (`$opscrew_home`, …) too.
 */
const PROGRAM = [
  "$opscrew_wpi_in = json_decode(stream_get_contents(STDIN), true);",
  "if (!is_array($opscrew_wpi_in)) { fwrite(STDERR, 'OpsCrew sent no settings.' . PHP_EOL); exit(82); }",
  "$opscrew_wpi_home = parse_url(rtrim((string) getenv('WP_HOME'), '/'));",
  "if (is_array($opscrew_wpi_home) && isset($opscrew_wpi_home['scheme'])) { $opscrew_wpi_home['scheme'] = strtolower($opscrew_wpi_home['scheme']); }",
  "if (!is_array($opscrew_wpi_home) || !isset($opscrew_wpi_home['host']) || !in_array($opscrew_wpi_home['scheme'] ?? '', ['http', 'https'], true)) {",
  "  fwrite(STDERR, 'WP_HOME, the site\\'s address, is not an http or https address in the app\\'s container.' . PHP_EOL); exit(85);",
  "}",
  "$opscrew_wpi_host = $opscrew_wpi_home['host'] . (isset($opscrew_wpi_home['port']) ? ':' . $opscrew_wpi_home['port'] : '');",
  "$_SERVER['HTTP_HOST'] = $opscrew_wpi_host;",
  "$_SERVER['SERVER_NAME'] = $opscrew_wpi_home['host'];",
  "if ($opscrew_wpi_home['scheme'] === 'https') { $_SERVER['HTTPS'] = 'on'; }",
  "// As WordPress's install page would be requested, so its guess of the address has the folder.",
  "$opscrew_wpi_script = $opscrew_wpi_in['path'] . '/wp-admin/install.php';",
  "$_SERVER['REQUEST_URI'] = $opscrew_wpi_script;",
  "$_SERVER['PHP_SELF'] = $opscrew_wpi_script;",
  "$_SERVER['SCRIPT_NAME'] = $opscrew_wpi_script;",
  "$_SERVER['SCRIPT_FILENAME'] = dirname($opscrew_wpi_in['load']) . '/wp-admin/install.php';",
  "function opscrew_wp_die($message) {",
  "  if (is_object($message) && method_exists($message, 'get_error_message')) { $message = $message->get_error_message(); }",
  "  $text = trim((string) preg_replace('/\\s+/', ' ', html_entity_decode(strip_tags((string) $message), ENT_QUOTES | ENT_HTML5, 'UTF-8')));",
  "  fwrite(STDERR, (preg_match('/^.{0,300}/us', $text, $first) === 1 ? $first[0] : substr($text, 0, 300)) . PHP_EOL);",
  "  exit(84);",
  "}",
  WORDPRESS_ADDRESS_CHECK,
  "$GLOBALS['wp_filter']['wp_die_handler'][10][] = ['function' => function () { return 'opscrew_wp_die'; }, 'accepted_args' => 1];",
  "define('WP_INSTALLING', true);",
  "function wp_new_blog_notification() {}",
  "require $opscrew_wpi_in['load'];",
  "require_once ABSPATH . 'wp-admin/includes/upgrade.php';",
  "if (is_blog_installed()) { echo PHP_EOL, 'opscrew-wordpress=installed', PHP_EOL; exit(0); }",
  "if ($opscrew_wpi_in['mode'] !== 'install') { echo PHP_EOL, 'opscrew-wordpress=not-installed', PHP_EOL; exit(0); }",
  "$opscrew_wpi_guess = wp_guess_url();",
  "if (!opscrew_same_address($opscrew_wpi_home, $opscrew_wpi_guess, $opscrew_wpi_in['path'])) {",
  "  fwrite(STDERR, 'WordPress would record its address as \"' . $opscrew_wpi_guess . '\", not ' . $opscrew_wpi_home['scheme'] . '://' . $opscrew_wpi_host . $opscrew_wpi_in['path'] . '.' . PHP_EOL); exit(85);",
  "}",
  "$opscrew_wpi_result = wp_install($opscrew_wpi_in['title'], $opscrew_wpi_in['user'], $opscrew_wpi_in['email'], true, '', wp_slash($opscrew_wpi_in['password']));",
  "if (!is_array($opscrew_wpi_result) || !is_numeric($opscrew_wpi_result['user_id'] ?? null) || (int) $opscrew_wpi_result['user_id'] < 1) { fwrite(STDERR, 'WordPress made no admin user.' . PHP_EOL); exit(83); }",
  "echo PHP_EOL, 'opscrew-wordpress=done', PHP_EOL;",
].join("\n");

/**
 * The command the adapter runs in the app's container (after `docker exec -i <container>`): the
 * image's entrypoint, then PHP's command line with the fixed program. Exported for the image's
 * Docker test, which runs the same program.
 */
export const WORDPRESS_COMMAND: readonly string[] = [
  WORDPRESS_ENTRYPOINT,
  "php",
  "-d",
  "display_errors=stderr",
  "-d",
  "log_errors=0",
  "-d",
  "zend.exception_ignore_args=1",
  "-r",
  PROGRAM,
];

type Mode = "check" | "install";

/**
 * The program's standard input for `mode`: the mode, WordPress's place and, to install, the
 * site's title and its admin with the password. Exported for the image's Docker test.
 */
export function wordPressInput(mode: "check", target: WordPressTarget): string;
export function wordPressInput(mode: "install", params: WordPressInstallParams): string;
export function wordPressInput(
  mode: Mode,
  target: WordPressTarget | WordPressInstallParams,
): string {
  const { load, path } = target;
  if (mode === "check") return JSON.stringify({ mode, load, path });
  const { title, user, email, password } = target as WordPressInstallParams;
  return JSON.stringify({ mode, load, path, title, user, email, password });
}

function invalid(error: z.ZodError): OpsCrewError {
  const issue = error.issues[0];
  return new OpsCrewError(
    "INVALID_INPUT",
    `The WordPress install's ${issue?.path.join(".") ?? "settings"} ${issue?.message ?? "is not valid"}.`,
  );
}

/**
 * The fixed script of `mode`: `install` takes the app's `.start.lock` and refuses a held app;
 * both run {@link WORDPRESS_COMMAND} only in `target.container`, and only while it is the app's
 * running `app` container.
 * @throws OpsCrewError `INVALID_INPUT` for a target the schema refuses.
 */
export function renderWordPressScript(
  mode: Mode,
  target: WordPressTarget | WordPressInstallParams,
): string {
  const parsed = (
    mode === "install" ? WordPressInstallParamsSchema : WordPressTargetSchema
  ).safeParse(target);
  if (!parsed.success) throw invalid(parsed.error);
  const { app, container } = parsed.data;
  return [
    `# opscrew-host: wordpress.${mode}`,
    "set -eu",
    "LC_ALL=C",
    "LANG=C",
    "export LC_ALL LANG",
    `APP=${shellQuote(app)}`,
    `CONTAINER=${shellQuote(container)}`,
    `APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"`,
    'cd "$APPS_DIR/$APP"',
    ...(mode === "install"
      ? ["exec 7> .start.lock; flock -n 7 || exit 75", `if ${holdTest()}; then exit 76; fi`]
      : []),
    '_ids=$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" --filter "label=com.docker.compose.oneoff=False" --filter status=running)',
    'case " $(printf "%s " $_ids)" in',
    '  *" $CONTAINER "*) ;;',
    "  *) exit 77 ;;",
    "esac",
    `docker exec -i "$CONTAINER" ${WORDPRESS_COMMAND.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

/**
 * The first 300 characters of the installer's last `lines` lines of error output, or of PHP's
 * fatal error when there is one, for the message: WordPress's own message is one line
 * ({@link PROGRAM}'s `wp_die`). Redacted whole before any part is taken, so no secret is split.
 */
function said(redactor: Redactor, stderr: string, lines = 3): string {
  const all = redactor.redact(stderr).trim().split("\n");
  // PHP's fatal error, rather than the tail of its stack trace.
  const fatal = all.findLast((line) => /(?:^|\s)(?:PHP )?Fatal error:/.test(line));
  const tail = (fatal ?? all.slice(-lines).join(" ")).trim().slice(0, 300);
  return tail === "" ? "" : ` It said: ${tail}`;
}

/**
 * A failure after which WordPress may have installed anyway: a run that timed out (the timeout
 * stops ssh, not PHP), an unknown failure, or a run that ended without its answer.
 */
export class WordPressOutcomeUnknownError extends OpsCrewError {}

async function run(
  docker: RemoteExec,
  mode: Mode,
  target: WordPressTarget | WordPressInstallParams,
  redactor: Redactor,
): Promise<string> {
  const script = renderWordPressScript(mode, target);
  const result = await docker.run(script, {
    input:
      mode === "check"
        ? wordPressInput("check", target)
        : wordPressInput("install", target as WordPressInstallParams),
    timeoutMs: RUN_TIMEOUT_MS,
  });
  if (result.timedOut) {
    throw new WordPressOutcomeUnknownError(
      "COMMAND_FAILED",
      "WordPress's installer did not finish within 3 minutes on the server.",
      { hint: "Check the app's logs (`opscrew logs`), then run the command again." },
    );
  }
  switch (result.exitCode) {
    case 0:
      break;
    case 75:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "A deploy or OpsCrew's controller is changing the app right now, so WordPress was not installed.",
        { hint: "Wait for it to finish, then run the command again." },
      );
    case 76:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "A restore or a credential rotation holds the app, so WordPress was not installed.",
        { hint: "Finish or undo it first, then run the command again." },
      );
    case 77:
      throw new OpsCrewError(
        "PLAN_HASH_MISMATCH",
        "The app's container changed since the plan was made (a deploy, a start, a stop or a restart), so WordPress was not installed.",
        { hint: "Run the command again to make a new plan." },
      );
    case 82:
      throw new OpsCrewError(
        "COMMAND_FAILED",
        "OpsCrew's settings did not reach WordPress's installer, so WordPress was not installed.",
        { hint: "Run the command again; if it fails the same way, report it to OpsCrew." },
      );
    case 83:
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `WordPress's installer made no admin user, though it may have written the site's tables.${said(redactor, result.stderr)}`,
        {
          hint: "WordPress now calls the site installed, so running the command again changes nothing: empty the app's database or restore it from a snapshot taken before (`opscrew snapshots`), check the app's logs (`opscrew logs`), then run the command again.",
        },
      );
    case 84:
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `WordPress stopped in the app's container, so it was not installed.${said(redactor, result.stderr, 1)}`,
        {
          hint: "Check that the app's database is running and takes the app's login (`opscrew status`, `opscrew logs`), then run the command again.",
        },
      );
    case 85:
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `WordPress would not record the site's own address, so it was not installed.${said(redactor, result.stderr)}`,
        {
          hint: "Check WP_HOME in the app's values (`opscrew values list`), and that the site's own settings don't set another WP_SITEURL, then deploy and run the command again.",
        },
      );
    case 126:
    case 127:
      throw new OpsCrewError(
        "COMMAND_FAILED",
        "The app's container has no PHP command line, so OpsCrew can't run WordPress's installer in it.",
        {
          hint: "Deploy the app with OpsCrew's PHP-FPM image (app.build.phpRuntime php-fpm), then run the command again.",
        },
      );
    default:
      throw new WordPressOutcomeUnknownError(
        "COMMAND_FAILED",
        `WordPress's installer failed in the app's container (exit ${result.exitCode}).${said(redactor, result.stderr)}`,
        {
          hint: "Check that the app's database is running (`opscrew status`) and the app's logs (`opscrew logs`), then run the command again.",
        },
      );
  }
  const state = /^opscrew-wordpress=([a-z-]+)$/m.exec(result.stdout)?.[1];
  if (state === undefined) {
    throw new WordPressOutcomeUnknownError(
      "COMMAND_FAILED",
      `WordPress's installer ended without saying how it went.${said(redactor, result.stderr)}`,
      { hint: "Check the app's logs (`opscrew logs`), then run the command again." },
    );
  }
  return state;
}

/**
 * Whether WordPress calls the site installed (`is_blog_installed()`), read in the app's running
 * container; changes nothing. A failure's words are redacted with `redactor`.
 * @throws OpsCrewError when the container is not the app's running one, has no PHP, or WordPress
 * fails to load.
 */
export async function readWordPressInstall(
  docker: RemoteExec,
  target: WordPressTarget,
  redactor = new Redactor(),
): Promise<"installed" | "not-installed"> {
  const state = await run(docker, "check", target, redactor);
  if (state !== "installed" && state !== "not-installed") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `WordPress's check gave an unknown answer (${state}).`,
    );
  }
  return state;
}

/**
 * Installs WordPress with `params` in the app's running container: `done`, or `installed` when
 * WordPress already called the site installed (nothing changed then). The password goes only on
 * standard input. A failure's words are redacted with `redactor`.
 * @throws OpsCrewError for a deploy, a hold, a changed container or a failed installer, each
 * saying what to do next.
 */
export async function installWordPress(
  docker: RemoteExec,
  params: WordPressInstallParams,
  redactor = new Redactor(),
): Promise<"done" | "installed"> {
  const state = await run(docker, "install", params, redactor);
  if (state !== "done" && state !== "installed") {
    throw new WordPressOutcomeUnknownError(
      "COMMAND_FAILED",
      `WordPress's installer gave an unknown answer (${state}).`,
    );
  }
  return state;
}
