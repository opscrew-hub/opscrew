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
 * Both files name the start of `app` they were written in (`BOOT`). One from an earlier start may have
 * come back with an image of `app`, so it is taken as not written yet.
 *
 * With `OPSCREW_POOL` unset in root's drop-in, as for another app on the same server, every copy's
 * server is one that stays.
 */
import { BOOT_ID_SH, controllerRunFile } from "./controller-run";
import { COPY_CONTROL_BUSY_EXIT } from "./copy-control";
import { POOL_SLOTS_FILE, POOL_WANTED_FILE } from "./pool-controller";

/** A made server that hasn't answered in this many runs and for this long is given up. */
const FIRST_BOOT = { runs: 15, seconds: 900 };

/** Prints a whole `pool.slots` of this start as `<name> <state> <server's id>` lines; fails for any other. */
const SLOTS_AWK = `
  NR == 1 { if ($0 !~ /^slots 1 [0-9]+ [0-9a-f-]+ ([0-9]+|-)$/ || $4 != boot) bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (none|waiting|asked|unsure|making|ready|spare|down|leaving|deleting) [^ ]+ (used|new) ([0-9]+|-) ([0-9]+|-) ([0-9]+|-) [0-9]+$/ || seen[$1]++ { bad = 1 }
  { out = out $1 " " $2 " " $3 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
`;

/** Prints the lines of a whole `pool.wanted` of this start, and fails for any other. */
const WANTED_AWK = `
  NR == 1 { if ($0 != "wanted 1 " boot) bad = 1; next }
  end { bad = 1 }
  $0 == "end" { end = 1; next }
  $0 !~ /^[a-z][a-z0-9-]* (used|gone|new( [^ ]+ [0-9]+ [0-9]+)?|failed [^ ]+)$/ || seen[$1]++ { bad = 1 }
  { out = out $0 "\\n" }
  END { if (bad || !end) exit 1; printf "%s", out }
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
WORKER_FREE="" WORKER_NONE="" WORKER_LEFT=""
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
      if [ "$WORD" = new ]; then want "$1" new; fi ;;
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
# SEEN, for server $1 whose copy is running or stopped, or silent when it doesn't say: the same, or
# off for one that is silent and where nothing can run.
pool_seen() {
  SEEN=$2
  [ "$POOL" = yes ] || return 0
  case "$2:$WORDS_KNOWN:$WORD" in
    stopped:*) unwant "$1" ;;
    silent:yes:) SEEN=off ;;
    silent:yes:new | silent:yes:failed)
      # It never answered: it is at its first boot, or it never comes.
      SEEN=off POOL_BUSY=yes LEFT_SERVERS="$LEFT_SERVERS $1"
      if [ "$WORD" = failed ] && [ "$WORD_ID" = "$SLOT_ID" ]; then want "$1" "failed $SLOT_ID"; return 0; fi
      if [ "$WORD" = failed ] || [ "$WORD_ID" != "$SLOT_ID" ]; then WORD_AT="" WORD_TRIES=0; fi
      if [ -z "$WORD_AT" ] || [ "$WORD_AT" -gt "$NOW_SEC" ]; then WORD_AT=$NOW_SEC; fi
      WORD_TRIES=$((WORD_TRIES + 1))
      if [ "$WORD_TRIES" -ge ${FIRST_BOOT.runs} ] && [ $((NOW_SEC - WORD_AT)) -ge ${FIRST_BOOT.seconds} ]; then
        want "$1" "failed $SLOT_ID"
      else
        want "$1" "new $SLOT_ID $WORD_AT $WORD_TRIES"
      fi ;;
    *) want "$1" used ;;
  esac
}
# Asks for server $1, then reads the record again: true when a copy may start there now. Otherwise
# the program makes the server first, or it was about to go: a later run starts the copy.
pool_claim() {
  [ "$POOL" = yes ] || return 0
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
  _c_out=$(copy_ssh "$_c_addr" "$_c_port" status 2>/dev/null) || _c_out=""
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
      case "$ACTIVE_LIST_FILE_PRESENT:$FILE_ACTIVE_SET" in
        no:* | *" $_c_name "*) OBSERVED_ACTIVE="\${OBSERVED_ACTIVE:+$OBSERVED_ACTIVE }$_c_name" ;;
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

/** Which copies can start now, or can have a server made: what is there and costs nothing more first. */
export const POOL_WEB_AVAILABLE = `if [ "$POOL" = yes ]; then _last_scale_field="$_last_scale_field,\\"available\\":$(names_to_json_array "$WEB_LEFT$WEB_READY$WEB_SPARE$WEB_NONE")"; fi
`;

/** Before the web copies' decision is carried out. */
export const POOL_WEB_ACT = `_ask_for=""
if [ "$DEC_ACTION" = scale-out ]; then _ask_for=$DEC_ENSURE; fi
pool_forget "$WEB_NONE" "$_ask_for"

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
    if [ "$LOOK" = ask ]; then
      if ! worker_on "$W" "$_ow_s"; then SEEN=silent; elif [ "$UP" -gt 0 ]; then SEEN=running; else SEEN=stopped; fi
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
  WORKER_FREE="$WORKER_FREE$W:$_ow_free$_ow_ready$_ow_spare$_ow_none
"
  WORKER_NONE="$WORKER_NONE$W:$_ow_none
"
`;

/** A worker's decision, before it is carried out. */
export const POOL_WORKER_ACT = `  _d_ask=""
  if [ "$(json_str "$_d_line" action)" = scale-out ]; then _d_ask=$(json_str "$_d_line" ensureCopy); fi
  pool_forget "$(free_of "$WORKER_NONE")" "$_d_ask"
`;
