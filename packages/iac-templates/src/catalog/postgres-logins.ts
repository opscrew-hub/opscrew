/**
 * PostgreSQL's two logins for the app (feature 047, ADR 0037). `app_owner` owns the database `app`,
 * its schemas and everything the migrations create, and only the release command logs in as it.
 * `app_runtime`, for the web, the workers and cron, may only read and write data. The image's
 * superuser `app` keeps OpsCrew's administration. It never runs the app's own code: the setup
 * only reads the catalogs and changes owners and rights, and a load restores the app's objects
 * and rows as `app_owner` ({@link loginsLoad}), which gives `app_runtime` back what it had made.
 *
 * Each script is sh for the database's own image, with fixed names. No password is in an argument:
 * psql binds them with `\getenv` from its environment, the owner's login reads its password from
 * the container's environment, and the SQL reaches psql on a pipe from the shell's own `printf`.
 * The scripts that log in over TCP (`host`) need the superuser's `PGPASSWORD` from their caller,
 * as the snapshots' commands export it; the others use the container's socket, which the image
 * trusts.
 */
import {
  POSTGRES_LOGGING_OFF,
  POSTGRES_NO_TRANSACTION_LIMIT,
  POSTGRES_SESSION,
} from "@opscrew/core";
import type { PostgresExtension } from "@opscrew/plan-schema";
import { shellQuote } from "../runtime/services";
import { extensionsAvailable, extensionsInstall, SESSION_OPTIONS } from "./postgres-extensions";

/** The login that owns the app's database and schema: the release command's. */
export const POSTGRES_OWNER = "app_owner";
/** The login with data rights only: the web's, the workers', cron's and a preview's seed's. */
export const POSTGRES_RUNTIME = "app_runtime";
/** The database container's variable with {@link POSTGRES_OWNER}'s password. */
export const OWNER_PASSWORD_ENV = "OPSCREW_OWNER_PASSWORD";
/** The database container's variable with {@link POSTGRES_RUNTIME}'s password. */
export const RUNTIME_PASSWORD_ENV = "OPSCREW_RUNTIME_PASSWORD";

/** One of the two logins. */
export type PostgresLogin = typeof POSTGRES_OWNER | typeof POSTGRES_RUNTIME;

const OWNER = POSTGRES_OWNER;
const RUNTIME = POSTGRES_RUNTIME;
/** The image's superuser and the app's database, as the catalog starts PostgreSQL. */
const SUPERUSER = "app";
const DATABASE = "app";

const ATTRIBUTES = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS";

/** The app's schemas: every one but the system's (names starting with `pg_` are reserved for it). */
const APP_SCHEMA = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";

/** No member of an extension: those stay the superuser's, who alone may own most of them. */
function notInExtension(catalog: string, oid: string): string {
  return `NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
}

/**
 * `ALTER <statement> … OWNER TO app_owner` for each object of `catalog` (as `o`) in the app's
 * schemas that the superuser owns, outside the extensions: `name` gives the object's name for it.
 */
function moves(
  statement: string,
  catalog: string,
  owner: string,
  namespace: string,
  name: string,
  more = "",
): string[] {
  return [
    `SELECT format('ALTER ${statement} %s OWNER TO ${OWNER}', ${name})`,
    `  FROM ${catalog} o JOIN pg_namespace n ON n.oid = o.${namespace}`,
    `  WHERE o.${owner} = '${SUPERUSER}'::regrole AND ${APP_SCHEMA} AND ${notInExtension(catalog, "o.oid")}${more}`,
  ];
}

/** An operator class's or family's name for `ALTER`: `schema.name USING method`. */
function usingMethod(name: string, method: string): string {
  return `format('%I.%I USING %I', n.nspname, o.${name}, (SELECT a.amname FROM pg_am a WHERE a.oid = o.${method}))`;
}

/**
 * One `ALTER … OWNER TO app_owner` for each of the app's schemas and objects the superuser owns
 * (research R4): `REASSIGN OWNED` can't take objects from the bootstrap superuser, which owns the
 * system catalogs. The schemas include `public`, which PostgreSQL 15 gives `pg_database_owner`.
 * Every extension's objects stay as they are, its own schema too (PostGIS's `topology`).
 *
 * A sequence of a column (serial, identity) moves with its table, and a table's row type and every
 * array type with their own type. A range's multirange moves with its range from PostgreSQL 17,
 * which refuses it alone; 16 moves it only alone.
 */
const MOVES = [
  `SELECT format('ALTER SCHEMA %I OWNER TO ${OWNER}', n.nspname) FROM pg_namespace n`,
  `  WHERE n.nspowner IN ('${SUPERUSER}'::regrole, 'pg_database_owner'::regrole) AND ${APP_SCHEMA}`,
  `  AND ${notInExtension("pg_namespace", "n.oid")}`,
  "  AND (n.nspname = 'public' OR NOT EXISTS (SELECT FROM pg_extension e JOIN pg_available_extension_versions v ON v.name = e.extname AND v.version = e.extversion WHERE e.extnamespace = n.oid AND v.schema = n.nspname))",
  "UNION ALL",
  `SELECT format('ALTER %s %s OWNER TO ${OWNER}', CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, c.oid::regclass)`,
  "  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
  `  WHERE c.relowner = '${SUPERUSER}'::regrole AND ${APP_SCHEMA} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
  "  AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND (d.deptype = 'e' OR c.relkind = 'S' AND d.deptype IN ('a', 'i')))",
  ...[
    moves("ROUTINE", "pg_proc", "proowner", "pronamespace", "o.oid::regprocedure"),
    moves(
      "TYPE",
      "pg_type",
      "typowner",
      "typnamespace",
      "o.oid::regtype",
      " AND o.typtype IN ('c', 'd', 'e', 'm', 'r')" +
        " AND (o.typtype <> 'c' OR (SELECT c.relkind FROM pg_class c WHERE c.oid = o.typrelid) = 'c')" +
        " AND (o.typtype <> 'm' OR current_setting('server_version_num')::int < 170000)",
    ),
    moves("COLLATION", "pg_collation", "collowner", "collnamespace", "o.oid::regcollation"),
    moves(
      "STATISTICS",
      "pg_statistic_ext",
      "stxowner",
      "stxnamespace",
      "format('%I.%I', n.nspname, o.stxname)",
    ),
    moves(
      "TEXT SEARCH CONFIGURATION",
      "pg_ts_config",
      "cfgowner",
      "cfgnamespace",
      "o.oid::regconfig",
    ),
    moves(
      "TEXT SEARCH DICTIONARY",
      "pg_ts_dict",
      "dictowner",
      "dictnamespace",
      "o.oid::regdictionary",
    ),
    moves("OPERATOR", "pg_operator", "oprowner", "oprnamespace", "o.oid::regoperator"),
    moves(
      "OPERATOR CLASS",
      "pg_opclass",
      "opcowner",
      "opcnamespace",
      usingMethod("opcname", "opcmethod"),
    ),
    moves(
      "OPERATOR FAMILY",
      "pg_opfamily",
      "opfowner",
      "opfnamespace",
      usingMethod("opfname", "opfmethod"),
    ),
  ].flatMap((branch) => ["UNION ALL", ...branch]),
  "UNION ALL",
  `SELECT format('ALTER LARGE OBJECT %s OWNER TO ${OWNER}', l.oid)`,
  `  FROM pg_largeobject_metadata l WHERE l.lomowner = '${SUPERUSER}'::regrole`,
];

/**
 * The runtime login's rights on what the owner owns: `USAGE` on its schemas, data rights on its
 * tables and views, `USAGE, SELECT` on its sequences (a column's too) and `SELECT, UPDATE` on its
 * large objects. PostgreSQL before 18 has no default privileges for large objects; those the
 * runtime login makes are its own.
 */
const RUNTIME_RIGHTS = [
  `SELECT format('GRANT USAGE ON SCHEMA %I TO ${RUNTIME}', n.nspname) FROM pg_namespace n`,
  `  WHERE n.nspowner = '${OWNER}'::regrole AND ${APP_SCHEMA}`,
  "UNION ALL",
  `SELECT CASE c.relkind WHEN 'S' THEN format('GRANT USAGE, SELECT ON SEQUENCE %s TO ${RUNTIME}', c.oid::regclass)`,
  `  ELSE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO ${RUNTIME}', c.oid::regclass) END`,
  "  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
  `  WHERE c.relowner = '${OWNER}'::regrole AND ${APP_SCHEMA} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')`,
  "UNION ALL",
  `SELECT format('GRANT SELECT, UPDATE ON LARGE OBJECT %s TO ${RUNTIME}', l.oid)`,
  `  FROM pg_largeobject_metadata l WHERE l.lomowner = '${OWNER}'::regrole`,
];

/** What {@link LEND_MEMBERSHIP} gives, in the catalog; no row when one of the logins is missing. */
const LENT_MEMBERSHIP = `SELECT FROM pg_auth_members m WHERE m.roleid = to_regrole('${RUNTIME}') AND m.member = to_regrole('${OWNER}')`;

/**
 * The database's connection limit while the owner login restores: one that keeps nobody out, and
 * that only a load sets. Before and after that it is 0. So a load that was cut off leaves one of the
 * two, whatever the dump holds.
 */
const LOADING_LIMIT = 2147483646;
/** Whether a load left its limit, in the catalog. */
const LOADING = `EXISTS (SELECT FROM pg_database d WHERE d.datname = '${DATABASE}' AND d.datconnlimit IN (0, ${LOADING_LIMIT}))`;

/** Shown for a load that never ended; names the service only. */
function cutOff(service: string): string {
  return `A restore of PostgreSQL ${service} was cut off before it ended, so its data may be incomplete. Run the restore again, then deploy again.`;
}

/** The setup's refusal of a database a load was cut off in ({@link LOADING}). */
function wholeDatabase(service: string): string[] {
  return [
    "DO $$",
    "BEGIN",
    `  IF ${LOADING} THEN RAISE EXCEPTION '${cutOff(service)}'; END IF;`,
    "END $$;",
  ];
}

/**
 * The setup's step 1 (data-model.md): each login created when missing, its password read from the
 * environment then only, so a rotation stays the only change of an existing one's. An existing
 * login with any other right stops the transaction with a message naming `service`. So does what a
 * load lent and never took back, with a message of its own ({@link cutOff}): the data may be half
 * loaded and only another load puts it right.
 */
function roles(service: string): string[] {
  const create = (login: string, variable: string, env: string) => [
    `\\if :create_${variable}`,
    `\\getenv ${variable}_password ${env}`,
    `CREATE ROLE ${login} ${ATTRIBUTES} PASSWORD :'${variable}_password';`,
    "\\endif",
  ];
  return [
    ...POSTGRES_LOGGING_OFF,
    "DO $$",
    "DECLARE",
    "  taken text;",
    `  cut_off boolean := EXISTS (${LENT_MEMBERSHIP});`,
    "BEGIN",
    `  SELECT r.rolname INTO taken FROM pg_roles r WHERE r.rolname IN ('${OWNER}', '${RUNTIME}')`,
    `    AND (NOT r.rolcanlogin OR r.rolsuper OR r.rolinherit AND NOT (cut_off AND r.rolname = '${OWNER}') OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls`,
    `      OR EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid AND NOT (cut_off AND r.rolname = '${OWNER}' AND m.roleid = to_regrole('${RUNTIME}'))))`,
    "    ORDER BY r.rolname LIMIT 1;",
    "  IF taken IS NOT NULL THEN",
    `    RAISE EXCEPTION 'The role % already exists in ${service} with other rights than OpsCrew gives it. Drop or rename it, then deploy again.', taken;`,
    "  END IF;",
    "  IF cut_off THEN",
    `    RAISE EXCEPTION '${cutOff(service)}';`,
    "  END IF;",
    "END $$;",
    `SELECT NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${OWNER}') AS create_owner,`,
    `  NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RUNTIME}') AS create_runtime \\gset`,
    ...create(OWNER, "owner", OWNER_PASSWORD_ENV),
    ...create(RUNTIME, "runtime", RUNTIME_PASSWORD_ENV),
  ];
}

/**
 * The refusal of a database with event triggers, naming `service`: a trigger's function runs as
 * whoever changes the database, so the superuser's setup would run code the owner may change.
 */
function eventTriggers(service: string): string {
  return `PostgreSQL ${service} has event triggers, and separate logins cannot run safely with them: OpsCrew changes the database as the superuser, which would run their code. Remove them with DROP EVENT TRIGGER, then try again.`;
}

/** The database's event triggers refused, in a transaction, before anything changes. */
function noEventTriggers(service: string): string[] {
  return [
    "DO $$",
    "BEGIN",
    `  IF EXISTS (SELECT FROM pg_event_trigger) THEN RAISE EXCEPTION '${eventTriggers(service).replaceAll("'", "''")}'; END IF;`,
    "END $$;",
  ];
}

/** Step 2: the database, then every schema and object the superuser owns, moved to the owner. */
const OWNERS = [`ALTER DATABASE ${DATABASE} OWNER TO ${OWNER};`, ...MOVES, "\\gexec"];

/**
 * Safe non-superuser grants for `postgis_topology` (T4509): PostGIS keeps its `topology` schema
 * and catalog tables (`topology.topology`, `topology.layer`, `topology.topology_id_seq`) owned by
 * the superuser, never granting `CREATE` on `topology`. `app_owner` owns the database (so it can
 * create/drop per-topology schemas via `topology.CreateTopology()` and `DropTopology()`, and its
 * global default privileges automatically grant `app_runtime` access to those schemas) and receives
 * catalog DML + sequence usage. `app_runtime` receives `USAGE` on `topology` and read-only `SELECT`
 * on the two catalog tables so it can query and write rows via `topology.toTopoGeom()` without any
 * schema or topology-catalog DDL rights. Guarded on `postgis_topology` being installed.
 */
const TOPOLOGY_GRANTS = [
  "DO $$",
  "BEGIN",
  "  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'postgis_topology') THEN",
  `    GRANT USAGE ON SCHEMA topology TO ${OWNER};`,
  `    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE topology.topology, topology.layer TO ${OWNER};`,
  `    GRANT USAGE, SELECT ON SEQUENCE topology.topology_id_seq TO ${OWNER};`,
  `    GRANT USAGE ON SCHEMA topology TO ${RUNTIME};`,
  `    GRANT SELECT ON TABLE topology.topology, topology.layer TO ${RUNTIME};`,
  "  END IF;",
  "END $$;",
];

/**
 * The setup's steps 2 to 5, the grants part (data-model.md), which needs no password:
 * - the owners ({@link OWNERS});
 * - `postgis_topology` catalog grants when installed ({@link TOPOLOGY_GRANTS});
 * - what `PUBLIC` loses. `CONNECT` stays with `PUBLIC`: without a schema's `USAGE` a login reads
 *   nothing, and the devices' and the monitoring logins connect through it (research R6). So the
 *   runtime login may also connect to the `postgres` database and make temporary tables there,
 *   which is left as it is: none of the app's data is there;
 * - the runtime login's rights on what exists ({@link RUNTIME_RIGHTS}), only while the owner has
 *   no default privileges yet: a new database, the switch of an existing one, or the load of a
 *   dump from before it. Later setups and loads leave them as they are, so a migration that
 *   narrows them stays narrowed;
 * - through the owner's global default privileges, its data rights on whatever the owner creates
 *   later (a new schema too).
 */
const GRANTS = [
  ...OWNERS,
  ...TOPOLOGY_GRANTS,
  `REVOKE TEMPORARY ON DATABASE ${DATABASE} FROM PUBLIC;`,
  "REVOKE ALL ON SCHEMA public FROM PUBLIC;",
  `SELECT NOT EXISTS (SELECT FROM pg_default_acl d WHERE d.defaclrole = '${OWNER}'::regrole) AS first_grants \\gset`,
  "\\if :first_grants",
  ...RUNTIME_RIGHTS,
  "\\gexec",
  "\\endif",
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${RUNTIME};`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT USAGE, SELECT ON SEQUENCES TO ${RUNTIME};`,
  `ALTER DEFAULT PRIVILEGES FOR ROLE ${OWNER} GRANT USAGE ON SCHEMAS TO ${RUNTIME};`,
];

/**
 * Whether no load was cut off ({@link LOADING}) and steps 1, 2, 3 and 5 hold (and {@link TOPOLOGY_GRANTS} when `postgis_topology` is
 * installed): `t` or `f`. Step 4's rights on the app's own objects are given once, and the app's
 * migrations may narrow them. Each role and `topology` object is looked up with `to_reg*`, which
 * gives NULL rather than an error before setup or when `postgis_topology` is absent.
 */
const CHECK = [
  "SELECT (",
  `  NOT ${LOADING}`,
  `  AND (SELECT count(*) FROM pg_roles r WHERE r.rolname IN ('${OWNER}', '${RUNTIME}') AND r.rolcanlogin`,
  "    AND NOT (r.rolsuper OR r.rolinherit OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)",
  "    AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid)) = 2",
  `  AND (SELECT d.datdba FROM pg_database d WHERE d.datname = '${DATABASE}') = to_regrole('${OWNER}')`,
  `  AND (SELECT n.nspowner FROM pg_namespace n WHERE n.nspname = 'public') = to_regrole('${OWNER}')`,
  "  AND NOT EXISTS (",
  ...MOVES.map((line) => `    ${line}`),
  "  )",
  `  AND NOT has_database_privilege('public', '${DATABASE}', 'TEMPORARY')`,
  "  AND NOT has_schema_privilege('public', 'public', 'USAGE, CREATE')",
  "  AND (SELECT count(*) FROM pg_default_acl d, aclexplode(d.defaclacl) a",
  `    WHERE d.defaclrole = to_regrole('${OWNER}') AND d.defaclnamespace = 0 AND a.grantee = to_regrole('${RUNTIME}')`,
  "    AND (d.defaclobjtype, a.privilege_type) IN (('r', 'SELECT'), ('r', 'INSERT'), ('r', 'UPDATE'),",
  "      ('r', 'DELETE'), ('S', 'USAGE'), ('S', 'SELECT'), ('n', 'USAGE'))) = 7",
  "  AND CASE WHEN EXISTS (SELECT FROM pg_extension WHERE extname = 'postgis_topology') THEN (",
  `    has_schema_privilege(to_regrole('${OWNER}'), to_regnamespace('topology'), 'USAGE')`,
  `    AND NOT has_schema_privilege(to_regrole('${OWNER}'), to_regnamespace('topology'), 'CREATE')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology'), 'SELECT')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology'), 'INSERT')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology'), 'UPDATE')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology'), 'DELETE')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.layer'), 'SELECT')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.layer'), 'INSERT')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.layer'), 'UPDATE')`,
  `    AND has_table_privilege(to_regrole('${OWNER}'), to_regclass('topology.layer'), 'DELETE')`,
  `    AND has_sequence_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology_id_seq'), 'USAGE')`,
  `    AND has_sequence_privilege(to_regrole('${OWNER}'), to_regclass('topology.topology_id_seq'), 'SELECT')`,
  `    AND has_schema_privilege(to_regrole('${RUNTIME}'), to_regnamespace('topology'), 'USAGE')`,
  `    AND NOT has_schema_privilege(to_regrole('${RUNTIME}'), to_regnamespace('topology'), 'CREATE')`,
  `    AND has_table_privilege(to_regrole('${RUNTIME}'), to_regclass('topology.topology'), 'SELECT')`,
  `    AND NOT has_table_privilege(to_regrole('${RUNTIME}'), to_regclass('topology.topology'), 'INSERT, UPDATE, DELETE')`,
  `    AND has_table_privilege(to_regrole('${RUNTIME}'), to_regclass('topology.layer'), 'SELECT')`,
  `    AND NOT has_table_privilege(to_regrole('${RUNTIME}'), to_regclass('topology.layer'), 'INSERT, UPDATE, DELETE')`,
  "  ) ELSE TRUE END",
  ") IS TRUE;",
];

/**
 * psql as the superuser on `database`, stopping at the first error: over the container's socket,
 * or over TCP to `host`, with {@link SESSION_OPTIONS}.
 */
function psql(database: string, host?: string, flags = ""): string {
  const to = host === undefined ? "" : ` -h ${host}`;
  return `${SESSION_OPTIONS} psql -X -q -v ON_ERROR_STOP=1${flags}${to} -U ${SUPERUSER} -d ${database}`;
}

/** `sql` on psql's stdin: `printf` is the shell's own, so the text is in no process's arguments. */
function piped(sql: readonly string[], database: string, host?: string, flags = ""): string {
  return `printf '%s\\n' ${shellQuote(sql.join("\n"))} | ${psql(database, host, flags)}`;
}

/** {@link piped} on the app's database, whose own settings may limit a transaction's length. */
function unlimited(sql: readonly string[], host?: string, flags = ""): string {
  return piped([POSTGRES_NO_TRANSACTION_LIMIT, ...sql], DATABASE, host, flags);
}

/** `lines` in one transaction, with only `pg_catalog` searched (the app's owner owns `public`). */
function transaction(lines: readonly string[]): string[] {
  return ["BEGIN;", "SET LOCAL search_path = pg_catalog;", ...lines, "COMMIT;"];
}

/**
 * The setup step's run (sh in the database's container, over its socket): data-model.md's steps 1
 * to 5 in one transaction, after the refusals of event triggers and of a database a load was cut off
 * in, so a failure changes nothing.
 * Running it again changes nothing either. `service` is the database's service, named in the
 * refusals.
 */
export function loginsSetup(service: string): string {
  return unlimited(
    transaction([
      ...noEventTriggers(service),
      ...wholeDatabase(service),
      ...roles(service),
      ...GRANTS,
    ]),
  );
}

/**
 * The grants part alone (steps 2 to 5), in one transaction: the end of {@link loginsLoad}, which
 * every load of a dump runs whole. Over TCP to `host`, or the container's socket without it.
 */
export function loginsGrants(host?: string): string {
  return piped(transaction(GRANTS), DATABASE, host);
}

/**
 * The setup step's check: exits 0 only when steps 1, 2, 3 and 5 hold, which costs a normal deploy
 * one query. Over TCP to `host`, or the container's socket without it.
 */
export function loginsCheck(host?: string): string {
  return `[ "$(${unlimited(["SET search_path = pg_catalog;", ...CHECK], host, " -At")})" = t ]`;
}

/**
 * A rotation's `begin` for `login` (sh in the database's container, with `OPSCREW_NEW` in the
 * exec's environment): its password set to the new value, skipped when that value already logs in.
 * The image trusts every login from 127.0.0.1, so that check goes to the container's own address.
 */
export function loginPassword(login: PostgresLogin): string {
  const change = [
    "BEGIN;",
    ...POSTGRES_LOGGING_OFF,
    "\\getenv password OPSCREW_NEW",
    `ALTER ROLE ${login} PASSWORD :'password';`,
    "COMMIT;",
  ];
  return `PGPASSWORD="$OPSCREW_NEW" psql -X -q -w -h "$HOSTNAME" -U ${login} -d ${DATABASE} -c 'SELECT 1' > /dev/null 2>&1 || ${unlimited(change)}`;
}

/** The login of each variable with a password in the database's environment. */
const LOGIN_OF: Readonly<Record<string, string>> = {
  POSTGRES_PASSWORD: SUPERUSER,
  [OWNER_PASSWORD_ENV]: OWNER,
  [RUNTIME_PASSWORD_ENV]: RUNTIME,
};

/**
 * The passwords of `variables` changed over TCP to `host`, in one transaction: wherever it stops,
 * the database has all the old ones or all the new ones. Sh with the database's own client, and each
 * password in its environment as `FROM_<variable>` and `TO_<variable>`, the superuser's always. That
 * one logs in with the new password first, so a second run changes nothing. Only `SET_<variable>`
 * goes over the network, what PostgreSQL keeps of the new one ({@link scramVerifier}): a login
 * sends no password either.
 */
export function networkPasswords(host: string, variables: readonly string[]): string {
  const look = (login: string, variable: string) =>
    `PGPASSWORD="$${variable}" psql -X -q -w -h ${host} -U ${login} -d ${DATABASE} -c 'SELECT 1' > /dev/null`;
  const change = transaction([
    ...POSTGRES_LOGGING_OFF,
    ...variables.flatMap((name) => [
      `\\getenv password SET_${name}`,
      `ALTER ROLE ${LOGIN_OF[name]} PASSWORD :'password';`,
    ]),
  ]);
  return [
    "export PGCONNECT_TIMEOUT=10",
    `if ${look(SUPERUSER, "TO_POSTGRES_PASSWORD")} 2>&1; then export PGPASSWORD="$TO_POSTGRES_PASSWORD"`,
    `elif ${look(SUPERUSER, "FROM_POSTGRES_PASSWORD")}; then export PGPASSWORD="$FROM_POSTGRES_PASSWORD"`,
    `else echo "OpsCrew: ${host} takes neither the old nor the new password: another rotation may have changed it. Its answer is above, and nothing was changed in it." >&2; exit 1; fi`,
    `${unlimited(change, host)} || { echo "OpsCrew: ${host} kept its old passwords; the reason is above." >&2; exit 1; }`,
    ...variables.map(
      (name) =>
        `${look(LOGIN_OF[name] as string, `TO_${name}`)} || { echo "OpsCrew: ${host} has the new passwords, but ${LOGIN_OF[name]} can't log in with its own; the reason is above." >&2; exit 1; }`,
    ),
  ].join("\n");
}

/** Where a load runs, and whether its container can make the logins. */
export interface LoginsLoad {
  /** Explicitly abort on the first error in a verified image upgrade or new-host restore. */
  strict?: boolean;
  /**
   * The database's host, reached over TCP: as the superuser with `PGPASSWORD` from the caller, and
   * as the owner with its password from this container's environment.
   */
  host: string;
  /**
   * The superuser's `pg_dump -Fc` of the database, as a shell word. `/dev/stdin` is kept in the
   * load's own folder first, since the load reads the dump several times.
   */
  file: string;
  /**
   * Whether the logins are made first, with the passwords from this container's environment (the
   * database's own container, or a copy of it); otherwise they must exist already.
   */
  setup: boolean;
  /**
   * The extensions the plan configures for the database (045, `options.extensions`), which the
   * load keeps whether or not the dump holds them (T4508): it checks the image offers them before
   * anything is made or dropped, and installs them as the superuser into the new database before
   * its owners move. None by default: the load restores only the dump's own extensions.
   */
  extensions?: readonly PostgresExtension[];
  /**
   * The dump is of a managed cloud's database (104), whose rights name logins of that cloud: they
   * are left out, those on the database itself too, and the logins get theirs as from a dump without
   * any. The owners, the settings and the connection limit come as from any dump.
   */
  foreign?: boolean;
}

/** Shown when a load finds no logins and may not make them; names the service only. */
function missingLogins(host: string): string {
  return `PostgreSQL ${host} has no logins ${OWNER} and ${RUNTIME}, so OpsCrew loaded nothing into it. Deploy the app there first, which creates them, then try again.`;
}

/** An extended regular expression for the dump's table-of-contents lines of the kinds `kinds`. */
export function entries(kinds: string): string {
  return `'^[0-9]+; [0-9]+ [0-9]+ (${kinds}) '`;
}

/**
 * What the superuser restores first: the schemas, which extensions may live in, the extensions, and
 * the comments on both (a comment runs no code; an extension's own schema, such as PostGIS's
 * `topology`, stays the superuser's, so its comment can't be the owner's to restore).
 */
export const FIRST = "SCHEMA|EXTENSION|COMMENT - EXTENSION|COMMENT - SCHEMA";
/** What the superuser restores last: the rights, which run no code. */
export const LAST = "ACL|DEFAULT ACL";

/**
 * The extensions' own tables and sequences, whose rows or values a dump keeps, as `pg_restore -l`
 * lists them after the entry's ID and OIDs: `TABLE DATA <schema> <table> <owner>` or
 * `SEQUENCE SET <schema> <sequence> <owner>` (for example PostGIS's `topology.topology_id_seq`).
 */
const EXTENSION_TABLES = [
  "SET search_path = pg_catalog;",
  "SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE SET ' ELSE 'TABLE DATA ' END",
  "    || n.nspname || ' ' || c.relname || ' ' || pg_get_userbyid(c.relowner)",
  "  FROM pg_extension e CROSS JOIN LATERAL unnest(e.extconfig) AS x(oid)",
  "  JOIN pg_class c ON c.oid = x.oid JOIN pg_namespace n ON n.oid = c.relnamespace;",
];

/**
 * The end of a table-of-contents line of an object of the runtime login's. The owner is always the
 * line's last word, whatever the object's name holds: `pg_restore -l` gives each entry one line,
 * with a name's line breaks as spaces, and only a superuser names the logins. The name itself is
 * never read: a list gives `pg_restore` its entries by their IDs.
 */
export const RUNTIME_ENTRY = ` ${RUNTIME}$`;

/** The table-of-contents lines of the runtime login's own schemas. */
export const RUNTIME_SCHEMAS = `'^[0-9]+; [0-9]+ [0-9]+ SCHEMA .*${RUNTIME_ENTRY}'`;

/** The app's schemas the runtime login doesn't own. */
const OTHERS_SCHEMAS = `FROM pg_namespace n WHERE n.nspowner <> '${RUNTIME}'::regrole AND ${APP_SCHEMA}`;

/** Those schemas for {@link CREATE_IN}: the OID and the name, line breaks as in the dump's list. */
const NAMED_SCHEMAS = [
  "SET search_path = pg_catalog;",
  `SELECT n.oid || ' ' || translate(n.nspname, E'\\r\\n', '  ') ${OTHERS_SCHEMAS};`,
];

/**
 * The OIDs of those schemas that a table-of-contents line of the runtime login's names, for psql's
 * `create_in`, or 0 for none. Nothing in such a line says where the schema's name ends, so another
 * schema named like a part of it counts too.
 */
const CREATE_IN = [
  `awk 'FILENAME == ARGV[1] { at = index($0, " "); names[substr($0, 1, at - 1)] = " " substr($0, at + 1) " "; next }`,
  `/${RUNTIME_ENTRY}/ { for (oid in names) if (index($0, names[oid])) { found = found "," oid; delete names[oid] } }`,
  `END { print found == "" ? 0 : substr(found, 2) }' "$d/schema-names" "$d/toc"`,
].join("\n");

/**
 * The login that restores the runtime login's objects ({@link RUNS}): made by the load, with a
 * password only the load knows, and dropped by it. It is a member of the runtime login and nothing
 * else, so a function called meanwhile has the runtime login's rights, also after a `RESET ROLE`. The runtime login itself stays out, and the app with it.
 */
export const LOADER = `${RUNTIME}_load`;
/** The load's own variable with {@link LOADER}'s password: 32 hexadecimal characters. */
export const LOADER_PASSWORD_ENV = "OPSCREW_LOAD_PASSWORD";
export const LOADER_PASSWORD = [
  `${LOADER_PASSWORD_ENV}="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')"`,
  `[ "\${#${LOADER_PASSWORD_ENV}}" = 32 ]`,
  `export ${LOADER_PASSWORD_ENV}`,
].join(" && ");

/** {@link LOADER} dropped, with whatever a function made as it in the app's database. */
const DROP_LOADER = [`DROP OWNED BY ${LOADER};`, `DROP ROLE ${LOADER};`];
/**
 * What a function made as {@link LOADER} in a database of {@link OPEN_TO_ALL}, dropped first when the
 * login is there: with a large object of its own left it couldn't be dropped, by this load or a later one.
 */
const DISOWN_LOADER = `DO $$ BEGIN IF to_regrole('${LOADER}') IS NOT NULL THEN DROP OWNED BY ${LOADER}; END IF; END $$;`;

/** The databases besides the app's that PostgreSQL makes and every login may connect to. */
const OPEN_TO_ALL = ["template1", "postgres"];

/** The owner login made a member of the runtime login, so it may take its role. */
const LEND_MEMBERSHIP = [
  "SET LOCAL client_min_messages = warning;",
  `GRANT ${RUNTIME} TO ${OWNER};`,
];

/**
 * Before a dump with objects of the runtime login's is restored: {@link LOADER}, and what PostgreSQL
 * asks of a login that isn't a superuser. The runtime login gets `CREATE` where its objects are, and
 * the owner login becomes a member of it, with its rights, for what a dump gives no owner (a cast of
 * its type, a large object's bytes) and for its materialized views and settings. Only the owner
 * login, {@link LOADER} and the superuser can connect to the database meanwhile, so that comes first
 * and is undone last ({@link OPENED}). PostgreSQL 15 has no `INHERIT` option on a membership, so the role's own setting
 * changes, which a new membership takes over from 16 on.
 */
const LEND = [
  ...POSTGRES_LOGGING_OFF,
  `REVOKE CONNECT ON DATABASE ${DATABASE} FROM PUBLIC;`,
  `\\getenv load_password ${LOADER_PASSWORD_ENV}`,
  `CREATE ROLE ${LOADER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS IN ROLE ${RUNTIME} PASSWORD :'load_password';`,
  `GRANT CONNECT ON DATABASE ${DATABASE} TO ${LOADER};`,
  `ALTER ROLE ${OWNER} INHERIT;`,
  ...LEND_MEMBERSHIP,
  `GRANT CREATE ON DATABASE ${DATABASE} TO ${RUNTIME};`,
  `SELECT format('GRANT USAGE ON SCHEMA %I TO ${RUNTIME}', n.nspname) ${OTHERS_SCHEMAS}`,
  "UNION ALL",
  `SELECT format('GRANT CREATE ON SCHEMA %I TO ${RUNTIME}', n.nspname) ${OTHERS_SCHEMAS} AND n.oid IN (:create_in)`,
  "\\gexec",
];

/** After the app's objects are restored and before the dump's rights: {@link LEND}'s taken back. */
const TAKE_BACK_RIGHTS = [
  `REVOKE CREATE ON DATABASE ${DATABASE} FROM ${RUNTIME};`,
  `SELECT format('REVOKE USAGE, CREATE ON SCHEMA %I FROM ${RUNTIME}', n.nspname) ${OTHERS_SCHEMAS}`,
  "\\gexec",
];

/** The membership of {@link LEND} taken back. */
const TAKE_BACK_MEMBERSHIP = [`REVOKE ${RUNTIME} FROM ${OWNER}`, `ALTER ROLE ${OWNER} NOINHERIT`];

/**
 * The membership a load left when it was cut off (its container stopped), taken back before
 * {@link roles} looks at the logins, which would refuse it.
 */
const LEFT_MEMBERSHIP = [
  "DO $$",
  "BEGIN",
  `  IF EXISTS (${LENT_MEMBERSHIP}) THEN`,
  ...TAKE_BACK_MEMBERSHIP.map((sql) => `    ${sql};`),
  "  END IF;",
  "END $$;",
];

/**
 * The app's list cut into runs, which `pg_restore` restores one after the other in the dump's order,
 * as `run.<number>.<owner|runtime>`. A `runtime` run logs in as {@link LOADER}, with the runtime
 * login's role: everything of that login's, since PostgreSQL calls its functions while it restores
 * rows, checks, an aggregate's first value or a partition's bound. An `owner` run logs in as the
 * owner login: the rest, a table the superuser made by hand too, and what a dump gives no owner.
 *
 * Two lists wait until the dump's rights are back:
 * - `references`: the runtime login's references, since one to a table of the owner's needs the
 *   rights the owner gave it there, and the comments on constraints, which may be on one of these;
 * - `refresh`: the materialized views' rows, each filled with its owner's rights.
 */
export const RUNS = [
  `awk -v d="$d" '/^;/ { next }`,
  `/^[0-9]+; [0-9]+ [0-9]+ MATERIALIZED VIEW DATA / { print > (d "/refresh"); next }`,
  `{ kind = ($0 ~ /${RUNTIME_ENTRY}/) ? "runtime" : "owner" }`,
  `kind == "runtime" && /^[0-9]+; [0-9]+ [0-9]+ (FK CONSTRAINT |COMMENT .* CONSTRAINT )/ { print > (d "/references"); next }`,
  `kind != now { if (run != "") close(run); now = kind; run = sprintf("%s/run.%06d.%s", d, ++n, now) }`,
  `{ print > run }' "$d/owner"`,
].join("\n");

/**
 * The dump's table-of-contents lines that are (`rows`) or aren't an extension's table's rows, each
 * compared whole without its ID and OIDs, owner included: the owner login's table named like one
 * (`cfg trap` beside `cfg`) never matches, and it can't own anything as the superuser.
 */
function extensionRows(rows: boolean): string {
  return `awk 'FILENAME == ARGV[1] { t[$0]; next } { e = $0; sub(/^[^ ]+ [^ ]+ [^ ]+ /, "", e) } (e in t) == ${rows ? 1 : 0}' "$d/extension-tables" "$d/toc"`;
}

/**
 * Before the dump's rights on the database itself: the rights of a new database, which the dump's
 * entry changes. Nobody but a superuser connects until {@link OPENED}.
 */
const NEW_RIGHTS = [
  `ALTER DATABASE ${DATABASE} CONNECTION LIMIT 0;`,
  `REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC, ${RUNTIME};`,
  `GRANT CONNECT, TEMPORARY ON DATABASE ${DATABASE} TO PUBLIC;`,
];

/**
 * The end: what the setup takes from `PUBLIC`, also when the dump is from before it, and the dump's
 * connection limit (psql's `limit`), which lets the app in. It runs on the `postgres` database: the
 * settings of the app's own would change this session.
 */
const OPENED = [
  `REVOKE TEMPORARY ON DATABASE ${DATABASE} FROM PUBLIC;`,
  `ALTER DATABASE ${DATABASE} CONNECTION LIMIT :limit;`,
];

/**
 * What a load that was cut off ({@link loginsLoad}) left besides the database it loaded, which is
 * gone by now: {@link LOADER}, and the owner login's membership. Running it again changes nothing.
 */
export function loginsLoadLeft(host: string): string {
  return [
    ...OPEN_TO_ALL.map((database) => `${psql(database, host)} -c ${shellQuote(DISOWN_LOADER)}`),
    piped(transaction(LEFT_MEMBERSHIP), "postgres", host),
    `${psql("postgres", host)} -c "SET client_min_messages = warning" -c "DROP ROLE IF EXISTS ${LOADER}"`,
  ].join(" && ");
}

/** The rights that name only `PUBLIC` and the two logins, which every server with them can give. */
const OWN_RIGHTS = `^(GRANT|REVOKE) [A-Z, ]+ ON DATABASE ${DATABASE} (TO|FROM) (PUBLIC|${OWNER}|${RUNTIME})( WITH GRANT OPTION)?;$`;

/** How a message names a setting whose name holds other characters than PostgreSQL's own. */
const ODD_NAME = "one with an unusual name";

/**
 * The rights, the settings and the connection limit out of what `pg_restore --create` writes for the
 * database. The runtime login may choose a setting's value, line breaks included, so only a
 * statement that starts and ends outside quotes counts. A statement's first line says what it is,
 * and each line goes to its file at once. A value can have several megabytes, on one line too, and
 * each `substr` copies its text: so a line is looked through in short parts, without the pairs of
 * quotes, which change nothing about what is quoted (PostgreSQL writes a quote inside quoted text
 * twice). Its bytes are taken as they are, whatever their encoding.
 * - `session`: the encoding, and what a backslash means, of all the text the dump holds. psql needs
 *   both before it reads any statement of the others;
 * - `rights` ({@link OWN_RIGHTS}) and `other-rights`: the statements;
 * - `setting.<number>.<owner|runtime|other>`: one statement each, by the login that may run it, with
 *   the setting's name and whose it is in `<file>.name`. PostgreSQL's own names hold only the
 *   characters looked for here. A setting of the runtime login's asks for the loan (`own`);
 * - `limit`, or `no-limit` for 0, which would keep the app out.
 */
const DATABASE_PARTS = [
  `LC_ALL=C awk -v d="$d" -v q="'" 'quote == "" && /^--/ { next }`,
  `{ one = quote == ""; if (one) file = ""; size = length($0)`,
  `for (from = 1; from <= size; from += 4096) { rest = substr($0, from, 4096); gsub(q q, "", rest); gsub(/""/, "", rest)`,
  `while (1) { if (quote == "") { at = match(rest, "[\\"" q "]"); if (at) quote = substr(rest, at, 1) } else { at = index(rest, quote); if (at) quote = "" }`,
  `if (!at) break; rest = substr(rest, at + 1) } } }`,
  // A statement's later line.
  `!one { if (file != "") { print >> file; if (quote == "") close(file) } next }`,
  `quote == "" && !/;$/ { next }`,
  `/^SET (client_encoding|standard_conforming_strings) = [^;]+;$/ { print > (d "/session"); next }`,
  `/^(GRANT|REVOKE) [A-Z, ]+ ON DATABASE ${DATABASE} (TO|FROM) / { file = d (/${OWN_RIGHTS}/ ? "/rights" : "/other-rights"); print >> file; if (quote == "") close(file); next }`,
  `/^ALTER DATABASE ${DATABASE} CONNECTION LIMIT = [0-9]+;$/ { gsub(/[^0-9]/, ""); print > (d ($0 + 0 == 0 ? "/no-limit" : "/limit")); next }`,
  `{ rest = $0`,
  `if (sub(/^ALTER DATABASE ${DATABASE} SET /, "", rest)) { by = "owner"; whose = "every login" }`,
  `else if (sub(/^ALTER ROLE ${OWNER} IN DATABASE ${DATABASE} SET /, "", rest)) { by = "owner"; whose = "${OWNER}" }`,
  `else if (sub(/^ALTER ROLE ${RUNTIME} IN DATABASE ${DATABASE} SET /, "", rest)) { by = "runtime"; whose = "${RUNTIME}"; printf "" > (d "/own") }`,
  `else if (/^ALTER ROLE /) { by = "other"; whose = "another login"; if (!sub(/^ALTER ROLE ([^" ]+|"([^"]|"")*") IN DATABASE ${DATABASE} SET /, "", rest)) rest = "" }`,
  "else next",
  `name = substr(rest, 1, index(rest, " TO ") - 1); gsub(/"/, "", name)`,
  `if (name !~ /^[A-Za-z_][A-Za-z0-9_.$]*$/) name = "${ODD_NAME}"`,
  `file = sprintf("%s/setting.%06d.%s", d, ++n, by); print name " (" whose ")" > (file ".name"); close(file ".name")`,
  `print >> file; if (quote == "") close(file) }' "$d/database-text"`,
].join("\n");

/** How each message of a load about what it left out starts, before the service and what that is. */
const LEFT_OUT = "OpsCrew left out of the database in PostgreSQL";

/** Shown when the other logins' rights can't be given, such as in a drill's copy; names no login. */
function otherRights(host: string): string {
  return `${LEFT_OUT} ${host}: rights on the database itself of a login other than ${OWNER} and ${RUNTIME}, most likely because that login is not there. If you need it, create it and grant it its rights on the database again.`;
}

/**
 * The other logins' rights, one by one: psql goes on after one that fails, so a login that isn't
 * there costs only its own. What PostgreSQL refused is in `refused`.
 */
function giveOtherRights(host: string): string {
  return `cat "$d/session" "$d/other-rights" | PGOPTIONS='${POSTGRES_SESSION} -c client_min_messages=error' psql -X -q -h ${host} -U ${SUPERUSER} -d ${DATABASE} > /dev/null 2> "$d/refused"`;
}

/** Shown for a connection limit of 0. */
function noLimit(host: string): string {
  return `${LEFT_OUT} ${host}: the connection limit of 0, which would keep the app out. The database has no limit now.`;
}

/** Shown for the settings that can't be given, each as {@link DATABASE_PARTS} names it. */
function leftSettings(host: string, names: string): string {
  return `${LEFT_OUT} ${host}: the settings ${names}. They belong to a login other than ${OWNER} and ${RUNTIME}, or PostgreSQL did not let these two make them. If the app needs them, make them again as the superuser.`;
}

/**
 * An extended regular expression for the whole of any of the three messages, with only the service
 * and the settings' names its own: a line that quotes the app's data doesn't pass for one.
 */
export const LOGINS_LOAD_NOTE = (() => {
  const host = "[A-Za-z0-9.-]+";
  const setting = `([A-Za-z_][A-Za-z0-9_.$]*|${ODD_NAME}) \\((every login|${OWNER}|${RUNTIME}|another login)\\)`;
  const messages = [otherRights("<host>"), noLimit("<host>"), leftSettings("<host>", "<names>")];
  const patterns = messages.map((message) =>
    message
      .replaceAll(".", "\\.")
      .replace("<host>", host)
      .replace("<names>", () => `${setting}(, ${setting})*`),
  );
  return `^(${patterns.join("|")})$`;
})();

/**
 * What a load that ended well left out ({@link LOGINS_LOAD_NOTE}), from its output: for the user, in
 * plain words, with a setting's name and never its value.
 */
export function loginsLoadNotes(output: string): string[] {
  const note = new RegExp(LOGINS_LOAD_NOTE);
  return [...new Set(output.split(/\r?\n/).filter((line) => note.test(line)))];
}

/**
 * The dump's settings on the database, each run alone by a login that may make it, never by the
 * superuser: PostgreSQL then refuses the settings only a superuser may make. The owner login logs in
 * for the database's and its own, and takes the runtime login's role for the runtime login's.
 * Another login's can't be run: the load has no password of it. What fails is left out and named.
 * The sessions are on the `postgres` database, so no setting changes the session of the next one.
 */
function giveSettings(host: string): string {
  const said = `${leftSettings(host, "%s")}\\n`;
  return [
    `( left=; for s in "$d"/setting.*.owner "$d"/setting.*.runtime "$d"/setting.*.other; do [ -e "$s" ] || continue;`,
    `case "$s" in *.other) false ;;`,
    `*) { cat "$d/session"; case "$s" in *.runtime) echo ${shellQuote(`SET ROLE ${RUNTIME};`)} ;; esac; cat "$s"; } |`,
    `PGPASSWORD="$${OWNER_PASSWORD_ENV}" psql -X -q -v ON_ERROR_STOP=1 -h ${host} -U ${OWNER} -d postgres > /dev/null 2>&1 ;;`,
    `esac || left="$left\${left:+, }$(cat "$s.name")"; done;`,
    `[ -z "$left" ] || printf ${shellQuote(said)} "$left" >&2 )`,
  ].join(" ");
}

/**
 * grep's lines of `file` in the load's folder, into `to` there. Only finding none is no failure
 * (exit 1): anything else stops the load, which would go on with a part of a list.
 */
function picked(args: string, file: string, to: string): string {
  return `{ grep ${args} "$d/${file}" || [ $? = 1 ]; } > "$d/${to}"`;
}

/**
 * Whether the load's folder still has room for a copy of `file`, which awk made other files from:
 * not every awk reports what it couldn't write.
 */
function room(file: string): string {
  return `cp "$d/${file}" "$d/room"`;
}

/**
 * The load of a dump with the two logins (data-model.md), one sh command in a subshell, its lists
 * in a folder it removes. The app's objects and rows are restored as `app_owner`, which logs in
 * itself: a CHECK, a domain or a trigger can call the owner's functions during the restore, and
 * under the superuser's login (`--role` only sets the role) they could make the owner a superuser.
 * 1. the dump's table of contents, and the refusal of event triggers;
 * 2. the logins made (`setup`), or a refusal without them, before anything is dropped;
 * 3. the database made anew, the superuser's until its extensions are made, so the owner can't
 *    add anything to it before them;
 * 4. as the superuser, the dump's schemas (the runtime login's own stay its own) and extensions,
 *    then the owners moved (the database's too), and only then the app's logins may connect;
 * 5. as the owner, everything else, without the owners (`--no-owner`: a dump from before the
 *    logins gives the owner every object), the rights and the extensions' tables' rows;
 * 6. as the superuser, the extensions' tables' rows, whose constraints are the extension's, and the
 *    rights, as the dump has them;
 * 7. the grants part, for the owner's default privileges and the runtime login's rights on a dump
 *    from before the logins;
 * 8. the rights on the database itself, its settings and its connection limit, as the dump has them.
 *    Every `pg_dump -Fc` holds them, but `pg_restore` gives them only with `--create`, always with
 *    the database's creation: so it writes them out, and only these run ({@link DATABASE_PARTS}),
 *    the settings last ({@link giveSettings}). What can't be given is left out with a message on
 *    stderr ({@link loginsLoadNotes}), and the load still ends well.
 *
 * When the dump has objects of the runtime login's, step 5 makes them as that login, so they are its
 * own from the start and its functions run with its rights alone ({@link RUNS}). For that:
 * - before step 5's restore, the superuser makes {@link LOADER} and lends the two logins the rights
 *   this takes ({@link LEND}). It takes those back after it, drops the login after the references,
 *   and takes the membership back at the very end or when the load fails;
 * - the references, and then the materialized views' rows, follow once the rights are back.
 *
 * With `extensions` (T4508), the image's offer of them is checked right after step 1, and after
 * step 4's restore of the dump's schemas and extensions, before the owners move, the superuser
 * installs each one the dump lacks into `public`, which is still its own.
 */
export function loginsLoad(o: LoginsLoad): string {
  const { host } = o;
  const piping = o.file === "/dev/stdin";
  const file = piping ? '"$d/dump"' : o.file;
  const extensions = o.extensions ?? [];
  // Validated here, so a bad name throws before any script is written.
  const available = extensionsAvailable(host, extensions, host);
  const install = extensionsInstall(host, extensions, host, { guardEventTriggers: true });
  const withExtensions = extensions.length > 0;
  const roleCount = `SELECT count(*) FROM pg_roles WHERE rolname IN ('${OWNER}', '${RUNTIME}')`;
  const logins = o.setup
    ? piped(transaction([...LEFT_MEMBERSHIP, ...roles(host)]), "postgres", host)
    : `{ [ "$(${psql("postgres", host, " -At")} -c "${roleCount}")" = 2 ] || { echo ${shellQuote(missingLogins(host))} >&2; false; }; }`;
  const restore = (login: string, list: string, flags = "") =>
    `${login === SUPERUSER ? `${SESSION_OPTIONS} ` : ""}pg_restore -h ${host} -U ${login} -d ${DATABASE}${flags}${o.strict ? " --exit-on-error" : ""} --single-transaction -L "$d/${list}" ${file}`;
  const asOwner = (list: string) =>
    `PGPASSWORD="$${OWNER_PASSWORD_ENV}" ${restore(OWNER, list, " --no-owner")}`;
  const asLoader = (list: string) =>
    `PGPASSWORD="$${LOADER_PASSWORD_ENV}" ${restore(LOADER, list, ` --role=${RUNTIME} --no-owner`)}`;
  // It ends on the database `postgres`, where the next statements may follow.
  const disownLoader = OPEN_TO_ALL.map(
    (database) => `${psql(database, host)} -c ${shellQuote(DISOWN_LOADER)}`,
  ).join(" && ");
  /** `step`, only when the dump has objects of the runtime login's. */
  const ifOwn = (step: string) => `{ [ ! -e "$d/own" ] || ${step}; }`;
  const steps = [
    'd="$(mktemp -d)"',
    `trap 'rm -rf "$d"' EXIT`,
    ...(piping ? [`cat > ${file}`] : []),
    `pg_restore -l ${file} > "$d/toc"`,
    `{ ! grep -q '${RUNTIME_ENTRY}' "$d/toc" || : > "$d/own"; }`,
    `{ ! grep -qE ${entries("EVENT TRIGGER")} "$d/toc" || { echo ${shellQuote(eventTriggers(host))} >&2; false; }; }`,
    ...(withExtensions ? [available] : []),
    logins,
    `${disownLoader} -c "DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)" -c "CREATE DATABASE ${DATABASE} TEMPLATE template0 CONNECTION LIMIT 0" -c "SET client_min_messages = warning" -c "DROP ROLE IF EXISTS ${LOADER}"`,
    picked(`-E ${RUNTIME_SCHEMAS}`, "toc", "schemas"),
    `{ [ ! -s "$d/schemas" ] || ${restore(SUPERUSER, "schemas")}; }`,
    picked(`-vE ${RUNTIME_SCHEMAS}`, "toc", "others"),
    picked(`-E ${entries(FIRST)}`, "others", "first"),
    restore(SUPERUSER, "first", " --no-owner"),
    ...(withExtensions ? [install] : []),
  ];
  // From here on a failure takes back what the load lent, so it is no part of `steps`.
  const lent = [
    ifOwn(
      `{ ${[
        LOADER_PASSWORD,
        `${piped(NAMED_SCHEMAS, DATABASE, host, " -At")} > "$d/schema-names"`,
        `${CREATE_IN} > "$d/create-in"`,
        piped(transaction(LEND), DATABASE, host, ` -v create_in="$(cat "$d/create-in")"`),
      ].join(" && ")}; }`,
    ),
    piped(
      transaction([
        ...OWNERS,
        ...TOPOLOGY_GRANTS,
        `ALTER DATABASE ${DATABASE} CONNECTION LIMIT ${LOADING_LIMIT};`,
      ]),
      DATABASE,
      host,
    ),
    `${piped(EXTENSION_TABLES, DATABASE, host, " -At")} > "$d/extension-tables"`,
    `${extensionRows(false)} > "$d/rows"`,
    picked(`-vE ${entries(`${FIRST}|${LAST}`)}`, "rows", "owner"),
    [
      `if [ -e "$d/own" ]; then ${RUNS} && ${room("toc")} && ( for run in "$d"/run.*; do [ -e "$run" ] || continue;`,
      `run="\${run##*/}"; case "$run" in *.runtime) ${asLoader("$run")} ;; *) ${asOwner("$run")} ;; esac || exit 1; done )`,
      `&& ${piped(transaction(TAKE_BACK_RIGHTS), DATABASE, host)}; else ${asOwner("owner")}; fi`,
    ].join(" "),
    picked(`-E ${entries(LAST)}`, "toc", "last"),
    `${extensionRows(true)} >> "$d/last"`,
    restore(SUPERUSER, "last", o.foreign === true ? " --no-owner --no-privileges" : ""),
    loginsGrants(host),
    `{ [ ! -e "$d/references" ] || ${asLoader("references")}; }`,
    ifOwn(`{ ${disownLoader} && ${piped(transaction(DROP_LOADER), DATABASE, host)}; }`),
    `{ [ ! -e "$d/refresh" ] || ${asOwner("refresh")}; }`,
    `pg_restore -C -l ${file} > "$d/whole-toc"`,
    picked(`-E ${entries("ACL - DATABASE")}`, "whole-toc", "rights-list"),
    `pg_restore -C -f "$d/database-text" -L "$d/rights-list" ${file}`,
    ': > "$d/session" && : > "$d/rights" && : > "$d/other-rights"',
    DATABASE_PARTS,
    // `CONNECT` taken from `PUBLIC` and given to the cloud's login would keep the app out here.
    ...(o.foreign === true ? [': > "$d/rights" && : > "$d/other-rights"'] : []),
    room("database-text"),
    piped(transaction(NEW_RIGHTS), DATABASE, host),
    `cat "$d/session" "$d/rights" | ${psql(DATABASE, host, " -1")}`,
    `{ [ ! -s "$d/other-rights" ] || { ${giveOtherRights(host)} && [ ! -s "$d/refused" ]; } || echo ${shellQuote(otherRights(host))} >&2; }`,
    ifOwn(piped(transaction(LEND_MEMBERSHIP), "postgres", host)),
    giveSettings(host),
    ifOwn(piped(transaction(TAKE_BACK_MEMBERSHIP.map((sql) => `${sql};`)), "postgres", host)),
    `{ [ ! -e "$d/no-limit" ] || echo ${shellQuote(noLimit(host))} >&2; }`,
    piped(
      transaction(OPENED),
      "postgres",
      host,
      ` -v limit="$(cat "$d/limit" 2> /dev/null || echo -1)"`,
    ),
  ];
  // In one transaction, so {@link roles} never finds half of it.
  const takeBack = `${psql("postgres", host, " -1")} ${TAKE_BACK_MEMBERSHIP.map((sql) => `-c "${sql}"`).join(" ")} > /dev/null 2>&1`;
  const dropLoader = `{ ${disownLoader}; } > /dev/null 2>&1; ${psql(DATABASE, host, " -1")} ${DROP_LOADER.map((sql) => `-c "${sql}"`).join(" ")} > /dev/null 2>&1`;
  return `( ${steps.join(" && ")} && { ${lent.join(" && ")} || { ${ifOwn(`{ ${dropLoader}; ${takeBack}; }`)}; false; }; } )`;
}
