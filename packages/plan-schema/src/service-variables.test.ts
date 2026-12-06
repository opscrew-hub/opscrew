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
  it("accepts app-specific SQL, Redis, and URL mappings in DeployPlanSchema and DeclaredAppSchema", async () => {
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
            url: "KC_DB_URL",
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
            host: "BULL_REDIS_HOST",
            port: "BULL_REDIS_PORT",
            password: "BULL_REDIS_PASSWORD",
          },
          reason: "App uses Valkey.",
          licence: "BSD-3-Clause",
        },
      ],
    });
    expect(serviceVariableNames(plan.services[0]!)).toEqual([
      "KC_DB_URL",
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
      "BULL_REDIS_HOST",
      "BULL_REDIS_PORT",
      "DB_POSTGRESDB_DATABASE",
      "DB_POSTGRESDB_HOST",
      "DB_POSTGRESDB_PORT",
      "DB_POSTGRESDB_READ_HOST",
      "DB_POSTGRESDB_READ_PORT",
      "DB_POSTGRESDB_USER",
    ]);
    // Secret fields are never classified as public.
    expect(pub.has("KC_DB_URL")).toBe(false);
    expect(pub.has("DB_POSTGRESDB_PASSWORD")).toBe(false);
    expect(pub.has("DB_READ_URL")).toBe(false);
    expect(pub.has("BULL_REDIS_URL")).toBe(false);
    expect(pub.has("BULL_REDIS_PASSWORD")).toBe(false);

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
      ],
    });
    expect(declared.services?.[0]?.variables?.host).toBe("WORDPRESS_DB_HOST");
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
      "PORT",
      "OPSCREW_DB_URL",
      "COMPOSE_PROJECT_NAME",
    ]) {
      const res = ServiceVariablesSchema.safeParse({ host: bad });
      expect(res.success, bad).toBe(false);
    }
  });

  it("enforces kind-aware fields (refuses database/user on Valkey, replica* on MySQL, host on MongoDB)", async () => {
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
    expect(mongoWithUrl.success).toBe(true);
  });

  it("refuses duplicate target variable names across two enabled services", async () => {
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
  });
});
