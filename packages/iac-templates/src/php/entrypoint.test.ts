import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import type { PhpFramework } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import {
  type PhpEntrypointOptions,
  type PhpEntrypointRoots,
  phpEntrypointEnv,
  phpEntrypointSh,
} from "./entrypoint";
import { phpSizerEnv, type SizedPhpRuntime } from "./sizer";

/** The sized worker count, as the web command reads it. */
const WORKERS = `\${OPSCREW_PHP_WORKERS}`;

/** Web commands like the runtime renderers' (T8305–T8308), with the sized worker count. */
const WEB: Readonly<Record<SizedPhpRuntime, readonly string[]>> = {
  "frankenphp-octane": [
    "php",
    "artisan",
    "octane:start",
    "--server=frankenphp",
    "--host=0.0.0.0",
    "--port=8080",
    "--admin-port=2019",
    `--workers=${WORKERS}`,
    "--no-interaction",
  ],
  swoole: [
    "php",
    "artisan",
    "octane:start",
    "--server=swoole",
    "--host=0.0.0.0",
    "--port=8080",
    `--workers=${WORKERS}`,
    "--task-workers=0",
    "--no-interaction",
  ],
  roadrunner: [
    "php",
    "artisan",
    "octane:start",
    "--server=roadrunner",
    "--host=0.0.0.0",
    "--port=8080",
    "--rpc-host=127.0.0.1",
    "--rpc-port=6001",
    `--workers=${WORKERS}`,
    "--no-interaction",
  ],
  "php-fpm": ["/usr/local/bin/opscrew-fpm-supervisor"],
};

/** Each runtime with the frameworks it serves (the plan schema's matrix). */
const CASES: readonly [SizedPhpRuntime, PhpFramework][] = [
  ["frankenphp-octane", "laravel"],
  ["swoole", "laravel"],
  ["roadrunner", "laravel"],
  ["roadrunner", "php"],
  ["php-fpm", "laravel"],
  ["php-fpm", "symfony"],
  ["php-fpm", "wordpress"],
  ["php-fpm", "php"],
];

describe("phpEntrypointEnv", () => {
  it("puts Laravel's caches, views and Octane's state file under /tmp/laravel", () => {
    expect(phpEntrypointEnv("frankenphp-octane", "laravel")).toEqual({
      APP_CONFIG_CACHE: "/tmp/laravel/config.php",
      APP_ROUTES_CACHE: "/tmp/laravel/routes.php",
      APP_EVENTS_CACHE: "/tmp/laravel/events.php",
      VIEW_COMPILED_PATH: "/tmp/laravel/views",
      OCTANE_STATE_FILE: "/tmp/laravel/octane-server-state.json",
    });
    expect(phpEntrypointEnv("php-fpm", "laravel")).not.toHaveProperty("OCTANE_STATE_FILE");
  });

  it("puts Symfony's cache and logs under /tmp/symfony, and sets nothing for the others", () => {
    expect(phpEntrypointEnv("php-fpm", "symfony")).toEqual({
      APP_CACHE_DIR: "/tmp/symfony/cache",
      APP_LOG_DIR: "/tmp/symfony/log",
    });
    expect(phpEntrypointEnv("php-fpm", "wordpress")).toEqual({});
    expect(phpEntrypointEnv("roadrunner", "php")).toEqual({});
  });
});

describe("phpEntrypointSh", () => {
  it("passes the shared PHP runtime validator as a start-time script", () => {
    for (const [runtime, framework] of CASES) {
      for (const configCache of [true, false]) {
        const findings = checkPhpRuntimeConfig({
          runtime,
          framework,
          configCache,
          files: [
            {
              path: "opscrew-entrypoint.sh",
              content: phpEntrypointSh({
                runtime,
                framework,
                configCache,
                webCommand: WEB[runtime],
              }),
            },
          ],
          env: {
            ...phpSizerEnv(runtime, {}),
            ...phpEntrypointEnv(runtime, framework),
            // The frankenphp-octane renderer pins Caddy's admin port; the check asks for it.
            CADDY_SERVER_ADMIN_PORT: "2019",
          },
        });
        expect(findings, `${runtime} ${framework}`).toEqual([]);
      }
    }
  });

  it("starts with a shebang, set -eu and the app's folder", () => {
    const script = phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand: ["x"] });
    expect(script.split("\n").slice(0, 1)).toEqual(["#!/bin/sh"]);
    expect(script).toContain("\nset -eu\numask 077\ncd '/app'\n");
    expect(script).toContain("_opscrew_root='/sys/fs/cgroup'");
    expect(script.trimEnd().split("\n").at(-1)).toBe("exec x");
  });

  it("quotes only the web command's words that read a variable", () => {
    const script = phpEntrypointSh({
      runtime: "swoole",
      framework: "laravel",
      webCommand: WEB.swoole,
    });
    expect(script.trimEnd().split("\n").at(-1)).toBe(
      `exec php artisan octane:start --server=swoole --host=0.0.0.0 --port=8080 "--workers=${WORKERS}" --task-workers=0 --no-interaction`,
    );
  });

  it.each([
    ["a space", ["php", "a b"]],
    ["a semicolon", ["php;", "x"]],
    ["a command substitution", ["$(id)"]],
    ["a bare variable", ["$HOME"]],
    ["a quote", ["it's"]],
    ["an empty word", ["php", ""]],
  ])("refuses a web command word with %s", (_name, webCommand) => {
    expect(() => phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand })).toThrow(
      /can hold only/,
    );
  });

  it("refuses an empty web command and roots with a single quote", () => {
    expect(() => phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand: [] })).toThrow(
      /can't be empty/,
    );
    const roots = { app: "/app", tmp: "/t'mp", cgroup: "/sys/fs/cgroup" };
    expect(() =>
      phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand: ["x"] }, roots),
    ).toThrow(/single quote/);
  });
});

/**
 * The shell the harness runs the entrypoint with: `sh` (dash on Debian and Ubuntu, so on Linux
 * CI), or OPSCREW_TEST_SH, such as `dash` or `busybox sh`.
 */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");

function shellWorks(): boolean {
  try {
    const result = spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", "echo ok"], {
      encoding: "utf8",
    });
    return result.stdout?.trim() === "ok";
  } catch {
    return false;
  }
}

/**
 * A fake `php`: it logs its arguments, fails when one of them is OPSCREW_FAKE_FAIL, and answers
 * `php -r` (the Octane state-file check) with OPSCREW_FAKE_STATE_FILE.
 */
const FAKE_PHP = `#!/bin/sh
printf '%s\\n' "php $*" >> "$OPSCREW_FAKE_LOG"
for arg in "$@"; do
  if [ "$arg" = "\${OPSCREW_FAKE_FAIL:-}" ]; then echo "fake php: $arg failed" >&2; exit 1; fi
done
if [ "$3" = "-r" ]; then printf '%s' "\${OPSCREW_FAKE_STATE_FILE:-}"; fi
`;

const MIB = 1024 * 1024;

describe.skipIf(!shellWorks())(`the entrypoint in ${SHELL.join(" ")}, with a fake php`, () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A fake container: the app with its prewarmed views, /tmp, cgroup files of 2 CPUs and 1 GiB. */
  function container(o: { prewarm?: boolean } = {}): PhpEntrypointRoots {
    dir = mkdtempSync(join(tmpdir(), "opscrew-php-entrypoint-")).replaceAll("\\", "/");
    const roots = { app: `${dir}/app`, tmp: `${dir}/tmp`, cgroup: `${dir}/cgroup` };
    mkdirSync(roots.app, { recursive: true });
    mkdirSync(roots.tmp);
    mkdirSync(roots.cgroup);
    mkdirSync(`${dir}/bin`);
    writeFileSync(`${dir}/bin/php`, FAKE_PHP, { mode: 0o755 });
    writeFileSync(`${roots.cgroup}/cpu.max`, "200000 100000\n");
    writeFileSync(`${roots.cgroup}/memory.max`, `${1024 * MIB}\n`);
    writeFileSync(`${dir}/php.log`, "");
    if (o.prewarm !== false) {
      mkdirSync(`${roots.app}/.laravel-views-prewarm/sub`, { recursive: true });
      writeFileSync(`${roots.app}/.laravel-views-prewarm/0a1b.php`, "<?php // compiled view\n");
      writeFileSync(`${roots.app}/.laravel-views-prewarm/sub/2c3d.php`, "<?php // nested\n");
    }
    return roots;
  }

  /** Runs the entrypoint for `options` with `args`, the sizer's env and `env`, in {@link SHELL}. */
  function start(
    roots: PhpEntrypointRoots,
    options: PhpEntrypointOptions,
    env: Record<string, string>,
    args: readonly string[] = [],
  ) {
    const script = [
      // The fake php first on PATH, as a POSIX path (Git Bash's on Windows).
      `PATH="$(cd '${dir}/bin' && pwd):$PATH"; export PATH`,
      phpEntrypointSh(options, roots),
    ].join("\n");
    // From a file: Windows' command line would mangle the script's quotes as a -c argument.
    writeFileSync(`${dir}/entrypoint.sh`, script);
    const result = spawnSync(
      SHELL[0] as string,
      [...SHELL.slice(1), `${dir}/entrypoint.sh`, ...args],
      {
        env: {
          PATH: process.env.PATH,
          OPSCREW_FAKE_LOG: `${dir}/php.log`,
          ...phpSizerEnv(options.runtime, {}),
          ...env,
        },
        encoding: "utf8",
      },
    );
    const php = readFileSync(`${dir}/php.log`, "utf8").split("\n").filter(Boolean);
    return { ...result, php };
  }

  const APP_KEY = fakeSecret("generic-password", "laravel-app-key");
  const APP_SECRET = fakeSecret("generic-password", "symfony-app-secret");
  const octaneState = (roots: PhpEntrypointRoots) =>
    `${roots.tmp}/laravel/octane-server-state.json`;
  const LARAVEL_CACHES = [
    "php artisan config:cache --no-interaction",
    "php artisan route:cache --no-interaction",
    "php artisan event:cache --no-interaction",
  ];

  it("starts Octane: sizes the workers, copies the views, caches, checks the state file", () => {
    const roots = container();
    const run = start(
      roots,
      {
        runtime: "frankenphp-octane",
        framework: "laravel",
        webCommand: ["echo", "web", `--workers=${WORKERS}`],
      },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    // frankenphp-octane on 2 CPUs and 1 GiB: min(2 x 2, (1024 - 256) / 96) = 4.
    expect(run.stdout).toBe("web --workers=4\n");
    expect(run.stderr).toContain("opscrew: PHP workers: 4, sized by min(2 x 2, (1024 - 256) / 96)");
    expect(run.php.slice(0, 3)).toEqual(LARAVEL_CACHES);
    expect(run.php).toHaveLength(4);
    expect(run.php[3]).toMatch(
      /^php -d display_errors=stderr -r require "vendor\/autoload\.php"; .*octane\.state_file/,
    );
    expect(readFileSync(`${roots.tmp}/laravel/views/0a1b.php`, "utf8")).toContain("compiled view");
    expect(readFileSync(`${roots.tmp}/laravel/views/sub/2c3d.php`, "utf8")).toContain("nested");
    expect(`${run.stdout}${run.stderr}`).not.toContain(APP_KEY);
  });

  it("exports the cache paths before caching, so config:cache records them", () => {
    const roots = container();
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["env"] },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    for (const [name, value] of Object.entries(phpEntrypointEnv("swoole", "laravel"))) {
      expect(run.stdout).toContain(`${name}=${value.replace("/tmp", roots.tmp)}\n`);
    }
    expect(run.stdout).toMatch(/^OPSCREW_PHP_WORKERS=4$/m);
    expect(run.stdout).toMatch(/^OPSCREW_FPM_MAX_CHILDREN=4$/m);
  });

  it("runs Laravel's caches on php-fpm without the Octane check", () => {
    const roots = container();
    const run = start(
      roots,
      {
        runtime: "php-fpm",
        framework: "laravel",
        webCommand: ["echo", "fpm", `\${OPSCREW_FPM_MAX_CHILDREN}`],
      },
      { APP_KEY },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("fpm 8\n");
    expect(run.php).toEqual(LARAVEL_CACHES);
  });

  it("skips the caches when phpConfigCache is false, but still copies views and checks Octane", () => {
    const roots = container();
    const run = start(
      roots,
      {
        runtime: "roadrunner",
        framework: "laravel",
        configCache: false,
        webCommand: ["echo", "rr"],
      },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("rr\n");
    expect(run.php).toHaveLength(1);
    expect(run.php[0]).toMatch(/^php -d display_errors=stderr -r /);
    expect(readFileSync(`${roots.tmp}/laravel/views/0a1b.php`, "utf8")).toContain("compiled view");
  });

  it.each(["config:cache", "route:cache", "event:cache"])(
    "fails closed when %s fails, before the server starts",
    (step) => {
      const roots = container();
      const run = start(
        roots,
        { runtime: "frankenphp-octane", framework: "laravel", webCommand: ["echo", "web"] },
        { APP_KEY, OPSCREW_FAKE_FAIL: step, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
      );
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(
        `opscrew: php artisan ${step} failed, so the app does not start; fix what it reports above, or set build.phpConfigCache to false to start without the caches.`,
      );
      const ran = LARAVEL_CACHES.findIndex((line) => line.includes(step));
      expect(run.php).toEqual(LARAVEL_CACHES.slice(0, ran + 1));
      expect(`${run.stdout}${run.stderr}`).not.toContain(APP_KEY);
    },
  );

  it.each<[string, Record<string, string>]>([
    ["unset", {}],
    ["empty", { APP_KEY: "" }],
  ])("stops at once when APP_KEY is %s, for the web and for a worker", (_name, env) => {
    const roots = container();
    const options = {
      runtime: "swoole",
      framework: "laravel",
      webCommand: ["echo", "web"],
    } as const;
    for (const args of [[], ["php", "artisan", "queue:work"]]) {
      const run = start(roots, options, env, args);
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toBe(
        "opscrew: APP_KEY is not set, so the app does not start. OpsCrew generates it on the first deploy; to set it yourself, run npx opscrew values set --redeploy APP_KEY\n",
      );
      expect(run.php).toEqual([]);
    }
  });

  it("refuses to start Octane when its state file is not under /tmp/laravel", () => {
    const roots = container();
    const elsewhere = "/app/storage/logs/octane-server-state.json";
    const run = start(
      roots,
      { runtime: "frankenphp-octane", framework: "laravel", webCommand: ["echo", "web"] },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: elsewhere },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(
      `opscrew: Octane would keep its state file at "${elsewhere}", not ${octaneState(roots)},`,
    );
    expect(run.stderr).toContain(
      "Add this line to config/octane.php, as Octane 2.18 and later publish it: 'state_file' => env('OCTANE_STATE_FILE', storage_path('logs/octane-server-state.json')),\n",
    );
  });

  it("stops with a plain error when the image has no prewarmed views", () => {
    const roots = container({ prewarm: false });
    const run = start(
      roots,
      { runtime: "php-fpm", framework: "laravel", webCommand: ["echo", "web"] },
      { APP_KEY },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("opscrew: the image has no compiled Blade views at ");
    expect(run.php).toEqual([]);
  });

  it("warms Symfony's cache under /tmp/symfony and needs APP_SECRET", () => {
    const roots = container();
    const options = { runtime: "php-fpm", framework: "symfony", webCommand: ["env"] } as const;
    const run = start(roots, options, { APP_SECRET });
    expect(run.status, run.stderr).toBe(0);
    expect(run.php).toEqual(["php bin/console cache:warmup --env=prod --no-interaction"]);
    expect(run.stdout).toContain(`APP_CACHE_DIR=${roots.tmp}/symfony/cache\n`);
    expect(run.stdout).toContain(`APP_LOG_DIR=${roots.tmp}/symfony/log\n`);

    const failed = start(roots, options, { APP_SECRET, OPSCREW_FAKE_FAIL: "cache:warmup" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("opscrew: php bin/console cache:warmup failed");
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(APP_SECRET);

    const missing = start(roots, options, {});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("opscrew: APP_SECRET is not set");
  });

  it.each<[SizedPhpRuntime, PhpFramework]>([
    ["php-fpm", "wordpress"],
    ["php-fpm", "php"],
    ["roadrunner", "php"],
  ])("runs no framework step for %s serving %s", (runtime, framework) => {
    const roots = container();
    const run = start(roots, { runtime, framework, webCommand: ["echo", "web"] }, {});
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("web\n");
    expect(run.stderr).toContain("opscrew: PHP workers: ");
    expect(run.php).toEqual([]);
  });

  describe("passes a non-web process's command through", () => {
    // The queue worker, Horizon and the scheduler, as Compose starts them (oneOffStart): in exec
    // form when the command is plain words, else through `sh -c` with `exec`.
    it.each<[string, string[], string]>([
      [
        "a queue worker",
        ["php", "artisan", "queue:work", "--tries=3"],
        "php artisan queue:work --tries=3",
      ],
      ["Horizon", ["php", "artisan", "horizon"], "php artisan horizon"],
      ["the scheduler", ["php", "artisan", "schedule:work"], "php artisan schedule:work"],
      [
        "a worker through sh -c",
        ["sh", "-c", 'exec php artisan queue:work --queue="high, low"'],
        "php artisan queue:work --queue=high, low",
      ],
      [
        "the release command",
        ["php", "artisan", "migrate", "--force"],
        "php artisan migrate --force",
      ],
    ])("%s runs as it is, without the web's steps", (_name, args, logged) => {
      const roots = container();
      const run = start(
        roots,
        { runtime: "frankenphp-octane", framework: "laravel", webCommand: ["echo", "web"] },
        { APP_KEY },
        args,
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.php).toEqual([logged]);
      expect(run.stderr).toBe("");
      expect(run.stdout).toBe("");
    });

    it("with the same cache paths as the web server", () => {
      const roots = container();
      const run = start(
        roots,
        { runtime: "php-fpm", framework: "laravel", webCommand: ["echo", "web"] },
        { APP_KEY },
        ["env"],
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain(`APP_CONFIG_CACHE=${roots.tmp}/laravel/config.php\n`);
      expect(run.stdout).not.toContain("OPSCREW_PHP_WORKERS=");
    });
  });
});
