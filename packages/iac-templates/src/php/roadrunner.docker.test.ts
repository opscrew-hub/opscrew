/**
 * The `roadrunner` image on Docker (T8308): Laravel Octane on RoadRunner (`examples/laravel-app`
 * with the pinned Octane and RoadRunner PSR-7 packages added, as the T8303b spike did) and a
 * standalone RoadRunner app (`__fixtures__/roadrunner-standalone`, its own `.rr.yaml` and worker),
 * each built from {@link renderPhpRoadRunnerImage}'s Dockerfile, with the shared Composer build
 * stage and OpsCrew's `.dockerignore`, and started as OpsCrew starts an app's container: uid 10001,
 * every capability dropped, no-new-privileges, a read-only file system with `/tmp` a 0700 tmpfs of
 * uid 10001, and no network. Requests come from inside the container (`docker exec … curl`),
 * standing in for kamal-proxy on loopback.
 *
 * The Octane case holds a request in flight past RoadRunner's 60 s pool default when the container
 * stops, with a longer drain, and checks it completes with 200 and the container exits 0 before
 * Docker's stop grace runs out. Built again with the app's Composer scripts skipped, it starts too:
 * the image has the package and provider lists Laravel would write to `/app`. The standalone case's front end is built with a registry's token in
 * `.npmrc`, which the image doesn't have.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini and the apps' Composer packages.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { dockerignore } from "../docker";
import { IMAGES } from "../pins";
import { OCTANE_COMPOSER_PACKAGES } from "./__fixtures__/octane-packages";
import { type PhpRoadRunnerOptions, renderPhpRoadRunnerImage } from "./roadrunner";
import { PHP_STOP_BUFFER_SECONDS } from "./server";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the RoadRunner image smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const LARAVEL_EXAMPLE = fileURLToPath(new URL("../../../../examples/laravel-app", import.meta.url));
const SPIKE = fileURLToPath(new URL("./__fixtures__/octane-drain", import.meta.url));
const STANDALONE = fileURLToPath(new URL("./__fixtures__/roadrunner-standalone", import.meta.url));
const ARCH = process.arch === "arm64" ? "arm64" : "amd64";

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

/** The sizer's count in that container: min(4 CPUs x 2, (4096 - 96) / 128 MiB). */
const SIZED_WORKERS = 8;

/** A request past RoadRunner's 60 s pool default (`destroy_timeout`), within a longer drain. */
const SLOW_SECONDS = 70;
const DRAIN_SECONDS = 90;
const STOP_GRACE_SECONDS = DRAIN_SECONDS + PHP_STOP_BUFFER_SECONDS;

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const name of containers) docker(["rm", "-f", "-v", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function facts(frameworks: ProjectFacts["frameworks"]): ProjectFacts {
  return {
    name: "app",
    languages: ["php"],
    packageManager: "none",
    frameworks,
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
}

/** A copy of `app` to build from, without its installed packages or `.env`. */
function context(app: string): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-roadrunner-image-"));
  dirs.push(dir);
  const ctx = join(dir, "context");
  cpSync(app, ctx, {
    recursive: true,
    filter: (src) => !/[\\/](vendor|node_modules)([\\/]|$)|[\\/]\.env$/.test(src),
  });
  return ctx;
}

/** composer.lock's packages, by name, with their versions. */
function lockedPackages(ctx: string): Record<string, string> {
  const lock = JSON.parse(readFileSync(join(ctx, "composer.lock"), "utf8")) as {
    packages: { name: string; version: string }[];
  };
  return Object.fromEntries(lock.packages.map((p) => [p.name, p.version]));
}

/**
 * The extensions the app's Composer files require for a release, as detect reads them:
 * `composer.json`'s `require` and every package of `composer.lock`'s `packages`.
 */
function composerExtensions(ctx: string): string[] {
  const read = (file: string) => JSON.parse(readFileSync(join(ctx, file), "utf8"));
  const lock = read("composer.lock") as { packages: { require?: Record<string, string> }[] };
  const requires = [read("composer.json").require, ...lock.packages.map((p) => p.require)];
  const names = requires.flatMap((require) => Object.keys(require ?? {}));
  return [
    ...new Set(
      names.filter((n) => n.startsWith("ext-")).map((n) => n.slice("ext-".length).toLowerCase()),
    ),
  ].sort();
}

/** Builds `options`' image in `ctx`, with OpsCrew's `.dockerignore`, and returns its tag. */
function build(ctx: string, options: PhpRoadRunnerOptions): string {
  writeFileSync(join(ctx, ".dockerignore"), dockerignore(options.facts, true));
  const dockerfile = join(ctx, "..", "Dockerfile");
  writeFileSync(dockerfile, renderPhpRoadRunnerImage(options).dockerfile);
  const tag = `opscrew-roadrunner-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-f", dockerfile, "-t", tag, ctx], { timeoutMs: THIRTY_MINUTES });
  return tag;
}

/** Starts the image hardened with `env`, and waits until `path` answers 200 from inside. */
async function start(tag: string, env: Record<string, string>, path: string): Promise<string> {
  const name = `opscrew-roadrunner-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const vars = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  docker(["run", "-d", "--name", name, ...HARDENED, ...vars, tag]);
  const until = Date.now() + 180_000;
  for (;;) {
    try {
      if (curl(name, path, ["-o", "/dev/null", "-w", "%{http_code}"]) === "200") return name;
    } catch {
      // Not serving yet.
    }
    if (docker(["inspect", "-f", "{{.State.Running}}", name]) !== "true" || Date.now() > until) {
      throw new Error(`${path} never answered 200:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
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

/** How many of the container's processes run a command line matching `pattern` (a grep regex). */
function processes(name: string, pattern: string): number {
  return Number(
    docker(["exec", name, "sh", "-c", `grep -l '${pattern}' /proc/[0-9]*/cmdline | wc -l`]),
  );
}

/** `docker stop`s the container with the stop grace; its exit code and how long the stop took. */
function stop(name: string): { exitCode: number; seconds: number } {
  const started = Date.now();
  docker(["stop", "-t", String(STOP_GRACE_SECONDS), name], { timeoutMs: 300_000 });
  const seconds = (Date.now() - started) / 1000;
  return { exitCode: Number(docker(["inspect", "-f", "{{.State.ExitCode}}", name])), seconds };
}

/** A request from inside the container, left running: its body and status, `<body> <status>`. */
function inFlight(name: string, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const exec = spawn(
      "docker",
      ["exec", name, "curl", "-sS", "-w", " %{http_code}", `http://127.0.0.1:8080${path}`],
      { env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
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
}

const scan = (tag: string) =>
  scanPhpImage(
    localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 })),
    tag,
    "roadrunner",
  );

describe.skipIf(SKIP !== undefined)("the roadrunner image on Docker", () => {
  it(
    "serves Laravel Octane hardened through rr serve, and drains a request past 60 s on SIGTERM",
    async () => {
      const ctx = context(LARAVEL_EXAMPLE);
      cpSync(join(SPIKE, "spike-routes.php"), join(ctx, "routes", "spike.php"));
      // The app's config/octane.php reads OCTANE_STATE_FILE, as Octane 2.18 and later publish it.
      cpSync(join(SPIKE, "octane.php"), join(ctx, "config", "octane.php"));
      const web = join(ctx, "routes", "web.php");
      writeFileSync(web, `${readFileSync(web, "utf8")}\nrequire __DIR__.'/spike.php';\n`);
      docker(
        [
          "run",
          "--rm",
          "--memory=4g",
          "--cpus=4",
          "-v",
          `${ctx}:/app`,
          "-w",
          "/app",
          IMAGES.composer.ref,
          "composer",
          "require",
          "--no-install",
          "--no-scripts",
          "--no-progress",
          "--update-no-dev",
          "--ignore-platform-req=ext-sockets",
          "--ignore-platform-req=ext-pcntl",
          ...OCTANE_COMPOSER_PACKAGES,
        ],
        { timeoutMs: THIRTY_MINUTES },
      );
      const options: PhpRoadRunnerOptions = {
        framework: "laravel",
        // The example locks Laravel 13, which needs PHP 8.4.
        build: { phpVersion: "8.4", phpRequestTimeoutSeconds: DRAIN_SECONDS },
        arch: ARCH,
        extensions: composerExtensions(ctx),
        drainSeconds: DRAIN_SECONDS,
        roadrunner: { binary: false, packages: lockedPackages(ctx) },
        facts: facts([{ name: "laravel", path: "." }]),
      };
      const image = renderPhpRoadRunnerImage(options);
      expect(image.warnings).toEqual([]);
      const tag = build(ctx, options);
      expect(await scan(tag)).toEqual([]);

      const env = {
        ...image.env,
        APP_KEY: `base64:${randomBytes(32).toString("base64")}`,
        APP_ENV: "production",
        APP_DEBUG: "false",
        LOG_CHANNEL: "stderr",
        SESSION_DRIVER: "array",
        CACHE_STORE: "array",
      };
      const name = await start(tag, env, "/spike/fast");
      expect(JSON.parse(curl(name, "/spike/info"))).toEqual({
        uid: 10001,
        memory_limit: "256M",
        opcache_cli: true,
        opcache_mb: "64",
        pcntl: true,
      });
      expect(logs(name)).toContain(`opscrew: PHP workers: ${SIZED_WORKERS},`);
      expect(processes(name, "roadrunner[-]worker")).toBe(SIZED_WORKERS);
      expect(docker(["exec", name, "sh", "-c", "command -v rr && rr --version"])).toMatch(
        /^\/usr\/local\/bin\/rr\n.*2025\.1\.15/,
      );
      expect(docker(["exec", name, "ls", "/tmp/laravel"]).split("\n")).toEqual(
        expect.arrayContaining(["config.php", "events.php", "routes.php", "views"]),
      );
      // public/ is served by RoadRunner's static middleware, but never a PHP file's source.
      expect(curl(name, "/robots.txt")).toContain("User-agent");
      expect(curl(name, "/index.php")).not.toContain("<?php");

      const slow = inFlight(name, `/spike/slow?s=${SLOW_SECONDS}`);
      const until = Date.now() + 30_000;
      while (
        spawnSync("docker", ["exec", name, "test", "-f", "/tmp/opscrew-spike-slow-start"])
          .status !== 0
      ) {
        if (Date.now() > until) throw new Error(`The slow request never started:\n${logs(name)}`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const stopped = stop(name);
      const reply = await slow;
      expect(reply).toMatch(/"ok":true.* 200$/);
      expect(Number(/"elapsed":([\d.]+)/.exec(reply)?.[1])).toBeGreaterThanOrEqual(SLOW_SECONDS);
      // RoadRunner exited by itself, 0, before Docker's SIGKILL at the stop grace.
      expect(stopped.exitCode).toBe(0);
      expect(stopped.seconds).toBeLessThan(STOP_GRACE_SECONDS);
      expect(stopped.seconds).toBeGreaterThan(SLOW_SECONDS - 10);

      // With the app's Composer scripts skipped, the image still has the lists Laravel would
      // otherwise write to the read-only /app when it boots.
      const skipped = build(ctx, {
        ...options,
        build: { ...options.build, phpSkipPostAutoloadScripts: true },
      });
      const ls = ["run", "--rm", "--network=none", "--entrypoint=/bin/ls", skipped];
      expect(docker([...ls, "/app/bootstrap/cache"]).split("\n")).toEqual(
        expect.arrayContaining(["packages.php", "services.php"]),
      );
      const again = await start(skipped, env, "/spike/fast");
      expect(JSON.parse(curl(again, "/spike/info"))).toMatchObject({ uid: 10001 });
      expect(stop(again).exitCode).toBe(0);
    },
    THIRTY_MINUTES,
  );

  it(
    "serves a standalone app through its own worker, with no artisan step, and stops with exit 0",
    async () => {
      const ctx = context(STANDALONE);
      const token = fakeSecret("generic-password", "rr-npm");
      const saw = "grep -q _authToken=. .npmrc && echo yes > saw-token.txt";
      writeFileSync(
        join(ctx, "package.json"),
        JSON.stringify({ name: "app", private: true, scripts: { build: saw } }),
      );
      writeFileSync(join(ctx, ".npmrc"), `//npm.example.com/:_authToken=${token}\n`);
      const options: PhpRoadRunnerOptions = {
        framework: "php",
        build: { phpVersion: "8.4" },
        arch: ARCH,
        extensions: composerExtensions(ctx),
        drainSeconds: 60,
        roadrunner: {
          config: readFileSync(join(ctx, ".rr.yaml"), "utf8"),
          binary: false,
          packages: lockedPackages(ctx),
        },
        facts: {
          ...facts([]),
          packageManager: "npm",
          build: { buildCommand: "npm run build" },
        },
        npmTokenFiles: [".npmrc"],
      };
      const image = renderPhpRoadRunnerImage(options);
      expect(image.warnings).toEqual([]);
      const tag = build(ctx, options);
      expect(await scan(tag)).toEqual([]);
      const sh = ["run", "--rm", "--network=none", "--entrypoint=/bin/sh", tag, "-c"];
      expect(docker([...sh, "cat /app/saw-token.txt /app/.npmrc"])).toBe(
        "yes\n//npm.example.com/:_authToken=",
      );
      expect(docker([...sh, 'grep -rlF -e "$0" /app; true', token])).toBe("");
      const name = await start(tag, image.env, "/");
      expect(JSON.parse(curl(name, "/"))).toEqual({
        uid: 10001,
        memory_limit: "256M",
        opcache_cli: true,
        opcache_mb: "64",
        pcntl: false,
        path: "/",
      });
      // The sized count, not the app's own num_workers.
      expect(processes(name, "worker[.]php")).toBe(SIZED_WORKERS);
      expect(docker(["exec", name, "sh", "-c", "ls /app/artisan 2>&1 || true"])).toMatch(
        /No such file/,
      );
      expect(logs(name)).not.toContain("artisan");
      expect(JSON.parse(curl(name, "/slow?s=2"))).toMatchObject({ elapsed: expect.any(Number) });
      expect(stop(name).exitCode).toBe(0);
    },
    THIRTY_MINUTES,
  );
});
