/**
 * The one file `opscrew restore` puts beside a native game's systemd unit (feature 093, ADR 0043):
 * while a restore holds the app, systemd doesn't start the game, at boot or otherwise. It says so
 * without disabling the unit, so a unit its owner disabled or enabled stays as it is. Without a
 * hold it does nothing, so one that outlives its restore is only left over: the next restore,
 * install or removal of the game deletes it, and the inspection accepts it and no other drop-in.
 */
import { HOLD_FILE } from "@opscrew/core";
import { APPS_DIR } from "./constants";
import { shellQuote } from "./shell";

const GUARD_NAME = "opscrew-restore.conf";

/** The app's hold on the server. */
export function holdPath(app: string): string {
  return `${APPS_DIR}/${app}/${HOLD_FILE}`;
}

/** The unit's folder of drop-ins, and OpsCrew's file in it. */
function guardPaths(unitPath: string): { dir: string; file: string } {
  return { dir: `${unitPath}.d`, file: `${unitPath}.d/${GUARD_NAME}` };
}

/**
 * True (in sh, as root) while a restore holds the app: its hold is there and its first line is
 * `restore`, or empty as an older version's. No `$`, `%` or `'`, which systemd reads itself.
 */
export function restoreHolds(app: string): string {
  const hold = holdPath(app);
  return `{ [ -e ${hold} ] && { [ ! -s ${hold} ] || head -n 1 ${hold} | grep -qx -e restore -e ""; }; }`;
}

/** The drop-in's lines. `+` reads the hold as root: the game's own user can't. */
function guardLines(app: string): string[] {
  return [
    "# OpsCrew: the game stays stopped while an unfinished restore holds the app.",
    "[Service]",
    `ExecCondition=+/bin/sh -c '! ${restoreHolds(app)}'`,
  ];
}

/** Writes the drop-in, whole or not at all; false when it could not. */
export function writeRestoreGuard(app: string, unitPath: string): string {
  const { dir, file } = guardPaths(unitPath);
  const lines = guardLines(app).map(shellQuote).join(" ");
  return `{ mkdir -p ${dir} && printf '%s\\n' ${lines} > ${file}.new && chmod 0644 ${file}.new && mv -f ${file}.new ${file}; }`;
}

/** True while the drop-in is there. */
export function restoreGuardThere(unitPath: string): string {
  return `[ -e ${guardPaths(unitPath).file} ]`;
}

/** Deletes the drop-in, and its folder unless its owner keeps drop-ins there. */
export function removeRestoreGuard(unitPath: string): string {
  const { dir, file } = guardPaths(unitPath);
  return `{ rm -f ${file} ${file}.new && { rmdir ${dir} 2>/dev/null || true; }; }`;
}

/** Fails when the drop-in, or an empty folder of it, is still there; `fail` is the script's own. */
export function verifyNoRestoreGuard(unitPath: string): string {
  const { dir, file } = guardPaths(unitPath);
  return `[ ! -e ${file} ] || fail "The restore's drop-in ${file} still exists." 5
[ ! -d ${dir} ] || [ -n "$(ls -A ${dir})" ] || fail "The empty folder ${dir} still exists." 5`;
}

/**
 * `restore_guard <unit path> <app>` prints the drop-in's path when it is exactly the one a restore
 * of `<app>` writes: at its own path, never through a link, root's, not writable by others, with
 * that content. It prints nothing for any other file.
 */
export const RESTORE_GUARD_FUNCTION = `restore_guard() {
  guard_dir=$1.d
  guard=$guard_dir/${GUARD_NAME}
  [ -d "$guard_dir" ] && [ ! -L "$guard_dir" ] && [ -f "$guard" ] && [ ! -L "$guard" ] || return 0
  [ "$(stat -c '%u:%g:%a' "$guard_dir")" = 0:0:755 ] || return 0
  [ "$(stat -c '%u:%g:%a' "$guard")" = 0:0:644 ] || return 0
  want=$(printf '%s\\n' ${guardLines("@APP@").map(shellQuote).join(" ")} | sed "s/@APP@/$2/g")
  if [ "$(cat "$guard")" = "$want" ]; then printf '%s\\n' "$guard"; fi
}`;
