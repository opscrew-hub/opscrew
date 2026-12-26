import { describe, expect, it } from "vitest";
import { extractEnvReads, extractPhpEnvReads, extractViteEnvReads } from "./env";
import {
  extractEnvReferences,
  isClientExposed,
  isEnvExampleFile,
  isSecretLikely,
  parseEnvExampleKeys,
} from "./index";

describe("extractEnvReferences", () => {
  it("finds JS, Vite, Deno and Python references", () => {
    const text = [
      "const a = process.env.API_URL;",
      'const b = process.env["STRIPE_KEY"];',
      "const c = import.meta.env.VITE_URL;",
      'const d = Deno.env.get("DENO_VAR");',
      'x = os.environ["PY_ONE"]',
      "y = os.environ.get('PY_TWO', 'x')",
      'z = os.getenv("PY_THREE")',
      "const { DESTRUCT_A, DESTRUCT_B: b2, DESTRUCT_C = 1, ...rest } = process.env;",
      "if (process.env.NODE_ENV === 'production' && import.meta.env.DEV) {}",
    ].join("\n");
    expect(extractEnvReferences(text)).toEqual([
      "API_URL",
      "DENO_VAR",
      "DESTRUCT_A",
      "DESTRUCT_B",
      "DESTRUCT_C",
      "PY_ONE",
      "PY_THREE",
      "PY_TWO",
      "STRIPE_KEY",
      "VITE_URL",
    ]);
  });
});

describe("extractEnvReads", () => {
  const defaults = (text: string) =>
    Object.fromEntries(extractEnvReads(text).map((read) => [read.name, read.hasDefault]));

  it("records Python reads with a default", () => {
    const text = [
      'SECRET_KEY = os.environ["DJANGO_SECRET_KEY"]',
      'DEBUG = os.environ.get("DJANGO_DEBUG") == "1"',
      'ALLOWED_HOSTS = os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost,127.0.0.1").split(",")',
      'PORT = int(os.getenv("PY_PORT", 8000))',
      "LEVEL = environ.get(\n    'LOG_LEVEL',\n    'info',\n)",
      'URL = getenv("SERVICE_URL") or "http://localhost"',
      'MODE = os.environ.get("MODE_FLAG") in ("1", "true")',
      'TOKEN = os.getenv("API_TOKEN")',
      'NAME = os.environ.get("APP_NAME")',
      'X = os.environ["INDEXED"] or "x"',
      'host = request.environ.get("HTTP_HOST", "")',
    ].join("\n");
    expect(defaults(text)).toEqual({
      API_TOKEN: false,
      APP_NAME: false,
      DJANGO_ALLOWED_HOSTS: true,
      DJANGO_DEBUG: true,
      DJANGO_SECRET_KEY: false,
      INDEXED: false,
      LOG_LEVEL: true,
      MODE_FLAG: true,
      PY_PORT: true,
      SERVICE_URL: true,
    });
  });

  it("records JavaScript and TypeScript reads with a default", () => {
    const text = [
      'const a = process.env.API_URL ?? "http://localhost";',
      "const b = process.env.LOG_LEVEL || 'info';",
      'const c = process.env["FEATURE"] ?? "off";',
      'const d = process.env.DEBUG_FLAG === "1";',
      "const e = process.env.STRIPE_KEY;",
      'const f = import.meta.env.VITE_TITLE ?? "Shop";',
      'const g = Deno.env.get("DENO_PORT") ?? "8000";',
      'const { DESTRUCT_A, DESTRUCT_B: b2 = "x", DESTRUCT_C = 1 } = process.env;',
      "if (process.env.REQUIRED_FLAG === undefined) throw new Error();",
    ].join("\n");
    expect(defaults(text)).toEqual({
      API_URL: true,
      DEBUG_FLAG: true,
      DENO_PORT: true,
      DESTRUCT_A: false,
      DESTRUCT_B: true,
      DESTRUCT_C: true,
      FEATURE: true,
      LOG_LEVEL: true,
      REQUIRED_FLAG: false,
      STRIPE_KEY: false,
      VITE_TITLE: true,
    });
  });

  it.each([
    'const key = process.env.STRIPE_SECRET_KEY || "";',
    "const key = process.env.STRIPE_SECRET_KEY || '';",
    "const key = process.env.STRIPE_SECRET_KEY ?? ``;",
    'const key = process.env.STRIPE_SECRET_KEY ?? "";',
    "const key = process.env.STRIPE_SECRET_KEY ?? null;",
    "const key = process.env.STRIPE_SECRET_KEY ?? undefined;",
    'const key = process.env.STRIPE_SECRET_KEY ?? missing("STRIPE_SECRET_KEY");',
    'const key = process.env.STRIPE_SECRET_KEY ?? (() => { throw new Error("x"); })();',
    'const key = process.env.STRIPE_SECRET_KEY ?? throw new Error("x");',
    'const key = import.meta.env.STRIPE_SECRET_KEY || "";',
    'const { STRIPE_SECRET_KEY = "" } = process.env;',
    "const { STRIPE_SECRET_KEY: key = '' } = process.env;",
    'key = os.getenv("STRIPE_SECRET_KEY", None)',
    'key = os.environ.get("STRIPE_SECRET_KEY", "")',
    'key = os.environ.get("STRIPE_SECRET_KEY", default="")',
    'key = os.environ.get("STRIPE_SECRET_KEY") or ""',
    'key = os.environ.get("STRIPE_SECRET_KEY") or None',
  ])("a placeholder fallback is not a default: %s", (text) => {
    expect(extractEnvReads(text)).toEqual([{ name: "STRIPE_SECRET_KEY", hasDefault: false }]);
  });

  it("keeps real literal defaults, including a keyword argument", () => {
    const text = [
      'key = os.environ.get("SIGNING_KEY", "dev-insecure")',
      'level = os.getenv("LOG_LEVEL", default="info")',
      "const port = process.env.PORT_NUMBER || 3000;",
    ].join("\n");
    expect(extractEnvReads(text)).toEqual([
      { name: "LOG_LEVEL", hasDefault: true },
      { name: "PORT_NUMBER", hasDefault: true },
      { name: "SIGNING_KEY", hasDefault: true },
    ]);
  });

  it("treats a negated read as a guard that makes the variable required", () => {
    const text = [
      'if (!process.env.DATABASE_URL || process.env.DATABASE_URL === "") throw new Error();',
      'if not os.environ.get("API_TOKEN") or len(os.environ.get("API_TOKEN", "x")) < 8:',
      "    raise RuntimeError()",
    ].join("\n");
    expect(extractEnvReads(text)).toEqual([
      { name: "API_TOKEN", hasDefault: false },
      { name: "DATABASE_URL", hasDefault: false },
    ]);
  });

  it("treats a variable read once with and once without a default as required", () => {
    const text = [
      'const a = process.env.API_URL ?? "http://localhost";',
      "fetch(process.env.API_URL);",
      'x = os.environ.get("PY_VAR", "x")',
      'y = os.environ["PY_VAR"]',
    ].join("\n");
    expect(extractEnvReads(text)).toEqual([
      { name: "API_URL", hasDefault: false },
      { name: "PY_VAR", hasDefault: false },
    ]);
  });
});

describe("extractViteEnvReads", () => {
  it("finds the VITE_ settings read from loadEnv's result, with their defaults", () => {
    const text = [
      'import { defineConfig, loadEnv } from "vite";',
      "export default defineConfig(({ mode }) => {",
      '  const env = loadEnv(mode, process.cwd(), "VITE_");',
      '  const { VITE_SHOP_ID, VITE_THEME = "light" } = loadEnv(mode, process.cwd(), "VITE_");',
      "  return {",
      "    base: env.VITE_BASE_PATH,",
      '    define: { currency: JSON.stringify(env["VITE_CURRENCY"] ?? "EUR") },',
      "    server: { port: Number(env.PORT) },",
      "  };",
      "});",
    ].join("\n");
    expect(extractViteEnvReads(text)).toEqual([
      { name: "VITE_BASE_PATH", hasDefault: false },
      { name: "VITE_CURRENCY", hasDefault: true },
      { name: "VITE_SHOP_ID", hasDefault: false },
      { name: "VITE_THEME", hasDefault: true },
    ]);
  });

  it("finds none in text that names no VITE_ setting", () => {
    expect(extractViteEnvReads('const env = loadEnv(mode, root, "VITE_");\n')).toEqual([]);
  });
});

describe("extractPhpEnvReads", () => {
  const defaults = (text: string) =>
    Object.fromEntries(extractPhpEnvReads(text).map((read) => [read.name, read.hasDefault]));

  it("records PHP reads with a default, in single or double quotes", () => {
    const text = [
      "<?php",
      "$a = env('APP_ENV', 'production');",
      '$b = env("LOG_LEVEL", "info");',
      "$c = getenv('DB_HOST') ?: '127.0.0.1';",
      '$d = (int) ($_ENV["DB_PORT"] ?? 3306);',
      "$e = $_SERVER['DB_DATABASE'] ?? 'app';",
      "$f = $config->string('MAIL_FROM', 'app@example.test');",
      '$g = $config->int("QUEUE_TRIES", 3);',
      "$h = $config->bool('APP_DEBUG', false);",
      "$i = $config->float('RATE', 1.5);",
      // A fallback after the call is a default too.
      "$j = (string) (env('ALLOWED_ORIGINS') ?: 'https://shop.example.test');",
      "$k = env( 'TRUSTED_PROXIES' ) ?? '*';",
    ].join("\n");
    expect(defaults(text)).toEqual({
      ALLOWED_ORIGINS: true,
      APP_DEBUG: true,
      APP_ENV: true,
      DB_DATABASE: true,
      DB_HOST: true,
      DB_PORT: true,
      LOG_LEVEL: true,
      MAIL_FROM: true,
      QUEUE_TRIES: true,
      RATE: true,
      TRUSTED_PROXIES: true,
    });
  });

  it("records PHP reads without a default, or with a placeholder one", () => {
    const text = [
      "<?php",
      "$a = env('APP_KEY');",
      "$b = getenv('DB_USERNAME');",
      "$c = $_ENV['DB_PASSWORD'] ?? '';",
      "$d = $_SERVER['API_TOKEN'] ?? null;",
      "$e = env('SECRET', null);",
      // getenv's second argument is `local_only`, not a default.
      "$f = getenv('LOCAL_ONLY', true);",
      "$g = $config->string('MAIL_HOST');",
      // A lower-case name is no environment variable.
      "$h = env('app.name', 'x');",
      // PHP constants ignore case; `exit` and `die` stop the app.
      "$i = env('UPPER_NULL', NULL);",
      "$j = getenv('STOPS') ?: exit;",
      "$k = $_ENV['DIES'] ?? die('missing');",
      "$l = env('AFTER_NULL') ?? null;",
    ].join("\n");
    expect(defaults(text)).toEqual({
      AFTER_NULL: false,
      API_TOKEN: false,
      APP_KEY: false,
      DB_PASSWORD: false,
      DB_USERNAME: false,
      DIES: false,
      LOCAL_ONLY: false,
      MAIL_HOST: false,
      SECRET: false,
      STOPS: false,
      UPPER_NULL: false,
    });
  });
});

describe("classification", () => {
  it.each([
    ["VITE_SUPABASE_URL", true, false],
    ["VITE_SUPABASE_ANON_KEY", true, false],
    ["VITE_SUPABASE_SERVICE_ROLE_KEY", true, true],
    ["NEXT_PUBLIC_STRIPE_SECRET", true, true],
    ["REACT_APP_ADMIN_PASSWORD", true, true],
    ["EXPO_PUBLIC_PRIVATE_KEY", true, true],
    ["PUBLIC_SITE", true, false],
    ["NUXT_PUBLIC_API", true, false],
    ["GATSBY_TOKEN", true, false],
    ["DATABASE_URL", false, true],
    ["SENTRY_DSN", false, true],
    ["GITHUB_TOKEN", false, true],
    ["OPENAI_API_KEY", false, true],
    ["GOOGLE_CREDENTIALS", false, true],
    ["DB_PASSWD", false, true],
    ["PORT", false, false],
    ["REDIS_URL", false, false],
    // Server-side keys are secret unless public by design (a dev default must not make them optional).
    ["APP_KEY", false, true],
    ["SIGNING_KEY", false, true],
    ["ENCRYPTION_KEY", false, true],
    ["API_KEY", false, true],
    ["STRIPE_KEY", false, true],
    ["MAPBOX_APIKEY", false, true],
    ["PUBLIC_KEY", true, false],
    ["SITE_KEY", false, false],
    ["PUBLISHABLE_KEY", false, false],
    ["ANON_KEY", false, false],
    ["STRIPE_PUBLISHABLE_KEY", false, false],
    ["TURNSTILE_SITE_KEY", false, false],
    ["KEYCLOAK_URL", false, false],
    // Plural application/crypto key rings are secret, while non-secret *_KEYS settings stay plain (#487).
    ["APP_KEYS", false, true],
    ["APP_PREVIOUS_KEYS", false, true],
    ["PREVIOUS_APP_KEYS", false, true],
    ["SIGNING_KEYS", false, true],
    ["APP_SIGNING_KEYS", false, true],
    ["CRYPTO_KEYS", false, true],
    ["DECRYPTION_KEYS", false, true],
    ["ENCRYPTION_KEYS", false, true],
    ["JWT_PREVIOUS_KEYS", false, true],
    ["COOKIE_KEYS", false, true],
    ["SESSION_KEYS", false, true],
    ["AUTH_KEYS", false, true],
    ["MASTER_KEYS", false, true],
    ["CIPHER_KEYS", false, true],
    ["HMAC_KEYS", false, true],
    ["WEBHOOK_KEYS", false, true],
    ["API_KEYS", false, true],
    ["STRIPE_APIKEYS", false, true],
    // A provider's keys, on the server (#664).
    ["STRIPE_KEYS", false, true],
    ["OPENAI_KEYS", false, true],
    ["OPENAI_OLD_KEYS", false, true],
    ["STRIPE_PUBLIC_KEYS", false, false],
    ["STRIPE_PUBLISHABLE_KEYS", false, false],
    ["GITHUB_ALLOWED_KEYS", false, false],
    ["OPENAI_CACHE_KEYS", false, false],
    ["MAPBOX_KEYS", false, false],
    ["DB_FOREIGN_KEYS", false, false],
    ["FOREIGN_KEYS", false, false],
    ["ALLOWED_KEYS", false, false],
    ["CACHE_KEYS", false, false],
    ["INDEX_KEYS", false, false],
    ["APP_CACHE_KEYS", false, false],
    ["APP_FOREIGN_KEYS", false, false],
    ["PUBLIC_KEYS", true, false],
    ["SITE_KEYS", false, false],
    ["PUBLISHABLE_KEYS", false, false],
    ["ANON_KEYS", false, false],
    ["APP_PUBLIC_KEYS", false, false],
    ["SIGNING_PUBLIC_KEYS", false, false],
    ["KEYS", false, false],
  ])("%s → clientExposed %s, secretLikely %s", (name, client, secret) => {
    expect(isClientExposed(name)).toBe(client);
    expect(isSecretLikely(name)).toBe(secret);
  });

  it.each([
    // AI providers: any key or token shipped to the browser can be used to run up the bill.
    "VITE_OPENAI_API_KEY",
    "VITE_OPENAI_KEY",
    "NEXT_PUBLIC_ANTHROPIC_API_KEY",
    "REACT_APP_GEMINI_API_KEY",
    "VITE_GROQ_API_KEY",
    "EXPO_PUBLIC_OPENROUTER_API_KEY",
    "VITE_HF_TOKEN",
    "VITE_HUGGINGFACE_ACCESS_TOKEN",
    "VITE_ELEVENLABS_API_KEY",
    // Payment, cloud and messaging secrets.
    "NEXT_PUBLIC_STRIPE_SECRET_KEY",
    "VITE_STRIPE_RESTRICTED_KEY",
    "VITE_AWS_SECRET_ACCESS_KEY",
    "VITE_AWS_ACCESS_KEY",
    "NEXT_PUBLIC_GITHUB_TOKEN",
    "VITE_SENDGRID_API_KEY",
    "VITE_RESEND_API_KEY",
    "VITE_TWILIO_AUTH_TOKEN",
    "PUBLIC_SLACK_BOT_TOKEN",
    "VITE_DISCORD_BOT_TOKEN",
    "VITE_TELEGRAM_BOT_TOKEN",
    "NEXT_PUBLIC_CLOUDFLARE_API_TOKEN",
    "VITE_HCLOUD_TOKEN",
    "VITE_AIRTABLE_API_KEY",
    "VITE_NOTION_API_KEY",
    "VITE_PINECONE_API_KEY",
  ])("%s is a secret exposed to the browser", (name) => {
    expect(isClientExposed(name)).toBe(true);
    expect(isSecretLikely(name)).toBe(true);
  });

  it.each([
    // Public by design: meant to be shipped to browsers.
    "VITE_FIREBASE_API_KEY",
    "NEXT_PUBLIC_FIREBASE_API_KEY",
    "VITE_SUPABASE_ANON_KEY",
    "VITE_SUPABASE_PUBLISHABLE_KEY",
    "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
    "VITE_STRIPE_PUBLIC_KEY",
    "VITE_STRIPE_KEY",
    "NEXT_PUBLIC_GOOGLE_MAPS_API_KEY",
    "VITE_GOOGLE_API_KEY",
    "NEXT_PUBLIC_POSTHOG_KEY",
    "NEXT_PUBLIC_POSTHOG_API_KEY",
    "NEXT_PUBLIC_SEGMENT_WRITE_KEY",
    "VITE_MAPBOX_ACCESS_TOKEN",
    "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
    "VITE_SENTRY_DSN",
    "NEXT_PUBLIC_ALGOLIA_SEARCH_API_KEY",
    "VITE_RECAPTCHA_SITE_KEY",
    "NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY",
    // Identifiers and settings of secret-bearing providers, not the secrets themselves.
    "VITE_AWS_ACCESS_KEY_ID",
    "VITE_AWS_REGION",
    "NEXT_PUBLIC_GITHUB_CLIENT_ID",
    "VITE_OPENAI_MODEL",
    "VITE_OPENAI_BASE_URL",
    "VITE_SLACK_CHANNEL",
    "VITE_STRIPE_PRICE_ID",
    "VITE_PAYPAL_CLIENT_ID",
    // Generic tokens without a known secret-bearing provider stay unflagged (too noisy).
    "GATSBY_TOKEN",
    "VITE_API_KEY",
    "VITE_CSRF_TOKEN_HEADER",
    // Client-exposed plural key names follow isClientSecret and stay unflagged unless secret-bearing (#487).
    "NEXT_PUBLIC_APP_KEYS",
    "NEXT_PUBLIC_SITE_KEYS",
    "VITE_APP_KEYS",
    "VITE_PUBLIC_KEYS",
  ])("%s is client-exposed but not flagged as a secret", (name) => {
    expect(isClientExposed(name)).toBe(true);
    expect(isSecretLikely(name)).toBe(false);
  });
});

describe("env example files", () => {
  it("recognises example files only", () => {
    expect(isEnvExampleFile(".env.example")).toBe(true);
    expect(isEnvExampleFile("apps/web/.env.sample")).toBe(true);
    expect(isEnvExampleFile(".env.local.example")).toBe(true);
    expect(isEnvExampleFile(".env.template")).toBe(true);
    expect(isEnvExampleFile(".env")).toBe(false);
    expect(isEnvExampleFile(".env.local")).toBe(false);
  });

  it("parses keys only (CRLF, export, comments)", () => {
    const text =
      "# comment\r\nexport API_URL=http://x\r\nEMPTY=\r\n  SPACED = 1\r\nNODE_ENV=dev\r\nnot a line\r\n";
    expect(parseEnvExampleKeys(text)).toEqual(["API_URL", "EMPTY", "SPACED"]);
  });
});
