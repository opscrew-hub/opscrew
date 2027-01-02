/**
 * How `opscrew release` shows what comes from the repository, a build or the server: names, messages
 * and output that somebody else may have written (feature 123, FR-12303).
 */
import { shownPath } from "@opscrew/core";

/** A terminal's colours, which a build's output has and no reader misses. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape character starts them.
const COLOURS = /\u001b\[[0-9;]*m/g;

/** `text` as one harmless line: colours dropped, every other control or hiding character shown. */
export function harmless(text: string, most = 300): string {
  const shown = shownPath(text.replace(COLOURS, "").replace(/\t/g, "  ").replace(/\r$/, ""));
  return shown.length > most ? `${shown.slice(0, most)}…` : shown;
}

/** The first characters of a commit's id. */
export const shortCommit = (commit: string): string => commit.slice(0, 12);
