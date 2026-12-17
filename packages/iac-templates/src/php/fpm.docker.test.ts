/**
 * The `php-fpm` image on Docker (T8306a, T8306b, T8306c): the plain-PHP fixture, the Laravel
 * example app (`examples/laravel-app`), the Symfony fixture and the three WordPress fixtures, each
 * built from {@link renderPhpFpmImage}'s Dockerfile and started as OpsCrew starts an app's
 * container: uid 10001, every capability dropped, no-new-privileges, a read-only file system with
 * `/tmp` a 0700 tmpfs of uid 10001, and no network. Requests come from inside the container
 * (`docker exec … curl`), standing in for kamal-proxy on loopback.
 *
 * The app's build stages stand in for T8304a's shared Composer stage: the plain app's files as
 * they are; for Laravel, `composer install` and the Blade views compiled into
 * `/app/.laravel-views-prewarm`, with the extensions its Composer files require. Symfony, Bedrock
 * and WordPress installed with Composer under `public/` are built by the shared Composer stage
 * itself (`phpBuildStages`), classic WordPress from WordPress's release tarball with the fixture's
 * files over it. Each WordPress site reaches a MariaDB that has no network either: the site's
 * container shares the database's loopback, and nothing else.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a Docker that can build: the build downloads the
 * pinned images, tini, the PECL tarball, the Composer packages of Laravel and of the Symfony and
 * WordPress fixtures, and WordPress's release.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WORDPRESS_ADDRESS_CHECK,
  WORDPRESS_COMMAND,
  wordPressInput,
} from "@opscrew/connector-ssh-host";
import { NodeCommandRunner } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { localDocker, scanPhpImage } from "@opscrew/secops";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { dockerignore } from "../docker";
import { IMAGES, PHP_IMAGE_EXTENSIONS, PHP_RUNTIME_IMAGES, type PhpMinor } from "../pins";
import {
  BEDROCK_FACTS,
  BEDROCK_FIXTURE,
  bedrockSite,
  bedrockStages,
  CLASSIC_FIXTURE,
  COMPOSER_FACTS,
  COMPOSER_FIXTURE,
  classicSite,
  classicStages,
  composerSite,
  composerStages,
} from "./__fixtures__/wordpress";
import {
  PHP_FPM_FILES,
  PHP_POST_MAX_MB,
  type PhpFpmOptions,
  phpFpmSymfonyStages,
  renderPhpFpmImage,
} from "./fpm";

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
const volumes: string[] = [];
const dirs: string[] = [];

afterAll(() => {
  // In reverse: a WordPress site's container before the database whose network it shares; with
  // their anonymous volumes (MariaDB's data).
  for (const name of containers.reverse()) docker(["rm", "-fv", name], { timeoutMs: 120_000 });
  for (const tag of images) docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
  for (const volume of volumes) docker(["volume", "rm", "-f", volume], { timeoutMs: 120_000 });
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  // Removing each site's containers, its database and the images takes longer than a hook's 10 s.
}, 600_000);

/**
 * Builds `options`' image from a copy of `app`, with the `extra` files (by their path in it) added
 * to that copy, and returns its tag.
 */
function build(app: string, options: PhpFpmOptions, extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "opscrew-php-fpm-image-"));
  dirs.push(dir);
  cpSync(app, join(dir, "context"), { recursive: true });
  for (const [path, content] of Object.entries(extra)) {
    mkdirSync(dirname(join(dir, "context", path)), { recursive: true });
    writeFileSync(join(dir, "context", path), content);
  }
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
 * `docker run`'s hardening, with `network` (`--network=container:<db>`, a database's loopback)
 * instead of none when given.
 */
const hardened = (network?: string) =>
  network === undefined ? HARDENED : [...HARDENED.filter((a) => a !== "--network=none"), network];

/** The `-e` flags of `env`. */
const envFlags = (env: Record<string, string>) =>
  Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);

/**
 * Starts the image hardened with `env` and `docker run`'s further `args` (in `network` when
 * given), and waits until `path` answers 200 from inside.
 */
async function start(
  tag: string,
  env: Record<string, string>,
  path: string,
  args: string[] = [],
  network?: string,
): Promise<string> {
  const name = `opscrew-php-fpm-smoke-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  docker(["run", "-d", "--name", name, ...hardened(network), ...envFlags(env), ...args, tag]);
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
      assetMapper: { importmap: true },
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

  it(
    "serves classic WordPress, with OpsCrew's wp-config.php, hardened and with its uploads kept",
    async () => {
      const options: PhpFpmOptions = {
        framework: "wordpress",
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: ".",
        extensions: [],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: classicStages,
        wordpress: classicSite(),
      };
      await serveWordPress({
        fixture: CLASSIC_FIXTURE,
        options,
        // A log a classic repository may hold; the repository's .gitignore keeps it out of Git.
        extra: { "wp-content/debug.log": "PHP Notice: a log WordPress wrote\n" },
        core: "",
        env: { WP_HOME: `https://${WP_HOST}` },
        denied: [
          "/wp-config.php",
          "/wp-config.php.bak",
          "/readme.html",
          "/dump.sql",
          "/dump.sql.gz",
          "/wp-content/debug.log",
          "/.htaccess",
        ],
      });
    },
    THIRTY_MINUTES,
  );

  it(
    "installs classic WordPress whose own wp-config.php defines no WP_SITEURL at the site's address",
    async () => {
      const site = classicSite();
      const options: PhpFpmOptions = {
        framework: "wordpress",
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: ".",
        extensions: [],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: classicStages,
        wordpress: {
          ...site,
          wpConfig: "wp-config.php",
          files: { ...site.files, "wp-config.php": OWN_WP_CONFIG },
        },
      };
      await serveWordPress({
        fixture: CLASSIC_FIXTURE,
        options,
        extra: { "wp-config.php": OWN_WP_CONFIG },
        core: "",
        env: { WP_HOME: `https://${WP_HOST}` },
        denied: ["/wp-config.php"],
        ownConfig: true,
      });
    },
    THIRTY_MINUTES,
  );

  it(
    "serves Bedrock built by the shared Composer stage, hardened and with its uploads kept",
    async () => {
      const options: PhpFpmOptions = {
        framework: "wordpress",
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: "web",
        extensions: [],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: bedrockStages,
        wordpress: bedrockSite(),
      };
      await serveWordPress({
        fixture: BEDROCK_FIXTURE,
        options,
        extra: { ".dockerignore": dockerignore(BEDROCK_FACTS, true) },
        core: "/wp",
        // As production starts it: WP_HOME only; the entrypoint exports WP_SITEURL from it.
        env: { WP_HOME: `https://${WP_HOST}` },
        denied: ["/wp-config.php", "/wp/readme.html", "/composer.json"],
      });
    },
    THIRTY_MINUTES,
  );

  it(
    "serves WordPress installed with Composer under public/, its content there (WordPlate's layout)",
    async () => {
      const options: PhpFpmOptions = {
        framework: "wordpress",
        build: { phpVersion: "8.4" },
        arch: process.arch === "arm64" ? "arm64" : "amd64",
        webRoot: "public",
        extensions: [],
        trustedProxies: TRUSTED,
        stopGraceSeconds: 40,
        appStages: composerStages,
        wordpress: composerSite(),
      };
      await serveWordPress({
        fixture: COMPOSER_FIXTURE,
        options,
        extra: { ".dockerignore": dockerignore(COMPOSER_FACTS, true) },
        core: "/wordpress",
        env: { WP_HOME: `https://${WP_HOST}` },
        denied: ["/wp-config.php", "/wordpress/readme.html"],
      });
    },
    THIRTY_MINUTES,
  );
});

/** The WordPress sites' address in the smoke tests. */
const WP_HOST = "wp.opscrew.test";

/** A visitor's request as kamal-proxy passes it on from Caddy: the site's host, over HTTPS. */
const VISITOR = ["-H", `Host: ${WP_HOST}`, "-H", "X-Forwarded-Proto: https"];

/** The settings OpsCrew's secret store fills for WordPress: the database login, the keys and salts. */
const WORDPRESS_SECRETS = [
  "DB_NAME",
  "DB_USER",
  "DB_PASSWORD",
  "DB_HOST",
  "AUTH_KEY",
  "SECURE_AUTH_KEY",
  "LOGGED_IN_KEY",
  "NONCE_KEY",
  "AUTH_SALT",
  "SECURE_AUTH_SALT",
  "LOGGED_IN_SALT",
  "NONCE_SALT",
];

/**
 * Starts the pinned MariaDB with no network and waits until it takes the login it returns, as
 * WordPress's `DB_*` settings (generated here), with the `--network` flag of its loopback.
 */
async function database(): Promise<{
  name: string;
  network: string;
  env: Record<string, string>;
}> {
  const name = `opscrew-php-fpm-db-${randomBytes(4).toString("hex")}`;
  containers.push(name);
  const env = {
    DB_HOST: "127.0.0.1",
    DB_NAME: "wordpress",
    DB_USER: "wordpress",
    DB_PASSWORD: randomBytes(16).toString("hex"),
  };
  const login = {
    MARIADB_RANDOM_ROOT_PASSWORD: "1",
    MARIADB_DATABASE: env.DB_NAME,
    MARIADB_USER: env.DB_USER,
    MARIADB_PASSWORD: env.DB_PASSWORD,
  };
  docker(
    [
      "run",
      "-d",
      "--name",
      name,
      "--network=none",
      "--memory=4g",
      "--cpus=4",
      ...envFlags(login),
      IMAGES.mariadb.ref,
    ],
    { timeoutMs: THIRTY_MINUTES },
  );
  const until = Date.now() + 300_000;
  const query = ["mariadb", "-h127.0.0.1", `-u${env.DB_USER}`, env.DB_NAME, "-e", "SELECT 1"];
  for (;;) {
    try {
      docker(["exec", "-e", `MYSQL_PWD=${env.DB_PASSWORD}`, name, ...query]);
      return { name, network: `--network=container:${name}`, env };
    } catch {
      if (Date.now() > until) throw new Error(`MariaDB never took its login:\n${logs(name)}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

/** What {@link serveWordPress} serves and checks. */
interface WordPressSmoke {
  fixture: string;
  options: PhpFpmOptions;
  /** Files added to the build context, by their path in it. */
  extra: Record<string, string>;
  /** Where WordPress's own files are served: `""`, `/wp` in Bedrock, `/wordpress` in WordPlate's. */
  core: string;
  /** The site's address, as the deployment sets it. */
  env: Record<string, string>;
  /** Paths nginx must refuse, besides WordPress's install pages. */
  denied: string[];
  /** The site's own wp-config.php, which hardens nothing OpsCrew's does: its address only. */
  ownConfig?: boolean;
}

/**
 * A classic site's own wp-config.php that sets neither WP_HOME nor WP_SITEURL: WordPress takes its
 * address from what its installer recorded. It sets global variables of the names a site may well
 * use, which OpsCrew's program, in the same global scope, must not read as its own.
 */
const OWN_WP_CONFIG = `<?php
foreach (
  [
    'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_HOST',
    'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
    'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT',
  ] as $name
) {
  define($name, (string) getenv($name));
}
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
define('DISALLOW_FILE_MODS', true);
define('DISABLE_WP_CRON', getenv('DISABLE_WP_CRON') === 'true');
$table_prefix = 'wp_';
$home = 'x'; $host = 'y'; $in = 'z'; $guess = 'g'; $seen = 's'; $script = 'p'; $result = 'r';
if (!defined('ABSPATH')) {
  define('ABSPATH', __DIR__ . '/');
}
require_once ABSPATH . 'wp-settings.php';
`;

/** Permalinks by post name, set from inside the container after the install (a test's own step). */
const PERMALINKS = `
require getenv('OPSCREW_WP_LOAD');
global $wp_rewrite;
$wp_rewrite->set_permalink_structure('/%postname%/');
$wp_rewrite->flush_rules(false);
echo get_option('permalink_structure');
`;

/**
 * Runs the WordPress program of \`opscrew wordpress install\` (the ssh-host adapter's) in the
 * container as the adapter does: through the image's entrypoint, its settings on standard input.
 * \`php\` takes \`extra\` flags first. Returns its exit code, standard output and standard error.
 */
function wordPressProgram(
  name: string,
  input: string,
  extra: string[] = [],
): { status: number; stdout: string; stderr: string } {
  const [entrypoint, php, ...rest] = WORDPRESS_COMMAND as string[];
  const result = spawnSync(
    "docker",
    ["exec", "-i", name, entrypoint as string, php as string, ...extra, ...rest],
    {
      input,
      encoding: "utf8",
      env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
      timeout: 300_000,
    },
  );
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

/**
 * The program's address check on PHP in the container: `WP_HOME` (parsed, as the program has it),
 * the address WordPress would record, WordPress's folder, and whether it may install.
 */
const ADDRESS_CASES: [string, string, string, boolean][] = [
  ["https://shop.test", "https://shop.test", "", true],
  ["https://shop.test", "https://Shop.TEST/wp", "/wp", true],
  ["https://shop.test", "https://shop.test:443/wp/", "/wp", true],
  ["https://shop.test:8443", "https://shop.test:8443/wp", "/wp", true],
  ["http://shop.test", "http://shop.test:80", "", true],
  // An own wp-config.php's WP_SITEURL at another port and scheme, or http:// for an https site.
  ["https://shop.test", "http://shop.test:8081", "", false],
  ["https://shop.test", "http://shop.test", "", false],
  ["https://shop.test", "https://shop.test:8443", "", false],
  ["https://shop.test:8443", "https://shop.test/wp", "/wp", false],
  ["https://shop.test", "https://other.test", "", false],
  ["https://shop.test", "https://shop.test/app", "/wp", false],
  ["https://shop.test", "shop.test", "", false],
  // Userinfo, a query or a fragment is no address WordPress should record.
  ["https://shop.test", "https://user:pw@shop.test", "", false],
  ["https://shop.test", "https://shop.test?x=1", "", false],
  ["https://shop.test", "https://shop.test/#f", "", false],
];

function sameAddress(name: string): boolean[] {
  const code = `${WORDPRESS_ADDRESS_CHECK}
$cases = json_decode(stream_get_contents(STDIN), true);
echo json_encode(array_map(function ($c) { return opscrew_same_address(parse_url($c[0]), $c[1], $c[2]); }, $cases));`;
  const result = spawnSync("docker", ["exec", "-i", name, "php", "-r", code], {
    input: JSON.stringify(ADDRESS_CASES),
    encoding: "utf8",
    env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
    timeout: 60_000,
  });
  expect([result.status, result.stderr]).toEqual([0, ""]);
  return JSON.parse(result.stdout) as boolean[];
}

/** One SQL query's output in the site's MariaDB (\`db\`), with WordPress's own login. */
function sql(db: { name: string; env: Record<string, string> }, query: string): string {
  return docker([
    "exec",
    "-e",
    `MYSQL_PWD=${db.env.DB_PASSWORD}`,
    db.name,
    "mariadb",
    "-h127.0.0.1",
    `-u${db.env.DB_USER}`,
    db.env.DB_NAME as string,
    "-N",
    "-B",
    "-e",
    query,
  ]);
}

/**
 * Builds the site's image, checks its layers, starts it beside MariaDB with its uploads on a new
 * volume, checks that its install pages are refused, installs WordPress from inside, and checks
 * what a visitor gets (a pretty permalink too), the settings OpsCrew hardens, the uploads, the
 * image extensions, WP-Cron's job and the drain.
 */
async function serveWordPress(o: WordPressSmoke): Promise<void> {
  const image = renderPhpFpmImage(o.options);
  const uploads = image.wordpress?.uploads as string;
  const cron = image.wordpress?.cron.command.split(" ") as string[];
  /** WordPress's folder in the image: `/app/`, `/app/web/wp/`, `/app/public/wordpress/`. */
  const coreDir = `/app/${(cron[1] as string).replace(/wp-cron\.php$/, "")}`;
  const tag = build(o.fixture, o.options, o.extra);
  expect(await scan(tag)).toEqual([]);
  const db = await database();
  const volume = `opscrew-php-fpm-uploads-${randomBytes(4).toString("hex")}`;
  volumes.push(volume);
  docker(["volume", "create", volume]);
  const salts = Object.fromEntries(
    WORDPRESS_SECRETS.filter((name) => !name.startsWith("DB_")).map((name) => [
      name,
      randomBytes(32).toString("hex"),
    ]),
  );
  const env = { ...image.env, ...db.env, ...salts, ...o.env };
  const name = await start(
    tag,
    env,
    `${o.core}/license.txt`,
    [`--volume=${volume}:/app/${uploads}`],
    db.network,
  );

  const status = (path: string, args: string[] = []) =>
    curl(name, path, [...args, "-o", "/dev/null", "-w", "%{http_code}"]);
  // A fresh site's install pages, which would let anyone install it and take its admin account.
  const installPages = [`${o.core}/wp-admin/install.php`, `${o.core}/wp-admin/setup-config.php`];
  for (const path of installPages) {
    expect([path, status(path, VISITOR)]).toEqual([path, "403"]);
    expect([path, status(`${path}?step=2`, ["-d", "weblog_title=x", ...VISITOR])]).toEqual([
      path,
      "403",
    ]);
  }

  // The adapter's program: a check on the fresh database, then the install, as the adapter runs it.
  const target = {
    app: "shop",
    container: "a".repeat(64),
    load: `${coreDir}wp-load.php`,
    path: o.core,
  };
  const check = wordPressProgram(name, wordPressInput("check", target));
  expect([check.status, check.stderr, check.stdout.trim()]).toEqual([
    0,
    "",
    "opscrew-wordpress=not-installed",
  ]);
  const admin = { user: "opscrew", password: randomBytes(16).toString("hex") };
  const params = {
    ...target,
    title: "OpsCrew WordPress",
    user: admin.user,
    email: "opscrew@example.com",
    password: admin.password,
  };
  // PHP's mail() would write any message to a file: none may be written.
  const mail = ["-d", "sendmail_path=cat > /tmp/opscrew-mail"];
  const install = wordPressProgram(name, wordPressInput("install", params), mail);
  expect([install.status, install.stderr, install.stdout.trim()]).toEqual([
    0,
    "",
    "opscrew-wordpress=done",
  ]);
  expect(
    docker(["exec", name, "sh", "-c", "test -e /tmp/opscrew-mail && echo sent || echo none"]),
  ).toBe("none");
  // The address WordPress recorded: the site's, with WordPress's folder.
  expect(
    sql(
      db,
      "SELECT option_value FROM wp_options WHERE option_name IN ('siteurl','home') ORDER BY option_name",
    ),
  ).toBe([`https://${WP_HOST}${o.core}`, `https://${WP_HOST}${o.core}`].join("\n"));
  const hash = sql(db, `SELECT user_pass FROM wp_users WHERE user_login = '${admin.user}'`);
  expect(hash).not.toBe("");

  const permalinks = docker([
    "exec",
    "-e",
    `OPSCREW_WP_LOAD=${coreDir}wp-load.php`,
    name,
    PHP_FPM_FILES.entrypoint,
    "php",
    "-r",
    PERMALINKS,
  ]);
  expect(permalinks).toBe("/%postname%/");
  expect(status("/", VISITOR)).toBe("200");
  expect(curl(name, "/", VISITOR)).toContain("OpsCrew WordPress");
  // A pretty permalink, through nginx's fallback to WordPress's index.php.
  expect(status("/hello-world/", VISITOR)).toBe("200");
  expect(curl(name, "/hello-world/", VISITOR)).toContain("OpsCrew WordPress");

  // The admin signs in with the password the program was given.
  const login = curl(name, `${o.core}/wp-login.php`, [
    "-i",
    ...VISITOR,
    "-H",
    "Cookie: wordpress_test_cookie=WP%20Cookie%20check",
    "--data-urlencode",
    `log=${admin.user}`,
    "--data-urlencode",
    `pwd=${admin.password}`,
    "--data-urlencode",
    "testcookie=1",
  ]);
  expect(login.split("\n")[0]).toMatch(/^HTTP\/1\.1 302/);
  expect(login).toMatch(/^Set-Cookie: wordpress_logged_in_/im);

  // Again: WordPress calls it installed, and the admin's password is unchanged.
  const again = wordPressProgram(
    name,
    wordPressInput("install", { ...params, password: randomBytes(16).toString("hex") }),
  );
  expect([again.status, again.stdout.trim()]).toEqual([0, "opscrew-wordpress=installed"]);
  expect(sql(db, `SELECT user_pass FROM wp_users WHERE user_login = '${admin.user}'`)).toBe(hash);

  if (o.ownConfig === true) {
    const own = JSON.parse(curl(name, "/opscrew-check.php", VISITOR));
    expect([own.home, own.siteurl]).toEqual([`https://${WP_HOST}`, `https://${WP_HOST}`]);
  } else {
    expect(JSON.parse(curl(name, "/opscrew-check.php", VISITOR))).toEqual({
      uid: 10001,
      home: `https://${WP_HOST}`,
      siteurl: `https://${WP_HOST}${o.core}`,
      https: true,
      force_ssl_admin: true,
      file_mods: false,
      cron_disabled: true,
      from_env: Object.fromEntries(WORDPRESS_SECRETS.map((secret) => [secret, true])),
      uploads: `/app/${uploads}`,
      uploads_writable: true,
    });
  }

  for (const path of [...o.denied, ...installPages]) {
    expect([path, status(path)]).toEqual([path, "403"]);
  }
  // An upload is served, never run as PHP; the volume is the app user's.
  const webRoot = o.options.webRoot;
  const served = `/${webRoot === "." ? uploads : uploads.slice(webRoot.length + 1)}`;
  docker([
    "exec",
    name,
    "sh",
    "-c",
    `printf '<?php echo 1;' > /app/${uploads}/opscrew.php && printf ok > /app/${uploads}/opscrew.txt`,
  ]);
  expect(status(`${served}/opscrew.txt`)).toBe("200");
  expect(status(`${served}/opscrew.php`)).toBe("403");
  expect(docker(["exec", name, "stat", "-c", "%u", `/app/${uploads}`])).toBe("10001");

  // The extensions WordPress makes an image's smaller sizes with, JPEG and PNG among them.
  const media = docker([
    "exec",
    name,
    "php",
    "-r",
    'echo json_encode([extension_loaded("gd"), extension_loaded("exif"), gd_info()["JPEG Support"], gd_info()["PNG Support"]]);',
  ]);
  expect(media).toBe("[true,true,true,true]");

  // WP-Cron's job, in a container of the image as a cron job runs.
  const cronContainer = `opscrew-php-fpm-cron-${randomBytes(4).toString("hex")}`;
  containers.push(cronContainer);
  docker(
    [
      "run",
      "--rm",
      "--name",
      cronContainer,
      ...hardened(db.network),
      ...envFlags(env),
      tag,
      ...cron,
    ],
    { timeoutMs: 300_000 },
  );

  // The check before wp_install: scheme, port, host in any letter case, and WordPress's folder.
  expect(sameAddress(name)).toEqual(ADDRESS_CASES.map((c) => c[3]));

  // With no database to reach (a container of the image whose loopback has none, as when MariaDB
  // is stopped), the check stops with WordPress's own message on standard error.
  const [, php, ...rest] = WORDPRESS_COMMAND as string[];
  const down = spawnSync(
    "docker",
    ["run", "--rm", "-i", ...hardened(), ...envFlags(env), tag, php as string, ...rest],
    {
      input: wordPressInput("check", target),
      encoding: "utf8",
      env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*" },
      timeout: 300_000,
    },
  );
  expect([down.status, down.stdout.trim()]).toEqual([84, ""]);
  // WordPress's message as text, from its start, at most 300 characters, on its own last line.
  const said = down.stderr.trim().split("\n").at(-1) as string;
  expect(said).toMatch(/^Error establishing a database connection/);
  expect(said.length).toBeLessThanOrEqual(300);
  expect(said).not.toMatch(/&#?\w+;|</);

  expect(stop(name)).toBe(0);
  expect(logs(name)).not.toMatch(/did not stop|stopped by itself/);
}
