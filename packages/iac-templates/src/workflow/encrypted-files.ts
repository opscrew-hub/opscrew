// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell syntax, not JavaScript templates.
/**
 * The deploy's part of `environment.encryptedFiles` (feature 127, FR-12708, FR-12709): the runner
 * decrypts each file in memory and sends them all on standard input to the folder of their version
 * on every server that runs the app's image (`../runtime/encrypted-files` says where that is).
 *
 * - The files are those of the commit the image was built from, whatever the run is, so a version
 *   and its files never part.
 * - Nothing on a server changes before every file is open.
 * - A set only grows, and each file in it appears whole. What a run that is cut off leaves is the
 *   set of a version that never started; the running version's set is as it was.
 * - Compose reads the new `compose.yaml` also for the version before, in a rollback. Where that one
 *   lacks a file the plan has added since, it gets this version's, or it couldn't start.
 * - A version's files go when its image goes from the server.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { ENCRYPTED_FILES_DIR, encryptedFilesOf, nameInSet } from "../runtime/encrypted-files";
import { encryptedReaderFunction } from "../runtime/encrypted-reader";
import { shellQuote } from "../runtime/services";
import { encryptedReaderPath, openLines, runnerSopsDir, stop } from "./encrypted-env";
import type { On } from "./env-files";
import { planFilePath } from "./shared";

/** The largest encrypted file a deploy takes: they travel in a shell variable. */
export const MAX_ENCRYPTED_FILE_BYTES = 1024 * 1024;

/**
 * In a set: `<SHA-256 of the encrypted file, or -> <name>` for each file. A `mountPath` has no `:`,
 * so this and {@link PART} are never the name of one of the app's files.
 */
const LIST = ":list";

/** In a set: the file that is written now, before it gets its name. */
const PART = ":new";

/** How a step tells the commit of the version it deploys. */
export type VersionCommit =
  | {
      /** GitHub, Forgejo, Gitea: from `$TAG`, which the run checked against the image. */
      from: "tag";
    }
  | {
      /** A command that prints it; `rollback` when the version is an earlier one. */
      from: "command";
      command: string;
      rollback: boolean;
    };

/**
 * The lines that decrypt every file into `$_opscrew_files`, one line of base64 for each, and stop
 * before anything changed when one can't be opened. None without the setting.
 */
export function openEncryptedFilesLines(
  plan: DeployPlan,
  commit: VersionCommit,
  /** Overrides the runner's folder of keys, for tests alone. */
  sopsDir = runnerSopsDir(plan.app.name),
): string[] {
  const files = encryptedFilesOf(plan);
  if (files.length === 0) return [];
  const setting = `environment.encryptedFiles in ${planFilePath(plan)}`;
  return [
    "# Decrypt the files the app reads, in memory, before anything changes (FR-12708).",
    "set +x",
    ...(commit.from === "tag"
      ? [
          '_opscrew_at="${TAG##*:}"',
          '_opscrew_at="${_opscrew_at%%-*}"',
          '_opscrew_commit=""',
          'if [ "${MODE:-}" = rollback ]; then _opscrew_commit="$_opscrew_at"; fi',
        ]
      : [
          `_opscrew_at="$( ${commit.command} 2> /dev/null || true)"`,
          `_opscrew_commit=${commit.rollback ? '"$_opscrew_at"' : '""'}`,
        ]),
    'case "$_opscrew_at" in "" | *[!0123456789abcdef]*) _opscrew_at="" ;; esac',
    'if [ "${#_opscrew_at}" -ne 40 ]; then',
    ...stop(
      "OpsCrew could not tell which commit this version was built from, so it could not read the app's encrypted files. Nothing was changed.",
    ),
    "fi",
    '_opscrew_cipher() { git cat-file blob "$_opscrew_at:$_opscrew_enc_file"; }',
    ...encryptedReaderFunction(`$PWD/${encryptedReaderPath(plan)}`),
    "_opscrew_open_file() {",
    "  _opscrew_enc_file=$1",
    // The commit's own entry: a link, or a path through one, is no file of the repository's.
    '  case "$(git ls-tree "$_opscrew_at" -- "$_opscrew_enc_file" 2> /dev/null || true)" in',
    "    100644\\ blob\\ * | 100755\\ blob\\ *) ;;",
    "    *)",
    '      if [ -n "$_opscrew_commit" ]; then',
    ...stop(
      "The version to go back to (commit $_opscrew_at) has no file $_opscrew_enc_file, so nothing changed. Roll back to one built after that file was added, or put the older code back in a new commit that keeps it, and deploy that.",
    ),
    "      fi",
    ...stop(
      `Commit $_opscrew_at has no file $_opscrew_enc_file, or a folder or a symbolic link leads there, so nothing changed. Commit the encrypted file at that path, or correct ${setting}.`,
    ),
    "      ;;",
    "  esac",
    `  if [ "$(git cat-file -s "$_opscrew_at:$_opscrew_enc_file")" -gt ${MAX_ENCRYPTED_FILE_BYTES} ]; then`,
    ...stop(
      `$_opscrew_enc_file is larger than ${MAX_ENCRYPTED_FILE_BYTES / 1024 / 1024} MiB, the most that ${setting} takes, so nothing changed.`,
    ),
    "  fi",
    ...openLines(plan, { sopsDir, as: "file" }),
    `  _opscrew_files="\${_opscrew_files}file $(_opscrew_cipher | sha256sum | cut -d ' ' -f 1) $2 $_opscrew_b64`,
    '"',
    "  unset _opscrew_b64",
    "}",
    '_opscrew_files=""',
    ...files.map((file) => `_opscrew_open_file ${shellQuote(file.file)} ${nameInSet(file)}`),
    "unset _opscrew_at _opscrew_commit _opscrew_enc_file",
  ];
}

/**
 * `put_files <the app's folder>` (POSIX sh): reads `image <reference>`, then `file <SHA-256> <name>
 * <base64>` for each file, then `end`, and puts them in that version's set. Without the `end`,
 * which a lost connection cuts off, it changes nothing.
 */
const PUT_FILES: readonly string[] = [
  "put_set() {",
  `  set_dir="${ENCRYPTED_FILES_DIR}/$1"`,
  '  mkdir -p "$set_dir"',
  `  if [ ! -f "$set_dir/${LIST}" ]; then : > "$set_dir/${LIST}"; fi`,
  "  while read -r sum name; do",
  '    to="$set_dir/$name"',
  '    if [ "$2" = missing ]; then',
  '      if [ -e "$to" ]; then continue; fi',
  '    elif cmp -s "$new/$name" "$to"; then',
  "      continue",
  "    fi",
  '    mkdir -p "$(dirname "$to")"',
  // A run that was cut off can have left one, which nobody may write to.
  `    rm -f "$set_dir/${PART}"`,
  `    cp "$new/$name" "$set_dir/${PART}"`,
  `    chmod 0444 "$set_dir/${PART}"`,
  `    mv -f "$set_dir/${PART}" "$to"`,
  `    if [ "$2" = missing ]; then echo "- $name" >> "$set_dir/${LIST}"; fi`,
  `  done < "$new/${LIST}"`,
  '  if [ "$2" = all ]; then',
  `    cp "$new/${LIST}" "$set_dir/${LIST}.new"`,
  `    mv -f "$set_dir/${LIST}.new" "$set_dir/${LIST}"`,
  "  fi",
  "}",
  "is_image() {",
  '  case "$1" in "" | /* | -* | *..* | *[!A-Za-z0-9./_:@-]*) return 1 ;; esac',
  "}",
  "put_files() {",
  "  set -eu",
  "  umask 077",
  '  cd "$1"',
  `  new=${ENCRYPTED_FILES_DIR}.new`,
  '  rm -rf "$new"',
  '  mkdir "$new"',
  '  image=""',
  '  whole=""',
  "  while read -r what sum name data; do",
  '    case "$what" in',
  "      image) image=$sum ;;",
  "      file)",
  '        mkdir -p "$new/$(dirname "$name")"',
  '        printf "%s" "$data" | base64 -d > "$new/$name"',
  `        echo "$sum $name" >> "$new/${LIST}"`,
  "        ;;",
  "      end) whole=1 ;;",
  "    esac",
  "  done",
  '  if [ -z "$whole" ] || ! is_image "$image"; then',
  '    rm -rf "$new"',
  '    echo "The app\'s decrypted files did not arrive whole on the server, so nothing changed there. Run the deploy again." >&2',
  "    exit 1",
  "  fi",
  '  put_set "$image" all',
  "  for env in .env .env.previous; do",
  '    if [ ! -f "$env" ]; then continue; fi',
  '    other="$(sed -n "s/^APP_IMAGE=//p" "$env" | head -n 1)"',
  '    if [ "$other" != "$image" ] && is_image "$other"; then put_set "$other" missing; fi',
  "  done",
  '  rm -rf "$new"',
  "}",
];

/**
 * The lines that put `$_opscrew_files` in the set of the version `image` (a shell word) in the app's
 * folder `dir` on the machine `on` reaches. They come before the version's `compose.yaml`, which
 * needs them there. The values are only ever on standard input. `orStop` adds what the script does
 * when they could not be put there.
 */
export function putEncryptedFilesLines(
  plan: DeployPlan,
  dir: string,
  image: string,
  on: On,
  orStop: (line: string) => string,
): string[] {
  if (encryptedFilesOf(plan).length === 0) return [];
  return [
    "{",
    "cat <<'OPSCREW_PUT_FILES'",
    ...PUT_FILES,
    "(put_files \"$1\") <<'OPSCREW_FILES'",
    "OPSCREW_PUT_FILES",
    `printf 'image %s\\n%send\\nOPSCREW_FILES\\n' ${image} "$_opscrew_files"`,
    orStop(`} | ${on(`sh -s -- ${dir}`)}`),
    "unset _opscrew_files",
  ];
}

/**
 * The start script's lines once `$APP_IMAGE` is on the server: stop, with nothing changed, when the
 * image has something of its own where a decrypted file goes, as the app would lose it. The encrypted
 * file itself may be there: a `COPY . .` in the Dockerfile puts it there.
 */
export function hiddenByFilesCheck(plan: DeployPlan): string[] {
  const files = encryptedFilesOf(plan);
  if (files.length === 0) return [];
  const list = `"${ENCRYPTED_FILES_DIR}/$APP_IMAGE/${LIST}"`;
  return [
    `if [ -f ${list} ]; then`,
    // Never started, so the program needn't exist.
    '  _probe="$(docker create --entrypoint /opscrew "$APP_IMAGE")"',
    '  _hidden=""',
    "  while read -r _sum _name; do",
    '    if [ "$_sum" = - ] || ! docker cp "$_probe:/$_name" - > /dev/null 2>&1; then continue; fi',
    '    _own="$(docker cp "$_probe:/$_name" - | tar -xOf - | sha256sum)"',
    '    if [ "${_own%% *}" != "$_sum" ]; then _hidden="$_hidden /$_name"; fi',
    `  done < ${list}`,
    '  docker rm -v "$_probe" > /dev/null',
    '  if [ -n "$_hidden" ]; then',
    `    echo "::error::The app's image has something of its own at$_hidden, which a decrypted file would hide, so nothing changed. Give the file another mountPath in environment.encryptedFiles of ${planFilePath(plan)}, or take the one in the way out of the image, then deploy again."`,
    "    exit 1",
    "  fi",
    "fi",
  ];
}

/**
 * Lines for the app's folder on a server: the files of a version whose image isn't there go, once
 * old images went, and after a run that stopped before its version got there. Those of the version
 * that runs, and of the one before it, stay whatever Docker says.
 */
export function forgetFilesCommands(plan: DeployPlan): string[] {
  if (encryptedFilesOf(plan).length === 0) return [];
  return [
    `if [ -d ${ENCRYPTED_FILES_DIR} ] && docker version > /dev/null 2>&1; then`,
    `  find ${ENCRYPTED_FILES_DIR} -type f -name ${LIST} | while read -r _list; do`,
    `    _set="\${_list%/${LIST}}"`,
    `    _image="\${_set#${ENCRYPTED_FILES_DIR}/}"`,
    '    if grep -qsxF "APP_IMAGE=$_image" .env .env.previous || docker image inspect "$_image" > /dev/null 2>&1; then continue; fi',
    '    rm -rf "$_set"',
    "  done",
    "fi",
  ];
}

const CREATED_BEGIN = "# opscrew-files:begin";
const CREATED_END = "# opscrew-files:end";

/**
 * In the start script of a created server, which gets its files from the app's server alone: the
 * place where {@link fillCreatedFiles} puts the version's files, and what unpacks them there.
 */
export function createdFilesPlace(plan: DeployPlan): string[] {
  if (encryptedFilesOf(plan).length === 0) return [];
  return [
    ...PUT_FILES,
    // Unquoted for the image: base64 and the names have nothing the shell would read.
    "(put_files .) <<OPSCREW_FILES",
    "image $APP_IMAGE",
    CREATED_BEGIN,
    CREATED_END,
    "end",
    "OPSCREW_FILES",
  ];
}

/**
 * On the app's server, in its folder, the lines that fill {@link createdFilesPlace} of each start
 * script `scripts` with the files of `$APP_IMAGE`, over those of an earlier version.
 */
export function fillCreatedFiles(plan: DeployPlan, scripts: readonly string[]): string[] {
  if (encryptedFilesOf(plan).length === 0) return [];
  const set = `${ENCRYPTED_FILES_DIR}/$APP_IMAGE`;
  return [
    "  files=.files.created",
    '  : > "$files"',
    "  while read -r sum name; do",
    `    if [ -f "${set}/$name" ]; then printf 'file %s %s %s\\n' "$sum" "$name" "$(base64 < "${set}/$name" | tr -d '\\n')" >> "$files"; fi`,
    `  done < "${set}/${LIST}"`,
    `  for script in ${scripts.join(" ")}; do`,
    `    sed -i -e '/^${CREATED_BEGIN}$/,/^${CREATED_END}$/{/^# opscrew-files:/!d}' "$script"`,
    `    sed -i -e "/^${CREATED_BEGIN}\\$/r $files" "$script"`,
    "  done",
    '  rm -f "$files"',
  ];
}
