/**
 * An app deployed on AWS, Azure or Google Cloud, for tests of the commands that run on it (issue
 * #531): the plan designed and its files rendered by the provider's own package, with the cloud and
 * the engine as fakes. Nothing reaches a cloud.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  IacEngine,
  ManagedCloudAppServices,
  ManagedCloudConnector,
  ManagedCloudDatabaseCopy,
  ManagedCloudMarks,
  ManagedCloudProviderId,
  PlanSummary,
  ResourceChange,
  ResourceDrift,
} from "@opscrew/contracts";
import { registerBundledManagedProvider } from "@opscrew/core";
import { DATA_TASK_MARK } from "@opscrew/iac-templates";
import {
  type Architecture,
  type DeployPlan,
  type Requirements,
  writeArtifact,
} from "@opscrew/plan-schema";
import { appPaths } from "../apps/list";
import { runAwsDesign } from "../aws/design";
import { loadAwsPlugin } from "../aws/loader";
import { runAwsProvision } from "../aws/provision";
import { runAzureDesign } from "../azure/design";
import { loadAzurePlugin } from "../azure/loader";
import { runAzureProvision } from "../azure/provision";
import { runGcpDesign } from "../gcp/design";
import { loadGcpPlugin } from "../gcp/loader";
import { runGcpProvision } from "../gcp/provision";
import type { ProvisionServices } from "../provision/types";
import { placedEngine, requireOwnPlace } from "../shared/managed-place";
import { createTestPhaseDeps, type TestPhaseDeps, type TestPhaseDepsOptions } from "./deps";

/** The managed clouds, for a test per cloud. */
export const MANAGED_CLOUDS = ["aws", "azure", "gcp"] as const;

/** When the fake cloud's figures are from. */
const AT = "2026-11-27T12:00:00.000Z";

/** The compute OpsCrew picks for the app, a database's kind and a region, by cloud. */
export const CLOUD_FACTS = {
  aws: { compute: "ecs-fargate", database: "rds-postgres", region: "eu-central-1", name: "AWS" },
  azure: {
    compute: "container-apps",
    database: "flexible-postgres",
    region: "westeurope",
    name: "Azure",
  },
  gcp: {
    compute: "cloud-run",
    database: "cloud-sql-postgres",
    region: "europe-west1",
    name: "Google Cloud",
  },
} as const;

/** The cloud as its connector reads it, each answer replaced by `overrides`; every call is kept. */
export interface FakeCloud extends ManagedCloudConnector {
  readonly calls: { method: string; input: unknown }[];
  /** The environment variables each connector was made with. */
  readonly envs: Readonly<Record<string, string | undefined>>[];
}

export function fakeCloud(
  cloud: ManagedCloudProviderId,
  overrides: Partial<ManagedCloudConnector> = {},
): FakeCloud {
  const calls: FakeCloud["calls"] = [];
  const { compute, database, region } = CLOUD_FACTS[cloud];
  const answers: ManagedCloudConnector = {
    verifyCredentials: async () => ({ ok: true, accountId: "account-1" }),
    readStatus: async () => ({
      healthy: true,
      region,
      accountId: "account-1",
      compute: { kind: compute, status: "ACTIVE", desiredCount: 2, runningCount: 2 },
      services: [{ name: "postgres", service: database, status: "available" }],
      alarms: [],
    }),
    readScaling: async () => ({}),
    readLogs: async () => [{ timestamp: AT, stream: "app", message: "ready on 3000" }],
    writeSecrets: async ({ secrets }) => ({ written: secrets.map((s) => s.name) }),
    listSnapshots: async () => [
      { id: "backup-1", service: database, engine: "postgres", createdAt: AT, status: "available" },
    ],
    takeSnapshot: async ({ snapshotId, service }) => ({
      id: snapshotId,
      service,
      engine: "postgres",
      createdAt: AT,
      status: "creating",
    }),
    ...overrides,
  };
  const kept = Object.fromEntries(
    Object.entries(answers).map(([method, answer]) => [
      method,
      (input: unknown) => {
        calls.push({ method, input });
        return (answer as (input: unknown) => unknown)(input);
      },
    ]),
  );
  return { ...(kept as unknown as ManagedCloudConnector), calls, envs: [] };
}

/** The outputs of an infrastructure whose database the data task reaches (feature 104). */
export const DATA_TASK_OUTPUTS = {
  database_host: "db.internal",
  database_port: 5432,
  database_name: "app",
  database_user: "opscrew",
  database_instance: "shop-api-prod-db",
  data_task: { task: "data" },
};

/**
 * The database servers of a cloud, for {@link managedCloudProject}'s `cloud`: `servers` are the ones
 * a restore drill made, or `found` ones. The data task says `lines` of the copy it reads.
 */
export function fakeDatabaseServers(
  input: { found?: readonly ManagedCloudDatabaseCopy[]; lines?: readonly string[] } = {},
) {
  const servers: ManagedCloudDatabaseCopy[] = [...(input.found ?? [])];
  const has = (server: ManagedCloudDatabaseCopy, marks: ManagedCloudMarks) =>
    Object.entries(marks).every(([name, value]) => server.marks[name] === value);
  const cloud = {
    deleteSnapshot: async () => "deleted" as const,
    readDatabase: async () => ({
      size: "small",
      storageGb: 20,
      keepsDays: 7,
      monthlyUsd: 14.6,
    }),
    listDatabaseCopies: async ({ marks, namePrefix }) =>
      servers.filter(
        (server) =>
          has(server, marks) || (namePrefix !== undefined && server.id.startsWith(namePrefix)),
      ),
    makeDatabaseCopy: async ({ copyId, marks, onRequest }) => {
      onRequest?.("sent");
      servers.push({ id: copyId, marks, createdAt: AT });
      return { instance: copyId, host: "copy.internal", port: "5432" };
    },
    deleteDatabaseCopy: async ({ copyId, marks }) => {
      const at = servers.findIndex((server) => server.id === copyId && has(server, marks));
      if (at >= 0) servers.splice(at, 1);
    },
    setDatabasePassword: async () => undefined,
    runDataTask: async () => ({
      lines: (
        input.lines ?? ["count of=live database=app tables=3 rows=40", "done tables=3 rows=40"]
      ).map((line) => `${DATA_TASK_MARK} ${line}`),
    }),
  } satisfies Partial<ManagedCloudConnector>;
  return { servers, cloud };
}

/**
 * A cloud that stops the app `parts` and starts it again, for {@link managedCloudProject}'s `cloud`;
 * `asked` is what it was told, in order. `parts` is what the cloud has, and may change.
 */
export function fakeStops(parts: Record<string, "on" | "off" | "missing">) {
  const asked: unknown[] = [];
  const turn = (key: string, state: "on" | "off") => {
    if (parts[key] !== undefined && parts[key] !== "missing") parts[key] = state;
  };
  const cloud = {
    appParts: async ({ workers = [], jobs = [] }) =>
      [
        { kind: "web" as const, name: "app" },
        ...workers.map((name) => ({ kind: "worker" as const, name })),
        ...jobs.map((name) => ({ kind: "job" as const, name })),
      ].map((part) => ({ ...part, state: parts[part.name] ?? "missing", detail: "v1" })),
    stopApp: async ({ workers = [], jobs = [] }) => {
      asked.push("stop");
      for (const name of ["app", ...workers, ...jobs]) turn(name, "off");
    },
    startApp: async ({ stopped }) => {
      asked.push(stopped);
      const { web, workers = {}, jobs = {} } = stopped;
      const names = [...Object.keys(workers), ...Object.keys(jobs)];
      for (const name of web === undefined ? names : ["app", ...names]) turn(name, "on");
    },
  } satisfies Partial<ManagedCloudConnector>;
  return { asked, cloud, parts };
}

/** The engine: what its next refresh-only plan (`drift`) and normal plan (`pending`) find. */
export interface FakeCloudEngine extends IacEngine {
  drift: ResourceDrift[];
  /** The values before and after of each entry of `drift`, as the plan's JSON has them. */
  driftJson: { address: string; change: { before: unknown; after: unknown } }[];
  pending: ResourceChange[];
  /** The values before and after of its next normal plan's changes, as the plan's JSON has them. */
  pendingJson: { address: string; type: string; change: { before: unknown; after: unknown } }[];
  outputs: Record<string, unknown>;
  /** The addresses its state holds. */
  resources: string[];
  readonly planned: { file: string; refreshOnly: boolean }[];
  applied: number;
}

export function fakeCloudEngine(outputs: Record<string, unknown> = {}): FakeCloudEngine {
  const info = { name: "tofu" as const, version: "1.11.0", binary: "/usr/bin/tofu" };
  const engine: FakeCloudEngine = {
    drift: [],
    driftJson: [],
    pending: [],
    pendingJson: [],
    outputs,
    resources: [],
    planned: [],
    applied: 0,
    info,
    init: async () => undefined,
    validate: async () => ({ valid: true, diagnostics: [] }),
    plan: async (dir, planFile, options): Promise<PlanSummary> => {
      const refreshOnly = options?.refreshOnly === true;
      engine.planned.push({ file: planFile, refreshOnly });
      return {
        engine: info,
        dir,
        planFile,
        planHash: "a".repeat(64),
        createdAt: AT,
        changes: refreshOnly ? [] : engine.pending,
        counts: { create: 0, update: 0, delete: 0, replace: 0 },
        hasDestroy: false,
        planJson: refreshOnly
          ? { resource_drift: engine.driftJson }
          : engine.pendingJson.length === 0
            ? {}
            : { resource_changes: engine.pendingJson },
        ...(refreshOnly ? { drift: engine.drift } : {}),
      };
    },
    apply: async () => {
      engine.applied += 1;
      return { ok: true, outputs: engine.outputs, log: "Apply complete!" };
    },
    output: async () => engine.outputs,
    providerSchemas: async () => ({}),
    stateResources: async () => engine.resources,
    untaint: async () => undefined,
    stateRemove: async () => undefined,
    importResource: async () => undefined,
  };
  return engine;
}

const ARCHITECTURE: Architecture = {
  schemaVersion: 1,
  generatedAt: AT,
  generator: { tool: "opscrew", version: "0.0.0-test" },
  facts: {
    name: "shop-api",
    languages: ["typescript"],
    packageManager: "pnpm",
    frameworks: [{ name: "nextjs", path: "." }],
    appKind: "fullstack",
    platformExport: { platform: "none", evidence: [] },
    build: {},
    port: 3000,
    runtimeVersions: { node: "22" },
    envVars: [
      { name: "APP_SECRET", files: ["src/auth.ts"], clientExposed: false, secretLikely: true },
      { name: "DATABASE_URL", files: ["src/db.ts"], clientExposed: false, secretLikely: true },
    ],
    services: [{ kind: "postgres", evidence: ["DATABASE_URL"], variable: "DATABASE_URL" }],
    docker: {},
    healthEndpoint: "/api/health",
    monorepo: false,
    appDir: ".",
    git: { owner: "acme", repo: "shop", defaultBranch: "main" },
  },
  summary: "A Next.js app with Postgres.",
  risks: [],
  aiEnriched: false,
};

const REQUIREMENTS: Requirements = {
  schemaVersion: 1,
  answeredAt: AT,
  expectedMonthlyUsers: "1k-10k",
  budgetMonthly: { amount: 80, currency: "USD" },
  provider: "aws",
  region: "eu-central",
  uptime: "standard",
  dataCriticality: "important",
  keepExternalServices: {},
  dnsProvider: "none",
};

/** `plan` with `APP_SECRET` as a user lists it: only AWS's design lists the variables itself. */
export function withAppSecret(plan: DeployPlan): DeployPlan {
  const env = plan.app.env.filter((variable) => variable.name !== "APP_SECRET");
  const secret = { name: "APP_SECRET", secret: true, source: "user" as const };
  return { ...plan, app: { ...plan.app, env: [...env, secret] } };
}

/**
 * `opscrew provision` of `plan` on `id` as the command runs it: it checks where the app runs, then
 * gathers the app's values.
 */
export async function provisionWithValues(
  id: ManagedCloudProviderId,
  deps: TestPhaseDeps,
  input: {
    plan: DeployPlan;
    engine: IacEngine;
    planOnly?: boolean;
    approveHashes?: readonly string[];
    services?: Pick<ProvisionServices, "askEnv" | "askEnvBatch">;
  },
) {
  const { services = {}, ...rest } = input;
  const { plan } = input;
  await requireOwnPlace(deps, plan, { command: "provision", engine: input.engine });
  const engine = placedEngine(deps, plan, input.engine);
  const options = { ...rest, engine, githubRepo: "acme/shop", valueServices: services };
  return id === "aws"
    ? runAwsProvision(deps, options)
    : id === "azure"
      ? runAzureProvision(deps, options)
      : runGcpProvision(deps, { ...options, sleep: async () => {} });
}

/** `opscrew provision` of `plan` on `id`, with the values it writes to the cloud's store. */
export async function provisionManagedCloud(
  id: ManagedCloudProviderId,
  deps: TestPhaseDeps,
  input: {
    plan: DeployPlan;
    engine: IacEngine;
    planOnly?: boolean;
    secrets: readonly { name: string; value: string }[];
  },
) {
  const { secrets, ...rest } = input;
  const common = { ...rest, githubRepo: "acme/shop" };
  if (id === "aws") return runAwsProvision(deps, { ...common, secrets });
  if (id === "azure") {
    const values = secrets.map((one) => ({ store: "key-vault" as const, ...one }));
    return runAzureProvision(deps, { ...common, secrets: values });
  }
  const values = secrets.map((one) => ({ store: "secret-manager" as const, ...one }));
  return runGcpProvision(deps, { ...common, secrets: values });
}

/** The state `opscrew provision` leaves beside the plan's infrastructure files, with `holds`. */
export async function writeManagedState(
  deps: Pick<TestPhaseDeps, "paths">,
  plan: Pick<DeployPlan, "infra">,
  holds: { outputs?: Record<string, unknown>; resources?: unknown[]; serial?: number } = {},
): Promise<void> {
  const dir = join(deps.paths.root, plan.infra.dir);
  await mkdir(dir, { recursive: true });
  const { outputs = {}, resources = [{}], serial = 1 } = holds;
  const values = Object.entries(outputs).map(([name, value]) => [name, { value, type: "string" }]);
  const named = { version: 4, serial, lineage: "0b1c2d3e-0000-4000-8000-000000000000" };
  const state = { ...named, outputs: Object.fromEntries(values), resources };
  await writeFile(join(dir, "terraform.tfstate"), `${JSON.stringify(state)}\n`);
}

export interface ManagedCloudProjectOptions extends TestPhaseDepsOptions {
  /** The design's `--set` flags. */
  setFlags?: readonly string[];
  /** Changes the plan before its files are rendered. */
  edit?: (plan: DeployPlan) => DeployPlan;
  /** Answers of the cloud. */
  cloud?: Partial<ManagedCloudConnector>;
  /** The engine's outputs. */
  outputs?: Record<string, unknown>;
  /** The database and cache the cloud's package connects the app to. */
  appServices?: ManagedCloudAppServices;
  /** What `opscrew analyze` found, over the test's app. */
  facts?: Partial<Architecture["facts"]>;
  /** False: designed, never provisioned. */
  deployed?: boolean;
}

/** The project {@link managedCloudProject} makes. */
export interface ManagedCloudProject {
  deps: TestPhaseDeps;
  plan: DeployPlan;
  cloud: FakeCloud;
  engine: FakeCloudEngine;
  /** What a command's `services` need: the fake engine. */
  services: { engine: () => Promise<IacEngine> };
}

/** What every Google Cloud infrastructure of OpsCrew's puts out: it names the project. */
const GCP_OUTPUTS = {
  artifact_registry_repository: "europe-west1-docker.pkg.dev/shop-project/images",
};

/**
 * The app on `id`, designed, rendered and with a state as after its first `opscrew provision`. The
 * provider's package is registered as the CLI bundles it, with the fake cloud as its connector.
 */
export async function managedCloudProject(
  id: ManagedCloudProviderId,
  options: ManagedCloudProjectOptions = {},
): Promise<ManagedCloudProject> {
  const {
    setFlags,
    edit,
    cloud: answers,
    outputs,
    deployed,
    appServices,
    facts,
    ...rest
  } = options;
  const deps = await createTestPhaseDeps(rest);
  const { app } = deps.paths;
  if (app !== undefined) {
    // A further app's own record, as `opscrew app add` leaves it.
    const record = join(appPaths(deps.paths, app).artefactsDir, "app.yaml");
    await writeArtifact("app", record, { schemaVersion: 1, dir: app });
  }
  await writeArtifact("architecture", deps.paths.files.architecture, {
    ...ARCHITECTURE,
    facts: { ...ARCHITECTURE.facts, ...facts },
  });
  await writeArtifact("requirements", deps.paths.files.requirements, {
    ...REQUIREMENTS,
    provider: id,
  });
  const cloud = fakeCloud(id, answers);
  const loaded = { allowWorkspaceFallback: true };
  const plugin =
    id === "aws"
      ? await loadAwsPlugin(deps, loaded)
      : id === "azure"
        ? await loadAzurePlugin(deps, loaded)
        : await loadGcpPlugin(deps, loaded);
  registerBundledManagedProvider({
    ...plugin,
    ...(appServices === undefined ? {} : { appServices: () => appServices }),
    createConnector: ({ env }) => {
      cloud.envs.push(env);
      return cloud;
    },
  });
  const design = { optionId: `${id}-balanced`, ...(setFlags === undefined ? {} : { setFlags }) };
  const designed =
    id === "aws"
      ? await runAwsDesign(deps, design)
      : id === "azure"
        ? await runAzureDesign(deps, design)
        : await runGcpDesign(deps, design);
  const { domain: _domain, ...dns } = designed.plan.dns;
  const base: DeployPlan = { ...designed.plan, dns: { ...dns, provider: "none" } };
  const plan = edit === undefined ? base : edit(base);
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const engine = fakeCloudEngine({ ...(id === "gcp" ? GCP_OUTPUTS : {}), ...outputs });
  if (deployed !== false) {
    const input = { plan, engine, githubRepo: "acme/shop" };
    await (id === "aws"
      ? runAwsProvision(deps, input)
      : id === "azure"
        ? runAzureProvision(deps, input)
        : runGcpProvision(deps, input));
    await writeManagedState(deps, plan);
    if (id === "gcp") {
      const secrets = plan.app.env.filter((variable) => variable.secret);
      engine.resources = secrets.map(({ name }) => `google_secret_manager_secret.env["${name}"]`);
    }
  }
  engine.planned.length = 0;
  engine.applied = 0;
  cloud.calls.length = 0;
  cloud.envs.length = 0;
  return { deps, plan, cloud, engine, services: { engine: async () => engine } };
}
