/**
 * Feature 083's `swoole` runtime (T8307): the image that serves a Laravel app with Laravel Octane
 * on Swoole or OpenSwoole (`phpSwooleExtension`, Swoole when left out), as uid 10001 under tini.
 *
 * The extension is compiled in a stage of its own from its PECL release tarball, which BuildKit
 * checks against the pinned SHA-256, with its pinned `configure` flags ({@link PECL_EXTENSIONS}),
 * the native curl hook among them; only the extension and the list of shared libraries it links
 * go on. The stage the app is built in and the final stage start
 * from PHP's CLI on Alpine, whose image keeps no compiler (the Debian one keeps its own), with
 * the app's extensions, pcntl, posix, OPcache and those libraries.
 *
 * tini runs the shared entrypoint ({@link phpEntrypointSh}), which sizes the workers, builds
 * Laravel's caches and `exec`s {@link phpSwooleStartSh}: that writes the state file
 * `php artisan octane:start` would, then becomes Octane's Swoole server
 * (`vendor/laravel/octane/bin/swoole-server`), which reads it. Octane's own start is never used:
 * on SIGTERM it cut the request in flight (T8303b spike). tini runs without `-g`, so its one
 * child, the server's master process, is the one that gets SIGTERM, as measured; it lets the
 * requests in flight finish for up to `max_wait_time`, the drain seconds, and Docker's stop grace
 * (`stopGraceSecondsOf`) is 10 seconds longer.
 *
 * The rendered files go through `@opscrew/secops`' shared PHP runtime check: a `high` finding
 * refuses the image, a `medium` one comes back as a warning.
 */
import type { Finding } from "@opscrew/contracts";
import type { AppBuild, DeployPlan, ProjectFacts } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import type { ResolveImageDigest } from "../docker/images";
import {
  IMAGES,
  PECL_EXTENSIONS,
  PHP_RUNTIME_IMAGES,
  type PhpMinor,
  type PinArch,
  peclTarballUrl,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { phpBuildStages } from "./build-stage";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import { phpExtensionLines } from "./extensions";
import { heredoc } from "./fpm";
import { drainSecondsOf, PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS, phpRuntimeOf } from "./server";
import {
  type PhpLimits,
  type PhpSizingFields,
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizingIni,
} from "./sizer";

/** The stage of the PHP image with the app's extensions: the app's build stages start from it. */
export const PHP_SWOOLE_BASE_STAGE = "opscrew-php";

/** The stage the Swoole or OpenSwoole extension is compiled in. */
const EXTENSION_STAGE = "opscrew-swoole";

/** The stage that holds OpsCrew's files for the final stage. */
const FILES_STAGE = "opscrew-files";

/** Where OpsCrew's files go in the image. */
export const PHP_SWOOLE_FILES = {
  ini: "/usr/local/etc/php/conf.d/zz-opscrew.ini",
  entrypoint: "/usr/local/bin/opscrew-entrypoint.sh",
  start: "/usr/local/bin/opscrew-swoole-start.sh",
  state: "/usr/local/lib/opscrew/swoole-state.php",
} as const;

/** Octane's state file, on the container's own `/tmp` (the entrypoint checks the app reads it). */
const STATE_FILE = "/tmp/laravel/octane-server-state.json";

/** Octane's Swoole server, which reads the state file. */
const SWOOLE_SERVER = "/app/vendor/laravel/octane/bin/swoole-server";

/**
 * The requests a worker serves before Swoole replaces it, Octane's own default, when
 * `phpMaxRequests` is left out.
 */
export const PHP_SWOOLE_MAX_REQUESTS_DEFAULT = 500;

/** The port the app serves on inside its container. */
const PORT = 8080;

/** The extensions Octane's Swoole server needs besides Swoole's own (OPcache with them). */
const OCTANE_EXTENSIONS = ["opcache", "pcntl", "posix"];

/**
 * The Alpine packages the extension's build needs besides PHP's own (`$PHPIZE_DEPS`): the headers
 * of the libraries it links (curl's for the curl hook, OpenSSL's, zlib's for HTTP compression,
 * curl's bringing brotli's) and `scanelf`, which lists those libraries.
 */
const BUILD_PACKAGES = ["linux-headers", "curl-dev", "openssl-dev", "zlib-dev", "pax-utils"];

/** The extension `phpSwooleExtension` names. */
export type PhpSwooleExtension = NonNullable<AppBuild["phpSwooleExtension"]>;

/** The `app.build` fields the renderer reads; `phpVersion` is the PHP minor design chose. */
export interface PhpSwooleBuild
  extends PhpSizingFields,
    Pick<
      AppBuild,
      | "phpSwooleExtension"
      | "phpMaxRequests"
      | "phpRequestTimeoutSeconds"
      | "phpConfigCache"
      | "phpAuthoritativeAutoload"
      | "phpSkipPostAutoloadScripts"
    > {
  phpVersion: PhpMinor;
}

/** What {@link renderPhpSwooleImage} renders. */
export interface PhpSwooleOptions {
  build: PhpSwooleBuild;
  /** The architecture the image is built for (tini's download). */
  arch: PinArch;
  /**
   * Detection's facts, which the shared build stage reads (`appDir`, and for the front end's build
   * `build.buildCommand`, `packageManager` and the Node.js version).
   */
  facts: ProjectFacts;
  /**
   * The PHP extensions the app needs, as `install-php-extensions` names them; those the pinned
   * image already loads need no build. `swoole` or `openswoole` is the one `phpSwooleExtension`
   * builds; the other is refused. See {@link phpExtensionLines}.
   */
  extensions: readonly string[];
  /**
   * How long the requests in flight may run on SIGTERM, Swoole's `max_wait_time`: the plan's
   * {@link drainSecondsOf}, at least the request timeout. Docker's stop grace
   * (`stopGraceSecondsOf`) is 10 seconds longer.
   */
  drainSeconds: number;
  /** The plan's CPU and memory limits, which the sizer reads when the cgroup sets none. */
  planLimits?: PhpLimits;
  /**
   * The container's other environment, non-secret values only (such as `APP_DEBUG`), which the
   * check reads with the rendered files.
   */
  env?: Readonly<Record<string, string>>;
  /** Finds the digest of a Node.js image OpsCrew has no pin for, for the front end's build. */
  resolveImageDigest?: ResolveImageDigest;
}

/** The image {@link renderPhpSwooleImage} renders. */
export interface PhpSwooleImage {
  dockerfile: string;
  /** OpsCrew's files the Dockerfile writes into the image, by their path there. */
  files: Readonly<Record<string, string>>;
  /** The environment the container needs: the worker sizer's and the entrypoint's. */
  env: Readonly<Record<string, string>>;
  /** The check's `medium` findings, to show the user. */
  warnings: readonly Finding[];
}

/**
 * The `swoole` image for `options` (module comment). Throws with a plain message when an input
 * can't be rendered safely (an extension with no verified pin for the PHP minor, the other Swoole
 * extension among the app's, a drain shorter than the request timeout), or when the shared PHP
 * runtime check finds a `high` problem in the rendered files.
 */
export function renderPhpSwooleImage(options: PhpSwooleOptions): PhpSwooleImage {
  const { build } = options;
  const minor = build.phpVersion;
  const extension: PhpSwooleExtension = build.phpSwooleExtension ?? "swoole";
  const other: PhpSwooleExtension = extension === "swoole" ? "openswoole" : "swoole";
  const pin = PECL_EXTENSIONS[extension];
  if (!(pin.php as readonly PhpMinor[]).includes(minor)) {
    throw new Error(
      `OpsCrew has no verified pin of ${extension} for PHP ${minor} (only ${pin.php.join(", ")}): set app.build.phpVersion to one of those, or app.build.phpSwooleExtension to "${other}".`,
    );
  }
  if (options.extensions.includes(other)) {
    throw new Error(
      `The app requires the PHP extension ${other}, and app.build.phpSwooleExtension is "${extension}": the two can't be loaded together. Set app.build.phpSwooleExtension to "${other}", or remove ext-${other} from composer.json.`,
    );
  }
  const timeout = build.phpRequestTimeoutSeconds ?? PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS;
  if (!Number.isInteger(options.drainSeconds) || options.drainSeconds < timeout) {
    throw new Error(
      `The drain must be a whole number of seconds of at least the request timeout (${timeout}), not ${options.drainSeconds}: Swoole would cut requests the plan lets run.`,
    );
  }
  const files: Record<string, string> = {
    [PHP_SWOOLE_FILES.ini]: phpIni(),
    [PHP_SWOOLE_FILES.entrypoint]: phpEntrypointSh({
      runtime: "swoole",
      framework: "laravel",
      ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
      webCommand: [PHP_SWOOLE_FILES.start],
    }),
    [PHP_SWOOLE_FILES.start]: phpSwooleStartSh(),
    [PHP_SWOOLE_FILES.state]: phpSwooleStatePhp({
      maxRequests: build.phpMaxRequests ?? PHP_SWOOLE_MAX_REQUESTS_DEFAULT,
      maxWaitSeconds: options.drainSeconds,
      requestTimeoutSeconds: timeout,
    }),
  };
  const app = phpBuildStages({
    runtime: "swoole",
    framework: "laravel",
    base: PHP_SWOOLE_BASE_STAGE,
    libc: "musl",
    facts: options.facts,
    build,
    ...(options.resolveImageDigest === undefined
      ? {}
      : { resolveImageDigest: options.resolveImageDigest }),
  });
  const image = PHP_RUNTIME_IMAGES[minor].cliAlpine.ref;
  const name = extension === "swoole" ? "Swoole" : "OpenSwoole";
  const dir = `/tmp/opscrew-pecl/${extension}`;
  const deps = `/usr/local/lib/opscrew-${extension}.deps`;
  const dockerfile = [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew for a Laravel app: PHP ${minor} served by Laravel Octane on ${name} ${pin.version}`,
    '# (phpRuntime "swoole"), as uid 10001 under tini.',
    "",
    `# ${name} compiled from its PECL tarball, checked by SHA-256, with its pinned configure flags.`,
    "# Only the extension and the list of the shared libraries it links go on: no compiler does.",
    `FROM ${image} AS ${EXTENSION_STAGE}`,
    `ADD --checksum=sha256:${pin.sha256} ${peclTarballUrl(extension, pin.version)} ${dir}.tgz`,
    ...runLines([
      `apk add --no-cache $PHPIZE_DEPS ${BUILD_PACKAGES.join(" ")}`,
      `mkdir ${dir}`,
      `tar -xzf ${dir}.tgz -C ${dir}`,
      `cd ${dir}/${extension}-${pin.version}`,
      "phpize",
      `./configure ${pin.configure.join(" ")}`,
      'make -j"$(nproc)"',
      "make install",
      // The libraries the extension links, as apk names them (so:<file>), but PHP's own.
      `scanelf --needed --nobanner --format '%n#p' "$(php-config --extension-dir)/${extension}.so" | tr ',' '\\n' | sort -u | awk 'system("[ -e /usr/local/lib/" $1 " ]") == 0 { next } { print "so:" $1 }' > ${deps}`,
    ]),
    "",
    `# PHP's CLI on Alpine with the app's extensions, each pinned, pcntl, posix, OPcache and ${name}`,
    "# with the libraries it links; the app's build starts from it.",
    `FROM ${image} AS ${PHP_SWOOLE_BASE_STAGE}`,
    ...phpExtensionLines(minor, [
      ...options.extensions.filter((wanted) => wanted !== extension),
      ...OCTANE_EXTENSIONS,
    ]),
    `COPY --from=${EXTENSION_STAGE} /usr/local/lib/php/extensions/ /usr/local/lib/php/extensions/`,
    `COPY --from=${EXTENSION_STAGE} ${deps} ${deps}`,
    ...runLines([
      `apk add --no-cache $(cat ${deps})`,
      `rm ${deps}`,
      `docker-php-ext-enable ${extension}`,
      `php -m | grep -qx ${extension}`,
    ]),
    "",
    ...app.stages,
    "",
    "# OpsCrew's configuration and scripts, copied into the final stage.",
    `FROM scratch AS ${FILES_STAGE}`,
    ...Object.entries(files).flatMap(([path, content]) => heredoc(path, content)),
    "",
    `FROM ${PHP_SWOOLE_BASE_STAGE}`,
    `RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"`,
    "# tini, PID 1, pinned by SHA-256.",
    `ADD --checksum=sha256:${TOOLS.tini.sha256[options.arch]} --chmod=755 ${toolDownloadUrl("tini", options.arch)} /usr/local/bin/tini`,
    phpMemoryLimitDockerfileEnv(build),
    `COPY --from=${FILES_STAGE} / /`,
    ...app.app,
    `RUN [ -f ${SWOOLE_SERVER} ] || { echo "The app doesn't install laravel/octane, whose Swoole server phpRuntime swoole runs: add it (composer require laravel/octane), or choose another phpRuntime." >&2; exit 1; }`,
    `EXPOSE ${PORT}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_SWOOLE_FILES.entrypoint}"]`,
    "",
  ].join("\n");
  const env = {
    ...phpSizerEnv("swoole", build, options.planLimits),
    ...phpEntrypointEnv("swoole", "laravel"),
  };
  const findings = checkPhpRuntimeConfig({
    runtime: "swoole",
    framework: "laravel",
    ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
    files: [
      { path: "Dockerfile", content: dockerfile },
      ...Object.entries(files).map(([path, content]) => ({ path: path.slice(1), content })),
    ],
    env: { ...env, ...options.env },
  });
  const high = findings.filter((finding) => finding.severity === "high");
  if (high.length > 0) {
    throw new Error(
      [
        "OpsCrew refused the Swoole image it rendered for this app: OpsCrew's PHP runtime check found",
        ...high.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return { dockerfile, files, env, warnings: findings };
}

/**
 * The script the entrypoint `exec`s (module comment): it boots the app once to write Octane's
 * state file ({@link phpSwooleStatePhp}), then replaces itself with Octane's Swoole server,
 * started with the environment `octane:start` gives it (`APP_BASE_PATH`, `LARAVEL_OCTANE`).
 */
export function phpSwooleStartSh(): string {
  return `#!/bin/sh
# OpsCrew's Swoole start (feature 083), which the entrypoint execs once the workers are sized and
# Laravel's caches are built: it writes Octane's state file, as php artisan octane:start would,
# then becomes Octane's Swoole server, which reads it. So the server's master process is tini's
# one child and gets the stop signal itself.
set -eu
export APP_BASE_PATH=/app LARAVEL_OCTANE=1
if ! php ${PHP_SWOOLE_FILES.state}; then
  printf 'opscrew: the app could not boot to write the state file of Octane, so it does not start; fix what it reports above.\\n' >&2
  exit 1
fi
exec php ${SWOOLE_SERVER} ${STATE_FILE}
`;
}

/** What {@link phpSwooleStatePhp} writes into the state file. */
interface StateSettings {
  maxRequests: number;
  /** Swoole's `max_wait_time`: the drain seconds. */
  maxWaitSeconds: number;
  /** Octane's `max_execution_time`: `phpRequestTimeoutSeconds`. */
  requestTimeoutSeconds: number;
}

/**
 * The PHP script that writes Octane's state file at `/tmp/laravel/octane-server-state.json` (mode
 * 0600), as laravel/octane's `StartSwooleCommand::writeServerStateFile` does: 0.0.0.0:8080, the
 * sizer's workers (`OPSCREW_PHP_WORKERS`, also Swoole's reactor threads), the task workers
 * (`OPSCREW_PHP_TASK_WORKERS`, `phpTaskWorkers`, 0 when unset), `maxRequests` per worker and the
 * app's Octane configuration, and a new task secret. Octane's own server options change in three:
 * Swoole logs to stderr (Octane's `storage/logs/swoole_http.log` may be read-only), and on SIGTERM
 * it waits up to `max_wait_time` for the requests in flight (Swoole's default, 3 seconds, cut
 * them) with `reload_async` off (on, one stop took half as long again); the app's own
 * `swoole.options` in `config/octane.php` still win, merged over them. In Octane's configuration,
 * `max_execution_time` is the request timeout, over the app's own value: Octane's watchdog ends a
 * longer request with 408, and with it off (0) Swoole cut the requests in flight on SIGTERM.
 * Without task workers, Octane's tick, a task every second, is off.
 */
function phpSwooleStatePhp(settings: StateSettings): string {
  return `<?php

// OpsCrew's Octane state file for Swoole (feature 083): what php artisan octane:start writes
// before it starts Octane's Swoole server (laravel/octane, StartSwooleCommand), for the server
// OpsCrew starts itself. The app boots for its configuration, which the entrypoint cached.

require '/app/vendor/autoload.php';

$app = require '/app/bootstrap/app.php';
$app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap();

// The sizer's worker count, and phpTaskWorkers.
$workers = (int) getenv('OPSCREW_PHP_WORKERS');
$taskWorkers = (int) getenv('OPSCREW_PHP_TASK_WORKERS');
$maxRequests = ${settings.maxRequests};

(new Laravel\\Octane\\Swoole\\ServerStateFile('${STATE_FILE}'))->writeState([
    'appName' => config('app.name', 'Laravel'),
    'host' => '0.0.0.0',
    'port' => ${PORT},
    'workers' => $workers,
    'taskWorkers' => $taskWorkers,
    'maxRequests' => $maxRequests,
    'publicPath' => public_path(),
    'storagePath' => storage_path(),
    // Octane's own, but for the log, to stderr, and the drain: on SIGTERM Swoole lets the requests
    // in flight finish for up to max_wait_time, with reload_async off. The app's own
    // swoole.options in config/octane.php still win.
    'defaultServerOptions' => [
        'enable_coroutine' => false,
        'daemonize' => false,
        'log_file' => '/dev/stderr',
        'log_level' => SWOOLE_LOG_ERROR,
        'max_request' => $maxRequests,
        'max_wait_time' => ${settings.maxWaitSeconds},
        'package_max_length' => 10 * 1024 * 1024,
        'reactor_num' => $workers,
        'reload_async' => false,
        'send_yield' => true,
        'socket_buffer_size' => 10 * 1024 * 1024,
        'task_max_request' => $maxRequests,
        'task_worker_num' => $taskWorkers,
        'worker_num' => $workers,
    ],
    // The request timeout, over the app's own: with Octane's watchdog off (0), Swoole cuts the
    // requests in flight on SIGTERM. Without task workers, no tick (a task every second).
    'octaneConfig' => [
        ...config('octane'),
        'max_execution_time' => ${settings.requestTimeoutSeconds},
        ...($taskWorkers === 0 ? ['tick' => false] : []),
    ],
    'taskSecret' => Laravel\\Octane\\Swoole\\TaskPayload::generateSecret(),
]);
`;
}

/** PHP's settings for Octane on Swoole, then the sizer's (`memory_limit`, `opcache.enable_cli`). */
function phpIni(): string {
  return `; OpsCrew's PHP settings for Laravel Octane on Swoole (feature 083).
; The image never changes, so OPcache never checks the files again.
opcache.validate_timestamps = 0
${phpSizingIni("swoole")}`;
}

/** `steps` as one `RUN`, each step after the first on its own `&&` line. */
function runLines(steps: readonly string[]): string[] {
  return steps.map(
    (step, i) => `${i === 0 ? "RUN " : "    && "}${step}${i < steps.length - 1 ? " \\" : ""}`,
  );
}

/**
 * How long kamal-proxy holds an app's requests on a recreate deploy (`deploy.strategy: recreate`)
 * while the old copy stops and the new one starts: `MAX_PAUSE_SECONDS` in `workflow/switch.ts`.
 */
const RECREATE_MAX_PAUSE_SECONDS = 90;

/**
 * The warning design shows for a plan on the `swoole` runtime with the Swoole extension and a
 * recreate deploy (SQLite apps get one): Swoole takes its whole `max_wait_time` (the drain,
 * {@link drainSecondsOf}) to stop, with no request in flight too, while kamal-proxy holds the
 * app's requests for at most 90 seconds until the new copy is healthy. Undefined for any other
 * plan, OpenSwoole's included, which stops once its requests finish.
 */
export function phpSwooleRecreateWarning(plan: DeployPlan): string | undefined {
  if (phpRuntimeOf(plan) !== "swoole" || plan.deploy.strategy !== "recreate") return undefined;
  if ((plan.app.build?.phpSwooleExtension ?? "swoole") !== "swoole") return undefined;
  const wait = drainSecondsOf(plan);
  return `Swoole waits its whole max_wait_time of ${wait} seconds (the drain) before it stops, even with no request in flight, and on a recreate deploy kamal-proxy holds the app's requests while the old copy stops and the new one starts, for at most ${RECREATE_MAX_PAUSE_SECONDS} seconds: each deploy holds every request for at least ${wait} seconds${wait >= RECREATE_MAX_PAUSE_SECONDS ? ", and those it holds longer than that fail" : ""}. To shorten it, lower app.build.phpRequestTimeoutSeconds and deploy.drainSeconds, use deploy.strategy "rolling" when the app's data allows it, or set app.build.phpSwooleExtension to "openswoole", which stops once its requests finish.`;
}
