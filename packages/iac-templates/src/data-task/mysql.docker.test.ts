/**
 * The data task's own program on real MySQL (feature 104, SC-10403): the pinned image's programs
 * against MySQL 8.0 and the catalog's 8.4, signed in over TLS as a user with the rights that a
 * managed database gives its first one, which is not root.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { cut, DataTaskWorld, PASSWORD } from "./__fixtures__/world";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on MySQL: ${reason}`);

const HOOK_MS = 600_000;
/** root's own: the image can't take one like the app's. */
const ROOT = randomBytes(12).toString("hex");
const DISK = String(20 * 1024 ** 3);
const RIGHTS =
  "SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, RELOAD, PROCESS, REFERENCES, INDEX, ALTER, SHOW DATABASES, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, REPLICATION SLAVE, REPLICATION CLIENT, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, CREATE USER, EVENT, TRIGGER";

/** What an app has, `rows` rows in each table; the source's differ from the live one's. */
const app = (rows: number) => `
CREATE TABLE items (id BIGINT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(200) UNIQUE, photo BLOB);
CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, item BIGINT, note TEXT, len INT GENERATED ALWAYS AS (CHAR_LENGTH(note)) STORED, FOREIGN KEY (item) REFERENCES items (id));
CREATE TABLE \`odd \`\`name\` (v TEXT);
SET SESSION cte_max_recursion_depth = 10000;
INSERT INTO items (name, photo) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) SELECT CONCAT('предмет ', i), UNHEX('00FF0A0D5C27') FROM n;
INSERT INTO orders (item, note) SELECT id, CONCAT('order ', id, '\\nDEFINER=\`a\`@\`b\` isn''t one') FROM items;
CREATE VIEW totals AS SELECT COUNT(*) AS n FROM orders;
CREATE TRIGGER stamp BEFORE INSERT ON orders FOR EACH ROW SET NEW.note = CONCAT(NEW.note, '!');
CREATE PROCEDURE one() SELECT 1;
CREATE FUNCTION two() RETURNS INT DETERMINISTIC RETURN 2;`;

describe.skipIf(reason !== undefined).each([
  { version: "8.0", image: "mysql:8.0" },
  { version: "8.4", image: IMAGES.mysql.ref },
])("the data task on MySQL $version", ({ version, image }) => {
  const world = new DataTaskWorld("mysql", `my${version.replace(".", "")}`);
  const live = "live";
  const copy = "copy";

  /** `text` as `user` on `host`, over TCP, where the app's user is known by any address. */
  const sql = (host: string, text: string, database = "", user = "root") =>
    world.exec(
      host,
      [
        "mysql",
        "-h127.0.0.1",
        "--default-character-set=utf8mb4",
        "-N",
        "-B",
        "-u",
        user,
        database,
      ].filter((one) => one !== ""),
      text,
      { MYSQL_PWD: user === "root" ? ROOT : PASSWORD },
    );

  /** The app's database made anew on `host`, as its user makes it, and no run's leavings. */
  function fresh(host: string, rows: number): void {
    sql(
      host,
      `DROP USER IF EXISTS opscrew_data;
ALTER USER opscrew ACCOUNT UNLOCK;
DROP DATABASE IF EXISTS app;
CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
    );
    if (rows > 0) sql(host, app(rows), "app", "opscrew");
  }

  const orders = () => sql(live, "SELECT COUNT(*) FROM orders;", "app", "opscrew");
  const locked = () =>
    sql(live, "SELECT account_locked FROM mysql.user WHERE user = 'opscrew';") === "Y";
  /** Every login, owner and setting that has to be as it was. */
  const look = () =>
    sql(
      live,
      `SELECT user, host, account_locked FROM mysql.user ORDER BY 1;
SHOW CREATE DATABASE app;
SELECT TABLE_NAME, TABLE_TYPE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' ORDER BY 1;
SELECT ROUTINE_NAME, DEFINER FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app' ORDER BY 1;
SELECT TRIGGER_NAME, DEFINER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'app';
SELECT TABLE_NAME, DEFINER FROM information_schema.VIEWS WHERE TABLE_SCHEMA = 'app';`,
    );
  const run = (job: string, env: Record<string, string> = {}, script?: string) =>
    world.task(
      { DATA_JOB: job, DATA_HOST: live, DATA_PORT: "3306", DATA_NAME: "app", ...env },
      script,
    );
  const copies = (env: Record<string, string> = {}, script?: string) =>
    run(
      "copy",
      { DATA_SOURCE_HOST: copy, DATA_DISK_BYTES: DISK, DATA_RUN: "snap-1", ...env },
      script,
    );

  beforeAll(async () => {
    world.pull([image, IMAGES.mysql.ref].filter((one) => !hasImage(one)));
    for (const host of [live, copy]) {
      await world.start(host, image, { MYSQL_ROOT_PASSWORD: ROOT }, [
        "mysqladmin",
        "ping",
        "-h127.0.0.1",
      ]);
      sql(
        host,
        `SET GLOBAL log_bin_trust_function_creators = 1;
CREATE USER opscrew IDENTIFIED BY '${PASSWORD.replace(/[\\']/g, "\\$&")}';
GRANT ${RIGHTS} ON *.* TO opscrew WITH GRANT OPTION;`,
      );
      fresh(host, host === live ? 40 : 25);
    }
  }, HOOK_MS);
  afterAll(() => world.remove(), HOOK_MS);

  it("checks every table of every database", () => {
    const { status, last, output } = run("check");
    expect(output).toContain("count of=live database=app tables=3 rows=80");
    expect(last).toBe("done job=check databases=1 tables=3 rows=80");
    expect(status).toBe(0);
  });

  it("checks an empty database, and puts an empty copy in the live one's place", () => {
    fresh(live, 0);
    expect(run("check").last).toBe("done job=check databases=1 tables=0 rows=0");
    fresh(live, 40);
    fresh(copy, 0);
    expect(copies().last).toBe("done job=copy tables=0 rows=0");
    fresh(copy, 25);
  });

  it("puts a copy in the live one's place, and leaves its owner and settings", () => {
    fresh(live, 40);
    const before = look();
    const { last, output } = copies();
    expect(last).toBe("done job=copy tables=3 rows=50");
    expect(output).toContain("count of=source tables=3 rows=50");
    expect(orders()).toBe("25");
    expect(sql(live, "SELECT name, HEX(photo) FROM items WHERE id = 1;", "app", "opscrew")).toBe(
      "предмет 1\t00FF0A0D5C27",
    );
    expect(
      sql(
        live,
        "SELECT note = 'order 1\\nDEFINER=`a`@`b` isn''t one', len FROM orders WHERE id = 1;",
        "app",
      ),
    ).toBe("1\t33");
    sql(live, "INSERT INTO orders (item, note) VALUES (1, 'new');", "app", "opscrew");
    expect(sql(live, "SELECT id > 25, note FROM orders ORDER BY id DESC LIMIT 1;", "app")).toBe(
      "1\tnew!",
    );
    // The same run again changes nothing.
    expect(copies().last).toBe("done job=copy tables=3 rows=51");
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toContain("reason=no-way-back");
    expect(run("finish", { DATA_RUN: "other" }).last).toContain("reason=other-run");
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
    expect(look()).toBe(before);
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
  });

  it("ends the app's connections before it empties the database", () => {
    fresh(live, 40);
    const app = world.background(
      live,
      ["mysql", "-h127.0.0.1", "-uopscrew", "app", "-e", "SELECT SLEEP(600) FROM orders LIMIT 1"],
      { MYSQL_PWD: PASSWORD },
    );
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    app.kill();
    expect(orders()).toBe("25");
  });

  it.each([
    ["before its own user is made", "make_keeper() {", false, true],
    ["with the app locked out and nothing changed", "  note emptied", true, true],
    ["before the database is filled", '  cat "$work/anew"', true, undefined],
    ["while it loads", `  echo "SELECT 'loaded';"`, true, false],
    ["before the app may come back", "opened() {", true, false],
    ["before the app comes back", "  let_in\n}\n\n# Goes on", true, undefined],
  ])("goes on after a cut %s", (_name, at, lockedOut, wayBack) => {
    fresh(live, 40);
    const before = look();
    const cutRun = cut(world.script, at);
    expect(copies({}, cutRun).status).not.toBe(0);
    expect(locked()).toBe(lockedOut);
    if (lockedOut) expect(run("check").last).toContain("reason=locked app=out");
    if (wayBack !== undefined) {
      const { last } = run("undo", { DATA_RUN: "snap-1" });
      if (wayBack) {
        expect(last).toBe("done job=undo");
        expect(orders()).toBe("40");
        expect(look()).toBe(before);
      } else {
        expect(last).toContain("failed job=undo step=undo reason=no-way-back");
      }
    }
    // Twice: what a cut run leaves is enough for the next to be cut as well. Only the last one has
    // nothing left to load.
    expect(copies({}, cutRun).status === 0).toBe(at.startsWith("  let_in"));
    if (wayBack === false) {
      copies({}, cut(world.script, "waits_for() {"));
      expect(run("undo", { DATA_RUN: "snap-1" }).last).toContain("reason=no-way-back");
    }
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    expect(orders()).toBe("25");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before);
  });

  it.each(["app.sql", "app.sql.gz"])("dumps to %s and loads it, without its users", (name) => {
    fresh(live, 40);
    sql(live, "CREATE DEFINER = 'root'@'localhost' VIEW theirs AS SELECT 1;", "app");
    const dump = run("dump", { DATA_FILE: name });
    expect(dump.last).toMatch(/^done job=dump tables=3 rows=80 bytes=\d+$/);
    const [, sha = ""] = /sha256=([0-9a-f]{64})/.exec(dump.output) ?? [];
    fresh(live, 3);
    const load = {
      DATA_FILE: name,
      DATA_RUN: "move-1",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: "9000000",
      DATA_OWNERS: "drop",
    };
    expect(run("load", { ...load, DATA_SHA256: "0".repeat(64) }).last).toContain(
      "reason=other-file",
    );
    expect(run("load", { ...load, DATA_FILE: "none.sql" }).last).toContain("reason=no-file");
    expect(run("load", { ...load, DATA_SHA256: sha }).last).toBe("done job=load tables=3 rows=80");
    expect(orders()).toBe("40");
    expect(look()).toContain("theirs\topscrew@%");
    expect(sql(live, "SELECT note LIKE '%DEFINER=`a`@`b`%' FROM orders WHERE id = 1;", "app")).toBe(
      "1",
    );
  });

  it("refuses what it can't load, before any change", () => {
    fresh(live, 40);
    const before = look();
    expect(copies({ DATA_DISK_BYTES: "1000000" }).last).toMatch(
      /failed job=copy step=space reason=no-space app=in needs=\d+ disk=1000000$/,
    );
    const newer = world.script.replace("from=$(version origin)", "from=9999");
    expect(copies({}, newer).last).toBe("failed job=copy step=versions reason=newer-engine app=in");
    sql(live, "SET GLOBAL log_bin_trust_function_creators = 0;");
    expect(copies().last).toBe("failed job=copy step=triggers reason=no-triggers app=in");
    sql(live, "SET GLOBAL log_bin_trust_function_creators = 1;");
    run("dump", { DATA_FILE: "half.sql" });
    const half = world.script.replace("same_file\n", 'same_file\n  sed -i "\\$d" "$file"\n');
    expect(
      run(
        "load",
        { DATA_FILE: "half.sql", DATA_RUN: "m", DATA_DISK_BYTES: DISK, DATA_SOURCE_BYTES: "1" },
        half,
      ).last,
    ).toContain("reason=cut-file app=in");
    expect(orders()).toBe("40");
    expect(look()).toBe(before);
  });

  it("says that the app is out when a load fails, never prints the password or a row, and goes on", () => {
    fresh(live, 40);
    const failing = (text: string) =>
      copies(
        {},
        world.script.replace("replace dumped -h", () => `replace printf '%s\\n' "${text}" -h`),
      );
    const said = failing(
      "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '$(quoted \"as $DATA_PASSWORD said\")';",
    );
    expect(said.last).toMatch(
      /^failed job=copy step=load reason=error app=out text=ERROR 1644 .*as \(hidden\) said$/,
    );
    expect(said.output).not.toContain(PASSWORD);
    expect(locked()).toBe(true);
    const twice = failing(
      "CREATE TABLE t (v VARCHAR(20) PRIMARY KEY); INSERT INTO t VALUES ('secret-row'), ('secret-row');",
    );
    expect(twice.last).toContain("Duplicate entry for key");
    expect(twice.output).not.toContain("secret-row");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    expect(orders()).toBe("25");
  });

  it("says which login or address is wrong", () => {
    expect(run("check", { DATA_USER: "nobody" }).last).toContain("reason=login");
    expect(run("check", { DATA_HOST: "nowhere" }).last).toContain("reason=unreachable");
    expect(run("check", { DATA_NAME: "missing" }).last).toBe(
      "failed job=check step=read reason=no-database app=in",
    );
  });
});
