/**
 * The `php-fpm` image on Docker (T8306a): the plain-PHP fixture and the Laravel example app
 * (`examples/laravel-app`), each built from {@link renderPhpFpmImage}'s Dockerfile and started as
 * OpsCrew starts an app's container: uid 10001, every capability dropped, no-new-privileges, a
 * read-only file system with `/tmp` a 0700 tmpfs of uid 10001, and no network. Requests come from
 * inside the container (`docker exec … curl`), standing in for kamal-proxy on loopback.
 *
 * The app's build stages stand in for T8304a's shared Composer stage: the plain app's files as
 * they are; for Laravel, `composer install` and the Blade views compiled into
 * `/app/.laravel-views-prewarm`, with the extensions its Composer files require.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini, the PECL tarball and Laravel's Composer packages.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeCommandRunner } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { IMAGES, PHP_RUNTIME_IMAGES, type PhpMinor } from "../pins";
import { PHP_IMAGE_EXTENSIONS } from "./extensions";
import { PHP_POST_MAX_MB, type PhpFpmOptions, phpFpmSymfonyStages, renderPhpFpmImage } from "./fpm";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping the php-fpm image smoke tests: ${SKIP}.`);

const THIRTY_MINUTES = 1_800_000;
const PLAIN_FIXTURE = fileURLToPath(new URL("./__fixtures__/php-fpm-plain", import.meta.url));
/**
 * A Composer auth.json with no credentials, mounted at the plain app's `public/auth.json` when it
 * starts, for nginx to refuse: the image itself holds none, so its scan finds nothing.
 */
const AUTH_FIXTURE = fileURLToPath(new URL("./__fixtures__/php-fpm-auth.json", import.meta.url));
const LARAVEL_EXAMPLE = fileURLToPath(new URL("../../../../examples/laravel-app", import.meta.url));
/**
 * A Symfony 7.4 skeleton with AssetMapper, a bundle whose public assets assets:install copies, and
 * a controller that reports the kernel's environment, folders, secret (as its SHA-256) and
 * DEFAULT_URI.
 */
const SYMFONY_FIXTURE = fileURLToPath(new URL("./__fixtures__/php-fpm-symfony", import.meta.url));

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

/**
 * Starts the image hardened with `env` and `docker run`'s further `args`, and waits until `path`
 * answers 200 from inside.
 */
async function start(
  tag: string,
  env: Record<string, string>,
  path: string,
  args: string[] = [],
): Promise<string> {
  const name = `opscrew-php-fpm-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const vars = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  docker(["run", "-d", "--name", name, ...HARDENED, ...vars, ...args, tag]);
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

/** A form upload of `bytes` zero bytes to /upload.php, from inside: `<status> <body>`. */
function upload(name: string, bytes: number): string {
  const file = "/tmp/opscrew-upload";
  return docker([
    "exec",
    name,
    "sh",
    "-c",
    `head -c ${bytes} /dev/zero > ${file}; curl -sS -o ${file}.out -w '%{http_code}' -F upload=@${file} http://127.0.0.1:8080/upload.php; printf ' '; cat ${file}.out; rm -f ${file} ${file}.out`,
  ]);
}

/**
 * The extensions an app's Composer files require for a release, as detect reads them (feature
 * 027): `composer.json`'s `require` and every package of `composer.lock`'s `packages`.
 */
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

/** Detection's facts for the Symfony fixture, as the shared build stage reads them. */
const SYMFONY_FACTS: ProjectFacts = {
  name: "symfony",
  languages: ["php"],
  packageManager: "none",
  frameworks: [{ name: "symfony", path: "." }],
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

/** The Symfony fixture's options, built through the shared build stage with `build`. */
function symfonyOptions(build: { phpSymfonyBuildWarmup?: boolean } = {}): PhpFpmOptions {
  return {
    framework: "symfony",
    build: { phpVersion: "8.4" },
    arch: process.arch === "arm64" ? "arm64" : "amd64",
    webRoot: "public",
    extensions: composerExtensions(SYMFONY_FIXTURE),
    trustedProxies: TRUSTED,
    stopGraceSeconds: 40,
    // Its composer.lock installs symfony/asset-mapper and it has an importmap.php, as
    // detectPhpRuntime reports them.
    appStages: phpFpmSymfonyStages({
      facts: SYMFONY_FACTS,
      build,
      assetMapper: { importmap: true, tailwind: false },
    }),
  };
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The app's address, as design fills DEFAULT_URI; the build's placeholder is http://localhost. */
const DEFAULT_URI = "https://shop.example.test";

describe.skipIf(SKIP !== undefined)("the php-fpm image on Docker", () => {
  it.each(Object.keys(PHP_RUNTIME_IMAGES) as PhpMinor[])(
    "PHP %s's pinned image loads every module PHP_IMAGE_EXTENSIONS lists for it",
    (minor) => {
      const modules = docker(
        [
          "run",
          "--rm",
          "--network=none",
          "--memory=4g",
          "--cpus=4",
          PHP_RUNTIME_IMAGES[minor].fpmAlpine.ref,
          "php",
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
      const name = await start(tag, renderPhpFpmImage(options).env, "/index.php", [
        `--volume=${AUTH_FIXTURE}:/app/public/auth.json:ro`,
      ]);
      expect(docker(["exec", name, "test", "-f", "/app/public/auth.json"])).toBe("");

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
      // Composer's files and packages in the web root, and PHP under /vendor/; never the assets
      // packages publish there.
      expect(status("/vendor/autoload.php")).toBe("403");
      expect(status("/composer.json")).toBe("403");
      expect(status("/auth.json")).toBe("403");
      expect(status("/vendor/opscrew-fixture/app.css")).toBe("200");
      expect(curl(name, "/__fpm_ping")).toBe("pong");
      // The guard reads the connection's address: a forwarded visitor's can't stand in for it.
      expect(curl(name, "/__fpm_ping", ["-H", "X-Forwarded-For: 203.0.113.7"])).toBe("pong");
      expect(status("/__fpm_ping")).toBe("200");

      // Above nginx's default 1 MB and PHP's default 2 MB upload, up to PHP_POST_MAX_MB.
      expect(upload(name, 3_000_000)).toBe('200 {"size":3000000,"error":0}');
      expect(upload(name, PHP_POST_MAX_MB * 1024 * 1024 + 1024).slice(0, 4)).toBe("413 ");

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
        extensions: composerExtensions(LARAVEL_EXAMPLE),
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
      // All of them come with the pinned image: the build installs none.
      expect(options.extensions).toEqual(expect.arrayContaining(["dom", "mbstring", "tokenizer"]));
      expect(renderPhpFpmImage(options).dockerfile).not.toContain("install-php-extensions");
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

  it(
    "serves Symfony in prod with its cache and logs in /tmp/symfony and public/bundles built, and stops with exit 0",
    async () => {
      const options = symfonyOptions();
      const tag = build(SYMFONY_FIXTURE, options);
      expect(await scan(tag)).toEqual([]);
      const env = renderPhpFpmImage(options).env;

      // Without APP_SECRET the container stops at once, saying so.
      const missing = spawnSync("docker", ["run", "--rm", ...HARDENED, tag], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 120_000,
      });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("opscrew: APP_SECRET is not set");

      const secret = randomBytes(32).toString("hex");
      const name = await start(tag, { ...env, APP_SECRET: secret, DEFAULT_URI }, "/");
      expect(JSON.parse(curl(name, "/"))).toEqual({
        uid: 10001,
        env: "prod",
        debug: false,
        cache_dir: "/tmp/symfony/cache/prod",
        log_dir: "/tmp/symfony/log",
        secret_sha256: sha256(secret),
        default_uri: DEFAULT_URI,
      });
      const status = (path: string) => curl(name, path, ["-o", "/dev/null", "-w", "%{http_code}"]);
      expect(status("/bundles/opscrewfixture/fixture.css")).toBe("200");
      // AssetMapper's compiled assets, under versioned names.
      const manifest = JSON.parse(
        docker(["exec", name, "cat", "/app/public/assets/manifest.json"]),
      );
      expect(manifest["styles/app.css"]).toMatch(/^\/assets\/styles\/app-[\w-]+\.css$/);
      expect(curl(name, manifest["styles/app.css"])).toContain("skyblue");
      expect(status(manifest["app.js"])).toBe("200");
      // The importmap's package, which importmap:install downloaded in the build: the fixture
      // commits no assets/vendor/.
      expect(status(manifest["vendor/@hotwired/stimulus/stimulus.index.js"])).toBe("200");
      expect(docker(["exec", name, "ls", "/app/public/bundles"])).toBe("opscrewfixture");
      // .env.local.php holds APP_ENV only: no .env file reached the build.
      const dumped = docker([
        "exec",
        name,
        "php",
        "-r",
        "echo json_encode(require '/app/.env.local.php');",
      ]);
      expect(JSON.parse(dumped)).toEqual({ APP_ENV: "prod" });
      expect(docker(["exec", name, "ls", "-a", "/app"]).split("\n")).not.toEqual(
        expect.arrayContaining([".symfony-cache-prewarm"]),
      );
      expect(docker(["exec", name, "ls", "/tmp/symfony/cache/prod"]).split("\n")).toContain(
        "App_KernelProdContainer.php",
      );
      expect(logs(name)).not.toContain(secret);
      expect(stop(name)).toBe(0);
    },
    THIRTY_MINUTES,
  );

  it(
    "warms Symfony's cache in the build with phpSymfonyBuildWarmup and serves from that cache",
    async () => {
      const options = symfonyOptions({ phpSymfonyBuildWarmup: true });
      const tag = build(SYMFONY_FIXTURE, options);
      expect(await scan(tag)).toEqual([]);
      const containerDir = (lines: string) =>
        lines.split("\n").filter((l) => l.startsWith("Container"));
      const baked = containerDir(
        docker([
          "run",
          "--rm",
          "--network=none",
          "--entrypoint",
          "ls",
          tag,
          "/app/.symfony-cache-prewarm/prod",
        ]),
      );
      expect(baked).toHaveLength(1);
      const name = await start(
        tag,
        {
          ...renderPhpFpmImage(options).env,
          APP_SECRET: randomBytes(32).toString("hex"),
          DEFAULT_URI,
        },
        "/",
      );
      // The build's placeholder DEFAULT_URI is not in the cache it warmed.
      expect(JSON.parse(curl(name, "/"))).toMatchObject({ env: "prod", default_uri: DEFAULT_URI });
      // The container compiled in the build, copied into /tmp/symfony/cache at boot with its
      // times: one compiled again at boot would be newer than the image's copy.
      expect(containerDir(docker(["exec", name, "ls", "/tmp/symfony/cache/prod"]))).toEqual(baked);
      const file = `prod/${baked[0]}/App_KernelProdContainer.php`;
      const [image, copy] = docker([
        "exec",
        name,
        "stat",
        "-c",
        "%Y",
        `/app/.symfony-cache-prewarm/${file}`,
        `/tmp/symfony/cache/${file}`,
      ]).split("\n");
      expect(copy).toBe(image);
      expect(logs(name)).not.toContain("preserve");
      expect(stop(name)).toBe(0);
    },
    THIRTY_MINUTES,
  );
});
