// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * Taking an app's servers on demand and their program away (feature 100, T10021; ADR 0042, amendment
 * of 2026-12-23, points 6 and 15).
 *
 * The program that made the servers deletes them, since it has the credential and the provider's list.
 * This step stops their copies, tells the program that the pool goes (`remove 1` in `pool.wanted`), runs
 * it until the list is empty, and only then removes the credential and the program. When something is
 * left it fails and removes nothing: the program goes on by itself, and the same step finishes later.
 *
 * The settings of the copies go too, which a credential rotation that has begun still reads. So the step
 * refuses while one is unfinished, unless the whole app goes. What it writes or deletes of the copies'
 * files is under the app's lock, like everything else that changes them.
 */
import { HOLD_FILE, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { RESTORE_SCALED_FN } from "./autoscale";
import { poolSecretsDir } from "./autoscale-pool";
import { ALERT_LINE, WORKERS_TABLE_AWK } from "./autoscale-workers";
import { APPS_DIR } from "./constants";
import { controllerRunFile } from "./controller-run";
import { CRASH_LOOP_USER } from "./crash-loop";
import {
  CREATED_COPIES_SCRIPT,
  CREATED_ENDING_TEXT,
  CREATED_SLOTS_FILE,
  FRONT_DUE_FILE,
  TUNNEL_DIR,
} from "./created-copies";
import type { AutoscaleFacts } from "./facts";
import {
  controllersDir,
  POOL_CONTROLLER_PROGRAM,
  POOL_CONTROLLER_SCRIPT,
  POOL_FREE_FN,
  POOL_GONE_FILE,
  POOL_LOCK_FILE,
  POOL_NAMES_SED,
  POOL_SERVICE_UNIT,
  POOL_TIMER_UNIT,
  poolDropInPath,
  poolRecipePath,
  poolTimer,
} from "./pool-controller";
import { POOL_SLOTS_FILE, POOL_WANTED_FILE } from "./pool-files";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

/** How long the step waits for the provider's list to be empty. */
const EMPTY_WITHIN_SEC = 600;
/** The longest it waits for a worker's copy to end its job. */
const JOB_WITHIN_SEC = 600;
/** What it adds to that, for a copy to stop. */
const STOP_GRACE_SEC = 30;
/** The longest a command to a copy takes, and how many copies a pool can have. */
const COPY_CALL_SEC = 30;
const MOST_COPIES = 50;
/** What stopping every copy may take, and a later look at those that still finish a job. */
const STOP_ALL_SEC = 2 * MOST_COPIES * COPY_CALL_SEC;
const LOOK_AGAIN_SEC = MOST_COPIES * COPY_CALL_SEC;
/** How long each of its waits for the app's lock lasts, and how many there are. */
const LOCK_WITHIN_SEC = 240;
const LOCK_WAITS = 4;

/** What the step says once the provider's list was empty, also when it couldn't finish after that. */
export const POOL_EMPTIED_TEXT = "Every server on demand is deleted at the provider";
/** What it calls the reason when an unfinished rotation stops it. */
export const POOL_ROTATION_TEXT = "credential rotation";

const SHARED_FILES = [
  POOL_CONTROLLER_SCRIPT,
  POOL_CONTROLLER_PROGRAM,
  POOL_SERVICE_UNIT,
  POOL_TIMER_UNIT,
  CREATED_COPIES_SCRIPT,
];

const PoolRemovalParamsSchema = z.strictObject({
  remove: z.literal(true),
  /** Absent for shared files that no app uses any more. */
  app: AppNameSchema.optional(),
  /** The script, the program and the units go too: no other app has a pool here. */
  shared: z.boolean(),
  /** The app itself goes next, so an unfinished rotation of its credentials doesn't matter. */
  wholeApp: z.literal(true).optional(),
});

/** Whether `app` has the program that makes and deletes servers on demand. */
export function hasPoolProgram(facts: AutoscaleFacts | undefined, app: string): boolean {
  return facts?.pool?.files[poolDropInPath(app)] !== undefined;
}

/**
 * The step that takes `app`'s servers on demand away, or undefined when nothing of a pool is there. The
 * settings of its copies alone count too: a removal that was cut off leaves them, or a deploy that
 * started before it. `wholeApp`: the app itself goes next.
 */
export function poolRemovalStep(
  facts: AutoscaleFacts | undefined,
  app: string,
  options: { wholeApp?: boolean | undefined } = {},
): HostStep | undefined {
  const pool = facts?.pool;
  if (pool === undefined) return undefined;
  const program = hasPoolProgram(facts, app);
  const recipe = pool.files[poolRecipePath(app)] !== undefined;
  const left = recipe || pool.sets?.includes(app) === true;
  const token = pool.tokens?.includes(app) === true;
  if (!program && !left && !token && pool.timers[app] !== true) return undefined;
  const drop = poolDropInPath(app);
  const others = Object.keys(pool.files).some(
    (path) => path !== drop && path.endsWith(".service.d/recipe.conf"),
  );
  const names = pool.recipes?.[app]?.slots ?? [];
  return {
    id: "pool",
    title: program
      ? `Delete ${app}'s servers on demand and remove the program that makes them`
      : left
        ? `Remove what is left on app of ${app}'s servers on demand`
        : `Delete the credential of ${app}'s on-demand pool from app`,
    scope: "app",
    state: "change",
    reason: program
      ? `Stops the copies on the servers made on demand${names.length === 0 ? "" : ` (at most ${names.join(", ")})`}, has the program delete every server, address and disk of the pool at the provider, and waits until the provider's list is empty. Only then it removes the program, its timer and the pool's credential. If anything is left, they stay and the program goes on trying.`
      : left
        ? "The program that made them isn't there any more. OpsCrew removes what is left there: its recipe, its credential, and the settings that the copies ran with. Nothing uses them. If the program's last list says that a server may still exist, nothing is removed."
        : "An earlier version of OpsCrew put it there. No server was made with it, and nothing uses it.",
    params: {
      remove: true,
      app,
      shared: (program || recipe) && !others,
      ...(options.wholeApp === true ? { wholeApp: true } : {}),
    },
  };
}

/** The step that removes the shared files when no app has a pool; undefined when none is there. */
export function poolUndoStep(facts: AutoscaleFacts | undefined): HostStep | undefined {
  const paths = Object.keys(facts?.pool?.files ?? {});
  if (paths.some((path) => !SHARED_FILES.includes(path)) || paths.length === 0) return undefined;
  return {
    id: "pool",
    title: "Remove leftover files of the program for servers on demand",
    scope: "shared",
    state: "change",
    reason: "No app on this server has servers on demand any more.",
    params: { remove: true, shared: true },
  };
}

/** The host plan of {@link poolRemovalStep}: a plan of its own, as nothing else may go before it. */
export function planPoolRemoval(options: {
  app: string;
  facts: AutoscaleFacts | undefined;
  /** The app itself goes next ({@link poolRemovalStep}). */
  wholeApp?: boolean | undefined;
}): HostPlan | undefined {
  const step = poolRemovalStep(options.facts, AppNameSchema.parse(options.app), options);
  if (step === undefined) return undefined;
  return {
    schemaVersion: HOST_PLAN_SCHEMA_VERSION,
    purpose: "setup",
    app: options.app,
    findings: [],
    steps: [step],
  };
}

const FAIL_FN = `fail() { echo "$1" >&2; exit "\${2:-1}"; }\n`;

/**
 * The app's lock, under which its copies start, a deploy switches and a rotation runs; and whether such
 * a rotation has begun and isn't done, so that it or its undo still needs the copies' settings.
 */
const LOCK_FNS = `# False when another command keeps it for ${LOCK_WITHIN_SEC / 60} minutes.
take_lock() {
  if [ ! -e "$APP_LOCK" ]; then
    : >> "$APP_LOCK"
    chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$APP_LOCK"
  fi
  exec 9< "$APP_LOCK"
  if ! flock -w ${LOCK_WITHIN_SEC} 9; then exec 9<&-; return 1; fi
}
leave_lock() { exec 9<&-; }
rotation_began() {
  [ "$WHOLE_APP" = no ] && [ -f "$APP_HOLD" ] && [ "$(sed -n '1s/ .*//p' "$APP_HOLD" 2>/dev/null)" = rotation ]
}
`;

/**
 * Takes the created copies out of the traffic and stops them, before their servers are deleted. A
 * server that doesn't answer is said and stops nothing: it goes in any case, and so do they all while
 * a restore or a promotion holds the app, which brings no copy of a pool that is taken away.
 */
const STOP_CREATED_FN = `in_pool() { printf '%s\\n' "$POOL_NAMES" | grep -qxF "$1"; }
as_deploy() {
  if command -v runuser >/dev/null 2>&1 && id ${CRASH_LOOP_USER} >/dev/null 2>&1; then runuser -u ${CRASH_LOOP_USER} -- "$@"; else "$@"; fi
}
recipe_number() { # name
  _rn=$(sed -n "s/^  \\"$1\\": \\([0-9][0-9]*\\),\\{0,1\\}$/\\1/p" "$recipe" 2>/dev/null | head -n 1)
  echo "\${_rn:-0}"
}
# False when a deploy keeps the app's lock. TOLD=yes: the front proxy has the list without them now. The
# mark stays while it may not have it, for the next run, as created-copies.sh does it.
leave_traffic() {
  TOLD=no
  _lt_file="$ctrl/active-copies" _lt_due="$ctrl/${FRONT_DUE_FILE}" _lt_found=no
  if [ ! -f "$_lt_file" ] || [ -L "$_lt_file" ] || [ -L "$_lt_due" ]; then return 0; fi
  while read -r _lt_s; do if in_pool "$_lt_s"; then _lt_found=yes; fi; done < "$_lt_file"
  if [ "$_lt_found" = no ] && [ ! -f "$_lt_due" ]; then return 0; fi
  take_lock || return 1
  as_deploy touch "$_lt_due" 9<&-
  _lt_kept=$(while read -r _lt_s; do if ! in_pool "$_lt_s"; then printf '%s\\n' "$_lt_s"; fi; done < "$_lt_file")
  # Written in place: it stays the deploy user's.
  printf '%s' "\${_lt_kept:+$_lt_kept
}" > "$_lt_file"
  if [ -f "$ctrl/start.sh" ] && [ ! -L "$ctrl/start.sh" ] && as_deploy env OPSCREW_CONTROLLER_LOCKED=1 sh "$ctrl/start.sh" upstreams < /dev/null >/dev/null 2>&1 9<&-; then
    TOLD=yes
    rm -f "$_lt_due"
  fi
  leave_lock
}
drain() {
  _dr_wait=$(( $(recipe_number drainSeconds) + 2 * $(recipe_number healthCheckIntervalSeconds) ))
  if [ "$_dr_wait" -gt 120 ]; then _dr_wait=120; fi
  sleep "$_dr_wait"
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

/** The scripts of the `pool` step that removes it. */
export function poolRemovalStepScripts(step: HostStep): StepScripts {
  const parsed = PoolRemovalParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The "pool" removal step is invalid.');
  }
  const { app, shared, wholeApp } = parsed.data;
  const sharedParams = { SHARED: shared ? "yes" : "no", SHARED_FILES: SHARED_FILES.join(" ") };
  if (app === undefined) return sharedFilesScripts(sharedParams);
  const ctrl = controllersDir(app);
  const params = {
    ...sharedParams,
    APP: app,
    APPS_DIR,
    WHOLE_APP: wholeApp === true ? "yes" : "no",
    APP_LOCK: `${APPS_DIR}/${app}/.start.lock`,
    APP_HOLD: `${APPS_DIR}/${app}/${HOLD_FILE}`,
    SET_DIR: `${ctrl}/created`,
    TOKEN_DIR: poolSecretsDir(app),
    DROPIN_FILE: poolDropInPath(app),
    POOL_RECIPE: poolRecipePath(app),
    WANTED_FILE: `${ctrl}/${POOL_WANTED_FILE}`,
    SLOTS_FILE: `${ctrl}/${POOL_SLOTS_FILE}`,
    TIMER_NAME: poolTimer(app),
    SERVICE_NAME: `opscrew-pool@${app}.service`,
    SCALING_TIMER: `opscrew-autoscale@${app}.timer`,
    SCALING_SERVICE: `opscrew-autoscale@${app}.service`,
    CREATED_COPIES_SCRIPT,
    TUNNEL_FILE: `${TUNNEL_DIR}/${app}`,
  };
  return {
    check: buildScript(
      "pool.remove.check",
      params,
      `left=no
if [ -e "$DROPIN_FILE" ] || [ -e "$POOL_RECIPE" ] || [ -e "$TOKEN_DIR" ] || [ -e "$SET_DIR" ]; then left=yes; fi
if systemctl is-enabled --quiet "$TIMER_NAME" 2>/dev/null || systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then left=yes; fi
if [ "$SHARED" = yes ]; then for f in $SHARED_FILES; do if [ -e "$f" ]; then left=yes; fi; done; fi
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "pool.remove.apply",
      params,
      `${FAIL_FN}${RESTORE_SCALED_FN}${POOL_FREE_FN}${LOCK_FNS}${STOP_CREATED_FN}use_recipe "$APP"
[ ! -L "$ctrl" ] || fail "$ctrl must not be a symlink."
[ ! -L "$APP_LOCK" ] || fail "$APP_LOCK must not be a symlink."
if { [ -e "$DROPIN_FILE" ] || [ -e "$SET_DIR" ]; } && rotation_began; then
  fail "A ${POOL_ROTATION_TEXT} of $APP is unfinished, and it still needs the settings that go with the servers on demand. Nothing was changed. Finish the rotation or undo it, then run this again"
fi
timer_was=stopped
# Enabled and stopped: an earlier run of this step was cut before it started it again.
if systemctl is-active --quiet "$SCALING_TIMER" 2>/dev/null || systemctl is-enabled --quiet "$SCALING_TIMER" 2>/dev/null; then timer_was=active; fi
scale_again() { if [ "$timer_was" = active ]; then systemctl start "$SCALING_TIMER" 2>/dev/null || true; fi; }
before="Nothing was removed:"
if [ ! -e "$DROPIN_FILE" ]; then
  # Without its program nothing here can look at the provider or delete anything.
  if [ -e "$SLOTS_FILE" ] && ! pool_free "$SLOTS_FILE"; then
    fail "The program for servers on demand isn't on app any more, but .controllers/${POOL_SLOTS_FILE} says that servers may exist. Nothing was removed. Put the pool back in the plan and run provision, then remove it again"
  fi
else
  systemctl stop "$SCALING_TIMER" 2>/dev/null || true
  # A run in progress would still ask for servers.
  systemctl stop "$SCALING_SERVICE" 2>/dev/null || true
  POOL_NAMES=$({ ${POOL_NAMES_SED} "$POOL_RECIPE" 2>/dev/null; sed -n 's/^\\([a-z][a-z0-9-]*\\) [a-z]* .*$/\\1/p' "$SLOTS_FILE" 2>/dev/null; } | sort -u)
  if ! leave_traffic; then
    scale_again
    fail "A deploy, a snapshot or another command is at work on app, so no server was deleted. Nothing was changed. Try again in a few minutes"
  fi
  if [ "$TOLD" = yes ]; then
    drain
  elif [ -e "$ctrl/${FRONT_DUE_FILE}" ]; then
    note "The web copies on servers made on demand couldn't be taken out of the traffic first, so a few requests may have failed when they stopped."
  fi
  stop_created
  # With the lock: the start of a copy that has it now would ask for its server again after this.
  if ! take_lock; then
    scale_again
    fail "Another command kept the app's lock for ${LOCK_WITHIN_SEC / 60} minutes after the copies on the servers on demand had stopped, so no server was deleted. Run this again in a few minutes"
  fi
  if rotation_began; then
    leave_lock
    scale_again
    fail "A ${POOL_ROTATION_TEXT} of $APP began while the copies on the servers on demand stopped, so no server was deleted. Finish the rotation or undo it, then run this again"
  fi
  tmp=$(mktemp "$ctrl/.wanted.XXXXXX")
  printf 'remove 1 %s\\nend\\n' "$BOOT" > "$tmp"
  chown ${CRASH_LOOP_USER}:${CRASH_LOOP_USER} "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$WANTED_FILE"
  leave_lock
  empty=no
  until=$(( $(date -u +%s) + ${EMPTY_WITHIN_SEC} ))
  while :; do
    # Only what this run writes says how it is now: without the provider's list the file stays as it was.
    if [ -f "$SLOTS_FILE" ] && [ ! -L "$SLOTS_FILE" ]; then touch -t 197001020000 "$SLOTS_FILE"; fi
    timeout 900 systemctl start "$SERVICE_NAME" >/dev/null 2>&1 || true
    written=$(stat -c %Y "$SLOTS_FILE" 2>/dev/null) || written=0
    if [ "$written" -gt 1000000 ] && pool_free "$SLOTS_FILE" "$BOOT"; then empty=yes; break; fi
    if [ "$(date -u +%s)" -ge "$until" ]; then break; fi
    sleep 10
  done
  if [ "$empty" = yes ]; then
    # Whatever goes on, no request goes to a server that is gone.
    leave_traffic || true
    # A computer that didn't see this reads it here, once the program and the token are gone.
    tmp=$(mktemp "$ctrl/.gone.XXXXXX")
    echo gone > "$tmp"
    chmod 0644 "$tmp"
    mv -f "$tmp" "$ctrl/${POOL_GONE_FILE}"
    before="${POOL_EMPTIED_TEXT}, but"
  else
    scale_again
    left=$(awk 'NR > 1 && $0 != "end" && $2 != "none" && $2 != "waiting" { printf "%s%s", sep, $1; sep = ", " }' "$SLOTS_FILE" 2>/dev/null) || left=''
    why=$(sed -n 's/^[0-9]* [^ ]* [^ ]* //p' "$ctrl/pool.trouble" 2>/dev/null | head -n 2 | tr '\\n' ' ') || why=''
    why=\${why% }
    if [ -z "$why" ]; then
      why=$(grep '"controller":"pool"' "$ctrl/actions.log" 2>/dev/null | tail -n 1 | sed -n '/"alertOwner":true/s/^.*"reason":"\\(.*\\)","holder":.*$/\\1/p') || why=''
    fi
    why=\${why%.}
    # The provider's reason comes last: a long message is cut at its end.
    fail "The servers on demand aren't all gone\${left:+: $left}. Their program and credential stay on app, and it goes on deleting them every minute\${why:+. $why}"
  fi
fi
systemctl disable --now --quiet "$TIMER_NAME" 2>/dev/null || true
systemctl stop "$SERVICE_NAME" 2>/dev/null || true
docker rm -f "opscrew-pool-$APP" >/dev/null 2>&1 || true
# What the created copies were kept up to date with. It goes first: until the program and its recipe do,
# a run that is cut off is planned again. With the lock, as a deploy may be putting its own set there.
if [ -d "$ctrl" ]; then
  if ! take_lock; then
    scale_again
    fail "$before another command kept the app's lock for ${LOCK_WITHIN_SEC / 60} minutes. What app still has for them goes when you run this again in a few minutes"
  fi
  if [ -e "$SET_DIR" ] && rotation_began; then
    leave_lock
    scale_again
    fail "$before a ${POOL_ROTATION_TEXT} of $APP began meanwhile, and it still needs the settings of the copies. Finish the rotation or undo it, then run this again: it removes what app still has for them"
  fi
  rm -rf "$SET_DIR".*
  rm -rf "$SET_DIR"
  rm -f "$ctrl/${FRONT_DUE_FILE}" "$ctrl"/.created-*
  leave_lock
fi
rm -rf "$(dirname "$DROPIN_FILE")"
if [ "$SHARED" = yes ]; then rm -f $SHARED_FILES; fi
systemctl daemon-reload 2>/dev/null || true
# The credential, with the keys of their servers.
rm -rf "$TOKEN_DIR"
rm -f "$ctrl/${controllerRunFile("pool")}" "$ctrl/pool.alerted" "$ctrl/pool.trouble" "$ctrl/${POOL_LOCK_FILE}" "$ctrl"/.pool-wanted.* "$TUNNEL_FILE" "$TUNNEL_FILE.new"
# A paid hour that isn't over counts for a pool that comes back. \`remove 1\` stays, so that a scaling
# controller that isn't replaced yet asks for nothing.
if ! grep -q ' waiting ' "$SLOTS_FILE" 2>/dev/null; then rm -f "$SLOTS_FILE"; fi
# No later run would close its open alert.
if [ -f "$ctrl/actions.log" ] && [ ! -L "$ctrl/actions.log" ]; then
  last=$(tail -n 200 "$ctrl/actions.log" | grep '"controller":"pool"' | tail -n 1) || last=''
  case "$last" in ${ALERT_LINE})
    hash=$(printf '%s\\n' "$last" | sed -n 's/^.*"recipeHash":"\\([0-9a-f]*\\)".*$/\\1/p')
    printf '{"time":"%s","controller":"pool","recipeHash":"%s","action":"resolved","reason":"The app has no servers on demand any more: every one is deleted.","holder":"host-plan","alertOwner":false}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$hash" >> "$ctrl/actions.log" ;;
  esac
fi
scale_again
# The last of it: while it is there, the next run finishes one that was cut off.
rm -f "$POOL_RECIPE"`,
    ),
    verify: buildScript(
      "pool.remove.verify",
      params,
      // Not the copies' settings: a deploy that waited for the lock may have put its own there by now,
      // and the next run removes those.
      `${FAIL_FN}for f in "$DROPIN_FILE" "$POOL_RECIPE" "$TOKEN_DIR"; do
  [ ! -e "$f" ] || fail "$f still exists." 5
done
if systemctl is-active --quiet "$TIMER_NAME" 2>/dev/null; then fail "$TIMER_NAME is still active." 5; fi
if [ "$SHARED" = yes ]; then for f in $SHARED_FILES; do [ ! -e "$f" ] || fail "$f still exists." 5; done; fi`,
    ),
    doing: `deleting ${app}'s servers on demand`,
    // Each wait for the lock, the drain, stopping every copy, the longest job with a look that began
    // right before its end, the wait for an empty list and one last run of the program.
    timeoutMs:
      (LOCK_WAITS * LOCK_WITHIN_SEC +
        120 +
        STOP_ALL_SEC +
        JOB_WITHIN_SEC +
        STOP_GRACE_SEC +
        LOOK_AGAIN_SEC +
        EMPTY_WITHIN_SEC +
        900) *
      1000,
  };
}

function sharedFilesScripts(params: { SHARED: string; SHARED_FILES: string }): StepScripts {
  return {
    check: buildScript(
      "pool.undo.check",
      params,
      `left=no
for f in $SHARED_FILES; do if [ -e "$f" ]; then left=yes; fi; done
if [ "$left" = no ]; then echo state=in-place; else echo state=change; fi`,
    ),
    apply: buildScript(
      "pool.undo.apply",
      params,
      `${FAIL_FN}for d in /etc/systemd/system/opscrew-pool@*.service.d; do
  [ ! -e "$d" ] || fail "An app on this server still has servers on demand ($d). Remove that app first."
done
rm -f $SHARED_FILES
systemctl daemon-reload 2>/dev/null || true`,
    ),
    verify: buildScript(
      "pool.undo.verify",
      params,
      `${FAIL_FN}for f in $SHARED_FILES; do [ ! -e "$f" ] || fail "$f still exists." 5; done`,
    ),
    doing: "removing the files of the program for servers on demand",
    timeoutMs: 60_000,
  };
}
