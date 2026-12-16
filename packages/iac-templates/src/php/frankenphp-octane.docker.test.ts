/**
 * The `frankenphp-octane` image on Docker (T8305): the Laravel example app (`examples/laravel-app`)
 * with the pinned Laravel Octane added, built from {@link renderFrankenPhpOctaneImage}'s Dockerfile
 * and started as OpsCrew starts an app's container: uid 10001, every capability dropped,
 * no-new-privileges, a read-only file system with `/tmp` a 0700 tmpfs of uid 10001, and no network.
 * Requests come from inside the container (`docker exec … curl`), standing in for kamal-proxy.
 *
 * Octane is added as the T8303b drain-gate harness adds it: Composer requires the pinned release
 * (and the packages it pulls in, each pinned) in a throwaway build that writes only the app's new
 * `composer.json` and `composer.lock`, with no package already locked changing. The test checks
 * the image scans clean, serves from FrankenPHP's Octane workers with the sized worker count and
 * `memory_limit`, and finishes a request in flight when `docker stop` sends SIGTERM: the request
 * completes with 200 and the container exits 0, not killed.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini, the PECL tarball and the app's Composer packages.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { IMAGES, PHP_RUNTIME_IMAGES, type PhpMinor } from "../pins";
import { OCTANE_COMPOSER_PACKAGES } from "./__fixtures__/octane-packages";
import { PHP_IMAGE_EXTENSIONS } from "./extensions";
import { type FrankenPhpOctaneOptions, renderFrankenPhpOctaneImage } from "./frankenphp-octane";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the frankenphp-octane image smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const LARAVEL_EXAMPLE = fileURLToPath(new URL("../../../../examples/laravel-app", import.meta.url));
const ROUTES = fileURLToPath(
  new URL("./__fixtures__/frankenphp-octane/routes.php", import.meta.url),
);

/**
 * What Composer adds to examples/laravel-app for FrankenPHP: Octane and the packages it pulls in,
 * at the shared Octane pins (FrankenPHP needs none of RoadRunner's).
 */
const OCTANE_PACKAGES: Record<string, string> = Object.fromEntries(
  OCTANE_COMPOSER_PACKAGES.map((pin) => pin.split(":") as [string, string]).filter(([name]) =>
    ["laravel/octane", "laminas/laminas-diactoros", "symfony/psr-http-message-bridge"].includes(
      name,
    ),
  ),
);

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

/** The sized workers in a 4-CPU, 4 GiB container: min(4 x 2, (4096 - 256) / 96). */
const SIZED_WORKERS = 8;

/** The container's stop grace in the test, as `stop_grace_period` bounds the drain. */
const GRACE_SECONDS = 40;

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Detection's facts for examples/laravel-app, without its front end (no Vite build here). */
const FACTS: ProjectFacts = {
  name: "laravel-app",
  languages: ["php"],
  packageManager: "none",
  frameworks: [{ name: "laravel", path: "." }],
  appKind: "fullstack",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: {},
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
};

type Lock = { packages: { name: string; version: string; require?: Record<string, string> }[] };

/**
 * The app's `composer.json` and `composer.lock` with {@link OCTANE_PACKAGES} required, from a
 * throwaway build on the pinned PHP 8.4 image (examples/laravel-app requires PHP ^8.4).
 */
function requireOctane(dir: string): { json: string; lock: string } {
  const context = join(dir, "require");
  mkdirSync(context);
  for (const file of ["composer.json", "composer.lock"]) {
    cpSync(join(LARAVEL_EXAMPLE, file), join(context, file));
  }
  const packages = Object.entries(OCTANE_PACKAGES).map(([name, version]) => `${name}:${version}`);
  writeFileSync(
    join(context, "Dockerfile"),
    [
      `# syntax=${IMAGES.dockerfileSyntax.ref}`,
      `FROM ${PHP_RUNTIME_IMAGES["8.4"].cliDebian.ref} AS lock`,
      `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/local/bin/composer`,
      "WORKDIR /app",
      "COPY composer.json composer.lock ./",
      `RUN COMPOSER_ALLOW_SUPERUSER=1 composer require --no-install --no-scripts --no-progress --no-interaction ${packages.join(" ")}`,
      "FROM scratch",
      "COPY --from=lock /app/composer.json /app/composer.lock /",
      "",
    ].join("\n"),
  );
  const out = join(dir, "required");
  docker(["build", "--quiet", "--output", `type=local,dest=${out}`, context], {
    timeoutMs: THIRTY_MINUTES,
  });
  return {
    json: readFileSync(join(out, "composer.json"), "utf8"),
    lock: readFileSync(join(out, "composer.lock"), "utf8"),
  };
}

/** The `ext-*` requirements of the app's Composer files, as detect reads them (feature 027). */
function composerExtensions(json: string, lock: string): string[] {
  const requires = [
    (JSON.parse(json) as { require?: Record<string, string> }).require,
    ...(JSON.parse(lock) as Lock).packages.map((p) => p.require),
  ];
  const names = requires.flatMap((require) => Object.keys(require ?? {}));
  return [
    ...new Set(
      names.filter((n) => n.startsWith("ext-")).map((n) => n.slice("ext-".length).toLowerCase()),
    ),
  ].sort();
}

/** Starts the image hardened with `env` and waits until `/health` answers 200 from inside. */
async function start(tag: string, env: Record<string, string>, appKey: string): Promise<string> {
  const name = `opscrew-frankenphp-octane-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const vars = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  // APP_KEY from this process's environment, so it is not on a command line.
  docker(["run", "-d", "--name", name, ...HARDENED, "-e", "APP_KEY", ...vars, tag], {
    env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", APP_KEY: appKey },
  });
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
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** `curl -sS` of `path` on the container's port 8080, from inside it, with `args`. */
function curl(name: string, path: string, args: string[] = []): string {
  return docker(["exec", name, "curl", "-sS", ...args, `http://127.0.0.1:8080${path}`]);
}

/** `curl` of `path` from inside the container, in the background: its output once it exits. */
function curlLater(name: string, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const exec = spawn("docker", ["exec", name, "curl", "-sS", `http://127.0.0.1:8080${path}`], {
      env: { ...process.env, MSYS_NO_PATHCONV: "1" },
    });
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
}

/** The container's output, stdout and stderr, in order. */
function logs(name: string): string {
  const result = spawnSync("docker", ["logs", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout}${result.stderr}`;
}

/** The container's processes, `pid ppid uid args`, read from /proc (the image has no ps). */
function processes(name: string): string[] {
  const field = (key: string) => `$(awk '/^${key}:/{print $2}' "$d/status")`;
  const script = `for d in /proc/[0-9]*; do [ -r "$d/status" ] || continue; c=$(tr '\\0' ' ' < "$d/cmdline" 2>/dev/null); [ -n "$c" ] || continue; echo "${field("Pid")} ${field("PPid")} ${field("Uid")} $c"; done`;
  return docker(["exec", name, "sh", "-c", script])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/ (sh -c|awk|tr) /.test(line));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const scan = (tag: string) =>
  scanPhpImage(
    localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 })),
    tag,
    "frankenphp-octane",
  );

describe.skipIf(SKIP !== undefined)("the frankenphp-octane image on Docker", () => {
  it.each(Object.keys(PHP_RUNTIME_IMAGES) as PhpMinor[])(
    "PHP %s's pinned FrankenPHP image loads every module PHP_IMAGE_EXTENSIONS lists for it",
    (minor) => {
      const modules = docker(
        [
          "run",
          "--rm",
          "--network=none",
          "--memory=4g",
          "--cpus=4",
          "--entrypoint=php",
          PHP_RUNTIME_IMAGES[minor].frankenphp.ref,
          "-m",
        ],
        { timeoutMs: THIRTY_MINUTES },
      )
        .toLowerCase()
        .replace("zend opcache", "opcache")
        .split(/\r?\n/);
      expect(modules).toEqual(expect.arrayContaining([...PHP_IMAGE_EXTENSIONS[minor]]));
    },
    THIRTY_MINUTES,
  );

  it(
    "serves Laravel from Octane's FrankenPHP workers, hardened and offline, and drains a request in flight on SIGTERM",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "opscrew-frankenphp-octane-image-"));
      dirs.push(dir);
      const { json, lock } = requireOctane(dir);
      // Composer added Octane and only the packages it pulls in, changing no locked one.
      const before = (
        JSON.parse(readFileSync(join(LARAVEL_EXAMPLE, "composer.lock"), "utf8")) as Lock
      ).packages;
      const after = new Map((JSON.parse(lock) as Lock).packages.map((p) => [p.name, p.version]));
      for (const { name, version } of before) expect(after.get(name), name).toBe(version);
      const added = [...after].filter(([name]) => !before.some((p) => p.name === name));
      expect(Object.fromEntries(added.map(([n, v]) => [n, v.replace(/^v/, "")]))).toEqual(
        OCTANE_PACKAGES,
      );

      const context = join(dir, "context");
      cpSync(LARAVEL_EXAMPLE, context, {
        recursive: true,
        filter: (src) => !/[\\/](vendor|node_modules)([\\/]|$)|[\\/]\.env$/.test(src),
      });
      writeFileSync(join(context, "composer.json"), json);
      writeFileSync(join(context, "composer.lock"), lock);
      cpSync(ROUTES, join(context, "routes", "opscrew.php"));
      appendFileSync(join(context, "routes", "web.php"), "\nrequire __DIR__.'/opscrew.php';\n");

      const options: FrankenPhpOctaneOptions = {
        // The example locks Laravel 13, which needs PHP 8.4.
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        facts: FACTS,
        // The app's own, all in the pinned image, and redis, a PECL build on FrankenPHP's ZTS PHP.
        extensions: [...composerExtensions(json, lock), "redis"],
      };
      const image = renderFrankenPhpOctaneImage(options);
      writeFileSync(join(context, "Dockerfile"), image.dockerfile);
      writeFileSync(join(context, ".dockerignore"), image.dockerignore);
      const tag = `opscrew-frankenphp-octane-smoke-${randomBytes(4).toString("hex")}:test`;
      images.push(tag);
      docker(["build", "--quiet", "-f", join(context, "Dockerfile"), "-t", tag, context], {
        timeoutMs: THIRTY_MINUTES,
      });
      expect(await scan(tag)).toEqual([]);

      const appKey = `base64:${randomBytes(32).toString("base64")}`;
      const name = await start(
        tag,
        {
          ...image.env,
          APP_ENV: "production",
          APP_DEBUG: "false",
          LOG_CHANNEL: "stderr",
          SESSION_DRIVER: "array",
          CACHE_STORE: "array",
        },
        appKey,
      );

      // Caddy's admin API is off: nothing listens on its default port, 2019.
      const admin = spawnSync(
        "docker",
        ["exec", name, "curl", "-sS", "-o", "/dev/null", "http://127.0.0.1:2019/config/"],
        { encoding: "utf8" },
      );
      expect(admin.status).not.toBe(0);
      expect(admin.stderr).toMatch(/Failed to connect/);

      // FrankenPHP, started directly, is tini's one child; everything runs as uid 10001.
      const ps = processes(name);
      expect(ps.find((line) => line.startsWith("1 "))).toMatch(
        /^1 0 10001 \/usr\/local\/bin\/tini -- \/usr\/local\/bin\/opscrew-entrypoint\.sh$/,
      );
      const children = ps.filter((line) => line.split(" ")[1] === "1");
      expect(children).toHaveLength(1);
      expect(children[0]).toMatch(
        /^\d+ 1 10001 frankenphp run --config \/etc\/frankenphp\/Caddyfile$/,
      );
      expect(ps.filter((line) => line.split(" ")[2] !== "10001")).toEqual([]);
      // The web command sets LARAVEL_OCTANE (env execs FrankenPHP); the image's environment, which a
      // queue worker or docker exec gets, doesn't.
      const server = (children[0] as string).split(" ")[0] as string;
      expect(
        docker(["exec", name, "sh", "-c", `tr '\\0' '\\n' < /proc/${server}/environ`]).split("\n"),
      ).toContain("LARAVEL_OCTANE=1");
      expect(spawnSync("docker", ["exec", name, "printenv", "LARAVEL_OCTANE"]).status).toBe(1);

      // Octane's worker, with the sizer's memory_limit and the request timeout.
      expect(JSON.parse(curl(name, "/opscrew/info"))).toEqual({
        uid: 10001,
        sapi: "frankenphp",
        worker: true,
        octane: "1",
        memory_limit: "256M",
        max_execution_time: "60",
        opcache: true,
        pcntl: true,
        posix: true,
        redis: true,
      });
      expect(curl(name, "/")).toContain("Laravel");
      const output = logs(name);
      expect(output).toContain(
        `opscrew: PHP workers: ${SIZED_WORKERS}, sized by min(4 x 2, (4096 - 256) / 96)`,
      );
      // FrankenPHP starts a thread for each sized worker, and raises its threads to fit them.
      const started = output.split("\n").find((line) => line.includes('"FrankenPHP started'));
      expect(started, output).toBeDefined();
      const threads = JSON.parse(started ?? "{}") as {
        worker_threads?: number;
        total_threads?: number;
      };
      expect(threads.worker_threads).toBe(SIZED_WORKERS);
      expect(threads.total_threads).toBeGreaterThanOrEqual(SIZED_WORKERS);
      expect(docker(["exec", name, "ls", "/tmp/laravel"]).split("\n")).toEqual(
        expect.arrayContaining(["config.php", "events.php", "routes.php", "views"]),
      );

      // The sized workers serve requests side by side: of one more request than workers, sent at
      // once, the last starts only when a worker is free.
      const burst = docker([
        "exec",
        name,
        "sh",
        "-c",
        `for i in $(seq ${SIZED_WORKERS + 1}); do curl -sS -w '\\n' 'http://127.0.0.1:8080/opscrew/sleep?s=3' & sleep 0.1; done; wait`,
      ]);
      const starts = burst
        .split(/\r?\n/)
        .filter((line) => line.startsWith("{"))
        .map((line) => (JSON.parse(line) as { started: number }).started)
        .sort((a, b) => a - b);
      expect(starts).toHaveLength(SIZED_WORKERS + 1);
      const first = starts[0] as number;
      expect((starts[SIZED_WORKERS - 1] as number) - first).toBeLessThan(2.5);
      expect((starts[SIZED_WORKERS] as number) - first).toBeGreaterThanOrEqual(2.5);

      // The drain: a 6 s request is in flight when docker stop sends SIGTERM.
      docker(["exec", name, "rm", "-f", "/tmp/opscrew-sleep-start"]);
      const slow = curlLater(name, "/opscrew/sleep?s=6");
      const inFlight = Date.now() + 10_000;
      while (
        spawnSync("docker", ["exec", name, "test", "-f", "/tmp/opscrew-sleep-start"]).status !== 0
      ) {
        if (Date.now() > inFlight) throw new Error("The slow request never started.");
        await sleep(200);
      }
      const stopped = Date.now();
      const stop = new Promise<void>((resolve, reject) => {
        const exec = spawn("docker", ["stop", "-t", String(GRACE_SECONDS), name]);
        exec.on("error", reject);
        exec.on("exit", () => resolve());
      });
      await sleep(1000);
      // Once SIGTERM has arrived, FrankenPHP takes no new connection.
      const probe = spawnSync(
        "docker",
        ["exec", name, "curl", "-sS", "-o", "/dev/null", "http://127.0.0.1:8080/health"],
        { encoding: "utf8" },
      );
      expect(probe.status).not.toBe(0);
      expect(probe.stderr).toMatch(/Failed to connect/);
      const done = JSON.parse(await slow) as { elapsed: number; interrupted: number };
      await stop;
      expect(done.elapsed).toBeGreaterThanOrEqual(6);
      expect(done.interrupted).toBe(0);
      expect(Date.now() - stopped).toBeLessThan(GRACE_SECONDS * 1000);
      // Exit 0: FrankenPHP stopped by itself, not by Docker's SIGKILL at the end of the grace.
      expect(docker(["inspect", "-f", "{{.State.ExitCode}} {{.State.OOMKilled}}", name])).toBe(
        "0 false",
      );
      expect(logs(name)).not.toContain(appKey);
    },
    THIRTY_MINUTES,
  );
});
