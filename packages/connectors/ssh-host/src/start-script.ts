// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixed remote shell snippets
/**
 * The start script of a bare-metal LinuxGSM game (issue #609, ADR 0043's amendment of
 * 2026-12-25): one script of the app's repository, such as one that installs its mods, that the
 * server runs before each start of the game.
 *
 * - The deploy puts the script and the files it reads on the server as one archive,
 *   `/srv/apps/<app>/game-release.tar`, which the deploy user owns.
 * - The approved host plan holds the script's SHA-256. The `linuxgsm` step writes it into a
 *   root-owned helper, which the game's unit runs first (`ExecStartPre`), so every start goes
 *   through it: the agent's, one after an update, `systemctl`'s and the one at boot.
 * - The helper unpacks the archive as the game's user into a scratch file, copies that into a folder
 *   of root's, compares the copied script's SHA-256 with the approved one, and runs that copy as the
 *   game's user, inside the unit's sandbox. No process of that user ever holds the copy open for
 *   writing: one could be made to hand its descriptor over.
 * - A deploy whose script isn't the approved one leaves the last approved script and its files in
 *   place, all of them, and only notes that a release waits ({@link GAME_RELEASE_WAITING_FILE}).
 * - Whatever goes wrong, the game doesn't start, and `last-start` says why.
 */
import { sha256Hex } from "@opscrew/core";
import { z } from "zod";
import { APPS_DIR } from "./constants";
import { AppNameSchema, Sha256Schema } from "./types";

/** Root's folder with each game's last start and, while its script runs, the checked copies. */
export const START_SCRIPT_STATE_DIR = "/var/lib/opscrew-gamesrv";

/** The archive the deploy uploads into the app's folder. */
export const GAME_RELEASE_FILE = "game-release.tar";

/**
 * The deploy's note beside it while a release whose script isn't the approved one waits: its
 * script's SHA-256 with the paths, a digest of all its files, and the time. The last approved
 * release stays in use meanwhile.
 */
export const GAME_RELEASE_WAITING_FILE = "game-release.waiting";

/** How long the start script may run. */
export const START_SCRIPT_MINUTES = 30;

/** The largest archive: 16 files of 512 KiB together, with tar's headers and padding. */
const MAX_ARCHIVE_BYTES = 640 * 1024;

const HEADER = "# Managed by OpsCrew (issue #609, ADR 0043). Do not edit by hand.";

/** A path the plan's schema accepted, checked again: it goes into a root-owned script. */
const PATH_RE = /^(?!(?:.*\/)?(?:-|\.{1,2}(?:\/|$)))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const PathSchema = z.string().max(100).regex(PATH_RE);

/** The start script a host plan installs. */
export interface DesiredStartScript {
  /** The script's path in the repository. */
  path: string;
  /** The files it reads, by their paths in the repository. */
  files: readonly string[];
  /** The approved script's SHA-256. */
  sha256: string;
  /**
   * The archive of the script and its files as the checkout has them. The plan holds it only when
   * the server has no release with this script and these files, so that a first start needs no
   * deploy; the next deploy replaces it.
   */
  release: Buffer;
}

/** The root-owned helper the game's unit runs before each start. */
export function startScriptHelperPath(app: string): string {
  return `/usr/local/libexec/opscrew-linuxgsm-start-${AppNameSchema.parse(app)}`;
}

/** Root's folder of the app's game: `last-start` and, while the script runs, `run`. */
export function startScriptStateDir(app: string): string {
  return `${START_SCRIPT_STATE_DIR}/${AppNameSchema.parse(app)}`;
}

/** The game's unit (`linuxGsmUnitName`, which this module can't import: `linuxgsm.ts` uses it). */
function linuxGsmUnit(app: string): string {
  return `opscrew-gamesrv-${AppNameSchema.parse(app)}.service`;
}

/** The unit's lines for a game with a start script. `!` keeps its sandbox and drops only `User=`. */
export function startScriptUnitLines(app: string): { before: string[]; writable: string[] } {
  return {
    before: [`ExecStartPre=!${startScriptHelperPath(app)}`],
    writable: [`ReadWritePaths=${startScriptStateDir(app)}`],
  };
}

/** The `linuxgsm` step's parameters for a start script, all part of the host plan's hash. */
export const START_SCRIPT_PARAMS = {
  startScript: PathSchema.optional(),
  startScriptSha256: Sha256Schema.optional(),
  /** The files it reads, with spaces between them. */
  startScriptFiles: z
    .string()
    .refine((text) => text === "" || text.split(" ").every((p) => PathSchema.safeParse(p).success))
    .optional(),
  startScriptHelperSha256: Sha256Schema.optional(),
  /** The release's archive in base64, when the server needs one ({@link DesiredStartScript}). */
  startScriptRelease: z
    .string()
    .max(Math.ceil(MAX_ARCHIVE_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .optional(),
  /** An earlier plan's start script is on the server, and this plan has none. */
  removeStartScript: z.literal(true).optional(),
};
export interface StartScriptParams {
  startScript?: string | undefined;
  startScriptSha256?: string | undefined;
  startScriptFiles?: string | undefined;
  startScriptHelperSha256?: string | undefined;
  startScriptRelease?: string | undefined;
  removeStartScript?: true | undefined;
}

/** What the inspection reads of a start script. */
export const START_SCRIPT_FACTS = {
  startScriptHelperSha256: Sha256Schema.optional(),
  startScriptHelperStat: z.string().optional(),
  startScriptStateStat: z.string().optional(),
  /** The deployed release's script and files, as the helper reads them: `<sha256> <path>…`. */
  startScriptDeployed: z.string().optional(),
  /** The release that waits for an approval: `<sha256> <path>… <digest of all its files>`. */
  startScriptWaiting: z.string().optional(),
};
export interface StartScriptFacts {
  startScriptHelperSha256?: string | undefined;
  startScriptHelperStat?: string | undefined;
  startScriptStateStat?: string | undefined;
  startScriptDeployed?: string | undefined;
  startScriptWaiting?: string | undefined;
}

interface HelperInput {
  app: string;
  user: string;
  home: string;
  serverScript: string;
  path: string;
  files: readonly string[];
  sha256: string;
}

/**
 * The root-owned helper (`0755`, `root:root`). Without an argument it runs as `ExecStartPre` of the
 * game's unit; `deployed` prints what the deployed release holds and `approved` what it must hold,
 * and neither changes anything. The deploy asks for `approved` as the deploy user.
 */
export function renderStartScriptHelper(input: HelperInput): string {
  const app = AppNameSchema.parse(input.app);
  const paths = [input.path, ...input.files].map((path) => PathSchema.parse(path));
  const { user, home, serverScript } = input;
  return `#!/bin/sh
${HEADER}
# systemd runs this before each start of the game, as root in the unit's sandbox.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
cd /
script='${paths[0]}'
paths='${paths.join(" ")}'
sha256=${Sha256Schema.parse(input.sha256)}
user='${user}'
home='${home}'
release='${APPS_DIR}/${app}/${GAME_RELEASE_FILE}'
state='${startScriptStateDir(app)}'
run="$state/run"
limit=${START_SCRIPT_MINUTES * 60}

if [ "\${1:-}" = approved ]; then
  echo "$sha256 $paths"
  exit 0
fi

# as USER COMMAND...: with that user's groups alone, no capability, and no way to get one.
as() {
  as_user=$1
  shift
  setpriv --reuid "$as_user" --regid "$as_user" --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- "$@"
}
# The release, as the deploy user who owns it: a link there reaches nothing that user can't read.
read_release() {
  as deploy timeout 60 sh -c '[ -f "$1" ] && [ ! -L "$1" ] && exec head -c ${MAX_ARCHIVE_BYTES + 1} "$1"' sh "$release" 2>/dev/null
}

if [ "\${1:-}" = deployed ]; then
  list=$(read_release | as "$user" tar -tf - 2>/dev/null) || exit 0
  for path in $paths; do
    printf '%s\\n' "$list" | grep -qxF -- "$path" || exit 0
  done
  sum=$(read_release | as "$user" tar -xOf - "$script" 2>/dev/null | sha256sum | cut -d ' ' -f 1)
  echo "$sum $paths"
  exit 0
fi
[ "$#" -eq 0 ] && [ "$(id -u)" = 0 ] || exit 1

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# record OUTCOME [EXIT] [REASON]: the last start, for the deploy user who runs status and the agent.
# The script's last lines follow when it failed.
record() {
  {
    printf 'outcome=%s\\nscript=%s\\nstarted=%s\\n' "$1" "$script" "$started"
    [ "$1" = running ] || printf 'ended=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    [ -z "\${2:-}" ] || printf 'exit=%s\\n' "$2"
    [ -z "\${3:-}" ] || printf 'reason=%s\\n' "$3"
    [ -z "\${memory_mb:-}" ] || printf 'memory_mb=%s\\n' "$memory_mb"
    case "$1" in
      failed | timeout)
        echo
        journalctl --sync >/dev/null 2>&1
        journalctl -q --no-pager -o cat -n 20 _SYSTEMD_INVOCATION_ID="\${INVOCATION_ID:-none}" \\
          SYSLOG_IDENTIFIER=opscrew-start-script 2>/dev/null |
          tr -d '\\000-\\010\\013-\\037\\177' |
          # The readers mask secrets, so no word may arrive as a part of itself.
          awk 'length($0) > 2000 { $0 = substr($0, 1, 2000); sub(/[^ \\t]*$/, "[cut]") } { print }' ;;
    esac
  } > "$state/last-start.new" &&
    chgrp deploy "$state/last-start.new" && chmod 0640 "$state/last-start.new" &&
    mv -fT "$state/last-start.new" "$state/last-start"
}
# refuse REASON MESSAGE: the script doesn't run, so the game doesn't start.
refuse() {
  rm -rf -- "$run"
  record refused '' "$1"
  echo "opscrew: The game was not started: $2" >&2
  exit 1
}

# The kernel's count of NAME (oom, oom_kill) in this unit's cgroup, which the unit's limit applies to.
cgroup() {
  sed -n 's/^0:://p; s/^[0-9]*:name=systemd://p' /proc/self/cgroup | head -n 1
}
memory_events() {
  group=$(cgroup)
  for events in "/sys/fs/cgroup$group/memory.events" "/sys/fs/cgroup/memory$group/memory.oom_control"; do
    [ ! -r "$events" ] || { sed -n "s/^$1 //p" "$events"; return; }
  done
}
# Since this start, has the kernel ended something here because memory ran out? memory_mb is then the
# game's limit when that is what ran out. What the script itself then says means nothing: one that
# goes on after the kernel ended a child of it still counts as failed. With cgroup v2 systemd stops
# the whole unit then; with v1 it doesn't, and the answer is the same.
out_of_memory() {
  kills_now=$(memory_events oom_kill)
  [ "\${kills_now:-0}" -gt "\${kills:-0}" ] || return 1
  memory_mb=
  ooms_now=$(memory_events oom)
  if [ "\${ooms_now:-0}" -gt "\${ooms:-0}" ]; then
    limit_bytes=$(cat "/sys/fs/cgroup$(cgroup)/memory.max" 2>/dev/null)
    case "$limit_bytes" in '' | *[!0-9]*) ;; *) memory_mb=$((limit_bytes / 1048576)) ;; esac
  fi
}
no_memory() {
  record failed '' memory
  echo "opscrew: The game was not started: its start script $script used up the memory\${memory_mb:+ limit of $memory_mb MB}. Let it use less, or give the game more memory, then start it again." >&2
  exit 1
}

# Ends what the script left running, in whatever session: all else in the unit's cgroup. The game
# isn't there yet.
end_leftovers() {
  group=$(cgroup)
  [ "\${group##*/}" = '${linuxGsmUnit(app)}' ] || return 0
  for base in /sys/fs/cgroup /sys/fs/cgroup/systemd; do
    [ -r "$base$group/cgroup.procs" ] || continue
    tries=0
    while [ "$tries" -lt 50 ]; do
      left=0
      while read -r pid; do
        [ "$pid" = "$$" ] || { left=1; kill -KILL "$pid" 2>/dev/null || :; }
      done < "$base$group/cgroup.procs"
      [ "$left" = 1 ] || return 0
      tries=$((tries + 1))
      sleep 0.1
    done
    return 0
  done
}

# Never beside a running game: one started by hand runs outside this unit.
for socket in "$home/.tmux/tmux-$(id -u "$user")/${serverScript}"-*; do
  [ -S "$socket" ] || continue
  if as "$user" timeout 10 tmux -S "$socket" has-session -t '=${serverScript}' 2>/dev/null; then
    refuse game-running "it already runs outside its service, so its start script $script did not run. Stop that game, then start it again."
  fi
done
# A stop of the unit is no failure of it: systemd then starts nothing after this. Any other signal is.
stopped() {
  trap '' HUP INT TERM
  # systemd also stops the unit when the kernel ended something in it.
  if out_of_memory; then
    end_leftovers
    rm -rf -- "$run"
    no_memory
  fi
  end_leftovers
  rm -rf -- "$run"
  record stopped
  [ "$(timeout 5 systemctl is-active '${linuxGsmUnit(app)}' 2>/dev/null)" != deactivating ] || exit 0
  exit 143
}
kills=$(memory_events oom_kill)
ooms=$(memory_events oom)
trap stopped HUP INT TERM
record running || refuse server "OpsCrew's helper could not write in $state. Check the server's free disk space, then start it again."

# From here on only root's copies count. A process of the deploy user or of the game's never gets one
# open for writing: another process of that user could take the descriptor from it where the kernel
# lets a user trace its own processes, and write after the check. So they write a pipe or the scratch
# file, and root the copies.
rm -rf -- "$run" && mkdir -m 0700 -- "$run" "$run/files" &&
  read_release | head -c ${MAX_ARCHIVE_BYTES + 1} > "$run/release.tar"
size=$(stat -c %s "$run/release.tar" 2>/dev/null || echo 0)
[ "$size" -gt 0 ] ||
  refuse no-release "no deployed release has its start script $script. Run the deploy workflow, then start it again."
[ "$size" -le ${MAX_ARCHIVE_BYTES} ] ||
  refuse release "the deployed release of its start script $script is too large. Run the deploy workflow again, then start it again."
for path in $paths; do
  copy="$run/files/$path"
  rm -f -- "$run/scratch"
  as "$user" tar -tf - < "$run/release.tar" 2>/dev/null | grep -qxF -- "$path" &&
    mkdir -p -- "$(dirname "$copy")" &&
    (ulimit -f ${MAX_ARCHIVE_BYTES / 512}; as "$user" tar -xOf - "$path" < "$run/release.tar" > "$run/scratch" 2>/dev/null) &&
    head -c ${MAX_ARCHIVE_BYTES + 1} < "$run/scratch" > "$copy" &&
    [ "$(stat -c %s "$copy")" -le ${MAX_ARCHIVE_BYTES} ] ||
    refuse missing-file "the deployed release lacks $path, which the server's approved plan names. Run opscrew provision if the plan changed, else the deploy workflow, then start it again."
done
[ "$(sha256sum < "$run/files/$script" | cut -d ' ' -f 1)" = "$sha256" ] ||
  refuse changed "its start script $script differs from the one approved for this server. If that change is yours, run opscrew provision and approve it, then start it again."
{ rm -f "$run/release.tar" "$run/scratch" &&
  chown -R "root:$user" "$run" &&
  find "$run" -type d -exec chmod 0750 {} + &&
  find "$run/files" -type f -exec chmod 0640 {} + &&
  chmod 0750 "$run/files/$script"; } ||
  refuse server "OpsCrew's helper could not prepare its start script $script. Check the server's free disk space, then start it again."

echo "opscrew: Running the start script $script before the game starts."
rc=0
began=$(date +%s)
(umask 022
exec systemd-cat -t opscrew-start-script timeout -k 15 "$limit" setpriv --reuid "$user" --regid "$user" \\
  --init-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- \\
  /usr/bin/env -i -C "$home" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 SHELL=/bin/bash \\
  HOME="$home" USER="$user" OPSCREW_GAME_HOME="$home" OPSCREW_GAME_FILES="$home/serverfiles" \\
  OPSCREW_GAME_SCRIPT='${serverScript}' OPSCREW_RELEASE_FILES="$run/files" \\
  "$run/files/$script" </dev/null) || rc=$?
end_leftovers
rm -rf -- "$run"
if out_of_memory; then no_memory; fi
if [ "$rc" = 0 ]; then
  record ok 0
  exit 0
fi
case "$rc" in
  124 | 137)
    if [ "$(($(date +%s) - began))" -ge "$limit" ]; then
      record timeout "$rc"
      echo "opscrew: The game was not started: its start script $script ran longer than ${START_SCRIPT_MINUTES} minutes and was stopped. Fix what holds it up, then start it again." >&2
      exit 1
    fi ;;
esac
record failed "$rc"
echo "opscrew: The game was not started: its start script $script failed with exit code $rc. Its last lines are above. Fix what they name, then start it again." >&2
exit 1
`;
}

/** What the helper's `deployed` answers for a release with this script and these files. */
function deployedLine(params: StartScriptParams): string {
  return [params.startScriptSha256, params.startScript, params.startScriptFiles]
    .filter(Boolean)
    .join(" ");
}

/** The parts of the game's `linuxgsm` step the helper is rendered from. */
export interface StartScriptGame {
  app: string;
  user: string;
  home: string;
  serverScript: string;
}

/** The helper of a step's parameters; `undefined` without a start script. */
export function startScriptHelperOf(
  game: StartScriptGame,
  params: StartScriptParams,
): string | undefined {
  const { startScript, startScriptSha256 } = params;
  if (startScript === undefined || startScriptSha256 === undefined) return undefined;
  return renderStartScriptHelper({
    ...game,
    path: startScript,
    files: (params.startScriptFiles ?? "").split(" ").filter(Boolean),
    sha256: startScriptSha256,
  });
}

/** Whether the server has a start script's helper or folder. */
function installed(facts: StartScriptFacts | undefined): boolean {
  return facts?.startScriptHelperSha256 !== undefined || facts?.startScriptStateStat !== undefined;
}

/** The step's parameters: none without a start script in the plan or on the server. */
export function startScriptParams(
  game: StartScriptGame,
  desired: DesiredStartScript | undefined,
  current: StartScriptFacts | undefined,
): StartScriptParams {
  if (desired === undefined) return installed(current) ? { removeStartScript: true } : {};
  const params: StartScriptParams = {
    startScript: desired.path,
    startScriptSha256: desired.sha256,
    startScriptFiles: desired.files.join(" "),
  };
  const helper = startScriptHelperOf(game, params) as string;
  return {
    ...params,
    startScriptHelperSha256: sha256Hex(helper),
    ...(current?.startScriptDeployed === deployedLine(params)
      ? {}
      : { startScriptRelease: desired.release.toString("base64") }),
  };
}

/** Why the parameters don't belong together, or `undefined`. */
export function startScriptParamsIssue(
  game: StartScriptGame,
  params: StartScriptParams,
): string | undefined {
  const { startScript, removeStartScript } = params;
  if (startScript === undefined) {
    const { startScriptSha256, startScriptFiles, startScriptHelperSha256, startScriptRelease } =
      params;
    return [startScriptSha256, startScriptFiles, startScriptHelperSha256, startScriptRelease].some(
      (value) => value !== undefined,
    )
      ? "startScript is missing"
      : undefined;
  }
  if (removeStartScript !== undefined) return "startScript can't be installed and removed at once";
  const helper = startScriptHelperOf(game, params);
  if (helper === undefined || params.startScriptFiles === undefined) {
    return "startScriptSha256 or startScriptFiles is missing";
  }
  return params.startScriptHelperSha256 === sha256Hex(helper)
    ? undefined
    : "startScriptHelperSha256 does not match the rendered helper";
}

const HELPER_STAT = "0:0:755";

/** Whether the server has what the parameters install, as the step's check script finds. */
export function startScriptInPlace(
  params: StartScriptParams,
  current: StartScriptFacts | undefined,
): boolean {
  if (params.removeStartScript === true) return false;
  if (params.startScript === undefined) return true;
  return (
    params.startScriptRelease === undefined &&
    current?.startScriptHelperSha256 === params.startScriptHelperSha256 &&
    current?.startScriptHelperStat === HELPER_STAT &&
    current?.startScriptStateStat === HELPER_STAT
  );
}

/** What the step's title says of the start script; empty without one. */
export function startScriptTitle(params: StartScriptParams, user: string): string {
  if (params.removeStartScript === true)
    return ", remove the start script an earlier plan approved";
  if (params.startScript === undefined) return "";
  const files = (params.startScriptFiles ?? "").split(" ").filter(Boolean);
  const reads = files.length === 0 ? "" : `, which reads ${files.join(", ")}`;
  const release =
    params.startScriptRelease === undefined
      ? ""
      : " (this plan also puts the script and those files on the server; each deploy replaces them)";
  return `, run the repository's script ${params.startScript} (SHA-256 ${params.startScriptSha256}) as ${user} before each start of the game${reads}${release}`;
}

/** Shell variables every start-script part of the step's scripts reads. */
export function startScriptPaths(app: string): Record<string, string> {
  return {
    START_HELPER: startScriptHelperPath(app),
    START_STATE: startScriptStateDir(app),
    START_RELEASE_DIR: `${APPS_DIR}/${app}`,
    START_RELEASE_FILE: GAME_RELEASE_FILE,
    START_WAITING_FILE: GAME_RELEASE_WAITING_FILE,
  };
}

/** The step's variables: none for a plan without a start script and without one to remove. */
export function startScriptVariables(
  app: string,
  params: StartScriptParams,
): Record<string, string> {
  if (params.removeStartScript === true) return startScriptPaths(app);
  if (params.startScript === undefined) return {};
  return {
    ...startScriptPaths(app),
    START_HELPER_SHA: params.startScriptHelperSha256 ?? "",
    START_DEPLOYED: deployedLine(params),
    START_RELEASE_SHA:
      params.startScriptRelease === undefined
        ? ""
        : sha256Hex(Buffer.from(params.startScriptRelease, "base64")),
  };
}

/** The `linuxgsm` install step's lines for a start script; every part is empty without one. */
export interface StartScriptLines {
  check: string;
  /** Reads the standard input, before anything else can. */
  read: string;
  /** Installs before the unit is written, or removes once systemd has read the unit without it. */
  apply: string;
  verify: string;
  /** Prints why the game's service did not start; the usual text without a start script. */
  startFailure: string;
  /** What the step reads on its standard input. */
  payload: string;
}

const START_FAILURE = "Could not start $UNIT_NAME. Check its journal and retry.";

/** Removes the helper, root's folder and the release; also part of the game's removal. */
export const REMOVE_START_SCRIPT = `rm -f -- "$START_HELPER"
if [ -d "$START_RELEASE_DIR" ] && id -u deploy >/dev/null 2>&1; then
  runuser -u deploy -- rm -f -- "$START_RELEASE_DIR/$START_RELEASE_FILE" "$START_RELEASE_DIR/$START_WAITING_FILE" </dev/null || true
fi
rm -rf -- "$START_STATE"
rmdir -- "$(dirname "$START_STATE")" 2>/dev/null || true
`;

export function startScriptLines(
  game: StartScriptGame,
  params: StartScriptParams,
): StartScriptLines {
  if (params.removeStartScript === true) {
    return {
      check: `[ ! -e "$START_HELPER" ] && [ ! -e "$START_STATE" ] || ok=0\n`,
      read: "",
      apply: REMOVE_START_SCRIPT,
      verify: `\n[ ! -e "$START_HELPER" ] && [ ! -e "$START_STATE" ] || fail "The start script of an earlier plan is still on the server." 5`,
      startFailure: START_FAILURE,
      payload: "",
    };
  }
  const helper = startScriptHelperOf(game, params);
  if (helper === undefined) {
    return {
      check: "",
      read: "",
      apply: "",
      verify: "",
      startFailure: START_FAILURE,
      payload: "",
    };
  }
  const inPlace = `start_script_ok() {
  [ -f "$START_HELPER" ] && [ ! -L "$START_HELPER" ] &&
    [ "$(stat -c '%u:%g:%a' "$START_HELPER")" = ${HELPER_STAT} ] &&
    [ "$(sha256sum "$START_HELPER" | awk '{print $1}')" = "$START_HELPER_SHA" ] &&
    [ ! -L "$START_STATE" ] && [ "$(stat -c '%u:%g:%a' "$START_STATE" 2>/dev/null)" = ${HELPER_STAT} ]
}
`;
  const release = params.startScriptRelease;
  return {
    check: `${inPlace}start_script_ok && [ "$("$START_HELPER" deployed)" = "$START_DEPLOYED" ] || ok=0
`,
    read: `start_helper_b64=''
start_release_b64=''
IFS= read -r start_helper_b64 && IFS= read -r start_release_b64 ||
  fail "The start script did not reach the server. Run the command again."
`,
    apply: `start_failure() {
  last() { sed -n "s/^$1=//p" "$START_STATE/last-start" 2>/dev/null | head -n 1; }
  case "$(last outcome)" in
    failed) if [ "$(last reason)" = memory ]; then why="used up the memory it may have"; else why="failed with exit code $(last exit)"; fi ;;
    timeout) why="ran longer than ${START_SCRIPT_MINUTES} minutes and was stopped" ;;
    refused) why="was not run" ;;
    *) echo "${START_FAILURE}"; return ;;
  esac
  echo "$UNIT_NAME did not start: its start script $why. Run opscrew logs to see why and fix it, then run the command again."
}
state_root=$(dirname "$START_STATE")
[ ! -L "$state_root" ] && [ ! -L "$START_STATE" ] || fail "$START_STATE must not be a symlink."
[ "$(printf '%s' "$start_helper_b64" | base64 -d | sha256sum | awk '{print $1}')" = "$START_HELPER_SHA" ] ||
  fail "The start script's helper does not match the approved plan. Run the command again."
id -u deploy >/dev/null 2>&1 || fail "The game's start script needs the deploy user."
${
  release === undefined
    ? ""
    : `# For a server whose release has no such script or files. It arrives whole before the helper
# changes, so a failure up to there leaves the last approved script and its files in use. Cut off
# between the helper and the last mv below, the next start is refused, and provision puts it right.
[ -d "$START_RELEASE_DIR" ] || runuser -u deploy -- mkdir -m 0750 -- "$START_RELEASE_DIR" </dev/null
printf '%s' "$start_release_b64" | base64 -d |
  runuser -u deploy -- sh -c 'set -eu
umask 077
cd "$1"
rm -f -- ".$2.next"
cat > ".$2.next"
[ "$(sha256sum ".$2.next" | cut -d " " -f 1)" = "$3" ]' sh "$START_RELEASE_DIR" "$START_RELEASE_FILE" "$START_RELEASE_SHA" ||
  fail "OpsCrew could not put the start script and its files in $START_RELEASE_DIR. Check the server's free disk space, then run the command again."
`
}install -d -m 0755 -o root -g root "$(dirname "$START_HELPER")" "$state_root" "$START_STATE"
rm -f -- "$START_STATE/last-start"
printf '%s' "$start_helper_b64" | base64 -d | write_file "$START_HELPER" 0755 root:root
${
  release === undefined
    ? ""
    : `runuser -u deploy -- sh -c 'cd "$1" && mv -fT -- ".$2.next" "$2"' sh "$START_RELEASE_DIR" "$START_RELEASE_FILE" </dev/null ||
  fail "OpsCrew could not put the start script and its files in $START_RELEASE_DIR. Run the command again."
`
}# A release that waited for this approval waits no more.
runuser -u deploy -- sh -c 'cd "$1" 2>/dev/null || exit 0
[ "$(head -n 1 "$2" 2>/dev/null)" != "$3" ] || rm -f -- "$2"' sh "$START_RELEASE_DIR" "$START_WAITING_FILE" "$START_DEPLOYED" </dev/null
`,
    verify: `
${inPlace}start_script_ok || fail "The start script's helper $START_HELPER or its folder differs from the approved plan." 5
[ "$("$START_HELPER" deployed)" = "$START_DEPLOYED" ] || fail "The release on the server lacks the approved start script or a file it reads." 5`,
    startFailure: "$(start_failure)",
    payload: `${Buffer.from(helper, "utf8").toString("base64")}\n${release ?? ""}\n`,
  };
}

/** The inspection's lines: `start_helper_sha256`, both owners and modes, and `start_deployed`. */
export const INSPECT_START_SCRIPT = `if [ -f "$START_HELPER" ] && [ ! -L "$START_HELPER" ]; then
  printf 'start_helper_sha256=%s\\n' "$(sha256sum "$START_HELPER" | awk '{print $1}')"
  start_stat=$(stat -c '%u:%g:%a' "$START_HELPER")
  printf 'start_helper_stat=%s\\n' "$start_stat"
  if [ "$start_stat" = ${HELPER_STAT} ]; then printf 'start_deployed=%s\\n' "$("$START_HELPER" deployed)"; fi
fi
if [ -e "$START_RELEASE_DIR/$START_WAITING_FILE" ]; then
  start_waiting=$(runuser -u deploy -- timeout 10 head -c 4096 "$START_RELEASE_DIR/$START_WAITING_FILE" 2>/dev/null </dev/null | head -n 2 | tr '\\n' ' ') || start_waiting=""
  # The deploy user wrote it, and dash's echo would read its backslashes as line ends.
  printf 'start_waiting=%s\\n' "\${start_waiting% }"
fi
if [ -d "$START_STATE" ]; then printf 'start_state_stat=%s\\n' "$(stat -c '%u:%g:%a' "$START_STATE")"; fi`;

/** Reads {@link INSPECT_START_SCRIPT}'s lines. */
export function parseStartScriptFacts(map: ReadonlyMap<string, string>): StartScriptFacts {
  const matching = (key: string, pattern: RegExp) => {
    const value = map.get(key) ?? "";
    return pattern.test(value) ? value : undefined;
  };
  const stat = /^\d+:\d+:[0-7]{3,4}$/;
  const facts: StartScriptFacts = {
    startScriptHelperSha256: matching("start_helper_sha256", /^[0-9a-f]{64}$/),
    startScriptHelperStat: matching("start_helper_stat", stat),
    startScriptStateStat: matching("start_state_stat", stat),
    startScriptDeployed: matching("start_deployed", /^[0-9a-f]{64}(?: [A-Za-z0-9._/-]+)+$/),
    startScriptWaiting: matching(
      "start_waiting",
      /^[0-9a-f]{64}(?: [A-Za-z0-9._/-]+)+ [0-9a-f]{64}$/,
    ),
  };
  return Object.fromEntries(Object.entries(facts).filter(([, value]) => value !== undefined));
}
