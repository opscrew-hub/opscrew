/**
 * Feature 085's worker sizer (T8503): how many worker processes a Ruby server forks
 * (`WEB_CONCURRENCY`, which Puma reads, and Falcon's count), from the container's CPU and memory
 * limits.
 *
 * The count is `max(1, min(ceil(cpus) * cpuMultiplier, floor((memoryMb - reserveMb) /
 * perWorkerMb)))` with {@link RUBY_WORKER_PROFILE}, at most {@link RUBY_MAX_WORKERS}. The image's
 * entrypoint runs {@link rubySizerSh}'s `opscrew_ruby_size`, which reads the limits from the
 * cgroup when the container starts (else the plan's, from {@link rubySizerEnv}, else for the CPUs
 * the server's own count, else {@link RUBY_SIZER_FALLBACK}), logs the count and exports it as
 * `WEB_CONCURRENCY`; {@link rubySizing} works the same count out from the plan's limits for
 * `design`. The shell mirrors feature 084's Python sizer (`pythonSizerSh`).
 */

/** The Ruby servers' worker budget. */
export interface RubyWorkerProfile {
  /** Workers per CPU. */
  cpuMultiplier: number;
  /** Memory, in MiB, kept for the server's main process and the system. */
  reserveMb: number;
  /** Memory, in MiB, one worker takes. */
  perWorkerMb: number;
}

/**
 * The budget of every Ruby runtime (research.md, "Runtimes"): a worker per CPU, as Ruby's global
 * VM lock lets one thread of a process run Ruby at a time, and 160 MiB a booted Rails worker takes
 * with jemalloc.
 */
export const RUBY_WORKER_PROFILE: Readonly<RubyWorkerProfile> = {
  cpuMultiplier: 1,
  reserveMb: 128,
  perWorkerMb: 160,
};

/** A container's CPUs and memory, in MiB. */
export interface RubyLimits {
  cpus: number;
  memoryMb: number;
}

/**
 * The limits the sizer assumes when neither the cgroup nor the plan sets one, and for the CPUs
 * when the server's own count can't be read either.
 */
export const RUBY_SIZER_FALLBACK: Readonly<RubyLimits> = { cpus: 2, memoryMb: 512 };

/** The most workers the sizer starts: `rubyWorkers`' upper bound in the plan schema. */
export const RUBY_MAX_WORKERS = 32;

/** The `app.build` fields the sizer reads. */
export interface RubySizingFields {
  /** A fixed count; `auto` or left out, sized. */
  rubyWorkers?: number | "auto";
}

/**
 * The sizer's worker count for `limits` (fractional CPUs round up), from 1 to
 * {@link RUBY_MAX_WORKERS}.
 */
export function rubyWorkerCount(limits: RubyLimits): number {
  const { cpuMultiplier, reserveMb, perWorkerMb } = RUBY_WORKER_PROFILE;
  const byCpu = Math.ceil(limits.cpus) * cpuMultiplier;
  const byMemory = Math.floor((limits.memoryMb - reserveMb) / perWorkerMb);
  return Math.min(RUBY_MAX_WORKERS, Math.max(1, Math.min(byCpu, byMemory)));
}

/** What {@link rubySizing} works out. */
export interface RubySizing {
  workers: number;
  /** Set when the reserve and every worker's budget need more memory than the container has. */
  warning?: string;
}

/** The workers of a Ruby runtime in a container with `limits`, as `design` shows them. */
export function rubySizing(build: RubySizingFields, limits: RubyLimits): RubySizing {
  const { reserveMb, perWorkerMb } = RUBY_WORKER_PROFILE;
  const workers = fixedWorkersOf(build) ?? rubyWorkerCount(limits);
  const needMb = reserveMb + workers * perWorkerMb;
  if (needMb <= limits.memoryMb) return { workers };
  const who = `${workers} Ruby worker${workers === 1 ? "" : "s"}`;
  return {
    workers,
    warning: overcommitWarning(who, perWorkerMb, reserveMb, needMb, limits.memoryMb),
  };
}

/**
 * The container environment {@link rubySizerSh} reads besides the cgroup: `rubyWorkers` when it is
 * a number, and the plan's limits, when known, for a cgroup that sets none.
 */
export function rubySizerEnv(
  build: RubySizingFields,
  planLimits?: RubyLimits,
): Record<string, string> {
  const fixed = fixedWorkersOf(build);
  return {
    ...(fixed === undefined ? {} : { OPSCREW_RUBY_FIXED_WORKERS: String(fixed) }),
    ...(planLimits === undefined
      ? {}
      : {
          OPSCREW_RUBY_FALLBACK_CPUS: String(Math.ceil(planLimits.cpus)),
          OPSCREW_RUBY_FALLBACK_MEMORY_MB: String(Math.floor(planLimits.memoryMb)),
        }),
  };
}

/**
 * The POSIX sh functions the entrypoint includes. `opscrew_ruby_size` reads the container's CPU
 * and memory limits from cgroup v2 (`cpu.max`, `memory.max`) or v1 (`cpu/cpu.cfs_quota_us` and
 * `cpu.cfs_period_us`, `memory/memory.limit_in_bytes`) under `cgroupRoot`. For each one the cgroup
 * does not set it falls back to the plan's (`OPSCREW_RUBY_FALLBACK_*`), then for the CPUs to the
 * server's own, as `nproc` counts them without the app's `OMP_NUM_THREADS` and `OMP_THREAD_LIMIT`
 * (OpsCrew's Compose file limits the app's memory, never its CPUs, so this is the step a server's
 * container takes), then to {@link RUBY_SIZER_FALLBACK}. It exports `WEB_CONCURRENCY`, replacing
 * any value the environment had (`rubyWorkers` fixes the count), logs the count and its inputs to
 * stderr, and warns there as {@link rubySizing} does. A sized count stops at
 * {@link RUBY_MAX_WORKERS}, and the log says so. It runs under `set -eu`, and stops the
 * entrypoint with a plain message when {@link rubySizerEnv}'s settings are not whole numbers.
 *
 * `cgroupRoot` is a test hook (the tests point it at fake cgroup files); it can't contain a single
 * quote.
 */
export function rubySizerSh(cgroupRoot = "/sys/fs/cgroup"): string {
  if (cgroupRoot.includes("'")) {
    throw new Error(`The cgroup root can't contain a single quote: ${cgroupRoot}`);
  }
  const { cpuMultiplier, reserveMb, perWorkerMb } = RUBY_WORKER_PROFILE;
  const warning = overcommitWarning(
    "$_opscrew_who",
    perWorkerMb,
    reserveMb,
    "$_opscrew_need",
    "$_opscrew_mem",
  );
  return `# OpsCrew's Ruby worker sizer (feature 085): opscrew_ruby_size exports WEB_CONCURRENCY.
# Whether $1 is a whole number above 0 with fewer than 19 digits: cgroup v1 writes "no limit" as
# about 2^63 bytes.
opscrew_ruby_limit() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "\${#1}" -lt 19 ] && [ "$1" -gt 0 ]
}

# Stops the entrypoint unless $2, the value of setting $1, is a whole number of at least 1.
opscrew_ruby_whole() {
  case "$2" in
    '' | *[!0-9]* | 0*) ;;
    *) [ "\${#2}" -lt 10 ] && return 0 ;;
  esac
  printf 'opscrew: %s must be a whole number of at least 1, not "%s"; the Ruby worker sizer reads it from the environment OpsCrew renders.\\n' "$1" "$2" >&2
  exit 1
}

opscrew_ruby_size() {
  if [ -n "\${OPSCREW_RUBY_FIXED_WORKERS:-}" ]; then opscrew_ruby_whole OPSCREW_RUBY_FIXED_WORKERS "$OPSCREW_RUBY_FIXED_WORKERS"; fi
  if [ -n "\${OPSCREW_RUBY_FALLBACK_CPUS:-}" ]; then opscrew_ruby_whole OPSCREW_RUBY_FALLBACK_CPUS "$OPSCREW_RUBY_FALLBACK_CPUS"; fi
  if [ -n "\${OPSCREW_RUBY_FALLBACK_MEMORY_MB:-}" ]; then opscrew_ruby_whole OPSCREW_RUBY_FALLBACK_MEMORY_MB "$OPSCREW_RUBY_FALLBACK_MEMORY_MB"; fi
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
  if opscrew_ruby_limit "$_opscrew_quota" && opscrew_ruby_limit "$_opscrew_period"; then
    _opscrew_cpus=$(( ($_opscrew_quota + $_opscrew_period - 1) / $_opscrew_period ))
  elif [ -n "\${OPSCREW_RUBY_FALLBACK_CPUS:-}" ]; then
    _opscrew_cpus=$OPSCREW_RUBY_FALLBACK_CPUS
    _opscrew_cpu_from='the plan'
  else
    _opscrew_cpus=$(unset OMP_NUM_THREADS OMP_THREAD_LIMIT; nproc 2>/dev/null || :)
    if opscrew_ruby_limit "$_opscrew_cpus"; then
      _opscrew_cpu_from='the server'
    else
      _opscrew_cpus=${RUBY_SIZER_FALLBACK.cpus}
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
  if opscrew_ruby_limit "$_opscrew_bytes"; then
    _opscrew_mem=$(( $_opscrew_bytes / 1048576 ))
  elif [ -n "\${OPSCREW_RUBY_FALLBACK_MEMORY_MB:-}" ]; then
    _opscrew_mem=$OPSCREW_RUBY_FALLBACK_MEMORY_MB
    _opscrew_mem_from='the plan'
  else
    _opscrew_mem=${RUBY_SIZER_FALLBACK.memoryMb}
    _opscrew_mem_from='the default'
  fi
  if [ -n "\${OPSCREW_RUBY_FIXED_WORKERS:-}" ]; then
    WEB_CONCURRENCY=$OPSCREW_RUBY_FIXED_WORKERS
    _opscrew_why='set by rubyWorkers'
  else
    _opscrew_by_cpu=$(( $_opscrew_cpus * ${cpuMultiplier} ))
    _opscrew_by_mem=$(( ($_opscrew_mem - ${reserveMb}) / ${perWorkerMb} ))
    WEB_CONCURRENCY=$_opscrew_by_cpu
    if [ "$_opscrew_by_mem" -lt "$WEB_CONCURRENCY" ]; then WEB_CONCURRENCY=$_opscrew_by_mem; fi
    if [ "$WEB_CONCURRENCY" -lt 1 ]; then WEB_CONCURRENCY=1; fi
    _opscrew_why="sized by min($_opscrew_cpus x ${cpuMultiplier}, ($_opscrew_mem - ${reserveMb}) / ${perWorkerMb})"
    if [ "$WEB_CONCURRENCY" -gt ${RUBY_MAX_WORKERS} ]; then
      WEB_CONCURRENCY=${RUBY_MAX_WORKERS}
      _opscrew_why="$_opscrew_why, capped at ${RUBY_MAX_WORKERS}"
    fi
  fi
  export WEB_CONCURRENCY
  printf 'opscrew: Ruby workers (WEB_CONCURRENCY): %s, %s; container: CPU %s (%s), memory %s MiB (%s)\\n' \\
    "$WEB_CONCURRENCY" "$_opscrew_why" "$_opscrew_cpus" "$_opscrew_cpu_from" \\
    "$_opscrew_mem" "$_opscrew_mem_from" >&2
  _opscrew_need=$(( ${reserveMb} + $WEB_CONCURRENCY * ${perWorkerMb} ))
  _opscrew_who="$WEB_CONCURRENCY Ruby workers"
  if [ "$WEB_CONCURRENCY" -eq 1 ]; then _opscrew_who='1 Ruby worker'; fi
  if [ "$_opscrew_need" -gt "$_opscrew_mem" ]; then
    printf 'opscrew: warning: %s\\n' "${warning}" >&2
  fi
}
`;
}

function fixedWorkersOf(build: RubySizingFields): number | undefined {
  return build.rubyWorkers === "auto" ? undefined : build.rubyWorkers;
}

/**
 * The overcommit warning; `who` names the workers ("4 Ruby workers"). The sizer's sh passes its
 * variables' names as the values it knows only when the container starts.
 */
function overcommitWarning(
  who: string,
  perWorkerMb: number | string,
  reserveMb: number | string,
  needMb: number | string,
  memoryMb: number | string,
): string {
  return `${who} at ${perWorkerMb} MiB each, plus ${reserveMb} MiB for the server, need ${needMb} MiB, more than the ${memoryMb} MiB the container has; lower rubyWorkers, or give the app more memory.`;
}
