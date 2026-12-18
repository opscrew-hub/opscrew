import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppBuildSchema } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  RUBY_MAX_WORKERS,
  RUBY_SIZER_FALLBACK,
  RUBY_WORKER_PROFILE,
  type RubyLimits,
  type RubySizingFields,
  rubySizerEnv,
  rubySizerSh,
  rubySizing,
  rubyWorkerCount,
} from "./sizer";

describe("the Ruby worker profile", () => {
  it("is the research's budget: one worker per CPU, 128 MiB kept, 160 MiB a worker", () => {
    expect(RUBY_WORKER_PROFILE).toEqual({ cpuMultiplier: 1, reserveMb: 128, perWorkerMb: 160 });
  });
});

describe("rubyWorkerCount", () => {
  // max(1, min(ceil(cpus) * 1, floor((memory - 128) / 160))), at most 32
  it.each<[RubyLimits, number]>([
    [{ cpus: 2, memoryMb: 1024 }, 2], // 2 by CPU, 5 by memory
    [{ cpus: 4, memoryMb: 512 }, 2], // 4 by CPU, 2 by memory
    [{ cpus: 1.5, memoryMb: 4096 }, 2], // 1.5 CPUs round up to 2
    [{ cpus: 0.25, memoryMb: 4096 }, 1], // a quarter CPU rounds up to 1
    [{ cpus: 8, memoryMb: 768 }, 4], // 8 by CPU, 4 by memory
    [{ cpus: 1, memoryMb: 128 }, 1], // memory equal to the reserve: never under 1
    [{ cpus: 2, memoryMb: 64 }, 1], // memory below the reserve
    [{ cpus: 32, memoryMb: 65536 }, 32], // at the cap
    [{ cpus: 96, memoryMb: 131072 }, 32], // 96 by CPU, 818 by memory: capped
  ])("with %o runs %i workers", (limits, workers) => {
    expect(rubyWorkerCount(limits)).toBe(workers);
  });

  it("never sizes more workers than rubyWorkers allows", () => {
    expect(RUBY_MAX_WORKERS).toBe(32);
    const { rubyWorkers } = AppBuildSchema.shape;
    expect(rubyWorkers.safeParse(RUBY_MAX_WORKERS).success).toBe(true);
    expect(rubyWorkers.safeParse(RUBY_MAX_WORKERS + 1).success).toBe(false);
  });
});

describe("rubySizing", () => {
  it.each<[RubySizingFields, RubyLimits, number]>([
    [{}, { cpus: 2, memoryMb: 1024 }, 2],
    [{ rubyWorkers: "auto" }, { cpus: 2, memoryMb: 1024 }, 2],
    [{ rubyWorkers: 3 }, { cpus: 16, memoryMb: 65536 }, 3],
    [{ rubyWorkers: 1 }, { cpus: 8, memoryMb: 8192 }, 1],
  ])("with %o on %o: %i workers", (build, limits, workers) => {
    expect(rubySizing(build, limits).workers).toBe(workers);
  });

  it("warns when the workers' budget is more than the container's memory", () => {
    // 128 MiB of reserve + 4 workers × 160 MiB = 768 MiB > 512 MiB.
    expect(rubySizing({ rubyWorkers: 4 }, { cpus: 1, memoryMb: 512 })).toEqual({
      workers: 4,
      warning:
        "4 Ruby workers at 160 MiB each, plus 128 MiB for the server, need 768 MiB, more than the 512 MiB the container has; lower rubyWorkers, or give the app more memory.",
    });
    // Exactly the container's memory: 128 + 2 × 160 = 448 MiB.
    expect(rubySizing({ rubyWorkers: 2 }, { cpus: 1, memoryMb: 448 })).toEqual({ workers: 2 });
  });

  it("warns when even one sized worker does not fit", () => {
    expect(rubySizing({}, { cpus: 1, memoryMb: 256 }).warning).toBe(
      "1 Ruby worker at 160 MiB each, plus 128 MiB for the server, need 288 MiB, more than the 256 MiB the container has; lower rubyWorkers, or give the app more memory.",
    );
  });

  it("never warns on a sized count that fits", () => {
    for (const memoryMb of [512, 1024, 2048, 4096]) {
      expect(rubySizing({}, { cpus: 4, memoryMb }).warning).toBeUndefined();
    }
  });
});

describe("rubySizerEnv", () => {
  it("is empty without a fixed count or the plan's limits", () => {
    expect(rubySizerEnv({})).toEqual({});
    expect(rubySizerEnv({ rubyWorkers: "auto" })).toEqual({});
  });

  it("passes rubyWorkers and the plan's limits", () => {
    expect(rubySizerEnv({ rubyWorkers: 6 }, { cpus: 1.5, memoryMb: 2048.7 })).toEqual({
      OPSCREW_RUBY_FIXED_WORKERS: "6",
      OPSCREW_RUBY_FALLBACK_CPUS: "2",
      OPSCREW_RUBY_FALLBACK_MEMORY_MB: "2048",
    });
  });
});

describe("rubySizerSh", () => {
  it("reads /sys/fs/cgroup by default", () => {
    expect(rubySizerSh()).toContain("_opscrew_root='/sys/fs/cgroup'");
  });

  it("refuses a cgroup root its single quotes cannot hold", () => {
    expect(() => rubySizerSh("/tmp/it's")).toThrow(/single quote/);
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
/** cgroup v1's "no limit" (`PAGE_COUNTER_MAX` pages of 4 KiB). */
const V1_NO_LIMIT = "9223372036854771712";

/**
 * The shell the harness runs the sizer with: `sh` (dash on Debian and Ubuntu, so on Linux CI and
 * in the Ruby image; bash from Git Bash on Windows), or OPSCREW_TEST_SH, such as `dash`.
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

describe.skipIf(!shellWorks())(`the sizer in ${SHELL.join(" ")}, on fake cgroup files`, () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** Runs `opscrew_ruby_size` under `set -eu` and returns what it exported and logged. */
  function size(files: CgroupFiles, env: Record<string, string>, server?: string) {
    const result = run(files, env, server);
    expect(result.status, result.stderr).toBe(0);
    return { workers: Number(result.stdout.trim()), log: result.stderr.trim().split("\n") };
  }

  /**
   * Runs `opscrew_ruby_size` under `set -eu` on `files` with `env`, then prints its export from a
   * child process. `server` is what `nproc` prints, the server's CPUs; without it `nproc` fails,
   * so the test machine's own count never decides a result.
   */
  function run(files: CgroupFiles, env: Record<string, string>, server?: string) {
    dir = mkdtempSync(join(tmpdir(), "opscrew-ruby-sizer-"));
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    const script = [
      "set -eu",
      server === undefined ? "nproc() { return 1; }" : `nproc() { echo '${server}'; }`,
      rubySizerSh(dir.replaceAll("\\", "/")),
      "opscrew_ruby_size",
      // Exported, so Puma, Falcon and the app's config read it.
      "sh -c 'echo \"$WEB_CONCURRENCY\"'",
    ].join("\n");
    return runShell(script, env);
  }

  it.each<[string, CgroupFiles, RubyLimits]>([
    ["v2 limits", V2("200000 100000", `${1024 * MIB}`), { cpus: 2, memoryMb: 1024 }],
    ["v2 part CPUs", V2("150000 100000", `${4096 * MIB}`), { cpus: 2, memoryMb: 4096 }],
    ["v2 tight memory", V2("800000 100000", `${768 * MIB}`), { cpus: 8, memoryMb: 768 }],
    ["v2 period 50000", V2("75000 50000", `${4096 * MIB}`), { cpus: 2, memoryMb: 4096 }],
    [
      "v2 with blanks and a tab",
      { "cpu.max": "  200000\t100000  \n", "memory.max": `  ${2048 * MIB} \n` },
      { cpus: 2, memoryMb: 2048 },
    ],
    ["v1 limits", V1("300000", "100000", `${2048 * MIB}`), { cpus: 3, memoryMb: 2048 }],
    ["v1 small quota", V1("50000", "100000", `${1536 * MIB}`), { cpus: 1, memoryMb: 1536 }],
  ])("%s", (_name, files, limits) => {
    const { workers, log } = size(files, rubySizerEnv({}));
    const expected = rubySizing({}, limits);
    expect(workers).toBe(expected.workers);
    expect(log[0]).toContain(`Ruby workers (WEB_CONCURRENCY): ${expected.workers}, sized by min(`);
    expect(log[0]).toContain(`container: CPU ${limits.cpus} (cgroup v`);
    expect(log[0]).toContain(`memory ${limits.memoryMb} MiB (cgroup v`);
  });

  it("logs where each limit came from and the formula", () => {
    const { log } = size(V2("200000 100000", `${1024 * MIB}`), rubySizerEnv({}));
    expect(log).toEqual([
      "opscrew: Ruby workers (WEB_CONCURRENCY): 2, sized by min(2 x 1, (1024 - 128) / 160); container: CPU 2 (cgroup v2), memory 1024 MiB (cgroup v2)",
    ]);
  });

  it("falls back to the plan's limits when the cgroup sets none (v2 max)", () => {
    const env = rubySizerEnv({}, { cpus: 2, memoryMb: 4096 });
    const { workers, log } = size(V2("max 100000", "max"), env);
    expect(workers).toBe(rubySizing({}, { cpus: 2, memoryMb: 4096 }).workers);
    expect(log[0]).toContain("container: CPU 2 (the plan), memory 4096 MiB (the plan)");
  });

  it("falls back to the plan's limits when the cgroup sets none (v1 unlimited)", () => {
    const env = rubySizerEnv({}, { cpus: 4, memoryMb: 8192 });
    const { workers, log } = size(V1("-1", "100000", V1_NO_LIMIT), env);
    expect(workers).toBe(rubySizing({}, { cpus: 4, memoryMb: 8192 }).workers);
    expect(log[0]).toContain("container: CPU 4 (the plan), memory 8192 MiB (the plan)");
  });

  it("falls back to 2 CPUs and 512 MiB without cgroup files, plan limits or a CPU count", () => {
    expect(RUBY_SIZER_FALLBACK).toEqual({ cpus: 2, memoryMb: 512 });
    const { workers, log } = size({}, rubySizerEnv({}));
    expect(workers).toBe(rubySizing({}, RUBY_SIZER_FALLBACK).workers);
    expect(log[0]).toContain("container: CPU 2 (the default), memory 512 MiB (the default)");
  });

  it("counts the server's CPUs when the cgroup sets no CPU limit and the plan gives none", () => {
    // OpsCrew's Compose file limits the app's memory, never its CPUs.
    const { workers, log } = size(V2("max 100000", `${2048 * MIB}`), rubySizerEnv({}), "4");
    expect(workers).toBe(rubySizing({}, { cpus: 4, memoryMb: 2048 }).workers);
    expect(log).toEqual([
      "opscrew: Ruby workers (WEB_CONCURRENCY): 4, sized by min(4 x 1, (2048 - 128) / 160); container: CPU 4 (the server), memory 2048 MiB (cgroup v2)",
    ]);
  });

  it("falls back to 2 CPUs when the server's count is not a whole number above 0", () => {
    for (const count of ["", "0", "many", "2.5", "-4"]) {
      const { log } = size(V2("max 100000", `${1024 * MIB}`), rubySizerEnv({}), count);
      expect(log[0], count).toContain(
        "container: CPU 2 (the default), memory 1024 MiB (cgroup v2)",
      );
    }
  });

  it("ignores a cgroup file it cannot read as a number", () => {
    const { workers } = size(V2("garbage", ""), rubySizerEnv({}));
    expect(workers).toBe(rubySizing({}, RUBY_SIZER_FALLBACK).workers);
  });

  it("uses rubyWorkers as set, and logs that", () => {
    const { workers, log } = size(
      V2("100000 100000", `${8192 * MIB}`),
      rubySizerEnv({ rubyWorkers: 12 }),
    );
    expect(workers).toBe(12);
    expect(log).toEqual([
      "opscrew: Ruby workers (WEB_CONCURRENCY): 12, set by rubyWorkers; container: CPU 1 (cgroup v2), memory 8192 MiB (cgroup v2)",
    ]);
  });

  it("sets WEB_CONCURRENCY itself, whatever the environment already holds", () => {
    const { workers } = size(V2("200000 100000", `${1024 * MIB}`), {
      ...rubySizerEnv({}),
      WEB_CONCURRENCY: "9",
    });
    expect(workers).toBe(2);
  });

  it("caps the count at 32 and says so", () => {
    const { workers, log } = size(V2("9600000 100000", `${131072 * MIB}`), rubySizerEnv({}));
    expect(workers).toBe(rubySizing({}, { cpus: 96, memoryMb: 131072 }).workers);
    expect(workers).toBe(32);
    expect(log[0]).toBe(
      "opscrew: Ruby workers (WEB_CONCURRENCY): 32, sized by min(96 x 1, (131072 - 128) / 160), capped at 32; container: CPU 96 (cgroup v2), memory 131072 MiB (cgroup v2)",
    );
  });

  it("warns about an overcommit with the same words as design", () => {
    const build = { rubyWorkers: 4 };
    const { log } = size(V2("100000 100000", `${512 * MIB}`), rubySizerEnv(build));
    const { warning } = rubySizing(build, { cpus: 1, memoryMb: 512 });
    expect(warning).toBeDefined();
    expect(log[1]).toBe(`opscrew: warning: ${warning}`);
  });

  it("warns, as design does, when even one sized worker does not fit", () => {
    const { workers, log } = size(V2("100000 100000", `${256 * MIB}`), rubySizerEnv({}));
    expect(workers).toBe(1);
    expect(log[1]).toBe(`opscrew: warning: ${rubySizing({}, { cpus: 1, memoryMb: 256 }).warning}`);
  });

  it("logs no warning when the budget fits", () => {
    const { log } = size(V2("200000 100000", `${8192 * MIB}`), rubySizerEnv({}));
    expect(log).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["OPSCREW_RUBY_FIXED_WORKERS", "abc"],
    ["OPSCREW_RUBY_FIXED_WORKERS", "0"],
    ["OPSCREW_RUBY_FIXED_WORKERS", "auto"],
    ["OPSCREW_RUBY_FALLBACK_CPUS", "1.5"],
    ["OPSCREW_RUBY_FALLBACK_MEMORY_MB", "08"],
    ["OPSCREW_RUBY_FALLBACK_MEMORY_MB", "99999999999999999999"],
  ])("stops with a plain error when %s is %s", (name, value) => {
    const env = { ...rubySizerEnv({}, { cpus: 2, memoryMb: 1024 }), [name]: value };
    // No cgroup files, so the fallbacks are read too.
    const result = run({}, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(new RegExp(`^opscrew: ${name} must be `));
    expect(result.stderr).toContain(`"${value}"`);
  });
});
