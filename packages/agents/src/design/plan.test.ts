import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import { detectProject } from "@opscrew/detect";
import { releaseVariables } from "@opscrew/iac-templates";
import {
  DeployPlanSchema,
  type ProjectFacts,
  parseArtifact,
  serializeArtifact,
  serviceOf,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { phpRuntimeSignals, withWordPressFacts } from "../analyze/php";
import { assembleAppEnv, parseDotenv, urlService } from "../shared";
import {
  autoBuild,
  euCatalog,
  makeFacts,
  makeRequirements,
  nextPostgresFacts,
  staticSpaFacts,
} from "../testing";
import { deriveCodeChanges } from "./code-changes";
import { appNameFor, designComponents } from "./components";
import { buildDesignOptions } from "./options";
import { appPortFor, optionToPlan, unknownPortWarning } from "./plan";
import { selfHostedServices } from "./sizing";

const NOW = new Date("2026-10-11T12:00:00.000Z");

describe("optionToPlan names behind Cloudflare's proxy", () => {
  it("refuses a proxied domain two levels below its zone, and allows it off Cloudflare", async () => {
    const facts = staticSpaFacts();
    const deep = makeRequirements({ dnsProvider: "cloudflare", domain: "api.shop.example.com" });
    const [option] = await buildDesignOptions({ facts, requirements: deep, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    expect(() =>
      optionToPlan(option, {
        facts,
        requirements: deep,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "Cloudflare's free certificate covers only example.com and *.example.com, so api.shop.example.com would fail HTTPS at Cloudflare's edge. plan.yaml was not changed.",
        hint: "In `opscrew interview`, use a name one level below example.com, such as api-shop.example.com, or answer other for dnsProvider to manage its DNS yourself, without Cloudflare's proxy.",
      }),
    );
    const other = { ...deep, dnsProvider: "other" as const };
    const plan = optionToPlan(option, {
      facts,
      requirements: other,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
    expect(plan.dns).toMatchObject({ provider: "none", domain: "api.shop.example.com" });
  });
});

describe("optionToPlan", () => {
  it("writes a valid plan for a Next.js + Postgres app behind Cloudflare", async () => {
    const facts = nextPostgresFacts();
    const requirements = makeRequirements({
      expectedMonthlyUsers: "1k-10k",
      dataCriticality: "critical",
      dnsProvider: "cloudflare",
      domain: "shop.example.com",
      keepExternalServices: {},
    });
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const codeChanges = deriveCodeChanges(facts, "generated-dockerfile");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges,
      build: autoBuild(facts),
    });

    expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
    // Round-trips through the YAML artefact unchanged.
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
    expect(plan).toMatchObject({
      schemaVersion: 1,
      createdAt: "2026-10-11T12:00:00.000Z",
      updatedAt: "2026-10-11T12:00:00.000Z",
      app: {
        name: "acme-shop",
        port: 3000,
        healthPath: "/api/health",
        buildContext: ".",
        dockerfile: "Dockerfile",
      },
      target: {
        provider: "hetzner",
        mode: "vps-compose",
        location: "nbg1",
        serverType: "cx33",
        image: "ubuntu-24.04",
        backups: true,
      },
      services: [
        {
          ...selfHostedServices({ postgres: true, redis: false })[0],
          reason: "The app uses PostgreSQL through pg.",
        },
      ],
      externalServices: [],
      dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true, www: false },
      cicd: {
        provider: "github-actions",
        registry: "ghcr",
        branch: "trunk",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
      },
      security: { httpAllowedFrom: "edge" },
      infra: { engine: "auto", dir: "opscrew/infra/prod", stateEncryption: true },
    });
    expect(plan.cost).toEqual(option.cost);
    expect(plan.codeChanges).toEqual(codeChanges);
    expect(plan.app.env).toEqual([
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "NEXTAUTH_SECRET", secret: true, source: "generated" },
      { name: "NEXT_PUBLIC_SITE_URL", secret: false, source: "user" },
    ]);
  });

  it("builds the user's own Dockerfile from where detection found it", async () => {
    const facts = nextPostgresFacts({ docker: { dockerfile: "docker/Dockerfile.prod" } });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const build = autoBuild(facts);
    expect(build.builder).toBe("own-dockerfile");
    const plan = optionToPlan(option, { facts, requirements, now: NOW, codeChanges: [], build });
    expect(plan.app).toMatchObject({ dockerfile: "docker/Dockerfile.prod", buildContext: "." });
  });

  describe("an app in a subfolder", () => {
    const planOf = async (facts: ProjectFacts) => {
      const requirements = makeRequirements();
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const build = autoBuild(facts);
      return optionToPlan(option, { facts, requirements, now: NOW, codeChanges: [], build });
    };

    it("is built from its folder with Buildpacks or Railpack", async () => {
      const go = makeFacts({
        languages: ["go"],
        runtimeVersions: { go: "1.26" },
        appDir: "services/api",
      });
      expect((await planOf(go)).app).toMatchObject({
        build: { builder: "buildpacks" },
        buildContext: "services/api",
      });
      const rust = makeFacts({ languages: ["rust"], appDir: "services/api" });
      expect((await planOf(rust)).app).toMatchObject({
        build: { builder: "railpack" },
        buildContext: "services/api",
      });
    });

    it("records the workspace packages its build uses, whose changes deploy it", async () => {
      const member = nextPostgresFacts({
        monorepo: true,
        appDir: "apps/web",
        workspacePackages: ["packages/tokens", "packages/ui"],
      });
      const plan = await planOf(member);
      expect(plan.app.sharedPaths).toEqual(["packages/tokens", "packages/ui"]);
      expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
      // None: the field stays out of plan.yaml.
      const alone = await planOf(nextPostgresFacts({ monorepo: true, appDir: "apps/web" }));
      expect(alone.app.sharedPaths).toBeUndefined();
      expect(serializeArtifact("plan", alone)).not.toContain("sharedPaths");
    });

    it("is built from the repository root as a JavaScript workspace member or with a Dockerfile", async () => {
      const member = makeFacts({ packageManager: "bun", monorepo: true, appDir: "apps/api" });
      expect((await planOf(member)).app).toMatchObject({
        build: { builder: "railpack" },
        buildContext: ".",
      });
      // OpsCrew's Dockerfile copies the app's folder from the repository root.
      const node = await planOf(nextPostgresFacts({ monorepo: true, appDir: "apps/web" }));
      expect(node.app).toMatchObject({
        build: { builder: "generated-dockerfile" },
        buildContext: ".",
        dockerfile: "apps/web/Dockerfile",
      });
    });
  });

  it("serves a static site on 8080 with / as the health path and no DNS", async () => {
    const facts = staticSpaFacts();
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    expect(plan.app).toMatchObject({ name: "landing", port: 8080, healthPath: "/", env: [] });
    expect(plan.dns).toEqual({ provider: "none", proxied: false, www: false });
    expect(plan.security.httpAllowedFrom).toBe("any");
    expect(plan.createdAt).toBe("2026-10-01T00:00:00.000Z");
    expect(plan.updatedAt).toBe(NOW.toISOString());
    expect(plan.cicd.branch).toBe("main");
  });

  it("keeps Supabase external without a Postgres container", async () => {
    const facts = nextPostgresFacts({
      services: [
        { kind: "postgres", evidence: ["env:DATABASE_URL"] },
        { kind: "supabase", evidence: ["dependency:@supabase/supabase-js"] },
      ],
    });
    const requirements = makeRequirements({
      keepExternalServices: { supabase: true },
      dnsProvider: "other",
      domain: "app.example.org",
    });
    const options = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    for (const option of options) {
      const plan = optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      });
      expect(serviceOf(plan, "postgres")).toBeUndefined();
      expect(plan.externalServices).toEqual(["postgres", "supabase"]);
      expect(plan.app.env.find((v) => v.name === "DATABASE_URL")?.source).toBe("user");
      expect(plan.dns).toMatchObject({ provider: "none", domain: "app.example.org" });
    }
  });

  it("marks variables with a default as optional and derives host lists (Django)", async () => {
    const variable = (name: string, extra: { secretLikely?: boolean; hasDefault?: boolean }) => ({
      name,
      files: ["mysite/settings.py"],
      clientExposed: false,
      secretLikely: extra.secretLikely ?? false,
      ...(extra.hasDefault !== undefined ? { hasDefault: extra.hasDefault } : {}),
    });
    const facts = makeFacts({
      languages: ["python"],
      frameworks: [{ name: "django", path: "." }],
      envVars: [
        variable("API_TOKEN", { secretLikely: true }),
        variable("CSRF_TRUSTED_ORIGINS", {}),
        variable("DATABASE_URL", { secretLikely: true }),
        variable("DJANGO_ALLOWED_HOSTS", { hasDefault: true }),
        variable("DJANGO_DEBUG", { hasDefault: true }),
        variable("DJANGO_SECRET_KEY", { secretLikely: true }),
        variable("LOG_LEVEL", { hasDefault: false }),
        // `os.environ.get("SIGNING_KEY", "dev-insecure")`: a secret's default is a placeholder.
        variable("SIGNING_KEY", { secretLikely: true, hasDefault: true }),
      ],
      services: [{ kind: "postgres", evidence: ["dependency:psycopg"] }],
    });
    const requirements = makeRequirements({ domain: "shop.example.com", dnsProvider: "other" });
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
    expect(plan.app.env).toEqual([
      { name: "API_TOKEN", secret: true, source: "user" },
      { name: "CSRF_TRUSTED_ORIGINS", secret: false, source: "derived" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "DJANGO_ALLOWED_HOSTS", secret: false, source: "derived", optional: true },
      { name: "DJANGO_DEBUG", secret: false, source: "user", optional: true },
      { name: "DJANGO_SECRET_KEY", secret: true, source: "generated" },
      { name: "LOG_LEVEL", secret: false, source: "user" },
      { name: "SIGNING_KEY", secret: true, source: "user" },
    ]);
    // The plan never holds the domain or the server's address as a value, only names.
    expect(parseArtifact("plan", serializeArtifact("plan", plan), "plan.yaml")).toEqual(plan);
  });

  it("adds REDIS_URL as a derived variable when Redis runs on the server", async () => {
    const facts = makeFacts({
      languages: ["python"],
      frameworks: [{ name: "fastapi", path: "." }],
      services: [{ kind: "redis", evidence: ["dependency:redis"] }],
    });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
    expect(serviceOf(plan, "valkey")).toBeDefined();
    expect(plan.app.env).toEqual([{ name: "REDIS_URL", secret: true, source: "derived" }]);
    expect(plan.app.port).toBe(8000);
    expect(plan.app.healthPath).toBe("/health");
  });
});

describe("connection settings under the app's own names (FR-814)", () => {
  type EnvVar = ProjectFacts["envVars"][number];
  const variable = (name: string, extra: Partial<EnvVar> = {}): EnvVar => ({
    name,
    files: ["app/project/config.py"],
    clientExposed: false,
    secretLikely: false,
    ...extra,
  });
  const envVars = [
    variable("BROKER_URL"),
    variable("CELERY_BROKER_URI"),
    variable("CELERY_RESULT_BACKEND"),
    // `getenv("DATABASE_URI", "sqlite://")`: the default is for development only.
    variable("DATABASE_URI", { secretLikely: true, hasDefault: true }),
    variable("FLASK_ENV", { hasDefault: true }),
    variable("FLASK_JWT_SECRET_KEY", { secretLikely: true }),
    variable("FLASK_MAIL_PASSWORD", { secretLikely: true }),
    variable("FLASK_REDIS_URL"),
    variable("FLASK_SECRET_KEY", { secretLikely: true }),
    variable("MAPBOX_API_KEY", { secretLikely: true }),
    variable("SQLALCHEMY_DATABASE_URI", { secretLikely: true }),
    variable("STRIPE_SECRET_KEY", { secretLikely: true }),
  ];

  const BOTH: ProjectFacts["services"] = [
    { kind: "postgres", evidence: ["dependency:psycopg2-binary"] },
    { kind: "queue", evidence: ["dependency:celery"] },
    { kind: "redis", evidence: ["dependency:flask-redis"] },
  ];

  async function planFor(services: ProjectFacts["services"], vars: EnvVar[] = envVars) {
    const facts = makeFacts({
      languages: ["python"],
      frameworks: [{ name: "flask", path: "." }],
      envVars: vars,
      services,
    });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    return optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
  }

  it("derives aliases of the planned Postgres and Redis, and generates Flask secret keys", async () => {
    const plan = await planFor(BOTH);
    expect(plan.services).toEqual([
      expect.objectContaining({ name: "db", kind: "postgres", version: "17", memoryMb: 512 }),
      expect.objectContaining({
        name: "cache",
        kind: "valkey",
        version: "8",
        memoryMb: 128,
        options: { mode: "cache" },
      }),
    ]);
    expect(plan.services.every((s) => s.enabled && s.reason !== "" && s.licence !== "")).toBe(true);
    expect(plan.app.env).toEqual([
      { name: "BROKER_URL", secret: true, source: "derived" },
      { name: "CELERY_BROKER_URI", secret: true, source: "derived" },
      { name: "CELERY_RESULT_BACKEND", secret: true, source: "derived" },
      { name: "DATABASE_URI", secret: true, source: "derived" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "FLASK_ENV", secret: false, source: "user", optional: true },
      { name: "FLASK_JWT_SECRET_KEY", secret: true, source: "generated" },
      { name: "FLASK_MAIL_PASSWORD", secret: true, source: "user" },
      { name: "FLASK_REDIS_URL", secret: true, source: "derived" },
      { name: "FLASK_SECRET_KEY", secret: true, source: "generated" },
      { name: "MAPBOX_API_KEY", secret: true, source: "user" },
      { name: "REDIS_URL", secret: true, source: "derived" },
      { name: "SQLALCHEMY_DATABASE_URI", secret: true, source: "derived" },
      // Another provider's secret key is a credential the user supplies.
      { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
    ]);
  });

  it("generates only keys the app signs with itself, never another provider's key", async () => {
    const plan = await planFor(BOTH, [
      variable("FLASK_AWS_SECRET_KEY", { secretLikely: true }),
      variable("FLASK_RECAPTCHA_SECRET_KEY", { secretLikely: true }),
      variable("FLASK_STRIPE_SECRET_KEY", { secretLikely: true }),
      variable("FLASK_WTF_CSRF_SECRET_KEY", { secretLikely: true }),
    ]);
    const sources = Object.fromEntries(plan.app.env.map((v) => [v.name, v.source]));
    expect(sources).toMatchObject({
      FLASK_AWS_SECRET_KEY: "user",
      FLASK_RECAPTCHA_SECRET_KEY: "user",
      FLASK_STRIPE_SECRET_KEY: "user",
      FLASK_WTF_CSRF_SECRET_KEY: "generated",
    });
  });

  it("never derives client-exposed names, other engines or non-production databases", async () => {
    const plan = await planFor(BOTH, [
      variable("MONGO_DATABASE_URL", { secretLikely: true }),
      variable("NEXT_PUBLIC_DATABASE_URL", { clientExposed: true }),
      variable("TEST_DATABASE_URL", { secretLikely: true }),
      variable("VITE_DATABASE_URL", { clientExposed: true }),
    ]);
    const sources = Object.fromEntries(plan.app.env.map((v) => [v.name, v.source]));
    expect(sources).toEqual({
      DATABASE_URL: "derived",
      MONGO_DATABASE_URL: "user",
      NEXT_PUBLIC_DATABASE_URL: "user",
      REDIS_URL: "derived",
      TEST_DATABASE_URL: "user",
      VITE_DATABASE_URL: "user",
    });
  });

  it("keeps a variable whose committed example gives another kind of URL user-supplied", async () => {
    const plan = await planFor(BOTH, [
      variable("CELERY_BROKER_URL", { urlScheme: "amqp" }),
      variable("CELERY_RESULT_BACKEND", { urlScheme: "other" }),
      variable("DB_URL", { secretLikely: false, urlScheme: "mysql" }),
      variable("FLASK_REDIS_URL", { urlScheme: "redis" }),
      variable("SQLALCHEMY_DATABASE_URI", { secretLikely: true, urlScheme: "postgres" }),
    ]);
    expect(plan.app.env).toEqual([
      { name: "CELERY_BROKER_URL", secret: false, source: "user" },
      { name: "CELERY_RESULT_BACKEND", secret: false, source: "user" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "DB_URL", secret: false, source: "user" },
      { name: "FLASK_REDIS_URL", secret: true, source: "derived" },
      { name: "REDIS_URL", secret: true, source: "derived" },
      { name: "SQLALCHEMY_DATABASE_URI", secret: true, source: "derived" },
    ]);
  });

  it("leaves the aliases to the user when OpsCrew runs neither service", async () => {
    const plan = await planFor([{ kind: "queue", evidence: ["dependency:celery"] }]);
    expect(plan.services).toEqual([]);
    const byName = Object.fromEntries(plan.app.env.map((v) => [v.name, v]));
    expect(byName.DATABASE_URI).toEqual({ name: "DATABASE_URI", secret: true, source: "user" });
    expect(byName.CELERY_BROKER_URI).toEqual({
      name: "CELERY_BROKER_URI",
      secret: false,
      source: "user",
    });
    expect(byName.FLASK_REDIS_URL).toMatchObject({ source: "user" });
    expect(byName.DATABASE_URL).toBeUndefined();
    expect(byName.REDIS_URL).toBeUndefined();
  });

  it("plans a Flask + SQLAlchemy + Celery app end to end from its files", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-plan-flask-"));
    try {
      const files: Record<string, string> = {
        "requirements.txt":
          "Flask==2.2.3\nFlask-SQLAlchemy==3.0.3\npsycopg2-binary==2.9.5\ncelery==5.2.7\nflask-redis==0.4.0\n",
        "app/__init__.py": [
          "from os import environ",
          "from flask import Flask",
          "from celery import Celery",
          "celery = Celery(__name__, broker=environ.get('CELERY_BROKER_URI'))",
          "def create_app():",
          "    app = Flask(__name__)",
          "    app.config['SQLALCHEMY_DATABASE_URI'] = environ.get('DATABASE_URI', 'sqlite://')",
          "    app.config.from_prefixed_env()",
          "    return app",
        ].join("\n"),
        "docker/dev/.env": [
          "POSTGRES_PASSWORD=",
          "CELERY_BROKER_URI=redis://redis:6379/0",
          "FLASK_SECRET_KEY=",
          "FLASK_MAIL_SERVER=",
          "FLASK_REDIS_URL=redis://redis:6379/0",
        ].join("\n"),
      };
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      const facts = await detectProject(root);
      const requirements = makeRequirements();
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const plan = optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      });
      expect(plan.services.map((s) => s.kind)).toEqual(["postgres", "valkey"]);
      expect(plan.app.env).toEqual([
        { name: "CELERY_BROKER_URI", secret: true, source: "derived" },
        { name: "DATABASE_URI", secret: true, source: "derived" },
        { name: "DATABASE_URL", secret: true, source: "derived" },
        { name: "FLASK_MAIL_SERVER", secret: false, source: "user" },
        { name: "FLASK_REDIS_URL", secret: true, source: "derived" },
        { name: "FLASK_SECRET_KEY", secret: true, source: "generated" },
        { name: "REDIS_URL", secret: true, source: "derived" },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("plans a Django + Celery + MySQL + S3 app on Hetzner, and provisions its variables", async () => {
    const variable = (name: string, extra: Partial<ProjectFacts["envVars"][number]> = {}) => ({
      name,
      files: [".env.example"],
      clientExposed: false,
      secretLikely: false,
      ...extra,
    });
    const facts = makeFacts({
      name: "shop",
      languages: ["python"],
      frameworks: [{ name: "django", path: "." }],
      appKind: "ssr",
      port: 8000,
      envVars: [
        variable("AWS_STORAGE_BUCKET_NAME"),
        variable("CELERY_BROKER_URL", { urlScheme: "redis" }),
        variable("DATABASE_URL", { secretLikely: true, urlScheme: "mysql" }),
        variable("DJANGO_SECRET_KEY", { secretLikely: true }),
      ],
      services: [
        { kind: "mysql", evidence: ["dependency:mysqlclient"], variable: "DATABASE_URL" },
        { kind: "queue", evidence: ["dependency:celery"] },
        {
          kind: "redis",
          evidence: ["config:redis-broker", "dependency:celery[redis]"],
          variable: "CELERY_BROKER_URL",
        },
        { kind: "s3", evidence: ["dependency:boto3", "dependency:django-storages"] },
      ],
      workers: [
        {
          name: "celery-beat",
          command: "celery -A shop beat --loglevel=info",
          source: "library",
          single: true,
          evidence: ["code:celery-beat", "dependency:celery"],
        },
        {
          name: "celery-worker",
          command: "celery -A shop worker --loglevel=info",
          source: "library",
          single: false,
          evidence: ["dependency:celery"],
        },
      ],
      objectStorage: {
        client: "django-storages",
        presignedUploads: false,
        variables: ["AWS_STORAGE_BUCKET_NAME"],
      },
    });
    const requirements = makeRequirements({
      dnsProvider: "cloudflare",
      domain: "shop.example.com",
      keepExternalServices: { s3: false },
    });
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
    expect(plan.app.memoryMb).toBe(512);
    expect(plan.processes.workers.map((w) => [w.name, w.single, w.memoryMb])).toEqual([
      ["celery-beat", true, 256],
      ["celery-worker", false, 256],
    ]);
    expect(plan.services).toEqual([
      expect.objectContaining({
        name: "mysql",
        kind: "mysql",
        version: "8.4",
        variable: "DATABASE_URL",
      }),
      expect.objectContaining({
        name: "queue",
        kind: "valkey",
        options: { mode: "queue" },
        variable: "CELERY_BROKER_URL",
      }),
    ]);
    expect(plan.storage?.objectStorage).toMatchObject({ provider: "r2", bucket: "shop-uploads" });
    expect(plan.externalServices).toEqual([]);
    expect(plan.app.env).toEqual([
      // Provision fills in the key the user creates, and R2's endpoint from the Cloudflare account.
      { name: "AWS_ACCESS_KEY_ID", secret: true, source: "derived" },
      { name: "AWS_ENDPOINT_URL_S3", secret: false, source: "derived" },
      { name: "AWS_REGION", secret: false, source: "derived" },
      { name: "AWS_SECRET_ACCESS_KEY", secret: true, source: "derived" },
      { name: "AWS_STORAGE_BUCKET_NAME", secret: false, source: "derived" },
      { name: "CELERY_BROKER_URL", secret: true, source: "derived" },
      { name: "DATABASE_URL", secret: true, source: "derived" },
      { name: "DJANGO_SECRET_KEY", secret: true, source: "generated" },
      { name: "REDIS_URL", secret: true, source: "derived" },
    ]);
    expect(plan.app.env.map((v) => v.name)).not.toContain("CRON_SECRET");

    const key = fakeSecret("aws-access-key-id");
    const endpoint = "https://0123abcd.r2.cloudflarestorage.com";
    const env = await assembleAppEnv({
      plan,
      dotenvText: "",
      storage: { accessKeyId: key, secretAccessKey: fakeSecret("aws-secret-access-key"), endpoint },
    });
    const password = env.generated.services?.mysql?.password;
    const queue = `redis://:${env.generated.services?.queue?.password}@queue:6379`;
    expect(env.values.app).toMatchObject({
      AWS_ACCESS_KEY_ID: key,
      AWS_ENDPOINT_URL_S3: endpoint,
      AWS_REGION: "auto",
      AWS_STORAGE_BUCKET_NAME: "shop-uploads",
      CELERY_BROKER_URL: queue,
      DATABASE_URL: `mysql://app:${password}@mysql:3306/app`,
      REDIS_URL: queue,
    });
  });

  it.each([
    ["Redis 8", "redis", "compose-image:redis"],
    ["Dragonfly", "dragonfly", "compose-image:dragonfly"],
  ] as const)(
    "fills Celery's broker and result backend from %s's queue",
    async (_, kind, compose) => {
      const variable = (name: string) => ({
        name,
        files: ["proj/settings.py"],
        clientExposed: false,
        secretLikely: false,
      });
      const facts = makeFacts({
        languages: ["python"],
        envVars: [variable("CELERY_BROKER_URL"), variable("CELERY_RESULT_BACKEND")],
        services: [
          { kind: "queue", evidence: ["dependency:celery"] },
          { kind: "redis", evidence: [compose, "dependency:celery[redis]"] },
        ],
      });
      const requirements = makeRequirements();
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const plan = optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      });
      expect(plan.services).toEqual([
        expect.objectContaining({
          name: "queue",
          kind,
          options: expect.objectContaining({ mode: "queue" }),
        }),
      ]);
      // Dragonfly's threads are capped at the chosen server's vCPUs.
      expect(plan.services[0]?.options).toEqual(
        kind === "dragonfly"
          ? { mode: "queue", lockOnHashtags: false, threads: option.target.vcpus }
          : { mode: "queue" },
      );
      // Each address carries the password, so each is a secret.
      expect(plan.app.env).toEqual([
        { name: "CELERY_BROKER_URL", secret: true, source: "derived" },
        { name: "CELERY_RESULT_BACKEND", secret: true, source: "derived" },
        { name: "REDIS_URL", secret: true, source: "derived" },
      ]);
      const env = await assembleAppEnv({ plan, dotenvText: "" });
      const url = `redis://:${env.generated.services?.queue?.password}@queue:6379`;
      expect(env.values.app).toMatchObject({
        CELERY_BROKER_URL: url,
        CELERY_RESULT_BACKEND: url,
        REDIS_URL: url,
      });
    },
  );

  it("keeps Dragonfly's threads from plan.yaml, and sets none in a Portainer", async () => {
    const facts = makeFacts({
      services: [{ kind: "redis", evidence: ["compose-image:dragonfly", "dependency:ioredis"] }],
    });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const { components } = designComponents({ facts, requirements });
    const edited = {
      ...components,
      services: components.services.map((s) =>
        s.kind === "dragonfly" ? { ...s, options: { ...s.options, threads: 1 } } : s,
      ),
    };
    const input = { facts, requirements, now: NOW, codeChanges: [], build: autoBuild(facts) };
    const kept = optionToPlan(option, { ...input, components: edited });
    expect(kept.services[0]?.options).toMatchObject({ threads: 1 });
    const portainer = { ...option, target: { ...option.target, provider: "portainer" as const } };
    const stack = {
      ...input,
      components,
      portainer: {
        environmentId: 3,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "proxy", port: 8080 },
      } as const,
    };
    expect(optionToPlan(portainer, stack).services[0]?.options).not.toHaveProperty("threads");
  });

  it("generates CRON_SECRET for the cron jobs that call the app's routes (FR-1309)", async () => {
    const facts = makeFacts({
      envVars: [
        {
          name: "CRON_SECRET",
          files: ["app/api/cron/route.ts"],
          clientExposed: false,
          secretLikely: true,
        },
      ],
      cronJobs: [{ schedule: "0 5 * * *", route: "/api/cron/cleanup", source: "vercel.json" }],
    });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const plan = optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
    expect(plan.processes.cron).toEqual([
      { name: "cleanup", schedule: "0 5 * * *", route: "/api/cron/cleanup", enabled: true },
    ]);
    expect(plan.app.env).toEqual([{ name: "CRON_SECRET", secret: true, source: "generated" }]);
  });

  it("never builds a dev container's Dockerfile as the app's own", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-plan-devcontainer-"));
    try {
      const files: Record<string, string> = {
        "package.json": JSON.stringify({
          name: "api",
          scripts: { start: "node server.js" },
          dependencies: { express: "^5" },
        }),
        "server.js": "app.listen(process.env.PORT);\n",
        ".devcontainer/Dockerfile": "FROM mcr.microsoft.com/devcontainers/javascript-node:22\n",
      };
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), text);
      }
      const facts = await detectProject(root);
      const requirements = makeRequirements();
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const build = autoBuild(facts);
      expect(build.builder).toBe("generated-dockerfile");
      const codeChanges = deriveCodeChanges(facts, build.builder);
      const plan = optionToPlan(option, { facts, requirements, now: NOW, codeChanges, build });
      expect(plan.app.dockerfile).toBe("Dockerfile");
      expect(plan.codeChanges.find((c) => c.kind === "dockerfile")?.path).toBe("Dockerfile");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("app name and port", () => {
  it("makes DNS-label-safe names", () => {
    expect(appNameFor(makeFacts({ name: "@Acme/My_Web App!" }))).toBe("acme-my-web-app");
    expect(appNameFor(makeFacts({ name: "---" }))).toBe("app");
    const long = appNameFor(makeFacts({ name: `${"a".repeat(40)}-b-c` }));
    expect(long).toMatch(/^[a-z0-9][a-z0-9-]{0,40}$/);
    expect(long.endsWith("-")).toBe(false);
  });

  it("uses the detected port, a language default, or 8080 for static sites", () => {
    expect(appPortFor(makeFacts({ port: 4321 }))).toBe(4321);
    expect(appPortFor(makeFacts())).toBe(3000);
    expect(appPortFor(makeFacts({ languages: ["python"] }))).toBe(8000);
    expect(appPortFor(staticSpaFacts())).toBe(8080);
    expect(appPortFor(makeFacts({ languages: ["go"] }))).toBe(3000);
  });

  // #629: OpsCrew's PHP images serve WordPress on 8080; the user's own Dockerfile may not.
  it("uses 8080 for WordPress on OpsCrew's image, and an unknown port's default on the user's own", () => {
    const site = makeFacts({ languages: ["php"], frameworks: [{ name: "wordpress", path: "." }] });
    expect(appPortFor(site, "generated-dockerfile")).toBe(8080);
    expect(appPortFor(site, "railpack")).toBe(8080);
    expect(appPortFor(site)).toBe(8080);
    expect(appPortFor(site, "own-dockerfile")).toBe(3000);
    expect(appPortFor({ ...site, port: 80 }, "own-dockerfile")).toBe(80);
  });

  it("uses the port a static site's own Dockerfile exposes, and Caddy's 8080 in OpsCrew's image", () => {
    const site = { ...staticSpaFacts(), port: 80, docker: { dockerfile: "Dockerfile" } };
    expect(appPortFor(site, "own-dockerfile")).toBe(80);
    expect(appPortFor(site, "generated-dockerfile")).toBe(8080);
    expect(appPortFor({ ...site, port: undefined }, "own-dockerfile")).toBe(8080);
    const app = { port: 80, build: { builder: "own-dockerfile" as const } };
    expect(unknownPortWarning(site, app, undefined)).toBeUndefined();
  });

  it("says which port it planned when the user's own Dockerfile names none", () => {
    const own = { ...makeFacts(), docker: { dockerfile: "Dockerfile" } };
    const app = { port: 3000, build: { builder: "own-dockerfile" as const } };
    expect(unknownPortWarning(own, app, undefined)).toBe(
      "OpsCrew couldn't tell which port the app listens on (its analysis found none in Dockerfile's EXPOSE line or in the code), so it planned port 3000. If the app listens on another one, set app.port in opscrew/declared.yaml, then run opscrew design again.",
    );
    // Known: exposed, declared, set in plan.yaml, or OpsCrew's own image.
    expect(unknownPortWarning({ ...own, port: 3000 }, app, undefined)).toBeUndefined();
    expect(unknownPortWarning(own, app, 3000)).toBeUndefined();
    expect(unknownPortWarning(own, { ...app, port: 4000 }, undefined)).toBeUndefined();
    expect(unknownPortWarning(own, { ...app, port: undefined }, undefined)).toBeUndefined();
    expect(
      unknownPortWarning(own, { ...app, build: { builder: "railpack" } }, undefined),
    ).toBeUndefined();
  });
});

describe("examples/django-postgres: facts → plan → production environment", () => {
  const EXAMPLE = fileURLToPath(new URL("../../../../examples/django-postgres/", import.meta.url));
  const ADDRESS = "203.0.113.7";

  async function djangoPlan(domain?: string) {
    const facts = await detectProject(EXAMPLE);
    const requirements = makeRequirements(
      domain === undefined ? {} : { dnsProvider: "other", domain },
    );
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    return optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
  }

  it("plans the debug flag as optional, the host list as derived and the secret key as generated", async () => {
    const plan = await djangoPlan("shop.example.com");
    const byName = Object.fromEntries(plan.app.env.map((v) => [v.name, v]));
    expect(byName.DJANGO_DEBUG).toEqual({
      name: "DJANGO_DEBUG",
      secret: false,
      source: "user",
      optional: true,
    });
    expect(byName.DJANGO_ALLOWED_HOSTS).toMatchObject({ source: "derived", optional: true });
    expect(byName.DJANGO_SECRET_KEY).toMatchObject({ source: "generated", secret: true });
    expect(byName.DATABASE_URL).toMatchObject({ source: "derived" });
    expect(serviceOf(plan, "postgres")).toBeDefined();
  });

  it("provisions from an empty env file with a domain, or with only the server's address", async () => {
    const withDomain = await djangoPlan("shop.example.com");
    const onDomain = await assembleAppEnv({ plan: withDomain, dotenvText: "" });
    const domainValues = parseDotenv(onDomain.appEnv);
    expect(domainValues.get("DJANGO_ALLOWED_HOSTS")).toBe("shop.example.com");
    expect(domainValues.has("DJANGO_DEBUG")).toBe(false);
    expect(domainValues.get("DJANGO_SECRET_KEY")).toHaveLength(32);
    expect(onDomain.defaulted).toEqual(["DJANGO_DEBUG"]);

    const bare = await djangoPlan();
    const onAddress = await assembleAppEnv({ plan: bare, dotenvText: "", serverHost: ADDRESS });
    expect(parseDotenv(onAddress.appEnv).get("DJANGO_ALLOWED_HOSTS")).toBe(ADDRESS);
    // Only names leave the function, and the plan holds no values at all.
    expect(onAddress.names.join(" ")).not.toContain(ADDRESS);
    expect(serializeArtifact("plan", bare)).not.toContain(ADDRESS);
    expect(serializeArtifact("plan", withDomain)).not.toContain(
      domainValues.get("DJANGO_SECRET_KEY") as string,
    );
  });
});

describe("examples/rails-api and examples/laravel-app: production defaults", () => {
  async function examplePlan(name: string) {
    const root = fileURLToPath(new URL(`../../../../examples/${name}/`, import.meta.url));
    const facts = await detectProject(root);
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    return optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(facts),
    });
  }
  const byName = (plan: Awaited<ReturnType<typeof examplePlan>>) =>
    Object.fromEntries(plan.app.env.map((v) => [v.name, v]));

  it("plans RAILS_ENV as derived and SECRET_KEY_BASE as generated for Rails", async () => {
    const env = byName(await examplePlan("rails-api"));
    expect(env.RAILS_ENV).toEqual({ name: "RAILS_ENV", secret: false, source: "derived" });
    expect(env.SECRET_KEY_BASE).toEqual({
      name: "SECRET_KEY_BASE",
      secret: true,
      source: "generated",
    });
  });

  it("plans Laravel's production settings as derived and APP_KEY as generated", async () => {
    const plan = await examplePlan("laravel-app");
    const env = byName(plan);
    for (const name of ["APP_DEBUG", "APP_ENV", "LOG_CHANNEL"]) {
      expect(env[name]).toEqual({ name, secret: false, source: "derived" });
    }
    expect(env.APP_KEY).toEqual({ name: "APP_KEY", secret: true, source: "generated" });
    // A run without a value for any of them still has them all.
    const assembled = await assembleAppEnv({ plan, ask: async () => ({ skip: true }) });
    expect(assembled.values.app).toMatchObject({ APP_ENV: "production", APP_DEBUG: "false" });
    expect(serializeArtifact("plan", plan)).not.toContain(assembled.values.app.APP_KEY as string);
  });
});

describe("detect's php-plain and laravel-sail fixtures: facts → plan → production environment (US8)", () => {
  const DOMAIN = "guestbook.example.com";
  const fixtureRoot = (name: string) =>
    fileURLToPath(new URL(`../../../detect/test/fixtures/${name}/`, import.meta.url));
  const fixturePlan = (name: string, domain?: string) => rootPlan(fixtureRoot(name), domain);
  async function rootPlan(root: string, domain?: string) {
    const facts = await detectProject(root);
    const requirements = makeRequirements(
      domain === undefined ? {} : { dnsProvider: "other", domain },
    );
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    return optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: deriveCodeChanges(facts, autoBuild(facts).builder),
      build: autoBuild(facts),
    });
  }
  const derived = (name: string, secret = false) => ({ name, secret, source: "derived" });

  it("refuses a kept folder in the user's own image without a WORKDIR, as SQLite's", async () => {
    const facts = makeFacts({ docker: { dockerfile: "Dockerfile" }, files: { dir: "uploads" } });
    const requirements = makeRequirements();
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    expect(() =>
      optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "The app keeps the folder uploads/ on a persistent volume, but OpsCrew does not know the folder the app runs in, because the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path. plan.yaml was not changed.",
      }),
    );
    // Railpack's image has a known layout: the folder is kept there.
    const php = makeFacts({
      languages: ["php"],
      packageManager: "none",
      files: { dir: "uploads" },
    });
    const plan = optionToPlan(option, {
      facts: php,
      requirements,
      now: NOW,
      codeChanges: [],
      build: autoBuild(php),
    });
    expect(plan.app.build?.builder).toBe("railpack");
    expect(plan.storage).toEqual({ files: { dir: "uploads" } });

    // Absolute storage folders also need a literal WORKDIR so the seal knows where to return.
    const absFiles = makeFacts({
      docker: { dockerfile: "Dockerfile" },
      files: { dir: "/var/lib/app/assets" },
    });
    expect(() =>
      optionToPlan(option, {
        facts: absFiles,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(absFiles),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "The app keeps the folder /var/lib/app/assets on a persistent volume, but OpsCrew does not know the folder the app runs in, because the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path. plan.yaml was not changed.",
      }),
    );
    const absSqlite = makeFacts({
      docker: { dockerfile: "Dockerfile" },
      sqlite: { paths: [], dir: "/var/lib/app/sqlite" },
    });
    expect(() =>
      optionToPlan(option, {
        facts: absSqlite,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(absSqlite),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        message:
          "The app keeps its SQLite database in /var/lib/app/sqlite on a persistent volume, but OpsCrew does not know the folder the app runs in, because the last stage of your Dockerfile (Dockerfile) has no WORKDIR with an absolute path. plan.yaml was not changed.",
      }),
    );
  });

  it("builds a plain PHP app with Railpack from public/, keeps storage/ and runs bin/cron.php", async () => {
    const plan = await fixturePlan("php-plain", DOMAIN);
    expect(plan.app.build).toMatchObject({
      builder: "railpack",
      runtime: { language: "php" },
      webRoot: "public",
    });
    expect(plan.app).toMatchObject({ port: 8080, healthPath: "/" });
    expect(plan.codeChanges.map((change) => change.kind)).not.toContain("health-endpoint");
    expect(plan.services.map((service) => service.kind)).toEqual(["mysql"]);
    expect(plan.storage).toEqual({ files: { dir: "storage" } });
    // Files, unlike SQLite, are safe for two web containers at once.
    expect(plan.deploy.strategy).not.toBe("recreate");
    expect(plan.processes.cron).toEqual([
      { name: "cron", schedule: "* * * * *", command: "php bin/cron.php", enabled: true },
    ]);
    expect(plan.app.env).toEqual([
      derived("APP_ENV"),
      derived("APP_URL"),
      derived("DATABASE_URL", true),
      derived("DB_DATABASE"),
      derived("DB_HOST"),
      derived("DB_PASSWORD", true),
      derived("DB_PORT"),
      derived("DB_USERNAME"),
      // The only value the user may give: the code has a default for it.
      { name: "LOG_LEVEL", secret: false, source: "user", optional: true },
    ]);
  });

  it("provisions the plain PHP app from an empty env file, its password only where values belong", async () => {
    const plan = await fixturePlan("php-plain", DOMAIN);
    const env = await assembleAppEnv({ plan, dotenvText: "" });
    const password = env.values.services.mysql?.password as string;
    expect(env.values.app).toMatchObject({
      APP_ENV: "production",
      APP_URL: `https://${DOMAIN}`,
      DB_DATABASE: "app",
      DB_HOST: "mysql",
      DB_PASSWORD: password,
      DB_PORT: "3306",
      DB_USERNAME: "app",
    });
    expect(parseDotenv(env.appEnv).get("DB_PASSWORD")).toBe(password);
    expect(env.defaulted).toEqual(["LOG_LEVEL"]);
    expect(env.names.join(" ")).not.toContain(password);
    expect(serializeArtifact("plan", plan)).not.toContain(password);
    // Without a domain, the server's address.
    const bare = await fixturePlan("php-plain");
    const onAddress = await assembleAppEnv({
      plan: bare,
      dotenvText: "",
      serverHost: "203.0.113.7",
    });
    expect(onAddress.values.app.APP_URL).toBe("http://203.0.113.7");
  });

  it("gives a Laravel app whose example comments out the DB_* lines DB_URL, which Laravel reads", async () => {
    const plan = await fixturePlan("laravel-pgsql");
    const byName = Object.fromEntries(plan.app.env.map((variable) => [variable.name, variable]));
    expect(byName.DB_URL).toEqual(derived("DB_URL", true));
    expect(byName.DB_HOST).toBeUndefined();
    // APP_NAME is the user's: Laravel's own config reads it without a default.
    const dotenvText = "APP_NAME=Notes\n";
    const env = await assembleAppEnv({ plan, dotenvText });
    const db = env.values.services.db;
    // A new PostgreSQL has its own logins (047): the app gets the runtime one, and a PHP app
    // reaches it through its pooler (050).
    expect(env.values.app.DB_URL).toBe(
      `postgresql://app_runtime:${db?.["runtime-password"]}@db-pooler:6432/app`,
    );
    expect(parseDotenv(env.appEnv).get("DB_URL")).toBe(env.values.app.DB_URL);
    // The release's release.db.env overrides DB_URL with the owner's login.
    const owner = "postgresql://app_owner:<owner-password>@db:5432/app";
    expect(releaseVariables(plan, (_service, name) => `<${name}>`)).toEqual({
      DATABASE_URL: owner,
      DB_URL: owner,
    });

    // MySQL, from the same layout.
    const root = await mkdtemp(join(tmpdir(), "opscrew-plan-laravel-mysql-"));
    try {
      await cp(fixtureRoot("laravel-pgsql"), root, { recursive: true });
      const example = join(root, ".env.example");
      const text = await readFile(example, "utf8");
      await writeFile(example, text.replace("DB_CONNECTION=pgsql", "DB_CONNECTION=mysql"));
      const mysql = await rootPlan(root);
      expect(mysql.services.filter((s) => s.enabled).map((s) => s.kind)).toEqual(["mysql"]);
      const mysqlEnv = await assembleAppEnv({ plan: mysql, dotenvText });
      const password = mysqlEnv.values.services.mysql?.password;
      expect(mysqlEnv.values.app.DB_URL).toBe(`mysql://app:${password}@mysql:3306/app`);
      expect(mysqlEnv.values.app.DB_CONNECTION).toBe("mysql");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("gives a Laravel app with Sail its PostgreSQL settings and keeps the values that chose its services", async () => {
    const plan = await fixturePlan("laravel-sail", DOMAIN);
    expect(plan.app.build).toMatchObject({ builder: "railpack", runtime: { language: "php" } });
    expect(plan.app.build?.webRoot).toBeUndefined();
    expect(plan.storage).toEqual({ files: { dir: "storage/app" } });
    const byName = Object.fromEntries(plan.app.env.map((variable) => [variable.name, variable]));
    // As host lists: derived, optional as the code has a default.
    expect(byName.APP_URL).toEqual({ ...derived("APP_URL"), optional: true });
    for (const name of [
      "CACHE_STORE",
      "DB_CONNECTION",
      "DB_DATABASE",
      "DB_HOST",
      "DB_PORT",
      "DB_USERNAME",
      "QUEUE_CONNECTION",
      "SESSION_DRIVER",
    ]) {
      expect(byName[name], name).toEqual(derived(name));
    }
    expect(byName.DB_PASSWORD).toEqual(derived("DB_PASSWORD", true));
    // Its example names DB_HOST: the split settings, no DB_URL.
    expect(byName.DB_URL).toBeUndefined();
    expect(byName.REDIS_HOST).toEqual(derived("REDIS_HOST"));
    expect(byName.REDIS_PASSWORD).toEqual(derived("REDIS_PASSWORD", true));
    expect(byName.REDIS_PORT).toEqual(derived("REDIS_PORT"));
    const asked: string[] = [];
    const env = await assembleAppEnv({
      plan,
      ask: async (question) => {
        asked.push(question.name);
        return { skip: true };
      },
    });
    // Nothing of its database or Redis is asked.
    expect(asked.filter((name) => /^(?:DB_|REDIS_(?:HOST|PORT|PASSWORD)$)/.test(name))).toEqual([]);
    const redis = urlService(plan, "redis");
    const redisPassword = env.values.services[redis?.name ?? ""]?.password;
    expect(redisPassword).toMatch(/^[0-9a-f]{64}$/);
    expect(env.values.app).toMatchObject({
      REDIS_HOST: redis?.name,
      REDIS_PASSWORD: redisPassword,
      REDIS_PORT: "6379",
      APP_URL: `https://${DOMAIN}`,
      CACHE_STORE: "redis",
      DB_CONNECTION: "pgsql",
      DB_DATABASE: "app",
      // Through its pooler (050), a PHP app's.
      DB_HOST: "db-pooler",
      // A new PostgreSQL has its own logins (047): the app gets the runtime one.
      DB_PASSWORD: env.values.services.db?.["runtime-password"],
      DB_PORT: "6432",
      DB_USERNAME: "app_runtime",
      QUEUE_CONNECTION: "redis",
      SESSION_DRIVER: "redis",
    });
  });
});

describe("Symfony and WordPress: their keys and the database login on the first deploy (083)", () => {
  const SALTS = [
    "AUTH_KEY",
    "AUTH_SALT",
    "LOGGED_IN_KEY",
    "LOGGED_IN_SALT",
    "NONCE_KEY",
    "NONCE_SALT",
    "SECURE_AUTH_KEY",
    "SECURE_AUTH_SALT",
  ];
  const ROOT = fileURLToPath(new URL("../../../../examples/php-plain-mysql/", import.meta.url));
  type EnvVar = ProjectFacts["envVars"][number];
  const variable = (name: string, extra: Partial<EnvVar> = {}): EnvVar => ({
    name,
    files: [".env.example"],
    clientExposed: false,
    secretLikely: false,
    ...extra,
  });
  /** The PHP example with MySQL, as detection would see it under `framework`. */
  async function phpFacts(
    framework: string,
    envVars: EnvVar[],
    services?: ProjectFacts["services"],
  ) {
    const facts = await detectProject(ROOT);
    return {
      ...facts,
      frameworks: [{ name: framework, path: "." }],
      envVars,
      ...(services === undefined ? {} : { services }),
    };
  }
  async function planOf(facts: ProjectFacts, runtime?: "php-fpm") {
    const requirements = makeRequirements({ dnsProvider: "other", domain: "blog.example.com" });
    const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
    if (!option) throw new Error("no option");
    const build = autoBuild(facts);
    return optionToPlan(option, {
      facts,
      requirements,
      now: NOW,
      codeChanges: [],
      build:
        runtime === undefined
          ? build
          : {
              ...build,
              builder: "generated-dockerfile",
              probe: "php",
              php: { phpRuntime: runtime, phpVersion: "8.4" },
            },
    });
  }
  const byName = (plan: Awaited<ReturnType<typeof planOf>>) =>
    Object.fromEntries(plan.app.env.map((v) => [v.name, v]));
  const generated = (name: string) => ({ name, secret: true, source: "generated" });
  const derived = (name: string, secret = false) => ({ name, secret, source: "derived" });

  it("plans Symfony's APP_SECRET as generated, and generates it once", async () => {
    const plan = await planOf(
      await phpFacts("symfony", [variable("APP_SECRET", { secretLikely: true })]),
    );
    expect(byName(plan).APP_SECRET).toEqual(generated("APP_SECRET"));
    const first = await assembleAppEnv({ plan, dotenvText: "" });
    const secret = first.values.app.APP_SECRET as string;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(first.generated.env).toMatchObject({ APP_SECRET: secret });
    const again = await assembleAppEnv({ plan, dotenvText: "", previous: first.generated });
    expect(again.values.app.APP_SECRET).toBe(secret);
    expect(serializeArtifact("plan", plan)).not.toContain(secret);
  });

  it("plans Symfony's APP_ENV=prod on every builder, and DEFAULT_URI from the domain", async () => {
    for (const envVars of [
      [
        variable("APP_ENV"),
        variable("APP_SECRET", { secretLikely: true }),
        variable("DEFAULT_URI"),
      ],
      // An example that names neither still gets DEFAULT_URI, which the router reads at boot.
      [],
    ]) {
      // Railpack's image has no .env.local.php: Symfony's Dotenv would read the committed
      // .env's APP_ENV=dev. PHP-FPM's entrypoint takes prod, its compiled environment.
      for (const runtime of [undefined, "php-fpm"] as const) {
        const plan = await planOf(await phpFacts("symfony", envVars), runtime);
        const env = byName(plan);
        expect(env.APP_ENV).toEqual(derived("APP_ENV"));
        expect(env.DEFAULT_URI).toEqual(derived("DEFAULT_URI"));
        const assembled = await assembleAppEnv({ plan, dotenvText: "" });
        expect(assembled.values.app.DEFAULT_URI).toBe("https://blog.example.com");
        expect(assembled.values.app.APP_ENV).toBe("prod");
      }
    }
    // Laravel keeps its production.
    const laravel = await planOf(await phpFacts("laravel", [variable("APP_ENV")]));
    expect((await assembleAppEnv({ plan: laravel, dotenvText: "" })).values.app.APP_ENV).toBe(
      "production",
    );
  });

  it("plans WordPress's WP_HOME from the domain, and leaves WP_SITEURL to the PHP-FPM image", async () => {
    const envVars = [variable("WP_HOME"), variable("WP_SITEURL")];
    const fpm = await planOf(await phpFacts("wordpress", envVars), "php-fpm");
    expect(byName(fpm).WP_HOME).toEqual(derived("WP_HOME"));
    expect(byName(fpm).WP_SITEURL).toBeUndefined();
    const assembled = await assembleAppEnv({ plan: fpm, dotenvText: "" });
    expect(assembled.values.app.WP_HOME).toBe("https://blog.example.com");
    // Railpack's image doesn't set WP_SITEURL: the user gives it.
    const railpack = byName(await planOf(await phpFacts("wordpress", envVars)));
    expect(railpack.WP_HOME).toEqual(derived("WP_HOME"));
    expect(railpack.WP_SITEURL).toEqual({ name: "WP_SITEURL", secret: false, source: "user" });
    // Another app's WP_HOME is the user's.
    const laravel = byName(await planOf(await phpFacts("laravel", [variable("WP_HOME")])));
    expect(laravel.WP_HOME).toEqual({ name: "WP_HOME", secret: false, source: "user" });
  });

  it("gives a classic WordPress site without composer.json the keys, salts and MySQL login (T8304f)", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-plan-wp-classic-"));
    try {
      const files = {
        "index.php": "<?php\nrequire __DIR__ . '/wp-blog-header.php';\n",
        "wp-settings.php": "<?php\n",
        "wp-config-sample.php": "<?php\ndefine( 'DB_NAME', 'database_name_here' );\n",
      };
      for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
      const detected = await detectProject(root);
      expect(detected.frameworks).toEqual([]);
      const facts = withWordPressFacts(detected, await phpRuntimeSignals(root, "."));
      const plan = await planOf(facts, "php-fpm");
      expect(plan.services.filter((s) => s.enabled).map((s) => s.kind)).toEqual(["mysql"]);
      expect(plan.storage?.files?.dir).toBe("wp-content/uploads");
      const env = byName(plan);
      for (const name of SALTS) expect(env[name]).toEqual(generated(name));
      for (const name of ["DB_HOST", "DB_NAME", "DB_USER"])
        expect(env[name]).toEqual(derived(name));
      expect(env.DB_PASSWORD).toEqual(derived("DB_PASSWORD", true));
      expect(env.WP_HOME).toEqual(derived("WP_HOME"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Laravel's and plain PHP's APP_ENV, and a DEFAULT_URI they read the user's", async () => {
    for (const framework of ["laravel", "php"]) {
      const facts = await phpFacts(framework, [variable("APP_ENV"), variable("DEFAULT_URI")]);
      const env = byName(await planOf(facts));
      expect(env.APP_ENV).toEqual(derived("APP_ENV"));
      expect(env.DEFAULT_URI).toEqual({ name: "DEFAULT_URI", secret: false, source: "user" });
    }
  });

  it("plans WordPress's 8 keys and salts as generated, and its database login from MySQL", async () => {
    // Bedrock's example names the login but leaves DB_HOST commented out.
    const plan = await planOf(
      await phpFacts("wordpress", [
        variable("AUTH_KEY", { secretLikely: true }),
        variable("DB_NAME"),
        variable("DB_PASSWORD", { secretLikely: true }),
        variable("DB_USER"),
      ]),
    );
    expect(plan.services.filter((s) => s.enabled).map((s) => s.kind)).toEqual(["mysql"]);
    const env = byName(plan);
    for (const name of SALTS) expect(env[name]).toEqual(generated(name));
    expect(env.DB_HOST).toEqual(derived("DB_HOST"));
    expect(env.DB_NAME).toEqual(derived("DB_NAME"));
    expect(env.DB_USER).toEqual(derived("DB_USER"));
    expect(env.DB_PASSWORD).toEqual(derived("DB_PASSWORD", true));

    const asked: string[] = [];
    const first = await assembleAppEnv({
      plan,
      ask: async (question) => {
        asked.push(question.name);
        return { skip: true };
      },
    });
    // Nothing of the keys or the database's login is asked.
    expect(asked.filter((name) => SALTS.includes(name) || name.startsWith("DB_"))).toEqual([]);
    const password = first.values.services.mysql?.password as string;
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    expect(first.values.app).toMatchObject({
      DB_HOST: "mysql",
      DB_NAME: "app",
      DB_USER: "app",
      DB_PASSWORD: password,
    });
    const salts = SALTS.map((name) => first.values.app[name] as string);
    for (const salt of salts) expect(salt).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(salts).size).toBe(SALTS.length);
    expect(first.generated.env).toEqual(Object.fromEntries(SALTS.map((n, i) => [n, salts[i]])));
    expect(first.generated.services?.mysql?.password).toBe(password);
    // Kept on the next deploy, and never in the plan.
    const again = await assembleAppEnv({ plan, dotenvText: "", previous: first.generated });
    expect(again.values.app).toEqual(first.values.app);
    const text = serializeArtifact("plan", plan);
    for (const value of [password, ...salts]) expect(text).not.toContain(value);
  });

  it("asks for WordPress's database login when OpsCrew runs no database for it", async () => {
    const plan = await planOf(await phpFacts("wordpress", [], []));
    expect(plan.services.filter((s) => s.enabled)).toEqual([]);
    const env = byName(plan);
    expect(env.DB_HOST).toEqual({ name: "DB_HOST", secret: false, source: "user" });
    expect(env.DB_NAME).toEqual({ name: "DB_NAME", secret: false, source: "user" });
    expect(env.DB_USER).toEqual({ name: "DB_USER", secret: false, source: "user" });
    expect(env.DB_PASSWORD).toEqual({ name: "DB_PASSWORD", secret: true, source: "user" });
    await expect(assembleAppEnv({ plan, dotenvText: "" })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: "Production values are missing for: DB_HOST, DB_NAME, DB_PASSWORD, DB_USER.",
    });
  });

  it("marks APP_KEY, APP_KEYS and APP_PREVIOUS_KEYS secret and keeps DB_FOREIGN_KEYS plain in generated plans (#487)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opscrew-plan-keyrings-"));
    try {
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          name: "keyring-app",
          dependencies: { express: "^5.0.0" },
          scripts: { start: "node server.js" },
        }),
      );
      await writeFile(
        join(dir, ".env.example"),
        ["APP_KEY=", "APP_KEYS=", "APP_PREVIOUS_KEYS=", "DB_FOREIGN_KEYS=", ""].join("\n"),
      );
      const facts = await detectProject(dir);
      const requirements = makeRequirements({ domain: "shop.example.com", dnsProvider: "other" });
      const [option] = await buildDesignOptions({ facts, requirements, catalog: euCatalog() });
      if (!option) throw new Error("no option");
      const plan = optionToPlan(option, {
        facts,
        requirements,
        now: NOW,
        codeChanges: [],
        build: autoBuild(facts),
      });
      const env = Object.fromEntries(plan.app.env.map((v) => [v.name, v]));
      expect(env.APP_KEY).toEqual({ name: "APP_KEY", secret: true, source: "user" });
      expect(env.APP_KEYS).toEqual({ name: "APP_KEYS", secret: true, source: "user" });
      expect(env.APP_PREVIOUS_KEYS).toEqual({
        name: "APP_PREVIOUS_KEYS",
        secret: true,
        source: "user",
      });
      expect(env.DB_FOREIGN_KEYS).toEqual({
        name: "DB_FOREIGN_KEYS",
        secret: false,
        source: "user",
      });
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});
