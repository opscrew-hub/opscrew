/**
 * RFC 6901 JSON Pointers, the field names of every format (plan.md D1). The same rules as
 * `@opscrew/plan-schema`'s `parseGameConfigPointer` and `formatGameConfigPointer`, which check the
 * plan; this package runs on servers and doesn't depend on it.
 */

/** A `~` that doesn't start `~0` or `~1`, which RFC 6901 doesn't allow. */
const BAD_ESCAPE = /~(?![01])/;

/**
 * Splits a pointer into its tokens, unescaping `~1` to `/` and then `~0` to `~`.
 * @throws Error when `pointer` doesn't start with `/` or uses `~` outside `~0` and `~1`; the agents
 *   check the bounds before any adapter sees a pointer, so this is a fault, not a refusal.
 */
export function parseGameConfigPointer(pointer: string): string[] {
  if (!pointer.startsWith("/")) {
    throw new Error(`"${pointer}" is not a JSON Pointer to a value: it must start with /`);
  }
  if (BAD_ESCAPE.test(pointer)) {
    throw new Error(`"${pointer}" uses ~ outside ~0 (for ~) and ~1 (for /)`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

/** Writes tokens as a pointer, escaping `~` as `~0` and then `/` as `~1`. */
export function formatGameConfigPointer(tokens: readonly string[]): string {
  return tokens.map((token) => `/${token.replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}
