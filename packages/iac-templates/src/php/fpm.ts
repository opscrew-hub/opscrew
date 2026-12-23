/**
 * Feature 083's `php-fpm` runtime (T8306a): the image that serves a PHP app with PHP-FPM behind an
 * unprivileged nginx, both in one container as uid 10001, under tini.
 *
 * tini runs the shared entrypoint ({@link phpEntrypointSh}), which sizes the workers
 * (`OPSCREW_FPM_MAX_CHILDREN`), prepares the framework's caches and `exec`s
 * {@link phpFpmSupervisorSh}: it starts PHP-FPM, then nginx once PHP-FPM's socket
 * `/tmp/php-fpm.sock` is there, and drains nginx, then PHP-FPM, when the container stops. PHP-FPM
 * runs a fixed pool (`pm = static`) with no user switch, the php image's own pool configs (whose
 * `docker.conf` listens on port 9000) deleted; nginx writes only under `/tmp/nginx/`, serves the web
 * root on port 8080, hands PHP only the PHP files that exist, never serves Composer's files nor PHP
 * under `/vendor/` (nor any of it when the web root is the app's folder) nor, for Laravel, PHP under
 * the public storage link, takes the visitor's address from
 * `X-Forwarded-For` through Caddy's and kamal-proxy's subnets, and tells PHP about HTTPS from
 * `X-Forwarded-Proto`. A request may run for `phpRequestTimeoutSeconds` (60 by default), apart from
 * the container's stop grace period, and send a body of up to {@link PHP_POST_MAX_MB} MB.
 *
 * A WordPress site (T8306c), classic, Bedrock or installed with Composer under `public/`
 * ({@link PhpWordPressSite}), also gets `mysqli`, `gd` and `exif`; nginx's refusal of its
 * settings and their backups, database dumps, logs, `readme.html`, its install pages and PHP under
 * its uploads folder; that folder made uid 10001's for the volume it is kept on; and WP-Cron as a
 * cron job ({@link PhpWordPressImage}). A classic site without a `wp-config.php` gets OpsCrew's,
 * which reads the database login, the 8 keys and salts and the site's address from the
 * environment; Bedrock's own settings already read them there, as WordPlate's do in the Composer
 * layout. A site's own `wp-config.php` stays as it is, and the check warns about what it leaves
 * out.
 *
 * The rendered files go through `@opscrew/secops`' shared PHP runtime check: a `high` finding
 * refuses the image, a `medium` one comes back as a warning.
 */
import { isIP } from "node:net";
import { posix } from "node:path";
import type { Finding } from "@opscrew/contracts";
import type { PhpFramework } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import {
  IMAGES,
  PHP_RUNTIME_IMAGES,
  type PhpMinor,
  type PinArch,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { type PhpBuildStagesOptions, phpAppFolderLines, phpBuildStages } from "./build-stage";
import { heredoc } from "./dockerfile";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import { phpExtensionLines } from "./extensions";
import { PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS } from "./server";
import {
  type PhpLimits,
  type PhpSizingFields,
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizingIni,
} from "./sizer";

/** The stage of the PHP image with the app's extensions: the app's build stages start from it. */
export const PHP_FPM_BASE_STAGE = "opscrew-php";

/** The stage that holds OpsCrew's files for the final stage. */
const FILES_STAGE = "opscrew-files";

/** Where OpsCrew's files go in the image. */
export const PHP_FPM_FILES = {
  fpm: "/usr/local/etc/php-fpm.conf",
  pool: "/usr/local/etc/php-fpm.d/www.conf",
  ini: "/usr/local/etc/php/conf.d/zz-opscrew.ini",
  nginx: "/etc/nginx/nginx.conf",
  entrypoint: "/usr/local/bin/opscrew-entrypoint.sh",
  supervisor: "/usr/local/bin/opscrew-fpm-supervisor.sh",
} as const;

/**
 * The largest request body, in MB, that nginx passes on (`client_max_body_size`) and PHP takes
 * (`post_max_size`), and the largest uploaded file (`upload_max_filesize`).
 */
export const PHP_POST_MAX_MB = 8;

/** The port the app serves on inside its container. */
const PORT = 8080;
/** The user the container runs as. */
const USER = "10001:10001";
const PING_PATH = "/__fpm_ping";
/** Seconds the supervisor leaves of the stop grace period, before Docker's SIGKILL. */
const STOP_BUFFER_SECONDS = 2;
/** Seconds nginx waits for PHP beyond the request timeout, so PHP-FPM's own limit ends a request. */
const NGINX_READ_BUFFER_SECONDS = 5;
const FRAMEWORK_NAMES: Readonly<Record<PhpFramework, string>> = {
  laravel: "Laravel",
  symfony: "Symfony",
  wordpress: "WordPress",
  php: "plain PHP",
};

/** The `app.build` fields the renderer reads; `phpVersion` is the PHP minor design chose. */
export interface PhpFpmBuild extends PhpSizingFields {
  phpVersion: PhpMinor;
  phpMaxRequests?: number;
  phpRequestTimeoutSeconds?: number;
  phpConfigCache?: boolean;
}

/**
 * The networks nginx takes `X-Forwarded-For` from: Caddy's, the public edge, and kamal-proxy's,
 * which forwards to the app. Each lists addresses or CIDR ranges; both are needed, or the address
 * PHP sees is Caddy's rather than the visitor's.
 */
export interface PhpTrustedProxies {
  caddy: readonly string[];
  kamalProxy: readonly string[];
}

/**
 * The app's build stages (T8304a's shared Composer stage): Dockerfile lines, from their first
 * `FROM`, that build the app starting from the stage named `base` (PHP with the app's extensions),
 * and the stage whose `/app` the final stage copies.
 */
export type PhpAppStages = (base: string) => { lines: readonly string[]; stage: string };

/**
 * A WordPress site (framework `wordpress`) as detection reports it
 * (`detectPhpRuntime().wordpress`), with the text of its files the shared check reads.
 */
export interface PhpWordPressSite {
  /**
   * `classic`: WordPress's own files in the app's folder, which nginx serves (web root `.`).
   * `bedrock`: Bedrock's, served from `web/` (web root `web`), WordPress in `web/wp/`, its
   * content in `web/app/`, its settings read from the environment by `config/application.php`.
   * `composer`: WordPress installed by Composer into a folder in `public/` (`core`), served from
   * `public/` (web root `public`) with its `public/wp-config.php`, such as WordPlate's.
   */
  layout: "classic" | "bedrock" | "composer";
  /**
   * The site's own `wp-config.php`, by its path in the repository, which OpsCrew keeps (the
   * check warns about what it leaves out). A classic site without one gets OpsCrew's, which
   * reads every setting from the container's environment.
   */
  wpConfig?: string;
  /** The `.htaccess` of the folder the site serves, by its path: nginx ignores it, a warning. */
  htaccess?: string;
  /**
   * For `composer` (required): WordPress's own folder, relative to the app's, in `public/`
   * (composer.json's `extra.wordpress-install-dir`, such as `public/wp`), as detection reports it.
   */
  core?: string;
  /**
   * For `composer` (required): its uploads folder, relative to the app's, in `public/` (such as
   * `public/wp-content/uploads`, or WordPlate's `public/uploads`), as detection reports it.
   */
  uploads?: string;
  /**
   * The text of the site's files, by their path in the repository: `wpConfig` and `htaccess`
   * (required), and Bedrock's `config/application.php`, where its `DISALLOW_FILE_MODS` is.
   */
  files?: Readonly<Record<string, string>>;
}

/** What a WordPress site's image needs from the deployment. */
export interface PhpWordPressImage {
  /**
   * The uploads folder, relative to the app's: the one folder WordPress writes to, and the only
   * one to keep on a volume (`storage.files.dir`). The image makes it uid 10001's, so a new
   * volume there starts as theirs.
   */
  uploads: string;
  /**
   * The cron job that runs WP-Cron, WordPress's scheduled tasks (publishing scheduled posts,
   * its checks), every 5 minutes in a container of the image: OpsCrew's wp-config.php, and
   * the settings that read `DISABLE_WP_CRON` (Bedrock's, WordPlate's, a classic site's with the
   * line `opscrew adapt` proposes), keep page loads from starting them.
   */
  cron: { name: string; schedule: string; command: string };
}

/**
 * Each WordPress layout: the folder nginx serves, the environment its settings read, and, unless
 * the site's own composer.json places them (`composer`), WordPress's own folder and the uploads
 * folder, relative to the app's.
 */
const WORDPRESS_LAYOUTS: Readonly<
  Record<
    PhpWordPressSite["layout"],
    {
      webRoot: string;
      env: Readonly<Record<string, string>>;
      folders?: { core: string; uploads: string };
    }
  >
> = {
  classic: {
    webRoot: ".",
    // The line adapt proposes for the site's own wp-config.php reads it (else false).
    env: { DISABLE_WP_CRON: "true" },
    folders: { core: ".", uploads: "wp-content/uploads" },
  },
  bedrock: {
    webRoot: "web",
    // Bedrock's config/application.php reads it from the environment (else false).
    env: { DISABLE_WP_CRON: "true" },
    folders: { core: "web/wp", uploads: "web/app/uploads" },
  },
  composer: {
    webRoot: "public",
    // WordPlate's wp-config.php reads it from the environment (else false); a site whose own
    // settings don't still gets WP-Cron's job, and WordPress's lock keeps the two from overlapping.
    env: { DISABLE_WP_CRON: "true" },
  },
};

/** A folder of a `composer` site, in `public/`: each segment letters, digits, `.`, `-`, `_`. */
const PUBLIC_FOLDER = /^public(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;

/** OpsCrew's wp-config.php in the image, for a classic site with none of its own. */
const WP_CONFIG = "/app/wp-config.php";

/**
 * The extensions WordPress needs that the pinned image doesn't load, each built from the image's
 * PHP source: its database driver (`mysqli`), and `gd` and `exif`, with which it makes an uploaded
 * image's smaller sizes and turns photos upright.
 */
const WORDPRESS_EXTENSIONS = ["exif", "gd", "mysqli"];

/**
 * A Symfony app's {@link PhpAppStages}: the shared build stage ({@link phpBuildStages}) on the
 * PHP-FPM stage's Alpine (musl), whose last stage the final stage takes `/app` from; Symfony's
 * steps (`.env.local.php`, `public/bundles/`, AssetMapper's `public/assets/`, the optional
 * build-time warm-up) are its own.
 */
export function phpFpmSymfonyStages(
  options: Pick<
    PhpBuildStagesOptions,
    "facts" | "build" | "resolveImageDigest" | "assetMapper" | "npmTokenFiles"
  >,
): PhpAppStages {
  return (base) => {
    const { stages, stage } = phpBuildStages({
      ...options,
      runtime: "php-fpm",
      framework: "symfony",
      base,
      libc: "musl",
    });
    return { lines: stages, stage };
  };
}

/** What {@link renderPhpFpmImage} renders. */
export interface PhpFpmOptions {
  /** The app's PHP framework, `php` for none. */
  framework: PhpFramework;
  build: PhpFpmBuild;
  /** The architecture the image is built for (tini's download). */
  arch: PinArch;
  /** The folder nginx serves, relative to the app's (`public`, `web`, `.`). */
  webRoot: string;
  /**
   * The PHP extensions the app needs, as `install-php-extensions` names them; those the pinned
   * image already loads (OPcache among them) need no build. See {@link phpExtensionLines}.
   */
  extensions: readonly string[];
  trustedProxies: PhpTrustedProxies;
  /** The container's stop grace period, in seconds (its `stop_grace_period`). */
  stopGraceSeconds: number;
  appStages: PhpAppStages;
  /** The plan's CPU and memory limits, which the sizer reads when the cgroup sets none. */
  planLimits?: PhpLimits;
  /**
   * The container's other environment, non-secret values only (such as `APP_DEBUG`), which the
   * check reads with the rendered files.
   */
  env?: Readonly<Record<string, string>>;
  /** For WordPress (and only for it): the site, as detection reports it. */
  wordpress?: PhpWordPressSite;
}

/** The image {@link renderPhpFpmImage} renders. */
export interface PhpFpmImage {
  dockerfile: string;
  /** OpsCrew's files the Dockerfile writes into the image, by their path there. */
  files: Readonly<Record<string, string>>;
  /**
   * The environment the container needs: the worker sizer's and the entrypoint's, and for
   * WordPress `DISABLE_WP_CRON`.
   */
  env: Readonly<Record<string, string>>;
  /** The check's `medium` findings, to show the user. */
  warnings: readonly Finding[];
  /** For WordPress: its uploads folder and WP-Cron's job. */
  wordpress?: PhpWordPressImage;
}

/**
 * The `php-fpm` image for `options` (module comment). Throws with a plain message when an input
 * can't be rendered safely, or when the shared PHP runtime check finds a `high` problem in the
 * rendered files.
 */
export function renderPhpFpmImage(options: PhpFpmOptions): PhpFpmImage {
  const { framework, build } = options;
  const root = webRootPath(options.webRoot);
  const site = framework === "wordpress" ? options.wordpress : undefined;
  const wordpress = framework === "wordpress" ? wordpressLayout(site, options.webRoot) : undefined;
  const timeout = build.phpRequestTimeoutSeconds ?? PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS;
  const siteUrlPath = site === undefined ? undefined : phpWordPressSiteUrlPath(site);
  const files: Record<string, string> = {
    [PHP_FPM_FILES.fpm]: fpmConf(timeout),
    [PHP_FPM_FILES.pool]: poolConf(timeout, build.phpMaxRequests),
    [PHP_FPM_FILES.ini]: phpIni(timeout),
    [PHP_FPM_FILES.nginx]: nginxConf(
      framework,
      root,
      timeout,
      options.trustedProxies,
      wordpress?.uploadsPath,
    ),
    [PHP_FPM_FILES.entrypoint]: phpEntrypointSh({
      runtime: "php-fpm",
      framework,
      ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
      ...(siteUrlPath === undefined ? {} : { wordpressSiteUrlPath: siteUrlPath }),
      webCommand: [PHP_FPM_FILES.supervisor],
    }),
    [PHP_FPM_FILES.supervisor]: phpFpmSupervisorSh(options.stopGraceSeconds),
  };
  if (site !== undefined && site.wpConfig === undefined) files[WP_CONFIG] = WORDPRESS_CONFIG;
  const app = options.appStages(PHP_FPM_BASE_STAGE);
  if (
    !/^[a-z0-9][a-z0-9_.-]*$/.test(app.stage) ||
    [PHP_FPM_BASE_STAGE, FILES_STAGE].includes(app.stage)
  ) {
    throw new Error(
      `The app's build stage "${app.stage}" must be a lowercase stage name other than ${PHP_FPM_BASE_STAGE} and ${FILES_STAGE}.`,
    );
  }
  const imageEnv = { ...phpEntrypointEnv("php-fpm", framework), ...wordpress?.env };
  const minor = build.phpVersion;
  const extensions =
    wordpress === undefined ? options.extensions : [...options.extensions, ...WORDPRESS_EXTENSIONS];
  const dockerfile = [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `# Generated by OpsCrew for a ${FRAMEWORK_NAMES[framework]} app: PHP ${minor} served by PHP-FPM behind nginx`,
    '# (phpRuntime "php-fpm"), both as uid 10001 under tini, sharing the socket /tmp/php-fpm.sock.',
    "",
    "# PHP-FPM on Alpine with the app's PHP extensions, each pinned; the app's build starts from it.",
    `FROM ${PHP_RUNTIME_IMAGES[minor].fpmAlpine.ref} AS ${PHP_FPM_BASE_STAGE}`,
    ...phpExtensionLines(minor, extensions),
    "",
    ...app.lines,
    "",
    "# OpsCrew's configuration and scripts, copied into the final stage.",
    `FROM scratch AS ${FILES_STAGE}`,
    ...Object.entries(files).flatMap(([path, content]) => heredoc(path, content)),
    "",
    `FROM ${PHP_FPM_BASE_STAGE}`,
    "# nginx from the Alpine release of the pinned image. The php image's own pool configs go:",
    "# docker.conf listens on port 9000, which would take requests from any container on the network.",
    "RUN apk add --no-cache nginx \\",
    "    && rm -f /usr/local/etc/php-fpm.d/*.conf \\",
    '    && cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"',
    "# tini, PID 1, pinned by SHA-256.",
    `ADD --checksum=sha256:${TOOLS.tini.sha256[options.arch]} --chmod=755 ${toolDownloadUrl("tini", options.arch)} /usr/local/bin/tini`,
    `COPY --from=${FILES_STAGE} / /`,
    `COPY --from=${app.stage} /app /app`,
    "WORKDIR /app",
    ...phpAppFolderLines(framework),
    ...(wordpress === undefined
      ? []
      : [
          "# WordPress's uploads, the one folder it writes to, its user's: a volume there starts as theirs.",
          `RUN mkdir -p /app/${wordpress.uploads} && chown -R ${USER} /app/${wordpress.uploads}`,
        ]),
    phpMemoryLimitDockerfileEnv(build),
    ...Object.entries(imageEnv).map(([name, value]) => `ENV ${name}=${value}`),
    `USER ${USER}`,
    `EXPOSE ${PORT}`,
    "STOPSIGNAL SIGTERM",
    `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_FPM_FILES.entrypoint}"]`,
    "",
  ].join("\n");
  const env = { ...phpSizerEnv("php-fpm", build, options.planLimits), ...imageEnv };
  const findings = checkPhpRuntimeConfig({
    runtime: "php-fpm",
    framework,
    ...(build.phpConfigCache === undefined ? {} : { configCache: build.phpConfigCache }),
    files: [
      { path: "Dockerfile", content: dockerfile },
      ...Object.entries(files).map(([path, content]) => ({ path: path.slice(1), content })),
      // The site's own files, by their path in the repository.
      ...Object.entries(site?.files ?? {}).map(([path, content]) => ({ path, content })),
    ],
    env: { ...env, ...options.env },
  });
  const high = findings.filter((finding) => finding.severity === "high");
  if (high.length > 0) {
    throw new Error(
      [
        "OpsCrew refused the PHP-FPM image it rendered for this app: OpsCrew's PHP runtime check found",
        ...high.map(
          (f) =>
            `- ${f.title}${f.file === undefined ? "" : ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})`}: ${f.description} ${f.remediation}`,
        ),
      ].join("\n"),
    );
  }
  return {
    dockerfile,
    files,
    env,
    warnings: findings,
    ...(site === undefined ? {} : { wordpress: phpWordPressImage(site) }),
  };
}

/**
 * A WordPress site's uploads folder and WP-Cron's job ({@link PhpWordPressImage}) from its layout
 * and, for `composer`, its folders (checked as the renderer checks them): what design plans as
 * `storage.files.dir` and a cron job, before any image is rendered.
 */
export function phpWordPressImage(
  site: Pick<PhpWordPressSite, "layout" | "core" | "uploads">,
): PhpWordPressImage {
  const { core, uploads } = WORDPRESS_LAYOUTS[site.layout].folders ?? composerFolders(site);
  return {
    uploads,
    cron: {
      name: "wp-cron",
      schedule: "*/5 * * * *",
      command: `php ${core === "." ? "" : `${core}/`}wp-cron.php`,
    },
  };
}

/**
 * WordPress's own folder under the site's address, for the layouts whose settings read
 * `WP_SITEURL` from the environment: Bedrock's `/wp`, and for `composer` its WordPress folder
 * without `public/` (`/wordpress`). Undefined for a classic site, whose WordPress is at the
 * site's address (OpsCrew's wp-config.php sets `WP_SITEURL` to `WP_HOME`).
 */
export function phpWordPressSiteUrlPath(
  site: Pick<PhpWordPressSite, "layout" | "core" | "uploads">,
): string | undefined {
  if (site.layout === "classic") return undefined;
  if (site.layout === "bedrock") return "/wp";
  return `/${composerFolders(site).core.slice("public/".length)}`;
}

/**
 * The layout of a WordPress app's `site` ({@link WORDPRESS_LAYOUTS}), with its folders and the
 * path its uploads are served at. Throws when there is none, when the web root isn't the layout's,
 * for a Bedrock or Composer site without its `wp-config.php`, for a Composer site without its
 * folders in `public/`, and for a file of the site whose text the shared check would miss.
 */
function wordpressLayout(site: PhpWordPressSite | undefined, webRoot: string) {
  if (site === undefined) {
    throw new Error(
      "A WordPress app needs its WordPress site's layout (classic, Bedrock or installed with Composer under public/), as OpsCrew's detection reports it, to render its PHP-FPM image.",
    );
  }
  const layout = WORDPRESS_LAYOUTS[site.layout];
  const name = {
    classic: "A classic WordPress site",
    bedrock: "A Bedrock site",
    composer: "WordPress installed with Composer",
  }[site.layout];
  if (webRootPath(webRoot) !== webRootPath(layout.webRoot)) {
    const from = layout.webRoot === "." ? "the app's folder (.)" : `${layout.webRoot}/`;
    throw new Error(`${name} is served from ${from}, not ${webRoot}.`);
  }
  if (site.layout === "bedrock" && site.wpConfig === undefined) {
    throw new Error(
      "A Bedrock site has a web/wp-config.php that loads its settings, and this one has none, so OpsCrew can't serve it.",
    );
  }
  if (site.layout === "composer" && site.wpConfig === undefined) {
    throw new Error(
      "WordPress installed with Composer is served from public/, whose public/wp-config.php loads its settings, and this site has none, so OpsCrew can't serve it.",
    );
  }
  for (const path of [site.wpConfig, site.htaccess]) {
    if (path !== undefined && site.files?.[path] === undefined) {
      throw new Error(
        `The text of ${path} is missing from the WordPress site's files: OpsCrew's check reads it.`,
      );
    }
  }
  if (site.layout === "bedrock" && site.wpConfig !== undefined) {
    // Bedrock's settings, beside its web/ folder: web/wp-config.php only loads them.
    const application = posix.join(
      posix.dirname(posix.dirname(site.wpConfig)),
      "config/application.php",
    );
    if (site.files?.[application] === undefined) {
      throw new Error(
        `A Bedrock site's settings are in ${application}, and its text is missing from the WordPress site's files: OpsCrew's check reads it.`,
      );
    }
  }
  const folders = layout.folders ?? composerFolders(site);
  return {
    ...layout,
    ...folders,
    uploadsPath: `/${layout.webRoot === "." ? folders.uploads : folders.uploads.slice(layout.webRoot.length + 1)}/`,
  };
}

/**
 * The WordPress folder and uploads folder of a site installed with Composer, which detection
 * reads from its composer.json. Throws when either is missing or isn't a plain folder in
 * `public/`: they go into the Dockerfile and nginx's configuration as they are.
 */
function composerFolders(site: Pick<PhpWordPressSite, "core" | "uploads">): {
  core: string;
  uploads: string;
} {
  const { core, uploads } = site;
  if (core === undefined || uploads === undefined) {
    throw new Error(
      "WordPress installed with Composer needs its WordPress folder and its uploads folder (composer.json's extra.wordpress-install-dir and installer-paths), as OpsCrew's detection reports them, to render its PHP-FPM image.",
    );
  }
  for (const [what, folder] of [
    ["WordPress folder", core],
    ["uploads folder", uploads],
  ] as const) {
    if (!PUBLIC_FOLDER.test(folder)) {
      throw new Error(
        `The site's ${what} "${folder}" must be a folder in public/, named with letters, digits, dots, dashes and underscores, for OpsCrew to serve it: set it so in composer.json's extra.wordpress-install-dir or installer-paths.`,
      );
    }
  }
  return { core, uploads };
}

/**
 * The supervisor the entrypoint `exec`s (module comment). On SIGTERM, SIGQUIT or SIGINT it sends
 * nginx SIGQUIT (it stops taking connections and finishes the requests in flight) and waits for it
 * with `kill -0`, then does the same for PHP-FPM, whose workers finish theirs; both within
 * `stopGraceSeconds` less 2 of the signal, after which what still runs gets SIGKILL. While it waits
 * it sends SIGQUIT again each second: a server started in the background ignores SIGQUIT until it
 * installs its handler, so one stopped just after it started would miss the first. It exits 0 when
 * both stopped in time, 1 when one was killed or stopped by itself (taking the other down) or PHP-FPM
 * failed to open its socket. It leaves what it started and never recorded to tini, which reaps it.
 *
 * `tmp` is a test hook (the tests point it at a fake folder); it can't contain a single quote.
 */
export function phpFpmSupervisorSh(stopGraceSeconds: number, tmp = "/tmp"): string {
  if (!Number.isInteger(stopGraceSeconds) || stopGraceSeconds <= STOP_BUFFER_SECONDS) {
    throw new Error(
      `The container's stop grace period must be a whole number of seconds above ${STOP_BUFFER_SECONDS}, not ${stopGraceSeconds}.`,
    );
  }
  if (tmp.includes("'")) throw new Error(`The tmp root can't contain a single quote: ${tmp}`);
  const deadline = stopGraceSeconds - STOP_BUFFER_SECONDS;
  const socket = `${tmp}/php-fpm.sock`;
  return `#!/bin/sh
# OpsCrew's PHP-FPM supervisor (feature 083), which the entrypoint execs under tini: PHP-FPM, then
# nginx once PHP-FPM's socket is there; when either stops, the container stops. On SIGTERM it drains
# nginx (SIGQUIT: no new connections, the requests in flight finish), then PHP-FPM (SIGQUIT: its
# workers finish), within ${deadline} seconds of the signal (the stop grace period, less ${STOP_BUFFER_SECONDS}).
set -u
_opscrew_fpm=
_opscrew_nginx=

# Waits for process $1 to end while seconds are left; returns 1 when it still runs. It sends
# SIGQUIT again each second: a server stopped just after it started may not take signals yet.
opscrew_fpm_wait() {
  while kill -0 "$1" 2>/dev/null; do
    [ "$_opscrew_left" -gt 0 ] || return 1
    sleep 1
    _opscrew_left=$((_opscrew_left - 1))
    kill -QUIT "$1" 2>/dev/null || :
  done
}

# Sends $1 (process $2, when started) SIGQUIT and waits for it; kills it when time runs out.
opscrew_fpm_stop_one() {
  [ -n "$2" ] || return 0
  kill -QUIT "$2" 2>/dev/null || :
  if ! opscrew_fpm_wait "$2"; then
    printf 'opscrew: %s did not stop within ${deadline} seconds of the stop signal, so it is killed.\\n' "$1" >&2
    kill -KILL "$2" 2>/dev/null || :
    _opscrew_status=1
  fi
}

# Stops nginx, then PHP-FPM, and exits with $1, or 1 when one had to be killed.
opscrew_fpm_stop() {
  trap '' TERM QUIT INT
  _opscrew_status=$1
  _opscrew_left=${deadline}
  opscrew_fpm_stop_one nginx "$_opscrew_nginx"
  opscrew_fpm_stop_one php-fpm "$_opscrew_fpm"
  exit "$_opscrew_status"
}

trap 'opscrew_fpm_stop 0' TERM QUIT INT
mkdir -p '${tmp}/nginx'
rm -f '${socket}'
php-fpm --nodaemonize &
_opscrew_fpm=$!
_opscrew_left=30
until [ -e '${socket}' ]; do
  if ! kill -0 "$_opscrew_fpm" 2>/dev/null; then
    _opscrew_fpm=
    printf 'opscrew: php-fpm stopped as it started, so the container stops; its errors are above.\\n' >&2
    opscrew_fpm_stop 1
  fi
  if [ "$_opscrew_left" -le 0 ]; then
    printf 'opscrew: php-fpm did not open ${socket} within 30 seconds, so the container stops.\\n' >&2
    opscrew_fpm_stop 1
  fi
  # In the background, so a stop signal is taken at once.
  sleep 1 &
  wait $!
  _opscrew_left=$((_opscrew_left - 1))
done
nginx -e /dev/stderr -g 'daemon off;' &
_opscrew_nginx=$!
while kill -0 "$_opscrew_fpm" 2>/dev/null && kill -0 "$_opscrew_nginx" 2>/dev/null; do
  sleep 1 &
  wait $!
done
if kill -0 "$_opscrew_fpm" 2>/dev/null; then _opscrew_gone=nginx; else _opscrew_gone=php-fpm; fi
printf 'opscrew: %s stopped by itself, so the container stops.\\n' "$_opscrew_gone" >&2
opscrew_fpm_stop 1
`;
}

/** PHP-FPM's global settings. */
function fpmConf(timeout: number): string {
  return `; OpsCrew's PHP-FPM (feature 083): in the foreground, logging to the container's stderr. On
; SIGQUIT it gives the requests in flight up to phpRequestTimeoutSeconds to finish.
[global]
error_log = /proc/self/fd/2
log_limit = 8192
daemonize = no
process_control_timeout = ${timeout}s
include = etc/php-fpm.d/*.conf
`;
}

/** PHP-FPM's one pool. */
function poolConf(timeout: number, maxRequests: number | undefined): string {
  return `; OpsCrew's PHP-FPM pool (feature 083). No user or group: it runs as the container's user,
; 10001, as nginx does, and only that user reaches the socket. The entrypoint sizes the workers.
[www]
listen = /tmp/php-fpm.sock
listen.mode = 0600
pm = static
pm.max_children = \${OPSCREW_FPM_MAX_CHILDREN}
${maxRequests === undefined ? "" : `pm.max_requests = ${maxRequests}\n`}request_terminate_timeout = ${timeout}s
; For checks from inside the container only (nginx answers it on loopback); no status page.
ping.path = ${PING_PATH}
ping.response = pong
; The app reads its settings from the container's environment.
clear_env = no
catch_workers_output = yes
decorate_workers_output = no
`;
}

/** PHP's settings for PHP-FPM, after the sizer's `memory_limit`. */
function phpIni(timeout: number): string {
  return `; OpsCrew's PHP settings for PHP-FPM (feature 083).
; The image never changes, so OPcache never checks the files again.
opcache.enable = 1
opcache.memory_consumption = 128
opcache.validate_timestamps = 0
; A request may run for phpRequestTimeoutSeconds, not PHP's default 30 seconds.
max_execution_time = ${timeout}
; The largest request body and upload, as nginx's client_max_body_size.
post_max_size = ${PHP_POST_MAX_MB}M
upload_max_filesize = ${PHP_POST_MAX_MB}M
expose_php = Off
${phpSizingIni("php-fpm")}`;
}

/** `vendor/` when the web root is the app's folder: Composer's packages, none of them served. */
const VENDOR_DENY_ALL = `    # Composer's packages: the web root is the app's folder, which holds vendor/.
    location ^~ /vendor/ {
      deny all;
    }
`;

/**
 * `vendor/` in a web root of its own (`public/vendor/`): the assets packages publish there
 * (Laravel Horizon's, Telescope's) are served, never a PHP file.
 */
const VENDOR_DENY_PHP = `    # Never PHP under /vendor/: Composer's packages, should the web root hold them. Packages
    # publish their assets there (Laravel Horizon's, Telescope's), which are served.
    location ~ ^/vendor/.*\\.php$ {
      deny all;
    }
`;

/**
 * Laravel's public storage link (`public/storage`, to `storage/app/public`) holds what visitors
 * upload: nginx never hands PHP a file there.
 */
const LARAVEL_STORAGE_PHP = `
    # Uploads under Laravel's public storage link, never run as PHP.
    location ~ ^/storage/.*\\.php$ {
      deny all;
    }
`;

/**
 * WordPress's files nginx never serves, wherever they are (its settings and their backups,
 * database dumps, compressed or not, logs and `readme.html`, which names WordPress's version), its
 * install pages, and no PHP run under its uploads folder, served at `uploadsPath`.
 */
function wordpressLocations(uploadsPath: string): string {
  return `
    # WordPress's settings and their backups (wp-config.php.bak), database dumps, logs and
    # readme.html (which names WordPress's version), never served.
    location ~* (?:/wp-config\\.php[^/]*|/readme\\.html|\\.sql(?:\\.(?:gz|bz2|xz|zip))?|\\.log)$ {
      deny all;
    }

    # WordPress's install pages: on a site whose database has no WordPress yet, anyone reaching
    # them could install it and take its admin account. OpsCrew installs it another way.
    location ~* /wp-admin/(?:install|setup-config)\\.php$ {
      deny all;
    }

    # Uploads, never run as PHP.
    location ~ ^${uploadsPath.replaceAll(".", "\\.")}.*\\.php$ {
      deny all;
    }
`;
}

/**
 * OpsCrew's wp-config.php for a classic site with none of its own: what differs between
 * deployments comes from the container's environment, so none of it is in the image.
 */
const WORDPRESS_CONFIG = `<?php
/**
 * OpsCrew's wp-config.php (feature 083), for a WordPress site with none of its own. What differs
 * between deployments comes from the container's environment, which OpsCrew fills from its secret
 * store, so none of it is in the image: the database login (DB_NAME, DB_USER, DB_PASSWORD,
 * DB_HOST), the 8 keys and salts, and the site's address (WP_HOME).
 */
foreach (
  [
    'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST',
    'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
    'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT',
  ] as $opscrew_name
) {
  define($opscrew_name, (string) getenv($opscrew_name));
}
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
$table_prefix = 'wp_';

// The site's address, WordPress's own files at its root. Without it, WordPress takes the address
// its database holds.
$opscrew_home = rtrim((string) getenv('WP_HOME'), '/');
if ($opscrew_home !== '') {
  define('WP_HOME', $opscrew_home);
  define('WP_SITEURL', $opscrew_home);
  // The admin only over HTTPS, but on a site served over plain HTTP (at an address, with no
  // domain yet), which has no HTTPS to send it to. Without WP_HOME, WordPress decides from the
  // address its database holds.
  define('FORCE_SSL_ADMIN', !str_starts_with($opscrew_home, 'http://'));
}
// The image is read-only: no plugin, theme or WordPress installs and updates, and no file editor
// in the admin. Change them in the repository.
define('DISALLOW_FILE_MODS', true);
// WP-Cron runs from its cron job every 5 minutes, not on visitors' page loads.
define('DISABLE_WP_CRON', true);
unset($opscrew_name, $opscrew_home);

if (!defined('ABSPATH')) {
  define('ABSPATH', __DIR__ . '/');
}
require_once ABSPATH . 'wp-settings.php';
`;

/**
 * nginx's configuration: `root` is the web root's path in the image; for WordPress,
 * `wordpressUploads` is the path its uploads are served at.
 */
function nginxConf(
  framework: PhpFramework,
  root: string,
  timeout: number,
  proxies: PhpTrustedProxies,
  wordpressUploads: string | undefined,
): string {
  const trusted = [
    ...trustedProxyLines("Caddy", proxies.caddy),
    ...trustedProxyLines("kamal-proxy", proxies.kamalProxy),
  ];
  return `# OpsCrew's nginx in front of PHP-FPM (feature 083): unprivileged, as the container's user (10001),
# writing only under /tmp/nginx and logging to the container's stderr.
worker_processes 1;
pid /tmp/nginx/nginx.pid;
error_log /dev/stderr warn;

events {
  worker_connections 1024;
}

http {
  include /etc/nginx/mime.types;
  default_type application/octet-stream;
  server_tokens off;
  access_log off;
  sendfile on;
  # The largest request body, as PHP's post_max_size.
  client_max_body_size ${PHP_POST_MAX_MB}m;
  client_body_temp_path /tmp/nginx/client_body;
  proxy_temp_path /tmp/nginx/proxy;
  fastcgi_temp_path /tmp/nginx/fastcgi;
  uwsgi_temp_path /tmp/nginx/uwsgi;
  scgi_temp_path /tmp/nginx/scgi;

  # The visitor's address: Caddy and then kamal-proxy each add the address they took the request
  # from to X-Forwarded-For, and nginx skips both, from the right.
${trusted.join("\n")}
  real_ip_header X-Forwarded-For;
  real_ip_recursive on;

  # HTTPS for PHP when the visitor's request came over HTTPS.
  map $http_x_forwarded_proto $opscrew_https {
    default "";
    https on;
  }

  server {
    listen ${PORT} default_server;
    root ${root};
    index index.php index.html;

    # PHP-FPM's ping, for checks from inside the container only: the address the connection came
    # from, not the forwarded one.
    location = ${PING_PATH} {
      if ($realip_remote_addr != "127.0.0.1") {
        return 404;
      }
      include /etc/nginx/fastcgi_params;
      fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
      fastcgi_pass unix:/tmp/php-fpm.sock;
    }

    # Dotfiles (.env, .git, .htaccess), but for /.well-known/.
    location ~ /\\.(?!well-known/) {
      deny all;
    }

${root === "/app" ? VENDOR_DENY_ALL : VENDOR_DENY_PHP}
    # Composer's files, wherever they are.
    location ~ /(?:composer\\.(?:json|lock)|auth\\.json)$ {
      deny all;
    }
${framework === "laravel" ? LARAVEL_STORAGE_PHP : wordpressUploads === undefined ? "" : wordpressLocations(wordpressUploads)}
    location / {
      try_files $uri $uri/ /index.php?$query_string;
    }

    location ~ \\.php$ {
      # Only PHP files that exist, never an upload or a path PHP would take for a script.
      try_files $uri =404;
      include /etc/nginx/fastcgi_params;
      fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;
      fastcgi_param DOCUMENT_ROOT $realpath_root;
      fastcgi_param HTTPS $opscrew_https if_not_empty;
      fastcgi_param HTTP_PROXY "";
      fastcgi_read_timeout ${timeout + NGINX_READ_BUFFER_SECONDS}s;
      fastcgi_pass unix:/tmp/php-fpm.sock;
    }
  }
}
`;
}

/** The `set_real_ip_from` lines of one proxy's addresses; refuses none, every address or a non-address. */
function trustedProxyLines(proxy: string, addresses: readonly string[]): string[] {
  if (addresses.length === 0) {
    throw new Error(
      `The trusted proxies list no address for ${proxy}: nginx would take the address it forwards from for the visitor's.`,
    );
  }
  return addresses.map((address) => {
    const [ip = "", prefix, ...rest] = address.split("/");
    const family = isIP(ip);
    const bits = family === 4 ? 32 : 128;
    const valid =
      family !== 0 &&
      rest.length === 0 &&
      (prefix === undefined ||
        (/^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= bits));
    if (!valid) {
      throw new Error(
        `The trusted proxy address "${address}" of ${proxy} must be an IP address or a CIDR range narrower than every address.`,
      );
    }
    return `  set_real_ip_from ${address}; # ${proxy}`;
  });
}

/** The web root's path in the image, from its path relative to the app's folder. */
function webRootPath(webRoot: string): string {
  const parts = webRoot.split("/").filter((part, i, all) => part !== "" || i < all.length - 1);
  const valid =
    webRoot !== "" &&
    parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "..") &&
    !webRoot.startsWith("/");
  if (!valid) {
    throw new Error(
      `The web root "${webRoot}" must be a folder inside the app's, such as public or ".", in letters, digits and _.-.`,
    );
  }
  const inside = parts.filter((part) => part !== ".");
  return inside.length === 0 ? "/app" : `/app/${inside.join("/")}`;
}
