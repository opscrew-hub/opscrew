/**
 * The load of a managed cloud's dump on the app's new server against the local Docker (feature 104,
 * plan.md decision 10): the rights and the makers in it name logins of that cloud, which the server
 * doesn't have. PostgreSQL with one login and with the app's two, and MySQL's one database. It pulls
 * the pinned images, so it runs only with OPSCREW_DOCKER_TESTS=1, and removes what it made.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dialStdioTransport, dockerClient, volumeCarrier } from "@opscrew/connector-docker";
import { NodeStreamRunner } from "@opscrew/core";
import {
  IMAGES,
  loginsCheck,
  loginsSetup,
  OWNER_PASSWORD_ENV,
  RUNTIME_PASSWORD_ENV,
} from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkCopiedMysqlDump,
  dumpMysqlDatabase,
  emptyMysqlDatabase,
  removeMysqlDumpVolume,
  restoreMysqlDatabase,
} from "./sides/mysql";
import {
  checkCopiedDump,
  dumpPostgres,
  type MovePostgres,
  removeDumpVolume,
  restoreCheckedDump,
} from "./sides/postgres";
import type { SideDocker } from "./sides/types";

function skipReason(): string | undefined {
  if (process.env.OPSCREW_DOCKER_TESTS !== "1") return "set OPSCREW_DOCKER_TESTS=1 to run it";
  const info = spawnSync("docker", ["info", "--format", "{{.OSType}}"], { encoding: "utf8" });
  return info.status === 0 && info.stdout.trim() === "linux"
    ? undefined
    : "no Docker engine for Linux containers is running";
}

const reason = skipReason();
if (reason) console.warn(`[agents] skipping the load of a cloud's dump: ${reason}`);

/** Runs the docker CLI; a failure fails the test with its error output. */
function docker(...args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

describe.skipIf(reason !== undefined)("a cloud's dump on the new server, against Docker", () => {
  const app = `opscrew-test-${randomBytes(4).toString("hex")}`;
  const network = `${app}_internal`;
  const password = randomBytes(12).toString("hex");
  const ownerPassword = randomBytes(12).toString("hex");
  const runner = new NodeStreamRunner();
  const transport = dialStdioTransport(() => runner.open("docker", ["system", "dial-stdio"]));
  const client = dockerClient(transport);
  const side: SideDocker = {
    client,
    carrier: volumeCarrier(client, IMAGES.busybox.ref),
    close: async () => {},
  };
  const names: string[] = [];

  /** Starts the database `service` and waits until it takes connections over the network. */
  async function start(service: string, image: string, env: string[], ready: string[]) {
    const name = `${app}-${service}`;
    names.push(name);
    const variables = env.flatMap((one) => ["-e", one]);
    const where = ["--network", network, "--network-alias", service];
    docker("run", "-d", "--name", name, ...where, ...variables, image);
    for (let attempt = 0; ; attempt++) {
      if (spawnSync("docker", ["exec", name, ...ready]).status === 0) return;
      if (attempt > 240) throw new Error(`${name} did not become ready`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  const postgres = (service: string, ...env: string[]) =>
    start(
      service,
      IMAGES.postgres.ref,
      ["POSTGRES_USER=app", "POSTGRES_DB=app", `POSTGRES_PASSWORD=${password}`, ...env],
      ["pg_isready", "-h", "127.0.0.1", "-U", "app", "-d", "app"],
    );
  const query = (service: string, sql: string) =>
    docker("exec", `${app}-${service}`, "psql", "-X", "-U", "app", "-d", "app", "-tAc", sql);
  const login = (service: string): MovePostgres => ({
    app,
    project: app,
    service,
    password,
    redact: (text) => text,
  });
  const mysql = (service: string, user: string, sql: string, database = "app") =>
    docker(
      "exec",
      "-e",
      `MYSQL_PWD=${password}`,
      `${app}-${service}`,
      "mysql",
      "-h127.0.0.1",
      `-u${user}`,
      "-N",
      "-B",
      "-e",
      sql,
      database,
    );

  beforeAll(() => {
    docker("network", "create", network);
  });

  afterAll(async () => {
    await removeDumpVolume(client, app).catch(() => {});
    await removeMysqlDumpVolume(client, { app, service: "mysql" }).catch(() => {});
    for (const name of names) spawnSync("docker", ["rm", "-fv", name]);
    spawnSync("docker", ["network", "rm", network]);
    await transport.close?.();
  }, 120_000);

  it("leaves out PostgreSQL's logins of the cloud, with one login and with two", async () => {
    await postgres("cloud");
    await postgres("db");
    await postgres(
      "two",
      `${OWNER_PASSWORD_ENV}=${ownerPassword}`,
      `${RUNTIME_PASSWORD_ENV}=${randomBytes(12).toString("hex")}`,
    );
    query(
      "cloud",
      "CREATE ROLE cloud_admin; CREATE ROLE cloud_reader; CREATE TABLE orders (id serial PRIMARY KEY, item text); INSERT INTO orders (item) VALUES ('tea'), ('cake'); ALTER TABLE orders OWNER TO cloud_admin; GRANT SELECT ON orders TO cloud_reader; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO cloud_reader; GRANT USAGE ON SCHEMA public TO cloud_reader;",
    );
    // What the two logins get back: an own table, the database's setting and its limit.
    query(
      "cloud",
      "CREATE ROLE app_runtime; CREATE TABLE carts (id int); ALTER TABLE carts OWNER TO app_runtime; ALTER DATABASE app SET work_mem TO '9MB'; ALTER DATABASE app CONNECTION LIMIT 40; REVOKE CONNECT ON DATABASE app FROM PUBLIC; GRANT CONNECT ON DATABASE app TO cloud_reader;",
    );
    const digest = await dumpPostgres(side, login("cloud"));
    await checkCopiedDump(side, login("db"), digest);
    // As it is, the dump doesn't load: these logins aren't there.
    await expect(restoreCheckedDump(side, login("db"))).rejects.toThrow("cloud_");
    await restoreCheckedDump(side, { ...login("db"), foreign: true });
    const items = "SELECT string_agg(item, ',' ORDER BY id) FROM orders";
    expect(query("db", items)).toBe("tea,cake");
    const owner = "SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'orders'";
    expect(query("db", owner)).toBe("app");

    docker("exec", `${app}-two`, "sh", "-c", loginsSetup("db"));
    await restoreCheckedDump(side, { ...login("two"), ownerPassword, foreign: true });
    expect(query("two", items)).toBe("tea,cake");
    expect(query("two", owner)).toBe("app_owner");
    const now =
      "SELECT concat_ws(' ', (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'carts'), current_setting('work_mem'), datconnlimit, has_database_privilege('app_runtime', 'app', 'CONNECT')) FROM pg_database WHERE datname = 'app'";
    expect(query("two", now)).toBe("app_runtime 9MB 40 t");
    docker("exec", `${app}-two`, "sh", "-c", loginsCheck());
  }, 300_000);

  it("gives MySQL's routines, triggers and views to the app's login, which keeps its rights", async () => {
    const env = [
      "MYSQL_DATABASE=app",
      "MYSQL_USER=app",
      `MYSQL_PASSWORD=${password}`,
      `MYSQL_ROOT_PASSWORD=${password}`,
    ];
    const ready = ["mysqladmin", "-h127.0.0.1", "-uapp", `-p${password}`, "ping"];
    await start("mysqlcloud", IMAGES.mysql.ref, env, ready);
    await start("mysql", IMAGES.mysql.ref, env, ready);
    mysql(
      "mysqlcloud",
      "root",
      "CREATE USER 'cloud_admin'@'%'; CREATE TABLE orders (id int PRIMARY KEY, note text); INSERT INTO orders VALUES (1, 'DEFINER=`a`@`b` stays'); CREATE DEFINER='cloud_admin'@'%' VIEW all_orders AS SELECT * FROM orders; CREATE DEFINER='cloud_admin'@'%' PROCEDURE one() SELECT 1; CREATE DEFINER='cloud_admin'@'%' TRIGGER t BEFORE INSERT ON orders FOR EACH ROW SET NEW.note = 'made'; CREATE DEFINER='cloud_admin'@'%' EVENT e ON SCHEDULE EVERY 1 YEAR STARTS '2040-01-01' DO SELECT 1;",
    );
    // The database's own settings, which its tables have too, and a row over the tools' usual limit.
    mysql(
      "mysqlcloud",
      "root",
      "ALTER DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE TABLE people (name varchar(20) COLLATE utf8mb4_unicode_ci PRIMARY KEY); INSERT INTO people VALUES ('ada'); CREATE TABLE photos (id int PRIMARY KEY, data longblob); INSERT INTO photos VALUES (1, REPEAT(UNHEX('00FF0A0D'), 5 * 1024 * 1024)), (2, REPEAT(UNHEX('00FF0A0D'), 10 * 1024 * 1024));",
    );
    mysql("mysql", "app", "CREATE TABLE stale (id int)");
    const db = { app, project: app, service: "mysql", kind: "mysql" as const, password };
    // The same volume holds the dump: only the source differs.
    const digest = await dumpMysqlDatabase(side, { ...db, service: "mysqlcloud" });
    const copy = async (name: string) => {
      const from = await side.carrier.readVolume({
        kind: "volume",
        name: `opscrew-move-dump-${app}-mysqlcloud`,
      });
      await client.createVolume(name);
      await side.carrier.writeVolume({ kind: "volume", name }, from);
    };
    await copy(`opscrew-move-dump-${app}-mysql`);
    await removeMysqlDumpVolume(client, { app, service: "mysqlcloud" });
    await checkCopiedMysqlDump(side, db, digest);
    await restoreMysqlDatabase(side, db);
    expect(mysql("mysql", "app", "SHOW TABLES")).toBe("all_orders\norders\npeople\nphotos");
    expect(mysql("mysql", "app", "SELECT note FROM all_orders")).toBe("DEFINER=`a`@`b` stays");
    expect(mysql("mysql", "app", "CALL one()")).toBe("1");
    mysql("mysql", "app", "INSERT INTO orders VALUES (2, 'x')");
    expect(mysql("mysql", "app", "SELECT note FROM orders WHERE id = 2")).toBe("made");
    const makers =
      "SELECT DEFINER FROM information_schema.VIEWS WHERE TABLE_SCHEMA = 'app' UNION SELECT DEFINER FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app' UNION SELECT DEFINER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'app' UNION SELECT DEFINER FROM information_schema.EVENTS WHERE EVENT_SCHEMA = 'app'";
    expect(mysql("mysql", "root", makers)).toBe("app@%");
    // A table that the app makes after the move joins an old one.
    mysql(
      "mysql",
      "app",
      "CREATE TABLE notes (name varchar(20)); INSERT INTO notes VALUES ('ADA')",
    );
    expect(mysql("mysql", "app", "SELECT people.name FROM people JOIN notes USING (name)")).toBe(
      "ada",
    );
    expect(mysql("mysql", "app", "SELECT id, LENGTH(data), MD5(data) FROM photos")).toBe(
      mysql("mysqlcloud", "app", "SELECT id, LENGTH(data), MD5(data) FROM photos"),
    );
    expect(mysql("mysql", "root", "SELECT @@GLOBAL.max_allowed_packet")).toBe(
      mysql("mysqlcloud", "root", "SELECT @@GLOBAL.max_allowed_packet"),
    );
    await emptyMysqlDatabase(side, db);
    expect(mysql("mysql", "app", "SHOW TABLES")).toBe("");
  }, 300_000);
});
