/**
 * The managed database and cache of a Google Cloud app (issue #540): which ones OpsCrew makes and
 * connects the app to, and the infrastructure outputs with their addresses.
 */
import type { ManagedCloudAppServices } from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { GcpProviderError } from "./connector";
import { GCP_MACHINE_TYPES, GCP_UNIT_RATES_USD, regionalUsd } from "./pricing";

/** The user OpsCrew makes through Cloud SQL's API, never in the infrastructure files. */
export const GCP_DATABASE_USER = "opscrew";

/** The cache OpsCrew makes. */
const GCP_CACHE_SERVICE = "memorystore-valkey";

const ENGINES: Readonly<Record<string, "postgres" | "mysql">> = {
  "cloud-sql-postgres": "postgres",
  "cloud-sql-mysql": "mysql",
};

/** What was priced and never made: each with what the user does instead. */
const NOT_MADE: Readonly<Record<string, string>> = {
  queues: "Give the app the address of a queue you have, as one of its variables.",
};

/** The sizes OpsCrew has a price for. */
const DATABASE_TIERS: readonly unknown[] = ["db-f1-micro", "db-custom-1-3840"];
const CACHE_NODES: readonly unknown[] = ["SHARED_CORE_NANO", "STANDARD_SMALL"];

type Config = Readonly<Record<string, string | number | boolean>>;

/** A database's monthly price; Google has no shared-core one with a standby. */
export function gcpDatabaseMonthlyUsd(config: Config, region: string): number {
  const ha = config.regionalHa === true;
  const base =
    config.tier === "db-f1-micro" && !ha
      ? GCP_UNIT_RATES_USD.cloudSqlMicroMonthly
      : GCP_UNIT_RATES_USD.cloudSqlDedicatedSingleMonthly;
  const more = typeof config.diskGb === "number" ? Math.max(0, config.diskGb - 10) : 0;
  return regionalUsd(
    (base + more * GCP_UNIT_RATES_USD.cloudSqlDiskGbMonthly) * (ha ? 2 : 1),
    region,
  );
}

/**
 * What one instance of `tier` costs a month, without a standby; undefined for a size that OpsCrew
 * has no price for.
 */
export function gcpDatabaseServerUsd(
  tier: string,
  diskGb: number,
  region: string,
): number | undefined {
  return DATABASE_TIERS.includes(tier)
    ? gcpDatabaseMonthlyUsd({ tier, diskGb }, region)
    : undefined;
}

/** The disk in GB that Cloud SQL makes the database with; a shared core takes less. */
export function gcpDatabaseDiskGb(target: Pick<GcpTarget, "components">): number {
  const { diskGb = 10, tier, regionalHa } = target.components.database?.config ?? {};
  const most = (tier ?? "db-f1-micro") === "db-f1-micro" && regionalHa !== true ? 3054 : 65_536;
  if (typeof diskGb === "number" && Number.isInteger(diskGb) && diskGb >= 10 && diskGb <= most) {
    return diskGb;
  }
  throw new GcpProviderError(
    "INVALID_INPUT",
    `database.diskGb is ${JSON.stringify(diskGb)}, and it can only be a whole number from 10 to ${most}, in GB.`,
  );
}

/** A cache's monthly price: its node and its replicas. */
export function gcpCacheMonthlyUsd(config: Config, region: string): number {
  const node =
    config.nodeType === "STANDARD_SMALL"
      ? GCP_UNIT_RATES_USD.memorystoreValkeySmallMonthly
      : GCP_UNIT_RATES_USD.memorystoreValkeyNanoMonthly;
  return regionalUsd(node * (1 + Number(config.replicaCount ?? 0)), region);
}

/**
 * Stops a target with a database, cache or server that OpsCrew doesn't make on Google Cloud, or
 * has no price for.
 * @throws GcpProviderError `INVALID_INPUT`.
 */
export function requireGcpAppServices(target: GcpTarget): void {
  const { database, cache, compute } = target.components;
  const unknown = [
    database !== undefined && ENGINES[database.service] === undefined
      ? `${database.service} as the database`
      : "",
    cache !== undefined && cache.service !== GCP_CACHE_SERVICE
      ? `${cache.service} as the cache`
      : "",
    ...Object.keys(NOT_MADE).flatMap((name) => {
      const part = target.components[name];
      return part === undefined ? [] : [`${part.service} for ${name}`];
    }),
  ].filter((text) => text !== "");
  if (unknown.length > 0) {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `The plan names ${unknown.join(" and ")}, which OpsCrew doesn't set up on Google Cloud: it makes Cloud SQL for PostgreSQL or MySQL (${Object.keys(ENGINES).join(", ")}) and Memorystore for Valkey (${GCP_CACHE_SERVICE}).`,
      {
        hint: "Run `opscrew design` again: it picks from what OpsCrew sets up. If the app uses one you already have, remove it from target.components in opscrew/plan.yaml and give the app its address.",
      },
    );
  }
  const { requireTls } = database?.config ?? {};
  if (requireTls !== undefined && typeof requireTls !== "boolean") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `database.requireTls is ${JSON.stringify(requireTls)}, and it can only be true or false.`,
    );
  }
  gcpDatabaseDiskGb(target);
  for (const [size, sizes, set] of [
    [database?.config.tier, DATABASE_TIERS, "database.tier"],
    [cache?.config.nodeType, CACHE_NODES, "cache.nodeType"],
    [
      target.compute === "compute-engine" ? compute?.config.machineType : undefined,
      GCP_MACHINE_TYPES,
      "compute.machineType",
    ],
  ] as const) {
    if (size === undefined || (sizes as readonly unknown[]).includes(size)) continue;
    throw new GcpProviderError(
      "INVALID_INPUT",
      `OpsCrew has no price for ${String(size)}, so it doesn't plan one.`,
      { hint: `Set ${set} to ${sizes.join(" or ")}.` },
    );
  }
}

/**
 * The database and cache OpsCrew connects the app to. A database the user opened to the internet
 * isn't on the app's network, so its address stays the user's to give.
 */
export function gcpAppServices(
  target: Pick<GcpTarget, "components" | "guardrails">,
): ManagedCloudAppServices {
  const { database, cache } = target.components;
  const engine = ENGINES[database?.service ?? ""];
  return {
    ...(engine === undefined || target.guardrails.privateDatabase === false
      ? {}
      : { database: { engine } }),
    // Google signs the cache's certificate with the instance's own authority, which the usual Redis
    // clients refuse, so the app reaches it without TLS, on its private network alone.
    ...(cache?.service === GCP_CACHE_SERVICE ? { cache: { tls: false } } : {}),
  };
}

/** Their addresses, and what OpsCrew does after the apply, as HCL outputs; none is secret. */
export function gcpAppServiceOutputs(target: Pick<GcpTarget, "components" | "guardrails">): string {
  const { database, cache } = gcpAppServices(target);
  const output = (name: string, value: string) => `\noutput "${name}" {\n  value = ${value}\n}\n`;
  return [
    ...(database === undefined
      ? []
      : [
          output("database_host", "google_sql_database_instance.app.private_ip_address"),
          output("database_port", database.engine === "mysql" ? "3306" : "5432"),
          output("database_name", "google_sql_database.app.name"),
          output("database_user", `"${GCP_DATABASE_USER}"`),
          output("database_instance", "google_sql_database_instance.app.name"),
          `
# Not done by this apply: OpsCrew does it right after, so no password is ever in the state.
output "opscrew_after_apply" {
  value = "OpsCrew makes the database user ${GCP_DATABASE_USER} on \${google_sql_database_instance.app.name}, sets a password of its own for it, and writes the app's settings to Secret Manager."
}
`,
        ]),
    ...(cache === undefined
      ? []
      : [
          `
locals {
  cache_addresses = [
    for connection in try(google_memorystore_instance.cache.endpoints[0].connections, []) :
    connection.psc_auto_connection[0].ip_address
    if connection.psc_auto_connection[0].connection_type == "CONNECTION_TYPE_PRIMARY"
  ]
}
`,
          output("cache_host", "try(local.cache_addresses[0], null)"),
          output("cache_port", "6379"),
        ]),
  ].join("");
}
