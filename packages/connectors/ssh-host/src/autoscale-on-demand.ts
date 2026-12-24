// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The bounded autoscaling controller's part for copies whose servers are created on demand (feature
 * 100, ADR 0042's amendment of 2026-12-23): the shell that `renderAutoscaleScript({ pool: true })`
 * puts between its own steps. A controller of servers that stay has none of it.
 *
 * `opscrew-pool@<app>` (`./pool-controller`) makes and deletes the servers. The two only read each
 * other's file, each under its own lock:
 * - `pool.slots`: what the pool has. Without a whole one nothing changes in a run.
 * - `pool.wanted`: which servers this controller needs. A name leaves it only in a run that saw its
 *   copy stopped, or while it has no server; a copy that runs, or doesn't say, keeps its server.
 *
 * A copy starts only on a server that `pool.slots` still has as ready after `pool.wanted` asked for
 * it, and the program deletes only after it wrote that a server leaves and then found it unwanted:
 * one of the two always sees the other.
 *
 * What a copy runs is `./created-copies`' part: {@link POOL_ROUND} has it bring every copy to the
 * release and the settings of `app` before the lock, and says what became of each server; a start
 * under the lock is its `start`, once the image and the files are there.
 *
 * Both files name the start of `app` they were written in (`BOOT`). One from an earlier start may have
 * come back with an image of `app`, so it is taken as not written yet.
 *
 * With `OPSCREW_POOL` unset in root's drop-in, as for another app on the same server, every copy's
 * server is one that stays.
 */
import { BOOT_ID_SH, controllerRunFile } from "./controller-run";
import { COPY_CONTROL_BUSY_EXIT } from "./copy-control";
import {
  CREATED_COPIES_SCRIPT,
  CREATED_HOSTS_DIR,
  CREATED_NOT_PREPARED_EXIT,
  CREATED_ROUND_FILE,
  CREATED_ROUND_SEC,
} from "./created-copies";
import { POOL_SLOTS_FILE, POOL_WANTED_FILE, SLOTS_AWK, WANTED_AWK } from "./pool-files";

/** A made server that hasn't answered in this many runs and for this long is given up. */
const FIRST_BOOT = { runs: 15, seconds: 900 };

/** Reads the clock again; with workers this is also what the controller does after its lock. */
export const READ_CLOCK_FN = `read_clock() {
  NOW_PAIR=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s')
  NOW_ISO=\${NOW_PAIR% *}
  NOW_SEC=\${NOW_PAIR#* }
  case "$NOW_SEC" in ''|*[!0-9]*) echo "autoscale: date -u +%s failed" >&2; exit 2 ;; esac
  NOW_MS="\${NOW_SEC}000"
}
`;

/**
 * Before the app's lock, in every run: the created servers follow what `app` runs, which can take
 * minutes, and the image and files of a copy about to start get there. It looks for itself whether
 * the app is stopped or held, so it also runs while the controller only waits (a canary, paused
 * deploys).
 */
export const POOL_ROUND = `# The copies on created servers follow the release and the settings of this server (feature 100).
CREATED_COPIES="\${OPSCREW_CREATED_COPIES:-${CREATED_COPIES_SCRIPT}}"
${READ_CLOCK_FN}
if [ "\${OPSCREW_POOL:-no}" = yes ]; then
  rm -f "\${CTRL_DIR:?}/${CREATED_ROUND_FILE}"
  sh "$CREATED_COPIES" "$APP" round ${CREATED_ROUND_SEC} < /dev/null >/dev/null 2>&1 &
  _pr_pid=$!
  _pr_sec=0
  while kill -0 "$_pr_pid" 2>/dev/null; do
    sleep 1
    _pr_sec=$((_pr_sec + 1))
    # A long one isn't taken for a controller that stopped.
    if [ $((_pr_sec % 240)) -eq 0 ]; then mark_run 0 || true; fi
  done
  wait "$_pr_pid" || true
  read_clock
fi

`;

/** What `copy_ssh` checks a server's host key against: a created one's own file, by its id. */
export const POOL_HOST_KEYS = `  _cs_hosts=$KNOWN_HOSTS _cs_check=yes
  if [ "\${OPSCREW_POOL:-no}" = yes ]; then
    _cs_id=$(printf 'copies\\n%s\\n%s\\nslots\\n%s\\n' "$COPIES_TABLE" "\${WORKER_SERVERS:-}" "$SLOTS" | ADDR="$_cs_addr" awk '
      $0 == "copies" || $0 == "slots" { part = $0; next }
      part == "copies" && $2 == ENVIRON["ADDR"] { name = $1 }
      part == "slots" && $1 == name { print $3; exit }')
    case "$_cs_id" in "" | - | .* | *[!A-Za-z0-9._-]*) return 1 ;; esac
    mkdir -p "$CTRL_DIR/${CREATED_HOSTS_DIR}"
    _cs_hosts="$CTRL_DIR/${CREATED_HOSTS_DIR}/$_cs_id" _cs_check=accept-new
  fi
`;

/** Before any copy is looked at: both files, and what every later step says and asks with. */
export const POOL_SETUP = `# Servers on demand (feature 100): opscrew-pool@<app> makes and deletes them. What it has is in
# pool.slots; which ones this controller needs goes in pool.wanted. A name leaves that file only when
# this run saw its copy stopped, or while it has no server.
POOL="\${OPSCREW_POOL:-no}"
SLOTS_FILE="$CTRL_DIR/${POOL_SLOTS_FILE}"
WANTED_FILE="$CTRL_DIR/${POOL_WANTED_FILE}"
SLOTS="" WORDS="" WORDS_KNOWN=no WANTED="" POOL_BUSY=no LEFT_SERVERS="" POOL_HINT=""
SLOT="" SLOT_ID="" WORD="" WORD_ID="" WORD_AT="" WORD_TRIES=""
WEB_GONE="" WEB_LEFT="" WEB_READY="" WEB_SPARE="" WEB_NONE=""
WORKER_FREE="" WORKER_NONE="" WORKER_LEFT="" REPLACED=no REPLACING=no
ROUND="" FOUND="" FOUND_WHY=""
# Which start of app this is: a file from an earlier one says nothing now.
${BOOT_ID_SH}

read_slots() {
  SLOTS=$(awk -v boot="$BOOT" '${SLOTS_AWK}' "$SLOTS_FILE" 2>/dev/null) || { SLOTS=""; return 1; }
}
line_of() { printf '%s\\n' "$1" | TARGET="$2" awk '$1 == ENVIRON["TARGET"] { print; exit }'; }
slot_of() { # server; one the record doesn't name never had a server
  IFS=' ' read -r _so_name SLOT SLOT_ID <<EOL
$(line_of "$SLOTS" "$1")
EOL
  [ -n "$SLOT" ] || SLOT=none
}
word_of() { # server; what pool.wanted said of it before this run
  IFS=' ' read -r _so_name WORD WORD_ID WORD_AT WORD_TRIES <<EOL
$(line_of "$WORDS" "$1")
EOL
}
# FOUND: what this run's round found of server $1, by the id that pool.slots has (./created-copies).
round_of() {
  IFS=' ' read -r _so_name _ro_id FOUND FOUND_WHY <<EOL
$(line_of "$ROUND" "$1")
EOL
  if [ "$_ro_id" != "$SLOT_ID" ]; then FOUND="" FOUND_WHY=""; fi
}
unwant() { WANTED=$(printf '%s\\n' "$WANTED" | TARGET="$1" awk 'NF && $1 != ENVIRON["TARGET"]'); }
want() { # server, the rest of its line
  unwant "$1"
  WANTED="\${WANTED:+$WANTED
}$1 $2"
}
write_wanted() {
  [ "$POOL" = yes ] || return 0
  _ww_tmp=$(mktemp "$CTRL_DIR/.pool-wanted.XXXXXX") || exit 1
  # In one piece, so a full disk cuts it at its end, which says that it isn't whole.
  if ! printf '%s\\n' "wanted 1 $BOOT
\${WANTED:+$WANTED
}end" > "$_ww_tmp" || ! chmod 0640 "$_ww_tmp" || ! mv -f "$_ww_tmp" "$WANTED_FILE"; then
    rm -f "$_ww_tmp"
    echo "autoscale: $WANTED_FILE can't be written" >&2
    exit 1
  fi
}

# Whether app has a release for the created servers: none before the first deploy with a pool, nor after
# a rollback to one without. Until then no copy can start there, so no server is asked for.
has_release() { [ -f "$CTRL_DIR/created/image" ]; }

# LOOK, for server $1: ask (its copy command may answer), none (no server, and one can be made), wait
# (no server, or only what a failed create left, and none can be made yet) or busy. While a server is
# made or deleted, POOL_BUSY: what scales there gets no other change. LEFT_SERVERS: those that no copy
# uses and that may still be there, which keeps an alert open. A spare is there on purpose.
pool_look() {
  LOOK=ask
  [ "$POOL" = yes ] || return 0
  slot_of "$1"
  word_of "$1"
  case "$SLOT:$WORD" in
    down:used) ;;
    asked:* | unsure:* | making:* | down:* | leaving:* | deleting:*) LEFT_SERVERS="$LEFT_SERVERS $1" ;;
  esac
  case "$SLOT" in
    none)
      LOOK=none
      # Asked for by an earlier run, and the program hasn't taken it up yet.
      if [ "$WORD" = new ] && has_release; then want "$1" new; fi ;;
    waiting | unsure)
      LOOK=wait
      # Its copy ran, and a provider's list can miss a server: if it comes back, it stays.
      case "$WORD" in used | gone) want "$1" gone ;; esac ;;
    asked | making)
      LOOK=busy POOL_BUSY=yes
      case "$WORDS_KNOWN:$SLOT:$WORD" in no:making:* | yes:*:?*) want "$1" new ;; esac ;;
    deleting)
      LOOK=busy POOL_BUSY=yes
      if [ "$WORD" = failed ]; then want "$1" "failed $WORD_ID"; fi ;;
    leaving) POOL_BUSY=yes ;;
  esac
}
# Whether nothing is at work at the copy on server $1, which nothing then is until fd 7 is closed. A
# deploy or a rotation that brings it along has it between two containers, so it isn't asked: it keeps
# its server, and gets no other change.
copy_free() {
  [ "$POOL" = yes ] || return 0
  exec 7>"$CTRL_DIR/.created-$1.lock"
  if flock -n 7; then return 0; fi
  exec 7>&-
  POOL_BUSY=yes
  if [ "$WORD" = failed ]; then want "$1" "failed $WORD_ID"; else want "$1" used; fi
  return 1
}
# SEEN, for server $1 whose copy is running or stopped, or silent when it doesn't say: the same, or
# off for one that is silent and where nothing can run.
pool_seen() {
  SEEN=$2
  [ "$POOL" = yes ] || return 0
  round_of "$1"
  if [ "$FOUND" = out ]; then
    append_action "refused-state" "What runs on $1 isn't on the release and the settings that app runs, so it gets no requests and no jobs. $FOUND_WHY It is tried again every minute." "" true "$EXPECTED_RECIPE_SHA"
  fi
  case "$2:$FOUND:$WORD" in
    silent:gone:new | *:gone:failed) ;;
    silent:gone:* | stopped:gone:*)
      # It holds nothing, and what may run there is not what app runs: it goes at once.
      SEEN=off POOL_BUSY=yes LEFT_SERVERS="$LEFT_SERVERS $1"
      want "$1" "failed $SLOT_ID"
      if [ "$2" = silent ]; then _ps_why="hasn't answered for minutes, and it isn't on the release and the settings that app runs"; else _ps_why="was made before the last change of how such servers are made"; fi
      log_action "scale-in" "The server $1 $_ps_why, so it is deleted. A new one is made when it is needed." "" false "$EXPECTED_RECIPE_SHA"
      return 0 ;;
  esac
  case "$2:$WORDS_KNOWN:$WORD" in
    stopped:yes:failed | running:yes:failed)
      # Given up by its id: it goes, also when it answers again before it is deleted.
      if [ "$WORD_ID" = "$SLOT_ID" ]; then SEEN=off POOL_BUSY=yes LEFT_SERVERS="$LEFT_SERVERS $1"; want "$1" "failed $SLOT_ID"
      elif [ "$2" = stopped ]; then unwant "$1"
      else want "$1" used; fi ;;
    stopped:*) unwant "$1" ;;
    silent:yes:) SEEN=off ;;
    silent:yes:new | silent:yes:failed)
      # It never answered: it is at its first boot, or it never comes.
      SEEN=off POOL_BUSY=yes LEFT_SERVERS="$LEFT_SERVERS $1"
      if [ "$WORD" = failed ] && [ "$WORD_ID" = "$SLOT_ID" ]; then want "$1" "failed $SLOT_ID"; return 0; fi
      if [ "$WORD" = failed ] || [ "$WORD_ID" != "$SLOT_ID" ]; then WORD_AT="" WORD_TRIES=0; fi
      if [ -z "$WORD_AT" ] || [ "$WORD_AT" -gt "$NOW_SEC" ]; then WORD_AT=$NOW_SEC; fi
      WORD_TRIES=$((WORD_TRIES + 1))
      # Not while this server's own private network is what doesn't work.
      if [ "$WORD_TRIES" -ge ${FIRST_BOOT.runs} ] && [ $((NOW_SEC - WORD_AT)) -ge ${FIRST_BOOT.seconds} ] && [ "$FOUND" = gone ]; then
        want "$1" "failed $SLOT_ID"
      else
        want "$1" "new $SLOT_ID $WORD_AT $WORD_TRIES"
      fi ;;
    *) want "$1" used ;;
  esac
}
# Asks for server $1, then reads the record again: true when a copy may start there now. Otherwise
# the program makes the server first, it was about to go, or app has no release for it: a later run
# starts the copy.
pool_claim() {
  [ "$POOL" = yes ] || return 0
  has_release || return 1
  slot_of "$1"
  case "$SLOT" in ready | spare) _pc_word=used ;; *) _pc_word=new ;; esac
  want "$1" "$_pc_word"
  write_wanted
  read_slots || return 1
  slot_of "$1"
  case "$_pc_word:$SLOT" in used:ready | used:spare) return 0 ;; *) return 1 ;; esac
}
# Takes back what an earlier run asked for of the servers in $1, none of them made yet, but not $2.
pool_forget() {
  _pf_was=$WANTED
  for _pf in $1; do
    if [ "$_pf" != "$2" ]; then unwant "$_pf"; fi
  done
  if [ "$WANTED" != "$_pf_was" ]; then write_wanted; fi
}
free_of() { printf '%s\\n' "$1" | sed -n "s/^$W://p"; }

if [ "$POOL" = yes ]; then
  POOL_HINT=" If it stays so, restart it at your provider, or delete it there: a new one is made when it is needed."
  if [ -L "$SLOTS_FILE" ] || [ -L "$WANTED_FILE" ]; then
    echo "autoscale: refusing symlink" >&2
    exit 2
  fi
  case "$(head -n 1 "$WANTED_FILE" 2>/dev/null)" in
    "remove 1" | "remove 1 "*)
      append_action "refused-state" "The servers on demand are being taken away, so nothing scales." "" false "$EXPECTED_RECIPE_SHA"
      exit 0
      ;;
  esac
  if ! read_slots; then
    # Right after the install, or after a start of app, the program hasn't run yet: nothing is wrong.
    if [ "$(awk 'NR == 1 { print $2 }' "$CTRL_DIR/${controllerRunFile("pool")}" 2>/dev/null)" = new ] ||
      awk -v boot="$BOOT" 'NR == 1 { other = $1 == "slots" && NF == 5 && $4 != boot; exit } END { exit !other }' "$SLOTS_FILE" 2>/dev/null; then
      RUN=unlisted
      exit 0
    fi
    # Its own program alerts when it can't write it.
    append_action "refused-state" "The record of the servers on demand (.controllers/${POOL_SLOTS_FILE}) is missing or damaged, so nothing changes until opscrew-pool@$APP has written it again." "" false "$EXPECTED_RECIPE_SHA"
    exit 0
  fi
  if WORDS=$(awk -v boot="$BOOT" '${WANTED_AWK}' "$WANTED_FILE" 2>/dev/null); then WORDS_KNOWN=yes; else WORDS=""; fi
  # One that was cut short says nothing.
  if [ "$(tail -n 1 "$CTRL_DIR/${CREATED_ROUND_FILE}" 2>/dev/null)" = end ]; then ROUND=$(sed '1d; $d' "$CTRL_DIR/${CREATED_ROUND_FILE}"); fi
fi

`;

/**
 * The loop over the web copies. Every one is asked, also after one that doesn't answer: a name that
 * this run didn't look at would leave `pool.wanted`.
 */
export const POOL_WEB_LOOK = `POOL_BUSY=no LEFT_SERVERS=""
while IFS=' ' read -r _c_name _c_addr _c_port || [ -n "$_c_name" ]; do
  [ -n "$_c_name" ] || continue
  pool_look "$_c_name"
  if [ "$LOOK" != ask ]; then
    case "$FILE_ACTIVE_SET" in *" $_c_name "*) WEB_GONE="\${WEB_GONE:+$WEB_GONE, }$_c_name" ;; esac
    if [ "$LOOK" = none ]; then WEB_NONE="$WEB_NONE $_c_name"; fi
    continue
  fi
  if ! copy_free "$_c_name"; then
    case "$FILE_ACTIVE_SET" in *" $_c_name "*) OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name" ;; esac
    continue
  fi
  _c_out=$(copy_ssh "$_c_addr" "$_c_port" status 2>/dev/null) || _c_out=""
  exec 7>&-
  case "$(printf '%s' "$_c_out" | awk '{ if ($0 ~ /"running"[ \\t]*:[ \\t]*true/) print "true"; else if ($0 ~ /"running"[ \\t]*:[ \\t]*false/) print "false" }')" in
    true) pool_seen "$_c_name" running ;;
    false) pool_seen "$_c_name" stopped ;;
    *) pool_seen "$_c_name" silent ;;
  esac
  case "$SEEN" in
    silent)
      UNREACHABLE_COPY="\${UNREACHABLE_COPY:-$_c_name}"
      if [ "$POOL" != yes ]; then break; fi ;;
    running)
      # Without a list, only one that surely runs what this server runs gets requests.
      case "$ACTIVE_LIST_FILE_PRESENT:$POOL:$FOUND:$FILE_ACTIVE_SET" in
        no:no:* | no:yes:current:* | no:yes:old:* | *" $_c_name "*) OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name" ;;
        *) WEB_LEFT="$WEB_LEFT $_c_name" ;;
      esac ;;
    stopped)
      case "$SLOT" in
        ready) WEB_READY="$WEB_READY $_c_name" ;;
        spare) WEB_SPARE="$WEB_SPARE $_c_name" ;;
      esac ;;
  esac
done < "$_copies_tmp"
LEFT_COPY="$LEFT_SERVERS$WEB_LEFT"
write_wanted

keep_state() {
  write_state "$(names_to_json_array "$OBSERVED_ACTIVE")" "$PREV_LAST_SCALE_MS" "$PREV_LEASE_HOLDER" "$PREV_LEASE_EXPIRES_MS" "$PREV_CPU_HOT_MS" "$PREV_CPU_COOL_MS" "$PREV_MEM_HOT_MS" "$PREV_MEM_COOL_MS" ""
}
# A copy whose server is gone gets no more requests, whatever comes back under its name.
if [ -n "$WEB_GONE" ]; then
  _wg_rest=""
  for _wg_name in $FILE_ACTIVE_SET; do
    case ", $WEB_GONE," in *", $_wg_name,"*) ;; *) _wg_rest="\${_wg_rest:+$_wg_rest }$_wg_name" ;; esac
  done
  _wg_told=no
  if upstreams_due; then
    # Noted before the try, so that one cut off counts too.
    UPSTREAMS_TRIED_MS=$NOW_MS
    keep_state
    write_active_copies "$_wg_rest"
    if update_upstreams; then _wg_told=yes; else write_active_copies "$FILE_ACTIVE_SET"; fi
  fi
  if [ "$_wg_told" = yes ]; then
    append_action "scale-in" "No server is left for $WEB_GONE, so no more requests go there." "$(names_to_json_array "$_wg_rest")" false "$EXPECTED_RECIPE_SHA"
  else
    append_action "refused-state" "No server is left for $WEB_GONE, but the front still sends requests there: updating its upstreams failed. It is tried again every \${COOLDOWN_SEC}s." "" true "$EXPECTED_RECIPE_SHA"
    POOL_BUSY=yes
  fi
fi
`;

/** Ends the web copies' part of a run while one of their servers is made or deleted. */
export const POOL_WEB_BUSY = `# A server is made or deleted: the web copies get no other change until then, and the load counts on
# from where it began.
if [ "$POOL_BUSY" = yes ]; then
  keep_state
  return 0
fi

`;

/**
 * Which copies can start now, or can have a server made: what is there and costs nothing more first.
 * None without a release, so that the load asks for nothing and the workers get their turn.
 */
export const POOL_WEB_AVAILABLE = `if [ "$POOL" = yes ]; then
  _wa_names=""
  if has_release; then _wa_names="$WEB_LEFT$WEB_READY$WEB_SPARE$WEB_NONE"; fi
  _last_scale_field="$_last_scale_field,\\"available\\":$(names_to_json_array "$_wa_names")"
fi
`;

/** Before the web copies' decision is carried out. */
export const POOL_WEB_ACT = `_ask_for=""
if [ "$DEC_ACTION" = scale-out ]; then _ask_for=$DEC_ENSURE; fi
pool_forget "$WEB_NONE" "$_ask_for"

# A server made before the last change of how such servers are made serves on, and goes in a quiet
# moment, one at a time: its copy stops as in a scale-in, and the load asks for a new one.
if [ "$POOL" = yes ] && [ "$REPLACED" = no ] && [ "$DEC_ACTION" = noop ] && [ -z "$WEB_LEFT$NEW_CPU_HOT_MS$NEW_MEM_HOT_MS" ] && { [ -z "$PREV_LAST_SCALE_MS" ] || [ $(( (NOW_MS - PREV_LAST_SCALE_MS) / 1000 )) -ge "$COOLDOWN_SEC" ]; }; then
  for _ro_name in $OBSERVED_ACTIVE; do
    slot_of "$_ro_name"
    round_of "$_ro_name"
    if [ "$FOUND" = old ]; then
      REPLACING=yes DEC_ACTION=scale-in DEC_REMOVE=$_ro_name
      DEC_REASON="The server $_ro_name was made before the last change of how such servers are made, so it goes. A new one is made when the load asks for it."
      break
    fi
  done
fi

# A copy that runs without requests: its start never got healthy, or its stop failed. Its server costs
# money, so it stops too, once the requests it may still have are over.
stop_left() {
  [ "$POOL" = yes ] && [ "$DEC_ACTION" = noop ] || return 0
  if [ -n "$PREV_LAST_SCALE_MS" ] && [ $(( (NOW_MS - PREV_LAST_SCALE_MS) / 1000 )) -lt $(( DRAIN_SEC + 2 * HEALTH_INTERVAL_SEC )) ]; then return 0; fi
  for _sl_name in $WEB_LEFT; do
    _ap=$(copy_addr_port "$_sl_name")
    _sl_code=0
    copy_ssh "\${_ap% *}" "\${_ap#* }" stop >/dev/null 2>&1 || _sl_code=$?
    case "$_sl_code" in
      0) append_action "scale-in" "Stopped the copy on $_sl_name, which got no requests." "$OBSERVED_JSON" false "$EXPECTED_RECIPE_SHA" ;;
      ${COPY_CONTROL_BUSY_EXIT}) busy_server ;;
      *) append_action "refused-state" "The copy on $_sl_name gets no requests, and stopping it failed, so its server stays and costs money." "" true "$EXPECTED_RECIPE_SHA" ;;
    esac
    return 0
  done
}

`;

/**
 * Starts the copy on the server in `$<name>`: why it didn't start goes to `$<said>`, and a server
 * without the image or the files counts as busy, since the next run's round sends them.
 */
function startCreated(name: string, code: string, said: string): string {
  return `    if [ "$POOL" = yes ]; then
      ${said}=$(sh "$CREATED_COPIES" "$APP" start "$${name}" < /dev/null 2>/dev/null 9>&-) || ${code}=$?
      if [ "$${code}" = ${CREATED_NOT_PREPARED_EXIT} ]; then ${code}=${COPY_CONTROL_BUSY_EXIT}; fi
      ${said}=\${${said}%.}
    else
`;
}
/** Opens the start of a web copy; the start on a server that stays and a `fi` follow. */
export const POOL_WEB_START = startCreated("DEC_ENSURE", "_start_code", "_start_said");
/** The same for a worker's copy. */
export const POOL_WORKER_START = startCreated("1", "_sw_code", "_sw_said");

/** In a scale-out of the web copies, before anything of it is written down. */
export const POOL_WEB_CLAIM = `    if ! pool_claim "$DEC_ENSURE"; then
      release_lease "$OBSERVED_JSON" "$PREV_LAST_SCALE_MS" "$NEW_CPU_HOT_MS" "$NEW_CPU_COOL_MS" "$NEW_MEM_HOT_MS" "$NEW_MEM_COOL_MS"
      exit 0
    fi
`;

/** The loop over one worker's servers: every one is asked, as for the web copies. */
export const POOL_WORKER_LOOK = `  POOL_BUSY=no LEFT_SERVERS="" _ow_gone=no _ow_free="" _ow_ready="" _ow_spare="" _ow_none=""
  for _ow_s in $W_SERVERS; do
    LOOK=ask
    if [ "$_ow_s" != app ]; then pool_look "$_ow_s"; fi
    if [ "$LOOK" = none ]; then _ow_none="$_ow_none $_ow_s"; fi
    SEEN=off
    if [ "$LOOK" = ask ] && [ "$_ow_s" != app ] && ! copy_free "$_ow_s"; then
      if [ "$_ow_s" = "$S_DRAIN" ] || in_csv "$_ow_s" "$_ow_listed"; then SEEN=running UP=1 CODE=""; fi
    elif [ "$LOOK" = ask ]; then
      if ! worker_on "$W" "$_ow_s"; then SEEN=silent; elif [ "$UP" -gt 0 ]; then SEEN=running; else SEEN=stopped; fi
      exec 7>&-
      if [ "$_ow_s" != app ]; then pool_seen "$_ow_s" "$SEEN"; fi
    fi
    if [ "$SEEN" = silent ]; then
      _ow_silent=\${_ow_silent:-$_ow_s}
      if [ "$POOL" != yes ]; then break; fi
    elif [ "$_ow_s" = "$S_DRAIN" ]; then
      if [ "$SEEN" = off ]; then _ow_gone=yes; else _ow_drain_up=$UP _ow_drain_code=$CODE; fi
    elif [ "$SEEN" = running ]; then
      _ow_up="\${_ow_up:+$_ow_up,}$_ow_s"
    elif [ "$SEEN" = stopped ]; then
      case "$_ow_s:$SLOT" in
        app:*) _ow_free=" app" ;;
        *:ready) _ow_ready="$_ow_ready $_ow_s" ;;
        *:spare) _ow_spare="$_ow_spare $_ow_s" ;;
      esac
    fi
  done
  if [ -n "$LEFT_SERVERS" ]; then WORKER_LEFT="$WORKER_LEFT $W "; fi
  if [ "$POOL" = yes ] && ! has_release; then _ow_ready="" _ow_spare="" _ow_none=""; fi
  WORKER_FREE="$WORKER_FREE$W:$_ow_free$_ow_ready$_ow_spare$_ow_none
"
  WORKER_NONE="$WORKER_NONE$W:$_ow_none
"
`;

/** A worker's decision, before it is carried out. */
export const POOL_WORKER_ACT = `  _d_ask=""
  if [ "$(json_str "$_d_line" action)" = scale-out ]; then _d_ask=$(json_str "$_d_line" ensureCopy); fi
  pool_forget "$(free_of "$WORKER_NONE")" "$_d_ask"
  if replace_worker; then put_worker; continue; fi
`;

/**
 * A worker's server that an earlier first-boot file made goes in a quiet moment, one in a run: its
 * copy ends its last job as in a scale-in, and the queue asks for a new one.
 */
export const POOL_WORKER_REPLACE = `replace_worker() {
  if [ "$POOL" != yes ] || [ "$REPLACED" = yes ] || [ "$(json_str "$_d_line" action)" != noop ] || [ -n "$S_DRAIN" ] || [ "$S_SIDE" = high ] || server_left; then return 1; fi
  if [ -n "$S_SCALED" ] && [ $(( (NOW_MS - S_SCALED) / 1000 )) -lt "$W_COOLDOWN" ]; then return 1; fi
  for _rw_s in $(printf '%s' "$S_ACTIVE" | tr ',' ' '); do
    slot_of "$_rw_s"
    round_of "$_rw_s"
    if [ "$FOUND" = old ]; then
      REPLACED=yes REPLACING=yes
      stop_worker "$_rw_s" "The server $_rw_s was made before the last change of how such servers are made, so worker \\"$W\\" stops there. A new one is made when the queue asks for it."
      REPLACING=no
      return 0
    fi
  done
  return 1
}
`;
