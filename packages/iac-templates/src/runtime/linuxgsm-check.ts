/**
 * The health check of `app.healthCheck.kind: linuxgsm` (#650): what LinuxGSM's game does inside its
 * container, in one word. The image's own check (`monitor`) also passes while the game installs or
 * updates, and starts a game that is down, so this one takes its place. It changes nothing.
 */
import { GAME_APP_TMUX_ROOT } from "@opscrew/plan-schema";

/** Where LinuxGSM's image keeps the game script's lock files; new with each container. */
export const LINUXGSM_LOCK_FOLDER = "/app/lgsm/lock";

/**
 * LinuxGSM's commands, long and short, that install or update the game. The check looks for their
 * processes, never for LinuxGSM's `-starting.lock` or `updating.lock`: a hung start or a killed
 * container leaves those behind, and a process id in one may be another's by then.
 */
const UPDATE_COMMANDS =
  "auto-install|ai|install|i|update|u|update-lgsm|ul|force-update|fu|update-restart|ur|workshop-update|wu|validate|v";

/**
 * How long a `start` or `restart` without a session counts as work: LinuxGSM's own monitor takes one
 * for stale after 5 minutes. Before the session a start only looks at the installation, with network
 * calls that give up after seconds; the game's own loading comes after it.
 */
export const LINUXGSM_START_SECONDS = 300;

/** What does no work before the image's `entrypoint-user.sh` runs: shells, waits, and this check. */
const IDLE_PROGRAMS =
  "sh|bash|dash|busybox|sleep|cron|crond|tail|cat|tmux|tini|docker-init|gosu|ps|pgrep|grep";

/**
 * The check (POSIX sh, as root). It prints `running` and passes while the game's tmux session exists.
 * Otherwise it fails and prints `working` (the image prepares its folders, or LinuxGSM installs,
 * updates or starts the game), `stopped` (LinuxGSM's `stop`, which removes the lock its `start` left)
 * or `down`.
 *
 * It asks tmux only as the game's user, whose server could have a client that is root write files or
 * run programs as root; without `gosu` or that user there is no answer, so the game counts as down.
 * A server that doesn't answer has 5 seconds, since Docker ends only the check's shell at its limit
 * and would leave the client there.
 *
 * And it asks only once `entrypoint-user.sh` runs, before which there is no session. In a new
 * container the image's entrypoint first moves that user's home to `/data` with `usermod`, which
 * refuses, unseen, while it sees a process of the user: the game would then save in a home that goes
 * with the container. `usermod` sees one only with `CAP_SYS_PTRACE`, which OpsCrew gives no app; the
 * check doesn't rely on that.
 */
export const LINUXGSM_CHECK = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable.
  "g=${GAMESERVER:?}",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable.
  'u="$(id -u "${USER:?}" 2> /dev/null)"',
  "working() { echo working; exit 1; }",
  "if pgrep -f '^([^ ]*/)?bash ([^ ]*/)?entrypoint-user[.]sh( |$)' > /dev/null; then",
  `  if [ "\${u:-0}" != 0 ]; then for s in ${GAME_APP_TMUX_ROOT}/tmux-"$u"/"$g"-*; do`,
  '    if TERM=screen gosu "$USER" timeout 5 tmux -S "$s" has-session -t "=$g" > /dev/null 2>&1; then echo running; exit 0; fi',
  "  done; fi",
  // The image's own steps before LinuxGSM, such as `chown -R /data`, and a script that comes first.
  "else",
  `  if ps -eo stat=,args= | grep -Eqv '^Z|^[^ ]+ +([^ ]*/)?(${IDLE_PROGRAMS})( |$)'; then working; fi`,
  "fi",
  'c="^([^ ]*/)?bash ([^ ]*/)?$g"',
  `if pgrep -u "$u" -f "$c (${UPDATE_COMMANDS})( |\\$)|^npm install( |\\$)" > /dev/null; then working; fi`,
  `l=${LINUXGSM_LOCK_FOLDER}`,
  'written() { stat -c %Y "$l/$1" 2> /dev/null || echo 0; }',
  'for p in $(pgrep -u "$u" -f "$c (start|st|restart|r)( |\\$)"); do',
  '  e="$(ps -o etimes= -p "$p")"; now="$(date +%s)"; from=$((now - ${e:-0}))',
  // With `updateonstart`, a start first runs an update, which holds this lock and removes it.
  '  if [ "$(written update.lock)" -ge "$from" ]; then working; fi',
  '  for f in last-updated.lock "$g-starting.lock"; do',
  '    w="$(written "$f")"; if [ "$w" -gt "$from" ]; then from="$w"; fi',
  "  done",
  `  if [ "$((now - from))" -lt ${LINUXGSM_START_SECONDS} ]; then working; fi`,
  "done",
  'if [ -e "$l/$g-last-started.lock" ] && [ ! -e "$l/$g-monitoring.lock" ]; then echo stopped; else echo down; fi',
  "exit 1",
].join("\n");

/** The check as Compose's `test`, before Compose's own `$$`: Docker runs it as root. */
export const LINUXGSM_CHECK_COMMAND = ["sh", "-c", LINUXGSM_CHECK] as const;
