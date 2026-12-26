// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The program on `app` that keeps the copies on created servers on the release and the settings `app`
 * runs (feature 100, T10020; ADR 0042, amendment of 2026-12-23, points 6, 10 and 11). A deploy, a
 * rotation and a rollback only change `.controllers/created` on `app`; this compares what each copy
 * was last healthy on with it, brings the ones that differ up to date in place, one at a time, and
 * takes those it can't bring out of the traffic, or ends their jobs.
 *
 * - The deploy's last step and a rotation run `bring-all`.
 * - The scaling controller runs `round` in every run, before it takes the app's lock: what was cut
 *   off goes on there, a copy about to start gets its image and files, and `.controllers/created.round`
 *   says what became of each server. `start` then starts one, under the app's lock.
 * - `opscrew stop` runs `stop-all`, and `round` does the same while the app is stopped. While
 *   anything holds the app it does nothing: a promotion marks an app as stopped that runs.
 * - Root runs `tunnel` before each controller run: a server only counts as silent while the private
 *   network of `app` itself works.
 *
 * Settings and images go through ssh's stdin only, and nothing it prints or writes holds a value.
 */
import { APP_WAITS_FNS, sha256Hex } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import { BOOT_ID_SH } from "./controller-run";
import { COPY_CONTROL_BUSY_EXIT, COPY_CONTROL_PRIVATE_KEY_REL } from "./copy-control";
import { CREATED_COPY_FAILED_EXIT } from "./created-copy";
import { POOL_SLOTS_FILE, POOL_WANTED_FILE, SLOTS_AWK, WANTED_AWK } from "./pool-files";

export const CREATED_COPIES_VERSION = 1;

/** Root's, mode 0755, installed with the pool (`CREATED_COPIES_PROGRAM` in iac-templates). */
export const CREATED_COPIES_SCRIPT = "/usr/local/lib/opscrew/created-copies.sh";

/** In `.controllers`, root's: each server the pool may have, with what it runs and its first-boot file. */
export const CREATED_SLOTS_FILE = "created.slots";
/** In `.controllers`: what `round` found of each server. */
export const CREATED_ROUND_FILE = "created.round";
/**
 * In `.controllers`: there while the front proxy may have another list than `active-copies`, because
 * whoever wrote that was cut off before it told the proxy, or the proxy couldn't be told.
 */
export const FRONT_DUE_FILE = "front.due";
/** In `.controllers`, one file per server's id: the host key it answered with first. */
export const CREATED_HOSTS_DIR = "created.hosts";

/** Where root says whether the private network of an app's server works; empty after a restart. */
export const TUNNEL_DIR = "/run/opscrew/tunnel";

/**
 * What the controller gives one `round`, and one copy at most; with the plan's
 * `deploy.healthTimeoutSeconds` in the recipe, the program gives both, and `bring-all`, that much more
 * (#621).
 */
export const CREATED_ROUND_SEC = 600;
const COPY_SEC = 600;
/** A copy on another release whose server is silent this long is given up (point 6). */
const SILENT_SEC = 180;
/** The same when nobody could tell that the network of `app` itself works, as every other one is silent too. */
const ALONE_SEC = 1800;
/**
 * A handshake older than this says nothing: WireGuard makes one about every two minutes while it is
 * used. Never more than {@link SILENT_SEC}.
 */
const FRESH_SEC = 180;
/** How long `stop-all` waits for another run that is at a server's copy. */
const STOP_WAIT_SEC = 60;
/** A front proxy that couldn't be told is tried again after this long: it may ask for certificates. */
const RETRY_SEC = 300;

/** When `app` gives a silent server up, as the end of a sentence for the user. */
export const CREATED_GIVEN_UP_TEXT = `once it was silent for ${SILENT_SEC / 60} minutes, or for ${ALONE_SEC / 60} when there are others made on demand and none of them answers either`;
/** What `stop-all` says of a copy that hasn't stopped yet, after its service and its server's name. */
export const CREATED_ENDING_TEXT = "still finishes what it was doing";

/** What `start` ends with while the copy's image or files aren't on its server yet. */
export const CREATED_NOT_PREPARED_EXIT = 3;

/** One server the pool may have. */
export interface CreatedSlot {
  name: string;
  address: string;
  /** `app`, or a worker's name. */
  service: string;
  /** Which first-boot file makes it: {@link createdBootId}. */
  boot: string;
}

/** The text of {@link CREATED_SLOTS_FILE}. */
export function createdSlotsText(slots: readonly CreatedSlot[]): string {
  const lines = slots.map((s) => `${s.name} ${s.address} ${s.service} ${s.boot}\n`);
  return `created 1\n${lines.join("")}end\n`;
}

/**
 * What `round` says of a server that is there:
 * - `current`: it runs what it should. `old`: so too, but it was made by an earlier first-boot file.
 * - `stopped`: no copy runs there. `ending`: a worker finishes its last job.
 * - `out`: it runs something else and couldn't be brought up to date, so it gets no traffic or jobs.
 * - `busy`: something else is at work there. `silent`: it doesn't answer.
 * - `gone`: the controller gives it up: silent for {@link SILENT_SEC} without the current release (for
 *   {@link ALONE_SEC} when nobody could tell that `app`'s own network works), or stopped and made by an
 *   earlier first-boot file.
 */
export type CreatedVerdict =
  | "current"
  | "old"
  | "stopped"
  | "ending"
  | "out"
  | "busy"
  | "silent"
  | "gone";

/** What the deploy uploads in place of the server's name and address (`CREATED_SERVER_*` in iac-templates). */
const FILL_IN = { name: "@@OPSCREW_SERVER@@", address: "@@OPSCREW_ADDRESS@@" } as const;

/** What {@link TUNNEL_AWK} exits with when nobody could tell. */
const ALONE_EXIT = 3;
/**
 * Whether `app`'s private network works, so that a server which doesn't answer is at fault itself:
 * - 0: another server or a computer of the user's made a handshake less than {@link FRESH_SEC} ago, or
 *   there is no other server and the interface is up. As a server is given up only after
 *   {@link SILENT_SEC}, such a handshake is always one from after it went silent.
 * - {@link ALONE_EXIT}: the interface is up, and the only others are created servers that are silent too.
 *   They may all have died, so each is given up after {@link ALONE_SEC}.
 * - 1: it doesn't, or nothing says so: it is down, or a kept server's link has no fresh handshake.
 * Input: root's {@link TUNNEL_DIR} file; `slots` names the addresses of the servers the pool may have,
 * `there` those of the ones it has.
 */
const TUNNEL_AWK = `
  function has(list, one) { return index(" " list " ", " " one " ") > 0 }
  NR == 1 { if ($1 != "tunnel" || $2 != 1 || $4 != "up" || now - $3 > ${FRESH_SEC} || $3 > now) bad = 1; next }
  $0 == "end" { whole = 1; next }
  $1 == self || (has(slots, $1) && !has(there, $1)) { next }
  $3 == "kept" { kept = 1 }
  $2 + 0 > newest { newest = $2 + 0 }
  END {
    if (bad || !whole || newest > now) exit 1
    if (newest > 0 && now - newest < ${FRESH_SEC}) exit 0
    if (kept) exit 1
    n = split(there, one, " ")
    for (i = 1; i <= n; i++) if (one[i] != self) exit ${ALONE_EXIT}
  }
`;

const HEAD = `#!/bin/sh
# opscrew-created-copies version ${CREATED_COPIES_VERSION}
# Managed by OpsCrew: keeps the copies on the servers its pool created on the release and the settings
# this server runs (ADR 0042).
#   <app> bring-all [<seconds>]  after a deploy or a rotation: one copy after the other, in place
#   <app> round [<seconds>]      the scaling controller's, in every run
#   <app> start <server>         the scaling controller's, under the app's lock
#   <app> stop-all [<service>]   stops them all, or that service's, and lets their servers go
#   <app> tunnel <interface>     root's: whether the private network here works
# It never prints or logs a setting: files and images go through ssh's stdin only.
set -eu
umask 077
LC_ALL=C
export LC_ALL
trap "" PIPE

APP=\${1:-}
VERB=\${2:-}
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
TUNNEL_FILE="\${OPSCREW_TUNNEL_DIR:-${TUNNEL_DIR}}/$APP"
case "$APP" in "" | -* | *[!a-z0-9-]*) echo "created-copies: invalid app" >&2; exit 2 ;; esac

# Root's part: when the interface is up, each peer's address there and its last handshake. No key.
# Only a link between kept servers has a keepalive here: its handshakes never get old while it works.
if [ "$VERB" = tunnel ]; then
  case "\${3:-}" in "" | -* | *[!A-Za-z0-9_-]*) echo "created-copies: invalid interface" >&2; exit 2 ;; esac
  umask 022
  mkdir -p "\${TUNNEL_FILE%/*}"
  _t_up=down _t_peers=""
  if [ "$(cat "\${OPSCREW_NET_DIR:-/sys/class/net}/$3/operstate" 2>/dev/null)" != down ] && _t_ips=$(wg show "$3" allowed-ips 2>/dev/null) && _t_kept=$(wg show "$3" persistent-keepalive 2>/dev/null) && _t_times=$(wg show "$3" latest-handshakes 2>/dev/null); then
    _t_up=up
    _t_peers=$(printf 'ips\\n%s\\nkept\\n%s\\ntimes\\n%s\\n' "$_t_ips" "$_t_kept" "$_t_times" | awk '
      $0 == "ips" || $0 == "kept" || $0 == "times" { part = $0; next }
      part == "ips" && NF > 1 { sub(/\\/.*$/, "", $2); ip[$1] = $2 }
      part == "kept" && $2 ~ /^[0-9]+$/ { kept[$1] = 1 }
      part == "times" && ($1 in ip) && $2 ~ /^[0-9]+$/ { print ip[$1] " " $2 " " (($1 in kept) ? "kept" : "-") }')
  fi
  printf '%s\\n' "tunnel 1 $(date -u +%s) $_t_up
\${_t_peers:+$_t_peers
}end" > "$TUNNEL_FILE.new"
  mv -f "$TUNNEL_FILE.new" "$TUNNEL_FILE"
  exit 0
fi

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
SET_DIR="$CTRL_DIR/created"
TABLE="$CTRL_DIR/${CREATED_SLOTS_FILE}"
SLOTS_FILE="$CTRL_DIR/${POOL_SLOTS_FILE}"
WANTED_FILE="$CTRL_DIR/${POOL_WANTED_FILE}"
ACTIVE_FILE="$CTRL_DIR/active-copies"
SEEN_DIR="$CTRL_DIR/created.seen"
HOSTS_DIR="$CTRL_DIR/${CREATED_HOSTS_DIR}"
ROUND_FILE="$CTRL_DIR/${CREATED_ROUND_FILE}"
TRIED_FILE="$CTRL_DIR/created.tried"
FRONT_FILE="$CTRL_DIR/${FRONT_DUE_FILE}"
COPY_KEY="$APP_DIR/${COPY_CONTROL_PRIVATE_KEY_REL}"
for _p in "$APP_DIR" "$CTRL_DIR" "$SET_DIR" "$TABLE" "$SLOTS_FILE" "$WANTED_FILE" "$ACTIVE_FILE" "$SEEN_DIR" "$HOSTS_DIR" "$ROUND_FILE" "$TRIED_FILE" "$FRONT_FILE" "$COPY_KEY" "$APP_DIR/.start.lock"; do
  if [ -L "$_p" ]; then echo "created-copies: refusing symlink $_p" >&2; exit 2; fi
done
# Without its table there is no pool.
if [ ! -f "$TABLE" ]; then exit 0; fi
mkdir -p "$SEEN_DIR" "$HOSTS_DIR"

# Which start of app this is, as the pool's two files name it.
${BOOT_ID_SH}
APP_BOOT=$BOOT
clock() { date -u +%s; }
START=$(clock)
LIMIT=\${3:-${CREATED_ROUND_SEC}}
case "$LIMIT" in *[!0-9]*) LIMIT=${COPY_SEC} ;; esac
# A slow app's copies get the plan's deploy.healthTimeoutSeconds on top, which the recipe has then.
SLOW=$(sed -n 's/.*"healthTimeoutSeconds"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p' "$CTRL_DIR/autoscale.json" 2>/dev/null | head -n 1)
COPY_LIMIT=$((${COPY_SEC} + \${SLOW:-0}))
LIMIT=$((LIMIT + \${SLOW:-0}))
left() { # the seconds left for all of them, at most what one copy may take
  _l=$((START + LIMIT - $(clock)))
  if [ "$_l" -gt "$COPY_LIMIT" ]; then _l=$COPY_LIMIT; fi
  if [ "$_l" -lt 1 ]; then _l=1; fi
  printf '%s' "$_l"
}

${APP_WAITS_FNS}
# A rotation and a promotion hold the app and bring the copies themselves. A promotion's hold has the
# stopped marker too, for the controllers, while the app runs: "runs" says so. For everyone else the
# marker beside a hold says nothing, so an app is stopped on purpose only without one. A hold comes
# before its marker and goes after it, so the marker that is still there after the look at the hold
# isn't a promotion's. A closed app (opscrew maintenance on) is stopped for each of them.
stopped() {
  if app_closed "$APP_DIR"; then return 0; fi
  case "\${OPSCREW_CREATED_HELD:-}" in
    runs) return 1 ;;
    1) app_stopped "$APP_DIR" ;;
    *) app_stopped "$APP_DIR" && ! app_held "$APP_DIR" && app_stopped "$APP_DIR" ;;
  esac
}
waits() {
  if stopped || data_locked "$APP_DIR" "$APP"; then return 0; fi
  case "\${OPSCREW_CREATED_HELD:-}" in 1 | runs) return 1 ;; esac
  app_held "$APP_DIR"
}
hex64() {
  case "$1" in "" | *[!0-9a-f]*) return 1 ;; esac
  [ "\${#1}" -eq 64 ]
}
`;

/** What each server should run, how it is asked, and how it gets it. */
const SERVERS = `
# Every server the pool may have: name, address, service, first-boot file, state, id and what the
# controller said of it ("-": nothing, "?": its file can't be read). Fails without a record.
rows() {
  _r_slots=$(awk -v boot="$APP_BOOT" '${SLOTS_AWK}' "$SLOTS_FILE" 2>/dev/null) || return 1
  _r_none=-
  _r_words=$(awk -v boot="$APP_BOOT" '${WANTED_AWK}' "$WANTED_FILE" 2>/dev/null) || { _r_words=""; _r_none="?"; }
  { printf 'slots\\n%s\\nwords\\n%s\\ntable\\n' "$_r_slots" "$_r_words"; cat "$TABLE"; } | awk -v none="$_r_none" '
    $0 == "slots" || $0 == "words" || $0 == "table" { part = $0; next }
    part == "slots" && NF == 3 { state[$1] = $2; id[$1] = $3; next }
    part == "words" && NF > 1 { word[$1] = $2; next }
    part == "table" && NF == 4 { print $0, (($1 in state) ? state[$1] " " id[$1] : "none -"), (($1 in word) ? word[$1] : none) }
  '
}
row() { # its line, with what became of it once that is known
  IFS=' ' read -r NAME ADDRESS SERVICE SLOT_BOOT STATE ID WORD V WHY <<EOL
$1
EOL
}
# A folder is moved in one piece, so what a script finds in the one it is in belongs together.
stamp_here() { # service; what its copy should run, as one SHA-256
  [ -f image ] || return 1
  _s_files="image $1.compose.yaml $1.start.sh app.env"
  if grep -q 'worker\\.db\\.env' "$1.compose.yaml" 2>/dev/null; then _s_files="$_s_files worker.db.env"; fi
  _s_sums=$(sha256sum $_s_files 2>/dev/null) || return 1
  printf '%s\\n' "$_s_sums" | sha256sum | cut -d ' ' -f 1
}
want() { # of the row: STAMP, REF and IMAGE, all empty while this server runs no release
  WANT="" REF="" IMAGE=""
  _w=$( (cd "$SET_DIR" && stamp_here "$SERVICE" && head -n 1 image) 2>/dev/null) || return 0
  REF=$(printf '%s\\n' "$_w" | sed -n 2p)
  hex64 "\${REF##*@sha256:}" || { REF=""; return 0; }
  WANT=$(printf '%s\\n' "$_w" | sed -n 1p)
  IMAGE="localhost/opscrew/$APP-$NAME:\${REF##*@sha256:}"
}

# The host key that a server answers with first is its own: only it has the tunnel's key.
server() { # seconds, command
  timeout -k 5 "$1" ssh -i "$COPY_KEY" -o BatchMode=yes -o IdentitiesOnly=yes \\
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$HOSTS_DIR/$ID" \\
    -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=6 \\
    "deploy@$ADDRESS" "$2" 2>/dev/null
}
# What it says of itself: BOOT, STAMP, RUNS and HERE. Fails when that isn't an answer.
about() {
  BOOT="" STAMP="" RUNS="" HERE=""
  _a=$(server 30 "about\${IMAGE:+ $IMAGE}" < /dev/null) || return 1
  IFS=' ' read -r _a_1 _a_2 BOOT STAMP RUNS HERE _a_rest <<EOL
$_a
EOL
  case "$_a_1 $_a_2 $RUNS$_a_rest" in "created 1 running" | "created 1 ending" | "created 1 stopped") ;; *) return 1 ;; esac
}
# What was last known of the server with this id: the first-boot file, the stamp, and, while it is
# silent, the last time that nothing said the network here works, and the last time that anything could.
seen() {
  S_BOOT=- S_STAMP=- S_SINCE=- S_ALONE=-
  if [ -f "$SEEN_DIR/$NAME" ]; then
    IFS=' ' read -r _se_id _se_boot _se_stamp _se_since _se_alone < "$SEEN_DIR/$NAME" || true
    if [ "\${_se_id:-}" = "$ID" ]; then S_BOOT=\${_se_boot:--} S_STAMP=\${_se_stamp:--} S_SINCE=\${_se_since:--} S_ALONE=\${_se_alone:--}; fi
  fi
}
note() { # first-boot file, stamp, and the two times of a silent one; two runs may be at it
  _no=$(mktemp "$SEEN_DIR/.$NAME.XXXXXX")
  printf '%s %s %s %s\\n' "$ID" "$1" "$2" "$3\${4:+ $4}" > "$_no"
  mv -f "$_no" "$SEEN_DIR/$NAME"
}

# Sends the image by a name of the server's own, which no registry answers for.
send_image() {
  docker tag "$REF" "$IMAGE" >/dev/null 2>&1 || return 1
  _si=0
  docker save "$IMAGE" 2>/dev/null | server "$(left)" load >/dev/null || _si=1
  docker rmi "$IMAGE" >/dev/null 2>&1 || true
  return "$_si"
}
# Sends the files with the server's name and address in them. printf is the shell's own, so no value
# is ever an argument. A set that changed in between is cut off, which the server refuses.
files() {
  cd "$SET_DIR" || return 1
  [ "$(stamp_here "$SERVICE")" = "$WANT" ] || return 1
  for _f in $_s_names; do
    case "$_f" in
      *.compose.yaml) _f_as=compose.yaml ;;
      *.start.sh) _f_as=start.sh ;;
      *) _f_as=$_f ;;
    esac
    _f_text=$(sed -e "s/${FILL_IN.name}/$NAME/g" -e "s/${FILL_IN.address}/$ADDRESS/g" "$_f" | base64 | tr -d '\\n') || return 1
    printf '%s %s\\n' "$_f_as" "$_f_text"
  done
  echo end
}
send_files() {
  _s_names="$SERVICE.compose.yaml $SERVICE.start.sh app.env"
  if grep -q 'worker\\.db\\.env' "$SET_DIR/$SERVICE.compose.yaml" 2>/dev/null; then _s_names="$_s_names worker.db.env"; fi
  (files) | server 60 "put $WANT" >/dev/null
}
# Has it run them: keep, for a copy that runs, or start. WHY is OpsCrew's own words, or empty. Ends
# with 5 when keep found nothing that runs.
use() {
  WHY="" _u=0
  _u_said=$(server "$(left)" "use $WANT $IMAGE $1" < /dev/null) || _u=$?
  case "$_u" in
    0) if [ "$1" = keep ] && [ "\${_u_said#*'"action":"none"'}" != "$_u_said" ]; then return 5; fi
      note "$BOOT" "$WANT" - ;;
    ${COPY_CONTROL_BUSY_EXIT} | 3) ;;
    ${CREATED_COPY_FAILED_EXIT})
      note "$BOOT" - -
      WHY=$(printf '%s' "$_u_said" | tail -n 1 | tr -cd '[:print:]' | cut -c 1-300) ;;
    *) note "$BOOT" - - ;;
  esac
  return "$_u"
}
`;

/** What becomes of a server: looked at, brought, taken out of use, or given up. */
const VERDICTS = `
# The controller's own files say so while the pool is taken away.
removing() { case "$(head -n 1 "$WANTED_FILE" 2>/dev/null)" in "remove 1" | "remove 1 "*) return 0 ;; *) return 1 ;; esac; }
lock_app() { exec 9>"$APP_DIR/.start.lock"; if ! flock -w 120 9; then exec 9>&-; return 1; fi; }
# pool.wanted with the lines in $1, in one piece. Under the app's lock.
write_wanted() {
  _ww=$(mktemp "$CTRL_DIR/.pool-wanted.XXXXXX")
  printf '%s\\n' "wanted 1 $APP_BOOT
$1
end" | awk 'NF' > "$_ww"
  chmod 0640 "$_ww"
  mv -f "$_ww" "$WANTED_FILE"
}
# The pool's program deletes a server that pool.wanted doesn't name, after it wrote in pool.slots that
# it leaves. So the row's name is there before its copy starts again, and the record is read after
# that. The lock is the controller's too: it writes that file with what it saw before. Without a whole
# file from this start the program deletes nothing, and the controller writes the first one. Ends with
# 2 for a server that goes, and with 1 when it can't tell.
claim() {
  lock_app || return 1
  if removing; then exec 9>&-; return 2; fi
  _cl_word=used
  if _cl=$(awk -v boot="$APP_BOOT" '${WANTED_AWK}' "$WANTED_FILE" 2>/dev/null); then
    _cl_word=$(printf '%s\\n' "$_cl" | awk -v name="$NAME" '$1 == name { print $2 }')
    if [ -z "$_cl_word" ]; then write_wanted "$_cl
$NAME used"; fi
  fi
  exec 9>&-
  if [ "$_cl_word" = failed ]; then return 2; fi
  _cl=$(awk -v boot="$APP_BOOT" '${SLOTS_AWK}' "$SLOTS_FILE" 2>/dev/null) || return 1
  case "$(printf '%s\\n' "$_cl" | awk -v name="$NAME" '$1 == name { print $2 " " $3 }')" in
    "ready $ID" | "spare $ID" | "down $ID") return 0 ;;
    *) return 2 ;;
  esac
}
active_has() { [ -f "$ACTIVE_FILE" ] && grep -qxF "$1" "$ACTIVE_FILE"; }
# The front proxy is told after it. Until it was, the mark says that it may have another list.
write_active() {
  _wa=$(mktemp "$CTRL_DIR/.active-copies.XXXXXX")
  awk 'NF' > "$_wa"
  if [ -f "$ACTIVE_FILE" ] && [ "$(cat "$_wa")" = "$(cat "$ACTIVE_FILE")" ]; then rm -f "\${_wa:?}"; return 0; fi
  : > "$FRONT_FILE"
  chmod 0640 "$_wa"
  mv -f "$_wa" "$ACTIVE_FILE"
}
tell_front() {
  if OPSCREW_CONTROLLER_LOCKED=1 sh "$CTRL_DIR/start.sh" upstreams >/dev/null 2>&1 9>&-; then
    rm -f "\${FRONT_FILE:?}" "\${TRIED_FILE:?}"
    return 0
  fi
  clock > "$TRIED_FILE"
  return 1
}
tried_lately() {
  _tl=$(cat "$TRIED_FILE" 2>/dev/null) || return 1
  case "$_tl" in "" | *[!0-9]*) return 1 ;; esac
  _tl=$(($(clock) - _tl))
  [ "$_tl" -ge 0 ] && [ "$_tl" -lt ${RETRY_SEC} ]
}
# Tells the front proxy the list that an earlier run wrote.
front_due() {
  if [ ! -f "$FRONT_FILE" ] || tried_lately; then return 0; fi
  lock_app || return 0
  _fd=0
  if [ -f "$FRONT_FILE" ] && ! waits; then tell_front || _fd=1; fi
  exec 9>&-
  return "$_fd"
}
# No more requests go to the web copies in $1. Fails when the front proxy couldn't be told, and then
# its list stays as it was, for the next try.
take_out() {
  _to=" "
  for _to_name in $1; do if active_has "$_to_name"; then _to="$_to$_to_name "; fi; done
  [ "$_to" != " " ] || return 0
  if [ "$VERB" = round ] && tried_lately; then return 1; fi
  lock_app || return 1
  _to_was=$(cat "$ACTIVE_FILE")
  printf '%s\\n' "$_to_was" | awk -v out="$_to" 'index(out, " " $0 " ") == 0' | write_active
  _to_code=0
  if ! tell_front; then _to_code=1; printf '%s\\n' "$_to_was" | write_active; fi
  exec 9>&-
  return "$_to_code"
}
put_in() { # names; they serve again, but for those whose servers were let go meanwhile
  lock_app || return 1
  _pi_names=$1
  if removing; then
    _pi_names=""
  elif _pi_words=$(awk -v boot="$APP_BOOT" '${WANTED_AWK}' "$WANTED_FILE" 2>/dev/null); then
    _pi_names=$(printf '%s\\n' "$_pi_words" | awk -v names=" $1 " 'NF && $2 != "failed" && index(names, " " $1 " ") { print $1 }')
  fi
  if [ -z "$_pi_names" ]; then exec 9>&-; return 0; fi
  _pi_was=$(cat "$ACTIVE_FILE" 2>/dev/null) || _pi_was=""
  printf '%s\\n' "$_pi_was" $_pi_names | awk '!seen[$0]++' | write_active
  _pi_code=0
  if ! tell_front; then _pi_code=1; printf '%s\\n' "$_pi_was" | write_active; fi
  exec 9>&-
  return "$_pi_code"
}

tunnel_works() { # as the exit codes of the awk say
  [ -f "$TUNNEL_FILE" ] || return 1
  awk -v now="$(clock)" -v self="$ADDRESS" -v slots="$SLOT_ADDRESSES" -v there="$THERE" '${TUNNEL_AWK}' "$TUNNEL_FILE"
}
# The row's server doesn't answer. One that was last on what it should run, and made by today's
# first-boot file, is silent and stays: its copy may well serve. Another one is mute: it gets no
# traffic, and once it has been so for ${SILENT_SEC} seconds while the network here works, it is gone. When
# nobody can tell that, because every other created server is silent too, it is gone after ${ALONE_SEC}.
judge_silent() {
  seen
  if [ -n "$WANT" ] && [ "$S_STAMP" = "$WANT" ] && [ "$S_BOOT" = "$SLOT_BOOT" ]; then
    V=silent
    note "$S_BOOT" "$S_STAMP" -
    return 0
  fi
  V=mute
  _js_now=$(clock) _js_code=0
  tunnel_works || _js_code=$?
  # A first look, and a clock that was set back, count from now.
  case "$S_SINCE" in "" | *[!0-9]*) S_SINCE=$_js_now ;; esac
  case "$S_ALONE" in "" | *[!0-9]*) S_ALONE=$_js_now ;; esac
  if [ "$_js_code" != 0 ] || [ "$S_SINCE" -gt "$_js_now" ]; then S_SINCE=$_js_now; fi
  if [ "$_js_code" != ${ALONE_EXIT} ] || [ "$S_ALONE" -gt "$_js_now" ]; then S_ALONE=$_js_now; fi
  if [ $((_js_now - S_SINCE)) -ge ${SILENT_SEC} ] || [ $((_js_now - S_ALONE)) -ge ${ALONE_SEC} ]; then V=gone; fi
  note "$S_BOOT" "$S_STAMP" "$S_SINCE" "$S_ALONE"
}

# Whether the row's server may have a copy. One the controller saw stopped, or never used, has none.
in_use() {
  case "$ID" in "" | - | .* | *[!A-Za-z0-9._-]*) return 1 ;; esac
  case "$STATE:$WORD" in
    *:failed) return 1 ;;
    ready:- | spare:- | down:-) active_has "$NAME" ;;
    ready:* | spare:* | down:*) return 0 ;;
    *) return 1 ;;
  esac
}
# It serves on, but no other copy starts on a server that an earlier first-boot file made.
aged() { if [ "$BOOT" != "$SLOT_BOOT" ]; then case "$V" in current) V=old ;; stopped) V=gone ;; esac; fi; }
LOOKED=""
keep_row() {
  LOOKED="$LOOKED$NAME $ADDRESS $SERVICE $SLOT_BOOT $STATE $ID $WORD $V $WHY
"
}
look_all() {
  while IFS= read -r _la; do
    row "$_la"
    if [ -z "$NAME" ] || ! in_use; then continue; fi
    want
    WHY=""
    if about; then
      note "$BOOT" "$STAMP" -
      V=$RUNS
      if [ "$V" = running ]; then V=stale; if [ -n "$WANT" ] && [ "$STAMP" = "$WANT" ]; then V=current; fi; fi
      aged
    else
      judge_silent
    fi
    keep_row
  done <<EOL
$ROWS
EOL
}

# Too little time is left to start a copy again: what cuts it off leaves nobody knowing what runs there.
time_over() {
  [ $((START + LIMIT - $(clock))) -lt 20 ] || return 1
  WHY="there was no time left for it."
}
lock_copy() { # one at a time for each server; the controller doesn't wait
  exec 7>"$CTRL_DIR/.created-$NAME.lock"
  case "$VERB" in
    bring-all) flock -w "$(left)" 7 ;;
    stop-all) flock -w ${STOP_WAIT_SEC} 7 ;;
    *) flock -n 7 ;;
  esac
}
# The row's copy runs something else: brings it up to date in place, or says why not.
bring_one() {
  V=out WHY=""
  if time_over; then return 0; fi
  if ! lock_copy; then V=busy; return 0; fi
  # Another run may have been at it until now.
  want
  if [ -z "$WANT" ]; then WHY="this server has no release for it."; return 0; fi
  if ! about; then WHY="its server stopped answering."; return 0; fi
  if [ "$RUNS" != running ]; then V=$RUNS; aged; return 0; fi
  if [ "$STAMP" = "$WANT" ]; then V=current; aged; return 0; fi
  if waits; then V=busy; return 0; fi
  if [ "$HERE" != yes ] && ! send_image; then WHY="the image didn't get there."; return 0; fi
  if ! send_files; then WHY="its files didn't get there."; return 0; fi
  # A large image can take all of it. It is there for the next run then.
  if time_over; then return 0; fi
  _bo=0
  claim || _bo=$?
  case "$_bo" in
    0) ;;
    2) WHY="its server is about to be deleted."; return 0 ;;
    *) V=busy; return 0 ;;
  esac
  # What came in between stops every copy, or gives this one another release.
  if waits; then V=busy; return 0; fi
  _bo=0
  use keep || _bo=$?
  case "$_bo" in
    0) V=current BROUGHT="$BROUGHT $NAME "; aged ;;
    5) V=stopped; aged ;;
    ${COPY_CONTROL_BUSY_EXIT}) V=busy ;;
    3) WHY="its files didn't get there." ;;
    ${CREATED_COPY_FAILED_EXIT}) WHY=\${WHY:-"it didn't start."} ;;
    *) WHY="its server stopped answering." ;;
  esac
}
bring_stale() {
  _bs=$LOOKED LOOKED=""
  while IFS= read -r _bs_row; do
    [ -n "$_bs_row" ] || continue
    row "$_bs_row"
    if [ "$V" = stale ]; then bring_one; exec 7>&-; fi
    keep_row
  done <<EOL
$_bs
EOL
}
# What couldn't be brought gets no traffic, or ends its jobs.
settle() {
  _st=$LOOKED LOOKED="" _st_web=""
  while IFS= read -r _st_row; do
    row "$_st_row"
    case "$SERVICE:$V" in app:out | app:mute | app:gone) _st_web="$_st_web $NAME" ;; esac
  done <<EOL
$_st
EOL
  _st_told=yes
  take_out "$_st_web" || _st_told=no
  while IFS= read -r _st_row; do
    [ -n "$_st_row" ] || continue
    row "$_st_row"
    case "$SERVICE:$V" in
      app:out | app:mute | app:gone) if [ "$_st_told" = no ] && active_has "$NAME"; then WHY="\${WHY:+$WHY }The front proxy couldn't be told, so it may still send requests there."; fi ;;
      *:out) server 60 "worker-stop $SERVICE" < /dev/null >/dev/null || true ;;
    esac
    keep_row
  done <<EOL
$_st
EOL
}
`;

const VERBS = `
# The app is stopped on purpose, so nothing may run on them: what still does is told to stop, and a
# server without a copy is let go. The controller doesn't look while the app is stopped.
stop_all() {
  _sa_free=" " _sa_failed=" "
  while IFS= read -r _sa_row; do
    row "$_sa_row"
    if [ -z "$NAME" ] || ! in_use || [ "$SERVICE" != "\${ONLY:-$SERVICE}" ]; then continue; fi
    WANT="" IMAGE="" WHY=""
    # A copy that is brought along is between two containers, which looks like a stopped one.
    if ! lock_copy; then
      if [ "$VERB" = stop-all ]; then V=running; else V=busy; fi
    elif about; then
      if [ "$LISTED" = yes ]; then note "$BOOT" "$STAMP" -; fi
      if [ "$RUNS" = running ]; then
        if [ "$SERVICE" = app ]; then _sa_stop=stop; else _sa_stop="worker-stop $SERVICE"; fi
        server 120 "$_sa_stop" < /dev/null >/dev/null || true
        about || RUNS=running
      fi
      V=$RUNS
    elif [ "$LISTED" = no ]; then
      V=unlisted
    else
      judge_silent
    fi
    exec 7>&-
    case "$V" in stopped) _sa_free="$_sa_free$NAME " ;; gone) _sa_failed="$_sa_failed$NAME $ID " ;; esac
    keep_row
  done <<EOL
$ROWS
EOL
  lock_app || return 0
  # Started again meanwhile, or held: the controller goes on with them afterwards.
  if [ "$VERB" = stop-all ] || stopped; then
    if [ -f "$ACTIVE_FILE" ]; then
      awk -v only="$ONLY" 'NR == FNR { if (NF == 4 && (only == "" || $3 == only)) slot[$1] = 1; next } !($1 in slot)' "$TABLE" "$ACTIVE_FILE" | write_active
    fi
    if _sa_words=$(awk -v boot="$APP_BOOT" '${WANTED_AWK}' "$WANTED_FILE" 2>/dev/null); then
      write_wanted "$(printf '%s\\n' "$_sa_words" | awk -v free="$_sa_free" -v failed="$_sa_failed" '
        !NF || index(free, " " $1 " ") { next }
        (at = index(failed, " " $1 " ")) { split(substr(failed, at + 1), f, " "); print $1 " failed " f[2]; next }
        { print }')"
    fi
  fi
  exec 9>&-
}

# The image and the files of a copy that is about to start, so that its start under the app's lock is
# short.
prepare() {
  while IFS= read -r _pr_row; do
    row "$_pr_row"
    case "$V:$STATE:$WORD" in
      stopped:ready:used | stopped:ready:new | stopped:spare:used | stopped:spare:new) ;;
      *) continue ;;
    esac
    if lock_copy; then
      want
      if [ -n "$WANT" ] && about && [ "$RUNS" = stopped ] && ! waits; then
        if [ "$HERE" = yes ] || send_image; then send_files || true; fi
      fi
    fi
    exec 7>&-
  done <<EOL
$LOOKED
EOL
}

write_round() {
  _wr=$(mktemp "$CTRL_DIR/.created-round.XXXXXX")
  {
    printf 'round %s\\n' "$(clock)"
    printf '%s' "$LOOKED" | while IFS= read -r _wr_row; do
      row "$_wr_row"
      if [ "$V" = mute ]; then V=silent; fi
      printf '%s %s %s %s\\n' "$NAME" "$ID" "$V" "$WHY"
    done
    echo end
  } > "$_wr"
  chmod 0640 "$_wr"
  mv -f "$_wr" "$ROUND_FILE"
}
# The host keys of servers that are gone.
forget_hosts() {
  _fh_ids=$(printf '%s\\n' "$ROWS" | cut -d ' ' -f 6)
  for _fh in "$HOSTS_DIR"/*; do
    if [ -f "$_fh" ] && ! printf '%s\\n' "$_fh_ids" | grep -qxF "\${_fh##*/}"; then rm -f "\${_fh:?}"; fi
  done
}

# For the user: what became of each. Ends with 1 when one isn't as it should be.
report() {
  _re=0
  while IFS= read -r _re_row; do
    row "$_re_row"
    if [ "$SERVICE" = app ]; then _re_what="The copy" _re_off="It gets no requests."; else _re_what="The worker $SERVICE" _re_off="It takes no new job."; fi
    case "$V" in
      current | old)
        case "$BROUGHT" in *" $NAME "*) echo "$_re_what on $NAME runs this release now." ;; esac
        continue ;;
      out) echo "warning: $_re_what on $NAME isn't on this release: $WHY $_re_off app tries again every minute." ;;
      busy) echo "warning: Something else is at work on $NAME. app goes on with it every minute." ;;
      silent) echo "warning: The server $NAME doesn't answer. It was on this release when it last did." ;;
      mute | gone)
        if [ "$SERVICE" = app ]; then _re_off="It gets no requests."; else _re_off="It may take jobs until then."; fi
        echo "warning: The server $NAME doesn't answer, and it isn't on this release. app deletes it ${CREATED_GIVEN_UP_TEXT}. $_re_off\${WHY:+ $WHY}" ;;
      *) continue ;;
    esac
    _re=1
  done <<EOL
$LOOKED
EOL
  return "$_re"
}

# While the pool is taken away no copy starts, and only what runs is stopped.
if removing; then
  case "$VERB" in stop-all) ;; start) exit ${COPY_CONTROL_BUSY_EXIT} ;; *) exit 0 ;; esac
fi
LISTED=yes
if ! ROWS=$(rows); then
  RECORD="What app knows of its created servers (.controllers/${POOL_SLOTS_FILE}) is missing or damaged"
  case "$VERB" in
    round) rm -f "\${ROUND_FILE:?}"; exit 0 ;;
    # Each one that may exist is asked, under an id that no server has.
    stop-all)
      LISTED=no
      rm -f "\${HOSTS_DIR:?}"/unlisted-*
      ROWS=$(awk 'NF == 4 { print $0 " ready unlisted-" $1 " ?" }' "$TABLE") ;;
    *) echo "warning: $RECORD, so none was looked at. opscrew-pool@$APP writes it again within a minute."; exit 1 ;;
  esac
fi
SLOT_ADDRESSES=$(printf '%s\\n' "$ROWS" | awk '{ printf "%s ", $2 }')
THERE=$(printf '%s\\n' "$ROWS" | awk '$5 == "ready" || $5 == "spare" { printf "%s ", $2 }')
BROUGHT="" ONLY=""

case "$VERB" in
  round | bring-all)
    if stopped; then
      if [ "$VERB" = round ]; then stop_all; fi
      exit 0
    fi
    if waits; then exit 0; fi
    look_all
    # Their settings don't work any more, so they serve nobody until they have the new ones.
    OUT_FIRST=""
    if [ "\${4:-}" = out-first ]; then
      OUT_FIRST=$(printf '%s' "$LOOKED" | awk '$3 == "app" && $8 == "stale" { print $1 }' | while read -r _n; do if active_has "$_n"; then printf '%s ' "$_n"; fi; done)
      take_out "$OUT_FIRST" || echo "warning: The front proxy couldn't be told to leave the created copies out until they have the new settings."
    fi
    bring_stale
    _back=""
    for _n in $OUT_FIRST; do case "$BROUGHT" in *" $_n "*) _back="$_back $_n" ;; esac; done
    if [ -n "$_back" ] && ! put_in "$_back"; then echo "warning: The front proxy couldn't be told that$_back serve again. The controller starts them again when the load asks for it."; fi
    settle
    front_due || echo "warning: The front proxy couldn't be told which created copies serve. app tries that again every ${RETRY_SEC / 60} minutes."
    if [ "$VERB" = round ]; then
      prepare
      write_round
      forget_hosts
      exit 0
    fi
    if report; then exit 0; else exit 1; fi
    ;;

  start)
    row "$(printf '%s\\n' "$ROWS" | awk -v name="\${3:-}" '$1 == name')"
    if [ -z "$NAME" ] || [ "$ID" = - ]; then exit 1; fi
    want
    if ! lock_copy; then exit ${COPY_CONTROL_BUSY_EXIT}; fi
    if [ -z "$WANT" ]; then echo "this server has no release for it."; exit ${CREATED_COPY_FAILED_EXIT}; fi
    about || exit 1
    note "$BOOT" "$STAMP" -
    if [ "$BOOT" != "$SLOT_BOOT" ] || [ "$HERE" != yes ]; then exit ${CREATED_NOT_PREPARED_EXIT}; fi
    _b=0
    use start || _b=$?
    if [ -n "$WHY" ]; then printf '%s\\n' "$WHY"; fi
    exit "$_b"
    ;;

  stop-all)
    ONLY=\${3:-}
    # The app goes on without them: first no request goes there any more.
    if ! stopped; then
      take_out "$(awk -v only="$ONLY" 'NF == 4 && (only == "" || $3 == only) { printf "%s ", $1 }' "$TABLE")" || echo "warning: The front proxy couldn't be told to leave the created copies out, so a request may still have gone to one while it stopped."
    fi
    stop_all
    _so_end="app looks again every minute, and lets its server go once it stopped."
    _so_off="app deletes it ${CREATED_GIVEN_UP_TEXT}."
    # The pool's removal, which deletes them right after this.
    if [ "\${OPSCREW_POOL_GOES:-}" = 1 ]; then
      _so_end="Its server is deleted all the same."
      _so_off="It is deleted all the same."
    fi
    printf '%s' "$LOOKED" | while IFS= read -r _so_row; do
      row "$_so_row"
      case "$V" in
        stopped | unlisted) ;;
        ending | running) echo "warning: $SERVICE on $NAME ${CREATED_ENDING_TEXT}. $_so_end" ;;
        *) echo "warning: The server $NAME doesn't answer, so it isn't known to have stopped. $_so_off" ;;
      esac
    done
    _so_none=$(printf '%s' "$LOOKED" | awk '$8 == "unlisted" { printf "%s%s", sep, $1; sep = ", " }')
    if [ -n "$_so_none" ]; then echo "warning: $RECORD, so each one that may exist was asked to stop. These didn't answer: $_so_none. They may not exist."; fi
    exit 0
    ;;

  *) echo "created-copies: invalid command" >&2; exit 2 ;;
esac
`;

/** The script at {@link CREATED_COPIES_SCRIPT}: \`sh\` for dash and BusyBox. */
export function renderCreatedCopiesScript(): string {
  return `${HEAD}${SERVERS}${VERDICTS}${VERBS}`;
}

export function createdCopiesScriptSha256(): string {
  return sha256Hex(renderCreatedCopiesScript());
}
