import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import {
  type DeclaredApp,
  type DeployPlan,
  parseArtifact,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { runAnalyze } from "../analyze";
import { addApp } from "../apps";
import { assembleAppEnv, parseDotenv } from "../shared/app-env";
import { createTestPhaseDeps, euCatalog, makeRequirements } from "../testing";
import { previewDesignOptions, runDesign } from "./run";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/**
 * Issue #803's app: plain PHP in the user's own Dockerfile, with the names `.env.example` lists. With
 * `key`, a further app beside it: an Express one, since an app to add needs a framework.
 */
async function phpApp(example: string, key?: string) {
  const root = await mkdtemp(join(tmpdir(), "opscrew-mapped-names-"));
  roots.push(root);
  const all = {
    Dockerfile:
      'FROM php:8.5-cli\nWORKDIR /app\nCOPY . .\nEXPOSE 8080\nCMD ["php", "-S", "0.0.0.0:8080"]\n',
    "index.php": '<?php echo getenv("DB_USER");\n',
    ...(key === undefined
      ? { "composer.json": '{ "require": { "php": "^8.5" } }\n' }
      : { "package.json": '{ "name": "shop", "dependencies": { "express": "^5.0.0" } }\n' }),
    ".env.example": example,
  };
  const dir = key === undefined ? root : join(root, "apps", key);
  await mkdir(dir, { recursive: true });
  for (const [path, text] of Object.entries(all)) await writeFile(join(dir, path), text, "utf8");
  if (key !== undefined) await addApp(root, key, `apps/${key}`);
  const deps = await createTestPhaseDeps({ root, ...(key === undefined ? {} : { app: key }) });
  await runAnalyze(deps, { ai: false });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({ provider: "hetzner", region: "eu-central" }),
  );
  const declare = (declared: Omit<DeclaredApp, "schemaVersion"> | string) =>
    writeFile(
      deps.paths.files.declared,
      typeof declared === "string" ? declared : stringify({ schemaVersion: 1, ...declared }),
      "utf8",
    );
  const design = () => runDesign(deps, { catalog: euCatalog() });
  const options = () => previewDesignOptions(deps, { catalog: euCatalog() });
  return { root, deps, declare, design, options };
}

const entry = (plan: DeployPlan, name: string) => plan.app.env.find((one) => one.name === name);

async function refusal(run: Promise<unknown>): Promise<OpsCrewError> {
  const error = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  expect((error as OpsCrewError).code).toBe("INVALID_INPUT");
  return error as OpsCrewError;
}

const DB_USER = [
  "schemaVersion: 1",
  "services:",
  "  - kind: postgres",
  "    name: db",
  "    variables:",
  "      user: DB_USER",
  "",
].join("\n");

describe("a service's variables own their names (#803)", () => {
  it("plans a name .env.example lists as the service's, and keeps it so on the next design", async () => {
    const app = await phpApp("DB_USER=app\n");
    await app.declare(DB_USER);
    await app.options();
    const first = await app.design();
    expect(entry(first.plan, "DB_USER")).toEqual({
      name: "DB_USER",
      secret: false,
      source: "derived",
    });
    const { appEnv } = await assembleAppEnv({ plan: first.plan, password: () => "pw-0123456789" });
    expect(parseDotenv(appEnv).get("DB_USER")).toBe("app_runtime");
    const again = await app.design();
    expect(again.plan.app.env).toEqual(first.plan.app.env);
  });

  it("does so for a further app, and names that app's own file", async () => {
    const app = await phpApp("DB_USER=app\n", "shop");
    await app.declare(DB_USER);
    expect(entry((await app.design()).plan, "DB_USER")?.source).toBe("derived");
    await app.declare(`${DB_USER}app:\n  env:\n    - name: DB_USER\n`);
    expect((await refusal(app.options())).message).toContain(
      "app.env in opscrew/apps/shop/declared.yaml (line 9)",
    );
  });

  const SQL = {
    url: "STORE_URL",
    host: "STORE_HOST",
    port: "STORE_PORT",
    database: "STORE_NAME",
    user: "STORE_USER",
    password: "STORE_PASSWORD",
  };
  const SQL_OPTIONS = {};
  const CACHE = { mode: "cache" };
  const REDIS = { url: SQL.url, host: SQL.host, port: SQL.port, password: SQL.password };
  for (const [kind, variables, options] of [
    ["postgres", SQL, SQL_OPTIONS],
    ["mysql", SQL, SQL_OPTIONS],
    ["mariadb", SQL, SQL_OPTIONS],
    ["valkey", REDIS, CACHE],
    ["redis", REDIS, CACHE],
    ["dragonfly", REDIS, CACHE],
  ] as const) {
    it(`gives every mapped part of ${kind} to the service`, async () => {
      const names = Object.values(variables);
      const app = await phpApp(names.map((name) => `${name}=x\n`).join(""));
      await app.declare({ services: [{ kind, name: "store", options, variables }] } as never);
      const { plan } = await app.design();
      const environment = await assembleAppEnv({ plan, password: () => "pw-0123456789" });
      const values = parseDotenv(environment.appEnv);
      for (const name of names) {
        expect(entry(plan, name)?.source, name).toBe("derived");
        expect(values.get(name), name).toBeTruthy();
      }
      expect(entry(plan, SQL.url)?.secret).toBe(true);
      expect(entry(plan, SQL.password)?.secret).toBe(true);
    });
  }

  it("owns a name detection would generate, and the name the app reads the database's address by", async () => {
    const app = await phpApp("JWT_SECRET=x\nDATABASE_URL=postgresql://localhost/app\n");
    await app.declare({
      services: [
        {
          kind: "postgres",
          name: "db",
          variables: { url: "DATABASE_URL", password: "JWT_SECRET" },
        },
      ],
    } as never);
    const { plan } = await app.design();
    expect(entry(plan, "DATABASE_URL")?.source).toBe("derived");
    expect(entry(plan, "JWT_SECRET")).toEqual({
      name: "JWT_SECRET",
      secret: true,
      source: "derived",
    });
  });

  it("gives a mapped name another service was detected to fill to the mapping", async () => {
    const app = await phpApp("DATABASE_URL=postgresql://localhost/app\n");
    await app.declare({
      services: [
        { kind: "postgres", name: "db" },
        { kind: "postgres", name: "reports", variables: { url: "DATABASE_URL" } },
      ],
    } as never);
    const first = (await app.design()).plan;
    const plan = (await app.design()).plan;
    expect(plan.services).toEqual(first.services);
    const { appEnv } = await assembleAppEnv({ plan, password: () => "pw-0123456789" });
    expect(parseDotenv(appEnv).get("DATABASE_URL")).toContain("@reports");
  });

  it("says what happens to a value the user gave the name in an earlier plan", async () => {
    const app = await phpApp("DB_USER=app\n");
    const before = await app.design();
    expect(entry(before.plan, "DB_USER")?.source).toBe("user");
    await app.declare(DB_USER);
    const { plan, lines } = await app.design();
    expect(entry(plan, "DB_USER")?.source).toBe("derived");
    const said = (all: readonly string[]) =>
      all.filter((line) => line.includes("DB_USER now comes from the service db"));
    expect(said(lines)).toHaveLength(1);
    expect(said(lines)[0]).toContain("no longer used");
    expect(said((await app.design()).lines)).toEqual([]);
  });

  it("reads a plan.yaml whose mapping was written in by hand, and says it too", async () => {
    const app = await phpApp("DB_USER=app\n");
    await app.declare({ services: [{ kind: "postgres", name: "db" }] } as never);
    await app.design();
    const file = app.deps.paths.files.plan;
    const raw = parse(await readFile(file, "utf8"));
    expect(raw.app.env).toContainEqual(
      expect.objectContaining({ name: "DB_USER", source: "user" }),
    );
    raw.services[0].variables = { user: "DB_USER" };
    const edited = stringify(raw);
    await writeFile(file, edited, "utf8");
    expect(entry(parseArtifact("plan", edited, file), "DB_USER")?.source).toBe("derived");
    const { plan, lines, warnings } = await app.design();
    expect(warnings.join("\n")).not.toContain("could not be read");
    expect(plan.services.find((one) => one.name === "db")?.variables).toEqual({ user: "DB_USER" });
    expect(lines.join("\n")).toContain("DB_USER now comes from the service db");
    expect(entry(await readArtifact("plan", file), "DB_USER")?.source).toBe("derived");
  });
});

describe("a name with two values stops design at its options (#803)", () => {
  it("names the file, both entries and their lines when app.env declares a mapped name", async () => {
    const app = await phpApp("DB_USER=app\n");
    await app.declare(
      ["schemaVersion: 1", "app:", "  env:", "    - name: DB_USER", DB_USER.slice(17)].join("\n"),
    );
    for (const run of [app.options, app.design]) {
      const error = await refusal(run());
      expect(error.message).toContain(
        "DB_USER: from services.db.variables.user in opscrew/declared.yaml (line 9), and from app.env in opscrew/declared.yaml (line 4)",
      );
      expect(error.hint).toContain("Remove DB_USER from app.env in opscrew/declared.yaml");
      expect(error.message).not.toContain('"code"');
    }
  });

  it("refuses a name OpsCrew generates itself", async () => {
    const app = await phpApp("CRON_SECRET=x\n");
    await app.declare({
      processes: { cron: [{ name: "tick", schedule: "@daily", route: "/tick" }] },
      services: [{ kind: "postgres", name: "db", variables: { password: "CRON_SECRET" } }],
    } as never);
    for (const run of [app.options, app.design]) {
      const error = await refusal(run());
      expect(error.message).toContain("CRON_SECRET: from services.db.variables.password");
      expect(error.hint).toContain("another variable name than CRON_SECRET");
    }
  });

  it("refuses two services on one name, one of them kept from plan.yaml", async () => {
    const app = await phpApp("DB_HOST=x\n");
    await app.declare({
      services: [{ kind: "mysql", name: "old", variables: { host: "STORE_HOST" } }],
    } as never);
    await app.design();
    await app.declare({
      services: [{ kind: "mysql", name: "new", variables: { host: "STORE_HOST" } }],
    } as never);
    for (const run of [app.options, app.design]) {
      const error = await refusal(run());
      expect(error.message).toContain("services.old.variables.host in opscrew/plan.yaml");
      expect(error.message).toContain("services.new.variables.host in opscrew/declared.yaml");
    }
  });

  it("says in plain English that a worker and a service have one name", async () => {
    const app = await phpApp("LOG_LEVEL=x\n");
    await app.declare({
      processes: { workers: [{ name: "db", command: "php worker.php" }] },
      services: [{ kind: "postgres", name: "db" }],
    } as never);
    const error = await refusal(app.design());
    expect(error.message).toContain('"db" is already the name of another worker or service');
  });
});
