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
import { type After, type CutState, walk } from "./__fixtures__/states";
import { cut, DataTaskWorld, inject, PASSWORD, until, words } from "./__fixtures__/world";
import { EMPTY_MYSQL_DUMP } from "./mysql";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on MySQL: ${reason}`);

const HOOK_MS = 600_000;
/** root's own: the image can't take one like the app's. */
const ROOT = randomBytes(12).toString("hex");
const QUOTED = `'${PASSWORD.replace(/[\\']/g, "\\$&")}'`;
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
DROP DATABASE IF EXISTS opscrew_data_try;
DROP DATABASE IF EXISTS opscrew_data_events;
DROP DATABASE IF EXISTS other;
ALTER USER opscrew IDENTIFIED BY ${QUOTED} ACCOUNT UNLOCK;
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
      `SELECT user, host, plugin, account_locked FROM mysql.user ORDER BY 1;
SHOW DATABASES;
SHOW CREATE DATABASE app;
SELECT TABLE_NAME, TABLE_TYPE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app' ORDER BY 1;
SELECT ROUTINE_NAME, DEFINER FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app' ORDER BY 1;
SELECT TRIGGER_NAME, DEFINER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'app';
SELECT TABLE_NAME, DEFINER FROM information_schema.VIEWS WHERE TABLE_SCHEMA = 'app';`,
    );
  /** The app's events there, with whether each runs and as whom. */
  const events = (host: string) =>
    sql(
      host,
      "SELECT EVENT_NAME, DEFINER, STATUS, SQL_MODE, EVENT_COMMENT, INTERVAL_VALUE, EVENT_DEFINITION FROM information_schema.EVENTS WHERE EVENT_SCHEMA = 'app' ORDER BY 1;",
    );
  /** One that writes all the time, and one that is off. */
  const EVENTS = `SET SESSION sql_mode = 'ANSI_QUOTES';
CREATE EVENT ticks ON SCHEDULE EVERY 1 SECOND COMMENT 'one a second' DO INSERT INTO orders (note) VALUES ('tick');
CREATE EVENT sleeps ON SCHEDULE EVERY 1 SECOND DISABLE DO DELETE FROM orders;`;
  const run = (job: string, env: Record<string, string> = {}, script?: string) =>
    world.task(
      { DATA_JOB: job, DATA_HOST: live, DATA_PORT: "3306", DATA_NAME: "app", ...env },
      script,
    );
  /** What the app finds now: `out`, how many orders a whole database has, or `broken`. */
  function finds(): string {
    const { status, output } = world.attempt(
      [
        ...[
          "exec",
          "-e",
          "MYSQL_PWD",
          world.name(live),
          "mysql",
          "-h127.0.0.1",
          "-uopscrew",
          "-NB",
        ],
        "app",
        "-e",
        "SELECT CONCAT((SELECT COUNT(*) FROM orders), IF((SELECT COUNT(*) FROM items) = (SELECT n FROM totals), '', ' broken'))",
      ],
      { MYSQL_PWD: PASSWORD },
    );
    if (/Access denied for user|Account is locked/.test(output)) return "out";
    return status === 0 ? output.trim() : "broken";
  }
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
CREATE USER opscrew IDENTIFIED BY ${QUOTED};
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

  it("empties the database while several copies of the app keep connecting", () => {
    fresh(live, 40);
    // Each opens a connection, writes, and opens the next at once, whatever it was told.
    const write = "INSERT INTO orders (item, note) VALUES (1, 'again')";
    const again = `until [ -e /tmp/stop ]; do mysql -h127.0.0.1 -uopscrew app -e "${write}"; done`;
    const apps = Array.from({ length: 6 }, () =>
      world.background(live, ["sh", "-c", again], { MYSQL_PWD: PASSWORD }),
    );
    try {
      // Nothing they write while it loads gets in: the counts are the copy's.
      expect(copies().last).toMatch(/^done job=copy tables=3 rows=\d+$/);
      const had = Number(orders());
      expect(had).toBeGreaterThanOrEqual(25);
      sql(live, "SELECT SLEEP(2);");
      expect(Number(orders())).toBeGreaterThan(had);
    } finally {
      world.exec(live, ["touch", "/tmp/stop"], "");
      for (const one of apps) one.kill();
    }
    sql(live, "SELECT SLEEP(1);");
    world.exec(live, ["rm", "/tmp/stop"], "");
    run("finish", { DATA_RUN: "snap-1" });
  });

  it("says how large the databases are, and changes nothing", () => {
    fresh(live, 40);
    const before = look();
    expect(run("look").last).toMatch(
      /^done job=look run=- at=- app=in back=yes free=yes bytes=\d{4,} others=\d+$/,
    );
    expect(look()).toBe(before);
    expect(run("look", { DATA_HOST: "nowhere" }).last).toContain("reason=unreachable app=unknown");
  });

  it.each([
    ["before its own user is made", "make_keeper() {", false, true],
    ["with the app locked out and nothing changed", "  note emptied", true, true],
    ["before the database is filled", '  cat "$work/anew"', true, undefined],
    ["while it loads", `  echo "SELECT 'loaded';"`, true, false],
    ["before the app may come back", "opened() {", true, false],
    ["before the app comes back", "  let_in\n}\n\nresumed() {", true, undefined],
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
        expect(last).toBe(`done job=undo back=${lockedOut ? "yes" : "no"}`);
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
      copies({}, cut(world.script, '  if ! lock_out "$(sed'));
      expect(run("undo", { DATA_RUN: "snap-1" }).last).toContain("reason=no-way-back");
    }
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    expect(orders()).toBe("25");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before);
  });

  /** Where a run is cut, from an app that has its data or, last, from one whose database is empty. */
  const whole: After = {
    copy: "done 25",
    "copy other": "done 25",
    undo: "nothing 40",
    "undo other": "nothing 40",
    finish: "done 40",
    "finish other": "done 40",
    check: "done 40",
  };
  const locks: After = {
    ...whole,
    undo: "done 40",
    "undo other": "other-run out",
    finish: "unfinished out",
    "finish other": "other-run out",
    check: "locked out",
  };
  const emptied: After = { ...locks, undo: "no-way-back out" };
  const loaded: After = {
    copy: "done 25",
    "copy other": "other-run 25",
    undo: "no-way-back 25",
    "undo other": "other-run 25",
    finish: "done 25",
    "finish other": "other-run 25",
    check: "done 25",
  };
  const LETS_IN = "  let_in\n}\n\nresumed() {";
  const cuts: [name: string, at: string, app: string, after: After, half?: true][] = [
    ["while the source is tried", "  loads=$?", "40", whole],
    ["before its own user is made", "make_keeper() {", "40", whole],
    [
      "before the app is locked out",
      '  if ! lock_out "$(sed',
      "40",
      {
        ...locks,
        "undo other": "other-run 40",
        finish: "unfinished 40",
        "finish other": "other-run 40",
        check: "done 40",
      },
    ],
    ["with the app locked out and nothing changed", "  note emptied", "out", locks],
    ["before what was loaded is compared", "  step=compare", "out", emptied],
    [
      "before the app comes back",
      LETS_IN,
      "out",
      {
        ...loaded,
        "copy other": "other-run out",
        undo: "no-way-back out",
        "undo other": "other-run out",
        "finish other": "other-run out",
        check: "locked out",
      },
    ],
    ["once the app is back", "finished() {", "25", loaded],
    [
      "with a password of its own",
      '  me=$(echo "SELECT CURRENT_USER();" | live) || broke "$err"\n  return 1',
      "out",
      emptied,
      true,
    ],
    ["while the source is tried again", "  loads=$?", "out", emptied, true],
    ["before the lock is back", '  if ! lock_out "$(sed', "out", emptied, true],
    ["with the lock back", "  note emptied", "out", emptied, true],
    ["before it is loaded again", '  cat "$work/anew"', "out", emptied, true],
    ["once it is loaded again", '  leave || broke "$err"', "out", emptied, true],
  ];
  it.skipIf(version !== "8.4").each(cuts)(
    "never shows the app a part of the data, and says how it is, after a cut %s",
    (name, at, has, after, half) => {
      fresh(live, 40);
      const before = look();
      const state: CutState = {
        name,
        app: has,
        make: () => {
          fresh(live, 40);
          if (half) {
            copies({}, cut(world.script, "  step=compare"));
            sql(live, "SET FOREIGN_KEY_CHECKS = 0; DELETE FROM items WHERE id > 5;", "app");
          }
          expect(copies({}, cut(world.script, at)).status).not.toBe(0);
        },
        after,
      };
      const does = (job: string, env: Record<string, string>) =>
        job === "copy" ? copies(env) : run(job, env);
      expect(
        walk(state, { app: finds, run: does, clean: () => expect(look()).toBe(before) }),
      ).toEqual(after);
    },
    1_200_000,
  );

  it("says that the app is out when the server is gone while it loads", () => {
    for (const from of ["whole", "emptied"]) {
      fresh(live, 40);
      if (from === "emptied") copies({}, cut(world.script, "  step=compare"));
      const gone = world.script.replace("  ended=$?\n", "  ended=1\n  DATA_HOST=nowhere\n");
      expect(copies({}, gone).last).toMatch(/reason=unreachable app=out/);
      expect(finds()).toBe("out");
      // A run that can't look at all doesn't say that the app is in.
      expect(copies({ DATA_HOST: "nowhere" }).last).toContain("reason=unreachable app=unknown");
      expect(copies().last).toBe("done job=copy tables=3 rows=50");
      run("finish", { DATA_RUN: "snap-1" });
    }
  });

  it.each([
    [
      "a view of a table that is gone",
      "CREATE TABLE gone (v INT); CREATE VIEW stale AS SELECT v FROM gone; DROP TABLE gone;",
      /reason=not-loadable .*text=.*stale/,
    ],
    [
      "such a view, named like a connection that ended",
      "CREATE TABLE gone (v INT); CREATE VIEW `Lost connection to MySQL server` AS SELECT v FROM gone; DROP TABLE gone;",
      /reason=not-loadable /,
    ],
    [
      "a routine of a user the live server may not name",
      "CREATE DEFINER = 'root'@'localhost' PROCEDURE theirs() SELECT 1;",
      /reason=permission /,
    ],
    [
      "an event of such a user",
      "CREATE DEFINER = 'root'@'localhost' EVENT theirs ON SCHEDULE EVERY 1 YEAR STARTS '2040-01-01' DO SELECT 1;",
      /reason=permission /,
    ],
  ])("keeps the app's data when the source has %s", (_name, made, says) => {
    fresh(live, 40);
    fresh(copy, 25);
    sql(copy, made, "app");
    const before = look();
    const { last } = copies();
    expect(last).toMatch(/^failed job=copy step=schema /);
    expect(last).toMatch(says);
    expect(last).toContain("app=in");
    expect(look()).toBe(before);
    expect(finds()).toBe("40");
    // After a cut the app stays out, and the next good copy lets it in.
    fresh(copy, 25);
    copies({}, cut(world.script, "  step=compare"));
    // Another copy: nothing of the run before is on it.
    sql(copy, `DROP DATABASE IF EXISTS opscrew_data_events; ${made}`, "app");
    expect(copies().last).toMatch(/^failed job=copy step=schema .* app=out/);
    expect(finds()).toBe("out");
    fresh(copy, 25);
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before);
  });

  it("tries the source without running its events or touching the live database", () => {
    fresh(live, 40);
    fresh(copy, 25);
    // Another default character set makes a dump name the database itself.
    sql(
      copy,
      `ALTER DATABASE app CHARACTER SET latin1;
DELIMITER ;;
CREATE PROCEDURE sows() BEGIN
INSERT INTO orders (note)
VALUES ('sown');
END;;
DELIMITER ;
ALTER DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;`,
      "app",
      "opscrew",
    );
    const settings = () => sql(live, "SHOW CREATE DATABASE app;");
    const before = settings();
    expect(copies({}, cut(world.script, "make_keeper() {")).status).not.toBe(0);
    expect(settings()).toBe(before);
    sql(
      copy,
      "DROP DATABASE IF EXISTS opscrew_data_events; CREATE EVENT late ON SCHEDULE EVERY 1 SECOND DO INSERT INTO app.orders (note) VALUES ('late');",
      "app",
      "opscrew",
    );
    const waits = world.script.replace(
      "  loads=$?",
      '  loads=$?\n  sleep 3; echo "SELECT EVENT_SCHEMA, STATUS FROM information_schema.EVENTS;" | live | sed "s/^/seen /"',
    );
    const tried = copies({}, cut(waits, "make_keeper() {"));
    expect(tried.output).toContain("seen opscrew_data_try\tDISABLED");
    expect(finds()).toBe("40");
    fresh(live, 40);
    fresh(copy, 25);
  });

  describe("with an event on the copy that writes every second", () => {
    const wants = () => {
      fresh(live, 40);
      fresh(copy, 25);
      sql(copy, EVENTS, "app", "opscrew");
      // One of another database writes there as well.
      sql(
        copy,
        "CREATE DATABASE other; CREATE EVENT other.writes ON SCHEDULE EVERY 1 SECOND DO INSERT INTO app.orders (note) VALUES ('other');",
      );
      return events(copy);
    };
    /** It is whole, and what runs by itself runs on. */
    const runsOn = async (has: string) => {
      expect(events(live)).toBe(has);
      const then = Number(orders());
      await until(() => Number(orders()) > then);
      expect(sql(live, "SELECT COUNT(*) FROM orders WHERE note LIKE 'order %';", "app")).toBe("25");
      run("finish", { DATA_RUN: "snap-1" });
    };
    afterAll(() => {
      fresh(live, 40);
      fresh(copy, 25);
    }, HOOK_MS);

    it("puts the copy in the live one's place, whose events run again", async () => {
      const has = wants();
      const { last, output } = copies();
      expect(last).toMatch(/^done job=copy tables=3 rows=\d+$/);
      // Nothing wrote to the live one before it was compared: the event only came after it.
      const [, source] = /count of=source tables=3 rows=(\d+)/.exec(output) ?? [];
      const [, now] = /count of=live tables=3 rows=(\d+)/.exec(output) ?? [];
      expect(Number(now) - Number(source)).toBeLessThan(10);
      await runsOn(has);
    });

    it.each([
      ["while the source is tried", "  loads=$?"],
      ["with the app locked out and nothing changed", "  note emptied"],
      ["while it loads", `  echo "SELECT 'loaded';"`],
      ["before the app comes back", "  let_in\n}\n\nresumed() {"],
    ])("does so after a cut %s", async (_name, at) => {
      const has = wants();
      expect(copies({}, cut(world.script, at)).status).not.toBe(0);
      expect(copies().last).toMatch(/^done job=copy tables=3 rows=\d+$/);
      await runsOn(has);
    });

    it("says what to do when something else still writes to the copy", () => {
      wants();
      const long = world.background(
        copy,
        [
          ...["mysql", "-h127.0.0.1", "-uopscrew", "app", "-e"],
          "START TRANSACTION; INSERT INTO orders (note) VALUES ('long'); SELECT SLEEP(120);",
        ],
        { MYSQL_PWD: PASSWORD },
      );
      const soon = world.script.replace("lock_wait_timeout = 240", "lock_wait_timeout = 3");
      expect(soon).not.toBe(world.script);
      const { last } = copies({}, soon);
      long.kill();
      expect(last).toContain("failed job=copy step=source reason=busy-source app=in");
      expect(finds()).toBe("40");
    });
  });

  it("isn't ended by what the databases' owner set for every session", () => {
    fresh(live, 40);
    fresh(copy, 25);
    // More than a pipe holds, so that the dump waits for the load.
    sql(
      copy,
      "INSERT INTO orders (note) SELECT REPEAT('x', 60000) FROM items; INSERT INTO `odd ``name` SELECT note FROM orders;",
      "app",
      "opscrew",
    );
    const limits: [name: string, value: string][] = [
      ...["wait_timeout", "interactive_timeout", "net_read_timeout", "net_write_timeout"],
      ...["lock_wait_timeout", "innodb_lock_wait_timeout", "max_execution_time", "max_join_size"],
      ...["sql_select_limit", "transaction_read_only"],
    ].map((name) => [name, "1"]);
    const set = (value: (one: [string, string]) => string) =>
      [...limits, ["autocommit", "0"] as [string, string]]
        .map((one) => `SET GLOBAL ${one[0]} = ${value(one)};`)
        .join("\n");
    // Long waits of the load's connection and of the dump's, and a long read.
    const held = world.script.replace(
      'suited "$DATA_NAME" < "$work/pipe"',
      '{ sleep 3; suited "$DATA_NAME"; } < "$work/pipe"',
    );
    expect(held).not.toBe(world.script);
    const slow = [
      ['    if ! tally keep "$DATA_NAME" "$work/after"; then', "    sleep 3\n"],
      [
        "  step=versions\n",
        '  echo "SELECT SLEEP(2) FROM information_schema.SCHEMATA LIMIT 1;" | origin > /dev/null || broke "$err"\n',
      ],
    ].reduce((script, [at = "", more = ""]) => inject(script, at, more), held);
    for (const host of [live, copy])
      sql(
        host,
        set(([, value]) => value),
      );
    let last = "";
    let dumped = "";
    try {
      last = copies({}, slow).last;
      dumped = run("dump", { DATA_FILE: "slow.sql" }).last;
    } finally {
      for (const host of [live, copy]) {
        sql(
          host,
          set(([name]) => (name === "autocommit" ? "1" : "DEFAULT")),
        );
      }
    }
    expect(last).toBe("done job=copy tables=3 rows=125");
    expect(dumped).toContain("done job=dump tables=3 rows=125");
    expect(orders()).toBe("50");
    run("finish", { DATA_RUN: "snap-1" });
    fresh(copy, 25);
  });

  it.each([
    ["while the copy is counted", "  bytes=$(size origin)", "in"],
    ["with the app out", '  cat "$work/anew"\n', "out"],
  ])("ends when FLUSH TABLES waits for the copy, %s, and goes on", (_name, at, app) => {
    fresh(live, 40);
    fresh(copy, 25);
    // Its output is closed, or the load's connection would wait for it as for more of the dump.
    const flush =
      '  ( err=/dev/null; echo "SET SESSION lock_wait_timeout = 600; FLUSH TABLES;" | origin ) > /dev/null &\n  sleep 2\n';
    const soon = world.script.replace("lock_wait_timeout = 300", "lock_wait_timeout = 3");
    expect(soon).not.toBe(world.script);
    const { last } = copies({}, inject(soon, at, flush));
    expect(last).toMatch(new RegExp(`reason=held-up app=${app}`));
    expect(finds()).toBe(app === "in" ? "40" : "out");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    run("finish", { DATA_RUN: "snap-1" });
  });

  it("lets the app in only while its own lock holds", () => {
    fresh(live, 40);
    const gone = inject(
      world.script.replace("while sleep 1 &&", 'while sleep 1 && [ ! -e "$work/let-go" ] &&'),
      "  note ready | keep",
      '  : > "$work/let-go"; sleep 4\n',
    );
    // Before the check that the lock holds.
    const checked = gone.replace(
      /(opened\(\) \{\n)([\s\S]*?)( {2}: > "\$work\/let-go"; sleep 4\n)/,
      "$1$3$2",
    );
    expect(copies({}, checked).last).toMatch(/^failed job=copy .* app=out/);
    expect(finds()).toBe("out");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    run("finish", { DATA_RUN: "snap-1" });
  });

  it("tells a connection that ended from an error that only names one", () => {
    fresh(live, 40);
    const texts: [text: string, word: string][] = [
      [
        "ERROR 2013 (HY000) at line 3: Lost connection to MySQL server during query",
        "connection-lost",
      ],
      [
        "ERROR 4031 (HY000): The client was disconnected by the server because of inactivity.",
        "connection-lost",
      ],
      [
        "mysqldump: Error 2013: Lost connection to MySQL server when dumping table `t` at row: 5",
        "connection-lost",
      ],
      [
        "mysqldump: Couldn't execute 'SHOW TABLES': MySQL server has gone away (2006)",
        "connection-lost",
      ],
      ["mysqldump: Got error: 1205: Lock wait timeout exceeded when using LOCK TABLES", "held-up"],
      [
        "mysqldump: Couldn't execute 'SHOW FIELDS FROM `gone away (2006)`': View 'x' references (1356)",
        "error",
      ],
      [
        "ERROR 1644 (45000) at line 1: Lost connection to MySQL server, disk full, command denied",
        "error",
      ],
      [
        "ERROR 1227 (42000) at line 1: Access denied; you need (at least one of) the SUPER",
        "permission",
      ],
      ["ERROR 1044 (42000): Access denied for user 'a'@'%' to database 'b'", "permission"],
      ["ERROR 1045 (28000): Access denied for user 'a'@'%' (using password: YES)", "login"],
      ["ERROR 3118 (HY000): Access denied for user 'a'@'%'. Account is locked.", "locked"],
      ["ERROR 1114 (HY000) at line 1: The table 't' is full", "no-space"],
      ["ERROR 2003 (HY000): Can't connect to MySQL server on 'live:3306' (111)", "unreachable"],
    ];
    const { output } = run(
      "check",
      {},
      words(
        world.script,
        texts.map(([text]) => text),
      ),
    );
    expect(output.trim().split("\n")).toEqual(texts.map(([, word]) => word));
    // One that really ends while the source is tried.
    const ends = world.script.replace(
      "without_rows() { from_copy --no-data",
      'without_rows() { client mysql -h "$DATA_SOURCE_HOST" -P "$DATA_SOURCE_PORT" -u "$DATA_USER" -e "KILL CONNECTION_ID();"',
    );
    expect(ends).not.toBe(world.script);
    expect(copies({}, ends).last).toMatch(/step=schema reason=connection-lost app=in/);
    expect(finds()).toBe("40");
  });

  it("leaves the live database's own events as they are when a restore is undone", () => {
    fresh(live, 40);
    sql(live, EVENTS, "app", "opscrew");
    const before = [look(), events(live)];
    expect(copies({}, cut(world.script, "  note emptied")).status).not.toBe(0);
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=yes");
    expect([look(), events(live)]).toEqual(before);
    fresh(live, 40);
  });

  it.each([
    ["before the app is locked out", "make_keeper() {\n", "40"],
    ["while the app is locked out", "  note emptied\n", "out"],
  ])("lets no second job in beside one, %s", async (_name, at, has) => {
    fresh(live, 40);
    const waits = world.script.replace(at, (line) =>
      line.endsWith("{\n") ? `${line}  sleep 40\n` : `  sleep 40\n${line}`,
    );
    expect(waits).not.toBe(world.script);
    const first = world.taskBeside(
      {
        ...{ DATA_JOB: "copy", DATA_HOST: live, DATA_PORT: "3306", DATA_NAME: "app" },
        ...{ DATA_SOURCE_HOST: copy, DATA_DISK_BYTES: DISK, DATA_RUN: "snap-1" },
      },
      waits,
    );
    await until(() => sql(live, "SELECT IS_USED_LOCK('opscrew_data') IS NOT NULL;") === "1");
    if (has === "out") await until(locked);
    expect(finds()).toBe(has);
    expect(copies().last).toBe("failed job=copy step=alone reason=other-job app=unknown");
    expect(finds()).toBe(has);
    // A check changes nothing, and waits for nobody.
    expect(run("check").last).toMatch(has === "out" ? /reason=locked/ : /^done /);
    expect(await first).toBe("done job=copy tables=3 rows=50");
    // Nothing of its lock is left, nor of a killed job's.
    expect(copies({}, cut(world.script, "finished() {")).status).not.toBe(0);
    const from = Date.now();
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
    expect(Date.now() - from).toBeLessThan(10_000);
  });

  it.each([
    ["the server", "SET GLOBAL password_history = 3;", "SET GLOBAL password_history = 0;"],
    [
      "the server, for some days",
      "SET GLOBAL password_reuse_interval = 1;",
      "SET GLOBAL password_reuse_interval = 0;",
    ],
    [
      "the app's own user",
      "ALTER USER opscrew PASSWORD HISTORY 2;",
      "ALTER USER opscrew PASSWORD HISTORY DEFAULT;",
    ],
  ])("makes nothing when %s refuses an earlier password", (_name, on, off) => {
    fresh(live, 40);
    const before = look();
    sql(live, on);
    try {
      expect(copies().last).toBe("failed job=copy step=password reason=password-rules app=in");
      expect(look()).toBe(before);
      expect(finds()).toBe("40");
    } finally {
      sql(live, off);
    }
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
  });

  it("leaves a routine's own lines as they are", () => {
    fresh(live, 40);
    fresh(copy, 25);
    sql(
      copy,
      `ALTER DATABASE app CHARACTER SET latin1;
DELIMITER ;;
CREATE PROCEDURE says() BEGIN
SELECT 'As an admin:
ALTER DATABASE \`other\` CHARACTER SET latin1 COLLATE latin1_bin ;
';
END;;
DELIMITER ;
ALTER DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;`,
      "app",
      "opscrew",
    );
    const says = (host: string) =>
      sql(
        host,
        "SELECT ROUTINE_DEFINITION, DATABASE_COLLATION FROM information_schema.ROUTINES WHERE ROUTINE_NAME = 'says';",
      );
    const has = says(copy);
    expect(has).toContain("ALTER DATABASE `other`");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
    expect(says(live)).toBe(has);
    fresh(copy, 25);
  });

  it.each(["finish", "undo"])(
    "leaves nothing of a run that was cut in its trial after %s",
    (job) => {
      fresh(live, 40);
      const before = look();
      expect(copies({}, cut(world.script, "  loads=$?")).status).not.toBe(0);
      expect(look()).toContain("opscrew_data_try");
      expect(run(job, { DATA_RUN: "snap-1" }).last).toContain(`done job=${job}`);
      expect(look()).toBe(before);
    },
  );

  it("copies nothing from a server that was copied while a restore ran", () => {
    fresh(live, 40);
    const half = `CREATE USER opscrew_data IDENTIFIED BY ${QUOTED} COMMENT 'snap-0:emptied:utf8mb4:utf8mb4_bin';`;
    sql(copy, half);
    expect(copies().last).toContain("reason=unfinished-source app=in");
    sql(copy, "ALTER USER opscrew ACCOUNT LOCK;");
    expect(copies().last).toContain("reason=unfinished-source app=in");
    expect(run("check", { DATA_HOST: copy }).last).toContain("reason=locked");
    fresh(copy, 25);
    expect(finds()).toBe("40");
  });

  it("locks no user out that it couldn't let in again", () => {
    fresh(live, 40);
    // MySQL lets only a user with that right change one that has it.
    sql(live, "GRANT SYSTEM_USER ON *.* TO opscrew;");
    expect(copies().last).toMatch(/^failed job=copy step=keeper reason=permission app=in /);
    expect(finds()).toBe("40");
    sql(live, "REVOKE SYSTEM_USER ON *.* FROM opscrew;");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
  });

  it("refuses a file that names its database, and a server that wouldn't take the password back", () => {
    fresh(live, 40);
    const before = look();
    run("dump", { DATA_FILE: "named.sql" });
    const load = {
      DATA_FILE: "named.sql",
      DATA_RUN: "m",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: "1",
    };
    const named = world.script.replace(
      "same_file\n",
      'same_file\n  sed -i "1a USE \\`app\\`;" "$file"\n',
    );
    expect(run("load", load, named).last).toContain("reason=names-database app=in");
    expect(look()).toBe(before);
    copies({}, cut(world.script, "  step=compare"));
    sql(live, "SET GLOBAL password_history = 3;");
    expect(copies().last).toContain("reason=password-rules app=out");
    sql(live, "SET GLOBAL password_history = 0;");
    expect(copies().last).toBe("done job=copy tables=3 rows=50");
  });

  it.each(["app.sql", "app.sql.gz"])("dumps to %s and loads it, without its users", (name) => {
    fresh(live, 40);
    sql(live, "CREATE DEFINER = 'root'@'localhost' VIEW theirs AS SELECT 1;", "app");
    sql(live, "ALTER DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;");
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
    // The database's own settings come along, which a table made later has too.
    expect(sql(live, "SHOW CREATE DATABASE app;")).toContain("COLLATE utf8mb4_bin");
    expect(sql(live, "SELECT note LIKE '%DEFINER=`a`@`b`%' FROM orders WHERE id = 1;", "app")).toBe(
      "1",
    );
  });

  it("takes everything out again with a dump of nothing, and leaves the owner and settings", () => {
    fresh(live, 0);
    const before = look();
    fresh(live, 40);
    run("dump", { DATA_FILE: "nothing.sql" });
    const given = world.script.replace(
      "same_file\n",
      () => `same_file\n  cat > "$file" << 'NOTHING'\n${EMPTY_MYSQL_DUMP}NOTHING\n`,
    );
    const load = {
      DATA_FILE: "nothing.sql",
      DATA_RUN: "move-empty",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: String(EMPTY_MYSQL_DUMP.length),
      DATA_OWNERS: "drop",
      DATA_WAY: "in-place",
    };
    expect(run("load", load, given).last).toBe("done job=load tables=0 rows=0");
    expect(run("finish", { DATA_RUN: "move-empty" }).last).toBe("done job=finish");
    expect(look()).toBe(before);
    expect(run("check").last).toBe("done job=check databases=1 tables=0 rows=0");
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
        world.script.replace(
          "  replace from_copy",
          () => `  : > "$work/events"; replace printf '%s\\n' "${text}"`,
        ),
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
    // A login without a right on the database is no wrong login.
    sql(live, `CREATE USER narrow IDENTIFIED BY ${QUOTED};`);
    const { last } = run(
      "check",
      { DATA_USER: "narrow" },
      world.script.replace(
        "  step=read\n",
        '  step=read\n  live "$DATA_NAME" < /dev/null || broke "$err"\n',
      ),
    );
    sql(live, "DROP USER narrow;");
    expect(last).toContain("reason=permission");
  });
});
