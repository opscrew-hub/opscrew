import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppBuildSchema } from "@opscrew/plan-schema";
import { checkPhpRuntimeConfig } from "@opscrew/secops";
import { afterEach, describe, expect, it } from "vitest";
import {
  PHP_MAX_WORKERS,
  PHP_MEMORY_LIMIT_DEFAULT_MB,
  PHP_SIZER_FALLBACK,
  PHP_WORKER_PROFILES,
  type PhpLimits,
  type PhpSizingFields,
  phpMemoryLimitDockerfileEnv,
  phpSizerEnv,
  phpSizerSh,
  phpSizing,
  phpSizingIni,
  phpWorkerCount,
  ROADRUNNER_OPCACHE_MB,
  type SizedPhpRuntime,
} from "./sizer";

const RUNTIMES: readonly SizedPhpRuntime[] = [
  "frankenphp-octane",
  "php-fpm",
  "swoole",
  "roadrunner",
];

describe("PHP worker profiles", () => {
  it("are the research's defaults per runtime", () => {
    expect(PHP_WORKER_PROFILES).toEqual({
      "php-fpm": { cpuMultiplier: 4, reserveMb: 224, perWorkerMb: 80 },
      "frankenphp-octane": { cpuMultiplier: 2, reserveMb: 256, perWorkerMb: 96 },
      swoole: { cpuMultiplier: 2, reserveMb: 224, perWorkerMb: 80 },
      roadrunner: { cpuMultiplier: 2, reserveMb: 96, perWorkerMb: 128 },
    });
  });

  it("budget RoadRunner's per-worker OPcache inside its per-worker memory, not its reserve", () => {
    expect(ROADRUNNER_OPCACHE_MB).toBe(64);
    expect(PHP_WORKER_PROFILES.roadrunner.perWorkerMb).toBe(128);
    expect(PHP_WORKER_PROFILES.roadrunner.perWorkerMb).toBeGreaterThan(ROADRUNNER_OPCACHE_MB);
  });
});

describe("phpWorkerCount", () => {
  // max(1, min(ceil(cpus) * cpu_multiplier, floor((memory - reserve) / per_worker)))
  it.each<[SizedPhpRuntime, PhpLimits, number]>([
    ["php-fpm", { cpus: 2, memoryMb: 1024 }, 8], // 8 by CPU, 10 by memory
    ["php-fpm", { cpus: 1, memoryMb: 512 }, 3], // 4 by CPU, 3 by memory
    ["php-fpm", { cpus: 4, memoryMb: 8192 }, 16], // 16 by CPU, 99 by memory
    ["php-fpm", { cpus: 1.5, memoryMb: 4096 }, 8], // 1.5 CPUs round up to 2
    ["php-fpm", { cpus: 0.25, memoryMb: 4096 }, 4], // a quarter CPU rounds up to 1
    ["frankenphp-octane", { cpus: 2, memoryMb: 2048 }, 4], // 4 by CPU, 18 by memory
    ["frankenphp-octane", { cpus: 8, memoryMb: 1024 }, 8], // 16 by CPU, 8 by memory
    ["swoole", { cpus: 4, memoryMb: 1024 }, 8], // 8 by CPU, 10 by memory
    ["swoole", { cpus: 4, memoryMb: 600 }, 4], // 8 by CPU, 4 by memory
    ["roadrunner", { cpus: 2, memoryMb: 512 }, 3], // 4 by CPU, 3 by memory
    ["roadrunner", { cpus: 2, memoryMb: 4096 }, 4], // 4 by CPU, 31 by memory
    ["roadrunner", { cpus: 1, memoryMb: 128 }, 1], // memory below the reserve: never under 1
    ["php-fpm", { cpus: 1, memoryMb: 224 }, 1], // memory equal to the reserve
    ["php-fpm", { cpus: 64, memoryMb: 65536 }, 256], // 256 by CPU, 816 by memory: at the cap
    ["php-fpm", { cpus: 96, memoryMb: 131072 }, 256], // 384 by CPU, 1635 by memory: capped
    ["swoole", { cpus: 200, memoryMb: 262144 }, 256], // 400 by CPU, 3274 by memory: capped
  ])("%s with %o runs %i workers", (runtime, limits, workers) => {
    expect(phpWorkerCount(limits, PHP_WORKER_PROFILES[runtime])).toBe(workers);
  });

  it("never sizes more workers than phpWorkers allows", () => {
    expect(PHP_MAX_WORKERS).toBe(256);
    const phpWorkers = AppBuildSchema.shape.phpWorkers;
    expect(phpWorkers.safeParse(PHP_MAX_WORKERS).success).toBe(true);
    expect(phpWorkers.safeParse(PHP_MAX_WORKERS + 1).success).toBe(false);
  });
});

describe("phpSizing", () => {
  it.each<[SizedPhpRuntime, PhpSizingFields, PhpLimits, number, number]>([
    ["php-fpm", {}, { cpus: 2, memoryMb: 1024 }, 8, 256],
    ["php-fpm", { phpWorkerMemoryMb: 160 }, { cpus: 2, memoryMb: 1024 }, 5, 256],
    ["roadrunner", { phpWorkerMemoryMb: 64 }, { cpus: 4, memoryMb: 1024 }, 8, 256],
    ["swoole", { phpWorkers: 3 }, { cpus: 16, memoryMb: 65536 }, 3, 256],
    ["frankenphp-octane", { phpWorkers: 64 }, { cpus: 1, memoryMb: 512 }, 64, 256],
    ["php-fpm", { phpMemoryLimitMb: 1024 }, { cpus: 2, memoryMb: 1024 }, 8, 1024],
  ])("%s with %o on %o: %i workers, memory_limit %iM", (runtime, build, limits, workers, mb) => {
    const sizing = phpSizing(runtime, build, limits);
    expect(sizing.workers).toBe(workers);
    expect(sizing.memoryLimitMb).toBe(mb);
  });

  it("keeps memory_limit apart from the per-worker budget (default 256M)", () => {
    expect(PHP_MEMORY_LIMIT_DEFAULT_MB).toBe(256);
    for (const runtime of RUNTIMES) {
      const sizing = phpSizing(runtime, { phpWorkerMemoryMb: 64 }, { cpus: 1, memoryMb: 4096 });
      expect(sizing.memoryLimitMb).toBe(256);
    }
  });

  it("warns when the workers' worst case is more than the container's memory", () => {
    // 8 workers × 256M = 2048 MiB > 1024 MiB.
    expect(phpSizing("php-fpm", {}, { cpus: 2, memoryMb: 1024 }).warning).toBe(
      "8 PHP workers with memory_limit 256M can use up to 2048 MiB, more than the 1024 MiB the container has; lower phpWorkers or phpMemoryLimitMb, or give the app more memory.",
    );
    // 4 workers × 256M = 1024 MiB, exactly the container's: no warning.
    expect(phpSizing("swoole", { phpWorkers: 4 }, { cpus: 2, memoryMb: 1024 }).warning).toBe(
      undefined,
    );
    expect(phpSizing("roadrunner", {}, { cpus: 2, memoryMb: 8192 }).warning).toBe(undefined);
  });

  it("counts Swoole's task workers in the worst case", () => {
    // 3 workers × 256M = 768 MiB fits in 1024 MiB; with 2 task workers, 5 × 256M = 1280 MiB does not.
    expect(phpSizing("swoole", { phpWorkers: 3 }, { cpus: 2, memoryMb: 1024 }).warning).toBe(
      undefined,
    );
    expect(
      phpSizing("swoole", { phpWorkers: 3, phpTaskWorkers: 0 }, { cpus: 2, memoryMb: 1024 }),
    ).toEqual({ workers: 3, memoryLimitMb: 256 });
    expect(
      phpSizing("swoole", { phpWorkers: 3, phpTaskWorkers: 2 }, { cpus: 2, memoryMb: 1024 }),
    ).toEqual({
      workers: 3,
      memoryLimitMb: 256,
      warning:
        "3 PHP workers and 2 task workers with memory_limit 256M can use up to 1280 MiB, more than the 1024 MiB the container has; lower phpWorkers or phpMemoryLimitMb, or give the app more memory.",
    });
  });
});

describe("phpSizingIni", () => {
  it("sets memory_limit from the environment for every runtime", () => {
    for (const runtime of RUNTIMES) {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: PHP's ini reads the environment variable.
      expect(phpSizingIni(runtime)).toContain("memory_limit = ${OPSCREW_PHP_MEMORY_LIMIT}\n");
    }
  });

  it("turns OPcache on for the CLI runtimes only", () => {
    expect(phpSizingIni("swoole")).toContain("opcache.enable_cli = 1\n");
    expect(phpSizingIni("roadrunner")).toContain("opcache.enable_cli = 1\n");
    expect(phpSizingIni("php-fpm")).not.toContain("enable_cli");
    expect(phpSizingIni("frankenphp-octane")).not.toContain("enable_cli");
  });

  it("gives each RoadRunner worker its own 64 MiB of OPcache", () => {
    expect(phpSizingIni("roadrunner")).toContain("opcache.memory_consumption = 64\n");
    for (const runtime of ["php-fpm", "frankenphp-octane", "swoole"] as const) {
      expect(phpSizingIni(runtime)).not.toContain("memory_consumption");
    }
  });
});

describe("phpSizerEnv", () => {
  it("passes the runtime's profile and the default memory_limit", () => {
    expect(phpSizerEnv("php-fpm", {})).toEqual({
      OPSCREW_PHP_CPU_MULTIPLIER: "4",
      OPSCREW_PHP_RESERVE_MB: "224",
      OPSCREW_PHP_PER_WORKER_MB: "80",
      OPSCREW_PHP_MEMORY_LIMIT: "256M",
    });
  });

  it("passes the app's settings and the plan's limits", () => {
    expect(
      phpSizerEnv(
        "roadrunner",
        { phpWorkers: 6, phpWorkerMemoryMb: 192, phpMemoryLimitMb: 512 },
        { cpus: 1.5, memoryMb: 2048.7 },
      ),
    ).toEqual({
      OPSCREW_PHP_CPU_MULTIPLIER: "2",
      OPSCREW_PHP_RESERVE_MB: "96",
      OPSCREW_PHP_PER_WORKER_MB: "192",
      OPSCREW_PHP_MEMORY_LIMIT: "512M",
      OPSCREW_PHP_FIXED_WORKERS: "6",
      OPSCREW_PHP_FALLBACK_CPUS: "2",
      OPSCREW_PHP_FALLBACK_MEMORY_MB: "2048",
    });
  });

  it("passes Swoole's task workers when set", () => {
    expect(phpSizerEnv("swoole", { phpTaskWorkers: 2 })).toMatchObject({
      OPSCREW_PHP_TASK_WORKERS: "2",
    });
    expect(phpSizerEnv("swoole", {})).not.toHaveProperty("OPSCREW_PHP_TASK_WORKERS");
  });
});

describe("phpMemoryLimitDockerfileEnv", () => {
  it("gives the final stage the memory_limit phpSizerEnv passes", () => {
    expect(phpMemoryLimitDockerfileEnv({})).toBe("ENV OPSCREW_PHP_MEMORY_LIMIT=256M");
    expect(phpMemoryLimitDockerfileEnv({ phpMemoryLimitMb: 1024 })).toBe(
      "ENV OPSCREW_PHP_MEMORY_LIMIT=1024M",
    );
    for (const build of [{}, { phpMemoryLimitMb: 64 }]) {
      expect(phpMemoryLimitDockerfileEnv(build)).toBe(
        `ENV OPSCREW_PHP_MEMORY_LIMIT=${phpSizerEnv("swoole", build).OPSCREW_PHP_MEMORY_LIMIT}`,
      );
    }
  });
});

describe("phpSizerSh", () => {
  it("reads /sys/fs/cgroup by default", () => {
    expect(phpSizerSh()).toContain("_opscrew_root='/sys/fs/cgroup'");
  });

  it("refuses a cgroup root its single quotes cannot hold", () => {
    expect(() => phpSizerSh("/tmp/it's")).toThrow(/single quote/);
  });

  it("passes the shared PHP runtime validator as a start-time script", () => {
    for (const runtime of RUNTIMES) {
      const findings = checkPhpRuntimeConfig({
        runtime,
        framework: "laravel",
        files: [{ path: "opscrew-php-sizer.sh", content: phpSizerSh() }],
        // The frankenphp-octane renderer pins Caddy's admin port; the check asks for it.
        env: { ...phpSizerEnv(runtime, {}), CADDY_SERVER_ADMIN_PORT: "2019" },
      });
      expect(findings).toEqual([]);
    }
  });
});

/** A container's cgroup files, relative to the cgroup root; a missing key leaves a file out. */
type CgroupFiles = Record<string, string>;

const V2 = (cpu: string, memory: string): CgroupFiles => ({
  "cpu.max": `${cpu}\n`,
  "memory.max": `${memory}\n`,
});
const V1 = (quota: string, period: string, memory: string): CgroupFiles => ({
  "cpu/cpu.cfs_quota_us": `${quota}\n`,
  "cpu/cpu.cfs_period_us": `${period}\n`,
  "memory/memory.limit_in_bytes": `${memory}\n`,
});
const MIB = 1024 * 1024;

/**
 * The shell the harness runs the sizer with: `sh` (dash on Debian and Ubuntu, so on Linux CI), or
 * OPSCREW_TEST_SH, such as `dash` or `busybox sh`.
 */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");

/** Runs `script` with {@link SHELL} and only `env` (plus PATH) in its environment. */
function runShell(script: string, env: Record<string, string> = {}) {
  return spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
}

/** Whether {@link SHELL} runs here (Git Bash on Windows); the sh tests skip without it. */
function shellWorks(): boolean {
  try {
    return runShell("echo ok").stdout?.trim() === "ok";
  } catch {
    return false;
  }
}
/** cgroup v1's "no limit" (`PAGE_COUNTER_MAX` pages of 4 KiB). */
const V1_NO_LIMIT = "9223372036854771712";

describe.skipIf(!shellWorks())(`the sizer in ${SHELL.join(" ")}, on fake cgroup files`, () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Runs `opscrew_php_size` under `set -eu` and returns what it exported and logged. */
  function size(files: CgroupFiles, env: Record<string, string>) {
    const result = run(files, env);
    expect(result.status, result.stderr).toBe(0);
    const [workers, maxChildren] = result.stdout.trim().split(" ").map(Number);
    expect(maxChildren).toBe(workers);
    return { workers, log: result.stderr.trim().split("\n") };
  }

  /** Runs `opscrew_php_size` under `set -eu` on `files` with `env`, then prints its exports. */
  function run(files: CgroupFiles, env: Record<string, string>) {
    dir = mkdtempSync(join(tmpdir(), "opscrew-php-sizer-"));
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    const script = [
      "set -eu",
      phpSizerSh(dir.replaceAll("\\", "/")),
      "opscrew_php_size",
      // Exported, so the runtime's processes see them.
      "sh -c 'echo \"$OPSCREW_PHP_WORKERS $OPSCREW_FPM_MAX_CHILDREN\"'",
    ].join("\n");
    return runShell(script, env);
  }

  it.each<[string, SizedPhpRuntime, CgroupFiles, PhpLimits]>([
    ["v2 limits", "php-fpm", V2("200000 100000", `${1024 * MIB}`), { cpus: 2, memoryMb: 1024 }],
    ["v2 part CPUs", "php-fpm", V2("150000 100000", `${4096 * MIB}`), { cpus: 2, memoryMb: 4096 }],
    [
      "v2 tight memory",
      "roadrunner",
      V2("400000 100000", `${512 * MIB}`),
      { cpus: 4, memoryMb: 512 },
    ],
    ["v2 period 50000", "php-fpm", V2("75000 50000", `${4096 * MIB}`), { cpus: 2, memoryMb: 4096 }],
    [
      "v2 with blanks and a tab",
      "php-fpm",
      { "cpu.max": "  200000\t100000  \n", "memory.max": `  ${2048 * MIB} \n` },
      { cpus: 2, memoryMb: 2048 },
    ],
    [
      "v1 with blanks",
      "swoole",
      {
        "cpu/cpu.cfs_quota_us": " 150000 \n",
        "cpu/cpu.cfs_period_us": "\t100000\n",
        "memory/memory.limit_in_bytes": ` ${1024 * MIB}\n`,
      },
      { cpus: 2, memoryMb: 1024 },
    ],
    ["v2 below reserve", "swoole", V2("100000 100000", `${128 * MIB}`), { cpus: 1, memoryMb: 128 }],
    ["v1 limits", "swoole", V1("300000", "100000", `${2048 * MIB}`), { cpus: 3, memoryMb: 2048 }],
    [
      "v1 small quota",
      "frankenphp-octane",
      V1("50000", "100000", `${1536 * MIB}`),
      { cpus: 1, memoryMb: 1536 },
    ],
  ])("%s: %s", (_name, runtime, files, limits) => {
    const { workers, log } = size(files, phpSizerEnv(runtime, {}));
    const expected = phpSizing(runtime, {}, limits);
    expect(workers).toBe(expected.workers);
    expect(log[0]).toContain(`PHP workers: ${expected.workers}, sized by min(`);
    expect(log[0]).toContain(`container: CPU ${limits.cpus} (cgroup v`);
    expect(log[0]).toContain(`memory ${limits.memoryMb} MiB (cgroup v`);
  });

  it("logs where each limit came from and the formula", () => {
    const { log } = size(V2("200000 100000", `${1024 * MIB}`), phpSizerEnv("php-fpm", {}));
    expect(log[0]).toBe(
      "opscrew: PHP workers: 8, sized by min(2 x 4, (1024 - 224) / 80); container: CPU 2 (cgroup v2), memory 1024 MiB (cgroup v2); memory_limit 256M",
    );
  });

  it("falls back to the plan's limits when the cgroup sets none (v2 max)", () => {
    const env = phpSizerEnv("php-fpm", {}, { cpus: 2, memoryMb: 4096 });
    const { workers, log } = size(V2("max 100000", "max"), env);
    expect(workers).toBe(phpSizing("php-fpm", {}, { cpus: 2, memoryMb: 4096 }).workers);
    expect(log[0]).toContain("container: CPU 2 (the plan), memory 4096 MiB (the plan)");
  });

  it("falls back to the plan's limits when the cgroup sets none (v1 unlimited)", () => {
    const env = phpSizerEnv("swoole", {}, { cpus: 4, memoryMb: 8192 });
    const { workers, log } = size(V1("-1", "100000", V1_NO_LIMIT), env);
    expect(workers).toBe(phpSizing("swoole", {}, { cpus: 4, memoryMb: 8192 }).workers);
    expect(log[0]).toContain("container: CPU 4 (the plan), memory 8192 MiB (the plan)");
  });

  it("falls back to 2 CPUs and 512 MiB without cgroup files or plan limits", () => {
    expect(PHP_SIZER_FALLBACK).toEqual({ cpus: 2, memoryMb: 512 });
    const { workers, log } = size({}, phpSizerEnv("roadrunner", {}));
    expect(workers).toBe(phpSizing("roadrunner", {}, PHP_SIZER_FALLBACK).workers);
    expect(log[0]).toContain("container: CPU 2 (the default), memory 512 MiB (the default)");
  });

  it("takes each limit from where it is set: CPU from the plan, memory from the cgroup", () => {
    const env = phpSizerEnv("php-fpm", {}, { cpus: 1, memoryMb: 999_999 });
    const { workers, log } = size(V2("max 100000", `${2048 * MIB}`), env);
    expect(workers).toBe(phpSizing("php-fpm", {}, { cpus: 1, memoryMb: 2048 }).workers);
    expect(log[0]).toContain("container: CPU 1 (the plan), memory 2048 MiB (cgroup v2)");
  });

  it("ignores a cgroup file it cannot read as a number", () => {
    const { workers } = size(V2("garbage", ""), phpSizerEnv("php-fpm", {}));
    expect(workers).toBe(phpSizing("php-fpm", {}, PHP_SIZER_FALLBACK).workers);
  });

  it("uses phpWorkers as set, and logs that", () => {
    const env = phpSizerEnv("frankenphp-octane", { phpWorkers: 12 });
    const { workers, log } = size(V2("100000 100000", `${8192 * MIB}`), env);
    expect(workers).toBe(12);
    expect(log[0]).toBe(
      "opscrew: PHP workers: 12, set by phpWorkers; container: CPU 1 (cgroup v2), memory 8192 MiB (cgroup v2); memory_limit 256M",
    );
  });

  it("caps the count at 256 and says so", () => {
    const { workers, log } = size(
      V2("9600000 100000", `${131072 * MIB}`),
      phpSizerEnv("php-fpm", {}),
    );
    expect(workers).toBe(phpSizing("php-fpm", {}, { cpus: 96, memoryMb: 131072 }).workers);
    expect(workers).toBe(256);
    expect(log[0]).toBe(
      "opscrew: PHP workers: 256, sized by min(96 x 4, (131072 - 224) / 80), capped at 256; container: CPU 96 (cgroup v2), memory 131072 MiB (cgroup v2); memory_limit 256M",
    );
  });

  it("does not mention the cap when the count is exactly 256", () => {
    const { workers, log } = size(
      V2("6400000 100000", `${65536 * MIB}`),
      phpSizerEnv("php-fpm", {}),
    );
    expect(workers).toBe(256);
    expect(log[0]).not.toContain("capped");
  });

  it("warns about the worst-case overcommit with the same words as design", () => {
    const build = { phpMemoryLimitMb: 512 };
    const { log } = size(V2("200000 100000", `${1024 * MIB}`), phpSizerEnv("php-fpm", build));
    const { warning } = phpSizing("php-fpm", build, { cpus: 2, memoryMb: 1024 });
    expect(warning).toBeDefined();
    expect(log[1]).toBe(`opscrew: warning: ${warning}`);
  });

  it("counts Swoole's task workers in the boot warning, as design does", () => {
    const build = { phpWorkers: 3, phpTaskWorkers: 2 };
    const { workers, log } = size(
      V2("200000 100000", `${1024 * MIB}`),
      phpSizerEnv("swoole", build),
    );
    expect(workers).toBe(3);
    const { warning } = phpSizing("swoole", build, { cpus: 2, memoryMb: 1024 });
    expect(warning).toContain("and 2 task workers");
    expect(log[1]).toBe(`opscrew: warning: ${warning}`);
  });

  it.each<[string, string]>([
    ["OPSCREW_PHP_FIXED_WORKERS", "abc"],
    ["OPSCREW_PHP_FIXED_WORKERS", "0"],
    ["OPSCREW_PHP_CPU_MULTIPLIER", "0"],
    ["OPSCREW_PHP_PER_WORKER_MB", "0"],
    ["OPSCREW_PHP_RESERVE_MB", "-1"],
    ["OPSCREW_PHP_TASK_WORKERS", "two"],
    ["OPSCREW_PHP_FALLBACK_CPUS", "1.5"],
    ["OPSCREW_PHP_FALLBACK_MEMORY_MB", "08"],
    ["OPSCREW_PHP_MEMORY_LIMIT", "256"],
    ["OPSCREW_PHP_MEMORY_LIMIT", "1GM"],
    ["OPSCREW_PHP_MEMORY_LIMIT", "99999999999999999999M"],
  ])("stops with a plain error when %s is %s", (name, value) => {
    const env = { ...phpSizerEnv("swoole", {}, { cpus: 2, memoryMb: 1024 }), [name]: value };
    // No cgroup files, so the fallbacks are read too.
    const result = run({}, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(new RegExp(`^opscrew: ${name} must be `));
    expect(result.stderr).toContain(`"${value}"`);
  });

  it("logs no warning when the worst case fits", () => {
    const { log } = size(V2("200000 100000", `${8192 * MIB}`), phpSizerEnv("roadrunner", {}));
    expect(log).toHaveLength(1);
  });

  it("stops with a plain error when the renderer's settings are missing", () => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-php-sizer-"));
    const result = runShell(
      `set -eu\n${phpSizerSh(dir.replaceAll("\\", "/"))}\nopscrew_php_size\necho reached`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("reached");
    expect(result.stderr).toContain("OPSCREW_PHP_CPU_MULTIPLIER");
  });
});
