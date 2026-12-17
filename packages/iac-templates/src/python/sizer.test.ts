import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppBuildSchema, PYTHON_RUNTIMES } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
  PYTHON_MAX_WORKERS,
  PYTHON_SIZER_FALLBACK,
  PYTHON_WORKER_PROFILES,
  type PythonLimits,
  type PythonSizingFields,
  pythonSizerEnv,
  pythonSizerSh,
  pythonSizing,
  pythonWorkerCount,
  type SizedPythonRuntime,
} from "./sizer";

const RUNTIMES: readonly SizedPythonRuntime[] = [
  "gunicorn",
  "gunicorn-uvicorn",
  "uvicorn",
  "granian",
];

describe("Python worker profiles", () => {
  it("are the research's defaults per runtime", () => {
    expect(PYTHON_WORKER_PROFILES).toEqual({
      gunicorn: { cpuMultiplier: 2, reserveMb: 96, perWorkerMb: 64 },
      "gunicorn-uvicorn": { cpuMultiplier: 1, reserveMb: 96, perWorkerMb: 80 },
      uvicorn: { cpuMultiplier: 1, reserveMb: 96, perWorkerMb: 80 },
      granian: { cpuMultiplier: 1, reserveMb: 64, perWorkerMb: 64 },
    });
  });

  it("cover every runtime with sized workers, and not Daphne's one process or Hypercorn's one worker", () => {
    expect(Object.keys(PYTHON_WORKER_PROFILES).sort()).toEqual(
      PYTHON_RUNTIMES.filter((runtime) => runtime !== "daphne" && runtime !== "hypercorn").sort(),
    );
    expect(PYTHON_WORKER_PROFILES).not.toHaveProperty("hypercorn");
  });
});

describe("pythonWorkerCount", () => {
  // max(1, min(ceil(cpus) * cpu_multiplier, floor((memory - reserve) / per_worker)))
  it.each<[SizedPythonRuntime, PythonLimits, number]>([
    ["gunicorn", { cpus: 2, memoryMb: 1024 }, 4], // 4 by CPU, 14 by memory
    ["gunicorn", { cpus: 2, memoryMb: 256 }, 2], // 4 by CPU, 2 by memory
    ["gunicorn", { cpus: 1.5, memoryMb: 4096 }, 4], // 1.5 CPUs round up to 2
    ["gunicorn", { cpus: 0.25, memoryMb: 4096 }, 2], // a quarter CPU rounds up to 1
    ["uvicorn", { cpus: 4, memoryMb: 512 }, 4], // 4 by CPU, 5 by memory
    ["uvicorn", { cpus: 8, memoryMb: 512 }, 5], // 8 by CPU, 5 by memory
    ["gunicorn-uvicorn", { cpus: 2, memoryMb: 512 }, 2], // 2 by CPU, 5 by memory
    ["granian", { cpus: 4, memoryMb: 320 }, 4], // 4 by CPU, 4 by memory
    ["granian", { cpus: 8, memoryMb: 320 }, 4], // 8 by CPU, 4 by memory
    ["gunicorn-uvicorn", { cpus: 2, memoryMb: 2048 }, 2], // 2 by CPU, 24 by memory
    ["uvicorn", { cpus: 1, memoryMb: 64 }, 1], // memory below the reserve: never under 1
    ["granian", { cpus: 1, memoryMb: 64 }, 1], // memory equal to the reserve
    ["uvicorn", { cpus: 64, memoryMb: 65536 }, 64], // 64 by CPU, 818 by memory: at the cap
    ["gunicorn", { cpus: 96, memoryMb: 131072 }, 64], // 192 by CPU, 2046 by memory: capped
  ])("%s with %o runs %i workers", (runtime, limits, workers) => {
    expect(pythonWorkerCount(limits, PYTHON_WORKER_PROFILES[runtime])).toBe(workers);
  });

  it("never sizes more workers than pythonWorkers allows", () => {
    expect(PYTHON_MAX_WORKERS).toBe(64);
    const { pythonWorkers } = AppBuildSchema.shape;
    expect(pythonWorkers.safeParse(PYTHON_MAX_WORKERS).success).toBe(true);
    expect(pythonWorkers.safeParse(PYTHON_MAX_WORKERS + 1).success).toBe(false);
  });
});

describe("pythonSizing", () => {
  it.each<[SizedPythonRuntime, PythonSizingFields, PythonLimits, number]>([
    ["gunicorn", {}, { cpus: 2, memoryMb: 1024 }, 4],
    ["gunicorn", { pythonWorkers: "auto" }, { cpus: 2, memoryMb: 1024 }, 4],
    ["gunicorn", { pythonWorkerMemoryMb: 256 }, { cpus: 4, memoryMb: 1024 }, 3],
    ["uvicorn", { pythonWorkers: 3 }, { cpus: 16, memoryMb: 65536 }, 3],
    ["granian", { pythonWorkers: 2 }, { cpus: 1, memoryMb: 512 }, 2],
  ])("%s with %o on %o: %i workers", (runtime, build, limits, workers) => {
    expect(pythonSizing(runtime, build, limits).workers).toBe(workers);
  });

  it("warns when the workers' budget is more than the container's memory", () => {
    // 64 MiB of reserve + 8 workers × 64 MiB = 576 MiB > 512 MiB.
    expect(pythonSizing("granian", { pythonWorkers: 8 }, { cpus: 1, memoryMb: 512 })).toEqual({
      workers: 8,
      warning:
        "8 Python workers at 64 MiB each, plus 64 MiB for the server, need 576 MiB, more than the 512 MiB the container has; lower pythonWorkers or pythonWorkerMemoryMb, or give the app more memory.",
    });
    // 96 + 4 × 64 = 352 MiB fits in 512 MiB.
    expect(pythonSizing("gunicorn", { pythonWorkers: 4 }, { cpus: 1, memoryMb: 512 })).toEqual({
      workers: 4,
    });
    // Exactly the container's memory: 64 + 7 × 64 = 512 MiB.
    expect(
      pythonSizing("granian", { pythonWorkers: 7 }, { cpus: 1, memoryMb: 512 }).warning,
    ).toBeUndefined();
  });

  it("warns when even one sized worker does not fit", () => {
    expect(pythonSizing("uvicorn", {}, { cpus: 1, memoryMb: 128 }).warning).toBe(
      "1 Python worker at 80 MiB each, plus 96 MiB for the server, need 176 MiB, more than the 128 MiB the container has; lower pythonWorkers or pythonWorkerMemoryMb, or give the app more memory.",
    );
  });

  it("never warns on a sized count that fits", () => {
    for (const runtime of RUNTIMES) {
      for (const memoryMb of [256, 512, 1024, 4096]) {
        expect(pythonSizing(runtime, {}, { cpus: 4, memoryMb }).warning).toBeUndefined();
      }
    }
  });
});

describe("pythonSizerEnv", () => {
  it("passes the runtime's profile", () => {
    expect(pythonSizerEnv("gunicorn", {})).toEqual({
      OPSCREW_PYTHON_CPU_MULTIPLIER: "2",
      OPSCREW_PYTHON_RESERVE_MB: "96",
      OPSCREW_PYTHON_PER_WORKER_MB: "64",
    });
    expect(pythonSizerEnv("uvicorn", { pythonWorkers: "auto" })).toEqual({
      OPSCREW_PYTHON_CPU_MULTIPLIER: "1",
      OPSCREW_PYTHON_RESERVE_MB: "96",
      OPSCREW_PYTHON_PER_WORKER_MB: "80",
    });
  });

  it("passes the app's settings and the plan's limits", () => {
    expect(
      pythonSizerEnv(
        "granian",
        { pythonWorkers: 6, pythonWorkerMemoryMb: 192 },
        { cpus: 1.5, memoryMb: 2048.7 },
      ),
    ).toEqual({
      OPSCREW_PYTHON_CPU_MULTIPLIER: "1",
      OPSCREW_PYTHON_RESERVE_MB: "64",
      OPSCREW_PYTHON_PER_WORKER_MB: "192",
      OPSCREW_PYTHON_FIXED_WORKERS: "6",
      OPSCREW_PYTHON_FALLBACK_CPUS: "2",
      OPSCREW_PYTHON_FALLBACK_MEMORY_MB: "2048",
    });
  });
});

describe("pythonSizerSh", () => {
  it("reads /sys/fs/cgroup by default", () => {
    expect(pythonSizerSh()).toContain("_opscrew_root='/sys/fs/cgroup'");
  });

  it("refuses a cgroup root its single quotes cannot hold", () => {
    expect(() => pythonSizerSh("/tmp/it's")).toThrow(/single quote/);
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
 * The shell the harness runs the sizer with: `sh` (dash on Debian and Ubuntu, so on Linux CI;
 * bash from Git Bash on Windows), or OPSCREW_TEST_SH, such as `dash`, or `busybox sh` for ash,
 * the shell of Alpine and BusyBox images.
 */
const SHELL = (process.env.OPSCREW_TEST_SH || "sh").split(" ");

/** Runs `script` with {@link SHELL} and only `env` (plus PATH) in its environment. */
function runShell(script: string, env: Record<string, string> = {}) {
  return spawnSync(SHELL[0] as string, [...SHELL.slice(1), "-c", script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });
}

/** For the harness: run the shell's own `nproc`, not a fake one. */
const REAL_NPROC = "the shell's own nproc";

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

  /** Runs `opscrew_python_size` under `set -eu` and returns what it exported and logged. */
  function size(files: CgroupFiles, env: Record<string, string>, server?: string) {
    const result = run(files, env, server);
    expect(result.status, result.stderr).toBe(0);
    return { workers: Number(result.stdout.trim()), log: result.stderr.trim().split("\n") };
  }

  /**
   * Runs `opscrew_python_size` under `set -eu` on `files` with `env`, then prints its export.
   * `server` is what `nproc` prints, the server's CPUs; without it `nproc` fails, as where the
   * image has none, so the test machine's own count never decides a result. {@link REAL_NPROC}
   * leaves the shell's own `nproc` in place.
   */
  function run(files: CgroupFiles, env: Record<string, string>, server?: string) {
    dir = mkdtempSync(join(tmpdir(), "opscrew-python-sizer-"));
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), content);
    }
    const script = [
      "set -eu",
      server === REAL_NPROC
        ? ""
        : server === undefined
          ? "nproc() { return 1; }"
          : `nproc() { echo '${server}'; }`,
      pythonSizerSh(dir.replaceAll("\\", "/")),
      "opscrew_python_size",
      // Exported, so the server's processes see it.
      "sh -c 'echo \"$OPSCREW_PYTHON_WORKERS\"'",
    ].join("\n");
    return runShell(script, env);
  }

  it.each<[string, SizedPythonRuntime, CgroupFiles, PythonLimits]>([
    ["v2 limits", "gunicorn", V2("200000 100000", `${1024 * MIB}`), { cpus: 2, memoryMb: 1024 }],
    ["v2 part CPUs", "uvicorn", V2("150000 100000", `${4096 * MIB}`), { cpus: 2, memoryMb: 4096 }],
    ["v2 tight memory", "granian", V2("800000 100000", `${320 * MIB}`), { cpus: 8, memoryMb: 320 }],
    [
      "v2 period 50000",
      "gunicorn-uvicorn",
      V2("75000 50000", `${4096 * MIB}`),
      { cpus: 2, memoryMb: 4096 },
    ],
    [
      "v2 with blanks and a tab",
      "gunicorn",
      { "cpu.max": "  200000\t100000  \n", "memory.max": `  ${2048 * MIB} \n` },
      { cpus: 2, memoryMb: 2048 },
    ],
    [
      "v1 limits",
      "gunicorn-uvicorn",
      V1("300000", "100000", `${2048 * MIB}`),
      { cpus: 3, memoryMb: 2048 },
    ],
    [
      "v1 small quota",
      "gunicorn",
      V1("50000", "100000", `${1536 * MIB}`),
      { cpus: 1, memoryMb: 1536 },
    ],
  ])("%s: %s", (_name, runtime, files, limits) => {
    const { workers, log } = size(files, pythonSizerEnv(runtime, {}));
    const expected = pythonSizing(runtime, {}, limits);
    expect(workers).toBe(expected.workers);
    expect(log[0]).toContain(`Python workers: ${expected.workers}, sized by min(`);
    expect(log[0]).toContain(`container: CPU ${limits.cpus} (cgroup v`);
    expect(log[0]).toContain(`memory ${limits.memoryMb} MiB (cgroup v`);
  });

  it("logs where each limit came from and the formula", () => {
    const { log } = size(V2("200000 100000", `${1024 * MIB}`), pythonSizerEnv("gunicorn", {}));
    expect(log).toEqual([
      "opscrew: Python workers: 4, sized by min(2 x 2, (1024 - 96) / 64); container: CPU 2 (cgroup v2), memory 1024 MiB (cgroup v2)",
    ]);
  });

  it("falls back to the plan's limits when the cgroup sets none (v2 max)", () => {
    const env = pythonSizerEnv("uvicorn", {}, { cpus: 2, memoryMb: 4096 });
    const { workers, log } = size(V2("max 100000", "max"), env);
    expect(workers).toBe(pythonSizing("uvicorn", {}, { cpus: 2, memoryMb: 4096 }).workers);
    expect(log[0]).toContain("container: CPU 2 (the plan), memory 4096 MiB (the plan)");
  });

  it("falls back to the plan's limits when the cgroup sets none (v1 unlimited)", () => {
    const env = pythonSizerEnv("gunicorn", {}, { cpus: 4, memoryMb: 8192 });
    const { workers, log } = size(V1("-1", "100000", V1_NO_LIMIT), env);
    expect(workers).toBe(pythonSizing("gunicorn", {}, { cpus: 4, memoryMb: 8192 }).workers);
    expect(log[0]).toContain("container: CPU 4 (the plan), memory 8192 MiB (the plan)");
  });

  it("falls back to 2 CPUs and 512 MiB without cgroup files or plan limits", () => {
    expect(PYTHON_SIZER_FALLBACK).toEqual({ cpus: 2, memoryMb: 512 });
    const { workers, log } = size({}, pythonSizerEnv("granian", {}));
    expect(workers).toBe(pythonSizing("granian", {}, PYTHON_SIZER_FALLBACK).workers);
    expect(log[0]).toContain("container: CPU 2 (the default), memory 512 MiB (the default)");
  });

  it("counts the server's CPUs when the cgroup sets no CPU limit and the plan gives none", () => {
    // OpsCrew's Compose file limits the app's memory, never its CPUs.
    const { workers, log } = size(
      V2("max 100000", `${1024 * MIB}`),
      pythonSizerEnv("gunicorn", {}),
      "4",
    );
    expect(workers).toBe(pythonSizing("gunicorn", {}, { cpus: 4, memoryMb: 1024 }).workers);
    expect(log).toEqual([
      "opscrew: Python workers: 8, sized by min(4 x 2, (1024 - 96) / 64); container: CPU 4 (the server), memory 1024 MiB (cgroup v2)",
    ]);
    const one = size(V1("-1", "100000", `${2048 * MIB}`), pythonSizerEnv("uvicorn", {}), "1");
    expect(one.workers).toBe(1);
    expect(one.log[0]).toContain("container: CPU 1 (the server), memory 2048 MiB (cgroup v1)");
  });

  it("takes the cgroup's CPU limit and the plan's before the server's CPUs", () => {
    const limited = size(V2("200000 100000", `${4096 * MIB}`), pythonSizerEnv("uvicorn", {}), "16");
    expect(limited.log[0]).toContain("container: CPU 2 (cgroup v2)");
    const env = pythonSizerEnv("uvicorn", {}, { cpus: 3, memoryMb: 4096 });
    const planned = size(V2("max 100000", "max"), env, "16");
    expect(planned.log[0]).toContain("container: CPU 3 (the plan), memory 4096 MiB (the plan)");
  });

  it("falls back to 2 CPUs when the server's count is not a whole number above 0", () => {
    for (const count of ["", "0", "many", "2.5", "-4"]) {
      const { log } = size(V2("max 100000", `${512 * MIB}`), pythonSizerEnv("granian", {}), count);
      expect(log[0], count).toContain("container: CPU 2 (the default), memory 512 MiB (cgroup v2)");
    }
  });

  it.skipIf(runShell("nproc").status !== 0)(
    "counts the server's CPUs whatever the app's OpenMP variables say",
    () => {
      // GNU nproc prints OMP_NUM_THREADS, at most OMP_THREAD_LIMIT, in place of the CPUs.
      const env = pythonSizerEnv("gunicorn", {});
      const files = V2("max 100000", `${8192 * MIB}`);
      const plain = size(files, env, REAL_NPROC);
      expect(plain.log[0]).toMatch(/container: CPU \d+ \(the server\), memory 8192 MiB/);
      const set: Record<string, string>[] = [
        { OMP_NUM_THREADS: "1" },
        { OMP_NUM_THREADS: "2" },
        { OMP_THREAD_LIMIT: "1" },
      ];
      for (const openmp of set) {
        expect(size(files, { ...env, ...openmp }, REAL_NPROC), JSON.stringify(openmp)).toEqual(
          plain,
        );
      }
    },
  );

  it("takes each limit from where it is set: CPU from the plan, memory from the cgroup", () => {
    const env = pythonSizerEnv("gunicorn", {}, { cpus: 1, memoryMb: 999_999 });
    const { workers, log } = size(V2("max 100000", `${2048 * MIB}`), env);
    expect(workers).toBe(pythonSizing("gunicorn", {}, { cpus: 1, memoryMb: 2048 }).workers);
    expect(log[0]).toContain("container: CPU 1 (the plan), memory 2048 MiB (cgroup v2)");
  });

  it("ignores a cgroup file it cannot read as a number", () => {
    const { workers } = size(V2("garbage", ""), pythonSizerEnv("gunicorn", {}));
    expect(workers).toBe(pythonSizing("gunicorn", {}, PYTHON_SIZER_FALLBACK).workers);
  });

  it("uses pythonWorkers as set, and logs that", () => {
    const env = pythonSizerEnv("uvicorn", { pythonWorkers: 12 });
    const { workers, log } = size(V2("100000 100000", `${8192 * MIB}`), env);
    expect(workers).toBe(12);
    expect(log).toEqual([
      "opscrew: Python workers: 12, set by pythonWorkers; container: CPU 1 (cgroup v2), memory 8192 MiB (cgroup v2)",
    ]);
  });

  it("caps the count at 64 and says so", () => {
    const { workers, log } = size(
      V2("9600000 100000", `${131072 * MIB}`),
      pythonSizerEnv("gunicorn", {}),
    );
    expect(workers).toBe(pythonSizing("gunicorn", {}, { cpus: 96, memoryMb: 131072 }).workers);
    expect(workers).toBe(64);
    expect(log[0]).toBe(
      "opscrew: Python workers: 64, sized by min(96 x 2, (131072 - 96) / 64), capped at 64; container: CPU 96 (cgroup v2), memory 131072 MiB (cgroup v2)",
    );
  });

  it("does not mention the cap when the count is exactly 64", () => {
    const { workers, log } = size(
      V2("6400000 100000", `${65536 * MIB}`),
      pythonSizerEnv("uvicorn", {}),
    );
    expect(workers).toBe(64);
    expect(log[0]).not.toContain("capped");
  });

  it("warns about an overcommit with the same words as design", () => {
    const build = { pythonWorkers: 8 };
    const { log } = size(V2("100000 100000", `${512 * MIB}`), pythonSizerEnv("granian", build));
    const { warning } = pythonSizing("granian", build, { cpus: 1, memoryMb: 512 });
    expect(warning).toBeDefined();
    expect(log[1]).toBe(`opscrew: warning: ${warning}`);
  });

  it("warns, as design does, when even one sized worker does not fit", () => {
    const { workers, log } = size(
      V2("100000 100000", `${128 * MIB}`),
      pythonSizerEnv("uvicorn", {}),
    );
    expect(workers).toBe(1);
    expect(log[1]).toBe(
      `opscrew: warning: ${pythonSizing("uvicorn", {}, { cpus: 1, memoryMb: 128 }).warning}`,
    );
  });

  it("logs no warning when the budget fits", () => {
    const { log } = size(V2("200000 100000", `${8192 * MIB}`), pythonSizerEnv("granian", {}));
    expect(log).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["OPSCREW_PYTHON_FIXED_WORKERS", "abc"],
    ["OPSCREW_PYTHON_FIXED_WORKERS", "0"],
    ["OPSCREW_PYTHON_FIXED_WORKERS", "auto"],
    ["OPSCREW_PYTHON_CPU_MULTIPLIER", "0"],
    ["OPSCREW_PYTHON_PER_WORKER_MB", "0"],
    ["OPSCREW_PYTHON_RESERVE_MB", "-1"],
    ["OPSCREW_PYTHON_FALLBACK_CPUS", "1.5"],
    ["OPSCREW_PYTHON_FALLBACK_MEMORY_MB", "08"],
    ["OPSCREW_PYTHON_FALLBACK_MEMORY_MB", "99999999999999999999"],
  ])("stops with a plain error when %s is %s", (name, value) => {
    const env = { ...pythonSizerEnv("gunicorn", {}, { cpus: 2, memoryMb: 1024 }), [name]: value };
    // No cgroup files, so the fallbacks are read too.
    const result = run({}, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(new RegExp(`^opscrew: ${name} must be `));
    expect(result.stderr).toContain(`"${value}"`);
  });

  it("stops with a plain error when the renderer's settings are missing", () => {
    dir = mkdtempSync(join(tmpdir(), "opscrew-python-sizer-"));
    const result = runShell(
      `set -eu\n${pythonSizerSh(dir.replaceAll("\\", "/"))}\nopscrew_python_size\necho reached`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("reached");
    expect(result.stderr).toContain("OPSCREW_PYTHON_CPU_MULTIPLIER");
  });
});
