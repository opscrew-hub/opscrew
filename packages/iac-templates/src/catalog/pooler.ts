/**
 * PgBouncer beside a PostgreSQL with `pooler: pgbouncer` (050, plan 2.): the Compose service
 * `<db>-pooler` on the database's server and network, in session mode, which the app's web process
 * and cron reach the database through: a PHP request's connection gets a backend that an earlier
 * request warmed, instead of a new one. The release (`releaseVariables`) and the long-running
 * workers (`workerVariables`), which would each hold one of the pool's backends for as long as
 * they run, keep the direct address.
 *
 * It holds no data and mounts no file: its start command writes its settings and the runtime
 * login's password into `/tmp` from its environment, so a Portainer stack runs it the same way.
 */
import { type PlanService, poolerLimits } from "@opscrew/plan-schema";
import { shellQuote } from "../runtime/services";
import { OWNER_PASSWORD_ENV, POSTGRES_RUNTIME, RUNTIME_PASSWORD_ENV } from "./postgres-logins";
import { REPLICATOR_PASSWORD_ENV } from "./replica";
import type { ServiceHealthcheck } from "./types";

/** Where the app reaches the pooler: PgBouncer's own port. */
export const POOLER_PORT = 6432;

/** The pooler's memory limit, which design and server-fit count beside the database's. */
export const POOLER_MEMORY_MB = 32;

/** The pooler's settings and login file, in the container's `/tmp` (the image's user may write there). */
const INI = "/tmp/pgbouncer.ini";
const USERLIST = "/tmp/userlist.txt";

/**
 * PgBouncer's settings (research 6): the database `app` of `service`, on its own Compose name,
 * in session mode, each backend kept for the next client once `DISCARD ALL` reset it; SCRAM with
 * the client and the server from the runtime login's password in {@link USERLIST} (research 3);
 * the `extra_float_digits` drivers send ignored; no log line for each connection, which a PHP app
 * opens on every request. Session mode keeps everything a session may use (prepared statements
 * and their SQL `DEALLOCATE`, which pdo_pgsql built against libpq before 17 sends, `SET`, advisory
 * locks, `LISTEN`), so nothing in the app changes; a client beyond the pool's backends waits for
 * one, which a PHP request holds only while it runs. No admin login, and the runtime login may
 * read its statistics (`SHOW POOLS`). The pool's size and the clients' limit are the plan's (100).
 */
function settings(service: PlanService): string[] {
  const { poolSize, maxClients } = poolerLimits(service);
  return [
    "[databases]",
    `app = host=${service.name} port=5432 dbname=app`,
    "[pgbouncer]",
    "listen_addr = 0.0.0.0",
    `listen_port = ${POOLER_PORT}`,
    "auth_type = scram-sha-256",
    `auth_file = ${USERLIST}`,
    "pool_mode = session",
    "server_reset_query = DISCARD ALL",
    `default_pool_size = ${poolSize}`,
    `max_client_conn = ${maxClients}`,
    "ignore_startup_parameters = extra_float_digits",
    "log_connections = 0",
    "log_disconnections = 0",
    "admin_users =",
    `stats_users = ${POSTGRES_RUNTIME}`,
  ];
}

/**
 * The pooler's entrypoint, `/bin/sh -c <script>`: the script writes its settings and
 * {@link USERLIST} (both 0600) and starts PgBouncer in their place, without the database's
 * passwords in its environment. The password is written by the shell's own `printf`, so it is in
 * no process's arguments. Its environment has {@link RUNTIME_PASSWORD_ENV}: on a server from the
 * database's env file, which also holds the other two passwords; in a Portainer stack alone.
 * `replicated`: the database has a standby (057), so that env file, beside the primary and the
 * standby, also holds {@link REPLICATOR_PASSWORD_ENV}, which goes too.
 */
export function poolerStart(service: PlanService, replicated = false): string[] {
  const script = [
    "set -eu",
    "umask 077",
    `printf '%s\\n' ${settings(service).map(shellQuote).join(" ")} > ${INI}`,
    `printf '"%s" "%s"\\n' ${POSTGRES_RUNTIME} "$${RUNTIME_PASSWORD_ENV}" > ${USERLIST}`,
    `unset POSTGRES_PASSWORD ${OWNER_PASSWORD_ENV} ${RUNTIME_PASSWORD_ENV}${replicated ? ` ${REPLICATOR_PASSWORD_ENV}` : ""}`,
    `exec pgbouncer ${INI}`,
  ];
  return ["/bin/sh", "-c", script.join("; ")];
}

/**
 * Healthy once PgBouncer accepts a TCP connection, which needs no password: bash's `/dev/tcp`
 * opens one and closes it, which PgBouncer doesn't log (`pg_isready` would log a login attempt on
 * every check).
 */
export const POOLER_HEALTHCHECK: ServiceHealthcheck = {
  test: ["CMD", "bash", "-c", `</dev/tcp/127.0.0.1/${POOLER_PORT}`],
};
