import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DeclaredAppSchema,
  DeployPlanSchema,
  publicServiceVariableNames,
  readArtifact,
  ServiceVariablesSchema,
  serviceVariableNames,
} from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

async function basePlan() {
  return readArtifact("plan", PLAN_FIXTURE);
}

describe("ServiceVariablesSchema and services[].variables (Feature 071)", () => {
  it("accepts app-specific SQL and Redis-protocol mappings in DeployPlanSchema and DeclaredAppSchema", async () => {
    const base = await basePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: [
        {
          name: "db",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          options: { logins: "separate" },
          variables: {
            url: "ANALYTICS_DB_URL",
            host: "DB_POSTGRESDB_HOST",
            port: "DB_POSTGRESDB_PORT",
            database: "DB_POSTGRESDB_DATABASE",
            user: "DB_POSTGRESDB_USER",
            password: "DB_POSTGRESDB_PASSWORD",
            replicaUrl: "DB_READ_URL",
            replicaHost: "DB_POSTGRESDB_READ_HOST",
            replicaPort: "DB_POSTGRESDB_READ_PORT",
          },
          reason: "App uses Postgres.",
          licence: "PostgreSQL",
        },
        {
          name: "cache",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          options: { mode: "cache" },
          variables: {
            url: "BULL_REDIS_URL",
            host: "QUEUE_BULL_REDIS_HOST",
            port: "QUEUE_BULL_REDIS_PORT",
            password: "QUEUE_BULL_REDIS_PASSWORD",
          },
          reason: "App uses Valkey.",
          licence: "BSD-3-Clause",
        },
      ],
    });
    expect(serviceVariableNames(plan.services[0]!)).toEqual([
      "ANALYTICS_DB_URL",
      "DB_POSTGRESDB_HOST",
      "DB_POSTGRESDB_PORT",
      "DB_POSTGRESDB_DATABASE",
      "DB_POSTGRESDB_USER",
      "DB_POSTGRESDB_PASSWORD",
      "DB_READ_URL",
      "DB_POSTGRESDB_READ_HOST",
      "DB_POSTGRESDB_READ_PORT",
    ]);
    const pub = publicServiceVariableNames(plan);
    expect([...pub].sort()).toEqual([
      "DB_POSTGRESDB_DATABASE",
      "DB_POSTGRESDB_HOST",
      "DB_POSTGRESDB_PORT",
      "DB_POSTGRESDB_READ_HOST",
      "DB_POSTGRESDB_READ_PORT",
      "DB_POSTGRESDB_USER",
      "QUEUE_BULL_REDIS_HOST",
      "QUEUE_BULL_REDIS_PORT",
    ]);
    // Secret fields are never classified as public.
    expect(pub.has("ANALYTICS_DB_URL")).toBe(false);
    expect(pub.has("DB_POSTGRESDB_PASSWORD")).toBe(false);
    expect(pub.has("DB_READ_URL")).toBe(false);
    expect(pub.has("BULL_REDIS_URL")).toBe(false);
    expect(pub.has("QUEUE_BULL_REDIS_PASSWORD")).toBe(false);

    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      services: [
        {
          kind: "mysql",
          variables: {
            host: "WORDPRESS_DB_HOST",
            user: "WORDPRESS_DB_USER",
            password: "WORDPRESS_DB_PASSWORD",
            database: "WORDPRESS_DB_NAME",
          },
        },
        {
          kind: "postgres",
          name: "authdb",
          variables: {
            host: "KC_DB_URL_HOST",
            port: "KC_DB_URL_PORT",
            database: "KC_DB_URL_DATABASE",
            user: "KC_DB_USERNAME",
            password: "KC_DB_PASSWORD",
          },
        },
      ],
    });
    expect(declared.services?.[0]?.variables?.host).toBe("WORDPRESS_DB_HOST");
    expect(declared.services?.[1]?.variables?.host).toBe("KC_DB_URL_HOST");
  });

  it("refuses empty variables object and duplicate names within one service", () => {
    expect(ServiceVariablesSchema.safeParse({}).success).toBe(false);
    const dup = ServiceVariablesSchema.safeParse({ host: "APP_DB", port: "APP_DB" });
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues.some((i) => i.message.includes("already mapped"))).toBe(true);
    }
  });

  it("refuses client-exposed bundler prefixes and reserved runtime variable names", () => {
    for (const bad of [
      "NEXT_PUBLIC_DB_HOST",
      "VITE_DB_URL",
      "REACT_APP_DB_PASS",
      "PUBLIC_DB_USER",
      "NUXT_PUBLIC_DB_HOST",
      "EXPO_PUBLIC_DB_HOST",
      "GATSBY_DB_HOST",
      "PORT",
      "OPSCREW_DB_URL",
      "COMPOSE_PROJECT_NAME",
    ]) {
      const res = ServiceVariablesSchema.safeParse({ host: bad });
      expect(res.success, bad).toBe(false);
    }
  });

  it("enforces kind-aware fields (refuses database/user on Valkey, replica* on MySQL, and any variables on non-SQL/non-Redis kinds)", async () => {
    const base = await basePlan();
    const valkeyWithDb = DeployPlanSchema.safeParse({
      ...base,
      services: [
        {
          name: "cache",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          options: { mode: "cache" },
          variables: { database: "CACHE_DB" },
          reason: "Cache",
          licence: "BSD-3-Clause",
        },
      ],
    });
    expect(valkeyWithDb.success).toBe(false);

    const mysqlWithReplica = DeployPlanSchema.safeParse({
      ...base,
      services: [
        {
          name: "mysql",
          kind: "mysql",
          version: "8.4",
          memoryMb: 512,
          enabled: true,
          options: {},
          variables: { replicaHost: "MYSQL_READ_HOST" },
          reason: "MySQL",
          licence: "GPL-2.0",
        },
      ],
    });
    expect(mysqlWithReplica.success).toBe(false);

    const mongoWithHost = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      services: [{ kind: "mongodb", variables: { host: "MONGO_HOST" } }],
    });
    expect(mongoWithHost.success).toBe(false);

    const mongoWithUrl = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      services: [{ kind: "mongodb", variables: { url: "APP_MONGO_URI" } }],
    });
    expect(mongoWithUrl.success).toBe(false);
  });

  it("refuses duplicate target variable names across two enabled services in DeployPlanSchema and DeclaredAppSchema", async () => {
    const base = await basePlan();
    const clash = DeployPlanSchema.safeParse({
      ...base,
      services: [
        {
          name: "primary",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          options: {},
          variables: { host: "SHARED_DB_HOST" },
          reason: "Primary",
          licence: "PostgreSQL",
        },
        {
          name: "analytics",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          options: {},
          variables: { host: "SHARED_DB_HOST" },
          reason: "Analytics",
          licence: "PostgreSQL",
        },
      ],
    });
    expect(clash.success).toBe(false);
    if (!clash.success) {
      expect(clash.error.issues.some((i) => i.path.join(".") === "services.1.variables.host")).toBe(
        true,
      );
    }

    const declaredClash = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      services: [
        { kind: "postgres", name: "primary", variables: { host: "SHARED_DB_HOST" } },
        { kind: "postgres", name: "analytics", variables: { host: "SHARED_DB_HOST" } },
      ],
    });
    expect(declaredClash.success).toBe(false);
    if (!declaredClash.success) {
      expect(
        declaredClash.error.issues.some((i) => i.path.join(".") === "services.1.variables.host"),
      ).toBe(true);
    }
  });

  it("refuses same-service collision between variable and variables.host", async () => {
    const base = await basePlan();
    const sameServiceClash = DeployPlanSchema.safeParse({
      ...base,
      services: [
        {
          name: "db",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          variable: "CUSTOM_DB",
          options: {},
          variables: { host: "CUSTOM_DB" },
          reason: "Primary",
          licence: "PostgreSQL",
        },
      ],
    });
    expect(sameServiceClash.success).toBe(false);
    if (!sameServiceClash.success) {
      expect(
        sameServiceClash.error.issues.some((i) => i.path.join(".") === "services.0.variables.host"),
      ).toBe(true);
    }
  });

  /** A plan whose database maps `variables`, with the entries `env` in `app.env`. */
  async function mapping(
    variables: Record<string, string>,
    env: Record<string, unknown>[],
    service: Record<string, unknown> = {},
  ) {
    const base = await basePlan();
    return DeployPlanSchema.safeParse({
      ...base,
      app: { ...base.app, env },
      services: [
        {
          name: "primary",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          options: {},
          variables,
          reason: "Primary",
          licence: "PostgreSQL",
          ...service,
        },
      ],
    });
  }

  it("makes the user's app.env entry of a mapped name the service's (#803)", async () => {
    const plan = await mapping({ user: "DB_USER", password: "DB_CREDS" }, [
      { name: "DB_USER", secret: false, source: "user", optional: true },
      { name: "DB_CREDS", secret: false, source: "user" },
      { name: "LOG_LEVEL", secret: false, source: "user", optional: true },
    ]);
    expect(plan.data?.app.env).toEqual([
      { name: "DB_USER", secret: false, source: "derived" },
      // A password is a secret, whatever the entry said.
      { name: "DB_CREDS", secret: true, source: "derived" },
      { name: "LOG_LEVEL", secret: false, source: "user", optional: true },
    ]);
  });

  it("keeps the user's entry while nothing fills the mapped name: a service turned off, a replica field without a standby", async () => {
    const env = [{ name: "DB_READ_HOST", secret: true, source: "user" }];
    const off = await mapping({ host: "DB_READ_HOST" }, env, { enabled: false });
    expect(off.data?.app.env).toEqual(env);
    const single = await mapping({ replicaHost: "DB_READ_HOST" }, env);
    expect(single.data?.app.env).toEqual(env);
    expect(publicServiceVariableNames(single.data as never).has("DB_READ_HOST")).toBe(false);
  });

  it("refuses a mapped name OpsCrew generates or the image's build reads, and leaves a derived one as it is", async () => {
    for (const [entry, why] of [
      [{ secret: true, source: "generated" }, "generates itself"],
      [{ secret: false, source: "user", buildArg: true }, "buildArg"],
      [{ secret: true, source: "user", buildSecret: true }, "buildSecret"],
    ] as const) {
      const clash = await mapping({ host: "DB_POSTGRESDB_HOST" }, [
        { name: "DB_POSTGRESDB_HOST", ...entry },
      ]);
      const issue = clash.error?.issues.find(
        (i) => i.path.join(".") === "services.0.variables.host",
      );
      expect(issue?.message, why).toContain(why);
      expect(issue?.message).toContain("primary");
      expect(issue?.message).toContain("DB_POSTGRESDB_HOST");
    }
    const entry = { name: "DB_POSTGRESDB_HOST", secret: false, source: "derived" };
    const derived = await mapping({ host: "DB_POSTGRESDB_HOST" }, [entry]);
    expect(derived.data?.app.env).toEqual([entry]);
  });

  it("accepts url on the service's own variable, which holds the same address", async () => {
    const plan = await mapping({ url: "DATABASE_URL" }, [], { variable: "DATABASE_URL" });
    expect(plan.success).toBe(true);
  });
});
