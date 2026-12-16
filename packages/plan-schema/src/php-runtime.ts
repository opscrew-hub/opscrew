/**
 * Feature 083's PHP runtimes: which runtime serves a PHP app built from a Dockerfile OpsCrew
 * writes, its tuning, and the release gate {@link ENABLED_PHP_RUNTIMES} on which runtimes this
 * release takes. The fields go into `app.build` (and `opscrew/declared.yaml`), so the plan's hash
 * covers them.
 */
import { z } from "zod";
import type { ImageBuilder, RuntimeLanguage } from "./enums";

/**
 * Every PHP runtime OpsCrew knows: standard FrankenPHP (`frankenphp`, the same as leaving
 * `phpRuntime` out), Laravel Octane on FrankenPHP's worker mode (`frankenphp-octane`), PHP-FPM
 * behind nginx (`php-fpm`), Laravel Octane on Swoole or OpenSwoole (`swoole`) and RoadRunner
 * (`roadrunner`).
 */
export const PHP_RUNTIMES = [
  "frankenphp",
  "frankenphp-octane",
  "php-fpm",
  "swoole",
  "roadrunner",
] as const;
export type PhpRuntime = (typeof PHP_RUNTIMES)[number];

/**
 * The release gate: the {@link PHP_RUNTIMES} this release takes in `app.build.phpRuntime`. A
 * runtime joins it once its smoke tests pass on native amd64 and arm64 runners; `swoole` and
 * `roadrunner` stay off until then.
 */
export const ENABLED_PHP_RUNTIMES = [
  "frankenphp",
  "frankenphp-octane",
  "php-fpm",
] as const satisfies readonly PhpRuntime[];

const quoted = (values: readonly string[]) => values.map((v) => `"${v}"`).join(", ");

/** `app.build.phpRuntime`: one of {@link ENABLED_PHP_RUNTIMES}. */
export const PhpRuntimeSchema = z.enum(ENABLED_PHP_RUNTIMES, {
  error: (issue) =>
    (PHP_RUNTIMES as readonly unknown[]).includes(issue.input)
      ? `"${String(issue.input)}" is not available in this release yet: its smoke tests have not passed on amd64 and arm64; choose one of ${quoted(ENABLED_PHP_RUNTIMES)}`
      : `must be one of ${quoted(ENABLED_PHP_RUNTIMES)}`,
});

/**
 * The PHP runtime fields of `app.build`, all optional and without defaults, so a plan that leaves
 * them out stays as it was. The defaults named here are the ones the renderers apply.
 */
export const PHP_BUILD_FIELDS = {
  /** The runtime that serves the app; absent means standard FrankenPHP. */
  phpRuntime: PhpRuntimeSchema.optional(),
  /** With `phpRuntime: swoole`: the extension it runs on. */
  phpSwooleExtension: z.enum(["swoole", "openswoole"]).optional(),
  /** The PHP minor version of the image. */
  phpVersion: z.enum(["8.2", "8.3", "8.4", "8.5"]).optional(),
  /** Web workers (PHP-FPM: `pm.max_children`); absent means sized from the container's limits. */
  phpWorkers: z.int().min(1).max(256).optional(),
  /** With `phpRuntime: swoole`: Octane's task workers; absent means 0. */
  phpTaskWorkers: z.int().min(0).max(256).optional(),
  /** Requests a worker serves before it is replaced; absent means the runtime's own default. */
  phpMaxRequests: z.int().min(1).max(1_000_000).optional(),
  /** The memory, in MB, the worker sizer budgets per worker; absent means the runtime's default. */
  phpWorkerMemoryMb: z.int().min(32).max(16_384).optional(),
  /** PHP's `memory_limit`, in MB; absent means 256. */
  phpMemoryLimitMb: z.int().min(32).max(16_384).optional(),
  /** The longest a request may run, in seconds; absent means 60. */
  phpRequestTimeoutSeconds: z.int().min(1).max(3600).optional(),
  /** False skips Laravel's `config:cache`, `route:cache` and `event:cache` at boot; absent means true. */
  phpConfigCache: z.boolean().optional(),
  /** True skips the app's `post-autoload-dump` Composer scripts in the build; absent means false. */
  phpSkipPostAutoloadScripts: z.boolean().optional(),
  /** True dumps Composer's autoloader with `--classmap-authoritative`; absent means false. */
  phpAuthoritativeAutoload: z.boolean().optional(),
  /** True warms Symfony's cache in the build as well as at boot; absent means false. */
  phpSymfonyBuildWarmup: z.boolean().optional(),
};

/** A field of {@link PHP_BUILD_FIELDS}. */
export type PhpBuildField = keyof typeof PHP_BUILD_FIELDS;

/**
 * The spec's three columns for the user's own Dockerfile (builder `own-dockerfile`), which OpsCrew
 * never rewrites (Constitution I): `runtime` (`phpRuntime`, allowed: it sets the runtime's
 * environment and SecOps checks), `build-time` (written into the Dockerfile) and `runtime-env`
 * (applied by OpsCrew's entrypoint). The last two are refused there; design strips them with a
 * plan diff.
 */
export const PHP_BUILD_FIELD_KINDS = {
  phpRuntime: "runtime",
  phpVersion: "build-time",
  phpSwooleExtension: "build-time",
  phpAuthoritativeAutoload: "build-time",
  phpSkipPostAutoloadScripts: "build-time",
  phpSymfonyBuildWarmup: "build-time",
  phpWorkers: "runtime-env",
  phpTaskWorkers: "runtime-env",
  phpMaxRequests: "runtime-env",
  phpWorkerMemoryMb: "runtime-env",
  phpMemoryLimitMb: "runtime-env",
  phpRequestTimeoutSeconds: "runtime-env",
  phpConfigCache: "runtime-env",
} as const satisfies Record<PhpBuildField, "runtime" | "build-time" | "runtime-env">;

/** A framework a PHP runtime serves, as detection names it, and `php` for plain PHP. */
export type PhpFramework = "laravel" | "symfony" | "wordpress" | "php";

const DOCKERFILES = ["generated-dockerfile", "own-dockerfile"] as const;
const EVERY_FRAMEWORK = ["laravel", "symfony", "wordpress", "php"] as const;

/**
 * Which builders build each runtime's image and which frameworks it serves, gated runtimes
 * included, so enabling one is only a change to {@link ENABLED_PHP_RUNTIMES}. The schema checks the
 * builders; the plan has no framework, so design checks the frameworks against detection
 * (RoadRunner serves plain PHP only with the app's own `.rr.yaml`).
 */
export const PHP_RUNTIME_MATRIX = {
  frankenphp: { builders: ["railpack", ...DOCKERFILES], frameworks: EVERY_FRAMEWORK },
  "frankenphp-octane": { builders: DOCKERFILES, frameworks: ["laravel"] },
  "php-fpm": { builders: DOCKERFILES, frameworks: EVERY_FRAMEWORK },
  swoole: { builders: DOCKERFILES, frameworks: ["laravel"] },
  roadrunner: { builders: DOCKERFILES, frameworks: ["laravel", "php"] },
} as const satisfies Record<
  PhpRuntime,
  { builders: readonly ImageBuilder[]; frameworks: readonly PhpFramework[] }
>;

/** `"a"`, `"a" or "b"`, `"a", "b" or "c"`. */
const either = (values: readonly string[]) =>
  values.length === 1
    ? `"${values[0]}"`
    : `${quoted(values.slice(0, -1))} or "${values[values.length - 1]}"`;

/** The fields of a build the matrix reads; any left out is not known yet. */
export type PhpBuildView = {
  builder?: ImageBuilder;
  runtime?: { language: RuntimeLanguage };
} & { [K in PhpBuildField]?: unknown };

/**
 * The matrix's issues with a build's PHP fields, at most one per field: a PHP field on another
 * language's build, `phpRuntime` with a builder its {@link PHP_RUNTIME_MATRIX} row leaves out, a
 * `build-time` or `runtime-env` field (see {@link PHP_BUILD_FIELD_KINDS}) on an image OpsCrew
 * doesn't write the Dockerfile of, and `phpSwooleExtension` or `phpTaskWorkers` without the
 * `swoole` runtime. `phpRuntime` is the build's runtime, `frankenphp` when the plan leaves it out,
 * or undefined while design has yet to choose it; a rule on a field not known is skipped.
 */
export function phpBuildIssues(
  build: PhpBuildView,
  phpRuntime: PhpRuntime | undefined,
): { path: PhpBuildField; message: string }[] {
  const issues: { path: PhpBuildField; message: string }[] = [];
  for (const field of Object.keys(PHP_BUILD_FIELD_KINDS) as PhpBuildField[]) {
    if (build[field] === undefined) continue;
    const message = fieldIssue(field, build, phpRuntime);
    if (message !== undefined) issues.push({ path: field, message });
  }
  return issues;
}

function fieldIssue(
  field: PhpBuildField,
  { builder, runtime }: PhpBuildView,
  phpRuntime: PhpRuntime | undefined,
): string | undefined {
  if (runtime !== undefined && runtime.language !== "php") {
    return 'is only for a PHP app (app.build.runtime.language "php"); remove it';
  }
  const kind = PHP_BUILD_FIELD_KINDS[field];
  if (builder !== undefined && kind === "runtime" && phpRuntime !== undefined) {
    const builders: readonly ImageBuilder[] = PHP_RUNTIME_MATRIX[phpRuntime].builders;
    if (!builders.includes(builder)) {
      return `can't be "${phpRuntime}" with builder "${builder}": it runs only in an image built by builder ${either(builders)}; set app.build.builder to one of them, or choose another phpRuntime`;
    }
  }
  if (builder === "own-dockerfile" && kind === "build-time") {
    return 'is a build setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"), which it never rewrites; remove it, or make the change in your Dockerfile';
  }
  if (builder === "own-dockerfile" && kind === "runtime-env") {
    return 'is a runtime setting OpsCrew can\'t apply to your own Dockerfile (builder "own-dockerfile"): it never rewrites your Dockerfile or its entrypoint; remove it, or set it in your image';
  }
  if ((builder === "railpack" || builder === "buildpacks") && kind !== "runtime") {
    return `is only for an image built from the Dockerfile OpsCrew writes (builder "generated-dockerfile"), which builder "${builder}" doesn't use; remove it, or set app.build.builder to "generated-dockerfile"`;
  }
  if (
    (field === "phpSwooleExtension" || field === "phpTaskWorkers") &&
    phpRuntime !== undefined &&
    phpRuntime !== "swoole"
  ) {
    return `is only for phpRuntime "swoole", and this build's is "${phpRuntime}"; remove it`;
  }
  return undefined;
}
