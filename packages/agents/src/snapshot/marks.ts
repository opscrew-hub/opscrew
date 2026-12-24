/**
 * The file in the user's Portainer's snapshots volume that keeps versions off data a restore left
 * partly changed, or that a rollback restored ({@link RESTORED_IMAGE_FILE}). On its own, since other
 * modules build scripts from it as they load.
 */
import { NO_VERSION_MARK, RESTORED_IMAGE_FILE, shellQuote } from "@opscrew/iac-templates";

/** A shell test: the mark on the data says that no version may start on it. */
export const HELD = `[ "$(sed -n 1p ${RESTORED_IMAGE_FILE} 2> /dev/null)" = ${shellQuote(NO_VERSION_MARK)} ]`;
/** How many lines of {@link RESTORED_IMAGE_FILE} that takes; a rollback's own mark follows. */
export const HELD_LINES = 3;

/**
 * Writes `lines`, a rollback's mark, into {@link RESTORED_IMAGE_FILE}, whole or not at all, or takes
 * the rollback's mark away without them. While data is partly changed, that stays said above it, so
 * no version starts before both have ended.
 */
export function rollbackMarkScript(lines: readonly string[]): string {
  const temp = `${RESTORED_IMAGE_FILE}.tmp`;
  const kept = `if ${HELD}; then head -n ${HELD_LINES} ${RESTORED_IMAGE_FILE}; fi`;
  const own =
    lines.length === 0 ? [] : [`printf '%s\\n' ${lines.map((line) => shellQuote(line)).join(" ")}`];
  return `umask 077 && { ${[kept, ...own].join("; ")}; } > ${temp} && if [ -s ${temp} ]; then mv ${temp} ${RESTORED_IMAGE_FILE}; else rm -f ${temp} ${RESTORED_IMAGE_FILE}; fi`;
}
