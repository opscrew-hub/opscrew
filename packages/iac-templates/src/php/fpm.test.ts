import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORDPRESS_ENTRYPOINT } from "@opscrew/connector-ssh-host";
import { CronJobSchema, type PhpFramework, type ProjectFacts } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGES, PHP_RUNTIME_IMAGES, type PhpMinor, TOOLS, toolDownloadUrl } from "../pins";
import {
  bedrockSite,
  bedrockStages,
  classicSite,
  classicStages,
  composerSite,
  composerStages,
} from "./__fixtures__/wordpress";
import { phpBuildStages } from "./build-stage";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import {
  PHP_FPM_BASE_STAGE,
  PHP_FPM_FILES,
  PHP_POST_MAX_MB,
  type PhpFpmOptions,
  phpFpmSupervisorSh,
  phpFpmSymfonyStages,
  phpWordPressImage,
  phpWordPressSiteUrlPath,
  renderPhpFpmImage,
} from "./fpm";
import { phpSizerEnv } from "./sizer";

/** A stand-in for T8304a's build stages: the app's files as they are. */
const PLAIN_STAGES: PhpFpmOptions["appStages"] = (base) => ({
  lines: [`FROM ${base} AS opscrew-app`, "WORKDIR /app", "COPY . ."],
  stage: "opscrew-app",
});

/** Docker bridge subnets standing in for the edge's: Caddy's and kamal-proxy's networks. */
const TRUSTED = { caddy: ["172.18.0.0/16"], kamalProxy: ["172.19.0.0/16", "fd00:19::/64"] };

function options(o: Partial<PhpFpmOptions> = {}): PhpFpmOptions {
  return {
    framework: "laravel",
    build: { phpVersion: "8.4" },
    arch: "amd64",
    webRoot: "public",
    extensions: [],
    trustedProxies: TRUSTED,
    stopGraceSeconds: 35,
    appStages: PLAIN_STAGES,
    // A classic WordPress site, unless a test says otherwise.
    ...(o.framework === "wordpress" ? { webRoot: ".", wordpress: { layout: "classic" } } : {}),
    ...o,
  };
}

const render = (o: Partial<PhpFpmOptions> = {}) => renderPhpFpmImage(options(o));

/** The Dockerfile's final stage, from its last FROM. */
function finalStage(dockerfile: string): string[] {
  const lines = dockerfile.trimEnd().split("\n");
  return lines.slice(lines.findLastIndex((line) => line.startsWith("FROM ")));
}

/**
 * The Dockerfile with each heredoc's body as `<path>`: the bodies are snapshotted on their own, and
 * the shared entrypoint's in its own tests.
 */
const withoutBodies = (dockerfile: string) =>
  dockerfile.replace(/(<<'OPSCREW_EOF' (\S+)\n)[\s\S]*?\nOPSCREW_EOF\n/g, "$1<$2>\nOPSCREW_EOF\n");

describe("renderPhpFpmImage", () => {
  it("renders a Laravel app's image", () => {
    const image = render();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    for (const [path, content] of Object.entries(image.files)) {
      if (path !== PHP_FPM_FILES.entrypoint) expect(content).toMatchSnapshot(path);
    }
  });

  it("renders a plain-PHP app's image with PECL and source extensions on arm64", () => {
    const image = render({
      framework: "php",
      build: { phpVersion: "8.3", phpMaxRequests: 500, phpRequestTimeoutSeconds: 120 },
      arch: "arm64",
      extensions: ["redis", "pdo_mysql"],
    });
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
  });

  it("starts from the pinned PHP-FPM Alpine image of the app's PHP minor", () => {
    for (const minor of ["8.2", "8.3", "8.4", "8.5"] as PhpMinor[]) {
      const { dockerfile } = render({ build: { phpVersion: minor } });
      expect(dockerfile).toContain(
        `\nFROM ${PHP_RUNTIME_IMAGES[minor].fpmAlpine.ref} AS ${PHP_FPM_BASE_STAGE}\n`,
      );
      expect(dockerfile.split("\n")[0]).toBe(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    }
  });

  it("builds the app's extensions in the stage the app's build stages start from", () => {
    const bases: string[] = [];
    const { dockerfile } = render({
      extensions: ["pdo_mysql", "mbstring"],
      appStages: (base) => {
        bases.push(base);
        return PLAIN_STAGES(base);
      },
    });
    expect(bases).toEqual([PHP_FPM_BASE_STAGE]);
    // mbstring and OPcache come with the pinned image.
    const install = dockerfile.indexOf("RUN install-php-extensions pdo_mysql \\\n");
    const app = dockerfile.indexOf(`FROM ${PHP_FPM_BASE_STAGE} AS opscrew-app`);
    expect(install).toBeGreaterThan(dockerfile.indexOf(`AS ${PHP_FPM_BASE_STAGE}`));
    expect(app).toBeGreaterThan(install);
    expect(finalStage(dockerfile)).toContain("COPY --from=opscrew-app /app /app");
    expect(finalStage(dockerfile)[0]).toBe(`FROM ${PHP_FPM_BASE_STAGE}`);
  });

  it("makes Laravel's storage folders its user's in the final stage, as the shared stage's app lines do", () => {
    const final = finalStage(render().dockerfile);
    const storage = final.findIndex((line) => line.startsWith("RUN mkdir -p storage/app/public "));
    expect(storage).toBeGreaterThan(final.indexOf("WORKDIR /app"));
    expect(final[storage]).toContain("&& chown -R 10001:10001 storage");
    for (const framework of ["php", "symfony"] as const) {
      expect(render({ framework }).dockerfile).not.toContain("storage/app/public");
    }
  });

  it("removes the php image's own pool configs, docker.conf's listen = 9000 included", () => {
    const image = render();
    const final = finalStage(image.dockerfile);
    const remove = final.findIndex((line) =>
      line.includes("rm -f /usr/local/etc/php-fpm.d/*.conf"),
    );
    expect(remove).toBeGreaterThan(0);
    expect(final.indexOf("COPY --from=opscrew-files / /")).toBeGreaterThan(remove);
    const pools = Object.keys(image.files).filter((path) => path.includes("/php-fpm.d/"));
    expect(pools).toEqual([PHP_FPM_FILES.pool]);
    for (const content of Object.values(image.files)) {
      expect(content).not.toMatch(/^\s*listen\s*=(?!\s*\/tmp\/php-fpm\.sock\s*$)/m);
    }
  });

  it("adds tini by its pinned SHA-256 for the image's architecture", () => {
    for (const arch of ["amd64", "arm64"] as const) {
      expect(finalStage(render({ arch }).dockerfile)).toContain(
        `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /usr/local/bin/tini`,
      );
    }
  });

  it("runs as uid 10001 under tini through the shared entrypoint, with no CMD", () => {
    const final = finalStage(render().dockerfile);
    expect(final.slice(-4)).toEqual([
      "USER 10001:10001",
      "EXPOSE 8080",
      "STOPSIGNAL SIGTERM",
      `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_FPM_FILES.entrypoint}"]`,
    ]);
    expect(final.some((line) => line.startsWith("CMD"))).toBe(false);
    expect(final).toContain("WORKDIR /app");
    // The ssh-host adapter runs WordPress's installer through the same entrypoint (T8312).
    expect(WORDPRESS_ENTRYPOINT).toBe(PHP_FPM_FILES.entrypoint);
    expect(final).toContain('    && cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"');
  });

  it("gives every process in the image memory_limit and the entrypoint's /tmp paths", () => {
    const final = finalStage(
      render({ build: { phpVersion: "8.4", phpMemoryLimitMb: 512 } }).dockerfile,
    );
    expect(final).toContain("ENV OPSCREW_PHP_MEMORY_LIMIT=512M");
    for (const [name, value] of Object.entries(phpEntrypointEnv("php-fpm", "laravel"))) {
      expect(final).toContain(`ENV ${name}=${value}`);
    }
  });

  it("writes OpsCrew's files in a stage of their own and copies them in", () => {
    const { dockerfile, files } = render();
    expect(dockerfile).toContain("\nFROM scratch AS opscrew-files\n");
    for (const [path, content] of Object.entries(files)) {
      const chmod = path.endsWith(".sh") ? "--chmod=755 " : "";
      expect(dockerfile).toContain(
        `\nCOPY ${chmod}<<'OPSCREW_EOF' ${path}\n${content}OPSCREW_EOF\n`,
      );
    }
    expect(Object.keys(files).sort()).toEqual(Object.values(PHP_FPM_FILES).sort());
  });

  it("starts the shared entrypoint's web server as the supervisor", () => {
    const { files } = render({
      framework: "symfony",
      build: { phpVersion: "8.4", phpConfigCache: false },
    });
    expect(files[PHP_FPM_FILES.entrypoint]).toBe(
      phpEntrypointSh({
        runtime: "php-fpm",
        framework: "symfony",
        configCache: false,
        webCommand: [PHP_FPM_FILES.supervisor],
      }),
    );
  });

  it("returns the container's environment: the sizer's and the entrypoint's", () => {
    const build = { phpVersion: "8.4", phpWorkers: 6, phpMemoryLimitMb: 128 } as const;
    const limits = { cpus: 2, memoryMb: 1024 };
    expect(render({ build, planLimits: limits }).env).toEqual({
      ...phpSizerEnv("php-fpm", build, limits),
      ...phpEntrypointEnv("php-fpm", "laravel"),
    });
  });

  describe("a Symfony app, built in the shared build stage", () => {
    function symfonyFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
      return {
        name: "app",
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
        ...overrides,
      };
    }
    const symfony = (stages: Parameters<typeof phpFpmSymfonyStages>[0]) =>
      render({ framework: "symfony", appStages: phpFpmSymfonyStages(stages) });

    it("renders its image", () => {
      const image = symfony({ facts: symfonyFacts() });
      expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    });

    it("builds from the PHP-FPM stage with the shared Composer stage, and takes /app from it", () => {
      const { dockerfile } = symfony({
        facts: symfonyFacts(),
        build: { phpSymfonyBuildWarmup: true },
      });
      const stage = phpBuildStages({
        runtime: "php-fpm",
        framework: "symfony",
        base: PHP_FPM_BASE_STAGE,
        libc: "musl",
        facts: symfonyFacts(),
        build: { phpSymfonyBuildWarmup: true },
      });
      expect(dockerfile).toContain(`\n${stage.stages.join("\n")}\n`);
      expect(dockerfile).toContain(`\nFROM ${PHP_FPM_BASE_STAGE} AS build\n`);
      expect(finalStage(dockerfile)).toContain("COPY --from=build /app /app");
      for (const [name, value] of Object.entries(phpEntrypointEnv("php-fpm", "symfony"))) {
        expect(finalStage(dockerfile)).toContain(`ENV ${name}=${value}`);
      }
    });

    it("takes /app from the assets stage when the app builds a front end, with Alpine's Node.js", () => {
      const { dockerfile } = symfony({
        facts: symfonyFacts({
          languages: ["javascript", "php"],
          packageManager: "npm",
          build: { installCommand: "npm ci", buildCommand: "npm run build" },
        }),
      });
      expect(dockerfile).toContain("\nFROM build AS assets\n");
      expect(dockerfile).toContain("RUN apk add --no-cache libstdc++ && ln -s ");
      expect(finalStage(dockerfile)).toContain("COPY --from=assets /app /app");
    });

    it("passes detection's assetMapper to the build stage", () => {
      const assetMapper = { importmap: true, tailwind: { major: 4, binary: false } };
      const { dockerfile } = symfony({ facts: symfonyFacts(), assetMapper });
      const stage = phpBuildStages({
        runtime: "php-fpm",
        framework: "symfony",
        base: PHP_FPM_BASE_STAGE,
        libc: "musl",
        facts: symfonyFacts(),
        assetMapper,
      });
      expect(dockerfile).toContain(`\n${stage.stages.join("\n")}\n`);
      expect(dockerfile).toContain("RUN php bin/console importmap:install --no-interaction");
      expect(dockerfile).toContain("RUN php bin/console tailwind:build --minify --no-interaction");
      expect(dockerfile).toContain("RUN php bin/console asset-map:compile --no-interaction");
    });
  });

  describe("PHP-FPM's pool", () => {
    const pool = (o: Partial<PhpFpmOptions> = {}) => render(o).files[PHP_FPM_FILES.pool] as string;

    it("runs a fixed number of workers on the socket only uid 10001 reaches, with no user or status page", () => {
      const text = pool();
      expect(text).toMatch(/^\[www\]$/m);
      expect(text).toMatch(/^listen = \/tmp\/php-fpm\.sock$/m);
      expect(text).toMatch(/^listen\.mode = 0600$/m);
      expect(text).toMatch(/^pm = static$/m);
      expect(text).toContain(`\npm.max_children = \${OPSCREW_FPM_MAX_CHILDREN}\n`);
      expect(text).toMatch(/^ping\.path = \/__fpm_ping$/m);
      expect(text).not.toMatch(
        /^\s*(?:user|group|pm\.status_path|listen\.owner|listen\.group)\s*=/m,
      );
      expect(text).not.toMatch(/^pm\.max_requests/m);
    });

    it("bounds a request by phpRequestTimeoutSeconds, 60 when left out, not PHP's 30", () => {
      expect(pool()).toMatch(/^request_terminate_timeout = 60s$/m);
      const files = render({ build: { phpVersion: "8.4", phpRequestTimeoutSeconds: 300 } }).files;
      expect(files[PHP_FPM_FILES.pool]).toMatch(/^request_terminate_timeout = 300s$/m);
      expect(files[PHP_FPM_FILES.ini]).toMatch(/^max_execution_time = 300$/m);
      expect(files[PHP_FPM_FILES.fpm]).toMatch(/^process_control_timeout = 300s$/m);
      expect(files[PHP_FPM_FILES.nginx]).toMatch(/^\s*fastcgi_read_timeout 305s;$/m);
    });

    it("replaces a worker after phpMaxRequests requests when set", () => {
      expect(pool({ build: { phpVersion: "8.4", phpMaxRequests: 500 } })).toMatch(
        /^pm\.max_requests = 500$/m,
      );
    });
  });

  it("runs PHP-FPM in the foreground, logging to stderr", () => {
    const text = render().files[PHP_FPM_FILES.fpm] as string;
    expect(text).toMatch(/^\[global\]$/m);
    expect(text).toMatch(/^error_log = \/proc\/self\/fd\/2$/m);
    expect(text).toMatch(/^daemonize = no$/m);
    expect(text).toMatch(/^include = etc\/php-fpm\.d\/\*\.conf$/m);
  });

  it("sets OPcache for an image that never changes, and memory_limit from the sizer", () => {
    const text = render().files[PHP_FPM_FILES.ini] as string;
    expect(text).toMatch(/^opcache\.enable = 1$/m);
    expect(text).toMatch(/^opcache\.memory_consumption = 128$/m);
    expect(text).toMatch(/^opcache\.validate_timestamps = 0$/m);
    expect(text).toMatch(/^max_execution_time = 60$/m);
    expect(text).toContain(`\nmemory_limit = \${OPSCREW_PHP_MEMORY_LIMIT}\n`);
    expect(text).not.toMatch(/enable_cli/);
  });

  it(`takes request bodies of up to PHP_POST_MAX_MB (${PHP_POST_MAX_MB} MB) in nginx and PHP alike`, () => {
    expect(PHP_POST_MAX_MB).toBe(8);
    const { files } = render();
    const ini = files[PHP_FPM_FILES.ini] as string;
    expect(ini).toContain(`\npost_max_size = ${PHP_POST_MAX_MB}M\n`);
    expect(ini).toContain(`\nupload_max_filesize = ${PHP_POST_MAX_MB}M\n`);
    const nginx = files[PHP_FPM_FILES.nginx] as string;
    const http = nginx.slice(nginx.indexOf("http {"), nginx.indexOf("  server {"));
    expect(http).toContain(`\n  client_max_body_size ${PHP_POST_MAX_MB}m;\n`);
    expect(nginx.match(/client_max_body_size/g)).toHaveLength(1);
  });

  describe("nginx", () => {
    const nginx = (o: Partial<PhpFpmOptions> = {}) =>
      render(o).files[PHP_FPM_FILES.nginx] as string;

    it("runs unprivileged: no user, every writable path under /tmp/nginx, logs to stderr", () => {
      const text = nginx();
      expect(text).not.toMatch(/^\s*user\s/m);
      expect(text).toMatch(/^pid \/tmp\/nginx\/nginx\.pid;$/m);
      expect(text).toMatch(/^error_log \/dev\/stderr warn;$/m);
      for (const temp of ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"]) {
        expect(text).toContain(`  ${temp}_temp_path /tmp/nginx/${temp};\n`);
      }
      expect(text).toMatch(/^\s*listen 8080 default_server;$/m);
      expect(text).toMatch(/^\s*root \/app\/public;$/m);
      expect(text).not.toMatch(/\/var\/lib\/nginx|\/var\/log|\/run\//);
    });

    it("trusts X-Forwarded-For from both Caddy's and kamal-proxy's subnets, recursively", () => {
      const text = nginx();
      for (const cidr of [...TRUSTED.caddy, ...TRUSTED.kamalProxy]) {
        expect(text).toContain(`  set_real_ip_from ${cidr};`);
      }
      expect(text).toMatch(/^\s*real_ip_header X-Forwarded-For;$/m);
      expect(text).toMatch(/^\s*real_ip_recursive on;$/m);
    });

    it("tells PHP about HTTPS from X-Forwarded-Proto", () => {
      const text = nginx();
      expect(text).toContain("  map $http_x_forwarded_proto $opscrew_https {\n");
      expect(text).toMatch(/^\s*https on;$/m);
      expect(text).toMatch(/^\s*fastcgi_param HTTPS \$opscrew_https if_not_empty;$/m);
    });

    it("passes PHP only the PHP files that exist, and never dotfiles", () => {
      const text = nginx();
      const php = text.indexOf("location ~ \\.php$ {");
      const dotfiles = text.indexOf("location ~ /\\.(?!well-known/) {");
      expect(dotfiles).toBeGreaterThan(0);
      expect(php).toBeGreaterThan(dotfiles);
      expect(text.slice(php)).toMatch(/^\s*try_files \$uri =404;$/m);
      expect(text).toMatch(/^\s*try_files \$uri \$uri\/ \/index\.php\?\$query_string;$/m);
      expect(text).toContain("fastcgi_pass unix:/tmp/php-fpm.sock;");
    });

    /** The `location` lines of the server block, in order. */
    const locations = (text: string) =>
      text
        .split("\n")
        .filter((line) => /^\s*location /.test(line))
        .map((line) => line.trim());

    it("never serves Composer's files, nor PHP under /vendor/, before any PHP location", () => {
      expect(locations(nginx({ framework: "php" }))).toEqual([
        "location = /__fpm_ping {",
        "location ~ /\\.(?!well-known/) {",
        "location ~ ^/vendor/.*\\.php$ {",
        "location ~ /(?:composer\\.(?:json|lock)|auth\\.json)$ {",
        "location / {",
        "location ~ \\.php$ {",
      ]);
      const deny = (text: string, location: string) =>
        text.slice(text.indexOf(location)).split("\n").slice(0, 3).join("\n");
      const text = nginx();
      expect(deny(text, "location ~ /(?:composer")).toMatch(/\{\n\s+deny all;\n\s+\}$/);
      expect(deny(text, "location ~ ^/vendor/")).toMatch(/\{\n\s+deny all;\n\s+\}$/);
    });

    it("serves none of vendor/ when the web root is the app's folder, which holds it", () => {
      const text = nginx({ framework: "php", webRoot: "." });
      expect(locations(text).slice(1, 4)).toEqual([
        "location ~ /\\.(?!well-known/) {",
        "location ^~ /vendor/ {",
        "location ~ /(?:composer\\.(?:json|lock)|auth\\.json)$ {",
      ]);
      expect(text).toMatch(/location \^~ \/vendor\/ \{\n\s+deny all;\n\s+\}/);
      expect(text).not.toContain("location ~ ^/vendor/");
    });

    it("never runs PHP under Laravel's public storage link", () => {
      const storage = "location ~ ^/storage/.*\\.php$ {";
      const laravel = locations(nginx({ framework: "laravel" }));
      expect(laravel.indexOf(storage)).toBeGreaterThan(laravel.indexOf("location ~ /(?:composer"));
      expect(laravel.indexOf(storage)).toBeLessThan(laravel.indexOf("location ~ \\.php$ {"));
      expect(laravel.indexOf(storage)).toBeLessThan(laravel.indexOf("location / {"));
      expect(nginx({ framework: "laravel" })).toMatch(
        /location ~ \^\/storage\/\.\*\\\.php\$ \{\n\s+deny all;\n\s+\}/,
      );
      for (const framework of ["php", "symfony", "wordpress"] as PhpFramework[]) {
        expect(locations(nginx({ framework }))).not.toContain(storage);
      }
    });

    it("answers PHP-FPM's ping only to a connection from inside the container", () => {
      const text = nginx();
      const ping = text.slice(text.indexOf("location = /__fpm_ping {"));
      expect(ping).toMatch(/^\s*if \(\$realip_remote_addr != "127\.0\.0\.1"\) \{\n\s*return 404;/m);
    });

    it("serves the web root the app has", () => {
      expect(nginx({ webRoot: "." })).toMatch(/^\s*root \/app;$/m);
      expect(nginx({ webRoot: "web/" })).toMatch(/^\s*root \/app\/web;$/m);
    });
  });

  describe("the supervisor", () => {
    it("starts PHP-FPM, then nginx with its errors on stderr, and drains nginx before PHP-FPM", () => {
      const text = render().files[PHP_FPM_FILES.supervisor] as string;
      expect(text.split("\n")[0]).toBe("#!/bin/sh");
      const fpm = text.indexOf("\nphp-fpm --nodaemonize &\n");
      const nginx = text.indexOf("\nnginx -e /dev/stderr -g 'daemon off;' &\n");
      expect(fpm).toBeGreaterThan(0);
      expect(nginx).toBeGreaterThan(fpm);
      const stop = text.slice(text.indexOf("opscrew_fpm_stop() {"));
      expect(stop.indexOf("opscrew_fpm_stop_one nginx")).toBeLessThan(
        stop.indexOf("opscrew_fpm_stop_one php-fpm"),
      );
      expect(text).toContain('kill -QUIT "$2"');
      expect(text).toContain('while kill -0 "$1" 2>/dev/null; do');
      // SIGQUIT again after each second, for a server that didn't take signals yet.
      expect(text).toContain(
        '    sleep 1\n    _opscrew_left=$((_opscrew_left - 1))\n    kill -QUIT "$1" 2>/dev/null || :\n  done',
      );
      // No bare wait: it would also wait for a server started but not yet recorded.
      expect(stop.slice(0, stop.indexOf("\n}\n"))).not.toMatch(/^\s*wait\b/m);
    });

    it("waits until 2 seconds before the container's stop grace period ends", () => {
      expect(render({ stopGraceSeconds: 65 }).files[PHP_FPM_FILES.supervisor]).toContain(
        "\n  _opscrew_left=63\n",
      );
      expect(render({ stopGraceSeconds: 65 }).files[PHP_FPM_FILES.supervisor]).toBe(
        phpFpmSupervisorSh(65),
      );
    });
  });

  describe("the shared PHP runtime check", () => {
    it.each(["laravel", "symfony", "wordpress", "php"] as PhpFramework[])(
      "passes for %s, warning only that PHP-FPM keeps the environment",
      (framework) => {
        for (const phpConfigCache of [true, false]) {
          const image = render({ framework, build: { phpVersion: "8.4", phpConfigCache } });
          expect(image.warnings.map((f) => `${f.severity} ${f.ruleId} ${f.file}`)).toEqual([
            "medium php-runtime/fpm-clear-env usr/local/etc/php-fpm.d/www.conf",
          ]);
        }
      },
    );

    it("refuses the image when a high finding comes up: debug output with the environment kept", () => {
      expect(() => render({ env: { APP_DEBUG: "true" } })).toThrow(
        /OpsCrew refused the PHP-FPM image it rendered[\s\S]*PHP-FPM passes the whole environment to PHP[\s\S]*APP_DEBUG/,
      );
      expect(render({ env: { APP_DEBUG: "false" } }).warnings).toHaveLength(1);
    });

    it("checks the app's build stages too", () => {
      const appStages: PhpFpmOptions["appStages"] = (base) => ({
        lines: [`FROM ${base} AS opscrew-app`, "ARG COMPOSER_AUTH", "COPY . /app"],
        stage: "opscrew-app",
      });
      expect(() => render({ appStages })).toThrow(/COMPOSER_AUTH/);
    });
  });

  describe("refuses inputs it can't render safely", () => {
    it.each([
      ["no Caddy subnet", { caddy: [], kamalProxy: ["172.19.0.0/16"] }],
      ["no kamal-proxy subnet", { caddy: ["172.18.0.0/16"], kamalProxy: [] }],
      ["every address", { caddy: ["0.0.0.0/0"], kamalProxy: ["172.19.0.0/16"] }],
      ["every IPv6 address", { caddy: ["172.18.0.0/16"], kamalProxy: ["::/0"] }],
      ["a prefix too long", { caddy: ["172.18.0.0/33"], kamalProxy: ["172.19.0.0/16"] }],
      ["a word", { caddy: ["caddy"], kamalProxy: ["172.19.0.0/16"] }],
      ["an nginx directive", { caddy: ["10.0.0.0/8; allow all"], kamalProxy: ["172.19.0.0/16"] }],
    ])("trusted proxies with %s", (_name, trustedProxies) => {
      expect(() => render({ trustedProxies })).toThrow(/trusted prox/i);
    });

    it.each(["/app/public", "../public", "public/../..", "pub lic", "public;", ""])(
      "the web root %j",
      (webRoot) => {
        expect(() => render({ webRoot })).toThrow(/web root/);
      },
    );

    it.each([2, 3.5, 0])("a stop grace period of %s seconds", (stopGraceSeconds) => {
      expect(() => render({ stopGraceSeconds })).toThrow(/stop grace period/);
    });

    it.each([
      ["a stage name of OpsCrew's", "opscrew-files"],
      ["a stage name with a space", "app build"],
    ])("app stages with %s", (_name, stage) => {
      expect(() =>
        render({ appStages: (base) => ({ lines: [`FROM ${base} AS x`], stage }) }),
      ).toThrow(/stage/);
    });
  });
});

describe("renderPhpFpmImage for WordPress", () => {
  /** OpsCrew's wp-config.php in the image, for a classic site with none of its own. */
  const WP_CONFIG = "/app/wp-config.php";
  /** The 8 keys and salts T8304f generates, and the database login it wires. */
  const SECRETS = [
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

  const classic = (o: Partial<PhpFpmOptions> = {}) =>
    render({
      framework: "wordpress",
      webRoot: ".",
      wordpress: classicSite(),
      appStages: classicStages,
      ...o,
    });
  const bedrock = (o: Partial<PhpFpmOptions> = {}) =>
    render({
      framework: "wordpress",
      webRoot: "web",
      wordpress: bedrockSite(),
      appStages: bedrockStages,
      ...o,
    });
  /** WordPress installed with Composer into public/wordpress, its content in public/ (WordPlate's). */
  const composer = (o: Partial<PhpFpmOptions> = {}) =>
    render({
      framework: "wordpress",
      webRoot: "public",
      wordpress: composerSite(),
      appStages: composerStages,
      ...o,
    });
  /** The Composer site with other WordPress and uploads folders. */
  const composerAt = (core: string, uploads: string) =>
    composer({ wordpress: { ...composerSite(), core, uploads } });

  it("renders a classic site's image, with no composer.json", () => {
    const image = classic();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    expect(image.files[WP_CONFIG]).toMatchSnapshot("wp-config.php");
    expect(image.files[PHP_FPM_FILES.nginx]).toMatchSnapshot("nginx.conf");
  });

  it("renders a Bedrock site's image, built by the shared Composer stage", () => {
    const image = bedrock();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    expect(image.dockerfile).toContain(`\nFROM ${PHP_FPM_BASE_STAGE} AS build\n`);
    expect(image.dockerfile).toMatch(/\nRUN --mount=type=secret,id=COMPOSER_AUTH[^\n]* install /);
    expect(finalStage(image.dockerfile)).toContain("COPY --from=build /app /app");
    expect(image.files[PHP_FPM_FILES.nginx]).toMatch(/^\s*root \/app\/web;$/m);
  });

  it("renders the image of WordPress installed with Composer under public/, keeping its wp-config.php", () => {
    const image = composer();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    expect(finalStage(image.dockerfile)).toContain("COPY --from=build /app /app");
    expect(image.files[PHP_FPM_FILES.nginx]).toMatch(/^\s*root \/app\/public;$/m);
    expect(Object.keys(image.files).filter((path) => path.startsWith("/app/"))).toEqual([]);
  });

  describe("OpsCrew's wp-config.php", () => {
    const wpConfig = () => classic().files[WP_CONFIG] as string;

    it("reads the database login and the 8 keys and salts from the environment, none in the image", () => {
      const text = wpConfig();
      expect(text.split("\n")[0]).toBe("<?php");
      for (const name of SECRETS) expect(text).toContain(`'${name}'`);
      expect(text).toContain("define($opscrew_name, (string) getenv($opscrew_name));");
      // No value of its own: every define of a secret reads the environment.
      for (const name of SECRETS) expect(text).not.toMatch(new RegExp(`define\\('${name}'`));
      expect(text).toMatch(/^\$table_prefix = 'wp_';$/m);
    });

    it("sets the site's address from WP_HOME, the admin over HTTPS, and no file changes or WP-Cron on page loads", () => {
      const text = wpConfig();
      expect(text).toContain("$opscrew_home = rtrim((string) getenv('WP_HOME'), '/');");
      // Only with WP_HOME: without it, WordPress decides from the address its database holds.
      const block = text.slice(
        text.indexOf("if ($opscrew_home !== '') {"),
        text.indexOf("\n}\n", text.indexOf("if ($opscrew_home !== '') {")),
      );
      expect(block).toContain(
        "  define('WP_HOME', $opscrew_home);\n  define('WP_SITEURL', $opscrew_home);",
      );
      expect(block).toContain(
        "  define('FORCE_SSL_ADMIN', !str_starts_with($opscrew_home, 'http://'));",
      );
      expect(text.match(/FORCE_SSL_ADMIN/g)).toHaveLength(1);
      expect(text).toContain("define('DISALLOW_FILE_MODS', true);");
      expect(text).toContain("define('DISABLE_WP_CRON', true);");
      expect(text.trimEnd().split("\n").at(-1)).toBe("require_once ABSPATH . 'wp-settings.php';");
    });

    it("goes only into a classic site with no wp-config.php of its own", () => {
      expect(Object.keys(classic().files)).toContain(WP_CONFIG);
      const own = {
        layout: "classic" as const,
        wpConfig: "wp-config.php",
        files: { "wp-config.php": "<?php\ndefine('DISALLOW_FILE_MODS', true);\n" },
      };
      expect(Object.keys(classic({ wordpress: own }).files)).not.toContain(WP_CONFIG);
      expect(Object.keys(bedrock().files).filter((path) => path.startsWith("/app/"))).toEqual([]);
    });
  });

  describe("nginx", () => {
    const nginx = (image: ReturnType<typeof render>) => image.files[PHP_FPM_FILES.nginx] as string;
    const locations = (text: string) =>
      text
        .split("\n")
        .filter((line) => /^\s*location /.test(line))
        .map((line) => line.trim());
    const denies = (text: string, location: string) =>
      text.slice(text.indexOf(location)).split("\n").slice(0, 3).join("\n");

    const deny =
      "location ~* (?:/wp-config\\.php[^/]*|/readme\\.html|\\.sql(?:\\.(?:gz|bz2|xz|zip))?|\\.log)$ {";
    const install = "location ~* /wp-admin/(?:install|setup-config)\\.php$ {";
    /** A location's case-insensitive regex (`~*`) as JavaScript reads it, the same for these. */
    const pattern = (location: string) =>
      new RegExp(location.slice("location ~* ".length, -" {".length), "i");

    it("never serves wp-config.php or its backups, database dumps, logs or readme.html, before any PHP location", () => {
      for (const image of [classic(), bedrock(), composer()]) {
        const all = locations(nginx(image));
        expect(all).toContain(deny);
        expect(all.indexOf(deny)).toBeLessThan(all.indexOf("location / {"));
        expect(all.indexOf(deny)).toBeLessThan(all.indexOf("location ~ \\.php$ {"));
        expect(denies(nginx(image), deny)).toMatch(/\{\n\s+deny all;\n\s+\}$/);
      }
      for (const framework of ["laravel", "symfony", "php"] as PhpFramework[]) {
        expect(locations(nginx(render({ framework })))).not.toContain(deny);
      }
    });

    it("denies settings backups and compressed dumps, and not WordPress's other files", () => {
      const denied = [
        "/wp-config.php",
        "/wp-config.php.bak",
        "/wp-config.php~",
        "/WP-CONFIG.PHP.save",
        "/wp/readme.html",
        "/dump.sql",
        "/backups/site.SQL.gz",
        "/dump.sql.bz2",
        "/dump.sql.xz",
        "/dump.sql.zip",
        "/wp-content/debug.log",
      ];
      const served = [
        "/",
        "/index.php",
        "/wp-config-sample.php",
        "/wp-login.php",
        "/sql/",
        "/dump.sql.tar",
        "/wp-content/uploads/2026/12/photo.jpg",
        "/hello-world/",
      ];
      expect(denied.filter((path) => !pattern(deny).test(path))).toEqual([]);
      expect(served.filter((path) => pattern(deny).test(path))).toEqual([]);
    });

    it("never serves WordPress's install pages, in every layout, before any PHP location", () => {
      for (const image of [classic(), bedrock(), composer()]) {
        const all = locations(nginx(image));
        expect(all.indexOf(install)).toBeGreaterThan(0);
        expect(all.indexOf(install)).toBeLessThan(all.indexOf("location ~ \\.php$ {"));
        expect(denies(nginx(image), install)).toMatch(/\{\n\s+deny all;\n\s+\}$/);
      }
      const denied = [
        "/wp-admin/install.php",
        "/wp-admin/setup-config.php",
        "/wp/wp-admin/install.php",
        "/wordpress/wp-admin/Install.php",
      ];
      const served = ["/wp-admin/index.php", "/wp-admin/install-helper.php", "/install.php"];
      expect(denied.filter((path) => !pattern(install).test(path))).toEqual([]);
      expect(served.filter((path) => pattern(install).test(path))).toEqual([]);
      for (const framework of ["laravel", "symfony", "php"] as PhpFramework[]) {
        expect(locations(nginx(render({ framework })))).not.toContain(install);
      }
    });

    it("never runs PHP under the uploads folder: wp-content/uploads, Bedrock's app/uploads, the Composer site's", () => {
      const cases = [
        [classic(), "location ~ ^/wp-content/uploads/.*\\.php$ {"],
        [bedrock(), "location ~ ^/app/uploads/.*\\.php$ {"],
        [composer(), "location ~ ^/uploads/.*\\.php$ {"],
        [
          composerAt("public/wp", "public/wp-content/uploads"),
          "location ~ ^/wp-content/uploads/.*\\.php$ {",
        ],
        // A dot in a folder's name matches only a dot.
        [
          composerAt("public/wp", "public/content.v2/uploads"),
          "location ~ ^/content\\.v2/uploads/.*\\.php$ {",
        ],
      ] as const;
      for (const [image, uploads] of cases) {
        const all = locations(nginx(image));
        expect(all.indexOf(uploads)).toBeGreaterThan(0);
        expect(all.indexOf(uploads)).toBeLessThan(all.indexOf("location ~ \\.php$ {"));
        expect(denies(nginx(image), uploads)).toMatch(/\{\n\s+deny all;\n\s+\}$/);
      }
    });

    it("serves none of a classic site's vendor/ nor Composer's files", () => {
      const all = locations(nginx(classic()));
      expect(all).toContain("location ^~ /vendor/ {");
      expect(all).toContain("location ~ /(?:composer\\.(?:json|lock)|auth\\.json)$ {");
      expect(nginx(classic())).toMatch(/^\s*root \/app;$/m);
    });
  });

  it("makes the uploads folder, the only one to keep on a volume, uid 10001's", () => {
    const cases = [
      [classic(), "opscrew-app", "wp-content/uploads"],
      [bedrock(), "build", "web/app/uploads"],
      [composer(), "build", "public/uploads"],
    ] as const;
    for (const [image, stage, uploads] of cases) {
      expect(image.wordpress?.uploads).toBe(uploads);
      const final = finalStage(image.dockerfile);
      const run = final.indexOf(
        `RUN mkdir -p /app/${uploads} && chown -R 10001:10001 /app/${uploads}`,
      );
      expect(run).toBeGreaterThan(final.indexOf(`COPY --from=${stage} /app /app`));
      expect(run).toBeLessThan(final.indexOf("USER 10001:10001"));
    }
    expect(render().wordpress).toBeUndefined();
    // Laravel's storage folders are chowned; a plain-PHP app has no folder of its own to make.
    expect(render({ framework: "php" }).dockerfile).not.toContain("chown");
  });

  it("builds mysqli, WordPress's database driver, and gd and exif for its thumbnails, once each", () => {
    const installed = (dockerfile: string) =>
      /(?:^RUN|&&) install-php-extensions ([^\n\\]+)/m.exec(dockerfile)?.[1]?.trim().split(" ");
    for (const extensions of [[], ["mysqli"], ["gd", "mysqli"], ["exif", "redis"]]) {
      const { dockerfile } = classic({ extensions });
      expect(installed(dockerfile), dockerfile).toEqual(
        expect.arrayContaining(["exif", "gd", "mysqli"]),
      );
      for (const name of ["exif", "gd", "mysqli"]) {
        expect(installed(dockerfile)?.filter((built) => built === name)).toEqual([name]);
      }
    }
    // Each from the pinned image's PHP source, at every PHP minor OpsCrew builds.
    for (const minor of Object.keys(PHP_RUNTIME_IMAGES) as PhpMinor[]) {
      const { dockerfile } = composer({ build: { phpVersion: minor } });
      expect(installed(dockerfile)).toEqual(["exif", "gd", "mysqli"]);
    }
    expect(render({ framework: "php" }).dockerfile).not.toMatch(/mysqli|\bgd\b|exif/);
  });

  it("schedules WP-Cron as a cron job of the image, which page loads no longer start", () => {
    expect(classic().wordpress?.cron).toEqual({
      name: "wp-cron",
      schedule: "*/5 * * * *",
      command: "php wp-cron.php",
    });
    expect(bedrock().wordpress?.cron.command).toBe("php web/wp/wp-cron.php");
    expect(composer().wordpress?.cron.command).toBe("php public/wordpress/wp-cron.php");
    expect(() => CronJobSchema.parse(classic().wordpress?.cron)).not.toThrow();
  });

  it("sets DISABLE_WP_CRON for every layout, for settings that read it from the environment", () => {
    // A classic site's own wp-config.php reads it with the line adapt proposes, so WP-Cron runs
    // on page loads again if the site moves back to Railpack (T8309 review N3).
    for (const image of [classic(), bedrock(), composer()]) {
      expect(image.env.DISABLE_WP_CRON).toBe("true");
      expect(finalStage(image.dockerfile)).toContain("ENV DISABLE_WP_CRON=true");
    }
  });

  it("gives Bedrock's and the Composer site's settings WP_SITEURL under WP_HOME, and the classic site none", () => {
    const entrypoint = (image: ReturnType<typeof render>) =>
      image.files[PHP_FPM_FILES.entrypoint] ?? "";
    expect(entrypoint(bedrock())).toContain(`export WP_SITEURL="\${WP_HOME%/}/wp"`);
    expect(entrypoint(composer())).toContain(`export WP_SITEURL="\${WP_HOME%/}/wordpress"`);
    expect(entrypoint(classic())).not.toContain("WP_SITEURL");
    expect(phpWordPressSiteUrlPath({ layout: "classic" })).toBeUndefined();
    expect(phpWordPressSiteUrlPath({ layout: "bedrock" })).toBe("/wp");
    expect(phpWordPressSiteUrlPath(composerSite())).toBe("/wordpress");
  });

  it("plans the uploads folder and WP-Cron's job from the layout alone, as the image has them", () => {
    for (const [image, site] of [
      [classic(), classicSite()],
      [bedrock(), bedrockSite()],
      [composer(), composerSite()],
    ] as const) {
      expect(phpWordPressImage(site)).toEqual(image.wordpress);
    }
    expect(() =>
      phpWordPressImage({ layout: "composer", core: "wp", uploads: "public/up" }),
    ).toThrow(/must be a folder in public\//);
  });

  it("runs no Laravel step", () => {
    const siteUrlPaths = [undefined, "/wp", "/wordpress"];
    for (const [i, image] of [classic(), bedrock(), composer()].entries()) {
      const wordpressSiteUrlPath = siteUrlPaths[i];
      expect(image.files[PHP_FPM_FILES.entrypoint]).toBe(
        phpEntrypointSh({
          runtime: "php-fpm",
          framework: "wordpress",
          ...(wordpressSiteUrlPath === undefined ? {} : { wordpressSiteUrlPath }),
          webCommand: [PHP_FPM_FILES.supervisor],
        }),
      );
      expect(finalStage(image.dockerfile).join("\n")).not.toMatch(/artisan|laravel|APP_/i);
      expect(Object.keys(image.env).filter((name) => name.startsWith("APP_"))).toEqual([]);
    }
  });

  describe("the shared PHP runtime check", () => {
    const rules = (image: ReturnType<typeof render>) =>
      image.warnings.map((f) => `${f.severity} ${f.ruleId} ${f.file}`);

    it("passes OpsCrew's wp-config.php and Bedrock's settings, warning only that PHP-FPM keeps the environment", () => {
      const clearEnv = "medium php-runtime/fpm-clear-env usr/local/etc/php-fpm.d/www.conf";
      expect(rules(classic({ wordpress: { layout: "classic" } }))).toEqual([clearEnv]);
      expect(rules(bedrock())).toEqual([clearEnv]);
      expect(rules(composer())).toEqual([clearEnv]);
    });

    it("warns that the site's .htaccess is ignored", () => {
      expect(rules(classic())).toContain("medium php-runtime/wp-htaccess .htaccess");
    });

    it("warns when the site's own wp-config.php lets WordPress change its files", () => {
      const own = {
        layout: "classic" as const,
        wpConfig: "wp-config.php",
        files: { "wp-config.php": "<?php\nrequire_once ABSPATH . 'wp-settings.php';\n" },
      };
      expect(rules(classic({ wordpress: own }))).toContain(
        "medium php-runtime/wp-file-mods wp-config.php",
      );
    });

    it("refuses a site's own wp-config.php that shows errors to visitors", () => {
      const own = {
        layout: "classic" as const,
        wpConfig: "wp-config.php",
        files: { "wp-config.php": "<?php\ndefine('WP_DEBUG_DISPLAY', true);\n" },
      };
      expect(() => classic({ wordpress: own })).toThrow(/refused[\s\S]*WP_DEBUG_DISPLAY/);
    });

    it("refuses a Bedrock site whose config/application.php shows errors to visitors", () => {
      const site = bedrockSite();
      const application = site.files?.["config/application.php"] as string;
      expect(application).toContain("Config::define('WP_DEBUG_DISPLAY', false);");
      const shows = application.replace(
        "Config::define('WP_DEBUG_DISPLAY', false);",
        "Config::define('WP_DEBUG_DISPLAY', true);",
      );
      const wordpress = { ...site, files: { ...site.files, "config/application.php": shows } };
      expect(() => bedrock({ wordpress })).toThrow(/refused[\s\S]*WP_DEBUG_DISPLAY/);
    });
  });

  describe("refuses", () => {
    it("a WordPress app without its site", () => {
      expect(() => classic({ wordpress: undefined })).toThrow(/WordPress site's layout/);
    });

    it.each([
      ["classic", "public"],
      ["classic", "web"],
      ["bedrock", "."],
      ["bedrock", "public"],
      ["composer", "."],
      ["composer", "web"],
    ] as const)("a %s site served from %s", (layout, webRoot) => {
      const sites = { classic: classicSite, bedrock: bedrockSite, composer: composerSite };
      expect(() => classic({ wordpress: sites[layout](), webRoot })).toThrow(/is served from/);
    });

    it("a Bedrock site without its wp-config.php", () => {
      expect(() => bedrock({ wordpress: { layout: "bedrock" } })).toThrow(/web\/wp-config\.php/);
    });

    it("a Bedrock site without the text of its config/application.php, beside its web/", () => {
      const site = bedrockSite();
      const wpConfig = site.files?.["web/wp-config.php"] as string;
      const without = { ...site, files: { "web/wp-config.php": wpConfig } };
      expect(() => bedrock({ wordpress: without })).toThrow(
        /settings are in config\/application\.php, and its text is missing/,
      );
      // In a monorepo's app folder, its settings are in that folder's config/.
      const nested = {
        layout: "bedrock" as const,
        wpConfig: "apps/blog/web/wp-config.php",
        files: { "apps/blog/web/wp-config.php": wpConfig },
      };
      expect(() => bedrock({ wordpress: nested })).toThrow(/apps\/blog\/config\/application\.php/);
      const withIt = {
        ...nested,
        files: {
          ...nested.files,
          "apps/blog/config/application.php": site.files?.["config/application.php"] as string,
        },
      };
      expect(() => bedrock({ wordpress: withIt })).not.toThrow();
    });

    it("a Composer site without its wp-config.php, its WordPress folder or its uploads folder", () => {
      const { wpConfig: _config, files: _files, ...noConfig } = composerSite();
      expect(() => composer({ wordpress: noConfig })).toThrow(/public\/wp-config\.php/);
      const { core: _core, ...noCore } = composerSite();
      expect(() => composer({ wordpress: noCore })).toThrow(/WordPress folder and its uploads/);
      const { uploads: _uploads, ...noUploads } = composerSite();
      expect(() => composer({ wordpress: noUploads })).toThrow(/WordPress folder and its uploads/);
    });

    it.each([
      ["public", "public/uploads"],
      ["wordpress", "public/uploads"],
      ["public/wp", "uploads"],
      ["public/wp", "public/../uploads"],
      ["public/wp", "public/up loads"],
      ["public/wp", "public/uploads;"],
      ["public/wp", "public/.hidden/uploads"],
    ])("a Composer site's folders outside public/ or oddly named: %s and %s", (core, uploads) => {
      expect(() => composerAt(core, uploads)).toThrow(/a folder in public\//);
    });

    it("a site's file whose text it wasn't given", () => {
      expect(() => classic({ wordpress: { layout: "classic", htaccess: ".htaccess" } })).toThrow(
        /text of \.htaccess/,
      );
      expect(() =>
        bedrock({ wordpress: { layout: "bedrock", wpConfig: "web/wp-config.php" } }),
      ).toThrow(/text of web\/wp-config\.php/);
    });
  });
});

/**
 * The shell the supervisor runs with here: `sh` (dash on Linux CI), or OPSCREW_TEST_SH, such as
 * `busybox sh`. The fake nginx and PHP-FPM are Node scripts, which take SIGQUIT even though a
 * non-interactive shell starts its background jobs with it ignored (as real nginx and PHP-FPM do).
 * Windows has no POSIX signals between these processes, so the tests run on Linux and macOS.
 */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");

function shellWorks(): boolean {
  if (process.platform === "win32") return false;
  const result = spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", "echo ok"], {
    encoding: "utf8",
  });
  return result.stdout?.trim() === "ok";
}

/**
 * A fake nginx or php-fpm: it logs its start with its arguments, php-fpm creates its socket (a
 * plain file here), and on SIGQUIT it logs each one, waits OPSCREW_FAKE_<NAME>_DRAIN ms after the
 * first, logs its exit and exits 0. OPSCREW_FAKE_<NAME>_IGNORE ignores SIGQUIT,
 * OPSCREW_FAKE_<NAME>_LATE loses each SIGQUIT for that many ms after the start (as a server that
 * hasn't installed its handler yet, with SIGQUIT ignored as its shell started it), and
 * OPSCREW_FAKE_<NAME>_DIE exits 1 after that many ms on its own.
 */
const fake = (name: "nginx" | "php-fpm") => `#!${process.execPath}
const fs = require("fs");
const env = process.env;
const key = ${JSON.stringify(name === "nginx" ? "NGINX" : "FPM")};
const log = (line) => fs.appendFileSync(env.OPSCREW_FAKE_LOG, line + "\\n");
const late = Number(env["OPSCREW_FAKE_" + key + "_LATE"] || 0);
let ready = late === 0;
let quitting = false;
// Taken before the start is logged: the tests stop it as soon as they read that line.
process.on("SIGQUIT", () => {
  if (!ready) { log(${JSON.stringify(name)} + " quit lost"); return; }
  log(${JSON.stringify(name)} + " quit");
  if (env["OPSCREW_FAKE_" + key + "_IGNORE"] || quitting) return;
  quitting = true;
  setTimeout(() => { log(${JSON.stringify(name)} + " exit"); process.exit(0); }, Number(env["OPSCREW_FAKE_" + key + "_DRAIN"] || 0));
});
if (!ready) setTimeout(() => { ready = true; }, late);
log(${JSON.stringify(name)} + " start " + JSON.stringify(process.argv.slice(2)));
if (${JSON.stringify(name)} === "php-fpm") {
  if (env.OPSCREW_FAKE_FPM_FAIL) { log("php-fpm failed"); process.exit(1); }
  fs.writeFileSync(env.OPSCREW_FAKE_TMP + "/php-fpm.sock", "");
}
const die = env["OPSCREW_FAKE_" + key + "_DIE"];
if (die) setTimeout(() => { log(${JSON.stringify(name)} + " died"); process.exit(1); }, Number(die));
setInterval(() => {}, 1000);
`;

describe.skipIf(!shellWorks())(
  `the supervisor in ${SHELL.join(" ")}, with a fake nginx and PHP-FPM`,
  () => {
    let dir: string | undefined;
    afterEach(() => {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    interface Run {
      code: number | null;
      stderr: string;
      log: string[];
    }

    /**
     * Runs the supervisor (stop grace period `grace`), sends SIGTERM once nginx has started when
     * `term`, and returns how it ended.
     */
    async function supervise(o: {
      grace: number;
      term: boolean;
      env?: Record<string, string>;
    }): Promise<Run> {
      dir = mkdtempSync(join(tmpdir(), "opscrew-php-fpm-supervisor-"));
      const tmp = join(dir, "tmp");
      const bin = join(dir, "bin");
      mkdirSync(tmp);
      mkdirSync(bin);
      writeFileSync(join(bin, "nginx"), fake("nginx"), { mode: 0o755 });
      writeFileSync(join(bin, "php-fpm"), fake("php-fpm"), { mode: 0o755 });
      const script = join(dir, "supervisor.sh");
      writeFileSync(script, phpFpmSupervisorSh(o.grace, tmp), { mode: 0o755 });
      const logFile = join(dir, "log");
      writeFileSync(logFile, "");
      const child = spawn(SHELL[0] as string, [...SHELL.slice(1), script], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          OPSCREW_FAKE_LOG: logFile,
          OPSCREW_FAKE_TMP: tmp,
          ...o.env,
        },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      // "close": the supervisor's stderr is read to its end.
      const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
      const log = () => readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
      if (o.term) {
        const until = Date.now() + 15_000;
        while (!log().some((line) => line.startsWith("nginx start")) && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        child.kill("SIGTERM");
      }
      const code = await ended;
      expect(existsSync(join(tmp, "nginx"))).toBe(true);
      return { code, stderr, log: log() };
    }

    /** The log with each run of the same line as one: the supervisor repeats SIGQUIT each second. */
    const once = (log: string[]) => log.filter((line, i) => line !== log[i - 1]);

    it("drains nginx, then PHP-FPM, on SIGTERM and exits 0", async () => {
      const run = await supervise({
        grace: 10,
        term: true,
        env: { OPSCREW_FAKE_NGINX_DRAIN: "1500" },
      });
      expect(once(run.log)).toEqual([
        'php-fpm start ["--nodaemonize"]',
        'nginx start ["-e","/dev/stderr","-g","daemon off;"]',
        "nginx quit",
        "nginx exit",
        "php-fpm quit",
        "php-fpm exit",
      ]);
      expect(run.code, run.stderr).toBe(0);
    });

    it("drains nginx stopped before it took signals, by sending SIGQUIT again", async () => {
      const run = await supervise({
        grace: 10,
        term: true,
        env: { OPSCREW_FAKE_NGINX_LATE: "1200", OPSCREW_FAKE_NGINX_DRAIN: "300" },
      });
      expect(once(run.log)).toEqual([
        'php-fpm start ["--nodaemonize"]',
        'nginx start ["-e","/dev/stderr","-g","daemon off;"]',
        "nginx quit lost",
        "nginx quit",
        "nginx exit",
        "php-fpm quit",
        "php-fpm exit",
      ]);
      expect(run.stderr).not.toContain("did not stop");
      expect(run.code, run.stderr).toBe(0);
    });

    it("kills nginx when it outlasts the stop grace period, and PHP-FPM with it", async () => {
      const run = await supervise({
        grace: 4,
        term: true,
        env: { OPSCREW_FAKE_NGINX_IGNORE: "1", OPSCREW_FAKE_FPM_DRAIN: "3000" },
      });
      // No time is left for PHP-FPM: it gets SIGQUIT, then SIGKILL at once.
      expect(once(run.log).slice(0, 3)).toEqual([
        'php-fpm start ["--nodaemonize"]',
        'nginx start ["-e","/dev/stderr","-g","daemon off;"]',
        "nginx quit",
      ]);
      expect(run.log).not.toContain("nginx exit");
      expect(run.log).not.toContain("php-fpm exit");
      expect(run.stderr).toContain(
        "opscrew: nginx did not stop within 2 seconds of the stop signal, so it is killed.",
      );
      expect(run.stderr).toContain(
        "opscrew: php-fpm did not stop within 2 seconds of the stop signal, so it is killed.",
      );
      expect(run.code).toBe(1);
    });

    it("stops without starting nginx when PHP-FPM fails to start", async () => {
      const run = await supervise({ grace: 10, term: false, env: { OPSCREW_FAKE_FPM_FAIL: "1" } });
      expect(run.log).toEqual(['php-fpm start ["--nodaemonize"]', "php-fpm failed"]);
      expect(run.stderr).toContain("opscrew: php-fpm stopped as it started");
      expect(run.code).toBe(1);
    });

    it("stops PHP-FPM and the container when nginx stops by itself", async () => {
      const run = await supervise({
        grace: 10,
        term: false,
        env: { OPSCREW_FAKE_NGINX_DIE: "500" },
      });
      expect(once(run.log)).toEqual([
        'php-fpm start ["--nodaemonize"]',
        'nginx start ["-e","/dev/stderr","-g","daemon off;"]',
        "nginx died",
        "php-fpm quit",
        "php-fpm exit",
      ]);
      expect(run.stderr).toContain("opscrew: nginx stopped by itself, so the container stops.");
      expect(run.code).toBe(1);
    });
  },
);
