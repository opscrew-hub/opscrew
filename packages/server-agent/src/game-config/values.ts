/**
 * The checks on the values a typed config read returns and a patch writes (research.md R10, spec
 * FR-8903, FR-8922 and FR-8923). The edit core runs them on every field, whatever the adapter
 * already checked: they are what keeps secrets and oversized values off the wire.
 */
import type { FieldRead, GameConfigField } from "./adapter";

/** What the agent knows about secrets on its server. */
export interface ValueChecks {
  /**
   * Secret values the agent knows (its token, and in Docker the game's environment values). A
   * string holding one reads as `sensitive`. Values under 8 characters are left out, as the
   * agents' redactors leave them.
   */
  readonly knownSecrets: readonly string[];
  /** The agent's redactor. A string it would change reads as `redacted`. */
  readonly redact: (text: string) => string;
}

/** A field's state in a read reply (plan.md D4). */
export type FieldState = "set" | "missing" | "invalid" | "ambiguous" | "sensitive" | "redacted";

/** One field as a read reply may show it: `value` comes only with `set`. */
export type CheckedRead =
  | { readonly pointer: string; readonly state: "set"; readonly value: string | number | boolean }
  | { readonly pointer: string; readonly state: Exclude<FieldState, "set"> };

/** Known secrets shorter than this are ignored, as the agents' redactors ignore them. */
const MIN_SECRET_LENGTH = 8;

// The same name rule as `@opscrew/plan-schema`'s `isSecretGameConfigKey` (ADR 0043 D6), which
// this code can't import: it runs on servers, bundled with Node built-ins only. A test checks that
// the two agree.
/** Name parts that make a name secret-shaped. */
export const SECRET_KEY_TOKENS: ReadonlySet<string> = new Set([
  "PASSWORD",
  "PASSWD",
  "PASS",
  "PW",
  "PWD",
  "SECRET",
  "SECRETS",
  "TOKEN",
  "TOKENS",
  "KEY",
  "KEYS",
  "AUTH",
  "OAUTH",
  "CREDENTIAL",
  "CREDENTIALS",
  "PRIVATE",
  "PRIVKEY",
  "APIKEY",
  "SALT",
  "WEBHOOK",
  "DSN",
  "COOKIE",
  "COOKIES",
  "SESSION",
  "SESSIONS",
  "CERT",
  "CERTIFICATE",
]);
/** Words that make a name secret-shaped wherever they appear in it. */
export const SECRET_KEY_SUBSTRINGS = [
  "password",
  "passwd",
  "secret",
  "token",
  "credential",
  "apikey",
  "privkey",
  "privatekey",
  "authkey",
  "webhook",
  "passcode",
  "passphrase",
  // Minecraft's chat filter: its value can hold the filter service's API key.
  "text-filtering-config",
] as const;

/** Ordinary words that end in `PASS`, like plan-schema's list. */
export const ORDINARY_PASS_WORDS: ReadonlySet<string> = new Set([
  ...["BYPASS", "COMPASS", "ENCOMPASS", "GYROCOMPASS", "ASTROCOMPASS", "TRESPASS", "TREPASS"],
  ...["OVERPASS", "UNDERPASS", "SURPASS"],
]);

/** Names of a game's own session settings, not secrets (spec FR-8966), like plan-schema's list. */
export const HARMLESS_SESSIONS: readonly string[] = [
  "SessionName",
  "SessionSettings",
  "GameSession",
];
/** One of {@link HARMLESS_SESSIONS} at a name's end, alone or after a `/` or `.` that is kept. */
const HARMLESS_SESSION = new RegExp(`(^|[/.])(?:${HARMLESS_SESSIONS.join("|")})$`);

/**
 * True when `name` is secret-shaped: the rule of `@opscrew/plan-schema`'s `isSecretGameConfigKey`
 * (a secret word anywhere, or a name part, split at punctuation and camelCase, that is a secret
 * token or ends in `PASS` or `PW`; {@link HARMLESS_SESSIONS} and
 * {@link ORDINARY_PASS_WORDS} are not).
 */
export function isSecretConfigName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SECRET_KEY_SUBSTRINGS.some((part) => lower.includes(part))) return true;
  return name
    .replace(HARMLESS_SESSION, "$1")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toUpperCase())
    .some(
      (part) =>
        SECRET_KEY_TOKENS.has(part) ||
        (part.endsWith("PASS") && !ORDINARY_PASS_WORDS.has(part)) ||
        part.endsWith("PW"),
    );
}

/**
 * A `name=` or `name:` assignment, the name optionally in quotes. The name starts where a run of
 * name characters starts, so a long run is scanned once rather than once from each character.
 */
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)["']?\s*[:=]/g;

/**
 * True when `text` holds a secret-shaped `name=` or `name:` assignment (Palworld's
 * `AdminPassword="…"` inside `OptionSettings`, say), or one of `knownSecrets`.
 */
export function isSensitiveText(text: string, knownSecrets: readonly string[]): boolean {
  for (const match of text.matchAll(ASSIGNMENT)) {
    if (isSecretConfigName(match[1] ?? "")) return true;
  }
  return knownSecrets.some((secret) => secret.length >= MIN_SECRET_LENGTH && text.includes(secret));
}

// Half a surrogate pair is refused too: UTF-8 can't hold it, so it would be written as another one.
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cs}/u;

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/**
 * True when `value` has `field`'s type and fits its limits: a string of at most `maxLength` UTF-8
 * bytes, in `enum` when there is one and without control characters or line breaks; a safe integer
 * or a finite number within `min` and `max`; a boolean.
 */
function fitsField(field: GameConfigField, value: unknown): boolean {
  switch (field.type) {
    case "string":
      return (
        typeof value === "string" &&
        utf8Length(value) <= field.maxLength &&
        (field.enum === undefined || field.enum.includes(value)) &&
        !CONTROL.test(value)
      );
    case "integer":
      return Number.isSafeInteger(value) && fitsRange(field, value as number);
    case "number":
      return typeof value === "number" && Number.isFinite(value) && fitsRange(field, value);
    case "boolean":
      return typeof value === "boolean";
  }
}

const fitsRange = (field: { min: number; max: number }, value: number): boolean =>
  value >= field.min && value <= field.max;

/**
 * What a read reply shows for one field the adapter read. A `set` value becomes, in this order:
 * - `sensitive` when it is a string holding a secret-shaped assignment or a known secret;
 * - `invalid` when it falls outside the field's limits (so a read never returns more than they
 *   allow) or holds a control character, which no patch could write either;
 * - `redacted` when it is a string the redactor would change.
 * Only a value that passes all three is returned.
 */
export function checkRead(
  field: GameConfigField,
  read: FieldRead,
  checks: ValueChecks,
): CheckedRead {
  const { pointer } = read;
  if (read.state !== "set") return { pointer, state: read.state };
  const { value } = read;
  if (typeof value === "string" && isSensitiveText(value, checks.knownSecrets)) {
    return { pointer, state: "sensitive" };
  }
  if (!fitsField(field, value)) return { pointer, state: "invalid" };
  if (typeof value === "string" && checks.redact(value) !== value) {
    return { pointer, state: "redacted" };
  }
  return { pointer, state: "set", value };
}

/**
 * Why a patch may not set `field` to `value`: `invalid-value` for a wrong type, a value outside
 * the limits, or a string with a control character or a line break; `sensitive` for a string that
 * would read as sensitive. `undefined` when it may.
 */
export function checkNewValue(
  field: GameConfigField,
  value: unknown,
  checks: ValueChecks,
): "invalid-value" | "sensitive" | undefined {
  if (!fitsField(field, value)) return "invalid-value";
  if (typeof value === "string" && isSensitiveText(value, checks.knownSecrets)) return "sensitive";
  return undefined;
}
