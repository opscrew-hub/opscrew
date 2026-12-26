/**
 * The health check of `app.healthCheck.kind: linuxgsm` (#650): what LinuxGSM's game does inside its
 * container, in one word. The image's own check (`monitor`) also passes while the game installs or
 * updates, and starts a game that is down, so this one takes its place. It changes nothing.
 */
import { GAME_APP_TMUX_ROOT } from "@opscrew/plan-schema";

/** Where LinuxGSM's image keeps the game script's lock files; new with each container. */
export const LINUXGSM_LOCK_FOLDER = "/app/lgsm/lock";

/**
 * LinuxGSM's commands, long and short, that end with the game running or a changed installation. The
 * check looks for their processes, never for LinuxGSM's `-starting.lock` or `updating.lock`: a hung
 * start or a killed container leaves those behind, and a process id in one may be another's by then.
 */
const WORKING_COMMANDS =
  "auto-install|ai|install|i|update|u|update-lgsm|ul|force-update|fu|update-restart|ur|workshop-update|wu|validate|v|start|st|restart|r";

/**
 * The check (POSIX sh, as the game's user). It prints `running` and passes while the game's tmux
 * session exists. Otherwise it fails and prints `working` (LinuxGSM installs, updates or starts the
 * game), `stopped` (LinuxGSM's `stop`, which removes the lock its `start` left) or `down`.
 */
export const LINUXGSM_CHECK = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable.
  "g=${GAMESERVER:?}",
  `for s in ${GAME_APP_TMUX_ROOT}/tmux-$(id -u)/"$g"-*; do`,
  '  if TERM=screen tmux -S "$s" has-session -t "=$g" 2> /dev/null; then echo running; exit 0; fi',
  "done",
  `if pgrep -u "$(id -u)" -f "^([^ ]*/)?bash ([^ ]*/)?$g (${WORKING_COMMANDS})( |\\$)" > /dev/null; then echo working; exit 1; fi`,
  `l=${LINUXGSM_LOCK_FOLDER}/$g`,
  'if [ -e "$l-last-started.lock" ] && [ ! -e "$l-monitoring.lock" ]; then echo stopped; else echo down; fi',
  "exit 1",
].join("\n");

/** The check as Compose's `test`, before Compose's own `$$`: Docker runs it as root. */
export const LINUXGSM_CHECK_COMMAND = [
  "sh",
  "-c",
  'exec gosu "$USER" sh -c "$0"',
  LINUXGSM_CHECK,
] as const;
