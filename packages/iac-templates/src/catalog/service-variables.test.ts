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
            url: "ANALYTICS_DB_URL",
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
      ANALYTICS_DB_URL: "postgresql://app_runtime:<runtime-password>@db-pooler:6432/app",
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
      ANALYTICS_DB_URL: "postgresql://app_owner:<owner-password>@db:5432/app",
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
      ANALYTICS_DB_URL: "postgresql://app_runtime:<runtime-password>@db:5432/app",
      DB_POSTGRESDB_HOST: "db",
      DB_POSTGRESDB_PORT: "5432",
      DB_POSTGRESDB_USER: "app_runtime",
      DB_POSTGRESDB_PASSWORD: "<runtime-password>",
    });
    expect(work).not.toHaveProperty("APP_DB_READ_URL");
  });

  it("omits mapped replica* variables when Postgres has no standby replica", async () => {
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
          options: {},
          variables: {
            host: "KC_DB_URL_HOST",
            port: "KC_DB_URL_PORT",
            database: "KC_DB_URL_DATABASE",
            user: "KC_DB_USERNAME",
            password: "KC_DB_PASSWORD",
            replicaUrl: "APP_DB_READ_URL",
            replicaHost: "APP_DB_READ_HOST",
            replicaPort: "APP_DB_READ_PORT",
          },
          reason: "App uses Postgres.",
          licence: "PostgreSQL",
        },
      ],
    });
    const app = appVariables({ plan, service: plan.services[0]!, secretRef: (n) => `<${n}>` });
    expect(app).toMatchObject({
      KC_DB_URL_HOST: "db",
      KC_DB_URL_PORT: "5432",
      KC_DB_URL_DATABASE: "app",
      KC_DB_USERNAME: "app",
      KC_DB_PASSWORD: "<password>",
    });
    expect(app).not.toHaveProperty("APP_DB_READ_URL");
    expect(app).not.toHaveProperty("APP_DB_READ_HOST");
    expect(app).not.toHaveProperty("APP_DB_READ_PORT");
  });

  it("emits app-specific MySQL and Valkey variables and includes them in Portainer stack env keys", async () => {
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
            database: "WORDPRESS_DB_NAME",
            user: "WORDPRESS_DB_USER",
            password: "WORDPRESS_DB_PASSWORD",
          },
          reason: "WordPress uses MySQL.",
          licence: "GPL-2.0",
        },
        {
          name: "queue",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          options: { mode: "queue" },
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

    const mysqlVars = appVariables({
      plan,
      service: plan.services[0]!,
      secretRef: (n) => `<${n}>`,
    });
    expect(mysqlVars).toMatchObject({
      WORDPRESS_DB_HOST: "mysql",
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
      BULL_REDIS_URL: "redis://:<password>@queue:6379",
      QUEUE_BULL_REDIS_HOST: "queue",
      QUEUE_BULL_REDIS_PORT: "6379",
      QUEUE_BULL_REDIS_PASSWORD: "<password>",
    });

    const keys = portainerStackEnvKeys(plan);
    for (const expected of [
      "WORDPRESS_DB_HOST",
      "WORDPRESS_DB_NAME",
      "WORDPRESS_DB_USER",
      "WORDPRESS_DB_PASSWORD",
      "BULL_REDIS_URL",
      "QUEUE_BULL_REDIS_HOST",
      "QUEUE_BULL_REDIS_PORT",
      "QUEUE_BULL_REDIS_PASSWORD",
    ]) {
      expect(keys.app).toContain(expected);
    }
  });
});
