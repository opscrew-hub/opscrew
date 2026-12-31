/**
 * What every session OpsCrew opens on an app's database as the image's superuser `app` starts with, as
 * `PGOPTIONS` takes it: the database's owner chooses what its sessions get by `ALTER DATABASE app SET`,
 * and the names OpsCrew's SQL uses are PostgreSQL's own, never one of the app's. Options after it win.
 * A name of an extension's needs its schema. `packages/iac-templates/check/check.mjs` holds a copy.
 */
export const POSTGRES_SESSION = "-c search_path=pg_catalog -c role=none";

/**
 * No limit on a transaction's length either, for a session on the app's database. PostgreSQL has the
 * setting from 17 on, and 16 refuses a connection whose options name it, so it is the session's first
 * statement instead, with every name in full: it runs before any `search_path` is set.
 */
export const POSTGRES_NO_TRANSACTION_LIMIT =
  "DO $$ BEGIN IF pg_catalog.current_setting('server_version_num')::pg_catalog.int4 OPERATOR(pg_catalog.>=) 170000 THEN PERFORM pg_catalog.set_config('transaction_timeout', '0', false); END IF; END $$;";

/**
 * The first statements of a transaction that sets a password: neither its statement nor its error goes
 * to the server's log. Superuser settings, so nobody else can change them.
 */
export const POSTGRES_LOGGING_OFF: readonly string[] = [
  "SET LOCAL log_statement = 'none';",
  "SET LOCAL log_min_error_statement = 'panic';",
];
