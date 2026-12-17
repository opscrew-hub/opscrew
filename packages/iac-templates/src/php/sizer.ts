/**
 * Feature 083's worker sizer (T8304b): how many web workers a PHP runtime starts (PHP-FPM's
 * `pm.max_children`, Octane's and RoadRunner's `--workers`), from the container's CPU and memory
 * limits, and PHP's `memory_limit`, set apart from the per-worker budget.
 *
 * The count is `max(1, min(ceil(cpus) * cpuMultiplier, floor((memoryMb - reserveMb) /
 * perWorkerMb)))`. The renderers give the container {@link phpSizerEnv}'s environment and run
 * {@link phpSizerSh}'s `opscrew_php_size` in the entrypoint, which reads the limits from the
 * cgroup when the container starts, logs the count and exports it; {@link phpSizing} works the
 * same count out from the plan's limits for `design`.
 */
import type { PhpRuntime } from "@opscrew/plan-schema";

/** The runtimes the sizer serves: every PHP runtime but standard FrankenPHP. */
export type SizedPhpRuntime = Exclude<PhpRuntime, "frankenphp">;

/** A runtime's worker budget. */
export interface PhpWorkerProfile {
  /** Workers per CPU. */
  cpuMultiplier: number;
  /** Memory, in MiB, kept for the server process, the shared OPcache and the system. */
  reserveMb: number;
  /** Memory, in MiB, one worker takes. */
  perWorkerMb: number;
}

/** The memory, in MiB, of the OPcache each RoadRunner worker has to itself. */
export const ROADRUNNER_OPCACHE_MB = 64;

/**
 * Each runtime's default budget (research.md). RoadRunner starts each worker with `exec`, so its
 * OPcache is per worker rather than shared: its {@link ROADRUNNER_OPCACHE_MB} is in the 128 MiB
 * per worker, not the reserve.
 */
export const PHP_WORKER_PROFILES: Readonly<Record<SizedPhpRuntime, PhpWorkerProfile>> = {
  "php-fpm": { cpuMultiplier: 4, reserveMb: 224, perWorkerMb: 80 },
  "frankenphp-octane": { cpuMultiplier: 2, reserveMb: 256, perWorkerMb: 96 },
  swoole: { cpuMultiplier: 2, reserveMb: 224, perWorkerMb: 80 },
  roadrunner: { cpuMultiplier: 2, reserveMb: 96, perWorkerMb: 128 },
};

/** A container's CPUs and memory, in MiB. */
export interface PhpLimits {
  cpus: number;
  memoryMb: number;
}

/** The limits the sizer assumes when neither the cgroup nor the plan sets one. */
export const PHP_SIZER_FALLBACK: Readonly<PhpLimits> = { cpus: 2, memoryMb: 512 };

/** The most workers the sizer starts: `phpWorkers`' upper bound in the plan schema. */
export const PHP_MAX_WORKERS = 256;

/** PHP's `memory_limit`, in MiB, when `phpMemoryLimitMb` is left out. */
export const PHP_MEMORY_LIMIT_DEFAULT_MB = 256;

/** The `app.build` fields the sizer reads. */
export interface PhpSizingFields {
  phpWorkers?: number;
  /** Swoole's task workers: they count in the worst case, not in the sized web workers. */
  phpTaskWorkers?: number;
  phpWorkerMemoryMb?: number;
  phpMemoryLimitMb?: number;
}

/**
 * The sizer's worker count for `limits` (fractional CPUs round up), from 1 to
 * {@link PHP_MAX_WORKERS}.
 */
export function phpWorkerCount(limits: PhpLimits, profile: PhpWorkerProfile): number {
  const byCpu = Math.ceil(limits.cpus) * profile.cpuMultiplier;
  const byMemory = Math.floor((limits.memoryMb - profile.reserveMb) / profile.perWorkerMb);
  return Math.min(PHP_MAX_WORKERS, Math.max(1, Math.min(byCpu, byMemory)));
}

/** What {@link phpSizing} works out. */
export interface PhpSizing {
  workers: number;
  /** PHP's `memory_limit`, in MiB. */
  memoryLimitMb: number;
  /**
   * Set when every worker and task worker at `memory_limit` at once would need more than the
   * container has.
   */
  warning?: string;
}

/** The workers and `memory_limit` of `runtime` in a container with `limits`, as `design` shows. */
export function phpSizing(
  runtime: SizedPhpRuntime,
  build: PhpSizingFields,
  limits: PhpLimits,
): PhpSizing {
  const workers = build.phpWorkers ?? phpWorkerCount(limits, profileOf(runtime, build));
  const memoryLimitMb = memoryLimitOf(build);
  const taskWorkers = build.phpTaskWorkers ?? 0;
  const worstCase = (workers + taskWorkers) * memoryLimitMb;
  if (worstCase <= limits.memoryMb) return { workers, memoryLimitMb };
  const who =
    taskWorkers > 0
      ? `${workers} PHP workers and ${taskWorkers} task workers`
      : `${workers} PHP workers`;
  return {
    workers,
    memoryLimitMb,
    warning: overcommitWarning(who, memoryLimitMb, worstCase, limits.memoryMb),
  };
}

/**
 * The PHP settings the sizer owns, for a file in PHP's `conf.d`: `memory_limit` from the
 * environment ({@link phpSizerEnv}'s `OPSCREW_PHP_MEMORY_LIMIT`), OPcache for the CLI on the
 * runtimes that serve requests from PHP's CLI (`swoole`, `roadrunner`), and RoadRunner's
 * per-worker OPcache of {@link ROADRUNNER_OPCACHE_MB}.
 *
 * Every process that loads this ini needs `OPSCREW_PHP_MEMORY_LIMIT` in its environment, the
 * entrypoint's and a `docker exec` alike: unset, PHP 8.4 and 8.5 print "Failed to set memory limit
 * to 0 bytes" on every run (which breaks a CLI command's `--json` output), and PHP 8.2 has no
 * `${VAR:-default}`. So the image's final stage sets it with {@link phpMemoryLimitDockerfileEnv},
 * and the container's environment ({@link phpSizerEnv}) overrides it.
 */
export function phpSizingIni(runtime: SizedPhpRuntime): string {
  const lines = [
    "; OpsCrew: PHP's memory limit, set apart from the workers' memory budget.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: PHP's ini reads the environment variable.
    "memory_limit = ${OPSCREW_PHP_MEMORY_LIMIT}",
  ];
  if (runtime === "swoole" || runtime === "roadrunner") {
    lines.push("; The runtime serves requests from PHP's CLI.", "opcache.enable_cli = 1");
  }
  if (runtime === "roadrunner") {
    lines.push(
      "; Each RoadRunner worker has its own OPcache, counted in its memory budget.",
      `opcache.memory_consumption = ${ROADRUNNER_OPCACHE_MB}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The final-stage Dockerfile line that gives every process in the image PHP's `memory_limit`
 * (`ENV OPSCREW_PHP_MEMORY_LIMIT=<n>M`); see {@link phpSizingIni}. The container's environment
 * from {@link phpSizerEnv}, with the same value, overrides it.
 */
export function phpMemoryLimitDockerfileEnv(build: PhpSizingFields): string {
  return `ENV OPSCREW_PHP_MEMORY_LIMIT=${memoryLimitOf(build)}M`;
}

/**
 * The container environment {@link phpSizerSh} reads: the runtime's budget (with
 * `phpWorkerMemoryMb`), `memory_limit`, `phpWorkers` and `phpTaskWorkers` when set, and the plan's
 * limits, when known, for a cgroup that sets none.
 */
export function phpSizerEnv(
  runtime: SizedPhpRuntime,
  build: PhpSizingFields,
  planLimits?: PhpLimits,
): Record<string, string> {
  const profile = profileOf(runtime, build);
  return {
    OPSCREW_PHP_CPU_MULTIPLIER: String(profile.cpuMultiplier),
    OPSCREW_PHP_RESERVE_MB: String(profile.reserveMb),
    OPSCREW_PHP_PER_WORKER_MB: String(profile.perWorkerMb),
    OPSCREW_PHP_MEMORY_LIMIT: `${memoryLimitOf(build)}M`,
    ...(build.phpWorkers === undefined
      ? {}
      : { OPSCREW_PHP_FIXED_WORKERS: String(build.phpWorkers) }),
    ...(build.phpTaskWorkers === undefined
      ? {}
      : { OPSCREW_PHP_TASK_WORKERS: String(build.phpTaskWorkers) }),
    ...(planLimits === undefined
      ? {}
      : {
          OPSCREW_PHP_FALLBACK_CPUS: String(Math.ceil(planLimits.cpus)),
          OPSCREW_PHP_FALLBACK_MEMORY_MB: String(Math.floor(planLimits.memoryMb)),
        }),
  };
}

/**
 * The POSIX sh functions the entrypoint includes. `opscrew_php_size` reads the container's CPU and
 * memory limits from cgroup v2 (`cpu.max`, `memory.max`) or v1 (`cpu/cpu.cfs_quota_us` and
 * `cpu.cfs_period_us`, `memory/memory.limit_in_bytes`) under `cgroupRoot`, falling back to the
 * plan's limits and then {@link PHP_SIZER_FALLBACK} for each one the cgroup does not set. It
 * exports `OPSCREW_PHP_WORKERS` and `OPSCREW_FPM_MAX_CHILDREN` (the same count, for PHP-FPM's
 * `pm.max_children`), logs the count, its inputs and `memory_limit` to stderr, and warns there as
 * {@link phpSizing} does (task workers included). A sized count stops at {@link PHP_MAX_WORKERS},
 * and the log says so. It runs under `set -eu`, and stops the entrypoint with a plain message when
 * {@link phpSizerEnv}'s settings are missing or not whole numbers.
 *
 * `cgroupRoot` is a test hook (the tests point it at fake cgroup files); it can't contain a single
 * quote.
 */
export function phpSizerSh(cgroupRoot = "/sys/fs/cgroup"): string {
  if (cgroupRoot.includes("'")) {
    throw new Error(`The cgroup root can't contain a single quote: ${cgroupRoot}`);
  }
  const warning = overcommitWarning(
    "$_opscrew_who",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable, not JavaScript.
    "${_opscrew_limit_mb}",
    "$_opscrew_worst",
    "$_opscrew_mem",
  );
  return `# OpsCrew's PHP worker sizer (feature 083): opscrew_php_size exports OPSCREW_PHP_WORKERS.
# Whether $1 is a whole number above 0 with fewer than 19 digits: cgroup v1 writes "no limit" as
# about 2^63 bytes.
opscrew_php_limit() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "\${#1}" -lt 19 ] && [ "$1" -gt 0 ]
}

# Stops the entrypoint unless $2, the value of setting $1, is a whole number of at least $3.
opscrew_php_whole() {
  case "$2" in
    '' | *[!0-9]* | 0?*) ;;
    *) [ "\${#2}" -lt 10 ] && [ "$2" -ge "$3" ] && return 0 ;;
  esac
  printf 'opscrew: %s must be a whole number of at least %s, not "%s"; the PHP worker sizer reads it from the environment OpsCrew renders.\\n' "$1" "$3" "$2" >&2
  exit 1
}

opscrew_php_size() {
  : "\${OPSCREW_PHP_CPU_MULTIPLIER:?is not set: the PHP worker sizer needs the environment OpsCrew renders}"
  : "\${OPSCREW_PHP_RESERVE_MB:?is not set: the PHP worker sizer needs the environment OpsCrew renders}"
  : "\${OPSCREW_PHP_PER_WORKER_MB:?is not set: the PHP worker sizer needs the environment OpsCrew renders}"
  : "\${OPSCREW_PHP_MEMORY_LIMIT:?is not set: the PHP worker sizer needs the environment OpsCrew renders}"
  opscrew_php_whole OPSCREW_PHP_CPU_MULTIPLIER "$OPSCREW_PHP_CPU_MULTIPLIER" 1
  opscrew_php_whole OPSCREW_PHP_RESERVE_MB "$OPSCREW_PHP_RESERVE_MB" 0
  opscrew_php_whole OPSCREW_PHP_PER_WORKER_MB "$OPSCREW_PHP_PER_WORKER_MB" 1
  _opscrew_limit_mb=x
  case "$OPSCREW_PHP_MEMORY_LIMIT" in *M) _opscrew_limit_mb=\${OPSCREW_PHP_MEMORY_LIMIT%M} ;; esac
  case "$_opscrew_limit_mb" in
    '' | *[!0-9]* | 0* | ??????????*)
      printf 'opscrew: OPSCREW_PHP_MEMORY_LIMIT must be a whole number of MiB with fewer than 10 digits, followed by M (such as 256M), not "%s"; the PHP worker sizer reads it from the environment OpsCrew renders.\\n' "$OPSCREW_PHP_MEMORY_LIMIT" >&2
      exit 1
      ;;
  esac
  _opscrew_tasks=\${OPSCREW_PHP_TASK_WORKERS:-0}
  opscrew_php_whole OPSCREW_PHP_TASK_WORKERS "$_opscrew_tasks" 0
  if [ -n "\${OPSCREW_PHP_FIXED_WORKERS:-}" ]; then opscrew_php_whole OPSCREW_PHP_FIXED_WORKERS "$OPSCREW_PHP_FIXED_WORKERS" 1; fi
  if [ -n "\${OPSCREW_PHP_FALLBACK_CPUS:-}" ]; then opscrew_php_whole OPSCREW_PHP_FALLBACK_CPUS "$OPSCREW_PHP_FALLBACK_CPUS" 1; fi
  if [ -n "\${OPSCREW_PHP_FALLBACK_MEMORY_MB:-}" ]; then opscrew_php_whole OPSCREW_PHP_FALLBACK_MEMORY_MB "$OPSCREW_PHP_FALLBACK_MEMORY_MB" 1; fi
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
  if opscrew_php_limit "$_opscrew_quota" && opscrew_php_limit "$_opscrew_period"; then
    _opscrew_cpus=$(( ($_opscrew_quota + $_opscrew_period - 1) / $_opscrew_period ))
  elif [ -n "\${OPSCREW_PHP_FALLBACK_CPUS:-}" ]; then
    _opscrew_cpus=$OPSCREW_PHP_FALLBACK_CPUS
    _opscrew_cpu_from='the plan'
  else
    _opscrew_cpus=${PHP_SIZER_FALLBACK.cpus}
    _opscrew_cpu_from='the default'
  fi
  if [ -r "$_opscrew_root/memory.max" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory.max" || :
    _opscrew_mem_from='cgroup v2'
  elif [ -r "$_opscrew_root/memory/memory.limit_in_bytes" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory/memory.limit_in_bytes" || :
    _opscrew_mem_from='cgroup v1'
  fi
  if opscrew_php_limit "$_opscrew_bytes"; then
    _opscrew_mem=$(( $_opscrew_bytes / 1048576 ))
  elif [ -n "\${OPSCREW_PHP_FALLBACK_MEMORY_MB:-}" ]; then
    _opscrew_mem=$OPSCREW_PHP_FALLBACK_MEMORY_MB
    _opscrew_mem_from='the plan'
  else
    _opscrew_mem=${PHP_SIZER_FALLBACK.memoryMb}
    _opscrew_mem_from='the default'
  fi
  if [ -n "\${OPSCREW_PHP_FIXED_WORKERS:-}" ]; then
    OPSCREW_PHP_WORKERS=$OPSCREW_PHP_FIXED_WORKERS
    _opscrew_why='set by phpWorkers'
  else
    _opscrew_by_cpu=$(( $_opscrew_cpus * $OPSCREW_PHP_CPU_MULTIPLIER ))
    _opscrew_by_mem=$(( ($_opscrew_mem - $OPSCREW_PHP_RESERVE_MB) / $OPSCREW_PHP_PER_WORKER_MB ))
    OPSCREW_PHP_WORKERS=$_opscrew_by_cpu
    if [ "$_opscrew_by_mem" -lt "$OPSCREW_PHP_WORKERS" ]; then OPSCREW_PHP_WORKERS=$_opscrew_by_mem; fi
    if [ "$OPSCREW_PHP_WORKERS" -lt 1 ]; then OPSCREW_PHP_WORKERS=1; fi
    _opscrew_why="sized by min($_opscrew_cpus x $OPSCREW_PHP_CPU_MULTIPLIER, ($_opscrew_mem - $OPSCREW_PHP_RESERVE_MB) / $OPSCREW_PHP_PER_WORKER_MB)"
    if [ "$OPSCREW_PHP_WORKERS" -gt ${PHP_MAX_WORKERS} ]; then
      OPSCREW_PHP_WORKERS=${PHP_MAX_WORKERS}
      _opscrew_why="$_opscrew_why, capped at ${PHP_MAX_WORKERS}"
    fi
  fi
  OPSCREW_FPM_MAX_CHILDREN=$OPSCREW_PHP_WORKERS
  export OPSCREW_PHP_WORKERS OPSCREW_FPM_MAX_CHILDREN
  printf 'opscrew: PHP workers: %s, %s; container: CPU %s (%s), memory %s MiB (%s); memory_limit %s\\n' \\
    "$OPSCREW_PHP_WORKERS" "$_opscrew_why" "$_opscrew_cpus" "$_opscrew_cpu_from" \\
    "$_opscrew_mem" "$_opscrew_mem_from" "$OPSCREW_PHP_MEMORY_LIMIT" >&2
  _opscrew_worst=$(( ($OPSCREW_PHP_WORKERS + $_opscrew_tasks) * $_opscrew_limit_mb ))
  _opscrew_who="$OPSCREW_PHP_WORKERS PHP workers"
  if [ "$_opscrew_tasks" -gt 0 ]; then _opscrew_who="$_opscrew_who and $_opscrew_tasks task workers"; fi
  if [ "$_opscrew_worst" -gt "$_opscrew_mem" ]; then
    printf 'opscrew: warning: %s\\n' "${warning}" >&2
  fi
}
`;
}

function profileOf(runtime: SizedPhpRuntime, build: PhpSizingFields): PhpWorkerProfile {
  const profile = PHP_WORKER_PROFILES[runtime];
  return { ...profile, perWorkerMb: build.phpWorkerMemoryMb ?? profile.perWorkerMb };
}

function memoryLimitOf(build: PhpSizingFields): number {
  return build.phpMemoryLimitMb ?? PHP_MEMORY_LIMIT_DEFAULT_MB;
}

/**
 * The overcommit warning; `who` names the workers ("8 PHP workers", with "and 2 task workers").
 * The sizer's sh passes its variables' names as the values.
 */
function overcommitWarning(
  who: string,
  memoryLimitMb: number | string,
  worstCaseMb: number | string,
  memoryMb: number | string,
): string {
  return `${who} with memory_limit ${memoryLimitMb}M can use up to ${worstCaseMb} MiB, more than the ${memoryMb} MiB the container has; lower phpWorkers or phpMemoryLimitMb, or give the app more memory.`;
}
