/**
 * Feature 084's worker sizer (T8403): how many worker processes a Python server starts (its
 * `--workers`), from the container's CPU and memory limits.
 *
 * The count is `max(1, min(ceil(cpus) * cpuMultiplier, floor((memoryMb - reserveMb) /
 * perWorkerMb)))`, at most {@link PYTHON_MAX_WORKERS}. The renderers give the container
 * {@link pythonSizerEnv}'s environment and the entrypoint runs {@link pythonSizerSh}'s
 * `opscrew_python_size`, which reads the limits from the cgroup when the container starts (else
 * the plan's, else for the CPUs the server's own count, else {@link PYTHON_SIZER_FALLBACK}), logs
 * the count and exports it as `OPSCREW_PYTHON_WORKERS`; {@link pythonSizing} works the same count out
 * from the plan's limits for `design`. Daphne runs one process and Hypercorn one worker (until a
 * release fixes pgjones/hypercorn#386), so neither is sized.
 */
import type { PythonRuntime } from "@opscrew/plan-schema";

/**
 * The runtimes the sizer serves: every Python runtime but Daphne, which runs one process, and
 * Hypercorn, which runs one worker.
 */
export type SizedPythonRuntime = Exclude<PythonRuntime, "daphne" | "hypercorn">;

/** A runtime's worker budget. */
export interface PythonWorkerProfile {
  /** Workers per CPU. */
  cpuMultiplier: number;
  /** Memory, in MiB, kept for the server's main process and the system. */
  reserveMb: number;
  /** Memory, in MiB, one worker takes. */
  perWorkerMb: number;
}

/** Each runtime's default budget (research.md, "Cgroup-aware worker sizer"). */
export const PYTHON_WORKER_PROFILES: Readonly<Record<SizedPythonRuntime, PythonWorkerProfile>> = {
  gunicorn: { cpuMultiplier: 2, reserveMb: 96, perWorkerMb: 64 },
  "gunicorn-uvicorn": { cpuMultiplier: 1, reserveMb: 96, perWorkerMb: 80 },
  uvicorn: { cpuMultiplier: 1, reserveMb: 96, perWorkerMb: 80 },
  granian: { cpuMultiplier: 1, reserveMb: 64, perWorkerMb: 64 },
};

/** A container's CPUs and memory, in MiB. */
export interface PythonLimits {
  cpus: number;
  memoryMb: number;
}

/**
 * The limits the sizer assumes when neither the cgroup nor the plan sets one, and for the CPUs
 * when the server's own count can't be read either.
 */
export const PYTHON_SIZER_FALLBACK: Readonly<PythonLimits> = { cpus: 2, memoryMb: 512 };

/** The most workers the sizer starts: `pythonWorkers`' upper bound in the plan schema. */
export const PYTHON_MAX_WORKERS = 64;

/** The `app.build` fields the sizer reads. */
export interface PythonSizingFields {
  /** A fixed count; `auto` or left out, sized. */
  pythonWorkers?: number | "auto";
  pythonWorkerMemoryMb?: number;
}

/**
 * The sizer's worker count for `limits` (fractional CPUs round up), from 1 to
 * {@link PYTHON_MAX_WORKERS}.
 */
export function pythonWorkerCount(limits: PythonLimits, profile: PythonWorkerProfile): number {
  const byCpu = Math.ceil(limits.cpus) * profile.cpuMultiplier;
  const byMemory = Math.floor((limits.memoryMb - profile.reserveMb) / profile.perWorkerMb);
  return Math.min(PYTHON_MAX_WORKERS, Math.max(1, Math.min(byCpu, byMemory)));
}

/** What {@link pythonSizing} works out. */
export interface PythonSizing {
  workers: number;
  /** Set when the reserve and every worker's budget need more memory than the container has. */
  warning?: string;
}

/** The workers of `runtime` in a container with `limits`, as `design` shows them. */
export function pythonSizing(
  runtime: SizedPythonRuntime,
  build: PythonSizingFields,
  limits: PythonLimits,
): PythonSizing {
  const profile = profileOf(runtime, build);
  const fixed = fixedWorkersOf(build);
  const workers = fixed ?? pythonWorkerCount(limits, profile);
  const needMb = profile.reserveMb + workers * profile.perWorkerMb;
  if (needMb <= limits.memoryMb) return { workers };
  const who = `${workers} Python worker${workers === 1 ? "" : "s"}`;
  return {
    workers,
    warning: overcommitWarning(
      who,
      profile.perWorkerMb,
      profile.reserveMb,
      needMb,
      limits.memoryMb,
    ),
  };
}

/**
 * The container environment {@link pythonSizerSh} reads: the runtime's budget (with
 * `pythonWorkerMemoryMb`), `pythonWorkers` when it is a number, and the plan's limits, when known,
 * for a cgroup that sets none.
 */
export function pythonSizerEnv(
  runtime: SizedPythonRuntime,
  build: PythonSizingFields,
  planLimits?: PythonLimits,
): Record<string, string> {
  const profile = profileOf(runtime, build);
  const fixed = fixedWorkersOf(build);
  return {
    OPSCREW_PYTHON_CPU_MULTIPLIER: String(profile.cpuMultiplier),
    OPSCREW_PYTHON_RESERVE_MB: String(profile.reserveMb),
    OPSCREW_PYTHON_PER_WORKER_MB: String(profile.perWorkerMb),
    ...(fixed === undefined ? {} : { OPSCREW_PYTHON_FIXED_WORKERS: String(fixed) }),
    ...(planLimits === undefined
      ? {}
      : {
          OPSCREW_PYTHON_FALLBACK_CPUS: String(Math.ceil(planLimits.cpus)),
          OPSCREW_PYTHON_FALLBACK_MEMORY_MB: String(Math.floor(planLimits.memoryMb)),
        }),
  };
}

/**
 * The POSIX sh functions the entrypoint includes. `opscrew_python_size` reads the container's CPU
 * and memory limits from cgroup v2 (`cpu.max`, `memory.max`) or v1 (`cpu/cpu.cfs_quota_us` and
 * `cpu.cfs_period_us`, `memory/memory.limit_in_bytes`) under `cgroupRoot`. For each one the cgroup
 * does not set it falls back to the plan's (`OPSCREW_PYTHON_FALLBACK_*`; the Compose file gives
 * the plan's memory, and the plan holds no CPU count), then for the CPUs to the server's own, as
 * `nproc` counts them without the app's `OMP_NUM_THREADS` and `OMP_THREAD_LIMIT`, which GNU `nproc`
 * would print in their place (OpsCrew's Compose file limits the app's memory, never its CPUs, so
 * this is the step a server's container takes), then to {@link PYTHON_SIZER_FALLBACK}. It
 * exports `OPSCREW_PYTHON_WORKERS`, logs the count and its inputs to stderr, and warns there as
 * {@link pythonSizing} does. A sized count stops at {@link PYTHON_MAX_WORKERS}, and the log says
 * so. It runs under `set -eu`, and stops the entrypoint with a plain message when
 * {@link pythonSizerEnv}'s settings are missing or not whole numbers.
 *
 * `cgroupRoot` is a test hook (the tests point it at fake cgroup files); it can't contain a single
 * quote.
 */
export function pythonSizerSh(cgroupRoot = "/sys/fs/cgroup"): string {
  if (cgroupRoot.includes("'")) {
    throw new Error(`The cgroup root can't contain a single quote: ${cgroupRoot}`);
  }
  const warning = overcommitWarning(
    "$_opscrew_who",
    "$OPSCREW_PYTHON_PER_WORKER_MB",
    "$OPSCREW_PYTHON_RESERVE_MB",
    "$_opscrew_need",
    "$_opscrew_mem",
  );
  return `# OpsCrew's Python worker sizer (feature 084): opscrew_python_size exports OPSCREW_PYTHON_WORKERS.
# Whether $1 is a whole number above 0 with fewer than 19 digits: cgroup v1 writes "no limit" as
# about 2^63 bytes.
opscrew_python_limit() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "\${#1}" -lt 19 ] && [ "$1" -gt 0 ]
}

# Stops the entrypoint unless $2, the value of setting $1, is a whole number of at least $3.
opscrew_python_whole() {
  case "$2" in
    '' | *[!0-9]* | 0?*) ;;
    *) [ "\${#2}" -lt 10 ] && [ "$2" -ge "$3" ] && return 0 ;;
  esac
  printf 'opscrew: %s must be a whole number of at least %s, not "%s"; the Python worker sizer reads it from the environment OpsCrew renders.\\n' "$1" "$3" "$2" >&2
  exit 1
}

opscrew_python_size() {
  : "\${OPSCREW_PYTHON_CPU_MULTIPLIER:?is not set: the Python worker sizer needs the environment OpsCrew renders}"
  : "\${OPSCREW_PYTHON_RESERVE_MB:?is not set: the Python worker sizer needs the environment OpsCrew renders}"
  : "\${OPSCREW_PYTHON_PER_WORKER_MB:?is not set: the Python worker sizer needs the environment OpsCrew renders}"
  opscrew_python_whole OPSCREW_PYTHON_CPU_MULTIPLIER "$OPSCREW_PYTHON_CPU_MULTIPLIER" 1
  opscrew_python_whole OPSCREW_PYTHON_RESERVE_MB "$OPSCREW_PYTHON_RESERVE_MB" 0
  opscrew_python_whole OPSCREW_PYTHON_PER_WORKER_MB "$OPSCREW_PYTHON_PER_WORKER_MB" 1
  if [ -n "\${OPSCREW_PYTHON_FIXED_WORKERS:-}" ]; then opscrew_python_whole OPSCREW_PYTHON_FIXED_WORKERS "$OPSCREW_PYTHON_FIXED_WORKERS" 1; fi
  if [ -n "\${OPSCREW_PYTHON_FALLBACK_CPUS:-}" ]; then opscrew_python_whole OPSCREW_PYTHON_FALLBACK_CPUS "$OPSCREW_PYTHON_FALLBACK_CPUS" 1; fi
  if [ -n "\${OPSCREW_PYTHON_FALLBACK_MEMORY_MB:-}" ]; then opscrew_python_whole OPSCREW_PYTHON_FALLBACK_MEMORY_MB "$OPSCREW_PYTHON_FALLBACK_MEMORY_MB" 1; fi
  _opscrew_root='${cgroupRoot}'
  _opscrew_quota=
  _opscrew_period=
  _opscrew_bytes=
  _opscrew_cpu_from=
  _opscrew_mem_from=
  if [ -r "$_opscrew_root/cpu.max" ]; then
    read -r _opscrew_quota _opscrew_period _opscrew_rest < "$_opscrew_root/cpu.max" || :
    _opscrew_cpu_from='cgroup v2'
  elif [ -r "$_opscrew_root/cpu/cpu.cfs_quota_us" ] && [ -r "$_opscrew_root/cpu/cpu.cfs_period_us" ]; then
    read -r _opscrew_quota _opscrew_rest < "$_opscrew_root/cpu/cpu.cfs_quota_us" || :
    read -r _opscrew_period _opscrew_rest < "$_opscrew_root/cpu/cpu.cfs_period_us" || :
    _opscrew_cpu_from='cgroup v1'
  fi
  if opscrew_python_limit "$_opscrew_quota" && opscrew_python_limit "$_opscrew_period"; then
    _opscrew_cpus=$(( ($_opscrew_quota + $_opscrew_period - 1) / $_opscrew_period ))
  elif [ -n "\${OPSCREW_PYTHON_FALLBACK_CPUS:-}" ]; then
    _opscrew_cpus=$OPSCREW_PYTHON_FALLBACK_CPUS
    _opscrew_cpu_from='the plan'
  else
    _opscrew_cpus=$(unset OMP_NUM_THREADS OMP_THREAD_LIMIT; nproc 2>/dev/null || :)
    if opscrew_python_limit "$_opscrew_cpus"; then
      _opscrew_cpu_from='the server'
    else
      _opscrew_cpus=${PYTHON_SIZER_FALLBACK.cpus}
      _opscrew_cpu_from='the default'
    fi
  fi
  if [ -r "$_opscrew_root/memory.max" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory.max" || :
    _opscrew_mem_from='cgroup v2'
  elif [ -r "$_opscrew_root/memory/memory.limit_in_bytes" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory/memory.limit_in_bytes" || :
    _opscrew_mem_from='cgroup v1'
  fi
  if opscrew_python_limit "$_opscrew_bytes"; then
    _opscrew_mem=$(( $_opscrew_bytes / 1048576 ))
  elif [ -n "\${OPSCREW_PYTHON_FALLBACK_MEMORY_MB:-}" ]; then
    _opscrew_mem=$OPSCREW_PYTHON_FALLBACK_MEMORY_MB
    _opscrew_mem_from='the plan'
  else
    _opscrew_mem=${PYTHON_SIZER_FALLBACK.memoryMb}
    _opscrew_mem_from='the default'
  fi
  if [ -n "\${OPSCREW_PYTHON_FIXED_WORKERS:-}" ]; then
    OPSCREW_PYTHON_WORKERS=$OPSCREW_PYTHON_FIXED_WORKERS
    _opscrew_why='set by pythonWorkers'
  else
    _opscrew_by_cpu=$(( $_opscrew_cpus * $OPSCREW_PYTHON_CPU_MULTIPLIER ))
    _opscrew_by_mem=$(( ($_opscrew_mem - $OPSCREW_PYTHON_RESERVE_MB) / $OPSCREW_PYTHON_PER_WORKER_MB ))
    OPSCREW_PYTHON_WORKERS=$_opscrew_by_cpu
    if [ "$_opscrew_by_mem" -lt "$OPSCREW_PYTHON_WORKERS" ]; then OPSCREW_PYTHON_WORKERS=$_opscrew_by_mem; fi
    if [ "$OPSCREW_PYTHON_WORKERS" -lt 1 ]; then OPSCREW_PYTHON_WORKERS=1; fi
    _opscrew_why="sized by min($_opscrew_cpus x $OPSCREW_PYTHON_CPU_MULTIPLIER, ($_opscrew_mem - $OPSCREW_PYTHON_RESERVE_MB) / $OPSCREW_PYTHON_PER_WORKER_MB)"
    if [ "$OPSCREW_PYTHON_WORKERS" -gt ${PYTHON_MAX_WORKERS} ]; then
      OPSCREW_PYTHON_WORKERS=${PYTHON_MAX_WORKERS}
      _opscrew_why="$_opscrew_why, capped at ${PYTHON_MAX_WORKERS}"
    fi
  fi
  export OPSCREW_PYTHON_WORKERS
  printf 'opscrew: Python workers: %s, %s; container: CPU %s (%s), memory %s MiB (%s)\\n' \\
    "$OPSCREW_PYTHON_WORKERS" "$_opscrew_why" "$_opscrew_cpus" "$_opscrew_cpu_from" \\
    "$_opscrew_mem" "$_opscrew_mem_from" >&2
  _opscrew_need=$(( $OPSCREW_PYTHON_RESERVE_MB + $OPSCREW_PYTHON_WORKERS * $OPSCREW_PYTHON_PER_WORKER_MB ))
  _opscrew_who="$OPSCREW_PYTHON_WORKERS Python workers"
  if [ "$OPSCREW_PYTHON_WORKERS" -eq 1 ]; then _opscrew_who='1 Python worker'; fi
  if [ "$_opscrew_need" -gt "$_opscrew_mem" ]; then
    printf 'opscrew: warning: %s\\n' "${warning}" >&2
  fi
}
`;
}

function profileOf(runtime: SizedPythonRuntime, build: PythonSizingFields): PythonWorkerProfile {
  const profile = PYTHON_WORKER_PROFILES[runtime];
  return { ...profile, perWorkerMb: build.pythonWorkerMemoryMb ?? profile.perWorkerMb };
}

function fixedWorkersOf(build: PythonSizingFields): number | undefined {
  return build.pythonWorkers === "auto" ? undefined : build.pythonWorkers;
}

/**
 * The overcommit warning; `who` names the workers ("4 Python workers"). The sizer's sh passes its
 * variables' names as the values.
 */
function overcommitWarning(
  who: string,
  perWorkerMb: number | string,
  reserveMb: number | string,
  needMb: number | string,
  memoryMb: number | string,
): string {
  return `${who} at ${perWorkerMb} MiB each, plus ${reserveMb} MiB for the server, need ${needMb} MiB, more than the ${memoryMb} MiB the container has; lower pythonWorkers or pythonWorkerMemoryMb, or give the app more memory.`;
}
