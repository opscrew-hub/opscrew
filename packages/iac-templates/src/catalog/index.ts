import { OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  isClientExposedEnvName,
  type PlanService,
  postgresImageVariant,
  postgresLogins,
  postgresPooler,
  postgresReplica,
  REDIS_PROTOCOL_KINDS,
  type SelfHostedServiceKind,
  servicesOn,
  serviceVariableNames,
} from "@opscrew/plan-schema";
import { IMAGES } from "../pins";
import { planFilePath } from "../workflow/shared";
import type { ServiceInitStep } from "../workflow/switch";
import {
  DRAGONFLY_MIN_VCPUS,
  grantHashSecret,
  hasLogin,
  kafkaTool,
  POSTGRES_LOGINS,
  POSTGRES_OWNER_SECRET,
  POSTGRES_RUNTIME_SECRET,
  postgresDirect,
  postgresReplicaApp,
  SERVICE_SPECS,
} from "./entries";
import { REPLICATOR_SECRET } from "./replica";
import type {
  DatabaseSettings,
  GeneratedSecret,
  ImagePinKey,
  ServiceContext,
  ServiceRotation,
  ServiceSpec,
} from "./types";

export { mysqlSettings, sqlAppPing } from "./entries";
export * from "./pooler";
export * from "./postgres-extensions";
export * from "./postgres-logins";
export * from "./replica";
export {
  DRAGONFLY_MIN_VCPUS,
  grantHashSecret,
  hasLogin,
  kafkaTool,
  POSTGRES_LOGINS,
  POSTGRES_OWNER_SECRET,
  POSTGRES_RUNTIME_SECRET,
  SERVICE_SPECS,
};

/** {@link SERVICE_SPECS} by kind: one entry for every kind (a test checks each is there). */
export const CATALOG = Object.fromEntries(
  SERVICE_SPECS.map((spec) => [spec.kind, spec]),
) as Readonly<Record<SelfHostedServiceKind, ServiceSpec>>;

/** The catalog's entry for `kind`. */
export function serviceSpec(kind: SelfHostedServiceKind): ServiceSpec {
  return CATALOG[kind];
}

/**
 * The pinned image key (`IMAGES`) for `service`: `pgvector` or `postgis` for a PostgreSQL service
 * requesting those extensions (feature 045), otherwise the catalog entry's default `spec.image`.
 */
export function serviceImageKey(service: PlanService): ImagePinKey {
  const spec = serviceSpec(service.kind);
  if (service.kind !== "postgres") return spec.image;
  const variant = postgresImageVariant(service);
  return variant === "postgres" ? spec.image : variant;
}

/** The pinned image ref (`repo:tag@sha256:…`) for `service`. */
export function serviceImageRef(service: PlanService): string {
  return IMAGES[serviceImageKey(service)].ref;
}

/**
 * The kernel settings the enabled services on `server` (the app's by default, or an extra server's
 * name) need from its host, each a minimum (`vm.max_map_count` for OpenSearch and
 * Elasticsearch); empty when none does.
 */
export function hostSysctl(plan: DeployPlan, server = APP_SERVER): Record<string, string> {
  return Object.assign(
    {},
    ...servicesOn(plan, server).map((service) => serviceSpec(service.kind).hostSettings?.sysctl),
  );
}

/**
 * The image of `spec` without its registry, tag and digest, as Dependabot names it: `mysql`,
 * `apache/kafka`, `dragonflydb/dragonfly` (from `docker.dragonflydb.io/dragonflydb/dragonfly`;
 * Dependabot keeps the registry apart).
 */
export function imageName(spec: ServiceSpec): string {
  const ref = IMAGES[spec.image].ref;
  return withoutRegistry(ref.slice(0, ref.lastIndexOf(":", ref.indexOf("@"))));
}

/** An image without its registry's host: a first part with a dot or a port. */
export function withoutRegistry(image: string): string {
  return image.replace(/^[^/]*[.:][^/]*\//, "");
}

/** The version in the tag of the image OpsCrew pins: `8.4` for `mysql:8.4@…`, `26.2.5` for `v26.2.5`. */
export function pinnedVersion(spec: ServiceSpec): string {
  const ref = IMAGES[spec.image].ref;
  const tag = ref.slice(ref.lastIndexOf(":", ref.indexOf("@")) + 1, ref.indexOf("@"));
  return /^v?(\d+(?:\.\d+)*)/.exec(tag)?.[1] ?? tag;
}

/**
 * Refuses a service whose version is not the one OpsCrew pins, at the plan's precision (`8.4`
 * matches `8.4`, `4.3` matches `4.3.1`): the version would otherwise change in the plan only.
 * @throws OpsCrewError `INVALID_INPUT` naming both versions.
 */
export function checkServiceVersion(
  plan: DeployPlan,
  service: PlanService,
  spec: ServiceSpec,
): void {
  const wanted = service.version.split(".");
  const pinned = pinnedVersion(spec).split(".");
  if (wanted.length <= pinned.length && wanted.every((part, i) => part === pinned[i])) return;
  const file = planFilePath(plan);
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${file} asks for ${spec.title} ${service.version} (the service ${service.name}), but this version of OpsCrew runs ${spec.title} ${pinnedVersion(spec)}.`,
    {
      hint: `Set the service's version to ${spec.defaultVersion} in ${file} (services), then run the command again.`,
    },
  );
}

/** A service's data folders in its container by name: `data` for an entry with one folder. */
export function dataDirs(spec: ServiceSpec): [name: string, dir: string][] {
  return Object.entries(typeof spec.dataDir === "string" ? { data: spec.dataDir } : spec.dataDir);
}

/** The plan's services that run, in its order. */
export function enabledServices(plan: DeployPlan): PlanService[] {
  return plan.services.filter((service) => service.enabled);
}

/** A {@link ServiceContext} for rendering: no secret value ever reaches a rendered file. */
export function renderContext(
  plan: DeployPlan,
  service: PlanService,
  secretRef: (name: string) => string = (name) => {
    throw new Error(`${service.name}'s secret ${name} cannot appear in a rendered file`);
  },
): ServiceContext {
  return { plan, service, secretRef };
}

const REDIS_KINDS: ReadonlySet<string> = new Set(REDIS_PROTOCOL_KINDS);

/** Host, port, and password of a Redis-protocol service (Valkey, Redis, Dragonfly) from its address. */
export function splitRedisSettings(ctx: ServiceContext): {
  host: string;
  port: string;
  password?: string;
} {
  const spec = serviceSpec(ctx.service.kind);
  let login: string | undefined;
  const probe = spec.address({
    ...ctx,
    secretRef: (name) => {
      login = name;
      return "secret";
    },
  });
  const parsed = new URL(probe);
  return {
    host: parsed.hostname,
    port: parsed.port,
    ...(login === undefined ? {} : { password: ctx.secretRef(login) }),
  };
}

/**
 * What the app receives from the service of `ctx`: its catalog entry's conventional names,
 * standby replica variables (when placed), the app's own detected variable (`ctx.variable`), and
 * every app-specific variable mapped in `ctx.service.variables` (feature 071).
 */
export function appVariables(ctx: ServiceContext): Record<string, string> {
  const spec = serviceSpec(ctx.service.kind);
  const address = spec.address(ctx);
  const replica = postgresReplicaApp(ctx);
  const variables: Record<string, string> = {
    ...spec.conventionalVariables(ctx, address),
    ...replicaVariables(ctx, replica),
  };
  if (ctx.variable !== undefined) variables[ctx.variable] = address;

  const mapped = ctx.service.variables;
  if (mapped === undefined) return variables;

  const db = spec.databaseSettings?.(ctx);
  const redis =
    db === undefined && REDIS_KINDS.has(ctx.service.kind) ? splitRedisSettings(ctx) : undefined;
  const valuesByField: Partial<Record<keyof typeof mapped, string>> = {
    url: address,
    ...(db === undefined
      ? {}
      : {
          host: db.host,
          port: db.port,
          database: db.database,
          user: db.user,
          password: db.password,
        }),
    ...(redis === undefined
      ? {}
      : {
          host: redis.host,
          port: redis.port,
          ...(redis.password === undefined ? {} : { password: redis.password }),
        }),
    ...(replica === undefined
      ? {}
      : {
          replicaUrl: replica.address,
          replicaHost: replica.settings.host,
          replicaPort: replica.settings.port,
        }),
  };
  for (const [field, envName] of Object.entries(mapped) as [
    keyof typeof mapped,
    string | undefined,
  ][]) {
    if (envName === undefined) continue;
    const value = valuesByField[field];
    if (value !== undefined) variables[envName] = value;
  }
  return variables;
}

/**
 * The names an app reads a PostgreSQL's standby by (057): the URL, and the split settings' read
 * host and port. Only `app.env` has them, never the release's or the workers' own env files.
 */
const REPLICA_VARIABLES = new Set(["DATABASE_REPLICA_URL", "DB_READ_HOST", "DB_READ_PORT"]);

/**
 * What the app reads from the standby of the PostgreSQL of `ctx` (057, {@link postgresReplicaApp}):
 * `DATABASE_REPLICA_URL`, and when the app reads `DB_HOST` and this is its {@link splitDatabase},
 * `DB_READ_HOST` and `DB_READ_PORT` too. None without a placed standby.
 */
function replicaVariables(
  ctx: ServiceContext,
  replica: ReturnType<typeof postgresReplicaApp>,
): Record<string, string> {
  if (replica === undefined) return {};
  const split =
    ctx.plan.app.env.some((variable) => variable.name === "DB_HOST") &&
    splitDatabase(ctx.plan)?.name === ctx.service.name;
  return {
    DATABASE_REPLICA_URL: replica.address,
    ...(split ? { DB_READ_HOST: replica.settings.host, DB_READ_PORT: replica.settings.port } : {}),
  };
}

/**
 * The settings of the SQL database of `ctx` one by one (PostgreSQL, MySQL, MariaDB), for an app
 * that reads them apart rather than as one URL: the host its address names, its port, database and
 * user, and the password as `ctx.secretRef` gives it. Undefined for every other kind.
 */
export function splitDatabaseSettings(ctx: ServiceContext): DatabaseSettings | undefined {
  return serviceSpec(ctx.service.kind).databaseSettings?.(ctx);
}

/**
 * The one-time setup steps of the services on `server` (the app's by default, or an extra
 * server's name), in the plan's order, for the deploy there (MongoDB's replica set).
 */
export function initStepsFor(plan: DeployPlan, server = APP_SERVER): ServiceInitStep[] {
  return servicesOn(plan, server).flatMap(
    (service) => serviceSpec(service.kind).init?.(renderContext(plan, service)) ?? [],
  );
}

/**
 * The secrets OpsCrew generates for `service`: its entry's, with `logins: separate` a
 * PostgreSQL's `owner-password` and `runtime-password` too (047), and with a standby its
 * `replicator-password` (057), which {@link serviceRotation} leaves out.
 */
export function serviceSecrets(service: PlanService): GeneratedSecret[] {
  const { secrets } = serviceSpec(service.kind);
  const all = postgresLogins(service) ? [...secrets, ...POSTGRES_LOGINS.secrets] : secrets;
  return postgresReplica(service) === undefined ? all : [...all, REPLICATOR_SECRET];
}

/**
 * The variable of `service`'s own environment that holds each of its {@link serviceSecrets}, after
 * the text `before` (Neo4j's `NEO4J_AUTH` is `neo4j/<password>`); none for a secret nothing reads
 * (Kafka's and Redpanda's without the login).
 */
export function secretVariables(
  plan: DeployPlan,
  service: PlanService,
): { secret: string; variable: string; before: string }[] {
  const mark = (name: string) => `{${name}}`;
  const environment = Object.entries(
    serviceSpec(service.kind).environment(renderContext(plan, service, mark)),
  );
  return serviceSecrets(service).flatMap(({ name }) =>
    environment
      .filter(([, text]) => text.includes(mark(name)))
      .slice(0, 1)
      .map(([variable, text]) => ({
        secret: name,
        variable,
        before: text.slice(0, text.indexOf(mark(name))),
      })),
  );
}

/**
 * How `service`'s generated secrets rotate: its entry's rotation, and with `logins: separate` a
 * PostgreSQL's two logins' too, after its `password` (047); each of {@link serviceSecrets} once,
 * but a standby's `replicator-password`, which is not rotated (057, plan 23.).
 */
export function serviceRotation(service: PlanService): ServiceRotation {
  const { rotation } = serviceSpec(service.kind);
  return postgresLogins(service)
    ? { ...rotation, secrets: [...rotation.secrets, ...POSTGRES_LOGINS.rotation] }
    : rotation;
}

/**
 * The split settings that hold a SQL database's login, by the names an app reads them by: the
 * user's and the password's (the database is the same for every login).
 */
const SPLIT_LOGIN: Readonly<Record<string, keyof DatabaseSettings>> = {
  DB_USERNAME: "user",
  DB_USER: "user",
  DB_PASSWORD: "password",
  DB_PASS: "password",
};

/**
 * The split settings that hold where a SQL database is reached, by the names an app reads them by,
 * which differ from `app.env`'s only beside a PostgreSQL's pooler (050).
 */
const SPLIT_ADDRESS: Readonly<Record<string, keyof DatabaseSettings>> = {
  DB_HOST: "host",
  DB_PORT: "port",
};

/** The kind of service whose connection URL a variable holds: PostgreSQL, or Valkey/Redis 8/Dragonfly. */
export type ServiceUrlKind = "postgres" | "redis";

const POSTGRES_URL_NAME =
  /^(?:DATABASE_URL|DATABASE_URI|SQLALCHEMY_DATABASE_URI|POSTGRES_UR[LI]|DB_UR[LI])$/;
const REDIS_URL_NAME = /^(?:REDIS_UR[LI]|CELERY_BROKER_UR[LI]|BROKER_URL|CELERY_RESULT_BACKEND)$/;
/** `<prefix>_DATABASE_URL`/`_URI` and `<prefix>_REDIS_URL`/`_URI`; the capture is the prefix. */
const PREFIXED_URL_NAME = /^(\w+?)_(DATABASE|REDIS)_UR[LI]$/;
/**
 * Prefix segments that mark another database engine or a database that is not production's
 * (tests, Prisma's shadow database, local development): such names are never derived.
 */
const OTHER_DATABASE_SEGMENTS = new Set([
  "MONGO",
  "MONGODB",
  "MYSQL",
  "MARIADB",
  "SQLITE",
  "CLICKHOUSE",
  "MSSQL",
  "SQLSERVER",
  "ORACLE",
  "COCKROACH",
  "COCKROACHDB",
  "TIMESCALE",
  "NEO4J",
  "CASSANDRA",
  "LIBSQL",
  "TURSO",
  "PLANETSCALE",
  "REDIS",
  "ELASTIC",
  "ELASTICSEARCH",
  "TEST",
  "TESTS",
  "TESTING",
  "SHADOW",
  "DEV",
  "DEVELOPMENT",
  "LOCAL",
  "E2E",
  "CI",
  "STAGING",
]);

/**
 * The service whose connection URL a variable holds, from its name, for the aliases an app reads
 * besides the names the catalog gives (`DATABASE_URL`, `REDIS_URL`) and the variable detection
 * found (`services[].variable`): `DATABASE_URI`, `SQLALCHEMY_DATABASE_URI`, `POSTGRES_URL`,
 * `DB_URL` and `*_DATABASE_URL`/`_URI` hold Postgres; `REDIS_URI`, `*_REDIS_URL`/`_URI`, Celery's
 * broker and result backend hold Redis. Undefined for any other name, for names bundlers expose to
 * browsers (`NEXT_PUBLIC_DATABASE_URL`) and for prefixes naming another engine or a non-production
 * database (`MONGO_DATABASE_URL`, `TEST_DATABASE_URL`). Agents' `design` plans these as `derived` when
 * the service runs on the server, and agents fill them in (and {@link releaseVariables}).
 */
export function serviceUrlKind(name: string): ServiceUrlKind | undefined {
  if (isClientExposedEnvName(name)) return undefined;
  if (POSTGRES_URL_NAME.test(name)) return "postgres";
  if (REDIS_URL_NAME.test(name)) return "redis";
  const prefixed = PREFIXED_URL_NAME.exec(name);
  if (!prefixed) return undefined;
  const segments = (prefixed[1] ?? "").split("_");
  if (segments.some((segment) => OTHER_DATABASE_SEGMENTS.has(segment))) return undefined;
  return prefixed[2] === "DATABASE" ? "postgres" : "redis";
}

/** The running SQL databases (PostgreSQL, MySQL, MariaDB) of `owner`, a plan or components. */
export function sqlDatabases(owner: { readonly services: readonly PlanService[] }): PlanService[] {
  return owner.services.filter(
    (s) => s.enabled && serviceSpec(s.kind).databaseSettings !== undefined,
  );
}

/**
 * The running SQL database whose settings an app reading `DB_HOST` receives: the one that has
 * `DATABASE_URL` as its variable, else the first ({@link sqlDatabases}).
 */
export function splitDatabase(owner: {
  readonly services: readonly PlanService[];
}): PlanService | undefined {
  const sql = sqlDatabases(owner);
  return sql.find((s) => s.variable === "DATABASE_URL") ?? sql[0];
}

/**
 * The database variables of a container that reaches each PostgreSQL `has` accepts directly, with
 * `login`, by the names `app.env` has its address under:
 * - the catalog's names (`DATABASE_URL`) and the app's own detected variable, unless another
 *   service gives `app.env` that name (one service's own `variable` is its alone; else the first
 *   service's);
 * - when the app reads `DB_HOST` and the database is the one whose split settings `app.env` holds
 *   (the SQL database whose variable is `DATABASE_URL`, else the first), the user's and the
 *   password's split names the app reads, and beside a pooler the host's and the port's too;
 * - the app's other derived names for the first PostgreSQL's address ({@link serviceUrlKind}).
 */
function directVariables(
  plan: DeployPlan,
  secret: (service: PlanService, name: string) => string,
  has: (service: PlanService) => boolean,
  login: "owner" | "runtime",
  consumerServer = APP_SERVER,
): Record<string, string> {
  const running = enabledServices(plan);
  const own = new Set(running.flatMap((s) => serviceVariableNames(s)));
  const context = (service: PlanService, secretRef: (name: string) => string): ServiceContext => ({
    plan,
    service,
    secretRef,
    ...(service.variable === undefined ? {} : { variable: service.variable }),
    ...(consumerServer === APP_SERVER ? {} : { consumerServer }),
  });
  const direct = (service: PlanService) =>
    postgresDirect(
      context(service, (name) => secret(service, name)),
      login,
    );
  const given = new Set<string>();
  const variables: Record<string, string> = {};
  for (const service of running) {
    const spec = serviceSpec(service.kind);
    const serviceOwn = new Set(serviceVariableNames(service));
    const urlNames = [
      ...new Set([
        ...Object.keys(
          spec.conventionalVariables(
            context(service, () => ""),
            "",
          ),
        ),
        ...(service.variable !== undefined ? [service.variable] : []),
        ...(service.variables?.url !== undefined ? [service.variables.url] : []),
      ]),
    ].filter(
      (name) =>
        !given.has(name) &&
        !REPLICA_VARIABLES.has(name) &&
        !isClientExposedEnvName(name) &&
        (!own.has(name) || serviceOwn.has(name)),
    );
    for (const name of urlNames) given.add(name);
    for (const name of serviceOwn) given.add(name);
    if (!has(service)) continue;
    const resolved = direct(service);
    for (const name of urlNames) variables[name] = resolved.address;
    // Override explicitly mapped split SQL fields for this service (feature 071).
    const mapped = service.variables;
    if (mapped !== undefined) {
      if (mapped.user !== undefined) variables[mapped.user] = resolved.settings.user;
      if (mapped.password !== undefined) variables[mapped.password] = resolved.settings.password;
      if (postgresPooler(service)) {
        if (mapped.host !== undefined) variables[mapped.host] = resolved.settings.host;
        if (mapped.port !== undefined) variables[mapped.port] = resolved.settings.port;
      }
    }
  }
  const reads = new Set(plan.app.env.map((variable) => variable.name));
  const split = reads.has("DB_HOST") ? splitDatabase(plan) : undefined;
  if (split !== undefined && has(split)) {
    const { settings } = direct(split);
    const names = postgresPooler(split) ? { ...SPLIT_ADDRESS, ...SPLIT_LOGIN } : SPLIT_LOGIN;
    for (const [name, setting] of Object.entries(names)) {
      if (reads.has(name) && !given.has(name)) variables[name] = settings[setting];
    }
  }
  const first = running.find((s) => s.kind === "postgres");
  if (first !== undefined && has(first)) {
    for (const { name, source } of plan.app.env) {
      if (source === "derived" && !given.has(name) && serviceUrlKind(name) === "postgres") {
        variables[name] = direct(first).address;
      }
    }
  }
  return variables;
}

/**
 * The release command's database variables (047): for each PostgreSQL with `logins: separate`, the
 * names `app.env` has its address under ({@link directVariables}), each with the owner's login
 * `app_owner` and `secret`'s `owner-password` on PostgreSQL itself, so the release never logs in as
 * the runtime login nor goes through a pooler. `release.db.env` holds them, which the release reads
 * after `app.env`. Empty without such a PostgreSQL.
 */
export function releaseVariables(
  plan: DeployPlan,
  secret: (service: PlanService, name: string) => string,
): Record<string, string> {
  return directVariables(plan, secret, postgresLogins, "owner");
}

/**
 * The long-running workers' database variables (050): for each PostgreSQL with
 * `pooler: pgbouncer`, the names `app.env` has its address under ({@link directVariables}), each
 * with the runtime login `app_runtime` and `secret`'s `runtime-password` on PostgreSQL itself, so a
 * worker never holds one of the pool's backends for as long as it runs. `worker.db.env` holds
 * them, which the workers read after `app.env`. Empty without such a PostgreSQL.
 */
export function workerVariables(
  plan: DeployPlan,
  secret: (service: PlanService, name: string) => string,
  consumerServer = APP_SERVER,
): Record<string, string> {
  return directVariables(plan, secret, postgresPooler, "runtime", consumerServer);
}
