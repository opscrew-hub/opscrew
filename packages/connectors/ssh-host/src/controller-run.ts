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
  /** The app is stopped on purpose (feature 079). */
  "stopped",
  /** A restore, a rotation, a move or a promotion holds the app. */
  "held",
  /** The app's encrypted data is locked (feature 081). */
  "locked",
  /** A canary release runs (feature 057). */
  "canary",
  /** Deploys are paused. */
  "paused",
  /** It refused to act; `actions.log` says why, when it starts and then once an hour. */
  "refused",
  /** It ended with an error. */
  "failed",
] as const;

/** A refusal that lasts is logged again after this many seconds. */
export const REFUSAL_REPEAT_SEC = 3600;

/** The controller's mark, in the app's `.controllers` folder. */
export function controllerRunFile(controller: "crash-loop" | "autoscale"): string {
  return `${controller}.run`;
}

/**
 * Shell functions of a controller's script. It needs `CTRL_DIR`, `APP_DIR` and `APP`, sets `RUN` to a
 * word of {@link CONTROLLER_RUN_RESULTS}, and calls `mark_run $?` when it ends. `see_waits` needs
 * `APP_WAITS_FNS`; paused deploys come last, as each controller treats them its own way.
 */
export function controllerRunFns(controller: "crash-loop" | "autoscale"): string {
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
# see_waits: true, with why in RUN, while nothing may touch the app's containers.
see_waits() {
  if app_stopped "$APP_DIR"; then RUN=stopped
  elif app_held "$APP_DIR"; then RUN=held
  elif data_locked "$APP_DIR" "$APP"; then RUN=locked
  elif canary_runs "$APP"; then RUN=canary
  else return 1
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
