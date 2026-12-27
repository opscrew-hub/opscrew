// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * `prepare`, `hold`, `settle` and `release` phases of the `game-migrate` root host step
 * (feature 092, plan.md D4, D5, D8, D9, research.md R1 & R6, spec FR-9222, FR-9227, T9205).
 *
 * Security & safety invariants:
 * - Every mutating `apply` script inlines `GAME_MIGRATE_DIR_AND_LOCK_HELPERS` and holds `flock -n 9`
 *   on `<id>/lock` for the entire script lifetime.
 * - All external values passed to `awk` travel via `ENVIRON[...]` (never `awk -v`).
 * - Symbolic links on parent directories, the app directory, the move marker, `compose.yaml`,
 *   Compose override files, and `state.json` are refused before any mutation.
 * - Every `docker compose` call pins `-p "$APP" -f "$COMPOSE_FILE"`, and any Compose override file
 *   (`compose.override.y*ml` / `docker-compose.override.y*ml`) or interpolated volume source is
 *   refused before any change.
 * - `hold` in Docker validates that the Compose services mounting `./game-data/<dataDir>` match
 *   `params.dockerServices` before making any change, and removes only those services.
 * - `settle` removes `.move.waiting` only when it says `copied`, all Docker destination services
 *   run, and the native source remains masked, inactive, and process-free.
 * - `release` fails closed when `state.json` is missing, symlinked, or corrupt, and its scripts
 *   delete nothing except `.move.waiting`.
 * - Per FR-9212, FR-9227, and plan.md D8, `baseline` records only A2S fields (never unit state)
 *   and a stopped source is refused before `hold`; `release` therefore restores the native source
 *   unit (and installed agent) unconditionally.
 */
import { OpsCrewError } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import {
  GAME_MIGRATE_DIR_AND_LOCK_HELPERS,
  GAME_MIGRATE_ROOT_DIR,
  type GameMigrateStepParams,
  gameMigrateAppDir,
  gameMigrateDir,
  gameMigrateLockPath,
  gameMigrateStatePath,
  parseGameMigrateStepParams,
} from "./game-migrate";
import { linuxGsmUnitName, linuxGsmUser, planLinuxGsm } from "./linuxgsm";
import { nativeAgentPaths } from "./native-game-agent";
import { buildScript, FAIL_FUNCTION } from "./shell";
import { START_SCRIPT_MINUTES } from "./start-script";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

/** Move marker file in `/srv/apps/<app>` (matches `MOVE_WAITING` in `@opscrew/iac-templates`). */
export const GAME_MIGRATE_MOVE_MARKER = ".move.waiting";

/** Marker content written once `seed-docker` finishes (matches `MOVE_COPIED`). */
export const GAME_MIGRATE_MARKER_COPIED = "copied";

/** Move marker path inside an app folder: `/srv/apps/<app>/.move.waiting`. */
export function gameMigrateMarkerPath(app: string): string {
  AppNameSchema.parse(app);
  return `${APPS_DIR}/${app}/${GAME_MIGRATE_MOVE_MARKER}`;
}

export type GameMigrateHoldPhase = "prepare" | "hold" | "settle" | "release";

const MINUTE = 60_000;

/**
 * Shared state-file helpers: reads and appends strictly typed phase events to `<id>/state.json`
 * via `ENVIRON[...]` (never `awk -v`), preserving all other keys (`sizes`, `archiveSha256`,
 * `baseline`, `status`).
 *
 * `hold_event_state` returns 3 distinct exit codes so `release` never fails open:
 * - `0`: regular `state.json` parsed cleanly AND contains a `"phase":"hold"` event;
 * - `1`: regular `state.json` parsed cleanly AND contains NO `"phase":"hold"` event;
 * - `2`: missing, symlink, non-regular file, or corrupt/unparseable JSON.
 */
const STATE_HELPERS = `extract_events_slice() {
  [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ] || return 2
  awk '
    { buf = buf $0 "\\n" }
    END {
      trimmed = buf
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", trimmed)
      if (substr(trimmed, 1, 1) != "{" || substr(trimmed, length(trimmed), 1) != "}") exit 2
      if (!match(buf, /"events"[[:space:]]*:[[:space:]]*\\[/)) exit 2
      arr_open = RSTART + RLENGTH - 1
      in_str = 0; esc = 0; depth = 1; arr_close = 0; len = length(buf)
      for (i = arr_open + 1; i <= len; i++) {
        c = substr(buf, i, 1)
        if (in_str) {
          if (esc) esc = 0
          else if (c == "\\\\") esc = 1
          else if (c == "\\"") in_str = 0
        } else {
          if (c == "\\"") in_str = 1
          else if (c == "[") depth++
          else if (c == "]") {
            depth--
            if (depth == 0) { arr_close = i; break }
          }
        }
      }
      if (arr_close == 0 || in_str) exit 2
      print substr(buf, arr_open, arr_close - arr_open + 1)
    }' "$STATE_FILE"
}
hold_event_state() {
  if [ -L "$STATE_FILE" ] || [ ! -f "$STATE_FILE" ]; then return 2; fi
  ev_slice=$(extract_events_slice 2>/dev/null) || return 2
  printf '%s\\n' "$ev_slice" | awk '
    { buf = buf $0 }
    END {
      if (match(buf, /"phase"[[:space:]]*:[[:space:]]*"hold"/)) exit 0
      exit 1
    }'
}
state_has_event() {
  ev_slice=$(extract_events_slice 2>/dev/null) || return 1
  printf '%s\\n' "$ev_slice" | WANT_PHASE="$1" WANT_OUTCOME="$2" awk '
    BEGIN { wp = ENVIRON["WANT_PHASE"]; wo = ENVIRON["WANT_OUTCOME"] }
    { buf = buf $0 }
    END {
      in_str = 0; esc = 0; depth = 0; obj_start = 0; len = length(buf)
      for (i = 1; i <= len; i++) {
        c = substr(buf, i, 1)
        if (in_str) {
          if (esc) esc = 0
          else if (c == "\\\\") esc = 1
          else if (c == "\\"") in_str = 0
        } else {
          if (c == "\\"") in_str = 1
          else if (c == "{") {
            if (depth == 0) obj_start = i
            depth++
          } else if (c == "}") {
            depth--
            if (depth == 0 && obj_start > 0) {
              obj = substr(buf, obj_start, i - obj_start + 1)
              if (index(obj, "\\"phase\\":\\"" wp "\\"") > 0 && index(obj, "\\"outcome\\":\\"" wo "\\"") > 0) {
                exit 0
              }
              if (match(obj, /"phase"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
                p = substr(obj, RSTART, RLENGTH)
                sub(/^"phase"[[:space:]]*:[[:space:]]*"/, "", p); sub(/"$/, "", p)
                if (p == wp && match(obj, /"outcome"[[:space:]]*:[[:space:]]*"[^"]+"/)) {
                  o = substr(obj, RSTART, RLENGTH)
                  sub(/^"outcome"[[:space:]]*:[[:space:]]*"/, "", o); sub(/"$/, "", o)
                  if (o == wo) exit 0
                }
              }
              obj_start = 0
            }
          }
        }
      }
      exit 1
    }'
}
refuse_if_purging_state() {
  if [ ! -e "$STATE_FILE" ]; then return 0; fi
  [ -f "$STATE_FILE" ] && [ ! -L "$STATE_FILE" ] || return 0
  if awk '{ buf = buf $0 } END { if (match(buf, /"status"[[:space:]]*:[[:space:]]*"purging"/)) exit 0; exit 1 }' "$STATE_FILE" 2>/dev/null; then
    fail "Refusing this migration phase: migration $MIGRATION_ID is already purging. Finish opscrew game migrate --finish instead."
  fi
}
record_state_event() {
  # Every field below (MIGRATION_ID, APP, ENVIRONMENT, runtimes, roots, phase, UTC timestamp, outcome)
  # is strictly schema-validated ASCII with no quotes, backslashes, or control characters.
  ev_phase=$1
  ev_outcome=$2
  ev_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
  ev_json=$(printf '{"phase":"%s","at":"%s","outcome":"%s"}' "$ev_phase" "$ev_at" "$ev_outcome")
  check_no_link "$STATE_FILE"
  if [ ! -e "$STATE_FILE" ]; then
    printf '{"schemaVersion":1,"id":"%s","app":"%s","environment":"%s","fromRuntime":"%s","toRuntime":"%s","fromRoot":"%s","toRoot":"%s","status":"in-progress","events":[%s]}\\n' \\
      "$MIGRATION_ID" "$APP" "$ENVIRONMENT" "$FROM_RUNTIME" "$TO_RUNTIME" "$FROM_ROOT" "$TO_ROOT" "$ev_json" | write_state_file
  else
    [ -f "$STATE_FILE" ] || fail "$STATE_FILE exists and is not a regular file."
    updated=$(NEW_EVENT="$ev_json" awk '
      BEGIN { ev = ENVIRON["NEW_EVENT"]; buf = "" }
      { buf = buf $0 "\\n" }
      END {
        if (!match(buf, /"events"[[:space:]]*:[[:space:]]*\\[/)) exit 2
        arr_open = RSTART + RLENGTH - 1
        in_str = 0; esc = 0; depth = 1; arr_close = 0; has_items = 0; len = length(buf)
        for (i = arr_open + 1; i <= len; i++) {
          c = substr(buf, i, 1)
          if (in_str) {
            if (esc) esc = 0
            else if (c == "\\\\") esc = 1
            else if (c == "\\"") in_str = 0
          } else {
            if (c == "\\"") { in_str = 1; has_items = 1 }
            else if (c == "[") { depth++; has_items = 1 }
            else if (c == "]") {
              depth--
              if (depth == 0) { arr_close = i; break }
            } else if (c !~ /[[:space:]]/) {
              has_items = 1
            }
          }
        }
        if (arr_close == 0 || in_str) exit 2
        before = substr(buf, 1, arr_close - 1)
        after = substr(buf, arr_close)
        if (has_items) printf "%s,%s%s", before, ev, after
        else printf "%s%s%s", before, ev, after
      }' "$STATE_FILE") || fail "Could not update game migration state file $STATE_FILE."
    printf '%s\\n' "$updated" | write_state_file
  fi
}`;

/** Shared app directory and move-marker helpers (symlink-safe, zero `rm`). */
const MARKER_HELPERS = `check_app_marker_paths() {
  for d in /srv "$APPS_DIR" "$APP_DIR" "$MARKER_FILE"; do
    [ ! -L "$d" ] || fail "Refusing a symbolic link at $d in the app folder path."
  done
  if [ -e "$APPS_DIR" ] && [ ! -d "$APPS_DIR" ]; then
    fail "$APPS_DIR exists and is not a directory."
  fi
  if [ -e "$APP_DIR" ] && [ ! -d "$APP_DIR" ]; then
    fail "$APP_DIR exists and is not a directory."
  fi
  if [ -e "$MARKER_FILE" ] && [ ! -f "$MARKER_FILE" ]; then
    fail "$MARKER_FILE exists and is not a regular file."
  fi
}
marker_is_empty() {
  [ ! -L /srv ] && [ ! -L "$APPS_DIR" ] && [ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] && [ -f "$MARKER_FILE" ] && [ ! -L "$MARKER_FILE" ] && [ ! -s "$MARKER_FILE" ]
}
marker_is_copied() {
  [ ! -L /srv ] && [ ! -L "$APPS_DIR" ] && [ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] && [ -f "$MARKER_FILE" ] && [ ! -L "$MARKER_FILE" ] && [ "$(cat "$MARKER_FILE" 2>/dev/null || true)" = "$MARKER_COPIED" ]
}
marker_is_absent() {
  [ ! -L /srv ] && [ ! -L "$APPS_DIR" ] && [ ! -L "$APP_DIR" ] && [ ! -e "$MARKER_FILE" ] && [ ! -L "$MARKER_FILE" ]
}
ensure_app_dir_for_marker() {
  check_app_marker_paths
  if [ ! -d "$APPS_DIR" ]; then
    install -d -m 0750 -o deploy -g deploy "$APPS_DIR"
  fi
  if [ ! -d "$APP_DIR" ]; then
    runuser -u deploy -- /bin/sh -c 'mkdir -p "$1" && chmod 0750 "$1"' opscrew "$APP_DIR" </dev/null
  fi
}
write_empty_marker_if_absent() {
  ensure_app_dir_for_marker
  if [ -f "$MARKER_FILE" ]; then
    if [ ! -s "$MARKER_FILE" ]; then return 0; fi
    fail "Move marker $MARKER_FILE already has non-empty content; refusing to overwrite it."
  fi
  runuser -u deploy -- /bin/sh -c '[ ! -L "$1" ] && [ ! -e "$1" ] && : > "$1"' opscrew "$MARKER_FILE" </dev/null
}
write_empty_marker_force() {
  ensure_app_dir_for_marker
  runuser -u deploy -- /bin/sh -c '[ ! -L "$1" ] && : > "$1"' opscrew "$MARKER_FILE" </dev/null
}`;

/** Shared public-port listener & Docker container helpers (all values via `ENVIRON[...]`). */
const PORT_AND_DOCKER_HELPERS = `no_public_port_listeners() {
  command -v ss >/dev/null 2>&1 || return 1
  ss_out=$(ss -H -lntu 2>/dev/null) || return 1
  held=$(printf '%s\\n' "$ss_out" | PORTS=" $PUBLIC_PORTS " awk '
    BEGIN { ports = ENVIRON["PORTS"] }
    {
      proto = $1
      if (proto != "tcp" && proto != "udp") next
      local_addr = $5
      idx = 0
      for (k = length(local_addr); k >= 1; k--) {
        if (substr(local_addr, k, 1) == ":") { idx = k; break }
      }
      if (idx == 0) next
      port = substr(local_addr, idx + 1)
      if (index(ports, " " port "/" proto " ") > 0) {
        printf "%s/%s\\n", port, proto
      }
    }')
  [ -z "$held" ]
}
no_published_public_ports() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  ps_out=$(docker ps --format '{{.Ports}}' 2>/dev/null) || return 1
  held=$(printf '%s\\n' "$ps_out" | PORTS=" $PUBLIC_PORTS " awk '
    BEGIN { ports = ENVIRON["PORTS"] }
    {
      n = split($0, segs, ",")
      for (i = 1; i <= n; i++) {
        seg = segs[i]
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", seg)
        arrow = index(seg, "->")
        if (arrow == 0) continue
        lhs = substr(seg, 1, arrow - 1)
        rhs = substr(seg, arrow + 2)
        slash = index(rhs, "/")
        if (slash == 0) continue
        proto = substr(rhs, slash + 1)
        if (proto != "tcp" && proto != "udp") continue
        idx = 0
        for (k = length(lhs); k >= 1; k--) {
          if (substr(lhs, k, 1) == ":") { idx = k; break }
        }
        if (idx == 0) continue
        spec = substr(lhs, idx + 1)
        dash = index(spec, "-")
        if (dash > 0) {
          lo = substr(spec, 1, dash - 1) + 0
          hi = substr(spec, dash + 1) + 0
          if (lo > 0 && hi >= lo && (hi - lo) <= 65535) {
            for (p = lo; p <= hi; p++) {
              if (index(ports, " " p "/" proto " ") > 0) printf "%d/%s\\n", p, proto
            }
          }
        } else {
          if (index(ports, " " spec "/" proto " ") > 0) printf "%s/%s\\n", spec, proto
        }
      }
    }')
  [ -z "$held" ]
}
no_target_containers_exist() {
  command -v docker >/dev/null 2>&1 || return 1
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  found=$(printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"] }
    index(svcs, " " $1 " ") > 0 { print $1 }')
  [ -z "$found" ]
}
no_target_containers_running() {
  if ! command -v docker >/dev/null 2>&1; then return 0; fi
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  found=$(printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"] }
    $2 == "running" && index(svcs, " " $1 " ") > 0 { print $1 }')
  [ -z "$found" ]
}
target_publishes_public_port() {
  if ! command -v docker >/dev/null 2>&1; then return 1; fi
  out=$(docker ps --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.Ports}}' 2>/dev/null) || return 1
  found=$(printf '%s\\n' "$out" | SVCS=" $DOCKER_SERVICES " PORTS=" $PUBLIC_PORTS " awk -F'|' '
    BEGIN { svcs = ENVIRON["SVCS"]; ports = ENVIRON["PORTS"] }
    index(svcs, " " $1 " ") == 0 { next }
    {
      n = split($2, segs, ",")
      for (i = 1; i <= n; i++) {
        seg = segs[i]
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", seg)
        arrow = index(seg, "->")
        if (arrow == 0) continue
        lhs = substr(seg, 1, arrow - 1)
        rhs = substr(seg, arrow + 2)
        slash = index(rhs, "/")
        if (slash == 0) continue
        proto = substr(rhs, slash + 1)
        if (proto != "tcp" && proto != "udp") continue
        idx = 0
        for (k = length(lhs); k >= 1; k--) {
          if (substr(lhs, k, 1) == ":") { idx = k; break }
        }
        if (idx == 0) continue
        spec = substr(lhs, idx + 1)
        dash = index(spec, "-")
        if (dash > 0) {
          lo = substr(spec, 1, dash - 1) + 0
          hi = substr(spec, dash + 1) + 0
          if (lo > 0 && hi >= lo && (hi - lo) <= 65535) {
            for (p = lo; p <= hi; p++) {
              if (index(ports, " " p "/" proto " ") > 0) { print p "/" proto; exit 0 }
            }
          }
        } else {
          if (index(ports, " " spec "/" proto " ") > 0) { print spec "/" proto; exit 0 }
        }
      }
    }')
  [ -n "$found" ]
}
all_target_containers_running() {
  command -v docker >/dev/null 2>&1 || return 1
  out=$(docker ps -a --filter "label=com.docker.compose.project=$APP" --format '{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null) || return 1
  missing=$(printf '%s\\n' "$out" | SVCS="$DOCKER_SERVICES" awk -F'|' '
    BEGIN {
      n = split(ENVIRON["SVCS"], arr, /[[:space:]]+/)
      for (i = 1; i <= n; i++) if (arr[i] != "") need[arr[i]] = 1
    }
    $2 == "running" { running[$1] = 1 }
    END {
      for (s in need) if (!(s in running)) print s
    }')
  [ -z "$missing" ]
}`;

/** Path of the saved Docker source `compose.yaml` inside the migration attempt folder (issue #632). */
export function gameMigrateSavedComposePath(app: string, id: string): string {
  return `${gameMigrateDir(app, id)}/source-compose.yaml`;
}

/**
 * Standalone POSIX helper checking whether a Compose file defines every service named in
 * `$DOCKER_SERVICES` (no `awk -v`; all inputs via `ENVIRON`). Shared with `--abort` pre-checks
 * (`packages/agents/src/game-migrate/end.ts`) so older attempts refuse before stopping the native
 * game (issue #632).
 */
export const GAME_MIGRATE_COMPOSE_CHECK_HELPER = `compose_file_has_target_services() {
  [ ! -L "$1" ] || return 1
  [ -f "$1" ] || return 1
  missing=$(SVCS="$DOCKER_SERVICES" awk '
    function strip_quotes(s,    q) {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (length(s) >= 2) {
        q = substr(s, 1, 1)
        if ((q == "\\"" || q == "\\047") && substr(s, length(s), 1) == q) {
          s = substr(s, 2, length(s) - 2)
        }
      }
      return s
    }
    BEGIN {
      n = split(ENVIRON["SVCS"], arr, /[[:space:]]+/)
      for (i = 1; i <= n; i++) if (arr[i] != "") need[arr[i]] = 1
      in_services = 0; svc_indent = -1
    }
    {
      sub(/\\r$/, "")
      if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
      match($0, /^[ ]*/)
      ind = RLENGTH
      rest = substr($0, ind + 1)
      if (ind == 0) {
        if (rest ~ /^services:[[:space:]]*(#.*)?$/) {
          in_services = 1; svc_indent = -1
        } else {
          in_services = 0
        }
        next
      }
      if (!in_services) next
      if (svc_indent < 0) svc_indent = ind
      if (ind == svc_indent) {
        sub(/[[:space:]]+#.*$/, "", rest)
        if (rest ~ /:$/) {
          svc = strip_quotes(substr(rest, 1, length(rest) - 1))
          found[svc] = 1
        }
      }
    }
    END {
      for (s in need) if (!(s in found)) print s
    }' "$1") || return 1
  [ -z "$missing" ]
}`;

/** Parses `compose.yaml` to list sorted services mounting `./game-data/<dataDir>` (via `ENVIRON`). */
const COMPOSE_MOUNT_HELPERS = `check_no_compose_override() {
  for ov in "$APP_DIR/compose.override.yaml" "$APP_DIR/compose.override.yml" "$APP_DIR/docker-compose.override.yaml" "$APP_DIR/docker-compose.override.yml"; do
    if [ -e "$ov" ] || [ -L "$ov" ]; then
      fail "Refusing Compose override file $ov; remove it before running game migration."
    fi
  done
}
check_compose_file() {
  check_app_marker_paths
  check_no_compose_override
  [ ! -L "$COMPOSE_FILE" ] || fail "Refusing a symbolic link at $COMPOSE_FILE."
  [ -f "$COMPOSE_FILE" ] || fail "Compose file $COMPOSE_FILE is missing."
}
sorted_words() {
  printf '%s\\n' $1 | LC_ALL=C sort -u | tr '\\n' ' ' | sed 's/[[:space:]]*$//'
}
compose_mounting_services() {
  raw=$(REL_MOUNT="$DOCKER_DATA_REL_MOUNT" ABS_MOUNT="$DOCKER_DATA_ABS_MOUNT" awk '
    function strip_quotes(s,    q) {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (length(s) >= 2) {
        q = substr(s, 1, 1)
        if ((q == "\\"" || q == "\\047") && substr(s, length(s), 1) == q) {
          s = substr(s, 2, length(s) - 2)
        }
      }
      return s
    }
    function norm_src(s) {
      s = strip_quotes(s)
      while (index(s, "././") == 1) {
        s = substr(s, 3)
      }
      while (length(s) > 1 && substr(s, length(s), 1) == "/") {
        s = substr(s, 1, length(s) - 1)
      }
      return s
    }
    function reject_if_interpolated(s) {
      s = strip_quotes(s)
      if (index(s, "\${") > 0 || s ~ /\\$[A-Za-z_]/) {
        exit 3
      }
    }
    function matches_mount(s) {
      reject_if_interpolated(s)
      s = norm_src(s)
      if (s == rel || s == abs) return 1
      if (index(s, rel "/") == 1 || index(s, abs "/") == 1) return 1
      return 0
    }
    function check_short_spec(item,    p, src) {
      item = strip_quotes(item)
      p = index(item, ":")
      if (p > 1) {
        src = substr(item, 1, p - 1)
        if (matches_mount(src)) mounted[cur_svc] = 1
      }
    }
    BEGIN {
      rel = norm_src(ENVIRON["REL_MOUNT"])
      abs = norm_src(ENVIRON["ABS_MOUNT"])
      in_services = 0; svc_indent = -1; cur_svc = ""
      in_volumes = 0; vol_indent = -1
    }
    {
      sub(/\\r$/, "")
      if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
      match($0, /^[ ]*/)
      ind = RLENGTH
      rest = substr($0, ind + 1)
      if (ind == 0) {
        if (rest ~ /^services:[[:space:]]*(#.*)?$/) {
          in_services = 1; svc_indent = -1; cur_svc = ""; in_volumes = 0
        } else {
          in_services = 0; cur_svc = ""; in_volumes = 0
        }
        next
      }
      if (!in_services) next
      if (svc_indent < 0) svc_indent = ind
      if (ind == svc_indent) {
        sub(/[[:space:]]+#.*$/, "", rest)
        if (rest ~ /:$/) cur_svc = strip_quotes(substr(rest, 1, length(rest) - 1))
        else cur_svc = ""
        in_volumes = 0; vol_indent = -1
        next
      }
      if (cur_svc == "" || ind < svc_indent) next
      if (in_volumes) {
        if (ind < vol_indent || (ind == vol_indent && rest !~ /^-[[:space:]]/)) {
          in_volumes = 0; vol_indent = -1
        }
      }
      if (!in_volumes) {
        if (rest ~ /^volumes:[[:space:]]*(#.*)?$/) {
          in_volumes = 1; vol_indent = ind
        } else if (rest ~ /^volumes:[[:space:]]*\\[/) {
          val = rest
          sub(/^volumes:[[:space:]]*\\[/, "", val)
          sub(/\\][[:space:]]*(#.*)?$/, "", val)
          n = split(val, arr, ",")
          for (i = 1; i <= n; i++) check_short_spec(arr[i])
        }
        next
      }
      clean = rest
      sub(/[[:space:]]+#.*$/, "", clean)
      if (clean ~ /^-[[:space:]]+source:[[:space:]]+/) {
        val = clean; sub(/^-[[:space:]]+source:[[:space:]]+/, "", val)
        if (matches_mount(val)) mounted[cur_svc] = 1
      } else if (clean ~ /^source:[[:space:]]+/) {
        val = clean; sub(/^source:[[:space:]]+/, "", val)
        if (matches_mount(val)) mounted[cur_svc] = 1
      } else if (clean ~ /^-[[:space:]]+type:[[:space:]]+/) {
        # long syntax item; source appears on a subsequent line
      } else if (clean ~ /^-[[:space:]]+/) {
        val = clean; sub(/^-[[:space:]]+/, "", val)
        check_short_spec(val)
      }
    }
    END {
      for (s in mounted) print s
    }' "$COMPOSE_FILE") || return $?
  printf '%s\\n' "$raw" | LC_ALL=C sort -u | tr '\\n' ' ' | sed 's/[[:space:]]*$//'
}
verify_compose_mounts() {
  expected_svcs=$(sorted_words "$DOCKER_SERVICES")
  cm_rc=0
  actual_svcs=$(compose_mounting_services) || cm_rc=$?
  if [ "$cm_rc" -eq 3 ]; then
    fail "Compose file $COMPOSE_FILE uses an interpolated volume source; refusing to guess which services mount $DOCKER_DATA_REL_MOUNT."
  fi
  if [ "$cm_rc" -ne 0 ]; then
    fail "Could not parse $COMPOSE_FILE to verify services mounting $DOCKER_DATA_REL_MOUNT."
  fi
  [ "$actual_svcs" = "$expected_svcs" ] ||
    fail "Compose services mounting $DOCKER_DATA_REL_MOUNT (\${actual_svcs:-none}) do not match the approved plan ($expected_svcs); changed nothing."
}
${GAME_MIGRATE_COMPOSE_CHECK_HELPER}
save_source_compose() {
  ensure_move_dir
  [ ! -L "$SAVED_COMPOSE_FILE" ] || fail "Refusing a symbolic link at $SAVED_COMPOSE_FILE."
  tmp_saved="\${SAVED_COMPOSE_FILE}.tmp.$$"
  [ ! -L "$tmp_saved" ] || fail "Refusing a symbolic link at $tmp_saved."
  install -m 0600 -o root -g root "$COMPOSE_FILE" "$tmp_saved"
  mv -f -- "$tmp_saved" "$SAVED_COMPOSE_FILE"
}
check_release_compose_available() {
  check_no_compose_override
  [ ! -L "$COMPOSE_FILE" ] || fail "Refusing a symbolic link at $COMPOSE_FILE."
  if compose_file_has_target_services "$COMPOSE_FILE"; then
    return 0
  fi
  [ ! -L "$SAVED_COMPOSE_FILE" ] || fail "Refusing a symbolic link at $SAVED_COMPOSE_FILE."
  [ -f "$SAVED_COMPOSE_FILE" ] || fail "Compose file $COMPOSE_FILE no longer defines Docker source services ($DOCKER_SERVICES), and no saved copy exists at $SAVED_COMPOSE_FILE. Restore compose.yaml from git (or merge the restore pull request) and re-run opscrew game migrate --abort."
  compose_file_has_target_services "$SAVED_COMPOSE_FILE" || fail "Saved compose file $SAVED_COMPOSE_FILE does not define all Docker source services ($DOCKER_SERVICES); restore compose.yaml from git and re-run opscrew game migrate --abort."
}
restore_saved_compose_if_needed() {
  if compose_file_has_target_services "$COMPOSE_FILE"; then
    return 0
  fi
  check_release_compose_available
  tmp_compose="\${COMPOSE_FILE}.opscrew-restore.$$"
  [ ! -L "$tmp_compose" ] || fail "Refusing a symbolic link at $tmp_compose."
  install -m 0644 -o deploy -g deploy "$SAVED_COMPOSE_FILE" "$tmp_compose"
  mv -f -- "$tmp_compose" "$COMPOSE_FILE"
}`;

/** Shared native LinuxGSM systemd unit and game process helpers. */
const NATIVE_HELPERS = `agent_unit_installed() {
  if [ -f "$AGENT_UNIT_PATH" ]; then return 0; fi
  load=$(systemctl show -p LoadState --value "$AGENT_UNIT_NAME" 2>/dev/null | head -n 1 || true)
  [ "$load" = loaded ]
}
unit_is_masked() {
  u_load=$(systemctl show -p LoadState --value "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
  if [ "$u_load" = masked ]; then return 0; fi
  u_en=$(systemctl is-enabled "$UNIT_NAME" 2>/dev/null | head -n 1 || true)
  [ "$u_en" = masked ] || [ "$u_en" = masked-runtime ]
}
unit_is_active() {
  systemctl is-active --quiet "$1" 2>/dev/null
}
unit_is_inactive() {
  ! systemctl is-active --quiet "$1" 2>/dev/null
}
unit_is_enabled() {
  systemctl is-enabled --quiet "$1" 2>/dev/null
}
unit_is_disabled() {
  ! systemctl is-enabled --quiet "$1" 2>/dev/null
}
no_game_processes() {
  pids=$(pgrep -u "$GAME_USER" 2>/dev/null || true)
  [ -z "$pids" ]
}`;

function commonScriptParams(p: GameMigrateStepParams) {
  const appDir = `${APPS_DIR}/${p.app}`;
  const appPrefix = `${appDir}/`;
  const dockerRoot = p.fromRuntime === "docker" ? p.fromRoot : p.toRoot;
  if (!dockerRoot.startsWith(appPrefix)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Docker game data root "${dockerRoot}" must be inside "${appPrefix}".`,
    );
  }
  const dataRel = dockerRoot.slice(appPrefix.length);
  const agent = nativeAgentPaths(p.app);
  return {
    APP: p.app,
    ENVIRONMENT: p.environment,
    MIGRATION_ID: p.id,
    FROM_RUNTIME: p.fromRuntime,
    TO_RUNTIME: p.toRuntime,
    FROM_ROOT: p.fromRoot,
    TO_ROOT: p.toRoot,
    APPS_DIR,
    APP_DIR: appDir,
    MARKER_FILE: gameMigrateMarkerPath(p.app),
    MARKER_COPIED: GAME_MIGRATE_MARKER_COPIED,
    COMPOSE_FILE: `${appDir}/compose.yaml`,
    SAVED_COMPOSE_FILE: gameMigrateSavedComposePath(p.app, p.id),
    DOCKER_DATA_REL_MOUNT: `./${dataRel}`,
    DOCKER_DATA_ABS_MOUNT: dockerRoot,
    DOCKER_SERVICES: p.dockerServices,
    PUBLIC_PORTS: p.publicPorts,
    UNIT_NAME: linuxGsmUnitName(p.app),
    AGENT_UNIT_NAME: agent.AGENT_UNIT,
    AGENT_UNIT_PATH: agent.AGENT_UNIT_PATH,
    GAME_USER: linuxGsmUser(p.app),
    MIGRATIONS_ROOT: GAME_MIGRATE_ROOT_DIR,
    MIGRATIONS_APP_DIR: gameMigrateAppDir(p.app),
    MOVE_DIR: gameMigrateDir(p.app, p.id),
    LOCK_FILE: gameMigrateLockPath(p.app, p.id),
    STATE_FILE: gameMigrateStatePath(p.app, p.id),
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: prepare

function prepareScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonScriptParams(p);
  return {
    check: buildScript(
      "game-migrate.prepare.check",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
if marker_is_empty || marker_is_copied; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.prepare.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${MARKER_HELPERS}
acquire_move_lock
refuse_if_purging_state
check_app_marker_paths
if marker_is_empty || marker_is_copied; then
  if ! state_has_event prepare ok; then
    record_state_event prepare ok
  fi
  exit 0
fi
if [ -e "$MARKER_FILE" ]; then
  fail "Move marker $MARKER_FILE contains unexpected content; refusing to overwrite it."
fi
record_state_event prepare started
write_empty_marker_if_absent
record_state_event prepare ok`,
    ),
    verify: buildScript(
      "game-migrate.prepare.verify",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
check_app_marker_paths
marker_is_empty || marker_is_copied || fail "The move marker $MARKER_FILE is missing or has unexpected content." 5`,
    ),
    doing: `preparing move marker for "${p.app}"`,
    timeoutMs: 2 * MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: hold (native or Docker source)

function holdNativeScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonScriptParams(p);
  return {
    check: buildScript(
      "game-migrate.hold.check",
      vars,
      `${FAIL_FUNCTION}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
verify_state() {
  command -v systemctl >/dev/null 2>&1 || return 1
  unit_is_masked || return 1
  unit_is_inactive "$UNIT_NAME" || return 1
  if agent_unit_installed; then
    unit_is_inactive "$AGENT_UNIT_NAME" || return 1
    unit_is_disabled "$AGENT_UNIT_NAME" || return 1
  fi
  no_game_processes || return 1
  no_public_port_listeners || return 1
  no_published_public_ports || return 1
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.hold.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
acquire_move_lock
refuse_if_purging_state
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to hold the native game server."
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free."
record_state_event hold started
if agent_unit_installed; then
  systemctl stop "$AGENT_UNIT_NAME" >/dev/null 2>&1 || true
  systemctl disable "$AGENT_UNIT_NAME" >/dev/null 2>&1 || true
  unit_is_inactive "$AGENT_UNIT_NAME" || fail "Could not stop $AGENT_UNIT_NAME."
  unit_is_disabled "$AGENT_UNIT_NAME" || fail "Could not disable $AGENT_UNIT_NAME."
fi
systemctl stop "$UNIT_NAME" >/dev/null 2>&1 || true
systemctl disable "$UNIT_NAME" >/dev/null 2>&1 || true
systemctl mask "$UNIT_NAME" >/dev/null 2>&1 || fail "Could not mask $UNIT_NAME."
unit_is_masked || fail "$UNIT_NAME is not masked after hold."
unit_is_inactive "$UNIT_NAME" || fail "$UNIT_NAME is still active after hold."
no_game_processes || fail "Processes of $GAME_USER are still running after stopping $UNIT_NAME."
no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) still has a listener after stopping $UNIT_NAME."
no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS)."
record_state_event hold ok`,
      { finishes: true },
    ),
    verify: buildScript(
      "game-migrate.hold.verify",
      vars,
      `${FAIL_FUNCTION}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to verify native hold." 5
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free." 5
unit_is_masked || fail "$UNIT_NAME is not masked." 5
unit_is_inactive "$UNIT_NAME" || fail "$UNIT_NAME is still running." 5
if agent_unit_installed; then
  unit_is_inactive "$AGENT_UNIT_NAME" || fail "$AGENT_UNIT_NAME is still running." 5
  unit_is_disabled "$AGENT_UNIT_NAME" || fail "$AGENT_UNIT_NAME is still enabled." 5
fi
no_game_processes || fail "Processes of $GAME_USER are still running." 5
no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) still has a listener." 5
no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS)." 5`,
    ),
    doing: `stopping and masking native game server "${p.app}"`,
    timeoutMs: 3 * MINUTE,
  };
}

function holdDockerScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonScriptParams(p);
  return {
    check: buildScript(
      "game-migrate.hold.check",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${COMPOSE_MOUNT_HELPERS}
verify_state() {
  command -v docker >/dev/null 2>&1 || return 1
  check_compose_file || return 1
  verify_compose_mounts || return 1
  [ ! -L "$SAVED_COMPOSE_FILE" ] && [ -f "$SAVED_COMPOSE_FILE" ] || return 1
  no_target_containers_exist || return 1
  marker_is_empty || return 1
  no_public_port_listeners || return 1
  no_published_public_ports || return 1
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.hold.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${COMPOSE_MOUNT_HELPERS}
acquire_move_lock
refuse_if_purging_state
command -v docker >/dev/null 2>&1 || fail "Docker is required to hold the Docker game server."
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free."
check_compose_file
verify_compose_mounts
record_state_event hold started
save_source_compose
# shellcheck disable=SC2086 # DOCKER_SERVICES is validated by ServiceNameSchema.
(cd "$APP_DIR" && docker compose -p "$APP" -f "$COMPOSE_FILE" rm --stop --force $DOCKER_SERVICES)
write_empty_marker_if_absent
no_target_containers_exist || fail "Containers for $DOCKER_SERVICES still exist after hold."
no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) still has a listener after stopping Docker services."
no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS)."
record_state_event hold ok`,
      { finishes: true },
    ),
    verify: buildScript(
      "game-migrate.hold.verify",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${COMPOSE_MOUNT_HELPERS}
command -v docker >/dev/null 2>&1 || fail "Docker is required to verify Docker hold." 5
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free." 5
check_compose_file
verify_compose_mounts
[ ! -L "$SAVED_COMPOSE_FILE" ] && [ -f "$SAVED_COMPOSE_FILE" ] || fail "Saved source compose file $SAVED_COMPOSE_FILE is missing." 5
no_target_containers_exist || fail "Containers for $DOCKER_SERVICES still exist." 5
marker_is_empty || fail "The move marker $MARKER_FILE is missing or not empty." 5
no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) still has a listener." 5
no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS)." 5`,
    ),
    doing: `stopping and holding Docker game services for "${p.app}"`,
    timeoutMs: 3 * MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: settle (Docker destination only; re-verifies native source stays held)

function settleScripts(p: GameMigrateStepParams): StepScripts {
  if (p.toRuntime !== "docker") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The "settle" phase is only valid when migrating to Docker (got toRuntime "${p.toRuntime}").`,
    );
  }
  const vars = commonScriptParams(p);
  const nativeStillHeld = `native_source_held() {
  command -v systemctl >/dev/null 2>&1 || return 1
  unit_is_masked || return 1
  unit_is_inactive "$UNIT_NAME" || return 1
  if agent_unit_installed; then
    unit_is_inactive "$AGENT_UNIT_NAME" || return 1
    unit_is_disabled "$AGENT_UNIT_NAME" || return 1
  fi
  no_game_processes || return 1
}`;
  return {
    check: buildScript(
      "game-migrate.settle.check",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
${nativeStillHeld}
verify_state() {
  marker_is_absent || return 1
  all_target_containers_running || return 1
  native_source_held || return 1
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.settle.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
${nativeStillHeld}
acquire_move_lock
refuse_if_purging_state
command -v docker >/dev/null 2>&1 || fail "Docker is required to settle the Docker game server."
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to confirm the native source stays held."
check_app_marker_paths
native_source_held || fail "Cannot settle: native source ($UNIT_NAME) is not masked and stopped."
if [ ! -e "$MARKER_FILE" ] && all_target_containers_running; then
  if ! state_has_event settle ok; then
    record_state_event settle ok
  fi
  exit 0
fi
[ -f "$MARKER_FILE" ] || fail "Cannot settle: move marker $MARKER_FILE is missing while Docker destination services are not running."
marker_val=$(cat "$MARKER_FILE" 2>/dev/null || true)
[ "$marker_val" = "$MARKER_COPIED" ] || fail "Cannot settle: move marker $MARKER_FILE must say \\"$MARKER_COPIED\\" before it can be removed."
all_target_containers_running || fail "Cannot settle: Docker destination services ($DOCKER_SERVICES) are not all running."
record_state_event settle started
rm -f -- "$MARKER_FILE"
record_state_event settle ok`,
      { finishes: true },
    ),
    verify: buildScript(
      "game-migrate.settle.verify",
      vars,
      `${FAIL_FUNCTION}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
${nativeStillHeld}
command -v docker >/dev/null 2>&1 || fail "Docker is required to verify settle." 5
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to verify settle." 5
check_app_marker_paths
marker_is_absent || fail "Move marker $MARKER_FILE still exists." 5
all_target_containers_running || fail "Docker destination services ($DOCKER_SERVICES) are not all running." 5
native_source_held || fail "Native source ($UNIT_NAME) is not masked and stopped." 5`,
    ),
    doing: `settling Docker game destination for "${p.app}"`,
    timeoutMs: 2 * MINUTE,
  };
}

// ---------------------------------------------------------------------------------------------
// Phase: release (FR-9227 — fails closed on bad state.json; deletes nothing except .move.waiting)

function releaseScripts(p: GameMigrateStepParams): StepScripts {
  const vars = commonScriptParams(p);

  if (p.fromRuntime === "linuxgsm") {
    // Source is native LinuxGSM, destination is Docker.
    return {
      check: buildScript(
        "game-migrate.release.check",
        vars,
        `${FAIL_FUNCTION}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  echo state=change
  exit 0
fi
if [ "$hold_rc" -eq 1 ]; then
  if marker_is_absent; then echo state=in-place; else echo state=change; fi
  exit 0
fi
verify_state() {
  command -v systemctl >/dev/null 2>&1 || return 1
  no_target_containers_running || return 1
  marker_is_empty || return 1
  ! unit_is_masked || return 1
  unit_is_enabled "$UNIT_NAME" || return 1
  unit_is_active "$UNIT_NAME" || return 1
  if agent_unit_installed; then
    unit_is_enabled "$AGENT_UNIT_NAME" || return 1
    unit_is_active "$AGENT_UNIT_NAME" || return 1
  fi
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
        { tolerant: true },
      ),
      apply: buildScript(
        "game-migrate.release.apply",
        vars,
        `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${COMPOSE_MOUNT_HELPERS}
${NATIVE_HELPERS}
acquire_move_lock
refuse_if_purging_state
check_app_marker_paths
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  fail "Game migration state file $STATE_FILE is missing, a symbolic link, or corrupt; refusing to release without knowing whether hold ran."
fi
if [ "$hold_rc" -eq 1 ]; then
  record_state_event release started
  if [ -e "$MARKER_FILE" ]; then
    rm -f -- "$MARKER_FILE"
  fi
  record_state_event release ok
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to release the native game server."
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free before starting the source."
record_state_event release started
# Gate deploys with an empty marker BEFORE stopping the Docker destination.
write_empty_marker_force
check_no_compose_override
[ ! -L "$COMPOSE_FILE" ] || fail "Refusing a symbolic link at $COMPOSE_FILE."
if [ -f "$COMPOSE_FILE" ] && command -v docker >/dev/null 2>&1; then
  # shellcheck disable=SC2086 # DOCKER_SERVICES is validated by ServiceNameSchema.
  (cd "$APP_DIR" && docker compose -p "$APP" -f "$COMPOSE_FILE" stop $DOCKER_SERVICES)
fi
no_target_containers_running || fail "Docker destination services ($DOCKER_SERVICES) are still running."
no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS); cannot start $UNIT_NAME."
if ! unit_is_active "$UNIT_NAME"; then
  no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) is still held; cannot start $UNIT_NAME."
fi
systemctl unmask "$UNIT_NAME" >/dev/null 2>&1 || true
systemctl enable "$UNIT_NAME"
if ! unit_is_active "$UNIT_NAME"; then
  systemctl start "$UNIT_NAME"
fi
if agent_unit_installed; then
  systemctl enable "$AGENT_UNIT_NAME"
  if ! unit_is_active "$AGENT_UNIT_NAME"; then
    systemctl start "$AGENT_UNIT_NAME"
  fi
fi
record_state_event release ok`,
        { finishes: true },
      ),
      verify: buildScript(
        "game-migrate.release.verify",
        vars,
        `${FAIL_FUNCTION}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
check_app_marker_paths
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  fail "Game migration state file $STATE_FILE is missing, a symbolic link, or corrupt." 5
fi
if [ "$hold_rc" -eq 1 ]; then
  marker_is_absent || fail "Move marker $MARKER_FILE still exists." 5
  exit 0
fi
command -v systemctl >/dev/null 2>&1 || fail "systemctl is required to verify release." 5
no_target_containers_running || fail "Docker destination services ($DOCKER_SERVICES) are still running." 5
marker_is_empty || fail "The move marker $MARKER_FILE is missing or not empty." 5
! unit_is_masked || fail "$UNIT_NAME is still masked." 5
unit_is_enabled "$UNIT_NAME" || fail "$UNIT_NAME is not enabled." 5
unit_is_active "$UNIT_NAME" || fail "$UNIT_NAME is not running." 5
if agent_unit_installed; then
  unit_is_enabled "$AGENT_UNIT_NAME" || fail "$AGENT_UNIT_NAME is not enabled." 5
  unit_is_active "$AGENT_UNIT_NAME" || fail "$AGENT_UNIT_NAME is not running." 5
fi`,
      ),
      doing: `releasing native game server "${p.app}"`,
      // The game may run a start script first (issue #609).
      timeoutMs: (3 + START_SCRIPT_MINUTES) * MINUTE,
    };
  }

  // Source is Docker, destination is native LinuxGSM (stopped by linuxgsm removal step without purgeData).
  return {
    check: buildScript(
      "game-migrate.release.check",
      vars,
      `${FAIL_FUNCTION}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  echo state=change
  exit 0
fi
if [ "$hold_rc" -eq 1 ]; then
  if marker_is_absent; then echo state=in-place; else echo state=change; fi
  exit 0
fi
verify_state() {
  if command -v systemctl >/dev/null 2>&1; then
    unit_is_inactive "$UNIT_NAME" || return 1
  fi
  no_game_processes || return 1
  marker_is_absent || return 1
  all_target_containers_running || return 1
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript(
      "game-migrate.release.apply",
      vars,
      `trap '' HUP PIPE
${GAME_MIGRATE_DIR_AND_LOCK_HELPERS}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${COMPOSE_MOUNT_HELPERS}
${NATIVE_HELPERS}
acquire_move_lock
refuse_if_purging_state
check_app_marker_paths
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  fail "Game migration state file $STATE_FILE is missing, a symbolic link, or corrupt; refusing to release without knowing whether hold ran."
fi
if [ "$hold_rc" -eq 1 ]; then
  record_state_event release started
  if [ -e "$MARKER_FILE" ]; then
    rm -f -- "$MARKER_FILE"
  fi
  record_state_event release ok
  exit 0
fi
command -v docker >/dev/null 2>&1 || fail "Docker is required to release the Docker game server."
command -v ss >/dev/null 2>&1 || fail "ss is required to verify public ports are free before starting the source."
check_release_compose_available
if command -v systemctl >/dev/null 2>&1; then
  unit_is_inactive "$UNIT_NAME" || fail "Native destination $UNIT_NAME is still running; stop it before starting the Docker source."
fi
no_game_processes || fail "Processes of $GAME_USER are still running; stop them before starting the Docker source."
if ! all_target_containers_running && ! target_publishes_public_port; then
  no_public_port_listeners || fail "A public port ($PUBLIC_PORTS) is still held; cannot start Docker source ($DOCKER_SERVICES)."
  no_published_public_ports || fail "A Docker container still publishes a public port ($PUBLIC_PORTS); cannot start Docker source ($DOCKER_SERVICES)."
fi
record_state_event release started
restore_saved_compose_if_needed
check_compose_file
if [ -e "$MARKER_FILE" ]; then
  rm -f -- "$MARKER_FILE"
fi
# shellcheck disable=SC2086 # DOCKER_SERVICES is validated by ServiceNameSchema.
(cd "$APP_DIR" && docker compose -p "$APP" -f "$COMPOSE_FILE" up -d $DOCKER_SERVICES)
record_state_event release ok`,
      { finishes: true },
    ),
    verify: buildScript(
      "game-migrate.release.verify",
      vars,
      `${FAIL_FUNCTION}
${STATE_HELPERS}
${MARKER_HELPERS}
${PORT_AND_DOCKER_HELPERS}
${NATIVE_HELPERS}
check_app_marker_paths
hold_rc=0
hold_event_state || hold_rc=$?
if [ "$hold_rc" -eq 2 ]; then
  fail "Game migration state file $STATE_FILE is missing, a symbolic link, or corrupt." 5
fi
if [ "$hold_rc" -eq 1 ]; then
  marker_is_absent || fail "Move marker $MARKER_FILE still exists." 5
  exit 0
fi
command -v docker >/dev/null 2>&1 || fail "Docker is required to verify release." 5
if command -v systemctl >/dev/null 2>&1; then
  unit_is_inactive "$UNIT_NAME" || fail "Native destination $UNIT_NAME is still running." 5
fi
no_game_processes || fail "Processes of $GAME_USER are still running." 5
marker_is_absent || fail "Move marker $MARKER_FILE still exists." 5
all_target_containers_running || fail "Docker source services ($DOCKER_SERVICES) are not all running." 5`,
    ),
    doing: `releasing Docker game server "${p.app}"`,
    timeoutMs: 3 * MINUTE,
  };
}

/**
 * Builds the deterministic, hash-bindable rollback {@link HostPlan} for a game runtime migration
 * (FR-9227, plan.md D4 & D8):
 * - When `toRuntime === "linuxgsm"` (Docker -> native), places the `linuxgsm` removal step without
 *   `purgeData` BEFORE `game-migrate` (`release`), so the native destination stops and releases its
 *   ports before the Docker source restarts while keeping the native copy intact.
 * - When `toRuntime === "docker"` (native -> Docker), `release` itself writes the empty marker,
 *   stops the Docker destination, checks public ports, and restores the native source.
 */
export function planGameMigrateRollback(
  rawParams: GameMigrateStepParams,
  options: { keepAgentBounds?: boolean } = {},
): HostPlan {
  const p = parseGameMigrateStepParams({ ...rawParams, phase: "release" });
  const releaseStep: HostStep = {
    id: "game-migrate",
    scope: "app",
    state: "change",
    title:
      p.fromRuntime === "linuxgsm"
        ? `Stop Docker destination and restore native LinuxGSM game server "${p.app}"`
        : `Restore Docker game server "${p.app}" (${p.dockerServices})`,
    params: p,
  };
  const steps: HostStep[] =
    p.toRuntime === "linuxgsm"
      ? [
          ...planLinuxGsm({
            app: p.app,
            enabled: false,
            purgeData: false,
            keepAgentBounds: options.keepAgentBounds,
            // The Docker source starts again on these ports: ufw keeps their rules (feature 094).
            retainPorts: p.publicPorts.trim().split(/\s+/),
          }).steps,
          releaseStep,
        ]
      : [releaseStep];

  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: p.app,
    findings: [],
    steps,
  };
}

/** Dispatches `prepare`, `hold`, `settle`, and `release` of the `game-migrate` host step. */
export function gameMigrateHoldScripts(
  params: GameMigrateStepParams,
  phase: GameMigrateHoldPhase,
): StepScripts {
  if (params.phase !== phase) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "game-migrate" step has phase "${params.phase}", which does not match requested phase "${phase}".`,
    );
  }
  const p = parseGameMigrateStepParams(params);
  switch (phase) {
    case "prepare":
      return prepareScripts(p);
    case "hold":
      return p.fromRuntime === "linuxgsm" ? holdNativeScripts(p) : holdDockerScripts(p);
    case "settle":
      return settleScripts(p);
    case "release":
      return releaseScripts(p);
  }
}
