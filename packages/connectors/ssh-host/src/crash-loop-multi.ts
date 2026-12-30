// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Multi-server crash-loop rollback controller script (Feature 115, ADR 0042 Amendment of
 * 2026-12-27 point 4).
 *
 * Runs on `app` (D1) using the same copy-control key as the autoscaler (D2). Watches each web
 * copy's restarts independently (FR-11501), takes a crashing copy out of the load first unless it
 * is the last healthy one (FR-11502, D5, FR-11508), checks every precondition across all kept web
 * and worker servers before switching anything (FR-11503, D4), records the rollback before the
 * first switch (FR-11505, SC-11503), switches `app` then each web copy then each worker server one
 * at a time (FR-11504), stops halfway on failure saying whether the failed server is out of load
 * and each server's release (FR-11506), and never touches databases, volumes, migrations, or servers
 * (FR-11507). Created copies follow `app`'s release as today (FR-11509).
 */
import { APP_WAITS_FNS } from "@opscrew/core";
import { APPS_DIR, AUTOSCALE_COPY_PROXY_PORT } from "./constants";
import { controllerRunFns, REFUSAL_REPEAT_SEC, SEE_WAITS_FN } from "./controller-run";
import { COPY_CONTROL_PRIVATE_KEY_REL } from "./copy-control";
import { COPY_GATE_DIR_REL, COPY_GATE_OUT_REL } from "./copy-self-start";

/** Script version installed on multi-server apps (single-server stays at v8, SC-11504). */
export const CRASH_LOOP_MULTI_SCRIPT_VERSION = 9;

/** Relative path of the pinned `known_hosts` file for crash-loop copy servers on `app`. */
export const CRASH_LOOP_KNOWN_HOSTS_REL = ".controllers/crash-loop.known_hosts";

/**
 * Renders the POSIX `sh` multi-server crash-loop rollback script (v9).
 * Shared constants are passed in to avoid circular imports with `crash-loop.ts`.
 */
export function renderCrashLoopMultiScript(opts: {
  decisionBundle: string;
  leaseTtlMs: number;
}): string {
  return `#!/bin/sh
# opscrew-crash-loop version ${CRASH_LOOP_MULTI_SCRIPT_VERSION}
# Managed by OpsCrew: multi-server one-time crash-loop auto-rollback controller (Feature 115, ADR 0042).
# Runs every 30s on app as the deploy user via opscrew-crash-loop@<app>.timer. Holds no cloud,
# GitHub or registry credential. Coordinates on .start.lock, watches each web copy independently,
# takes a crashing copy out of load first (unless last healthy), verifies every web and worker
# server before any switch, records once before the first switch, switches app then web copies
# then worker servers one at a time, stops halfway on failure, and keeps actions.log (0640).
set -eu
LC_ALL=C
export LC_ALL

APP="\${OPSCREW_APP:-}"
APPS_DIR="\${OPSCREW_APPS_DIR:-${APPS_DIR}}"
BUNDLE_FILE="\${OPSCREW_DECISION_BUNDLE:-${opts.decisionBundle}}"
EXPECTED_RECIPE_SHA="\${OPSCREW_RECIPE_SHA256:-}"
EXPECTED_BUNDLE_SHA="\${OPSCREW_BUNDLE_SHA256:-}"
EXPECTED_COPY_KEY_SHA="\${OPSCREW_COPY_KEY_SHA256:-}"
NODE_IMAGE="\${OPSCREW_NODE_IMAGE:-}"
LEASE_TTL_MS=${opts.leaseTtlMs}

case "$APP" in ''|-*|*[!a-z0-9-]*) echo "crash-loop: invalid OPSCREW_APP" >&2; exit 2 ;; esac
case "$EXPECTED_RECIPE_SHA" in ''|*[!0-9a-f]*) echo "crash-loop: invalid OPSCREW_RECIPE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_RECIPE_SHA}" -eq 64 ] || { echo "crash-loop: invalid OPSCREW_RECIPE_SHA256 length" >&2; exit 2; }
case "$EXPECTED_BUNDLE_SHA" in ''|*[!0-9a-f]*) echo "crash-loop: invalid OPSCREW_BUNDLE_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_BUNDLE_SHA}" -eq 64 ] || { echo "crash-loop: invalid OPSCREW_BUNDLE_SHA256 length" >&2; exit 2; }
case "$EXPECTED_COPY_KEY_SHA" in ''|*[!0-9a-f]*) echo "crash-loop: invalid OPSCREW_COPY_KEY_SHA256" >&2; exit 2 ;; esac
[ "\${#EXPECTED_COPY_KEY_SHA}" -eq 64 ] || { echo "crash-loop: invalid OPSCREW_COPY_KEY_SHA256 length" >&2; exit 2; }
case "$NODE_IMAGE" in *@sha256:*) ;; *) echo "crash-loop: OPSCREW_NODE_IMAGE must be pinned by @sha256:" >&2; exit 2 ;; esac

APP_DIR="$APPS_DIR/$APP"
CTRL_DIR="$APP_DIR/.controllers"
RECIPE_FILE="$CTRL_DIR/crash-loop.json"
STATE_FILE="$CTRL_DIR/crash-loop.state.json"
ALERTED_FILE="$CTRL_DIR/crash-loop.alerted"
PAUSED_FILE="$CTRL_DIR/paused"
ACTIVE_FILE="$CTRL_DIR/active-copies"
ACTIONS_LOG="$CTRL_DIR/actions.log"
START_SCRIPT="$CTRL_DIR/start.sh"
COPY_KEY="$APP_DIR/${COPY_CONTROL_PRIVATE_KEY_REL}"
KNOWN_HOSTS="$APP_DIR/${CRASH_LOOP_KNOWN_HOSTS_REL}"
LOCK_FILE="$APP_DIR/.start.lock"
RELEASE_FILE="$APP_DIR/.release"
PREV_RELEASE_FILE="$APP_DIR/.release.previous"
ENV_FILE="$APP_DIR/.env"
ENV_PREVIOUS="$APP_DIR/.env.previous"
GATE_DIR="$APP_DIR/${COPY_GATE_DIR_REL}"
GATE_OUT="$APP_DIR/${COPY_GATE_OUT_REL}"

HOLDER="\${INVOCATION_ID:-pid-$$}"
HOLDER=$(printf '%s' "$HOLDER" | tr -cd 'A-Za-z0-9._:-')
[ -n "$HOLDER" ] || HOLDER="pid-$$"

NOW_PAIR=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s')
NOW_ISO=\${NOW_PAIR% *}
NOW_SEC=\${NOW_PAIR#* }
case "$NOW_SEC" in ''|*[!0-9]*) echo "crash-loop: date -u +%s failed" >&2; exit 2 ;; esac
NOW_MS="\${NOW_SEC}000"

${APP_WAITS_FNS}
${controllerRunFns("crash-loop")}${SEE_WAITS_FN}
OBS_FILE=""
REL_MAP_FILE=""
COPIES_TMP=""
cleanup_tmp() {
  rm -f "$OBS_FILE" "$REL_MAP_FILE" "$COPIES_TMP" 2>/dev/null || true
}
on_exit() {
  _rc=$?
  cleanup_tmp
  mark_run "$_rc" || true
}
trap 'on_exit' EXIT

json_clean() {
  printf '%s' "$1" | tr '\\r\\n\\t' '   ' | tr -d '"\\\\'
}

digits() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
}

valid_hex64() {
  case "$1" in ''|*[!0-9a-f]*) return 1 ;; esac
  [ "\${#1}" -eq 64 ]
}

valid_digest() {
  case "$1" in
    ''|*[!a-z0-9._/@:-]*|*@*@*) return 1 ;;
    *@sha256:*) ;;
    *) return 1 ;;
  esac
  _vd_hex=\${1#*@sha256:}
  valid_hex64 "$_vd_hex"
}

file_sha256() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then return 1; fi
  _h=$(sha256sum "$1" 2>/dev/null | cut -d ' ' -f 1) || return 1
  valid_hex64 "$_h" || return 1
  printf '%s' "$_h"
}

env_image_of() {
  if [ ! -f "$1" ] || [ -L "$1" ]; then return 0; fi
  sed -n 's/^APP_IMAGE=//p' "$1" 2>/dev/null | head -n 1 | tr -d '\\r'
}

# Canonical D4 settings hash on app (never printed).
live_settings_hash() {
  _lsh_list=$(
    for _sf in app.env release.db.env worker.db.env; do
      if [ -L "$APP_DIR/$_sf" ]; then exit 2; fi
      if [ -f "$APP_DIR/$_sf" ]; then
        _sf_h=""
        if command -v sha256sum >/dev/null 2>&1; then
          _sf_h=$(sha256sum < "$APP_DIR/$_sf" | cut -c 1-64)
        elif command -v shasum >/dev/null 2>&1; then
          _sf_h=$(shasum -a 256 < "$APP_DIR/$_sf" | cut -c 1-64)
        fi
        valid_hex64 "$_sf_h" || exit 2
        printf '%s:%s\\n' "$_sf" "$_sf_h"
      fi
    done
  ) || return 1
  [ -n "$_lsh_list" ] || return 1
  _lsh_hex=""
  if command -v sha256sum >/dev/null 2>&1; then
    _lsh_hex=$(printf '%s\\n' "$_lsh_list" | sha256sum | cut -c 1-64)
  elif command -v shasum >/dev/null 2>&1; then
    _lsh_hex=$(printf '%s\\n' "$_lsh_list" | shasum -a 256 | cut -c 1-64)
  fi
  valid_hex64 "$_lsh_hex" || return 1
  printf '%s' "$_lsh_hex"
}

json_str_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\"[^\\"]*\\""
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*"/, "", m)
        sub(/"$/, "", m)
        print m
      }
    }'
}

json_num_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*[0-9]+"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        print m
      }
    }'
}

json_bool_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*(true|false)"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        print m
      }
    }'
}

json_str_array_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\\\[[^\\\\]]*\\\\]"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        gsub(/[ \\t\\r\\n]/, "", m)
        print m
      }
    }'
}

json_obj_of() {
  printf '%s' "$2" | awk -v k="$1" '
    { buf = buf " " $0 }
    END {
      pat = "\\"" k "\\"[ \\t\\r\\n]*:[ \\t\\r\\n]*\\\\{[^\\\\}]*\\\\}"
      if (match(buf, pat)) {
        m = substr(buf, RSTART, RLENGTH)
        sub(/^"[^"]+"[ \\t\\r\\n]*:[ \\t\\r\\n]*/, "", m)
        gsub(/[ \\t\\r\\n]/, "", m)
        print m
      }
    }'
}

# append_action <action> <reason> <alertOwner:true|false> [fromDigest] [toDigest] [copiesJson]
append_action() {
  _aa_act=$(json_clean "$1")
  _aa_rsn=$(json_clean "$2")
  _aa_alert=$3
  _aa_from=$(json_clean "\${4:-}")
  _aa_to=$(json_clean "\${5:-}")
  _aa_copies=\${6:-}
  if [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ]; then
    _aa_extra=''
    if [ -n "$_aa_from" ]; then _aa_extra="$_aa_extra,\\"from\\":\\"$_aa_from\\""; fi
    if [ -n "$_aa_to" ]; then _aa_extra="$_aa_extra,\\"to\\":\\"$_aa_to\\""; fi
    if [ -n "$_aa_copies" ]; then _aa_extra="$_aa_extra,\\"copies\\":$_aa_copies"; fi
    (
      umask 027
      printf '{"time":"%s","controller":"crash-loop","recipeHash":"%s","action":"%s","reason":"%s","alertOwner":%s,"holder":"%s"%s}\\n' \\
        "$NOW_ISO" "$EXPECTED_RECIPE_SHA" "$_aa_act" "$_aa_rsn" "$_aa_alert" "$HOLDER" "$_aa_extra" >> "$ACTIONS_LOG"
      chmod 0640 "$ACTIONS_LOG" 2>/dev/null || true
    )
  fi
}

append_action_once() {
  _aao_key=$1
  shift
  case "$1" in refused-* | recipe-changed) RUN=refused ;; esac
  if [ -f "$ALERTED_FILE" ] && [ ! -L "$ALERTED_FILE" ]; then
    _aao_prev=$(sed -n 1p "$ALERTED_FILE" 2>/dev/null || true)
    _aao_at=$(sed -n 2p "$ALERTED_FILE" 2>/dev/null || true)
    if [ "$_aao_prev" = "$_aao_key" ] && digits "$_aao_at" && [ "$_aao_at" -le "$NOW_SEC" ] && [ $((NOW_SEC - _aao_at)) -lt ${REFUSAL_REPEAT_SEC} ]; then
      return 0
    fi
  fi
  append_action "$@"
  if [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ]; then
    (
      umask 027
      _aao_tmp=$(mktemp "$CTRL_DIR/.alerted.XXXXXX")
      printf '%s\\n%s\\n' "$_aao_key" "$NOW_SEC" > "$_aao_tmp"
      chmod 0640 "$_aao_tmp" 2>/dev/null || true
      mv -f "$_aao_tmp" "$ALERTED_FILE"
    )
  fi
}

newest_action() {
  if [ ! -f "$ACTIONS_LOG" ] || [ -L "$ACTIONS_LOG" ]; then return 0; fi
  tail -n 200 "$ACTIONS_LOG" 2>/dev/null | grep '"controller":"crash-loop"' | tail -n 1 || true
}

resolve_alert() {
  append_action "resolved" "$1" false
  rm -f "$ALERTED_FILE"
}

recipe_is_back() {
  if [ "$(json_str_of action "$(newest_action)")" = "recipe-changed" ] && [ "$(json_bool_of disarmed "$(cat "$STATE_FILE" 2>/dev/null || true)")" != "true" ] && ! deploys_paused "$APP_DIR"; then
    EARLIER=$(tail -n 200 "$ACTIONS_LOG" 2>/dev/null | grep '"controller":"crash-loop"' | grep -v '"action":"recipe-changed"' | tail -n 1 || true)
    if [ "$(json_bool_of alertOwner "$EARLIER")" = "true" ]; then
      printf '%s\\n' "$EARLIER" >> "$ACTIONS_LOG"
      rm -f "$ALERTED_FILE"
    else
      resolve_alert "The recipe and the decision program match the approved hashes again."
    fi
  fi
}

write_paused() {
  _wp_from=$(json_clean "$1")
  _wp_to=$(json_clean "$2")
  _wp_rsn=$(json_clean "$3")
  (
    umask 022
    _p_tmp=$(mktemp "$CTRL_DIR/.paused.XXXXXX")
    printf '{"fromDigest":"%s","toDigest":"%s","pausedAt":"%s","reason":"%s"}\\n' \\
      "$_wp_from" "$_wp_to" "$NOW_ISO" "$_wp_rsn" > "$_p_tmp"
    mv -f "$_p_tmp" "$PAUSED_FILE"
  )
}

# write_state <disarmed> <disarmedReason> <rolledBackJson> <leaseHolder> <leaseExpiresMs> [lastRollbackAt] [progress] [failedServer] [serverReleasesJson]
write_state() {
  _ws_dis=$1
  _ws_arm=true
  if [ "$_ws_dis" = "true" ]; then _ws_arm=false; fi
  _ws_rsn=$(json_clean "$2")
  _ws_arr=$3
  _ws_lh=$(json_clean "$4")
  _ws_le=$5
  _ws_lra=$(json_clean "\${6:-}")
  _ws_prog=$(json_clean "\${7:-}")
  _ws_fail=$(json_clean "\${8:-}")
  _ws_rels=\${9:-}
  [ -n "$_ws_arr" ] || _ws_arr='[]'
  _ws_body="{\\"armed\\":$_ws_arm,\\"disarmed\\":$_ws_dis"
  if [ -n "$_ws_rsn" ]; then _ws_body="$_ws_body,\\"disarmedReason\\":\\"$_ws_rsn\\""; fi
  if [ -n "$_ws_lra" ]; then _ws_body="$_ws_body,\\"lastRollbackAt\\":\\"$_ws_lra\\""; fi
  _ws_body="$_ws_body,\\"rolledBackReleases\\":$_ws_arr"
  if [ -n "$_ws_prog" ]; then _ws_body="$_ws_body,\\"rollbackProgress\\":\\"$_ws_prog\\""; fi
  if [ -n "$_ws_fail" ]; then _ws_body="$_ws_body,\\"failedServer\\":\\"$_ws_fail\\""; fi
  if [ -n "$_ws_rels" ]; then _ws_body="$_ws_body,\\"serverReleases\\":$_ws_rels"; fi
  if [ -n "$_ws_lh" ] && digits "$_ws_le"; then
    _ws_body="$_ws_body,\\"lease\\":{\\"holder\\":\\"$_ws_lh\\",\\"expiresAtMs\\":$_ws_le}"
  fi
  _ws_body="$_ws_body}"
  (
    umask 027
    _ws_tmp=$(mktemp "$CTRL_DIR/.state.XXXXXX")
    printf '%s\\n' "$_ws_body" > "$_ws_tmp"
    chmod 0640 "$_ws_tmp" 2>/dev/null || true
    mv -f "$_ws_tmp" "$STATE_FILE"
  )
}

# Helper to call opscrew-copy-control over WireGuard SSH.
# Short timeout on read-only status; no cut-off on rollback so slow health checks complete.
copy_ssh() {
  _cs_addr=$1 _cs_port=$2 _cs_cmd=$3
  _cs_limit=""
  case "$_cs_cmd" in status) _cs_limit="timeout 20" ;; esac
  $_cs_limit ssh -n -o ServerAliveInterval=5 -o ServerAliveCountMax=6 -i "$COPY_KEY" \\
    -o BatchMode=yes \\
    -o StrictHostKeyChecking=yes \\
    -o UserKnownHostsFile="$KNOWN_HOSTS" \\
    -o ConnectTimeout=10 \\
    -p "$_cs_port" \\
    "deploy@$_cs_addr" "$_cs_cmd"
}

# Server release map helpers backed by REL_MAP_FILE (lines of "server digest").
set_server_release() {
  _ssr_name=$1 _ssr_dig=$2
  _ssr_tmp=$(mktemp "$CTRL_DIR/.relmap.XXXXXX")
  if [ -f "$REL_MAP_FILE" ]; then
    awk -v k="$_ssr_name" '$1 != k { print }' "$REL_MAP_FILE" > "$_ssr_tmp"
  else
    : > "$_ssr_tmp"
  fi
  printf '%s %s\\n' "$_ssr_name" "$_ssr_dig" >> "$_ssr_tmp"
  mv -f "$_ssr_tmp" "$REL_MAP_FILE"
}

server_releases_json() {
  _srj_out="{"
  _srj_first=1
  if [ -f "$REL_MAP_FILE" ]; then
    while IFS=' ' read -r _srj_k _srj_v || [ -n "$_srj_k" ]; do
      [ -n "$_srj_k" ] || continue
      if [ "$_srj_first" -eq 1 ]; then _srj_first=0; else _srj_out="$_srj_out,"; fi
      _srj_out="$_srj_out\\"$(json_clean "$_srj_k")\\":\\"$(json_clean "$_srj_v")\\""
    done < "$REL_MAP_FILE"
  fi
  printf '%s}' "$_srj_out"
}

server_releases_text() {
  _srt_out=""
  if [ -f "$REL_MAP_FILE" ]; then
    while IFS=' ' read -r _srt_k _srt_v || [ -n "$_srt_k" ]; do
      [ -n "$_srt_k" ] || continue
      _srt_short="$_srt_v"
      case "$_srt_v" in *@sha256:*) _srt_short="sha256:$(printf '%s' "\${_srt_v##*@sha256:}" | cut -c 1-12)" ;; esac
      _srt_out="\${_srt_out:+$_srt_out, }$_srt_k=$_srt_short"
    done < "$REL_MAP_FILE"
  fi
  printf '%s' "$_srt_out"
}

# Active-copies helpers for edge load balancer (D5).
read_active_copies() {
  ACTIVE_LIST_PRESENT=no
  ACTIVE_SET=" "
  if [ -f "$ACTIVE_FILE" ] && [ ! -L "$ACTIVE_FILE" ]; then
    ACTIVE_LIST_PRESENT=yes
    while IFS= read -r _al || [ -n "$_al" ]; do
      case "$_al" in ''|-*|*[!a-z0-9-]*) continue ;; esac
      ACTIVE_SET="\${ACTIVE_SET}\${_al} "
    done < "$ACTIVE_FILE"
  else
    for _wc in $WEB_COPY_NAMES; do
      ACTIVE_SET="\${ACTIVE_SET}\${_wc} "
    done
  fi
}

write_active_copies_set() {
  _wac_tmp=$(mktemp "$CTRL_DIR/.active-copies.XXXXXX") || return 1
  : > "$_wac_tmp" || { rm -f "$_wac_tmp"; return 1; }
  for _wac_n in $WEB_COPY_NAMES; do
    case "$ACTIVE_SET" in *" $_wac_n "*) printf '%s\\n' "$_wac_n" >> "$_wac_tmp" || { rm -f "$_wac_tmp"; return 1; } ;; esac
  done
  chmod 0640 "$_wac_tmp" 2>/dev/null || true
  mv -f "$_wac_tmp" "$ACTIVE_FILE" || { rm -f "$_wac_tmp"; return 1; }
}

# Writes the active copies and has the front proxy take them up. When it does not, the file goes
# back to the set before ($1), so it never says a copy is out of load (or in) while it isn't.
switch_active_copies() {
  if write_active_copies_set &&
     [ -f "$START_SCRIPT" ] && [ ! -L "$START_SCRIPT" ] && [ -x "$START_SCRIPT" ] &&
     (cd "$APP_DIR" && OPSCREW_CONTROLLER_LOCKED=1 sh "$START_SCRIPT" upstreams >/dev/null 2>&1); then
    return 0
  fi
  ACTIVE_SET=$1
  write_active_copies_set || true
  return 1
}

edge_take_out() {
  _eto_name=$1
  read_active_copies
  case "$ACTIVE_SET" in *" $_eto_name "*) ;; *) return 0 ;; esac
  _eto_old=$ACTIVE_SET
  _eto_new=" "
  for _eto_n in $WEB_COPY_NAMES; do
    if [ "$_eto_n" != "$_eto_name" ]; then
      case "$ACTIVE_SET" in *" $_eto_n "*) _eto_new="\${_eto_new}\${_eto_n} " ;; esac
    fi
  done
  ACTIVE_SET="$_eto_new"
  switch_active_copies "$_eto_old"
}

edge_put_back() {
  _epb_name=$1
  read_active_copies
  case "$ACTIVE_SET" in *" $_epb_name "*) return 0 ;; esac
  _epb_old=$ACTIVE_SET
  ACTIVE_SET="\${ACTIVE_SET}\${_epb_name} "
  switch_active_copies "$_epb_old"
}

app_gate_close() {
  if [ -L "$GATE_DIR" ] || [ -L "$GATE_OUT" ]; then return 1; fi
  mkdir -p "$GATE_DIR" || return 1
  chmod 0755 "$GATE_DIR" 2>/dev/null || true
  touch "$GATE_OUT" || return 1
  chmod 0644 "$GATE_OUT" 2>/dev/null || true
}

app_gate_open() {
  if [ -L "$GATE_DIR" ] || [ -L "$GATE_OUT" ]; then return 1; fi
  rm -f "$GATE_OUT"
}

# 1. Verify recipe and decision bundle SHA-256 against the root-owned unit hashes (ADR 0042 D6).
for _p in "$APP_DIR" "$CTRL_DIR" "$RECIPE_FILE" "$BUNDLE_FILE" "$STATE_FILE" "$ALERTED_FILE" "$PAUSED_FILE" "$ACTIONS_LOG" "$COPY_KEY" "$KNOWN_HOSTS"; do
  if [ -L "$_p" ]; then
    echo "crash-loop: refusing symlink $_p" >&2
    exit 2
  fi
done

ACTUAL_RECIPE_SHA=$(file_sha256 "$RECIPE_FILE" || true)
if [ "$ACTUAL_RECIPE_SHA" != "$EXPECTED_RECIPE_SHA" ]; then
  append_action_once "recipe-changed:\${ACTUAL_RECIPE_SHA:-missing}" "recipe-changed" "Recipe file SHA-256 differs from the approved unit hash; refusing to run." true
  echo "crash-loop: recipe hash mismatch for $APP" >&2
  exit 2
fi
ACTUAL_BUNDLE_SHA=$(file_sha256 "$BUNDLE_FILE" || true)
if [ "$ACTUAL_BUNDLE_SHA" != "$EXPECTED_BUNDLE_SHA" ]; then
  append_action_once "bundle-changed:\${ACTUAL_BUNDLE_SHA:-missing}" "recipe-changed" "Decision bundle SHA-256 differs from the approved unit hash; refusing to run." true
  echo "crash-loop: decision bundle hash mismatch for $APP" >&2
  exit 2
fi

RECIPE_TEXT=$(cat "$RECIPE_FILE")
R_APP=$(json_str_of app "$RECIPE_TEXT")
R_ENV=$(json_str_of environment "$RECIPE_TEXT")
R_THRESHOLD=$(json_num_of restartThreshold "$RECIPE_TEXT")
R_WINDOW=$(json_num_of observationWindowSeconds "$RECIPE_TEXT")
R_SOURCE=$(json_str_of previousReleaseSource "$RECIPE_TEXT")
R_HEALTH=$(json_num_of healthTimeoutSeconds "$RECIPE_TEXT")
R_COPY_KEY_SHA=$(json_str_of copyKeySha256 "$RECIPE_TEXT")
LB_KIND=$(json_str_of loadBalancerKind "$RECIPE_TEXT")
[ -n "$LB_KIND" ] || LB_KIND="edge"
DRAIN_SEC=$(json_num_of drainSeconds "$RECIPE_TEXT")
HEALTH_INTERVAL_SEC=$(json_num_of healthCheckIntervalSeconds "$RECIPE_TEXT")
HEALTH_RETRIES=$(json_num_of healthCheckRetries "$RECIPE_TEXT")
COPY_PROXY_PORT=$(json_num_of copyProxyPort "$RECIPE_TEXT")

case "$DRAIN_SEC" in ''|*[!0-9]*) DRAIN_SEC=15 ;; esac
case "$HEALTH_INTERVAL_SEC" in ''|*[!0-9]*) HEALTH_INTERVAL_SEC=10 ;; esac
case "$HEALTH_RETRIES" in ''|*[!0-9]*) HEALTH_RETRIES=3 ;; esac
case "$COPY_PROXY_PORT" in ''|*[!0-9]*) COPY_PROXY_PORT=${AUTOSCALE_COPY_PROXY_PORT} ;; esac

if [ "$R_APP" != "$APP" ] || [ -z "$R_ENV" ] || ! digits "$R_THRESHOLD" || ! digits "$R_WINDOW" || [ "$R_SOURCE" != "recorded-digest" ] || [ "$R_COPY_KEY_SHA" != "$EXPECTED_COPY_KEY_SHA" ]; then
  append_action_once "recipe-invalid:$ACTUAL_RECIPE_SHA" "recipe-changed" "Recipe file contents failed validation; refusing to run." true
  echo "crash-loop: invalid recipe contents for $APP" >&2
  exit 2
fi

# Extract copies table: lines of "name address sshPort role" in recipe order (web copies, then workers).
COPIES_TABLE=$(awk '
  /^  "copies": \\[/ { in_c = 1; next }
  in_c && /^  \\]/ { in_c = 0; next }
  in_c && /"name":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); name=v }
  in_c && /"address":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); addr=v }
  in_c && /"sshPort":/ { v=$0; sub(/^.*:[ \\t]*/, "", v); sub(/,?[ \\t]*$/, "", v); port=v }
  in_c && /"role":/ { v=$0; sub(/^.*:[ \\t]*"/, "", v); sub(/",?[ \\t]*$/, "", v); role=v; if (name != "" && addr != "" && port != "" && role != "") { print name " " addr " " port " " role; name=""; addr=""; port=""; role="" } }
' "$RECIPE_FILE")

WEB_COPY_NAMES=""
ALL_COPY_NAMES=""
COPY_COUNT=0
COPIES_TMP=$(mktemp "$CTRL_DIR/.copies.XXXXXX")
printf '%s\\n' "$COPIES_TABLE" > "$COPIES_TMP"
while IFS=' ' read -r _cn _ca _cp _cr || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  COPY_COUNT=$((COPY_COUNT + 1))
  ALL_COPY_NAMES="\${ALL_COPY_NAMES:+$ALL_COPY_NAMES }$_cn"
  if [ "$_cr" = "web" ]; then
    WEB_COPY_NAMES="\${WEB_COPY_NAMES:+$WEB_COPY_NAMES }$_cn"
  fi
done < "$COPIES_TMP"

if [ "$COPY_COUNT" -gt 0 ]; then
  if [ ! -f "$COPY_KEY" ] || [ ! -f "$KNOWN_HOSTS" ]; then
    append_action_once "missing-copy-key:$ACTUAL_RECIPE_SHA" "refused-state" "Copy-control SSH key or known_hosts is missing on app; refusing to run." true
    exit 1
  fi
fi

if digits "$R_HEALTH"; then LEASE_TTL_MS=$((LEASE_TTL_MS + (1 + COPY_COUNT) * 2000 * R_HEALTH)); fi

# 2. Take non-blocking .start.lock (ADR 0042 D6).
[ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] || exit 0
exec 9>"$LOCK_FILE"
flock -n 9 || { RUN=busy; exit 0; }

recipe_is_back

if see_waits; then exit 0; fi

# 3. Read existing controller state FIRST to catch an interrupted rollback (SC-11503).
DISARMED=false
DISARMED_REASON=''
LAST_ROLLBACK_AT=''
ROLLED_BACK_JSON='[]'
EXISTING_LEASE_HOLDER=''
EXISTING_LEASE_EXPIRES_MS=''
EXISTING_PROGRESS=''
EXISTING_FAILED_SERVER=''
EXISTING_RELEASES_JSON=''
if [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ]; then
  STATE_TEXT=$(cat "$STATE_FILE")
  _st_dis=$(json_bool_of disarmed "$STATE_TEXT")
  _st_arm=$(json_bool_of armed "$STATE_TEXT")
  if [ "$_st_dis" = "true" ] || [ "$_st_arm" = "false" ]; then DISARMED=true; fi
  DISARMED_REASON=$(json_str_of disarmedReason "$STATE_TEXT")
  LAST_ROLLBACK_AT=$(json_str_of lastRollbackAt "$STATE_TEXT")
  _st_arr=$(json_str_array_of rolledBackReleases "$STATE_TEXT")
  if [ -n "$_st_arr" ]; then ROLLED_BACK_JSON=$_st_arr; fi
  EXISTING_LEASE_HOLDER=$(json_str_of holder "$STATE_TEXT")
  EXISTING_LEASE_EXPIRES_MS=$(json_num_of expiresAtMs "$STATE_TEXT")
  EXISTING_PROGRESS=$(json_str_of rollbackProgress "$STATE_TEXT")
  EXISTING_FAILED_SERVER=$(json_str_of failedServer "$STATE_TEXT")
  EXISTING_RELEASES_JSON=$(json_obj_of serverReleases "$STATE_TEXT")
fi

# SC-11503: because we hold kernel-enforced .start.lock, an "in-progress" rollbackProgress in
# state proves a prior invocation was killed mid-rollback. Report the actual releases per server
# and never start a second rollback.
if [ "$EXISTING_PROGRESS" = "in-progress" ]; then
  REL_MAP_FILE=$(mktemp "$CTRL_DIR/.relmap.XXXXXX")
  _app_now=$(env_image_of "$ENV_FILE")
  [ -n "$_app_now" ] || _app_now="unknown"
  set_server_release "app" "$_app_now"
  while IFS=' ' read -r _cn _ca _cp _cr || [ -n "$_cn" ]; do
    [ -n "$_cn" ] || continue
    _st=$(copy_ssh "$_ca" "$_cp" status 2>/dev/null || true)
    _rd=$(json_str_of runningDigest "$_st")
    [ -n "$_rd" ] || _rd=$(json_str_of "$_cn" "$EXISTING_RELEASES_JSON")
    [ -n "$_rd" ] || _rd="unknown"
    set_server_release "$_cn" "$_rd"
  done < "$COPIES_TMP"
  _rel_json=$(server_releases_json)
  _rel_txt=$(server_releases_text)
  if [ ! -f "$PAUSED_FILE" ]; then
    write_paused "unknown" "unknown" "crash-loop-rollback-interrupted"
  fi
  write_state true "rollback interrupted halfway" "$ROLLED_BACK_JSON" '' '' "\${LAST_ROLLBACK_AT:-$NOW_ISO}" "interrupted" "$EXISTING_FAILED_SERVER" "$_rel_json"
  rm -f "$ALERTED_FILE" 2>/dev/null || true
  append_action "rollback-failed" "A previous crash-loop rollback was interrupted halfway; deploys stay paused and no second rollback was started. Releases: $_rel_txt." true
  exit 0
fi

# 4. Read .release on app and return immediately outside the observation window.
if [ ! -f "$RELEASE_FILE" ] || [ -L "$RELEASE_FILE" ]; then
  exit 0
fi
REL_TEXT=$(cat "$RELEASE_FILE")
REL_DIGEST=$(json_str_of digest "$REL_TEXT")
REL_FINISHED_MS=$(json_num_of finishedAtMs "$REL_TEXT")
REL_OUTCOME=$(json_str_of outcome "$REL_TEXT")
REL_MIG=$(json_str_of migrationRecord "$REL_TEXT")
REL_SET_HASH=$(json_str_of settingsHash "$REL_TEXT")

valid_digest "$REL_DIGEST" || exit 0
digits "$REL_FINISHED_MS" && [ "$REL_FINISHED_MS" -gt 0 ] || exit 0
[ "$REL_OUTCOME" = "finished" ] || exit 0

ELAPSED_MS=$((NOW_MS - REL_FINISHED_MS))
WINDOW_MS=$((R_WINDOW * 1000))
if [ "$ELAPSED_MS" -lt 0 ] || [ "$ELAPSED_MS" -gt "$WINDOW_MS" ]; then
  exit 0
fi

if [ "$DISARMED" != "true" ] && deploys_paused "$APP_DIR"; then
  RUN=paused
  exit 0
fi

if [ -n "$EXISTING_LEASE_HOLDER" ] && digits "$EXISTING_LEASE_EXPIRES_MS" && [ "$EXISTING_LEASE_EXPIRES_MS" -gt "$NOW_MS" ]; then
  RUN=busy
  exit 0
fi

# 5. Observe app and every kept web and worker server (FR-11501, FR-11503).
APP_RESTARTS=0
APP_RUNNING=false
WEB_CIDS=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --filter "label=com.docker.compose.service=app" -q 2>/dev/null || true)
for cid in $WEB_CIDS; do
  _info=$(docker inspect --format '{{.Config.Image}} {{.State.Running}} {{.RestartCount}}' "$cid" 2>/dev/null || true)
  set -- $_info
  _img=\${1:-}
  _run=\${2:-false}
  _rc=\${3:-0}
  [ "$_img" = "$REL_DIGEST" ] || continue
  if [ "$_run" = "true" ]; then APP_RUNNING=true; fi
  if digits "$_rc"; then APP_RESTARTS=$((APP_RESTARTS + _rc)); fi
done

PREV_MIG=''
PREV_REL_DIGEST=''
PREV_SET_HASH=''
if [ -f "$PREV_RELEASE_FILE" ] && [ ! -L "$PREV_RELEASE_FILE" ]; then
  PREV_REL_TEXT=$(cat "$PREV_RELEASE_FILE")
  PREV_MIG=$(json_str_of migrationRecord "$PREV_REL_TEXT")
  PREV_REL_DIGEST=$(json_str_of digest "$PREV_REL_TEXT")
  PREV_SET_HASH=$(json_str_of settingsHash "$PREV_REL_TEXT")
fi

PREV_IMAGE=$(env_image_of "$ENV_PREVIOUS")
VERIFIED_PREV_IMAGE=''
if [ -n "$PREV_IMAGE" ] && valid_digest "$PREV_IMAGE"; then
  if docker image inspect "$PREV_IMAGE" >/dev/null 2>&1; then
    VERIFIED_PREV_IMAGE=$PREV_IMAGE
  fi
fi

# D4: verify settings hash on app (never printed).
APP_SETTINGS_STATE=unknown
APP_LIVE_SET_HASH=$(live_settings_hash || true)
if valid_hex64 "$REL_SET_HASH" && valid_hex64 "$PREV_SET_HASH" && valid_hex64 "$APP_LIVE_SET_HASH"; then
  if [ "$REL_SET_HASH" = "$PREV_SET_HASH" ] && [ "$REL_SET_HASH" = "$APP_LIVE_SET_HASH" ]; then
    APP_SETTINGS_STATE=true
  else
    APP_SETTINGS_STATE=false
  fi
fi

APP_GATE_CLOSED=no
if [ "$LB_KIND" = "provider" ] && [ -e "$GATE_OUT" ]; then APP_GATE_CLOSED=yes; fi

read_active_copies

# Probe every copy in COPIES_TABLE.
# OBS_FILE columns: name addr port role reachable running restarts gate curDigest runDigest prevDigest prevImgOk setOk hasStart busy wasInLoad
OBS_FILE=$(mktemp "$CTRL_DIR/.obs.XXXXXX")
: > "$OBS_FILE"
MAX_WEB_RESTARTS=$APP_RESTARTS
while IFS=' ' read -r _cn _ca _cp _cr || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  _raw=$(copy_ssh "$_ca" "$_cp" status 2>/dev/null) || _raw=""
  if [ -z "$_raw" ]; then
    printf '%s %s %s %s no false 0 unknown - - - false null false true no\\n' "$_cn" "$_ca" "$_cp" "$_cr" >> "$OBS_FILE"
    continue
  fi
  _c_run=$(json_bool_of running "$_raw")
  _c_rst=$(json_num_of restarts "$_raw")
  _c_gate=$(json_str_of gate "$_raw")
  _c_cur=$(json_str_of currentDigest "$_raw")
  _c_rd=$(json_str_of runningDigest "$_raw")
  _c_prev=$(json_str_of previousDigest "$_raw")
  _c_pimg=$(json_bool_of previousImagePresent "$_raw")
  _c_set=$(printf '%s' "$_raw" | awk '{ if (match($0, /"settingsUnchanged"[ \\t]*:[ \\t]*(true|false|null)/)) { m=substr($0, RSTART, RLENGTH); sub(/^[^:]*:[ \\t]*/, "", m); print m } }')
  _c_start=$(json_bool_of hasStartScript "$_raw")
  _c_busy=$(json_bool_of busy "$_raw")
  [ "$_c_run" = "true" ] || _c_run=false
  digits "$_c_rst" || _c_rst=0
  [ -n "$_c_gate" ] || _c_gate=open
  [ -n "$_c_cur" ] || _c_cur="-"
  [ -n "$_c_rd" ] || _c_rd="-"
  [ -n "$_c_prev" ] || _c_prev="-"
  [ "$_c_pimg" = "true" ] || _c_pimg=false
  [ -n "$_c_set" ] || _c_set=null
  [ "$_c_start" = "true" ] || _c_start=false
  [ "$_c_busy" = "false" ] || _c_busy=true

  _was_in=no
  if [ "$_cr" = "web" ]; then
    if [ "$LB_KIND" = "provider" ]; then
      if [ "$_c_gate" != "closed" ]; then _was_in=yes; fi
    else
      case "$ACTIVE_SET" in *" $_cn "*) _was_in=yes ;; esac
    fi
    # FR-11501: each web copy's restarts checked on its own (never summed; workers never trigger).
    if [ "$_c_rst" -gt "$MAX_WEB_RESTARTS" ]; then
      MAX_WEB_RESTARTS=$_c_rst
    fi
  fi
  printf '%s %s %s %s yes %s %s %s %s %s %s %s %s %s %s %s\\n' \\
    "$_cn" "$_ca" "$_cp" "$_cr" "$_c_run" "$_c_rst" "$_c_gate" "$_c_cur" "$_c_rd" "$_c_prev" "$_c_pimg" "$_c_set" "$_c_start" "$_c_busy" "$_was_in" >> "$OBS_FILE"
done < "$COPIES_TMP"

# 6. Write lease under .start.lock BEFORE invoking the decision container (ADR 0042 D6).
LEASE_EXPIRES_MS=$((NOW_MS + LEASE_TTL_MS))
write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"

MARKERS_JSON='{'
_m_sep=''
if valid_hex64 "$REL_MIG"; then
  MARKERS_JSON="$MARKERS_JSON\\"currentMigrationRecord\\":\\"$REL_MIG\\""
  _m_sep=','
fi
if valid_hex64 "$PREV_MIG"; then
  MARKERS_JSON="$MARKERS_JSON\${_m_sep}\\"previousMigrationRecord\\":\\"$PREV_MIG\\""
fi
MARKERS_JSON="$MARKERS_JSON}"

STATE_IN_JSON="{\\"disarmed\\":$DISARMED"
if [ -n "$DISARMED_REASON" ]; then
  STATE_IN_JSON="$STATE_IN_JSON,\\"disarmedReason\\":\\"$(json_clean "$DISARMED_REASON")\\""
fi
STATE_IN_JSON="$STATE_IN_JSON,\\"rolledBackReleases\\":$ROLLED_BACK_JSON}"

SOURCES_JSON='{}'
if [ -n "$VERIFIED_PREV_IMAGE" ]; then
  SOURCES_JSON="{\\"recordedDigestImage\\":\\"$VERIFIED_PREV_IMAGE\\"}"
fi

INPUT_JSON="{\\"controller\\":\\"crash-loop\\",\\"policy\\":{\\"app\\":\\"$R_APP\\",\\"environment\\":\\"$R_ENV\\",\\"restartThreshold\\":$R_THRESHOLD,\\"observationWindowSeconds\\":$R_WINDOW,\\"previousReleaseSource\\":\\"$R_SOURCE\\"},\\"state\\":$STATE_IN_JSON,\\"observation\\":{\\"releaseDigest\\":\\"$REL_DIGEST\\",\\"initialHealthCheckPassed\\":true,\\"deployedAtMs\\":$REL_FINISHED_MS,\\"restartCount\\":$MAX_WEB_RESTARTS,\\"releaseMarkers\\":$MARKERS_JSON},\\"sources\\":$SOURCES_JSON,\\"nowMs\\":$NOW_MS}"

DECISION_JSON=$(printf '%s\\n' "$INPUT_JSON" | docker run --rm -i --pull=never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --pids-limit 64 --memory 128m -v "$BUNDLE_FILE:/controller/decision.mjs:ro" "$NODE_IMAGE" node /controller/decision.mjs 2>/dev/null) || DECISION_JSON=''

DEC_ACTION=$(json_str_of action "$DECISION_JSON")
DEC_REASON=$(json_str_of reason "$DECISION_JSON")
DEC_FROM=$(json_str_of fromDigest "$DECISION_JSON")
DEC_TO=$(json_str_of toDigest "$DECISION_JSON")
DEC_DB_STEP=$(json_str_of databaseStep "$DECISION_JSON")
DEC_KEEP_SERVERS=$(json_bool_of keepServers "$DECISION_JSON")
DEC_KEEP_VOLUMES=$(json_bool_of keepDataVolumes "$DECISION_JSON")
DEC_DISARM=$(json_bool_of disarmController "$DECISION_JSON")

# Fast-path exits that must never touch load or servers.
case "$DEC_ACTION" in
  noop)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
    NEWEST=$(newest_action)
    if [ "$DISARMED" = "false" ] && [ "$(json_bool_of alertOwner "$NEWEST")" = "true" ] &&
       awk -v alert="$(json_str_of time "$NEWEST")" -v release="$(json_str_of finishedAt "$REL_TEXT")" 'BEGIN { exit !(release "" > alert "") }'; then
      resolve_alert "A later release passed its health checks."
    fi
    exit 0
    ;;
  disarmed | already-rolled-back)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
    # Only the newest line is the alert: the one that says where a rollback stopped stays it.
    if [ "$DISARMED" != "true" ] || [ "$(json_str_of action "$(newest_action)")" != "rollback-failed" ]; then
      append_action_once "$DEC_ACTION:$REL_DIGEST:$VERIFIED_PREV_IMAGE" "$DEC_ACTION" "\${DEC_REASON:-Stopped without rolling back}" true "$REL_DIGEST" "$VERIFIED_PREV_IMAGE"
    fi
    exit 0
    ;;
esac

# 7. FR-11502: a web copy crossed the threshold -> take crashing copy out of load first,
#    unless it is the last healthy copy (both edge and provider balancers, D5/FR-11508).
HEALTHY_IN_LOAD=0
HEALTHY_REMOTE_IN_LOAD=0
if [ "$APP_RUNNING" = "true" ] && [ "$APP_RESTARTS" -lt "$R_THRESHOLD" ] && [ "$APP_GATE_CLOSED" = "no" ]; then
  HEALTHY_IN_LOAD=$((HEALTHY_IN_LOAD + 1))
fi
while IFS=' ' read -r _cn _ca _cp _cr _creach _crun _crst _cgate _ccur _crd _cprev _cpimg _cset _cstart _cbusy _cwin || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  if [ "$_cr" = "web" ] && [ "$_creach" = "yes" ] && [ "$_crun" = "true" ] && [ "$_crst" -lt "$R_THRESHOLD" ] && [ "$_cwin" = "yes" ]; then
    HEALTHY_IN_LOAD=$((HEALTHY_IN_LOAD + 1))
    HEALTHY_REMOTE_IN_LOAD=$((HEALTHY_REMOTE_IN_LOAD + 1))
  fi
done < "$OBS_FILE"

TAKEN_OUT=" "
if [ "$MAX_WEB_RESTARTS" -ge "$R_THRESHOLD" ]; then
  # Take crashing remote web copies out if at least one healthy copy stays in load. Only a copy
  # that did leave load counts as taken out: the rollback tries the others again and stops there.
  while IFS=' ' read -r _cn _ca _cp _cr _creach _crun _crst _cgate _ccur _crd _cprev _cpimg _cset _cstart _cbusy _cwin || [ -n "$_cn" ]; do
    [ -n "$_cn" ] || continue
    if [ "$_cr" = "web" ] && [ "$_creach" = "yes" ] && [ "$_crst" -ge "$R_THRESHOLD" ] && [ "$_cwin" = "yes" ]; then
      if [ "$HEALTHY_IN_LOAD" -ge 1 ]; then
        if [ "$LB_KIND" = "provider" ]; then
          copy_ssh "$_ca" "$_cp" gate-close >/dev/null 2>&1 || continue
        else
          edge_take_out "$_cn" || continue
        fi
        TAKEN_OUT="\${TAKEN_OUT}\${_cn} "
      fi
    fi
  done < "$OBS_FILE"
  # Behind a provider LB, app itself can also leave load via 112's gate when a healthy remote copy serves.
  if [ "$LB_KIND" = "provider" ] && [ "$APP_RESTARTS" -ge "$R_THRESHOLD" ] && [ "$APP_GATE_CLOSED" = "no" ] && [ "$HEALTHY_REMOTE_IN_LOAD" -ge 1 ]; then
    if app_gate_close; then
      APP_GATE_CLOSED=yes
      TAKEN_OUT="\${TAKEN_OUT}app "
    fi
  fi
fi

taken_out_note() {
  _ton=$(printf '%s' "$TAKEN_OUT" | sed 's/^ *//; s/ *$//')
  if [ -n "$_ton" ]; then
    printf ' Crashing copy taken out of load: %s.' "$_ton"
  fi
}

# 8. FR-11503: check every precondition across app and every kept web and worker server before
#    switching anything. If any condition fails or is unknown, switch nothing and alert naming which.
case "$DEC_ACTION" in
  stop-schema-unknown | stop-invalid-target)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
    append_action_once "$DEC_ACTION:$REL_DIGEST:$VERIFIED_PREV_IMAGE" "$DEC_ACTION" "\${DEC_REASON:-Stopped without rolling back}.$(taken_out_note)" true "$REL_DIGEST" "$VERIFIED_PREV_IMAGE"
    exit 0
    ;;
  rollback-once) ;;
  *)
    write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
    append_action_once "unexpected-decision:$REL_DIGEST:\${DEC_ACTION:-empty}" "refused-decision" "Decision container returned an unexpected action or failed; refusing to act.$(taken_out_note)" true "$REL_DIGEST" ""
    exit 3
    ;;
esac

if [ "$DISARMED" = "true" ] || [ "$MAX_WEB_RESTARTS" -lt "$R_THRESHOLD" ] || \\
   [ "$DEC_FROM" != "$REL_DIGEST" ] || [ -z "$VERIFIED_PREV_IMAGE" ] || [ "$DEC_TO" != "$VERIFIED_PREV_IMAGE" ] || \\
   [ "$DEC_TO" = "$DEC_FROM" ] || [ "$DEC_DB_STEP" != "keep" ] || \\
   [ "$DEC_KEEP_SERVERS" != "true" ] || [ "$DEC_KEEP_VOLUMES" != "true" ] || [ "$DEC_DISARM" != "true" ]; then
  write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
  append_action_once "refused-decision:$REL_DIGEST:$DEC_TO" "refused-decision" "Decision container returned an invalid or out-of-bounds rollback decision; refusing to act.$(taken_out_note)" true "$REL_DIGEST" "$DEC_TO"
  exit 3
fi

PRECOND_KEY=""
PRECOND_MSG=""

if [ ! -f "$START_SCRIPT" ] || [ -L "$START_SCRIPT" ] || [ ! -x "$START_SCRIPT" ]; then
  PRECOND_KEY="missing-start:app:$DEC_FROM"
  PRECOND_MSG="Kept deploy start script (.controllers/start.sh) is missing or not executable on app; nothing was switched."
elif [ "$PREV_REL_DIGEST" != "$DEC_TO" ]; then
  PRECOND_KEY="prev-mismatch:app:$DEC_FROM"
  PRECOND_MSG="Previous release record (.release.previous) on app does not match .env.previous; nothing was switched."
elif [ "$APP_SETTINGS_STATE" = "false" ]; then
  PRECOND_KEY="settings-changed:app:$DEC_FROM"
  PRECOND_MSG="App settings on server app changed since the previous release was good; nothing was switched."
elif [ "$APP_SETTINGS_STATE" != "true" ]; then
  PRECOND_KEY="settings-unknown:app:$DEC_FROM"
  PRECOND_MSG="App settings state on server app is unknown (missing settingsHash in release records); nothing was switched."
fi

if [ -z "$PRECOND_MSG" ]; then
  while IFS=' ' read -r _cn _ca _cp _cr _creach _crun _crst _cgate _ccur _crd _cprev _cpimg _cset _cstart _cbusy _cwin || [ -n "$_cn" ]; do
    [ -n "$_cn" ] || continue
    if [ "$_creach" != "yes" ]; then
      PRECOND_KEY="unreachable:$_cn:$DEC_FROM"
      PRECOND_MSG="Server $_cn did not answer; nothing was switched."
      break
    elif [ "$_cbusy" != "false" ]; then
      PRECOND_KEY="busy:$_cn:$DEC_FROM"
      PRECOND_MSG="Another operation or hold is active on server $_cn; nothing was switched."
      break
    elif [ "$_ccur" != "$DEC_FROM" ]; then
      PRECOND_KEY="release-mismatch:$_cn:$DEC_FROM"
      PRECOND_MSG="Server $_cn does not run the same release as app; nothing was switched."
      break
    elif [ "$_cprev" != "$DEC_TO" ]; then
      PRECOND_KEY="prev-mismatch:$_cn:$DEC_FROM"
      PRECOND_MSG="Server $_cn does not hold the same previous release as app; nothing was switched."
      break
    elif [ "$_cpimg" != "true" ]; then
      PRECOND_KEY="image-missing:$_cn:$DEC_FROM"
      PRECOND_MSG="Server $_cn is missing the previous release image; nothing was switched."
      break
    elif [ "$_cset" = "false" ]; then
      PRECOND_KEY="settings-changed:$_cn:$DEC_FROM"
      PRECOND_MSG="App settings on server $_cn changed since the previous release was good; nothing was switched."
      break
    elif [ "$_cset" != "true" ]; then
      PRECOND_KEY="settings-unknown:$_cn:$DEC_FROM"
      PRECOND_MSG="App settings state on server $_cn is unknown; nothing was switched."
      break
    elif [ "$_cstart" != "true" ]; then
      PRECOND_KEY="missing-start:$_cn:$DEC_FROM"
      PRECOND_MSG="Kept deploy start script (.controllers/start.sh) is missing on server $_cn; nothing was switched."
      break
    fi
  done < "$OBS_FILE"
fi

if [ -n "$PRECOND_MSG" ]; then
  write_state "$DISARMED" "$DISARMED_REASON" "$ROLLED_BACK_JSON" '' '' "$LAST_ROLLBACK_AT" "$EXISTING_PROGRESS" "$EXISTING_FAILED_SERVER" "$EXISTING_RELEASES_JSON"
  append_action_once "$PRECOND_KEY" "refused-state" "$PRECOND_MSG$(taken_out_note)" true "$DEC_FROM" "$DEC_TO"
  exit 0
fi

# 9. FR-11505 & SC-11503: record the rollback and pause deploys BEFORE the very first switch.
if [ "$ROLLED_BACK_JSON" = "[]" ]; then
  NEXT_ROLLED_JSON="[\\"$DEC_FROM\\"]"
else
  NEXT_ROLLED_JSON="\${ROLLED_BACK_JSON%]},\\"$DEC_FROM\\"]"
fi

REL_MAP_FILE=$(mktemp "$CTRL_DIR/.relmap.XXXXXX")
set_server_release "app" "$DEC_FROM"
while IFS=' ' read -r _cn _ca _cp _cr _rest || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  set_server_release "$_cn" "$DEC_FROM"
done < "$OBS_FILE"

write_paused "$DEC_FROM" "$DEC_TO" "crash-loop-rollback"
write_state true "rolling back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO" "in-progress" "" "$(server_releases_json)"

fail_halfway() {
  _fh_server=$1
  _fh_why=$2
  _fh_load=\${3:-that server stays out of load}
  _fh_json=$(server_releases_json)
  _fh_txt=$(server_releases_text)
  write_paused "$DEC_FROM" "$DEC_TO" "crash-loop-rollback-failed"
  write_state true "rollback failed on $_fh_server from $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" '' '' "$NOW_ISO" "failed" "$_fh_server" "$_fh_json"
  rm -f "$ALERTED_FILE" 2>/dev/null || true
  append_action "rollback-failed" "Rollback stopped on $_fh_server ($_fh_why); $_fh_load and deploys stay paused. Releases: $_fh_txt." true "$DEC_FROM" "$DEC_TO"
  exit 1
}

wait_provider_drain() {
  _wpd_sec=$((HEALTH_INTERVAL_SEC * HEALTH_RETRIES + DRAIN_SEC))
  if [ "$_wpd_sec" -gt 0 ]; then sleep "$_wpd_sec"; fi
}

wait_edge_drain() {
  if [ "$DRAIN_SEC" -gt 0 ]; then sleep "$DRAIN_SEC"; fi
}

# 10a. FR-11504: switch app first (behind provider LB, gate out if another healthy copy serves;
#      behind edge LB, switch in place per D5).
if [ "$LB_KIND" = "provider" ] && [ "$APP_GATE_CLOSED" = "no" ] && [ "$HEALTHY_REMOTE_IN_LOAD" -ge 1 ]; then
  # A gate that can't close leaves app in load, so it is switched in place, as behind edge LB.
  if app_gate_close; then
    APP_GATE_CLOSED=yes
    wait_provider_drain
  fi
elif [ "$LB_KIND" = "provider" ] && [ "$APP_GATE_CLOSED" = "yes" ]; then
  case "$TAKEN_OUT" in *" app "*) wait_provider_drain ;; esac
fi

(cd "$APP_DIR" && OPSCREW_CONTROLLER_ROLLBACK=1 "$START_SCRIPT" "$DEC_TO" rollback) &
_rb_pid=$!
_rb_sec=0
while kill -0 "$_rb_pid" 2>/dev/null; do
  sleep 1
  _rb_sec=$((_rb_sec + 1))
  if [ $((_rb_sec % 240)) -eq 0 ]; then mark_run 0 || true; fi
done
if ! wait "$_rb_pid"; then
  _app_load=
  [ "$APP_GATE_CLOSED" = "yes" ] || _app_load="that server may still be in load"
  fail_halfway "app" "start.sh rollback failed" "$_app_load"
fi

# app is now healthy on DEC_TO.
if [ "$LB_KIND" = "provider" ] && [ "$APP_GATE_CLOSED" = "yes" ]; then
  app_gate_open || true
  APP_GATE_CLOSED=no
fi
set_server_release "app" "$DEC_TO"
write_state true "rolling back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO" "in-progress" "" "$(server_releases_json)"

# 10b. FR-11504: switch each web copy one at a time, taking it out of load first and verifying
#      health before rejoining load and before moving to the next server.
while IFS=' ' read -r _cn _ca _cp _cr _creach _crun _crst _cgate _ccur _crd _cprev _cpimg _cset _cstart _cbusy _cwin || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  [ "$_cr" = "web" ] || continue

  _already_out=no
  case "$TAKEN_OUT" in *" $_cn "*) _already_out=yes ;; esac

  if [ "$_cwin" = "yes" ]; then
    if [ "$LB_KIND" = "provider" ]; then
      if [ "$_already_out" = "no" ]; then
        copy_ssh "$_ca" "$_cp" gate-close >/dev/null 2>&1 || fail_halfway "$_cn" "could not close health gate" "that server may still be in load"
      fi
      wait_provider_drain
    else
      if [ "$_already_out" = "no" ]; then
        edge_take_out "$_cn" || fail_halfway "$_cn" "could not remove copy from front proxy" "that server may still be in load"
      fi
      wait_edge_drain
    fi
  fi

  copy_ssh "$_ca" "$_cp" "rollback $DEC_TO" >/dev/null 2>&1 &
  _rb_pid=$!
  _rb_sec=0
  while kill -0 "$_rb_pid" 2>/dev/null; do
    sleep 1
    _rb_sec=$((_rb_sec + 1))
    if [ $((_rb_sec % 240)) -eq 0 ]; then mark_run 0 || true; fi
  done
  if ! wait "$_rb_pid"; then
    fail_halfway "$_cn" "copy rollback failed"
  fi

  _post=$(copy_ssh "$_ca" "$_cp" status 2>/dev/null || true)
  _post_run=$(json_bool_of running "$_post")
  _post_cur=$(json_str_of currentDigest "$_post")
  if [ "$_post_run" != "true" ] || [ "$_post_cur" != "$DEC_TO" ]; then
    fail_halfway "$_cn" "copy did not report healthy on the previous release"
  fi

  set_server_release "$_cn" "$DEC_TO"
  write_state true "rolling back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO" "in-progress" "" "$(server_releases_json)"

  # Rejoin load only if this web copy was active before the rollback (kept stopped copies stay out).
  if [ "$_cwin" = "yes" ]; then
    if [ "$LB_KIND" = "provider" ]; then
      copy_ssh "$_ca" "$_cp" gate-open >/dev/null 2>&1 || fail_halfway "$_cn" "could not open health gate after rollback"
    else
      edge_put_back "$_cn" || fail_halfway "$_cn" "could not return copy to front proxy"
    fi
  fi
done < "$OBS_FILE"

# 10c. FR-11504: switch each worker server one at a time after all web copies are healthy.
while IFS=' ' read -r _cn _ca _cp _cr _creach _crun _crst _cgate _ccur _crd _cprev _cpimg _cset _cstart _cbusy _cwin || [ -n "$_cn" ]; do
  [ -n "$_cn" ] || continue
  [ "$_cr" = "worker" ] || continue

  copy_ssh "$_ca" "$_cp" "rollback $DEC_TO" >/dev/null 2>&1 &
  _rb_pid=$!
  _rb_sec=0
  while kill -0 "$_rb_pid" 2>/dev/null; do
    sleep 1
    _rb_sec=$((_rb_sec + 1))
    if [ $((_rb_sec % 240)) -eq 0 ]; then mark_run 0 || true; fi
  done
  if ! wait "$_rb_pid"; then
    fail_halfway "$_cn" "worker server rollback failed"
  fi

  _post=$(copy_ssh "$_ca" "$_cp" status 2>/dev/null || true)
  _post_cur=$(json_str_of currentDigest "$_post")
  if [ "$_post_cur" != "$DEC_TO" ]; then
    fail_halfway "$_cn" "worker server did not report the previous release"
  fi

  set_server_release "$_cn" "$DEC_TO"
  write_state true "rolling back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" "$HOLDER" "$LEASE_EXPIRES_MS" "$NOW_ISO" "in-progress" "" "$(server_releases_json)"
done < "$OBS_FILE"

# 10d. All servers rolled back cleanly.
COPIES_JSON='["app"'
for _cn in $ALL_COPY_NAMES; do
  COPIES_JSON="$COPIES_JSON,\\"$_cn\\""
done
COPIES_JSON="$COPIES_JSON]"

write_paused "$DEC_FROM" "$DEC_TO" "crash-loop-rollback"
write_state true "rolled back $DEC_FROM to $DEC_TO" "$NEXT_ROLLED_JSON" '' '' "$NOW_ISO" "completed" "" "$(server_releases_json)"
rm -f "$ALERTED_FILE" 2>/dev/null || true
append_action "rollback-once" "\${DEC_REASON:-Rolled back once on crash loop}" true "$DEC_FROM" "$DEC_TO" "$COPIES_JSON"
exit 0
`;
}
