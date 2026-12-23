import { readFile } from "node:fs/promises";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  ArchitectureSchema,
  DeployPlanSchema,
  type PlanService,
  PlanServiceSchema,
  POSTGRES_EXTENSIONS,
  ProjectFactsSchema,
  parseArtifact,
  poolerLimits,
  poolerName,
  postgresExtensions,
  postgresImageVariant,
  postgresLogins,
  postgresPooler,
  postgresUsesPostgis,
  postgresUsesVector,
  serviceOf,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => readFile(new URL(name, FIXTURES), "utf8");
const validPlan = async () => parseArtifact("plan", await fixture("plan.yaml"), "fixture");

function pathsOf(result: { success: boolean; error?: z.ZodError }) {
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.path.join(".")) ?? [];
}

const postgres = {
  kind: "postgres",
  version: "17",
  memoryMb: 512,
  reason: "The app uses PostgreSQL.",
  licence: "PostgreSQL",
} as const;
const valkey = (mode: "cache" | "queue") => ({
  kind: "valkey",
  version: "8",
  memoryMb: 128,
  options: { mode },
  reason: "The app uses Redis.",
  licence: "BSD-3-Clause",
});
const worker = { name: "worker", command: "celery -A app worker", source: "library" } as const;

describe("DeployPlan components", () => {
  it("fills the web process's memory and empty processes and services; storage is absent", async () => {
    const { processes: _p, services: _s, ...plan } = await validPlan();
    const parsed = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, memoryMb: undefined } });
    expect(parsed.app.memoryMb).toBe(512);
    expect(parsed.processes).toEqual({ workers: [], cron: [] });
    expect(parsed.services).toEqual([]);
    expect(parsed.storage).toBeUndefined();
  });

  it("fills a worker's defaults, and runs a single worker exactly once", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({ ...plan, processes: { workers: [worker] } });
    expect(parsed.processes.workers).toEqual([
      {
        ...worker,
        count: 1,
        single: false,
        stopGraceSeconds: 30,
        memoryMb: 256,
        enabled: true,
      },
    ]);
    const beat = { ...worker, name: "beat", single: true };
    expect(DeployPlanSchema.parse({ ...plan, processes: { workers: [beat] } })).toMatchObject({
      processes: { workers: [{ name: "beat", single: true, count: 1 }] },
    });
    const twice = { processes: { workers: [{ ...beat, count: 2 }] } };
    expect(pathsOf(DeployPlanSchema.safeParse({ ...plan, ...twice }))).toEqual([
      "processes.workers.0.count",
    ]);
  });

  it("keeps a worker's count within 1–10 and its stop grace within 5–600 seconds", async () => {
    const plan = await validPlan();
    const paths = (fields: object) =>
      pathsOf(
        DeployPlanSchema.safeParse({ ...plan, processes: { workers: [{ ...worker, ...fields }] } }),
      );
    for (const count of [0, 11, 1.5]) {
      expect(paths({ count }), String(count)).toEqual(["processes.workers.0.count"]);
    }
    for (const stopGraceSeconds of [4, 601]) {
      expect(paths({ stopGraceSeconds }), String(stopGraceSeconds)).toEqual([
        "processes.workers.0.stopGraceSeconds",
      ]);
    }
    expect(paths({ source: "guess" })).toEqual(["processes.workers.0.source"]);
    expect(paths({ command: "a\nb" })).toEqual(["processes.workers.0.command"]);
    const edges = { workers: [{ ...worker, count: 10, stopGraceSeconds: 600 }] };
    expect(DeployPlanSchema.safeParse({ ...plan, processes: edges }).success).toBe(true);
  });

  it("names a service db, cache, queue or its kind unless the plan names it", async () => {
    const plan = await validPlan();
    const parsed = DeployPlanSchema.parse({
      ...plan,
      externalServices: [],
      services: [
        postgres,
        valkey("cache"),
        valkey("queue"),
        { ...postgres, kind: "mysql", version: "8.4", licence: "GPL-2.0" },
        { ...postgres, name: "reports", kind: "mysql", version: "8.4", licence: "GPL-2.0" },
      ],
    });
    expect(parsed.services.map((s) => s.name)).toEqual([
      "db",
      "cache",
      "queue",
      "mysql",
      "reports",
    ]);
    // Redis 8 and Dragonfly are named by their mode, as Valkey is.
    const named = (kind: string, mode: "cache" | "queue") =>
      DeployPlanSchema.parse({
        ...plan,
        externalServices: [],
        services: [{ ...valkey(mode), kind }],
      }).services[0]?.name;
    expect([named("redis", "cache"), named("dragonfly", "queue")]).toEqual(["cache", "queue"]);
    expect(parsed.services[0]).toEqual({ name: "db", ...postgres, enabled: true, options: {} });
  });

  it("checks each kind's options", async () => {
    const plan = await validPlan();
    const parse = (service: object) =>
      DeployPlanSchema.safeParse({ ...plan, externalServices: [], services: [service] });
    const mongodb = { ...postgres, kind: "mongodb", version: "8.0", licence: "SSPL-1.0" };
    expect(parse(mongodb).data?.services[0]?.options).toEqual({ replicaSet: false });
    expect(parse({ ...mongodb, options: { replicaSet: true } }).data?.services[0]?.options).toEqual(
      { replicaSet: true },
    );
    const kafka = { ...postgres, kind: "kafka", version: "4.1", licence: "Apache-2.0" };
    const retention = { retentionHours: 168, retentionGb: 5 };
    expect(parse({ ...kafka, options: retention }).data?.services[0]?.options).toEqual({
      ...retention,
      login: false,
    });
    expect(parse(kafka).data?.services[0]?.options).toEqual({ login: false });
    expect(parse({ ...kafka, options: { login: true } }).data?.services[0]?.options).toEqual({
      login: true,
    });
    expect(pathsOf(parse({ ...kafka, options: { login: "yes" } }))).toEqual([
      "services.0.options.login",
    ]);
    // Redpanda takes the login only; OpenSearch's is always on.
    const redpanda = { ...postgres, kind: "redpanda", version: "26.2", licence: "BSL-1.1" };
    expect(parse(redpanda).data?.services[0]?.options).toEqual({ login: false });
    expect(parse({ ...redpanda, options: { login: true } }).data?.services[0]?.options).toEqual({
      login: true,
    });
    expect(pathsOf(parse({ ...redpanda, options: { retentionHours: 24 } }))).toEqual([
      "services.0.options",
    ]);
    const opensearch = { ...postgres, kind: "opensearch", version: "3.9", licence: "Apache-2.0" };
    expect(pathsOf(parse({ ...opensearch, options: { login: true } }))).toEqual([
      "services.0.options",
    ]);
    expect(pathsOf(parse({ ...valkey("cache"), options: {} }))).toEqual([
      "services.0.options.mode",
    ]);
    expect(pathsOf(parse({ ...valkey("cache"), options: { mode: "lru" } }))).toEqual([
      "services.0.options.mode",
    ]);
    expect(pathsOf(parse({ ...postgres, options: { mode: "cache" } }))).toEqual([
      "services.0.options",
    ]);
    // PostgreSQL takes its separate logins, and only `separate`.
    expect(
      parse({ ...postgres, options: { logins: "separate" } }).data?.services[0]?.options,
    ).toEqual({ logins: "separate" });
    const shared = parse({ ...postgres, options: { logins: "shared" } });
    expect(pathsOf(shared)).toEqual(["services.0.options.logins"]);
    expect(shared.error?.issues[0]?.message).toBe('must be "separate"');
    expect(pathsOf(parse({ ...mongodb, options: { logins: "separate" } }))).toEqual([
      "services.0.options",
    ]);
    // PgBouncer beside it (050), only with separate logins: the release must reach it directly.
    expect(
      parse({ ...postgres, options: { logins: "separate", pooler: "pgbouncer" } }).data?.services[0]
        ?.options,
    ).toEqual({ logins: "separate", pooler: "pgbouncer" });
    const alone = parse({ ...postgres, options: { pooler: "pgbouncer" } });
    expect(pathsOf(alone)).toEqual(["services.0.options.pooler"]);
    expect(alone.error?.issues[0]?.message).toBe(
      "`pooler: pgbouncer` needs `logins: separate` under the same options: migrations must reach PostgreSQL directly, and only separate logins give the release its own address.",
    );
    expect(
      pathsOf(parse({ ...postgres, options: { logins: "separate", pooler: "pgcat" } })),
    ).toEqual(["services.0.options.pooler"]);
    expect(pathsOf(parse({ ...mongodb, options: { pooler: "pgbouncer" } }))).toEqual([
      "services.0.options",
    ]);
    // Its limits (100), absent unless the plan sets them, and only with the pooler.
    const pooled = (limits: object) =>
      parse({ ...postgres, options: { logins: "separate", pooler: "pgbouncer", ...limits } });
    const limits = { poolSize: 40, maxClients: 40 };
    expect(pooled(limits).data?.services[0]?.options).toEqual({
      logins: "separate",
      pooler: "pgbouncer",
      ...limits,
    });
    const unpooled = parse({ ...postgres, options: { logins: "separate", ...limits } });
    expect(unpooled.error?.issues.map(({ path, message }) => [path.join("."), message])).toEqual([
      [
        "services.0.options.poolSize",
        "`poolSize` needs `pooler: pgbouncer` under the same options: it is a limit of PgBouncer's; add the pooler or remove `poolSize`.",
      ],
      [
        "services.0.options.maxClients",
        "`maxClients` needs `pooler: pgbouncer` under the same options: it is a limit of PgBouncer's; add the pooler or remove `maxClients`.",
      ],
    ]);
    // Never fewer clients than the pool, counting the default of the one left out.
    for (const [set, path, message] of [
      [{ poolSize: 40, maxClients: 39 }, "maxClients", "`maxClients` is 39, below `poolSize`, 40:"],
      [
        { poolSize: 101 },
        "poolSize",
        "`maxClients` is 100 (its default), below `poolSize`, 101: PgBouncer would never use the whole pool. Set `maxClients` to 101 or more, or lower `poolSize`.",
      ],
      [{ maxClients: 19 }, "maxClients", "`maxClients` is 19, below `poolSize`, 20 (its default):"],
    ] as const) {
      expect(pathsOf(pooled(set))).toEqual([`services.0.options.${path}`]);
      expect(pooled(set).error?.issues[0]?.message).toContain(message);
    }
    expect(pathsOf(pooled({ poolSize: 0 }))).toEqual(["services.0.options.poolSize"]);
    expect(pooled({ maxClients: 900 }).success).toBe(true);
    expect(pathsOf(pooled({ maxClients: 901 }))).toEqual(["services.0.options.maxClients"]);
    expect(pathsOf(pooled({ maxClients: 1.5 }))).toEqual(["services.0.options.maxClients"]);
    expect(pathsOf(parse({ ...postgres, kind: "keydb" }))).toEqual(["services.0.kind"]);
    // Redis 8 and Dragonfly take Valkey's modes; Dragonfly also the hashtag locks BullMQ needs.
    expect(pathsOf(parse({ ...postgres, kind: "redis" }))).toEqual(["services.0.options"]);
    expect(parse({ ...valkey("queue"), kind: "redis" }).data?.services[0]?.options).toEqual({
      mode: "queue",
    });
    const dragonfly = { ...valkey("queue"), kind: "dragonfly", licence: "BSL-1.1" };
    expect(parse(dragonfly).data?.services[0]?.options).toEqual({
      mode: "queue",
      lockOnHashtags: false,
    });
    const locked = { mode: "queue", lockOnHashtags: true, threads: 4 };
    expect(parse({ ...dragonfly, options: locked }).data?.services[0]?.options).toEqual(locked);
    expect(pathsOf(parse({ ...dragonfly, options: { mode: "queue", threads: 0 } }))).toEqual([
      "services.0.options.threads",
    ]);
    expect(pathsOf(parse({ ...valkey("queue"), options: locked }))).toEqual(["services.0.options"]);
    for (const field of ["version", "memoryMb", "reason", "licence"] as const) {
      const { [field]: _gone, ...rest } = postgres;
      expect(pathsOf(parse(rest)), field).toEqual([`services.0.${field}`]);
    }
    for (const version of ["latest", "17-alpine", ""]) {
      expect(pathsOf(parse({ ...postgres, version })), version).toEqual(["services.0.version"]);
    }
  });

  it("keeps worker and service names unique, well formed and clear of OpsCrew's own", async () => {
    const plan = await validPlan();
    const parse = (workers: object[], services: object[]) =>
      DeployPlanSchema.safeParse({
        ...plan,
        externalServices: [],
        processes: { workers },
        services,
      });
    expect(pathsOf(parse([{ ...worker, name: "db" }], [postgres]))).toEqual(["services.0.name"]);
    expect(pathsOf(parse([worker, worker], []))).toEqual(["processes.workers.1.name"]);
    expect(pathsOf(parse([], [valkey("cache"), valkey("cache")]))).toEqual(["services.1.name"]);
    for (const name of [
      "app",
      "release",
      "cron",
      "proxy",
      "caddy",
      "sysctl",
      "stamp",
      "Worker",
      "1st",
      "a_b",
      "",
    ]) {
      expect(pathsOf(parse([{ ...worker, name }], [])), name).toEqual(["processes.workers.0.name"]);
      expect(pathsOf(parse([], [{ ...postgres, name }])), name).toEqual(["services.0.name"]);
    }
    expect(parse([{ ...worker, name: "mail-2" }], [postgres]).success).toBe(true);
  });

  it("gives each running service's address its own variable", async () => {
    const plan = await validPlan();
    const parse = (services: object[]) =>
      DeployPlanSchema.safeParse({ ...plan, externalServices: [], services });
    const mysql = { ...postgres, kind: "mysql", version: "8.4", licence: "GPL-2.0" };
    const parsed = parse([
      { ...postgres, variable: "DATABASE_URL" },
      { ...mysql, variable: "MYSQL_URL" },
    ]);
    expect(parsed.data?.services.map((s) => [s.name, s.variable])).toEqual([
      ["db", "DATABASE_URL"],
      ["mysql", "MYSQL_URL"],
    ]);
    expect(
      pathsOf(
        parse([
          { ...postgres, variable: "DATABASE_URL" },
          { ...mysql, variable: "DATABASE_URL" },
        ]),
      ),
    ).toEqual(["services.1.variable"]);
    // A service turned off fills nothing.
    expect(
      parse([
        { ...postgres, variable: "DATABASE_URL" },
        { ...mysql, variable: "DATABASE_URL", enabled: false },
      ]).success,
    ).toBe(true);
    expect(pathsOf(parse([{ ...postgres, variable: "database-url" }]))).toEqual([
      "services.0.variable",
    ]);
  });

  it("runs a cron job's command or calls its route, never both or neither", async () => {
    const plan = await validPlan();
    const parse = (job: object) =>
      DeployPlanSchema.safeParse({ ...plan, processes: { cron: [job] } });
    const command = { name: "cleanup", schedule: "*/15 * * * *", command: "python manage.py x" };
    expect(parse(command).data?.processes.cron).toEqual([{ ...command, enabled: true }]);
    const route = { name: "digest", schedule: "0 7 * * *", route: "/api/cron/digest" };
    const off = { ...route, enabled: false };
    expect(parse(off).data?.processes.cron).toEqual([off]);
    expect(pathsOf(parse({ ...command, route: "/api/cron/x" }))).toEqual(["processes.cron.0"]);
    expect(pathsOf(parse({ name: "x", schedule: "@daily" }))).toEqual(["processes.cron.0"]);
    expect(parse({ ...command, schedule: "*/10 * * * * * *" }).success).toBe(true);
    for (const schedule of ["", "* * * *", "* * * * *\n* * * * * rm"]) {
      expect(pathsOf(parse({ ...command, schedule })), schedule).toEqual([
        "processes.cron.0.schedule",
      ]);
    }
    // Cron runs in UTC: supercronic's CRON_TZ covers the whole crontab, and Alpine images lack
    // tzdata (research "Spike results"). A time zone field is refused, not ignored.
    expect(pathsOf(parse({ ...command, timeZone: "Europe/Belgrade" }))).toEqual([
      "processes.cron.0",
    ]);
    expect(pathsOf(parse({ ...route, route: "api/x" }))).toEqual(["processes.cron.0.route"]);
  });

  it("records SQLite's folder and object storage with its expected use and price", async () => {
    const plan = await validPlan();
    const objectStorage = {
      provider: "r2",
      bucket: "shop-uploads",
      region: "auto",
      expected: { storageGb: 10, egressGbPerMonth: 50 },
      price: {
        monthly: 0,
        currency: "USD",
        source: "Cloudflare R2 pricing",
        checkedOn: "2026-10-19",
      },
    };
    const storage = { sqlite: { dir: "storage" }, objectStorage };
    const parsed = DeployPlanSchema.parse({ ...plan, deploy: { strategy: "recreate" }, storage });
    expect(parsed.storage).toEqual({
      sqlite: { dir: "storage" },
      objectStorage: { ...objectStorage, cors: false },
    });
    const paths = (fields: object) =>
      pathsOf(
        DeployPlanSchema.safeParse({
          ...plan,
          storage: { objectStorage: { ...objectStorage, ...fields } },
        }),
      );
    for (const provider of ["digitalocean", "hetzner", "garage"]) {
      expect(
        DeployPlanSchema.safeParse({
          ...plan,
          storage: { objectStorage: { ...objectStorage, provider } },
        }).success,
      ).toBe(true);
    }
    expect(paths({ provider: "minio" })).toEqual(["storage.objectStorage.provider"]);
    expect(paths({ expected: { storageGb: 10 } })).toEqual([
      "storage.objectStorage.expected.egressGbPerMonth",
    ]);
    expect(paths({ bucket: "Shop_Uploads" })).toEqual(["storage.objectStorage.bucket"]);
    expect(paths({ accessKeyId: "x" })).toEqual(["storage.objectStorage"]);
    const outside = { storage: { sqlite: { dir: "../data" } }, deploy: { strategy: "recreate" } };
    expect(pathsOf(DeployPlanSchema.safeParse({ ...plan, ...outside }))).toEqual([
      "storage.sqlite.dir",
    ]);
  });

  it("replaces the old copy before starting the new one when the app keeps SQLite", async () => {
    const plan = await validPlan();
    const storage = { sqlite: { dir: "storage" } };
    expect(pathsOf(DeployPlanSchema.safeParse({ ...plan, storage }))).toEqual(["deploy.strategy"]);
    const rolling = { ...plan, storage, deploy: { strategy: "rolling" } };
    expect(pathsOf(DeployPlanSchema.safeParse(rolling))).toEqual(["deploy.strategy"]);
    const recreate = { ...plan, storage, deploy: { strategy: "recreate" } };
    expect(DeployPlanSchema.parse(recreate).deploy.strategy).toBe("recreate");
  });

  it("conflicts a self-hosted Postgres with an external one, unless it is turned off", async () => {
    const plan = await validPlan();
    const both = { ...plan, services: [postgres], externalServices: ["stripe", "supabase"] };
    expect(pathsOf(DeployPlanSchema.safeParse(both))).toEqual(["externalServices.1"]);
    const off = { ...both, services: [{ ...postgres, enabled: false }] };
    expect(DeployPlanSchema.safeParse(off).success).toBe(true);
  });
});

describe("serviceOf", () => {
  it("returns the enabled service of a kind, or nothing", async () => {
    const plan = DeployPlanSchema.parse({
      ...(await validPlan()),
      externalServices: [],
      services: [{ ...postgres, enabled: false }, valkey("queue")],
    });
    expect(serviceOf(plan, "postgres")).toBeUndefined();
    expect(serviceOf(plan, "mysql")).toBeUndefined();
    const queue = serviceOf(plan, "valkey");
    expect(queue?.name).toBe("queue");
    expectTypeOf(queue).toEqualTypeOf<(PlanService & { kind: "valkey" }) | undefined>();
    expectTypeOf<NonNullable<typeof queue>["options"]>().toEqualTypeOf<{
      mode: "cache" | "queue";
    }>();
  });
});

describe("postgresLogins", () => {
  it("is true only for a PostgreSQL with separate logins", async () => {
    const plan = DeployPlanSchema.parse({
      ...(await validPlan()),
      externalServices: [],
      services: [
        { ...postgres, options: { logins: "separate" } },
        { ...postgres, name: "old" },
        valkey("queue"),
      ],
    });
    expect(plan.services.map(postgresLogins)).toEqual([true, false, false]);
  });
});

describe("postgresExtensions", () => {
  it("accepts vector, PostGIS, and contrib extensions and resolves image variants", async () => {
    const plan = DeployPlanSchema.parse({
      ...(await validPlan()),
      externalServices: [],
      services: [
        { ...postgres, name: "plain" },
        {
          ...postgres,
          name: "contrib",
          options: { logins: "separate", extensions: ["pgcrypto", "pg_trgm"] },
        },
        {
          ...postgres,
          name: "vec",
          options: { logins: "separate", extensions: ["vector", "uuid-ossp"] },
        },
        {
          ...postgres,
          name: "geo",
          options: { extensions: ["postgis", "postgis_topology", "postgis_raster"] },
        },
        valkey("queue"),
      ],
    });
    expect(plan.services.map(postgresExtensions)).toEqual([
      [],
      ["pgcrypto", "pg_trgm"],
      ["vector", "uuid-ossp"],
      ["postgis", "postgis_topology", "postgis_raster"],
      [],
    ]);
    expect(plan.services.map(postgresUsesVector)).toEqual([false, false, true, false, false]);
    expect(plan.services.map(postgresUsesPostgis)).toEqual([false, false, false, true, false]);
    expect(plan.services.map(postgresImageVariant)).toEqual([
      "postgres",
      "postgres",
      "pgvector",
      "postgis",
      "postgres",
    ]);
  });

  it("refuses unknown extensions (listing supported ones), duplicates, vector+postgis combined, and non-postgres services", () => {
    const unknown = PlanServiceSchema.safeParse({
      ...postgres,
      options: { extensions: ["timescaledb"] },
    });
    expect(unknown.success).toBe(false);
    if (!unknown.success) {
      const msg = unknown.error.issues[0]?.message ?? "";
      expect(msg).toContain("timescaledb");
      for (const supported of POSTGRES_EXTENSIONS) expect(msg).toContain(supported);
    }

    const dup = PlanServiceSchema.safeParse({
      ...postgres,
      options: { extensions: ["vector", "vector"] },
    });
    expect(dup.success).toBe(false);
    if (!dup.success) expect(dup.error.issues[0]?.message).toContain("duplicate");

    const combined = PlanServiceSchema.safeParse({
      ...postgres,
      options: { extensions: ["vector", "postgis"] },
    });
    expect(combined.success).toBe(false);
    if (!combined.success) {
      expect(combined.error.issues[0]?.message).toContain("cannot combine");
      expect(combined.error.issues[0]?.message).toContain("no single official image");
    }

    const onValkey = PlanServiceSchema.safeParse({
      ...valkey("cache"),
      options: { mode: "cache", extensions: ["vector"] },
    });
    expect(onValkey.success).toBe(false);
  });
});

describe("postgresPooler", () => {
  it("is true only for a PostgreSQL with PgBouncer beside it", async () => {
    const plan = DeployPlanSchema.parse({
      ...(await validPlan()),
      externalServices: [],
      services: [
        { ...postgres, options: { logins: "separate", pooler: "pgbouncer" } },
        { ...postgres, name: "plain", options: { logins: "separate" } },
        valkey("queue"),
      ],
    });
    expect(plan.services.map(postgresPooler)).toEqual([true, false, false]);
    expect(plan.services.map(poolerName)).toEqual(["db-pooler", "plain-pooler", "queue-pooler"]);
    expect(plan.services.map(poolerLimits)[0]).toEqual({ poolSize: 20, maxClients: 100 });
  });

  it("refuses a worker or service named like a running pooler", async () => {
    const plan = await validPlan();
    const pooled = { ...postgres, options: { logins: "separate", pooler: "pgbouncer" } };
    const parse = (fields: object) =>
      DeployPlanSchema.safeParse({ ...plan, externalServices: [], ...fields });
    const message =
      '"db-pooler" is the name of the pooler beside the service db (pooler: pgbouncer); give this worker or service another name';
    const worker = { name: "db-pooler", command: "node jobs.js", source: "library" };
    const asWorker = parse({ services: [pooled], processes: { workers: [worker] } });
    expect(pathsOf(asWorker)).toEqual(["processes.workers.0.name"]);
    expect(asWorker.error?.issues[0]?.message).toBe(message);
    const asService = parse({ services: [pooled, { ...valkey("cache"), name: "db-pooler" }] });
    expect(pathsOf(asService)).toEqual(["services.1.name"]);
    expect(asService.error?.issues[0]?.message).toBe(message);
    // A database that doesn't run has no pooler, and one without the option none either.
    expect(
      parse({ services: [{ ...pooled, enabled: false }], processes: { workers: [worker] } })
        .success,
    ).toBe(true);
    expect(
      parse({
        services: [{ ...pooled, options: { logins: "separate" } }],
        processes: { workers: [worker] },
      }).success,
    ).toBe(true);
  });
});

describe("ProjectFacts components", () => {
  async function facts() {
    return ArchitectureSchema.parse(JSON.parse(await fixture("architecture.json"))).facts;
  }

  it("leaves workers, cron jobs, hosted services, SQLite and object storage out when none", async () => {
    const f = await facts();
    const parsed = ProjectFactsSchema.parse(f);
    expect(parsed).toEqual(f);
    for (const field of ["workers", "cronJobs", "hostedServices", "sqlite", "objectStorage"]) {
      expect(parsed, field).not.toHaveProperty(field);
    }
  });

  it("records what detection finds about components", async () => {
    const f = await facts();
    const found = {
      workers: [
        {
          name: "worker",
          command: "celery -A app worker",
          source: "library",
          single: false,
          evidence: ["requirements.txt: celery"],
        },
        { name: "jobs", source: "library", single: false, evidence: ["package.json: bullmq"] },
        {
          name: "clock",
          command: "python clock.py",
          source: "procfile",
          single: true,
          evidence: ["Procfile"],
        },
      ],
      cronJobs: [{ schedule: "0 5 * * *", route: "/api/cron", source: "vercel.json" }],
      hostedServices: [{ kind: "mongodb", variable: "MONGODB_URI", provider: "MongoDB Atlas" }],
      sqlite: { paths: ["storage/production.sqlite3"], dir: "storage" },
      objectStorage: {
        client: "@aws-sdk/client-s3",
        presignedUploads: true,
        variables: ["S3_BUCKET", "S3_ENDPOINT"],
      },
      services: [{ kind: "amqp", evidence: ["package.json: amqplib"], variable: "AMQP_URL" }],
    };
    expect(ProjectFactsSchema.parse({ ...f, ...found })).toEqual({ ...f, ...found });
    const paths = (fields: object) => pathsOf(ProjectFactsSchema.safeParse({ ...f, ...fields }));
    expect(paths({ workers: [] })).toEqual(["workers"]);
    expect(paths({ workers: [{ ...found.workers[0], source: "user" }] })).toEqual([
      "workers.0.source",
    ]);
    expect(
      paths({ cronJobs: [{ schedule: "0 5 * * *", route: "x", source: "vercel.json" }] }),
    ).toEqual(["cronJobs.0.route"]);
    expect(
      paths({ hostedServices: [{ kind: "mongodb", variable: "a=b", provider: "Atlas" }] }),
    ).toEqual(["hostedServices.0.variable"]);
    expect(
      ProjectFactsSchema.parse({ ...f, sqlite: { paths: [], dir: "storage" } }).sqlite,
    ).toEqual({ paths: [], dir: "storage" });
    expect(
      ProjectFactsSchema.parse({ ...f, sqlite: { paths: [], dir: "/var/lib/app/sqlite" } }).sqlite,
    ).toEqual({ paths: [], dir: "/var/lib/app/sqlite" });
    expect(paths({ sqlite: { paths: ["/var/lib/app/app.db"], dir: "/var/lib/app" } })).toEqual([
      "sqlite.paths.0",
    ]);
    expect(paths({ objectStorage: { ...found.objectStorage, variables: ["S3 KEY"] } })).toEqual([
      "objectStorage.variables.0",
    ]);
  });

  it("reports specific error messages from StorageDirSchema instead of generic union errors", async () => {
    const f = await facts();
    const msg = (dir: string) => {
      const res = ProjectFactsSchema.safeParse({ ...f, files: { dir } });
      expect(res.success, dir).toBe(false);
      return res.error?.issues.map((i) => i.message) ?? [];
    };
    expect(msg("../data")[0]).toContain("repo-relative path");
    expect(msg("/")[0]).toContain("not `/`");
    expect(msg("/var/../etc")[0]).toContain("without `.` or `..`");
    expect(msg("/my data")[0]).toContain("absolute folder in the image");
  });

  it("allows absolute storage folders only with own-dockerfile, refusing /, workdir, ancestors of workdir, nesting, and other targets (#143)", async () => {
    const plan = await validPlan();
    const ownBuild = {
      builder: "own-dockerfile" as const,
      chosen: "auto" as const,
      reason: "Dockerfile found",
      runtime: { language: "python" as const, version: "3.12" },
      probe: "python" as const,
      workdir: "/var/www/app",
    };
    const ownPlan = {
      ...plan,
      app: { ...plan.app, build: ownBuild },
      deploy: { ...plan.deploy, strategy: "recreate" as const },
      storage: {
        sqlite: { dir: "/var/lib/app/sqlite" },
        files: { dir: "/var/lib/app/assets" },
      },
    };
    expect(DeployPlanSchema.parse(ownPlan).storage).toEqual(ownPlan.storage);

    // Refused on builders other than own-dockerfile.
    for (const builder of ["generated-dockerfile", "railpack", "buildpacks"] as const) {
      const res = DeployPlanSchema.safeParse({
        ...ownPlan,
        app: { ...ownPlan.app, build: { ...ownBuild, builder } },
      });
      expect(pathsOf(res), builder).toEqual(["storage.sqlite.dir", "storage.files.dir"]);
    }

    // Refuses /, workdir, ancestors containing workdir (/var, /var/www), .., spaces, and nesting.
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: { sqlite: { dir: "/" } },
        }),
      ),
    ).toEqual(["storage.sqlite.dir"]);
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: { sqlite: { dir: "/var/www/app" } },
        }),
      ),
    ).toEqual(["storage.sqlite.dir"]);
    const ancestorFiles = DeployPlanSchema.safeParse({
      ...ownPlan,
      storage: { files: { dir: "/var" } },
    });
    expect(pathsOf(ancestorFiles)).toEqual(["storage.files.dir"]);
    expect(ancestorFiles.error?.issues[0]?.message).toContain(
      "must not contain the app's own folder (/var/www/app)",
    );
    const ancestorSqlite = DeployPlanSchema.safeParse({
      ...ownPlan,
      storage: { sqlite: { dir: "/var/www" } },
    });
    expect(pathsOf(ancestorSqlite)).toEqual(["storage.sqlite.dir"]);
    expect(ancestorSqlite.error?.issues[0]?.message).toContain(
      "must not contain the app's own folder (/var/www/app)",
    );
    // Sibling prefix (/var/www/app-data) is NOT an ancestor and is allowed.
    expect(
      DeployPlanSchema.parse({
        ...ownPlan,
        storage: { files: { dir: "/var/www/app-data" } },
      }).storage,
    ).toEqual({ files: { dir: "/var/www/app-data" } });
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: { files: { dir: "/var/../etc" } },
        }),
      ),
    ).toEqual(["storage.files.dir"]);
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: {
            sqlite: { dir: "/var/lib/app/sqlite" },
            files: { dir: "/var/lib/app" },
          },
        }),
      ),
    ).toEqual(["storage.files.dir"]);
    expect(
      pathsOf(
        DeployPlanSchema.safeParse({
          ...ownPlan,
          storage: {
            sqlite: { dir: "data" },
            files: { dir: "/var/www/app/data/uploads" },
          },
        }),
      ),
    ).toEqual(["storage.files.dir"]);
  });
});
