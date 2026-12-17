import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { dockerignore } from "../docker";
import { IMAGES, PHP_RUNTIME_IMAGES, type PhpMinor, TOOLS, toolDownloadUrl } from "../pins";
import { FRANKENPHP_SEAL } from "../workflow/build";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import {
  FRANKENPHP_OCTANE_BASE_STAGE,
  FRANKENPHP_OCTANE_FILES,
  type FrankenPhpOctaneOptions,
  renderFrankenPhpOctaneImage,
} from "./frankenphp-octane";
import { phpSizerEnv, phpSizingIni } from "./sizer";

function facts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return {
    name: "app",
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
    ...overrides,
  };
}

function options(o: Partial<FrankenPhpOctaneOptions> = {}): FrankenPhpOctaneOptions {
  return {
    build: { phpVersion: "8.4" },
    arch: "amd64",
    facts: facts(),
    extensions: [],
    ...o,
  };
}

const render = (o: Partial<FrankenPhpOctaneOptions> = {}) =>
  renderFrankenPhpOctaneImage(options(o));

/** Whether a POSIX `sh` runs here (Git Bash's on Windows), for the steps run in a shell. */
const SHELL_WORKS =
  spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";

/** The Dockerfile's final stage, from its last FROM. */
function finalStage(dockerfile: string): string[] {
  const lines = dockerfile.trimEnd().split("\n");
  return lines.slice(lines.findLastIndex((line) => line.startsWith("FROM ")));
}

/** The Dockerfile with each heredoc's body as `<path>`: the bodies are snapshotted on their own. */
const withoutBodies = (dockerfile: string) =>
  dockerfile.replace(/(<<'OPSCREW_EOF' (\S+)\n)[\s\S]*?\nOPSCREW_EOF\n/g, "$1<$2>\nOPSCREW_EOF\n");

const caddyfile = (o: Partial<FrankenPhpOctaneOptions> = {}) =>
  render(o).files[FRANKENPHP_OCTANE_FILES.caddyfile] as string;

describe("renderFrankenPhpOctaneImage", () => {
  it("renders a Laravel app's image", () => {
    const image = render();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    for (const [path, content] of Object.entries(image.files)) {
      if (path !== FRANKENPHP_OCTANE_FILES.entrypoint) expect(content).toMatchSnapshot(path);
    }
  });

  it("starts from the pinned Debian FrankenPHP image of the app's PHP minor", () => {
    for (const minor of ["8.2", "8.3", "8.4", "8.5"] as PhpMinor[]) {
      const { dockerfile } = render({ build: { phpVersion: minor } });
      expect(dockerfile).toContain(
        `\nFROM ${PHP_RUNTIME_IMAGES[minor].frankenphp.ref} AS ${FRANKENPHP_OCTANE_BASE_STAGE}\n`,
      );
      expect(PHP_RUNTIME_IMAGES[minor].frankenphp.ref).toMatch(/-trixie@sha256:/);
      expect(dockerfile.split("\n")[0]).toBe(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
      expect(finalStage(dockerfile)[0]).toBe(`FROM ${FRANKENPHP_OCTANE_BASE_STAGE}`);
    }
  });

  it("builds pcntl and the app's extensions into the stage the build starts from; posix comes with the image", () => {
    const { dockerfile } = render({ extensions: ["pdo_mysql", "redis", "posix", "mbstring"] });
    const base = dockerfile.indexOf(`AS ${FRANKENPHP_OCTANE_BASE_STAGE}\n`);
    const install = dockerfile.indexOf("    && install-php-extensions pcntl pdo_mysql /tmp/");
    const build = dockerfile.indexOf(`FROM ${FRANKENPHP_OCTANE_BASE_STAGE} AS build\n`);
    expect(base).toBeGreaterThan(0);
    expect(install).toBeGreaterThan(base);
    expect(build).toBeGreaterThan(install);
    expect(dockerfile).toContain("redis-6.3.0.tgz");
    expect(dockerfile).not.toMatch(/install-php-extensions[^\n]* posix/);
    // pcntl is built even when the app asks for nothing.
    expect(render().dockerfile).toContain("\nRUN install-php-extensions pcntl \\\n");
  });

  it("builds the app with the shared Composer stage on Debian, unzip included", () => {
    const { dockerfile } = render();
    expect(dockerfile).toContain(`FROM ${FRANKENPHP_OCTANE_BASE_STAGE} AS build\n`);
    expect(dockerfile).toContain("apt-get install -y --no-install-recommends unzip");
    expect(dockerfile).toContain(
      "RUN --mount=type=secret,id=COMPOSER_AUTH,env=COMPOSER_AUTH composer install --no-dev --no-scripts",
    );
    // With a front end, the Debian Node.js image, and the final stage takes /app from its stage.
    const vite = render({
      facts: facts({
        languages: ["javascript", "php"],
        packageManager: "npm",
        build: { installCommand: "npm ci", buildCommand: "npm run build" },
      }),
    }).dockerfile;
    expect(vite).toContain("FROM build AS assets");
    expect(vite).toMatch(/COPY --from=node:\d+-trixie-slim@sha256:/);
    expect(finalStage(vite)).toContain("COPY --from=assets /app /app");
  });

  it("checks frankenphp is the pinned image's, seals it, then loads pcntl, posix and OPcache", () => {
    const final = finalStage(render().dockerfile);
    const check = final.indexOf('RUN [ "$(command -v frankenphp)" = /usr/local/bin/frankenphp ]');
    const seal = final.indexOf(FRANKENPHP_SEAL);
    const ini = final.findIndex((line) =>
      line.includes('cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"'),
    );
    expect(check).toBeGreaterThan(0);
    expect(seal).toBeGreaterThan(check);
    expect(ini).toBeGreaterThan(seal);
    expect(final[ini]).toMatch(/^RUN /);
    const modules = final.slice(ini).join("\n");
    for (const module of ["pcntl", "posix", "Zend OPcache"]) {
      expect(modules).toContain(`"${module}"`);
    }
  });

  it("adds tini by its pinned SHA-256 for the image's architecture", () => {
    for (const arch of ["amd64", "arm64"] as const) {
      expect(finalStage(render({ arch }).dockerfile)).toContain(
        `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /usr/local/bin/tini`,
      );
    }
  });

  it("runs as uid 10001 under tini, without -g, through the shared entrypoint, with no CMD", () => {
    const final = finalStage(render().dockerfile);
    expect(final.slice(-4)).toEqual([
      "USER 10001:10001",
      "EXPOSE 8080",
      "STOPSIGNAL SIGTERM",
      `ENTRYPOINT ["/usr/local/bin/tini", "--", "${FRANKENPHP_OCTANE_FILES.entrypoint}"]`,
    ]);
    expect(final.some((line) => line.startsWith("CMD"))).toBe(false);
    expect(final.filter((line) => line.startsWith("USER "))).toEqual(["USER 10001:10001"]);
    expect(final).toContain("COPY --from=build /app /app");
  });

  it("copies Octane's FrankenPHP worker script into public/ at build, as root, when the app has none", () => {
    const final = finalStage(render().dockerfile);
    const copy = final.findIndex((line) => line.includes("frankenphp-worker.php"));
    expect(final[copy]).toMatch(/^RUN /);
    expect(copy).toBeGreaterThan(final.indexOf("COPY --from=build /app /app"));
    expect(copy).toBeLessThan(final.indexOf("USER 10001:10001"));
  });

  describe.skipIf(!SHELL_WORKS)("the worker script's step, run in a shell", () => {
    const STUB = "vendor/laravel/octane/src/Commands/stubs/frankenphp-worker.php";
    const MISSING =
      'opscrew: phpRuntime "frankenphp-octane" needs laravel/octane in composer.json; run composer require laravel/octane\n';

    /** Runs the step in a copy of `files` (by path) and returns its result and the app's folder. */
    function step(files: Record<string, string>) {
      const final = finalStage(render().dockerfile);
      const start = final.findIndex((line) => line.includes("frankenphp-worker.php"));
      const end = final.findIndex((line, i) => i >= start && !line.endsWith("\\"));
      const run = final
        .slice(start, end + 1)
        .join("\n")
        .replace(/^RUN /, "");
      const app = mkdtempSync(join(tmpdir(), "opscrew-frankenphp-worker-"));
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(join(app, path, ".."), { recursive: true });
        writeFileSync(join(app, path), content);
      }
      const result = spawnSync("sh", ["-c", run], { cwd: app, encoding: "utf8" });
      return { result, app };
    }

    it("stops the build, saying what to do, when the app doesn't require laravel/octane", () => {
      const { result, app } = step({ "public/index.php": "<?php\n" });
      try {
        expect(result.status).toBe(1);
        expect(result.stderr).toBe(MISSING);
      } finally {
        rmSync(app, { recursive: true, force: true });
      }
    });

    it("copies Octane's stub when the app has no worker script, and keeps the app's own", () => {
      const copied = step({ [STUB]: "<?php // Octane's stub\n", "public/index.php": "<?php\n" });
      const own = step({
        [STUB]: "<?php // Octane's stub\n",
        "public/frankenphp-worker.php": "<?php // the app's own\n",
      });
      try {
        expect(copied.result.status, copied.result.stderr).toBe(0);
        expect(readFileSync(join(copied.app, "public/frankenphp-worker.php"), "utf8")).toBe(
          "<?php // Octane's stub\n",
        );
        expect(own.result.status, own.result.stderr).toBe(0);
        expect(readFileSync(join(own.app, "public/frankenphp-worker.php"), "utf8")).toBe(
          "<?php // the app's own\n",
        );
      } finally {
        rmSync(copied.app, { recursive: true, force: true });
        rmSync(own.app, { recursive: true, force: true });
      }
    });
  });

  it("starts frankenphp run with OpsCrew's Caddyfile and LARAVEL_OCTANE, never octane:start", () => {
    const image = render();
    expect(image.files[FRANKENPHP_OCTANE_FILES.entrypoint]).toBe(
      phpEntrypointSh({
        runtime: "frankenphp-octane",
        framework: "laravel",
        webCommand: [
          "env",
          "LARAVEL_OCTANE=1",
          "frankenphp",
          "run",
          "--config",
          FRANKENPHP_OCTANE_FILES.caddyfile,
        ],
      }),
    );
    // env execs FrankenPHP, so it is still tini's one child.
    expect(image.files[FRANKENPHP_OCTANE_FILES.entrypoint]).toContain(
      "\nexec env LARAVEL_OCTANE=1 frankenphp run --config /etc/frankenphp/Caddyfile\n",
    );
    // frankenphp run never reads Octane's state file.
    expect(image.files[FRANKENPHP_OCTANE_FILES.entrypoint]).not.toMatch(
      /octane\.state_file|OCTANE_STATE_FILE/,
    );
    expect(image.dockerfile).not.toContain("OCTANE_STATE_FILE");
    const commands = image.dockerfile.split("\n").filter((l) => !l.trimStart().startsWith("#"));
    expect(commands.join("\n")).not.toContain("octane:start");
    // phpConfigCache false reaches the entrypoint.
    expect(
      render({ build: { phpVersion: "8.4", phpConfigCache: false } }).files[
        FRANKENPHP_OCTANE_FILES.entrypoint
      ],
    ).not.toContain("config:cache");
  });

  it("turns Caddy's admin API off and reads the sized worker count, in Octane's Caddyfile", () => {
    const file = caddyfile();
    const global = file.slice(file.indexOf("\n{\n"), file.indexOf("\n}\n"));
    expect(global).toContain("\n\tadmin off\n");
    expect(global).toContain("\n\t{$CADDY_GLOBAL_OPTIONS}\n");
    expect(global).toContain('\t\t\tfile "{$APP_PUBLIC_PATH}/frankenphp-worker.php"\n');
    expect(global).toContain("\t\t\tnum {$OPSCREW_PHP_WORKERS}\n");
    expect(file).not.toMatch(/^\s*admin (?!off)/m);
    for (const stub of [
      "CADDY_SERVER_ADMIN",
      "CADDY_SERVER_WORKER_DIRECTIVE",
      "CADDY_SERVER_WATCH_DIRECTIVES",
      "CADDY_EXTRA_CONFIG",
      "CADDY_SERVER_EXTRA_DIRECTIVES",
      "mercure",
    ]) {
      expect(file.replace(/^#.*\n/gm, "")).not.toContain(stub);
    }
    expect(file).toContain("\n{$CADDY_SERVER_SERVER_NAME} {\n");
    expect(file).toContain("\t\t\treplace authorization REDACTED\n");
    expect(file).toContain("\t\tencode zstd br gzip\n");
    expect(file).toContain("\t\t\ttry_files {path} frankenphp-worker.php\n");
  });

  it("sets the environment octane:start would, Caddy's state under /tmp, and no admin settings", () => {
    const final = finalStage(render().dockerfile);
    for (const line of [
      "ENV APP_BASE_PATH=/app",
      "ENV APP_PUBLIC_PATH=/app/public",
      "ENV MAX_REQUESTS=500",
      "ENV REQUEST_MAX_EXECUTION_TIME=60",
      'ENV CADDY_GLOBAL_OPTIONS="auto_https disable_redirects"',
      "ENV CADDY_SERVER_LOG_LEVEL=WARN",
      "ENV CADDY_SERVER_LOGGER=json",
      "ENV CADDY_SERVER_SERVER_NAME=http://:8080",
      "ENV XDG_CONFIG_HOME=/tmp/caddy/config",
      "ENV XDG_DATA_HOME=/tmp/caddy/data",
    ]) {
      expect(final).toContain(line);
    }
    expect(final.join("\n")).not.toContain("CADDY_SERVER_ADMIN");
    // Only the web server is Octane's: its command sets LARAVEL_OCTANE, not the image.
    expect(final.filter((line) => line.startsWith("ENV ")).join("\n")).not.toContain(
      "LARAVEL_OCTANE",
    );
    const custom = finalStage(
      render({ build: { phpVersion: "8.4", phpMaxRequests: 2000, phpRequestTimeoutSeconds: 120 } })
        .dockerfile,
    );
    expect(custom).toContain("ENV MAX_REQUESTS=2000");
    expect(custom).toContain("ENV REQUEST_MAX_EXECUTION_TIME=120");
  });

  it("sets PHP's memory_limit for every process before the sizing ini, and keeps OPcache on", () => {
    const final = finalStage(
      render({ build: { phpVersion: "8.4", phpMemoryLimitMb: 512 } }).dockerfile,
    );
    const memory = final.indexOf("ENV OPSCREW_PHP_MEMORY_LIMIT=512M");
    expect(memory).toBeGreaterThan(0);
    expect(memory).toBeLessThan(final.indexOf("COPY --from=opscrew-files / /"));
    const ini = render().files[FRANKENPHP_OCTANE_FILES.ini] as string;
    expect(ini).toContain("opcache.enable = 1\n");
    expect(ini).toContain("opcache.validate_timestamps = 0\n");
    expect(ini.endsWith(phpSizingIni("frankenphp-octane"))).toBe(true);
  });

  it("returns the sizer's, the entrypoint's and Octane's environment for the container", () => {
    const limits = { cpus: 2, memoryMb: 1024 };
    const build = { phpVersion: "8.4" as const, phpWorkers: 3 };
    const { env } = render({ build, planLimits: limits });
    expect(env).toMatchObject({
      ...phpSizerEnv("frankenphp-octane", build, limits),
      ...phpEntrypointEnv("frankenphp-octane", "laravel"),
      MAX_REQUESTS: "500",
    });
    expect(env.OPSCREW_PHP_FIXED_WORKERS).toBe("3");
    expect(env).not.toHaveProperty("LARAVEL_OCTANE");
    expect(env).not.toHaveProperty("OCTANE_STATE_FILE");
  });

  it("returns the build context's .dockerignore, with the PHP block", () => {
    expect(render().dockerignore).toBe(dockerignore(facts(), true));
    expect(render().dockerignore.split("\n")).toContain("vendor");
  });

  it("passes the shared PHP runtime check with no finding", () => {
    const image = render();
    expect(image.warnings).toEqual([]);
    const again = checkPhpRuntimeConfig({
      runtime: "frankenphp-octane",
      framework: "laravel",
      files: [
        { path: "Dockerfile", content: image.dockerfile },
        ...Object.entries(image.files).map(([path, content]) => ({
          path: path.slice(1),
          content,
        })),
      ],
      env: { ...image.env, OPSCREW_PHP_WORKERS: "4" },
    });
    expect(again).toEqual([]);
  });

  it("refuses an image whose environment would turn Caddy's admin API on", () => {
    expect(() => render({ env: { CADDY_GLOBAL_OPTIONS: "admin 0.0.0.0:2019" } })).toThrow(
      /OpsCrew refused the FrankenPHP image[\s\S]*Caddy's admin API is on/,
    );
  });
});
