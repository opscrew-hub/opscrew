/**
 * Who holds an app on the user's own Docker Swarm while a snapshot or a restore changes it, and
 * whether that run still goes on (`.snapshots/.held`, `.swarm.lock`):
 * - **By hand** (`opscrew snapshot`, `opscrew restore`): each run has an id of its own in
 *   `.snapshots/.held` and touches `.snapshots/.held-alive` with each of its commands, and every
 *   {@link BEAT_SECONDS} while one runs. A run not heard of for {@link SWARM_HOLD_STALE_SECONDS} was
 *   cut off (a lost connection, a restarted server), and the next one takes its hold over.
 * - **The scheduled snapshot** keeps `.swarm.lock` for as long as it runs, so its hold with that lock
 *   free is one left by a run that was cut off.
 * - A credential rotation's hold is never taken over.
 * - A hold whose run was cut off before it stopped anything (no `.swarm-scale`) stops no deploy and no
 *   autoscaler either ({@link DEAD_HOLD}).
 *
 * A run whose hold was taken over meanwhile (this computer slept, say) changes nothing any more: each
 * of its commands first checks, under the lock, that the hold is still its own.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, SWARM_HOLD_STALE_SECONDS } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";

/** How often a run shows that it goes on while one of its commands runs. */
const BEAT_SECONDS = 20;
/** Exit status of a command whose run no longer holds the app. */
const HOLD_LOST = 97;
const HOLD_LOST_MARK = "__OPSCREW_HOLD_LOST__";

/** The run's hold was taken over by another one, so it changed nothing more. */
export class SwarmHoldLostError extends OpsCrewError {
  constructor(app: string) {
    super(
      "PHASE_PRECONDITION",
      `Another snapshot or restore of "${app}" took over on your Docker Swarm, because this one had not been heard of for ${SWARM_HOLD_STALE_SECONDS / 60} minutes. OpsCrew stopped this one there.`,
      { hint: "Wait for the other one to finish, then look at the app and run this one again." },
    );
    this.name = "SwarmHoldLostError";
  }
}

/**
 * Shell lines, under the lock, that go on only when nobody else holds the app: nobody at all, `holder`
 * itself, or a snapshot or restore that was cut off. Exit 7 otherwise.
 */
export function holdFreeLines(app: string, holder: string): string[] {
  return [
    `_hold_dir=${shellQuote(`${APPS_DIR}/${app}/.snapshots`)}`,
    'if [ -e "$_hold_dir/.held" ]; then',
    '  _held_by="$(cat "$_hold_dir/.held")"',
    '  case "$_held_by" in',
    `    ${shellQuote(holder)}) ;;`,
    // It keeps the lock while it runs, and the lock is ours now.
    "    scheduled-snapshot*) ;;",
    "    opscrew-swarm-scale-*)",
    '      _seen="$(stat -c %Y "$_hold_dir/.held-alive" 2>/dev/null || echo 0)"',
    `      if [ "$(($(date +%s) - _seen))" -lt ${SWARM_HOLD_STALE_SECONDS} ]; then`,
    '        echo "Another snapshot or restore of the app is running." >&2',
    "        exit 7",
    "      fi ;;",
    '    *) echo "Another operation already holds the app." >&2; exit 7 ;;',
    "  esac",
    "fi",
  ];
}

/**
 * The shell function `_dead_hold <.held>`: true for the hold of a snapshot or a restore that was cut off
 * and left nothing stopped. The caller has the app's lock and says so with `_locked=1`; without it, a
 * scheduled snapshot counts as cut off only when that lock is free.
 */
export const DEAD_HOLD = `
_dead_hold() {
  [ -e "$1" ] && [ ! -e "$(dirname "$1")/.swarm-scale" ] || return 1
  case "$(cat "$1" 2>/dev/null)" in
    scheduled-snapshot*)
      [ "\${_locked:-}" = 1 ] || ( flock -n 8 ) 8< "$(dirname "$1")/../.swarm.lock" ;;
    opscrew-swarm-scale-*)
      _seen="$(stat -c %Y "$1-alive" 2>/dev/null || echo 0)"
      [ "$(($(date +%s) - _seen))" -ge ${SWARM_HOLD_STALE_SECONDS} ] ;;
    *) return 1 ;;
  esac
}
`;

/** Shell lines that go on only while no release command of the stack `opscrew-<app>` runs (exit 5). */
export function releaseOverLines(app: string): string[] {
  const service = `opscrew-${app}_release`;
  return [
    `_release="$(docker service ls --format '{{.Name}}' --filter ${shellQuote(`name=${service}`)})"`,
    `if printf '%s\\n' "$_release" | grep -Fxq ${shellQuote(service)}; then`,
    `  _tasks="$(docker service ps --format '{{.DesiredState}} {{.CurrentState}}' ${shellQuote(service)})"`,
    "  if printf '%s\\n' \"$_tasks\" | grep -Eq '^(Running|Ready|Accepted) (New|Pending|Assigned|Accepted|Ready|Preparing|Starting|Running)( |$)'; then",
    '    echo "A release command of the app is running." >&2',
    "    exit 5",
    "  fi",
    "fi",
  ];
}

/** `command` run only while `holder` holds the app, showing meanwhile that the run goes on. */
function heldCommand(app: string, holder: string, command: string): string {
  return [
    `_hold_dir=${shellQuote(`${APPS_DIR}/${app}/.snapshots`)}`,
    `_holds() { [ "$(cat "$_hold_dir/.held" 2>/dev/null)" = ${shellQuote(holder)} ]; }`,
    `( flock -w 60 9 && _holds && touch "$_hold_dir/.held-alive" ) 9>"$_hold_dir/../.swarm.lock" || { echo ${HOLD_LOST_MARK} >&2; exit ${HOLD_LOST}; }`,
    // It ends with the command's shell, also when that is killed.
    `( while sleep ${BEAT_SECONDS} && kill -0 "$$" 2>/dev/null && _holds; do touch "$_hold_dir/.held-alive"; done ) </dev/null >/dev/null 2>&1 &`,
    "_beat=$!",
    "(",
    command,
    ")",
    "_status=$?",
    'kill "$_beat" 2>/dev/null',
    'exit "$_status"',
  ].join("\n");
}

/**
 * `remote` for the run `holder`, which holds the app: each command first checks that it still does.
 * @throws SwarmHoldLostError from a command once another run took the hold over.
 */
export function heldSwarmRemote(
  remote: RemoteExec,
  input: { app: string; holder: string },
): RemoteExec {
  return {
    host: remote.host,
    run: async (command, options) => {
      const result = await remote.run(heldCommand(input.app, input.holder, command), options);
      if (result.exitCode === HOLD_LOST && result.stderr.includes(HOLD_LOST_MARK)) {
        throw new SwarmHoldLostError(input.app);
      }
      return result;
    },
  };
}
