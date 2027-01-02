// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are POSIX shell syntax, not JavaScript templates.
/**
 * How a deploy puts its files in the app's folder on a server, for every Git host and every kind of
 * server (#789). A disk that fills up in the middle, or a lost connection, must leave the files the
 * running version uses as they were, whole.
 *
 * - Everything is sent to {@link UPLOAD_DIR} beside them first. Then one short script there puts it
 *   in place: all of it, or nothing.
 * - A file that didn't change stays the file it is. Any other is renamed into place.
 * - `mask.re` and the env files get their new text in the file they are: Grafana Alloy and OpsCrew's
 *   agent for the dashboard read those to mask the app's values, and a container that mounts a single
 *   file never sees another one of that name. The room for the text is taken first
 *   ({@link PUT_OVER}), so these stay whole too.
 * - What a run that was cut off left in {@link UPLOAD_DIR} goes with the next upload, and nothing
 *   reads it.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { shellQuote } from "../runtime/services";
import { composeGuard } from "./crypt-unlock";
import { ENCRYPTED_ENV_NAMES_FILE } from "./encrypted-env";
import type { On } from "./env-files";
import { UPLOAD_DIR, uploadDir } from "./shared";
import { START_SWITCHED } from "./switch";

/** Below this many KiB free, a failed upload failed for want of room. */
const NO_ROOM_KB = 1024;

/**
 * `put_over <new> <old>` (POSIX sh) gives the file `<old>` the text of `<new>` without making
 * another file of it. It takes the room first, so a full disk leaves `<old>` as it was (it then
 * returns 1): as line ends after the old text, and in `mask.re` as a group that matches nothing
 * more, since Grafana Alloy may read the file meanwhile, or after the machine died there. `reserve`
 * and `write_over` are its two halves.
 */
export const PUT_OVER: readonly string[] = [
  'size_of() { echo $(($(wc -c < "$1"))); }',
  'cut_to() { dd if=/dev/null of="$1" bs=1 seek="$2" 2> /dev/null; }',
  "reserve() {",
  '  _had="$(size_of "$2")"',
  '  _more=$(($(size_of "$1") - _had))',
  '  if [ "$_more" -le 0 ]; then return 0; fi',
  '  case "$2" in',
  "    *mask.re)",
  '      if [ "$_more" -lt 4 ]; then _more=4; fi',
  '      if _fill="$(head -c $((_more - 4)) /dev/zero | tr "\\000" "|")" && printf "%s" "(?:$_fill)" >> "$2"; then return 0; fi ;;',
  '    *) if head -c "$_more" /dev/zero | tr "\\000" "\\n" >> "$2"; then return 0; fi ;;',
  "  esac",
  '  cut_to "$2" "$_had"',
  "  return 1",
  "}",
  'write_over() { dd if="$1" of="$2" bs=65536 conv=notrunc 2> /dev/null && cut_to "$2" "$(size_of "$1")"; }',
  'put_over() { reserve "$1" "$2" && write_over "$1" "$2"; }',
];

/**
 * `place <the app's folder>` (POSIX sh): puts what {@link UPLOAD_DIR} holds in place. What can need
 * room comes first and changes nothing the running version reads. An `app.env` also leaves the one
 * it replaces beside it as `app.env.previous` (and the names of the decrypted values likewise), or
 * takes an older one away when there is none, so a rollback puts back the values the running
 * containers have; the last switch's marker goes, as no container runs the new values yet.
 *
 * It stops first where the files must not change: while the app's data moves into its encrypted
 * volume or out of it ({@link composeGuard}), and at a `compose.yaml` the deploy user can't write,
 * which is how that move keeps an older version's file out. A rename would go over it.
 */
function placeScript(plan: DeployPlan): string[] {
  const names = ENCRYPTED_ENV_NAMES_FILE;
  return [
    ...PUT_OVER,
    `up=${UPLOAD_DIR}`,
    'uploaded() { (cd "$up" && find . ! -type d) | sed "s,^\\./,,"; }',
    'mode_of() { stat -c %a "$1" 2> /dev/null || stat -f %Lp "$1"; }',
    // The room taken in the files of `$longer`.
    'give_back() { for one in $longer; do cut_to "${one%:*}" "${one##*:}"; done; }',
    "own_compose() {",
    "  if [ ! -f compose.yaml ] || [ -w compose.yaml ]; then return 0; fi",
    "  echo \"$1/compose.yaml is not the deploy user's, so this deploy stopped and changed nothing. OpsCrew leaves it that way when it moves the app's data into its encrypted volume: deploy the version that has encryption on. If you changed its owner yourself, give it back to the deploy user.\" >&2",
    "  return 1",
    "}",
    "place() {",
    "  set -eu",
    '  cd "$1"',
    ...composeGuard(plan).map((line) => `  ${line}`),
    '  if [ -f "$up/compose.yaml" ]; then own_compose "$1" || exit 1; fi',
    '  values=""',
    `  for f in ${names} app.env; do`,
    '    if [ ! -f "$up/$f" ]; then continue; fi',
    '    values="$values $f"',
    '    if [ -f "$f" ]; then cp -p "$f" "$up/$f.previous"; fi',
    "  done",
    '  (cd "$up" && find . -type d) | while IFS= read -r d; do mkdir -p "$d"; done',
    "  uploaded | while IFS= read -r f; do",
    '    if [ -d "$f" ]; then',
    '      echo "$1/$f is a folder on the server, where this version has a file. Remove that folder, then run the deploy again." >&2',
    "      exit 1",
    "    fi",
    '    if [ -f "$f" ] && cmp -s "$up/$f" "$f"; then rm -f "$up/$f"; continue; fi',
    // What the file is renamed into, or written in.
    '    case "$f" in */*) at="${f%/*}" ;; *.env | mask.re) at="$f" ;; *) at=. ;; esac',
    '    if [ -e "$at" ] && [ ! -w "$at" ]; then',
    '      echo "The deploy user can not write $1/$at. Give it back to that user, then run the deploy again." >&2',
    "      exit 1",
    "    fi",
    '    if [ -f "$f" ]; then chmod "$(mode_of "$f")" "$up/$f"; fi',
    "  done",
    '  longer=""',
    '  for new in "$up"/*.env "$up/mask.re"; do',
    '    f="${new#"$up/"}"',
    '    if [ ! -f "$new" ] || [ ! -f "$f" ]; then continue; fi',
    '    had="$(size_of "$f")"',
    '    if ! reserve "$new" "$f"; then',
    "      give_back",
    "      exit 1",
    "    fi",
    '    longer="$longer $f:$had"',
    "  done",
    // From here on nothing needs room. First the file a move may have replaced since the check above.
    '  if [ -f "$up/compose.yaml" ]; then',
    '    { own_compose "$1" && mv -f "$up/compose.yaml" compose.yaml; } || { give_back; exit 1; }',
    "  fi",
    "  for f in $values; do",
    `    rm -f ${START_SWITCHED}`,
    '    if [ -f "$up/$f.previous" ]; then mv -f "$up/$f.previous" "$f.previous"; elif [ ! -f "$f" ]; then rm -f "$f.previous"; fi',
    "  done",
    // The names first: no decrypted value is ever there without its name.
    `  if [ -f "$up/${names}" ]; then mv -f "$up/${names}" ${names}; fi`,
    '  uploaded | while IFS= read -r f; do if [ ! -e "$f" ]; then mv -f "$up/$f" "$f"; fi; done',
    '  for new in "$up"/*.env "$up/mask.re"; do',
    '    if [ -f "$new" ]; then write_over "$new" "${new#"$up/"}"; rm -f "$new"; fi',
    "  done",
    '  uploaded | while IFS= read -r f; do mv -f "$up/$f" "$f"; done',
    '  rm -rf "$up"',
    "}",
    '(place "$1")',
  ];
}

/** What a failed upload says, on the machine `machine` (`the app's server`). */
function uploadFailed(machine: string): { full: string; other: string } {
  return {
    full: `The disk of ${machine} is full, so OpsCrew could not put the new version's files there. The version that runs there keeps its files as they were. Free some space on it (docker system df shows what Docker uses; opscrew snapshot delete removes snapshots you no longer need) or give it a larger disk, then run the deploy again.`,
    other: `OpsCrew could not put the new version's files on ${machine}; the reason is above. The version that runs there keeps its files as they were. Run the deploy again.`,
  };
}

/** One upload to the app's folder on a machine. */
export interface UploadTo {
  /** The app's folder there. */
  dir: string;
  on: On;
  /** How messages name the machine: `the app's server`. */
  machine: string;
  /** The line that prints an error message (a shell word). */
  say: (message: string) => string;
  /** The app's origin TLS folder, when the upload brings files for it. */
  tls?: string;
}

/**
 * The script lines before an upload: `upload_failed`, which says why it stopped and ends the step,
 * and an empty {@link UPLOAD_DIR} in the app's folder. Each line that sends something ends with
 * {@link orUploadFailed}.
 */
export function uploadStart(to: UploadTo): string[] {
  const { full, other } = uploadFailed(to.machine);
  const up = uploadDir(to.dir);
  // No new edge file is left for a later start to take: it may be cut short.
  const tls = to.tls === undefined ? "" : ` rm -f ${to.tls}/*.new;`;
  return [
    "upload_failed() {",
    `  _room="$( ${to.on(`set -- $(df -Pk ${to.dir} | tail -n 1); rm -rf ${up};${tls} if [ "\${4:-${NO_ROOM_KB}}" -lt ${NO_ROOM_KB} ]; then echo full; fi`)} || true)"`,
    `  if [ "$_room" = full ]; then ${to.say(shellQuote(full))}; else ${to.say(shellQuote(other))}; fi`,
    "  exit 1",
    "}",
    orUploadFailed(to.on(`mkdir -p ${to.dir} && rm -rf ${up} && umask 077 && mkdir ${up}`)),
  ];
}

/** `line`, which sends a part of an upload, or the end of the step ({@link uploadStart}). */
export function orUploadFailed(line: string): string {
  return `${line} || upload_failed`;
}

/** The script lines after an upload: everything in place at once, or nothing ({@link placeScript}). */
export function uploadPlace(plan: DeployPlan, dir: string, on: On): string[] {
  return [orUploadFailed(`${on(`sh -s -- ${dir}`)} <<'PLACE'`), ...placeScript(plan), "PLACE"];
}
