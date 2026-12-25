import { type DeployPlan, GAME_START_SCRIPT_LIMITS, linuxGsmOf } from "@opscrew/plan-schema";
import { appDir } from "../edge";
import type { On } from "./env-files";
import { provisionCommand } from "./shared";

/**
 * The archive of a native game's start script and its files in the app's folder on the server
 * (issue #609). The approved host plan installs the root-owned helper that reads it before each
 * start (`GAME_RELEASE_FILE` in `@opscrew/connector-ssh-host`), at {@link gameStartHelperPath}.
 */
export const GAME_RELEASE_FILE = "game-release.tar";

/** The root-owned helper that checks and runs the start script (`startScriptHelperPath`). */
export function gameStartHelperPath(app: string): string {
  return `/usr/local/libexec/opscrew-linuxgsm-start-${app}`;
}

/** The start script and the files it reads, from the repository's root; none for other plans. */
export function gameReleaseFiles(plan: DeployPlan): string[] {
  const script = linuxGsmOf(plan)?.startScript;
  return script === undefined ? [] : [script.path, ...(script.files ?? [])];
}

/**
 * The deploy's lines that put the commit's start script and its files on the game's server, as one
 * archive that replaces the last release's at once (POSIX sh, BusyBox's tools too). They run
 * nothing: the server runs the script before the game's next start, and only when it is the
 * approved one. Deploying an earlier commit brings its files back. None for other plans.
 *
 * `prefix` starts an error's and a warning's line, as GitHub's annotations need it.
 */
export function gameReleaseLines(
  plan: DeployPlan,
  on: On,
  prefix: { error: string; warning: string } = { error: "", warning: "Warning: " },
): string[] {
  const files = gameReleaseFiles(plan);
  const [script] = files;
  if (script === undefined) return [];
  const { scriptBytes, totalBytes } = GAME_START_SCRIPT_LIMITS;
  const provision = provisionCommand(plan);
  const helper = gameStartHelperPath(plan.app.name);
  const sum = (file: string) => `$(sha256sum < ${file} | cut -d ' ' -f 1)`;
  // In single quotes over SSH, so it holds none itself.
  const install = on(
    [
      "set -eu",
      "umask 077",
      `mkdir -p ${appDir(plan)}`,
      `cd ${appDir(plan)}`,
      "read -r sum script",
      `tmp=$(mktemp .${GAME_RELEASE_FILE}.XXXXXX)`,
      'trap "rm -f -- $tmp" EXIT',
      'cat > "$tmp"',
      'echo "$sum  $tmp" | sha256sum -c - > /dev/null',
      `mv -fT -- "$tmp" ${GAME_RELEASE_FILE}`,
      `if ! grep -qx "sha256=$script" ${helper} 2> /dev/null; then echo "${prefix.warning}The start script ${script} is not the one approved for this server, so the game does not start again until you run ${provision} and approve it. A running game keeps running."; fi`,
    ].join("; "),
  );
  return [
    "_size=0",
    `for _file in ${files.join(" ")}; do`,
    '  if [ ! -f "$_file" ] || [ "$(realpath "$_file")" != "$(pwd -P)/$_file" ]; then',
    `    echo "${prefix.error}$_file, which the game's start script needs, is missing from this commit or is reached through a link. Commit it as a regular file, then deploy again." >&2`,
    "    exit 1",
    "  fi",
    '  _size=$((_size + $(wc -c < "$_file")))',
    "done",
    `if [ "$(wc -c < ${script})" -gt ${scriptBytes} ] || [ "$_size" -gt ${totalBytes} ]; then`,
    `  echo "${prefix.error}The game's start script may hold up to ${scriptBytes / 1024} KiB, and together with its files ${totalBytes / 1024} KiB. Make them smaller, then deploy again." >&2`,
    "  exit 1",
    "fi",
    "_release=$(mktemp)",
    `tar -cf "$_release" ${files.join(" ")}`,
    `{ echo "${sum('"$_release"')} ${sum(script)}"; cat "$_release"; } | ${install}`,
    'rm -f "$_release"',
  ];
}
