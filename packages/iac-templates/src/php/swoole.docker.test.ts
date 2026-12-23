/**
 * The `swoole` image on Docker (T8307): `examples/laravel-app` with the pinned laravel/octane added
 * and the files of `__fixtures__/swoole-laravel` over it (a `config/octane.php` whose request time
 * limit is off, routes that report how a worker runs and hold a slow request, a check of the
 * coroutine hooks) and a front end whose `.npmrc` holds a registry's token, built from
 * {@link renderPhpSwooleImage}'s Dockerfile with Swoole and with OpenSwoole on PHP 8.4, and
 * started as OpsCrew starts an app's container: uid 10001, every capability dropped,
 * no-new-privileges, a read-only file system with `/tmp` a 0700 tmpfs of uid 10001, and no
 * network. Requests come from inside the container (`docker exec … curl`), standing in for
 * kamal-proxy on loopback.
 *
 * For each extension it checks that the image holds no compiler and passes `scanPhpImage`, that the
 * front end's build had the token and the image doesn't, that the sizer's worker count and
 * memory_limit take effect with OPcache on, that Octane's state file holds OpsCrew's drain over the
 * app's own settings, that outgoing TLS requests from coroutines run side by side under `HOOK_ALL`
 * (curl through the native curl hook, and PHP's streams), that a request in flight at `docker stop`
 * finishes with 200 before the container exits 0, and how long an idle container takes to stop.
 * With Swoole, the image built with the app's Composer scripts skipped starts too: it has the
 * package and provider lists Laravel would write to the read-only `/app`.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini, the PECL tarballs and the Composer packages. A BuildKit builder named by
 * `BUILDX_BUILDER` builds it when set.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { dockerignore } from "../docker";
import { IMAGES, PHP_IMAGE_EXTENSIONS, PHP_RUNTIME_IMAGES, type PhpMinor } from "../pins";
import { type PhpSwooleExtension, type PhpSwooleOptions, renderPhpSwooleImage } from "./swoole";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the swoole image smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const LARAVEL_EXAMPLE = fileURLToPath(new URL("../../../../examples/laravel-app", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./__fixtures__/swoole-laravel", import.meta.url));

/**
 * What Composer adds to examples/laravel-app (its lock stays as it is for everything else): the
 * Octane release T8303b's spike measured and the PSR-7 packages it requires, at the versions
 * Composer resolved on 2026-12-16.
 */
const COMPOSER_PACKAGES = [
  "laravel/octane:2.28.0",
  "laminas/laminas-diactoros:3.10.1",
  "symfony/psr-http-message-bridge:8.2.2",
];

/** The request timeout and the drain: Swoole's max_wait_time. */
const DRAIN_SECONDS = 20;
/** Docker's stop grace, as the server's compose file sets it (`stopGraceSecondsOf`). */
const GRACE_SECONDS = DRAIN_SECONDS + 10;
/** The request in flight at `docker stop`: it ends near max_wait_time. */
const SLOW_SECONDS = 17;
/** `phpMemoryLimitMb`. */
const MEMORY_LIMIT_MB = 192;

/** How OpsCrew starts an app's container, short of its network. */
const HARDENED = [
  "--network=none",
  "--read-only",
  "--tmpfs=/tmp:mode=0700,uid=10001,gid=10001",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges",
  "--user=10001:10001",
  "--memory=4g",
  "--cpus=4",
];

/** Detection's facts for the example, with the front end {@link prepareContext} gives it. */
const FACTS: ProjectFacts = {
  name: "shop",
  languages: ["php"],
  packageManager: "npm",
  frameworks: [{ name: "laravel", path: "." }],
  appKind: "fullstack",
  platformExport: { platform: "none", evidence: [] },
  build: { buildCommand: "npm run build" },
  runtimeVersions: {},
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
};

/** The registry's token in the app's `.npmrc`. */
const NPM_TOKEN = fakeSecret("generic-password", "swoole-npm");

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];

// Each removal may take its own two minutes on a busy machine: past Vitest's 10 s for a hook.
afterAll(() => {
  for (const name of containers) docker(["rm", "-fv", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, THIRTY_MINUTES);

/** Docker's environment: this process's, without Git Bash's path conversion, and `extra`. */
const dockerEnv = (extra: Record<string, string> = {}) => ({
  ...process.env,
  MSYS_NO_PATHCONV: "1",
  MSYS2_ARG_CONV_EXCL: "*",
  ...extra,
});

/**
 * The build context: the example app with the fixture's files over it, its routes added, a front
 * end without packages whose build records that `.npmrc` holds a token, and
 * {@link COMPOSER_PACKAGES} in its composer.json and composer.lock (Composer resolves them in a
 * build of its own, which writes only those two files back).
 */
function prepareContext(): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-swoole-image-"));
  dirs.push(dir);
  const context = join(dir, "context");
  cpSync(LARAVEL_EXAMPLE, context, {
    recursive: true,
    filter: (src) => !/[\\/](vendor|node_modules)([\\/]|$)|[\\/]\.env$/.test(src),
  });
  cpSync(FIXTURE, context, { recursive: true });
  const web = join(context, "routes", "web.php");
  writeFileSync(web, `${readFileSync(web, "utf8")}\nrequire __DIR__.'/swoole-smoke.php';\n`);
  const saw = "grep -q _authToken=. .npmrc && echo yes > saw-token.txt";
  writeFileSync(
    join(context, "package.json"),
    JSON.stringify({ name: "shop", private: true, scripts: { build: saw } }),
  );
  writeFileSync(join(context, ".npmrc"), `//npm.example.com/:_authToken=${NPM_TOKEN}\n`);
  writeFileSync(join(context, ".dockerignore"), dockerignore(FACTS, true));

  const lock = join(dir, "lock");
  mkdirSync(lock);
  for (const file of ["composer.json", "composer.lock"]) {
    cpSync(join(context, file), join(lock, file));
  }
  writeFileSync(
    join(lock, "Dockerfile"),
    [
      `# syntax=${IMAGES.dockerfileSyntax.ref}`,
      `FROM ${IMAGES.composer.ref} AS lock`,
      "WORKDIR /app",
      "COPY composer.json composer.lock ./",
      `RUN composer require --no-install --no-scripts --no-plugins --no-interaction --no-progress --ignore-platform-reqs ${COMPOSER_PACKAGES.join(" ")}`,
      "FROM scratch",
      "COPY --from=lock /app/composer.json /app/composer.lock /",
      "",
    ].join("\n"),
  );
  const out = join(dir, "lock-out");
  docker(["build", "--quiet", "--output", `type=local,dest=${out}`, lock], {
    timeoutMs: THIRTY_MINUTES,
  });
  for (const file of ["composer.json", "composer.lock"]) {
    cpSync(join(out, file), join(context, file));
  }
  return context;
}

/** The extensions the app's Composer files require, as detect reads them (feature 027). */
function composerExtensions(app: string): string[] {
  const read = (file: string) => JSON.parse(readFileSync(join(app, file), "utf8"));
  const lock = read("composer.lock") as { packages: { require?: Record<string, string> }[] };
  const requires = [read("composer.json").require, ...lock.packages.map((p) => p.require)];
  const names = requires.flatMap((require) => Object.keys(require ?? {}));
  return [
    ...new Set(
      names.filter((n) => n.startsWith("ext-")).map((n) => n.slice("ext-".length).toLowerCase()),
    ),
  ].sort();
}

/** Builds `options`' image from `context` and returns its tag. */
function build(context: string, options: PhpSwooleOptions): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-swoole-dockerfile-"));
  dirs.push(dir);
  writeFileSync(join(dir, "Dockerfile"), renderPhpSwooleImage(options).dockerfile);
  const tag = `opscrew-swoole-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "--load", "-f", join(dir, "Dockerfile"), "-t", tag, context], {
    timeoutMs: THIRTY_MINUTES,
  });
  return tag;
}

/** `curl -sS` of `path` on the container's port 8080, from inside it, with `args`. */
function curl(name: string, path: string, args: string[] = []): string {
  return docker(["exec", name, "curl", "-sS", ...args, `http://127.0.0.1:8080${path}`]);
}

/** The container's output, stdout and stderr. */
function logs(name: string): string {
  const result = spawnSync("docker", ["logs", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout}${result.stderr}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the image hardened with `env` and a new APP_KEY, and waits until /health answers 200. */
async function start(tag: string, env: Readonly<Record<string, string>>): Promise<string> {
  const name = `opscrew-swoole-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const all = {
    ...env,
    APP_ENV: "production",
    APP_DEBUG: "false",
    LOG_CHANNEL: "stderr",
    SESSION_DRIVER: "array",
    CACHE_STORE: "array",
  };
  // The key from this process's environment, so it's on no command line.
  docker(
    [
      "run",
      "-d",
      "--name",
      name,
      ...HARDENED,
      "-e",
      "APP_KEY",
      ...Object.entries(all).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      tag,
    ],
    { env: dockerEnv({ APP_KEY: `base64:${randomBytes(32).toString("base64")}` }) },
  );
  const until = Date.now() + 180_000;
  for (;;) {
    try {
      if (curl(name, "/health", ["-o", "/dev/null", "-w", "%{http_code}"]) === "200") return name;
    } catch {
      // Not serving yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`/health never answered 200:\n${logs(name)}`);
    }
    await sleep(1000);
  }
}

/** `docker stop`s the container: its exit code, whether Docker killed it, and how long it took. */
function stop(name: string): { exitCode: number; killed: boolean; seconds: number } {
  const began = Date.now();
  docker(["stop", "-t", String(GRACE_SECONDS), name], { timeoutMs: 120_000 });
  const seconds = (Date.now() - began) / 1000;
  const [exitCode, oomKilled] = docker([
    "inspect",
    "-f",
    "{{.State.ExitCode}} {{.State.OOMKilled}}",
    name,
  ]).split(" ");
  expect(oomKilled).toBe("false");
  return { exitCode: Number(exitCode), killed: exitCode === "137", seconds };
}

const scan = (tag: string) =>
  scanPhpImage(localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 })), tag, "swoole");

/** What `smoke/hook-check.php` prints. */
interface HookCheck {
  extension: string;
  hookAll: boolean;
  nativeCurl: boolean;
  curl: {
    seconds: number;
    results: { body: string | false; status: number; error: string; handle: string }[];
  };
  stream: { seconds: number; results: { body: string | false; error: string | null }[] };
}

describe.skipIf(SKIP !== undefined)("the swoole image on Docker", () => {
  let context = "";

  beforeAll(() => {
    context = prepareContext();
  }, THIRTY_MINUTES);

  it.each(Object.keys(PHP_RUNTIME_IMAGES) as PhpMinor[])(
    "PHP %s's pinned CLI image on Alpine loads every module PHP_IMAGE_EXTENSIONS lists for it",
    (minor) => {
      const modules = docker(
        [
          "run",
          "--rm",
          "--network=none",
          "--memory=4g",
          "--cpus=4",
          PHP_RUNTIME_IMAGES[minor].cliAlpine.ref,
          "php",
          "-m",
        ],
        { timeoutMs: THIRTY_MINUTES },
      )
        .toLowerCase()
        .replace("zend opcache", "opcache")
        .split(/\r?\n/);
      expect(modules).toEqual(
        expect.arrayContaining([...PHP_IMAGE_EXTENSIONS[minor], "opcache", "posix"]),
      );
    },
    THIRTY_MINUTES,
  );

  const optionsFor = (extension: PhpSwooleExtension): PhpSwooleOptions => ({
    // The example locks Laravel 13, which needs PHP 8.4.
    build: {
      phpVersion: "8.4",
      phpSwooleExtension: extension,
      phpRequestTimeoutSeconds: DRAIN_SECONDS,
      phpMemoryLimitMb: MEMORY_LIMIT_MB,
    },
    arch: process.arch === "arm64" ? "arm64" : "amd64",
    facts: FACTS,
    extensions: composerExtensions(context),
    drainSeconds: DRAIN_SECONDS,
    npmTokenFiles: [".npmrc"],
  });

  it(
    "starts with the app's Composer scripts skipped, on a read-only /app",
    async () => {
      const options = optionsFor("swoole");
      options.build = { ...options.build, phpSkipPostAutoloadScripts: true };
      const tag = build(context, options);
      const ls = ["run", "--rm", "--network=none", "--entrypoint=/bin/ls", tag];
      expect(docker([...ls, "/app/bootstrap/cache"]).split("\n")).toEqual(
        expect.arrayContaining(["packages.php", "services.php"]),
      );
      const name = await start(tag, renderPhpSwooleImage(options).env);
      expect(JSON.parse(curl(name, "/smoke/info"))).toMatchObject({ uid: 10001, octane: true });
      expect(stop(name).exitCode).toBe(0);
    },
    THIRTY_MINUTES,
  );

  describe.each(["swoole", "openswoole"] as const)("with %s", (extension: PhpSwooleExtension) => {
    let tag = "";
    let options: PhpSwooleOptions;

    beforeAll(() => {
      options = optionsFor(extension);
      tag = build(context, options);
    }, THIRTY_MINUTES);

    it("takes the registry's token out once the front end is built", () => {
      const sh = ["run", "--rm", "--network=none", "--entrypoint=/bin/sh", tag, "-c"];
      expect(docker([...sh, "cat /app/saw-token.txt /app/.npmrc"])).toBe(
        "yes\n//npm.example.com/:_authToken=",
      );
      expect(docker([...sh, 'grep -rlF -e "$0" /app; true', NPM_TOKEN])).toBe("");
    });

    it("holds no compiler, and OpsCrew's image check finds nothing", async () => {
      expect(await scan(tag)).toEqual([]);
      const tools = docker([
        "run",
        "--rm",
        "--network=none",
        "--entrypoint=/bin/sh",
        tag,
        "-c",
        "for t in gcc g++ cc c++ clang make autoconf phpize; do command -v $t || true; done",
      ]);
      // phpize is PHP's own script, which the image keeps; it runs no compiler.
      expect(tools.split("\n").filter((line) => line !== "" && !line.endsWith("/phpize"))).toEqual(
        [],
      );
    });

    it(
      "serves Laravel through Octane hardened, sized, with OPcache, and Octane's state file holds the drain",
      async () => {
        const name = await start(tag, renderPhpSwooleImage(options).env);
        // 4 CPUs x 2, under (4096 - 224) / 80 MiB.
        expect(logs(name)).toContain("opscrew: PHP workers: 8,");
        expect(JSON.parse(curl(name, "/smoke/info"))).toEqual({
          uid: 10001,
          octane: true,
          memory_limit: `${MEMORY_LIMIT_MB}M`,
          opcache: true,
          validate_timestamps: "0",
          extensions: [extension, "pcntl", "posix"],
        });
        const ps = docker(["exec", name, "ps", "-o", "user,args"]).split("\n");
        // Swoole's master, manager and workers, each the app's user; no task worker.
        const server = ps.filter((line) => line.includes("swoole_http_server"));
        expect(server.filter((line) => /: worker process for /.test(line))).toHaveLength(8);
        expect(server.filter((line) => /task worker/.test(line))).toEqual([]);
        for (const line of server) expect(line.trim().split(/\s+/)[0]).toBe("10001");
        expect(ps.filter((line) => line.includes("octane:start"))).toEqual([]);

        const { state } = JSON.parse(
          docker(["exec", name, "cat", "/tmp/laravel/octane-server-state.json"]),
        );
        expect(
          docker(["exec", name, "stat", "-c", "%u %a", "/tmp/laravel/octane-server-state.json"]),
        ).toBe("10001 600");
        expect(state).toMatchObject({
          host: "0.0.0.0",
          port: 8080,
          workers: 8,
          taskWorkers: 0,
          maxRequests: 500,
          defaultServerOptions: {
            log_file: "/dev/stderr",
            max_wait_time: DRAIN_SECONDS,
            reload_async: false,
            task_worker_num: 0,
            worker_num: 8,
          },
          // The request timeout, over the app's config/octane.php, which turns it off.
          octaneConfig: { max_execution_time: DRAIN_SECONDS, tick: false },
        });
        expect(state.taskSecret).toEqual(expect.any(String));
        expect(stop(name).exitCode).toBe(0);
      },
      THIRTY_MINUTES,
    );

    it(
      "makes outgoing TLS requests from coroutines side by side under HOOK_ALL, curl through the native hook",
      async () => {
        const name = await start(tag, renderPhpSwooleImage(options).env);
        const check = JSON.parse(
          docker(["exec", name, "php", "/app/smoke/hook-check.php"], { timeoutMs: 120_000 }),
        ) as HookCheck;
        console.log(`${extension} hook check: ${JSON.stringify(check)}`);
        expect(check).toMatchObject({ extension, hookAll: true, nativeCurl: true });
        // Two requests of a second each, at once.
        expect(check.curl.seconds).toBeLessThan(1.8);
        expect(check.curl.results).toEqual([
          { body: "ok", status: 200, error: "", handle: "CurlHandle" },
          { body: "ok", status: 200, error: "", handle: "CurlHandle" },
        ]);
        // OpenSwoole's TLS streams need its pin's --enable-openssl.
        expect(check.stream.seconds).toBeLessThan(1.8);
        expect(check.stream.results).toEqual([
          { body: "ok", error: null },
          { body: "ok", error: null },
        ]);
        expect(stop(name).exitCode).toBe(0);
      },
      THIRTY_MINUTES,
    );

    it(
      "lets a request in flight at docker stop finish with 200 near max_wait_time, then exits 0",
      async () => {
        const name = await start(tag, renderPhpSwooleImage(options).env);
        const slow = new Promise<string>((resolve, reject) => {
          const exec = spawn(
            "docker",
            [
              "exec",
              name,
              "curl",
              "-sS",
              "-m",
              "60",
              "-w",
              "\n%{http_code}",
              `http://127.0.0.1:8080/smoke/slow?s=${SLOW_SECONDS}`,
            ],
            { env: dockerEnv() },
          );
          let out = "";
          exec.stdout.on("data", (chunk) => {
            out += chunk;
          });
          exec.stderr.on("data", (chunk) => {
            out += chunk;
          });
          exec.on("error", reject);
          exec.on("exit", () => resolve(out));
        });
        // Once the request runs, two seconds into it.
        const until = Date.now() + 30_000;
        while (
          spawnSync("docker", ["exec", name, "test", "-f", "/tmp/opscrew-smoke-slow-start"], {
            env: dockerEnv(),
          }).status !== 0
        ) {
          if (Date.now() > until) throw new Error(`The slow request never began:\n${logs(name)}`);
          await sleep(250);
        }
        await sleep(2000);
        const stopped = stop(name);
        const [body, status] = (await slow).trim().split("\n");
        console.log(
          `${extension}: slow request ${status} ${body}; exit ${stopped.exitCode} ${stopped.seconds.toFixed(1)} s after docker stop`,
        );
        expect(status).toBe("200");
        expect(JSON.parse(body as string).elapsed).toBeGreaterThanOrEqual(SLOW_SECONDS);
        expect(stopped).toMatchObject({ exitCode: 0, killed: false });
        // It ran until the request ended, 15 seconds after the stop.
        expect(stopped.seconds).toBeGreaterThanOrEqual(SLOW_SECONDS - 3);
        expect(stopped.seconds).toBeLessThan(GRACE_SECONDS);
      },
      THIRTY_MINUTES,
    );

    it(
      "stops when idle within the stop grace, Swoole after its whole max_wait_time",
      async () => {
        const name = await start(tag, renderPhpSwooleImage(options).env);
        const stopped = stop(name);
        console.log(
          `${extension}: idle, exit ${stopped.exitCode} ${stopped.seconds.toFixed(1)} s after docker stop`,
        );
        expect(stopped).toMatchObject({ exitCode: 0, killed: false });
        expect(stopped.seconds).toBeLessThan(GRACE_SECONDS);
        // phpSwooleRecreateWarning's premise: Swoole waits its max_wait_time with nothing in
        // flight, and OpenSwoole does not.
        if (extension === "swoole")
          expect(stopped.seconds).toBeGreaterThanOrEqual(DRAIN_SECONDS - 2);
        // The T8303b spike measured 6.5 to 14.6 s with a request in flight; idle, 0.2 s here.
        else expect(stopped.seconds).toBeLessThan(DRAIN_SECONDS - 5);
      },
      THIRTY_MINUTES,
    );
  });
});
