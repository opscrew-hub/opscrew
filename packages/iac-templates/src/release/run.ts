// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * A release's run on the app's server (feature 123, D3 and D5), which `opscrew release` starts over SSH
 * as the deploy user once its commit is in the server's own bare repository. The run is a process of
 * its own there: it writes to a log and leaves its result, so a lost connection neither stops it nor
 * hides how it ended, and a second `opscrew release` follows the same run.
 *
 * In `.release` in the app's folder: `repo.git`, the commits; `lock`, held while a run goes on; and
 * `run`, the last one: `id`, `commit`, `log`, `result` (the exit code, once it ended) and `seen` (once
 * somebody was shown how it ended). `released` lists the images whose release succeeded.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { APPS_DIR, appDir } from "../edge";
import { shellQuote } from "../runtime/services";
import { COMMIT_LABEL } from "../workflow/deployed-line";
import { removeBuildLines, serverBuildLines } from "./build";
import { RELEASE_BUSY_CODE, releaseScriptPath } from "./index";
import { LOCAL_MARK, localImageBase, RELEASE_HOME, RELEASED_IMAGES } from "./local-image";

/** The ref the released commit is pushed to. */
export const RELEASE_REF = "refs/opscrew/release";

/** The last line of the values a run reads: without it they didn't arrive in full. */
export const VALUES_END = "# end of the build's values";

/**
 * For `info/attributes` of a repository a release's files come from, over every `.gitattributes`: the
 * deployment files are the commit's own bytes, those the approval compared and its hash names. Without
 * it, a line for all files (`* text eol=crlf`) would change the script on its way to the server.
 */
export const RELEASE_ATTRIBUTES = "/opscrew/** -text -ident !eol !filter !working-tree-encoding";

/** Files of a run that hold the commit, its build's values or its image's copy. */
const PASSING = ["files", "build", "built", "scan", "values", "index"];

const home = (plan: DeployPlan) => `${appDir(plan)}/${RELEASE_HOME}`;

/** The bare repository on the server that the commit is pushed to. */
export function releaseRepository(plan: DeployPlan): string {
  return `${home(plan)}/repo.git`;
}

/** Prints `key=value` lines on what the server has, runs and last released ({@link ReleaseFacts}). */
export function releaseFactsScript(plan: DeployPlan): string {
  const run = `${home(plan)}/run`;
  const first = (file: string) => `$(head -n 1 "${run}/${file}" 2> /dev/null || true)`;
  return [
    "set -u",
    `if [ -d ${appDir(plan)} ] && [ -w ${appDir(plan)} ]; then echo folder=yes; fi`,
    "for tool in git flock setsid; do",
    '  if command -v "$tool" > /dev/null 2>&1; then echo "$tool=yes"; fi',
    "done",
    "if docker buildx version > /dev/null 2>&1; then echo buildx=yes; fi",
    `echo "arch=$(docker version --format '{{.Server.Arch}}' 2> /dev/null || true)"`,
    // Each app's deploys have the same login, so another one's pipeline could change this app.
    `for other in ${APPS_DIR}/*/; do`,
    '  other="${other%/}"',
    `  if [ "$other" != ${appDir(plan)} ] && { [ -e "$other/.env" ] || [ -e "$other/compose.yaml" ] || [ -e "$other/.deploy-secrets" ]; }; then others="\${others:+$others }\${other##*/}"; fi`,
    "done",
    'echo "others=${others:-}"',
    `echo "memory=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"`,
    // Docker keeps images in one of these, whichever image store it has.
    `echo "disk=$(for dir in /var/lib/docker /var/lib/containerd ${appDir(plan)}; do if [ -d "$dir" ]; then df -Pm "$dir" 2> /dev/null | awk 'NR == 2 { print $4 }'; fi; done | sort -n | head -n 1)"`,
    `image="$(sed -n 's/^APP_IMAGE=//p' ${appDir(plan)}/.env 2> /dev/null | head -n 1)"`,
    'echo "image=$image"',
    `if [ -n "$image" ]; then echo "running=$(docker image inspect --format '{{index .Config.Labels "${COMMIT_LABEL}"}}' "$image" 2> /dev/null || true)"; fi`,
    `if [ -d ${run} ]; then`,
    `  echo "runId=${first("id")}"`,
    `  echo "runCommit=${first("commit")}"`,
    // Before the result, so a run that ends in between never looks cut off.
    `  busy=; if [ -e ${home(plan)}/lock ] && ! flock -n ${home(plan)}/lock true; then busy=yes; fi`,
    `  echo "runResult=${first("result")}"`,
    `  echo "runBusy=$busy"`,
    `  if [ -e ${run}/seen ]; then echo runSeen=yes; fi`,
    "fi",
    "",
  ].join("\n");
}

/** Makes the bare repository on the server, which runs no hook and reads no one's Git settings. */
export function releaseRepositoryScript(plan: DeployPlan, objectFormat: "sha1" | "sha256"): string {
  const repo = releaseRepository(plan);
  return [
    "set -eu",
    "umask 077",
    "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
    `mkdir -p ${home(plan)}`,
    `if ! git --git-dir=${repo} rev-parse --git-dir > /dev/null 2>&1; then`,
    `  rm -rf ${repo}`,
    `  git init --quiet --bare --template= --object-format=${objectFormat} ${repo}`,
    "fi",
    // A clone with part of its history can release too.
    `git --git-dir=${repo} config receive.shallowUpdate true`,
    "",
  ].join("\n");
}

/** One release as its approval binds it. */
export interface ReleaseRun {
  /** Names this run, so a follower never takes another one for it. */
  id: string;
  commit: string;
  /** The SHA-256 of the approved `release.sh`. */
  scriptSha256: string;
  /** Built on the server within that much memory, or already sent there by the computer. */
  image: { memoryMb: number } | { id: string };
}

/** Only these may stand unquoted in the scripts. */
const WORDS = { id: /^[a-z0-9]{8,64}$/, commit: /^[0-9a-f]{40,64}$/, sha256: /^[0-9a-f]{64}$/ };

/** @throws Error for a value that isn't what its name says. */
function checkWords(words: Partial<Record<keyof typeof WORDS, string>>): void {
  for (const [name, value] of Object.entries(words) as [keyof typeof WORDS, string][]) {
    if (!WORDS[name].test(value)) throw new Error(`A release's ${name} has an unexpected form.`);
  }
}

/** Writes the files of `commit` into the folder the shell is in, `$files`. */
export function commitFilesLines(repository: string, commit: string): string[] {
  return [
    "(",
    `  export GIT_DIR=${repository} GIT_WORK_TREE="$files" GIT_INDEX_FILE="$run/index"`,
    `  mkdir -p "$GIT_DIR/info" && printf '%s\\n' ${shellQuote(RELEASE_ATTRIBUTES)} > "$GIT_DIR/info/attributes" &&`,
    `  git read-tree ${commit} && git checkout-index --all --force`,
    ') || stop "The commit\'s files could not be written on the server. Nothing changed."',
  ];
}

/**
 * After a run: notes the image `$run/image` names as released, for the cleanup of later releases, or
 * removes it when the run failed, unless the app runs it or an earlier release of it succeeded.
 */
function imageLines(plan: DeployPlan): string[] {
  const envs = ["/.env", "/.env.previous"].map((file) => `${appDir(plan)}${file}`).join(" ");
  const released = `${appDir(plan)}/${RELEASED_IMAGES}`;
  return [
    'if [ -s "$run/image" ]; then',
    '  _image="$(cat "$run/image")"',
    `  _id="sha256:\${_image##*${LOCAL_MARK}}"`,
    '  if [ "$_code" -eq 0 ]; then',
    `    (umask 077 && { echo "$_id"; grep -vxF "$_id" ${released} 2> /dev/null; } | head -n 100 > ${released}.new && mv -f ${released}.new ${released})`,
    `  elif ! grep -qsxF "APP_IMAGE=$_image" ${envs} && ! grep -qsxF "$_id" ${released}; then`,
    '    docker image rm "$_image" > /dev/null 2>&1 || true',
    "  fi",
    "fi",
  ];
}

/** What the run does in its own process, with its output in its log. */
function runLines(plan: DeployPlan, run: ReleaseRun): string[] {
  const script = releaseScriptPath(plan);
  const body = [
    "set -eu",
    'stop() { echo "$1" >&2; exit 1; }',
    `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1`,
    'mkdir "$files"',
    'cd "$files"',
    `echo "Taking the files of ${run.commit}."`,
    ...commitFilesLines(releaseRepository(plan), run.commit),
    `if ! printf '%s  %s\\n' ${run.scriptSha256} ${shellQuote(script)} | sha256sum -c - > /dev/null 2>&1; then stop ${shellQuote(`${script} is not the script you approved. Nothing changed.`)}; fi`,
    ...("id" in run.image
      ? [
          `IMAGE_ID=${run.image.id}`,
          `if [ "$(docker image inspect --format '{{.Id}}' "$IMAGE_ID" 2> /dev/null || true)" != "$IMAGE_ID" ]; then stop "The server doesn't have the image you built, so nothing changed."; fi`,
          `docker tag "$IMAGE_ID" "${localImageBase(plan)}${LOCAL_MARK}\${IMAGE_ID#sha256:}"`,
        ]
      : serverBuildLines(plan, run, run.image.memoryMb)),
    `printf '%s\\n' "${localImageBase(plan)}${LOCAL_MARK}\${IMAGE_ID#sha256:}" > "$run/image"`,
    'echo "Starting the new version."',
    `sh ${shellQuote(script)} deploy "$IMAGE_ID"`,
  ];
  return [
    // The login that started it may end at any time.
    "trap '' HUP",
    // The image's files keep the modes of a pipeline's checkout.
    "umask 022",
    `run=${home(plan)}/run`,
    'files="$run/files"',
    "set +e",
    // What a run that was cut off left.
    ...removeBuildLines(plan),
    "(",
    ...body,
    ")",
    "_code=$?",
    ...imageLines(plan),
    ...("id" in run.image ? [] : removeBuildLines(plan)),
    `cd / && rm -rf ${PASSING.map((name) => `"$run/${name}"`).join(" ")}`,
    `(umask 077 && printf '%s\\n' "$_code" > "$run/result.new" && mv -f "$run/result.new" "$run/result")`,
    'exit "$_code"',
  ];
}

/**
 * Starts `run` on the server and returns at once; the public build values come on stdin, with
 * {@link VALUES_END} after them. Exit code {@link RELEASE_BUSY_CODE} when another run goes on.
 */
export function releaseStartScript(plan: DeployPlan, run: ReleaseRun): string {
  checkWords({ id: run.id, commit: run.commit, sha256: run.scriptSha256 });
  if ("id" in run.image) checkWords({ sha256: run.image.id.replace(/^sha256:/, "") });
  const dir = home(plan);
  return [
    "set -eu",
    "umask 077",
    `mkdir -p ${dir}`,
    `exec 5>> ${dir}/lock`,
    `if ! flock -n 5; then echo "Another release is running on the server, so this one changed nothing." >&2; exit ${RELEASE_BUSY_CODE}; fi`,
    `rm -rf ${dir}/run`,
    `mkdir ${dir}/run`,
    `cat > ${dir}/run/values`,
    `if [ "$(tail -n 1 ${dir}/run/values)" != ${shellQuote(VALUES_END)} ]; then rm -rf ${dir}/run; echo "The connection was lost before the release began, so nothing changed." >&2; exit 1; fi`,
    `printf '%s\\n' ${run.commit} > ${dir}/run/commit`,
    `printf '%s\\n' ${run.id} > ${dir}/run/id`,
    `: > ${dir}/run/log`,
    `cat > ${dir}/run/release << 'OPSCREW_RELEASE'`,
    ...runLines(plan, run),
    "OPSCREW_RELEASE",
    // It holds the lock through the file it inherits, until it ends however it ends.
    `setsid sh ${dir}/run/release < /dev/null >> ${dir}/run/log 2>&1 &`,
    "",
  ].join("\n");
}

/**
 * Prints the log of the run `id` from byte `from` on until it ends, or until nothing runs any more.
 * How it ended is in {@link releaseFactsScript}'s lines: a log can say anything.
 */
export function releaseFollowScript(plan: DeployPlan, id: string, from = 0): string {
  checkWords({ id });
  const dir = home(plan);
  return [
    "set -u",
    `run=${dir}/run`,
    `from=${from}`,
    "while :; do",
    `  if [ "$(head -n 1 "$run/id" 2> /dev/null)" != ${id} ]; then exit 0; fi`,
    "  ended=",
    `  if [ -e "$run/result" ] || flock -n ${dir}/lock true; then ended=yes; fi`,
    '  size="$(wc -c < "$run/log" 2> /dev/null || echo 0)"',
    '  if [ "$size" -gt "$from" ]; then',
    '    tail -c "+$((from + 1))" "$run/log" | head -c "$((size - from))"',
    '    from="$size"',
    "  fi",
    '  if [ -n "$ended" ]; then exit 0; fi',
    "  sleep 1",
    "done",
    "",
  ].join("\n");
}

/**
 * Removes what a run that was cut off left: the commit's files, its build's values and secrets, the
 * builder and its volume. Nothing while a release runs.
 */
export function releaseCleanScript(plan: DeployPlan): string {
  const dir = home(plan);
  return [
    "set -u",
    `exec 5>> ${dir}/lock`,
    "flock -n 5 || exit 0",
    `rm -rf ${PASSING.map((name) => `${dir}/run/${name}`).join(" ")}`,
    ...removeBuildLines(plan),
    "",
  ].join("\n");
}

/** Notes that somebody was shown how the run `id` ended. */
export function releaseSeenScript(plan: DeployPlan, id: string): string {
  checkWords({ id });
  const run = `${home(plan)}/run`;
  return `if [ "$(head -n 1 ${run}/id 2> /dev/null)" = ${id} ]; then : > ${run}/seen; fi`;
}
