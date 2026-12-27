/**
 * Environment-variable reference extraction and classification. Only variable names are ever
 * collected; values (including those in `.env.example`) are never kept.
 */
import { CLIENT_ENV_PREFIXES } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { basenameRel } from "./paths";

const SECRET_MARKERS = [
  "SECRET",
  "TOKEN",
  "PASSWORD",
  "PASSWD",
  "PRIVATE",
  "CREDENTIAL",
  "API_KEY",
  "DSN",
  "DATABASE_URL",
  "DATABASE_URI",
  "SERVICE_ROLE",
] as const;

/** Markers that make a client-exposed name dangerous (a secret shipped to browsers). */
const CLIENT_SECRET_MARKERS = [
  "SECRET",
  "SERVICE_ROLE",
  "PRIVATE",
  "PASSWORD",
  "RESTRICTED_KEY",
] as const;

/**
 * Providers whose API keys and tokens are always secret: anyone who reads them from the browser
 * can spend the owner's money or act as the owner. Providers with keys that are public by design
 * (Firebase web keys, Google Maps, Supabase anon, Stripe publishable, PostHog, Segment, Mapbox,
 * Algolia search) are deliberately absent.
 */
const SECRET_KEY_PROVIDERS = new Set([
  // AI and speech APIs
  "OPENAI",
  "ANTHROPIC",
  "CLAUDE",
  "GEMINI",
  "GROQ",
  "MISTRAL",
  "COHERE",
  "DEEPSEEK",
  "OPENROUTER",
  "PERPLEXITY",
  "REPLICATE",
  "TOGETHER",
  "FIREWORKS",
  "XAI",
  "HF",
  "HUGGINGFACE",
  "ELEVENLABS",
  "DEEPGRAM",
  "ASSEMBLYAI",
  // Cloud, code hosting and infrastructure
  "AWS",
  "GITHUB",
  "GITLAB",
  // The cloud server providers' prefixes, from their definitions (ADR 0029).
  ...CLOUD_PROVIDERS.flatMap((provider) => provider.credentials.envPrefixes),
  "CLOUDFLARE",
  "VERCEL",
  "NETLIFY",
  // Messaging and email
  "SLACK",
  "DISCORD",
  "TELEGRAM",
  "TWILIO",
  "SENDGRID",
  "RESEND",
  "MAILGUN",
  "POSTMARK",
  "BREVO",
  "MAILCHIMP",
  // Data services with secret API keys
  "AIRTABLE",
  "NOTION",
  "PINECONE",
]);
/**
 * Providers with secret keys besides ones that are public by design: a server's variable that names
 * several of their keys (`STRIPE_KEYS`) holds secrets, unless its name says that they are public.
 */
const MIXED_KEY_PROVIDERS = new Set(["STRIPE"]);
/** Final name segments that hold a key or token. */
const KEY_SEGMENTS = new Set(["KEY", "APIKEY", "TOKEN"]);
/** Segments that mark a key as public by design (Turnstile/reCAPTCHA site keys, publishable keys). */
const PUBLIC_KEY_SEGMENTS = new Set(["PUBLIC", "PUBLISHABLE", "ANON", "SITE"]);
/**
 * Preceding segments that turn a plural `*_KEYS` name into a secret key ring (such as Koa/Strapi's
 * `APP_KEYS`, Laravel's `APP_PREVIOUS_KEYS`, `SIGNING_KEYS` or `ENCRYPTION_KEYS`), without flagging
 * non-secret settings such as `DB_FOREIGN_KEYS`, `ALLOWED_KEYS`, `CACHE_KEYS` or `INDEX_KEYS`.
 */
const SECRET_KEY_RING_SEGMENTS = new Set([
  "APP",
  "AUTH",
  "CIPHER",
  "COOKIE",
  "CRYPTO",
  "DECRYPTION",
  "ENCRYPTION",
  "HMAC",
  "JWT",
  "MASTER",
  "SESSION",
  "SIGNING",
  "WEBHOOK",
]);
/** Rotation qualifiers allowed between a key-ring segment and `KEYS` (e.g. `APP_PREVIOUS_KEYS`). */
const KEY_RING_ROTATION_SEGMENTS = new Set(["PREVIOUS", "OLD", "FALLBACK", "ROTATION", "LEGACY"]);

/** Whether several keys named after `segment` are secret: what they are for, or whose they are. */
const namesSecretKeys = (segment: string): boolean =>
  SECRET_KEY_RING_SEGMENTS.has(segment) ||
  SECRET_KEY_PROVIDERS.has(segment) ||
  MIXED_KEY_PROVIDERS.has(segment);

/**
 * True when `segments` names a plural secret key ring rather than a non-secret `*_KEYS` setting.
 * (`API_KEYS` and `*_API_KEYS` are already matched earlier via `SECRET_MARKERS`'s `"API_KEY"`.)
 */
function isSecretKeyRing(segments: readonly string[]): boolean {
  const last = segments[segments.length - 1];
  if (last === "APIKEYS") return true;
  if (last !== "KEYS" || segments.length < 2) return false;
  const before = segments[segments.length - 2];
  if (before === undefined) return false;
  if (namesSecretKeys(before)) return true;
  const earlier = segments[segments.length - 3];
  return (
    KEY_RING_ROTATION_SEGMENTS.has(before) && earlier !== undefined && namesSecretKeys(earlier)
  );
}

/** Names never reported: set by every runtime, or Vite built-ins on `import.meta.env`. */
const IGNORED_NAMES = new Set(["NODE_ENV", "MODE", "DEV", "PROD", "SSR", "BASE_URL"]);

/** True when bundlers expose the variable to browser code. */
export function isClientExposed(name: string): boolean {
  const upper = name.toUpperCase();
  return CLIENT_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * True for a client-exposed name that holds a secret: it contains `SECRET`, `SERVICE_ROLE`,
 * `PRIVATE`, `PASSWORD` or `RESTRICTED_KEY`, or it is the API key or token of a provider whose keys
 * are always secret (`VITE_OPENAI_API_KEY`, `NEXT_PUBLIC_GITHUB_TOKEN`). Generic names such as
 * `VITE_API_KEY` and public-by-design keys are not flagged, to keep false positives low.
 */
function isClientSecret(upper: string): boolean {
  if (CLIENT_SECRET_MARKERS.some((marker) => upper.includes(marker))) return true;
  const prefix = CLIENT_ENV_PREFIXES.filter((p) => upper.startsWith(p)).sort(
    (a, b) => b.length - a.length,
  )[0];
  const segments = upper
    .slice(prefix?.length ?? 0)
    .split("_")
    .filter((segment) => segment !== "");
  const last = segments[segments.length - 1];
  if (last === undefined || !KEY_SEGMENTS.has(last)) return false;
  if (segments.some((segment) => PUBLIC_KEY_SEGMENTS.has(segment))) return false;
  return segments.some((segment) => SECRET_KEY_PROVIDERS.has(segment));
}

/**
 * True when the name looks like it holds a secret. Client-exposed names count only in the
 * dangerous case: a secret marker or a known secret-bearing provider's key (see `isClientSecret`).
 * Server-side names ending in `_KEY` / `_APIKEY` and plural secret key rings (`APP_KEYS`,
 * `APP_PREVIOUS_KEYS`, `SIGNING_KEYS`, `STRIPE_KEYS`) count too unless they are public by
 * design, so a dev default in the code never makes such a key optional and generated plans keep
 * them secret.
 */
export function isSecretLikely(name: string): boolean {
  const upper = name.toUpperCase();
  if (isClientExposed(name)) return isClientSecret(upper);
  if (SECRET_MARKERS.some((marker) => upper.includes(marker))) return true;
  const segments = upper.split("_").filter((segment) => segment !== "");
  if (segments.some((segment) => PUBLIC_KEY_SEGMENTS.has(segment))) return false;
  const last = segments[segments.length - 1];
  return last === "KEY" || last === "APIKEY" || isSecretKeyRing(segments);
}

const NAME = "[A-Za-z_][A-Za-z0-9_]*";
const QUOTE = "[\"'`]";

/**
 * How a read can fall back to a default: `member`/`index` reads are followed by an operator
 * (`?? x`, `|| x`, `== "1"`); `call` reads also have one as a second argument (`get("X", x)`);
 * `raising` reads (`os.environ["X"]`) fail when the variable is unset, so they never have one.
 */
type ReadKind = "member" | "call" | "raising";

const REFERENCE_PATTERNS: Array<{ pattern: RegExp; kind: ReadKind }> = [
  { pattern: new RegExp(`process\\.env\\.(${NAME})`, "g"), kind: "member" },
  {
    pattern: new RegExp(`process\\.env\\[\\s*${QUOTE}(${NAME})${QUOTE}\\s*\\]`, "g"),
    kind: "member",
  },
  { pattern: new RegExp(`import\\.meta\\.env\\.(${NAME})`, "g"), kind: "member" },
  {
    pattern: new RegExp(`import\\.meta\\.env\\[\\s*${QUOTE}(${NAME})${QUOTE}\\s*\\]`, "g"),
    kind: "member",
  },
  { pattern: new RegExp(`Deno\\.env\\.get\\(\\s*${QUOTE}(${NAME})${QUOTE}`, "g"), kind: "call" },
  // `os.environ` or a bare `environ` (`from os import environ`), never `request.environ`.
  {
    pattern: new RegExp(`(?<![\\w.])(?:os\\.)?environ\\[\\s*["'](${NAME})["']\\s*\\]`, "g"),
    kind: "raising",
  },
  {
    pattern: new RegExp(`(?<![\\w.])(?:os\\.)?environ\\.get\\(\\s*["'](${NAME})["']`, "g"),
    kind: "call",
  },
  {
    pattern: new RegExp(`(?<![\\w.])(?:os\\.)?getenv\\(\\s*["'](${NAME})["']`, "g"),
    kind: "call",
  },
];
/** `const { A, B: b, C = "x" } = process.env` */
const DESTRUCTURING = /\{([^{}]*)\}\s*=\s*(?:process\.env|import\.meta\.env)\b/g;
/** A fallback operator after a read: `?? x`, `|| x`, Python `or x`. */
const FALLBACK_OPERATOR = /^\s*(?:\?\?|\|\||or\b)/;
/**
 * What follows a read that makes it safe to leave unset: a comparison with a string literal
 * (`== "1"`, `!== "true"`) or a membership test (`in ("1", "true")`).
 */
const COMPARISON_AFTER = /^\s*(?:in\b|[=!]==?\s*["'`])/;
/**
 * Fallback values that are placeholders, not defaults: empty strings, `None`/`null`/`undefined`,
 * `throw`, and calls or IIFEs (`missing("X")`), which usually fail or compute a stand-in. A
 * variable whose only fallback is one of these still needs a production value.
 */
const PLACEHOLDER = /^\s*(?:""|''|``|None\b|null\b|undefined\b|throw\b|\(|[A-Za-z_$][\w$.]*\s*\()/;
/** Text just before a read that negates it (`!process.env.X`, `not os.getenv("X")`): a guard. */
const NEGATED_BEFORE = /(?:!|\bnot\s+)$/;

/** True when `value` (the text after a fallback operator or `=`) is a real default. */
function isRealDefault(value: string): boolean {
  return !PLACEHOLDER.test(value);
}

/** True when the text after a read gives it a real default or makes it safe to leave unset. */
function defaultAfter(after: string): boolean {
  if (COMPARISON_AFTER.test(after)) return true;
  const operator = FALLBACK_OPERATOR.exec(after);
  return operator !== null && isRealDefault(after.slice(operator[0].length));
}

/** One environment variable read in source text. */
export interface EnvRead {
  name: string;
  /** True when every read of the variable in the text falls back to a default when it is unset. */
  hasDefault: boolean;
}

function readHasDefault(kind: ReadKind, after: string): boolean {
  if (kind === "raising") return false;
  if (kind === "call") {
    const argument = /^\s*,\s*(?:default\s*=\s*)?/.exec(after);
    if (argument !== null) {
      const value = after.slice(argument[0].length);
      if (isRealDefault(value)) return true;
      // `os.environ.get("X", None) == "on"`: the placeholder only feeds a comparison or fallback.
      const literal = /^(?:None|null|undefined|""|''|``)\s*\)/.exec(value);
      return literal !== null && defaultAfter(value.slice(literal[0].length));
    }
    const close = /^\s*\)/.exec(after);
    return close !== null && defaultAfter(after.slice(close[0].length));
  }
  return defaultAfter(after);
}

/**
 * Environment variables read in source text (sorted by name, unique), each with whether it has a
 * default where it is read (`os.environ.get("X", …)`, `process.env.X ?? …`). A variable read once
 * with and once without a default has none: the read without one needs a value.
 */
export function extractEnvReads(text: string): EnvRead[] {
  return collectReads(text, REFERENCE_PATTERNS, DESTRUCTURING, (name) => !IGNORED_NAMES.has(name));
}

/** `env.VITE_X` and `env["VITE_X"]`, on whatever holds `loadEnv`'s result. */
const VITE_READS: Array<{ pattern: RegExp; kind: ReadKind }> = [
  { pattern: /\.(VITE_[A-Za-z0-9_]+)\b/g, kind: "member" },
  {
    pattern: new RegExp(`\\[\\s*${QUOTE}(VITE_[A-Za-z0-9_]+)${QUOTE}\\s*\\]`, "g"),
    kind: "member",
  },
];
/** `const { VITE_A, VITE_B = "x" } = loadEnv(…)` */
const VITE_DESTRUCTURING = /\{([^{}]*)\}\s*=\s*loadEnv\s*\(/g;

/**
 * The `VITE_` settings a Vite config, or a file it imports, reads from the result of
 * `loadEnv(mode, root, "VITE_")` (sorted by name, unique): `env.VITE_X`, `env["VITE_X"]` and
 * `const { VITE_X } = loadEnv(…)`, each with whether every read has a default.
 */
export function extractViteEnvReads(text: string): EnvRead[] {
  return collectReads(text, VITE_READS, VITE_DESTRUCTURING, (name) => name.startsWith("VITE_"));
}

/**
 * The reads `patterns` and `destructuring` (whose group 1 is the `{ … }` list) find in `text`,
 * of the names `keep` accepts, sorted by name; a variable read once with and once without a
 * default has none.
 */
function collectReads(
  text: string,
  patterns: ReadonlyArray<{ pattern: RegExp; kind: ReadKind }>,
  destructuring: RegExp,
  keep: (name: string) => boolean,
): EnvRead[] {
  const reads = new Map<string, boolean>();
  const add = (name: string, hasDefault: boolean) =>
    reads.set(name, (reads.get(name) ?? true) && hasDefault);
  for (const { pattern, kind } of patterns) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      if (!name) continue;
      // A negated read is a guard (`if (!process.env.X || …) throw`): the variable is required.
      const negated = NEGATED_BEFORE.test(text.slice(Math.max(0, match.index - 8), match.index));
      // Enough of what follows to see the default (multi-line calls included).
      const end = match.index + match[0].length;
      add(name, !negated && readHasDefault(kind, text.slice(end, end + 200)));
    }
  }
  for (const match of text.matchAll(destructuring)) {
    for (const part of (match[1] ?? "").split(",")) {
      if (part.trim().startsWith("...")) continue;
      const parsed = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[\w$]+)?\s*(=)?/.exec(part);
      if (!parsed?.[1]) continue;
      add(parsed[1], parsed[2] !== undefined && isRealDefault(part.slice(parsed[0].length)));
    }
  }
  return [...reads.entries()]
    .filter(([name]) => keep(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, hasDefault]) => ({ name, hasDefault }));
}

/** An upper-case variable name in single or double quotes. */
const PHP_NAME = `["']([A-Z][A-Z0-9_]*)["']`;

/**
 * PHP's reads of a variable, each with the text that gives it a default right after the match:
 * `env('X', …)` and `->string|int|bool|float('X', …)` a second argument, `env('X') ?: …` and
 * `env('X') ?? …`, `getenv('X') ?: …`, `$_ENV['X'] ?? …` and `$_SERVER['X'] ?? …`.
 */
const PHP_READS: readonly { pattern: RegExp; fallback: RegExp }[] = [
  {
    pattern: new RegExp(`(?<![\\w$>:])env\\(\\s*${PHP_NAME}`, "g"),
    fallback: /^\s*(?:,|\)\s*(?:\?:|\?\?))/,
  },
  {
    pattern: new RegExp(`->(?:string|int|bool|float)\\(\\s*${PHP_NAME}`, "g"),
    fallback: /^\s*,/,
  },
  {
    pattern: new RegExp(`(?<![\\w$>:])getenv\\(\\s*${PHP_NAME}(?:\\s*,[^)]*)?\\s*\\)`, "g"),
    fallback: /^\s*\?:/,
  },
  { pattern: new RegExp(`\\$_(?:ENV|SERVER)\\[\\s*${PHP_NAME}\\s*\\]`, "g"), fallback: /^\s*\?\?/ },
];

/** PHP fallbacks that are no default: `null` (any case), `exit` and `die`. */
const PHP_PLACEHOLDER = /^\s*(?:null|exit|die)\b/i;

/**
 * Every read of an environment variable in PHP code ({@link PHP_READS}), in no particular order,
 * each with whether it has a real default (an empty string, `null`, `exit` or `die` is none).
 */
export function extractPhpEnvReads(text: string): EnvRead[] {
  return PHP_READS.flatMap(({ pattern, fallback }) =>
    [...text.matchAll(pattern)].map((match) => {
      const end = match.index + match[0].length;
      const after = text.slice(end, end + 200);
      const operator = fallback.exec(after);
      const value = operator === null ? undefined : after.slice(operator[0].length);
      const hasDefault =
        value !== undefined && isRealDefault(value) && !PHP_PLACEHOLDER.test(value);
      return { name: match[1] as string, hasDefault };
    }),
  );
}

/** Environment-variable names referenced in source text (sorted, unique). */
export function extractEnvReferences(text: string): string[] {
  return extractEnvReads(text).map((read) => read.name);
}

/** True for example env files such as `.env.example`, `.env.sample` or `.env.local.example`. */
export function isEnvExampleFile(path: string): boolean {
  return /^\.env(?:\.[\w-]+)*\.(?:example|sample|template)$/i.test(basenameRel(path));
}

/** Keys declared in an example env file (`KEY=…` or `export KEY=…`); values are ignored. */
export function parseEnvExampleKeys(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (name && !IGNORED_NAMES.has(name)) names.add(name);
  }
  return [...names].sort();
}
