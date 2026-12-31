/**
 * PostgreSQL's own names made a second time by the owner of an app's database, for the tests on a real
 * server of the sessions OpsCrew opens there as the superuser. Each logs {@link OWN_NAME_USED} with the
 * login that used it, then answers as PostgreSQL's does.
 */

/** The start of the server's log line, before the current and the session's login. */
export const OWN_NAME_USED = "opscrew-own-name ";

/** The views and tables of PostgreSQL's that the sessions read. */
const VIEWS = [
  "pg_available_extensions",
  "pg_database",
  "pg_extension",
  "pg_namespace",
  "pg_replication_slots",
  "pg_roles",
  "pg_stat_activity",
  "pg_stat_replication",
];

/** `name(args)` returning `type` as PostgreSQL's own `call`, in `schema`. */
const same = (schema: string, name: string, args: string, type: string, call: string) =>
  `CREATE FUNCTION ${schema}.${name}(${args}) RETURNS ${type} LANGUAGE plpgsql AS $f$ BEGIN PERFORM mine.used(); RETURN pg_catalog.${call}; END $f$;`;

/**
 * In `public`, which every session finds without any setting: functions with another argument's type
 * than PostgreSQL's, which it prefers for a string without a type.
 */
export const OWN_NAMES_IN_PUBLIC = [
  "CREATE SCHEMA mine;",
  `CREATE FUNCTION mine.used() RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN RAISE LOG '${OWN_NAME_USED}% %', current_user, session_user; RETURN true; END $f$;`,
  same("public", "pg_has_role", "oid, text, text", "boolean", "pg_has_role($1, $2::name, $3)"),
  same("public", "pg_database_size", "text", "bigint", "pg_database_size($1::name)"),
].join("\n");

/** In a schema that the database's own `search_path` puts before PostgreSQL's, after the above. */
export const OWN_NAMES_FIRST = [
  ...VIEWS.map(
    (name) => `CREATE VIEW mine.${name} AS SELECT * FROM pg_catalog.${name} WHERE mine.used();`,
  ),
  same("mine", "pg_database_size", "name", "bigint", "pg_database_size($1)"),
  same("mine", "pg_is_in_recovery", "", "boolean", "pg_is_in_recovery()"),
  same("mine", "current_setting", "text", "text", "current_setting($1)"),
  same("mine", "own_eq", "name, name", "boolean", "nameeq($1, $2)"),
  "CREATE OPERATOR public.= (LEFTARG = name, RIGHTARG = name, FUNCTION = mine.own_eq);",
  "ALTER DATABASE app SET search_path = mine, public, pg_catalog;",
].join("\n");

/** Whose sessions used one of those names, from the server's `log`: `<current login> <session's>`. */
export function ownNamesUsed(log: string): string[] {
  return log.split("\n").flatMap((line) => {
    const at = line.indexOf(OWN_NAME_USED);
    // The statement that made the function is logged with the name too when it fails.
    return at < 0 || line.includes("RAISE") ? [] : [line.slice(at + OWN_NAME_USED.length).trim()];
  });
}
