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

/**
 * The note beside it that a release with another script than the approved one waits for an approval
 * (`GAME_RELEASE_WAITING_FILE` there): the script's SHA-256 with the paths, a digest of all the
 * files, and the time.
 */
export const GAME_RELEASE_WAITING_FILE = "game-release.waiting";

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
 * nothing: the server runs the script before the game's next start. A script, or a list of files,
 * that isn't the approved one changes nothing there: the last approved script and its files stay, a
 * note says that another waits, and so does a warning. None for other plans.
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
  const approved = `"$(${helper} approved 2> /dev/null)" = "$script ${files.join(" ")}"`;
  // In single quotes over SSH, so it holds none itself.
  const install = on(
    [
      "set -eu",
      "umask 077",
      `mkdir -p ${appDir(plan)}`,
      `cd ${appDir(plan)}`,
      "read -r sum script digest",
      `tmp=$(mktemp .${GAME_RELEASE_FILE}.XXXXXX)`,
      'trap "rm -f -- $tmp" EXIT',
      'cat > "$tmp"',
      'echo "$sum  $tmp" | sha256sum -c - > /dev/null',
      `if [ ${approved} ]; then mv -fT -- "$tmp" ${GAME_RELEASE_FILE}`,
      `rm -f -- ${GAME_RELEASE_WAITING_FILE}`,
      `else printf "%s\\n" "$script ${files.join(" ")}" "$digest" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp"`,
      `mv -fT -- "$tmp" ${GAME_RELEASE_WAITING_FILE}`,
      `if [ -e ${helper} ]; then now="The game goes on using the last approved script with the files deployed with it."; else now="The server has no approved start script yet, so the game starts without one."; fi`,
      `echo "${prefix.warning}The start script ${script}, or its list of files, is not the one approved for this server. $now To use the one of this commit, run ${provision} from this commit and approve the plan."`,
      "fi",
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
    `{ echo "${sum('"$_release"')} ${sum(script)} $(sha256sum ${files.join(" ")} | sha256sum | cut -d ' ' -f 1)"; cat "$_release"; } | ${install}`,
    'rm -f "$_release"',
  ];
}
