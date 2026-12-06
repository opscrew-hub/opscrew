import { readFile } from "node:fs/promises";
import path from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { portainerStackEnvKeys } from "../portainer-target";
import { appVariables, releaseVariables, workerVariables } from "./index";

const PLAN_FIXTURE = path.resolve(
  import.meta.dirname,
  "../../../plan-schema/src/__fixtures__/plan.yaml",
);

async function basePlan() {
  const raw = parse(await readFile(PLAN_FIXTURE, "utf8")) as Record<string, unknown>;
  return DeployPlanSchema.parse(raw);
}

describe("services[].variables in catalog and Portainer stack (Feature 071)", () => {
  it("emits app-specific Postgres variables with logins: separate, pooler: pgbouncer, and standby replica", async () => {
    const base = await basePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      servers: [
        {
          name: "standby",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: `${"A".repeat(42)}A=` },
          {
            name: "standby",
            address: "10.200.4.2",
            port: 51820,
            publicKey: `${"B".repeat(42)}E=`,
          },
        ],
        devices: [],
        grants: [],
        publicSsh: true,
      },
      services: [
        {
          name: "db",
          kind: "postgres",
          version: "17",
          memoryMb: 256,
          enabled: true,
          replica: { server: "standby" },
          options: { logins: "separate", pooler: "pgbouncer" },
          variables: {
            url: "KC_DB_URL",
            host: "DB_POSTGRESDB_HOST",
            port: "DB_POSTGRESDB_PORT",
            database: "DB_POSTGRESDB_DATABASE",
            user: "DB_POSTGRESDB_USER",
            password: "DB_POSTGRESDB_PASSWORD",
            replicaUrl: "APP_DB_READ_URL",
            replicaHost: "APP_DB_READ_HOST",
            replicaPort: "APP_DB_READ_PORT",
          },
          reason: "App uses Postgres.",
          licence: "PostgreSQL",
        },
      ],
      deployment: {
        ...base.deployment,
        replicas: {
          db: { server: "standby", major: 17 },
        },
      },
    });
    const db = plan.services[0]!;
    const secret = (_service: unknown, name: string) => `<${name}>`;

    const app = appVariables({ plan, service: db, secretRef: (n) => `<${n}>` });
    expect(app).toMatchObject({
      DATABASE_URL: "postgresql://app_runtime:<runtime-password>@db-pooler:6432/app",
      KC_DB_URL: "postgresql://app_runtime:<runtime-password>@db-pooler:6432/app",
      DB_POSTGRESDB_HOST: "db-pooler",
      DB_POSTGRESDB_PORT: "6432",
      DB_POSTGRESDB_DATABASE: "app",
      DB_POSTGRESDB_USER: "app_runtime",
      DB_POSTGRESDB_PASSWORD: "<runtime-password>",
      APP_DB_READ_URL: "postgresql://app_runtime:<runtime-password>@10.200.4.2:5432/app",
      APP_DB_READ_HOST: "10.200.4.2",
      APP_DB_READ_PORT: "5432",
    });

    // releaseVariables uses app_owner directly on db:5432 and never leaks replica vars
    const rel = releaseVariables(plan, secret);
    expect(rel).toEqual({
      DATABASE_URL: "postgresql://app_owner:<owner-password>@db:5432/app",
      KC_DB_URL: "postgresql://app_owner:<owner-password>@db:5432/app",
      DB_POSTGRESDB_HOST: "db",
      DB_POSTGRESDB_PORT: "5432",
      DB_POSTGRESDB_USER: "app_owner",
      DB_POSTGRESDB_PASSWORD: "<owner-password>",
    });
    expect(rel).not.toHaveProperty("APP_DB_READ_URL");
    expect(rel).not.toHaveProperty("APP_DB_READ_HOST");

    // workerVariables uses app_runtime directly on db:5432 bypassing PgBouncer
    const work = workerVariables(plan, secret);
    expect(work).toEqual({
      DATABASE_URL: "postgresql://app_runtime:<runtime-password>@db:5432/app",
      KC_DB_URL: "postgresql://app_runtime:<runtime-password>@db:5432/app",
      DB_POSTGRESDB_HOST: "db",
      DB_POSTGRESDB_PORT: "5432",
      DB_POSTGRESDB_USER: "app_runtime",
      DB_POSTGRESDB_PASSWORD: "<runtime-password>",
    });
    expect(work).not.toHaveProperty("APP_DB_READ_URL");
  });

  it("emits app-specific MySQL, Valkey, and MongoDB variables and includes them in Portainer stack env keys", async () => {
    const base = await basePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "caddy" },
      },
      services: [
        {
          name: "mysql",
          kind: "mysql",
          version: "8.4",
          memoryMb: 512,
          enabled: true,
          options: {},
          variables: {
            host: "WORDPRESS_DB_HOST",
            port: "WORDPRESS_DB_PORT",
            database: "WORDPRESS_DB_NAME",
            user: "WORDPRESS_DB_USER",
            password: "WORDPRESS_DB_PASSWORD",
          },
          reason: "WordPress uses MySQL.",
          licence: "GPL-2.0",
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
        {
          name: "mongodb",
          kind: "mongodb",
          version: "8.0",
          memoryMb: 512,
          enabled: true,
          options: {},
          variables: { url: "APP_MONGO_URI" },
          reason: "App uses MongoDB.",
          licence: "SSPL-1.0",
        },
      ],
    });

    const mysqlVars = appVariables({
      plan,
      service: plan.services[0]!,
      secretRef: (n) => `<${n}>`,
    });
    expect(mysqlVars).toMatchObject({
      WORDPRESS_DB_HOST: "mysql",
      WORDPRESS_DB_PORT: "3306",
      WORDPRESS_DB_NAME: "app",
      WORDPRESS_DB_USER: "app",
      WORDPRESS_DB_PASSWORD: "<password>",
    });

    const valkeyVars = appVariables({
      plan,
      service: plan.services[1]!,
      secretRef: (n) => `<${n}>`,
    });
    expect(valkeyVars).toMatchObject({
      BULL_REDIS_URL: "redis://:<password>@cache:6379",
      BULL_REDIS_HOST: "cache",
      BULL_REDIS_PORT: "6379",
      BULL_REDIS_PASSWORD: "<password>",
    });

    const mongoVars = appVariables({
      plan,
      service: plan.services[2]!,
      secretRef: (n) => `<${n}>`,
    });
    expect(mongoVars.APP_MONGO_URI).toContain("mongodb://");

    const keys = portainerStackEnvKeys(plan);
    for (const expected of [
      "WORDPRESS_DB_HOST",
      "WORDPRESS_DB_NAME",
      "WORDPRESS_DB_USER",
      "WORDPRESS_DB_PASSWORD",
      "BULL_REDIS_URL",
      "BULL_REDIS_HOST",
      "BULL_REDIS_PORT",
      "BULL_REDIS_PASSWORD",
      "APP_MONGO_URI",
    ]) {
      expect(keys.app).toContain(expected);
    }
  });
});
