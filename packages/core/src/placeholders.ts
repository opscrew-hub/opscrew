import { isRecord } from "./values";

/** What stands for a masked value in what an agent reads. */
const PLACEHOLDER = /\[REDACTED:[^\]\n]*\]/g;

/** A placeholder `text` holds more often than `before` does, if any. */
function addedPlaceholder(text: string, before: string): string | undefined {
  const count = (whole: string, part: string) => whole.split(part).length - 1;
  return text.match(PLACEHOLDER)?.find((mark) => count(text, mark) > count(before, mark));
}

/**
 * Why a `Write` or `Edit` with `input` is refused: it would put a placeholder into the file that is
 * not there yet, so it could replace the value the agent was not shown. `readFile` gives the file's
 * content now, or `undefined` without one. `undefined` when the call adds none, and for other tools.
 */
export async function placeholderProblem(
  tool: string,
  input: unknown,
  readFile: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (!isRecord(input)) return undefined;
  const text = tool === "Write" ? input.content : tool === "Edit" ? input.new_string : undefined;
  if (typeof text !== "string" || addedPlaceholder(text, "") === undefined) return undefined;
  const before = tool === "Write" ? await readFile() : input.old_string;
  const mark = addedPlaceholder(text, typeof before === "string" ? before : "");
  if (mark === undefined) return undefined;
  return `${mark} stands for a value OpsCrew does not show you, so writing it would replace that value. Leave that line as it is and change the other lines with Edit.`;
}
