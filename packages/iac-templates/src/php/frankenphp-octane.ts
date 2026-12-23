/**
 * Feature 083's `frankenphp-octane` runtime (T8305): the image that serves a Laravel app with
 * Laravel Octane on FrankenPHP in worker mode, on the pinned Debian FrankenPHP image, as uid 10001
 * under tini.
 *
 * tini runs the shared entrypoint ({@link phpEntrypointSh}), which sizes the workers
 * (`OPSCREW_PHP_WORKERS`), builds Laravel's caches in `/tmp/laravel/` and `exec`s
 * `frankenphp run --config` with OpsCrew's Caddyfile, so FrankenPHP is tini's one child and gets
 * the stop signal itself. `php artisan octane:start` is never used: on SIGTERM it cut requests in
 * flight past 30 seconds and still exited 0 (the T8303b spike, research.md). FrankenPHP finishes
 * the requests in flight, refuses new connections and exits 0; the container's stop grace period
 * bounds that drain, and `REQUEST_MAX_EXECUTION_TIME` (`phpRequestTimeoutSeconds`) each request.
 * The Caddyfile is Octane's own, with the sized worker count and Caddy's admin API off (nothing
 * needs it once the container is replaced on each deploy rather than reloaded); the image sets the
 * environment `octane:start` would give FrankenPHP, but for `LARAVEL_OCTANE`, which the web command
 * sets for the web server alone.
 *
 * The rendered files go through `@opscrew/secops`' shared PHP runtime check: a `high` finding
 * refuses the image, a `medium` one comes back as a warning.
 */
import type { Finding } from "@opscrew/contracts";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { dockerignore } from "../docker";
import type { ResolveImageDigest } from "../docker/images";
import {
  IMAGES,
  PHP_RUNTIME_IMAGES,
  type PhpMinor,
  type PinArch,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { FRANKENPHP_SEAL } from "../workflow/build";
import { phpBuildStages } from "./build-stage";
import { heredoc, runLines } from "./dockerfile";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import { phpExtensionLines } from "./extensions";
import { PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS } from "./server";
import {
  PHP_SIZER_FALLBACK,
  type PhpLimits,
  type PhpSizingFields,
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizing,
  phpSizingIni,
} from "./sizer";

/** The stage of the FrankenPHP image with the app's extensions: the app's build stages start from it. */
export const FRANKENPHP_OCTANE_BASE_STAGE = "opscrew-php";

/** The stage that holds OpsCrew's files for the final stage. */
const FILES_STAGE = "opscrew-files";

/** Where OpsCrew's files go in the image. */
export const FRANKENPHP_OCTANE_FILES = {
  /** In place of the image's own Caddyfile: `frankenphp run` reads it by this name. */
  caddyfile: "/etc/frankenphp/Caddyfile",
  ini: "/usr/local/etc/php/conf.d/zz-opscrew.ini",
  entrypoint: "/usr/local/bin/opscrew-entrypoint.sh",
} as const;

/** The pinned image's `frankenphp`, which the build checks `PATH` finds. */
const FRANKENPHP_BINARY = "/usr/local/bin/frankenphp";

/** Octane's FrankenPHP worker script, which the build copies into `public/` when the app has none. */
const OCTANE_WORKER_STUB = "vendor/laravel/octane/src/Commands/stubs/frankenphp-worker.php";

/**
 * The web command: `frankenphp run` with OpsCrew's Caddyfile. `env` sets `LARAVEL_OCTANE` for the
 * web server alone (a queue worker or the scheduler isn't Octane's) and `exec`s FrankenPHP, so it
 * stays tini's one child.
 */
const WEB_COMMAND = [
  "env",
  "LARAVEL_OCTANE=1",
  "frankenphp",
  "run",
  "--config",
  FRANKENPHP_OCTANE_FILES.caddyfile,
] as const;

/**
 * Requests a worker serves before Octane replaces it when `phpMaxRequests` is left out: Octane's
 * own default (`octane:start --max-requests`).
 */
export const OCTANE_MAX_REQUESTS_DEFAULT = 500;

/** The port the app serves on inside its container. */
const PORT = 8080;

/** The `app.build` fields the renderer reads; `phpVersion` is the PHP minor design chose. */
export interface FrankenPhpOctaneBuild
  extends PhpSizingFields,
    Pick<AppBuild, "phpAuthoritativeAutoload" | "phpSkipPostAutoloadScripts"> {
  phpVersion: PhpMinor;
  phpMaxRequests?: number;
  phpRequestTimeoutSeconds?: number;
  phpConfigCache?: boolean;
}

/** What {@link renderFrankenPhpOctaneImage} renders. */
export interface FrankenPhpOctaneOptions {
  build: FrankenPhpOctaneBuild;
  /** The architecture the image is built for (tini's download). */
  arch: PinArch;
  /** Detection's facts, which the shared build stage reads (`appDir`, the front end's build). */
  facts: ProjectFacts;
  /**
   * The PHP extensions the app needs, as `install-php-extensions` names them; `pcntl` is always
   * built, and those the pinned image already loads (`posix`, OPcache) need no build. See
   * {@link phpExtensionLines}.
   */
  extensions: readonly string[];
  /** Finds the digest of a Node.js image OpsCrew has no pin for (the front end's build). */
  resolveImageDigest?: ResolveImageDigest;
  /** The settings files with a package registry's token, as `PhpBuildStagesOptions` has them. */
  npmTokenFiles?: readonly string[];
  /** The plan's CPU and memory limits, which the sizer reads when the cgroup sets none. */
  planLimits?: PhpLimits;
  /**
   * The container's other environment, non-secret values only (such as `APP_DEBUG`), which the
   * check reads with the rendered files.
   */
  env?: Readonly<Record<string, string>>;
}

/** The image {@link renderFrankenPhpOctaneImage} renders. */
export interface FrankenPhpOctaneImage {
  dockerfile: string;
  /** The build context's `.dockerignore` ({@link dockerignore}, with its PHP block). */
  dockerignore: string;
  /** OpsCrew's files the Dockerfile writes into the image, by their path there. */
  files: Readonly<Record<string, string>>;
  /** The environment the container needs: the worker sizer's, the entrypoint's and Octane's. */
  env: Readonly<Record<string, string>>;
  /** The check's `medium` findings, to show the user. */
  warnings: readonly Finding[];
}

/**
 * The `frankenphp-octane` image for `options` (module comment). Throws with a plain message when an
 * input can't be rendered safely, or when the shared PHP runtime check finds a `high` problem in
 * the rendered files.
 */
export function renderFrankenPhpOctaneImage(
  options: FrankenPhpOctaneOptions,
): FrankenPhpOctaneImage {
  const { build } = options;
  const files: Record<string, string> = {
    [FRANKENPHP_OCTANE_FILES.caddyfile]: CADDYFILE,
    [FRANKENPHP_OCTANE_FILES.ini]: phpIni(),
    [FRANKENPHP_OCTANE_FILES.entrypoint]: phpEntrypointSh({
      runtime: "frankenphp-octane",
      framework: "laravel",
      ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
      webCommand: WEB_COMMAND,
    }),
  };
  const app = phpBuildStages({
    runtime: "frankenphp-octane",
    framework: "laravel",
    base: FRANKENPHP_OCTANE_BASE_STAGE,
    libc: "glibc",
    facts: options.facts,
    build,
    ...(options.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: options.resolveImageDigest }),
    ...(options.npmTokenFiles === undefined ? {} : { npmTokenFiles: options.npmTokenFiles }),
  });
  const octane = octaneEnv(build);
  const minor = build.phpVersion;
  const dockerfile = [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew for a Laravel app: PHP ${minor} served by FrankenPHP in worker mode with Laravel`,
    '# Octane (phpRuntime "frankenphp-octane"), as uid 10001 under tini, started with frankenphp run.',
    "",
    "# FrankenPHP on Debian with pcntl and the app's PHP extensions, each pinned; the app's build",
    "# starts from it.",
    `FROM ${PHP_RUNTIME_IMAGES[minor].frankenphp.ref} AS ${FRANKENPHP_OCTANE_BASE_STAGE}`,
    ...phpExtensionLines(minor, ["pcntl", ...options.extensions]),
    "",
    ...app.stages,
    "",
    "# OpsCrew's configuration and scripts, copied into the final stage.",
    `FROM scratch AS ${FILES_STAGE}`,
    ...Object.entries(files).flatMap(([path, content]) => heredoc(path, content)),
    "",
    `FROM ${FRANKENPHP_OCTANE_BASE_STAGE}`,
    "# frankenphp must be the pinned image's; the seal copies it over itself, which drops its file",
    "# capability (cap_net_bind_service, which no-new-privileges with every capability dropped",
    "# refuses to start).",
    `RUN [ "$(command -v frankenphp)" = ${FRANKENPHP_BINARY} ]`,
    FRANKENPHP_SEAL,
    "# PHP's production settings, and the extensions Octane and the queue workers need, loaded.",
    ...runLines([
      'cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"',
      `php -r 'foreach (["pcntl", "posix", "Zend OPcache"] as $m) { if (!extension_loaded($m)) { fwrite(STDERR, "opscrew: PHP does not load $m\\n"); exit(1); } }'`,
    ]),
    "# tini, PID 1, pinned by SHA-256.",
    `ADD --checksum=sha256:${TOOLS.tini.sha256[options.arch]} --chmod=755 ${toolDownloadUrl("tini", options.arch)} /usr/local/bin/tini`,
    phpMemoryLimitDockerfileEnv(build),
    "# What octane:start would give FrankenPHP, and Caddy's own state under /tmp (the image's /config",
    "# and /data are root's).",
    ...Object.entries(octane).map(([name, value]) => `ENV ${name}=${envValue(value)}`),
    `COPY --from=${FILES_STAGE} / /`,
    ...app.app.slice(0, -1),
    "# Octane's FrankenPHP worker script, which octane:start copies into public/ when the app has",
    "# none, a write the read-only image refuses. Without laravel/octane there is none to copy.",
    `RUN if [ ! -f ${OCTANE_WORKER_STUB} ]; then \\`,
    `      printf '%s\\n' '${MISSING_OCTANE}' >&2; \\`,
    "      exit 1; \\",
    "    fi \\",
    `    && if [ ! -f public/frankenphp-worker.php ]; then cp ${OCTANE_WORKER_STUB} public/frankenphp-worker.php; fi`,
    ...app.app.slice(-1),
    `EXPOSE ${PORT}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT ["/usr/local/bin/tini", "--", "${FRANKENPHP_OCTANE_FILES.entrypoint}"]`,
    "",
  ].join("\n");
  const env = {
    ...phpSizerEnv("frankenphp-octane", build, options.planLimits),
    ...phpEntrypointEnv("frankenphp-octane", "laravel"),
    ...octane,
  };
  // The Caddyfile reads the worker count the entrypoint exports when the container starts; the
  // check needs a value for it, the count design shows for the plan's limits.
  const workers = phpSizing(
    "frankenphp-octane",
    build,
    options.planLimits ?? PHP_SIZER_FALLBACK,
  ).workers;
  const findings = checkPhpRuntimeConfig({
    runtime: "frankenphp-octane",
    framework: "laravel",
    ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
    files: [
      { path: "Dockerfile", content: dockerfile },
      ...Object.entries(files).map(([path, content]) => ({ path: path.slice(1), content })),
    ],
    env: { ...env, ...options.env, OPSCREW_PHP_WORKERS: String(workers) },
  });
  const high = findings.filter((finding) => finding.severity === "high");
  if (high.length > 0) {
    throw new Error(
      [
        "OpsCrew refused the FrankenPHP image it rendered for this app: OpsCrew's PHP runtime check found",
        ...high.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return {
    dockerfile,
    dockerignore: dockerignore(
      options.facts,
      true,
      undefined,
      undefined,
      undefined,
      options.npmTokenFiles,
    ),
    files,
    env,
    warnings: findings,
  };
}

/** What the build says when the app doesn't install Octane, so has no worker script to copy. */
const MISSING_OCTANE =
  'opscrew: phpRuntime "frankenphp-octane" needs laravel/octane in composer.json; run composer require laravel/octane';

/**
 * The environment `octane:start --server=frankenphp` gives FrankenPHP (Octane 2.28's
 * StartFrankenPhpCommand), which OpsCrew's Caddyfile and Octane's worker script read: the worker's
 * paths, the requests a worker serves (`MAX_REQUESTS`) and the longest one may run
 * (`REQUEST_MAX_EXECUTION_TIME`), and Caddy's settings, without the admin API's. Caddy saves its
 * state under `XDG_CONFIG_HOME` and `XDG_DATA_HOME`, in `/tmp`. `LARAVEL_OCTANE` is the web
 * command's alone ({@link WEB_COMMAND}).
 */
function octaneEnv(build: FrankenPhpOctaneBuild): Record<string, string> {
  return {
    APP_BASE_PATH: "/app",
    APP_PUBLIC_PATH: "/app/public",
    MAX_REQUESTS: String(build.phpMaxRequests ?? OCTANE_MAX_REQUESTS_DEFAULT),
    REQUEST_MAX_EXECUTION_TIME: String(
      build.phpRequestTimeoutSeconds ?? PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS,
    ),
    CADDY_GLOBAL_OPTIONS: "auto_https disable_redirects",
    CADDY_SERVER_LOG_LEVEL: "WARN",
    CADDY_SERVER_LOGGER: "json",
    CADDY_SERVER_SERVER_NAME: `http://:${PORT}`,
    XDG_CONFIG_HOME: "/tmp/caddy/config",
    XDG_DATA_HOME: "/tmp/caddy/data",
  };
}

/** An `ENV` value, in double quotes when it holds a space. */
const envValue = (value: string) => (value.includes(" ") ? `"${value}"` : value);

/** PHP's settings for FrankenPHP, after the sizer's `memory_limit`. */
function phpIni(): string {
  return `; OpsCrew's PHP settings for FrankenPHP with Laravel Octane (feature 083).
; The image never changes, so OPcache never checks the files again.
opcache.enable = 1
opcache.validate_timestamps = 0
expose_php = Off
${phpSizingIni("frankenphp-octane")}`;
}

/**
 * The Caddyfile `frankenphp run` reads: Octane 2.28's stub (laravel/octane
 * `src/Commands/stubs/Caddyfile`) with Caddy's admin API off in place of its `admin` line, the
 * worker count from OpsCrew's sizer, and without the stub's file-watch, extra-config and Mercure
 * lines. The image's environment ({@link octaneEnv}) fills the rest, as `octane:start` would.
 */
const CADDYFILE = `# OpsCrew's Caddyfile for FrankenPHP with Laravel Octane (feature 083): Octane's own, started
# with frankenphp run. Caddy's admin API is off: the container is replaced on each deploy, never
# reloaded, so nothing needs it. The worker count is the one OpsCrew's sizer exports.
{
	{$CADDY_GLOBAL_OPTIONS}

	admin off

	frankenphp {
		worker {
			file "{$APP_PUBLIC_PATH}/frankenphp-worker.php"
			num {$OPSCREW_PHP_WORKERS}
		}
	}
}

{$CADDY_SERVER_SERVER_NAME} {
	log {
		level {$CADDY_SERVER_LOG_LEVEL}

		# Redact the authorization query parameter that can be set by Mercure.
		format filter {
			wrap {$CADDY_SERVER_LOGGER}
			fields {
				request>uri query {
					replace authorization REDACTED
				}
			}
		}
	}

	route {
		root * "{$APP_PUBLIC_PATH}"
		encode zstd br gzip

		php_server {
			index frankenphp-worker.php
			try_files {path} frankenphp-worker.php
			# Required for the public/storage/ directory.
			resolve_root_symlink
		}
	}
}
`;
