import { OpsCrewError } from "@opscrew/core";
import { serviceSpec } from "@opscrew/iac-templates";
import {
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type ProjectFacts,
  parseArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { deriveCodeChanges } from "../design/code-changes";
import { makeFacts, testPlan } from "../testing";
import {
  applyDeclared,
  movedGamePort,
  withDeclaredComponents,
  withoutDeclaredChanges,
} from "./apply";
import { withDeclaredFacts } from "./facts";

const FILE = "opscrew/declared.yaml";

/** A plan design wrote for {@link FACTS}: a worker, a route job, Postgres and Valkey. */
function designed(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      releaseCommand: "npx prisma migrate deploy",
      env: [
        { name: "CRON_SECRET", secret: true, source: "generated" },
        { name: "DATABASE_URL", secret: true, source: "derived" },
        { name: "LOG_LEVEL", secret: false, source: "user", optional: true },
        { name: "STRIPE_SECRET_KEY", secret: true, source: "user" },
        { name: "VITE_API_URL", secret: false, source: "user" },
      ],
      build: {
        builder: "generated-dockerfile",
        chosen: "auto",
        reason: "OpsCrew has a Dockerfile for Express with npm.",
        runtime: { language: "node", version: "22" },
        probe: "node",
        automatic: "generated-dockerfile",
      },
    },
    processes: {
      workers: [{ name: "worker", command: "node worker.js", source: "procfile" }],
      cron: [{ name: "digest", schedule: "@daily", route: "/api/cron/digest" }],
    },
    services: [
      ...base.services,
      {
        name: "cache",
        kind: "valkey",
        version: "8",
        memoryMb: 128,
        options: { mode: "cache" },
        reason: "The app uses Redis; Valkey is its open-source fork.",
        licence: "BSD-3-Clause",
      },
    ],
  });
}

/** What analyze found for the app {@link designed} plans. */
const FACTS: ProjectFacts = makeFacts({
  port: 3000,
  healthEndpoint: "/api/health",
  docker: { dockerfile: "Dockerfile" },
  build: { releaseCommand: "npx prisma migrate deploy" },
  envVars: [
    { name: "DATABASE_URL", files: ["src/db.ts"], clientExposed: false, secretLikely: true },
    {
      name: "LOG_LEVEL",
      files: ["src/log.ts"],
      clientExposed: false,
      secretLikely: false,
      hasDefault: true,
    },
    { name: "STRIPE_SECRET_KEY", files: ["src/pay.ts"], clientExposed: false, secretLikely: true },
    { name: "VITE_API_URL", files: ["src/api.ts"], clientExposed: true, secretLikely: false },
  ],
  services: [
    { kind: "postgres", evidence: ["dependency:pg"] },
    { kind: "redis", evidence: ["dependency:ioredis"] },
  ],
  workers: [
    {
      name: "worker",
      command: "node worker.js",
      source: "procfile",
      single: false,
      evidence: ["Procfile"],
    },
  ],
  cronJobs: [{ schedule: "@daily", route: "/api/cron/digest", source: "vercel.json" }],
  sqlite: { paths: ["data/app.db"], dir: "data" },
  files: { dir: "storage" },
});

/** {@link applyDeclared} of `declared` (its `schemaVersion` filled in) over {@link designed}. */
function apply(
  declared: Omit<DeclaredApp, "schemaVersion">,
  plan = designed(),
  facts = FACTS,
): { plan: DeployPlan; lines: string[] } {
  return applyDeclared(plan, { schemaVersion: 1, ...declared }, facts);
}

const used = (field: string, value: string, found: string) =>
  `Used ${field} ${value} from ${FILE}; analyze found ${found}.`;

function errorOf(run: () => unknown): OpsCrewError {
  try {
    run();
  } catch (error) {
    if (error instanceof OpsCrewError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("applyDeclared", () => {
  it("returns the plan itself without a fragment", () => {
    const plan = designed();
    expect(applyDeclared(plan, undefined, FACTS)).toEqual({ plan, lines: [] });
    expect(applyDeclared(plan, undefined, FACTS).plan).toBe(plan);
  });

  it("changes nothing for a fragment that declares nothing", () => {
    expect(apply({})).toEqual({ plan: designed(), lines: [] });
  });

  describe("the web process", () => {
    it("uses the declared port and says what analyze found", () => {
      const { plan, lines } = apply({ app: { port: 8080 } });
      expect(plan.app.port).toBe(8080);
      expect(lines).toEqual(["Used app.port 8080 from opscrew/declared.yaml; analyze found 3000."]);
    });

    it("says nothing of a port analyze did not find, or found the same", () => {
      const { port: _port, ...unfound } = FACTS;
      expect(apply({ app: { port: 8080 } }, designed(), unfound).lines).toEqual([]);
      expect(apply({ app: { port: 3000 } }).lines).toEqual([]);
    });

    it("uses the declared health route", () => {
      const { plan, lines } = apply({ app: { healthPath: "/healthz" } });
      expect(plan.app.healthPath).toBe("/healthz");
      expect(lines).toEqual([used("app.healthPath", "/healthz", "/api/health")]);
    });

    it("uses the declared Dockerfile", () => {
      const { plan, lines } = apply({ app: { dockerfile: "docker/prod.Dockerfile" } });
      expect(plan.app.dockerfile).toBe("docker/prod.Dockerfile");
      expect(lines).toEqual([used("app.dockerfile", "docker/prod.Dockerfile", "Dockerfile")]);
    });

    it("uses the declared release command", () => {
      const { plan, lines } = apply({ app: { releaseCommand: "npm run migrate" } });
      expect(plan.app.releaseCommand).toBe("npm run migrate");
      expect(lines).toEqual([
        used("app.releaseCommand", "`npm run migrate`", "`npx prisma migrate deploy`"),
      ]);
    });

    it("uses the declared build folder, memory and body size, which analyze does not find", () => {
      const { plan, lines } = apply({
        app: { buildContext: "apps/web", memoryMb: 768, maxBodyMb: 250 },
      });
      expect(plan.app).toMatchObject({ buildContext: "apps/web", memoryMb: 768, maxBodyMb: 250 });
      expect(lines).toEqual([]);
    });
  });

  describe("capabilities", () => {
    it("uses the declared app.capAdd over plan.yaml's, and keeps plan.yaml's when none is declared", () => {
      expect(apply({ app: { capAdd: ["CHOWN", "SETUID"] } }).plan.app.capAdd).toEqual([
        "CHOWN",
        "SETUID",
      ]);
      const base = designed();
      const edited = DeployPlanSchema.parse({ ...base, app: { ...base.app, capAdd: ["KILL"] } });
      expect(apply({ app: { port: 3000 } }, edited).plan.app.capAdd).toEqual(["KILL"]);
      expect(apply({ app: { capAdd: ["FOWNER"] } }, edited).plan.app.capAdd).toEqual(["FOWNER"]);
    });
  });

  it("copies the declared app.streaming, and keeps plan.yaml's when none is declared", () => {
    expect(apply({ app: { streaming: true } }).plan.app.streaming).toBe(true);
    const base = designed();
    const edited = DeployPlanSchema.parse({ ...base, app: { ...base.app, streaming: true } });
    expect(apply({ app: { port: 3000 } }, edited).plan.app.streaming).toBe(true);
    expect(apply({ app: { port: 3000 } }).plan.app.streaming).toBeUndefined();
  });

  describe("the time a new version gets to answer (#617)", () => {
    const edited = () => {
      const base = designed();
      return DeployPlanSchema.parse({
        ...base,
        deploy: { ...base.deploy, healthTimeoutSeconds: 120 },
      });
    };

    it("is the declared one over plan.yaml's, and plan.yaml's when none is declared", () => {
      const { plan, lines } = apply({ app: { healthTimeoutSeconds: 300 } });
      expect(plan.deploy).toEqual({ ...designed().deploy, healthTimeoutSeconds: 300 });
      expect(lines).toEqual([]);
      const timeout = (declared: Partial<DeclaredApp>) =>
        apply(declared, edited()).plan.deploy.healthTimeoutSeconds;
      expect(timeout({ app: { port: 3000 } })).toBe(120);
      expect(timeout({ app: { healthTimeoutSeconds: 300 } })).toBe(300);
    });

    it("carries the release command's limit the same way (#664)", () => {
      const { plan } = apply({ app: { releaseTimeoutMinutes: 90 } }, edited());
      expect(plan.deploy).toMatchObject({ healthTimeoutSeconds: 120, releaseTimeoutMinutes: 90 });
    });

    it("stays where the declared parts make the app recreate", () => {
      const { plan } = apply({
        app: { healthTimeoutSeconds: 300, publicPorts: [{ port: 25, protocol: "tcp" }] },
      });
      expect(plan.deploy).toMatchObject({ strategy: "recreate", healthTimeoutSeconds: 300 });
    });
  });

  describe("variables", () => {
    const env = (declared: NonNullable<NonNullable<DeclaredApp["app"]>["env"]>) =>
      apply({ app: { env: declared } });
    const named = (plan: DeployPlan, name: string) => plan.app.env.find((v) => v.name === name);

    it("keeps a secret secret when the fragment declares it not secret", () => {
      const { plan, lines } = env([{ name: "STRIPE_SECRET_KEY", secret: false }]);
      expect(named(plan, "STRIPE_SECRET_KEY")).toEqual({
        name: "STRIPE_SECRET_KEY",
        secret: true,
        source: "user",
      });
      expect(lines).toEqual([]);
    });

    it("marks a variable secret when the fragment declares it secret", () => {
      const { plan, lines } = env([{ name: "LOG_LEVEL", secret: true }]);
      expect(named(plan, "LOG_LEVEL")?.secret).toBe(true);
      expect(lines).toEqual([used("app.env.LOG_LEVEL.secret", "true", "false")]);
    });

    it("replaces the declared fields of a variable and keeps where its value comes from", () => {
      const { plan, lines } = env([
        { name: "LOG_LEVEL", optional: false },
        { name: "VITE_API_URL", buildArg: true },
        { name: "DATABASE_URL", optional: true },
      ]);
      expect(named(plan, "LOG_LEVEL")).toEqual({
        name: "LOG_LEVEL",
        secret: false,
        source: "user",
      });
      expect(named(plan, "VITE_API_URL")).toEqual({
        name: "VITE_API_URL",
        secret: false,
        source: "user",
        buildArg: true,
      });
      expect(named(plan, "DATABASE_URL")).toEqual({
        name: "DATABASE_URL",
        secret: true,
        source: "derived",
        optional: true,
      });
      expect(lines).toEqual([
        used("app.env.LOG_LEVEL.optional", "false", "true"),
        used("app.env.DATABASE_URL.optional", "true", "false"),
      ]);
    });

    it("adds a declared variable as the user's, in name order, secret when its name looks it", () => {
      const { plan } = env([{ name: "BASE_PATH" }, { name: "AUTH_TOKEN", secret: false }]);
      expect(plan.app.env.map((v) => v.name)).toEqual([
        "AUTH_TOKEN",
        "BASE_PATH",
        "CRON_SECRET",
        "DATABASE_URL",
        "LOG_LEVEL",
        "STRIPE_SECRET_KEY",
        "VITE_API_URL",
      ]);
      expect(named(plan, "BASE_PATH")).toEqual({
        name: "BASE_PATH",
        secret: false,
        source: "user",
      });
      expect(named(plan, "AUTH_TOKEN")).toEqual({
        name: "AUTH_TOKEN",
        secret: true,
        source: "user",
      });
    });

    it("leaves out PORT, which comes from app.port", () => {
      expect(env([{ name: "PORT" }]).plan.app.env).toEqual(designed().app.env);
    });

    it("refuses a build argument on a variable that stays secret, naming the file", () => {
      const error = errorOf(() => env([{ name: "STRIPE_SECRET_KEY", buildArg: true }]));
      expect(error.message).toContain(`${FILE} declares what the plan cannot take:`);
      expect(error.message).toContain(
        "STRIPE_SECRET_KEY is secret, so it cannot be a build argument",
      );
      expect(error.hint).toContain(`Change it in ${FILE}`);
    });

    it("marks a declared secret as a build secret, and keeps the plan's mark when the fragment has none", () => {
      const base = designed();
      // A PHP app OpsCrew writes the Dockerfile for: its build stage mounts COMPOSER_AUTH.
      const php = DeployPlanSchema.parse({
        ...base,
        app: {
          ...base.app,
          build: {
            builder: "generated-dockerfile",
            chosen: "auto",
            reason: "A Laravel app on PHP-FPM.",
            runtime: { language: "php", version: "8.4" },
            probe: "php",
            phpRuntime: "php-fpm",
          },
        },
      });
      const composerAuth = {
        name: "COMPOSER_AUTH",
        secret: true,
        source: "user",
        buildSecret: true,
      };
      const first = apply(
        { app: { env: [{ name: "COMPOSER_AUTH", secret: true, buildSecret: true }] } },
        php,
      );
      expect(named(first.plan, "COMPOSER_AUTH")).toEqual(composerAuth);
      expect(first.lines).toEqual([]);
      const again = apply(
        { app: { env: [{ name: "COMPOSER_AUTH", optional: true }] } },
        first.plan,
      );
      expect(named(again.plan, "COMPOSER_AUTH")).toEqual({ ...composerAuth, optional: true });
      const off = apply(
        { app: { env: [{ name: "COMPOSER_AUTH", buildSecret: false }] } },
        first.plan,
      );
      expect(named(off.plan, "COMPOSER_AUTH")).toEqual({
        name: "COMPOSER_AUTH",
        secret: true,
        source: "user",
      });
    });

    it("refuses a build secret where no build mounts it, naming the file", () => {
      // OpsCrew's Dockerfile for a Node.js app has no step that reads a build secret.
      const error = errorOf(() => env([{ name: "STRIPE_SECRET_KEY", buildSecret: true }]));
      expect(error.message).toContain(`${FILE} declares what the plan cannot take:`);
      expect(error.message).toContain(
        "is refused with OpsCrew's Dockerfile: it takes the mark only for a PHP app's COMPOSER_AUTH",
      );
      expect(error.hint).toContain(`Change it in ${FILE}`);
    });
  });

  describe("the builder", () => {
    it("is the user's choice, named by the file", () => {
      const { plan, lines } = apply({ app: { build: { builder: "railpack" } } });
      expect(plan.app.build).toMatchObject({
        builder: "railpack",
        chosen: "user",
        reason: `You chose Railpack in ${FILE} (app.build.builder).`,
      });
      expect(lines).toEqual([]);
    });

    it("takes the declared runtime and health probe", () => {
      const { plan } = apply({
        app: { build: { runtime: { language: "node", version: "24" }, probe: "wget" } },
      });
      expect(plan.app.build).toMatchObject({
        builder: "generated-dockerfile",
        chosen: "auto",
        runtime: { language: "node", version: "24" },
        probe: "wget",
      });
    });

    it("is not used where the plan builds no image", () => {
      const { build: _build, ...app } = designed().app;
      const site = { ...designed(), app };
      expect(apply({ app: { build: { builder: "railpack" } } }, site).plan.app.build).toBe(
        undefined,
      );
    });
  });

  describe("workers", () => {
    it("replace the detected worker of their name, field by field", () => {
      const { plan, lines } = apply({
        processes: {
          workers: [{ name: "worker", command: "node dist/worker.js", count: 2, memoryMb: 384 }],
        },
      });
      expect(plan.processes.workers).toEqual([
        {
          name: "worker",
          command: "node dist/worker.js",
          source: "procfile",
          count: 2,
          single: false,
          stopGraceSeconds: 30,
          memoryMb: 384,
          enabled: true,
        },
      ]);
      expect(lines).toEqual([
        used("processes.workers.worker.command", "`node dist/worker.js`", "`node worker.js`"),
      ]);
    });

    it("turn a detected worker off with enabled: false", () => {
      const { plan, lines } = apply({
        processes: {
          workers: [{ name: "worker", command: "node worker.js", enabled: false, single: true }],
        },
      });
      expect(plan.processes.workers[0]).toMatchObject({ enabled: false, single: true });
      expect(lines).toEqual([
        used("processes.workers.worker.single", "true", "false"),
        used("processes.workers.worker.enabled", "false", "true"),
      ]);
    });

    it("are added as the user's when detection does not find them, beside the detected ones", () => {
      const { plan, lines } = apply({
        processes: { workers: [{ name: "mailer", command: "npm run mailer" }] },
      });
      expect(plan.processes.workers).toEqual([
        designed().processes.workers[0],
        {
          name: "mailer",
          command: "npm run mailer",
          source: "user",
          count: 1,
          single: false,
          stopGraceSeconds: 30,
          memoryMb: 256,
          enabled: true,
        },
      ]);
      expect(lines).toEqual([]);
    });
  });

  describe("cron jobs", () => {
    it("replace the job of their name, the command or route with it", () => {
      const { plan } = apply({
        processes: { cron: [{ name: "digest", schedule: "0 6 * * *", command: "npm run digest" }] },
      });
      expect(plan.processes.cron).toEqual([
        { name: "digest", schedule: "0 6 * * *", command: "npm run digest", enabled: true },
      ]);
    });

    it("turn a job off with enabled: false", () => {
      const { plan } = apply({
        processes: {
          cron: [{ name: "digest", schedule: "@daily", route: "/api/cron/digest", enabled: false }],
        },
      });
      expect(plan.processes.cron[0]?.enabled).toBe(false);
    });

    it("are added beside the plan's, a route job with the secret it sends", () => {
      const { env: _env, ...app } = designed().app;
      const plain = {
        ...designed(),
        app: { ...app, env: designed().app.env.filter((v) => v.name !== "CRON_SECRET") },
        processes: { workers: [], cron: [] },
      };
      const { plan } = apply(
        {
          processes: {
            cron: [
              { name: "nightly", schedule: "0 3 * * *", command: "npm run nightly" },
              { name: "ping", schedule: "@hourly", route: "/api/ping" },
            ],
          },
        },
        plain,
      );
      expect(plan.processes.cron).toEqual([
        { name: "nightly", schedule: "0 3 * * *", command: "npm run nightly", enabled: true },
        { name: "ping", schedule: "@hourly", route: "/api/ping", enabled: true },
      ]);
      expect(plan.app.env[0]).toEqual({ name: "CRON_SECRET", secret: true, source: "generated" });
    });
  });

  describe("services", () => {
    it("replace the planned service of their name, field by field", () => {
      const { plan, lines } = apply({
        services: [
          { kind: "postgres", memoryMb: 1024, options: { extensions: ["vector"] } },
          { kind: "valkey", name: "cache", enabled: false },
        ],
      });
      expect(plan.services).toEqual([
        { ...designed().services[0], memoryMb: 1024, options: { extensions: ["vector"] } },
        { ...designed().services[1], enabled: false },
      ]);
      expect(lines).toEqual([]);
    });

    it("are added from the catalog when the plan has none of their name", () => {
      const { plan } = apply({
        services: [{ kind: "meilisearch" }, { kind: "postgres", name: "events" }],
      });
      const search = serviceSpec("meilisearch");
      expect(plan.services.slice(2)).toEqual([
        {
          name: "meilisearch",
          kind: "meilisearch",
          version: search.defaultVersion,
          memoryMb: search.memory.defaultMb,
          enabled: true,
          options: {},
          reason: `${FILE} declares it.`,
          licence: search.licence.id,
        },
        expect.objectContaining({
          name: "events",
          kind: "postgres",
          version: serviceSpec("postgres").defaultVersion,
          options: { logins: "separate" },
        }),
      ]);
      // The detected database of another name stays.
      expect(plan.services[0]?.name).toBe("db");
    });

    it("take the place of the one design planned only because the fragment declares its kind", () => {
      // Detection finds no database: the one design planned is the fragment's, under its name.
      const facts = {
        ...FACTS,
        services: [{ kind: "redis" as const, evidence: ["dependency:ioredis"] }],
      };
      const { plan } = apply({ services: [{ kind: "postgres", name: "main" }] }, designed(), facts);
      expect(plan.services.map((service) => service.name)).toEqual(["cache", "main"]);
    });

    it("switch the planned service of their name to another kind from the catalog", () => {
      const { plan } = apply({ services: [{ kind: "dragonfly", name: "cache" }] });
      const dragonfly = serviceSpec("dragonfly");
      expect(plan.services[1]).toEqual({
        name: "cache",
        kind: "dragonfly",
        version: dragonfly.defaultVersion,
        memoryMb: dragonfly.memory.defaultMb,
        enabled: true,
        options: { mode: "cache", lockOnHashtags: false },
        reason: `${FILE} declares it.`,
        licence: dragonfly.licence.id,
      });
    });

    it("keep the options design sets where the fragment's leave them out", () => {
      const base = designed();
      const locked = DeployPlanSchema.parse({
        ...base,
        services: [
          base.services[0],
          {
            ...base.services[1],
            kind: "dragonfly",
            options: { mode: "cache", lockOnHashtags: true },
          },
        ],
      });
      const declared = parseArtifact(
        "declared",
        "schemaVersion: 1\nservices:\n  - kind: dragonfly\n    name: cache\n    options: { mode: cache }\n",
        FILE,
      );
      const { plan } = applyDeclared(locked, declared, FACTS);
      expect(plan.services[1]?.options).toEqual({ mode: "cache", lockOnHashtags: true });
    });

    it("refuse a service the plan cannot run, naming it and the file", () => {
      const error = errorOf(() => apply({ services: [{ kind: "valkey", name: "queue" }] }));
      expect(error.message).toContain(`${FILE} declares what the plan cannot take:`);
      expect(error.message).toContain("services.queue.options.mode");
    });
  });

  describe("storage", () => {
    it("uses the declared SQLite folder and kept folder", () => {
      const { plan, lines } = apply({
        storage: { sqlite: { dir: "db" }, files: { dir: "uploads" } },
      });
      expect(plan.storage).toEqual({ sqlite: { dir: "db" }, files: { dir: "uploads" } });
      expect(lines).toEqual([
        used("storage.sqlite.dir", "db", "data"),
        used("storage.files.dir", "uploads", "storage"),
      ]);
    });

    it("keeps the planned object storage", () => {
      const bucket = {
        provider: "r2",
        bucket: "shop-files",
        region: "auto",
        expected: { storageGb: 1, egressGbPerMonth: 1 },
        price: { monthly: 0, currency: "USD", source: "static", checkedOn: "2026-10-11" },
      };
      const stored = DeployPlanSchema.parse({ ...designed(), storage: { objectStorage: bucket } });
      expect(apply({ storage: { files: { dir: "uploads" } } }, stored).plan.storage).toEqual({
        objectStorage: { ...bucket, cors: false },
        files: { dir: "uploads" },
      });
    });

    it("carries declared storage.volumes, records a used note, and keeps rolling strategy (069, FR-6905)", () => {
      const volumes = [
        { name: "media", dir: "media", purpose: "Uploaded images" },
        { name: "exports", dir: "exports" },
      ];
      const { plan, lines } = apply({ storage: { volumes } });
      expect(plan.storage).toEqual({ volumes });
      expect(plan.deploy.strategy).toBe("rolling");
      expect(lines).toContain(
        `Used storage.volumes (media (media), exports (exports)) from ${FILE}.`,
      );
      // Re-applying is idempotent
      const again = applyDeclared(plan, { schemaVersion: 1, storage: { volumes } }, FACTS);
      expect(again.plan).toEqual(plan);
      expect(again.lines).toEqual(lines);
    });

    it("carries declared companions and switches to recreate when companion publicPorts are set (070, FR-7006)", () => {
      const digest = `sha256:${"a".repeat(64)}`;
      const companions = [
        {
          name: "postfix",
          image: { repository: "mailcow/postfix", tag: "1.76", digest },
          memoryMb: 256,
          enabled: true,
          readOnlyRoot: false,
          publicPorts: [{ port: 25, protocol: "tcp" as const, purpose: "SMTP" }],
        },
      ];
      const { plan, lines } = apply({ companions });
      expect(plan.companions).toHaveLength(1);
      expect(plan.companions?.[0]?.name).toBe("postfix");
      expect(plan.deploy.strategy).toBe("recreate");
      expect(lines).toContain(`Used companions (postfix) from ${FILE}.`);
    });

    it("carries app.dependsOn, and keeps the plan's for the companions still there (#617)", () => {
      const companion = (name: string) => ({
        name,
        image: { repository: `example/${name}`, tag: "1", digest: `sha256:${"a".repeat(64)}` },
        memoryMb: 256,
        enabled: true,
        readOnlyRoot: false,
      });
      const both = [companion("pg"), companion("search")];
      const { plan } = apply({ app: { dependsOn: ["pg", "search"] }, companions: both });
      expect(plan.app.dependsOn).toEqual(["pg", "search"]);
      // As design's next run: the plan's value stays when the file no longer has the field.
      expect(apply({ companions: both }, plan).plan.app.dependsOn).toEqual(["pg", "search"]);
      const fewer = apply({ companions: [companion("pg")] }, plan);
      expect(fewer.plan.app.dependsOn).toEqual(["pg"]);
      expect(fewer.lines).toContain(
        `Took search out of app.dependsOn: ${FILE} has no such companion any more.`,
      );
      expect(apply({ companions: [companion("other")] }, plan).plan.app).not.toHaveProperty(
        "dependsOn",
      );
    });
  });

  it("names a further app's own file", () => {
    const base = designed();
    const further = DeployPlanSchema.parse({ ...base, app: { ...base.app, key: "web" } });
    expect(apply({ app: { port: 8080 } }, further).lines).toEqual([
      "Used app.port 8080 from opscrew/apps/web/declared.yaml; analyze found 3000.",
    ]);
  });

  it("gives the same plan when applied again, as a re-design does", () => {
    const declared: DeclaredApp = {
      schemaVersion: 1,
      app: { port: 8080, env: [{ name: "BASE_PATH" }], build: { builder: "railpack" } },
      processes: { workers: [{ name: "mailer", command: "npm run mailer" }] },
      services: [{ kind: "meilisearch" }],
      storage: { files: { dir: "uploads" } },
    };
    const once = applyDeclared(designed(), declared, FACTS);
    const twice = applyDeclared(once.plan, declared, FACTS);
    expect(twice.plan).toEqual(once.plan);
    expect(twice.lines).toEqual(once.lines);
  });
});

describe("withDeclaredComponents", () => {
  /** What design plans next to the web process, as `designComponents` gives it. */
  const components = () => {
    const plan = designed();
    return {
      app: { memoryMb: 512 },
      processes: plan.processes,
      services: plan.services,
      externalServices: ["stripe" as const],
    };
  };

  it("returns the components themselves without a fragment", () => {
    const planned = components();
    expect(withDeclaredComponents(planned, undefined, FACTS)).toBe(planned);
  });

  it("lays the fragment's memory, processes, services and storage over them, for sizing", () => {
    const laid = withDeclaredComponents(
      components(),
      {
        schemaVersion: 1,
        app: { memoryMb: 1024, port: 8080 },
        processes: { workers: [{ name: "worker", command: "node worker.js", memoryMb: 512 }] },
        services: [{ kind: "postgres", memoryMb: 2048 }],
        storage: { sqlite: { dir: "data" } },
      },
      FACTS,
    );
    expect(laid).toEqual({
      ...components(),
      app: { memoryMb: 1024 },
      processes: {
        ...components().processes,
        workers: [{ ...components().processes.workers[0], memoryMb: 512 }],
      },
      services: [{ ...components().services[0], memoryMb: 2048 }, components().services[1]],
      storage: { sqlite: { dir: "data" } },
    });
  });
});

describe("withoutDeclaredChanges", () => {
  const facts = makeFacts({ frameworks: [{ name: "express", path: "." }], port: 3000 });
  const changes = deriveCodeChanges(facts, "generated-dockerfile", undefined, {
    hardcodedPortFiles: ["src/server.ts"],
    serverEntry: "src/server.ts",
  });
  const kinds = (list: readonly { kind: string }[]) => list.map((change) => change.kind);

  it("returns the changes themselves without a declared port or health route", () => {
    expect(withoutDeclaredChanges(changes, undefined)).toBe(changes);
    expect(withoutDeclaredChanges(changes, { schemaVersion: 1, app: { memoryMb: 768 } })).toBe(
      changes,
    );
  });

  it("drops the health endpoint for a declared health route", () => {
    expect(kinds(changes)).toContain("health-endpoint");
    const declared: DeclaredApp = { schemaVersion: 1, app: { healthPath: "/healthz" } };
    expect(kinds(withoutDeclaredChanges(changes, declared))).toEqual(
      kinds(changes).filter((kind) => kind !== "health-endpoint"),
    );
    // Design from the laid facts adds none either.
    const laid = withDeclaredFacts(facts, declared);
    expect(kinds(deriveCodeChanges(laid, "generated-dockerfile"))).not.toContain("health-endpoint");
  });

  it("drops the port changes for a declared port", () => {
    expect(kinds(changes)).toContain("port-config");
    expect(
      kinds(withoutDeclaredChanges(changes, { schemaVersion: 1, app: { port: 8080 } })),
    ).toEqual(kinds(changes).filter((kind) => kind !== "port-config"));
  });
});

describe("applyDeclared: app.publicPorts (067, FR-6705)", () => {
  it("applies declared publicPorts and switches deploy.strategy to recreate automatically", () => {
    const base = designed();
    expect(base.deploy.strategy).toBe("rolling");
    const { plan } = applyDeclared(
      base,
      {
        schemaVersion: 1,
        app: {
          port: 8080,
          healthPath: "/healthz/live",
          publicPorts: [
            { port: 25, protocol: "tcp", purpose: "SMTP" },
            { port: 465, protocol: "tcp", purpose: "SMTPS" },
          ],
        },
      },
      FACTS,
    );
    expect(plan.app.publicPorts).toEqual([
      { port: 25, protocol: "tcp", purpose: "SMTP" },
      { port: 465, protocol: "tcp", purpose: "SMTPS" },
    ]);
    expect(plan.deploy.strategy).toBe("recreate");
    expect(plan.deploy.reason).toContain("public host ports");
  });

  it("works alongside app.healthCheck (no web process) for game/UDP servers", () => {
    const raw = designed();
    const base = { ...raw, processes: { ...raw.processes, cron: [] } };
    const { plan } = applyDeclared(
      base,
      {
        schemaVersion: 1,
        app: {
          healthCheck: { kind: "process" },
          publicPorts: [{ port: 27015, protocol: "udp", purpose: "Game traffic" }],
        },
      },
      FACTS,
    );
    expect(plan.app.port).toBeUndefined();
    expect(plan.app.healthCheck).toEqual({ kind: "process" });
    expect(plan.app.publicPorts).toEqual([
      { port: 27015, protocol: "udp", purpose: "Game traffic" },
    ]);
    expect(plan.deploy.strategy).toBe("recreate");
  });
});

/** Valheim's ports, and an RCON port on the loopback address only. */
const VALHEIM_PORTS = [
  { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
  { name: "query", protocol: "udp", default: 2457, set: "derived" },
  { name: "rcon", protocol: "tcp", default: 25575, public: false, set: "derived" },
];

/** A native Valheim world with its ports moved by `offset` (none when undefined). */
function valheim(offset?: number): DeployPlan {
  const base = testPlan({ postgres: false });
  const moved = offset ?? 0;
  return DeployPlanSchema.parse({
    ...base,
    app: {
      name: "world2",
      healthCheck: { kind: "process" },
      publicPorts: [
        { port: 2456 + moved, protocol: "udp" },
        { port: 2457 + moved, protocol: "udp" },
      ],
      env: [],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: VALHEIM_PORTS,
        ...(offset === undefined ? {} : { portOffset: offset }),
      },
    },
  });
}

describe("applyDeclared: a health timeout a native game can't use (#617)", () => {
  it("is left out, with a line that says so", () => {
    const { plan, lines } = applyDeclared(
      valheim(),
      { schemaVersion: 1, app: { healthTimeoutSeconds: 300 } },
      FACTS,
    );
    expect(plan.deploy.healthTimeoutSeconds).toBeUndefined();
    expect(lines).toContain(
      `app.healthTimeoutSeconds from ${FILE} is not used for a game server on bare metal, which has no container to wait for.`,
    );
  });
});

describe("movedGamePort (094, FR-9413)", () => {
  const ports = valheim().gameServer?.linuxgsm?.ports ?? [];

  it("moves a port of the game from one offset to another, of the protocol given", () => {
    expect(movedGamePort(2457, ports, 0, 10, "udp")).toBe(2467);
    expect(movedGamePort(2466, ports, 10, 0, "udp")).toBe(2456);
    expect(movedGamePort(25575, ports, 0, 20)).toBe(25595);
  });

  it("leaves any other port where it is", () => {
    expect(movedGamePort(2457, ports, 0, 10, "tcp")).toBe(2457);
    expect(movedGamePort(2457, ports, 10, 20, "udp")).toBe(2457);
    expect(movedGamePort(8080, ports, 0, 10)).toBe(8080);
  });
});

describe("applyDeclared: a native game's public ports (094, FR-9413)", () => {
  /** The world's own public ports, as opscrew/declared.yaml lists them. */
  const declared: DeclaredApp = {
    schemaVersion: 1,
    app: {
      healthCheck: { kind: "process" },
      publicPorts: [
        { port: 2456, protocol: "udp", purpose: "Game traffic" },
        { port: 2457, protocol: "udp" },
      ],
    },
  };

  it("moves the declared ports where the plan's portOffset puts them", () => {
    const { plan } = applyDeclared(valheim(10), declared, FACTS);
    expect(plan.app.publicPorts).toEqual([
      { port: 2466, protocol: "udp", purpose: "Game traffic" },
      { port: 2467, protocol: "udp" },
    ]);
    expect(plan.gameServer?.linuxgsm?.portOffset).toBe(10);
  });

  it("keeps them as declared without a portOffset", () => {
    const { plan } = applyDeclared(valheim(), declared, FACTS);
    expect(plan.app.publicPorts).toEqual([
      { port: 2456, protocol: "udp", purpose: "Game traffic" },
      { port: 2457, protocol: "udp" },
    ]);
  });
});

describe("applyDeclared: app.single (#623)", () => {
  it("applies app.single and forces recreate with the app.single reason over rolling or SQLite", () => {
    const base = designed();
    expect(base.deploy.strategy).toBe("rolling");
    const { plan } = applyDeclared(base, { schemaVersion: 1, app: { single: true } }, FACTS);
    expect(plan.app.single).toBe(true);
    expect(plan.deploy.strategy).toBe("recreate");
    expect(plan.deploy.reason).toContain("app.single");
  });

  it("keeps an earlier plan's app.single when declared omits it, and drops it if declared switches to healthCheck", () => {
    const base = designed();
    const withSingle = applyDeclared(base, { schemaVersion: 1, app: { single: true } }, FACTS).plan;
    const stillSingle = applyDeclared(
      withSingle,
      { schemaVersion: 1, app: { port: 4000 } },
      FACTS,
    ).plan;
    expect(stillSingle.app.single).toBe(true);
    expect(stillSingle.deploy.strategy).toBe("recreate");

    const noCron = { ...withSingle, processes: { ...withSingle.processes, cron: [] } };
    const switchedNoWeb = applyDeclared(
      noCron,
      { schemaVersion: 1, app: { healthCheck: { kind: "process" } } },
      FACTS,
    ).plan;
    expect(switchedNoWeb.app.single).toBeUndefined();
    expect(switchedNoWeb.app.healthCheck).toEqual({ kind: "process" });
  });
});
