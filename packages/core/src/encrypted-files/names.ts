/** Words run together in one case with a number in them, such as `AUTH0CLIENTSECRET`. */
const NUMBERED_WORDS = /^(?:[A-Z]*\d{1,4}[A-Z]*|[a-z]*\d{1,4}[a-z]*)\d{0,2}$/;

/** Whether `name` has a long part of mixed letters and digits, as keys and tokens have. */
export function isSecretShaped(name: string): boolean {
  return (name.match(/[A-Za-z0-9]{16,}/g) ?? []).some(
    (part) => /\d/.test(part) && /[A-Za-z]/.test(part) && !NUMBERED_WORDS.test(part),
  );
}

/**
 * `name` for a message: only the start of one that could be a secret itself, and `?` for a character
 * that could change what a terminal shows.
 */
export function shownValueName(name: string): string {
  const shown = isSecretShaped(name) ? `${name.slice(0, 4)}…` : name.slice(0, 80);
  return shown.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
}
