/**
 * Feature 083's shared build stage (T8304a): the Dockerfile stages every PHP runtime's image
 * builds the app in, and the lines its runtime stage takes the app with.
 *
 * The `build` stage starts from the renderer's own stage with PHP and the app's extensions, copies
 * the pinned Composer, and installs the app's packages with `--no-dev --no-scripts` from
 * `composer.json` and its lock. Private registries' credentials reach that one step only, as the
 * BuildKit secret `COMPOSER_AUTH` (the plan's variable of that name marked `buildSecret: true`,
 * which every pipeline that builds the image passes from its secret store), never as an `ARG`,
 * an `ENV` or an `auth.json` in the image (Constitution IV). Once the secret is gone it copies the
 * app, dumps the optimized autoloader, which runs the app's `post-autoload-dump` scripts
 * (Laravel's `package:discover`, Filament's and Livewire's asset publishing) under a safe build
 * environment with no database or cache store to reach, and for Laravel compiles the Blade views
 * into `/app/.laravel-views-prewarm`, which the entrypoint (`phpEntrypointSh`) copies into
 * `/tmp/laravel/views` (with `phpSkipPostAutoloadScripts` it only makes that folder, so the views
 * compile at runtime, and writes Laravel's lists of packages and providers, which the skipped
 * scripts would have: {@link LARAVEL_LISTS}). For Symfony it compiles
 * `.env.local.php` for prod, installs the bundles' public assets and, when the plan asks, warms the
 * cache into `/app/.symfony-cache-prewarm` ({@link symfonySteps}). An app with a `build`
 * script in its `package.json` then gets an `assets` stage: the `build` stage with the pinned
 * Node.js and npm of its libc added, so the front end's build (Vite) can run `php artisan`, as
 * Wayfinder's and Ziggy's plugins do, in the same safe environment.
 *
 * A renderer writes its `# syntax=` header (the pinned frontend reads the secret mount's `env=`)
 * and its PHP stage, then {@link PhpBuildStages.stages}; its runtime stage, after its own steps as
 * root, ends with {@link PhpBuildStages.app}.
 */
import { OpsCrewError } from "@opscrew/core";
import type { AppBuild, PhpFramework, ProjectFacts } from "@opscrew/plan-schema";
import {
  nodeDebianImage,
  nodeImage,
  nodeMajor,
  type ResolveImageDigest,
  tagOnlyNote,
} from "../docker/images";
import { withoutNpmTokens } from "../docker/npm-tokens";
import { appDirectory, copy, envLine, jsInstall } from "../docker/stacks";
import { IMAGES } from "../pins";
import { phpEntrypointEnv } from "./entrypoint";
import type { SizedPhpRuntime } from "./sizer";

/** What {@link phpBuildStages} builds. */
export interface PhpBuildStagesOptions {
  runtime: SizedPhpRuntime;
  /** The app's PHP framework, `php` for none. */
  framework: PhpFramework;
  /** The renderer's stage with PHP and the app's extensions, which the `build` stage starts from. */
  base: string;
  /** The C library of that stage: `musl` on Alpine, `glibc` on Debian. */
  libc: "musl" | "glibc";
  /**
   * Detection's facts: `appDir` (the folder copied to `/app`), and for the `assets` stage
   * `build.buildCommand` (a `build` script), `packageManager` and the Node.js version.
   */
  facts: ProjectFacts;
  /**
   * The plan's `app.build`: `phpAuthoritativeAutoload`, `phpSkipPostAutoloadScripts` and, for
   * Symfony, `phpSymfonyBuildWarmup`.
   */
  build?: Pick<
    AppBuild,
    "phpAuthoritativeAutoload" | "phpSkipPostAutoloadScripts" | "phpSymfonyBuildWarmup"
  >;
  /** Finds the digest of a Node.js image OpsCrew has no pin for, as for the other Dockerfiles. */
  resolveImageDigest?: ResolveImageDigest;
  /**
   * Detection's `detectPhpRuntime().assetMapper`, passed as it is (the same shape, copied since
   * iac-templates does not depend on detect), for a Symfony app that installs
   * `symfony/asset-mapper`: the build compiles its assets, after installing the packages of its
   * `importmap.php` (`importmap`) and building Tailwind whenever detection reports the Tailwind
   * bundle (`tailwind`; its `major` and `binary` are for the checks that refuse a build).
   */
  assetMapper?: { importmap: boolean; tailwind?: { major?: number; binary: boolean } };
  /**
   * Whether the runtime's start reads Octane's state file (`PhpEntrypointOptions.stateFile`, the
   * swoole runtime's): its path then goes into the image's environment with the entrypoint's.
   */
  stateFile?: boolean;
  /**
   * False for an app without a `composer.json` (classic WordPress with its files committed, or
   * plain PHP): the `build` stage copies the app as it is, with no Composer step. Default true;
   * Laravel and Symfony always have one.
   */
  composer?: boolean;
  /**
   * The settings files with a package registry's token written in them, from the repository's root:
   * the front end installs with them, and `/app` goes on without the token. Without a front end,
   * `.dockerignore` keeps them out.
   */
  npmTokenFiles?: readonly string[];
}

/** The lines {@link phpBuildStages} renders. */
export interface PhpBuildStages {
  /** The `build` stage, then the `assets` stage when the app has one. */
  stages: string[];
  /** The last of those stages, whose `/app` the runtime stage takes. */
  stage: "build" | "assets";
  /**
   * The runtime stage's last lines: the app from the last of those stages, at `/app` and owned by
   * root; Laravel's `storage/` folders made for uid 10001; the entrypoint's environment
   * ({@link phpEntrypointEnv}); and `USER 10001:10001`.
   */
  app: string[];
}

/** The app user's `uid:gid`. */
const APP_USER = "10001:10001";

/**
 * The folders under Laravel's `storage/` the app writes to: made in the image and owned by the
 * app's user, so a volume on `storage/` starts with them, theirs.
 */
const LARAVEL_STORAGE = [
  "storage/app/public",
  "storage/framework/cache/data",
  "storage/framework/sessions",
  "storage/framework/views",
  "storage/logs",
];

/**
 * Writes `bootstrap/cache/packages.php` and `services.php`, which Laravel writes the first time it
 * boots without them, and can't in the read-only `/app` of a running container. It loads the
 * configuration and registers the providers, as Laravel's console kernel does, so a provider whose
 * `register()` needs a secret or a database fails the build. It never boots them, nor runs one of
 * the app's Composer scripts, which `phpSkipPostAutoloadScripts` leaves out.
 */
const LARAVEL_LISTS = `RUN mkdir -p bootstrap/cache && php -d display_errors=stderr -r 'require "vendor/autoload.php"; $app = require "bootstrap/app.php"; $app->bootstrapWith([${[
  "LoadEnvironmentVariables",
  "LoadConfiguration",
  "RegisterFacades",
  "SetRequestForConsole",
  "RegisterProviders",
]
  .map((name) => `Illuminate\\Foundation\\Bootstrap\\${name}::class`)
  .join(", ")}]);'`;

/**
 * The environment the app's Composer scripts and `view:cache` run in: no database, cache store or
 * session to reach (Laravel 11's `CACHE_STORE` and Laravel 10's `CACHE_DRIVER`). For Symfony, a
 * placeholder `DEFAULT_URI`, which the skeleton's router reads (`%env(DEFAULT_URI)%`) when a
 * console command boots it: a non-secret stand-in for the build only, since the compiled container
 * reads the variable when the app runs, where design fills it with the app's address. It stays in
 * the `build` stage, out of the image.
 */
function safeBuildEnv(framework: PhpFramework): Record<string, string> {
  return {
    APP_ENV: framework === "symfony" ? "prod" : "production",
    DB_CONNECTION: "null",
    CACHE_STORE: "array",
    CACHE_DRIVER: "array",
    SESSION_DRIVER: "array",
    ...(framework === "symfony" ? { DEFAULT_URI: "http://localhost" } : {}),
  };
}

/**
 * The {@link PhpBuildStages} for `options`. Throws `INVALID_INPUT` for a front end built with Bun,
 * and for a Laravel or Symfony app without Composer.
 */
export function phpBuildStages(options: PhpBuildStagesOptions): PhpBuildStages {
  const { runtime, framework, facts } = options;
  const dir = appDirectory(facts);
  if (options.composer === false && (framework === "laravel" || framework === "symfony")) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A ${framework === "laravel" ? "Laravel" : "Symfony"} app installs its packages with Composer, and OpsCrew found no composer.json for it.`,
      {
        hint: "Commit the app's composer.json and composer.lock, then run `opscrew analyze` again.",
      },
    );
  }
  const runtimeEnv = phpEntrypointEnv(runtime, framework, {
    stateFile: options.stateFile === true,
  });
  const stages =
    options.composer === false
      ? [
          `FROM ${options.base} AS build`,
          "WORKDIR /app",
          copy("COPY", [dir === "." ? "." : `${dir}/`], "./"),
        ]
      : composerSteps(options, dir, runtimeEnv);
  const frontEnd = facts.build.buildCommand !== undefined;
  const compile =
    framework === "symfony" &&
    options.assetMapper !== undefined &&
    options.build?.phpSkipPostAutoloadScripts !== true
      ? ["# AssetMapper's assets, versioned into public/assets/.", ASSET_MAP_COMPILE]
      : [];
  if (framework === "symfony") {
    stages.push(...symfonySteps(options.build, options.assetMapper, frontEnd ? [] : compile));
  }
  if (framework === "laravel" && options.build?.phpSkipPostAutoloadScripts === true) {
    stages.push(
      "# Laravel's lists of packages and providers, which it can't write once /app is read-only.",
      LARAVEL_LISTS,
      "# The views compile when first served: compiling them here would boot the app's providers.",
      "RUN mkdir -p /app/.laravel-views-prewarm",
    );
  } else if (framework === "laravel") {
    stages.push(
      "# The Blade views compiled for VIEW_COMPILED_PATH, which the entrypoint copies there.",
      "RUN mkdir -p /tmp/laravel/views && php artisan view:cache --no-interaction && mv /tmp/laravel/views /app/.laravel-views-prewarm",
    );
  }
  const assets = frontEnd ? assetsStage(options) : undefined;
  // With a front end, AssetMapper compiles what its build made too.
  if (assets !== undefined) {
    const files = (options.npmTokenFiles ?? [])
      .filter((file) => dir === "." || file.startsWith(`${dir}/`))
      .map((file) => (dir === "." ? file : file.slice(dir.length + 1)));
    stages.push(...assets, ...compile, ...withoutNpmTokens(files, "/app"));
  }
  const stage = assets === undefined ? "build" : "assets";
  const app = [`COPY --from=${stage} /app /app`, "WORKDIR /app"];
  app.push(...phpAppFolderLines(framework));
  if (Object.keys(runtimeEnv).length > 0) app.push(envLine(runtimeEnv));
  app.push(`USER ${APP_USER}`);
  return { stages, stage, app };
}

/**
 * The runtime stage's lines, after `WORKDIR /app`, that make the folders the framework writes to
 * its user's: Laravel's under `storage/`, so a volume there starts with them; none for the others.
 */
export function phpAppFolderLines(framework: PhpFramework): string[] {
  if (framework !== "laravel") return [];
  return [
    "# The folders the app writes to under storage/, its user's: a volume there starts with them.",
    `RUN mkdir -p ${LARAVEL_STORAGE.join(" ")} && chown -R ${APP_USER} storage`,
  ];
}

/**
 * The `build` stage of an app with a `composer.json`: the pinned Composer, the packages installed
 * from `composer.json` and its lock with Composer's credentials as a BuildKit secret, then the app
 * and the autoloader's dump in the safe build environment.
 */
function composerSteps(
  options: PhpBuildStagesOptions,
  dir: string,
  runtimeEnv: Record<string, string>,
): string[] {
  const { framework } = options;
  const from = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const dump = [
    "composer dump-autoload --optimize --no-dev",
    ...(options.build?.phpAuthoritativeAutoload === true ? ["--classmap-authoritative"] : []),
    ...(options.build?.phpSkipPostAutoloadScripts === true ? ["--no-scripts"] : []),
    "--no-interaction",
  ].join(" ");
  return [
    `FROM ${options.base} AS build`,
    `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/local/bin/composer`,
    ...(options.libc === "glibc"
      ? [
          "# Composer unpacks the packages' zip files with unzip, which Debian's PHP images lack",
          "# (Alpine's busybox has one); in this stage only.",
          "RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*",
        ]
      : []),
    "# The app's Composer scripts run with no database, cache store or session to reach. This",
    "# environment stays in this stage, out of the image.",
    envLine({ COMPOSER_ALLOW_SUPERUSER: "1", ...safeBuildEnv(framework), ...runtimeEnv }),
    "WORKDIR /app",
    copy("COPY", [from("composer.json"), from("composer.lock*")], "./"),
    "# Private Composer registries' credentials reach this step only, as the BuildKit secret",
    "# COMPOSER_AUTH: never an ARG, an ENV or an auth.json in the image.",
    "RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install --no-dev --no-scripts --no-autoloader --no-interaction --no-progress",
    copy("COPY", [dir === "." ? "." : `${dir}/`], "./"),
    "# Dumping the autoloader runs the app's post-autoload-dump scripts (package:discover).",
    `RUN rm -f auth.json && ${dump}`,
  ];
}

/**
 * Symfony's build steps, after the autoloader's dump, in the safe build environment:
 * `.env.local.php` for prod from `composer dump-env prod --empty` (OpsCrew's `.dockerignore` keeps
 * every `.env` file out of the build, so it holds only `APP_ENV=prod`, nothing secret, and the
 * app reads the rest from the container's environment); the bundles' public assets copied into
 * `public/bundles/` (Symfony hooks `assets:install` on `post-install-cmd`, which `--no-scripts`
 * skips; with no target, so the kernel's public folder, composer.json's `extra.public-dir`, is
 * honoured) and, for an app with AssetMapper, its importmap's packages installed, its Tailwind CSS
 * built and `compile`, its assets compiled into `public/assets/` (empty when the `assets` stage
 * compiles them, after the front end's build), all unless
 * `phpSkipPostAutoloadScripts`; and with `phpSymfonyBuildWarmup` the cache warmed
 * into `/tmp/symfony/cache` and kept at `/app/.symfony-cache-prewarm`, which the entrypoint copies
 * back before its own `cache:warmup`.
 */
function symfonySteps(
  build: PhpBuildStagesOptions["build"],
  assetMapper: PhpBuildStagesOptions["assetMapper"],
  compile: readonly string[],
): string[] {
  const steps = [
    "# Symfony's .env.local.php for prod: only APP_ENV=prod, since no .env file is in the build;",
    "# the app reads the rest, APP_SECRET among it, from the container's environment.",
    "RUN composer dump-env prod --empty",
  ];
  if (build?.phpSkipPostAutoloadScripts !== true) {
    steps.push(
      "# The bundles' public assets, which composer install's skipped scripts would have copied.",
      "RUN php bin/console assets:install --no-interaction",
    );
    if (assetMapper?.importmap === true) {
      steps.push(
        "# The importmap's packages into assets/vendor/, which composer install's skipped scripts",
        "# would have downloaded.",
        "RUN php bin/console importmap:install --no-interaction",
      );
    }
    if (assetMapper?.tailwind !== undefined) {
      steps.push(
        "# Tailwind's CSS (var/tailwind/*.css), which AssetMapper then compiles; the Tailwind CLI it",
        "# downloaded into var/tailwind/<version>/ stays out of the image.",
        "RUN php bin/console tailwind:build --minify --no-interaction && rm -rf var/tailwind/*/",
      );
    }
    steps.push(...compile);
  }
  if (build?.phpSymfonyBuildWarmup === true) {
    steps.push(
      "# The cache warmed for APP_CACHE_DIR, which the entrypoint copies there before its warm-up.",
      "RUN php bin/console cache:warmup --env=prod --no-interaction && mv /tmp/symfony/cache /app/.symfony-cache-prewarm",
    );
  }
  return steps;
}

/** AssetMapper's compile step, into `public/assets/`. */
const ASSET_MAP_COMPILE = "RUN php bin/console asset-map:compile --no-interaction";

/**
 * The `assets` stage: the `build` stage with the pinned Node.js and npm of its libc (pnpm and Yarn
 * installed with npm, as the other Dockerfiles do), which builds the front end, then removes its
 * `node_modules`. Only `/app` goes on to the image.
 */
function assetsStage(options: PhpBuildStagesOptions): string[] {
  const { facts } = options;
  const pm = facts.packageManager;
  if (pm !== "npm" && pm !== "pnpm" && pm !== "yarn") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew's PHP images build the front end with npm, pnpm or Yarn, and this app uses ${pm}.`,
      {
        hint: "Build the front end with npm, pnpm or Yarn (set packageManager in package.json), or build the image with your own Dockerfile.",
      },
    );
  }
  const major = nodeMajor(facts, undefined);
  const musl = options.libc === "musl";
  const node = musl
    ? nodeImage(major, options.resolveImageDigest)
    : nodeDebianImage(major, options.resolveImageDigest);
  return [
    ...tagOnlyNote(node, "COPY --from= lines"),
    "FROM build AS assets",
    `COPY --from=${node.ref} /usr/local/bin/node /usr/local/bin/node`,
    `COPY --from=${node.ref} /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm`,
    `RUN ${musl ? "apk add --no-cache libstdc++ && " : ""}ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx`,
    `RUN ${jsInstall(facts)} && ${pm} run build && rm -rf node_modules`,
  ];
}
