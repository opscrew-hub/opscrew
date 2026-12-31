/**
 * A device's own login to a database (the `grant` step, ADR 0022): the fixed statements of
 * research R6a, run through `docker compose -p <app> exec -T <service> <client>` as the deploy
 * user. The engine's own administrator signs in from inside the container (Postgres's `app` over
 * the container's trusted socket; MySQL's and MariaDB's root through an option file on a pipe,
 * MongoDB's root user too, each with the current password the container keeps in its own file:
 * the catalog writes it from the env at the container's first start, and a credential rotation
 * rewrites it; a container started before the catalog wrote that file was never rotated, so its
 * env's password is the current one), so no administrator password is on a command line or passes
 * through OpsCrew. The login's password arrives on the step's standard input and reaches the
 * client inside the container on its standard input, in the statements.
 *
 * Every statement here is fixed text around the validated login name; the password goes between a
 * statement's two halves, so it is never part of a plan or a script.
 */
import {
  POSTGRES_LOGGING_OFF,
  POSTGRES_NO_TRANSACTION_LIMIT,
  POSTGRES_SESSION,
} from "@opscrew/core";
import { z } from "zod";
import { MONITOR_LOGIN } from "./constants";
import { ServiceNameSchema } from "./types";

export { MONITOR_LOGIN };

/** The databases whose device logins a host step makes (the Redis-protocol kinds declare theirs). */
export const GRANT_KINDS = ["postgres", "mysql", "mariadb", "mongodb"] as const;

/**
 * Where the database's container keeps its administrator's current password (MongoDB's root user)
 * and MySQL's and MariaDB's root's: the files of `@opscrew/iac-templates`' catalog.
 */
const PASSWORD_FILE = "/tmp/opscrew-password";
const ROOT_PASSWORD_FILE = "/tmp/opscrew-root-password";

/**
 * MySQL's or MariaDB's root password as the container's shell reads it: its own file, else (a
 * container its start never gave one) the env's `variable`.
 */
function rootPassword(variable: string): string {
  return `"$(cat ${ROOT_PASSWORD_FILE} 2>/dev/null || printf %s "$${variable}")"`;
}

/** MongoDB's root password as mongosh reads it: the container's own file, else its env's. */
const MONGO_ROOT_PASSWORD = `(require("fs").existsSync("${PASSWORD_FILE}") ? require("fs").readFileSync("${PASSWORD_FILE}", "utf8") : process.env.MONGO_INITDB_ROOT_PASSWORD)`;

/** Logins the engines or OpsCrew already use, never a device's: removing one would break the app. */
const RESERVED_LOGINS = new Set(["app", "root", "postgres", "admin", "healthcheck", "mysql"]);

/**
 * The `grant` step's parameters (contracts/split-placement.md and contracts/monitoring.md
 * "ssh-host"): the service, its kind, the login, its access, and whether the login goes. Access
 * `monitor` is the monitoring login's, on Postgres only, and that login has no other access. The
 * passwords are never among them.
 */
export const GrantParamsSchema = z
  .strictObject({
    service: ServiceNameSchema,
    kind: z.enum(GRANT_KINDS),
    login: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/, {
        message: "must be lower-case letters, digits, dashes and underscores, at most 32",
      })
      .refine((login) => !RESERVED_LOGINS.has(login), {
        message: "must not be a login the database or the app already uses",
      }),
    access: z.enum(["read-only", "full", "monitor"]),
    remove: z.boolean(),
  })
  .refine((p) => p.access !== "monitor" || p.kind === "postgres", {
    message: "must be postgres: the monitoring login is Postgres's only",
    path: ["kind"],
  })
  .refine((p) => (p.access === "monitor") === (p.login === MONITOR_LOGIN), {
    message: `must be ${MONITOR_LOGIN} for the monitoring login, and only for it`,
    path: ["login"],
  });
export type GrantParams = z.infer<typeof GrantParamsSchema>;

/** A device's access to one of the app's databases. */
type DeviceAccess = Exclude<GrantParams["access"], "monitor">;

/** What the step sends each kind's client: fixed statements around the login's name. */
interface GrantEngine {
  title: string;
  /** The client, after `docker compose -p "$PROJECT" exec -T "$SERVICE"`; it reads stdin. */
  client: string;
  /** For MySQL and MariaDB: the bash line that signs in as root from the container's environment. */
  rootClient?: string;
  /** Sent first to every client call (MongoDB's sign-in as root, Postgres's settings). */
  prelude: string;
  /** Prints `opscrew-read`, then `opscrew-login=<state>` when the login exists. */
  state: string;
  /** The state each access gives. */
  want: string;
  /** The statement that makes the login, in two halves around its password. */
  create: [string, string];
  /** The statement that sets an existing login's password, in two halves around it. */
  update: [string, string];
  /** The statements that give the login its access (after it is made or updated). */
  access: string;
  /** The statements that remove the login. */
  drop: string;
  /**
   * Prints the statements that end the removed login's sessions, none when it has none left: for the
   * engines whose removal of a login doesn't end or stop them.
   */
  sessions?: string;
}

/** MySQL's and MariaDB's database-level privileges, in the order the state lists them. */
const MYSQL_PRIVILEGES = [
  "Select",
  "Insert",
  "Update",
  "Delete",
  "Create",
  "Drop",
  "References",
  "Index",
  "Alter",
  "Create_tmp_table",
  "Lock_tables",
  "Create_view",
  "Show_view",
  "Create_routine",
  "Alter_routine",
  "Execute",
  "Event",
  "Trigger",
] as const;

/** `pg_has_role` of the login's row `r` in `pg_roles` for the role `of`. */
const member = (of: string) => `pg_has_role(r.oid, '${of}', 'MEMBER')`;

/**
 * Whether every login may create in the schema `public`, as PostgreSQL before 15 lets them. A device's
 * would then make functions there that the next restore or move loads with the rights of the app's own
 * login: the superuser, without separate logins.
 */
const PUBLIC_CREATES =
  "EXISTS (SELECT FROM pg_namespace n WHERE n.nspname = 'public' AND has_schema_privilege('public'::name, n.oid, 'CREATE'))";
/**
 * Takes that away where they may: a database without the schema has nothing to take. The app's own login
 * keeps it: it is the superuser, or `app_owner`, the schema's owner.
 */
const CLOSE_PUBLIC = `DO $$ BEGIN IF ${PUBLIC_CREATES} THEN REVOKE CREATE ON SCHEMA public FROM PUBLIC; END IF; END $$;`;

/** Postgres's client and prelude, for every login. */
const POSTGRES = {
  title: "PostgreSQL",
  // The image trusts its own socket, where `app` (the superuser) signs in without a password.
  client: `env PGOPTIONS='${POSTGRES_SESSION} -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0' psql -X -q -t -A -v ON_ERROR_STOP=1 -U app -d app`,
  prelude: `${POSTGRES_NO_TRANSACTION_LIMIT} SET client_min_messages = error;`,
} as const;

/** `role` and its password, in the two halves around it, in a transaction the server doesn't log. */
function withPassword(role: string): [string, string] {
  return [`BEGIN; ${POSTGRES_LOGGING_OFF.join(" ")} ${role} PASSWORD '`, "'; COMMIT;"];
}

/**
 * The statements that remove Postgres's `login`. It can't log in any more first, its sessions are
 * ended, and only then, in one transaction, does what it made go: its functions are dropped, and the
 * rest becomes `app_owner`'s where the app has its own logins (047). Without that login the rest is
 * dropped too, but not tables, whose rows may be the app's: then the removal stops and says so, as it
 * does when something else uses what the login made. Nothing of a login's ever becomes `app`'s.
 */
function removed(login: string): string {
  const role = `"${login}"`;
  const name = `'${login}'`;
  const sessions = `FROM pg_stat_activity WHERE usename = ${name}`;
  const made = `RAISE EXCEPTION 'The login ${login} can no longer log in, but objects it made in this or another database are still there: tables, or something that others use. Drop them or give them another owner, then try again.'`;
  return [
    `ALTER ROLE ${role} NOLOGIN;`,
    "DO $$ DECLARE made text; BEGIN",
    `FOR i IN 1..300 LOOP PERFORM pg_terminate_backend(pid) ${sessions}; EXIT WHEN NOT FOUND; PERFORM pg_sleep(0.1); PERFORM pg_stat_clear_snapshot(); END LOOP;`,
    `IF EXISTS (SELECT ${sessions}) THEN RAISE EXCEPTION 'The sessions of the login ${login} did not end. Try again.'; END IF;`,
    `SELECT string_agg(oid::regprocedure::text, ', ') INTO made FROM pg_proc WHERE proowner = ${name}::regrole;`,
    "IF made IS NOT NULL THEN EXECUTE 'DROP ROUTINE ' || made; END IF;",
    `IF to_regrole('app_owner') IS NOT NULL THEN REASSIGN OWNED BY ${role} TO app_owner;`,
    `ELSIF EXISTS (SELECT FROM pg_class WHERE relowner = ${name}::regrole AND relkind IN ('r', 'p', 'm', 'f', 'S') AND relpersistence <> 't') THEN ${made}; END IF;`,
    `DROP OWNED BY ${role}; DROP ROLE ${role};`,
    `EXCEPTION WHEN dependent_objects_still_exist THEN ${made}; END $$;`,
  ].join(" ");
}

function postgres(login: string, access: DeviceAccess): GrantEngine {
  const role = `"${login}"`;
  const name = `'${login}'`;
  return {
    ...POSTGRES,
    // Full access is all the data, never `app`'s superuser rights (they reach the server itself).
    state: `SELECT 'opscrew-read'; SELECT 'opscrew-login=' || CASE WHEN NOT r.rolcanlogin OR r.rolsuper OR ${member("app")} OR NOT ${member("pg_read_all_data")} OR ${PUBLIC_CREATES} THEN 'other' WHEN ${member("pg_write_all_data")} THEN 'full' ELSE 'read-only' END FROM pg_roles r WHERE r.rolname = ${name};`,
    want: access,
    create: withPassword(`CREATE ROLE ${role} WITH LOGIN`),
    update: withPassword(`ALTER ROLE ${role} WITH LOGIN`),
    access:
      access === "read-only"
        ? `${CLOSE_PUBLIC} REVOKE pg_write_all_data FROM ${role}; GRANT pg_read_all_data TO ${role};`
        : `${CLOSE_PUBLIC} GRANT pg_read_all_data, pg_write_all_data TO ${role};`,
    drop: removed(login),
  };
}

/**
 * The monitoring login (research R7 "Postgres"): `LOGIN`, at most 3 connections, the password and
 * `pg_monitor`, every other attribute off. Its state is `monitor` only while it has exactly that:
 * a superuser, a member of `app` or a login that reads or writes the app's data is `other`, and so is
 * any login while all of them may create in `public`.
 */
function postgresMonitor(): GrantEngine {
  const role = `"${MONITOR_LOGIN}"`;
  const attributes =
    "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT 3";
  const more = ["app", "pg_read_all_data", "pg_write_all_data"].map(member).join(" OR ");
  return {
    ...POSTGRES,
    state: `SELECT 'opscrew-read'; SELECT 'opscrew-login=' || CASE WHEN NOT r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolconnlimit <> 3 OR ${more} OR NOT ${member("pg_monitor")} OR ${PUBLIC_CREATES} THEN 'other' ELSE 'monitor' END FROM pg_roles r WHERE r.rolname = '${MONITOR_LOGIN}';`,
    want: "monitor",
    create: withPassword(`CREATE ROLE ${role} WITH ${attributes}`),
    update: withPassword(`ALTER ROLE ${role} WITH ${attributes}`),
    access: `${CLOSE_PUBLIC} GRANT pg_monitor TO ${role};`,
    drop: removed(MONITOR_LOGIN),
  };
}

function mysql(kind: "mysql" | "mariadb", login: string, access: DeviceAccess): GrantEngine {
  const user = `'${login}'@'%'`;
  const binary = kind === "mysql" ? "mysql" : "mariadb";
  const privileges = MYSQL_PRIVILEGES.map((name) => `d.${name}_priv`).join(", ");
  // A grant on app.* first, so the revoke always has one to take back.
  const reset = `GRANT SELECT ON app.* TO ${user}; REVOKE ALL PRIVILEGES ON app.* FROM ${user};`;
  return {
    title: kind === "mysql" ? "MySQL" : "MariaDB",
    client: 'bash -c "$ROOT_CLIENT"',
    // Root's current password goes from inside the container into an option file that is bash's
    // here-string: the process of a `<(…)` would stay there, as these servers collect none (#547).
    rootClient: `${binary} --defaults-extra-file=/dev/fd/3 -N -B 3<<< $'[client]\\nuser=root\\npassword='${rootPassword(kind === "mysql" ? "MYSQL_ROOT_PASSWORD" : "MARIADB_ROOT_PASSWORD")}`,
    prelude: "",
    state: `SELECT 'opscrew-read'; SELECT CONCAT('opscrew-login=', IFNULL(CONCAT(${privileges}), 'none')) FROM mysql.user u LEFT JOIN mysql.db d ON d.User = u.User AND d.Host = u.Host AND d.Db = 'app' WHERE u.User = '${login}' AND u.Host = '%';`,
    want: MYSQL_PRIVILEGES.map((name) =>
      access === "full" || name === "Select" || name === "Show_view" ? "Y" : "N",
    ).join(""),
    create: [`CREATE USER ${user} IDENTIFIED BY '`, "';"],
    update: [`ALTER USER ${user} IDENTIFIED BY '`, "';"],
    access:
      access === "read-only"
        ? `${reset} GRANT SELECT, SHOW VIEW ON app.* TO ${user};`
        : `${reset} GRANT ALL PRIVILEGES ON app.* TO ${user};`,
    drop: `DROP USER IF EXISTS ${user};`,
    sessions: `SELECT CONCAT('KILL ', id, ';') FROM information_schema.processlist WHERE user = '${login}';`,
  };
}

function mongodb(login: string, access: DeviceAccess): GrantEngine {
  const roles =
    access === "read-only"
      ? '[{ role: "read", db: "app" }]'
      : '[{ role: "readWrite", db: "app" }, { role: "dbAdmin", db: "app" }]';
  return {
    title: "MongoDB",
    client: "mongosh --quiet --norc",
    prelude: `const a = db.getSiblingDB("admin"); a.auth(process.env.MONGO_INITDB_ROOT_USERNAME, ${MONGO_ROOT_PASSWORD});`,
    // The markers are built when the script runs, so a source line mongosh echoes never matches.
    state: `const u = a.getUser("${login}"); print("opscrew-" + "read"); if (u !== null) print("opscrew-" + "login=" + (u.roles.map((r) => r.db + "." + r.role).sort().join(",") || "none"));`,
    want: access === "read-only" ? "app.read" : "app.dbAdmin,app.readWrite",
    create: [`a.createUser({ user: "${login}", pwd: "`, `", roles: ${roles} });`],
    update: [`a.updateUser("${login}", { pwd: "`, `", roles: ${roles} });`],
    access: "",
    drop: `a.dropUser("${login}");`,
  };
}

/** The statements of `params`' kind for its login and access. */
export function grantEngine(params: GrantParams): GrantEngine {
  if (params.access === "monitor") return postgresMonitor();
  switch (params.kind) {
    case "postgres":
      return postgres(params.login, params.access);
    case "mysql":
    case "mariadb":
      return mysql(params.kind, params.login, params.access);
    case "mongodb":
      return mongodb(params.login, params.access);
  }
}
