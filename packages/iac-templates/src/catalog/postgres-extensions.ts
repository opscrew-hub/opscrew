/**
 * PostgreSQL extensions setup (feature 045): installs configured extensions as the bootstrap
 * superuser `app` when the database is created, before `loginsSetup` moves owners to `app_owner`
 * (047, ADR 0037) and before migrations run, so neither `app_owner` nor `app_runtime` needs
 * superuser rights and superuser DDL never runs inside a schema `app_owner` already controls.
 *
 * Each script is POSIX sh for the database's own image; no secret is ever in an argument.
 */
import { POSTGRES_NO_TRANSACTION_LIMIT, POSTGRES_SESSION } from "@opscrew/core";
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
 * superuser's rights and PostgreSQL's own names ({@link POSTGRES_SESSION}), it may write, and neither a
 * long statement nor a wait for a lock ends it. {@link POSTGRES_NO_TRANSACTION_LIMIT} is the rest. Every other
 * setting is the database's. A caller's own options win.
 */
export const SESSION_OPTIONS = `PGOPTIONS="${POSTGRES_SESSION} -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0 \${PGOPTIONS:-}"`;

/**
 * psql as the superuser on `database` (`app` by default), stopping at the first error: over socket
 * or TCP to `host`.
 */
function psql(host?: string, flags = "", database = DATABASE): string {
  const to = host === undefined ? "" : ` -h ${host}`;
  return `${SESSION_OPTIONS} psql -X -q -v ON_ERROR_STOP=1${flags}${to} -U ${SUPERUSER} -d ${database}`;
}

/** `sql` on psql's stdin via shell `printf`, after {@link POSTGRES_NO_TRANSACTION_LIMIT}. */
function piped(sql: readonly string[], host?: string, flags = "", database = DATABASE): string {
  return `printf '%s\\n' ${shellQuote([POSTGRES_NO_TRANSACTION_LIMIT, ...sql].join("\n"))} | ${psql(host, flags, database)}`;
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
  /**
   * Refuse a database with event triggers first, and in {@link extensionsSetup} and
   * {@link extensionsUpdate} one whose `public` holds names of PostgreSQL's own (set when
   * `logins: separate` is enabled).
   */
  guardEventTriggers?: boolean;
}

/** How long an extension's script waits for the transactions {@link openTransactions} names. */
const OPEN_WAIT_SECONDS = 30;

/**
 * The wait for each transaction of this database that was open and had written something when the lock
 * before it was taken, whatever its login's rights: what it made isn't seen before it commits. The first
 * look comes right after the lock and keeps their numbers, and the next ones look for those alone: with
 * the lock held, one that writes later makes no function or operator, so an app that keeps writing doesn't
 * prolong the wait. A prepared one counts too, whoever's it is. A superuser's session doesn't: it has every
 * right already, and OpsCrew's own are among them. After {@link OPEN_WAIT_SECONDS} it refuses, and names
 * what is still open.
 */
function openTransactions(service: string): string[] {
  const refusal = `PostgreSQL ${service} still has a transaction open after ${OPEN_WAIT_SECONDS} seconds that has written to the database, so OpsCrew installed and updated no extension. Try again when it is done, or end it first as the superuser app: a session with SELECT pg_terminate_backend(<its number>), a prepared transaction with ROLLBACK PREPARED. Open: %`;
  return [
    "DO $$",
    "DECLARE held pg_catalog.xid[]; waiting text;",
    "BEGIN",
    `  FOR round IN 0..${OPEN_WAIT_SECONDS * 2} LOOP`,
    // Without this, every look in one transaction would see the sessions of the first.
    "    PERFORM pg_catalog.pg_stat_clear_snapshot();",
    "    SELECT pg_catalog.array_agg(o.xid), pg_catalog.string_agg(o.what, ', ') INTO held, waiting FROM (",
    "      SELECT a.backend_xid AS xid, pg_catalog.format('session %s of %s', a.pid, a.usename) AS what",
    "      FROM pg_catalog.pg_stat_activity a LEFT JOIN pg_catalog.pg_roles u ON u.oid = a.usesysid",
    "      WHERE a.datname = pg_catalog.current_database() AND a.backend_xid IS NOT NULL",
    "        AND a.usesysid IS NOT NULL AND a.pid <> pg_catalog.pg_backend_pid() AND u.rolsuper IS NOT TRUE",
    "      UNION ALL SELECT p.transaction, pg_catalog.format('a prepared transaction of %s', p.owner)",
    "      FROM pg_catalog.pg_prepared_xacts p WHERE p.database = pg_catalog.current_database()",
    "    ) o WHERE round = 0 OR o.xid = ANY (held);",
    `    EXIT WHEN waiting IS NULL OR round = ${OPEN_WAIT_SECONDS * 2};`,
    "    PERFORM pg_catalog.pg_sleep(0.5);",
    "  END LOOP;",
    `  IF waiting IS NOT NULL THEN RAISE EXCEPTION '${refusal}', waiting; END IF;`,
    "END $$;",
  ];
}

/**
 * The refusal of a function or an operator in `public`, other than the superuser's, with the name of
 * one of PostgreSQL's own: an extension's script finds both by name, and would use the owner login's
 * where its types fit a call better. Nobody starts to make another one, or gives another schema the name
 * `public`, until the transaction ends, and the look comes after the transactions that were open at
 * the lock ({@link openTransactions}). The lock and the wait come only with an extension to install,
 * update or enable: a deploy skips the script when its check passes.
 *
 * For a transaction of the superuser's that starts with {@link READ_COMMITTED}, with `pg_catalog` alone
 * in its `search_path` and no time limits. A database without the schema `public` fails with
 * PostgreSQL's own error, before anything changes.
 */
export function ownNamesInPublic(service: string): string[] {
  // The names last: there can be many, and a message cut short still says what to do.
  const refusal = `PostgreSQL ${service} has functions or operators in the schema public that are named like PostgreSQL's own. An extension could use them by mistake, so OpsCrew installed and updated none. Rename them or move them to another schema as app_owner, by hand on the server or with a migration you deploy before the plan asks for the extension. Then try again. Their names: %`;
  const named = (catalog: string, column: string, id: string) =>
    [
      `SELECT o.${column}::text AS name FROM pg_catalog.${catalog} o WHERE o.${id}namespace = 'public'::pg_catalog.regnamespace`,
      `AND EXISTS (SELECT FROM pg_catalog.${catalog} p WHERE p.${column} = o.${column} AND p.${id}namespace = 'pg_catalog'::pg_catalog.regnamespace)`,
      `AND o.${id}owner <> '${SUPERUSER}'::pg_catalog.regrole`,
    ].join(" ");
  return [
    "LOCK TABLE pg_catalog.pg_namespace, pg_catalog.pg_proc, pg_catalog.pg_operator IN SHARE ROW EXCLUSIVE MODE;",
    ...openTransactions(service),
    "DO $$",
    "DECLARE names text;",
    "BEGIN",
    "  SELECT string_agg(DISTINCT n.name, ', ') INTO names FROM (",
    `    ${named("pg_proc", "proname", "pro")}`,
    `    UNION ALL ${named("pg_operator", "oprname", "opr")}`,
    "  ) n;",
    `  IF names IS NOT NULL THEN RAISE EXCEPTION '${refusal.replaceAll("'", "''")}', names; END IF;`,
    "END $$;",
  ];
}

/**
 * The start of a transaction with {@link ownNamesInPublic}, whatever `ALTER DATABASE app SET` makes the
 * default: a stricter level would keep the snapshot of its first statement, from before the wait.
 */
export const READ_COMMITTED = "BEGIN ISOLATION LEVEL READ COMMITTED;";

/** What the superuser refuses, in its transaction, before it changes an extension beside separate logins. */
function separateLoginsGuards(service: string): string[] {
  return [...eventTriggersGuard(service), ...ownNamesInPublic(service)];
}

/**
 * Setup script for PostgreSQL extensions (as superuser `app` over the container socket):
 * 1. When `guardEventTriggers` is true, refuses a database with event triggers, and one whose
 *    `public`, which is then the owner login's, holds names of PostgreSQL's own
 *    ({@link ownNamesInPublic}), before any DDL.
 * 2. Runs `CREATE EXTENSION IF NOT EXISTS "<name>" CASCADE;` for each configured extension.
 *
 * One transaction, and idempotent: running again changes nothing.
 */
export function extensionsSetup(
  service: string,
  extensions: readonly PostgresExtension[],
  options: ExtensionsSetupOptions = {},
): string {
  const names = validatedExtensions(extensions);
  if (names.length === 0) return "true";
  const sql = [
    READ_COMMITTED,
    ...(options.guardEventTriggers === true ? separateLoginsGuards(service) : []),
    "SET LOCAL search_path = public, pg_catalog;",
    ...names.map((name) => `CREATE EXTENSION IF NOT EXISTS ${sqlIdent(name)} CASCADE;`),
    "COMMIT;",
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
 * inside one transaction as superuser `app` (with `guardEventTriggers`, after the same refusals as
 * {@link extensionsSetup}), runs `ALTER EXTENSION "<name>" UPDATE;` for each configured extension whose installed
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
    READ_COMMITTED,
    ...(options.guardEventTriggers === true ? separateLoginsGuards(service) : []),
    // An update runs in the extension's own schema whatever this is, and the reads above it in none
    // of the app's.
    "SET LOCAL search_path = pg_catalog;",
    ...blocks,
    "COMMIT;",
  ];
  return piped(sql, host);
}
