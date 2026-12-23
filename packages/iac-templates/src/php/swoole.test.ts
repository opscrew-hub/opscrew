import {
  type AppBuild,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { describe, expect, it, vi } from "vitest";
import { testPlan } from "../__fixtures__/plans";
import {
  IMAGES,
  PECL_EXTENSIONS,
  PHP_RUNTIME_IMAGES,
  type PhpMinor,
  peclTarballUrl,
  TOOLS,
  toolDownloadUrl,
} from "../pins";
import { MAX_PAUSE_SECONDS, pauseRequests } from "../workflow/switch";
import { phpBuildStages } from "./build-stage";
import { phpEntrypointEnv, phpEntrypointSh } from "./entrypoint";
import { drainSecondsOf, stopGraceSecondsOf } from "./server";
import { phpSizerEnv, phpSizingIni } from "./sizer";
import {
  PHP_SWOOLE_BASE_STAGE,
  PHP_SWOOLE_FILES,
  type PhpSwooleOptions,
  phpSwooleRecreateWarning,
  phpSwooleStartSh,
  renderPhpSwooleImage,
} from "./swoole";

// The shared check, spied on: no input of the Swoole renderer's own makes it find a `high` problem
// in the files it renders.
vi.mock("@opscrew/secops", async (importOriginal) => {
  const secops = await importOriginal<typeof import("@opscrew/secops")>();
  return { ...secops, checkPhpRuntimeConfig: vi.fn(secops.checkPhpRuntimeConfig) };
});

const FACTS: ProjectFacts = {
  name: "shop",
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

function options(o: Partial<PhpSwooleOptions> = {}): PhpSwooleOptions {
  return {
    build: { phpVersion: "8.4" },
    arch: "amd64",
    facts: FACTS,
    extensions: [],
    drainSeconds: 60,
    ...o,
  };
}

const render = (o: Partial<PhpSwooleOptions> = {}) => renderPhpSwooleImage(options(o));

/** The Dockerfile's stages, each from its `FROM` line. */
function stages(dockerfile: string): string[][] {
  const out: string[][] = [];
  for (const line of dockerfile.trimEnd().split("\n")) {
    if (line.startsWith("FROM ")) out.push([]);
    out.at(-1)?.push(line);
  }
  return out;
}

/** The stage whose `FROM` line ends with `AS <name>`, or the final stage for none. */
function stage(dockerfile: string, name?: string): string[] {
  const all = stages(dockerfile);
  if (name === undefined) return all.at(-1) as string[];
  const found = all.find((lines) => (lines[0] as string).endsWith(` AS ${name}`));
  if (found === undefined) throw new Error(`No stage ${name}`);
  return found;
}

/**
 * The Dockerfile with each heredoc's body as `<path>`: the bodies are snapshotted on their own, and
 * the shared entrypoint's in its own tests.
 */
const withoutBodies = (dockerfile: string) =>
  dockerfile.replace(/(<<'OPSCREW_EOF' (\S+)\n)[\s\S]*?\nOPSCREW_EOF\n/g, "$1<$2>\nOPSCREW_EOF\n");

const state = (o: Partial<PhpSwooleOptions> = {}) =>
  render(o).files[PHP_SWOOLE_FILES.state] as string;

describe("renderPhpSwooleImage", () => {
  it("renders a Laravel app's image on Swoole", () => {
    const image = render();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    for (const [path, content] of Object.entries(image.files)) {
      if (path !== PHP_SWOOLE_FILES.entrypoint) expect(content).toMatchSnapshot(path);
    }
  });

  it("renders OpenSwoole on arm64 with the app's extensions", () => {
    const image = render({
      build: { phpVersion: "8.3", phpSwooleExtension: "openswoole" },
      arch: "arm64",
      extensions: ["redis", "pdo_mysql", "openswoole"],
    });
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
  });

  it("builds on the pinned PHP CLI Alpine image of the app's PHP minor, which keeps no compiler", () => {
    for (const minor of ["8.2", "8.3", "8.4", "8.5"] as PhpMinor[]) {
      const { dockerfile } = render({ build: { phpVersion: minor } });
      const image = PHP_RUNTIME_IMAGES[minor].cliAlpine.ref;
      expect(dockerfile.split("\n")[0]).toBe(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
      expect(stage(dockerfile, "opscrew-swoole")[0]).toBe(`FROM ${image} AS opscrew-swoole`);
      expect(stage(dockerfile, PHP_SWOOLE_BASE_STAGE)[0]).toBe(
        `FROM ${image} AS ${PHP_SWOOLE_BASE_STAGE}`,
      );
      expect(stage(dockerfile)[0]).toBe(`FROM ${PHP_SWOOLE_BASE_STAGE}`);
    }
  });

  it.each(["swoole", "openswoole"] as const)(
    "compiles %s from its PECL tarball, checked by SHA-256, with its pinned configure flags",
    (extension) => {
      const pin = PECL_EXTENSIONS[extension];
      const { dockerfile } = render({
        build: { phpVersion: "8.4", phpSwooleExtension: extension },
      });
      const build = stage(dockerfile, "opscrew-swoole").join("\n");
      expect(build).toContain(
        `\nADD --checksum=sha256:${pin.sha256} ${peclTarballUrl(extension, pin.version)} /tmp/opscrew-pecl/${extension}.tgz\n`,
      );
      expect(build).toContain(
        `    && cd /tmp/opscrew-pecl/${extension}/${extension}-${pin.version} \\`,
      );
      expect(build).toContain(`    && ./configure ${pin.configure.join(" ")} \\`);
      expect(build).toContain("RUN apk add --no-cache $PHPIZE_DEPS ");
      expect(build).toContain(`/usr/local/lib/opscrew-${extension}.deps`);
      // Only the extension and the list of the libraries it links go on, and those libraries.
      const base = stage(dockerfile, PHP_SWOOLE_BASE_STAGE);
      expect(base).toContain(
        "COPY --from=opscrew-swoole /usr/local/lib/php/extensions/ /usr/local/lib/php/extensions/",
      );
      expect(base.join("\n")).toContain(
        [
          // --upgrade: the versions the extension was compiled against, not the image's older ones.
          `RUN apk add --no-cache --upgrade $(cat /usr/local/lib/opscrew-${extension}.deps) \\`,
          `    && rm /usr/local/lib/opscrew-${extension}.deps \\`,
          `    && docker-php-ext-enable ${extension} \\`,
          `    && php -m | grep -qx ${extension}`,
        ].join("\n"),
      );
    },
  );

  it("installs no build tool where the app is built or runs", () => {
    const { dockerfile } = render({ extensions: ["redis", "intl"] });
    for (const name of [PHP_SWOOLE_BASE_STAGE, "build"]) {
      const text = stage(dockerfile, name).join("\n");
      expect(text).not.toContain("PHPIZE_DEPS");
      expect(text).not.toMatch(/\b(?:gcc|g\+\+|make|autoconf|phpize)\b/);
    }
    expect(stage(dockerfile).join("\n")).not.toMatch(/apk add|PHPIZE_DEPS|phpize/);
  });

  it("builds pcntl and the app's extensions, and none OpsCrew's image already loads", () => {
    const { dockerfile } = render({ extensions: ["redis", "pdo_mysql", "mbstring", "swoole"] });
    const base = stage(dockerfile, PHP_SWOOLE_BASE_STAGE).join("\n");
    const redis = PECL_EXTENSIONS.redis;
    expect(base).toContain(
      `ADD --checksum=sha256:${redis.sha256} ${peclTarballUrl("redis", redis.version)}`,
    );
    // posix, OPcache and mbstring come with the pinned image; Swoole from its own stage.
    expect(base).toContain(
      `    && install-php-extensions pcntl pdo_mysql /tmp/opscrew-pecl/redis/redis-${redis.version} \\`,
    );
    expect(base.indexOf("install-php-extensions pcntl")).toBeLessThan(
      base.indexOf("docker-php-ext-enable swoole"),
    );
  });

  it("builds the app with the shared build stage on Alpine, from the stage with its extensions", () => {
    const build = { phpVersion: "8.4", phpAuthoritativeAutoload: true } as const;
    const { dockerfile } = render({ build });
    const shared = phpBuildStages({
      runtime: "swoole",
      framework: "laravel",
      base: PHP_SWOOLE_BASE_STAGE,
      libc: "musl",
      facts: FACTS,
      build,
      stateFile: true,
    });
    expect(dockerfile).toContain(`\n${shared.stages.join("\n")}\n`);
    expect(dockerfile).toContain("--classmap-authoritative");
    expect(stage(dockerfile).join("\n")).toContain(shared.app.join("\n"));
  });

  it("runs as uid 10001 under tini without -g, through the shared entrypoint, with no CMD", () => {
    const final = stage(render().dockerfile);
    expect(final.slice(-3)).toEqual([
      "EXPOSE 8080",
      "STOPSIGNAL SIGTERM",
      `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_SWOOLE_FILES.entrypoint}"]`,
    ]);
    expect(final.some((line) => line.startsWith("CMD"))).toBe(false);
    expect(final.filter((line) => line.startsWith("USER "))).toEqual(["USER 10001:10001"]);
    expect(final).toContain('RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"');
  });

  it("adds tini by its pinned SHA-256 for the image's architecture", () => {
    for (const arch of ["amd64", "arm64"] as const) {
      expect(stage(render({ arch }).dockerfile)).toContain(
        `ADD --checksum=sha256:${TOOLS.tini.sha256[arch]} --chmod=755 ${toolDownloadUrl("tini", arch)} /usr/local/bin/tini`,
      );
    }
  });

  it("sets memory_limit's variable for every PHP process before its ini is in the image", () => {
    const final = stage(render({ build: { phpVersion: "8.4", phpMemoryLimitMb: 192 } }).dockerfile);
    const env = final.indexOf("ENV OPSCREW_PHP_MEMORY_LIMIT=192M");
    expect(env).toBeGreaterThan(0);
    expect(env).toBeLessThan(final.indexOf("COPY --from=opscrew-files / /"));
  });

  it("stops the build of an app without laravel/octane, whose Swoole server it starts", () => {
    const final = stage(render().dockerfile);
    expect(
      final.find((line) =>
        line.startsWith("RUN [ -f /app/vendor/laravel/octane/bin/swoole-server ]"),
      ),
    ).toMatch(/composer require laravel\/octane/);
  });

  describe("the files", () => {
    it("sizes the workers and serves from PHP's CLI with OPcache, never checking files again", () => {
      const ini = render().files[PHP_SWOOLE_FILES.ini] as string;
      expect(ini).toContain("opcache.validate_timestamps = 0\n");
      expect(ini.endsWith(phpSizingIni("swoole"))).toBe(true);
      expect(phpSizingIni("swoole")).toContain("opcache.enable_cli = 1");
    });

    it("starts through the shared entrypoint, which execs OpsCrew's Swoole start", () => {
      for (const phpConfigCache of [undefined, false]) {
        const files = render({ build: { phpVersion: "8.4", phpConfigCache } }).files;
        expect(files[PHP_SWOOLE_FILES.entrypoint]).toBe(
          phpEntrypointSh({
            runtime: "swoole",
            framework: "laravel",
            ...(phpConfigCache === undefined ? {} : { configCache: phpConfigCache }),
            webCommand: [PHP_SWOOLE_FILES.start],
            stateFile: true,
          }),
        );
      }
    });

    it("writes Octane's state file, then becomes Octane's Swoole server: never octane:start", () => {
      const start = render().files[PHP_SWOOLE_FILES.start] as string;
      expect(start).toBe(phpSwooleStartSh());
      const lines = start.split("\n");
      expect(lines[0]).toBe("#!/bin/sh");
      expect(lines).toContain("set -eu");
      expect(lines).toContain("export APP_BASE_PATH=/app LARAVEL_OCTANE=1");
      const write = lines.indexOf(`if ! php ${PHP_SWOOLE_FILES.state}; then`);
      const exec = lines.indexOf(
        "exec php /app/vendor/laravel/octane/bin/swoole-server /tmp/laravel/octane-server-state.json",
      );
      expect(write).toBeGreaterThan(0);
      expect(exec).toBeGreaterThan(write);
      const image = render();
      // Only comments name it.
      const code = [image.dockerfile, ...Object.values(image.files)]
        .flatMap((text) => text.split("\n"))
        .filter((line) => !/^\s*(?:#|\/\/|;)/.test(line));
      expect(code.filter((line) => line.includes("octane:start"))).toEqual([]);
    });

    it("writes the state file Octane's own start would, at the path the entrypoint checks", () => {
      const php = state();
      expect(php).toContain(
        "(new Laravel\\Octane\\Swoole\\ServerStateFile('/tmp/laravel/octane-server-state.json'))->writeState([",
      );
      expect(phpEntrypointEnv("swoole", "laravel", { stateFile: true }).OCTANE_STATE_FILE).toBe(
        "/tmp/laravel/octane-server-state.json",
      );
      for (const line of [
        "$workers = (int) getenv('OPSCREW_PHP_WORKERS');",
        "$taskWorkers = (int) getenv('OPSCREW_PHP_TASK_WORKERS');",
        "    'host' => '0.0.0.0',",
        "    'port' => 8080,",
        "        'worker_num' => $workers,",
        "        'reactor_num' => $workers,",
        "        'task_worker_num' => $taskWorkers,",
        "        'log_file' => '/dev/stderr',",
        "        'enable_coroutine' => false,",
        "    'taskSecret' => Laravel\\Octane\\Swoole\\TaskPayload::generateSecret(),",
      ]) {
        expect(php.split("\n")).toContain(line);
      }
    });

    it("drains for the drain seconds with reload_async off, and turns the tick off without task workers", () => {
      const lines = state({ drainSeconds: 75 }).split("\n");
      expect(lines).toContain("        'max_wait_time' => 75,");
      expect(lines).toContain("        'reload_async' => false,");
      expect(lines).toContain("        ...($taskWorkers === 0 ? ['tick' => false] : []),");
    });

    it("ends a request at the request timeout, over the app's own max_execution_time", () => {
      const lines = state().split("\n");
      const config = lines.indexOf("        ...config('octane'),");
      expect(config).toBeGreaterThan(0);
      // After the app's configuration, so it wins over a 0 there.
      expect(lines.indexOf("        'max_execution_time' => 60,")).toBe(config + 1);
      expect(
        state({ build: { phpVersion: "8.4", phpRequestTimeoutSeconds: 120 }, drainSeconds: 120 }),
      ).toContain("        'max_execution_time' => 120,\n");
    });

    it("recycles a worker after phpMaxRequests, Octane's 500 when left out", () => {
      expect(state()).toContain("$maxRequests = 500;\n");
      expect(state({ build: { phpVersion: "8.4", phpMaxRequests: 1000 } })).toContain(
        "$maxRequests = 1000;\n",
      );
    });
  });

  it("returns the environment of the sizer and the entrypoint", () => {
    const build = { phpVersion: "8.4", phpTaskWorkers: 2, phpWorkers: 6 } as const;
    const planLimits = { cpus: 2, memoryMb: 2048 };
    expect(render({ build, planLimits }).env).toEqual({
      ...phpSizerEnv("swoole", build, planLimits),
      ...phpEntrypointEnv("swoole", "laravel", { stateFile: true }),
    });
    expect(render({ build }).env.OPSCREW_PHP_TASK_WORKERS).toBe("2");
  });

  describe("the shared PHP runtime check", () => {
    it("passes with nothing to warn about", () => {
      for (const phpConfigCache of [true, false]) {
        expect(render({ build: { phpVersion: "8.4", phpConfigCache } }).warnings).toEqual([]);
      }
    });

    it("refuses the image when a high finding comes up", () => {
      vi.mocked(checkPhpRuntimeConfig).mockReturnValueOnce([
        {
          id: "high",
          ruleId: "php-runtime/caddy-admin",
          title: "A high finding",
          severity: "high",
          category: "exposure",
          file: "usr/local/bin/opscrew-entrypoint.sh",
          line: 3,
          description: "What is wrong.",
          remediation: "What to do.",
          source: "opscrew-php-runtime",
        },
      ]);
      expect(() => render()).toThrow(
        /OpsCrew refused the Swoole image it rendered[\s\S]*A high finding \(usr\/local\/bin\/opscrew-entrypoint\.sh:3\): What is wrong\. What to do\./,
      );
    });
  });

  describe("refuses inputs it can't render safely", () => {
    it("OpenSwoole on a PHP minor its pin leaves out", () => {
      expect(PECL_EXTENSIONS.openswoole.php).not.toContain("8.2");
      expect(() =>
        render({ build: { phpVersion: "8.2", phpSwooleExtension: "openswoole" } }),
      ).toThrow(/no verified pin of openswoole for PHP 8\.2/);
    });

    it.each([
      ["swoole", "openswoole"],
      ["openswoole", "swoole"],
    ] as const)("%s when the app requires %s", (phpSwooleExtension, other) => {
      expect(() =>
        render({ build: { phpVersion: "8.4", phpSwooleExtension }, extensions: [other] }),
      ).toThrow(new RegExp(`requires the PHP extension ${other}`));
    });

    it.each([59, 60.5])(
      "a drain of %s seconds under a 60 second request timeout",
      (drainSeconds) => {
        expect(() => render({ drainSeconds })).toThrow(/drain must be a whole number/);
      },
    );
  });
});

/**
 * `shop` as a Laravel app on the `swoole` runtime with `build` and `deploy`. The schema refuses
 * `swoole` until its smoke tests pass on amd64 and arm64 (`ENABLED_PHP_RUNTIMES`), so the plan is
 * parsed on `php-fpm` and the Swoole fields set on the parsed plan.
 */
function swoolePlan(
  build: Partial<Omit<AppBuild, "phpRuntime">> & { phpRuntime?: string } = {},
  deploy: Partial<DeployPlan["deploy"]> = {},
): DeployPlan {
  const base = testPlan({ domain: "shop.example.com" });
  const plan = DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      port: 8080,
      healthPath: "/up",
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "The test chose it.",
        runtime: { language: "php", version: "8.4" },
        probe: "php",
        phpRuntime: "php-fpm",
      },
    },
    deploy: { ...base.deploy, ...deploy },
  });
  const appBuild = plan.app.build as AppBuild;
  const app = { ...plan.app, build: { ...appBuild, phpRuntime: "swoole", ...build } };
  return { ...plan, app } as unknown as DeployPlan;
}

describe("a package registry's token in the app's npm settings", () => {
  it("is there for the front end's build and taken out of the /app the Swoole image gets", () => {
    const facts: ProjectFacts = {
      ...FACTS,
      packageManager: "npm",
      build: { buildCommand: "npm run build" },
    };
    for (const phpSwooleExtension of ["swoole", "openswoole"] as const) {
      const build = { phpVersion: "8.4", phpSwooleExtension } as const;
      const plain = render({ build, facts }).dockerfile;
      const { dockerfile } = render({ build, facts, npmTokenFiles: [".npmrc", "web/.yarnrc.yml"] });
      const step = dockerfile.indexOf("RUN node - '/app/.npmrc' '/app/web/.yarnrc.yml' <<'EOF'");
      expect(step).toBeGreaterThan(dockerfile.indexOf("npm run build"));
      expect(dockerfile.indexOf("COPY --from=assets /app /app")).toBeGreaterThan(step);
      // Without such a file the image keeps its bytes.
      expect(plain).not.toContain("registry's token");
      expect(render({ build, facts, npmTokenFiles: [] }).dockerfile).toBe(plain);
    }
  });
});

describe("the drain and stop grace on a server", () => {
  it("gives Docker's stop grace 10 seconds over max_wait_time, the drain", () => {
    for (const [build, deploy] of [
      [{}, {}],
      [{ phpRequestTimeoutSeconds: 300 }, {}],
      [{ phpRequestTimeoutSeconds: 10 }, { drainSeconds: 45 }],
    ] as const) {
      const plan = swoolePlan(build, deploy);
      expect(stopGraceSecondsOf(plan)).toBe(drainSecondsOf(plan) + 10);
      expect(() =>
        render({ drainSeconds: drainSecondsOf(plan), build: { phpVersion: "8.4", ...build } }),
      ).not.toThrow();
    }
  });
});

describe("phpSwooleRecreateWarning", () => {
  it("warns that Swoole holds a recreate deploy's requests for its whole max_wait_time", () => {
    const warning = phpSwooleRecreateWarning(swoolePlan({}, { strategy: "recreate" }));
    expect(warning).toMatch(/^Swoole waits its whole max_wait_time of 60 seconds/);
    expect(warning).toContain(`for at most ${MAX_PAUSE_SECONDS} seconds`);
    expect(warning).not.toContain("fail");
    expect(
      phpSwooleRecreateWarning(
        swoolePlan({ phpRequestTimeoutSeconds: 120 }, { strategy: "recreate" }),
      ),
    ).toContain("at least 120 seconds, and those it holds longer than that fail");
  });

  it("holds requests for as long as kamal-proxy's pause on a recreate deploy", () => {
    expect(MAX_PAUSE_SECONDS).toBe(90);
    expect(pauseRequests(swoolePlan({}, { strategy: "recreate" }))).toContain(
      `--max-pause ${MAX_PAUSE_SECONDS}s`,
    );
  });

  it("says nothing for a rolling deploy, OpenSwoole or another runtime", () => {
    expect(phpSwooleRecreateWarning(swoolePlan())).toBeUndefined();
    expect(
      phpSwooleRecreateWarning(
        swoolePlan({ phpSwooleExtension: "openswoole" }, { strategy: "recreate" }),
      ),
    ).toBeUndefined();
    const fpm = swoolePlan({ phpRuntime: "php-fpm" }, { strategy: "recreate" });
    expect(phpSwooleRecreateWarning(fpm)).toBeUndefined();
  });
});
