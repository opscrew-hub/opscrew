/** The version of a deployed database on the three clouds stays (feature 104, FR-10413). */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ManagedCloudConnector } from "@opscrew/contracts";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runAwsDrift } from "../aws/operations";
import { runAzureDrift } from "../azure/operations";
import { runDesign } from "../design";
import { runGcpDrift } from "../gcp/operations";
import { managedCloudProject, provisionWithValues, writeManagedState } from "../testing";
import { deployedDatabaseInput } from "./deployed-database";

type Cloud = "aws" | "azure" | "gcp";
type Engine = "postgres" | "mysql";

/** Each cloud's database: its address, and how the state and the files write its version. */
const DATABASES = {
  aws: {
    postgres: { type: "aws_db_instance", now: "17", old: "16", held: "16.4", service: "rds-" },
    mysql: { type: "aws_db_instance", now: "8.4", old: "8.0", held: "8.0.39", service: "rds-" },
  },
  azure: {
    postgres: {
      type: "azurerm_postgresql_flexible_server",
      now: "17",
      old: "16",
      held: "16",
      service: "flexible-",
    },
    mysql: {
      type: "azurerm_mysql_flexible_server",
      now: "8.4",
      old: "8.0.21",
      held: "8.0.21",
      service: "flexible-",
    },
  },
  gcp: {
    postgres: {
      type: "google_sql_database_instance",
      now: "POSTGRES_17",
      old: "POSTGRES_16",
      held: "POSTGRES_16",
      service: "cloud-sql-",
    },
    mysql: {
      type: "google_sql_database_instance",
      now: "MYSQL_8_4",
      old: "MYSQL_8_0",
      held: "MYSQL_8_0",
      service: "cloud-sql-",
    },
  },
} as const;

const OUTPUTS = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
  app_endpoint: "app.example.net",
  app_fqdn: "app.example.net",
  key_vault_uri: "https://shop.vault.example/",
};

/** The attributes the state has of a database that runs `version`. */
const attributesOf = (id: Cloud, engine: Engine, version: string) =>
  id === "aws"
    ? { engine, engine_version: version, engine_version_actual: version }
    : id === "azure"
      ? { version }
      : { database_version: version };

async function app(
  id: Cloud,
  engine: Engine,
  options: { requireTls?: boolean; cloud?: Partial<ManagedCloudConnector> } = {},
) {
  const store = new Set<string>();
  const made = await managedCloudProject(id, {
    deployed: false,
    facts: {
      services: [{ kind: engine, evidence: ["DATABASE_URL"], variable: "DATABASE_URL" }],
    },
    env: { APP_SECRET: "the-users-own-value" },
    outputs: OUTPUTS,
    cloud: {
      storedSecrets: async ({ names }) => names.filter((name) => store.has(name)),
      setDatabasePassword: async () => undefined,
      writeSecrets: async ({ secrets }) => {
        for (const { name } of secrets) store.add(name);
        return { written: secrets.map(({ name }) => name) };
      },
      runningVariables: async () => [],
      ...options.cloud,
    },
    // OpsCrew 0.2.17 wrote no such setting.
    edit: (plan) => {
      const { target } = plan;
      if (!("components" in target) || target.components.database === undefined) {
        throw new Error("no database");
      }
      const { database } = target.components;
      const { requireTls: _left, ...rest } = database.config;
      const { requireTls } = options;
      const config = requireTls === undefined ? rest : { ...rest, requireTls };
      const components = { ...target.components, database: { ...database, config } };
      return { ...plan, target: { ...target, components } } as DeployPlan;
    },
  });
  const { deps, engine: iac, plan } = made;
  const { type } = DATABASES[id][engine];
  /** The state of an app whose database `type` has `attributes`. */
  const holds = async (attributes: Record<string, unknown>) => {
    await writeManagedState(deps, plan, {
      resources: [
        { mode: "managed", type, name: "app", provider: "example", instances: [{ attributes }] },
      ],
    });
    iac.resources = [`${type}.app`];
  };
  const provision = async () =>
    provisionWithValues(id, deps, {
      plan: await readArtifact("plan", deps.paths.files.plan),
      engine: iac,
      planOnly: true,
    });
  const file = () => readFile(join(deps.paths.root, plan.infra.dir, "database.tf"), "utf8");
  /** The version that the files ask for. */
  const version = async () =>
    /\n {2}(?:engine_version|database_version|version)\s+= "([^"]+)"/.exec(await file())?.[1];
  return { ...made, iac, holds, provision, file, version };
}

const CLOUDS = ["aws", "azure", "gcp"] as const;
const CASES = CLOUDS.flatMap((id) =>
  (["postgres", "mysql"] as const).flatMap((engine) =>
    [undefined, true, false].map((requireTls) => ({ id, engine, requireTls })),
  ),
);

describe("the version of a database on a cloud (feature 104)", () => {
  it.each(CASES)(
    "$id, $engine, requireTls $requireTls: a new one gets OpsCrew's, a deployed one keeps its own",
    async ({ id, engine, requireTls }) => {
      const { now, old, held } = DATABASES[id][engine];
      const one = await app(id, engine, requireTls === undefined ? {} : { requireTls });
      await one.provision();
      expect(await one.version()).toBe(now);
      await one.holds(attributesOf(id, engine, held));
      await one.provision();
      expect(await one.version()).toBe(old);
      if (id === "aws") {
        const family = /family\s+= "([^"]+)"/.exec(await one.file())?.[1];
        expect(family).toBe(requireTls === undefined ? undefined : `${engine}${old}`);
      }
      // `drift` renders the same files.
      const { deps, plan, iac } = one;
      const input = { plan, engine: iac, githubRepo: "acme/shop" };
      const { files } =
        id === "aws"
          ? await runAwsDrift(deps, input)
          : id === "azure"
            ? await runAzureDrift(deps, input)
            : await runGcpDrift(deps, input);
      expect([...files.changed, ...files.created].join("\n")).not.toContain("database.tf");
    },
  );

  it.each(CLOUDS)("on %s is what the cloud says now, after an upgrade there", async (id) => {
    const { held, old, now, service } = DATABASES[id].postgres;
    let version: string | undefined = now;
    const asked: string[] = [];
    const one = await app(id, "postgres", {
      cloud: {
        readDatabase: async (input) => {
          asked.push(`${input.service} ${input.instance}`);
          if (version === undefined) throw new Error("not allowed");
          return { size: "small", storageGb: 20, keepsDays: 7, version };
        },
      },
    });
    await one.provision();
    await one.holds(attributesOf(id, "postgres", held));
    await one.provision();
    expect(await one.version()).toBe(now);
    expect(asked).toContain(`${service}postgres shop-api-prod-db`);
    version = undefined;
    await one.provision();
    expect(await one.version()).toBe(old);
  });

  it.each(CLOUDS)("on %s stops a provision that can't read it, before it writes", async (id) => {
    const one = await app(id, "postgres");
    await one.provision();
    const before = await one.file();
    const planned = one.iac.planned.length;
    await one.holds({});
    await expect(one.provision()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/can't read which version.*Nothing was changed/s),
      hint: expect.stringContaining("may read the database"),
    });
    expect(await one.file()).toBe(before);
    expect(one.iac.planned).toHaveLength(planned);
  });

  it.each(CLOUDS)("on %s isn't looked for when the plan has no database any more", async (id) => {
    const { deps, plan, iac, holds, provision } = await app(id, "postgres");
    await provision();
    await holds({});
    const { target } = plan;
    if (!("components" in target)) throw new Error("no components");
    const { database: _gone, ...components } = target.components;
    const without = { ...plan, target: { ...target, components } } as DeployPlan;
    const infraDir = join(deps.paths.root, plan.infra.dir);
    const input = { connector: {}, engine: iac, infraDir, outputs: OUTPUTS };
    await expect(deployedDatabaseInput(deps, { ...input, plan })).rejects.toThrow(
      /can't read which version/,
    );
    expect(await deployedDatabaseInput(deps, { ...input, plan: without })).toEqual({});
  });

  it("is the new engine's own when the app moves to another engine on AWS", async () => {
    const one = await app("aws", "mysql");
    await one.provision();
    await one.holds(attributesOf("aws", "postgres", "16.4"));
    await one.provision();
    expect(await one.version()).toBe("8.4");
  });

  it.each(CLOUDS)("on %s: design says what MySQL 8.0 costs extra", async (id) => {
    const { held } = DATABASES[id].mysql;
    const one = await app(id, "mysql");
    const old = id === "gcp" ? [held, "MYSQL_8_0_35"] : [held, "8.0"];
    const said = async () => {
      const start = one.deps.reporter.text().length;
      await runDesign(one.deps, {});
      return one.deps.reporter.text().slice(start);
    };
    for (const version of old) {
      await one.holds(attributesOf(id, "mysql", version));
      expect(await said()).toMatch(/runs MySQL 8\.0\. .*charges extra.*never upgrades/s);
    }
    await one.holds(attributesOf(id, "mysql", id === "gcp" ? "MYSQL_8_4" : "8.4.9"));
    expect(await said()).not.toContain("charges extra");
  });
});
