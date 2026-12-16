/**
 * The `php-fpm` image on Docker (T8306a): the plain-PHP fixture and the Laravel example app
 * (`examples/laravel-app`), each built from {@link renderPhpFpmImage}'s Dockerfile and started as
 * OpsCrew starts an app's container: uid 10001, every capability dropped, no-new-privileges, a
 * read-only file system with `/tmp` a 0700 tmpfs of uid 10001, and no network. Requests come from
 * inside the container (`docker exec … curl`), standing in for kamal-proxy on loopback.
 *
 * The app's build stages stand in for T8304a's shared Composer stage: the plain app's files as
 * they are; for Laravel, `composer install` and the Blade views compiled into
 * `/app/.laravel-views-prewarm`.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini, the PECL tarball and Laravel's Composer packages.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { type PhpFpmOptions, renderPhpFpmImage } from "./fpm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the php-fpm image smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PLAIN_FIXTURE = fileURLToPath(new URL("./__fixtures__/php-fpm-plain", import.meta.url));
const LARAVEL_EXAMPLE = fileURLToPath(new URL("../../../../examples/laravel-app", import.meta.url));

/**
 * kamal-proxy reaches the container on loopback here, and a made-up Caddy network sits in front of
 * it: a request with `X-Forwarded-For: <visitor>, 10.9.0.5` comes from the visitor.
 */
const TRUSTED = { caddy: ["10.9.0.0/16"], kamalProxy: ["127.0.0.0/8"] };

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

const containers: string[] = [];
const images: string[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const name of containers) docker(["rm", "-f", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Builds `options`' image from a copy of `app` and returns its tag. */
function build(app: string, options: PhpFpmOptions): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-php-fpm-image-"));
  dirs.push(dir);
  cpSync(app, join(dir, "context"), { recursive: true });
  const image = renderPhpFpmImage(options);
  writeFileSync(join(dir, "Dockerfile"), image.dockerfile);
  const tag = `opscrew-php-fpm-smoke-${randomBytes(4).toString("hex")}:test`;
  images.push(tag);
  docker(["build", "--quiet", "-f", join(dir, "Dockerfile"), "-t", tag, join(dir, "context")], {
    timeoutMs: THIRTY_MINUTES,
  });
  return tag;
}

/** Starts the image hardened with `env`, and waits until `path` answers 200 from inside. */
async function start(tag: string, env: Record<string, string>, path: string): Promise<string> {
  const name = `opscrew-php-fpm-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const vars = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  docker(["run", "-d", "--name", name, ...HARDENED, ...vars, tag]);
  const until = Date.now() + 120_000;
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

/** The container's output, stdout and stderr, in order. */
function logs(name: string): string {
  const result = spawnSync("docker", ["logs", name], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout}${result.stderr}`;
}

/** `docker stop`s the container (SIGTERM) and returns its exit code. */
function stop(name: string): number {
  docker(["stop", "-t", "60", name], { timeoutMs: 120_000 });
  return Number(docker(["inspect", "-f", "{{.State.ExitCode}}", name]));
}

const scan = (tag: string) =>
  scanPhpImage(localDocker(new NodeCommandRunner({ defaultTimeoutMs: 600_000 })), tag, "php-fpm");

describe.skipIf(SKIP !== undefined)("the php-fpm image on Docker", () => {
  it(
    "serves plain PHP hardened, as uid 10001, and drains a request in flight on SIGTERM",
    async () => {
      const options: PhpFpmOptions = {
        framework: "php",
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: "public",
        extensions: ["pdo_mysql", "redis"],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: (base) => ({
          lines: [`FROM ${base} AS opscrew-app`, "WORKDIR /app", "COPY . ."],
          stage: "opscrew-app",
        }),
      };
      const tag = build(PLAIN_FIXTURE, options);
      expect(await scan(tag)).toEqual([]);
      const name = await start(tag, renderPhpFpmImage(options).env, "/index.php");

      const info = JSON.parse(curl(name, "/"));
      expect(info).toEqual({
        uid: 10001,
        remote_addr: "127.0.0.1",
        https: null,
        memory_limit: "256M",
        max_execution_time: "60",
        display_errors: "",
        opcache: true,
        pdo_mysql: true,
        redis: true,
      });
      const forwarded = JSON.parse(
        curl(name, "/", [
          "-H",
          "X-Forwarded-For: 203.0.113.7, 10.9.0.5",
          "-H",
          "X-Forwarded-Proto: https",
        ]),
      );
      expect([forwarded.remote_addr, forwarded.https]).toEqual(["203.0.113.7", "on"]);
      // An address outside both trusted networks ends the walk: it can't be skipped over.
      const spoofed = JSON.parse(
        curl(name, "/", ["-H", "X-Forwarded-For: 203.0.113.7, 198.51.100.9"]),
      );
      expect(spoofed.remote_addr).toBe("198.51.100.9");

      const status = (path: string) => curl(name, path, ["-o", "/dev/null", "-w", "%{http_code}"]);
      expect(status("/style.css")).toBe("200");
      expect(status("/.hidden")).toBe("403");
      expect(status("/missing.php")).toBe("404");
      expect(status("/style.css/x.php")).toBe("404");
      expect(status("/src/info.php")).toBe("404");
      expect(curl(name, "/__fpm_ping")).toBe("pong");

      const ps = docker(["exec", name, "ps", "-o", "user,args"]).split("\n").slice(1);
      expect(ps.filter((line) => !/^\s*10001\s/.test(line))).toEqual([]);
      expect(ps.some((line) => line.includes("nginx -e /dev/stderr -g daemon off;"))).toBe(true);
      // pm = static with the sized count: 4 CPUs x 4, under (4096 - 224) / 80 MiB.
      expect(ps.filter((line) => line.includes("php-fpm: pool www"))).toHaveLength(16);
      expect(docker(["exec", name, "stat", "-c", "%u %a %F", "/tmp", "/tmp/php-fpm.sock"])).toBe(
        "10001 700 directory\n10001 600 socket",
      );
      expect(docker(["exec", name, "sh", "-c", "ls /usr/local/etc/php-fpm.d/*.conf"])).toBe(
        "/usr/local/etc/php-fpm.d/www.conf",
      );

      const slow = new Promise<string>((resolve, reject) => {
        const exec = spawn(
          "docker",
          ["exec", name, "curl", "-sS", "http://127.0.0.1:8080/slow.php?seconds=4"],
          {
            env: { ...process.env, MSYS_NO_PATHCONV: "1" },
          },
        );
        let out = "";
        exec.stdout.on("data", (chunk) => {
          out += chunk;
        });
        exec.on("error", reject);
        exec.on("exit", () => resolve(out));
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(stop(name)).toBe(0);
      expect(await slow).toBe("slow request done\n");
      expect(logs(name)).not.toMatch(/did not stop|stopped by itself/);
    },
    THIRTY_MINUTES,
  );

  it(
    "serves Laravel with its caches built at boot in /tmp/laravel, and stops with exit 0",
    async () => {
      const options: PhpFpmOptions = {
        framework: "laravel",
        // The example locks Laravel 13, which needs PHP 8.4.
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: "public",
        extensions: [],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: (base) => ({
          lines: [
            `FROM ${base} AS opscrew-app`,
            `COPY --from=${IMAGES.composer.ref} /usr/bin/composer /usr/bin/composer`,
            "RUN apk add --no-cache unzip",
            "WORKDIR /app",
            "COPY . .",
            "ENV COMPOSER_ALLOW_SUPERUSER=1",
            "RUN composer install --no-dev --no-interaction --no-progress --optimize-autoloader \\",
            "    && mkdir .laravel-views-prewarm \\",
            "    && VIEW_COMPILED_PATH=/app/.laravel-views-prewarm php artisan view:cache",
          ],
          stage: "opscrew-app",
        }),
      };
      const tag = build(LARAVEL_EXAMPLE, options);
      expect(await scan(tag)).toEqual([]);
      const name = await start(
        tag,
        {
          ...renderPhpFpmImage(options).env,
          APP_KEY: `base64:${randomBytes(32).toString("base64")}`,
          APP_ENV: "production",
          APP_DEBUG: "false",
          LOG_CHANNEL: "stderr",
          SESSION_DRIVER: "array",
          CACHE_STORE: "array",
        },
        "/health",
      );
      expect(curl(name, "/")).toContain("Laravel");
      expect(docker(["exec", name, "ls", "/tmp/laravel"]).split("\n")).toEqual(
        expect.arrayContaining(["config.php", "events.php", "routes.php", "views"]),
      );
      expect(logs(name)).toContain("opscrew: PHP workers: 16");
      expect(stop(name)).toBe(0);
    },
    THIRTY_MINUTES,
  );
});
