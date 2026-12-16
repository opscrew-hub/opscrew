/**
 * Feature 083's PHP runtimes: which runtime serves a PHP app built from a Dockerfile OpsCrew
 * writes, its tuning, and the release gate {@link ENABLED_PHP_RUNTIMES} on which runtimes this
 * release takes. The fields go into `app.build` (and `opscrew/declared.yaml`), so the plan's hash
 * covers them.
 */
import { z } from "zod";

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
