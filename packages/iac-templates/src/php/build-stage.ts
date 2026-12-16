/**
 * Feature 083's shared build stage (T8304a): the Dockerfile stages every PHP runtime's image
 * builds the app in, and the lines its runtime stage takes the app with.
 *
 * The `build` stage starts from the renderer's own stage with PHP and the app's extensions, copies
 * the pinned Composer, and installs the app's packages with `--no-dev --no-scripts` from
 * `composer.json` and its lock. Private registries' credentials reach that one step only, as the
 * BuildKit secret `COMPOSER_AUTH` (the plan's secret build value of that name), never as an `ARG`,
 * an `ENV` or an `auth.json` in the image (Constitution IV). Once the secret is gone it copies the
 * app, dumps the optimized autoloader, which runs the app's `post-autoload-dump` scripts
 * (Laravel's `package:discover`, Filament's and Livewire's asset publishing) under a safe build
 * environment with no database or cache store to reach, and for Laravel compiles the Blade views
 * into `/app/.laravel-views-prewarm`, which the entrypoint (`phpEntrypointSh`) copies into
 * `/tmp/laravel/views`. An app with a `build` script in its `package.json` then gets an `assets`
 * stage on the pinned Node.js image, which builds its front end (Vite) in a copy of that app.
 *
 * A renderer writes its `# syntax=` header (the pinned frontend reads the secret mount's `env=`)
 * and its PHP stage, then {@link PhpBuildStages.stages}; its runtime stage, after its own steps as
 * root, ends with {@link PhpBuildStages.app}.
 */
import { OpsCrewError } from "@opscrew/core";
import type { AppBuild, PhpFramework, ProjectFacts } from "@opscrew/plan-schema";
import { nodeImage, nodeMajor, type ResolveImageDigest, tagOnlyNote } from "../docker/images";
import { appDirectory, packageManagerSpec } from "../docker/stacks";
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
  /**
   * Detection's facts: `appDir` (the folder copied to `/app`), and for the `assets` stage
   * `build.buildCommand` (a `build` script), `packageManager` and the Node.js version.
   */
  facts: ProjectFacts;
  /** The plan's `app.build`: `phpAuthoritativeAutoload` and `phpSkipPostAutoloadScripts`. */
  build?: Pick<AppBuild, "phpAuthoritativeAutoload" | "phpSkipPostAutoloadScripts">;
  /** Finds the digest of a Node.js image OpsCrew has no pin for, as for the other Dockerfiles. */
  resolveImageDigest?: ResolveImageDigest;
}

/** The lines {@link phpBuildStages} renders. */
export interface PhpBuildStages {
  /** The `build` stage, then the `assets` stage when the app has one. */
  stages: string[];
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
 * The environment the app's Composer scripts and `view:cache` run in: no database, cache store or
 * session to reach (Laravel 11's `CACHE_STORE` and Laravel 10's `CACHE_DRIVER`). It stays in the
 * `build` stage, out of the image.
 */
function safeBuildEnv(framework: PhpFramework): Record<string, string> {
  return {
    APP_ENV: framework === "symfony" ? "prod" : "production",
    DB_CONNECTION: "null",
    CACHE_STORE: "array",
    CACHE_DRIVER: "array",
    SESSION_DRIVER: "array",
  };
}

/** The {@link PhpBuildStages} for `options`. Throws `INVALID_INPUT` for a front end built with Bun. */
export function phpBuildStages(options: PhpBuildStagesOptions): PhpBuildStages {
  const { runtime, framework, facts } = options;
  const dir = appDirectory(facts);
  const from = (path: string) => (dir === "." ? path : `${dir}/${path}`);
  const runtimeEnv = phpEntrypointEnv(runtime, framework);
  const dump = [
    "composer dump-autoload --optimize --no-dev",
    ...(options.build?.phpAuthoritativeAutoload === true ? ["--classmap-authoritative"] : []),
    ...(options.build?.phpSkipPostAutoloadScripts === true ? ["--no-scripts"] : []),
    "--no-interaction",
  ].join(" ");
  const stages = [
    `FROM ${options.base} AS build`,
    `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/local/bin/composer`,
    "# The app's Composer scripts run with no database, cache store or session to reach. This",
    "# environment stays in this stage, out of the image.",
    envLine({ COMPOSER_ALLOW_SUPERUSER: "1", ...safeBuildEnv(framework), ...runtimeEnv }),
    "WORKDIR /app",
    copy([from("composer.json"), from("composer.lock*")], "./"),
    "# Private Composer registries' credentials reach this step only, as the BuildKit secret",
    "# COMPOSER_AUTH: never an ARG, an ENV or an auth.json in the image.",
    "RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install --no-dev --no-scripts --no-autoloader --no-interaction --no-progress",
    copy([dir === "." ? "." : `${dir}/`], "./"),
    "# Dumping the autoloader runs the app's post-autoload-dump scripts (package:discover).",
    `RUN rm -f auth.json && ${dump}`,
  ];
  if (framework === "laravel") {
    stages.push(
      "# The Blade views compiled for VIEW_COMPILED_PATH, which the entrypoint copies there.",
      "RUN mkdir -p /tmp/laravel/views && php artisan view:cache --no-interaction && mv /tmp/laravel/views /app/.laravel-views-prewarm",
    );
  }
  const assets = facts.build.buildCommand === undefined ? undefined : assetsStage(options);
  if (assets !== undefined) stages.push(...assets);
  const app = [
    `COPY --from=${assets === undefined ? "build" : "assets"} /app /app`,
    "WORKDIR /app",
  ];
  if (framework === "laravel") {
    app.push(
      "# The folders the app writes to under storage/, its user's: a volume there starts with them.",
      `RUN mkdir -p ${LARAVEL_STORAGE.join(" ")} && chown -R ${APP_USER} storage`,
    );
  }
  if (Object.keys(runtimeEnv).length > 0) app.push(envLine(runtimeEnv));
  app.push(`USER ${APP_USER}`);
  return { stages, app };
}

/**
 * The `assets` stage: the front end built on the pinned Node.js image in a copy of the `build`
 * stage's app (Vite's Laravel plugin and Ziggy read `vendor/`), without its `node_modules`.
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
  const node = nodeImage(nodeMajor(facts, undefined), options.resolveImageDigest);
  return [
    ...tagOnlyNote(node),
    `FROM ${node.ref} AS assets`,
    "WORKDIR /app",
    "COPY --from=build /app /app",
    `RUN ${jsInstall(pm)} && ${pm} run build && rm -rf node_modules`,
  ];
}

/** Installs the front end's packages with `pm`, from its lockfile when there is one. */
function jsInstall(pm: "npm" | "pnpm" | "yarn"): string {
  switch (pm) {
    case "pnpm":
      return `${packageManagerSpec("pnpm")} && npm install -g --no-audit --no-fund "$spec" && if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi`;
    case "yarn":
      return `rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg && ${packageManagerSpec("yarn")} && npm install -g --no-audit --no-fund "$spec" && if [ -f yarn.lock ]; then yarn install --frozen-lockfile; else yarn install; fi`;
    case "npm":
      return "if [ -f package-lock.json ]; then npm ci; else npm install; fi";
  }
}

/** One `ENV` line setting `env` (values hold no space or quote). */
function envLine(env: Record<string, string>): string {
  return `ENV ${Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ")}`;
}

/** A path a `COPY` takes as it is. */
const PLAIN_SOURCE = /^[A-Za-z0-9._/@+*-]+$/;

/** A `COPY` instruction, in the JSON form when a path needs quoting. */
function copy(sources: string[], destination: string): string {
  const paths = [...sources, destination];
  return paths.every((path) => PLAIN_SOURCE.test(path))
    ? `COPY ${paths.join(" ")}`
    : `COPY [${paths.map((path) => JSON.stringify(path)).join(", ")}]`;
}
