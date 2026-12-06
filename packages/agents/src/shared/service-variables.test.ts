import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redactor, resolveProjectPaths } from "@opscrew/core";
import {
  type DeclaredApp,
  type DeployPlan,
  DeployPlanSchema,
  type PlanService,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { applyDeclared } from "../declared/apply";
import { designComponents } from "../design/components";
import { swapAppEnv } from "../rotate/values";
import { makeFacts, makeRequirements, testPlan } from "../testing";
import { appValueRows } from "../values";
import {
  assembleAppEnv,
  copyServerAppEnv,
  isPublicServiceVariable,
  parseDotenv,
  serviceFilledNames,
} from "./app-env";
import { registerAppSecrets } from "./app-secrets";

function withServices(
  services: PlanService[],
  env: DeployPlan["app"]["env"] = [],
  servers?: DeployPlan["servers"],
): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      env,
      ...(servers === undefined ? {} : { servers: servers.map((s) => s.name) }),
    },
    services,
    ...(servers === undefined
      ? {}
      : {
          servers,
          network: {
            range: "10.200.0.0/24",
            members: [
              { name: "app", address: "10.200.0.1", port: 51820, publicKey: `${"A".repeat(43)}=` },
              ...servers.map((s, i) => ({
                name: s.name,
                address: `10.200.0.${i + 2}`,
                port: 51820,
                publicKey: `${"B".repeat(42)}A=`,
              })),
            ],
          },
        }),
  });
}

describe("071: service connection variables across agents", () => {
  it("carries declared services[].variables into designed components and keeps edits on re-design", () => {
    const facts = makeFacts({
      services: [{ kind: "postgres", evidence: ["dependency:pg"] }],
    });
    const requirements = makeRequirements();
    const declared: DeclaredApp = {
      schemaVersion: 1,
      services: [
        {
          name: "db",
          kind: "postgres",
          variables: {
            host: "DB_POSTGRESDB_HOST",
            port: "DB_POSTGRESDB_PORT",
            database: "DB_POSTGRESDB_DATABASE",
            user: "DB_POSTGRESDB_USER",
            password: "DB_POSTGRESDB_PASSWORD",
          },
        },
      ],
    };

    const first = applyDeclared(testPlan(), declared, facts).plan;
    const db = first.services.find((s) => s.name === "db");
    expect(db?.variables).toEqual({
      host: "DB_POSTGRESDB_HOST",
      port: "DB_POSTGRESDB_PORT",
      database: "DB_POSTGRESDB_DATABASE",
      user: "DB_POSTGRESDB_USER",
      password: "DB_POSTGRESDB_PASSWORD",
    });

    // User edits plan.yaml directly and re-runs design without declared.yaml:
    // designComponents must preserve services[].variables.
    const previous = withServices([
      {
        ...(db as PlanService),
        variables: {
          ...db?.variables,
          url: "N8N_DATABASE_URL",
        },
      },
    ]);
    const second = designComponents({ facts, requirements, previous });
    expect(second.components.services.find((s) => s.name === "db")?.variables).toEqual({
      host: "DB_POSTGRESDB_HOST",
      port: "DB_POSTGRESDB_PORT",
      database: "DB_POSTGRESDB_DATABASE",
      user: "DB_POSTGRESDB_USER",
      password: "DB_POSTGRESDB_PASSWORD",
      url: "N8N_DATABASE_URL",
    });
  });

  it("assembles mapped service variables into app.env without prompting and adapts them for extra servers", async () => {
    const plan = withServices(
      [
        {
          name: "db",
          kind: "mysql",
          version: "8.4",
          memoryMb: 512,
          enabled: true,
          options: {},
          licence: "GPL-2.0",
          reason: "WordPress database",
          variables: {
            host: "WORDPRESS_DB_HOST",
            port: "WORDPRESS_DB_PORT",
            database: "WORDPRESS_DB_NAME",
            user: "WORDPRESS_DB_USER",
            password: "WORDPRESS_DB_PASSWORD",
          },
        },
        {
          name: "cache",
          kind: "valkey",
          version: "8",
          memoryMb: 128,
          enabled: true,
          options: { mode: "cache" },
          licence: "BSD-3-Clause",
          reason: "Object cache",
          variables: {
            host: "WP_REDIS_HOST",
            port: "WP_REDIS_PORT",
            password: "WP_REDIS_PASSWORD",
          },
        },
      ],
      [
        { name: "WORDPRESS_DB_HOST", secret: false, source: "derived" },
        { name: "WORDPRESS_DB_PORT", secret: false, source: "derived" },
        { name: "WORDPRESS_DB_NAME", secret: false, source: "derived" },
        { name: "WORDPRESS_DB_USER", secret: false, source: "derived" },
        { name: "WORDPRESS_DB_PASSWORD", secret: true, source: "derived" },
      ],
      [
        {
          name: "worker",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cx23",
            backups: false,
          },
        },
      ],
    );

    expect(isPublicServiceVariable("WORDPRESS_DB_HOST", plan)).toBe(true);
    expect(isPublicServiceVariable("WORDPRESS_DB_USER", plan)).toBe(true);
    expect(isPublicServiceVariable("WORDPRESS_DB_NAME", plan)).toBe(true);
    expect(isPublicServiceVariable("WORDPRESS_DB_PORT", plan)).toBe(true);
    expect(isPublicServiceVariable("WORDPRESS_DB_PASSWORD", plan)).toBe(false);
    expect(isPublicServiceVariable("WP_REDIS_HOST", plan)).toBe(true);
    expect(isPublicServiceVariable("WP_REDIS_PORT", plan)).toBe(true);
    expect(isPublicServiceVariable("WP_REDIS_PASSWORD", plan)).toBe(false);

    const filled = serviceFilledNames(plan);
    expect(filled.has("WORDPRESS_DB_HOST")).toBe(true);
    expect(filled.has("WORDPRESS_DB_PASSWORD")).toBe(true);
    expect(filled.has("WP_REDIS_HOST")).toBe(true);
    expect(filled.has("WP_REDIS_PASSWORD")).toBe(true);
    // Conventional names remain filled alongside the app-specific mapped variables (FR-7104).
    expect(filled.has("DATABASE_URL")).toBe(true);
    expect(filled.has("REDIS_URL")).toBe(true);

    const assembled = await assembleAppEnv({
      plan,
      dotenvText: "",
      serverHost: "203.0.113.10",
      password: () => "generated-pass-0123456789",
    });
    expect(assembled.unresolved).toEqual([]);
    const appVars = parseDotenv(assembled.appEnv);
    expect(appVars.get("WORDPRESS_DB_HOST")).toBe("db");
    expect(appVars.get("WORDPRESS_DB_PORT")).toBe("3306");
    expect(appVars.get("WORDPRESS_DB_NAME")).toBe("app");
    expect(appVars.get("WORDPRESS_DB_USER")).toBe("app");
    expect(appVars.get("WORDPRESS_DB_PASSWORD")).toBe("generated-pass-0123456789");
    expect(appVars.get("WP_REDIS_HOST")).toBe("cache");
    expect(appVars.get("WP_REDIS_PORT")).toBe("6379");
    expect(appVars.get("WP_REDIS_PASSWORD")).toBe("generated-pass-0123456789");

    // Extra server connects to app-server services over the WireGuard private IP (10.200.0.1).
    const workerEnv = copyServerAppEnv(plan, assembled, "worker");
    const workerVars = parseDotenv(workerEnv);
    expect(workerVars.get("WORDPRESS_DB_HOST")).toBe("10.200.0.1");
    expect(workerVars.get("WP_REDIS_HOST")).toBe("10.200.0.1");
    expect(workerVars.get("WORDPRESS_DB_PASSWORD")).toBe("generated-pass-0123456789");
  });

  it("classifies mapped fields accurately in appValueRows and redacts only secret fields", async () => {
    const plan = withServices([
      {
        name: "db",
        kind: "postgres",
        version: "17",
        memoryMb: 512,
        enabled: true,
        options: {},
        licence: "PostgreSQL",
        reason: "Primary database",
        variables: {
          url: "KC_DB_URL",
          host: "KC_DB_HOST",
          port: "KC_DB_PORT",
          database: "KC_DB_NAME",
          user: "KC_DB_USERNAME",
          password: "KC_DB_PASSWORD",
        },
      },
    ]);

    const rows = new Map(appValueRows(plan).map((r) => [r.name, r]));
    expect(rows.get("KC_DB_URL")).toEqual({ name: "KC_DB_URL", secret: true, source: "derived" });
    expect(rows.get("KC_DB_PASSWORD")).toEqual({
      name: "KC_DB_PASSWORD",
      secret: true,
      source: "derived",
    });
    expect(rows.get("KC_DB_HOST")).toEqual({
      name: "KC_DB_HOST",
      secret: false,
      source: "derived",
    });
    expect(rows.get("KC_DB_PORT")).toEqual({
      name: "KC_DB_PORT",
      secret: false,
      source: "derived",
    });
    expect(rows.get("KC_DB_NAME")).toEqual({
      name: "KC_DB_NAME",
      secret: false,
      source: "derived",
    });
    expect(rows.get("KC_DB_USERNAME")).toEqual({
      name: "KC_DB_USERNAME",
      secret: false,
      source: "derived",
    });

    const dir = await mkdtemp(join(tmpdir(), "opscrew-071-secrets-"));
    try {
      const redactor = new Redactor();
      const paths = resolveProjectPaths(dir);
      await registerAppSecrets({ redactor, paths, env: {} }, plan, {
        values: {
          app: {
            KC_DB_HOST: "db-internal-host",
            KC_DB_PORT: "5432",
            KC_DB_NAME: "keycloak_db",
            KC_DB_USERNAME: "keycloak_user",
            KC_DB_PASSWORD: "super-secret-password-9999",
            KC_DB_URL:
              "postgresql://keycloak_user:super-secret-password-9999@db-internal-host:5432/keycloak_db",
          },
          build: {},
          services: {},
        },
      });
      // Non-secret fields remain readable in OpsCrew messages.
      expect(redactor.redact("host=db-internal-host db=keycloak_db user=keycloak_user")).toBe(
        "host=db-internal-host db=keycloak_db user=keycloak_user",
      );
      // Secret fields are redacted.
      expect(redactor.redact("pw=super-secret-password-9999")).not.toContain(
        "super-secret-password-9999",
      );
      expect(
        redactor.redact(
          "url=postgresql://keycloak_user:super-secret-password-9999@db-internal-host:5432/keycloak_db",
        ),
      ).not.toContain("super-secret-password-9999");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rotates mapped password and URL variables cleanly in swapAppEnv", async () => {
    const plan = withServices([
      {
        name: "db",
        kind: "postgres",
        version: "17",
        memoryMb: 512,
        enabled: true,
        options: {},
        licence: "PostgreSQL",
        reason: "Primary database",
        variables: {
          url: "APP_PG_URL",
          host: "APP_PG_HOST",
          port: "APP_PG_PORT",
          database: "APP_PG_NAME",
          user: "APP_PG_USER",
          password: "APP_PG_PASSWORD",
        },
      },
    ]);

    const oldPass = "old-secret-password-111111";
    const newPass = "new-secret-password-222222";
    const assembled = await assembleAppEnv({
      plan,
      dotenvText: "",
      serverHost: "203.0.113.10",
      password: () => oldPass,
    });
    const swapped = swapAppEnv(
      plan,
      assembled.appEnv,
      { names: ["db"], services: { db: { password: { old: oldPass, new: newPass } } } },
      { db: { password: oldPass } },
      { db: { password: newPass } },
    );
    const vars = parseDotenv(swapped);
    expect(vars.get("APP_PG_PASSWORD")).toBe(newPass);
    expect(vars.get("APP_PG_URL")).toBe(`postgresql://app:${newPass}@db:5432/app`);
    expect(vars.get("APP_PG_HOST")).toBe("db");
    expect(swapped).not.toContain(oldPass);
  });
});
