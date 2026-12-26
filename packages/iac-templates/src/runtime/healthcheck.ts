import {
  type AppBuild,
  type DeployPlan,
  type HealthCheck,
  LINUXGSM_INSTALL_SECONDS_DEFAULT,
  requireWebProcess,
  type WebProcess,
} from "@opscrew/plan-schema";
import { plainWords } from "./components";
import { LINUXGSM_CHECK_COMMAND } from "./linuxgsm-check";
import { composeLiteral, scriptLiteral, shellQuote } from "./services";

/** Docker health-check timings for `app.healthCheck.kind: "command"` (#300, FR-6806). */
const COMMAND_HEALTHCHECK_INTERVAL_SECONDS = 30;
const COMMAND_HEALTHCHECK_TIMEOUT_SECONDS = 10;
const COMMAND_HEALTHCHECK_RETRIES = 3;
const COMMAND_HEALTHCHECK_START_PERIOD_DEFAULT = 60;
const COMMAND_HEALTHCHECK_START_INTERVAL_SECONDS = 2;

/**
 * Effective Docker `start_period` in seconds for a command health check (default 60), at least the
 * plan's `deploy.healthTimeoutSeconds` when it has one.
 */
export function commandHealthStartPeriodSeconds(
  check: Extract<HealthCheck, { kind: "command" }>,
  healthTimeoutSeconds = 0,
): number {
  return Math.max(
    check.startPeriodSeconds ?? COMMAND_HEALTHCHECK_START_PERIOD_DEFAULT,
    healthTimeoutSeconds,
  );
}

/**
 * Seconds OpsCrew waits for Docker to report a command-checked app `healthy`:
 * its `start_period` plus `interval × retries` (`30 × 3 = 90` s).
 */
export function commandHealthWaitSeconds(
  check: Extract<HealthCheck, { kind: "command" }>,
  healthTimeoutSeconds = 0,
): number {
  return (
    commandHealthStartPeriodSeconds(check, healthTimeoutSeconds) +
    COMMAND_HEALTHCHECK_INTERVAL_SECONDS * COMMAND_HEALTHCHECK_RETRIES
  );
}

/** What reads a plan's times for a game in LinuxGSM's image (#650). */
type HealthTimes = {
  readonly app: Pick<DeployPlan["app"], "healthCheck">;
  readonly deploy: Pick<DeployPlan["deploy"], "healthTimeoutSeconds">;
};

/** The longest a deploy waits while LinuxGSM installs or updates the game; 0 for another check. */
export function linuxgsmInstallSeconds({ app: { healthCheck } }: HealthTimes): number {
  if (healthCheck?.kind !== "linuxgsm") return 0;
  return healthCheck.installSeconds ?? LINUXGSM_INSTALL_SECONDS_DEFAULT;
}

/** The longest the game may be down while LinuxGSM does nothing about it, before a deploy fails. */
export function linuxgsmIdleSeconds({ deploy }: HealthTimes): number {
  return deploy.healthTimeoutSeconds ?? 120;
}

/**
 * The longest a rollback waits for the game in all: the earlier version is installed, so LinuxGSM
 * only looks for an update. Within the 900 seconds the crash-loop service gives a rollback, and what
 * `deploy.healthTimeoutSeconds` adds to them.
 */
export function linuxgsmRollbackSeconds(plan: HealthTimes): number {
  return linuxgsmIdleSeconds(plan) + 300;
}

type Probe = NonNullable<AppBuild["probe"]>;

/**
 * Ruby's probes run with `RUBYOPT` cleared: an image that sets `RUBYOPT=-rbundler/setup` would
 * load the app's bundle after `-rnet/http` loaded Ruby's default `uri` and `net-protocol`, and
 * Bundler refuses a bundle that locks other versions of them (Rails 8's does).
 */
export const RUBY_WITHOUT_RUBYOPT = ["env", "RUBYOPT="] as const;

/**
 * Starts a script of OpsCrew's own with Deno: no prompts, and nothing of the app's (its
 * configuration, its lockfile). `deno eval` would grant the script every permission, so it runs from
 * a `data:` URL ({@link denoScript}) with only the ones listed.
 */
export const DENO_SCRIPT = ["deno", "run", "--no-prompt", "--no-config", "--no-lock"] as const;

/** `code` as the `data:` URL Deno runs; `%` and `#` mean something in a URL. */
export function denoScript(code: string): string {
  return `data:application/javascript,${code.replaceAll("%", "%25").replaceAll("#", "%23")}`;
}

/**
 * The command of each probe for `web`: it fetches `http://127.0.0.1:<port><healthPath>` and exits
 * 0 only for a success, with a tool the image has, since images may lack curl (research R3, R8).
 */
const PROBES: Record<Exclude<Probe, "none">, (web: WebProcess) => string[]> = {
  node: (web) => [
    "node",
    "-e",
    `fetch('http://127.0.0.1:'+process.env.PORT+${scriptLiteral(web.healthPath)},{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`,
  ],
  bun: (web) => [
    "bun",
    "-e",
    `fetch('http://127.0.0.1:'+process.env.PORT+${scriptLiteral(web.healthPath)},{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`,
  ],
  /** Deno may reach only the app's own port, whatever the app itself is allowed. */
  deno: (web) => [
    ...DENO_SCRIPT,
    `--allow-net=127.0.0.1:${web.port}`,
    denoScript(
      `fetch(${scriptLiteral(`http://127.0.0.1:${web.port}${web.healthPath}`)},{signal:AbortSignal.timeout(2000)}).then(r=>Deno.exit(r.ok?0:1),()=>Deno.exit(1))`,
    ),
  ],
  python: (web) => [
    "python",
    "-c",
    `import os,urllib.request as u;u.urlopen('http://127.0.0.1:'+os.environ['PORT']+${scriptLiteral(web.healthPath)},timeout=2)`,
  ],
  ruby: (web) => [
    ...RUBY_WITHOUT_RUBYOPT,
    "ruby",
    "-rnet/http",
    "-e",
    `exit Net::HTTP.get_response(URI('http://127.0.0.1:'+ENV['PORT']+${scriptLiteral(web.healthPath)})).is_a?(Net::HTTPSuccess)`,
  ],
  php: (web) => [
    "php",
    "-r",
    `exit(@file_get_contents('http://127.0.0.1:'.getenv('PORT').${scriptLiteral(web.healthPath)})===false?1:0);`,
  ],
  /** busybox wget (static sites on caddy:alpine). */
  wget: (web) => ["wget", "-q", "-O", "/dev/null", `http://127.0.0.1:${web.port}${web.healthPath}`],
  /** bash's `/dev/tcp`, for images with bash but no interpreter: only status 200 passes. */
  bash: (web) => [
    "bash",
    "-c",
    `exec 3<>/dev/tcp/127.0.0.1/${web.port} && printf 'GET %s HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n' ${shellQuote(web.healthPath)} >&3 && read -r _ code _ <&3 && [ "\${code%$'\\r'}" = 200 ]`,
  ],
};

/**
 * Buildpacks images put the runtime (and bash) on the PATH only inside the launcher; without `--`
 * the launcher may exit 0 whatever the probe does (research R3).
 */
const LAUNCHER = ["/cnb/lifecycle/launcher", "--"];

/**
 * The app service's Compose healthcheck:
 * - for an app without a web process (`app.healthCheck`, FR-6806, #300): `{ disable: true }` for
 *   `process`, or the command (plain words in exec form, else `sh -c`, through the Buildpacks
 *   launcher where it applies) with fixed timings (30s / 10s / 3 / 2s) and `start_period` from
 *   `startPeriodSeconds` (default 60s), or OpsCrew's own check for `linuxgsm` (#650);
 * - for a web app: from the probe design recorded (`app.build.probe`), through the launcher for
 *   Buildpacks; `undefined` for the probe `none` or a plan without one.
 */
export function appHealthcheck(plan: DeployPlan): object | undefined {
  const build = plan.app.build;
  const check = plan.app.healthCheck;
  if (check !== undefined) {
    if (check.kind === "process") return { disable: true };
    if (check.kind === "linuxgsm") {
      return {
        test: ["CMD", ...LINUXGSM_CHECK_COMMAND.map(composeLiteral)],
        interval: "10s",
        timeout: "10s",
        retries: 3,
        start_period: `${linuxgsmInstallSeconds(plan)}s`,
        start_interval: "5s",
      };
    }
    const words = plainWords(check.command);
    const args =
      words !== undefined ? words.map(composeLiteral) : ["sh", "-c", composeLiteral(check.command)];
    return {
      test: ["CMD", ...(build?.builder === "buildpacks" ? LAUNCHER : []), ...args],
      interval: `${COMMAND_HEALTHCHECK_INTERVAL_SECONDS}s`,
      timeout: `${COMMAND_HEALTHCHECK_TIMEOUT_SECONDS}s`,
      retries: COMMAND_HEALTHCHECK_RETRIES,
      start_period: `${commandHealthStartPeriodSeconds(check, plan.deploy.healthTimeoutSeconds)}s`,
      start_interval: `${COMMAND_HEALTHCHECK_START_INTERVAL_SECONDS}s`,
    };
  }
  const probe = build?.probe ?? "none";
  if (probe === "none") return undefined;
  const web = requireWebProcess(plan, "the app's HTTP health check");
  return {
    test: [
      "CMD",
      ...(build?.builder === "buildpacks" ? LAUNCHER : []),
      ...PROBES[probe](web).map(composeLiteral),
    ],
    interval: "5s",
    timeout: "3s",
    retries: 3,
    start_period: `${plan.deploy.healthTimeoutSeconds ?? 30}s`,
    start_interval: "1s",
  };
}
