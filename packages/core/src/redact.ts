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
const PLACEHOLDER = /\[REDACTED:[^\][]*\]/g;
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

/** `(?<![…])` at a pattern's start: the characters that make a token right after one a longer one. */
const NOT_AFTER = /^\(\?<!\[([^\]]+)\]\)/;
const HEX = [..."0123456789ABCDEF"];

/** The hex digits `digits` in either letter case, as a character class. */
function hexClass(digits: readonly string[]): string {
  if (digits.length === HEX.length) return "[0-9A-Fa-f]";
  return `[${digits.map((d) => (d < "A" ? d : `${d}${d.toLowerCase()}`)).join("")}]`;
}

/** The two hex digits of every byte that is none of the characters in `within`, as a pattern. */
function hexOfOthers(within: string): string {
  const inside = new RegExp(`[${within}]`);
  const highsOf = new Map<string, string[]>();
  for (const high of HEX) {
    const lows = HEX.filter(
      (low) => !inside.test(String.fromCharCode(Number.parseInt(high + low, 16))),
    );
    if (lows.length === 0) continue;
    const key = hexClass(lows);
    highsOf.set(key, [...(highsOf.get(key) ?? []), high]);
  }
  return [...highsOf].map(([lows, highs]) => `${hexClass(highs)}${lows}`).join("|");
}

/**
 * The written forms (`\n`, `\t`, `\x20`, `\u000a`, `\012`, `%0A`) of a character that isn't one of
 * `within` (the inside of a character class), as a pattern without a capture group, which RE2 takes
 * too. The character counts, not its written form: `%2F` is left out where `within` has the `/`.
 */
export function writtenEscape(within: string): string {
  const other = "\\\\u(?:0[1-9A-Fa-f]|[1-9A-Fa-f][0-9A-Fa-f])[0-9A-Fa-f]{2}";
  // A terminal's colour code, raw or written: it ends in `m`, before the token.
  const colour = "(?:\\x1b|\\\\u001[bB])\\[[0-9;]{0,8}m";
  return `(?:\\\\[nrtbfv0]|\\\\0[0-3][0-7]|(?:\\\\x|\\\\u00|%)(?:${hexOfOthers(within)})|${other}|${colour})`;
}

/**
 * `pattern`, which starts with `(?<![…])`, also right after a written escape
 * ({@link writtenEscape}): in text with its line ends written `\n`, the `n` before a token isn't
 * part of it. A pattern that starts otherwise is returned as it is.
 */
export function afterEscape(pattern: RegExp): RegExp {
  const start = NOT_AFTER.exec(pattern.source);
  if (start === null) return pattern;
  const [behind, within] = start as unknown as [string, string];
  const rest = pattern.source.slice(behind.length);
  return new RegExp(`(?:${behind}|(?<=${writtenEscape(within)}))${rest}`, pattern.flags);
}

/**
 * Patterns for the token families with a recognisable shape, by id: the redactor masks them and
 * the secret scanner reports them. Each has the global flag; `aws-secret-access-key` captures the
 * key in group 1 (the match includes its label). Use them with `matchAll` or `replace`, or copy
 * them (`new RegExp(pattern)`) before calling `exec` or `test`, which keep state in `lastIndex`.
 * Each also finds its token right after a written escape ({@link afterEscape}).
 * A cloud server provider's token patterns are in its declaration's `credentials.redaction`.
 */
export const TOKEN_PATTERNS = {
  "github-token": afterEscape(/(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{36,251}(?![A-Za-z0-9])/g),
  "github-pat": afterEscape(/(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{22,255}/g),
  /** GitLab personal/project/group (`glpat-`), runner (`glrt-`), deploy (`gldt-`), and trigger (`glptt-`) tokens. */
  "gitlab-token": afterEscape(
    /(?<![A-Za-z0-9_-])(?:gl(?:pat|rt|dt)-[A-Za-z0-9_-]{20,}|glptt-[0-9a-f]{40})(?![A-Za-z0-9_-])/g,
  ),
  /**
   * Azure DevOps personal access tokens: "PATs are 84 characters long" with "the fixed `AZDO`
   * signature at positions 76 through 80"
   * (https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate#pat-format).
   * Microsoft Purview's definition (https://learn.microsoft.com/en-us/purview/sit-defn-azure-devops-personal-access-token)
   * names the alphabet (a-z, A-Z, 0-9) and its example has 76 characters, `AZDO`, then 4. A letter
   * or digit beside it means a longer string. The older 52-character form has no signature to
   * match on.
   */
  "azure-devops-token": afterEscape(
    /(?<![A-Za-z0-9])[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}(?![A-Za-z0-9])/g,
  ),
  /**
   * Bitbucket Cloud Repository/Project/Workspace Access Tokens (`ATCTT…`, observed format;
   * Atlassian does not document official token prefixes). Excludes `+` and `/` before the prefix
   * so base64 payloads containing `/ATCTT…` or `+ATCTT…` are not falsely redacted.
   */
  "bitbucket-token": afterEscape(/(?<![A-Za-z0-9_+/-])ATCTT[A-Za-z0-9_=:-]{20,}(?![A-Za-z0-9_-])/g),
  "anthropic-api-key": afterEscape(/(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}/g),
  "openai-api-key": afterEscape(
    /(?<![A-Za-z0-9_-])sk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,}(?![A-Za-z0-9_-]))/g,
  ),
  "aws-access-key-id": afterEscape(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g),
  "aws-secret-access-key":
    /aws_?secret_?access_?key["']?\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])/gi,
  "stripe-secret-key": afterEscape(/(?<![A-Za-z0-9_])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g),
  "slack-token": afterEscape(/(?<![A-Za-z0-9_-])xox[abposr]-[A-Za-z0-9-]{10,}/g),
  /** Tailscale & Headscale auth, API, and OAuth client keys (`tskey-*`, `hskey-*`). */
  "tailscale-key": afterEscape(
    /(?<![A-Za-z0-9_-])(?:tskey-(?:auth|api|client)|hskey-(?:auth|api))-[A-Za-z0-9_-]{16,}/g,
  ),
  jwt: afterEscape(
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  ),
  /**
   * `AIza` and 35 of `[0-9A-Za-z_-]`. A dash beside the key separates it (`x-AIza…`); a letter,
   * digit or `_` means a longer token. After `jwt`, so a JWT holding a key-shaped part is masked
   * whole.
   */
  "google-api-key": afterEscape(/(?<![A-Za-z0-9_])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_])/g),
  /** OpsCrew Managed DNS CLI (`dnssrv_cli_…`) and scoped ACME DNS-01 (`dnssrv_acme_…`) bearer tokens (#187). */
  "dnssrv-token": afterEscape(
    /(?<![A-Za-z0-9_])dnssrv_(?:cli|acme)_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}_[0-9a-fA-F]{64}(?![0-9a-fA-F])/g,
  ),
  /** MongoDB Atlas OAuth 2.0 Service Account secret (`mdb_sa_sk_…`, Feature 114 Wave 4). */
  "mongodb-atlas-sa-secret": afterEscape(
    /(?<![A-Za-z0-9_-])mdb_sa_sk_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  ),
  /** MongoDB Atlas labelled OAuth client secret or API private key (`MONGODB_ATLAS_CLIENT_SECRET=…`). */
  "mongodb-atlas-client-secret":
    /mongodb_atlas_(?:client_secret|private_key)["']?\s*[=:]\s*["']?([^\s"'`,;]{12,})/gi,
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
  // Also right after a letter or digit, as in text with its line ends written `\n`: nothing else has
  // this prefix.
  { id: "age-secret-key", pattern: /AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]{50,}/g },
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
  { id: "mongodb-atlas-sa-secret", pattern: TOKEN_PATTERNS["mongodb-atlas-sa-secret"] },
  {
    id: "mongodb-atlas-client-secret",
    pattern: TOKEN_PATTERNS["mongodb-atlas-client-secret"],
    group: 1,
    validate: (secret) => !isPlaceholder(secret),
  },
  ...CLOUD_PROVIDER_DECLARATIONS.flatMap((declaration) =>
    declaration.credentials.redaction.map((rule) => ({
      ...rule,
      pattern: afterEscape(rule.pattern),
    })),
  ),
  {
    id: "url-password",
    pattern: /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@]*:([^\s/?#@]+)@/gi,
    group: 1,
    validate: (secret) => !isPlaceholder(secret),
  },
  {
    // Yarn's login for a registry (`npmAuthIdent: "name:password"`), which no other rule's words
    // name. In quotes it ends at the one that closes it, else with the line; it may start on the
    // next line. Backslashes before a quote are read once, from the first of them.
    id: "npm-auth-ident",
    pattern:
      /npmAuthIdent(?:\\*["'])?[ \t]*[:=][ \t]*(?:[|>][-+\d]*[ \t]*)?(?:\r?\n[ \t]+)?(?:\\*["'])?((?<=["'])(?:(?!(?<!\\)\\*["'][ \t]*(?:[,}\]\\#"']|$))[^\r\n])+|(?<!["'])[^\s"'][^\r\n]*)/gm,
    group: 1,
    validate: (secret) => !isPlaceholder(secret) && !/^\$\{\w+(?::?-)?\}$/.test(secret),
  },
  {
    // npm's login for a registry (`_auth=<base64 of name:password>`), which no other rule's words
    // name either: not `_authToken`, nor a longer name (`basic_auth`). Code's own values aren't it.
    id: "npm-auth",
    pattern: afterEscape(
      /(?<![A-Za-z0-9])_auth(?:\\*["'])?[ \t]*[:=][ \t]*(?:\\*["'])?([^\s"'\\,;&]{8,})/g,
    ),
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

function applyRule(text: string, { rule, pattern }: CompiledRule): string {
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
    out += text.slice(cursor, start) + replacement;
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
 * then registered names (whole names only). `redact`, `redactSecrets` and `redactDeep` are bound
 * and can be passed around as plain functions. `rules` and `literalsByLength` are for
 * `lineRedactor`, which masks line by line.
 */
export class Redactor {
  readonly rules: readonly CompiledRule[];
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
  readonly redact = (text: string): string => {
    const out = this.redactSecrets(text);
    const names = this.namesPattern();
    return names === undefined ? out : out.replace(names, (name) => this.nameReplacement(name));
  };

  /**
   * {@link redact} without the registered names ({@link addName}): only literals and rule matches
   * are masked. For values OpsCrew saves and later runs or parses, such as a start command, where
   * hiding a name (a folder called like the server) would change the value.
   */
  readonly redactSecrets = (text: string): string => {
    let out = text;
    for (const [literal, replacement] of this.literalsByLength()) {
      if (out.includes(literal)) out = out.split(literal).join(replacement);
    }
    for (const rule of this.rules) out = applyRule(out, rule);
    return out;
  };

  /** {@link redactDeep} with this redactor. */
  readonly redactDeep = <T>(value: T): T => redactDeep(value, this.redact);

  private namesPattern(): RegExp | undefined {
    if (this.namePattern === undefined) this.namePattern = namesPattern(this.names.keys()) ?? null;
    return this.namePattern ?? undefined;
  }

  literalsByLength(): Array<[string, string]> {
    this.sortedLiterals ??= [...this.literals].sort(([a], [b]) => b.length - a.length);
    return this.sortedLiterals;
  }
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
