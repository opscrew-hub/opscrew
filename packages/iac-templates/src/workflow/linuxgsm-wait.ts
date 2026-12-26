/**
 * The deploy's wait for a game in LinuxGSM's image (`app.healthCheck.kind: linuxgsm`, #650): from the
 * words its health check prints ({@link LINUXGSM_CHECK}), whether the game runs, LinuxGSM installs or
 * updates it, or nothing happens. A game that fails to start may work after the container's next
 * start, so a restart alone fails nothing; both limits count on across restarts.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import {
  linuxgsmIdleSeconds,
  linuxgsmInstallSeconds,
  linuxgsmRollbackSeconds,
} from "../runtime/healthcheck";
import { shellQuote } from "../runtime/services";
import { planFilePath } from "./shared";

/** How long the game must run without a break before the deploy takes it as started. */
const STABLE_SECONDS = 30;

/**
 * What the wait reads: the container's state, restarts, start and start error on the first line, then
 * each health check's time (UTC, digits only) and output. Docker keeps these across a restart.
 */
const STATE_FORMAT = [
  "{{.State.Status}} {{.RestartCount}} {{.State.StartedAt}}{{if .State.Error}} error{{end}}{{println}}",
  '{{if .State.Health}}{{range .State.Health.Log}}{{.Start.UTC.Format "20060102150405"}} {{.Output}}{{println}}{{end}}{{end}}',
].join("");

/**
 * `linuxgsm_wait <container> <limit> <idle limit>`, both in seconds: 0 once the game ran for
 * {@link STABLE_SECONDS}, or, with a warning, when someone stopped the container; else 1 with `_why`:
 * `working` (still installing at the limit), `late` (another reason at the limit), `down` (the seconds
 * in which the game didn't run and LinuxGSM did nothing reached the idle limit), `again` (either limit,
 * after `_failed` failed starts, two or more: no slow install, whatever LinuxGSM does right now) or
 * `restart` (the container restarted just after the game came up). `_restarts` counts its restarts
 * meanwhile; they end no wait sooner, since a slow install may need one.
 */
const WAIT = [
  "linuxgsm_wait() {",
  '  _id="$1"; _limit="$2"; _idle_limit="$3"; _begun="$(date +%s)"; _at="$_begun"; _said="$_begun"',
  '  _idle=0; _up=""; _exits=0; _failed=0; _restarts=0; _count=""; _since=""; _why=""',
  "  while :; do",
  `    _read="$(docker inspect --format ${shellQuote(STATE_FORMAT)} "$_id" 2> /dev/null || true)"`,
  '    _now="$(date +%s)"',
  "    set -- $(printf '%s\\n' \"$_read\" | head -n 1)",
  '    _status="${1:-}"',
  '    _start="$(printf %s "${3:-}" | tr -cd 0-9 | cut -c1-14)"',
  "    _more=0",
  // Docker counts its own restarts; one by hand sets the count back to 0.
  '    if [ -n "$_count" ] && [ -n "${2:-}" ]; then',
  '      if [ "$2" -gt "$_count" ]; then _more=$(($2 - _count))',
  '      elif [ "$2" -lt "$_count" ]; then _more=$(($2 + 1))',
  '      elif [ "$2" -eq 0 ] && [ "$_start" != "$_since" ]; then _more=1; fi',
  "    fi",
  '    _count="${2:-$_count}"; _since="${_start:-$_since}"',
  '    if [ "$_more" -gt 0 ]; then',
  "      _restarts=$((_restarts + _more))",
  '      if [ -n "$_up" ]; then _why=restart; return 1; fi',
  '      echo "The app container ended before the game ran, and Docker started it again (restarts so far: $_restarts)."',
  "    fi",
  '    _word=""',
  '    if [ "$_status" = running ]; then',
  "      _line=\"$(printf '%s\\n' \"$_read\" | grep -E '^[0-9]{14} ' | tail -n 1 || true)\"",
  // An entry from before this start is the earlier program's.
  '      if [ -n "$_line" ] && [ "${_line%% *}" -gt "${_start:-0}" ]; then _word="${_line#* }"; fi',
  "    fi",
  '    if [ "$_status" = exited ]; then',
  '      if [ "${4:-}" = error ]; then _why=down; return 1; fi',
  "      _exits=$((_exits + 1))",
  '      if [ "$_exits" -ge 2 ]; then',
  `        echo ${shellQuote("::warning::The app container was stopped while OpsCrew waited for the game, so this version was not checked. Start it with `opscrew start`, then run `opscrew verify`.")}`,
  "        return 0",
  "      fi",
  "    else",
  "      _exits=0",
  "    fi",
  '    if [ "$_word" = running ]; then',
  '      _up="${_up:-$_now}"',
  `      if [ "$((_now - _up))" -ge ${STABLE_SECONDS} ]; then return 0; fi`,
  "    else",
  '      _up=""',
  '      if [ "$_word" != working ]; then _idle=$((_idle + _now - _at)); fi',
  '      _failed="$_restarts"',
  '      case "$_word" in down | stopped) _failed=$((_failed + 1)) ;; esac',
  '      if [ "$((_now - _begun))" -ge "$_limit" ]; then',
  '        if [ "$_word" = working ]; then _why=working; else _why=late; fi',
  '      elif [ "$_idle" -ge "$_idle_limit" ]; then _why=down; fi',
  '      if [ -n "$_why" ]; then',
  '        if [ "$_failed" -ge 2 ]; then _why=again; fi',
  "        return 1",
  "      fi",
  '      if [ "$_word" = working ] && [ "$((_now - _said))" -ge 60 ]; then',
  '        _said="$_now"',
  '        _doing="is still installing or updating the game"',
  '        if [ "$_failed" -ge 2 ]; then _doing="works on the game again after $_failed failed starts"; fi',
  '        echo "LinuxGSM $_doing ($(((_now - _begun) / 60)) of at most $((_limit / 60)) minutes)."',
  "      fi",
  "    fi",
  '    _at="$_now"',
  "    sleep 5",
  "  done",
  "}",
];

/**
 * The wait for the app container just started, or `failed`'s lines and exit 1. The start script's
 * `MODE` gives a deploy the plan's `installSeconds`; a rollback or a rotation, whose game is
 * installed, waits {@link linuxgsmRollbackSeconds} and never removes the container. A deploy removes
 * a failed one, which the next deploy of the same image would else not start again, but leaves one
 * that still installs.
 */
export function linuxgsmWait(plan: DeployPlan, failed: readonly string[]): string[] {
  return [
    ...WAIT,
    'id="$(docker compose ps -aq app | head -n 1)"',
    `_longest=${linuxgsmInstallSeconds(plan)}`,
    `if [ "\${MODE:-rollback}" = rollback ]; then _longest=${linuxgsmRollbackSeconds(plan)}; fi`,
    `if ! linuxgsm_wait "$id" "$_longest" ${linuxgsmIdleSeconds(plan)}; then`,
    ...failed.map((line) => `  ${line}`),
    '  if [ "${MODE:-rollback}" != rollback ] && [ "$_why" != working ]; then',
    '    docker rm -f "$id" > /dev/null 2>&1 || true',
    "  fi",
    "  exit 1",
    "fi",
  ];
}

/** Why the start script's wait failed ({@link linuxgsmWait}); `logs` is the command that shows the kept lines. */
export function linuxgsmFailed(plan: DeployPlan, logs: string): string[] {
  const file = planFilePath(plan);
  const read = `The deploy failed, and OpsCrew puts the previous version back, if there is one. Read LinuxGSM's last lines with \`${logs}\`, fix the cause and push again.`;
  const say = (text: string, value = "") => `echo ${shellQuote(`::error::${text}`)}${value}`;
  /** `text` with `<n>` as a shell value, then the restarts and `rest`. */
  const line = (text: string, n: string, rest: string) => {
    const [before = "", after = ""] = text.split("<n>");
    return `${say(before, `"${n}"${shellQuote(after)}"$_again"${shellQuote(` ${rest}`)}`)} ;;`;
  };
  return [
    '_again=""',
    'if [ "$_restarts" -gt 0 ]; then _again=" Restarts of the container while OpsCrew waited: $_restarts."; fi',
    'case "$_why" in',
    `  working) ${line(
      `LinuxGSM was still installing or updating the game after <n> minutes, the longest OpsCrew waits (app.healthCheck.installSeconds in ${file}).`,
      "$((_limit / 60))",
      "The deploy failed, and OpsCrew puts the previous version back, if there is one. On a first deploy the container goes on installing: push again once the game runs. If installs take this long, raise installSeconds.",
    )}`,
    `  late) ${line("The game did not start within <n> minutes.", "$((_limit / 60))", read)}`,
    `  again) ${line("The game failed to start <n> times, so OpsCrew stopped waiting.", "$_failed", read)}`,
    `  restart) ${line(`The game started, but its container did not keep running for <n> seconds after that.`, String(STABLE_SECONDS), read)}`,
    `  *) ${line(
      `The game did not start: for up to <n> seconds in all it did not run, and LinuxGSM installed or updated nothing (deploy.healthTimeoutSeconds in ${file}, 120 when it has none).`,
      "$_idle_limit",
      read,
    )}`,
    "esac",
  ];
}

/** Refuses, before the switch, an image whose check can't work: LinuxGSM's sets `GAMESERVER`. */
export function linuxgsmImageCheck(plan: DeployPlan): string[] {
  if (plan.app.healthCheck?.kind !== "linuxgsm") return [];
  return [
    `if [ "$MODE" != rollback ] && ! docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$APP_IMAGE" | grep -q '^GAMESERVER=.'; then`,
    `  echo ${shellQuote(`::error::The app's image is not based on LinuxGSM's: it has no GAMESERVER, so app.healthCheck.kind: linuxgsm in ${planFilePath(plan)} can't check the game. Nothing changed on the server. Base your Dockerfile on gameservermanagers/gameserver:<game>, or use kind: process or command, and push again.`)}`,
    "  exit 1",
    "fi",
  ];
}
