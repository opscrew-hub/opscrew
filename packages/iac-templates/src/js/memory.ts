/**
 * Feature 086's Node.js memory setting (T8603): how much memory V8's old space may take
 * (`--max-old-space-size`), from the container's memory limit, so V8 collects garbage before the
 * kernel kills the container.
 *
 * The image's entrypoint runs {@link nodeMemorySh}'s `opscrew_node_memory`, which reads the limit
 * from the cgroup when the container starts (else the plan's, from {@link nodeMemoryEnv}) and adds
 * the option to `NODE_OPTIONS`, which every `node` the entrypoint starts reads.
 */

/** The share of the container's memory V8's old space gets; the rest is Node.js's own and buffers. */
export const NODE_HEAP_PERCENT = 75;

/** V8's old space, in MiB, in a container with `memoryMb`. */
export function nodeHeapMb(memoryMb: number): number {
  return Math.max(1, Math.floor((memoryMb * NODE_HEAP_PERCENT) / 100));
}

/**
 * The container environment {@link nodeMemorySh} reads besides the cgroup: the plan's memory
 * (`app.memoryMb`), for a container whose cgroup sets no limit.
 */
export function nodeMemoryEnv(memoryMb: number): Record<string, string> {
  return { OPSCREW_NODE_FALLBACK_MEMORY_MB: String(Math.floor(memoryMb)) };
}

/**
 * The POSIX sh function the entrypoint includes. `opscrew_node_memory` reads the container's memory
 * limit from cgroup v2 (`memory.max`) or v1 (`memory/memory.limit_in_bytes`) under `cgroupRoot`,
 * falls back to the plan's, and exports `NODE_OPTIONS` with `--max-old-space-size` before the app's
 * own options. An app that sets the size in its own `NODE_OPTIONS` keeps it, and without any limit
 * Node.js keeps its default. It runs under `set -eu` and logs what it chose to stderr.
 *
 * `cgroupRoot` is a test hook (the tests point it at fake cgroup files); it can't contain a single
 * quote.
 */
export function nodeMemorySh(cgroupRoot = "/sys/fs/cgroup"): string {
  if (cgroupRoot.includes("'")) {
    throw new Error(`The cgroup root can't contain a single quote: ${cgroupRoot}`);
  }
  return `# OpsCrew's Node.js memory setting (feature 086): opscrew_node_memory adds
# --max-old-space-size to NODE_OPTIONS.
# Whether $1 is a whole number above 0 with fewer than 19 digits: cgroup v1 writes "no limit" as
# about 2^63 bytes.
opscrew_node_limit() {
  case "$1" in '' | *[!0-9]*) return 1 ;; esac
  [ "\${#1}" -lt 19 ] && [ "$1" -gt 0 ]
}

opscrew_node_memory() {
  case "\${NODE_OPTIONS-}" in
    *--max-old-space-size* | *--max_old_space_size*)
      printf 'opscrew: NODE_OPTIONS already sets the size of the Node.js heap, so OpsCrew leaves it as it is\\n' >&2
      return 0
      ;;
  esac
  _opscrew_root='${cgroupRoot}'
  _opscrew_bytes=
  _opscrew_from=
  if [ -r "$_opscrew_root/memory.max" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory.max" || :
    _opscrew_from='cgroup v2'
  elif [ -r "$_opscrew_root/memory/memory.limit_in_bytes" ]; then
    read -r _opscrew_bytes _opscrew_rest < "$_opscrew_root/memory/memory.limit_in_bytes" || :
    _opscrew_from='cgroup v1'
  fi
  if opscrew_node_limit "$_opscrew_bytes"; then
    _opscrew_mem=$(( $_opscrew_bytes / 1048576 ))
  elif opscrew_node_limit "\${OPSCREW_NODE_FALLBACK_MEMORY_MB-}"; then
    _opscrew_mem=$OPSCREW_NODE_FALLBACK_MEMORY_MB
    _opscrew_from='the plan'
  else
    printf 'opscrew: the container has no memory limit, so Node.js sizes its heap itself\\n' >&2
    return 0
  fi
  _opscrew_heap=$(( $_opscrew_mem * ${NODE_HEAP_PERCENT} / 100 ))
  if [ "$_opscrew_heap" -lt 1 ]; then _opscrew_heap=1; fi
  NODE_OPTIONS="--max-old-space-size=$_opscrew_heap\${NODE_OPTIONS:+ $NODE_OPTIONS}"
  export NODE_OPTIONS
  printf 'opscrew: Node.js heap: %s MiB, ${NODE_HEAP_PERCENT}%% of the %s MiB the container has (%s)\\n' \\
    "$_opscrew_heap" "$_opscrew_mem" "$_opscrew_from" >&2
}
`;
}
