/** Text from a plan, a commit or a user inside OpsCrew's Markdown: shown as it is, and harmless. */

/** The longest value shown whole. */
const LONGEST = 80;

/** Control characters, and those that hide text or turn its direction around. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/**
 * `text` as a code span on one line, where no Git host sees a mention, a reference to an issue, a
 * link, HTML or Markdown. A value over {@link LONGEST} characters is cut.
 */
export function code(text: string): string {
  const line = text.replace(INVISIBLE, " ").replaceAll("`", "'").trim();
  if (line === "") return "(empty)";
  const shown = [...line];
  return `\`${shown.length > LONGEST ? `${shown.slice(0, LONGEST - 1).join("")}…` : line}\``;
}

/** At most `most` of `parts` with how many more there are: `a, b and 3 more`. */
export function capped(parts: readonly string[], most: number): string {
  // Leaving out a single one would save nothing.
  if (parts.length <= most + 1) return parts.join(", ");
  return `${parts.slice(0, most).join(", ")} and ${parts.length - most} more`;
}
