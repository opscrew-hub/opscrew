import type { Finding, ScanContext, Scanner, Severity } from "@opscrew/contracts";
import {
  ENCRYPTION_TOOLS,
  type EncryptedFile,
  encryptedFile,
  isEncryptedValue,
  maskSecret,
  type PlainValue,
  shannonEntropy,
  shownValueName,
  TOKEN_PATTERNS,
} from "@opscrew/core";
import { GIT_PLATFORMS } from "@opscrew/git-platforms";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { discoverSupabaseCandidates } from "../scan/candidates";
import { encryptedSpans, type Span } from "../scan/encrypted";
import { createFinding } from "../scan/finding";
import {
  BINARY_EXTENSION,
  basename,
  isEnvFile,
  isPlaceholderValue,
  lineLocator,
  MAX_LINE_LENGTH,
  mapConcurrent,
  plainText,
  readText,
  splitLines,
} from "../scan/text";
import { untrackedFiles } from "../scan/untracked";
import { holdsNpmToken, isNpmSettingsFile, npmTokens, npmTokenVariable } from "./npm-settings";
import { scanSupabaseKeys } from "./supabase";

const SOURCE = "opscrew-secrets";

const ROTATE =
  "Revoke or rotate it now, remove it from the code and load it from an environment variable or " +
  "a secret store instead. Deleting the line is not enough once it was committed: the value stays " +
  "in git history, so treat it as leaked.";

/**
 * A token family with a recognisable shape (spec 000 FR-007); the shapes the redactor also masks
 * come from core's {@link TOKEN_PATTERNS}. Supabase `service_role` JWTs and `sb_secret_` keys are
 * checked by the Supabase scanner when applicable, or delegated to `scanSupabaseKeys` below when
 * the Supabase scanner skips as not applicable.
 */
interface TokenRule {
  id: string;
  title: string;
  severity: Severity | ((secret: string) => Severity);
  pattern: RegExp;
  /** Capture group holding the secret (default: whole match). */
  group?: number;
  /** Shortest value that can be real. */
  minLength?: number;
  validate?(secret: string, match: RegExpExecArray): boolean;
  description: string;
}

const DEV_PASSWORDS = new Set([
  "password",
  "postgres",
  "secret",
  "root",
  "admin",
  "pass",
  "test",
  "mysql",
  "redis",
  "user",
  "guest",
]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

const TOKEN_RULES: readonly TokenRule[] = [
  // The git platforms' token formats, from their definitions (Feature 042).
  ...GIT_PLATFORMS.flatMap((platform) => platform.credentials.tokenRules),
  {
    id: "anthropic-api-key",
    title: "Anthropic API key",
    severity: "critical",
    pattern: TOKEN_PATTERNS["anthropic-api-key"],
    description:
      "An Anthropic API key is written in this file. Anyone who can read it can spend on your account.",
  },
  {
    id: "openai-api-key",
    title: "OpenAI API key",
    severity: "critical",
    pattern: TOKEN_PATTERNS["openai-api-key"],
    description:
      "An OpenAI API key is written in this file. Anyone who can read it can spend on your account.",
  },
  {
    id: "aws-access-key-id",
    title: "AWS access key id",
    severity: "high",
    pattern: TOKEN_PATTERNS["aws-access-key-id"],
    description:
      "An AWS access key id is written in this file. It is usually stored next to its secret key, which together give access to your AWS account.",
  },
  {
    id: "aws-secret-access-key",
    title: "AWS secret access key",
    severity: "critical",
    pattern: TOKEN_PATTERNS["aws-secret-access-key"],
    group: 1,
    description:
      "An AWS secret access key is written in this file. It gives access to your AWS account.",
  },
  {
    id: "stripe-secret-key",
    title: "Stripe secret key",
    severity: (secret) => (secret.includes("_live_") ? "critical" : "medium"),
    pattern: TOKEN_PATTERNS["stripe-secret-key"],
    description:
      "A Stripe secret or restricted key is written in this file. Live keys can create charges and refunds and read customer data.",
  },
  {
    id: "slack-token",
    title: "Slack token",
    severity: "critical",
    pattern: TOKEN_PATTERNS["slack-token"],
    description:
      "A Slack token is written in this file. It can read or post messages in your workspace.",
  },
  {
    id: "dnssrv-token",
    title: "OpsCrew Managed DNS token",
    severity: "critical",
    pattern: TOKEN_PATTERNS["dnssrv-token"],
    description:
      "An OpsCrew Managed DNS token is written in this file: a CLI token (dnssrv_cli_…) can change the zone's records, an ACME token (dnssrv_acme_…) can get certificates for its names. It belongs only in OPSCREW_DNSSRV_TOKEN, in a CI secret, or (for the ACME token) in the server's root-only env file.",
  },
  {
    id: "google-api-key",
    title: "Google API key",
    severity: "medium",
    pattern: TOKEN_PATTERNS["google-api-key"],
    description:
      "A Google API key is written in this file. Firebase web keys are public by design, but unrestricted keys can be abused for paid Google APIs.",
  },
  {
    id: "url-credentials",
    title: "Password in a connection URL",
    severity: "high",
    pattern:
      /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s:/?#@'"`]*:([^\s/?#@'"`]+)@([^\s/?#:'"`]+)/gi,
    group: 1,
    minLength: 6,
    validate: (secret, match) =>
      !DEV_PASSWORDS.has(secret.toLowerCase()) &&
      !LOCAL_HOSTS.has((match[2] ?? "").toLowerCase()) &&
      !/[{}$%]/.test(secret),
    description: "A connection URL in this file contains a password.",
  },
  {
    id: "cloudflare-api-token",
    title: "Cloudflare API token",
    severity: "critical",
    pattern:
      /(?:cloudflare|(?<![A-Za-z0-9])cf)_?api_?token["']?\s*(?::=|=>|[=:])\s*["']?([A-Za-z0-9_-]{40})(?![A-Za-z0-9_-])/gi,
    group: 1,
    description:
      "A Cloudflare API token is written in this file. Depending on its scope it can change your DNS, TLS and firewall settings.",
  },
  {
    id: "age-private-key",
    title: "age private key",
    severity: "critical",
    pattern: /(?<![A-Za-z0-9_])AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]{50,}/g,
    description:
      "An age private key is written in this file. It opens every file encrypted to it, in this repository and its history.",
  },
  {
    id: "dotenvx-private-key",
    title: "dotenvx private key",
    severity: "critical",
    pattern: /DOTENV_PRIVATE_KEY\w*["']?\s*[=:]\s*["']?([0-9a-f]{64})(?![0-9a-f])/gi,
    group: 1,
    description:
      "A dotenvx private key is written in this file. It opens the .env file it belongs to, in this repository and its history.",
  },
  // The cloud server providers' token formats, from their definitions (ADR 0029).
  ...CLOUD_PROVIDERS.flatMap((provider) => provider.credentials.tokenRules),
];

/** Names that suggest the assigned value is a secret. */
const SECRET_NAME =
  /secret|token|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|signing[_-]?key|encryption[_-]?key|credential/i;
/** Names that contain a secret marker but describe metadata, not the secret itself. */
const NON_SECRET_NAME_SUFFIX =
  /(?:url|uri|path|file|dir|name|type|field|length|len|min|max|ttl|expiry|expires|expiresat|endpoint|header|prefix|label|hint|placeholder|regex|pattern|count|id|ids|enabled|required|limit|timeout|policy|hash|salt|rounds|key_?id|env|var)$/i;
/** `name = value`, `name: value`, `"name": "value"`, `name := value`, `name => value`. */
const ASSIGNMENT =
  /(?<![A-Za-z0-9_$])(["']?)([A-Za-z_][A-Za-z0-9_.-]{0,80})\1\s*(?::=|=>|=(?!=)|:)\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`|([^\s"'`,;]+))/g;
const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const SUPABASE_SECRET_KEY = /^sb_secret_/;
const GENERIC_MIN_LENGTH = 12;
const GENERIC_MIN_ENTROPY = 3.0;

const PEM_BLOCK =
  /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----([\s\S]{0,20000}?)-----END \1PRIVATE KEY\2-----/g;
/** Binary key stores that cannot be inspected as text. */
const KEY_CONTAINER = /\.(?:p12|pfx)$/i;

const SKIPPED_FILES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "go.sum",
]);
const DOC_EXTENSION = /\.(?:md|mdx|markdown|rst|txt|adoc)$/i;

function hasCharacterMix(value: string): boolean {
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((pattern) => pattern.test(value)).length;
  return classes >= 2;
}

/** True when a value assigned to a secret-like name looks like a real secret. */
function isGenericSecret(value: string, quoted: boolean, envFile: boolean): boolean {
  if (isPlaceholderValue(value, GENERIC_MIN_LENGTH)) return false;
  if (/[\s(){}$<>]/.test(value)) return false;
  if (!quoted && /[.[\]]/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(?:\.{0,2}\/|~\/)/.test(value)) return false;
  // JWTs and Supabase `sb_secret_` keys are the Supabase scanner's (it reports them with context).
  if (JWT_SHAPE.test(value) || SUPABASE_SECRET_KEY.test(value)) return false;
  if (!quoted && !envFile && /^[A-Za-z_][A-Za-z_]*$/.test(value)) return false;
  if (!hasCharacterMix(value)) return false;
  return shannonEntropy(value) >= GENERIC_MIN_ENTROPY && looksRandom(value);
}

/** `Name/1.0`, `Name/v2.13.105`: a product token such as a user agent. */
const PRODUCT_TOKEN = /^[A-Za-z][A-Za-z0-9._-]*\/v?\d+(?:\.\d+)*$/;
/** A value's parts: an acronym, a capitalised or lowercase word, or a run of digits. */
const VALUE_PART = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g;
/**
 * A part that reads as a word: four or more letters, at least a quarter of them vowels (random
 * letters have fewer), so a random 16-character value passes as words well under 1% of the time.
 */
const isWordPart = (part: string) =>
  /^[a-z]{4,}$/i.test(part) && (part.match(/[aeiouy]/gi) ?? []).length * 4 >= part.length;
/** Share of a value's letters and digits in word parts at or above which it is not random. */
const MAX_WORD_SHARE = 0.75;

/**
 * False for values made of words (`CorrectHorseBatteryStaple9`, `self::AUTH_METHODS`) and product
 * tokens (`Name/1.0`), which a high entropy alone does not tell from a random secret.
 */
function looksRandom(value: string): boolean {
  if (PRODUCT_TOKEN.test(value)) return false;
  const parts = value.match(VALUE_PART) ?? [];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const words = parts.filter(isWordPart);
  const inWords = words.reduce((sum, part) => sum + part.length, 0);
  return total > 0 && inWords / total < MAX_WORD_SHARE;
}

const overlaps = (spans: readonly Span[], span: Span) =>
  spans.some((other) => span.start < other.end && other.start < span.end);
const isInside = (spans: readonly Span[], span: Span) =>
  spans.some((other) => span.start >= other.start && span.end <= other.end);

function tokenFinding(rule: TokenRule, file: string, line: number, secret: string): Finding {
  const severity = typeof rule.severity === "function" ? rule.severity(secret) : rule.severity;
  return createFinding({
    ruleId: `secrets/${rule.id}`,
    title: `${rule.title} in source`,
    severity,
    category: "secret",
    file,
    line,
    evidence: maskSecret(secret),
    description: rule.description,
    remediation: ROTATE,
    source: SOURCE,
    rawMatch: secret,
  });
}

/** Token families and generic assignments, line by line (minified lines are skipped). */
function scanLines(file: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const envFile = isEnvFile(file);
  const docs = DOC_EXTENSION.test(file);
  const lines = splitLines(text);
  for (const [index, lineText] of lines.entries()) {
    if (lineText.length > MAX_LINE_LENGTH || lineText.length < 8) continue;
    const line = index + 1;
    const spans: Span[] = [];
    const encrypted = encryptedSpans(lineText);
    for (const rule of TOKEN_RULES) {
      const pattern = new RegExp(rule.pattern.source, rule.pattern.flags);
      for (let match = pattern.exec(lineText); match !== null; match = pattern.exec(lineText)) {
        const secret = match[rule.group ?? 0];
        if (!secret) continue;
        const start = match.index + match[0].lastIndexOf(secret);
        const span = { start, end: start + secret.length };
        if (overlaps(spans, span) || isInside(encrypted, span)) continue;
        if (isPlaceholderValue(secret, rule.minLength ?? 1)) continue;
        if (rule.validate && !rule.validate(secret, match)) continue;
        spans.push(span);
        findings.push(tokenFinding(rule, file, line, secret));
      }
    }
    if (docs) continue;
    for (const match of lineText.matchAll(ASSIGNMENT)) {
      const name = match[2] ?? "";
      if (!SECRET_NAME.test(name) || NON_SECRET_NAME_SUFFIX.test(name)) continue;
      const quotedValue = match[3] ?? match[4] ?? match[5];
      const value = quotedValue ?? match[6] ?? "";
      if (!isGenericSecret(value, quotedValue !== undefined, envFile)) continue;
      const start = (match.index ?? 0) + match[0].lastIndexOf(value);
      const span = { start, end: start + value.length };
      if (overlaps(spans, span) || isInside(encrypted, span)) continue;
      spans.push(span);
      findings.push(
        createFinding({
          ruleId: "secrets/generic-high-entropy",
          title: `Hard-coded secret in "${name}"`,
          severity: "high",
          category: "secret",
          file,
          line,
          evidence: `${name}=${maskSecret(value)}`,
          description: `A random-looking value is assigned to "${name}", which looks like a password, token or key written directly in the file.`,
          remediation: ROTATE,
          source: SOURCE,
          rawMatch: value,
        }),
      );
    }
  }
  return findings;
}

function npmTokenFinding(file: string, line: number, secret: string, untracked: boolean): Finding {
  return createFinding({
    ruleId: "secrets/npm-registry-token",
    title: `Package registry token in ${basename(file)}`,
    severity: "high",
    category: "secret",
    file,
    line,
    evidence: maskSecret(secret),
    description: untracked
      ? `${file} holds a package registry's token. Git doesn't track the file: unless it was committed before, the token is only on this computer, and an image built from the repository doesn't have it.`
      : `${file} holds a package registry's token. Anyone with a copy of the repository, or of an image built with the file in it, can use it to read your private packages, and to publish when the token may.`,
    remediation: `${
      untracked
        ? `Add ${file} to .gitignore, so the token is never committed. If it was committed before, revoke the token at the registry and make a new one.`
        : "Revoke the token at the registry and make a new one."
    } In ${file} read it from a variable (${npmTokenVariable(file)}), and give the build its value as a secret: NPM_TOKEN with secret: true and buildSecret: true in opscrew/plan.yaml, mounted in the install step of your own Dockerfile (RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN npm ci); OpsCrew's own Dockerfile for a Ruby or JavaScript runtime already mounts it there.`,
    source: SOURCE,
    rawMatch: secret,
  });
}

/** PEM private-key blocks anywhere in the text (also inside long or JSON-escaped lines). */
function scanPrivateKeys(file: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const lineAt = lineLocator(text);
  for (const match of text.matchAll(PEM_BLOCK)) {
    const body = (match[3] ?? "").replace(/\\[nr]/g, "").replace(/^[A-Za-z-]+:.*$/gm, "");
    const base64 = body.replace(/[^A-Za-z0-9+/=]/g, "");
    if (base64.length < 64 || isPlaceholderValue(base64)) continue;
    const block = match[0];
    const kind = (match[1] ?? "").trim();
    // Passphrase-protected keys (PKCS#8 `ENCRYPTED` or legacy `Proc-Type: 4,ENCRYPTED`) still leak,
    // but cannot be used without the passphrase.
    const encrypted = kind === "ENCRYPTED" || /Proc-Type:\s*4,ENCRYPTED/.test(match[3] ?? "");
    findings.push(
      createFinding({
        ruleId: "secrets/private-key",
        title: `${kind && kind !== "ENCRYPTED" ? `${kind} private key` : "Private key"} in source`,
        severity: encrypted ? "high" : "critical",
        category: "secret",
        file,
        line: lineAt(match.index),
        evidence: maskSecret(block),
        description:
          "A private key is stored in this file. Anyone with a copy can impersonate the server, user or service it belongs to.",
        remediation: `${ROTATE} Generate a new key pair and replace the public key wherever the old one was trusted.`,
        source: SOURCE,
        rawMatch: block,
      }),
    );
  }
  return findings;
}

interface EnvAssignment {
  name: string;
  line: number;
}

/** Variables in a dotenv file that have a real value: no placeholder, and not encrypted. */
function envAssignments(text: string): EnvAssignment[] {
  const assignments: EnvAssignment[] = [];
  for (const [index, lineText] of splitLines(text).entries()) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lineText);
    if (!match) continue;
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.length >= 2) {
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    if (value === "" || isPlaceholderValue(value) || isEncryptedValue(value)) continue;
    assignments.push({ name: match[1] ?? "", line: index + 1 });
  }
  return assignments;
}

function envFinding(context: ScanContext, file: string, text: string): Finding | undefined {
  const assignments = envAssignments(text);
  const first = assignments[0];
  if (!first) return undefined;
  const names = assignments.map((assignment) => assignment.name);
  const shown = names.slice(0, 5).join(", ");
  const evidence = names.length > 5 ? `${shown} (+${names.length - 5} more)` : shown;
  const count = `${assignments.length} value${assignments.length === 1 ? "" : "s"}`;
  const tracked = context.gitTracked?.has(file) === true;
  return createFinding({
    ruleId: tracked ? "secrets/committed-env" : "secrets/env-not-ignored",
    title: tracked ? `Committed .env file with ${count}` : `.env file with ${count} is not ignored`,
    severity: tracked ? "critical" : "high",
    category: "secret",
    file,
    line: first.line,
    evidence,
    description: tracked
      ? `"${basename(file)}" is committed to git and sets ${evidence}. Everyone with access to the repository, its forks and its history can read these values.`
      : `"${basename(file)}" sets ${evidence} and is not listed in .gitignore, so the next "git add ." will commit it.`,
    remediation: tracked
      ? `Rotate every secret in the file, then stop tracking it: "git rm --cached ${file}", add ".env*" (with "!.env.example") to .gitignore and commit. The old values stay in git history, so rotation is required.`
      : `Add ".env*" (with "!.env.example") to .gitignore and keep only variable names in a committed .env.example.`,
    source: SOURCE,
    rawMatch: `${file}\n${names.join("\n")}`,
  });
}

/** A plain value in an encrypted file, which was never encrypted. */
const PLAIN_RULE = "secrets/plain-in-encrypted-file";
/** One the file leaves plain on purpose, although it looks like a secret: a guess. */
const PLAIN_ON_PURPOSE_RULE = "secrets/plain-on-purpose-in-encrypted-file";

/** What SOPS and dotenvx call a value they leave plain on purpose, at the end of its name. */
const PLAIN_MARK = /_(?:PLAIN|unencrypted)$/;

/**
 * Whether a plain value doesn't belong in an encrypted file: every one the file doesn't leave plain
 * on purpose, and one it does when its name or the value looks like a secret (116 D2).
 */
function isMisplaced({ name, value, onPurpose }: PlainValue): boolean {
  if (!onPurpose) return true;
  if (isPlaceholderValue(value)) return false;
  const own = name.replace(PLAIN_MARK, "");
  return (
    (SECRET_NAME.test(own) && !NON_SECRET_NAME_SUFFIX.test(own)) ||
    isGenericSecret(value, true, true)
  );
}

/** An encrypted file whose setting for plain values OpsCrew can't read, with no plain value in it. */
function unreadSettingFinding(file: string, tool: string, setting: string): Finding {
  return createFinding({
    ruleId: PLAIN_ON_PURPOSE_RULE,
    title: `OpsCrew can't tell what ${tool} leaves plain in this file: ${setting}`,
    severity: "medium",
    category: "secret",
    file,
    evidence: setting,
    description: `"${basename(file)}" says in ${setting} which values stay plain. The pattern there isn't valid, takes too long, or is written in a way OpsCrew doesn't read. No value is plain now, but one added later could be.`,
    remediation: `Write ${setting} as a short pattern, such as \`^(data|stringData)$\`, in .sops.yaml, then encrypt the file again. Or list the file in opscrew/scan.yaml.`,
    source: SOURCE,
    rawMatch: `${file}\n${setting}`,
  });
}

function plainFinding(file: string, encrypted: EncryptedFile): Finding | undefined {
  const plain = encrypted.plain.filter(isMisplaced);
  const { unread } = encrypted;
  const first = plain[0];
  const { readable } = ENCRYPTION_TOOLS[encrypted.tool];
  // A file whose whole content is encrypted has no plain value.
  if (first === undefined || readable === undefined) {
    return unread === undefined ? undefined : unreadSettingFinding(file, encrypted.tool, unread);
  }
  const names = [
    ...new Set(
      plain.map(({ name, line }) => (name === "" ? `line ${line}` : `"${shownValueName(name)}"`)),
    ),
  ];
  const shown = names.slice(0, 5).join(", ");
  const evidence = names.length > 5 ? `${shown} (+${names.length - 5} more)` : shown;
  // With a setting OpsCrew can't read, any of them may be: then only the user can tell.
  const onPurpose = unread !== undefined || plain.every((value) => value.onPurpose);
  return createFinding({
    ruleId: onPurpose ? PLAIN_ON_PURPOSE_RULE : PLAIN_RULE,
    title: `Plain text in a file encrypted with ${encrypted.tool}: ${evidence}`,
    severity: "high",
    category: "secret",
    file,
    line: first.line,
    evidence,
    description: `"${basename(file)}" is encrypted with ${encrypted.tool}, but ${evidence} can be read by anyone who has the file.${unread === undefined ? "" : ` OpsCrew can't read the file's ${unread} setting, so it can't tell which of them are plain on purpose.`}`,
    remediation: `Change each value that is a secret at its service, then ${readable.encryptPlain("<file>")}. A setting anyone may read can stay plain: give it a name that ${encrypted.tool} leaves plain on purpose (\`${readable.plainSuffix}\` at its end).${onPurpose ? " If none of these is a secret, list the file in opscrew/scan.yaml." : ""}`,
    source: SOURCE,
    rawMatch: `${file}\n${names.join("\n")}`,
  });
}

/**
 * Files to inspect: the project's files, those of editors' and coding agents' folders, and committed
 * dotenv and package registry settings files hidden by `.gitignore`.
 */
function filesToScan(context: ScanContext): string[] {
  const files = new Set([...context.files, ...(context.toolFiles ?? [])]);
  for (const file of context.gitTracked ?? []) {
    if (isEnvFile(file) || isNpmSettingsFile(file)) files.add(file);
  }
  return [...files].sort();
}

function keyStoreFinding(file: string): Finding {
  return createFinding({
    ruleId: "secrets/private-key",
    title: "Private key store in the repository",
    severity: "high",
    category: "secret",
    file,
    evidence: basename(file),
    description:
      "A PKCS#12 key store (certificate plus private key) is stored in the repository. Even password-protected stores can be brute-forced offline.",
    remediation: `Remove "${file}" from the repository, keep it in a secret store, and reissue the certificate if the file was ever committed.`,
    source: SOURCE,
    rawMatch: file,
  });
}

/**
 * The private keys, registry tokens and other secrets of `text`'s lines, for a file named `file`,
 * and the plain values of one that is `encrypted`.
 */
function scanText(
  file: string,
  text: string,
  encrypted: EncryptedFile | undefined,
  untracked = false,
): Finding[] {
  const plain = encrypted === undefined ? undefined : plainFinding(file, encrypted);
  const tokens = isNpmSettingsFile(file) ? npmTokens(file, text) : [];
  const lineFindings = scanLines(file, text);
  const guess = (finding: Finding) => finding.ruleId === "secrets/generic-high-entropy";
  const tokenLines = new Set(tokens.map((token) => token.line));
  const known = new Set(lineFindings.filter((found) => !guess(found)).map(({ line }) => line));
  return [
    ...(plain === undefined ? [] : [plain]),
    ...scanPrivateKeys(file, text),
    // One finding for a token's line: a known token's own (a GitHub token's), with its severity,
    // else the registry's; never the generic guess beside it.
    ...tokens
      .filter(({ line }) => !known.has(line))
      .map(({ line, secret }) => npmTokenFinding(file, line, secret, untracked)),
    ...lineFindings.filter(
      (found) => !(guess(found) && found.line !== undefined && tokenLines.has(found.line)),
    ),
  ];
}

/**
 * Whether the rules can't read `text`, the content of a file named `file`, because it is binary. A
 * key store isn't one of these: it is a finding by its name.
 */
export function isUncheckedBinary(file: string, text: string): boolean {
  const name = basename(file);
  return (
    !KEY_CONTAINER.test(name) && (BINARY_EXTENSION.test(name) || plainText(text) === undefined)
  );
}

/**
 * The secrets in `text`, the content of a file named `file` that need not be on disk, such as an
 * old version in a Git history. The same rules and skipped files as {@link createSecretsScanner},
 * without what it says about dotenv files as a whole.
 */
export function findSecrets(file: string, raw: string): Finding[] {
  const name = basename(file);
  if (SKIPPED_FILES.has(name)) return [];
  if (KEY_CONTAINER.test(name)) return [keyStoreFinding(file)];
  const text = BINARY_EXTENSION.test(name) ? undefined : plainText(raw);
  if (text === undefined) return [];
  const shape = { packages: new Map(), nextPackages: new Set<string>(), usesSupabase: false };
  return [
    ...scanText(file, text, encryptedFile(file, text)),
    ...scanSupabaseKeys(file, text, shape, true, SOURCE),
  ];
}

async function scanFile(
  context: ScanContext,
  file: string,
  supabaseShape?: Parameters<typeof scanSupabaseKeys>[2],
): Promise<Finding[]> {
  const name = basename(file);
  if (SKIPPED_FILES.has(name)) return [];
  if (KEY_CONTAINER.test(name)) return [keyStoreFinding(file)];
  if (BINARY_EXTENSION.test(name)) return [];
  const text = await readText(context, file);
  if (text === undefined) return [];
  const tracked = context.gitTracked?.has(file) === true;
  // Git must name the file as untracked: one of another repository inside this one (a submodule's)
  // isn't among those this repository tracks either, and is in every copy.
  const untracked =
    !tracked &&
    context.gitTracked !== undefined &&
    isNpmSettingsFile(file) &&
    holdsNpmToken(file, text) &&
    (await untrackedFiles(context.runner, context.rootDir, [file])).length > 0;
  const encrypted = encryptedFile(file, text);
  // An encrypted dotenv file is meant to be committed; its plain values have their own finding. A
  // damaged one may never have been encrypted, so it is reported as any other.
  const env =
    isEnvFile(file) && (encrypted === undefined || encrypted.damage !== undefined)
      ? envFinding(context, file, text)
      : undefined;
  return [
    ...scanText(file, text, env === undefined ? encrypted : undefined, untracked),
    ...(supabaseShape === undefined
      ? []
      : scanSupabaseKeys(file, text, supabaseShape, tracked, SOURCE)),
    ...(env === undefined ? [] : [env]),
  ];
}

const READ_CONCURRENCY = 16;

/**
 * Built-in secret scanner (`opscrew-secrets`): FR-007 token families (GitHub, Anthropic, OpenAI,
 * AWS, Stripe, Slack, Google, labelled Cloudflare tokens, the cloud server providers' tokens, URL passwords), generic
 * high-entropy values assigned to secret-like names, npm and Yarn registry tokens, PEM, age and
 * dotenvx private keys and key stores, plain values in files that are otherwise encrypted, and dotenv
 * files with values (git-tracked → critical `secrets/committed-env`; present but not ignored → high
 * `secrets/env-not-ignored`). When `opscrew-supabase` skips as not applicable, this scanner also
 * runs `scanSupabaseKeys` so leaked `service_role` JWTs and `sb_secret_` keys are still caught with
 * full client/server classification; so it does for the files of editors' and coding agents' folders. Evidence is always masked with `maskSecret`.
 */
export function createSecretsScanner(): Scanner {
  return {
    id: SOURCE,
    kind: "builtin",
    isAvailable: async () => true,
    async scan(context) {
      const supabase = await discoverSupabaseCandidates(context);
      const supabaseShape = {
        packages: supabase.packages,
        nextPackages: supabase.nextPackages,
        usesSupabase: supabase.usesSupabase,
      };
      // `opscrew-supabase` reads only the app's own files.
      const toolFiles = new Set(context.toolFiles);
      const results = await mapConcurrent(filesToScan(context), READ_CONCURRENCY, (file) =>
        scanFile(
          context,
          file,
          supabase.applicable && !toolFiles.has(file) ? undefined : supabaseShape,
        ),
      );
      return results.flat();
    },
  };
}
