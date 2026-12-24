// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The workers' part of the bounded autoscaling controller (feature 100): the recipe's `workers`
 * section and the shell that `renderAutoscaleScript({ workers: true })` puts between the web
 * copies' steps. Without a worker recipe none of this is rendered.
 *
 * What it holds to:
 * - a worker's bounds are its recipe's, checked again here after the decision program answered;
 * - a backlog reading that fails, runs too long or prints anything but one number changes nothing,
 *   and what it printed is never written anywhere;
 * - a worker's stop is Docker's own with its grace period and takes two runs: this one sends it,
 *   a later one sees the worker stopped. Nothing waits in between, and nothing else changes for
 *   that worker until then.
 */
import {
  POOL_WORKER_ACT,
  POOL_WORKER_LOOK,
  POOL_WORKER_REPLACE,
  POOL_WORKER_START,
  READ_CLOCK_FN,
} from "./autoscale-on-demand";
import { REFUSAL_REPEAT_SEC } from "./controller-run";
import { COPY_CONTROL_BUSY_EXIT } from "./copy-control";
import type { DesiredWorkerScaling } from "./types";

/** Per worker, in an app's folder on `app`: a file with the servers whose copy may run. */
export const AUTOSCALE_ACTIVE_WORKERS_REL = ".controllers/active-workers";

/** After a stop's grace period, how much longer the controller waits before it sends it again. */
const RESEND_AFTER_SECONDS = 60;

/** The name of the container that reads a worker's backlog; one at a time per worker. */
export function backlogContainerName(app: string, worker: string): string {
  return `opscrew-backlog-${app}-${worker}`;
}

/**
 * The Compose file laid over the app's own for one reading: the backlog command in the worker's
 * service, with no log kept of what it prints. JSON, which Compose reads as YAML.
 */
export function backlogOverride(run: DesiredWorkerScaling["runs"][number]): string {
  return JSON.stringify({
    services: {
      [run.worker]: {
        ...(run.entrypoint !== undefined ? { entrypoint: run.entrypoint } : {}),
        command: run.command,
        logging: { driver: "none" },
      },
    },
  });
}

/** The recipe's `workers` section, its keys in the order the controller's `awk` reads them. */
export function workersRecipe(desired: DesiredWorkerScaling, timerIntervalSec: number): object {
  const { policy, costs } = desired;
  return {
    policy: {
      poolMode: policy.poolMode,
      monthlyBudgetCap: {
        amount: policy.monthlyBudgetCap.amount,
        currency: policy.monthlyBudgetCap.currency,
      },
      workers: policy.workers.map((entry) => ({
        worker: entry.worker,
        copies: [...entry.copies],
        minCopies: entry.minCopies,
        maxCopies: entry.maxCopies,
        cooldownSeconds: entry.cooldownSeconds,
        backlog: {
          command: entry.backlog.command,
          unit: entry.backlog.unit,
          scaleOutAbove: entry.backlog.scaleOutAbove,
          scaleInBelow: entry.backlog.scaleInBelow,
          sustainedSeconds: entry.backlog.sustainedSeconds,
          timeoutSeconds: entry.backlog.timeoutSeconds,
        },
        monthlyShare: { amount: entry.monthlyShare.amount, currency: entry.monthlyShare.currency },
        allowScaleInRemoval: entry.allowScaleInRemoval,
      })),
    },
    costs: {
      monthlyTotal: costs.monthlyTotal,
      workers: { ...costs.workers },
      currency: costs.currency,
    },
    costsAsOf: desired.costsAsOf,
    /** Readings further apart than this don't count as one sustained stretch. */
    readingGapSeconds: 3 * timerIntervalSec + 360,
    servers: desired.servers.map(({ name, address, sshPort }) => ({ name, address, sshPort })),
    runs: desired.runs.map((run) => ({
      worker: run.worker,
      graceSeconds: run.graceSeconds,
      override: Buffer.from(backlogOverride(run), "utf8").toString("base64"),
    })),
  };
}

/** `val(<line>)`: a pretty-printed JSON line's plain value. */
const AWK_VAL = `function val(l) { sub(/^[^:]*: /, "", l); gsub(/[",]/, "", l); return l }`;

/**
 * Prints the recipe's workers, one per line: name, minCopies, maxCopies, cooldownSeconds,
 * allowScaleInRemoval, scaleOutAbove, scaleInBelow, timeoutSeconds, graceSeconds, and the servers
 * of its copies (`app,<server>,…`). A command holds no line break in JSON, so every pattern is
 * anchored to a line's own indentation.
 */
export const WORKERS_TABLE_AWK = `
  ${AWK_VAL}
  /^    "policy": \\{$/ { p = 1; next }
  /^    "runs": \\[$/ { r = 1; next }
  /^    [}\\]]/ { p = 0; r = 0; next }
  p && /^          "worker": / { w = val($0); order[++n] = w; servers[w] = "app"; c = 0; next }
  p && /^          "copies": \\[$/ { c = 1; next }
  p && /^          \\]/ { c = 0; next }
  p && c { v = $0; gsub(/[ ",]/, "", v); servers[w] = servers[w] "," v; next }
  p && /^          "minCopies": / { mn[w] = val($0); next }
  p && /^          "maxCopies": / { mx[w] = val($0); next }
  p && /^          "cooldownSeconds": / { cd[w] = val($0); next }
  p && /^            "scaleOutAbove": / { hi[w] = val($0); next }
  p && /^            "scaleInBelow": / { lo[w] = val($0); next }
  p && /^            "timeoutSeconds": / { to[w] = val($0); next }
  p && /^          "allowScaleInRemoval": / { al[w] = val($0); next }
  r && /^        "worker": / { rw = val($0); next }
  r && /^        "graceSeconds": / { gr[rw] = val($0); next }
  END {
    for (i = 1; i <= n; i++) {
      w = order[i]
      line = w " " mn[w] " " mx[w] " " cd[w] " " al[w] " " hi[w] " " lo[w] " " to[w] " " gr[w] " " servers[w]
      num = "[0-9]+([.][0-9]+)?"
      if (line !~ ("^[a-z][a-z0-9-]* [0-9]+ [0-9]+ [0-9]+ (true|false) " num " " num " [0-9]+ [0-9]+ app(,[a-z][a-z0-9-]*)+$")) line = "invalid"
      print line
    }
  }
`;

/** Prints the recipe's worker copy servers, one per line: name, address, SSH port. */
export const WORKER_SERVERS_AWK = `
  ${AWK_VAL}
  /^    "servers": \\[$/ { s = 1; next }
  /^    \\]/ { s = 0; next }
  s && /^        "name": / { name = val($0); next }
  s && /^        "address": / { addr = val($0); next }
  s && /^        "sshPort": / { print name " " addr " " val($0) }
`;

/**
 * Before the lock: the recipe's workers, then one bounded reading each. With `pool` the clock's
 * function is there already (`POOL_ROUND`).
 */
export function workersBeforeLock(pool: boolean): string {
  return `# Workers that scale on their queue (feature 100). Their bounds, from the verified recipe.
WORKERS_DIR="$CTRL_DIR/active-workers"
if [ -L "$WORKERS_DIR" ] || [ -L "$APP_DIR/.env" ]; then
  echo "autoscale: refusing symlink" >&2
  exit 2
fi
WORKERS_TABLE=$(awk '${WORKERS_TABLE_AWK}' "$RECIPE_FILE")
WORKER_SERVERS=$(awk '${WORKER_SERVERS_AWK}' "$RECIPE_FILE")
READING_GAP_SEC=$(sed -n 's/^    "readingGapSeconds": \\([0-9][0-9]*\\),$/\\1/p' "$RECIPE_FILE")
WEB=no
if grep -q '^  "policy": {$' "$RECIPE_FILE"; then WEB=yes; fi
case "
$WORKERS_TABLE" in *"
invalid"*) WORKERS_TABLE="" ;; esac
# The recipe of an app with web copies alone has no workers, and that is fine.
if [ -z "$WORKERS_TABLE" ] && { [ "$WEB" = no ] || grep -q '^  "workers": {$' "$RECIPE_FILE"; }; then
  append_action "refused-state" "Recipe's workers can't be read." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi
[ -n "$READING_GAP_SEC" ] || READING_GAP_SEC=540
WORKER_NAMES=$(printf '%s\\n' "$WORKERS_TABLE" | cut -d ' ' -f 1)

${pool ? "" : `${READ_CLOCK_FN}\n`}# The recipe's bounds of worker $1.
load_worker() {
  set -- $(printf '%s\\n' "$WORKERS_TABLE" | TARGET="$1" awk '$1 == ENVIRON["TARGET"] { print; exit }')
  W=$1 W_MIN=$2 W_MAX=$3 W_COOLDOWN=$4 W_ALLOW=$5 W_HIGH=$6 W_LOW=$7 W_TIMEOUT=$8 W_GRACE=$9
  shift 9
  W_SERVERS=$(printf '%s' "$1" | tr ',' ' ')
}

# Nothing to read for while something else has the app's containers.
if see_waits || paused; then exit 0; fi
release_image() { sed -n 's/^APP_IMAGE=//p' "$APP_DIR/.env" 2>/dev/null | head -n 1; }
READ_IMAGE=$(release_image)
[ -n "$READ_IMAGE" ] || exit 0

# One reading per worker, before the lock, so a slow queue never holds a deploy. The command runs
# in the worker's own service: its image, values, network and memory limit. At most 64 bytes of
# what it prints are read, only one plain number counts, and nothing of it is written anywhere.
BACKLOG_FILE=$(mktemp "$CTRL_DIR/.backlog.XXXXXX")
READINGS=""
for _r_worker in $WORKER_NAMES; do
  if see_waits || paused; then exit 0; fi
  load_worker "$_r_worker"
  _r_name="opscrew-backlog-$APP-$W"
  TARGET="$W" awk '
    ${AWK_VAL}
    /^    "runs": \\[$/ { r = 1; next }
    r && /^        "worker": / { w = val($0); next }
    r && /^        "override": / && w == ENVIRON["TARGET"] { print val($0); exit }
  ' "$RECIPE_FILE" | base64 -d > "$BACKLOG_FILE"
  docker rm -f "$_r_name" >/dev/null 2>&1 || true
  _r_out=$(
    {
      _r_code=0
      timeout -k 5 "$W_TIMEOUT" docker compose -p "$APP" -f "$APP_DIR/compose.yaml" -f "$BACKLOG_FILE" run --rm --no-deps -T --name "$_r_name" "$W" </dev/null 2>/dev/null || _r_code=$?
      echo "$_r_code" > "$BACKLOG_FILE.code"
    } | head -c 65 | tr '\\000\\n\\r\\t' '!   '
  ) || _r_out=""
  _r_code=$(cat "$BACKLOG_FILE.code" 2>/dev/null) || _r_code=""
  rm -f "$BACKLOG_FILE.code"
  docker rm -f "$_r_name" >/dev/null 2>&1 || true
  if [ "$_r_code" = 0 ] && [ "\${#_r_out}" -le 64 ]; then
    _r_value=$(printf '%s\\n' "$_r_out" | sed -nE 's/^ *((0|[1-9][0-9]{0,9})(\\.[0-9]{1,6})?) *$/\\1/p')
    if [ -n "$_r_value" ]; then
      READINGS="$READINGS$W $_r_value
"
    fi
  fi
  _r_out="" _r_value=""
done

`;
}

/** Right after the lock and the check every controller makes there. */
export const WORKERS_AFTER_LOCK = `# A new release or recipe came while the readings ran: this run ends, the next one reads again.
[ "$(release_image)" = "$READ_IMAGE" ] || exit 0
[ "$(sha_of "$RECIPE_FILE")" = "$EXPECTED_RECIPE_SHA" ] || exit 0
read_clock

`;

/** The workers' lines of the state file, for `write_state`: none for a recipe that dropped them all. */
export const WORKERS_STATE_PART = `  if [ -n "$WORKER_NAMES" ] && [ -n "$WORKER_STATES" ]; then
    _ws_workers=$(for _ws_w in $WORKER_NAMES; do printf '%s\\n' "$WORKER_STATES" | grep "^{\\"worker\\":\\"$_ws_w\\"," || true; done | sed '$!s/$/,/')
    _ws_extra="$_ws_extra,\\"workers\\":[
$_ws_workers
]"
  fi
  if [ "$WEB" = no ]; then
    printf '{"armed":true%s}\\n' "$_ws_extra" > "$_ws_tmp"
    chmod 0640 "$_ws_tmp" 2>/dev/null || true
    mv -f "$_ws_tmp" "$STATE_FILE"
    return 0
  fi
`;

/**
 * Exits 0 only for a state file this script wrote whole: its first and last lines, and each
 * worker's line field by field. A file cut short or edited by hand is damaged.
 */
const STATE_FILE_AWK = `
  BEGIN {
    n = "[0-9]+"; s = "\\"[a-z][a-z0-9-]*\\""
    w = "^[{]\\"worker\\":" s ",\\"activeCopies\\":\\\\[(" s "(," s ")*)?\\\\]"
    w = w "(,\\"draining\\":" s ",\\"drainingSinceMs\\":" n ")?(,\\"scaledAtMs\\":" n ")?(,\\"lastChange\\":\\"(start|stop)\\")?"
    w = w "(,\\"backlog\\":" n "([.]" n ")?)?(,\\"readAtMs\\":" n ")?"
    w = w "(,\\"side\\":\\"(high|low|between)\\",\\"sideSinceMs\\":" n ")?"
    w = w "(,\\"troubleSinceMs\\":" n ")?(,\\"alertedAtMs\\":" n ")?(,\\"refusedAtMs\\":" n ")?"
    w = w "(,\\"silent\\":" s ")?[}],?$"
  }
  NR == 1 && $0 !~ /^[{]"armed":true/ { bad = 1 }
  inside && $0 == "]}" { inside = 0; last = $0; next }
  inside { if ($0 !~ w) bad = 1; last = $0; next }
  /"workers":\\[$/ { inside = 1 }
  { last = $0 }
  END { exit (NR == 0 || bad || inside || last !~ /}$/) ? 1 : 0 }
`;

/** The loop over one worker's servers, up to the first that doesn't answer. */
const WORKER_LOOK = `  for _ow_s in $W_SERVERS; do
    if ! worker_on "$W" "$_ow_s"; then _ow_silent=$_ow_s; break; fi
    if [ "$_ow_s" = "$S_DRAIN" ]; then
      _ow_drain_up=$UP _ow_drain_code=$CODE
    elif [ "$UP" -gt 0 ]; then
      _ow_up="\${_ow_up:+$_ow_up,}$_ow_s"
    fi
  done
`;

/**
 * The shell pattern of an autoscale line that alerts the owner. The checks and the server report also
 * take these actions for alerts without `alertOwner` (`CONTROLLER_READ`), so what closes an alert must.
 */
export const ALERT_LINE = `*'"alertOwner":true'* | *'"action":"refused-state"'* | *'"action":"refused-budget"'* | *'"action":"recipe-changed"'*`;

/**
 * Defines everything the workers' steps use, and sees each worker on each of its servers. `pool`:
 * the servers are made on demand.
 */
export function workersObserve(pool: boolean): string {
  return `# Workers: see every copy on every server, end finished stops, and time the readings (feature 100).
worker_log() { # action, reason, alertOwner
  ( HOLDER="$HOLDER:$W"; log_action "$1" "$2" "$(csv_json "$S_ACTIVE")" "$3" "$EXPECTED_RECIPE_SHA" )
}
# lately <time in ms>: a refusal said then isn't said again yet, only once an hour while it lasts.
lately() { [ -n "$1" ] && [ "$1" -le "$NOW_MS" ] && [ $((NOW_MS - $1)) -lt ${REFUSAL_REPEAT_SEC}000 ]; }
csv_json() {
  if [ -z "$1" ]; then printf '[]'; else printf '["%s"]' "$(printf '%s' "$1" | sed 's/,/","/g')"; fi
}
in_csv() { case ",$2," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }
count_csv() { if [ -z "$1" ]; then echo 0; else printf '%s\\n' "$1" | awk -F , '{ print NF }'; fi; }
json_num() { # line, key; a whole number, or with "decimal" one with a fraction too
  printf '%s\\n' "$1" | KEY="$2" NUM="[0-9]+\${3:+([.][0-9]+)?}" awk '{ if (match($0, "\\"" ENVIRON["KEY"] "\\":" ENVIRON["NUM"] "[,}]")) { m = substr($0, RSTART, RLENGTH - 1); sub(/^.*:/, "", m); print m; exit } }'
}
json_str() { # line, key
  printf '%s\\n' "$1" | KEY="$2" awk '{ if (match($0, "\\"" ENVIRON["KEY"] "\\":\\"([^\\"\\\\\\\\]|\\\\\\\\.)*\\"")) { m = substr($0, RSTART, RLENGTH); sub(/^"[^"]*":"/, "", m); sub(/"$/, "", m); gsub(/\\\\"/, "\\"", m); gsub(/\\\\\\\\/, "\\\\", m); print m; exit } }'
}

# The bounds of worker $1 and what the state file recorded of it.
get_worker() {
  load_worker "$1"
  _gw=$(printf '%s\\n' "$WORKER_STATES" | grep "^{\\"worker\\":\\"$W\\"," | head -n 1) || _gw=""
  S_ACTIVE=$(printf '%s\\n' "$_gw" | sed -n 's/^.*"activeCopies":\\[\\([a-z0-9",-]*\\)\\].*$/\\1/p' | tr -d '"')
  S_DRAIN=$(json_str "$_gw" draining)
  S_DRAIN_SINCE=$(json_num "$_gw" drainingSinceMs)
  S_SCALED=$(json_num "$_gw" scaledAtMs)
  S_LAST=$(json_str "$_gw" lastChange)
  S_BACKLOG=$(json_num "$_gw" backlog decimal)
  S_READ_AT=$(json_num "$_gw" readAtMs)
  S_SIDE=$(json_str "$_gw" side)
  S_SINCE=$(json_num "$_gw" sideSinceMs)
  S_BAD_SINCE=$(json_num "$_gw" troubleSinceMs)
  S_ALERTED=$(json_num "$_gw" alertedAtMs)
  S_REFUSED=$(json_num "$_gw" refusedAtMs)
  S_SILENT=$(json_str "$_gw" silent)
}
put_worker() {
  _pw="{\\"worker\\":\\"$W\\",\\"activeCopies\\":$(csv_json "$S_ACTIVE")"
  if [ -n "$S_DRAIN" ]; then _pw="$_pw,\\"draining\\":\\"$S_DRAIN\\",\\"drainingSinceMs\\":\${S_DRAIN_SINCE:-0}"; fi
  if [ -n "$S_SCALED" ]; then _pw="$_pw,\\"scaledAtMs\\":$S_SCALED"; fi
  if [ -n "$S_LAST" ]; then _pw="$_pw,\\"lastChange\\":\\"$S_LAST\\""; fi
  if [ -n "$S_BACKLOG" ]; then _pw="$_pw,\\"backlog\\":$S_BACKLOG"; fi
  if [ -n "$S_READ_AT" ]; then _pw="$_pw,\\"readAtMs\\":$S_READ_AT"; fi
  if [ -n "$S_SIDE" ] && [ -n "$S_SINCE" ]; then _pw="$_pw,\\"side\\":\\"$S_SIDE\\",\\"sideSinceMs\\":$S_SINCE"; fi
  if [ -n "$S_BAD_SINCE" ]; then _pw="$_pw,\\"troubleSinceMs\\":$S_BAD_SINCE"; fi
  if [ -n "$S_ALERTED" ]; then _pw="$_pw,\\"alertedAtMs\\":$S_ALERTED"; fi
  if [ -n "$S_REFUSED" ]; then _pw="$_pw,\\"refusedAtMs\\":$S_REFUSED"; fi
  if [ -n "$S_SILENT" ]; then _pw="$_pw,\\"silent\\":\\"$S_SILENT\\""; fi
  _pw="$_pw}"
  WORKER_STATES=$(printf '%s\\n' "$WORKER_STATES" | grep -v "^{\\"worker\\":\\"$W\\"," | grep . || true; printf '%s\\n' "$_pw")
}
# Writes the state file with the web copies' part as this run left it, and the run's lease.
save_state() {
  write_state "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$STATE_LEASE_HOLDER" "$STATE_LEASE_EXP" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS" "$WEB_UNREACH_MS"
}
write_active_workers() { # worker, servers
  [ -d "$WORKERS_DIR" ] || mkdir "$WORKERS_DIR"
  _wa_tmp=$(mktemp "$CTRL_DIR/.active-workers.XXXXXX")
  if [ -n "$2" ]; then printf '%s\\n' "$2" | tr ',' '\\n' > "$_wa_tmp"; fi
  chmod 0640 "$_wa_tmp" 2>/dev/null || true
  mv -f "$_wa_tmp" "$WORKERS_DIR/$1"
}
worker_ssh() { # server, command
  _wh=$(printf '%s\\n' "$WORKER_SERVERS" | TARGET="$1" awk '$1 == ENVIRON["TARGET"] { print $2 " " $3; exit }')
  [ -n "$_wh" ] || return 1
  copy_ssh "\${_wh% *}" "\${_wh#* }" "$2"
}
# How many containers of worker $1 run on server $2 (UP), and how the ended ones ended (CODE).
# Fails when the server or Docker doesn't answer. A container of a backlog reading never counts.
worker_on() {
  UP="" CODE=""
  if [ "$2" = app ]; then
    _wo_ids=$(docker ps -aq --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=$1" --filter label=com.docker.compose.oneoff=False 2>/dev/null) || return 1
    _wo_up=0
    for _wo_id in $_wo_ids; do
      _wo_info=$(docker inspect --format '{{.State.Running}} {{.State.ExitCode}}' "$_wo_id" 2>/dev/null) || return 1
      case "$_wo_info" in
        "true "*) _wo_up=$((_wo_up + 1)) ;;
        "false "*[!0-9]* | "false ") return 1 ;;
        "false "*) if [ -z "$CODE" ] || [ "\${_wo_info#false }" -gt "$CODE" ]; then CODE=\${_wo_info#false }; fi ;;
        *) return 1 ;;
      esac
    done
    UP=$_wo_up
  else
    _wo_json=$(worker_ssh "$2" "worker-status $1" 2>/dev/null) || return 1
    case "$_wo_json" in *"\\"worker\\":\\"$1\\""*) ;; *) return 1 ;; esac
    UP=$(json_num "$_wo_json" running)
    CODE=$(json_num "$_wo_json" exitCode)
    case "$UP" in ''|*[!0-9]*) return 1 ;; esac
  fi
}
# Sends worker $1's stop to server $2 and returns: Docker waits the worker's grace period by itself.
# ${COPY_CONTROL_BUSY_EXIT}: a deploy or a hold is at work on that server, which changed nothing.
send_stop() {
  if [ "$2" = app ]; then
    (
      trap '' HUP
      exec 9>&-
      docker compose -p "$APP" -f "$APP_DIR/compose.yaml" stop "$1" </dev/null >/dev/null 2>&1 &
    )
  else
    worker_ssh "$2" "worker-stop $1" >/dev/null 2>&1
  fi
}

WORKER_STATES=""
STATE_DAMAGED=no
if [ -f "$STATE_FILE" ] && ! awk '${STATE_FILE_AWK}' "$STATE_FILE"; then
  # Nothing in it counts. Each worker waits its cooldown from now, as after a change.
  STATE_DAMAGED=yes
  PREV_LAST_SCALE_MS="" PREV_LEASE_HOLDER="" PREV_LEASE_EXPIRES_MS="" PREV_UNREACHABLE_MS="" UPSTREAMS_TRIED_MS=""
  PREV_CPU_HOT_MS="" PREV_CPU_COOL_MS="" PREV_MEM_HOT_MS="" PREV_MEM_COOL_MS=""
  if [ "$WEB" = yes ]; then PREV_LAST_SCALE_MS=$NOW_MS; fi
  WORKER_STATES=$(for _sd_w in $WORKER_NAMES; do printf '{"worker":"%s","activeCopies":[],"scaledAtMs":%s}\\n' "$_sd_w" "$NOW_MS"; done)
  append_action "refused-state" "The controller's own state file (.controllers/autoscale.state.json) was damaged, so OpsCrew started a new one from what runs now, and nothing scales for one cooldown. If this comes back, check the server's disk." "" true "$EXPECTED_RECIPE_SHA"
elif [ -f "$STATE_FILE" ]; then
  WORKER_STATES=$(sed -n 's/^\\({"worker":"[a-z][a-z0-9-]*",.*}\\),*$/\\1/p' "$STATE_FILE")
fi
WEB_UNREACH_MS=""
WEB_ASKED=no
OBSERVED_ACTIVE=""
NEW_CPU_HOT_MS="$PREV_CPU_HOT_MS" NEW_CPU_COOL_MS="$PREV_CPU_COOL_MS"
NEW_MEM_HOT_MS="$PREV_MEM_HOT_MS" NEW_MEM_COOL_MS="$PREV_MEM_COOL_MS"
WORKER_READINGS=""
# Copies that run while their server still has them as stopped: " <worker>:<server>" each.
UNTOLD=""
# Of the servers in $1, those the list of worker $W may name: an untold one stays off it, so the
# next run tells it again, and no deploy takes it for one that knows.
told() {
  _to_out=""
  for _to_s in $(printf '%s' "$1" | tr ',' ' '); do
    case "$UNTOLD " in *" $W:$_to_s "*) ;; *) _to_out="\${_to_out:+$_to_out,}$_to_s" ;; esac
  done
  printf '%s' "$_to_out"
}

observe_worker() {
  get_worker "$1"
  _ow_listed="" _ow_file=no _ow_silent="" _ow_up="" _ow_drain_up=0 _ow_drain_code=""
  if [ -L "$WORKERS_DIR/$W" ]; then echo "autoscale: refusing symlink $WORKERS_DIR/$W" >&2; exit 2; fi
  if [ -f "$WORKERS_DIR/$W" ]; then
    _ow_file=yes
    for _ow_s in $W_SERVERS; do
      if grep -qxF "$_ow_s" "$WORKERS_DIR/$W"; then _ow_listed="\${_ow_listed:+$_ow_listed,}$_ow_s"; fi
    done
  fi
  # A new recipe no longer names the server a stop went to, and with the stop goes what was said of it.
  case " $W_SERVERS " in *" \${S_DRAIN:-app} "*) ;; *) S_DRAIN="" S_DRAIN_SINCE="" S_REFUSED="" ;; esac
${pool ? POOL_WORKER_LOOK : WORKER_LOOK}
  if [ -n "$_ow_silent" ]; then
    # Without a list yet, only what this run saw: servers after the silent one weren't asked.
    if [ "$_ow_file" = yes ]; then S_ACTIVE=$_ow_listed; elif [ -n "$_ow_up" ]; then S_ACTIVE=$_ow_up; fi
    S_SILENT=$_ow_silent
  else
    S_SILENT=""
    # A copy that runs and isn't listed is one of the worker's; its server must know too, for deploys.
    # Without a list yet that is each one: a server may still have it as stopped from an earlier recipe.
    for _ow_s in $(printf '%s' "$_ow_up" | tr ',' ' '); do
      if ${pool ? '[ "$POOL" != yes ] && ' : ""}[ "$_ow_s" != app ] && ! in_csv "$_ow_s" "$_ow_listed"; then
        worker_ssh "$_ow_s" "worker-start $W" >/dev/null 2>&1 || UNTOLD="$UNTOLD $W:$_ow_s"
      fi
    done
    S_ACTIVE=$_ow_up
    if [ -n "$S_DRAIN" ]; then
      if [ "$_ow_drain_up" -eq 0 ]; then
        if ${
          pool
            ? `[ "$_ow_gone" = yes ]; then
          worker_log drained "The server of worker \\"$W\\" on $S_DRAIN is gone, so its stop is over." false
        elif `
            : ""
        }[ "$_ow_drain_code" = 137 ]; then
          worker_log drained "Worker \\"$W\\" on $S_DRAIN was still busy after its grace period (\${W_GRACE}s), so Docker stopped it, as a deploy would." false
        else
          worker_log drained "Worker \\"$W\\" on $S_DRAIN finished its job and stopped." false
        fi
        S_DRAIN="" S_DRAIN_SINCE="" S_REFUSED=""
      elif [ $(( (NOW_MS - \${S_DRAIN_SINCE:-0}) / 1000 )) -gt $(( W_GRACE + ${RESEND_AFTER_SECONDS} )) ]; then
        _ow_code=0
        send_stop "$W" "$S_DRAIN" || _ow_code=$?
        if [ "$_ow_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
          busy_server
        else
          S_DRAIN_SINCE=$NOW_MS
          worker_log refused-state "Worker \\"$W\\" on $S_DRAIN still runs after its stop; it was sent again." true
        fi
      fi
    fi
    _ow_list=$(told "$S_ACTIVE")
    if [ "$_ow_file" = no ] || [ "$_ow_list" != "$_ow_listed" ]; then write_active_workers "$W" "$_ow_list"; fi
  fi

  _ow_value=$(printf '%s' "$READINGS" | TARGET="$W" awk '$1 == ENVIRON["TARGET"] { print $2; exit }')
  if [ -z "$_ow_value" ]; then
    S_BACKLOG="" S_SIDE="" S_SINCE=""
  else
    _ow_side=$(awk -v v="$_ow_value" -v hi="$W_HIGH" -v lo="$W_LOW" 'BEGIN { if (v > hi) print "high"; else if (v < lo) print "low"; else print "between" }')
    if [ "$_ow_side" != "$S_SIDE" ] || [ -z "$S_SINCE" ] || [ "$S_SINCE" -gt "$NOW_MS" ] || [ $(( (NOW_MS - \${S_READ_AT:-0}) / 1000 )) -gt "$READING_GAP_SEC" ]; then
      S_SIDE=$_ow_side S_SINCE=$NOW_MS
    fi
    S_BACKLOG=$_ow_value S_READ_AT=$NOW_MS
  fi

  _ow_trouble=""
  if [ -n "$_ow_silent" ]; then
    _ow_trouble="Worker \\"$W\\" on $_ow_silent doesn't answer, so none of its copies are changed.${pool ? "$POOL_HINT" : ""}"
  elif [ -z "$_ow_value" ]; then
    _ow_trouble="Worker \\"$W\\"'s backlog command failed, ran too long or didn't print one number, so its copies stay as they are."
  fi
  if [ -z "$_ow_trouble" ]; then
    S_BAD_SINCE=""
    S_ALERTED=""
${
  pool
    ? '    # While one of its servers is made or deleted, nothing else changes for it.\n    if [ "$POOL_BUSY" = no ]; then\n  '
    : ""
}    WORKER_READINGS="\${WORKER_READINGS:+$WORKER_READINGS,}\\"$W\\":{\\"value\\":$_ow_value,\\"sustainedSeconds\\":$(( (NOW_MS - S_SINCE) / 1000 ))}"
${pool ? "    fi\n" : ""}  else
    RUN=refused
    S_BAD_SINCE=\${S_BAD_SINCE:-$NOW_MS}
    if ! lately "$S_ALERTED" && [ $(( (NOW_MS - S_BAD_SINCE) / 1000 )) -ge "$W_COOLDOWN" ]; then
      S_ALERTED=$NOW_MS
      worker_log refused-state "$_ow_trouble" true
    fi
  fi
  put_worker
}
for _o_worker in $WORKER_NAMES; do observe_worker "$_o_worker"; done
${pool ? 'if [ "$WEB" != yes ]; then write_wanted; fi\n' : ""}
`;
}

/** The decision request: the web copies' part when they were seen, and every worker's. */
export function workersRequest(pool: boolean): string {
  return `WORKERS_REQ_STATE=""
for _q_worker in $WORKER_NAMES; do
  get_worker "$_q_worker"
  _q="{\\"worker\\":\\"$W\\",\\"activeCopies\\":$(csv_json "$S_ACTIVE")"
  if [ -n "$S_DRAIN" ]; then _q="$_q,\\"draining\\":\\"$S_DRAIN\\""; fi
  if [ -n "$S_SCALED" ]; then _q="$_q,\\"scaledAtMs\\":$S_SCALED"; fi
  if [ -n "$S_LAST" ]; then _q="$_q,\\"lastChange\\":\\"$S_LAST\\""; fi
${
  pool
    ? '  if [ "$POOL" = yes ]; then _q="$_q,\\"available\\":$(names_to_json_array "$(free_of "$WORKER_FREE")")"; fi\n'
    : ""
}  WORKERS_REQ_STATE="\${WORKERS_REQ_STATE:+$WORKERS_REQ_STATE,}$_q}"
done
workers_block() {
  KEY="$1" awk '
    $0 == "    \\"" ENVIRON["KEY"] "\\": {" { b = 1; print "{"; next }
    b && /^    \\}/ { print "}"; exit }
    b { print }
  ' "$RECIPE_FILE"
}
_state_lease=$(printf '{"holder":"%s","expiresAtMs":%s}' "$_esc_state_lh" "$STATE_LEASE_EXP")
WEB_REQ=""
if [ "$WEB_ASKED" = yes ]; then
  WEB_REQ=$(printf '"policy":%s,"state":{"activeStatelessCopies":%s%s,"lease":%s},"metrics":%s,"pricing":%s,' \\
    "$POLICY_JSON" "$OBSERVED_JSON" "$_last_scale_field" "$_state_lease" "$METRICS_JSON" "$PRICING_JSON")
fi
DECISION_REQ=$(printf '{"controller":"autoscale",%s"workers":{"policy":%s,"state":{"lease":%s,"workers":[%s]},"readings":{%s},"costs":%s},"nowMs":%s,"lease":{"holder":"%s","expiresAtMs":%s}}' \\
  "$WEB_REQ" "$(workers_block policy)" "$_state_lease" "$WORKERS_REQ_STATE" "$WORKER_READINGS" "$(workers_block costs)" "$NOW_MS" "$_esc_caller_lh" "$_caller_exp")
`;
}

/** Acts on the decisions for the workers: at most one change, each bound checked again here. */
export function workersAct(pool: boolean): string {
  return `# Workers' decisions: at most one change in a run, checked against the recipe again here.
DECISIONS=$DECISION_OUT
if [ "$(printf '%s\\n' "$DECISIONS" | grep -c '"action":"scale-')" -gt 1 ]; then
  append_action "refused-state" "Decision program asked for more than one change." "" true "$EXPECTED_RECIPE_SHA"
  exit 1
fi

refuse_worker() {
  RUN=refused
  S_REFUSED=$NOW_MS
  worker_log "\${2:-refused-state}" "$1" true
}

# A server where a deploy, a restore or a rotation is at work changed nothing: the worker's record goes
# back to what it was, and the next run asks again. What was refused before is so still.
keep_worker() { K_ACTIVE=$S_ACTIVE K_DRAIN=$S_DRAIN K_DRAIN_SINCE=$S_DRAIN_SINCE K_SCALED=$S_SCALED K_LAST=$S_LAST K_SIDE=$S_SIDE K_SINCE=$S_SINCE; }
back_worker() { S_ACTIVE=$K_ACTIVE S_DRAIN=$K_DRAIN S_DRAIN_SINCE=$K_DRAIN_SINCE S_SCALED=$K_SCALED S_LAST=$K_LAST S_SIDE=$K_SIDE S_SINCE=$K_SINCE; }

start_worker() { # server, reason
  if ! in_csv "$1" "$(printf '%s' "$W_SERVERS" | tr ' ' ',')" || in_csv "$1" "$S_ACTIVE" || [ -n "$S_DRAIN" ] || [ $(( $(count_csv "$S_ACTIVE") + 1 )) -gt "$W_MAX" ]; then
    refuse_worker "Decision asked for a copy of worker \\"$W\\" outside the approved recipe."
    return 0
  fi
${pool ? '  if [ "$1" != app ] && ! pool_claim "$1"; then S_REFUSED=$_d_was; return 0; fi\n' : ""}  # The attempt counts for the cooldown, however it ends; only a busy server's doesn't.
  keep_worker
  S_SCALED=$NOW_MS S_LAST=start S_SIDE="" S_SINCE=""
  put_worker
  save_state
  if [ "$1" = app ]; then
    docker compose -p "$APP" -f "$APP_DIR/compose.yaml" up -d --no-deps --pull never "$W" </dev/null >/dev/null 2>&1 9>&- || { refuse_worker "Starting worker \\"$W\\" on $1 failed."; return 0; }
  else
    _sw_code=0${pool ? ' _sw_said=""' : ""}
${pool ? POOL_WORKER_START : ""}    worker_ssh "$1" "worker-start $W" >/dev/null 2>&1 || _sw_code=$?
${pool ? "    fi\n" : ""}    if [ "$_sw_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then busy_server; back_worker; S_REFUSED=$_d_was; return 0; fi
    if [ "$_sw_code" != 0 ]; then refuse_worker "Starting worker \\"$W\\" on $1 failed${pool ? "${_sw_said:+: $_sw_said}" : ""}."; return 0; fi
  fi
  sleep 5
  if ! worker_on "$W" "$1" || [ "$UP" -eq 0 ]; then
    refuse_worker "Worker \\"$W\\" on $1 stopped right after its start."
    return 0
  fi
  _sw_next=""
  for _sw_s in $W_SERVERS; do
    if [ "$_sw_s" = "$1" ] || in_csv "$_sw_s" "$S_ACTIVE"; then _sw_next="\${_sw_next:+$_sw_next,}$_sw_s"; fi
  done
  S_ACTIVE=$_sw_next
  write_active_workers "$W" "$(told "$S_ACTIVE")"
  worker_log scale-out "\${2:-Started worker $W on $1.}" false
}

stop_worker() { # server, reason
${
  pool
    ? `  # One that is replaced goes also when the recipe keeps that many: the queue asks for another.
  if ! in_csv "$1" "$S_ACTIVE" || [ -n "$S_DRAIN" ] || { [ "$REPLACING" = no ] && { [ "$W_ALLOW" != true ] || [ $(( $(count_csv "$S_ACTIVE") - 1 )) -lt "$W_MIN" ]; }; }; then`
    : `  if [ "$W_ALLOW" != true ] || ! in_csv "$1" "$S_ACTIVE" || [ -n "$S_DRAIN" ] || [ $(( $(count_csv "$S_ACTIVE") - 1 )) -lt "$W_MIN" ]; then`
}
    refuse_worker "Decision asked to stop a copy of worker \\"$W\\" outside the approved recipe."
    return 0
  fi
  keep_worker
  _pw_next=""
  for _pw_s in $(printf '%s' "$S_ACTIVE" | tr ',' ' '); do
    if [ "$_pw_s" != "$1" ]; then _pw_next="\${_pw_next:+$_pw_next,}$_pw_s"; fi
  done
  S_ACTIVE=$_pw_next S_DRAIN=$1 S_DRAIN_SINCE=$NOW_MS S_SCALED=$NOW_MS S_LAST=stop S_SIDE="" S_SINCE=""
  put_worker
  save_state
  write_active_workers "$W" "$(told "$S_ACTIVE")"
  _pw_code=0
  send_stop "$W" "$1" || _pw_code=$?
  if [ "$_pw_code" = 0 ]; then
    worker_log scale-in "\${2:-Stopping worker $W on $1.}" false
  elif [ "$_pw_code" = ${COPY_CONTROL_BUSY_EXIT} ]; then
    busy_server
    back_worker
    S_REFUSED=$_d_was
    write_active_workers "$W" "$(told "$S_ACTIVE")"
  else
    # Nothing says the server took it: the next run sends it again.
    S_DRAIN_SINCE=0
    refuse_worker "Worker \\"$W\\" on $1 didn't take its stop; it is sent again."
  fi
}

still_refused() { S_REFUSED=$_d_was RUN=refused; }
${
  pool
    ? `# A server of worker $W that no copy uses may still be there.
server_left() { case "$WORKER_LEFT" in *" $W "*) return 0 ;; *) return 1 ;; esac; }
${POOL_WORKER_REPLACE}`
    : ""
}# What was refused may be so still: a stop is pending, no reading came, or the queue asks for a copy.
still_due() {
${pool ? "  if server_left; then return 0; fi\n" : ""}  _sd_count=$(count_csv "$S_ACTIVE")
  if [ -n "$S_DRAIN" ] || [ -z "$S_SIDE" ] || [ "$_sd_count" -lt "$W_MIN" ]; then return 0; fi
  if [ "$S_SIDE" = high ] && [ "$_sd_count" -lt "$W_MAX" ]; then return 0; fi
  # Without a copy, any job starts one.
  if [ "$_sd_count" -gt 0 ]; then return 1; fi
  case "$S_BACKLOG" in *[1-9]*) return 0 ;; esac
  return 1
}

for _d_worker in $WORKER_NAMES; do
  get_worker "$_d_worker"
  _d_line=$(printf '%s\\n' "$DECISIONS" | grep -F "\\"worker\\":\\"$W\\"" | head -n 1) || _d_line=""
  _d_reason=$(json_str "$_d_line" reason)
  _d_was=$S_REFUSED
  S_REFUSED=""
${pool ? POOL_WORKER_ACT : ""}  case "$(json_str "$_d_line" action)" in
    noop) if still_due; then S_REFUSED=$_d_was; fi ;;
    # It only puts off an attempt, perhaps one that failed before.
    cooldown) S_REFUSED=$_d_was ;;
    scale-out) start_worker "$(json_str "$_d_line" ensureCopy)" "$_d_reason" ;;
    scale-in) stop_worker "$(json_str "$_d_line" removeCopy)" "$_d_reason" ;;
    refused-budget) if lately "$_d_was"; then still_refused; else refuse_worker "$_d_reason" refused-budget; fi ;;
    refused-state) if lately "$_d_was"; then still_refused; else refuse_worker "$_d_reason"; fi ;;
    *) if lately "$_d_was"; then still_refused; else refuse_worker "Decision program gave no valid answer for worker \\"$W\\"."; fi ;;
  esac
  put_worker
done

# The newest line of actions.log says whether an alert is open (ADR 0042 D9), so a worker still held
# back is said again after another line. The alert closes once no worker is held back and its own has no
# stop pending, also when the run that saw it recover was cut off. The web copies' decision closes theirs.
settle_alerts() {
  case "$(newest_action)" in ${ALERT_LINE}) _sa_open=yes ;; *) _sa_open=no ;; esac
  for _sa_worker in $WORKER_NAMES; do
    get_worker "$_sa_worker"
    if [ -n "$S_ALERTED$S_REFUSED" ]; then
      if [ "$_sa_open" = no ]; then
        worker_log refused-state "Worker \\"$W\\" is still held back, as said before." true
      fi
      return 0
    fi
  done
  if ! alert_open; then return 0; fi
  if scaled_worker "$ALERT_WORKER"; then
    get_worker "$ALERT_WORKER"
    if [ -z "$S_DRAIN" ]${pool ? " && ! server_left" : ""}; then worker_log resumed "Worker \\"$W\\" can be scaled again." false; fi
  elif [ "$WEB" = no ] || [ -n "$ALERT_WORKER" ]; then
    close_alert
  fi
}

if [ "$WEB_ASKED" = no ]; then
  if [ "$OWNED_LEASE" = yes ]; then STATE_LEASE_HOLDER="" STATE_LEASE_EXP=""; fi
  save_state
  settle_alerts
  exit 0
fi

DECISION_OUT=$(printf '%s\\n' "$DECISIONS" | grep -vF '"worker":"' | head -n 1) || DECISION_OUT=""
# The web copies' own decision, exactly as for an app without scaled workers.
set +e
(
trap 'printf "%s\\n" "$RUN" > "$BACKLOG_FILE.run"' EXIT
set -e
`;
}

/** Ends the web copies' part that {@link workersAct} opened. */
export const WORKERS_END = `
)
_web_code=$?
set -e
read -r RUN < "$BACKLOG_FILE.run" || true
settle_alerts
exit "$_web_code"
`;
