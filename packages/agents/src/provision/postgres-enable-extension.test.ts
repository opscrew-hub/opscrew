import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { POSTGRES_NO_TRANSACTION_LIMIT } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { POSTGRES_OWNER_SECRET } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type PostgresExtension } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { generatedValuesFile } from "../shared/app-secrets";
import { createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import {
  enableExtensionPlan,
  enableExtensionRefusals,
  enableExtensionScript,
  enableFactRefusals,
  enableProbeScript,
  isPostgresExtensionEnableRequest,
  isSameImageExtensionAddition,
  parseEnableProbe,
} from "./postgres-enable-extension";
import { postgresExtensionsStep } from "./postgres-extensions";

const tempDirs: string[] = [];

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "opscrew-pg-enable-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;

function makePlan(
  opts: {
    extensions?: readonly PostgresExtension[];
    logins?: "separate" | undefined;
    deployed?: boolean;
  } = {},
): DeployPlan {
  const base = testPlan({ deployed: opts.deployed ?? true });
  return DeployPlanSchema.parse({
    ...base,
    services: base.services.map((service) =>
      service.kind === "postgres"
        ? {
            ...service,
            options: {
              ...(opts.logins === undefined ? {} : { logins: opts.logins }),
              ...(opts.extensions === undefined ? {} : { extensions: [...opts.extensions] }),
            },
          }
        : service,
    ),
  });
}

function probeOutput(
  overrides: {
    containers?: number;
    container?: string;
    image?: string;
    databaseOwner?: string;
    publicOwner?: string;
    ownerIsSuperuser?: "t" | "f";
    eventTriggers?: number;
    installed?: readonly string[];
    available?: readonly {
      name: string;
      trusted: "t" | "f";
      defaultVersion?: string;
      installedVersion?: string;
    }[];
  } = {},
): string {
  const containers = overrides.containers ?? 1;
  if (containers !== 1) return `containers=${containers}\n`;
  const lines = [
    "containers=1",
    `container=${overrides.container ?? CONTAINER_ID}`,
    `image=${overrides.image ?? IMAGE_ID}`,
    "digest=postgres@sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "arch=amd64",
    "serverVersionNum=170004",
    `databaseOwner=${overrides.databaseOwner ?? "app_owner"}`,
    `publicOwner=${overrides.publicOwner ?? "app_owner"}`,
    `ownerIsSuperuser=${overrides.ownerIsSuperuser ?? "f"}`,
    `eventTriggers=${overrides.eventTriggers ?? 0}`,
    ...(overrides.installed ?? ["plpgsql"]).map((ext) => `extension=${ext}`),
    ...(overrides.available ?? [{ name: "pg_trgm", trusted: "t", defaultVersion: "1.6" }]).map(
      (row) =>
        `avail=${row.name}|${row.trusted}|${row.defaultVersion ?? "1.0"}|${row.installedVersion ?? ""}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

function requirePostgres(plan: DeployPlan) {
  const service = plan.services.find((s) => s.kind === "postgres");
  if (service === undefined) throw new Error("Expected a postgres service in test plan.");
  return service;
}

function requireFacts(look: ReturnType<typeof parseEnableProbe>) {
  if (look.facts === undefined) throw new Error("Expected parsed probe facts in test.");
  return look.facts;
}

describe("same-image trusted PostgreSQL extension enablement (045)", () => {
  it("classifies additive same-image changes vs image switches and removals", () => {
    const stock = requirePostgres(makePlan({ logins: "separate", extensions: ["pg_trgm"] }));
    const vec = requirePostgres(
      makePlan({ logins: "separate", extensions: ["vector", "pg_trgm"] }),
    );
    const geo = requirePostgres(
      makePlan({
        logins: "separate",
        extensions: ["postgis", "postgis_raster"],
      }),
    );

    expect(
      isSameImageExtensionAddition({ service: stock, recorded: [], planned: ["pg_trgm"] }),
    ).toBe(true);
    expect(
      isSameImageExtensionAddition({
        service: vec,
        recorded: ["vector"],
        planned: ["vector", "pg_trgm"],
      }),
    ).toBe(true);
    expect(
      isSameImageExtensionAddition({
        service: geo,
        recorded: ["postgis"],
        planned: ["postgis", "postgis_raster"],
      }),
    ).toBe(true);
    // Image switch (stock -> pgvector) is NOT same-image
    expect(
      isSameImageExtensionAddition({ service: vec, recorded: [], planned: ["vector", "pg_trgm"] }),
    ).toBe(false);
    // Removal is NOT additive
    expect(
      isSameImageExtensionAddition({
        service: stock,
        recorded: ["pgcrypto", "pg_trgm"],
        planned: ["pg_trgm"],
      }),
    ).toBe(false);
  });

  it("queries pg_available_extension_versions.trusted dynamically and refuses untrusted extensions", () => {
    const script = enableProbeScript("shop", "db", ["postgis_raster", "pg_trgm"]);
    expect(script).toContain("pg_available_extension_versions");
    expect(script).toContain("v.trusted");
    expect(script.replace(/['"\\]/g, "")).toContain("pg_trgm, postgis_raster");

    const look = parseEnableProbe(
      "db",
      probeOutput({
        installed: ["plpgsql", "postgis"],
        available: [
          { name: "pg_trgm", trusted: "t", defaultVersion: "1.6" },
          { name: "postgis_raster", trusted: "f", defaultVersion: "3.7.0" },
        ],
      }),
    );
    const refusals = enableFactRefusals(look, "db", ["pg_trgm", "postgis_raster"]);
    expect(refusals).toEqual([
      expect.stringContaining("postgis_raster is not marked trusted in PostgreSQL"),
    ]);

    // When all requested extensions report trusted = t, no refusals
    const trustedLook = parseEnableProbe(
      "db",
      probeOutput({
        available: [
          { name: "pg_trgm", trusted: "t", defaultVersion: "1.6" },
          { name: "pgcrypto", trusted: "t", defaultVersion: "1.3" },
        ],
      }),
    );
    expect(enableFactRefusals(trustedLook, "db", ["pg_trgm", "pgcrypto"])).toEqual([]);
  });

  it("generates transactional SET LOCAL ROLE app_owner DDL with dynamic trust re-check and extensionsCheck", () => {
    const plan = makePlan({ logins: "separate", extensions: ["pgcrypto", "pg_trgm"] });
    const service = requirePostgres(plan);
    const look = parseEnableProbe(
      "db",
      probeOutput({
        installed: ["plpgsql", "pgcrypto"],
        available: [{ name: "pg_trgm", trusted: "t", defaultVersion: "1.6" }],
      }),
    );
    const script = enableExtensionScript({
      plan,
      environment: "production",
      change: { service, recorded: ["pgcrypto"], planned: ["pgcrypto", "pg_trgm"] },
      added: ["pg_trgm"],
      planned: ["pg_trgm", "pgcrypto"],
      facts: requireFacts(look),
    });
    expect(script).toContain("pg_available_extension_versions");
    expect(script).toContain("SET LOCAL ROLE app_owner;");
    expect(script).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm" CASCADE;');
    expect(script).toContain("pg_extension");
    expect(script).toContain("pg_event_trigger");
    expect(script).toContain("rolsuper");
    // The superuser looks for PostgreSQL's own names in public, and keeps others from making any.
    const order = [
      // Neither a limit nor a transaction level set on the database counts here.
      POSTGRES_NO_TRANSACTION_LIMIT,
      "BEGIN ISOLATION LEVEL READ COMMITTED;",
      "SET LOCAL search_path = pg_catalog;",
      "LOCK TABLE pg_catalog.pg_namespace, pg_catalog.pg_proc, pg_catalog.pg_operator IN SHARE ROW EXCLUSIVE MODE;",
      "PostgreSQL db still has a transaction open after 30 seconds that has written to the database",
      "PostgreSQL db has functions or operators in the schema public that are named like",
      "SET LOCAL ROLE app_owner;",
      "COMMIT;",
    ].map((part) => script.replaceAll("'\\''", "'").indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(script).toContain("-c statement_timeout=0 -c lock_timeout=0' ");
  });

  it("plans read-only with --plan-only, then approves by hash, applies in place, and records generated_values.json", async () => {
    const root = await makeTempRoot();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root,
      env: { ...process.env, OPSCREW_HOME: join(root, ".home") },
      approvalHandler: handler,
    });
    const valuesPath = generatedValuesFile(deps);
    await mkdir(dirname(valuesPath), { recursive: true });
    await writeFile(
      valuesPath,
      JSON.stringify({
        dbPassword: fakeSecret("generic-password", "db"),
        services: {
          db: {
            [POSTGRES_OWNER_SECRET]: fakeSecret("generic-password", "owner"),
            "runtime-password": fakeSecret("generic-password", "runtime"),
          },
        },
        postgresExtensions: { db: ["pgcrypto"] },
      }),
    );

    const plan = makePlan({ logins: "separate", extensions: ["pgcrypto", "pg_trgm"] });
    const commands: string[] = [];
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run(command, options) {
        const body = options?.input ?? command;
        commands.push(body);
        if (body.includes("pg_available_extension_versions") && body.includes("containers=")) {
          return {
            exitCode: 0,
            stdout: probeOutput({
              installed: ["plpgsql", "pgcrypto"],
              available: [{ name: "pg_trgm", trusted: "t", defaultVersion: "1.6" }],
            }),
            stderr: "",
          };
        }
        if (body.includes("SET LOCAL ROLE app_owner;")) {
          return { exitCode: 0, stdout: "enabled pg_trgm,pgcrypto\n", stderr: "" };
        }
        throw new Error(`Unexpected remote command: ${body.slice(0, 120)}`);
      },
    };

    // 1. --plan-only: read-only probe, no approval, no apply, generated_values.json untouched
    const planned = await postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: { neverRan: async () => [] },
      rebuild: {
        planOnly: true,
        environment: "production",
        approvals: deps.approvals,
        remote: async () => remote,
        reporter: deps.reporter,
        redact: (text) => text,
        command: "opscrew provision",
      },
    });
    expect(planned?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(planned?.summary.phase).toBe("enable");
    expect(planned?.extensionsEnabled).toBeUndefined();
    expect(handler.requests).toHaveLength(0);
    expect(commands).toHaveLength(1);

    // 2. Approved run: asks remote-exec approval matching isPostgresExtensionEnableRequest, applies, updates generated_values.json
    const applied = await postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: { neverRan: async () => [] },
      rebuild: {
        planOnly: false,
        environment: "production",
        approvals: deps.approvals,
        remote: async () => remote,
        reporter: deps.reporter,
        redact: (text) => text,
        command: "opscrew provision",
      },
    });
    expect(applied?.extensionsEnabled).toBe(true);
    expect(applied?.hash).toBe(planned?.hash);
    expect(handler.requests).toHaveLength(1);
    const req = handler.requests[0] as ApprovalRequest;
    expect(isPostgresExtensionEnableRequest(req)).toBe(true);
    expect(req.planHash).toBe(planned?.hash);

    const saved = JSON.parse(await readFile(valuesPath, "utf8")) as {
      postgresExtensions?: Record<string, string[]>;
    };
    expect(saved.postgresExtensions).toEqual({ db: ["pg_trgm", "pgcrypto"] });

    // 3. Subsequent run sees no change and returns undefined without calling remote
    const beforeCalls = commands.length;
    const next = await postgresExtensionsStep(deps, plan, {
      command: "opscrew provision",
      snapshot: { neverRan: async () => [] },
      rebuild: {
        planOnly: false,
        environment: "production",
        approvals: deps.approvals,
        remote: async () => remote,
        reporter: deps.reporter,
        redact: (text) => text,
        command: "opscrew provision",
      },
    });
    expect(next).toBeUndefined();
    expect(commands).toHaveLength(beforeCalls);
  });

  it("refuses in-place enablement when pg_available_extension_versions reports trusted = false", async () => {
    const root = await makeTempRoot();
    const deps = await createTestPhaseDeps({
      root,
      env: { ...process.env, OPSCREW_HOME: join(root, ".home") },
    });
    const valuesPath = generatedValuesFile(deps);
    await mkdir(dirname(valuesPath), { recursive: true });
    await writeFile(
      valuesPath,
      JSON.stringify({
        dbPassword: fakeSecret("generic-password", "db"),
        services: {
          db: {
            [POSTGRES_OWNER_SECRET]: fakeSecret("generic-password", "owner"),
            "runtime-password": fakeSecret("generic-password", "runtime"),
          },
        },
        postgresExtensions: { db: ["postgis"] },
      }),
    );

    const plan = makePlan({ logins: "separate", extensions: ["postgis", "postgis_raster"] });
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        return {
          exitCode: 0,
          stdout: probeOutput({
            installed: ["plpgsql", "postgis"],
            available: [{ name: "postgis_raster", trusted: "f", defaultVersion: "3.7.0" }],
          }),
          stderr: "",
        };
      },
    };

    await expect(
      postgresExtensionsStep(deps, plan, {
        command: "opscrew provision",
        snapshot: { neverRan: async () => [] },
        rebuild: {
          planOnly: true,
          environment: "production",
          approvals: deps.approvals,
          remote: async () => remote,
          reporter: deps.reporter,
          redact: (text) => text,
          command: "opscrew provision",
        },
      }),
    ).rejects.toThrow(/postgis_raster is not marked trusted in PostgreSQL/);
  });

  it("refuses when container changes between approval and execution (hash drift)", async () => {
    const root = await makeTempRoot();
    const deps = await createTestPhaseDeps({
      root,
      env: { ...process.env, OPSCREW_HOME: join(root, ".home") },
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const valuesPath = generatedValuesFile(deps);
    await mkdir(dirname(valuesPath), { recursive: true });
    await writeFile(
      valuesPath,
      JSON.stringify({
        dbPassword: fakeSecret("generic-password", "db"),
        services: {
          db: {
            [POSTGRES_OWNER_SECRET]: fakeSecret("generic-password", "owner"),
            "runtime-password": fakeSecret("generic-password", "runtime"),
          },
        },
        postgresExtensions: { db: [] },
      }),
    );

    const plan = makePlan({ logins: "separate", extensions: ["pg_trgm"] });
    let probes = 0;
    const remote: RemoteExec = {
      host: "198.51.100.10",
      async run() {
        probes++;
        return {
          exitCode: 0,
          stdout: probeOutput({
            container: probes === 1 ? CONTAINER_ID : "c".repeat(64),
            available: [{ name: "pg_trgm", trusted: "t", defaultVersion: "1.6" }],
          }),
          stderr: "",
        };
      },
    };

    await expect(
      postgresExtensionsStep(deps, plan, {
        command: "opscrew provision",
        snapshot: { neverRan: async () => [] },
        rebuild: {
          planOnly: false,
          environment: "production",
          approvals: deps.approvals,
          remote: async () => remote,
          reporter: deps.reporter,
          redact: (text) => text,
          command: "opscrew provision",
        },
      }),
    ).rejects.toThrow(/changed after approval/i);
  });

  it("checks static refusals cleanly", () => {
    const plan = makePlan({ logins: undefined, extensions: ["pg_trgm"] });
    const service = requirePostgres(plan);
    const reasons = enableExtensionRefusals(
      plan,
      { service, recorded: [], planned: ["pg_trgm"] },
      { ownerKept: false, others: 0 },
    );
    expect(reasons).toEqual([expect.stringContaining("separate logins")]);
    expect(
      enableExtensionPlan({
        plan,
        environment: "prod",
        change: { service, recorded: [], planned: ["pg_trgm"] },
        added: ["pg_trgm"],
        planned: ["pg_trgm"],
        facts: requireFacts(parseEnableProbe("db", probeOutput())),
      }).hash,
    ).toMatch(/^[0-9a-f]{64}$/);
  });
});
