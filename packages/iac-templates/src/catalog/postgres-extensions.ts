/**
 * PostgreSQL extensions setup (feature 045): installs configured extensions as the bootstrap
 * superuser `app` when the database is created, before `loginsSetup` moves owners to `app_owner`
 * (047, ADR 0037) and before migrations run, so neither `app_owner` nor `app_runtime` needs
 * superuser rights and superuser DDL never runs inside a schema `app_owner` already controls.
 *
 * Each script is POSIX sh for the database's own image; no secret is ever in an argument.
 */
import { POSTGRES_EXTENSIONS, type PostgresExtension } from "@opscrew/plan-schema";
import { shellQuote } from "../runtime/services";

const SUPERUSER = "app";
const DATABASE = "app";

const SUPPORTED: ReadonlySet<string> = new Set(POSTGRES_EXTENSIONS);

/** Validates every extension name against the supported list (defense in depth before SQL). */
function validatedExtensions(extensions: readonly PostgresExtension[]): PostgresExtension[] {
  const unique: PostgresExtension[] = [];
  const seen = new Set<string>();
  for (const name of extensions) {
    if (!SUPPORTED.has(name)) {
      throw new Error(`Unsupported PostgreSQL extension: ${JSON.stringify(name)}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      unique.push(name);
    }
  }
  return unique;
}

/** SQL string literal for a validated extension name (`'vector'`, `'uuid-ossp'`). */
function sqlString(name: PostgresExtension): string {
  return `'${name.replaceAll("'", "''")}'`;
}

/** SQL quoted identifier for a validated extension name (`"vector"`, `"uuid-ossp"`). */
function sqlIdent(name: PostgresExtension): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * What a superuser's session of these scripts and the logins' overrides of the database's own
 * settings (`ALTER DATABASE app SET`, which every session gets and a load keeps): it keeps the
 * superuser's rights, it may write, and neither a long statement nor a wait for a lock ends it.
 * {@link NO_TRANSACTION_LIMIT} is the rest. Every other setting is the database's, and each script
 * sets its own `search_path`. A caller's own options win.
 */
export const SESSION_OPTIONS =
  'PGOPTIONS="-c role=none -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 ${PGOPTIONS:-}"';

/**
 * No limit on a transaction's length either, for a session on the app's database. PostgreSQL has the
 * setting from 17 on, and 16 refuses a connection whose options name it, so it is the session's first
 * statement instead, with every name in full: it runs before any `search_path` is set.
 */
export const NO_TRANSACTION_LIMIT =
  "DO $$ BEGIN IF pg_catalog.current_setting('server_version_num')::pg_catalog.int4 OPERATOR(pg_catalog.>=) 170000 THEN PERFORM pg_catalog.set_config('transaction_timeout', '0', false); END IF; END $$;";

/**
 * psql as the superuser on `database` (`app` by default), stopping at the first error: over socket
 * or TCP to `host`.
 */
function psql(host?: string, flags = "", database = DATABASE): string {
  const to = host === undefined ? "" : ` -h ${host}`;
  return `${SESSION_OPTIONS} psql -X -q -v ON_ERROR_STOP=1${flags}${to} -U ${SUPERUSER} -d ${database}`;
}

/** `sql` on psql's stdin via shell `printf`, after {@link NO_TRANSACTION_LIMIT}. */
function piped(sql: readonly string[], host?: string, flags = "", database = DATABASE): string {
  return `printf '%s\\n' ${shellQuote([NO_TRANSACTION_LIMIT, ...sql].join("\n"))} | ${psql(host, flags, database)}`;
}

/** Same refusal as 047 when event triggers exist on a database with separate logins. */
function eventTriggersGuard(service: string): string[] {
  const msg = `PostgreSQL ${service} has event triggers, and separate logins cannot run safely with them: OpsCrew changes the database as the superuser, which would run their code. Remove them with DROP EVENT TRIGGER, then try again.`;
  return [
    "DO $$",
    "BEGIN",
    `  IF EXISTS (SELECT FROM pg_catalog.pg_event_trigger) THEN RAISE EXCEPTION '${msg.replaceAll("'", "''")}'; END IF;`,
    "END $$;",
  ];
}

/**
 * Check script for PostgreSQL extensions: exits 0 only when every extension in `extensions` is
 * installed in `pg_extension`. Over TCP to `host`, or the container's socket without it.
 */
export function extensionsCheck(extensions: readonly PostgresExtension[], host?: string): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const list = names.map(sqlString).join(", ");
  const sql = [
    "SET search_path = pg_catalog;",
    `SELECT (SELECT count(*) FROM pg_extension WHERE extname IN (${list})) = ${names.length} IS TRUE;`,
  ];
  return `[ "$(${piped(sql, host, " -At")})" = t ]`;
}

/** Options for {@link extensionsSetup}. */
export interface ExtensionsSetupOptions {
  /** Refuse a database with event triggers first (set when `logins: separate` is enabled). */
  guardEventTriggers?: boolean;
}

/**
 * Setup script for PostgreSQL extensions (as superuser `app` over the container socket):
 * 1. When `guardEventTriggers` is true, refuses a database with event triggers before any DDL.
 * 2. Runs `CREATE EXTENSION IF NOT EXISTS "<name>" CASCADE;` for each configured extension.
 *
 * Idempotent: running again changes nothing.
 */
export function extensionsSetup(
  service: string,
  extensions: readonly PostgresExtension[],
  options: ExtensionsSetupOptions = {},
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const sql = [
    ...(options.guardEventTriggers === true ? eventTriggersGuard(service) : []),
    "SET search_path = public, pg_catalog;",
    ...names.map((name) => `CREATE EXTENSION IF NOT EXISTS ${sqlIdent(name)} CASCADE;`),
  ];
  return piped(sql);
}

/**
 * A check, before a restore drops anything, that the image of the PostgreSQL at `host` (or the
 * container's socket) offers every extension in `extensions` (T4508): it reads
 * `pg_available_extensions` on the `postgres` database, which every cluster has, and fails with a
 * plain message naming `service` otherwise. A psql that fails (no connection, a refused login) is
 * said as such, never as a missing extension. One `{ … }` group, so it chains safely with `&&`.
 * `true` without extensions.
 */
export function extensionsAvailable(
  service: string,
  extensions: readonly PostgresExtension[],
  host?: string,
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const list = names.map(sqlString).join(", ");
  const sql = [
    "SET search_path = pg_catalog;",
    `SELECT count(DISTINCT name) FROM pg_available_extensions WHERE name IN (${list});`,
  ];
  const lacks = `PostgreSQL ${service}'s image lacks the extensions ${names.join(", ")} (or some of them) that the plan asks for, so OpsCrew changed nothing in it. Run the image the plan names for this service, then try again.`;
  const unread = `OpsCrew could not read PostgreSQL ${service}'s available extensions (its connection or login failed), so it changed nothing in it. Check that the service runs and accepts the app's login, then try again.`;
  return `{ if _opscrew_ext="$(${piped(sql, host, " -At", "postgres")})"; then [ "$_opscrew_ext" = ${names.length} ] || { echo ${shellQuote(lacks)} >&2; false; }; else echo ${shellQuote(unread)} >&2; false; fi; }`;
}

/**
 * The refusal of a `public` schema the superuser doesn't control: its own, or `pg_database_owner`'s
 * while the superuser still owns the database. Superuser DDL in a schema another login controls
 * could run that login's objects (T4508).
 */
function superuserPublic(service: string): string[] {
  const msg = `PostgreSQL ${service}'s schema public is no longer the superuser's, so OpsCrew installs no extension into it. Restore the database again, which makes it anew, then try again.`;
  return [
    "DO $$",
    "BEGIN",
    "  IF NOT EXISTS (SELECT FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'",
    `    AND (n.nspowner = '${SUPERUSER}'::pg_catalog.regrole OR (n.nspowner = 'pg_database_owner'::pg_catalog.regrole`,
    `      AND (SELECT d.datdba FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) = '${SUPERUSER}'::pg_catalog.regrole))) THEN`,
    `    RAISE EXCEPTION '${msg.replaceAll("'", "''")}';`,
    "  END IF;",
    "END $$;",
  ];
}

/**
 * The install of `extensions` into the database `app` of `host` (or the container's socket) while
 * a restore makes it anew (T4508): in one transaction as the superuser, after the refusal of event
 * triggers (with `guardEventTriggers`) and of a `public` the superuser doesn't control, each one
 * `CREATE EXTENSION IF NOT EXISTS … CASCADE` in `public`. An extension the dump already made (in
 * whatever schema it chose) stays as it is. `true` without extensions.
 */
export function extensionsInstall(
  service: string,
  extensions: readonly PostgresExtension[],
  host?: string,
  options: ExtensionsSetupOptions = {},
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const sql = [
    "BEGIN;",
    ...(options.guardEventTriggers === true ? eventTriggersGuard(service) : []),
    ...superuserPublic(service),
    "SET LOCAL search_path = public, pg_catalog;",
    ...names.map((name) => `CREATE EXTENSION IF NOT EXISTS ${sqlIdent(name)} CASCADE;`),
    "COMMIT;",
  ];
  return piped(sql, host);
}

/**
 * Check script for PostgreSQL extension upgrades (#336): exits 0 when every installed extension in
 * `extensions` is already at the image's `default_version` in `pg_available_extensions` (or not
 * installed yet), and exits non-zero when an image upgrade left an installed extension on an older
 * version that needs `ALTER EXTENSION ... UPDATE`.
 */
export function extensionsUpdateCheck(
  extensions: readonly PostgresExtension[],
  host?: string,
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const list = names.map(sqlString).join(", ");
  const sql = [
    "SET search_path = pg_catalog;",
    `SELECT NOT EXISTS (SELECT 1 FROM pg_extension e JOIN pg_available_extensions a ON a.name = e.extname WHERE e.extname IN (${list}) AND a.default_version IS NOT NULL AND e.extversion IS DISTINCT FROM a.default_version) IS TRUE;`,
  ];
  return `[ "$(${piped(sql, host, " -At")})" = t ]`;
}

/**
 * Idempotent upgrade script for installed PostgreSQL extensions after an image upgrade (#336):
 * inside one transaction as superuser `app` (refusing event triggers when `guardEventTriggers` is
 * true), runs `ALTER EXTENSION "<name>" UPDATE;` for each configured extension whose installed
 * `extversion` differs from the image's `default_version`.
 */
export function extensionsUpdate(
  service: string,
  extensions: readonly PostgresExtension[],
  options: ExtensionsSetupOptions = {},
  host?: string,
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const blocks = names.map((name) =>
    [
      "DO $$",
      "BEGIN",
      `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_available_extensions a ON a.name = e.extname WHERE e.extname = ${sqlString(name)} AND a.default_version IS NOT NULL AND e.extversion IS DISTINCT FROM a.default_version) THEN`,
      `    ALTER EXTENSION ${sqlIdent(name)} UPDATE;`,
      "  END IF;",
      "END $$;",
    ].join("\n"),
  );
  const sql = [
    "BEGIN;",
    ...(options.guardEventTriggers === true ? eventTriggersGuard(service) : []),
    "SET LOCAL search_path = public, pg_catalog;",
    ...blocks,
    "COMMIT;",
  ];
  return piped(sql, host);
}
