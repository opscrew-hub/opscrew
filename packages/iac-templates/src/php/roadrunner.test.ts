import type { ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { IMAGES, PHP_RUNTIME_IMAGES, type PhpMinor, TOOLS, toolDownloadUrl } from "../pins";
import { phpEntrypointEnv } from "./entrypoint";
import {
  PHP_ROADRUNNER_BASE_STAGE,
  PHP_ROADRUNNER_FILES,
  type PhpRoadRunnerOptions,
  ROADRUNNER_GRACE_BUFFER_SECONDS,
  renderPhpRoadRunnerImage,
} from "./roadrunner";
import { PHP_STOP_BUFFER_SECONDS } from "./server";
import { phpSizerEnv } from "./sizer";

/** Detection's facts for an app at the repository's root, with no front end to build. */
const FACTS: ProjectFacts = {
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
};

/** The locked packages of a Laravel Octane app on RoadRunner (spiral/roadrunner-http 4). */
const OCTANE_PACKAGES = { "spiral/roadrunner-http": "v4.2.3", "roadrunner/worker": "v3.8.2" };

/** A standalone app's own `.rr.yaml`. */
const STANDALONE_CONFIG = `# The app's own RoadRunner config.
version: "3"
server:
  command: "php worker.php"
http:
  address: 127.0.0.1:8000
  middleware: ["gzip"]
  pool:
    num_workers: 4
kv:
  local:
    driver: memory
`;

function options(o: Partial<PhpRoadRunnerOptions> = {}): PhpRoadRunnerOptions {
  return {
    framework: "laravel",
    build: { phpVersion: "8.4" },
    arch: "amd64",
    extensions: [],
    drainSeconds: 60,
    roadrunner: { binary: false, packages: OCTANE_PACKAGES },
    facts: FACTS,
    ...o,
  };
}

const render = (o: Partial<PhpRoadRunnerOptions> = {}) => renderPhpRoadRunnerImage(options(o));

const standalone = (o: Partial<PhpRoadRunnerOptions> = {}) =>
  render({
    framework: "php",
    roadrunner: { config: STANDALONE_CONFIG, binary: false, packages: OCTANE_PACKAGES },
    ...o,
  });

/** The rendered `.rr.yaml`, parsed. */
const config = (image: { files: Readonly<Record<string, string>> }) =>
  parse(image.files[PHP_ROADRUNNER_FILES.config] as string);

/** The Dockerfile's final stage, from its last FROM. */
function finalStage(dockerfile: string): string[] {
  const lines = dockerfile.trimEnd().split("\n");
  return lines.slice(lines.findLastIndex((line) => line.startsWith("FROM ")));
}

/** The Dockerfile with each heredoc's body as `<path>`; the bodies are checked on their own. */
const withoutBodies = (dockerfile: string) =>
  dockerfile.replace(/(<<'OPSCREW_EOF' (\S+)\n)[\s\S]*?\nOPSCREW_EOF\n/g, "$1<$2>\nOPSCREW_EOF\n");

describe("renderPhpRoadRunnerImage", () => {
  it("renders a Laravel Octane app's image", () => {
    const image = render();
    expect(withoutBodies(image.dockerfile)).toMatchSnapshot("Dockerfile");
    expect(image.files[PHP_ROADRUNNER_FILES.config]).toMatchSnapshot(".rr.yaml");
    expect(image.files[PHP_ROADRUNNER_FILES.ini]).toMatchSnapshot("ini");
    expect(image.warnings).toEqual([]);
  });

  it("starts from the pinned PHP CLI Debian image of the app's PHP minor", () => {
    for (const minor of ["8.2", "8.3", "8.4", "8.5"] as PhpMinor[]) {
      const { dockerfile } = render({ build: { phpVersion: minor } });
      expect(dockerfile).toContain(
        `\nFROM ${PHP_RUNTIME_IMAGES[minor].cliDebian.ref} AS ${PHP_ROADRUNNER_BASE_STAGE}\n`,
      );
      expect(dockerfile.split("\n")[0]).toBe(`# syntax=${IMAGES.dockerfileSyntax.ref}`);
    }
  });

  it("builds pcntl and sockets for Octane, sockets alone for a standalone app, with the app's extensions", () => {
    const octane = render({ extensions: ["pdo_mysql", "mbstring"] }).dockerfile;
    // mbstring, posix and OPcache come with the pinned image.
    expect(octane).toContain("RUN install-php-extensions pcntl pdo_mysql sockets \\\n");
    // The shared build stage starts from the stage with the extensions, as the final stage does.
    expect(octane.indexOf("install-php-extensions")).toBeLessThan(
      octane.indexOf(`FROM ${PHP_ROADRUNNER_BASE_STAGE} AS build`),
    );
    expect(finalStage(octane)[0]).toBe(`FROM ${PHP_ROADRUNNER_BASE_STAGE}`);
    expect(standalone().dockerfile).toContain("RUN install-php-extensions sockets \\\n");
  });

  it("copies the pinned static rr onto the PATH and tini by its pinned SHA-256", () => {
    const final = finalStage(render({ arch: "arm64" }).dockerfile);
    expect(final).toContain(`COPY --from=${IMAGES.roadrunner.ref} /usr/bin/rr /usr/local/bin/rr`);
    expect(final).toContain(
      `ADD --checksum=sha256:${TOOLS.tini.sha256.arm64} --chmod=755 ${toolDownloadUrl("tini", "arm64")} /usr/local/bin/tini`,
    );
  });

  it("runs as uid 10001 under tini (without -g, so its one child is the server) through the shared entrypoint, with no CMD", () => {
    const final = finalStage(render().dockerfile);
    expect(final).toContain("USER 10001:10001");
    expect(final).toContain(
      `ENTRYPOINT ["/usr/local/bin/tini", "--", "${PHP_ROADRUNNER_FILES.entrypoint}"]`,
    );
    expect(final.some((line) => line.startsWith("CMD"))).toBe(false);
    expect(final).toContain("STOPSIGNAL SIGTERM");
    expect(final).toContain("EXPOSE 8080");
  });

  it("starts rr serve with the rendered config directly, never octane:start", () => {
    for (const image of [render(), standalone()]) {
      const entrypoint = image.files[PHP_ROADRUNNER_FILES.entrypoint] as string;
      expect(entrypoint).toMatch(/\nexec rr serve -c \/app\/\.rr\.yaml\n$/);
      expect(entrypoint).not.toContain("octane:");
      expect(image.dockerfile).not.toContain("octane:start");
    }
  });

  it("stops the build of a Laravel app without laravel/octane, whose worker it starts", () => {
    const check = "RUN [ -f /app/vendor/bin/roadrunner-worker ]";
    const final = finalStage(render().dockerfile);
    const at = final.findIndex((line) => line.startsWith(check));
    expect(final[at]).toMatch(/composer require laravel\/octane.*exit 1/);
    expect(at).toBeGreaterThan(final.indexOf("COPY --from=build /app /app"));
    // An app with its own worker has no Octane.
    expect(standalone().dockerfile).not.toContain("laravel/octane");
  });

  it("copies OpsCrew's files after the app's, so its config replaces an .rr.yaml the app has", () => {
    const final = finalStage(render().dockerfile);
    const app = final.indexOf("COPY --from=build /app /app");
    const files = final.indexOf("COPY --from=opscrew-files / /");
    expect(app).toBeGreaterThan(0);
    expect(files).toBeGreaterThan(app);
    // Every PHP process in the image has memory_limit before the sizing ini arrives.
    expect(final.indexOf("ENV OPSCREW_PHP_MEMORY_LIMIT=256M")).toBeLessThan(files);
    expect(final).toContain('RUN cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"');
  });

  it("serves requests from PHP's CLI with OPcache on and 64 MiB of it per worker", () => {
    const ini = render().files[PHP_ROADRUNNER_FILES.ini] as string;
    expect(ini).toContain("opcache.enable_cli = 1");
    expect(ini).toContain("opcache.memory_consumption = 64");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: PHP's ini reads the variable.
    expect(ini).toContain("memory_limit = ${OPSCREW_PHP_MEMORY_LIMIT}");
  });

  it("returns the container's environment: the sizer's and the entrypoint's", () => {
    const build = { phpVersion: "8.4" as const, phpWorkers: 3 };
    const limits = { cpus: 2, memoryMb: 1024 };
    expect(render({ build, planLimits: limits }).env).toEqual({
      ...phpSizerEnv("roadrunner", build, limits),
      ...phpEntrypointEnv("roadrunner", "laravel"),
    });
    expect(standalone().env).toEqual(phpSizerEnv("roadrunner", {}));
  });

  describe("the .rr.yaml of a Laravel Octane app", () => {
    it("carries what Octane's flags would set, generated when the app has none", () => {
      expect(config(render())).toEqual({
        version: "3",
        rpc: { listen: "tcp://127.0.0.1:6001" },
        server: {
          command: "php /app/vendor/bin/roadrunner-worker",
          env: { APP_BASE_PATH: "/app", LARAVEL_OCTANE: "1" },
        },
        http: {
          address: "0.0.0.0:8080",
          middleware: ["static"],
          static: { dir: "/app/public", forbid: [".php", ".htaccess"] },
          pool: {
            // biome-ignore lint/suspicious/noTemplateCurlyInString: RoadRunner reads the variable.
            num_workers: "${OPSCREW_PHP_WORKERS}",
            max_jobs: 500,
            destroy_timeout: "60s",
            supervisor: { exec_ttl: "60s" },
          },
        },
        logs: { mode: "production", level: "warn", output: "stdout", encoding: "json" },
        endure: { grace_period: `${60 + ROADRUNNER_GRACE_BUFFER_SECONDS}s` },
      });
    });

    it("lets requests run phpRequestTimeoutSeconds and drains for the drain seconds", () => {
      const image = render({
        build: { phpVersion: "8.4", phpRequestTimeoutSeconds: 90, phpMaxRequests: 1000 },
        drainSeconds: 120,
      });
      const { http, endure } = config(image);
      expect(http.pool.supervisor.exec_ttl).toBe("90s");
      expect(http.pool.max_jobs).toBe(1000);
      // At least the drain, above rr's own 60 s pool default and 30 s grace; rr exits before
      // Docker's stop grace (the drain plus PHP_STOP_BUFFER_SECONDS) runs out.
      expect(http.pool.destroy_timeout).toBe("120s");
      expect(endure.grace_period).toBe("125s");
      expect(ROADRUNNER_GRACE_BUFFER_SECONDS).toBeLessThan(PHP_STOP_BUFFER_SECONDS);
    });

    it("layers those settings over an .rr.yaml the app has, keeping the rest", () => {
      const own = `version: "3"\nhttp:\n  address: :9000\n  middleware: [gzip]\n  pool:\n    num_workers: 12\nkv:\n  local:\n    driver: memory\n`;
      const rr = config(
        render({ roadrunner: { config: own, binary: false, packages: OCTANE_PACKAGES } }),
      );
      expect(rr.kv).toEqual({ local: { driver: "memory" } });
      expect(rr.http.address).toBe("0.0.0.0:8080");
      expect(rr.http.middleware).toEqual(["static"]);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: RoadRunner reads the variable.
      expect(rr.http.pool.num_workers).toBe("${OPSCREW_PHP_WORKERS}");
      expect(rr.server.command).toBe("php /app/vendor/bin/roadrunner-worker");
    });

    it("generates it when the app's .rr.yaml is empty, as octane:start leaves one", () => {
      const empty = render({
        roadrunner: { config: "", binary: false, packages: OCTANE_PACKAGES },
      });
      expect(empty.files[PHP_ROADRUNNER_FILES.config]).toBe(
        render().files[PHP_ROADRUNNER_FILES.config],
      );
    });
  });

  describe("a standalone RoadRunner app", () => {
    it("keeps its own worker and middleware, with OpsCrew's listeners, workers and drain", () => {
      const rr = config(standalone({ drainSeconds: 75 }));
      expect(rr).toEqual({
        version: "3",
        server: { command: "php worker.php" },
        http: {
          address: "0.0.0.0:8080",
          middleware: ["gzip"],
          pool: {
            // biome-ignore lint/suspicious/noTemplateCurlyInString: RoadRunner reads the variable.
            num_workers: "${OPSCREW_PHP_WORKERS}",
            destroy_timeout: "75s",
            supervisor: { exec_ttl: "60s" },
          },
        },
        kv: { local: { driver: "memory" } },
        rpc: { listen: "tcp://127.0.0.1:6001" },
        endure: { grace_period: "80s" },
      });
      expect(standalone().files[PHP_ROADRUNNER_FILES.config]).toMatch(
        /^# The app's own RoadRunner config\./m,
      );
    });

    it("sets max_jobs only when phpMaxRequests is set", () => {
      const rr = config(standalone({ build: { phpVersion: "8.4", phpMaxRequests: 200 } }));
      expect(rr.http.pool.max_jobs).toBe(200);
    });

    it("runs no artisan step and has none of Octane's settings", () => {
      const image = standalone();
      expect(image.files[PHP_ROADRUNNER_FILES.entrypoint]).not.toContain("artisan");
      expect(image.files[PHP_ROADRUNNER_FILES.config]).not.toMatch(
        /LARAVEL_OCTANE|APP_BASE_PATH|roadrunner-worker|static/,
      );
      expect(image.dockerfile).not.toMatch(/pcntl|OCTANE_STATE_FILE/);
    });

    it("needs the app's own .rr.yaml", () => {
      expect(() =>
        render({ framework: "php", roadrunner: { binary: false, packages: OCTANE_PACKAGES } }),
      ).toThrow(/A RoadRunner app without Laravel Octane needs its own \.rr\.yaml/);
      expect(() =>
        render({
          framework: "php",
          roadrunner: { config: "\n", binary: false, packages: OCTANE_PACKAGES },
        }),
      ).toThrow(/needs its own \.rr\.yaml/);
    });
  });

  describe("the shared PHP runtime check", () => {
    it("passes the rendered files of both modes", () => {
      expect(render().warnings).toEqual([]);
      expect(standalone().warnings).toEqual([]);
    });

    it("refuses an app's .rr.yaml that isn't version 3", () => {
      const own = "version: '2.7'\nserver:\n  command: php worker.php\n";
      expect(() =>
        standalone({ roadrunner: { config: own, binary: false, packages: OCTANE_PACKAGES } }),
      ).toThrow(/RoadRunner config isn't version "3"/);
    });

    it("refuses an app's listener open beyond loopback, and a worker user switch", () => {
      const metrics = `${STANDALONE_CONFIG}metrics:\n  address: 0.0.0.0:2112\n`;
      expect(() =>
        standalone({ roadrunner: { config: metrics, binary: false, packages: OCTANE_PACKAGES } }),
      ).toThrow(/OpsCrew refused the RoadRunner image[\s\S]*metrics\.address/);
      const user = STANDALONE_CONFIG.replace(
        '  command: "php worker.php"',
        "  user: www-data\n  command: php worker.php",
      );
      expect(() =>
        standalone({ roadrunner: { config: user, binary: false, packages: OCTANE_PACKAGES } }),
      ).toThrow(/switches its workers' user/);
    });

    it("refuses an app with an rr binary at its root", () => {
      expect(() => render({ roadrunner: { binary: true, packages: OCTANE_PACKAGES } })).toThrow(
        /The repository's own rr binary would run/,
      );
    });
  });

  describe("RoadRunner's PHP packages", () => {
    it("warns about a worker package for RoadRunner 2.x", () => {
      const { warnings } = render({
        roadrunner: {
          binary: false,
          packages: { "spiral/roadrunner-http": "v2.2.0", "spiral/roadrunner-worker": "v2.3.0" },
        },
      });
      expect(warnings.map((w) => [w.severity, w.ruleId, w.title])).toEqual([
        [
          "medium",
          "php-runtime/rr-php-package",
          "spiral/roadrunner-http 2.2.0 is for RoadRunner 2.x",
        ],
        [
          "medium",
          "php-runtime/rr-php-package",
          "spiral/roadrunner-worker 2.3.0 is for RoadRunner 2.x",
        ],
      ]);
      expect(warnings[1]?.remediation).toContain("composer require spiral/roadrunner-worker:^3");
      expect(warnings[0]?.file).toBe("composer.lock");
    });

    it("takes spiral/roadrunner-http 3 and 4 with their worker 3", () => {
      for (const packages of <Record<string, string>[]>[
        { "spiral/roadrunner-http": "3.6.1", "spiral/roadrunner-worker": "3.6.0" },
        { "spiral/roadrunner-http": "v4.2.3", "roadrunner/worker": "v3.8.2" },
      ]) {
        expect(render({ roadrunner: { binary: false, packages } }).warnings).toEqual([]);
      }
    });

    it("warns when an Octane app has no spiral/roadrunner-http, which Octane's worker needs", () => {
      const { warnings } = render({ roadrunner: { binary: false, packages: {} } });
      expect(warnings.map((w) => w.title)).toEqual([
        "Octane's RoadRunner worker needs spiral/roadrunner-http",
      ]);
      // A standalone app brings its own worker.
      expect(
        standalone({
          roadrunner: { config: STANDALONE_CONFIG, binary: false, packages: {} },
        }).warnings,
      ).toEqual([]);
    });
  });

  describe("an app's .rr.yaml that RoadRunner reads otherwise than it looks", () => {
    const own = (config: string) => ({ config, binary: false, packages: OCTANE_PACKAGES });
    /** The standalone config with the static middleware serving its folder, with `forbid` lines. */
    const withStatic = (forbid: string) =>
      STANDALONE_CONFIG.replace(
        '  middleware: ["gzip"]\n',
        `  middleware: ["static"]\n  static:\n    dir: .\n${forbid}`,
      );

    it("refuses a top-level include, whose files RoadRunner reads over OpsCrew's settings", () => {
      // \u0130 is the dotted capital I, which RoadRunner (Go) lower-cases to a plain i.
      for (const key of ["include", "Include", "\u0130nclude"]) {
        const config = `${STANDALONE_CONFIG}${key}: [.rr.prod.yaml]\n`;
        expect(() => standalone({ roadrunner: own(config) }), key).toThrow(
          /The app's \.rr\.yaml includes other files \(include\)[\s\S]*fold the included settings into \.rr\.yaml, then run OpsCrew again/,
        );
        expect(() => render({ roadrunner: own(config) }), key).toThrow(/includes other files/);
      }
    });

    it("refuses two keys that RoadRunner folds into one, the dotted capital I included", () => {
      const config = STANDALONE_CONFIG.replace(
        'version: "3"\n',
        'version: "3"\nrpc:\n  l\u0130sten: tcp://0.0.0.0:6001\n  listen: tcp://127.0.0.1:6001\n',
      );
      expect(() => standalone({ roadrunner: own(config) })).toThrow(
        /has both rpc\.l\u0130sten and rpc\.listen, which RoadRunner reads as one setting/,
      );
    });

    it("writes OpsCrew's settings onto the app's own keys, whatever their case", () => {
      const octane = render({
        roadrunner: own(
          'version: "3"\nHTTP:\n  address: 127.0.0.1:8000\n  pool:\n    destroy_timeout: 1s\n',
        ),
      });
      const text = octane.files[PHP_ROADRUNNER_FILES.config] as string;
      expect(text.match(/^http:/gim)).toHaveLength(1);
      expect(text.match(/destroy_timeout/gi)).toHaveLength(1);
      expect(config(octane).HTTP).toMatchObject({
        address: "0.0.0.0:8080",
        pool: { destroy_timeout: "60s" },
      });

      const app = standalone({
        roadrunner: own(
          STANDALONE_CONFIG.replace(
            "  pool:\n    num_workers: 4\n",
            "  Pool:\n    num_workers: 4\n    Destroy_Timeout: 1s\n",
          ),
        ),
      });
      const rr = config(app);
      expect(rr.http.Pool).toEqual({
        // biome-ignore lint/suspicious/noTemplateCurlyInString: RoadRunner reads the variable.
        num_workers: "${OPSCREW_PHP_WORKERS}",
        Destroy_Timeout: "60s",
        supervisor: { exec_ttl: "60s" },
      });
      expect(rr.http.pool).toBeUndefined();
    });

    it("refuses two keys in one mapping that differ only in case", () => {
      const twice = `${STANDALONE_CONFIG}HTTP:\n  address: 0.0.0.0:9000\n`;
      expect(() => standalone({ roadrunner: own(twice) })).toThrow(
        /The app's \.rr\.yaml has both http and HTTP, which RoadRunner reads as one setting/,
      );
      const nested = STANDALONE_CONFIG.replace(
        "    num_workers: 4\n",
        "    num_workers: 4\n    NUM_WORKERS: 2\n",
      );
      expect(() => standalone({ roadrunner: own(nested) })).toThrow(
        /both http\.pool\.num_workers and http\.pool\.NUM_WORKERS/,
      );
    });

    it("never serves a .php or .htaccess file as it is, keeping the app's own forbidden files", () => {
      const standaloneRr = config(
        standalone({ roadrunner: own(withStatic('    forbid: [".env", ".yaml", ".php"]\n')) }),
      );
      expect(standaloneRr.http.static).toEqual({
        dir: ".",
        forbid: [".env", ".yaml", ".php", ".htaccess"],
      });
      expect(config(standalone({ roadrunner: own(withStatic("")) })).http.static.forbid).toEqual([
        ".php",
        ".htaccess",
      ]);
      // An empty forbid forbids nothing of the app's own.
      expect(
        config(standalone({ roadrunner: own(withStatic("    forbid:\n")) })).http.static.forbid,
      ).toEqual([".php", ".htaccess"]);
      // With no static middleware, nothing to forbid.
      expect(config(standalone()).http.static).toBeUndefined();

      const octaneRr = config(
        render({
          roadrunner: own(
            'version: "3"\nhttp:\n  static:\n    dir: public\n    forbid: [".env", ".yaml"]\n',
          ),
        }),
      );
      expect(octaneRr.http.static).toEqual({
        dir: "/app/public",
        forbid: [".env", ".yaml", ".php", ".htaccess"],
      });
    });

    it("says which key must be a mapping when the app's holds a value", () => {
      for (const [config, key] of [
        ['version: "3"\nhttp:\n', "http"],
        ['version: "3"\nhttp: on\n', "http"],
        ['version: "3"\nhttp:\n  pool: 4\n', "http.pool"],
      ]) {
        expect(() => render({ roadrunner: own(config as string) }), config).toThrow(
          `The app's .rr.yaml sets ${key} to a value, where RoadRunner expects a mapping of settings: fix ${key} in .rr.yaml, then run OpsCrew again.`,
        );
      }
      expect(() =>
        standalone({
          roadrunner: own(withStatic('    forbid: ".php"\n')),
        }),
      ).toThrow(
        "The app's .rr.yaml sets http.static.forbid to a value, where RoadRunner expects a list",
      );
    });
  });

  describe("refuses inputs it can't render safely", () => {
    it("a drain shorter than the request timeout, or not whole seconds", () => {
      expect(() =>
        render({ build: { phpVersion: "8.4", phpRequestTimeoutSeconds: 90 }, drainSeconds: 60 }),
      ).toThrow(/drain of 60 seconds is shorter than the 90 seconds a request may run/);
      expect(() => render({ drainSeconds: 60.5 })).toThrow(/whole number of seconds/);
    });

    it("an app's .rr.yaml that isn't a YAML mapping", () => {
      for (const own of ["version: [", "- a\n- b\n"]) {
        expect(() =>
          standalone({ roadrunner: { config: own, binary: false, packages: OCTANE_PACKAGES } }),
        ).toThrow(/The app's \.rr\.yaml/);
      }
    });
  });
});

describe("a package registry's token in the app's npm settings", () => {
  it("is there for the front end's build and taken out of the /app the RoadRunner image gets", () => {
    const facts: ProjectFacts = {
      ...FACTS,
      packageManager: "npm",
      build: { buildCommand: "npm run build" },
    };
    for (const image of [render, standalone]) {
      const plain = image({ facts }).dockerfile;
      const { dockerfile } = image({ facts, npmTokenFiles: [".npmrc", "web/.yarnrc.yml"] });
      const step = dockerfile.indexOf("RUN node - '/app/.npmrc' '/app/web/.yarnrc.yml' <<'EOF'");
      expect(step).toBeGreaterThan(dockerfile.indexOf("npm run build"));
      expect(dockerfile.indexOf("COPY --from=assets /app /app")).toBeGreaterThan(step);
      // Without such a file the image keeps its bytes.
      expect(plain).not.toContain("registry's token");
      expect(image({ facts, npmTokenFiles: [] }).dockerfile).toBe(plain);
    }
  });
});

describe("the shared build stage in the RoadRunner image", () => {
  it("builds a Laravel app with its views and gives the final stage its storage and caches", () => {
    const { dockerfile } = render({ build: { phpVersion: "8.4", phpAuthoritativeAutoload: true } });
    expect(dockerfile).toContain(`\nFROM ${PHP_ROADRUNNER_BASE_STAGE} AS build\n`);
    expect(dockerfile).toContain("php artisan view:cache");
    expect(dockerfile).toContain("--classmap-authoritative");
    const final = finalStage(dockerfile).join("\n");
    expect(final).toContain("chown -R 10001:10001 storage");
    // rr serve never reads Octane's state file: no path for it, and no check of it at start.
    expect(final).not.toContain("OCTANE_STATE_FILE");
    expect(render().files[PHP_ROADRUNNER_FILES.entrypoint]).not.toMatch(
      /octane\.state_file|OCTANE_STATE_FILE/,
    );
  });

  it("builds a standalone app with no Laravel step", () => {
    const { dockerfile } = standalone();
    expect(dockerfile).toContain(`\nFROM ${PHP_ROADRUNNER_BASE_STAGE} AS build\n`);
    expect(dockerfile).not.toMatch(/artisan|storage|laravel/);
  });
});
