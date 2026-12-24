import { isRecord } from "./values";

/** What stands for a masked value in what an agent reads. */
const PLACEHOLDER = /\[REDACTED:[^\][\n]*\]/g;

/** How often `text` holds each placeholder. */
function placeholdersIn(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [mark] of text.matchAll(PLACEHOLDER)) counts.set(mark, (counts.get(mark) ?? 0) + 1);
  return counts;
}

/** A placeholder `text` holds more often than `before` does, if any. */
function addedPlaceholder(text: string, before: string): string | undefined {
  const known = placeholdersIn(before);
  for (const [mark, count] of placeholdersIn(text)) {
    if (count > (known.get(mark) ?? 0)) return mark;
  }
  return undefined;
}

/**
 * Why a `Write` or `Edit` with `input` is refused: it would put a placeholder into the file that is
 * not there yet, so it could replace the value the agent was not shown, or it looks for one where
 * the file has the value. `readFile` gives the file's content now, or `undefined` without one.
 * `undefined` when neither is so, and for other tools.
 */
export async function placeholderProblem(
  tool: string,
  input: unknown,
  readFile: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (!isRecord(input)) return undefined;
  if (tool === "Edit" && typeof input.old_string === "string") {
    const mark = addedPlaceholder(input.old_string, "");
    const file = mark === undefined ? undefined : await readFile();
    if (file !== undefined && !file.includes(input.old_string)) {
      return `The file has a value where \`old_string\` has ${mark}, which OpsCrew shows in its place, so \`old_string\` is not in the file. Take an \`old_string\` without that line, above or below it, and change each side with its own Edit.`;
    }
  }
  const text = tool === "Write" ? input.content : tool === "Edit" ? input.new_string : undefined;
  if (typeof text !== "string" || addedPlaceholder(text, "") === undefined) return undefined;
  const before = tool === "Write" ? await readFile() : input.old_string;
  const mark = addedPlaceholder(text, typeof before === "string" ? before : "");
  if (mark === undefined) return undefined;
  if (tool === "Write" && before === undefined) {
    return `${mark} is what OpsCrew shows in place of a value, so a new file must not hold it. Write the file without it: read the value from an environment variable, or use an example value of another form. Later changes can use Edit.`;
  }
  return `${mark} stands for a value OpsCrew does not show you, so writing it would replace that value. Leave that line as it is and change the other lines with Edit.`;
}
