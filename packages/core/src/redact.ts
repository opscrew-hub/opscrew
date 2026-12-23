import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { isSecretEnvName } from "./env";
import { escapeRegExp } from "./text";

/** A pattern that finds one kind of secret in free text. */
export interface RedactionRule {
  /** Stable id, used in the replacement `[REDACTED:<id>]`. */
  id: string;
  /** Pattern with the global flag. */
  pattern: RegExp;
  /** Capture group holding the secret; only that part is replaced. Defaults to the whole match. */
  group?: number;
  /** Extra check on the captured secret; return false to leave the match alone. */
  validate?(secret: string): boolean;
}

const PLACEHOLDER_PREFIX = "[REDACTED:";
/** A placeholder an earlier step or rule left, such as `[REDACTED:google-api-key]`. */
const PLACEHOLDER = /\[REDACTED:[^\]]*\]/g;
const LABELLED_FORBIDDEN = /[.(){}$<>]/;

/** Shannon entropy of `value` in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  const total = [...value].length;
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / total;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Values like `$VAR`, `${VAR}`, `<password>` or `****` are placeholders, not secrets. */
function isPlaceholder(value: string): boolean {
  return /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+)$/.test(value);
}

/**
 * Patterns for the token families with a recognisable shape, by id: the redactor masks them and
 * the secret scanner reports them. Each has the global flag; `aws-secret-access-key` captures the
 * key in group 1 (the match includes its label). Use them with `matchAll` or `replace`, or copy
 * them (`new RegExp(pattern)`) before calling `exec` or `test`, which keep state in `lastIndex`.
 * A cloud server provider's token patterns are in its declaration's `credentials.redaction`.
 */
export const TOKEN_PATTERNS = {
  "github-token": /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,251}(?![A-Za-z0-9])/g,
  "github-pat": /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,255}/g,
  /** GitLab personal/project/group (`glpat-`), runner (`glrt-`), deploy (`gldt-`), and trigger (`glptt-`) tokens. */
  "gitlab-token":
    /(?<![A-Za-z0-9_-])(?:gl(?:pat|rt|dt)-[A-Za-z0-9_-]{20,}|glptt-[0-9a-f]{40})(?![A-Za-z0-9_-])/g,
  /**
   * Azure DevOps personal access tokens: "PATs are 84 characters long" with "the fixed `AZDO`
   * signature at positions 76 through 80"
   * (https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate#pat-format).
   * Microsoft Purview's definition (https://learn.microsoft.com/en-us/purview/sit-defn-azure-devops-personal-access-token)
   * names the alphabet (a-z, A-Z, 0-9) and its example has 76 characters, `AZDO`, then 4. A letter
   * or digit beside it means a longer string. The older 52-character form has no signature to
   * match on.
   */
  "azure-devops-token": /(?<![A-Za-z0-9])[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}(?![A-Za-z0-9])/g,
  /**
   * Bitbucket Cloud Repository/Project/Workspace Access Tokens (`ATCTT…`, observed format;
   * Atlassian does not document official token prefixes). Excludes `+` and `/` before the prefix
   * so base64 payloads containing `/ATCTT…` or `+ATCTT…` are not falsely redacted.
   */
  "bitbucket-token": /(?<![A-Za-z0-9_+/-])ATCTT[A-Za-z0-9_=:-]{20,}(?![A-Za-z0-9_-])/g,
  "anthropic-api-key": /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g,
  "openai-api-key":
    /(?<![A-Za-z0-9_-])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,}(?![A-Za-z0-9_-]))/g,
  "aws-access-key-id": /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  "aws-secret-access-key":
    /aws_?secret_?access_?key["']?\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
  "stripe-secret-key": /(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  "slack-token": /(?<![A-Za-z0-9_-])xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /** Tailscale & Headscale auth, API, and OAuth client keys (`tskey-*`, `hskey-*`). */
  "tailscale-key":
    /(?<![A-Za-z0-9_-])(?:tskey-(?:auth|api|client)|hskey-(?:auth|api))-[A-Za-z0-9_-]{16,}/g,
  jwt: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  /**
   * `AIza` and 35 of `[0-9A-Za-z_-]`. A dash beside the key separates it (`x-AIza…`); a letter,
   * digit or `_` means a longer token. After `jwt`, so a JWT holding a key-shaped part is masked
   * whole.
   */
  "google-api-key": /(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_])/g,
  /** OpsCrew Managed DNS CLI (`dnssrv_cli_…`) and scoped ACME DNS-01 (`dnssrv_acme_…`) bearer tokens (#187). */
  "dnssrv-token":
    /(?<![A-Za-z0-9_])dnssrv_(?:cli|acme)_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{64}(?![0-9a-fA-F])/g,
} as const satisfies Record<string, RegExp>;

/**
 * Built-in rules (spec FR-007). Order matters: specific prefixes first, then each cloud server
 * provider's declared rules in the providers' order (ADR 0041 D5), generic rules last.
 */
export const DEFAULT_REDACTION_RULES: readonly RedactionRule[] = [
  {
    id: "pem-private-key",
    // A block cut off before its END line (truncated output) is masked to the end of the text.
    pattern:
      /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END[A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)/g,
  },
  {
    id: "putty-private-key",
    // A PuTTY key file (`.ppk`), whatever its lines are joined with, up to its MAC, or to the end of
    // a text cut off before it. Its first line alone holds no secret, so prose that names it stays.
    pattern:
      /PuTTY-User-Key-File-\d{1,3}:[\s\S]{0,400}?Encryption:(?:[\s\S]*?Private-MAC:[ \t]*[0-9a-fA-F]*|[\s\S]*$)/g,
  },
  // age keys: the legacy X25519 identity and the post-quantum hybrid one (age 1.3, the default in 1.4).
  { id: "age-secret-key", pattern: /(?<![A-Za-z0-9_])AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]{50,}/g },
  { id: "github-token", pattern: TOKEN_PATTERNS["github-token"] },
  { id: "github-pat", pattern: TOKEN_PATTERNS["github-pat"] },
  { id: "gitlab-token", pattern: TOKEN_PATTERNS["gitlab-token"] },
  { id: "azure-devops-token", pattern: TOKEN_PATTERNS["azure-devops-token"] },
  { id: "bitbucket-token", pattern: TOKEN_PATTERNS["bitbucket-token"] },
  { id: "anthropic-api-key", pattern: TOKEN_PATTERNS["anthropic-api-key"] },
  { id: "openai-api-key", pattern: TOKEN_PATTERNS["openai-api-key"] },
  { id: "aws-access-key-id", pattern: TOKEN_PATTERNS["aws-access-key-id"] },
  { id: "aws-secret-access-key", pattern: TOKEN_PATTERNS["aws-secret-access-key"], group: 1 },
  { id: "stripe-secret-key", pattern: TOKEN_PATTERNS["stripe-secret-key"] },
  { id: "slack-token", pattern: TOKEN_PATTERNS["slack-token"] },
  { id: "tailscale-key", pattern: TOKEN_PATTERNS["tailscale-key"] },
  { id: "jwt", pattern: TOKEN_PATTERNS.jwt },
  { id: "google-api-key", pattern: TOKEN_PATTERNS["google-api-key"] },
  { id: "dnssrv-token", pattern: TOKEN_PATTERNS["dnssrv-token"] },
  ...CLOUD_PROVIDER_DECLARATIONS.flatMap((declaration) => declaration.credentials.redaction),
  {
    id: "url-password",
    pattern: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:([^\s/?#@]+)@/gi,
    group: 1,
    validate: (secret) => !isPlaceholder(secret),
  },
  {
    // Yarn's login for a registry (`npmAuthIdent: "name:password"`), which no other rule's words
    // name. In quotes it ends at the one that closes it, else with the line; it may start on the
    // next line.
    id: "npm-auth-ident",
    pattern:
      /npmAuthIdent(?:\\*["'])?[ \t]*[:=][ \t]*(?:[|>][-+\d]*[ \t]*)?(?:\r?\n[ \t]+)?(?:\\*["'])?((?<=["'])(?:(?!\\*["'][ \t]*(?:[,}\]\\#"']|$))[^\r\n])+|(?<!["'])[^\s"'][^\r\n]*)/gm,
    group: 1,
    validate: (secret) => !isPlaceholder(secret) && !/^\$\{\w+(?::?-)?\}$/.test(secret),
  },
  {
    // npm's login for a registry (`_auth=<base64 of name:password>`), which no other rule's words
    // name either: not `_authToken`, nor a longer name (`basic_auth`). Code's own values aren't it.
    id: "npm-auth",
    pattern: /(?<![A-Za-z0-9])_auth(?:\\*["'])?[ \t]*[:=][ \t]*(?:\\*["'])?([^\s"'\\,;&]{8,})/g,
    group: 1,
    validate: (secret) => !LABELLED_FORBIDDEN.test(secret) && !/^[a-z]+$/.test(secret),
  },
  {
    id: "labelled-secret",
    pattern:
      // `(?=(x{0,64}))\1` consumes the rest of the key atomically and with a bound, so long
      // identifier runs cannot cause backtracking or quadratic rescans. A key that ends in `file`,
      // `path`, `dir` or `exists` (`passwordFile`, `token_path`, `SECRET_KEY_FILE`) names where a
      // secret is, not the secret: the short lookbehind after the whole key skips it.
      /(?:token|secret|password|passwd|api_key|apikey|cloudflare_api_token)(?=([A-Za-z0-9_.-]{0,64}))\1(?<!file|path|dir|exists)["']?\s*(?::=|=>|[=:])\s*["']?([^\s"'`,;]+)/gi,
    group: 2,
    validate: (secret) =>
      secret.length >= 12 && !LABELLED_FORBIDDEN.test(secret) && shannonEntropy(secret) >= 3.0,
  },
];

interface CompiledRule {
  rule: RedactionRule;
  /** Copy of the rule's pattern with the `g` and `d` (match indices) flags. */
  pattern: RegExp;
}

function compile(rule: RedactionRule): CompiledRule {
  const flags = new Set([...rule.pattern.flags, "g", "d"]);
  return { rule, pattern: new RegExp(rule.pattern.source, [...flags].join("")) };
}

/** `replacement`, once for each line of `secret` that has text when `keepLines` is set. */
function placeholderFor(secret: string, replacement: string, keepLines: boolean): string {
  return keepLines ? secret.replace(/[^\r\n]+/g, () => replacement) : replacement;
}

function applyRule(text: string, { rule, pattern }: CompiledRule, keepLines: boolean): string {
  const group = rule.group ?? 0;
  pattern.lastIndex = 0;
  const spans: Array<[number, number]> = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (match[0].length === 0) pattern.lastIndex++;
    const secret = match[group];
    const span = match.indices?.[group];
    if (secret === undefined || span === undefined || secret.length === 0) continue;
    if (secret.includes(PLACEHOLDER_PREFIX)) {
      // Part of the value is already masked. Leave it when only separators are left beside the
      // placeholders; otherwise the rest is part of the same secret, so mask the whole value.
      if (!/[A-Za-z0-9]/.test(secret.replace(PLACEHOLDER, ""))) continue;
    } else if (rule.validate && !rule.validate(secret)) {
      continue;
    }
    spans.push(span);
  }
  if (spans.length === 0) return text;
  const replacement = `${PLACEHOLDER_PREFIX}${rule.id}]`;
  let out = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    out +=
      text.slice(cursor, start) + placeholderFor(text.slice(start, end), replacement, keepLines);
    cursor = end;
  }
  return out + text.slice(cursor);
}

// A name stands alone: right after a percent-escape (`%2F%2Fnas`, `user%40nas`), or not right after
// a letter, digit, `_`, `.` or `-` (never inside a longer name) and not right after the start of a
// placeholder (`[REDACTED:nas]`); and not right before a letter, digit, `_` or `-`, nor before `.`
// and a letter, digit or `_` (`portainer.url`) or `:` and a letter or `_` (a port may follow:
// `nas:9443`).
const NAME_BEFORE = `(?:(?<=%[0-9A-Fa-f]{2})|(?<![0-9A-Za-z_.-])(?<!${escapeRegExp(PLACEHOLDER_PREFIX)}))`;
const NAME_AFTER = "(?![0-9A-Za-z_-]|\\.[0-9A-Za-z_]|:[A-Za-z_])";

/**
 * One case-insensitive pattern for `names` and their URL-encoded forms (longest first), or
 * `undefined` for none.
 */
function namesPattern(names: Iterable<string>): RegExp | undefined {
  const all = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name === "") continue;
    all.add(name);
    all.add(encodeURIComponent(name));
  }
  const sorted = [...all].sort((a, b) => b.length - a.length).map(escapeRegExp);
  if (sorted.length === 0) return undefined;
  return new RegExp(`${NAME_BEFORE}(?:${sorted.join("|")})${NAME_AFTER}`, "gi");
}

/**
 * `text` with every one of `names` (and their URL-encoded forms) replaced by `replacement`, longest
 * first, ignoring case and only where a name stands alone (as {@link Redactor.addName} matches
 * it): a host name such as `nas` is replaced in `https://NAS:9443/api`, `host:nas`, `admin@nas` or
 * `%2F%2Fnas`, but never inside `nas.url`, `nas-agent`, `opscrew-shop-nas-tunnel` or `nas.lan`.
 */
export function replaceNames(text: string, names: readonly string[], replacement: string): string {
  const pattern = namesPattern(names);
  return pattern === undefined ? text : text.replace(pattern, () => replacement);
}

export interface RedactorOptions {
  /** Rules to apply. Defaults to `DEFAULT_REDACTION_RULES`. */
  rules?: readonly RedactionRule[];
}

/**
 * Masks secrets in text: registered literal values first (longest first), then pattern rules,
 * then registered names (whole names only). `redact`, `redactLines`, `redactSecrets` and
 * `redactDeep` are bound and can be passed around as plain functions.
 */
export class Redactor {
  private readonly rules: CompiledRule[];
  private readonly literals = new Map<string, string>();
  private sortedLiterals: Array<[string, string]> | undefined;
  /** Registered names, lower-cased, with their placeholder. */
  private readonly names = new Map<string, string>();
  private namePattern: RegExp | null | undefined;

  constructor(options: RedactorOptions = {}) {
    this.rules = (options.rules ?? DEFAULT_REDACTION_RULES).map(compile);
  }

  /**
   * Registers a literal secret (also matched in URL-encoded form). Values shorter than 8 characters
   * are ignored because masking them would corrupt ordinary text.
   */
  addLiteral(value: string, label?: string): void {
    if (value.length < 8) return;
    const replacement = `${PLACEHOLDER_PREFIX}${label ?? "secret"}]`;
    this.literals.set(value, replacement);
    const encoded = encodeURIComponent(value);
    if (encoded !== value) this.literals.set(encoded, replacement);
    this.sortedLiterals = undefined;
  }

  /**
   * Registers a name that is not a secret but must not be shown, such as a host name, masked
   * ignoring case and only where it stands alone (also in URL-encoded form): `nas` is masked in
   * `https://NAS:9443/api`, `host:nas`, `admin@nas` or `user%40nas`, but never inside a longer
   * name or word (`nas.url`,
   * `opscrew-shop-nas-tunnel`, `nas.lan`, a placeholder). Short names count too. Register secrets
   * with {@link addLiteral}: they are masked wherever they appear.
   */
  addName(value: string, label?: string): void {
    const name = value.trim();
    if (name === "") return;
    const replacement = `${PLACEHOLDER_PREFIX}${label ?? "name"}]`;
    this.names.set(name.toLowerCase(), replacement);
    this.namePattern = undefined;
  }

  /** The placeholder of a matched name, also when it matched in URL-encoded form. */
  private nameReplacement(match: string): string {
    const direct = this.names.get(match.toLowerCase());
    if (direct !== undefined) return direct;
    try {
      return (
        this.names.get(decodeURIComponent(match).toLowerCase()) ?? `${PLACEHOLDER_PREFIX}name]`
      );
    } catch {
      return `${PLACEHOLDER_PREFIX}name]`;
    }
  }

  /** Returns `text` with every registered literal, rule match and name replaced by a placeholder. */
  readonly redact = (text: string): string => this.withoutNames(this.mask(text, false));

  /**
   * {@link redact} for a text whose lines are counted, such as a file a part of which is shown: each
   * line of a secret that spans several becomes the placeholder, so the text keeps its lines.
   */
  readonly redactLines = (text: string): string => this.withoutNames(this.mask(text, true));

  /**
   * {@link redact} without the registered names ({@link addName}): only literals and rule matches
   * are masked. For values OpsCrew saves and later runs or parses, such as a start command, where
   * hiding a name (a folder called like the server) would change the value.
   */
  readonly redactSecrets = (text: string): string => this.mask(text, false);

  /** {@link redactDeep} with this redactor. */
  readonly redactDeep = <T>(value: T): T => redactDeep(value, this.redact);

  private mask(text: string, keepLines: boolean): string {
    let out = text;
    for (const [literal, replacement] of this.literalsByLength()) {
      if (!out.includes(literal)) continue;
      out = out.split(literal).join(placeholderFor(literal, replacement, keepLines));
    }
    for (const rule of this.rules) out = applyRule(out, rule, keepLines);
    return out;
  }

  private withoutNames(text: string): string {
    const names = this.namesPattern();
    return names === undefined ? text : text.replace(names, (name) => this.nameReplacement(name));
  }

  private namesPattern(): RegExp | undefined {
    if (this.namePattern === undefined) this.namePattern = namesPattern(this.names.keys()) ?? null;
    return this.namePattern ?? undefined;
  }

  private literalsByLength(): Array<[string, string]> {
    this.sortedLiterals ??= [...this.literals].sort(([a], [b]) => b.length - a.length);
    return this.sortedLiterals;
  }
}

const KEY_LINE_PLACEHOLDER = `${PLACEHOLDER_PREFIX}private-key-line]`;
/** The length of a key file's full lines: PEM and PuTTY 64, OpenSSH 70, older tools 76. */
const KEY_LINE_LENGTHS = new Set([64, 70, 76]);
/** A run of Base64 long enough to be a key's line. */
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;
/**
 * A line with nothing but Base64 after what a tool writes before it (a path and a line number, a
 * diff's sign, `git blame`'s columns, a quote), and nothing but a quote or a comma after it.
 */
const BASE64_LINE = /^(?:.*[:\t)|-])?[ \t]*["'`]?([A-Za-z0-9+/]+={0,2})(?:\\n)?["'`]?[ \t,+;]*\r?$/;
/** A longer line holds more than one line of a key and what a tool writes around it. */
const MAX_KEY_TEXT_LINE = 2_000;
const KEY_END = /-----END[A-Z0-9 ]*PRIVATE KEY-----|Private-MAC:/;

/** How many characters at the start of `run` a diff's signs or the `n` of a `\\n` can be. */
function beforeKey(run: string, previous: string | undefined): number[] {
  if (previous === "\\" && run.startsWith("n")) return [1];
  return run.startsWith("++") ? [0, 1, 2] : run.startsWith("+") ? [0, 1] : [0];
}

const mixedCase = (run: string) => /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/**
 * `text` with the lines of a private key masked where its first line is not there: a part of a file,
 * a search result, a diff's hunk, the end of a log. The key rules of {@link Redactor.redact} start
 * at a key's first line, so use this on their result. It masks Base64 of a key line's length, a line
 * that holds only a long run of it, and the short last line after such a line or before the key's
 * end. A certificate's lines look the same and are masked too. The text keeps its lines. A key's
 * last line shorter than 40 characters with no other line of it beside it can't be told from
 * ordinary text and stays.
 */
export function redactKeyLines(text: string): string {
  if (!KEY_END.test(text) && !/[A-Za-z0-9+/]{40}/.test(text)) return text;
  const lines = text.split("\n");
  /** Where a line's only Base64 starts and ends. */
  const alone = (line: string): [number, number] | undefined => {
    const run = line.length > MAX_KEY_TEXT_LINE ? undefined : BASE64_LINE.exec(line)?.[1];
    if (run === undefined) return undefined;
    const start = line.lastIndexOf(run);
    if (/sha\d{3}-$/.test(line.slice(0, start))) return undefined;
    const before = beforeKey(run, line[start - 1]);
    const skip = before.find((n) => (run.length - n) % 4 === 0) ?? (before.at(-1) as number);
    if (skip === run.length) return undefined;
    return [start + skip, start + run.length];
  };
  const maskAt = (index: number, [start, end]: [number, number]) => {
    const line = lines[index] as string;
    lines[index] = line.slice(0, start) + KEY_LINE_PLACEHOLDER + line.slice(end);
  };
  let afterKeyLine = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const only = alone(line);
    const length = only === undefined ? 0 : only[1] - only[0];
    const long = only !== undefined && length >= 40 && length <= 76 && length % 4 === 0;
    const endsHere = KEY_END.test(lines[i + 1] ?? "");
    if (
      only !== undefined &&
      (afterKeyLine || endsHere || (long && mixedCase(line.slice(...only))))
    ) {
      maskAt(i, only);
      // Only a full line has another one after it.
      afterKeyLine = length >= 64;
      continue;
    }
    const masked = line.replace(BASE64_RUN, (run, offset: number) => {
      const skip = beforeKey(run, line[offset - 1]).find((n) =>
        KEY_LINE_LENGTHS.has(run.length - n),
      );
      if (skip === undefined || !mixedCase(run)) return run;
      return run.slice(0, skip) + KEY_LINE_PLACEHOLDER;
    });
    afterKeyLine = masked !== line;
    lines[i] = masked;
  }
  return lines.join("\n");
}

/** {@link redactKeyLines} on texts that follow each other, such as a log's lines or a patch's. */
export function redactKeyLinesIn(texts: readonly string[]): string[] {
  const lines = redactKeyLines(texts.join("\n")).split("\n");
  let next = 0;
  return texts.map((text) => {
    const start = next;
    next += text.split("\n").length;
    return lines.slice(start, next).join("\n");
  });
}

/**
 * `redactLines` followed by `redact`, for a file a part of which is shown. Without `redactLines`,
 * the default rules mask line by line first, and `redact` then masks the caller's own values.
 */
export function lineRedactor(
  redact: (text: string) => string,
  redactLines: (text: string) => string = new Redactor().redactLines,
): (text: string) => string {
  return (text) => redact(redactLines(text));
}

/**
 * `value` with every string inside arrays and plain objects (recursively) passed through
 * `redact`; other values are kept as they are. Returns `value` itself when nothing changed, and
 * new arrays and objects only where something did. The input is never mutated.
 */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => redactDeep(item, redact));
    return (items.every((item, i) => item === value[i]) ? value : items) as T;
  }
  if (typeof value !== "object" || value === null) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const record = value as Record<string, unknown>;
  const entries = Object.entries(record).map(([key, item]) => [key, redactDeep(item, redact)]);
  return (
    entries.every(([key, item]) => item === record[key as string])
      ? value
      : Object.fromEntries(entries)
  ) as T;
}

/** Masked form for display: first 4 chars + `…(N chars)`; values < 12 chars show only the length. */
export function maskSecret(value: string): string {
  const suffix = `…(${value.length} chars)`;
  return value.length < 12 ? suffix : `${value.slice(0, 4)}${suffix}`;
}

/**
 * Registers the values of secret environment variables ({@link isSecretEnvName}) as literals
 * labelled with the variable name. Values shorter than 8 characters are skipped. Returns the
 * number of variables registered.
 */
export function registerEnvSecrets(
  redactor: Redactor,
  env: Record<string, string | undefined>,
): number {
  let count = 0;
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.length < 8) continue;
    if (!isSecretEnvName(name)) continue;
    redactor.addLiteral(value, name);
    count++;
  }
  return count;
}
