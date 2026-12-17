import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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
    "env",
    "LARAVEL_OCTANE=1",
    "frankenphp",
    "run",
    "--config",
    "/etc/frankenphp/Caddyfile",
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

/** Whether each runtime's start reads Octane's state file, as its renderer says (Swoole's only). */
const STATE_FILE: Readonly<Record<SizedPhpRuntime, boolean>> = {
  "frankenphp-octane": false,
  swoole: true,
  roadrunner: false,
  "php-fpm": false,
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
    const caches = {
      APP_CONFIG_CACHE: "/tmp/laravel/config.php",
      APP_ROUTES_CACHE: "/tmp/laravel/routes.php",
      APP_EVENTS_CACHE: "/tmp/laravel/events.php",
      VIEW_COMPILED_PATH: "/tmp/laravel/views",
    };
    expect(phpEntrypointEnv("swoole", "laravel", { stateFile: true })).toEqual({
      ...caches,
      OCTANE_STATE_FILE: "/tmp/laravel/octane-server-state.json",
    });
    // FrankenPHP and RoadRunner, started directly, never read a state file.
    for (const runtime of ["frankenphp-octane", "roadrunner", "swoole", "php-fpm"] as const) {
      expect(phpEntrypointEnv(runtime, "laravel"), runtime).toEqual(caches);
    }
  });

  it("refuses a state file outside Laravel on an Octane runtime", () => {
    expect(() => phpEntrypointEnv("php-fpm", "laravel", { stateFile: true })).toThrow(
      /Octane's state file is only for Laravel on an Octane runtime/,
    );
    expect(() =>
      phpEntrypointSh({
        runtime: "roadrunner",
        framework: "php",
        webCommand: ["x"],
        stateFile: true,
      }),
    ).toThrow(/Octane's state file is only for Laravel on an Octane runtime/);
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
                stateFile: STATE_FILE[runtime],
              }),
            },
          ],
          env: {
            ...phpSizerEnv(runtime, {}),
            ...phpEntrypointEnv(runtime, framework, { stateFile: STATE_FILE[runtime] }),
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

  it("exits the probe with 1 when PHP can't write the value", () => {
    const script = phpEntrypointSh({
      runtime: "swoole",
      framework: "laravel",
      webCommand: ["x"],
      stateFile: true,
    });
    expect(script).toContain(
      'exit(file_put_contents("/tmp/laravel/octane-state-probe", (string) $app->make("config")->get("octane.state_file", "")) === false ? 1 : 0);',
    );
  });

  it("reads only OpsCrew's own variables, so no secret reaches the server's command line", () => {
    for (const word of [`--key=\${APP_KEY}`, `\${DB_PASSWORD}`, `\${OPSCREW}`, `\${opscrew_x}`]) {
      expect(() =>
        phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand: ["php", word] }),
      ).toThrow(/OPSCREW_/);
    }
    const script = phpEntrypointSh({
      runtime: "php-fpm",
      framework: "php",
      webCommand: ["x", `\${OPSCREW_FPM_MAX_CHILDREN}`],
    });
    expect(script.trimEnd().split("\n").at(-1)).toBe(`exec x "\${OPSCREW_FPM_MAX_CHILDREN}"`);
  });

  it("refuses an empty web command and roots a shell or PHP string can't hold as they are", () => {
    expect(() => phpEntrypointSh({ runtime: "php-fpm", framework: "php", webCommand: [] })).toThrow(
      /can't be empty/,
    );
    for (const tmp of ["/t'mp", '/t"mp', "/t$mp", "/t mp", "C:\\tmp", "/t%smp", "/t%%"]) {
      const roots = { app: "/app", tmp, cgroup: "/sys/fs/cgroup" };
      expect(() =>
        phpEntrypointSh({ runtime: "swoole", framework: "laravel", webCommand: ["x"] }, roots),
      ).toThrow(/root can hold only/);
    }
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
 * A fake `php`: it logs its arguments, each in brackets; prints OPSCREW_FAKE_NOISE to stdout, as
 * an app's own output during boot; fails, with its error on stdout as Laravel's console prints
 * it, when one of its arguments is OPSCREW_FAKE_FAIL; logs the cache paths `config:cache` sees;
 * and answers `php -r` (the Octane state-file probe) by writing OPSCREW_FAKE_STATE_FILE to
 * OPSCREW_FAKE_PROBE.
 */
const FAKE_PHP = `#!/bin/sh
{ printf 'php'; printf '[%s]' "$@"; printf '\\n'; } >> "$OPSCREW_FAKE_LOG"
if [ -n "\${OPSCREW_FAKE_NOISE:-}" ]; then printf '%s\\n' "$OPSCREW_FAKE_NOISE"; fi
for arg in "$@"; do
  if [ "$arg" = "\${OPSCREW_FAKE_FAIL:-}" ]; then echo "fake php: $arg failed"; exit 1; fi
done
if [ "$2" = "config:cache" ]; then
  printf 'APP_CONFIG_CACHE=%s\\nAPP_ROUTES_CACHE=%s\\nAPP_EVENTS_CACHE=%s\\nOCTANE_STATE_FILE=%s\\n' \\
    "\${APP_CONFIG_CACHE-}" "\${APP_ROUTES_CACHE-}" "\${APP_EVENTS_CACHE-}" "\${OCTANE_STATE_FILE-}" \\
    > "$OPSCREW_FAKE_LOG.env"
fi
if [ "$3" = "-r" ] && [ -z "\${OPSCREW_FAKE_PROBE_SKIP:-}" ]; then
  printf '%s' "\${OPSCREW_FAKE_STATE_FILE:-}" > "$OPSCREW_FAKE_PROBE"
fi
`;

/** The fake php's log line for a call with `words`. */
const call = (...words: string[]) => `php${words.map((word) => `[${word}]`).join("")}`;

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

  /**
   * Runs the entrypoint for `options` with `args`, the sizer's env and `env`, in {@link SHELL}
   * with `flags` (such as `-x`).
   */
  function start(
    roots: PhpEntrypointRoots,
    options: PhpEntrypointOptions,
    env: Record<string, string>,
    args: readonly string[] = [],
    flags: readonly string[] = [],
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
      [...SHELL.slice(1), ...flags, `${dir}/entrypoint.sh`, ...args],
      {
        env: {
          PATH: process.env.PATH,
          OPSCREW_FAKE_LOG: `${dir}/php.log`,
          OPSCREW_FAKE_PROBE: `${roots.tmp}/laravel/octane-state-probe`,
          ...phpSizerEnv(options.runtime, {}),
          ...env,
        },
        encoding: "utf8",
      },
    );
    const php = readFileSync(`${dir}/php.log`, "utf8").split("\n").filter(Boolean);
    const cacheEnvFile = `${dir}/php.log.env`;
    const cacheEnv = existsSync(cacheEnvFile)
      ? readFileSync(cacheEnvFile, "utf8").split("\n").filter(Boolean)
      : undefined;
    return { ...result, php, cacheEnv };
  }

  const APP_KEY = fakeSecret("generic-password", "laravel-app-key");
  const APP_SECRET = fakeSecret("generic-password", "symfony-app-secret");
  const octaneState = (roots: PhpEntrypointRoots) =>
    `${roots.tmp}/laravel/octane-server-state.json`;
  const LARAVEL_CACHES = [
    call("artisan", "config:cache", "--no-interaction"),
    call("artisan", "route:cache", "--no-interaction"),
    call("artisan", "event:cache", "--no-interaction"),
  ];
  const PROBE =
    /^php\[-d\]\[display_errors=stderr\]\[-r\]\[require "vendor\/autoload\.php"; .*octane\.state_file/;

  it("starts Octane: sizes the workers, copies the views, caches, checks the state file", () => {
    const roots = container();
    const run = start(
      roots,
      {
        runtime: "swoole",
        framework: "laravel",
        webCommand: ["echo", "web", `--workers=${WORKERS}`],
        stateFile: true,
      },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    // swoole on 2 CPUs and 1 GiB: min(2 x 2, (1024 - 224) / 80) = 4.
    expect(run.stdout).toBe("web --workers=4\n");
    expect(run.stderr).toContain("opscrew: PHP workers: 4, sized by min(2 x 2, (1024 - 224) / 80)");
    expect(run.php.slice(0, 3)).toEqual(LARAVEL_CACHES);
    expect(run.php).toHaveLength(4);
    expect(run.php[3]).toMatch(PROBE);
    expect(existsSync(`${roots.tmp}/laravel/octane-state-probe`)).toBe(false);
    expect(readFileSync(`${roots.tmp}/laravel/views/0a1b.php`, "utf8")).toContain("compiled view");
    expect(readFileSync(`${roots.tmp}/laravel/views/sub/2c3d.php`, "utf8")).toContain("nested");
    expect(`${run.stdout}${run.stderr}`).not.toContain(APP_KEY);
  });

  it("starts FrankenPHP and RoadRunner without the state-file check or OCTANE_STATE_FILE", () => {
    for (const runtime of ["frankenphp-octane", "roadrunner"] as const) {
      const roots = container();
      const run = start(
        roots,
        { runtime, framework: "laravel", webCommand: ["env"] },
        { APP_KEY, OPSCREW_FAKE_STATE_FILE: "/app/storage/logs/octane-server-state.json" },
      );
      expect(run.status, `${runtime}: ${run.stderr}`).toBe(0);
      expect(run.php, runtime).toEqual(LARAVEL_CACHES);
      expect(run.stdout, runtime).not.toContain("OCTANE_STATE_FILE");
      expect(run.cacheEnv, runtime).toContain("OCTANE_STATE_FILE=");
      expect(
        phpEntrypointSh({ runtime, framework: "laravel", webCommand: ["x"] }),
        runtime,
      ).not.toMatch(/octane\.state_file|OCTANE_STATE_FILE|octane-state-probe/);
    }
  });

  it("exports the cache paths before caching, so config:cache records them", () => {
    const roots = container();
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["env"], stateFile: true },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    // What config:cache saw when it ran.
    expect(run.cacheEnv).toEqual([
      `APP_CONFIG_CACHE=${roots.tmp}/laravel/config.php`,
      `APP_ROUTES_CACHE=${roots.tmp}/laravel/routes.php`,
      `APP_EVENTS_CACHE=${roots.tmp}/laravel/events.php`,
      `OCTANE_STATE_FILE=${roots.tmp}/laravel/octane-server-state.json`,
    ]);
    for (const [name, value] of Object.entries(
      phpEntrypointEnv("swoole", "laravel", { stateFile: true }),
    )) {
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
        runtime: "swoole",
        framework: "laravel",
        configCache: false,
        webCommand: ["echo", "rr"],
        stateFile: true,
      },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("rr\n");
    expect(run.php).toHaveLength(1);
    expect(run.php[0]).toMatch(PROBE);
    expect(run.cacheEnv).toBeUndefined();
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
      // Artisan's own error, and no web server.
      expect(run.stdout).toBe(`fake php: ${step} failed\n`);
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
        "opscrew: APP_KEY is not set, so the app does not start. OpsCrew generates it on the first deploy; to make a new one, run npx opscrew rotate app:APP_KEY\n",
      );
      expect(run.php).toEqual([]);
    }
  });

  it("refuses to start Octane when its state file is not under /tmp/laravel", () => {
    const roots = container();
    const elsewhere = "/app/storage/logs/octane-server-state.json";
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["echo", "web"], stateFile: true },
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

  it("says when the app's config/octane.php has no state_file", () => {
    const roots = container();
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["echo", "web"], stateFile: true },
      { APP_KEY, OPSCREW_FAKE_STATE_FILE: "" },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain("web");
    expect(run.stderr).toContain(
      "opscrew: config/octane.php has no state_file, so Octane would keep its state file at storage/logs/octane-server-state.json, not ",
    );
    expect(run.stderr).toContain("Add this line to config/octane.php");
  });

  it("fails plainly when the probe exits 0 without writing, and never reads a stale value", () => {
    const roots = container();
    // A stale probe file from an earlier start, holding the right value.
    mkdirSync(`${roots.tmp}/laravel`, { recursive: true });
    writeFileSync(`${roots.tmp}/laravel/octane-state-probe`, octaneState(roots));
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["echo", "web"], stateFile: true },
      { APP_KEY, OPSCREW_FAKE_PROBE_SKIP: "1", OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).not.toContain("web");
    expect(run.stderr).toContain(
      "opscrew: the app could not boot to read octane.state_file, so it does not start; fix what it reports above.\n",
    );
    expect(run.stderr).not.toContain("has no state_file");
  });

  it("stops with a plain message when the state-file probe can't boot the app", () => {
    const roots = container();
    const run = start(
      roots,
      { runtime: "swoole", framework: "laravel", webCommand: ["echo", "web"], stateFile: true },
      { APP_KEY, OPSCREW_FAKE_FAIL: "-r", OPSCREW_FAKE_STATE_FILE: octaneState(roots) },
    );
    expect(run.status).toBe(1);
    // The app's error (on PHP's stdout) goes to stderr, followed by OpsCrew's message.
    expect(run.stderr).toContain(
      "fake php: -r failed\nopscrew: the app could not boot to read octane.state_file, so it does not start; fix what it reports above.\n",
    );
    expect(run.stdout).not.toContain("fake php: -r failed");
    expect(run.stdout).not.toContain("web");
  });

  it("starts when the app prints while it boots for the probe, and never compares that output", () => {
    const roots = container();
    const run = start(
      roots,
      {
        runtime: "swoole",
        framework: "laravel",
        configCache: false,
        webCommand: ["echo", "rr"],
        stateFile: true,
      },
      {
        APP_KEY,
        OPSCREW_FAKE_NOISE: "Deprecated: something",
        OPSCREW_FAKE_STATE_FILE: octaneState(roots),
      },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("rr\n");
    expect(run.stderr).toContain("Deprecated: something\n");
  });

  it.each<[string, PhpEntrypointOptions, Record<string, string>, string]>([
    [
      "APP_KEY",
      { runtime: "frankenphp-octane", framework: "laravel", webCommand: ["echo", "web"] },
      {},
      "web",
    ],
    [
      "APP_SECRET",
      { runtime: "php-fpm", framework: "symfony", webCommand: ["echo", "sf"] },
      {},
      "sf",
    ],
  ])("never shows %s under sh -x", (name, options, extra, web) => {
    const roots = container();
    const value = fakeSecret("generic-password", `trace-${name}`);
    const run = start(
      roots,
      options,
      { [name]: value, OPSCREW_FAKE_STATE_FILE: octaneState(roots), ...extra },
      [],
      ["-x"],
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(`${web}\n`);
    expect(run.stderr).toContain("+ ");
    expect(`${run.stdout}${run.stderr}`).not.toContain(value);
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
    expect(run.php).toEqual([
      call("bin/console", "cache:warmup", "--env=prod", "--no-interaction"),
    ]);
    expect(run.stdout).toContain(`APP_CACHE_DIR=${roots.tmp}/symfony/cache\n`);
    expect(run.stdout).toContain(`APP_LOG_DIR=${roots.tmp}/symfony/log\n`);

    const failed = start(roots, options, { APP_SECRET, OPSCREW_FAKE_FAIL: "cache:warmup" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("opscrew: php bin/console cache:warmup failed");
    expect(`${failed.stdout}${failed.stderr}`).not.toContain(APP_SECRET);

    const missing = start(roots, options, {});
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("opscrew: APP_SECRET is not set");
    // No cache warmed in the build: nothing to copy.
    expect(existsSync(`${roots.tmp}/symfony/cache`)).toBe(false);
  });

  it("exports WP_SITEURL as WP_HOME with WordPress's folder, unless the container sets it", () => {
    const roots = container({ prewarm: false });
    const options = {
      runtime: "php-fpm",
      framework: "wordpress",
      wordpressSiteUrlPath: "/wp",
      webCommand: ["env"],
    } as const;
    const web = start(roots, options, { WP_HOME: "https://example.test/" });
    expect(web.status, web.stderr).toBe(0);
    expect(web.stdout).toContain("WP_SITEURL=https://example.test/wp\n");
    // A cron job's command (WP-Cron's) gets it too.
    const cron = start(roots, options, { WP_HOME: "https://example.test" }, ["env"]);
    expect(cron.stdout).toContain("WP_SITEURL=https://example.test/wp\n");
    const own = start(roots, options, {
      WP_HOME: "https://example.test",
      WP_SITEURL: "https://example.test/core",
    });
    expect(own.stdout).toContain("WP_SITEURL=https://example.test/core\n");
    const none = start(roots, options, {});
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).not.toContain("WP_SITEURL=");
  });

  it("refuses a WordPress folder path a shell string can't hold, and one outside WordPress", () => {
    const options = { runtime: "php-fpm", framework: "wordpress", webCommand: ["env"] } as const;
    for (const wordpressSiteUrlPath of ["wp", "/wp/", "/w p", '/wp"', "/$HOME"]) {
      expect(() => phpEntrypointSh({ ...options, wordpressSiteUrlPath })).toThrow(
        /must be a path such as \/wp/,
      );
    }
    expect(() =>
      phpEntrypointSh({ ...options, framework: "laravel", wordpressSiteUrlPath: "/wp" }),
    ).toThrow(/for WordPress only/);
  });

  it("refuses a Symfony app's APP_ENV other than prod, for the web and any other command", () => {
    const roots = container();
    const options = {
      runtime: "php-fpm",
      framework: "symfony",
      webCommand: ["echo", "sf"],
    } as const;
    const message =
      "opscrew: APP_ENV must be unset or prod for OpsCrew's Symfony image (its .env.local.php sets prod); remove it from the app's settings.\n";
    for (const [value, args] of [
      ["production", []],
      ["dev", ["php", "bin/console", "messenger:consume"]],
      ["", []],
    ] as const) {
      const run = start(roots, options, { APP_SECRET, APP_ENV: value }, args);
      expect(run.status, value).toBe(1);
      expect(run.stderr).toBe(message);
      expect(run.php).toEqual([]);
    }
    expect(start(roots, options, { APP_SECRET, APP_ENV: "prod" }).stdout).toBe("sf\n");
    // Laravel's own APP_ENV is no business of this check.
    const laravel = start(
      roots,
      { runtime: "php-fpm", framework: "laravel", webCommand: ["echo", "web"] },
      { APP_KEY, APP_ENV: "production" },
    );
    expect(laravel.status, laravel.stderr).toBe(0);
  });

  /** When the build warmed the cache, for the copy's times. */
  const BUILT = new Date("2026-01-02T03:04:05.000Z");

  it("copies the cache the build warmed into /tmp/symfony/cache before cache:warmup", () => {
    const roots = container();
    mkdirSync(`${roots.app}/.symfony-cache-prewarm/prod`, { recursive: true });
    const built = `${roots.app}/.symfony-cache-prewarm/prod/App_KernelProdContainer.php`;
    writeFileSync(built, "<?php\n");
    utimesSync(built, BUILT, BUILT);
    const options = {
      runtime: "php-fpm",
      framework: "symfony",
      webCommand: ["echo", "sf"],
    } as const;
    // The warm-up fails, so the copy came first.
    const run = start(roots, options, { APP_SECRET, OPSCREW_FAKE_FAIL: "cache:warmup" });
    expect(run.status).toBe(1);
    const copied = `${roots.tmp}/symfony/cache/prod/App_KernelProdContainer.php`;
    expect(readFileSync(copied, "utf8")).toBe("<?php\n");
    // With the build's times, so a smoke test can tell a recompile from the copy.
    expect(statSync(copied).mtimeMs).toBe(BUILT.getTime());
    expect(start(roots, options, { APP_SECRET }).stdout).toBe("sf\n");
    expect(existsSync(`${roots.tmp}/symfony/cache-copy.err`)).toBe(false);
  });

  it("stops with a plain error when the build's cache can't be copied", () => {
    const roots = container();
    mkdirSync(`${roots.app}/.symfony-cache-prewarm/prod`, { recursive: true });
    // A file where the copy's folder goes.
    mkdirSync(`${roots.tmp}/symfony/cache`, { recursive: true });
    writeFileSync(`${roots.tmp}/symfony/cache/prod`, "not a folder\n");
    const run = start(
      roots,
      { runtime: "php-fpm", framework: "symfony", webCommand: ["echo", "sf"] },
      { APP_SECRET },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      `opscrew: the cache the build warmed could not be copied into ${roots.tmp}/symfony/cache, so the app does not start`,
    );
    expect(run.php).toEqual([]);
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
        call("artisan", "queue:work", "--tries=3"),
      ],
      ["Horizon", ["php", "artisan", "horizon"], call("artisan", "horizon")],
      ["the scheduler", ["php", "artisan", "schedule:work"], call("artisan", "schedule:work")],
      [
        "a worker through sh -c",
        ["sh", "-c", 'exec php artisan queue:work --queue="high, low"'],
        call("artisan", "queue:work", "--queue=high, low"),
      ],
      [
        "the release command",
        ["php", "artisan", "migrate", "--force"],
        call("artisan", "migrate", "--force"),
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
