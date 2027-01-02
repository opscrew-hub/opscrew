/** PostgreSQL in a cluster. A database there can be renamed, so setting it aside takes no time and no room. */
import { postgresImageVariant } from "@opscrew/plan-schema";
import { networkPasswords } from "../../catalog";
import { loginsLoadLeft } from "../../catalog/postgres-logins";
import { scramVerifier } from "../../catalog/scram";
import { shellQuote } from "../../runtime/services";
import { DATABASES, databaseCount } from "../../workflow/snapshots";
import { loadOf } from "./shared";
import { type DatabaseSwap, type KubernetesDatabase, SET_ASIDE } from "./types";

/** psql as the superuser on the server's own database `postgres`, each of `sql` by itself. */
const psqlEach = (host: string, sql: readonly string[], flags = "") =>
  `psql -X -q${flags} -h ${host} -U app -d postgres -v ON_ERROR_STOP=1 ${sql.map((one) => `-c ${shellQuote(one)}`).join(" ")}`;

const POSTGRES_SWAP: DatabaseSwap = {
  needs: "volume",
  copies: false,
  answers: (host) => psqlEach(host, ["SELECT 1"]),
  // The server asks for its own disk: no other Pod has the volume.
  room: (host) =>
    psqlEach(
      host,
      [
        "CREATE TEMP TABLE room (line text)",
        `COPY room FROM PROGRAM 'df -Pk "$PGDATA" | tail -n 1'`,
        "SELECT split_part(regexp_replace(line, ' +', ' ', 'g'), ' ', 4) || ' ' || pg_database_size('app') / 1024 FROM room",
      ],
      " -At",
    ),
  left: (host) =>
    psqlEach(
      host,
      [`SELECT datname FROM pg_database WHERE starts_with(datname, '${SET_ASIDE}') ORDER BY 1`],
      " -At",
    ),
  aside: (host, name) =>
    psqlEach(
      host,
      [
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'app'",
        `ALTER DATABASE app RENAME TO ${name}`,
        "CREATE DATABASE app TEMPLATE template0",
      ],
      " -o /dev/null",
    ),
  back: (host, name) =>
    `there="$(${psqlEach(host, [`SELECT count(*) FROM pg_database WHERE datname = '${name}'`], " -At")})" && { [ "$there" = 0 ] || ${psqlEach(host, ["DROP DATABASE IF EXISTS app WITH (FORCE)", `ALTER DATABASE ${name} RENAME TO app`])}; } && ${loginsLoadLeft(host)}`,
  done: (host, name) =>
    // Only with the app's own there: a swap cut between its two steps has all of the data aside.
    `there="$(${psqlEach(host, ["SELECT count(*) FROM pg_database WHERE datname = 'app'"], " -At")})" && [ "$there" = 1 ] && ${psqlEach(
      host,
      ["SET client_min_messages = warning", `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`],
    )}`,
  byHand: (name) => ({
    save: `pg_dump -U app -Fc ${name}`,
    drop: `dropdb -U app ${name}`,
  }),
};

export const POSTGRES: KubernetesDatabase = {
  command: () => ["docker-entrypoint.sh", "postgres"],
  // `postgres` in the Alpine images. The Debian one (pgvector) calls 999 that, and runs as any
  // user: with 70 for all three, an extension that changes the image finds the files its own.
  user: { runAsUser: 70, runAsGroup: 70 },
  // The volume's own folder belongs to root and may hold `lost+found`: initdb refuses both.
  dataFolder: "pgdata",
  environment: (dataFolder) => ({ PGDATA: dataFolder }),
  writable: ["/var/run/postgresql", "/tmp"],
  // During the image's first start, the server it sets the data up with has only a socket.
  ready: ["pg_isready", "-q", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
  // A stop writes what is in memory to the disk first.
  stopGraceSeconds: 120,
  onlyOn: (service) => (postgresImageVariant(service) === "postgis" ? "amd64" : undefined),
  clientMemoryMb: 64,
  loadMemoryMb: () => 256,
  login: () => DATABASES.postgres.login,
  passwords: networkPasswords,
  stored: scramVerifier,
  size: (host) => psqlEach(host, ["SELECT pg_database_size('app') / 1024"], " -At"),
  load: loadOf,
  count: (part, host) => databaseCount(part, host) as string,
  restore: POSTGRES_SWAP,
};
