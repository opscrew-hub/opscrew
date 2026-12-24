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
 * The program finds the pool's servers by the app's labels, which another project of the user may have
 * too. So while nothing on `app` ever asked for one, the step deletes only those that the approval named
 * as the lost `app`'s own, and leaves any other ({@link serversNotAskedFor}).
 *
 * The settings of the copies go too, which a credential rotation that has begun still reads. So the step
 * refuses while one is unfinished, unless the whole app goes. What it writes or deletes of the copies'
 * files is under the app's lock, like everything else that changes them.
 */
import { HOLD_FILE, OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { RESTORE_SCALED_FN } from "./autoscale";
import { poolSecretsDir } from "./autoscale-pool";
import { ALERT_LINE } from "./autoscale-workers";
import { APPS_DIR } from "./constants";
import { controllerRunFile } from "./controller-run";
import { CRASH_LOOP_USER } from "./crash-loop";
import { CREATED_COPIES_SCRIPT, FRONT_DUE_FILE } from "./created-copies";
import type { AutoscaleFacts } from "./facts";
import {
  controllersDir,
  POOL_CONTROLLER_PROGRAM,
  POOL_CONTROLLER_SCRIPT,
  POOL_GONE_FILE,
  POOL_LOCK_FILE,
  POOL_NAMES_SED,
  POOL_SERVICE_UNIT,
  POOL_TIMER_UNIT,
  poolDropInPath,
  poolRecipePath,
  poolTimer,
} from "./pool-controller";
import {
  APP_LOCK_FNS,
  EMPTY_POOL_FN,
  EMPTY_POOL_SEC,
  LISTED_SERVERS_RE,
  LOCK_WITHIN_SEC,
  listedServersParam,
  listedServerText,
  NOT_ASKED_FN,
  poolEmptyParams,
  SCALING_WAITS_FN,
  STOP_CREATED_FN,
  STOP_CREATED_SEC,
  serversNotAskedFor,
} from "./pool-empty";
import { POOL_REHEARSAL_FILE, POOL_SLOTS_FILE } from "./pool-files";
import { buildScript } from "./shell";
import type { StepScripts } from "./steps";
import { AppNameSchema, HOST_PLAN_SCHEMA_VERSION, type HostPlan, type HostStep } from "./types";

/** The longest the traffic leaves the copies, and how often the step waits for the app's lock. */
const DRAIN_SEC = 120;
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
  /** What it may delete although nothing on `app` asked for it: `<name>/<server's id>`, or `-` as the id. */
  earlier: z.string().regex(LISTED_SERVERS_RE).optional(),
  /** The approval says that it deletes no server, as what the provider lists isn't known to be the app's. */
  leaves: z.literal(true).optional(),
});

/** Whether `app` has the program that makes and deletes servers on demand. */
export function hasPoolProgram(facts: AutoscaleFacts | undefined, app: string): boolean {
  return facts?.pool?.files[poolDropInPath(app)] !== undefined;
}

/**
 * The step that takes `app`'s servers on demand away, or undefined when nothing of a pool is there. The
 * settings of its copies alone count too: a removal that was cut off leaves them, or a deploy that
 * started before it. `wholeApp`: the app itself goes next. `earlierServers`: the caller knows that what
 * the provider lists, though nothing on `app` asked for it, is this app's, from before `app` was made anew.
 */
export function poolRemovalStep(
  facts: AutoscaleFacts | undefined,
  app: string,
  options: { wholeApp?: boolean | undefined; earlierServers?: boolean | undefined } = {},
): HostStep | undefined {
  const pool = facts?.pool;
  if (pool === undefined) return undefined;
  const program = hasPoolProgram(facts, app);
  const recipe = pool.files[poolRecipePath(app)] !== undefined;
  const left = recipe || pool.sets?.includes(app) === true;
  const token = pool.tokens?.includes(app) === true;
  if (!program && !left && !token && pool.timers[app] !== true) return undefined;
  const drop = poolDropInPath(app);
  const elsewhere = Object.keys(pool.files).some(
    (path) => path !== drop && path.endsWith(".service.d/recipe.conf"),
  );
  const names = pool.recipes?.[app]?.slots ?? [];
  const listed = program ? serversNotAskedFor(facts, app) : [];
  const earlier = options.earlierServers === true ? listed : [];
  const texts = listed.map(listedServerText).join(", ");
  const others = listed.length > earlier.length;
  return {
    id: "pool",
    title: others
      ? `Remove the program that makes ${app}'s servers on demand`
      : program
        ? `Delete ${app}'s servers on demand and remove the program that makes them`
        : left
          ? `Remove what is left on app of ${app}'s servers on demand`
          : `Delete the credential of ${app}'s on-demand pool from app`,
    scope: "app",
    state: "change",
    reason: others
      ? `Removes the program, its timer and the pool's credential. No server was ever made from here. The provider has ${texts} with the names of this app and its environment, which another project of yours may have made, so that is left as it is.`
      : program
        ? `${earlier.length === 0 ? "" : `From before app was made anew the provider still has ${texts}. `}Stops the copies on the servers made on demand${names.length === 0 ? "" : ` (at most ${names.join(", ")})`}, has the program delete every server, address and disk of the pool at the provider, and waits until the provider's list is empty. Only then it removes the program, its timer and the pool's credential. If anything is left, they stay and the program goes on trying.`
        : left
          ? "The program that made them isn't there any more. OpsCrew removes what is left there: its recipe, its credential, and the settings that the copies ran with. Nothing uses them. If the program's last list says that a server may still exist, nothing is removed."
          : "An earlier version of OpsCrew put it there. No server was made with it, and nothing uses it.",
    params: {
      remove: true,
      app,
      shared: (program || recipe) && !elsewhere,
      ...(options.wholeApp === true ? { wholeApp: true } : {}),
      ...(earlier.length === 0 ? {} : { earlier: listedServersParam(earlier) }),
      ...(others ? { leaves: true } : {}),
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
  /** What the provider lists already is this app's ({@link poolRemovalStep}). */
  earlierServers?: boolean | undefined;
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

/** Whether a rotation has begun and isn't done, so that it or its undo still needs the copies' settings. */
const ROTATION_BEGAN_FN = `rotation_began() {
  [ "$WHOLE_APP" = no ] && [ -f "$APP_HOLD" ] && [ "$(sed -n '1s/ .*//p' "$APP_HOLD" 2>/dev/null)" = rotation ]
}
`;

/**
 * Takes the created copies out of the traffic, before they stop. All of them go, also while a restore or
 * a promotion holds the app, which brings no copy of a pool that is taken away.
 */
const LEAVE_TRAFFIC_FN = `in_pool() { printf '%s\\n' "$POOL_NAMES" | grep -qxF "$1"; }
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
  if [ "$_dr_wait" -gt ${DRAIN_SEC} ]; then _dr_wait=${DRAIN_SEC}; fi
  sleep "$_dr_wait"
}
`;

/** The scripts of the `pool` step that removes it. */
export function poolRemovalStepScripts(step: HostStep): StepScripts {
  const parsed = PoolRemovalParamsSchema.safeParse(step.params);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", 'The "pool" removal step is invalid.');
  }
  const { app, shared, wholeApp, earlier, leaves } = parsed.data;
  const sharedParams = { SHARED: shared ? "yes" : "no", SHARED_FILES: SHARED_FILES.join(" ") };
  if (app === undefined) return sharedFilesScripts(sharedParams);
  const ctrl = controllersDir(app);
  const params = {
    ...sharedParams,
    ...poolEmptyParams(app),
    APPS_DIR,
    EARLIER: earlier ?? "",
    LEAVES: leaves === true ? "yes" : "no",
    WHOLE_APP: wholeApp === true ? "yes" : "no",
    APP_HOLD: `${APPS_DIR}/${app}/${HOLD_FILE}`,
    SET_DIR: `${ctrl}/created`,
    TOKEN_DIR: poolSecretsDir(app),
    POOL_RECIPE: poolRecipePath(app),
    TIMER_NAME: poolTimer(app),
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
      `${FAIL_FN}${RESTORE_SCALED_FN}${APP_LOCK_FNS}${ROTATION_BEGAN_FN}${EMPTY_POOL_FN}${NOT_ASKED_FN}${STOP_CREATED_FN}${LEAVE_TRAFFIC_FN}use_recipe "$APP"
[ ! -L "$ctrl" ] || fail "$ctrl must not be a symlink."
[ ! -L "$APP_LOCK" ] || fail "$APP_LOCK must not be a symlink."
if { [ -e "$DROPIN_FILE" ] || [ -e "$SET_DIR" ]; } && rotation_began; then
  fail "A ${POOL_ROTATION_TEXT} of $APP is unfinished, and it still needs the settings that go with the servers on demand. Nothing was changed. Finish the rotation or undo it, then run this again"
fi
${SCALING_WAITS_FN}before="Nothing was removed:"
if [ ! -e "$DROPIN_FILE" ]; then
  # Without its program nothing here can look at the provider or delete anything.
  if [ -e "$SLOTS_FILE" ] && ! never_asked && ! pool_free "$SLOTS_FILE"; then
    fail "The program for servers on demand isn't on app any more, but .controllers/${POOL_SLOTS_FILE} says that servers may exist. Nothing was removed. Put the pool back in the plan and run provision, then remove it again"
  fi
else
  stop_scaling
  others=""
  if never_asked; then
    if ! run_pool; then
      scale_again
      what_is_left
      fail "app couldn't ask your provider what the pool has, so nothing was removed\${WHY:+. $WHY}"
    fi
    if ! pool_free "$SLOTS_FILE" "$BOOT"; then others=$(not_approved); fi
    if [ -n "$others" ] && [ -n "$EARLIER" ]; then
      scale_again
      fail "Your provider has $others with the names of this app, which you didn't approve, so nothing was deleted. Run this again: it shows what is there now"
    fi
  elif [ "$LEAVES" = yes ]; then
    scale_again
    fail "Another run asked for a server on demand after this plan was made, so nothing was removed. Run this again: it shows what is there now"
  fi
  if [ -n "$others" ] || [ "$LEAVES" = yes ]; then
    [ -z "$others" ] || note "Your provider has $others with the names of this app and its environment. No server was ever made from here, so OpsCrew left that as it is: another project of yours may have made it. If nothing needs it, delete it there: it costs money."
    before="The program for servers on demand is off, but"
  else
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
    write_wanted "remove 1 $BOOT"
    # An install that still tries a server sees it, and leaves the rest to this.
    rm -f "$ctrl/${POOL_REHEARSAL_FILE}"
    leave_lock
    if empty_pool; then
      # Whatever goes on, no request goes to a server that is gone.
      leave_traffic || true
      before="${POOL_EMPTIED_TEXT}, but"
    else
      scale_again
      what_is_left
      # The provider's reason comes last: a long message is cut at its end.
      fail "The servers on demand aren't all gone\${LEFT:+: $LEFT}. Their program and credential stay on app, and it goes on deleting them every minute\${WHY:+. $WHY}"
    fi
  fi
  # A computer that didn't see this reads it here, once the program and the token are gone.
  tmp=$(mktemp "$ctrl/.gone.XXXXXX")
  echo gone > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$ctrl/${POOL_GONE_FILE}"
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
    timeoutMs:
      (LOCK_WAITS * LOCK_WITHIN_SEC + DRAIN_SEC + STOP_CREATED_SEC + EMPTY_POOL_SEC) * 1000,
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
