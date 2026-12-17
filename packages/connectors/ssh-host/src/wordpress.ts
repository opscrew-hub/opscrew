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
 * It loads WordPress with `WP_INSTALLING` (as WP-CLI's `core install` does), so a site that isn't
 * installed yet doesn't redirect to `install.php`, and replaces the pluggable
 * `wp_new_blog_notification` with one that sends nothing, so no email is attempted.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";
import { AppNameSchema } from "./types";

/** The longest a run of the installer may take. */
const RUN_TIMEOUT_MS = 180_000;

/** Where the app's container keeps `wp-load.php`: `/app`, then WordPress's own folder. */
const LoadPathSchema = z
  .string()
  .regex(/^\/app(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\/wp-load\.php$/, {
    message: "must be wp-load.php in a folder under /app",
  })
  .refine((path) => !path.split("/").includes(".."), { message: "must not go up a folder" });

/** What {@link readWordPressInstall} needs: the app, its running container and `wp-load.php`. */
export const WordPressTargetSchema = z.object({
  app: AppNameSchema,
  /** The full id of the app's running `app` container, as `docker inspect` gives it. */
  container: z.string().regex(/^[a-f0-9]{64}$/, { message: "must be a full container id" }),
  load: LoadPathSchema,
});
export type WordPressTarget = z.infer<typeof WordPressTargetSchema>;

/** What {@link installWordPress} needs: the target, the site's title and its admin. */
export const WordPressInstallParamsSchema = WordPressTargetSchema.extend({
  title: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u, { message: "must be one line of text" }),
  /** WordPress's strict user names: letters, digits, `.`, `_`, `-` and `@`. */
  user: z
    .string()
    .regex(/^[A-Za-z0-9._@-]{1,60}$/, { message: "must be 1 to 60 letters, digits, . _ - or @" }),
  email: z.email().max(100),
  password: z
    .string()
    .regex(/^[A-Za-z0-9]{16,128}$/, { message: "must be 16 to 128 letters and digits" }),
});
export type WordPressInstallParams = z.infer<typeof WordPressInstallParamsSchema>;

/** The PHP program, fixed: it reads its settings as JSON on standard input. */
const INSTALLER = [
  "$in = json_decode(stream_get_contents(STDIN), true);",
  "if (!is_array($in)) { fwrite(STDERR, 'OpsCrew sent no settings.' . PHP_EOL); exit(2); }",
  "$home = (string) getenv('WP_HOME');",
  "$host = parse_url($home, PHP_URL_HOST);",
  "if (is_string($host)) { $_SERVER['HTTP_HOST'] = $host; $_SERVER['SERVER_NAME'] = $host; }",
  "if (parse_url($home, PHP_URL_SCHEME) === 'https') { $_SERVER['HTTPS'] = 'on'; }",
  "define('WP_INSTALLING', true);",
  "function wp_new_blog_notification() {}",
  "require $in['load'];",
  "require_once ABSPATH . 'wp-admin/includes/upgrade.php';",
  "if (is_blog_installed()) { echo 'opscrew-wordpress=installed', PHP_EOL; exit(0); }",
  "if ($in['mode'] !== 'install') { echo 'opscrew-wordpress=not-installed', PHP_EOL; exit(0); }",
  "$result = wp_install($in['title'], $in['user'], $in['email'], true, '', wp_slash($in['password']));",
  "if (!is_array($result) || empty($result['user_id'])) { fwrite(STDERR, 'WordPress made no admin user.' . PHP_EOL); exit(3); }",
  "echo 'opscrew-wordpress=done', PHP_EOL;",
].join("\n");

type Mode = "check" | "install";

function invalid(error: z.ZodError): OpsCrewError {
  const issue = error.issues[0];
  return new OpsCrewError(
    "INVALID_INPUT",
    `The WordPress install's ${issue?.path.join(".") ?? "settings"} ${issue?.message ?? "is not valid"}.`,
  );
}

/**
 * The fixed script of `mode`: `install` takes the app's `.start.lock` and refuses a held app;
 * both run the PHP program only in `target.container`, and only while it is the app's running
 * `app` container.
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
      ? [
          "exec 7> .start.lock; flock -n 7 || exit 75",
          "if [ -f .snapshots/.held ]; then exit 76; fi",
        ]
      : []),
    '_ids=$(docker ps -q --no-trunc --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" --filter "label=com.docker.compose.oneoff=False" --filter status=running)',
    'case " $(printf "%s " $_ids)" in',
    '  *" $CONTAINER "*) ;;',
    "  *) exit 77 ;;",
    "esac",
    `docker exec -i "$CONTAINER" php -d display_errors=stderr -d log_errors=0 -r ${shellQuote(INSTALLER)}`,
    "",
  ].join("\n");
}

/** The last lines of the installer's error output, for the message (the caller redacts it). */
function said(stderr: string): string {
  const tail = stderr.trim().split("\n").slice(-3).join(" ").trim().slice(-400);
  return tail === "" ? "" : ` It said: ${tail}`;
}

async function run(
  docker: RemoteExec,
  mode: Mode,
  target: WordPressTarget | WordPressInstallParams,
  input: Record<string, string>,
): Promise<string> {
  const script = renderWordPressScript(mode, target);
  const result = await docker.run(script, {
    input: JSON.stringify(input),
    timeoutMs: RUN_TIMEOUT_MS,
  });
  if (result.timedOut) {
    throw new OpsCrewError(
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
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `WordPress's installer failed in the app's container (exit ${result.exitCode}).${said(result.stderr)}`,
        {
          hint: "Check that the app's database is running (`opscrew status`) and the app's logs (`opscrew logs`), then run the command again.",
        },
      );
  }
  const state = /^opscrew-wordpress=([a-z-]+)$/m.exec(result.stdout)?.[1];
  if (state === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `WordPress's installer ended without saying how it went.${said(result.stderr)}`,
      { hint: "Check the app's logs (`opscrew logs`), then run the command again." },
    );
  }
  return state;
}

/**
 * Whether WordPress calls the site installed (`is_blog_installed()`), read in the app's running
 * container; changes nothing.
 * @throws OpsCrewError when the container is not the app's running one, has no PHP, or WordPress
 * fails to load.
 */
export async function readWordPressInstall(
  docker: RemoteExec,
  target: WordPressTarget,
): Promise<"installed" | "not-installed"> {
  const state = await run(docker, "check", target, { mode: "check", load: target.load });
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
 * standard input.
 * @throws OpsCrewError for a deploy, a hold, a changed container or a failed installer, each
 * saying what to do next.
 */
export async function installWordPress(
  docker: RemoteExec,
  params: WordPressInstallParams,
): Promise<"done" | "installed"> {
  const { load, title, user, email, password } = params;
  const state = await run(docker, "install", params, {
    mode: "install",
    load,
    title,
    user,
    email,
    password,
  });
  if (state !== "done" && state !== "installed") {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `WordPress's installer gave an unknown answer (${state}).`,
    );
  }
  return state;
}
