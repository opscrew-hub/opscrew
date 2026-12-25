// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell parameter expansion in scripts.
/**
 * The scripts of a benchmark on the server (feature 106, FR-10604 to FR-10608), all of them POSIX
 * sh made from the approved plan alone:
 *
 * - `run`: the runner, in the transient systemd unit. It takes the apps' start locks, brings the
 *   tools, makes one test at a time and writes each result to its log. Every second it looks at the
 *   memory, the kernel's kills, the disk and the apps' health, and stops the run when one of them is
 *   in trouble. Only a kill in the run's own container ends no more than its test.
 * - `clean`: the unit's `ExecStopPost=`, so it runs however the runner ended: finished, failed,
 *   stopped, out of time or killed. It removes what carries the run's own label or is in the run's
 *   own lists, and nothing else. It ends the log, which waits in /run to be fetched, and sets a
 *   timer that removes it after a day.
 *
 * What the run brings is written to its list before it is brought, so an interrupted step is
 * removed too. An image that was on the server already is never in the list.
 */

import {
  INTERNET_SCRIPT,
  loadsOf,
  prepareToolsScript,
  TEST_TOOLS,
  TOOL_ENVIRONMENT,
} from "./benchmark-loads";
import {
  BENCHMARK_DIR,
  BENCHMARK_IDS_FILE,
  BENCHMARK_IDS_KEPT,
  BENCHMARK_LABEL,
  BENCHMARK_REPORTS_DIR,
} from "./benchmark-look";
import {
  BENCHMARK_PACKAGES,
  type BenchmarkPlan,
  type BenchmarkServiceTest,
  type BenchmarkTest,
} from "./benchmark-plan";
import { APPS_DIR } from "./constants";
import { shellQuote as q } from "./shell";

/** How long a finished run's log waits on the server to be fetched, at most: a day. */
export const REPORT_WAIT_SECONDS = 86_400;

/** The timer that removes the log of `run` ("$RUN" in the scripts) after that time. */
export const REPORT_UNIT_PREFIX = "opscrew-benchmark-report-";

/** The name of a run's folder beside the apps' data, on a server that keeps it on its own disk. */
export const DATA_FOLDER_PREFIX = ".opscrew-benchmark-";

/**
 * The shell functions that remove a run: `clean_brought` its containers, images and files,
 * `clean_folder` its folder. Each works from the run's id and its lists only, so it also removes
 * what another version of OpsCrew left. `clean_folder` fails, and keeps the lists, while something
 * is still there. It sets `ROOT_LEFT` to the image the run brought for a login that becomes root in
 * one, while that is still there.
 */
export const CLEAN_FUNCTIONS = `BASE=${BENCHMARK_DIR}
ROOT_LEFT=''
own() { [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/run" ] && [ ! -L "$1/run" ] && [ "$(cat "$1/run")" = "$2" ]; }
clean_containers() { # <run id>
  [ -f "$BASE/$1/docker" ] || return 0
  tries=0; none=0
  while [ "$tries" -lt 60 ]; do
    tries=$((tries + 1))
    # A container that Docker was still making when its command died shows up a moment later, so
    # the list has to be empty twice.
    if ids=$(timeout 30 docker ps -aq --no-trunc --filter "label=${BENCHMARK_LABEL}=$1" 2>/dev/null); then
      if [ -z "$ids" ]; then
        none=$((none + 1))
        if [ "$none" -ge 2 ]; then return 0; fi
      else
        none=0
        docker rm -fv $ids > /dev/null 2>&1 || true
      fi
    fi
    sleep 1
  done
  return 1
}
clean_images() { # <run id>
  [ -f "$BASE/$1/pulled" ] || return 0
  failed=0
  while read -r image; do
    [ -n "$image" ] || continue
    if docker image inspect "$image" > /dev/null 2>&1; then
      # Without force: an image something else uses by now stays.
      docker image rm "$image" > /dev/null 2>&1 || {
        if [ -z "$(docker ps -aq --filter "ancestor=$image" 2>/dev/null)" ]; then failed=1; fi
      }
    fi
  done < "$BASE/$1/pulled"
  return "$failed"
}
clean_brought() { # <run id>
  left=0
  clean_containers "$1" || left=1
  clean_images "$1" || left=1
  if [ -f "$BASE/$1/folders" ]; then while read -r folder; do
    case "$folder" in */${DATA_FOLDER_PREFIX}"$1") ;; *) continue ;; esac
    if own "$folder" "$1"; then rm -rf --one-file-system -- "$folder" || left=1
    elif [ -d "$folder" ] && [ ! -L "$folder" ]; then rmdir -- "$folder" 2>/dev/null || true; fi
  done < "$BASE/$1/folders"; fi
  rm -rf --one-file-system -- "$BASE/$1/tools" "$BASE/$1/work" "$BASE/$1/files" "$BASE/$1/secret" || left=1
  return "$left"
}
clean_folder() { # <run id>
  if ! own "$BASE/$1" "$1"; then
    # The folder of a run that was cut off before it wrote its first file is empty.
    rmdir -- "$BASE/$1" 2>/dev/null
    [ ! -e "$BASE/$1" ] || return 1
  else
    clean_brought "$1" || return 1
    if [ -s "$BASE/$1/root-image" ]; then
      # Whoever is root in it just now keeps it from going.
      image=$(cat "$BASE/$1/root-image")
      if docker image inspect "$image" > /dev/null 2>&1; then ROOT_LEFT=$image; fi
    fi
    made=''; if [ -f "$BASE/$1/made-base" ]; then made=1; fi
    rm -rf --one-file-system -- "$BASE/$1" || return 1
    [ -z "$made" ] || rmdir -- "$BASE" 2>/dev/null || true
  fi
  return 0
}`;

/**
 * The shell functions over the ids that ran. Only the run at work adds its own, and a start and a
 * removal look at them under their lock while none is at work.
 */
export const ID_FUNCTIONS = `RAN=${BENCHMARK_IDS_FILE}
used() { grep -qsx -- "$1" "$RAN"; } # <run id>
# Without the id, then with the last line. It fails, and the list stays as it was, unless the whole
# new one could be written, as when there is no room.
keep_ids() { # <run id> [<last line>]
  kept_ids=''
  if [ -e "$RAN" ]; then kept_ids=$(grep -vx -- "$1" "$RAN") || [ "$?" = 1 ] || return 1; fi
  kept_ids=$(printf '%s\\n' "$kept_ids" "\${2:-}" | grep . | tail -n ${BENCHMARK_IDS_KEPT}) || true
  if [ -z "$kept_ids" ]; then
    # With a line to add, only a tool that failed leaves nothing.
    [ -z "\${2:-}" ] || return 1
    rm -f -- "$RAN"; return
  fi
  if ( umask 077; printf '%s\\n' "$kept_ids" > "$RAN.new" ) 2>/dev/null &&
    [ "$(cat "$RAN.new" 2>/dev/null)" = "$kept_ids" ] && mv -f -- "$RAN.new" "$RAN"; then return 0; fi
  rm -f -- "$RAN.new" 2>/dev/null || true
  return 1
}`;

/** `docker run`'s flags that every container of a run gets. */
function limits(memoryMb: string, cpus: string, oom: number, pids: number): string {
  // Half of the usual share of a busy CPU: the apps' containers come first.
  return `--memory ${memoryMb}m --memory-swap ${memoryMb}m --cpus ${cpus} --cpu-shares 512 --pids-limit ${pids} --oom-score-adj ${oom} --security-opt no-new-privileges --restart no`;
}

const LOG_FUNCTION = `log() { printf '%s %s\\n' "$(date +%s)" "$*" >> "$REPORT/log"; }`;

/**
 * What the unit does at its end: it removes the run and ends its log. A runner that was killed
 * wrote no last line, so this says it for it. The log of a run that never began goes at once.
 */
const CLEAN_MODE = `if [ "\${1:-}" = clean ]; then
  # Not \`left\`, which the removal's own functions use.
  removal=cleaned
  clean_folder "$RUN" || removal=left
  if [ ! -s "$REPORT/log" ] || grep -Eq '^[0-9]+ busy ' "$REPORT/log"; then
    rm -rf -- "$REPORT"; rmdir -- "$REPORTS" 2>/dev/null
    exit 0
  fi
  if [ "\${SERVICE_RESULT:-}" = timeout ]; then log "stopped time"
  elif ! grep -Eq '^[0-9]+ (measured|stopped)( |$)' "$REPORT/log"; then log "stopped interrupted"; fi
  if [ -n "$ROOT_LEFT" ]; then log root-image; fi
  log "$removal"
  systemd-run --quiet --collect --unit="${REPORT_UNIT_PREFIX}$RUN" --description="Removes the report of OpsCrew's benchmark" \\
    --on-active=${REPORT_WAIT_SECONDS} /bin/sh -c 'rm -rf -- "$1"; rmdir -- "$2" 2>/dev/null; exit 0' sh "$REPORT" "$REPORTS" ||
    { rm -rf -- "$REPORT"; rmdir -- "$REPORTS" 2>/dev/null; exit 0; }
  log done
  exit 0
fi`;

const FUNCTIONS = `
encoded() { head -c 65536 "$1" | base64 | tr -d '\\n'; }
steal() { read -r line < /proc/stat; log "steal $line"; }
counters() {
  log "udp $(awk '/^Udp:/ { if (n++) { print $c } else for (i = 1; i <= NF; i++) if ($i == "InErrors") c = i }' /proc/net/snmp)"
}
end_run() { # <why> [<what>]
  if [ -z "$ENDING" ]; then ENDING=1; log "stopped $*"; fi
}
kill_containers() {
  [ "$MODE" = docker ] || return 0
  ids=$(docker ps -q --filter "label=$LABEL=$RUN" 2>/dev/null)
  [ -z "$ids" ] || docker kill $ids > /dev/null 2>&1 || true
}
apps_answer() {
  if [ "$MODE" = docker ]; then
    now=$(timeout 10 docker ps --no-trunc --format '{{.ID}} {{.Status}}' 2>/dev/null) || return 0
    bad=''
    while read -r id kind project; do
      state=''
      case "$now" in *"$id "*) state=\${now#*"$id "}; state=\${state%%"$NL"*} ;; esac
      case "$kind:$state" in healthy:*"(healthy)"* | up:Up*) ;; *) bad=$project; break ;; esac
    done < "$DIR/watched"
    if [ -n "$bad" ]; then
      SICK=$((SICK + 1))
      if [ "$SICK" -ge 2 ]; then
        # A container that is no app's has no name here.
        if [ "$bad" = - ]; then end_run app; else end_run app "$bad"; fi
        return 1
      fi
    else SICK=0; fi
  fi
  for unit in $RUNNING_UNITS; do
    if ! systemctl is-active --quiet "$unit"; then app=\${unit#opscrew-gamesrv-}; end_run app "\${app%.service}"; return 1; fi
  done
}
oom_kills() { # sets \`kills\`: how many programs the kernel ended for lack of memory since it started
  kills=0
  while read -r key value; do
    if [ "$key" = oom_kill ]; then kills=$value; break; fi
  done < /proc/vmstat
}
# The number of the last record in the kernel's log, then how many programs the records after $SEEN
# say it ended, or \`other\` when one of them wasn't over the limit of a container of the run's own.
# Each record is \`<level>,<number>,<time>,<flags>;<text>\`; a program's own have a level above 7.
kernel_kills() {
  timeout 10 dd if=/dev/kmsg iflag=nonblock bs=8192 2>/dev/null |
    awk -v seen="$SEEN" -v own="$(grep -hs . "$DIR"/ids/* | tr '\\n' ' ')" '
      BEGIN { count = split(own, id, " "); for (i = 1; i <= count; i++) mine[id[i]] = 1 }
      !/^[0-9]+,[0-9]+,/ { next }
      { split($0, head, ","); last = head[2]; text = substr($0, index($0, ";") + 1) }
      last + 0 <= seen + 0 || head[1] + 0 > 7 { next }
      text ~ /^oom-kill:constraint=/ {
        group = ""; pid = ""
        count = split(text, field, ",")
        for (i = 2; i <= count; i++) {
          if (group == "" && field[i] ~ /^oom_memcg=/) group = substr(field[i], 11)
          if (field[i] ~ /^pid=/) pid = substr(field[i], 5)
        }
        sub(/.*\\//, "", group); sub(/^docker-/, "", group); sub(/\\.scope$/, "", group)
        spent[pid] = field[1] == "oom-kill:constraint=CONSTRAINT_MEMCG" && group in mine
      }
      match(text, /Killed process [0-9]+/) {
        pid = substr(text, RSTART + 15, RLENGTH - 15)
        if (spent[pid]) ended++; else other = 1
        delete spent[pid]
      }
      END { if (last != "") print last, other ? "other" : ended + 0 }'
}
# From here on, what the kernel ends counts.
begin_kills() {
  oom_kills
  KILLS=$kills
  SEEN=0
  SEEN=$(kernel_kills)
  SEEN=\${SEEN%% *}
}
# Whether every program the kernel ended since the last look was over the limit of a container of
# the run's own: its log has to say so of as many as it counted. A server without any memory left
# isn't that, whoever is ended, nor is a log that can't be read or has lost a line.
own_kills() {
  [ "$MODE" = docker ] && [ -n "$SEEN" ] || return 1
  for try in 1 2 3 4 5; do
    set -- $(kernel_kills)
    [ "\${2:-other}" != other ] || return 1
    oom_kills
    if [ "$2" = $((kills - KILLS)) ]; then
      KILLS=$kills
      SEEN=$1
      return 0
    fi
    # The line comes after the count.
    sleep 1 &
    wait $!
  done
  return 1
}
# Ends the run after a kill, but for one in its own container: that costs only the test at work.
no_kill() {
  oom_kills
  [ "$kills" -gt "$KILLS" ] || return 0
  if ! own_kills; then end_run killed; return 1; fi
  SPENT=1
}
guard() {
  if [ -n "$ENDING" ]; then return 1; fi
  free=0
  while read -r key value _; do
    if [ "$key" = MemAvailable: ]; then free=$value; break; fi
  done < /proc/meminfo
  if [ "$free" -lt "$MIN_KB" ]; then end_run memory; return 1; fi
  if [ -r /proc/pressure/memory ]; then
    while read -r key value _; do
      if [ "$key" = full ]; then
        value=\${value#avg10=}
        if [ "\${value%%.*}" -ge "$MAX_PRESSURE" ]; then PRESSED=$((PRESSED + 1)); else PRESSED=0; fi
      fi
    done < /proc/pressure/memory
    if [ "$PRESSED" -ge 5 ]; then end_run pressure; return 1; fi
  fi
  no_kill || return 1
  TICK=$((TICK + 1))
  if [ $((TICK % 5)) = 0 ]; then
    disk_free || { end_run disk; return 1; }
    apps_answer || return 1
  fi
  return 0
}
disk_free() {
  for place in "$DIR" "$WORK"; do
    left=$(df -P -k "$place" 2>/dev/null | awk 'NR==2 { print $4 }')
    if [ -n "$left" ] && [ "$left" -lt "$MIN_DISK_KB" ]; then return 1; fi
  done
  return 0
}
# Runs a command beside the guard; its output goes to $DIR/out and $DIR/err. It fails with 137, as
# a killed program does, when the run's own container reached its memory limit meanwhile.
watched() { # <limit in seconds> <command...>
  end=$(($(date +%s) + $1)); shift
  SPENT=''
  rm -f "$DIR/code"
  ( "$@" > "$DIR/out" 2> "$DIR/err" < /dev/null; echo $? > "$DIR/code.new"; mv "$DIR/code.new" "$DIR/code" ) &
  job=$!
  while [ ! -s "$DIR/code" ]; do
    sleep 1 &
    wait $!
    if ! guard; then code=99
    elif [ "$(date +%s)" -ge "$end" ]; then code=124
    else continue; fi
    if [ "$code" = 124 ] && [ -s "$DIR/code" ]; then break; fi
    kill_containers
    # \`timeout\` leads a process group of its own, which has everything it started.
    for child in $(pgrep -P "$job"); do
      kill -KILL -- "-$child" 2>/dev/null || kill -KILL "$child" 2>/dev/null
    done
    kill -KILL "$job" 2>/dev/null
    wait "$job" 2>/dev/null
    return "$code"
  done
  wait "$job" 2>/dev/null
  # The last kill may be younger than the guard's last look.
  no_kill || return 99
  if [ -n "$SPENT" ]; then return 137; fi
  return "$(cat "$DIR/code")"
}
# Room for a test: the memory it needs above what has to stay free.
room() { # <MB>
  free=$(awk '$1 == "MemAvailable:" { print $2 }' /proc/meminfo)
  [ "$free" -ge $(($1 * 1024 + MIN_KB)) ]
}
kb_free() { df -P -k "$1" 2>/dev/null | awk 'NR==2 { print $4 }'; }
# The same for the disk, with 1 GB for each image that isn't there yet.
disk_room() { # <MB the test writes> <images...>
  [ "$(kb_free "$WORK")" -ge $(($1 * 1024 + MIN_DISK_KB)) ] || return 1
  shift
  bring=$MIN_DISK_KB
  for ref; do docker image inspect "$ref" > /dev/null 2>&1 || bring=$((bring + 1048576)); done
  [ "$(kb_free "$DIR")" -ge "$bring" ]
}
image() { # <pinned image>: brings it unless it is there, and lists it first when it isn't
  if docker image inspect "$1" > /dev/null 2>&1; then return 0; fi
  printf '%s\\n' "$1" >> "$DIR/pulled"
  watched 420 docker pull -q "$1"
}
drop_image() { # <pinned image>: removes one the run brought, once no later test needs it
  grep -qxF "$1" "$DIR/pulled" 2>/dev/null || return 0
  docker image rm "$1" > /dev/null 2>&1 || true
}
# One container that ends by itself. ENV_FILE and CAPS may hold more flags.
load() { # <limit> <memory MB> <cpus> <network> <image> <shell script>
  limit=$1; memory=$2; cpus=$3; net=$4; ref=$5
  IDS=$((IDS + 1))
  watched $((limit + 10)) docker run --rm --pull never --name "opscrew-benchmark-$RUN-load" --label "$LABEL=$RUN" --cidfile "$DIR/ids/$IDS" \\
    --network "$net" ${limits('"$memory"', '"$cpus"', 1000, 1024)} \\
    --cap-drop ALL $CAPS $ENV_FILE --log-driver none -v "$DIR/tools:/t$TOOLS_MODE" -v "$WORK:/work" \\
    --entrypoint sh "$ref" -c 'if command -v timeout > /dev/null 2>&1; then exec timeout "$1" sh -c "$2"; fi; exec sh -c "$2"' sh "$limit" "$6"
}
# The same without Docker: as nobody, with nothing of root's.
alone() { # <limit> <shell script>
  watched $(($1 + 10)) timeout -k 5 "$1" setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs $CAPS \\
    env -i T="$DIR/tools" W="$WORK" sh -c "$2"
}
tool() { # <limit> <memory MB> <cpus> <network> <shell script>
  if [ "$MODE" = docker ]; then load "$1" "$2" "$3" "$4" "$TOOLS_IMAGE" "$5"; else alone "$1" "$5"; fi
}
result() { # <exit code> <test> <step> <run>
  if [ "$1" = 0 ]; then log "result $2 $3 $4 $(encoded "$DIR/out")"
  else log "failed $2 $3 $4 $1 $(tail -c 1500 "$DIR/err" | base64 | tr -d '\\n')"; fi
}
has() { for name; do grep -qx "have $name" "$DIR/have" 2>/dev/null || { MISSING=$name; return 1; }; done; }
# The container of the app whose loopback a test calls.
app_container() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2" --filter status=running | head -n 1; }
random() { od -An -v -N "$1" -tx1 /dev/urandom | tr -d ' \\n'; }
`;

/** Words of a shell command, each quoted. */
const words = (list: readonly string[]): string => list.map(q).join(" ");

/** The lines that begin and end `test`, around `body`; a `return` in it goes on with the next one. */
function testFunction(n: number, test: BenchmarkTest, body: readonly string[]): string {
  const tools = TEST_TOOLS[test.kind];
  return [
    `test_${n}() {`,
    ...(tools.length === 0
      ? []
      : [`has ${tools.join(" ")} || { log "skipped ${test.id} tool $MISSING"; return 0; }`]),
    `room ${test.memoryMb} || { log "skipped ${test.id} memory"; return 0; }`,
    `log "begin ${test.id}"`,
    ...body,
    "return 0",
    "}",
  ].join("\n");
}

/** A test made of the run's own tools. */
function toolTest(test: BenchmarkTest, plan: BenchmarkPlan): string[] {
  const { cores } = plan.server;
  const container = "container" in test ? test.container : undefined;
  const lines: string[] = [];
  if (container !== undefined) {
    lines.push(
      `net=$(app_container ${q(container.project)} ${q(container.service)})`,
      `[ -n "$net" ] || { log "skipped ${test.id} container"; return 0; }`,
      "net=container:$net",
    );
  } else {
    if (test.kind === "game") {
      lines.push(
        `systemctl is-active --quiet ${q(`opscrew-gamesrv-${test.app}.service`)} || { log "skipped ${test.id} container"; return 0; }`,
      );
    }
    lines.push("net=none");
  }
  // Around the CPU tests alone: while they work, every bit of time the host takes is missed.
  if (test.kind === "cpu") lines.push("steal");
  const loads = loadsOf(test, cores);
  // A game answers its own status query, so its limit is small; a memory test needs its block.
  const memoryMb = Math.max(64, test.memoryMb);
  for (const load of loads) {
    const repeat = load.once || !("repeat" in test) ? 1 : test.repeat;
    lines.push(
      `CAPS='${load.nice ? (plan.mode === "docker" ? "--cap-add SYS_NICE" : "--inh-caps=+sys_nice --ambient-caps=+sys_nice") : ""}'`,
      `for n in ${Array.from({ length: repeat }, (_, i) => i + 1).join(" ")}; do`,
      `tool ${load.limitSeconds} ${memoryMb} ${load.cpus ?? cores} "$net" ${q(TOOL_ENVIRONMENT + load.script)}; code=$?`,
      `result "$code" ${test.id} ${load.id} "$n"`,
      '[ -z "$ENDING" ] || return 0',
      // A step that fails once would only fail again.
      '[ "$code" = 0 ] || break',
      "done",
      "CAPS=''",
      ...(test.kind === "disk" && load.id === "fill" ? ['[ "$code" = 0 ] || return 0'] : []),
    );
  }
  if (test.kind === "cpu") lines.push("steal");
  if (test.kind === "disk") lines.push('rm -f "$WORK/disk"');
  if (test.kind === "sqlite") lines.push('rm -f "$WORK"/app.db*');
  return lines;
}

/** The images `test` needs besides the tools' own. */
export function imagesOf(test: BenchmarkTest): string[] {
  if (test.kind === "internet") return [test.image];
  if (test.kind !== "service") return [];
  return [
    ...new Set([
      test.server.image,
      ...test.steps.flatMap((step) => (typeof step.in === "object" ? [step.in.image] : [])),
    ]),
  ];
}

/** The shell variable a secret of a service's test has in its steps: `S_ROOT_PASSWORD`. */
export function secretVariable(name: string): string {
  return `S_${name.toUpperCase().replaceAll("-", "_")}`;
}

/** A service's throwaway server, the loads on it, and its removal. */
function serviceTest(n: number, test: BenchmarkServiceTest, plan: BenchmarkPlan): string[] {
  const { cores } = plan.server;
  const { server } = test;
  const work = `"$WORK/${test.id}"`;
  const files = `"$DIR/files/${test.id}"`;
  const env = Object.entries(server.environment).map(([name, value]) => `${name}=${value}`);
  const mounts = [
    ...server.dataDirs.map((dir, i) => `-v "$WORK/${test.id}/${i}:${dir}"`),
    ...server.files.map((file, i) => `-v "$DIR/files/${test.id}/${i}:${file.target}:ro"`),
  ];
  const lines = [
    `mkdir -p ${work} ${files} "$DIR/secret"`,
    ...server.dataDirs.map(
      (_, i) =>
        `mkdir "$WORK/${test.id}/${i}"${server.ownUser ? ` && chmod 0777 "$WORK/${test.id}/${i}"` : ""}`,
    ),
    ...server.files.map(
      (file, i) => `printf '%s' ${q(file.content)} > "$DIR/files/${test.id}/${i}"`,
    ),
    // The passwords exist only in the run's root-only folder, and only for this server.
    `( umask 077; : > "$DIR/secret/load"; : > "$DIR/secret/replace" )`,
    ...test.secrets.flatMap(({ name, format }) => [
      format === "hex32" ? "value=$(random 32)" : "value=GK$(random 12)",
      `printf '%s=%s\\n' ${secretVariable(name)} "$value" >> "$DIR/secret/load"`,
      `printf 's|@@%s@@|%s|g\\n' ${q(name)} "$value" >> "$DIR/secret/replace"`,
    ]),
    `( umask 077; printf '%s\\n' ${words(env.length === 0 ? [""] : env)} | sed -f "$DIR/secret/replace" > "$DIR/secret/server" )`,
    "name=opscrew-benchmark-$RUN-server",
    "SPENT=''",
    "IDS=$((IDS + 1))",
    `docker run -d --pull never --name "$name" --label "$LABEL=$RUN" --cidfile "$DIR/ids/$IDS" --network none --hostname ${q(server.hostname)} --add-host ${q(`${server.hostname}:127.0.0.1`)} ${limits(String(server.memoryMb), String(cores), 900, 4096)} --cap-drop ALL ${server.capabilities.map((c) => `--cap-add ${c} `).join("")}${server.openFiles === undefined ? "" : `--ulimit nofile=${server.openFiles}:${server.openFiles} `}--log-opt max-size=2m --env-file "$DIR/secret/server" ${mounts.join(" ")} ${server.entrypoint === undefined ? "" : `--entrypoint ${q(server.entrypoint[0] ?? "")} `}${q(server.image)} ${words([...(server.entrypoint?.slice(1) ?? []), ...(server.command ?? [])])} > /dev/null 2> "$DIR/err" || { log "failed ${test.id} start 1 1 $(tail -c 1500 "$DIR/err" | base64 | tr -d '\\n')"; return 0; }`,
    "server=container:$name",
    `end=$(($(date +%s) + ${test.readySeconds})); began=$(date +%s); up=''`,
    'while [ -z "$up" ]; do',
    `if timeout 20 docker exec "$name" ${words(test.ready)} > "$DIR/out" 2>&1; then up=1; break; fi`,
    "guard || break",
    `if [ "$(date +%s)" -ge "$end" ] || [ "$(docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null)" != true ]; then break; fi`,
    "sleep 1",
    "done",
    // 124: it wasn't ready in time; 137: it reached its memory limit.
    `if [ -z "$up" ]; then code=124; [ -z "$SPENT" ] || code=137; [ -n "$ENDING" ] || log "failed ${test.id} start 1 $code $(docker logs --tail 20 "$name" 2>&1 | tail -c 1500 | base64 | tr -d '\\n')"; stop_server ${n}; return 0; fi`,
    `log "ready ${test.id} $(($(date +%s) - began))"`,
    'ENV_FILE="--env-file $DIR/secret/load"',
  ];
  for (const step of test.steps) {
    const script = step.in === "tools" ? TOOL_ENVIRONMENT + step.script : step.script;
    const run =
      step.in === "service"
        ? `watched ${step.limitSeconds} docker exec $ENV_FILE "$name" sh -c ${q(script)}`
        : `load ${step.limitSeconds} ${step.memoryMb} ${cores} "$server" ${step.in === "tools" ? '"$TOOLS_IMAGE"' : q(step.in.image)} ${q(script)}`;
    lines.push(
      `for n in ${Array.from({ length: step.repeat }, (_, i) => i + 1).join(" ")}; do`,
      `${run}; code=$?`,
      step.measures
        ? `result "$code" ${test.id} ${step.id} "$n"`
        : `[ "$code" = 0 ] || result "$code" ${test.id} ${step.id} "$n"`,
      '[ "$code" = 0 ] || break',
      "done",
      // A load that failed leaves the next one its chance; a preparation that failed doesn't.
      step.measures
        ? `[ -z "$ENDING" ] || { stop_server ${n}; return 0; }`
        : `[ "$code" = 0 ] || { stop_server ${n}; return 0; }`,
    );
  }
  lines.push(`stop_server ${n}`);
  return lines;
}

/** M-Lab's test: the one container with a way to the internet, once the user asked for it. */
function internetTest(test: Extract<BenchmarkTest, { kind: "internet" }>): string[] {
  const { client } = test;
  return [
    `( set -e; mkdir -p "$DIR/tools/ndt7"; printf '%s' ${q(INTERNET_SCRIPT)} > "$DIR/tools/ndt7/run.mjs" )`,
    "IDS=$((IDS + 1))",
    `if watched 60 docker run --rm --pull never --name "opscrew-benchmark-$RUN-load" --label "$LABEL=$RUN" --cidfile "$DIR/ids/$IDS" --network bridge ${limits("256", "1", 1000, 256)} --cap-drop ALL --log-driver none -v "$DIR/tools:/t" --entrypoint sh "$TOOLS_IMAGE" -c ${q(`${TOOL_ENVIRONMENT}set -e
curl -fsSL --retry 2 --max-time 45 --cacert "$T/ca.pem" -o "$T/ndt7/client.tgz" '${client.url}'
[ "$(sha256sum "$T/ndt7/client.tgz" | cut -d' ' -f1)" = '${client.sha256}' ]
tar --no-same-owner -xzf "$T/ndt7/client.tgz" -C "$T/ndt7"`)}; then :; else log "skipped ${test.id} tool ndt7"; return 0; fi`,
    `load 60 512 1 bridge ${q(test.image)} ${q(`exec node /t/ndt7/run.mjs /t/ndt7 '${client.version}'`)}; code=$?`,
    `result "$code" ${test.id} run 1`,
  ];
}

/**
 * The runner of `plan` and its removal: one script with the modes `run` and `clean`. `note` is what
 * the caller wants to find in the log again, so that another computer can make the report of it.
 */
export function renderBenchmarkScript(plan: BenchmarkPlan, run: string, note = ""): string {
  const { limits: stop, tests } = plan;
  const images = tests.map(imagesOf);
  const bodies = tests.map((test, n) =>
    testFunction(
      n,
      test,
      test.kind === "service"
        ? serviceTest(n, test, plan)
        : test.kind === "internet"
          ? internetTest(test)
          : toolTest(test, plan),
    ),
  );
  const calls = tests.flatMap((test, n) => {
    const own = images[n] ?? [];
    const later = new Set(images.slice(n + 1).flat());
    return [
      `ready=1; why=image`,
      // What was free when the plan was made may be gone by now.
      ...(own.length === 0 ? [] : [`room ${test.memoryMb} || { ready=''; why=memory; }`]),
      `[ -z "$ready" ] || disk_room ${[test.writesMb, ...own.map(q)].join(" ")} || { ready=''; why=disk; }`,
      ...own.map((ref) => `[ -z "$ready" ] || image ${q(ref)} || ready=''`),
      `if [ -n "$ready" ]; then test_${n}; elif [ -z "$ENDING" ]; then log "skipped ${test.id} $why"; fi`,
      ...own.filter((ref) => !later.has(ref)).map((ref) => `drop_image ${q(ref)}`),
      `finish ${test.id}`,
    ];
  });
  const removals = tests.map((test, n) =>
    test.kind === "service"
      ? `${n}) docker rm -fv "opscrew-benchmark-$RUN-server" > /dev/null 2>&1; rm -rf --one-file-system -- "$WORK/${test.id}" "$DIR/files/${test.id}" "$DIR/secret" ;;`
      : "",
  );
  return `# opscrew-host: benchmark-run
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 022
RUN=${run}
DIR=${BENCHMARK_DIR}/${run}
REPORTS=${BENCHMARK_REPORTS_DIR}
REPORT=$REPORTS/${run}
LABEL=${BENCHMARK_LABEL}
MODE=${plan.mode}
TOOLS_IMAGE=${q(plan.tools.image)}
APPS=${q(plan.apps.join(" "))}
UNITS=${q(plan.units.join(" "))}
MIN_KB=${stop.minAvailableMb * 1024}
MIN_DISK_KB=${stop.minFreeDiskMb * 1024}
MAX_PRESSURE=${stop.maxMemoryPressure}
NL='
'
${CLEAN_FUNCTIONS}
${ID_FUNCTIONS}
${LOG_FUNCTION}
${CLEAN_MODE}
${FUNCTIONS}
stop_server() { ENV_FILE=''; case "$1" in ${removals.filter(Boolean).join("\n")} *) ;; esac; }
finish() { # <test>: a short pause, so that whoever reads the results doesn't disturb the next test
  log "end $1"
  # What was killed while its server was removed belongs to this test.
  [ -n "$ENDING" ] || no_kill || true
  if [ -n "$ENDING" ]; then finished; fi
  sleep 3 &
  wait $!
}
finished() {
  counters
  kill_containers
  # Still under the apps' locks, so that no deploy starts to need an image that goes just now. The
  # unit's end checks it again and removes the folder.
  clean_brought "$RUN"
  log measured
  exit 0
}
ENDING='' MISSING='' CAPS='' ENV_FILE='' LOCKS='' TOOLS_MODE=:ro PRESSED=0 SICK=0 TICK=0 KILLS=0 SEEN='' IDS=0 SPENT='' RUNNING_UNITS=''
trap 'end_run asked; exit 0' TERM INT HUP
for unit in $UNITS; do
  if systemctl is-active --quiet "$unit"; then RUNNING_UNITS="$RUNNING_UNITS $unit"; fi
done
mkdir "$DIR/ids"
begin_kills
# The app's own start lock: a deploy waits for it, and every timer and command of OpsCrew's that
# would touch the app leaves it alone. The kernel lets go of it however the run ends.
for app in $APPS; do
  lock=${APPS_DIR}/$app/.start.lock
  [ -d "${APPS_DIR}/$app" ] || continue
  rm -f "$DIR/locked"
  # The start made it where it was missing.
  if [ -f "$lock" ] && [ ! -L "$lock" ]; then
    flock -F -n -E 75 "$lock" sh -c 'echo 1 > "$1"; exec sleep 86400' sh "$DIR/locked" &
  else false & fi
  holder=$!
  n=0
  while [ ! -s "$DIR/locked" ] && [ "$n" -lt 30 ] && kill -0 "$holder" 2>/dev/null; do n=$((n + 1)); sleep 0.1; done
  # The start reads this, then ends the unit.
  if [ ! -s "$DIR/locked" ]; then log "busy $app"; sleep 30 & wait $!; exit 0; fi
  LOCKS="$LOCKS $holder"
done
if [ "$MODE" = docker ]; then
  : > "$DIR/docker"
  # What has to go on: every healthy container, and an app's containers that run without a check.
  docker ps --no-trunc --format '{{.ID}} {{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.oneoff"}}|{{.Status}}' | while IFS='|' read -r who oneoff status; do
    id=\${who%% *}; project=\${who#* }
    case "$status" in
      *"(healthy)"*) kind=healthy ;;
      Up*) if [ -z "$project" ] || [ "$oneoff" = True ]; then continue; fi; kind=up ;;
      *) continue ;;
    esac
    printf '%s %s %s\\n' "$id" "$kind" "\${project:--}"
  done > "$DIR/watched"
fi
WORK=$DIR/work
${plan.dataPath === undefined ? "" : `WORK=${plan.dataPath}/${DATA_FOLDER_PREFIX}$RUN\nprintf '%s\\n' "$WORK" > "$DIR/folders"\n`}mkdir "$WORK" || { log "stopped folder"; finished; }
printf '%s\\n' "$RUN" > "$WORK/run"
mkdir "$DIR/tools"
if [ "$MODE" = host ]; then chown 65534:65534 "$WORK" "$DIR/tools"; chmod 0700 "$WORK"; fi
# From here on the id is used: the start that waits for the next line still has its lock. A run
# that could start a second time by mistake measures nothing.
keep_ids "$RUN" "$RUN" && used "$RUN" || { log "stopped ids"; finished; }
log "start"
${note === "" ? "" : `log 'note ${Buffer.from(note, "utf8").toString("base64")}'\n`}counters
prepared=''
if [ "$MODE" != docker ] || image "$TOOLS_IMAGE"; then
  TOOLS_MODE=''
  tool ${plan.tools.seconds + 200} 512 1 bridge ${q(TOOL_ENVIRONMENT + prepareToolsScript(plan.tools))} && prepared=1
  TOOLS_MODE=:ro
fi
if [ -n "$prepared" ]; then cp "$DIR/out" "$DIR/have"; else : > "$DIR/have"; fi
log "tools $(sed -n 's/^have //p' "$DIR/have" | tr '\\n' ' ')"
if [ -z "$prepared" ] && [ -z "$ENDING" ]; then log "failed tools prepare 1 1 $(tail -c 1500 "$DIR/err" | base64 | tr -d '\\n')"; fi
[ -z "$ENDING" ] || finished
${bodies.join("\n")}
${calls.join("\n")}
finished
`;
}

/** The packages the tests of a plan need. */
export function packagesFor(
  tests: readonly BenchmarkTest[],
): (typeof BENCHMARK_PACKAGES)[number][] {
  const kinds = new Set(tests.map((test) => test.kind));
  const needs: Record<(typeof BENCHMARK_PACKAGES)[number], boolean> = {
    "ca-certificates": true,
    curl: true,
    fio: kinds.has("disk"),
    openssl: kinds.has("tls"),
    python3: kinds.has("game") || kinds.has("sqlite") || kinds.has("service"),
    "rt-tests": kinds.has("wake"),
    sysbench: true,
  };
  return BENCHMARK_PACKAGES.filter((name) => needs[name]);
}
