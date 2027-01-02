/**
 * The app's components besides the web process, in `opscrew/plan.yaml`: workers and cron jobs
 * (`processes`), the backing services OpsCrew runs (`services`) and persistent storage (`storage`).
 */
import { OBJECT_STORAGE_PROVIDERS } from "@opscrew/contracts";
import { z } from "zod";
import {
  CommandLineSchema,
  CurrencySchema,
  EnvVarNameSchema,
  MemoryMbSchema,
  REDIS_PROTOCOL_KINDS,
  SelfHostedServiceKindSchema,
  StorageDirSchema,
  UrlPathSchema,
} from "./enums";
import { checkServiceEntryVariables, ServiceVariablesSchema } from "./service-variables";
import { StorageFilesSchema, StorageVolumesSchema } from "./storage-volumes";

/** Compose service names OpsCrew gives its own containers. */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "app",
  "release",
  "cron",
  "proxy",
  "caddy",
  "sysctl",
  "stamp",
  "canary-front",
]);

/** A name in the app's Compose project and data folders: `worker`, `db`, `mail-2`. */
const NAME = /^[a-z][a-z0-9-]*$/;
const NAME_MESSAGE = "must start with a lower-case letter and hold only letters, digits or hyphens";

/** A worker's or service's name: its Compose service and data folder, never one of OpsCrew's own. */
export const ComponentNameSchema = z
  .string()
  .regex(NAME, { message: NAME_MESSAGE })
  .refine((name) => !RESERVED_NAMES.has(name), {
    message: `is a name OpsCrew uses itself (${[...RESERVED_NAMES].join(", ")}); choose another`,
  });

/** The app's own server (`target`), wherever the network or a placement names a server. */
export const APP_SERVER = "app";

/**
 * An extra server's name (`servers[].name`): its module, its cloud resources, its GitHub secrets
 * and the lines of every command name it. Never {@link APP_SERVER}.
 */
export const ServerNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,14}$/, {
    message: "must be 1-15 lower-case letters, digits or hyphens and start with a letter",
  })
  .refine((name) => name !== APP_SERVER, {
    message:
      'must not be "app": that names the app\'s own server (target); give the extra server another name, such as "data"',
  })
  .refine((name) => name !== "previous", {
    message:
      'must not be "previous": OpsCrew names the app\'s old server that while `opscrew retarget` moves the app; give the extra server another name, such as "data"',
  });

/** A process that runs from the app's image next to the web process, for example a job queue. */
export const WorkerSchema = z
  .strictObject({
    name: ComponentNameSchema,
    command: CommandLineSchema,
    /** `procfile` and `library`: detected; `user`: the user added or wrote it. */
    source: z.enum(["procfile", "library", "user"]),
    /** Copies that run; always 1 for a `single` worker. */
    count: z.int().min(1).max(10).default(1),
    /** A scheduler that must run exactly once (Celery beat, Laravel's scheduler). */
    single: z.boolean().default(false),
    /** Seconds a stopping copy gets to finish its job. */
    stopGraceSeconds: z.int().min(5).max(600).default(30),
    memoryMb: MemoryMbSchema.default(256),
    /** `false` keeps the entry and runs nothing. */
    enabled: z.boolean().default(true),
    /**
     * Extra servers (`servers[].name`) that also run copies of this worker beside `app` (033).
     * Refused when `single` is true. Absent: runs on `app` only.
     */
    servers: z.array(ServerNameSchema).min(1).optional(),
  })
  .superRefine((worker, ctx) => {
    if (worker.single && worker.count !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["count"],
        message: "must be 1 when single is true: a scheduler that runs twice runs every job twice",
      });
    }
    if (worker.single && worker.servers !== undefined && worker.servers.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["servers"],
        message:
          "must be absent when single is true: a single-instance scheduler must run on one server only",
      });
    }
    if (worker.servers !== undefined) {
      const seen = new Set<string>();
      for (const [i, server] of worker.servers.entries()) {
        if (seen.has(server)) {
          ctx.addIssue({
            code: "custom",
            path: ["servers", i],
            message: `"${server}" is listed more than once; name each copy server once`,
          });
        }
        seen.add(server);
      }
    }
  });

/**
 * A scheduled job: a command in the app's image, or a GET on one of the app's routes. Schedules are
 * in UTC, as Vercel's are: supercronic's `CRON_TZ` covers the whole crontab, and Alpine images have
 * no tzdata (research.md "Spike results").
 */
export const CronJobSchema = z
  .strictObject({
    name: z.string().regex(NAME, { message: NAME_MESSAGE }),
    /** supercronic's syntax: five fields, an optional seconds field and year, or `@daily`. */
    schedule: z.string().regex(/^(?:@[a-z]+|\S+(?: +\S+){4,6})$/, {
      message: "must be a cron schedule such as `*/15 * * * *` or `@daily`, on one line",
    }),
    command: CommandLineSchema.optional(),
    /** Called with `Authorization: Bearer $CRON_SECRET` (`vercel.json` crons). */
    route: UrlPathSchema.optional(),
    enabled: z.boolean().default(true),
  })
  .superRefine((job, ctx) => {
    if ((job.command === undefined) === (job.route === undefined)) {
      ctx.addIssue({ code: "custom", message: "needs exactly one of command and route" });
    }
  });

/** Workers and cron jobs; both empty when absent. */
export const ProcessesSchema = z
  .strictObject({
    workers: z.array(WorkerSchema).default(() => []),
    cron: z.array(CronJobSchema).default(() => []),
  })
  .prefault({});

/**
 * A PostgreSQL standby on a second server of the app's private network (057): asynchronous
 * streaming replication from one physical slot. Refused on every other kind.
 */
export const ReplicaSchema = z.strictObject({
  /**
   * The standby's server: an extra server's name (`servers[].name`), or `app` once a promotion
   * moved the primary off the app's server. Never the primary's own.
   */
  server: z.string(),
  /**
   * The most changes, in GB, the primary keeps for a standby that fell behind
   * (`max_slot_wal_keep_size`); provision fills it in. Absent: 10.
   */
  maxSlotWalKeepGb: z.int().min(1).max(1000).optional(),
});
export type Replica = z.output<typeof ReplicaSchema>;

/** A service entry of the kinds `kind` accepts, with their settings `options` (data-model.md's order). */
function serviceEntry<K extends z.ZodType, O extends z.ZodType>(kind: K, options: O) {
  return z.strictObject({
    /** The Compose service and data folder name; see {@link defaultServiceName}. */
    name: ComponentNameSchema.optional(),
    kind,
    version: z.string().regex(/^\d+(?:\.\d+){0,2}$/, {
      message: "must be a version such as `17`, `8.4` or `4.1.0`, without a tag suffix",
    }),
    memoryMb: MemoryMbSchema,
    /** `false` keeps the entry and runs nothing. */
    enabled: z.boolean().default(true),
    /** The extra server it runs on (`servers[].name`); absent: the app's server. */
    server: ServerNameSchema.optional(),
    /** A standby on another server; `postgres` only (see {@link ReplicaSchema}). */
    replica: ReplicaSchema.optional(),
    options,
    /** The app's own variable for the service's address, when detection found one; it gets the address too. */
    variable: EnvVarNameSchema.optional(),
    /** App-specific environment variable names mapped from this service's connection settings (071). */
    variables: ServiceVariablesSchema.optional(),
    /** One plain sentence on why the app gets it, for example "The app uses mysql2." */
    reason: z.string().min(1),
    /** The catalog's SPDX id or name, shown at design when it is not permissive. */
    licence: z.string().min(1),
  });
}

/** Kinds with options of their own; every other kind has none. */
const KINDS_WITH_OPTIONS = [
  ...REDIS_PROTOCOL_KINDS,
  "postgres",
  "mongodb",
  "kafka",
  "redpanda",
] as const;

/**
 * The mode of an engine on the Redis protocol. `cache`: evicts the least recently used keys and
 * keeps nothing on disk. `queue`: never evicts, and keeps its data on disk.
 */
const RedisModeSchema = z.enum(["cache", "queue"]);

/**
 * Kafka's and Redpanda's login: with `true`, the clients' listener asks for SCRAM-SHA-512 as the
 * user `app`, whose password OpsCrew generates, and the app gets the `KAFKA_SASL_*` variables. Off
 * by default, since the app's code must send it.
 */
const BrokerLoginSchema = z.boolean().default(false);

/** The pgvector extension (`pgvector/pgvector` pinned image, Debian Trixie, multi-arch). */
export const POSTGRES_VECTOR_EXTENSION = "vector" as const;

/** PostGIS extensions (`postgis/postgis` pinned image, Alpine, amd64 only). */
export const POSTGRES_POSTGIS_EXTENSIONS = [
  "postgis",
  "postgis_topology",
  "postgis_raster",
  "postgis_sfcgal",
] as const;

/** Standard PostgreSQL `contrib` extensions needing no `shared_preload_libraries` (`postgres:*-alpine`). */
export const POSTGRES_CONTRIB_EXTENSIONS = [
  "pgcrypto",
  "uuid-ossp",
  "pg_trgm",
  "citext",
  "hstore",
  "unaccent",
  "fuzzystrmatch",
  "btree_gin",
  "btree_gist",
  "ltree",
  "intarray",
  "cube",
  "earthdistance",
  "tablefunc",
  "isn",
  "lo",
  "bloom",
] as const;

/** Every PostgreSQL extension OpsCrew supports in `services[].options.extensions` (feature 045). */
export const POSTGRES_EXTENSIONS = [
  POSTGRES_VECTOR_EXTENSION,
  ...POSTGRES_POSTGIS_EXTENSIONS,
  ...POSTGRES_CONTRIB_EXTENSIONS,
] as const;

/** One supported PostgreSQL extension name. */
export type PostgresExtension = (typeof POSTGRES_EXTENSIONS)[number];

/** Which pinned PostgreSQL image family a service runs. */
export type PostgresImageVariant = "postgres" | "pgvector" | "postgis";

const POSTGIS_EXTENSION_SET: ReadonlySet<string> = new Set(POSTGRES_POSTGIS_EXTENSIONS);

const PostgresExtensionSchema = z.enum(POSTGRES_EXTENSIONS, {
  error: (issue) =>
    `unsupported PostgreSQL extension ${JSON.stringify(issue.input)}; supported extensions: ${POSTGRES_EXTENSIONS.join(", ")}`,
});

const PostgresExtensionsSchema = z.array(PostgresExtensionSchema).superRefine((list, ctx) => {
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const name = list[i] as PostgresExtension;
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: `duplicate PostgreSQL extension "${name}"`,
      });
    }
    seen.add(name);
  }
  const postgis = list.filter((name) => POSTGIS_EXTENSION_SET.has(name));
  if (seen.has(POSTGRES_VECTOR_EXTENSION) && postgis.length > 0) {
    ctx.addIssue({
      code: "custom",
      message: `cannot combine "${POSTGRES_VECTOR_EXTENSION}" with PostGIS (${postgis.join(", ")}) in the same PostgreSQL service: no single official image carries both`,
    });
  }
});

/** PgBouncer's limits when the plan sets none (`options.poolSize` and `options.maxClients`, 100). */
export const POOLER_DEFAULT_LIMITS = { poolSize: 20, maxClients: 100 } as const;

/** A service entry as written, its name perhaps left out. */
export const ServiceEntrySchema = z.discriminatedUnion("kind", [
  serviceEntry(z.enum(["valkey", "redis"]), z.strictObject({ mode: RedisModeSchema })),
  serviceEntry(
    z.literal("dragonfly"),
    z.strictObject({
      mode: RedisModeSchema,
      /**
       * Locks by `{hashtag}` instead of by declared key (`--cluster_mode=emulated
       * --lock_on_hashtags`), which BullMQ's scripts need; design sets it for an app on BullMQ.
       */
      lockOnHashtags: z.boolean().default(false),
      /**
       * The most threads it runs: the server's vCPUs, which design sets when it writes the plan
       * (none in a Portainer, whose host it does not know: then 2). Its memory caps them too.
       */
      threads: z.int().min(1).max(256).optional(),
    }),
  ),
  serviceEntry(
    z.literal("postgres"),
    z
      .strictObject({
        /**
         * `separate`: the app runs as a login without DDL rights and its migrations as the
         * schema's owner, never as the superuser (ADR 0037). Design writes it; absent only on
         * databases made before it.
         */
        logins: z.literal("separate", { message: 'must be "separate"' }).optional(),
        /**
         * PostgreSQL extensions OpsCrew installs as superuser before migrations (feature 045):
         * `vector` selects `pgvector/pgvector`, PostGIS extensions select `postgis/postgis`
         * (`amd64` only), and standard `contrib` extensions stay on `postgres:*-alpine`.
         */
        extensions: PostgresExtensionsSchema.optional(),
        /**
         * `pgbouncer`: a PgBouncer in session mode beside it, which the app's web and cron reach
         * it through; workers and the release keep its direct address (050). Needs `logins`.
         */
        pooler: z.literal("pgbouncer", { message: 'must be "pgbouncer"' }).optional(),
        /**
         * The most connections PgBouncer opens to PostgreSQL (`default_pool_size`, 100); absent:
         * 20. Needs `pooler`.
         */
        poolSize: z.int().min(1).optional(),
        /**
         * The most connections PgBouncer takes from the app (`max_client_conn`, 100), at least
         * `poolSize`; absent: 100. Needs `pooler`. PgBouncer holds a file open for each, and a
         * container's limit can be as low as 1,024.
         */
        maxClients: z.int().min(1).max(900).optional(),
      })
      .superRefine((options, ctx) => {
        if (options.pooler !== undefined && options.logins !== "separate") {
          ctx.addIssue({
            code: "custom",
            path: ["pooler"],
            message:
              "`pooler: pgbouncer` needs `logins: separate` under the same options: migrations must reach PostgreSQL directly, and only separate logins give the release its own address.",
          });
        }
        if (options.pooler === undefined) {
          for (const field of ["poolSize", "maxClients"] as const) {
            if (options[field] === undefined) continue;
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: `\`${field}\` needs \`pooler: pgbouncer\` under the same options: it is a limit of PgBouncer's; add the pooler or remove \`${field}\`.`,
            });
          }
          return;
        }
        const { poolSize, maxClients } = { ...POOLER_DEFAULT_LIMITS, ...options };
        if (maxClients < poolSize) {
          const from = (field: "poolSize" | "maxClients") =>
            options[field] === undefined ? " (its default)" : "";
          ctx.addIssue({
            code: "custom",
            path: [options.maxClients === undefined ? "poolSize" : "maxClients"],
            message: `\`maxClients\` is ${maxClients}${from("maxClients")}, below \`poolSize\`, ${poolSize}${from("poolSize")}: PgBouncer would never use the whole pool. Set \`maxClients\` to ${poolSize} or more, or lower \`poolSize\`.`,
          });
        }
      })
      .prefault({}),
  ),
  serviceEntry(
    z.literal("mongodb"),
    // A one-node replica set, for clients that need transactions (Prisma).
    z.strictObject({ replicaSet: z.boolean().default(false) }).prefault({}),
  ),
  serviceEntry(
    z.literal("kafka"),
    z
      .strictObject({
        retentionHours: z.int().positive().optional(),
        retentionGb: z.int().positive().optional(),
        login: BrokerLoginSchema,
      })
      .prefault({}),
  ),
  serviceEntry(z.literal("redpanda"), z.strictObject({ login: BrokerLoginSchema }).prefault({})),
  serviceEntry(
    SelfHostedServiceKindSchema.exclude(KINDS_WITH_OPTIONS),
    z.strictObject({}).prefault({}),
  ),
]);

/**
 * A service's name when the plan gives none: `db` for Postgres, `cache` or `queue` for Valkey,
 * Redis 8 and Dragonfly (by its mode), else its kind.
 */
function defaultServiceName(service: z.output<typeof ServiceEntrySchema>): string {
  if (service.kind === "postgres") return "db";
  return "mode" in service.options ? service.options.mode : service.kind;
}

/** A backing service OpsCrew runs as a container next to the app, with its name filled in. */
export const PlanServiceSchema = ServiceEntrySchema.superRefine((service, ctx) => {
  if (service.replica !== undefined && service.kind !== "postgres") {
    ctx.addIssue({
      code: "custom",
      path: ["replica"],
      message: `is refused on a ${service.kind} service: a standby copy is for PostgreSQL only (kind postgres); remove replica`,
    });
  }
  checkServiceEntryVariables(service.kind, service.variables, ctx);
}).transform((service) => ({
  ...service,
  name: service.name ?? defaultServiceName(service),
}));
export type PlanService = z.output<typeof PlanServiceSchema>;

/**
 * The enabled service of a kind in a plan or design option, or `undefined` when there is none or
 * it is turned off. With several of a kind (a Valkey cache and queue), the first.
 */
export function serviceOf<K extends PlanService["kind"]>(
  owner: { readonly services: readonly PlanService[] },
  kind: K,
): (PlanService & { kind: K }) | undefined {
  return owner.services.find(
    (service): service is PlanService & { kind: K } => service.kind === kind && service.enabled,
  );
}

/** Whether a service is a PostgreSQL whose app and migrations have their own logins (`logins: separate`). */
export function postgresLogins(service: PlanService): boolean {
  return service.kind === "postgres" && service.options.logins === "separate";
}

/** The PostgreSQL extensions declared on `service` (empty for non-PostgreSQL or when unset). */
export function postgresExtensions(service: PlanService): readonly PostgresExtension[] {
  return service.kind === "postgres" ? (service.options.extensions ?? []) : [];
}

/** True when `service` is a PostgreSQL requesting `vector` (`pgvector/pgvector`). */
export function postgresUsesVector(service: PlanService): boolean {
  return postgresExtensions(service).includes(POSTGRES_VECTOR_EXTENSION);
}

/** The PostGIS extensions requested on `service` (empty when none or not PostgreSQL). */
export function postgresPostgisExtensions(service: PlanService): PostgresExtension[] {
  return postgresExtensions(service).filter((name) => POSTGIS_EXTENSION_SET.has(name));
}

/** True when `service` is a PostgreSQL requesting any PostGIS extension (`postgis/postgis`, `amd64` only). */
export function postgresUsesPostgis(service: PlanService): boolean {
  return postgresPostgisExtensions(service).length > 0;
}

/** Which pinned PostgreSQL image family `service` requires (`postgres`, `pgvector`, or `postgis`). */
export function postgresImageVariant(service: PlanService): PostgresImageVariant {
  if (postgresUsesVector(service)) return "pgvector";
  if (postgresUsesPostgis(service)) return "postgis";
  return "postgres";
}

/** Whether a service is a PostgreSQL with PgBouncer beside it (`pooler: pgbouncer`, 050). */
export function postgresPooler(service: PlanService): boolean {
  return service.kind === "postgres" && service.options.pooler === "pgbouncer";
}

/** The limits of `service`'s pooler (100): the plan's, else {@link POOLER_DEFAULT_LIMITS}. */
export function poolerLimits(service: PlanService): { poolSize: number; maxClients: number } {
  const options = service.kind === "postgres" ? service.options : {};
  return {
    poolSize: options.poolSize ?? POOLER_DEFAULT_LIMITS.poolSize,
    maxClients: options.maxClients ?? POOLER_DEFAULT_LIMITS.maxClients,
  };
}

/** A PostgreSQL service's standby (`replica`, 057), or `undefined` when it has none. */
export function postgresReplica(service: PlanService): Replica | undefined {
  return service.kind === "postgres" ? service.replica : undefined;
}

/**
 * The physical replication slot of `service`'s standby (057): `opscrew_` and the standby's server,
 * hyphens as underscores (`opscrew_standby`).
 * @throws Error when the service has no replica.
 */
export function replicaSlot(service: Pick<PlanService, "name" | "replica">): string {
  if (service.replica === undefined) {
    throw new Error(`The service ${service.name} has no replica, so it has no replication slot.`);
  }
  return `opscrew_${service.replica.server.replaceAll("-", "_")}`;
}

/** The Compose name of `service`'s pooler (050): `db-pooler` for `db`. */
export function poolerName(service: Pick<PlanService, "name">): string {
  return `${service.name}-pooler`;
}

/**
 * Object storage: an S3-compatible bucket at a provider, or Garage on the user's own server.
 * Contabo's bucket is in its Object Storage, which OpsCrew orders (or reuses) through Contabo's API.
 */
const ObjectStorageSchema = z.strictObject({
  provider: z.enum(["r2", ...OBJECT_STORAGE_PROVIDERS, "garage"]),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, {
    message: "must be 3–63 lower-case letters, digits or hyphens, starting and ending with one",
  }),
  /** The provider's region or location, for example `auto` (R2), `fsn1` or `EU` (Contabo). */
  region: z.string().min(1),
  /** A CORS rule for presigned browser uploads, only when detection finds them. */
  cors: z.boolean().default(false),
  /** What the app is expected to store and serve, from the interview's scale; prices use it. */
  expected: z.strictObject({
    storageGb: z.number().nonnegative(),
    egressGbPerMonth: z.number().nonnegative(),
  }),
  price: z.strictObject({
    monthly: z.number().nonnegative(),
    currency: CurrencySchema,
    /** Where the price comes from. */
    source: z.string().min(1),
    checkedOn: z.iso.date(),
  }),
});

/**
 * Persistent storage. No storage key is ever here: the user's key is kept locally like a provider
 * token.
 */
export const StorageSchema = z.strictObject({
  /**
   * SQLite's database folder, relative to the app or (with `own-dockerfile`) an absolute folder in
   * the image; a persistent volume.
   */
  sqlite: z.strictObject({ dir: StorageDirSchema }).optional(),
  /**
   * A folder of the app kept across deploys, relative to the app or (with `own-dockerfile`) an
   * absolute folder in the image; a persistent volume.
   */
  files: StorageFilesSchema.optional(),
  /**
   * Additional named persistent storage volumes kept across deploys (1–16 entries), each mounted
   * at a repo-relative folder or (with `own-dockerfile`) an absolute folder in the image.
   */
  volumes: StorageVolumesSchema.optional(),
  objectStorage: ObjectStorageSchema.optional(),
});
