import { stripVTControlCharacters } from "node:util";
import type { EventSession } from "./session";

/**
 * Writes one of the terminal's streams in event mode: the text, without colours or other terminal
 * control codes and with secrets masked (`redact`), goes out as one `progress` line per line of
 * it. A final newline ends the last line rather than starting an empty one.
 */
export function progressWriter(
  session: EventSession,
  stream: "stdout" | "stderr",
  redact: (text: string) => string,
): (text: string) => void {
  return (text) => {
    // Control codes go first, so none can hide a secret from the redactor.
    const lines = redact(stripVTControlCharacters(text)).split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) session.send({ type: "progress", stream, text: line });
  };
}
