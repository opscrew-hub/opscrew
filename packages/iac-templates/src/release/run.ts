// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell syntax, not JavaScript templates.
/**
 * A release's run on the app's server (feature 123, D3 and D5), which `opscrew release` starts over SSH
 * as the deploy user once its commit is in the server's own bare repository. The run is a process of
 * its own there: it writes to a log and leaves its result, so a lost connection neither stops it nor
 * hides how it ended, and a second `opscrew release` follows the same run.
 *
 * In `.opscrew-release` in the app's folder: `repo.git`, the commits; `lock`, held while a run goes on; and
 * `run`, the last one: `id`, `what`, `commit`, `log`, `result` (the exit code, once it ended) and `seen`
 * (once somebody was shown how it ended). `released` lists the images whose release succeeded, and
 * `history` every version that started, oldest first ({@link HISTORY}).
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { APPS_DIR, appDir } from "../edge";
import { shellQuote } from "../runtime/services";
import { COMMIT_LABEL } from "../workflow/deployed-line";
import { removeBuildLines, serverBuildLines } from "./build";
import { RELEASE_BUSY_CODE, releaseScriptPath } from "./index";
import { LOCAL_MARK, localImageBase, RELEASE_HOME, RELEASED_IMAGES } from "./local-image";
import { HISTORY, REPOSITORY_LINES, RUNNING_REF } from "./repository";

/** How many lines of {@link HISTORY} stay. */
const HISTORY_LINES = 200;

/** What a run does: releases a commit, goes back to an earlier image, or starts the running one again. */
export type RunKind = "release" | "rollback" | "again";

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

/**
 * In the app's folder, the image the last pipeline started and the commit it was built from, which the
 * image itself doesn't say: `<image> <commit>`. It counts only while that image is the running one.
 */
const DEPLOYED = `${RELEASE_HOME}/deployed`;

/** Notes that the running `image` was built from `commit`, for the first release's list of changes. */
export function noteDeployedScript(plan: DeployPlan, image: string, commit: string): string {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new Error("not a commit");
  const file = `${appDir(plan)}/${DEPLOYED}`;
  return [
    "set -eu",
    "umask 077",
    `mkdir -p ${home(plan)}`,
    `printf '%s %s\\n' ${shellQuote(image)} ${commit} > ${file}.new`,
    `mv -f ${file}.new ${file}`,
    "",
  ].join("\n");
}

/**
 * `is_commit <text>`: whether it is a commit's id. An image's label is its builder's own text, which may
 * have lines of its own, so nothing else of it is ever printed or kept.
 */
const IS_COMMIT =
  'is_commit() { case "$1" in *[!0123456789abcdef]*) return 1 ;; esac; [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]; }';

/** Prints `key=value` lines on what the server has, runs and last released ({@link ReleaseFacts}). */
export function releaseFactsScript(plan: DeployPlan): string {
  const run = `${home(plan)}/run`;
  const first = (file: string) => `$(head -n 1 "${run}/${file}" 2> /dev/null || true)`;
  return [
    "set -u",
    IS_COMMIT,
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
    `printf '%s\\n' "others=\${others:-}"`,
    `echo "memory=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"`,
    // Docker keeps images in one of these, whichever image store it has.
    `echo "disk=$(for dir in /var/lib/docker /var/lib/containerd ${appDir(plan)}; do if [ -d "$dir" ]; then df -Pm "$dir" 2> /dev/null | awk 'NR == 2 { print $4 }'; fi; done | sort -n | head -n 1)"`,
    `image="$(sed -n 's/^APP_IMAGE=//p' ${appDir(plan)}/.env 2> /dev/null | head -n 1)"`,
    `printf '%s\\n' "image=$image"`,
    'if [ -n "$image" ]; then',
    `  running="$(docker image inspect --format '{{index .Config.Labels "${COMMIT_LABEL}"}}' "$image" 2> /dev/null || true)"`,
    `  if ! is_commit "$running"; then running=; if read -r noted commit 2> /dev/null < ${appDir(plan)}/${DEPLOYED} && [ "$noted" = "$image" ] && is_commit "$commit"; then running="$commit"; fi; fi`,
    '  echo "running=$running"',
    "fi",
    // When the version that runs was started, why, and its id.
    `printf '%s\\n' "started=$(tail -n 1 ${appDir(plan)}/${HISTORY} 2> /dev/null | cut -d ' ' -f 1-3)"`,
    `if [ -d ${run} ]; then`,
    `  printf '%s\\n' "runId=${first("id")}"`,
    `  printf '%s\\n' "runCommit=${first("commit")}"`,
    `  printf '%s\\n' "runWhat=${first("what")}"`,
    `  printf '%s\\n' "runImage=${first("image")}"`,
    // Before the result, so a run that ends in between never looks cut off.
    `  busy=; if [ -e ${home(plan)}/lock ] && ! flock -n ${home(plan)}/lock true; then busy=yes; fi`,
    `  printf '%s\\n' "runResult=${first("result")}"`,
    `  echo "runBusy=$busy"`,
    // When it ended, or while it has no result, when it began.
    `  echo "runAt=$(stat -c %Y ${run}/result 2> /dev/null || stat -c %Y ${run}/id 2> /dev/null || true)"`,
    `  if [ -e ${run}/seen ]; then echo runSeen=yes; fi`,
    "fi",
    "",
  ].join("\n");
}

/**
 * Prints what a rollback or another start can go by: `running`, the running image's id; `files`, the
 * commit whose deployment files it runs with, and `script`, the SHA-256 of its release script, both
 * absent while the last start noted here isn't the running version's, such as a pipeline's since; then
 * a line `version=<id> <time> <kind> <commit or -> <built, or - when the image is gone> <the commit's
 * first line>` for each version, the newest start first, each once by its newest release.
 */
export function releaseVersionsScript(plan: DeployPlan): string {
  const git = `git --git-dir=${releaseRepository(plan)}`;
  const script = `${RUNNING_REF}:${releaseScriptPath(plan)}`;
  return [
    "set -u",
    "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1",
    `image="$(sed -n 's/^APP_IMAGE=//p' ${appDir(plan)}/.env 2> /dev/null | head -n 1)"`,
    "running=",
    `if [ -n "$image" ]; then running="$(docker image inspect --format '{{.Id}}' "$image" 2> /dev/null || true)"; echo "running=$running"; fi`,
    `if [ -n "$running" ] && [ "$(tail -n 1 ${appDir(plan)}/${HISTORY} 2> /dev/null | cut -d ' ' -f 3)" = "$running" ] && ${git} cat-file -e ${shellQuote(script)} 2> /dev/null; then`,
    `  echo "files=$(${git} rev-parse --verify --quiet ${RUNNING_REF})"`,
    `  echo "script=$(${git} show ${shellQuote(script)} | sha256sum | cut -d ' ' -f 1)"`,
    "fi",
    // By its newest release: a version that was only gone back to keeps its place.
    `awk 'NF >= 4 { kept = ($2 == "release" || $2 == "before") ? NR : 0; if (kept || !($3 in at)) { at[$3] = NR; line[$3] = $0 } } END { for (id in at) print at[id], line[id] }' ${appDir(plan)}/${HISTORY} 2> /dev/null | sort -rn | cut -d ' ' -f 2- | while read -r time kind id commit _; do`,
    '  case "$id" in sha256:*) ;; *) continue ;; esac',
    `  built="$(docker image inspect --format '{{.Created}}' "$id" 2> /dev/null || true)"`,
    "  subject=",
    `  if [ "$commit" != - ]; then subject="$(${git} log -1 --format=%s "$commit" -- 2> /dev/null | head -n 1)"; fi`,
    `  printf 'version=%s %s %s %s %s %s\n' "$id" "$time" "$kind" "$commit" "\${built:--}" "$subject"`,
    "done",
    "",
  ].join("\n");
}

/** Prints the file `path` as the server's copy of `commit` has it; fails when it has no such file. */
export function releasedFileScript(plan: DeployPlan, commit: string, path: string): string {
  checkWords({ commit });
  return [
    "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1",
    `git --git-dir=${releaseRepository(plan)} show ${shellQuote(`${commit}:${path}`)}`,
    "",
  ].join("\n");
}

/** The server's side of a push to {@link releaseRepository}: while no release runs, as every writer there. */
export function releaseReceiveCommand(plan: DeployPlan): string {
  return `flock -n ${home(plan)}/lock git-receive-pack`;
}

/**
 * Makes the bare repository on the server, which runs no hook and reads no one's Git settings. Exit code
 * {@link RELEASE_BUSY_CODE} while a release runs.
 */
export function releaseRepositoryScript(plan: DeployPlan, objectFormat: "sha1" | "sha256"): string {
  const repo = releaseRepository(plan);
  return [
    "set -eu",
    "umask 077",
    "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null",
    `mkdir -p ${home(plan)}`,
    `exec 5>> ${home(plan)}/lock`,
    `if ! flock -n 5; then echo "Another release is running on the server, so this one changed nothing." >&2; exit ${RELEASE_BUSY_CODE}; fi`,
    `export GIT_DIR=${repo}`,
    "if ! git rev-parse --git-dir > /dev/null 2>&1; then",
    '  rm -rf "$GIT_DIR"',
    `  git init --quiet --bare --template= --object-format=${objectFormat}`,
    "fi",
    ...REPOSITORY_LINES,
    "",
  ].join("\n");
}

/** One release as its approval binds it. */
export interface ReleaseRun {
  /** Names this run, so a follower never takes another one for it. */
  id: string;
  /** The commit whose deployment files it starts the version with. */
  commit: string;
  /**
   * Starts an image of an earlier release again, without a build: what for, and the commit it was built
   * from, when its label says so. Its `image` is then an id.
   */
  start?: { what: Exclude<RunKind, "release">; commit?: string };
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

/** Notes in `$_ran` the version that runs before the run starts another: its id and its commit or `-`. */
function runsBeforeLines(plan: DeployPlan): string[] {
  return [
    IS_COMMIT,
    "_ran=",
    "_commit=",
    `_was="$(sed -n 's/^APP_IMAGE=//p' ${appDir(plan)}/.env 2> /dev/null | head -n 1)"`,
    'if [ -n "$_was" ]; then',
    `  _ran="$(docker image inspect --format '{{.Id}}' "$_was" 2> /dev/null || true)"`,
    `  _commit="$(docker image inspect --format '{{index .Config.Labels "${COMMIT_LABEL}"}}' "$_was" 2> /dev/null || true)"`,
    "fi",
    `if ! is_commit "$_commit"; then _commit=-; if read -r _noted _of 2> /dev/null < ${appDir(plan)}/${DEPLOYED} && [ "$_noted" = "$_was" ] && is_commit "$_of"; then _commit="$_of"; fi; fi`,
    'case "$_ran" in sha256:*) _ran="$_ran $_commit" ;; *) _ran= ;; esac',
  ];
}

/** What a run's lines say of it: checked words, or the shell's variables that hold them (`$COMMIT`). */
export interface RunWords {
  /** The commit whose deployment files it starts the version with. */
  commit: string;
  /** The commit the version's image was built from, or `-`. */
  built: string;
  /** A {@link RunKind}. */
  what: string;
}

/** The parts of a run that differ by what started it. */
export interface RunSteps {
  /** Before anything of the commit's files runs, in their folder. */
  checks: readonly string[];
  /** Leaves the version's image as `$IMAGE_ID`. */
  image: readonly string[];
  /** Whether those may build one. */
  builds: boolean;
  /** Said before the version starts. */
  starting: string;
  /** What `release.sh` does with it: `deploy` or `rollback`. */
  mode: string;
  /** A signed tag started it: its order is its number's. */
  signed?: true;
}

/** After a run that succeeded: the commit whose files run, and the version in {@link HISTORY}. */
function historyLines(plan: DeployPlan, run: RunWords, signed: boolean): string[] {
  const history = `${appDir(plan)}/${HISTORY}`;
  return [
    `git --git-dir=${releaseRepository(plan)} update-ref ${RUNNING_REF} ${run.commit} || echo "The server could not note which commit's files run. Release again before you roll back."`,
    '_now="$(date +%s)"',
    "(",
    "  umask 077",
    "  {",
    `    cat ${history} 2> /dev/null`,
    // The version a pipeline deployed has no line yet, and is one to go back to.
    `    if [ -n "$_ran" ] && ! grep -qsF " \${_ran%% *} " ${history}; then printf '%s\\n' "$_now before $_ran"; fi`,
    `    printf '%s\\n' "$_now ${run.what} $_id ${run.built} $_start${signed ? " signed" : ""}"`,
    `  } | tail -n ${HISTORY_LINES} > ${history}.new && mv -f ${history}.new ${history}`,
    ")",
  ];
}

/**
 * After a run: notes the image `$run/image` names as released, for the cleanup of later releases, or
 * removes it when the run failed, unless the app runs it or an earlier release of it succeeded.
 */
function imageLines(plan: DeployPlan, run: RunWords, signed: boolean): string[] {
  const envs = ["/.env", "/.env.previous"].map((file) => `${appDir(plan)}${file}`).join(" ");
  const released = `${appDir(plan)}/${RELEASED_IMAGES}`;
  return [
    'if [ -s "$run/image" ]; then',
    '  _image="$(cat "$run/image")"',
    `  _id="sha256:\${_image##*${LOCAL_MARK}}"`,
    '  if [ "$_code" -eq 0 ]; then',
    `    (umask 077 && { printf '%s\\n' "$_id"; grep -vxF "$_id" ${released} 2> /dev/null; } | head -n 100 > ${released}.new && mv -f ${released}.new ${released})`,
    ...historyLines(plan, run, signed).map((line) => `    ${line}`),
    `  elif ! grep -qsxF "APP_IMAGE=$_image" ${envs} && ! grep -qsxF "$_id" ${released}; then`,
    '    docker image rm "$_image" > /dev/null 2>&1 || true',
    "  fi",
    "fi",
  ];
}

export const STARTS: Readonly<Record<RunKind, string>> = {
  release: "Starting the new version.",
  rollback: "Starting the earlier version.",
  again: "Starting the running version again.",
};

/** What the run does in its own process, with its output in its log. */
export function runLines(plan: DeployPlan, run: RunWords, steps: RunSteps): string[] {
  const script = releaseScriptPath(plan);
  const body = [
    "set -eu",
    `stop() { printf '%s\\n' "$1" >&2; exit 1; }`,
    `export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1`,
    'mkdir "$files"',
    'cd "$files"',
    `echo "Taking the files of ${run.commit}."`,
    ...commitFilesLines(releaseRepository(plan), run.commit),
    ...steps.checks,
    ...steps.image,
    `printf '%s\\n' "${localImageBase(plan)}${LOCAL_MARK}\${IMAGE_ID#sha256:}" > "$run/image"`,
    `echo "${steps.starting}"`,
    `sh ${shellQuote(script)} ${steps.mode} "$IMAGE_ID"`,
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
    ...runsBeforeLines(plan),
    '_start="$(date +%s)"',
    "(",
    ...body,
    ")",
    "_code=$?",
    ...imageLines(plan, run, steps.signed === true),
    ...(steps.builds ? removeBuildLines(plan) : []),
    `cd / && rm -rf ${PASSING.map((name) => `"$run/${name}"`).join(" ")}`,
    `(umask 077 && printf '%s\\n' "$_code" > "$run/result.new" && mv -f "$run/result.new" "$run/result")`,
    'exit "$_code"',
  ];
}

/** Names the image a run didn't have to build, for the version it starts. */
export function tagImageLine(plan: DeployPlan): string {
  return `docker tag "$IMAGE_ID" "${localImageBase(plan)}${LOCAL_MARK}\${IMAGE_ID#sha256:}"`;
}

/** {@link runLines} of a release over SSH, as its approval binds it. */
function approvedRunLines(plan: DeployPlan, run: ReleaseRun): string[] {
  const script = releaseScriptPath(plan);
  const what = run.start?.what ?? "release";
  const built = run.start === undefined ? run.commit : (run.start.commit ?? "-");
  return runLines(
    plan,
    { commit: run.commit, built, what },
    {
      checks: [
        `if ! printf '%s  %s\\n' ${run.scriptSha256} ${shellQuote(script)} | sha256sum -c - > /dev/null 2>&1; then stop ${shellQuote(`${script} is not the script you approved. Nothing changed.`)}; fi`,
      ],
      image:
        "id" in run.image
          ? [
              `IMAGE_ID=${run.image.id}`,
              `if [ "$(docker image inspect --format '{{.Id}}' "$IMAGE_ID" 2> /dev/null || true)" != "$IMAGE_ID" ]; then stop ${shellQuote(run.start === undefined ? "The server doesn't have the image you built, so nothing changed." : "The server no longer has that version's image, so nothing changed.")}; fi`,
              tagImageLine(plan),
            ]
          : serverBuildLines(plan, run, run.image),
      builds: !("id" in run.image),
      starting: STARTS[what],
      mode: what === "rollback" ? "rollback" : "deploy",
    },
  );
}

/**
 * Starts `run` on the server and returns at once; the public build values come on stdin, with
 * {@link VALUES_END} after them. Exit code {@link RELEASE_BUSY_CODE} when another run goes on.
 */
export function releaseStartScript(plan: DeployPlan, run: ReleaseRun): string {
  checkWords({ id: run.id, commit: run.commit, sha256: run.scriptSha256 });
  if (run.start?.commit !== undefined) checkWords({ commit: run.start.commit });
  if (run.start !== undefined && !("id" in run.image))
    throw new Error("Another start builds nothing.");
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
    `printf '%s\\n' ${run.start?.what ?? "release"} > ${dir}/run/what`,
    `printf '%s\\n' ${run.start === undefined ? run.commit : (run.start.commit ?? "-")} > ${dir}/run/commit`,
    `printf '%s\\n' ${run.id} > ${dir}/run/id`,
    `: > ${dir}/run/log`,
    `cat > ${dir}/run/release << 'OPSCREW_RELEASE'`,
    ...approvedRunLines(plan, run),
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
 * Prints `release=none`, or `release=<its commit, or - when it has none>` while a run of `opscrew release`
 * or `opscrew rollback` is at work there. Works as the deploy user and as root.
 */
export function releaseBusyScript(plan: DeployPlan): string {
  const dir = home(plan);
  return [
    "set -u",
    `if [ -e ${dir}/lock ] && ! flock -n ${dir}/lock true; then`,
    `  commit="$(head -n 1 ${dir}/run/commit 2> /dev/null || true)"`,
    // In double quotes: the shell of a rotation takes this script in single ones.
    '  printf "%s\\n" "release=${commit:--}"',
    "else echo release=none; fi",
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
