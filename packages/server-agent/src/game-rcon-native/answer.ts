/**
 * An RCON answer as it may leave the server: masked first and cut then. A cut, and an answer the
 * game itself ends early, can leave the beginning of a secret, which no mask recognizes.
 */

/** The shortest beginning of a secret that is taken out; fewer characters say nothing. */
const MIN_PART = 4;

/** `text` without an end that is the beginning of `secret`, also before quotes and whitespace. */
export function withoutPartAtEnd(text: string, secret: string): string {
  for (let end = text.length; end >= MIN_PART; end--) {
    for (let length = Math.min(secret.length, end); length >= MIN_PART; length--) {
      if (text.endsWith(secret.slice(0, length), end)) {
        return `${text.slice(0, end - length)}[REDACTED]${text.slice(end)}`;
      }
    }
    if (!/[\s"'`]/.test(text.charAt(end - 1))) break;
  }
  return text;
}

/** `text` without a part of `secret` at either end. */
export function withoutParts(text: string, secret: string): string {
  const rest = withoutPartAtEnd(text.trimEnd(), secret);
  for (let length = Math.min(secret.length, rest.length); length >= MIN_PART; length--) {
    if (rest.startsWith(secret.slice(-length))) return `[REDACTED]${rest.slice(length)}`;
  }
  return rest;
}

export function maskedAnswer(
  text: string,
  o: {
    readonly mask: (text: string) => string;
    readonly secret: string;
    readonly maxBytes: number;
  },
): { readonly answer: string; readonly truncated: boolean } {
  const masked = withoutPartAtEnd(o.mask(text), o.secret);
  const bytes = Buffer.from(masked, "utf8");
  if (bytes.length <= o.maxBytes) {
    return { answer: masked, truncated: Buffer.byteLength(text, "utf8") > o.maxBytes };
  }
  // Never in the middle of a character.
  let end = o.maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return { answer: bytes.toString("utf8", 0, end), truncated: true };
}

/** The game's whole answer as a result: masked, cut, and `acknowledged` when nothing is in it. */
export function answerResult(
  text: string,
  o: Parameters<typeof maskedAnswer>[1],
): { readonly receipt: "answered" | "acknowledged"; answer?: string; truncated?: true } {
  const { answer, truncated } = maskedAnswer(text, o);
  if (answer.trim() === "") return { receipt: "acknowledged" };
  return { receipt: "answered", answer, ...(truncated ? { truncated } : {}) };
}
