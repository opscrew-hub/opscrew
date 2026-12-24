// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * How a step of root's on `app` has every server on demand deleted (feature 100): the pool's removal
 * (`./pool-removal`) and the end of the one server that an install tries (`./pool-rehearsal`).
 *
 * The program that made the servers deletes them, since it has the credential and the provider's list.
 * A step stops their copies, says that the pool goes (`remove 1` in `pool.wanted`) and runs the program
 * until its list is empty.
 */
import { WORKERS_TABLE_AWK } from "./autoscale-workers";
import { CRASH_LOOP_USER } from "./crash-loop";
import {
  CREATED_COPIES_SCRIPT,
  CREATED_ENDING_TEXT,
  CREATED_SLOTS_FILE,
  TUNNEL_DIR,
} from "./created-copies";
import type { AutoscaleFacts } from "./facts";
import { controllersDir, POOL_FREE_FN, poolDropInPath } from "./pool-controller";
import { LISTED_AWK, POOL_REHEARSAL_FILE, POOL_SLOTS_FILE, POOL_WANTED_FILE } from "./pool-files";
import type { ScriptParams } from "./shell";

/** How long a step waits for the provider's list to be empty. */
const EMPTY_WITHIN_SEC = 600;
/** The longest it waits for a worker's copy to end its job. */
export const JOB_WITHIN_SEC = 600;
/** What it adds to that, for a copy to stop. */
export const STOP_GRACE_SEC = 30;
/** The longest a command to a copy takes, and how many copies a pool can have. */
const COPY_CALL_SEC = 30;
const MOST_COPIES = 50;
/** What stopping every copy may take, and a later look at those that still finish a job. */
const STOP_ALL_SEC = 2 * MOST_COPIES * COPY_CALL_SEC;
const LOOK_AGAIN_SEC = MOST_COPIES * COPY_CALL_SEC;
/** The longest one run of the program takes. */
export const POOL_RUN_SEC = 900;
/** How long each wait for the app's lock lasts. */
export const LOCK_WITHIN_SEC = 240;

/** The longest {@link STOP_CREATED_FN} and {@link EMPTY_POOL_FN} take: every copy, the longest job with
 * a look that began right before its end, the wait for an empty list and one last run. */
export const STOP_CREATED_SEC = STOP_ALL_SEC + JOB_WITHIN_SEC + STOP_GRACE_SEC + LOOK_AGAIN_SEC;
export const EMPTY_POOL_SEC = EMPTY_WITHIN_SEC + POOL_RUN_SEC;
/** The longest {@link STOP_CREATED_FN} takes with one copy on the pool's servers. */
export const STOP_ONE_SEC = 3 * COPY_CALL_SEC + JOB_WITHIN_SEC + STOP_GRACE_SEC;

/** What a provider lists for an app's pool: a server, or without an id what is left of one. */
export interface ListedServer {
  name: string;
  id?: string | undefined;
}

/**
 * What the provider lists with `app`'s labels although nothing on `app` ever asked for a server. Its
 * program didn't make that: another project of the user has the same names for its app and environment,
 * or the program did that ran on `app` before it was lost and made anew. `app` can't tell which.
 */
export function serversNotAskedFor(
  facts: AutoscaleFacts | undefined,
  app: string,
): readonly ListedServer[] {
  const pool = facts?.pool;
  return pool?.asked?.includes(app) === true ? [] : (pool?.listed?.[app] ?? []);
}

/** A listed server for people, as {@link NOT_ASKED_FN} says it. */
export function listedServerText({ name, id }: ListedServer): string {
  return id === undefined ? `what is left of ${name}` : `${name} (id ${id})`;
}

/** The servers from before `app` was made anew that an approval names, as a step's parameter. */
export const LISTED_SERVERS_RE = /^[a-z][a-z0-9-]*\/[^\s/]+( [a-z][a-z0-9-]*\/[^\s/]+)*$/;
export function listedServersParam(servers: readonly ListedServer[]): string {
  return servers.map(({ name, id }) => `${name}/${id ?? "-"}`).join(" ");
}

/** What the functions here need of their script. It also sets `ctrl` and `recipe`, and has `note`. */
export function poolEmptyParams(app: string): ScriptParams {
  const ctrl = controllersDir(app);
  return {
    APP: app,
    APP_LOCK: `${ctrl.slice(0, ctrl.lastIndexOf("/"))}/.start.lock`,
    DROPIN_FILE: poolDropInPath(app),
    WANTED_FILE: `${ctrl}/${POOL_WANTED_FILE}`,
    SLOTS_FILE: `${ctrl}/${POOL_SLOTS_FILE}`,
    MARK_FILE: `${ctrl}/${POOL_REHEARSAL_FILE}`,
    SERVICE_NAME: `opscrew-pool@${app}.service`,
    SCALING_TIMER: `opscrew-autoscale@${app}.timer`,
    SCALING_SERVICE: `opscrew-autoscale@${app}.service`,
    CREATED_COPIES_SCRIPT,
    TUNNEL_FILE: `${TUNNEL_DIR}/${app}`,
  };
}

/** The app's lock, under which its copies start, a deploy switches and a rotation runs. */
export const APP_LOCK_FNS = `# False when another command keeps it for ${LOCK_WITHIN_SEC / 60} minutes.
take_lock() {
  if [ ! -e "$APP_LOCK" ]; then
    : >> "$APP_LOCK"
    chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$APP_LOCK"
  fi
  exec 9< "$APP_LOCK"
  if ! flock -w ${LOCK_WITHIN_SEC} 9; then exec 9<&-; return 1; fi
}
leave_lock() { exec 9<&-; }
`;

/** The scaling controller stops while the pool is emptied, and goes on as it was. */
export const SCALING_WAITS_FN = `timer_was=stopped
# Enabled and stopped: an earlier run of this step was cut before it started it again.
if systemctl is-active --quiet "$SCALING_TIMER" 2>/dev/null || systemctl is-enabled --quiet "$SCALING_TIMER" 2>/dev/null; then timer_was=active; fi
stop_scaling() {
  systemctl stop "$SCALING_TIMER" 2>/dev/null || true
  # A run in progress would still ask for servers.
  systemctl stop "$SCALING_SERVICE" 2>/dev/null || true
}
scale_again() { if [ "$timer_was" = active ]; then systemctl start "$SCALING_TIMER" 2>/dev/null || true; fi; }
`;

/** Stops the created copies, before their servers are deleted. A server that doesn't answer is said and
 * stops nothing: it goes in any case. */
export const STOP_CREATED_FN = `as_deploy() {
  if command -v runuser >/dev/null 2>&1 && id ${CRASH_LOOP_USER} >/dev/null 2>&1; then runuser -u ${CRASH_LOOP_USER} -- "$@"; else "$@"; fi
}
# As the deploy and \`opscrew stop\` do it. What it says of a server counts for this run: the servers go
# in any case.
stop_created() {
  # Without its table no copy was ever started on a created server.
  if [ ! -f "$ctrl/${CREATED_SLOTS_FILE}" ]; then return 0; fi
  if [ ! -f "$CREATED_COPIES_SCRIPT" ]; then
    note "The copies on servers made on demand couldn't be stopped first: $CREATED_COPIES_SCRIPT isn't there. Their servers are deleted all the same."
    return 0
  fi
  # A worker ends its job within its grace period.
  _sc_longest=${JOB_WITHIN_SEC}
  if [ -f "$recipe" ] && [ ! -L "$recipe" ]; then _sc_longest=$(awk '${WORKERS_TABLE_AWK}' "$recipe" | awk '$9 + 0 > most { most = $9 + 0 } END { print most + 0 }'); fi
  if [ "$_sc_longest" -gt ${JOB_WITHIN_SEC} ]; then _sc_longest=${JOB_WITHIN_SEC}; fi
  _sc_within=${STOP_ALL_SEC} _sc_until=''
  while :; do
    _sc_code=0
    _sc_said=$(as_deploy env OPSCREW_POOL_GOES=1 timeout "$_sc_within" sh "$CREATED_COPIES_SCRIPT" "$APP" stop-all < /dev/null 2>/dev/null) || _sc_code=$?
    case "$_sc_code:$_sc_said" in 0:*"${CREATED_ENDING_TEXT}"*) ;; *) break ;; esac
    if [ -z "$_sc_until" ]; then _sc_until=$(( $(date -u +%s) + _sc_longest + ${STOP_GRACE_SEC} )); fi
    if [ "$(date -u +%s)" -ge "$_sc_until" ]; then break; fi
    _sc_within=${LOOK_AGAIN_SEC}
    sleep 5
  done
  printf '%s\\n' "$_sc_said" | sed -n 's/^warning: //p' | while IFS= read -r _sc_line; do note "$_sc_line"; done
  if [ "$_sc_code" != 0 ]; then note "It isn't known whether every copy on a server made on demand has stopped first. Their servers are deleted all the same."; fi
}
`;

/**
 * What the program deletes, it finds by the app's labels, so a step looks at whose the servers are first.
 *
 * - `never_asked`: whether nothing here ever asked for a server ({@link serversNotAskedFor}). Ask it
 *   once nothing else can ask for one, and before the mark of a try is set.
 * - `not_approved`: what the last list has that isn't in EARLIER, which the approval named.
 */
export const NOT_ASKED_FN = `never_asked() { [ ! -e "$WANTED_FILE" ] && [ ! -e "$MARK_FILE" ]; }
not_approved() {
  awk '${LISTED_AWK}' "$SLOTS_FILE" | while IFS= read -r _na_one; do
    case " $EARLIER " in *" $_na_one "*) continue ;; esac
    case "$_na_one" in
      */-) printf 'what is left of %s\\n' "\${_na_one%/-}" ;;
      *) printf '%s (id %s)\\n' "\${_na_one%%/*}" "\${_na_one#*/}" ;;
    esac
  done | awk '{ printf "%s%s", sep, $0; sep = ", " }'
}
`;

/**
 * - `write_wanted <lines>`: `pool.wanted` from now on. With the app's lock: the start of a copy that has
 *   it would ask for its server again after this.
 * - `run_pool`: one run of the program; false when it couldn't say what the provider has.
 * - `empty_pool`: after `remove 1 $BOOT`, false when something is left.
 * - `what_is_left`: sets LEFT, the names that may still have a server, and WHY, in the program's words.
 */
export const EMPTY_POOL_FN = `${POOL_FREE_FN}write_wanted() {
  _ww_tmp=$(mktemp "$ctrl/.wanted.XXXXXX")
  printf '%s\\nend\\n' "$1" > "$_ww_tmp"
  chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$_ww_tmp"
  chmod 0640 "$_ww_tmp"
  mv -f "$_ww_tmp" "$WANTED_FILE"
}
run_pool() {
  # Only what this run writes says how it is now: without the provider's list the file stays as it was.
  if [ -f "$SLOTS_FILE" ] && [ ! -L "$SLOTS_FILE" ]; then touch -t 197001020000 "$SLOTS_FILE"; fi
  timeout ${POOL_RUN_SEC} systemctl start "$SERVICE_NAME" >/dev/null 2>&1 || true
  _rp_at=$(stat -c %Y "$SLOTS_FILE" 2>/dev/null) || _rp_at=0
  [ "$_rp_at" -gt 1000000 ]
}
empty_pool() {
  _ep_until=$(( $(date -u +%s) + ${EMPTY_WITHIN_SEC} ))
  while :; do
    if run_pool && pool_free "$SLOTS_FILE" "$BOOT"; then return 0; fi
    if [ "$(date -u +%s)" -ge "$_ep_until" ]; then return 1; fi
    sleep 10
  done
}
what_is_left() {
  LEFT=$(awk 'NR > 1 && $0 != "end" && $2 != "none" && $2 != "waiting" { printf "%s%s", sep, $1; sep = ", " }' "$SLOTS_FILE" 2>/dev/null) || LEFT=''
  WHY=$(sed -n 's/^[0-9]* [^ ]* [^ ]* //p' "$ctrl/pool.trouble" 2>/dev/null | head -n 2 | tr '\\n' ' ') || WHY=''
  WHY=\${WHY% }
  if [ -z "$WHY" ]; then
    WHY=$(grep '"controller":"pool"' "$ctrl/actions.log" 2>/dev/null | tail -n 1 | sed -n '/"alertOwner":true/s/^.*"reason":"\\(.*\\)","holder":.*$/\\1/p') || WHY=''
  fi
  WHY=\${WHY%.}
}
`;
