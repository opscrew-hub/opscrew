/**
 * Feature 083's PHP runtimes on a server target (T8304d): what the server's Compose file and
 * kamal-proxy change for a runtime other than standard FrankenPHP. Caddy terminates TLS and passes
 * each request to the app's kamal-proxy, which forwards Caddy's `X-Forwarded-*` headers
 * (`--forward-headers`) so the app sees the visitor's address and HTTPS; kamal-proxy checks the
 * app's own health route, waits {@link PHP_DEPLOY_TIMEOUT_SECONDS} for the boot's cache warm-up,
 * and drains for the request timeout ({@link drainSecondsOf}), which Docker's stop grace covers
 * ({@link stopGraceSecondsOf}). The app gets a `/tmp` only its user can open ({@link PHP_TMPFS}),
 * and the worker sizer's and Octane's environment ({@link phpRuntimeEnvironment}).
 *
 * Standard FrankenPHP (`phpRuntime` left out or `frankenphp`) gets none of it, so its files stay
 * byte for byte as they were (SC-8301).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { phpSizerEnv, type SizedPhpRuntime } from "./sizer";

/**
 * The plan's PHP runtime when it is one feature 083 adds; undefined for standard FrankenPHP
 * (`phpRuntime` left out or `frankenphp`) and for any other app.
 */
export function phpRuntimeOf(plan: DeployPlan): SizedPhpRuntime | undefined {
  const runtime = plan.app.build?.phpRuntime;
  return runtime === undefined || runtime === "frankenphp" ? undefined : runtime;
}

/** The longest a request may run when `phpRequestTimeoutSeconds` is left out (the spec's default). */
export const PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS = 60;

/**
 * How long kamal-proxy waits for a new copy on a PHP runtime to pass its health check: twice the
 * 60 seconds other apps get, since the entrypoint sizes the workers, copies the prewarmed views
 * and runs `config:cache`, `route:cache` and `event:cache` (or Symfony's `cache:warmup`) before
 * the server starts.
 */
export const PHP_DEPLOY_TIMEOUT_SECONDS = 120;

/**
 * The seconds Docker's stop grace adds to a PHP runtime's drain: the runtime stops its workers
 * once the requests in flight finish, and PHP-FPM's supervisor stops nginx and PHP-FPM one after
 * the other. Every other app gets {@link STOP_BUFFER_SECONDS}.
 */
export const PHP_STOP_BUFFER_SECONDS = 10;

/** The seconds Docker's stop grace adds to every other app's drain. */
const STOP_BUFFER_SECONDS = 5;

/** The user (`uid:gid`) the images OpsCrew writes for a PHP runtime run as. */
export const PHP_RUNTIME_USER = "10001:10001";

/**
 * The app's `/tmp` on a PHP runtime from the Dockerfile OpsCrew writes: in memory, open only to
 * {@link PHP_RUNTIME_USER}, where the runtime keeps Laravel's caches and views, Octane's state
 * file and PHP-FPM's socket.
 */
export const PHP_TMPFS = "/tmp:mode=0700,uid=10001,gid=10001";

/**
 * The longest a request may run on the plan's PHP runtime (`phpRequestTimeoutSeconds`, else
 * {@link PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS}); undefined for any other app.
 */
export function phpRequestTimeoutSeconds(plan: DeployPlan): number | undefined {
  if (phpRuntimeOf(plan) === undefined) return undefined;
  return plan.app.build?.phpRequestTimeoutSeconds ?? PHP_REQUEST_TIMEOUT_DEFAULT_SECONDS;
}

/**
 * How long kamal-proxy lets the old copy finish its requests (`--drain-timeout`): the plan's
 * `deploy.drainSeconds`, raised on a PHP runtime to its request timeout
 * ({@link phpRequestTimeoutSeconds}), so a request that started before the switch may run to the
 * end. A server's stop grace has no upper bound, so nothing caps it.
 */
export function drainSecondsOf(plan: DeployPlan): number {
  const timeout = phpRequestTimeoutSeconds(plan);
  const drain = plan.deploy.drainSeconds;
  return timeout === undefined ? drain : Math.max(drain, timeout);
}

/**
 * How long Docker waits after SIGTERM before it kills the app (`stop_grace_period`): the drain
 * ({@link drainSecondsOf}) plus time to shut down, {@link PHP_STOP_BUFFER_SECONDS} on a PHP runtime.
 */
export function stopGraceSecondsOf(plan: DeployPlan): number {
  const buffer = phpRuntimeOf(plan) === undefined ? STOP_BUFFER_SECONDS : PHP_STOP_BUFFER_SECONDS;
  return drainSecondsOf(plan) + buffer;
}

/** Octane's `--server` for each runtime that runs Laravel Octane. */
export const OCTANE_SERVERS: Partial<Record<SizedPhpRuntime, string>> = {
  "frankenphp-octane": "frankenphp",
  swoole: "swoole",
  roadrunner: "roadrunner",
};

/**
 * Whether the plan's app is a Laravel app: the plan names no framework, and design plans Laravel's
 * `APP_KEY`, generated or the user's own. Only RoadRunner serves Laravel and other PHP alike; the
 * other Octane runtimes serve Laravel alone.
 */
function laravelApp(plan: DeployPlan): boolean {
  return plan.app.env.some((v) => v.name === "APP_KEY");
}

/**
 * What every container of the app's image gets on a PHP runtime feature 083 adds. From the
 * Dockerfile OpsCrew writes, the worker sizer's settings ({@link phpSizerEnv}: the runtime's
 * budget, `memory_limit`, `phpWorkers` and `phpTaskWorkers`), which its entrypoint reads at start,
 * so a change to them needs no new image; the container's own memory limit sizes the workers. On
 * a runtime that runs Laravel Octane (RoadRunner only for a Laravel app, never for a standalone
 * one): `OCTANE_SERVER`, and when the app is served over HTTPS (on a domain, or on this computer
 * at `https://<app>.localhost`) `OCTANE_HTTPS=true`, so the links Octane makes use HTTPS. Empty for
 * standard FrankenPHP and for every other app.
 */
export function phpRuntimeEnvironment(plan: DeployPlan): Record<string, string> {
  const runtime = phpRuntimeOf(plan);
  if (runtime === undefined) return {};
  const build = plan.app.build;
  const sizer = build?.builder === "generated-dockerfile" ? phpSizerEnv(runtime, build) : undefined;
  const server =
    runtime === "roadrunner" && !laravelApp(plan) ? undefined : OCTANE_SERVERS[runtime];
  return {
    ...sizer,
    ...(server === undefined
      ? {}
      : {
          OCTANE_SERVER: server,
          ...(plan.dns.domain !== undefined || plan.target.provider === "localhost"
            ? { OCTANE_HTTPS: "true" }
            : {}),
        }),
  };
}

/**
 * The app service's `tmpfs` on a PHP runtime from the Dockerfile OpsCrew writes ({@link PHP_TMPFS});
 * nothing for the user's own Dockerfile, whose user OpsCrew does not know, or for any other app.
 */
export function phpTmpfs(plan: DeployPlan): { tmpfs?: string[] } {
  return phpRuntimeOf(plan) !== undefined && plan.app.build?.builder === "generated-dockerfile"
    ? { tmpfs: [PHP_TMPFS] }
    : {};
}

/**
 * The kamal-proxy flags a PHP runtime adds to `kamal-proxy deploy`: `--forward-headers`, so
 * kamal-proxy passes on the `X-Forwarded-For` and `X-Forwarded-Proto` Caddy set instead of its
 * own. kamal-proxy already does that by default while its TLS is off, as OpsCrew runs it; the
 * flag pins the default, so a later `--tls` can't turn it off. Empty for any other app.
 */
export function phpKamalProxyFlags(plan: DeployPlan): string {
  return phpRuntimeOf(plan) === undefined ? "" : " --forward-headers";
}

/**
 * The variables of OpsCrew's own that an image of a {@link SizedPhpRuntime} works with: what the
 * worker sizer reads, and what it exports to the server. Empty for any other app.
 */
export function phpImageVariables(plan: DeployPlan): readonly string[] {
  return phpRuntimeOf(plan) === undefined ? [] : PHP_IMAGE_VARIABLES;
}

const PHP_IMAGE_VARIABLES = [
  "OPSCREW_FPM_MAX_CHILDREN",
  "OPSCREW_PHP_CPU_MULTIPLIER",
  "OPSCREW_PHP_FALLBACK_CPUS",
  "OPSCREW_PHP_FALLBACK_MEMORY_MB",
  "OPSCREW_PHP_FIXED_WORKERS",
  "OPSCREW_PHP_MEMORY_LIMIT",
  "OPSCREW_PHP_PER_WORKER_MB",
  "OPSCREW_PHP_RESERVE_MB",
  "OPSCREW_PHP_TASK_WORKERS",
  "OPSCREW_PHP_WORKERS",
];
