/**
 * App-specific environment variable mapping for OpsCrew-managed services (`services[].variables`,
 * feature 071 / issue #238): allows any managed database, cache, or backing service in `plan.yaml`
 * or `opscrew.yaml` (`DeclaredApp`) to populate app-specific variable names (such as
 * `WORDPRESS_DB_HOST`, `DB_POSTGRESDB_PASSWORD`, `KC_DB_URL`, or `BULL_REDIS_HOST`) alongside the
 * catalog's conventional names.
 */
import { z } from "zod";
import { EnvVarNameSchema, type SelfHostedServiceKind } from "./enums";

/** All supported connection fields in `services[].variables`. */
export const SERVICE_VARIABLE_FIELDS = [
  "url",
  "host",
  "port",
  "database",
  "user",
  "password",
  "replicaUrl",
  "replicaHost",
  "replicaPort",
] as const;

export type ServiceVariableField = (typeof SERVICE_VARIABLE_FIELDS)[number];

/** Fields whose values never hold a password or credentialed URL. */
export const PUBLIC_SERVICE_VARIABLE_FIELDS: ReadonlySet<ServiceVariableField> = new Set([
  "host",
  "port",
  "database",
  "user",
  "replicaHost",
  "replicaPort",
]);

/** Bundler prefixes whose values are inlined into public browser bundles (never allowed for service vars). */
const CLIENT_EXPOSED_PREFIXES = [
  "NEXT_PUBLIC_",
  "VITE_",
  "REACT_APP_",
  "NUXT_PUBLIC_",
  "PUBLIC_",
  "EXPO_PUBLIC_",
  "GATSBY_",
  "SVELTEKIT_PUBLIC_",
  "ASTRO_PUBLIC_",
] as const;

function isClientExposedName(name: string): boolean {
  const upper = name.toUpperCase();
  return CLIENT_EXPOSED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function reservedReason(name: string): string | undefined {
  const upper = name.toUpperCase();
  if (upper === "PORT") return 'is reserved for the app\'s listening port ("PORT")';
  if (upper.startsWith("OPSCREW_")) return 'starts with "OPSCREW_", which OpsCrew reserves';
  if (upper.startsWith("COMPOSE_")) return 'starts with "COMPOSE_", which Docker Compose reserves';
  return undefined;
}

/** Validated target environment variable name for a mapped service setting. */
const ServiceMappedVarNameSchema = EnvVarNameSchema.superRefine((name, ctx) => {
  if (isClientExposedName(name)) {
    ctx.addIssue({
      code: "custom",
      message: `must not use a client-exposed bundler prefix (${name}): service connection settings stay server-side only`,
    });
    return;
  }
  const reserved = reservedReason(name);
  if (reserved !== undefined) {
    ctx.addIssue({
      code: "custom",
      message: `${reserved}; choose an app-specific variable name`,
    });
  }
});

/**
 * App-specific environment variable names mapped from a managed service's connection settings
 * (`services[].variables`, feature 071). Every field is optional, at least one must be given, and
 * target names must be distinct within a service and across enabled services.
 */
export const ServiceVariablesSchema = z
  .strictObject({
    /** Full connection URL (e.g. `KC_DB_URL`, `N8N_DB_URL`, `BULL_REDIS_URL`). */
    url: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's full connection URL (secret).",
    ),
    /** Hostname or private network address (e.g. `WORDPRESS_DB_HOST`, `DB_POSTGRESDB_HOST`). */
    host: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's host (SQL and Redis-protocol services).",
    ),
    /** TCP port number as a string (e.g. `DB_POSTGRESDB_PORT`, `BULL_REDIS_PORT`). */
    port: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's port (SQL and Redis-protocol services).",
    ),
    /** Database name (SQL databases only: PostgreSQL, MySQL, MariaDB). */
    database: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the SQL database name (postgres, mysql, mariadb).",
    ),
    /** Login username (SQL databases only: PostgreSQL, MySQL, MariaDB). */
    user: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the SQL database username (postgres, mysql, mariadb).",
    ),
    /** Login password (SQL databases and Redis-protocol services; always secret). */
    password: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's password (secret; SQL and Redis-protocol services).",
    ),
    /** Read replica connection URL (`postgres` with `replica` only; always secret). */
    replicaUrl: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving a PostgreSQL standby replica's connection URL (secret; postgres only).",
    ),
    /** Read replica host (`postgres` with `replica` only). */
    replicaHost: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving a PostgreSQL standby replica's host (postgres only).",
    ),
    /** Read replica port (`postgres` with `replica` only). */
    replicaPort: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving a PostgreSQL standby replica's port (postgres only).",
    ),
  })
  .superRefine((vars, ctx) => {
    const entries = serviceVariableEntries({ variables: vars });
    if (entries.length === 0) {
      ctx.addIssue({
        code: "custom",
        message:
          "must map at least one variable name (url, host, port, database, user, password, replicaUrl, replicaHost, or replicaPort)",
      });
      return;
    }
    const seen = new Map<string, ServiceVariableField>();
    for (const [field, name] of entries) {
      const prior = seen.get(name);
      if (prior !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `"${name}" is already mapped from "${prior}" on the same service; give each setting its own variable name`,
        });
      } else {
        seen.set(name, field);
      }
    }
  });
export type ServiceVariables = z.output<typeof ServiceVariablesSchema>;

const SQL_FIELDS: readonly ServiceVariableField[] = [
  "url",
  "host",
  "port",
  "database",
  "user",
  "password",
];

const POSTGRES_FIELDS: readonly ServiceVariableField[] = [
  ...SQL_FIELDS,
  "replicaUrl",
  "replicaHost",
  "replicaPort",
];

const REDIS_FIELDS: readonly ServiceVariableField[] = ["url", "host", "port", "password"];

const URL_ONLY_FIELDS: readonly ServiceVariableField[] = ["url"];

/** The `services[].variables` keys supported by `kind`. */
export function allowedServiceVariableFields(
  kind: SelfHostedServiceKind,
): readonly ServiceVariableField[] {
  if (kind === "postgres") return POSTGRES_FIELDS;
  if (kind === "mysql" || kind === "mariadb") return SQL_FIELDS;
  if (kind === "valkey" || kind === "redis" || kind === "dragonfly") return REDIS_FIELDS;
  return URL_ONLY_FIELDS;
}

/** Returns defined `[field, envVarName]` pairs from `service.variables`, in canonical field order. */
export function serviceVariableEntries(service: {
  readonly variables?: ServiceVariables | undefined;
}): Array<[ServiceVariableField, string]> {
  const vars = service.variables;
  if (vars === undefined) return [];
  const out: Array<[ServiceVariableField, string]> = [];
  for (const field of SERVICE_VARIABLE_FIELDS) {
    const name = vars[field];
    if (name !== undefined) out.push([field, name]);
  }
  return out;
}

/** Returns all explicit variable names declared on `service` (`variable` + all `variables.*`). */
export function serviceVariableNames(service: {
  readonly variable?: string | undefined;
  readonly variables?: ServiceVariables | undefined;
}): string[] {
  const names = new Set<string>();
  if (service.variable !== undefined) names.add(service.variable);
  for (const [, name] of serviceVariableEntries(service)) names.add(name);
  return [...names];
}

/** Returns the set of non-secret mapped variable names across all enabled services in `owner`. */
export function publicServiceVariableNames(owner: {
  readonly services: ReadonlyArray<{
    readonly enabled?: boolean | undefined;
    readonly variables?: ServiceVariables | undefined;
  }>;
}): Set<string> {
  const out = new Set<string>();
  for (const service of owner.services) {
    if (service.enabled === false) continue;
    for (const [field, name] of serviceVariableEntries(service)) {
      if (PUBLIC_SERVICE_VARIABLE_FIELDS.has(field)) out.add(name);
    }
  }
  return out;
}

/** Validates that every key in `variables` is supported for `kind`. */
export function checkServiceEntryVariables(
  kind: SelfHostedServiceKind,
  variables: ServiceVariables | undefined,
  ctx: z.RefinementCtx,
  basePath: readonly (string | number)[] = ["variables"],
): void {
  if (variables === undefined) return;
  const allowed = new Set(allowedServiceVariableFields(kind));
  for (const [field] of serviceVariableEntries({ variables })) {
    if (!allowed.has(field)) {
      ctx.addIssue({
        code: "custom",
        path: [...basePath, field],
        message: `is not supported for service kind "${kind}" (supported fields: ${[...allowed].join(", ")})`,
      });
    }
  }
}

/**
 * Validates that no two enabled services map the same environment variable name (across `variable`
 * and `variables.*`), and that a service's own `variable` does not collide with a non-`url` field
 * in its own `variables`.
 */
export function checkServiceVariablesUnique(
  services: ReadonlyArray<{
    readonly name?: string | undefined;
    readonly kind: SelfHostedServiceKind;
    readonly enabled?: boolean | undefined;
    readonly variable?: string | undefined;
    readonly variables?: ServiceVariables | undefined;
  }>,
  ctx: z.RefinementCtx,
): void {
  const taken = new Map<string, { service: string; index: number }>();
  for (const [i, service] of services.entries()) {
    if (service.enabled === false) continue;
    const label = service.name ?? service.kind;
    if (service.variable !== undefined) {
      const prior = taken.get(service.variable);
      if (prior !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["services", i, "variable"],
          message: `"${service.variable}" already gets a value from service ${prior.service}; give each service its own variable`,
        });
      } else {
        taken.set(service.variable, { service: label, index: i });
      }
    }
    for (const [field, envName] of serviceVariableEntries(service)) {
      // Allow service.variable === service.variables.url on the SAME service (both mean the same URL).
      if (field === "url" && service.variable === envName) continue;
      if (service.variable === envName) {
        ctx.addIssue({
          code: "custom",
          path: ["services", i, "variables", field],
          message: `"${envName}" is already this service's URL variable; choose a different name for "${field}"`,
        });
        continue;
      }
      const prior = taken.get(envName);
      if (prior !== undefined && prior.index !== i) {
        ctx.addIssue({
          code: "custom",
          path: ["services", i, "variables", field],
          message: `"${envName}" is already mapped by service ${prior.service}; give each service its own variable name`,
        });
      } else {
        taken.set(envName, { service: label, index: i });
      }
    }
  }
}
