/**
 * Feature 083's Octane `SIGTERM` drain-gate spike (T8303b), on real Docker. It decides how the
 * Octane renderers (T8305 FrankenPHP, T8307 Swoole and OpenSwoole, T8308 RoadRunner) start the
 * server: through `tini → php artisan octane:start → server`, or `tini → server` with the server
 * started directly (`frankenphp run` with Octane's environment, Octane's `swoole-server` with a
 * state file, `rr serve`). research.md's "T8303b drain-gate spike" section records the results and
 * the decision; this file reproduces them.
 *
 * Each image is `examples/laravel-app` with the pinned laravel/octane added (and
 * spiral/roadrunner-http for RoadRunner), built on the pinned PHP 8.4 images with `ext-pcntl`,
 * the pinned tini, OpsCrew's entrypoint (`phpEntrypointSh`) and sizer, and run as uid 10001 with
 * a read-only root, a `/tmp` tmpfs, no capabilities and `no-new-privileges`, as the renderers
 * will. For each case the harness holds a slow request (`/spike/slow`) open, runs `docker stop`
 * (SIGTERM to tini, PID 1), opens a new connection from inside the container a second later, and
 * records whether the slow request completed with 200, what the new connection got, the
 * container's exit code and how long the stop took (by the daemon's events). tini runs with
 * `-vvv`, so its log shows the signal it passed on and to which process. Each case's expected
 * outcome is the spike's finding, so the test fails when a pin change alters one.
 *
 * An on-demand harness: it runs only with both `OPSCREW_DOCKER_TESTS=1` and
 * `OPSCREW_OCTANE_SPIKE=1` (about 15 to 20 minutes), so the PHP runtimes' CI job skips it; the
 * renderers' own smoke tests check the drain on their real images. It builds with its own
 * BuildKit builder (`opscrew-t8303b-builder`, on {@link BUILDKIT_IMAGE}, 4 GiB and 4 CPUs) and
 * runs each container with `--memory 4g --cpus 4`, one at a time; afterwards it removes its
 * containers, its images and the builder, whose state holds the build cache.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  IMAGES,
  PECL_EXTENSIONS,
  PHP_RUNTIME_IMAGES,
  type PinArch,
  peclTarballUrl,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { phpEntrypointSh } from "./entrypoint";
import {
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizingIni,
  type SizedPhpRuntime,
} from "./sizer";

function dockerSkipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1" || process.env.OPSCREW_OCTANE_SPIKE !== "1") {
    return "it runs on demand: set OPSCREW_DOCKER_TESTS=1 and OPSCREW_OCTANE_SPIKE=1 to run it";
  }
  const check = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
    timeout: 30_000,
    stdio: "ignore",
  });
  return check.status === 0 ? undefined : "the Docker daemon is not running";
}

const SKIP = dockerSkipReason();
if (SKIP !== undefined) console.warn(`Skipping the 083 Octane drain-gate spike: ${SKIP}.`);

const PREFIX = "opscrew-t8303b";
const BUILDER = `${PREFIX}-builder`;
/**
 * The builder's BuildKit image: `moby/buildkit:buildx-stable-1`, the tag buildx uses by default,
 * pinned by its multi-arch index digest (amd64 and arm64, read from Docker Hub 2026-12-16).
 */
const BUILDKIT_IMAGE =
  "moby/buildkit:buildx-stable-1@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c";
const FIXTURES = fileURLToPath(new URL("./__fixtures__/octane-drain/", import.meta.url));
const LARAVEL_APP = fileURLToPath(new URL("../../../../examples/laravel-app/", import.meta.url));

/** examples/laravel-app requires PHP ^8.4. */
const PHP = PHP_RUNTIME_IMAGES["8.4"];

/**
 * What Composer adds to examples/laravel-app (its lock stays as it is for everything else): the
 * Octane release the spike measured and, for RoadRunner, the PSR-7 worker Octane's RoadRunner
 * server needs, and every package they pull in, each at the version Composer resolved on
 * 2026-12-16 (no locked package changed).
 */
const COMPOSER_PACKAGES = [
  "laravel/octane:2.28.0",
  "laminas/laminas-diactoros:3.10.1",
  "symfony/psr-http-message-bridge:8.2.2",
  "spiral/roadrunner-http:4.2.3",
  "google/protobuf:5.37.0",
  "roadrunner/api-dto:2.5.0",
  "roadrunner/goridge:4.6.0",
  "roadrunner/roadrunner:3.5.0",
  "roadrunner/worker:3.8.2",
  "symfony/polyfill-php83:1.44.1",
];

/** `docker stop -t`: the stop grace the renderers give the container. */
const GRACE_SECONDS = 30;
/** How long the request in flight at `docker stop` runs. */
const SLOW_SECONDS = 8;
/** The fixed worker count (`phpWorkers`): one for the slow request, one for the probe. */
const WORKERS = 2;

/** The sizer's worker count, which the entrypoint's shell expands in the web command. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not JavaScript.
const SIZED_WORKERS = "${OPSCREW_PHP_WORKERS}";

type Target = "frankenphp" | "swoole" | "openswoole" | "roadrunner";
type Mode = "octane-start" | "direct";

const RUNTIME: Record<Target, SizedPhpRuntime> = {
  frankenphp: "frankenphp-octane",
  swoole: "swoole",
  openswoole: "swoole",
  roadrunner: "roadrunner",
};

/** The web command each entrypoint `exec`s, per image and mode. */
const WEB_COMMANDS: Record<Target, Record<Mode, string[]>> = {
  frankenphp: {
    "octane-start": [
      ...octaneStart("frankenphp"),
      "--admin-port=2019",
      `--workers=${SIZED_WORKERS}`,
      "--max-requests=500",
      "--no-interaction",
    ],
    direct: ["frankenphp", "run", "--config", "/opscrew/Caddyfile"],
  },
  swoole: {
    "octane-start": swooleStart(),
    direct: ["/opscrew/swoole-direct.sh"],
  },
  openswoole: {
    "octane-start": swooleStart(),
    direct: ["/opscrew/swoole-direct.sh"],
  },
  roadrunner: {
    "octane-start": [
      ...octaneStart("roadrunner"),
      "--rpc-host=127.0.0.1",
      "--rpc-port=6001",
      "--rr-config=/app/.rr.yaml",
      `--workers=${SIZED_WORKERS}`,
      "--max-requests=500",
      "--no-interaction",
    ],
    direct: ["rr", "serve", "-c", "/app/.rr.yaml", "-o", `http.pool.num_workers=${SIZED_WORKERS}`],
  },
};

function octaneStart(server: string): string[] {
  return ["php", "artisan", "octane:start", `--server=${server}`, "--host=0.0.0.0", "--port=8080"];
}

function swooleStart(): string[] {
  return [
    ...octaneStart("swoole"),
    `--workers=${SIZED_WORKERS}`,
    "--task-workers=0",
    "--max-requests=500",
    "--no-interaction",
  ];
}

/**
 * The environment `octane:start --server=frankenphp` gives `frankenphp run` (Octane 2.28.0,
 * StartFrankenPhpCommand), which the direct mode must set itself. The empty ones (Mercure, watch,
 * extra config) are left out: Caddy reads an unset `{$VAR}` as empty.
 */
const FRANKENPHP_DIRECT_ENV: Record<string, string> = {
  APP_BASE_PATH: "/app",
  APP_PUBLIC_PATH: "/app/public",
  LARAVEL_OCTANE: "1",
  MAX_REQUESTS: "500",
  REQUEST_MAX_EXECUTION_TIME: "30",
  CADDY_GLOBAL_OPTIONS: "auto_https disable_redirects",
  CADDY_SERVER_ADMIN_HOST: "localhost",
  CADDY_SERVER_ADMIN_PORT: "2019",
  CADDY_SERVER_LOG_LEVEL: "WARN",
  CADDY_SERVER_LOGGER: "json",
  CADDY_SERVER_SERVER_NAME: "http://:8080",
};

/** What the spike measured for a case (research.md), which the test checks again. */
interface Expected {
  /** The request in flight at `docker stop` completed with 200. */
  drained: boolean;
  exitCode: number;
  /** Docker had to SIGKILL at the end of the grace. */
  killed: boolean;
  /** Bounds on the seconds from SIGTERM to exit, when they are part of the finding. */
  stopSeconds?: [number, number];
}

interface Case {
  target: Target;
  mode: Mode;
  /** What tells this case apart in the table, when the image and mode don't. */
  note?: string;
  env?: Record<string, string>;
  /** How long the request in flight runs (default {@link SLOW_SECONDS}). */
  slowSeconds?: number;
  /** `docker stop -t` (default {@link GRACE_SECONDS}). */
  graceSeconds?: number;
  expected: Expected;
}

const DRAINED: Expected = { drained: true, exitCode: 0, killed: false };
/** The request in flight is cut off and the container exits 0 at once. */
const CUT_OFF: Expected = { drained: false, exitCode: 0, killed: false, stopSeconds: [0, 3] };
const SWOOLE_20 = { OCTANE_SWOOLE_MAX_WAIT_TIME: "20" };

const CASES: Case[] = [
  { target: "frankenphp", mode: "octane-start", expected: DRAINED },
  {
    target: "frankenphp",
    mode: "octane-start",
    note: "a 40 s request, past the 30 s timeout of the HTTP call octane:stop makes",
    env: { OCTANE_MAX_EXECUTION_TIME: "60" },
    slowSeconds: 40,
    graceSeconds: 60,
    expected: { drained: false, exitCode: 0, killed: false },
  },
  { target: "frankenphp", mode: "direct", env: FRANKENPHP_DIRECT_ENV, expected: DRAINED },
  {
    target: "frankenphp",
    mode: "direct",
    note: "a 40 s request",
    env: { ...FRANKENPHP_DIRECT_ENV, REQUEST_MAX_EXECUTION_TIME: "60" },
    slowSeconds: 40,
    graceSeconds: 60,
    expected: DRAINED,
  },
  { target: "swoole", mode: "octane-start", env: SWOOLE_20, expected: CUT_OFF },
  {
    target: "swoole",
    mode: "direct",
    note: "Swoole's default max_wait_time",
    expected: { drained: false, exitCode: 0, killed: false },
  },
  {
    target: "swoole",
    mode: "direct",
    env: { OCTANE_SWOOLE_MAX_WAIT_TIME: "60" },
    expected: { drained: true, exitCode: 137, killed: true },
  },
  {
    target: "swoole",
    mode: "direct",
    note: "reload_async on; it once took 32 s, so a 60 s grace",
    env: SWOOLE_20,
    graceSeconds: 60,
    expected: { ...DRAINED, stopSeconds: [18, 45] },
  },
  {
    target: "swoole",
    mode: "direct",
    env: { ...SWOOLE_20, OCTANE_SWOOLE_RELOAD_ASYNC: "false" },
    expected: { ...DRAINED, stopSeconds: [18, 25] },
  },
  {
    target: "swoole",
    mode: "direct",
    note: "Octane's max_execution_time watchdog off",
    env: { ...SWOOLE_20, OCTANE_MAX_EXECUTION_TIME: "0" },
    expected: { drained: false, exitCode: 0, killed: false },
  },
  { target: "openswoole", mode: "octane-start", env: SWOOLE_20, expected: CUT_OFF },
  {
    target: "openswoole",
    mode: "direct",
    env: SWOOLE_20,
    expected: { ...DRAINED, stopSeconds: [0, 25] },
  },
  { target: "roadrunner", mode: "octane-start", expected: CUT_OFF },
  { target: "roadrunner", mode: "direct", expected: DRAINED },
];

/** One case's measurements. */
interface Outcome {
  /** The slow request: `200 elapsed=… interrupted=…`, another status, or the client's error. */
  slow: string;
  slowOk: boolean;
  /** A new connection a second after `docker stop`: `refused`, `200`, `no reply`, `container gone`. */
  newConnection: string;
  exitCode: number;
  /** From Docker's SIGTERM to the container's exit, by the daemon's event clock. */
  stopSeconds: number;
  /** Whether Docker had to send SIGKILL at the end of the grace. */
  killed: boolean;
  /**
   * Unix seconds by the daemon's clock (the container's too): when the slow request began, when
   * Docker sent SIGTERM, and when the probe began (unset when it could not run in the container).
   */
  slowStartedAt: number;
  termAt: number;
  probeStartedAt: number | undefined;
  /** The process tree before the stop, `pid<-ppid args`. */
  tree: string[];
  /** The container's log lines about the signal and the shutdown (tini's among them). */
  signalLog: string[];
}

function docker(args: string[], options: { timeout?: number } = {}): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function dockerQuiet(args: string[], timeout = 120_000) {
  const res = spawnSync("docker", args, {
    encoding: "utf8",
    timeout,
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Runs `docker` without blocking the event loop, so requests in flight keep being read. */
function dockerAsync(args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

function get(port: number, reqPath: string, timeoutMs: number) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, agent: false, timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dockerArch(): PinArch {
  const arch = docker(["version", "--format", "{{.Server.Arch}}"]);
  if (arch !== "amd64" && arch !== "arm64") throw new Error(`Unexpected Docker arch ${arch}`);
  return arch;
}

/** The spike's Dockerfile: a Composer stage, then one target per image. */
function dockerfile(arch: PinArch): string {
  const tini = [
    `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=0755 ${toolDownloadUrl("tini", arch)} /usr/local/bin/tini`,
  ];
  const installer = `COPY --from=${IMAGES.phpExtensionInstaller.ref} /usr/bin/install-php-extensions /usr/local/bin/`;
  const common = (target: Target) => [
    `COPY --from=app /app /app`,
    `COPY spike/php-${target}.ini /usr/local/etc/php/conf.d/zz-opscrew-sizing.ini`,
    `COPY --chmod=0755 spike/entrypoint-${target}-octane-start.sh /opscrew/entrypoint-octane-start`,
    `COPY --chmod=0755 spike/entrypoint-${target}-direct.sh /opscrew/entrypoint-direct`,
    phpMemoryLimitDockerfileEnv({}),
    "WORKDIR /app",
    "USER 10001:10001",
    'ENTRYPOINT ["/usr/local/bin/tini", "--", "/opscrew/entrypoint-octane-start"]',
  ];
  const swoole = (name: "swoole" | "openswoole") => {
    const pin = PECL_EXTENSIONS[name];
    return [
      `FROM ${PHP.cliDebian.ref} AS ${name}`,
      installer,
      "RUN install-php-extensions pcntl sockets opcache",
      `ADD --checksum=sha256:${pin.sha256} ${peclTarballUrl(name, pin.version)} /tmp/ext.tgz`,
      [
        "RUN set -eux; apt-get update; apt-get install -y --no-install-recommends $PHPIZE_DEPS libcurl4-openssl-dev",
        "mkdir /tmp/ext; tar -xzf /tmp/ext.tgz -C /tmp/ext --strip-components=1; cd /tmp/ext",
        `phpize; ./configure ${pin.configure.join(" ")}; make -j"$(nproc)"; make install`,
        `docker-php-ext-enable ${name}; cd /; rm -rf /tmp/ext /tmp/ext.tgz /var/lib/apt/lists/*`,
        `php -m | grep -qx ${name}`,
      ].join("; \\\n  "),
      ...tini,
      `COPY --chmod=0755 spike/swoole-direct.sh /opscrew/swoole-direct.sh`,
      `COPY spike/swoole-state.php /opscrew/swoole-state.php`,
      ...common(name),
      "",
    ];
  };
  return [
    `# syntax=${IMAGES.dockerfileSyntax.ref}`,
    `FROM ${PHP.cliDebian.ref} AS app`,
    `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/bin/composer`,
    installer,
    "RUN install-php-extensions pcntl sockets zip",
    "ENV COMPOSER_ALLOW_SUPERUSER=1 COMPOSER_NO_INTERACTION=1",
    "WORKDIR /app",
    "COPY app/ /app/",
    `RUN composer require --no-scripts --no-progress --update-no-dev ${COMPOSER_PACKAGES.join(" ")}`,
    "ENV APP_ENV=production DB_CONNECTION=null CACHE_STORE=array CACHE_DRIVER=array SESSION_DRIVER=array LOG_CHANNEL=stderr",
    "COPY spike/octane.php /app/config/octane.php",
    "COPY spike/rr.yaml /app/.rr.yaml",
    "RUN composer dump-autoload --optimize --no-dev \\",
    "  && php artisan package:discover --ansi \\",
    "  && cp vendor/laravel/octane/src/Commands/stubs/frankenphp-worker.php public/frankenphp-worker.php \\",
    "  && mkdir -p /app/.laravel-views-prewarm \\",
    "  && VIEW_COMPILED_PATH=/app/.laravel-views-prewarm php artisan view:cache",
    "",
    `FROM ${PHP.frankenphp.ref} AS frankenphp`,
    installer,
    "RUN install-php-extensions pcntl",
    ...tini,
    // FRANKENPHP_SEAL (workflow/build.ts): a copy drops the binary's file capability, so it runs
    // under no-new-privileges and no capabilities.
    'RUN bin="$(command -v frankenphp)" && cp "$bin" "$bin.new" && mv "$bin.new" "$bin"',
    // Caddy saves its config and data under XDG_*; the image's /config and /data are root's.
    "ENV XDG_CONFIG_HOME=/tmp/caddy/config XDG_DATA_HOME=/tmp/caddy/data",
    "COPY spike/Caddyfile /opscrew/Caddyfile",
    ...common("frankenphp"),
    "",
    ...swoole("swoole"),
    ...swoole("openswoole"),
    `FROM ${PHP.cliDebian.ref} AS roadrunner`,
    installer,
    "RUN install-php-extensions pcntl sockets opcache",
    ...tini,
    `COPY --from=${IMAGES.roadrunner.ref} /usr/bin/rr /usr/local/bin/rr`,
    ...common("roadrunner"),
    "",
  ].join("\n");
}

/** Writes the build context: the Laravel app with the spike's routes, the Dockerfile and scripts. */
async function buildContext(dir: string, arch: PinArch): Promise<void> {
  const app = path.join(dir, "app");
  await cp(LARAVEL_APP, app, {
    recursive: true,
    filter: (src) => !/[\\/](vendor|node_modules)([\\/]|$)|[\\/]\.env$/.test(src),
  });
  await cp(path.join(FIXTURES, "spike-routes.php"), path.join(app, "routes", "spike.php"));
  const web = path.join(app, "routes", "web.php");
  await writeFile(web, `${await readFile(web, "utf8")}\nrequire __DIR__.'/spike.php';\n`);
  const spike = path.join(dir, "spike");
  await mkdir(spike);
  for (const file of [
    "octane.php",
    "rr.yaml",
    "Caddyfile",
    "swoole-direct.sh",
    "swoole-state.php",
  ]) {
    await cp(path.join(FIXTURES, file), path.join(spike, file));
  }
  for (const target of Object.keys(WEB_COMMANDS) as Target[]) {
    const runtime = RUNTIME[target];
    await writeFile(path.join(spike, `php-${target}.ini`), phpSizingIni(runtime));
    for (const mode of ["octane-start", "direct"] as const) {
      const script = phpEntrypointSh({
        runtime,
        framework: "laravel",
        webCommand: WEB_COMMANDS[target][mode],
      });
      await writeFile(path.join(spike, `entrypoint-${target}-${mode}.sh`), script);
    }
  }
  await writeFile(path.join(dir, "Dockerfile"), dockerfile(arch));
}

function build(context: string, target: Target): void {
  docker(
    [
      "buildx",
      "build",
      "--builder",
      BUILDER,
      "--load",
      "--progress",
      "plain",
      "--target",
      target,
      "-t",
      `${PREFIX}-${target}`,
      context,
    ],
    { timeout: 1_800_000 },
  );
}

/** The container's processes, `pid<-ppid args`, read from /proc. */
function processTree(name: string): string[] {
  const script =
    'for d in /proc/[0-9]*; do p=$(basename "$d"); pp=$(awk \'/^PPid/{print $2}\' "$d/status" 2>/dev/null); c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); [ -n "$c" ] && echo "$p<-$pp $c"; done; true';
  return dockerQuiet(["exec", name, "bash", "-c", script])
    .stdout.trim()
    .split("\n")
    .filter((line) => !line.includes("/proc/"));
}

/**
 * The Docker daemon's clock, in Unix seconds: `docker events` reads `--since` and `--until` by
 * it, and Docker Desktop's VM can run seconds or minutes apart from this computer's clock (an
 * `--until` ahead of the daemon waits for it to come).
 */
function daemonSeconds(): number {
  return Math.floor(Date.parse(docker(["system", "info", "--format", "{{.SystemTime}}"])) / 1000);
}

/**
 * How long the stop took, from Docker's SIGTERM (`kill` with signal 15) to the container's `die`,
 * read from the daemon's events: neither a slow docker CLI on a busy machine nor log buffering
 * adds to it. A `kill` with signal 9 means the grace ran out.
 */
function stopTiming(
  id: string,
  since: number,
): { stopSeconds: number; killed: boolean; termAt: number } {
  const events = docker([
    "events",
    "--filter",
    `container=${id}`,
    "--since",
    String(since),
    "--until",
    String(daemonSeconds() + 1),
    "--format",
    '{{.Action}} {{.TimeNano}} {{index .Actor.Attributes "signal"}}',
  ])
    .split("\n")
    .map((line) => line.split(" "));
  const at = (action: string, signal?: string) =>
    events.find(([a, , s]) => a === action && (signal === undefined || s === signal))?.[1];
  const term = at("kill", "15");
  const die = at("die");
  if (term === undefined || die === undefined) throw new Error(`No stop events for ${id}`);
  const ms = Number((BigInt(die) - BigInt(term)) / 1_000_000n);
  return {
    stopSeconds: Math.round(ms / 100) / 10,
    killed: at("kill", "9") !== undefined,
    termAt: Number(BigInt(term) / 1_000n) / 1e6,
  };
}

/**
 * A new connection from inside the container, so Docker's port forwarding can't answer it. It
 * prints when it began, by the container's clock, so the harness can check it came after SIGTERM.
 */
async function probeNewConnection(
  name: string,
): Promise<{ result: string; startedAt: number | undefined }> {
  const script =
    'echo "opscrew-probe-start $EPOCHREALTIME" >&2; exec 3<>/dev/tcp/127.0.0.1/8080 || exit 7; printf "GET /spike/fast HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n" >&3; timeout 5 head -n 1 <&3';
  const res = await dockerAsync(["exec", name, "bash", "-c", script]);
  const started = /opscrew-probe-start (\d+\.\d+)/.exec(res.stderr)?.[1];
  return {
    result: probeResult(res),
    startedAt: started === undefined ? undefined : Number(started),
  };
}

function probeResult(res: { status: number; stdout: string; stderr: string }): string {
  if (/is not running|No such container/.test(res.stderr)) return "container gone";
  if (res.status === 7 || /Connection refused/.test(res.stderr)) return "refused";
  const status = /^HTTP\/\S+ (\d{3})/.exec(res.stdout.trim());
  if (status) return status[1] as string;
  if (res.status === 124) return "accepted, no reply in 5 s";
  if (res.status === 0 || res.status === 1) return "accepted, closed without a reply";
  return `container exiting (exec exit ${res.status})`;
}

async function measure(c: Case, appKey: string): Promise<Outcome> {
  const name = `${PREFIX}-${c.target}-${c.mode}-${randomBytes(3).toString("hex")}`;
  const env: Record<string, string> = {
    APP_ENV: "production",
    APP_DEBUG: "false",
    LOG_CHANNEL: "stderr",
    SESSION_DRIVER: "array",
    CACHE_STORE: "array",
    ...phpSizerEnv(RUNTIME[c.target], { phpWorkers: WORKERS }),
    ...c.env,
  };
  const args = [
    "run",
    "-d",
    "--name",
    name,
    "--memory",
    "4g",
    "--cpus",
    "4",
    "--read-only",
    "--tmpfs",
    "/tmp:mode=0700,uid=10001,gid=10001",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "-p",
    "127.0.0.1::8080",
    // From this process's environment, so the key is not on a command line.
    "-e",
    "APP_KEY",
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    "--entrypoint",
    "/usr/local/bin/tini",
    `${PREFIX}-${c.target}`,
    "-vvv",
    "--",
    `/opscrew/entrypoint-${c.mode}`,
  ];
  const since = daemonSeconds() - 5;
  // Inside the try, so a container created but not started is removed too.
  try {
    const id = execFileSync("docker", args, {
      encoding: "utf8",
      env: { ...process.env, MSYS_NO_PATHCONV: "1", APP_KEY: appKey },
    }).trim();
    const port = Number(docker(["port", name, "8080/tcp"]).split("\n")[0]?.split(":").pop());
    const ready = Date.now() + 120_000;
    for (;;) {
      const res = await get(port, "/spike/fast", 5_000).catch(() => undefined);
      if (res?.status === 200) break;
      const running = docker(["inspect", "--format", "{{.State.Running}}", name]);
      if (running !== "true" || Date.now() > ready) {
        throw new Error(
          `${name} did not serve /spike/fast:\n${dockerQuiet(["logs", name]).stderr}`,
        );
      }
      await sleep(500);
    }
    const tree = processTree(name);
    const slow = get(port, `/spike/slow?s=${c.slowSeconds ?? SLOW_SECONDS}`, 90_000).then(
      (res) => ({ ok: res.status === 200, text: `${res.status} ${summary(res.body)}` }),
      (err: Error) => ({ ok: false, text: `client error: ${err.message}` }),
    );
    await sleep(2_000);
    // The slow request's own start time, so a cut can't mean it never began.
    const slowStart = dockerQuiet(["exec", name, "cat", "/tmp/opscrew-spike-slow-start"]);
    if (slowStart.status !== 0) throw new Error(`${name}: the slow request has not started`);
    const slowStartedAt = Number(slowStart.stdout.trim());
    const stop = dockerAsync(["stop", "-t", String(c.graceSeconds ?? GRACE_SECONDS), name]);
    await sleep(1_000);
    const probe = await probeNewConnection(name);
    const slowResult = await slow;
    await stop;
    const exitCode = Number(docker(["inspect", "--format", "{{.State.ExitCode}}", name]));
    const { stopSeconds, killed, termAt } = stopTiming(id, since);
    const logs = dockerQuiet(["logs", name]);
    const lines = `${logs.stdout}\n${logs.stderr}`
      .split("\n")
      .filter((l) => l.trim() !== "" && !/No child to (reap|wait)/.test(l));
    return {
      slow: slowResult.text,
      slowOk: slowResult.ok,
      newConnection: probe.result,
      exitCode,
      stopSeconds,
      killed,
      slowStartedAt,
      termAt,
      probeStartedAt: probe.startedAt,
      tree,
      signalLog: lines
        .filter((l) => /tini|signal|SIGTERM|shut|stop|grace|kill/i.test(l))
        .slice(-12),
    };
  } finally {
    dockerQuiet(["rm", "-f", name]);
  }
}

/** One case's lines for the log. */
function format(c: Case, r: Outcome): string {
  return [
    `${c.target} ${c.mode}${c.note ? ` (${c.note})` : ""}${c.env ? ` ${JSON.stringify(c.env)}` : ""}`,
    `  slow request: ${r.slow}`,
    `  new connection: ${r.newConnection}`,
    `  slow request began ${(r.termAt - r.slowStartedAt).toFixed(2)}s before SIGTERM${r.probeStartedAt === undefined ? "" : `, probe ${(r.probeStartedAt - r.termAt).toFixed(2)}s after`}`,
    `  exit ${r.exitCode} ${r.stopSeconds}s after SIGTERM${r.killed ? " (SIGKILLed at the grace)" : ""}`,
    `  tree: ${r.tree.join(" | ")}`,
    ...r.signalLog.map((l) => `  log: ${l}`),
  ].join("\n");
}

/** `elapsed=… interrupted=…` from the slow route's JSON body. */
function summary(body: string): string {
  try {
    const json = JSON.parse(body) as { elapsed?: number; interrupted?: number };
    return `elapsed=${json.elapsed}s interrupted=${json.interrupted}`;
  } catch {
    return body.slice(0, 120);
  }
}

describe.skipIf(SKIP !== undefined)("083 Octane SIGTERM drain gate (T8303b)", () => {
  let context = "";
  const appKey = `base64:${randomBytes(32).toString("base64")}`;
  const built = new Set<Target>();

  beforeAll(async () => {
    context = await mkdtemp(path.join(tmpdir(), `${PREFIX}-`));
    await buildContext(context, dockerArch());
    dockerQuiet(["buildx", "rm", BUILDER]);
    docker([
      "buildx",
      "create",
      "--name",
      BUILDER,
      "--driver",
      "docker-container",
      "--driver-opt",
      "memory=4g",
      "--driver-opt",
      "cpu-period=100000",
      "--driver-opt",
      "cpu-quota=400000",
      "--driver-opt",
      `image=${BUILDKIT_IMAGE}`,
    ]);
  }, 300_000);

  afterAll(async () => {
    // Removing the builder removes its state, the build cache with the base images it pulled.
    dockerQuiet(["buildx", "rm", BUILDER]);
    for (const target of built) dockerQuiet(["rmi", `${PREFIX}-${target}`]);
    if (context !== "") await rm(context, { recursive: true, force: true });
  }, 300_000);

  for (const c of CASES) {
    const label = `${c.target} ${c.mode}${c.note ? ` (${c.note})` : ""}`;
    it(label, { timeout: 2_400_000 }, async () => {
      if (!built.has(c.target)) {
        build(context, c.target);
        built.add(c.target);
        // The builder idles while the case runs: one container at a time.
        dockerQuiet(["buildx", "stop", BUILDER]);
      }
      const outcome = await measure(c, appKey);
      console.log(format(c, outcome));
      const { drained, exitCode, killed, stopSeconds } = c.expected;
      expect({
        drained: outcome.slowOk,
        exitCode: outcome.exitCode,
        killed: outcome.killed,
      }).toEqual({ drained, exitCode, killed });
      if (stopSeconds !== undefined) {
        expect(outcome.stopSeconds).toBeGreaterThanOrEqual(stopSeconds[0]);
        expect(outcome.stopSeconds).toBeLessThanOrEqual(stopSeconds[1]);
      }
      // The slow request began before SIGTERM, so a cut one was cut, not never started; the probe
      // began after it (when it could not run at all, the container was already going).
      expect(outcome.slowStartedAt).toBeLessThan(outcome.termAt);
      if (outcome.probeStartedAt === undefined) {
        expect(outcome.newConnection).toMatch(/^container (gone|exiting)/);
      } else {
        expect(outcome.probeStartedAt).toBeGreaterThan(outcome.termAt);
      }
      // Once SIGTERM has arrived, no server answers a new request.
      expect(outcome.newConnection).not.toBe("200");
    });
  }
});
