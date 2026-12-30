/**
 * The managed database and cache of an app on AWS, Azure or Google Cloud, as the services OpsCrew
 * runs elsewhere (issue #540), so the rules that fill a server's variables fill a cloud's too. Their
 * addresses are known only once the infrastructure is there: until then a stand-in holds the place.
 */
import type { ManagedCloudAppServices, ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { serviceSpec, serviceUrlKind } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  MONGODB_REPLICA_SET,
  type PlanService,
  PlanServiceSchema,
  type ProjectFacts,
} from "@opscrew/plan-schema";
import { splitSettingOf } from "./app-env";
import { MANAGED_BUCKET } from "./cloud-bucket";

/** The services' names, which stand for their hosts until the infrastructure is there. */
export const MANAGED_DATABASE = "database";
const MANAGED_CACHE = "cache";

/** Stands for the app's own address until the infrastructure is there. */
export const MANAGED_APP_HOST = "app-address.opscrew.invalid";

type Detected = Pick<ProjectFacts, "services">;

/** What the plugin connects the app to in `target`. */
export function managedAppServices(
  plugin: Pick<ManagedCloudProviderDefinition, "appServices">,
  target: unknown,
): ManagedCloudAppServices {
  return plugin.appServices?.({ target }) ?? {};
}

/** The database and cache of `managed` as plan services, with the variable detection found. */
export function managedPlanServices(
  managed: ManagedCloudAppServices,
  facts: Detected | undefined,
): PlanService[] {
  const service = (
    kind: "postgres" | "mysql" | "mongodb" | "valkey",
    name: string,
    detected: string[],
  ) => {
    const spec = serviceSpec(kind);
    const variable = facts?.services.find((one) => detected.includes(one.kind))?.variable;
    return PlanServiceSchema.parse({
      kind,
      name,
      version: spec.defaultVersion,
      memoryMb: spec.memory.defaultMb,
      options: kind === "valkey" ? { mode: "cache" } : {},
      reason: "The cloud runs it.",
      licence: spec.licence.id,
      ...(variable === undefined ? {} : { variable }),
    });
  };
  return [
    ...(managed.database === undefined
      ? []
      : managed.database.engine === "postgres"
        ? [service("postgres", MANAGED_DATABASE, ["postgres", "supabase"])]
        : managed.database.engine === "mongodb"
          ? [service("mongodb", MANAGED_DATABASE, ["mongodb"])]
          : [service("mysql", MANAGED_DATABASE, ["mysql", "mariadb"])]),
    ...(managed.cache === undefined ? [] : [service("valkey", MANAGED_CACHE, ["redis"])]),
  ];
}

/** Where the cloud's database, cache and bucket are, from the infrastructure's outputs. */
export interface ManagedAddresses {
  /** The name of the bucket for the app's files. */
  bucket?: string;
  database?: {
    host: string;
    port: string;
    name: string;
    user: string;
    /** Cluster master/admin login when distinct from the runtime `user` (e.g. ADR 0037 on Aurora PG). */
    adminUser?: string;
    instance: string;
  };
  cache?: { host: string; port: string; password?: string };
}

/** The addresses among an apply's `outputs`: each only when it is there whole. */
export function managedAddresses(outputs: Readonly<Record<string, unknown>>): ManagedAddresses {
  const text = (name: string) => {
    const value = outputs[name];
    return typeof value === "number"
      ? String(value)
      : typeof value === "string" && value !== ""
        ? value
        : undefined;
  };
  const database = {
    host: text("database_host"),
    port: text("database_port"),
    name: text("database_name"),
    user: text("database_user"),
    instance: text("database_instance"),
  };
  const cache = { host: text("cache_host"), port: text("cache_port") };
  const whole = <T extends Record<string, string | undefined>>(part: T) =>
    Object.values(part).every((value) => value !== undefined)
      ? (part as { [K in keyof T]: string })
      : undefined;
  const [db, redis] = [whole(database), whole(cache)];
  const adminUser = text("database_admin_user");
  const { files } = outputs;
  const bucket =
    typeof files === "object" && files !== null && "bucket" in files ? files.bucket : undefined;
  return {
    ...(typeof bucket === "string" && bucket !== "" ? { bucket } : {}),
    ...(db === undefined
      ? {}
      : { database: { ...db, ...(adminUser === undefined ? {} : { adminUser }) } }),
    ...(redis === undefined ? {} : { cache: redis }),
  };
}

/** What of the app says how its driver connects. */
type DriverFacts = Pick<ProjectFacts, "services"> & {
  readonly languages?: readonly string[];
  readonly envVars?: readonly { readonly name: string }[];
};

/** PostgreSQL drivers that encrypt by themselves where the server can, whatever the app gives them. */
const TLS_BY_ITSELF = [
  ...["psycopg", "psycopg-binary", "psycopg2", "psycopg2-binary", "asyncpg"],
  ...["ext-pdo_pgsql", "ext-pgsql"],
];

/** Those that do as the address in one variable says, or as the app's own code. */
const TLS_BY_ADDRESS = [
  ...["pg", "postgres", "prisma", "@prisma/client"],
  ...["github.com/lib/pq", "github.com/jackc/pgx"],
];

/** The app's drivers for a database of `engine`, by the package it depends on. */
function databaseDrivers(
  engine: "postgres" | "mysql" | "mongodb",
  facts: DriverFacts | undefined,
): string[] {
  const kinds =
    engine === "postgres"
      ? ["postgres"]
      : engine === "mongodb"
        ? ["mongodb"]
        : ["mysql", "mariadb"];
  return (
    (facts?.services ?? [])
      .filter(({ kind }) => kinds.includes(kind))
      .flatMap(({ evidence }) => evidence)
      .flatMap((one) => (one.startsWith("dependency:") ? [one.slice("dependency:".length)] : []))
      // A library that connects through one of the drivers.
      .filter((name) => name !== "sqlalchemy")
  );
}

const usesRuby = (facts: DriverFacts | undefined) => facts?.languages?.includes("ruby") === true;

/**
 * Whether the app's driver connects to the cloud's database with TLS from what OpsCrew gives it:
 * the address in one variable, or the split settings, which say nothing of TLS. False too for a
 * driver OpsCrew doesn't know: the database then also takes connections without TLS.
 */
export function databaseTakesTls(
  engine: "postgres" | "mysql" | "mongodb",
  facts: DriverFacts,
): boolean {
  if (engine === "mongodb") return true;
  const drivers = databaseDrivers(engine, facts);
  const split = (facts.envVars ?? []).some(({ name }) => {
    const setting = splitSettingOf(name);
    return setting?.service === "database" && setting.setting === "host";
  });
  const ruby = usesRuby(facts);
  if (engine === "mysql") return !split && !ruby && drivers.join() === "mysql2";
  // Its two Node drivers read the address each in a way of its own (`databaseTlsQuery`).
  if (!ruby && drivers.includes("pg") && drivers.includes("postgres")) return false;
  return (
    drivers.length > 0 &&
    drivers.every(
      (driver) =>
        TLS_BY_ITSELF.includes(driver) ||
        (ruby && driver === "pg") ||
        (!split && TLS_BY_ADDRESS.includes(driver)),
    )
  );
}

/**
 * What the app's MySQL driver needs to sign in with `caching_sha2_password`, MySQL's own since 8.4,
 * if it can't by itself. The others OpsCrew detects use TLS when the server has it, or ask the
 * server for the key that hides the password.
 */
export function mysqlSignInNote(facts: DriverFacts): string | undefined {
  const drivers = databaseDrivers("mysql", facts);
  // Node's: Ruby's gem is `mysql2`.
  if (drivers.includes("mysql") && !drivers.includes("mysql2")) {
    return "The app's MySQL driver, `mysql`, can't sign in to MySQL 8.4 at all: it doesn't know caching_sha2_password. Use `mysql2` in the app instead, whose API is mostly the same.";
  }
  const python = drivers.filter((name) => name === "pymysql" || name === "aiomysql");
  if (python.length === 0) return undefined;
  const one = python[0] === "pymysql" ? "PyMySQL" : "aiomysql";
  return `${one} signs in to MySQL 8.4 without TLS only with the \`cryptography\` package: add it to the app's requirements if it isn't there.`;
}

/**
 * What a PostgreSQL or MySQL address asks of the app's driver so that it encrypts, without checking
 * the clouds' own certificate authorities: node-postgres reads `sslmode=require` as a check, so it
 * gets `no-verify`, which Prisma takes as well (its engine reads a mode it doesn't know as
 * `prefer`, and its adapter is node-postgres). postgres.js checks at `no-verify` instead, so an app
 * with both gets neither. asyncpg knows neither and encrypts on its own; mysql2 takes its options
 * as JSON. Ruby's `pg` and `mysql2` only share their names with Node's.
 */
export function databaseTlsQuery(
  engine: "postgres" | "mysql" | "mongodb",
  facts: DriverFacts | undefined,
  kind?: "managed" | "ec2-ebs" | "aurora-serverless-v2" | "mongodb-atlas",
): string {
  if (engine === "mongodb") {
    // MongoDB Atlas uses public-CA TLS (`tls=true`, full cert verification).
    // Self-hosted `ec2-ebs-mongodb` uses a per-host self-signed CA stored on the DB host's EBS
    // disk, which ECS Fargate / remote app containers cannot mount directly; matching RDS's
    // `sslmode=no-verify` / `rejectUnauthorized: false` convention, traffic is encrypted in transit
    // inside the private VPC security group with `tls=true&tlsAllowInvalidCertificates=true`.
    //
    // It is a replica set of one member, which knows itself by a name of its own: the app's driver
    // is told not to look for the members' addresses.
    return kind === "mongodb-atlas"
      ? "?authSource=admin&tls=true"
      : `?authSource=admin&replicaSet=${MONGODB_REPLICA_SET}&directConnection=true&tls=true&tlsAllowInvalidCertificates=true`;
  }
  const drivers = databaseDrivers(engine, facts);
  const uses = (name: string) => drivers.includes(name);
  const ruby = usesRuby(facts);
  if (engine === "mysql") {
    return uses("mysql2") && !ruby
      ? `?ssl=${encodeURIComponent(JSON.stringify({ rejectUnauthorized: false }))}`
      : "";
  }
  if (uses("pg") && !ruby) return uses("postgres") ? "" : "?sslmode=no-verify";
  const python = ["psycopg", "psycopg-binary", "psycopg2", "psycopg2-binary"].some(uses);
  return uses("asyncpg") && !python ? "" : "?sslmode=require";
}

/**
 * What an app has to do that reads the host of a cache with TLS and no address: no setting tells its
 * Redis client to use TLS. PHP's clients read it from the host ({@link atManagedAddress}).
 */
export function cacheTlsNote(
  managed: ManagedCloudAppServices,
  facts: Pick<DriverFacts, "languages" | "envVars">,
): string | undefined {
  const names = (facts.envVars ?? []).map(({ name }) => name);
  if (
    managed.cache?.tls !== true ||
    !names.includes("REDIS_HOST") ||
    names.some((name) => serviceUrlKind(name) === "redis") ||
    facts.languages?.includes("php") === true
  ) {
    return undefined;
  }
  return "The cache takes only connections with TLS, and the app reads its host from REDIS_HOST, which says nothing of TLS: turn TLS on in the app's Redis client, or read the whole address from REDIS_URL.";
}

/** What {@link atManagedAddress} reads beside the addresses. */
export interface ManagedAddressRules {
  managed: ManagedCloudAppServices;
  facts?: Pick<ProjectFacts, "services" | "languages">;
}

const URL_PARTS = /^([a-z][a-z0-9+.-]*):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?#]+)(?::\d+)?/i;

/**
 * `value` of the variable `name` with the stand-ins replaced by where the database, the cache, the
 * bucket and the app are; `undefined` while the one it needs isn't known, and `null` for a password that the
 * cloud's cache doesn't have.
 */
export function atManagedAddress(
  name: string,
  value: string,
  at: ManagedAddresses & { appUrl?: string },
  rules: ManagedAddressRules,
): string | null | undefined {
  if (value.includes(MANAGED_APP_HOST)) {
    if (at.appUrl === undefined) return undefined;
    const { origin, hostname } = new URL(at.appUrl);
    return value
      .replaceAll(`http://${MANAGED_APP_HOST}`, origin)
      .replaceAll(MANAGED_APP_HOST, hostname);
  }
  if (value === MANAGED_BUCKET) return at.bucket;
  const { database, cache } = at;
  const url = URL_PARTS.exec(value);
  const [, scheme = "", , password = "", host] = url ?? [];
  const tls = rules.managed.cache?.tls === true;
  if (host === MANAGED_DATABASE && rules.managed.database !== undefined) {
    if (database === undefined) return undefined;
    const dbMeta = rules.managed.database;
    const path = `/${encodeURIComponent(database.name)}`;
    if (dbMeta.engine === "mongodb" && (dbMeta.kind === "mongodb-atlas" || database.port === "0")) {
      if (dbMeta.iamAuth === true) {
        return `mongodb+srv://${database.host}${path}?authMechanism=MONGODB-AWS&authSource=%24external&tls=true`;
      }
      const user = encodeURIComponent(database.user);
      return `mongodb+srv://${user}:${password}@${database.host}${path}?authSource=admin&tls=true`;
    }
    const user = encodeURIComponent(database.user);
    const query = databaseTlsQuery(dbMeta.engine, rules.facts, dbMeta.kind);
    return `${scheme}://${user}:${password}@${database.host}:${database.port}${path}${query}`;
  }
  if (host === MANAGED_CACHE && rules.managed.cache !== undefined) {
    if (cache === undefined) return undefined;
    const login = cache.password === undefined ? "" : `:${encodeURIComponent(cache.password)}@`;
    // The database's number, which a job library's own address may name.
    const rest = value.slice(url?.[0].length ?? 0);
    return `${tls ? "rediss" : "redis"}://${login}${cache.host}:${cache.port}${rest}`;
  }
  const split = splitSettingOf(name);
  if (split === undefined) return value;
  if (split.service === "database" && rules.managed.database !== undefined) {
    if (database === undefined) return undefined;
    return { ...database, database: database.name, password: value }[split.setting];
  }
  if (split.service === "redis" && rules.managed.cache !== undefined) {
    if (cache === undefined) return undefined;
    if (split.setting === "password") return cache.password ?? null;
    // PHP's Redis clients read TLS from the host; other languages' have no setting for it here.
    const php = rules.facts?.languages.includes("php") === true;
    return split.setting === "host" ? `${tls && php ? "tls://" : ""}${cache.host}` : cache.port;
  }
  return value;
}

/** `plan` with the cloud's database and cache as the services its variables are filled from. */
export function withManagedServices(plan: DeployPlan, services: PlanService[]): DeployPlan {
  return services.length === 0 ? plan : { ...plan, services };
}
