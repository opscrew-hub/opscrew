// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Rails' migration status as detection writes it: each database.yml entry and its version. */
export const RAILS_STATUS = `bin/rails runner "ActiveRecord::Base.configurations.configs_for(env_name: Rails.env).each { |c| ActiveRecord::Base.establish_connection(c); puts 'database: ' + c.name, 'Current version: ' + ActiveRecord::Base.connection_pool.with_connection { |x| x.schema_version }.to_s }"`;

/** Whether `sh` runs here (Git Bash on Windows); the shell tests skip without it. */
export function shWorks(): boolean {
  try {
    return spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";
  } catch {
    return false;
  }
}

/** Writes `content` to `file`, creating its folders. */
export function write(file: string, content: string | Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Writes each fake program as an executable `<dir>/bin/<name>`. */
export function fakeBin(dir: string, fakes: Record<string, string>): void {
  for (const [name, script] of Object.entries(fakes)) {
    const file = `${dir}/bin/${name}`;
    write(file, `${script}\n`);
    chmodSync(file, 0o755);
  }
}

/**
 * Runs `script` as the workflow does: piped to `sh -s` with `args` as `$1`…, `$WORK/bin`'s fakes
 * first on PATH. `env` adds to this process's and must set WORK. `shell` is `bash` for a script
 * that runs in an image whose `sh` has `pipefail` (busybox's), which Debian's `dash` lacks.
 */
export function runSh(
  script: readonly string[],
  args: readonly string[],
  env: Record<string, string>,
  shell: "sh" | "bash" = "sh",
) {
  const result = spawnSync(
    shell,
    [
      "-c",
      `PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; exec ${shell} -s -- "$@"`,
      shell,
      ...args,
    ],
    { input: `${script.join("\n")}\n`, env: { ...process.env, ...env }, encoding: "utf8" },
  );
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    /** What the script printed on stdout alone, trimmed. */
    stdout: result.stdout.trim(),
  };
}

/**
 * {@link runSh} over a connection that is lost before the script writes anything: its output is a
 * pipe whose reader has gone. Returns its exit code.
 */
export function runShLost(
  script: readonly string[],
  args: readonly string[],
  env: Record<string, string>,
): number | null {
  const lines = [
    'PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH',
    'rm -f "$WORK/lost.pipe"; mkfifo "$WORK/lost.pipe" || exit 99',
    '(exec < "$WORK/lost.pipe") 2> /dev/null &',
    'exec > "$WORK/lost.pipe" 2>&1',
    "wait",
    'exec sh -s -- "$@"',
  ];
  return spawnSync("sh", ["-c", lines.join("\n"), "sh", ...args], {
    input: `${script.join("\n")}\n`,
    env: { ...process.env, ...env },
    timeout: 60_000,
  }).status;
}

/**
 * The fake `docker`'s prologue: strips `compose`'s `-p <project>` and `-f <file>` (the project
 * defaults to the folder's name), sets `$last` to the last argument and `$state` to the project's
 * containers file ($WORK/containers-<project>), which it creates.
 */
export const COMPOSE_PROLOGUE: readonly string[] = [
  'project="$(basename "$PWD")"',
  'if [ "$1" = compose ]; then',
  "  shift",
  '  while [ "$1" = -p ] || [ "$1" = -f ]; do',
  '    if [ "$1" = -p ]; then project="$2"; fi',
  "    shift 2",
  "  done",
  '  set -- compose "$@"',
  "fi",
  'for last in "$@"; do :; done',
  'state="$WORK/containers-$project"',
  'touch "$state"',
  // The image a service runs on, and the one its Compose file names: another one for those in MOVED.
  // Both by digest, except for those in TAGGED (a tag alone) and RETAGGED (one that moved since).
  '_named="db@pinned"; case " ${TAGGED:-} ${RETAGGED:-} " in *" ${last#p-} "*) _named="tag-${last#p-}" ;; esac',
  'case "$1 $2 $3" in',
  '  "inspect -f {{.Config.Image}}") echo "$_named"; exit 0 ;;',
  '  "inspect -f {{.Image}}") echo "sha256:old"; exit 0 ;;',
  '  "image inspect -f") case " ${RETAGGED:-} " in *" ${last#tag-} "*) echo "sha256:new" ;; *) echo "sha256:old" ;; esac; exit 0 ;;',
  // Compose names the images of what the service depends on too.
  '  "compose config --images") echo dependency; case " ${MOVED:-} " in *" $last "*) echo "db@newer" ;; *) echo "$_named" ;; esac; exit 0 ;;',
  // Healthy, unless HALTED (stopped) or BROKEN (stopped, and its image can't start) names it, or
  // UNWELL (it restarts again and again), until a start that works ($WORK/started-<service>).
  '  "inspect -f {{.State.Status}} "*)',
  '    _of="${last#p-}"; _is="running healthy"',
  '    if [ ! -f "$WORK/started-$_of" ]; then',
  '      case " ${HALTED:-} ${BROKEN:-} " in *" $_of "*) _is="exited " ;; esac',
  '      case " ${UNWELL:-} " in *" $_of "*) _is="restarting " ;; esac',
  "    fi",
  '    echo "$_is"; exit 0 ;;',
  "esac",
];

/**
 * A `mkdir` of a disk with no room at all: it makes no folder in `.snapshots`, nor that one. The
 * fake `df` says from then on that the disk is full.
 */
export const FULL_MKDIR = [
  "#!/bin/sh",
  'case "$*" in *.snapshots*) touch "$WORK/disk-full"; echo "mkdir: No space left on device" >&2; exit 1 ;; esac',
  'exec /bin/mkdir "$@"',
].join("\n");

/**
 * The fake `ssh` of a deploy step: a bash function that runs the command, or the script on its
 * stdin, here, with `/srv/` and `/mnt/` in $WORK, in a file it writes too; each call is logged in
 * $WORK/calls.log.
 */
export const FAKE_SSH = [
  "ssh() {",
  '  while [[ "$1" != deploy@* ]]; do shift; done',
  "  shift",
  '  echo "ssh $*" >> "$WORK/calls.log"',
  '  if [[ "$1" == sh && "$2" == -s ]]; then',
  "    shift 2",
  '    [[ "${1:-}" == -- ]] && shift',
  '    local script; script="$(cat)"',
  '    script="${script//\\/srv\\//$WORK/srv/}"',
  '    printf "%s\\n" "${script//\\/mnt\\//$WORK/mnt/}" | sh -s -- "$@"',
  "  else",
  '    local command="$*"; command="${command//\\/srv\\//$WORK/srv/}"',
  '    command="${command//\\/mnt\\//$WORK/mnt/}"',
  '    if [[ "$command" == *"cat > "* ]]; then',
  '      sed "s#/srv/#$WORK/srv/#g; s#/mnt/#$WORK/mnt/#g" | sh -c "$command"',
  "    else",
  '      sh -c "$command"',
  "    fi",
  "  fi",
  "}",
].join("\n");

/**
 * The fake `flock`: logs its call among docker's ($WORK/docker.log); with FLOCK_BUSY, a bounded
 * wait (`-w`) runs out, as when another script holds the lock all that time.
 */
export const FAKE_FLOCK = [
  "#!/bin/sh",
  'echo "flock $*" >> "$WORK/docker.log"',
  'if [ "$1" = -w ] && [ -n "${FLOCK_BUSY:-}" ]; then exit 1; fi',
].join("\n");

/**
 * The fake `df -Pk`: DISK_TOTAL_KB (default about 1 TB) with DISK_FREE_KB free (default half),
 * or almost nothing once $WORK/disk-full exists, and while FULL_WHILE does (a path, as of a copy
 * that an earlier run left).
 */
export const FAKE_DF = [
  "#!/bin/sh",
  'total="${DISK_TOTAL_KB:-1000000000}"',
  'free="${DISK_FREE_KB:-500000000}"',
  'if [ -f "$WORK/disk-full" ] || { [ -n "${FULL_WHILE:-}" ] && [ -e "$FULL_WHILE" ]; }; then free=1000; fi',
  'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"',
  'echo "/dev/sda1 $total 0 $free 50% /"',
].join("\n");

/**
 * Why the tests on Docker skip here, or `undefined` when they run: they need
 * OPSCREW_DOCKER_TESTS=1, an engine for Linux containers and `docker compose`.
 */
export function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  if (info.status !== 0 || info.stdout.trim() !== "linux") {
    return "no Docker engine for Linux containers is running";
  }
  const compose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  return compose.status === 0 ? undefined : "docker compose is not available";
}
