/**
 * MySQL and MariaDB in a cluster. Neither can rename a database, and its views, triggers and routines
 * don't move with a table: what a restore sets aside is a copy, made and put back with their own tools.
 */
import { mysqlSettings, sqlAppPing } from "../../catalog";
import { DATABASES, databaseCount, mysqlCopy } from "../../workflow/snapshots";
import { loadOf, piped, refused } from "./shared";
import { type DatabaseSwap, type KubernetesDatabase, SET_ASIDE, WHOLE } from "./types";

interface Family {
  kind: "mysql" | "mariadb";
  /** Where it lists the files of its data. */
  files: string;
  /** Before a question about sizes, so that the answer isn't a day old. */
  fresh: string;
  /** Stops its own scheduled events, which would change the copy too, also after a restart. */
  eventsOff: string;
  eventsOn: string;
  /** Makes its client refuse a connection that isn't encrypted. */
  encrypted: string;
}

/** What it keeps on its volume besides its tables, in KiB: its log, at the size it has by default. */
const LOG_KB = 204_800;

const query = (kind: Family["kind"], host: string, sql: string, flags = "") =>
  `${kind} -h ${host} -u root${flags} -e "${sql}"`;
const ask = (kind: Family["kind"], host: string, sql: string) => query(kind, host, sql, " -N -B");

const dataSize = (fresh: string, more = "") =>
  `${fresh}SELECT ${more}COALESCE(CEIL(SUM(data_length + index_length) / 1024), 0)${more === "" ? "" : ")"} FROM information_schema.tables WHERE table_schema = 'app'`;

function swapOf({ kind, files, fresh, eventsOff, eventsOn }: Family): DatabaseSwap {
  const copy = (host: string, from: string, to: string) => {
    const { dump, load } = mysqlCopy(kind, host, from, to);
    return piped(dump, load);
  };
  const drop = (name: string) =>
    `DROP DATABASE IF EXISTS ${name}${WHOLE}; DROP DATABASE IF EXISTS ${name}`;
  const there = (host: string, name: string) =>
    `there="$(${ask(kind, host, `SELECT COUNT(*) FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = '${name}'`)})"`;
  const rootPassword = `${kind.toUpperCase()}_ROOT_PASSWORD`;
  return {
    needs: "volume",
    copies: true,
    answers: (host) => query(kind, host, "SELECT 1"),
    // It can't ask for its own disk: what the volume has, less what a file system keeps for itself.
    room: (host, volumeKb) =>
      ask(
        kind,
        host,
        dataSize(
          fresh,
          `CONCAT(GREATEST(0, ${Math.floor(volumeKb * 0.95) - LOG_KB} - (SELECT CEIL(SUM(FILE_SIZE) / 1024) FROM information_schema.${files})), ' ', `,
        ),
      ),
    left: (host) =>
      ask(
        kind,
        host,
        `SELECT DISTINCT REPLACE(SCHEMA_NAME, '${WHOLE}', '') FROM information_schema.SCHEMATA WHERE LEFT(SCHEMA_NAME, ${SET_ASIDE.length}) = '${SET_ASIDE}'`,
      ),
    aside: (host, name) =>
      `${query(kind, host, eventsOff)} && ${copy(host, "app", name)} && ${query(kind, host, `CREATE DATABASE ${name}${WHOLE}`)}`,
    back: (host, name) =>
      `${there(host, `${name}${WHOLE}`)} && { [ "$there" = 0 ] || { ${copy(host, name, "app")}; }; } && ${query(kind, host, `${drop(name)}; ${eventsOn}`)}`,
    done: (host, name) =>
      `${there(host, "app")} && [ "$there" = 1 ] && ${query(kind, host, `${drop(name)}; ${eventsOn}`)}`,
    byHand: (name) => ({
      save: `sh -c 'MYSQL_PWD="$${rootPassword}" ${kind === "mysql" ? "mysqldump" : "mariadb-dump"} -u root --single-transaction --routines --events --triggers ${name}'`,
      drop: `sh -c 'MYSQL_PWD="$${rootPassword}" ${kind} -u root -e "${drop(name)}; ${eventsOn}"'`,
    }),
  };
}

/** The accounts of a password's variable, in the order they change: root's own last. */
const ACCOUNTS: Readonly<Record<string, readonly string[]>> = {
  PASSWORD: ["'app'@'%%'"],
  ROOT_PASSWORD: ["'root'@'localhost'", "'root'@'%%'"],
};

/**
 * One statement with every new password, logged in with root's new one when it works already. Should it
 * stop between two accounts, root's old one still logs in and it runs again. A login sends the password,
 * and so does the statement: neither goes out but over TLS, which each server sets up by itself.
 */
const passwordsOf =
  ({ kind, encrypted }: Family) =>
  (host: string, variables: readonly string[]): string => {
    const prefix = `${kind.toUpperCase()}_`;
    const root = `${prefix}ROOT_PASSWORD`;
    const client = `${kind} ${encrypted} --connect-timeout=10`;
    const look = (user: string, variable: string) =>
      `MYSQL_PWD="$${variable}" ${client} -h ${host} -u ${user} -e 'SELECT 1' > /dev/null`;
    const accounts = variables
      .flatMap((variable) =>
        (ACCOUNTS[variable.slice(prefix.length)] ?? []).map((account) => ({ account, variable })),
      )
      .sort((a, b) => Number(a.variable === root) - Number(b.variable === root));
    return [
      `if ${look("root", `TO_${root}`)} 2>&1; then export MYSQL_PWD="$TO_${root}"`,
      `elif ${look("root", `FROM_${root}`)}; then export MYSQL_PWD="$FROM_${root}"`,
      `else ${refused(`${host} takes neither the old nor the new password; its answer is above. Nothing was changed in it.`)}; fi`,
      // On stdin: an argument shows in the node's list of processes.
      `printf "ALTER USER ${accounts.map(({ account }) => `${account} IDENTIFIED BY '%s'`).join(", ")};\\n" ${accounts.map(({ variable }) => `"$SET_${variable}"`).join(" ")} | ${client} -h ${host} -u root || ${refused(`${host} kept its old passwords, or has only some of the new ones; the reason is above.`)}`,
      // MySQL keeps a login that worked once, and lets a driver without TLS in only after that (#547).
      ...variables.map((variable) => {
        const user = variable === root ? "root" : "app";
        return `${look(user, `TO_${variable}`)} || ${refused(`${host} has the new passwords, but ${user} can't log in with its own; the reason is above.`)}`;
      }),
    ].join("\n");
  };

const rowOf = (family: Family): Omit<KubernetesDatabase, "command" | "writable" | "ready"> => ({
  user: { runAsUser: 999, runAsGroup: 999 },
  // The volume's own folder belongs to root and may hold `lost+found`, which would be a database.
  dataFolder: "data",
  environment: () => ({}),
  // A stop writes every changed page in memory to the disk first; at worst, as many as its memory holds.
  stopGraceSeconds: 300,
  clientMemoryMb: 64,
  loadMemoryMb: () => 256,
  login: () => DATABASES[family.kind].login,
  passwords: passwordsOf(family),
  // Its connection is encrypted.
  stored: (password) => password,
  size: (host) => ask(family.kind, host, dataSize(family.fresh)),
  load: loadOf,
  count: (part, host) => databaseCount(part, host) as string,
  restore: swapOf(family),
});

export const MYSQL: KubernetesDatabase = {
  ...rowOf({
    kind: "mysql",
    files: "INNODB_TABLESPACES",
    fresh: "SET SESSION information_schema_stats_expiry = 0; ",
    eventsOff: "SET PERSIST event_scheduler = OFF",
    eventsOn: "RESET PERSIST IF EXISTS event_scheduler; SET GLOBAL event_scheduler = DEFAULT",
    encrypted: "--ssl-mode=REQUIRED",
  }),
  command: ({ service, folder }) => [
    "docker-entrypoint.sh",
    "mysqld",
    `--datadir=${folder}`,
    // Nothing copies from it, and the log would fill the volume with every change of a month.
    "--disable-log-bin",
    ...mysqlSettings(service.memoryMb).map((line) => `--${line.replace(" = ", "=")}`),
  ],
  writable: ["/var/run/mysqld", "/tmp"],
  // Over TCP, which the server of the image's first start doesn't listen on.
  ready: ["bash", "-c", sqlAppPing('"$MYSQL_PASSWORD"')],
};

export const MARIADB: KubernetesDatabase = {
  ...rowOf({
    kind: "mariadb",
    files: "INNODB_SYS_TABLESPACES",
    fresh: "",
    eventsOff: "SET GLOBAL event_scheduler = OFF",
    eventsOn: "SET GLOBAL event_scheduler = DEFAULT",
    encrypted: "--ssl --ssl-verify-server-cert",
  }),
  command: ({ folder }) => ["docker-entrypoint.sh", "mariadbd", `--datadir=${folder}`],
  writable: ["/run/mysqld", "/tmp"],
  ready: ["bash", "-c", sqlAppPing('"$MARIADB_PASSWORD"', "mariadb-admin")],
};
