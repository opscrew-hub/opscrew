import {
  type AppBuild,
  COMMAND_HEALTHCHECK_INTERVAL_SECONDS,
  COMMAND_HEALTHCHECK_RETRIES,
  COMMAND_HEALTHCHECK_START_INTERVAL_SECONDS,
  COMMAND_HEALTHCHECK_TIMEOUT_SECONDS,
  commandHealthStartPeriodSeconds,
  type DeployPlan,
  requireWebProcess,
  type WebProcess,
} from "@opscrew/plan-schema";
import { plainWords } from "./components";
import { composeLiteral, scriptLiteral, shellQuote } from "./services";

type Probe = NonNullable<AppBuild["probe"]>;

/**
 * Ruby's probes run with `RUBYOPT` cleared: an image that sets `RUBYOPT=-rbundler/setup` would
 * load the app's bundle after `-rnet/http` loaded Ruby's default `uri` and `net-protocol`, and
 * Bundler refuses a bundle that locks other versions of them (Rails 8's does).
 */
export const RUBY_WITHOUT_RUBYOPT = ["env", "RUBYOPT="] as const;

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
 *   `startPeriodSeconds` (default 60s);
 * - for a web app: from the probe design recorded (`app.build.probe`), through the launcher for
 *   Buildpacks; `undefined` for the probe `none` or a plan without one.
 */
export function appHealthcheck(plan: DeployPlan): object | undefined {
  const build = plan.app.build;
  const check = plan.app.healthCheck;
  if (check !== undefined) {
    if (check.kind === "process") return { disable: true };
    const words = plainWords(check.command);
    const args =
      words !== undefined ? words.map(composeLiteral) : ["sh", "-c", composeLiteral(check.command)];
    return {
      test: ["CMD", ...(build?.builder === "buildpacks" ? LAUNCHER : []), ...args],
      interval: `${COMMAND_HEALTHCHECK_INTERVAL_SECONDS}s`,
      timeout: `${COMMAND_HEALTHCHECK_TIMEOUT_SECONDS}s`,
      retries: COMMAND_HEALTHCHECK_RETRIES,
      start_period: `${commandHealthStartPeriodSeconds(check)}s`,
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
    start_period: "30s",
    start_interval: "1s",
  };
}
