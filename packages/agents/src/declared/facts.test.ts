import { type DeclaredApp, type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { healthRouteFor } from "../design/code-changes";
import { storesData } from "../interview/questions";
import { makeFacts, nextPostgresFacts } from "../testing";
import { withDeclaredFacts } from "./facts";

/** The facts with the fragment laid over them, checked against the facts' own schema. */
function laid(facts: ProjectFacts, declared: Omit<DeclaredApp, "schemaVersion">): ProjectFacts {
  return ProjectFactsSchema.parse(withDeclaredFacts(facts, { schemaVersion: 1, ...declared }));
}

describe("withDeclaredFacts", () => {
  it("returns the facts themselves without a fragment", () => {
    const facts = nextPostgresFacts();
    expect(withDeclaredFacts(facts, undefined)).toBe(facts);
  });

  it("leaves the facts as they are for a fragment that declares nothing", () => {
    const facts = nextPostgresFacts();
    expect(withDeclaredFacts(facts, { schemaVersion: 1 })).toEqual(facts);
  });

  it("uses the declared port", () => {
    expect(laid(makeFacts({ port: 3000 }), { app: { port: 8080 } }).port).toBe(8080);
    expect(laid(makeFacts(), { app: { port: 8080 } }).port).toBe(8080);
  });

  it("uses the declared health route, so no endpoint is added for it", () => {
    const facts = laid(makeFacts(), { app: { healthPath: "/healthz" } });
    expect(facts.healthEndpoint).toBe("/healthz");
    expect(healthRouteFor(facts)).toEqual({ path: "/healthz" });
  });

  describe("variables", () => {
    const facts = makeFacts({
      envVars: [
        { name: "API_TOKEN", files: ["src/a.ts"], clientExposed: false, secretLikely: true },
        { name: "LOG_LEVEL", files: ["src/a.ts"], clientExposed: false, secretLikely: false },
      ],
    });

    it("keeps a detected secret secret when the fragment says it is not", () => {
      const [token] = laid(facts, { app: { env: [{ name: "API_TOKEN", secret: false }] } }).envVars;
      expect(token).toMatchObject({ name: "API_TOKEN", secretLikely: true, files: ["src/a.ts"] });
    });

    it("marks a variable secret when the fragment says it is", () => {
      const vars = laid(facts, { app: { env: [{ name: "LOG_LEVEL", secret: true }] } }).envVars;
      expect(vars.find((v) => v.name === "LOG_LEVEL")?.secretLikely).toBe(true);
    });

    it("keeps a declared variable whose name looks secret secret, even declared not secret", () => {
      const vars = laid(facts, {
        app: { env: [{ name: "STRIPE_SECRET_KEY", secret: false }] },
      }).envVars;
      expect(vars.find((v) => v.name === "STRIPE_SECRET_KEY")?.secretLikely).toBe(true);
    });

    it("adds a declared variable detection does not find, in name order", () => {
      const vars = laid(facts, { app: { env: [{ name: "BASE_PATH" }] } }).envVars;
      expect(vars.map((v) => v.name)).toEqual(["API_TOKEN", "BASE_PATH", "LOG_LEVEL"]);
      expect(vars[1]).toEqual({
        name: "BASE_PATH",
        files: [],
        clientExposed: false,
        secretLikely: false,
      });
    });

    it("gives a variable declared optional a default, and takes it from one declared required", () => {
      const withDefault = makeFacts({
        envVars: [
          {
            name: "LOG_LEVEL",
            files: ["src/a.ts"],
            clientExposed: false,
            secretLikely: false,
            hasDefault: true,
          },
        ],
      });
      const required = laid(withDefault, {
        app: { env: [{ name: "LOG_LEVEL", optional: false }] },
      });
      expect(required.envVars[0]).not.toHaveProperty("hasDefault");
      const optional = laid(facts, {
        app: {
          env: [
            { name: "LOG_LEVEL", optional: true },
            { name: "MODE", optional: true },
          ],
        },
      });
      expect(optional.envVars.find((v) => v.name === "LOG_LEVEL")?.hasDefault).toBe(true);
      expect(optional.envVars.find((v) => v.name === "MODE")?.hasDefault).toBe(true);
    });
  });

  describe("services", () => {
    it("adds the kind of each declared service detection does not find", () => {
      const facts = laid(nextPostgresFacts(), {
        services: [
          { kind: "postgres" },
          { kind: "valkey", options: { mode: "queue" } },
          { kind: "rabbitmq" },
          { kind: "redpanda" },
        ],
      });
      expect(facts.services).toEqual([
        { kind: "postgres", evidence: ["dependency:pg"] },
        { kind: "redis", evidence: ["declared.yaml"] },
        { kind: "amqp", evidence: ["declared.yaml"] },
        { kind: "kafka", evidence: ["declared.yaml"] },
      ]);
    });

    it("counts a declared database as data the app stores", () => {
      expect(storesData(makeFacts())).toBe(false);
      expect(storesData(laid(makeFacts(), { services: [{ kind: "mysql" }] }))).toBe(true);
    });

    it("adds nothing for a service declared turned off", () => {
      expect(
        laid(makeFacts(), { services: [{ kind: "meilisearch", enabled: false }] }).services,
      ).toEqual([]);
    });

    it("takes the hosted service of a declared kind away, so OpsCrew runs it", () => {
      const facts = makeFacts({
        services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
        hostedServices: [
          { kind: "postgres", variable: "DATABASE_URL", provider: "Neon" },
          { kind: "redis", variable: "REDIS_URL", provider: "Upstash" },
        ],
      });
      expect(laid(facts, { services: [{ kind: "postgres" }] }).hostedServices).toEqual([
        { kind: "redis", variable: "REDIS_URL", provider: "Upstash" },
      ]);
      const none = laid(facts, {
        services: [{ kind: "postgres" }, { kind: "dragonfly", options: { mode: "cache" } }],
      });
      expect(none).not.toHaveProperty("hostedServices");
    });
  });

  describe("workers", () => {
    const facts = makeFacts({
      workers: [
        { name: "bullmq", source: "library", single: false, evidence: ["dependency:bullmq"] },
        {
          name: "celery_beat",
          command: "celery -A app beat",
          source: "procfile",
          single: true,
          evidence: ["Procfile"],
        },
      ],
    });

    it("gives a detected worker the declared command, matched by its name in the plan", () => {
      const workers = laid(facts, {
        processes: {
          workers: [
            { name: "bullmq", command: "node dist/worker.js" },
            { name: "celery-beat", command: "celery -A app beat -l info", single: false },
          ],
        },
      }).workers;
      expect(workers).toEqual([
        {
          name: "bullmq",
          command: "node dist/worker.js",
          source: "library",
          single: false,
          evidence: ["dependency:bullmq"],
        },
        {
          name: "celery_beat",
          command: "celery -A app beat -l info",
          source: "procfile",
          single: false,
          evidence: ["Procfile"],
        },
      ]);
    });

    it("adds no worker detection does not find", () => {
      const workers = laid(facts, {
        processes: { workers: [{ name: "mailer", command: "npm run mailer" }] },
      }).workers;
      expect(workers).toEqual(facts.workers);
    });
  });

  it("leaves the cron jobs to the plan: detection's jobs have no names", () => {
    const facts = makeFacts({
      cronJobs: [{ schedule: "@daily", route: "/api/cron/digest", source: "vercel.json" }],
    });
    const laidFacts = laid(facts, {
      processes: { cron: [{ name: "digest", schedule: "@hourly", route: "/api/cron/digest" }] },
    });
    expect(laidFacts.cronJobs).toEqual(facts.cronJobs);
  });

  describe("storage", () => {
    it("uses the declared folder the app keeps", () => {
      expect(laid(makeFacts(), { storage: { files: { dir: "uploads" } } }).files).toEqual({
        dir: "uploads",
      });
      expect(
        laid(makeFacts({ files: { dir: "storage" } }), { storage: { files: { dir: "uploads" } } })
          .files,
      ).toEqual({ dir: "uploads" });
    });

    it("counts a declared SQLite database as data the app stores", () => {
      const facts = laid(makeFacts(), { storage: { sqlite: { dir: "data" } } });
      expect(facts.services).toEqual([{ kind: "sqlite", evidence: ["declared.yaml"] }]);
      expect(storesData(facts)).toBe(true);
      const found = makeFacts({
        services: [{ kind: "sqlite", evidence: ["dependency:better-sqlite3"] }],
        sqlite: { paths: ["data/app.db"], dir: "data" },
      });
      expect(laid(found, { storage: { sqlite: { dir: "db" } } })).toEqual(found);
    });

    it("drops colliding detected files when declared.storage.volumes already covers that directory (069, FR-6905)", () => {
      const detected = makeFacts({ files: { dir: "/var/vmail" } });
      const covered = laid(detected, {
        storage: {
          volumes: [
            { name: "vmail", dir: "/var/vmail" },
            { name: "rspamd", dir: "/var/lib/rspamd" },
          ],
        },
      });
      expect(covered.files).toBeUndefined();

      const disjoint = laid(makeFacts({ files: { dir: "uploads" } }), {
        storage: { volumes: [{ name: "exports", dir: "exports" }] },
      });
      expect(disjoint.files).toEqual({ dir: "uploads" });
    });
  });
});
