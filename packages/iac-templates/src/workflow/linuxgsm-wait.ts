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
 * after `_failed` failed starts, two or more: no slow install, whatever LinuxGSM does right now; a
 * start failed when the game was down as its container ended, or is down at the end) or
 * `restart` (the container restarted just after the game came up). `_restarts` counts its restarts
 * meanwhile; they end no wait sooner, since a slow install may need one.
 */
const WAIT = [
  "linuxgsm_wait() {",
  '  _id="$1"; _limit="$2"; _idle_limit="$3"; _begun="$(date +%s)"; _at="$_begun"; _said="$_begun"',
  '  _idle=0; _up=""; _exits=0; _failed=0; _last=""; _restarts=0; _count=""; _since=""; _why=""',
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
  '      case "$_last" in down | stopped) _failed=$((_failed + 1)) ;; esac',
  '      _last=""',
  '      if [ -n "$_up" ]; then _why=restart; return 1; fi',
  '      echo "The app container ended before the game ran, and Docker started it again (restarts so far: $_restarts)."',
  "    fi",
  '    _word=""',
  '    if [ "$_status" = running ]; then',
  "      _line=\"$(printf '%s\\n' \"$_read\" | grep -E '^[0-9]{14} ' | tail -n 1 || true)\"",
  // An entry from before this start is the earlier program's.
  '      if [ -n "$_line" ] && [ "${_line%% *}" -gt "${_start:-0}" ]; then _word="${_line#* }"; fi',
  "    fi",
  '    _last="${_word:-$_last}"',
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
  '      if [ "$((_now - _begun))" -ge "$_limit" ]; then',
  '        if [ "$_word" = working ]; then _why=working; else _why=late; fi',
  '      elif [ "$_idle" -ge "$_idle_limit" ]; then _why=down; fi',
  '      if [ -n "$_why" ]; then',
  '        case "$_word" in down | stopped) _failed=$((_failed + 1)) ;; esac',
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

/** Docker's health of a container, then what each check it remembers printed; nothing without a check. */
const HEALTH_FORMAT =
  "{{if .State.Health}}{{.State.Health.Status}}{{println}}{{range .State.Health.Log}}{{.Output}}{{println}}{{end}}{{end}}";

/**
 * Before a deploy's `up`: `$_recreate`, which makes Compose replace a container it would keep, with
 * the same image and values, although the game in it is down: nothing in it would start the game
 * again. Empty while the container is healthy or LinuxGSM works on the game, before the first check,
 * and in a rollback or a rotation.
 */
export function linuxgsmRecreate(): string[] {
  return [
    '_recreate=""',
    'if [ "${MODE:-rollback}" != rollback ]; then',
    '  id="$(docker compose ps -aq app | head -n 1)"',
    `  _read="$(docker inspect --format ${shellQuote(HEALTH_FORMAT)} "$id" 2> /dev/null | grep . || true)"`,
    '  case "$(printf \'%s\\n\' "$_read" | head -n 1)" in',
    '    "" | healthy) ;;',
    "    *)",
    // Only the check's own words: under an install's load, Docker may write that it timed out.
    '      case "$(printf \'%s\\n\' "$_read" | grep -xE "running|working|stopped|down" | tail -n 1)" in',
    "        down | stopped) _recreate=--force-recreate ;;",
    "      esac ;;",
    "  esac",
    "fi",
  ];
}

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
  const failed = "The deploy failed, and OpsCrew puts the previous version back, if there is one.";
  const read = `Read LinuxGSM's last lines with \`${logs}\`, fix the cause and`;
  const install = `the longest OpsCrew waits (app.healthCheck.installSeconds in ${file})`;
  const back = `the longest OpsCrew waits for a version that was installed before (300 seconds more than deploy.healthTimeoutSeconds in ${file}, 120 when it has none)`;
  const say = (text: string, value = "") => `echo ${shellQuote(`::error::${text}`)}${value}`;
  /** `text` with `<n>` as a shell value, then the restarts and `rest`, by default what to do next. */
  const line = (text: string, n: string, rest?: string) => {
    const [before = "", after = ""] = text.split("<n>");
    const end = rest === undefined ? '" $_next"' : shellQuote(` ${rest}`);
    return say(before, `"${n}"${shellQuote(after)}"$_again"${end}`);
  };
  /** In a deploy `first`, in a rollback or a rotation, which keep the container, `second`. */
  const byMode = (first: string, second: string) =>
    `if [ "\${MODE:-rollback}" != rollback ]; then ${first}; else ${second}; fi`;
  const minutes = "$((_limit / 60))";
  const works = "LinuxGSM was still installing or updating the game after <n> minutes,";
  return [
    '_again=""',
    'if [ "$_restarts" -gt 0 ]; then _again=" Restarts of the container while OpsCrew waited: $_restarts."; fi',
    byMode(
      `_next=${shellQuote(`${failed} ${read} push again.`)}`,
      `_next=${shellQuote(`The rollback failed, and OpsCrew puts the version that ran before it back, if it can. ${read} try again.`)}`,
    ),
    'case "$_why" in',
    `  working) ${byMode(
      line(
        `${works} ${install}.`,
        minutes,
        `${failed} On a first deploy the container goes on installing: push again once the game runs. If installs take this long, raise installSeconds.`,
      ),
      line(`${works} ${back}.`, minutes),
    )} ;;`,
    "  again)",
    '    _then=""; _for=" LinuxGSM was at work on it again after $((_limit / 60)) minutes,"',
    `    if [ "$_word" = working ]; then ${byMode(
      `_then="$_for"${shellQuote(` ${install}: raise it if the game needs longer to install.`)}`,
      `_then="$_for"${shellQuote(` ${back}.`)}`,
    )}; fi`,
    `    ${say("The game failed to start ", `"$_failed"${shellQuote(" times, so OpsCrew stopped waiting.")}"$_then$_again $_next"`)} ;;`,
    `  late) ${line("The game did not start within <n> minutes.", minutes)} ;;`,
    `  restart) ${line("The game started, but its container did not keep running for <n> seconds after that.", String(STABLE_SECONDS))} ;;`,
    `  *) ${line(
      `The game did not start: for up to <n> seconds in all it did not run, and LinuxGSM installed or updated nothing (deploy.healthTimeoutSeconds in ${file}, 120 when it has none).`,
      "$_idle_limit",
    )} ;;`,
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
