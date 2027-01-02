/**
 * App-specific environment variable mapping for OpsCrew-managed databases and caches
 * (`services[].variables`, feature 071 / issue #238): allows any managed SQL database or
 * Redis-protocol service in `opscrew/plan.yaml` or `opscrew/declared.yaml` (`DeclaredApp`) to
 * populate app-specific variable names (such as `WORDPRESS_DB_HOST`, `DB_POSTGRESDB_PASSWORD`,
 * `KC_DB_URL_HOST`, or `QUEUE_BULL_REDIS_HOST`) alongside the catalog's conventional names.
 */
import { z } from "zod";
import {
  EnvVarNameSchema,
  isClientExposedEnvName,
  REDIS_PROTOCOL_KINDS,
  RESERVED_PREFIXES,
  type SelfHostedServiceKind,
} from "./enums";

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
const PUBLIC_SERVICE_VARIABLE_FIELDS: ReadonlySet<ServiceVariableField> = new Set([
  "host",
  "port",
  "database",
  "user",
  "replicaHost",
  "replicaPort",
]);

function reservedReason(name: string): string | undefined {
  const upper = name.toUpperCase();
  if (upper === "PORT") return 'is reserved for the app\'s listening port ("PORT")';
  const hit = RESERVED_PREFIXES.find(({ prefix }) => upper.startsWith(prefix));
  return hit === undefined ? undefined : `starts with "${hit.prefix}", which ${hit.reason}`;
}

/** Validated target environment variable name for a mapped service setting. */
const ServiceMappedVarNameSchema = EnvVarNameSchema.superRefine((name, ctx) => {
  if (isClientExposedEnvName(name.toUpperCase())) {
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
 * App-specific environment variable names mapped from a managed database or cache's connection
 * settings (`services[].variables`, feature 071). Every field is optional, at least one must be
 * given, and target names must be distinct within a service and across enabled services.
 */
export const ServiceVariablesSchema = z
  .strictObject({
    /** Full connection URL (e.g. `ANALYTICS_DB_URL`, `BULL_REDIS_URL`). */
    url: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's full connection URL (secret; SQL and Redis-protocol services).",
    ),
    /** Hostname or private network address (e.g. `WORDPRESS_DB_HOST`, `DB_POSTGRESDB_HOST`, `KC_DB_URL_HOST`). */
    host: ServiceMappedVarNameSchema.optional().describe(
      "Variable name receiving the service's host (SQL and Redis-protocol services).",
    ),
    /** TCP port number as a string (e.g. `DB_POSTGRESDB_PORT`, `KC_DB_URL_PORT`, `QUEUE_BULL_REDIS_PORT`). */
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
const REDIS_KINDS: ReadonlySet<string> = new Set(REDIS_PROTOCOL_KINDS);

/** The `services[].variables` keys supported by `kind` (SQL and Redis-protocol services only). */
export function allowedServiceVariableFields(
  kind: SelfHostedServiceKind,
): readonly ServiceVariableField[] {
  if (kind === "postgres") return POSTGRES_FIELDS;
  if (kind === "mysql" || kind === "mariadb") return SQL_FIELDS;
  if (REDIS_KINDS.has(kind)) return REDIS_FIELDS;
  return [];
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

/** The fields only a PostgreSQL's standby has a value for (`services[].replica`). */
const REPLICA_FIELDS: ReadonlySet<ServiceVariableField> = new Set([
  "replicaUrl",
  "replicaHost",
  "replicaPort",
]);

/** A service as {@link mappedServiceVariables} reads it. */
type MappingService = {
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly replica?: unknown;
  readonly variables?: ServiceVariables | undefined;
};

/** The service and the field of its `variables` that give a variable its value. */
export interface MappedServiceVariable {
  service: string;
  field: ServiceVariableField;
  /** True when the value holds a password: the URLs and the password itself. */
  secret: boolean;
}

/**
 * The names the running services' `variables` fill, each with its service and field. A mapped
 * replica field counts only once the service has its standby: until then nothing fills the name.
 */
export function mappedServiceVariables(
  services: readonly MappingService[],
): Map<string, MappedServiceVariable> {
  const mapped = new Map<string, MappedServiceVariable>();
  for (const service of services) {
    if (service.enabled === false) continue;
    for (const [field, name] of serviceVariableEntries(service)) {
      if (REPLICA_FIELDS.has(field) && service.replica === undefined) continue;
      if (mapped.has(name)) continue;
      const secret = !PUBLIC_SERVICE_VARIABLE_FIELDS.has(field);
      mapped.set(name, { service: service.name, field, secret });
    }
  }
  return mapped;
}

/**
 * `env` with each of the user's entries a running service's `variables` names made `derived`: the
 * mapping owns the name (#803). Such an entry only says the app reads it (detection lists what
 * `.env.example` and the code name), so the service's value is the one the app gets. It stays
 * secret, and becomes so for a value that holds a password. `env` itself without one.
 */
export function withServiceOwnedNames<
  V extends { name: string; secret: boolean; source: "user" | "generated" | "derived" },
>(env: V[], services: readonly MappingService[]): V[] {
  const mapped = mappedServiceVariables(services);
  if (!env.some(({ name, source }) => source === "user" && mapped.has(name))) return env;
  return env.map((variable) => {
    const by = variable.source === "user" ? mapped.get(variable.name) : undefined;
    if (by === undefined) return variable;
    return { name: variable.name, secret: variable.secret || by.secret, source: "derived" } as V;
  });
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

/**
 * Returns the set of non-secret mapped variable names across all enabled services in `owner`. A
 * name whose `app.env` entry is still the user's (a replica field's, before there is a standby) is
 * not one: its value is theirs, secret or not.
 */
export function publicServiceVariableNames(owner: {
  readonly app?: {
    readonly env: ReadonlyArray<{ readonly name: string; readonly source: string }>;
  };
  readonly services: ReadonlyArray<{
    readonly enabled?: boolean | undefined;
    readonly variables?: ServiceVariables | undefined;
  }>;
}): Set<string> {
  const out = new Set<string>();
  const own = new Set(
    owner.app?.env.filter(({ source }) => source === "user").map(({ name }) => name),
  );
  for (const service of owner.services) {
    if (service.enabled === false) continue;
    for (const [field, name] of serviceVariableEntries(service)) {
      if (PUBLIC_SERVICE_VARIABLE_FIELDS.has(field) && !own.has(name)) out.add(name);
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
  const supported = allowedServiceVariableFields(kind);
  if (supported.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: [...basePath],
      message: `is supported only for SQL databases (postgres, mysql, mariadb) and Redis-protocol services (${REDIS_PROTOCOL_KINDS.join(", ")}), not "${kind}"`,
    });
    return;
  }
  const allowed = new Set(supported);
  for (const [field] of serviceVariableEntries({ variables })) {
    if (!allowed.has(field)) {
      ctx.addIssue({
        code: "custom",
        path: [...basePath, field],
        message: `is not supported for service kind "${kind}" (supported fields: ${supported.join(", ")})`,
      });
    }
  }
}

/**
 * Validates that no two enabled services map the same environment variable name (across `variable`
 * and `variables.*`), and that a service's own `variable` does not collide with any field in its
 * own `variables` but `url`, which holds the same address.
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
      if (service.variable === envName) {
        if (field === "url") continue;
        ctx.addIssue({
          code: "custom",
          path: ["services", i, "variables", field],
          message: `"${envName}" is already this service's variable; choose a different name for "${field}"`,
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
