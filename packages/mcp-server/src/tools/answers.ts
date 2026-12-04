import { OpsCrewError } from "@opscrew/core";

/** One pair of matching quotation marks around a whole answer name. */
const QUOTED = /^(["'`])(.*)\1$/s;

/**
 * The answers with their names as the questions list them. Models sometimes send a name wrapped in
 * quotation marks or spaces as part of the name itself (`"server.shares"`, quotes included), which
 * would otherwise be refused as an unknown answer that prints exactly like the valid one (#142).
 * One pair of matching quotes and the spaces around the name are dropped. Throws
 * `OpsCrewError("INVALID_INPUT")` when two given names come to the same one.
 */
export function bareAnswerNames<T>(answers: Readonly<Record<string, T>>): Record<string, T> {
  const bare: Record<string, T> = {};
  const given = new Map<string, string>();
  for (const [name, value] of Object.entries(answers)) {
    const trimmed = name.trim();
    const id = (QUOTED.exec(trimmed)?.[2] ?? trimmed).trim();
    const earlier = given.get(id);
    if (earlier !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `The answer ${id} is given twice, as ${JSON.stringify(earlier)} and ${JSON.stringify(name)}.`,
        { hint: `Give ${id} once, with its name as the questions list it.` },
      );
    }
    given.set(id, name);
    bare[id] = value;
  }
  return bare;
}
