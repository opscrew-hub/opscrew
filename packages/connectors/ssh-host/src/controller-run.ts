// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell, not JavaScript templates.
/**
 * The mark every controller's run leaves on `app`, so one that doesn't run, or only waits, is seen
 * (ADR 0042, "one hold", point 3). `.controllers/<controller>.run` holds one line:
 * `<when it ended> <result> <since when it gives that result>`, both times in Unix seconds.
 * `opscrew status` and the scheduled check read it.
 */

/** What a run says of itself. All but `ok` and `new` are why it did nothing. */
export const CONTROLLER_RUN_RESULTS = [
  /** It ran to its end, with or without something to do. */
  "ok",
  /** Written by the install: it hasn't run yet. */
  "new",
  /** A deploy, a snapshot or another command has the app's lock (or a copy's own server is at work). */
  "busy",
  /** The app is stopped on purpose (feature 079), or closed for maintenance (feature 107). */
  "stopped",
  /** A restore, a rotation, a move or a promotion holds the app. */
  "held",
  /** The app's encrypted data is locked (feature 081). */
  "locked",
  /** A canary release runs (feature 057). */
  "canary",
  /** Deploys are paused. */
  "paused",
  /**
   * The program that makes the servers on demand hasn't had the provider's list since it was installed
   * or the server started (feature 100).
   */
  "unlisted",
  /** It refused to act; `actions.log` says why, when it starts and then once an hour. */
  "refused",
  /** It ended with an error. */
  "failed",
] as const;

/**
 * Sets `BOOT` to what names the server's present start, or `-` where nothing does. `pool.wanted` and
 * `pool.slots` have it, so what came back with an image of `app` isn't taken for this start's.
 */
export const BOOT_ID_SH = `BOOT=$(head -n 1 "\${OPSCREW_BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id}" 2>/dev/null) || BOOT=""
case "$BOOT" in ''|*[!0-9a-f-]*) BOOT=- ;; esac`;

/** A refusal that lasts is logged again after this many seconds. */
export const REFUSAL_REPEAT_SEC = 3600;

/** The programs on `app` that leave one: `pool` makes and deletes the servers on demand (T10019). */
export type ControllerName = "crash-loop" | "autoscale" | "pool";

/** The controller's mark, in the app's `.controllers` folder. */
export function controllerRunFile(controller: ControllerName): string {
  return `${controller}.run`;
}

/**
 * Shell function of a controller's script. It needs `CTRL_DIR`, sets `RUN` to a word of
 * {@link CONTROLLER_RUN_RESULTS}, and calls `mark_run $?` when it ends.
 */
export function controllerRunFns(controller: ControllerName): string {
  return `# Every run leaves a mark, "<time> <result> <since>": the scheduled check and \`opscrew status\` read it.
RUN=ok
RUN_FILE="$CTRL_DIR/${controllerRunFile(controller)}"
mark_run() {
  if [ "$1" -ne 0 ] && [ "$RUN" = ok ]; then RUN=failed; fi
  [ -d "$CTRL_DIR" ] && [ ! -L "$CTRL_DIR" ] || return 0
  _mr_now=$(date -u '+%Y-%m-%dT%H:%M:%SZ %s') || return 0
  _mr_now=\${_mr_now#* }
  _mr_since=$(awk -v now="$_mr_now" -v run="$RUN" 'NR == 1 && NF == 3 && $2 == run && $3 ~ /^[0-9]+$/ && $3 + 0 <= now + 0 { print $3 }' "$RUN_FILE" 2>/dev/null) || _mr_since=''
  _mr_tmp=$(mktemp "$CTRL_DIR/.run.XXXXXX") || return 0
  printf '%s %s %s\\n' "$_mr_now" "$RUN" "\${_mr_since:-$_mr_now}" > "$_mr_tmp" && chmod 0640 "$_mr_tmp" && mv -f "$_mr_tmp" "$RUN_FILE" || rm -f "$_mr_tmp"
}
`;
}

/**
 * Shell function of a controller that touches the app's containers. It needs `APP_WAITS_FNS`,
 * `APP_DIR` and `APP`; paused deploys come last, as each controller treats them its own way.
 */
export const SEE_WAITS_FN = `# see_waits: true, with why in RUN, while nothing may touch the app's containers. The hold comes
# first: a promotion marks the app as stopped too, while it runs.
see_waits() {
  if app_held "$APP_DIR"; then RUN=held
  elif app_stopped "$APP_DIR"; then RUN=stopped
  elif data_locked "$APP_DIR" "$APP"; then RUN=locked
  elif canary_runs "$APP"; then RUN=canary
  else return 1
  fi
}
`;

/**
 * Shell functions that say a refusal when it starts and then once an hour while it lasts. They need
 * `CTRL_DIR`, `ACTIONS_LOG`, `ALERTED_FILE`, `NOW_SEC` and `RUN`.
 */
export function refusalFns(controller: "autoscale" | "pool"): string {
  return `# ALERTED_FILE holds a line "<when it was logged> <run> <refusal>" for each refusal that lasts.
RUN_ID="$NOW_SEC.$$"
# This controller's newest line in actions.log says whether an alert is open (ADR 0042 D9).
newest_action() { tail -n 200 "$ACTIONS_LOG" 2>/dev/null | grep '"controller":"${controller}"' | tail -n 1 || true; }
newest_alerts() { case "$(newest_action)" in *'"alertOwner":true'*) return 0 ;; *) return 1 ;; esac; }
said_lately() { # refusal, alertOwner; false when it is to be logged now
  if [ ! -d "$CTRL_DIR" ] || [ -L "$CTRL_DIR" ] || [ -L "$ALERTED_FILE" ]; then return 1; fi
  _sl_closed=no
  # An alert that lasts stays open, so it is said again after another line.
  if [ "$2" = true ] && ! newest_alerts; then _sl_closed=yes; fi
  if [ -f "$ALERTED_FILE" ]; then _sl_from=$ALERTED_FILE; else _sl_from=/dev/null; fi
  _sl_tmp=$(mktemp "$CTRL_DIR/.alerted.XXXXXX") || return 1
  _sl_said=0
  # Names in quotes, such as a lease's holder, differ from run to run.
  KEY=$(printf '%s' "$1" | tr '\\r\\n' '  ' | sed 's/"[^"]*"/""/g') awk -v now="$NOW_SEC" -v run="$RUN_ID" -v closed="$_sl_closed" '
    { key = $0; sub(/^[^ ]* [^ ]* /, "", key) }
    key != ENVIRON["KEY"] { print; next }
    closed == "no" && $1 ~ /^[0-9]+$/ && $1 + 0 <= now + 0 && now - $1 < ${REFUSAL_REPEAT_SEC} { at = $1 }
    END { print (at == "" ? now : at) " " run " " ENVIRON["KEY"]; exit (at == "") }
  ' "$_sl_from" > "$_sl_tmp" || _sl_said=1
  chmod 0640 "$_sl_tmp" 2>/dev/null || true
  mv -f "$_sl_tmp" "$ALERTED_FILE"
  return "$_sl_said"
}
forget_refusals() { # exit code; a refusal this run didn't meet has ended, but a run that waited or failed can't tell
  if [ -s "$ALERTED_FILE" ] && [ ! -L "$ALERTED_FILE" ]; then
    case "$RUN:$1" in
      ok:0 | refused:*)
        _fr_tmp=$(mktemp "$CTRL_DIR/.alerted.XXXXXX")
        awk -v run="$RUN_ID" '$2 == run' "$ALERTED_FILE" > "$_fr_tmp"
        chmod 0640 "$_fr_tmp"
        mv -f "$_fr_tmp" "$ALERTED_FILE"
        ;;
    esac
  fi
}
`;
}

/** Root shell of the install step: `$RUN_FILE` of a controller that hasn't run yet, for its user. */
export function newRunMark(user: string): string {
  return `run_now=$(date -u +%s)
run_tmp=$(mktemp "$CTRL_DIR/.run.XXXXXX")
printf '%s new %s\\n' "$run_now" "$run_now" > "$run_tmp"
chown ${user}:${user} "$run_tmp"
chmod 0640 "$run_tmp"
mv -f "$run_tmp" "$RUN_FILE"`;
}
