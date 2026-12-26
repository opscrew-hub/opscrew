// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax, not JavaScript templates.
/**
 * How the deploy workflow learns how far a staged deploy to a Swarm in Portainer is (#619): GitHub
 * reaches only the site, so the stack's `stamp` reads the services of the stage from Docker through
 * `swarm-status` and writes one line, the second of the file Caddy serves at
 * `/.well-known/opscrew-version`:
 * - `<run> waiting`, and then the service it waits for: the data services, their one-time setups or
 *   the companions the release command needs aren't done;
 * - `<run> ready`: they are, so the release command, or the new version, may start;
 * - `<run> running`, then `<run> released`: the release command;
 * - `<run> failed <service> <exit code or update state>`: what stopped the deploy.
 *
 * Docker's answers hold the services' variables, passwords included. They stay in the shell's
 * memory: only what matches the patterns below (a run, a state, an exit code, an image) is taken out
 * of them, and nothing else is ever printed or written.
 */
import { SWARM_RELEASE_SERVICE, SWARM_RUN_VARIABLE } from "./one-shot";

/** The services one stage of the stack is about, by their names in the stack file. */
export interface StageServices {
  /**
   * The services that keep running: databases, caches, queues, and the companions the release
   * command needs (`app.dependsOn`).
   */
  data: readonly string[];
  /** The one-time setups (`<service>-init`). */
  setups: readonly string[];
  /** Whether the plan has a release command. */
  release: boolean;
}

/** Every service of `stage`, whose state `stamp` reads. */
export function stageServiceNames({ data, setups, release }: StageServices): string[] {
  return [...data, ...setups, ...(release ? [SWARM_RELEASE_SERVICE] : [])];
}

/** The query string that lists the tasks of the service `name`, ended ones too. */
export function stageTasksQuery(name: string): string {
  return `filters=${encodeURIComponent(JSON.stringify({ service: { [name]: true } }))}`;
}

/**
 * How many looks in a row must find every service as the look before did: `docker stack deploy`
 * updates one service after the other, in no fixed order, so a database that still looks well may
 * only not have had its turn.
 */
export const STAGE_QUIET_LOOKS = 6;

/**
 * The shell function `stage` for the stamp's loop (sh, after Compose turned `$$` into `$`), which
 * leaves the state above in `line`. `api` is `swarm-status`'s address, `stack` the stack's name. A
 * read that fails counts as "not there yet".
 */
export function stageFunctions(stack: string, services: StageServices): string[] {
  const marker = services.release ? SWARM_RELEASE_SERVICE : (services.setups[0] ?? "");
  const query = stageTasksQuery(`${stack}_NAME`).replace("NAME", "$1");
  return [
    "line=",
    "before=",
    "quiet=0",
    `ask() { curl -fsS --max-time 10 "$api/services/${stack}_$1" | sed 's/"PreviousSpec":.*"UpdateStatus":/"UpdateStatus":/; s/"PreviousSpec":.*//'; }`,
    // One line for each task; what follows a task's networks is none of its own settings or state.
    `tasks() { curl -fsS --max-time 10 "$api/tasks?${query}" | sed 's/{"ID":"[a-z0-9]*","Version":{"Index"/\\n&/g'; }`,
    `run_of() { printf '%s' "$1" | grep -o '"${SWARM_RUN_VARIABLE}=[0-9a-f-]*"' | head -n 1 | cut -d '"' -f 2 | cut -d = -f 2; }`,
    'updated() { printf \'%s\' "$1" | grep -o \'"UpdatedAt":"[^"]*"\' | head -n 1; }',
    'states() { grep -o \'"Status":{"Timestamp":"[^"]*","State":"[a-z]*"\' | cut -d \'"\' -f 10; }',
    // How the task of this run whose settings have `$2` ended: ok, or its exit code; empty before.
    "ended() {",
    `  mine="$(tasks "$1" | grep -F "\\"${SWARM_RUN_VARIABLE}=$run\\"" | grep -F "$2")"`,
    "  result=",
    "  case \" $(printf '%s\\n' \"$mine\" | states | tr '\\n' ' ')\" in",
    '    *" complete "*) result=ok ;;',
    '    *" failed "* | *" rejected "* | *" orphaned "* | *" shutdown "* | *" remove "*)',
    `      result="$(printf '%s\\n' "$mine" | grep -o '"ExitCode":[0-9]*' | cut -d : -f 2 | grep -v '^0$' | head -n 1)"`,
    '      result="${result:--}" ;;',
    "  esac",
    "}",
    "stage() {",
    `  marker="$(ask ${marker})"`,
    '  run="$(run_of "$marker")"',
    '  [ -n "$run" ] || return 0',
    ...(services.release
      ? [
          '  case "$marker" in *\'"OPSCREW_RELEASE=run"\'*)',
          "    quiet=0",
          `    ended ${SWARM_RELEASE_SERVICE} '"OPSCREW_RELEASE=run"'`,
          '    case "$result" in',
          '      ok) line="$run released" ;;',
          '      "") line="$run running" ;;',
          `      *) line="$run failed ${SWARM_RELEASE_SERVICE} $result" ;;`,
          "    esac",
          "    return 0 ;;",
          "  esac",
        ]
      : []),
    '  [ "$line" = "$run ready" ] || line="$run waiting"',
    "  one=",
    "  if ! stage_looks; then",
    "    quiet=0",
    '    [ "$line" = "$run ready" ] || line="$run waiting${one:+ $one}"',
    "  fi",
    "}",
    // Fails while something isn't done, so that the count of quiet looks starts again.
    "stage_looks() {",
    '  now=""',
    "  found=ready",
    ...(services.setups.length === 0
      ? []
      : [
          `  for one in ${services.setups.join(" ")}; do`,
          '    service="$(ask "$one")"',
          '    [ "$(run_of "$service")" = "$run" ] || return 1',
          '    now="$now $(updated "$service")"',
          '    ended "$one" ""',
          '    case "$result" in',
          "      ok) ;;",
          '      "") return 1 ;;',
          '      *) line="$run failed $one $result"; return 0 ;;',
          "    esac",
          "  done",
        ]),
    ...(services.data.length === 0
      ? []
      : [
          `  for one in ${services.data.join(" ")}; do`,
          '    service="$(ask "$one")"',
          '    [ -n "$service" ] || return 1',
          '    now="$now $(updated "$service")"',
          '    state="$(printf \'%s\' "$service" | grep -o \'"UpdateStatus":{"State":"[a-z_]*"\' | cut -d \'"\' -f 6)"',
          '    case "$state" in',
          '      "" | completed) ;;',
          '      paused | rollback_*) found="failed $one $state"; continue ;;',
          "      *) return 1 ;;",
          "    esac",
          '    image="$(printf \'%s\' "$service" | images | head -n 1)"',
          '    live="$(tasks "$one" | grep -F \'"DesiredState":"running"\')"',
          // Each task that should run does, healthy, with the service's own image; none is no task.
          '    [ -n "$live" ] || return 1',
          "    ! printf '%s\\n' \"$live\" | states | grep -qvx running || return 1",
          '    ! printf \'%s\\n\' "$live" | images | grep -qvxF "$image" || return 1',
          "  done",
        ]),
    '  if [ "$now" = "$before" ]; then quiet=$((quiet + 1)); else quiet=1; before="$now"; fi',
    `  [ "$quiet" -lt ${STAGE_QUIET_LOOKS} ] || line="$run $found"`,
    "}",
  ];
}
