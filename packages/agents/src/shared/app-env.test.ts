import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { selfHostedServices } from "../design/sizing";
import {
  addressVariable,
  appEnvText,
  assembleAppEnv,
  buildLinesText,
  dotenvLine,
  type EnvQuestion,
  hostListKind,
  newGeneratedValue,
  parseDotenv,
  readAppEnvText,
  readDotenvLine,
  serviceFilledNames,
  sqliteVariableValue,
} from "./app-env";

type Env = DeployPlan["app"]["env"];

function plan(env: Env, dns: Record<string, unknown> = { provider: "none" }): DeployPlan {
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-14T00:00:00.000Z",
    updatedAt: "2026-10-14T00:00:00.000Z",
    app: { name: "mysite", port: 8000, healthPath: "/health", env },
    target: {
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cx23",
      backups: false,
    },
    services: selfHostedServices({ postgres: true, redis: false }),
    externalServices: [],
    cost: {
      monthly: { amount: 5.99, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 5.99, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-06-15T00:00:00.000Z",
    },
    codeChanges: [],
    dns: { proxied: false, ...dns },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
  });
}

/** The `examples/django-postgres` variables as `design` plans them. */
const DJANGO: Env = [
  { name: "CSRF_TRUSTED_ORIGINS", secret: false, source: "derived" },
  { name: "DATABASE_URL", secret: true, source: "derived" },
  { name: "DJANGO_ALLOWED_HOSTS", secret: false, source: "derived", optional: true },
  { name: "DJANGO_DEBUG", secret: false, source: "user", optional: true },
  { name: "DJANGO_SECRET_KEY", secret: true, source: "generated" },
];

const ADDRESS = "203.0.113.7";

describe("host-list variables", () => {
  it.each([
    ["ALLOWED_HOSTS", "hosts"],
    ["DJANGO_ALLOWED_HOSTS", "hosts"],
    ["CSRF_TRUSTED_ORIGINS", "origins"],
    ["DJANGO_CSRF_TRUSTED_ORIGINS", "origins"],
    ["ALLOWED_HOSTS_EXTRA", undefined],
    ["DISALLOWED_HOSTS", undefined],
    ["TRUSTED_ORIGINS", undefined],
  ])("%s → %s", (name, kind) => {
    expect(hostListKind(name)).toBe(kind);
  });
});

describe("assembleAppEnv: defaults and host lists", () => {
  it("provisions the Django example from an empty env file with the domain as host list", async () => {
    const result = await assembleAppEnv({
      plan: plan(DJANGO, { provider: "none", domain: "shop.example.com", www: true }),
      dotenvText: "",
      serverHost: ADDRESS,
      password: () => "generated-value-0123456789",
    });
    const values = parseDotenv(result.appEnv);
    expect(values.get("DJANGO_ALLOWED_HOSTS")).toBe("shop.example.com,www.shop.example.com");
    expect(values.get("CSRF_TRUSTED_ORIGINS")).toBe(
      "https://shop.example.com,https://www.shop.example.com",
    );
    expect(values.has("DJANGO_DEBUG")).toBe(false);
    expect(values.get("DJANGO_SECRET_KEY")).toBe("generated-value-0123456789");
    expect(result.appEnv).not.toContain(ADDRESS);
    expect(result.defaulted).toEqual(["DJANGO_DEBUG"]);
    expect(result.unresolved).toEqual([]);
    expect(result.names).toEqual([
      "CSRF_TRUSTED_ORIGINS",
      "DATABASE_URL",
      "DJANGO_ALLOWED_HOSTS",
      "DJANGO_SECRET_KEY",
    ]);
  });

  it("uses the server's address without a domain, only in the assembled environment", async () => {
    const result = await assembleAppEnv({
      plan: plan(DJANGO),
      dotenvText: "DJANGO_ALLOWED_HOSTS=localhost\n",
      serverHost: ADDRESS,
    });
    const values = parseDotenv(result.appEnv);
    expect(values.get("DJANGO_ALLOWED_HOSTS")).toBe(ADDRESS);
    expect(values.get("CSRF_TRUSTED_ORIGINS")).toBe(`http://${ADDRESS}`);
    expect(JSON.stringify(result.generated)).not.toContain(ADDRESS);
    expect(result.names.join(" ")).not.toContain(ADDRESS);
  });

  it("leaves host lists for later when neither a domain nor the address is known", async () => {
    const result = await assembleAppEnv({ plan: plan(DJANGO), dotenvText: "" });
    const values = parseDotenv(result.appEnv);
    expect(values.has("DJANGO_ALLOWED_HOSTS")).toBe(false);
    expect(values.has("CSRF_TRUSTED_ORIGINS")).toBe(false);
    expect(result.unresolved).toEqual(["CSRF_TRUSTED_ORIGINS", "DJANGO_ALLOWED_HOSTS"]);
  });

  it("keeps a value from the env file for an optional variable", async () => {
    const result = await assembleAppEnv({ plan: plan(DJANGO), dotenvText: "DJANGO_DEBUG=0\n" });
    expect(parseDotenv(result.appEnv).get("DJANGO_DEBUG")).toBe("0");
    expect(result.defaulted).toEqual([]);
  });

  it("still stops on a missing required variable, naming only the required ones", async () => {
    const env: Env = [...DJANGO, { name: "STRIPE_SECRET_KEY", secret: true, source: "user" }];
    const failure = assembleAppEnv({ plan: plan(env), dotenvText: "", serverHost: ADDRESS });
    await expect(failure).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "Production values are missing for: STRIPE_SECRET_KEY.",
    });
    await expect(failure).rejects.not.toMatchObject({ message: expect.stringContaining(ADDRESS) });
  });

  it("asks for optional variables, says they are optional and keeps the default on skip", async () => {
    const stripe = fakeSecret("stripe-live-key");
    const env: Env = [...DJANGO, { name: "STRIPE_SECRET_KEY", secret: true, source: "user" }];
    const asked: EnvQuestion[] = [];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: "",
      serverHost: ADDRESS,
      ask: async (question) => {
        asked.push(question);
        return question.name === "STRIPE_SECRET_KEY" ? { value: stripe } : { skip: true };
      },
    });
    // prod's, by default.
    const own = { environment: "prod", localFile: ".env", localValueAvailable: false };
    expect(asked).toEqual([
      { name: "DJANGO_DEBUG", secret: false, ...own, optional: true },
      { name: "STRIPE_SECRET_KEY", secret: true, ...own, optional: false },
    ]);
    expect(result.defaulted).toEqual(["DJANGO_DEBUG"]);
    expect(parseDotenv(result.appEnv).get("STRIPE_SECRET_KEY")).toBe(stripe);
    expect(parseDotenv(result.appEnv).get("DJANGO_ALLOWED_HOSTS")).toBe(ADDRESS);
  });
});

describe("assembleAppEnv: production defaults for Rails and Laravel", () => {
  /** The variables `design` adds for Rails and Laravel. */
  const RAILS: Env = [
    { name: "RAILS_ENV", secret: false, source: "derived" },
    { name: "SECRET_KEY_BASE", secret: true, source: "generated" },
  ];
  const LARAVEL: Env = [
    { name: "APP_DEBUG", secret: false, source: "derived" },
    { name: "APP_ENV", secret: false, source: "derived" },
    { name: "APP_KEY", secret: true, source: "generated" },
    { name: "LOG_CHANNEL", secret: false, source: "derived" },
  ];

  it("sets the production settings and generates the keys in the frameworks' formats", async () => {
    const rails = await assembleAppEnv({ plan: plan(RAILS), dotenvText: "" });
    expect(rails.values.app.RAILS_ENV).toBe("production");
    expect(rails.values.app.SECRET_KEY_BASE).toMatch(/^[0-9a-f]{128}$/);
    expect(rails.generated.env).toEqual({ SECRET_KEY_BASE: rails.values.app.SECRET_KEY_BASE });

    const laravel = await assembleAppEnv({ plan: plan(LARAVEL), dotenvText: "" });
    const { APP_KEY, ...settings } = laravel.values.app;
    expect(settings).toMatchObject({ APP_ENV: "production", APP_DEBUG: "false" });
    expect(settings.LOG_CHANNEL).toBe("stderr");
    expect(APP_KEY).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(APP_KEY?.slice("base64:".length) ?? "", "base64")).toHaveLength(32);
    expect(laravel.generated.env).toEqual({ APP_KEY });
    expect(parseDotenv(laravel.appEnv).get("APP_KEY")).toBe(APP_KEY);
  });

  it("keeps the generated keys between runs", async () => {
    const first = await assembleAppEnv({ plan: plan(LARAVEL), dotenvText: "" });
    const again = await assembleAppEnv({
      plan: plan(LARAVEL),
      dotenvText: "",
      previous: first.generated,
    });
    expect(again.values.app.APP_KEY).toBe(first.values.app.APP_KEY);
  });

  it("lets a value the user set in the production env file win", async () => {
    const key = `base64:${Buffer.from(fakeSecret("generic-password")).toString("base64")}`;
    const result = await assembleAppEnv({
      plan: plan(LARAVEL),
      dotenvText: `APP_ENV=staging\nAPP_KEY=${key}\n`,
      previous: { env: { APP_KEY: "base64:from-an-earlier-run" } },
    });
    expect(result.values.app).toMatchObject({ APP_ENV: "staging", APP_KEY: key });
    expect(result.values.app.APP_DEBUG).toBe("false");
    // The user's value is theirs: it is not stored with the generated ones.
    expect(result.generated.env).toEqual({});
  });

  it("ignores the local .env of an interactive run, which holds development values", async () => {
    const result = await assembleAppEnv({
      plan: plan(LARAVEL),
      dotenvText: "APP_ENV=local\nAPP_DEBUG=true\nAPP_KEY=base64:local-development-key\n",
      ask: async () => {
        throw new Error("OpsCrew never asks for a derived or generated value");
      },
    });
    expect(result.values.app).toMatchObject({ APP_ENV: "production", APP_DEBUG: "false" });
    expect(result.values.app.APP_KEY).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/);
  });
});

describe("assembleAppEnv: Symfony's secret and WordPress's keys and salts (083)", () => {
  const SALTS = [
    "AUTH_KEY",
    "SECURE_AUTH_KEY",
    "LOGGED_IN_KEY",
    "NONCE_KEY",
    "AUTH_SALT",
    "SECURE_AUTH_SALT",
    "LOGGED_IN_SALT",
    "NONCE_SALT",
  ] as const;
  const generated = (name: string) => ({ name, secret: true, source: "generated" as const });
  const SYMFONY: Env = [generated("APP_SECRET")];
  const WORDPRESS: Env = SALTS.map(generated);

  it("generates Symfony's APP_SECRET as 32 random bytes in hex, and stores it", async () => {
    const result = await assembleAppEnv({ plan: plan(SYMFONY), dotenvText: "" });
    const secret = result.values.app.APP_SECRET;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(result.generated.env).toEqual({ APP_SECRET: secret });
    expect(parseDotenv(result.appEnv).get("APP_SECRET")).toBe(secret);
    expect(result.names).toContain("APP_SECRET");
    expect(result.names.join(" ")).not.toContain(secret as string);
  });

  it("generates WordPress's 8 keys and salts, each its own 64 characters, and stores them", async () => {
    const result = await assembleAppEnv({ plan: plan(WORDPRESS), dotenvText: "" });
    const values = SALTS.map((name) => result.values.app[name] as string);
    for (const value of values) expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(values).size).toBe(SALTS.length);
    expect(result.generated.env).toEqual(
      Object.fromEntries(SALTS.map((name, i) => [name, values[i]])),
    );
  });

  it("keeps them between runs, and a run never asks for them", async () => {
    const first = await assembleAppEnv({ plan: plan([...SYMFONY, ...WORDPRESS]), dotenvText: "" });
    const again = await assembleAppEnv({
      plan: plan([...SYMFONY, ...WORDPRESS]),
      dotenvText: "",
      previous: first.generated,
      ask: async () => {
        throw new Error("OpsCrew never asks for a generated value");
      },
    });
    for (const name of ["APP_SECRET", ...SALTS]) {
      expect(again.values.app[name]).toBe(first.values.app[name]);
    }
  });

  it("lets a value from the production env file win, and keeps it out of the stored ones", async () => {
    const own = fakeSecret("generic-password", "wordpress-auth-key");
    const result = await assembleAppEnv({ plan: plan(WORDPRESS), dotenvText: `AUTH_KEY=${own}\n` });
    expect(result.values.app.AUTH_KEY).toBe(own);
    expect(result.generated.env?.AUTH_KEY).toBeUndefined();
    expect(Object.keys(result.generated.env ?? {})).toHaveLength(SALTS.length - 1);
  });

  it("makes a rotated value in the same format", () => {
    for (const name of ["APP_SECRET", ...SALTS]) {
      expect(newGeneratedValue(name)).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("connection settings under the app's own names (FR-814)", () => {
  const SLOG: Env = [
    { name: "CELERY_BROKER_URI", secret: false, source: "derived" },
    { name: "DATABASE_URI", secret: true, source: "derived" },
    { name: "DATABASE_URL", secret: true, source: "derived" },
    { name: "FLASK_REDIS_URL", secret: false, source: "derived" },
    { name: "FLASK_SECRET_KEY", secret: true, source: "generated" },
    { name: "MAPBOX_API_KEY", secret: true, source: "user" },
    { name: "REDIS_URL", secret: false, source: "derived" },
  ];
  const withRedis = (env: Env): DeployPlan => {
    const base = plan(env);
    return { ...base, services: selfHostedServices({ postgres: true, redis: true }) };
  };

  it("fills database and Redis aliases from the services OpsCrew runs", async () => {
    const mapbox = fakeSecret("google-api-key");
    const result = await assembleAppEnv({
      plan: withRedis(SLOG),
      // A local development value never replaces a derived one.
      dotenvText: `MAPBOX_API_KEY=${mapbox}\nDATABASE_URI=postgresql://local/dev\n`,
      password: () => "db-password-0123456789",
    });
    const values = parseDotenv(result.appEnv);
    expect(values.get("DATABASE_URL")).toBe("postgresql://app:db-password-0123456789@db:5432/app");
    // SQLAlchemy accepts only `postgresql://`; psycopg2 and node-postgres take both schemes.
    expect(values.get("DATABASE_URI")).toBe("postgresql://app:db-password-0123456789@db:5432/app");
    expect(values.get("REDIS_URL")).toBe("redis://:db-password-0123456789@cache:6379");
    expect(values.get("CELERY_BROKER_URI")).toBe("redis://:db-password-0123456789@cache:6379");
    expect(values.get("FLASK_REDIS_URL")).toBe("redis://:db-password-0123456789@cache:6379");
    expect(values.get("FLASK_SECRET_KEY")).toBe("db-password-0123456789");
    expect(values.get("MAPBOX_API_KEY")).toBe(mapbox);
    expect(result.defaulted).toEqual([]);
  });

  it("never asks for a derived connection setting", async () => {
    const asked: string[] = [];
    await assembleAppEnv({
      plan: withRedis(SLOG),
      dotenvText: "",
      ask: async (question) => {
        asked.push(question.name);
        return { value: "x" };
      },
    });
    expect(asked).toEqual(["MAPBOX_API_KEY"]);
  });

  it("never puts the database password into a client-exposed variable", async () => {
    const env: Env = [
      { name: "DATABASE_URL", secret: true, source: "derived" },
      // Even when a hand-edited plan marks it derived.
      { name: "NEXT_PUBLIC_DATABASE_URL", secret: false, source: "derived" },
      { name: "VITE_DATABASE_URL", secret: false, source: "user" },
    ];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: "NEXT_PUBLIC_DATABASE_URL=public\nVITE_DATABASE_URL=public\n",
      password: () => "db-password-0123456789",
    });
    expect(result.buildEnv).not.toContain("db-password-0123456789");
    expect(parseDotenv(result.buildEnv).get("NEXT_PUBLIC_DATABASE_URL")).toBe("public");
    expect(parseDotenv(result.appEnv).get("DATABASE_URL")).toContain("db-password-0123456789");
  });

  it("splits the build values: the ones the plan marks secret go only to the build secrets", async () => {
    const key = fakeSecret("openai-key", "build");
    const env: Env = [
      { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
      { name: "NEXT_PUBLIC_OPENAI_KEY", secret: true, source: "user" },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
    ];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: `NEXT_PUBLIC_SITE=https://shop.example.com\nNEXT_PUBLIC_OPENAI_KEY=${key}\nSTRIPE_SECRET_KEY=x\n`,
      password: () => "db-password-0123456789",
    });
    expect(result.buildEnv).toBe("NEXT_PUBLIC_SITE=https://shop.example.com\n");
    expect(result.buildSecrets).toBe(`NEXT_PUBLIC_OPENAI_KEY=${key}\n`);
    expect(result.appEnv).not.toContain("NEXT_PUBLIC_");
    expect(result.names).toEqual([
      "DATABASE_URL",
      "NEXT_PUBLIC_OPENAI_KEY",
      "NEXT_PUBLIC_SITE",
      "STRIPE_SECRET_KEY",
    ]);
    // Without a secret build value the build secrets are empty, like the build values.
    const plain = await assembleAppEnv({
      plan: plan([]),
      password: () => "db-password-0123456789",
    });
    expect([plain.buildEnv, plain.buildSecrets]).toEqual(["\n", "\n"]);
  });

  it("gives a variable marked as a build argument to the build only, as a client-exposed one", async () => {
    const plugins = "alpha@1a2b3c4,beta@5d6e7f8";
    const env: Env = [
      { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
      { name: "PLUGINS", secret: false, source: "user", buildArg: true },
      { name: "LOG_LEVEL", secret: false, source: "user" },
    ];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: `NEXT_PUBLIC_SITE=https://shop.example.com\nPLUGINS=${plugins}\nLOG_LEVEL=info\n`,
      password: () => "db-password-0123456789",
    });
    expect(result.buildEnv).toBe(`NEXT_PUBLIC_SITE=https://shop.example.com\nPLUGINS=${plugins}\n`);
    expect(result.buildSecrets).toBe("\n");
    expect(parseDotenv(result.appEnv).has("PLUGINS")).toBe(false);
    expect(parseDotenv(result.appEnv).get("LOG_LEVEL")).toBe("info");
    expect(result.values.build).toEqual({
      NEXT_PUBLIC_SITE: "https://shop.example.com",
      PLUGINS: plugins,
    });
    expect(result.names).toContain("PLUGINS");
    // A build argument is one line, as a client-exposed value is.
    await expect(
      assembleAppEnv({ plan: plan(env.slice(1, 2)), ask: async () => ({ value: "a\nb" }) }),
    ).rejects.toThrow("PLUGINS must be a single line.");
  });

  it("gives a variable marked as a build secret to the build's secrets only, never the build arguments or the app", async () => {
    const token = fakeSecret("github-token", "composer");
    const auth = JSON.stringify({
      "http-basic": { "repo.example.com": { username: "token", password: token } },
    });
    const env: Env = [
      { name: "COMPOSER_AUTH", secret: true, source: "user", buildSecret: true },
      { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
    ];
    const result = await assembleAppEnv({
      plan: plan(env),
      ask: async (question) => ({
        value:
          question.name === "COMPOSER_AUTH"
            ? auth
            : question.name === "NEXT_PUBLIC_SITE"
              ? "https://shop.example.com"
              : "x",
      }),
      password: () => "db-password-0123456789",
    });
    expect(result.buildSecrets).toBe(`COMPOSER_AUTH=${auth}\n`);
    expect(result.buildEnv).toBe("NEXT_PUBLIC_SITE=https://shop.example.com\n");
    expect(result.buildEnv).not.toContain(token);
    expect(result.appEnv).not.toContain("COMPOSER_AUTH");
    expect(result.appEnv).not.toContain(token);
    expect(result.values.build).toEqual({
      COMPOSER_AUTH: auth,
      NEXT_PUBLIC_SITE: "https://shop.example.com",
    });
    expect(result.values.app).not.toHaveProperty("COMPOSER_AUTH");
    // It is one line of the build's secrets: an auth.json pasted over several lines is refused.
    await expect(
      assembleAppEnv({
        plan: plan(env.slice(0, 1)),
        ask: async () => ({ value: JSON.stringify(JSON.parse(auth), null, 2) }),
      }),
    ).rejects.toThrow("COMPOSER_AUTH must be a single line.");
  });

  it("takes the user's value for an alias whose service OpsCrew does not run", async () => {
    const env: Env = [{ name: "CELERY_BROKER_URL", secret: false, source: "derived" }];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: "CELERY_BROKER_URL=amqp://rabbit\n",
    });
    expect(parseDotenv(result.appEnv).get("CELERY_BROKER_URL")).toBe("amqp://rabbit");
  });
});

describe("assembleAppEnv: exact values", () => {
  it.each(["one\r\ntwo", "ends in one\r", "it's\r\nquoted\r\n"])(
    "reads back %j, which has a carriage return",
    (value) => {
      expect([...readAppEnvText(appEnvText({ A: "1", KEY: value, Z: "2" }))]).toEqual([
        ["A", "1"],
        ["KEY", value],
        ["Z", "2"],
      ]);
    },
  );

  it("returns every value exactly as set, next to the unchanged env-file texts", async () => {
    const tricky = `it's "quoted" $HOME \n and\na newline`;
    const secret = fakeSecret("stripe-live-key");
    const env: Env = [
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "TRICKY", secret: true, source: "user" },
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
      { name: "NEXT_PUBLIC_SITE", secret: false, source: "user" },
      { name: "SESSION_SECRET", secret: true, source: "generated" },
      { name: "DJANGO_DEBUG", secret: false, source: "user", optional: true },
    ];
    const answers: Record<string, string> = {
      TRICKY: tricky,
      STRIPE_SECRET_KEY: secret,
      NEXT_PUBLIC_SITE: "https://shop.example.com",
    };
    const result = await assembleAppEnv({
      plan: plan(env),
      ask: async (question) =>
        question.name in answers ? { value: answers[question.name] as string } : { skip: true },
      password: () => "generated-value-0123456789",
    });
    expect(result.values).toEqual({
      app: {
        DATABASE_URL: "postgresql://app:generated-value-0123456789@db:5432/app",
        SESSION_SECRET: "generated-value-0123456789",
        STRIPE_SECRET_KEY: secret,
        TRICKY: tricky,
      },
      build: { NEXT_PUBLIC_SITE: "https://shop.example.com" },
      db: { user: "app", name: "app", password: "generated-value-0123456789" },
      services: { db: { password: "generated-value-0123456789" } },
    });
    // The env-file texts are what they always were (the value with a quote is escaped for Compose).
    expect(result.appEnv).toBe(
      [
        "DATABASE_URL=postgresql://app:generated-value-0123456789@db:5432/app",
        "SESSION_SECRET=generated-value-0123456789",
        `STRIPE_SECRET_KEY=${secret}`,
        dotenvLine("TRICKY", tricky),
        "",
      ].join("\n"),
    );
    expect(result.buildEnv).toBe("NEXT_PUBLIC_SITE=https://shop.example.com\n");
    expect(result.defaulted).toEqual(["DJANGO_DEBUG"]);
  });
});

describe("assembleAppEnv: the services' variables from the catalog (FR-1314)", () => {
  const VERSIONS: Record<string, string> = {
    garage: "2.4",
    kafka: "4.3",
    mysql: "8.4",
    postgres: "17",
    rabbitmq: "4.3",
    valkey: "8",
  };
  const entry = (kind: string, extra: Record<string, unknown> = {}) => ({
    kind,
    version: VERSIONS[kind],
    memoryMb: 512,
    reason: "The app uses it.",
    licence: "test",
    ...extra,
  });
  const derived = (name: string, secret = false) => ({ name, secret, source: "derived" as const });
  const withComponents = (env: Env, components: Record<string, unknown>): DeployPlan =>
    DeployPlanSchema.parse({ ...plan(env), ...components });
  const HEX = /^[0-9a-f]{64}$/;

  it("fills each running service's variables, with secrets generated once and kept", async () => {
    const components = {
      services: [
        entry("mysql"),
        entry("rabbitmq", { variable: "CELERY_BROKER_URL" }),
        entry("valkey", { options: { mode: "queue" } }),
        entry("kafka"),
      ],
    };
    const env: Env = [derived("CELERY_BROKER_URL", true), derived("DATABASE_URL", true)];
    const first = await assembleAppEnv({ plan: withComponents(env, components), dotenvText: "" });
    const mysql = first.generated.services?.mysql;
    const rabbitmq = first.generated.services?.rabbitmq;
    expect(mysql?.password).toMatch(HEX);
    expect(mysql?.["root-password"]).toMatch(HEX);
    expect(rabbitmq?.password).toMatch(HEX);
    const queue = first.generated.services?.queue;
    expect(queue?.password).toMatch(HEX);
    // Kafka's password is made also without its login, which then reads none.
    const kafka = first.generated.services?.kafka;
    expect(kafka?.password).toMatch(HEX);
    const amqp = `amqp://app:${rabbitmq?.password}@rabbitmq:5672/%2F`;
    expect(first.values.app).toEqual({
      AMQP_URL: amqp,
      CELERY_BROKER_URL: amqp,
      DATABASE_URL: `mysql://app:${mysql?.password}@mysql:3306/app`,
      KAFKA_BOOTSTRAP_SERVERS: "kafka:9092",
      KAFKA_BROKERS: "kafka:9092",
      RABBITMQ_URL: amqp,
      REDIS_URL: `redis://:${queue?.password}@queue:6379`,
    });
    // For the services' own environment.
    expect(first.values.services).toEqual({ mysql, rabbitmq, queue, kafka });
    const again = await assembleAppEnv({
      plan: withComponents(env, components),
      dotenvText: "",
      previous: first.generated,
    });
    expect(again.values.app).toEqual(first.values.app);
    expect(again.generated).toEqual(first.generated);
  });

  it("gives DATABASE_URL to the database whose variable it is, and the other its own name", async () => {
    const components = {
      services: [
        entry("postgres", { variable: "POSTGRES_URL" }),
        entry("mysql", { variable: "DATABASE_URL" }),
      ],
    };
    const env: Env = [
      derived("DATABASE_URI", true),
      derived("DATABASE_URL", true),
      derived("POSTGRES_URL", true),
    ];
    const result = await assembleAppEnv({
      plan: withComponents(env, components),
      dotenvText: "",
      password: () => "pw",
    });
    expect(result.values.app).toEqual({
      // An alias of Postgres's address keeps Postgres's.
      DATABASE_URI: "postgresql://app:pw@db:5432/app",
      DATABASE_URL: "mysql://app:pw@mysql:3306/app",
      POSTGRES_URL: "postgresql://app:pw@db:5432/app",
    });
    expect(result.values.db?.password).toBe("pw");
  });

  it("generates CRON_SECRET once for the cron jobs that call the app's routes", async () => {
    const env: Env = [{ name: "CRON_SECRET", secret: true, source: "generated" }];
    const first = await assembleAppEnv({ plan: plan(env), dotenvText: "" });
    const secret = first.values.app.CRON_SECRET;
    expect(secret).toMatch(/^\S{32}$/);
    expect(first.generated.env).toMatchObject({ CRON_SECRET: secret });
    const again = await assembleAppEnv({ plan: plan(env), previous: first.generated });
    expect(again.values.app.CRON_SECRET).toBe(secret);
  });

  const storage = (provider: string, region: string) => ({
    provider,
    bucket: "mysite-uploads",
    region,
    expected: { storageGb: 10, egressGbPerMonth: 50 },
    price: { monthly: 0, currency: "USD", source: "test", checkedOn: "2026-10-19" },
  });

  it("gives Garage's keys, endpoint, region and bucket to the app", async () => {
    const env: Env = [
      derived("AWS_ACCESS_KEY_ID", true),
      derived("AWS_ENDPOINT_URL_S3"),
      derived("AWS_REGION"),
      derived("AWS_S3_ENDPOINT_URL"),
      derived("AWS_SECRET_ACCESS_KEY", true),
      derived("S3_BUCKET"),
    ];
    const result = await assembleAppEnv({
      plan: withComponents(env, {
        services: [entry("garage", { memoryMb: 64, variable: "AWS_S3_ENDPOINT_URL" })],
        storage: { objectStorage: storage("garage", "garage") },
      }),
      dotenvText: "",
    });
    const garage = result.generated.services?.garage;
    expect(garage?.["key-id"]).toMatch(/^GK[0-9a-f]{24}$/);
    expect(garage?.["rpc-secret"]).toMatch(HEX);
    expect(result.values.app).toEqual({
      AWS_ACCESS_KEY_ID: garage?.["key-id"],
      AWS_ENDPOINT_URL_S3: "http://garage:3900",
      AWS_REGION: "garage",
      AWS_S3_ENDPOINT_URL: "http://garage:3900",
      AWS_SECRET_ACCESS_KEY: garage?.["secret-key"],
      S3_BUCKET: "mysite-uploads",
    });
  });

  it("gives a provider's bucket its endpoint, region and name, and the user's stored key", async () => {
    const key = fakeSecret("aws-access-key-id");
    const secret = fakeSecret("aws-secret-access-key");
    const env: Env = [
      derived("AWS_ACCESS_KEY_ID", true),
      derived("AWS_BUCKET"),
      derived("AWS_DEFAULT_REGION"),
      derived("AWS_ENDPOINT_URL_S3"),
      derived("AWS_SECRET_ACCESS_KEY", true),
      derived("AWS_USE_PATH_STYLE_ENDPOINT"),
    ];
    const result = await assembleAppEnv({
      plan: withComponents(env, { storage: { objectStorage: storage("hetzner", "fsn1") } }),
      dotenvText: "",
      storage: { accessKeyId: key, secretAccessKey: secret },
    });
    expect(result.values.app).toMatchObject({
      AWS_ACCESS_KEY_ID: key,
      AWS_BUCKET: "mysite-uploads",
      AWS_DEFAULT_REGION: "fsn1",
      AWS_ENDPOINT_URL_S3: "https://fsn1.your-objectstorage.com",
      AWS_SECRET_ACCESS_KEY: secret,
      AWS_USE_PATH_STYLE_ENDPOINT: "true",
    });
  });

  it("gives R2's endpoint from the stored login, and asks for nothing without it", async () => {
    const env: Env = [
      derived("AWS_ACCESS_KEY_ID", true),
      derived("AWS_ENDPOINT_URL_S3"),
      derived("AWS_SECRET_ACCESS_KEY", true),
    ];
    const plan = withComponents(env, { storage: { objectStorage: storage("r2", "auto") } });
    const login = {
      accessKeyId: fakeSecret("aws-access-key-id"),
      secretAccessKey: fakeSecret("aws-secret-access-key"),
      endpoint: "https://0123abcd.r2.cloudflarestorage.com",
    };
    const result = await assembleAppEnv({ plan, dotenvText: "", storage: login });
    expect(result.values.app).toMatchObject({
      AWS_ACCESS_KEY_ID: login.accessKeyId,
      AWS_ENDPOINT_URL_S3: login.endpoint,
      AWS_SECRET_ACCESS_KEY: login.secretAccessKey,
    });
    // Without the login, the values are missing like any other.
    await expect(assembleAppEnv({ plan, dotenvText: "" })).rejects.toThrow(
      "Production values are missing for: AWS_ACCESS_KEY_ID, AWS_ENDPOINT_URL_S3, AWS_SECRET_ACCESS_KEY.",
    );
  });
});

describe("assembleAppEnv: a preview environment's env templates (ADR 0026)", () => {
  const ENV: Env = [
    { name: "DATABASE_URL", secret: true, source: "derived" },
    { name: "APP_ENV", secret: false, source: "derived" },
    { name: "APP_KEY", secret: true, source: "generated" },
    { name: "SECRET_KEY_BASE", secret: true, source: "generated" },
    { name: "CRON_SECRET", secret: true, source: "generated" },
    { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
    { name: "MAIL_FROM", secret: false, source: "user" },
    { name: "SENTRY_DSN", secret: true, source: "user", optional: true },
    { name: "NEXT_PUBLIC_STRIPE_KEY", secret: false, source: "user" },
  ];

  it("holds placeholders in each format and no value, keeping the user's values apart", async () => {
    const stripe = fakeSecret("stripe-live-key");
    const key = `base64:${Buffer.from(fakeSecret("generic-password")).toString("base64")}`;
    const result = await assembleAppEnv({
      plan: plan(ENV),
      // The file's own key and setting never replace what the preview server makes.
      dotenvText: `STRIPE_SECRET_KEY=${stripe}\nNEXT_PUBLIC_STRIPE_KEY=pk_test_x\nAPP_KEY=${key}\nAPP_ENV=local\nMAIL_FROM="Shop <shop@example.com>"\n`,
      previewTemplates: true,
      previous: { dbPassword: "an-earlier-password" },
      password: () => "never",
    });
    expect(parseDotenv(result.appEnv)).toEqual(
      new Map([
        ["APP_ENV", "production"],
        ["APP_KEY", "@SECRET:APP_KEY:b64k32@"],
        ["CRON_SECRET", "@SECRET:CRON_SECRET:hex32@"],
        ["DATABASE_URL", "postgresql://app:@SECRET:db-password:hex32@@db:5432/app"],
        ["SECRET_KEY_BASE", "@SECRET:SECRET_KEY_BASE:hex64@"],
      ]),
    );
    expect(result.values.services).toEqual({ db: { password: "@SECRET:db-password:hex32@" } });
    expect(result.preview).toEqual({
      values: { MAIL_FROM: "Shop <shop@example.com>", STRIPE_SECRET_KEY: stripe },
      missing: [],
    });
    expect(result.buildEnv).toBe("NEXT_PUBLIC_STRIPE_KEY=pk_test_x\n");
    expect(result.defaulted).toEqual(["SENTRY_DSN"]);
    // Nothing is generated or kept on this computer.
    expect(result.generated).toEqual({ env: {} });
    for (const text of [stripe, key, "an-earlier-password", "never"]) {
      expect(result.appEnv).not.toContain(text);
    }
  });

  it("lists the required values the file lacks instead of stopping", async () => {
    const result = await assembleAppEnv({ plan: plan(ENV), previewTemplates: true });
    expect(result.preview).toEqual({
      values: {},
      missing: ["STRIPE_SECRET_KEY", "MAIL_FROM", "NEXT_PUBLIC_STRIPE_KEY"],
    });
  });

  it("gives Garage's key id its own format", async () => {
    const result = await assembleAppEnv({
      plan: DeployPlanSchema.parse({
        ...plan([{ name: "AWS_ACCESS_KEY_ID", secret: true, source: "derived" }]),
        services: [
          {
            kind: "garage",
            version: "2.4",
            memoryMb: 64,
            reason: "The app stores files.",
            licence: "test",
          },
        ],
        storage: {
          objectStorage: {
            provider: "garage",
            bucket: "mysite-uploads",
            region: "garage",
            expected: { storageGb: 10, egressGbPerMonth: 50 },
            price: { monthly: 0, currency: "USD", source: "test", checkedOn: "2026-10-19" },
          },
        },
      }),
      previewTemplates: true,
    });
    expect(result.values.app.AWS_ACCESS_KEY_ID).toBe("@SECRET:garage-key-id:gk@");
    expect(result.values.services.garage).toEqual({
      "rpc-secret": "@SECRET:garage-rpc-secret:hex32@",
      "key-id": "@SECRET:garage-key-id:gk@",
      "secret-key": "@SECRET:garage-secret-key:hex32@",
    });
  });
});

describe("assembleAppEnv: a PHP app's settings (US8)", () => {
  const VERSIONS: Record<string, string> = { mysql: "8.4", mariadb: "12.3", postgres: "17" };
  const entry = (kind: string, extra: Record<string, unknown> = {}) => ({
    kind,
    version: VERSIONS[kind] ?? "8",
    memoryMb: 512,
    reason: "The app uses it.",
    licence: "test",
    ...extra,
  });
  const derived = (name: string, secret = false) => ({ name, secret, source: "derived" as const });
  const on = (env: Env, services: unknown[], dns?: Record<string, unknown>): DeployPlan =>
    DeployPlanSchema.parse({ ...plan(env, dns), services });
  /** The split settings a plain PHP app reads, as design plans them. */
  const SPLIT: Env = [
    derived("DB_DATABASE"),
    derived("DB_HOST"),
    derived("DB_PASSWORD", true),
    derived("DB_PORT"),
    derived("DB_USERNAME"),
  ];

  it.each([
    ["mysql", "mysql", "3306"],
    ["mariadb", "mariadb", "3306"],
    ["postgres", "db", "5432"],
  ])(
    "gives the split settings from %s, its generated password among them",
    async (kind, host, port) => {
      const result = await assembleAppEnv({ plan: on(SPLIT, [entry(kind)]), dotenvText: "" });
      const password = result.values.services[host]?.password;
      expect(password).toMatch(/^\S{16,}$/);
      expect(result.values.app).toEqual({
        DATABASE_URL: expect.stringContaining(`:${password}@${host}:${port}/app`),
        DB_DATABASE: "app",
        DB_HOST: host,
        DB_PASSWORD: password,
        DB_PORT: port,
        DB_USERNAME: "app",
      });
      expect(result.defaulted).toEqual([]);
    },
  );

  it("gives the other names an app reads them by, only with DB_HOST", async () => {
    const names: Env = [
      derived("DB_HOST"),
      derived("DB_NAME"),
      derived("DB_PASS", true),
      derived("DB_USER"),
    ];
    const result = await assembleAppEnv({
      plan: on(names, [entry("mysql")]),
      dotenvText: "",
      password: () => "pw",
    });
    expect(result.values.app).toMatchObject({
      DB_HOST: "mysql",
      DB_NAME: "app",
      DB_PASS: "pw",
      DB_USER: "app",
    });
    // Without DB_HOST the app reads its database another way: DB_NAME is the user's.
    const own: Env = [{ name: "DB_NAME", secret: false, source: "user" }];
    const alone = await assembleAppEnv({
      plan: on(own, [entry("mysql")]),
      dotenvText: "DB_NAME=shop\n",
    });
    expect(alone.values.app.DB_NAME).toBe("shop");
  });

  it("takes the split settings from the SQL database that has DATABASE_URL", async () => {
    const result = await assembleAppEnv({
      plan: on(SPLIT, [
        entry("postgres", { variable: "POSTGRES_URL" }),
        entry("mysql", { variable: "DATABASE_URL" }),
      ]),
      dotenvText: "",
      password: () => "pw",
    });
    expect(result.values.app).toMatchObject({ DB_HOST: "mysql", DB_PORT: "3306" });
  });

  it("derives APP_URL from the domain over HTTPS, else the server's address", async () => {
    const env: Env = [derived("APP_URL")];
    const domain = await assembleAppEnv({
      plan: on(env, [], { provider: "none", domain: "shop.example.com", www: true }),
      dotenvText: "APP_URL=http://localhost\n",
      serverHost: ADDRESS,
    });
    expect(domain.values.app.APP_URL).toBe("https://shop.example.com");
    const address = await assembleAppEnv({ plan: on(env, []), serverHost: ADDRESS });
    expect(address.values.app.APP_URL).toBe(`http://${ADDRESS}`);
    const later = await assembleAppEnv({ plan: on(env, []), dotenvText: "" });
    expect(later.values.app.APP_URL).toBeUndefined();
    expect(later.unresolved).toEqual(["APP_URL"]);
  });

  it("derives Symfony's DEFAULT_URI as APP_URL", async () => {
    const env: Env = [derived("DEFAULT_URI")];
    const domain = await assembleAppEnv({
      plan: on(env, [], { provider: "none", domain: "shop.example.com", www: true }),
      dotenvText: "DEFAULT_URI=http://localhost\n",
      serverHost: ADDRESS,
    });
    expect(domain.values.app.DEFAULT_URI).toBe("https://shop.example.com");
    const address = await assembleAppEnv({ plan: on(env, []), serverHost: ADDRESS });
    expect(address.values.app.DEFAULT_URI).toBe(`http://${ADDRESS}`);
    const later = await assembleAppEnv({ plan: on(env, []), dotenvText: "" });
    expect(later.unresolved).toEqual(["DEFAULT_URI"]);
    // It holds the app's address, no secret.
    expect(addressVariable("DEFAULT_URI")).toBe(true);
  });

  it("derives Phoenix's PHX_HOST from plan.dns.domain, else serverHost (B5)", async () => {
    const env: Env = [derived("PHX_HOST")];
    const domain = await assembleAppEnv({
      plan: on(env, [], { provider: "cloudflare", domain: "shop.example.com" }),
      dotenvText: "PHX_HOST=localhost\n",
    });
    expect(domain.values.app.PHX_HOST).toBe("shop.example.com");
    const address = await assembleAppEnv({ plan: on(env, []), serverHost: ADDRESS });
    expect(address.values.app.PHX_HOST).toBe(ADDRESS);
    const local = DeployPlanSchema.parse({
      ...on(env, []),
      target: {
        provider: "localhost",
        mode: "local-compose",
        arch: "amd64",
        ports: { https: 8443, http: 8080 },
        image: "local-build",
        edge: "caddy",
      },
    });
    const here = await assembleAppEnv({ plan: local, serverHost: "mysite.localhost" });
    expect(here.values.app.PHX_HOST).toBe("mysite.localhost");
    const later = await assembleAppEnv({ plan: on(env, []), dotenvText: "" });
    expect(later.unresolved).toEqual(["PHX_HOST"]);
    expect(addressVariable("PHX_HOST")).toBe(true);
  });

  it("derives APP_URL, DEFAULT_URI and origins on this computer as the app's HTTPS address there, with its port", async () => {
    const env: Env = [
      derived("ALLOWED_HOSTS"),
      derived("APP_URL"),
      derived("CSRF_TRUSTED_ORIGINS"),
      derived("DEFAULT_URI"),
    ];
    for (const [https, port] of [
      [443, ""],
      [8443, ":8443"],
    ] as const) {
      const local = DeployPlanSchema.parse({
        ...on(env, []),
        target: {
          provider: "localhost",
          mode: "local-compose",
          arch: "amd64",
          ports: { https, http: https === 443 ? 80 : 8080 },
          image: "local-build",
          edge: "caddy",
        },
      });
      const here = await assembleAppEnv({ plan: local, serverHost: "mysite.localhost" });
      expect(here.values.app).toEqual({
        ALLOWED_HOSTS: "mysite.localhost",
        APP_URL: `https://mysite.localhost${port}`,
        CSRF_TRUSTED_ORIGINS: `https://mysite.localhost${port}`,
        DEFAULT_URI: `https://mysite.localhost${port}`,
      });
    }
  });

  it("gives a plain PHP app's APP_ENV and APP_DEBUG their production values", async () => {
    const env: Env = [derived("APP_DEBUG"), derived("APP_ENV")];
    const result = await assembleAppEnv({ plan: on(env, []), dotenvText: "" });
    expect(result.values.app).toEqual({ APP_DEBUG: "false", APP_ENV: "production" });
  });

  it("keeps the values that chose a service: the database's connection and Redis's settings", async () => {
    const env: Env = [
      derived("CACHE_STORE"),
      derived("DB_CONNECTION"),
      derived("QUEUE_CONNECTION"),
      derived("SESSION_DRIVER"),
    ];
    const valkey = entry("valkey", { options: { mode: "queue" } });
    const both = on(env, [entry("postgres"), valkey]);
    const result = await assembleAppEnv({ plan: both, dotenvText: "" });
    expect(result.values.app).toMatchObject({
      CACHE_STORE: "redis",
      DB_CONNECTION: "pgsql",
      QUEUE_CONNECTION: "redis",
      SESSION_DRIVER: "redis",
    });
    for (const kind of ["mysql", "mariadb"]) {
      const sql = await assembleAppEnv({
        plan: on([derived("DB_CONNECTION")], [entry(kind)]),
        dotenvText: "",
      });
      expect(sql.values.app.DB_CONNECTION, kind).toBe(kind);
    }
    expect([...serviceFilledNames(both)].sort()).toEqual([
      "CACHE_STORE",
      "DATABASE_URL",
      "DB_CONNECTION",
      "QUEUE_CONNECTION",
      "REDIS_URL",
      "SESSION_DRIVER",
    ]);
  });

  it("gives Laravel the connection of a hosting account's database, which runs as no service", async () => {
    const hosting = (engine: "mysql" | "mariadb" | "postgres") =>
      DeployPlanSchema.parse({
        ...plan([derived("DB_CONNECTION")], { provider: "none", domain: "notes.example.com" }),
        services: [],
        target: {
          provider: "hosting",
          panel: "cpanel",
          app: "php",
          webRoot: "public",
          database: { engine, name: "notes" },
          cron: [],
          docroot: "direct",
        },
      });
    for (const [engine, connection] of [
      ["postgres", "pgsql"],
      ["mysql", "mysql"],
      ["mariadb", "mariadb"],
    ] as const) {
      const result = await assembleAppEnv({ plan: hosting(engine), dotenvText: "" });
      expect(result.values.app.DB_CONNECTION, engine).toBe(connection);
    }
    expect(serviceFilledNames(hosting("postgres")).has("DB_CONNECTION")).toBe(true);
  });

  it("gives Laravel's split Redis settings from the Redis it reaches, its password among them", async () => {
    const env: Env = [
      derived("REDIS_HOST"),
      derived("REDIS_PASSWORD", true),
      derived("REDIS_PORT"),
    ];
    for (const kind of ["valkey", "redis", "dragonfly"]) {
      const services = [
        entry(kind, {
          name: "cache",
          version: kind === "dragonfly" ? "2" : "8",
          options: { mode: "cache" },
        }),
      ];
      const result = await assembleAppEnv({ plan: on(env, services), dotenvText: "" });
      const password = result.values.services.cache?.password;
      expect(password, kind).toMatch(/^[0-9a-f]{64}$/);
      expect(result.values.app, kind).toEqual({
        REDIS_HOST: "cache",
        REDIS_PASSWORD: password,
        REDIS_PORT: "6379",
        REDIS_URL: `redis://:${password}@cache:6379`,
      });
    }
    // A preview's template keeps the placeholder whole.
    const preview = await assembleAppEnv({
      plan: on(env, [entry("valkey", { name: "cache", options: { mode: "cache" } })]),
      previewTemplates: true,
    });
    expect(preview.values.app.REDIS_PASSWORD).toBe("@SECRET:cache-password:hex32@");
  });

  it("lists the split settings among what the services fill", () => {
    expect([...serviceFilledNames(on(SPLIT, [entry("mysql")]))].sort()).toEqual([
      "DATABASE_URL",
      ...SPLIT.map((variable) => variable.name),
    ]);
    expect(serviceFilledNames(on(SPLIT, []))).toEqual(new Set());
  });
});

describe("the values OpsCrew keeps between runs (048)", () => {
  const STRIPE = fakeSecret("stripe-live-key", "kept");
  const env: Env = [...DJANGO, { name: "STRIPE_SECRET_KEY", secret: true, source: "user" }];

  it("reads every form dotenvLine writes back to the value", () => {
    const pem = fakeSecret("private-key-pem", "kept-pem");
    for (const value of [
      "plain-value_1.2:3/4@5+6=7",
      "with space",
      `it's "quoted"`,
      `backslash $HOME $$ and "quotes"\nline two`,
      pem,
      "",
    ]) {
      expect(readDotenvLine(dotenvLine("NAME", value))).toEqual(["NAME", value]);
    }
    expect(readDotenvLine("# a comment")).toBeUndefined();
  });

  it("renders the app's env file and the build lines sorted by name", () => {
    expect(appEnvText({ B: "two words", A: "1" })).toBe("A=1\nB='two words'\n");
    expect(appEnvText({})).toBe("\n");
    expect(buildLinesText({ VITE_B: "b", NEXT_PUBLIC_A: "a" })).toBe("NEXT_PUBLIC_A=a\nVITE_B=b\n");
  });

  it("offers a terminal to keep a kept value", async () => {
    const asked: EnvQuestion[] = [];
    const result = await assembleAppEnv({
      plan: plan(env),
      serverHost: ADDRESS,
      kept: { STRIPE_SECRET_KEY: STRIPE },
      ask: async (question) => {
        asked.push(question);
        return question.keptValueAvailable === true ? { keep: true } : { skip: true };
      },
    });
    expect(asked.map((q) => [q.name, q.keptValueAvailable])).toEqual([
      ["DJANGO_DEBUG", undefined],
      ["STRIPE_SECRET_KEY", true],
    ]);
    expect(result.values.app.STRIPE_SECRET_KEY).toBe(STRIPE);
  });

  it("lets the values file win over a kept value, and fills a value it lacks", async () => {
    const other = fakeSecret("stripe-live-key", "file");
    const fromFile = await assembleAppEnv({
      plan: plan(env),
      dotenvText: `STRIPE_SECRET_KEY=${other}\n`,
      serverHost: ADDRESS,
      kept: { STRIPE_SECRET_KEY: STRIPE },
    });
    expect(fromFile.values.app.STRIPE_SECRET_KEY).toBe(other);
    const fromKept = await assembleAppEnv({
      plan: plan(env),
      dotenvText: "",
      serverHost: ADDRESS,
      kept: { STRIPE_SECRET_KEY: STRIPE },
    });
    expect(fromKept.values.app.STRIPE_SECRET_KEY).toBe(STRIPE);
  });

  it("never takes a kept value for a generated or derived one", async () => {
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: `STRIPE_SECRET_KEY=${STRIPE}\n`,
      serverHost: ADDRESS,
      previous: { env: { DJANGO_SECRET_KEY: "kept-generated" } },
      kept: { DJANGO_SECRET_KEY: "stale", DATABASE_URL: "stale", DJANGO_ALLOWED_HOSTS: "stale" },
    });
    expect(result.values.app.DJANGO_SECRET_KEY).toBe("kept-generated");
    expect(result.values.app.DATABASE_URL).not.toBe("stale");
    expect(result.values.app.DJANGO_ALLOWED_HOSTS).toBe(ADDRESS);
  });

  it("still marks keptValueAvailable when local .env also defines the same variable (#202)", async () => {
    const localVal = fakeSecret("stripe-live-key", "local");
    const asked: EnvQuestion[] = [];
    const result = await assembleAppEnv({
      plan: plan(env),
      dotenvText: `STRIPE_SECRET_KEY=${localVal}\n`,
      serverHost: ADDRESS,
      kept: { STRIPE_SECRET_KEY: STRIPE },
      ask: async (question) => {
        asked.push(question);
        return question.keptValueAvailable === true ? { keep: true } : { skip: true };
      },
    });
    expect(asked.find((q) => q.name === "STRIPE_SECRET_KEY")).toMatchObject({
      localValueAvailable: true,
      keptValueAvailable: true,
    });
    expect(result.values.app.STRIPE_SECRET_KEY).toBe(STRIPE);
  });

  it("supports askBatch with hasRecordedValues and resolves keep/useLocal/value/skip (#202)", async () => {
    const localDebug = "false";
    const received: { names: string[]; hasRecordedValues: boolean }[] = [];
    const result = await assembleAppEnv({
      plan: plan([
        ...env,
        { name: "EXTRA_KEY", secret: false, source: "user", optional: true },
        { name: "NEXT_PUBLIC_API_URL", secret: false, source: "user" },
      ]),
      dotenvText: `DJANGO_DEBUG=${localDebug}\nSTRIPE_SECRET_KEY=local-ignored\n`,
      serverHost: ADDRESS,
      kept: { STRIPE_SECRET_KEY: STRIPE },
      hasRecordedValues: true,
      ask: async () => {
        throw new Error("ask should not be called when askBatch is provided");
      },
      askBatch: async (questions, context) => {
        received.push({
          names: questions.map((q) => q.name),
          hasRecordedValues: context.hasRecordedValues,
        });
        return {
          DJANGO_DEBUG: { useLocal: true },
          STRIPE_SECRET_KEY: { keep: true },
          EXTRA_KEY: { skip: true },
          NEXT_PUBLIC_API_URL: { value: "https://api.example.com" },
        };
      },
    });
    expect(received).toEqual([
      {
        names: ["DJANGO_DEBUG", "STRIPE_SECRET_KEY", "EXTRA_KEY", "NEXT_PUBLIC_API_URL"],
        hasRecordedValues: true,
      },
    ]);
    expect(result.values.app.DJANGO_DEBUG).toBe("false");
    expect(result.values.app.STRIPE_SECRET_KEY).toBe(STRIPE);
    expect(result.values.build.NEXT_PUBLIC_API_URL).toBe("https://api.example.com");
    expect(result.defaulted).toEqual(["EXTRA_KEY"]);
  });
});

describe("sqliteVariableValue", () => {
  it("uses absolute storage.sqlite.dir directly without prefixing appRoot", () => {
    const base = plan([]);
    const ownPlan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        build: {
          builder: "own-dockerfile",
          chosen: "auto",
          reason: "Dockerfile found",
          runtime: { language: "php", version: "8.4" },
          probe: "php",
          workdir: "/var/www/html",
        },
      },
      deploy: { ...base.deploy, strategy: "recreate" },
      storage: { sqlite: { dir: "/var/lib/app/db" } },
    });
    expect(sqliteVariableValue("DB_DATABASE", ownPlan)).toBe("/var/lib/app/db/database.sqlite");
    expect(sqliteVariableValue("DATABASE_URL", ownPlan)).toBe("file:/var/lib/app/db/app.db");

    const relativePlan = DeployPlanSchema.parse({
      ...ownPlan,
      storage: { sqlite: { dir: "storage/database" } },
    });
    expect(sqliteVariableValue("DB_DATABASE", relativePlan)).toBe(
      "/var/www/html/storage/database/database.sqlite",
    );
    expect(sqliteVariableValue("DATABASE_URL", relativePlan)).toBe(
      "file:/var/www/html/storage/database/app.db",
    );
  });
});
