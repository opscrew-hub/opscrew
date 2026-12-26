/**
 * The data task's own program on real PostgreSQL (feature 104, SC-10403): the pinned image's
 * programs against the version Google Cloud runs (16) and the catalog's (17), signed in as a user
 * with the rights a managed database gives its first one, which is no superuser.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { type After, type CutState, walk } from "./__fixtures__/states";
import { cut, DataTaskWorld, inject, PASSWORD, until, words } from "./__fixtures__/world";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task on PostgreSQL: ${reason}`);

const HOOK_MS = 300_000;
const DISK = String(20 * 1024 ** 3);

/** What an app has, `rows` rows in each table; the source's differ from the live one's. */
const app = (rows: number) => `
CREATE EXTENSION citext;
COMMENT ON EXTENSION citext IS 'case-insensitive text';
CREATE SCHEMA shop;
CREATE TABLE public.items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name citext UNIQUE);
CREATE TABLE shop.orders (id serial PRIMARY KEY, item bigint REFERENCES public.items, note text);
CREATE TABLE shop."Odd name" (v text);
CREATE TABLE shop.parts (id int, v text) PARTITION BY RANGE (id);
CREATE TABLE shop.parts_low PARTITION OF shop.parts FOR VALUES FROM (0) TO (1000000);
CREATE FUNCTION shop.stamp() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.note := NEW.note || '!'; RETURN NEW; END $f$;
CREATE TRIGGER stamp BEFORE INSERT ON shop.orders FOR EACH ROW EXECUTE FUNCTION shop.stamp();
INSERT INTO public.items (name) SELECT 'item ' || i FROM generate_series(1, ${rows}) i;
INSERT INTO shop.orders (item, note) SELECT i, 'order ' || i FROM generate_series(1, ${rows}) i;
INSERT INTO shop.parts SELECT i, repeat('x', 3000) FROM generate_series(1, ${rows}) i;
CREATE MATERIALIZED VIEW shop.totals AS SELECT count(*) AS n FROM shop.orders;
GRANT USAGE ON SCHEMA shop TO reader;
GRANT SELECT ON ALL TABLES IN SCHEMA shop TO reader;
SELECT lo_from_bytea(0, 'a large object') > 0;
`;

describe.skipIf(reason !== undefined).each([
  { version: "16", image: "postgres:16-alpine" },
  { version: "17", image: IMAGES.postgres.ref },
])("the data task on PostgreSQL $version", ({ version, image }) => {
  const world = new DataTaskWorld("postgres", `pg${version}`);
  const live = "live";
  const copy = "copy";

  /** `sql` as the superuser on `host`. */
  const sql = (host: string, text: string, database = "app") =>
    world.exec(
      host,
      ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database],
      text,
    );

  /** The app's database made anew on `host`, as OpsCrew's user makes it. */
  function fresh(host: string, rows: number): void {
    const names = ["opscrew_data_new", "opscrew_data_old", "opscrew_data_base", "app"];
    sql(
      host,
      names.map((name) => `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`).join("\n"),
      "postgres",
    );
    sql(
      host,
      `SET ROLE opscrew;
CREATE DATABASE app TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C.UTF-8';
COMMENT ON DATABASE app IS 'the shop';
REVOKE ALL ON DATABASE app FROM PUBLIC;
GRANT CONNECT ON DATABASE app TO reader;
ALTER DATABASE app SET search_path = "$user", public, shop;
ALTER DATABASE app SET "TimeZone" = 'Europe/Belgrade';
ALTER DATABASE app SET default_transaction_read_only = off;`,
      "postgres",
    );
    if (rows > 0) sql(host, `SET ROLE opscrew;\n${app(rows)}`);
  }

  const orders = () => sql(live, "SELECT count(*) FROM shop.orders;");
  /** Every login, right, owner and setting that has to be as it was. */
  const look = () =>
    [
      sql(
        live,
        `SELECT datname, datdba::regrole, datacl, datcollate, datctype, datallowconn, shobj_description(oid, 'pg_database') FROM pg_database WHERE NOT datistemplate ORDER BY 1;
SELECT setconfig FROM pg_db_role_setting ORDER BY 1;`,
      ),
      sql(
        live,
        `SELECT nspname, relname, relkind, relowner::regrole, relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE nspname IN ('public', 'shop') ORDER BY 1, 2;
SELECT nspname, nspowner::regrole, nspacl FROM pg_namespace WHERE nspname IN ('public', 'shop') ORDER BY 1;
SELECT extname, extowner::regrole FROM pg_extension ORDER BY 1;
SELECT lomowner::regrole, lomacl FROM pg_largeobject_metadata;`,
      ),
    ].join("\n");
  const run = (job: string, env: Record<string, string> = {}, script?: string) =>
    world.task(
      {
        DATA_JOB: job,
        DATA_HOST: live,
        DATA_PORT: "5432",
        DATA_NAME: "app",
        PGSSLMODE: "disable",
        ...env,
      },
      script,
    );
  const copies = (env: Record<string, string> = {}, script?: string) =>
    run(
      "copy",
      { DATA_SOURCE_HOST: copy, DATA_DISK_BYTES: DISK, DATA_RUN: "snap-1", ...env },
      script,
    );

  beforeAll(async () => {
    world.pull([image, IMAGES.postgres.ref].filter((one) => !hasImage(one)));
    for (const host of [live, copy]) {
      await world.start(
        host,
        image,
        { POSTGRES_PASSWORD: PASSWORD },
        ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
        ["-c", "wal_level=logical"],
      );
      // What RDS and Cloud SQL give the first user, and a user the owner of the app added.
      sql(
        host,
        `CREATE ROLE opscrew LOGIN CREATEDB CREATEROLE PASSWORD '${PASSWORD.replaceAll("'", "''")}';
GRANT pg_monitor, pg_signal_backend TO opscrew;
CREATE ROLE reader LOGIN;`,
        "postgres",
      );
      fresh(host, host === live ? 40 : 25);
    }
  }, HOOK_MS);
  afterAll(() => world.remove(), HOOK_MS);

  it("checks every table of every database", () => {
    const { status, last, output } = run("check");
    expect(output).toContain("count of=live database=app tables=4 rows=120");
    expect(last).toBe("done job=check databases=1 tables=4 rows=120");
    expect(status).toBe(0);
  });

  it("checks an empty database", () => {
    sql(live, "CREATE DATABASE nothing OWNER opscrew;", "postgres");
    expect(run("check", { DATA_NAME: "nothing" }).output).toContain(
      "database=nothing tables=0 rows=0",
    );
    sql(live, "DROP DATABASE nothing;", "postgres");
  });

  it("puts a copy in the live one's place, and leaves its owner, rights and settings", () => {
    fresh(live, 40);
    const before = look();
    const { last, output } = copies();
    expect(last).toBe("done job=copy tables=4 rows=75");
    expect(output).toContain("count of=source tables=4 rows=75");
    expect(orders()).toBe("25");
    // The next row goes on after the copied ones, and the trigger ran for no copied row.
    expect(sql(live, "INSERT INTO shop.orders (item, note) VALUES (1, 'new') RETURNING id;")).toBe(
      "26",
    );
    expect(sql(live, "SELECT note FROM shop.orders WHERE id = 1;")).toBe("order 1!");
    expect(
      sql(live, "SELECT convert_from(lo_get(oid), 'UTF8') FROM pg_largeobject_metadata;"),
    ).toBe("a large object");
    expect(sql(live, "SELECT n FROM shop.totals;")).toBe("25");
    expect(sql(live, "SHOW search_path;")).toBe('"$user", public, shop');
    // The same run again changes nothing.
    expect(copies().last).toBe("done job=copy tables=4 rows=76");
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
    expect(look()).toBe(before);
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
  });

  it("goes back to what the app had", () => {
    fresh(live, 40);
    const before = look();
    copies();
    expect(orders()).toBe("25");
    // Another restore doesn't take the way back of this one.
    expect(copies({ DATA_RUN: "snap-2" }).last).toContain("reason=other-run");
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=yes");
    expect(orders()).toBe("40");
    expect(look()).toBe(before);
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=no");
  });

  it("doesn't undo another restore, or lose what the app wrote since", () => {
    fresh(live, 40);
    copies();
    sql(live, "INSERT INTO shop.orders (item, note) VALUES (1, 'new');");
    expect(copies({ DATA_RUN: "snap-2" }).last).toContain("reason=other-run app=in");
    expect(run("undo", { DATA_RUN: "snap-2" }).last).toContain("reason=other-run app=in");
    expect(orders()).toBe("26");
    // The same again, once what the first one kept is gone, has nothing to go back to.
    run("finish", { DATA_RUN: "snap-1" });
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=no");
    expect(orders()).toBe("26");
  });

  it("keeps a whole restore when another one began after it and was cut", () => {
    fresh(live, 40);
    copies();
    sql(live, "INSERT INTO shop.orders (item, note) VALUES (1, 'new');");
    // What such a run would have left beside it.
    sql(live, "SET ROLE opscrew; CREATE DATABASE opscrew_data_new;", "postgres");
    expect(copies().last).toBe("done job=copy tables=4 rows=76");
    expect(orders()).toBe("26");
  });

  /** What the app finds now: `out`, how many orders a whole database has, or `broken`. */
  function finds(): string {
    const { status, output } = world.attempt([
      ...["exec", world.name(live), "psql", "-X", "-At", "-U", "opscrew", "-d", "app", "-c"],
      "SELECT (SELECT count(*) FROM shop.orders) || CASE WHEN (SELECT count(*) FROM shop.parts) = (SELECT n FROM shop.totals) THEN '' ELSE ' broken' END",
    ]);
    if (/does not exist|not currently accepting connections/.test(output) && /FATAL/.test(output))
      return "out";
    return status === 0 ? output.trim() : "broken";
  }

  const whole: After = {
    copy: "done 25",
    "copy other": "done 25",
    undo: "nothing 40",
    "undo other": "nothing 40",
    finish: "done 40",
    "finish other": "done 40",
    check: "done 40",
  };
  const beside: After = { ...whole, undo: "done 40", finish: "unfinished 40" };
  const closed: After = {
    ...beside,
    "undo other": "other-run out",
    finish: "unfinished out",
    "finish other": "other-run out",
    check: "unfinished out",
  };
  const swapped: After = {
    copy: "done 25",
    "copy other": "other-run 25",
    undo: "done 40",
    "undo other": "other-run 25",
    finish: "done 25",
    "finish other": "other-run 25",
    check: "done 25",
  };
  const gone: After = { ...closed, undo: "no-way-back out" };
  const AWAY = "BEGIN;\nSELECT format('ALTER DATABASE %I RENAME TO $2'";
  const TRADE = '  trade "$new" "$old"';
  const DROPS = "    live postgres << 'SQL' > /dev/null || lost";
  type Cut = [name: string, cuts: [job: string, at: string][], app: string, after: After];
  /** Where a run is cut, or the ones after it are; `in-place` from the line on that says so. */
  const besides: Cut[] = [
    ["before the new database is made", [["copy", "begin() {"]], "40", whole],
    ["while it loads", [["copy", "  through pg_dump -h"]], "40", beside],
    ["before the names change", [["copy", TRADE]], "40", beside],
    ["between the lock and the new name", [["copy", AWAY]], "out", closed],
    ["once the app has it", [["copy", "finished() {"]], "25", swapped],
    [
      "while an undo has the app out",
      [
        ["copy", "finished() {"],
        ["undo", AWAY],
      ],
      "out",
      {
        ...swapped,
        "copy other": "other-run out",
        "undo other": "other-run out",
        finish: "unfinished out",
        "finish other": "other-run out",
        check: "unfinished out",
      },
    ],
    [
      "after an undo changed the names",
      [
        ["copy", "finished() {"],
        ["undo", "  open_live || { app=out"],
      ],
      "40",
      beside,
    ],
    [
      "at the end of an undo",
      [
        ["copy", "finished() {"],
        ["undo", '  drop_base\n  say "done job=undo'],
      ],
      "40",
      whole,
    ],
  ];
  const placed: After = { ...swapped, undo: "no-way-back 25" };
  const inPlace: Cut[] = [
    ["while the source is tried", [["copy", '    section post-data "$1"']], "40", beside],
    ["before the live one goes", [["copy", DROPS]], "40", beside],
    ["once the live one is gone", [["copy", "  # The new one has its owner"]], "out", gone],
    ["while it loads", [["copy", "  through pg_dump -h"]], "out", gone],
    [
      "before it has its name",
      [["copy", TRADE]],
      "out",
      { ...gone, "copy other": "other-run out" },
    ],
    ["once the app has it", [["copy", "finished() {"]], "25", placed],
    [
      "twice, the second time with no new one",
      [
        ["copy", "  through pg_dump -h"],
        ["copy", '  make_new "$like"'],
      ],
      "out",
      { ...gone, "undo other": "no-way-back out", "finish other": "unfinished out" },
    ],
    [
      "twice, the second time with both leftovers",
      [
        ["copy", "  through pg_dump -h"],
        ["copy", "  # The new one has its owner"],
      ],
      "out",
      gone,
    ],
  ];
  it
    .skipIf(version !== "17")
    .each([
      ...besides.map((one) => ["beside", ...one] as const),
      ...inPlace.map((one) => ["in-place", ...one] as const),
    ])(
    "never shows the app a part of the data, and says how it is, %s after a cut %s",
    (way, name, cuts, has, after) => {
      fresh(live, 40);
      // In place, the database's comment goes with it.
      const seen = () => (way === "beside" ? look() : look().replace("|the shop", "|"));
      const before = seen();
      const env = { DATA_WAY: way };
      const does = (job: string, given: Record<string, string>, script?: string) =>
        job === "copy" ? copies(given, script) : run(job, given, script);
      const state: CutState = {
        name,
        app: has,
        env,
        make: () => {
          fresh(live, 40);
          for (const [job, at] of cuts) {
            // Inside SQL, psql ends the script.
            const script =
              at === AWAY
                ? world.script.replace(at, (line) => `\\! kill -9 $$; sleep 20\n${line}`)
                : cut(world.script, at);
            expect(script).not.toBe(world.script);
            expect(does(job, { ...env, DATA_RUN: "snap-1" }, script).status).not.toBe(0);
          }
        },
        after,
      };
      expect(
        walk(state, { app: finds, run: does, clean: () => expect(seen()).toBe(before) }),
      ).toEqual(after);
    },
    1_200_000,
  );

  it("opens a database that a cut run closed, and keeps what that one loaded", () => {
    const killed = world.script.replace(AWAY, (line) => `\\! kill -9 $$; sleep 20\n${line}`);
    expect(killed).not.toBe(world.script);
    fresh(live, 40);
    expect(copies({}, killed).status).not.toBe(0);
    expect(finds()).toBe("out");
    expect(run("open", { DATA_RUN: "snap-2" }).last).toContain("reason=other-run app=out");
    expect(finds()).toBe("out");
    // The same again changes nothing.
    for (const _again of [1, 2]) {
      expect(run("open", { DATA_RUN: "snap-1" }).last).toBe("done job=open");
      expect(finds()).toBe("40");
    }
    expect(run("look").last).toContain(" run=snap-1 at=ready app=in back=yes free=yes ");
    sql(live, "INSERT INTO shop.orders (item, note) VALUES (1, 'new');");
    expect(copies().last).toBe("done job=copy tables=4 rows=75");
    expect(orders()).toBe("25");
    expect(run("open", { DATA_RUN: "snap-1" }).last).toContain("reason=other-run app=in");
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=yes");
    expect(orders()).toBe("41");
  });

  it.each(["beside", "in-place"])(
    "isn't ended by what the databases' owner set for every session, %s",
    (way) => {
      fresh(live, 40);
      fresh(copy, 25);
      const limits = [
        ...["statement_timeout", "idle_in_transaction_session_timeout", "idle_session_timeout"],
        ...[
          "lock_timeout",
          "tcp_user_timeout",
          ...(version === "16" ? [] : ["transaction_timeout"]),
        ],
      ].map((name) => `SET ${name} = '1s'`);
      const all = [...limits, "SET default_transaction_isolation = 'serializable'"];
      const on = ["ROLE opscrew", "DATABASE app"].flatMap((of) =>
        all.map((one) => `ALTER ${of} ${one};`),
      );
      for (const host of [live, copy]) sql(host, on.join("\n"), "postgres");
      try {
        // Long statements on both sides, one of them in the copy's snapshot, and long waits between.
        const slow = [
          ["SELECT format('SELECT %L, count(*)", "SELECT pg_sleep(2) \\g /dev/null\n"],
          ["ANALYZE;", "SELECT pg_sleep(2);\n"],
          ["  through pg_dump -h", "  sleep 3\n"],
        ].reduce((script, [at = "", more = ""]) => inject(script, at, more), world.script);
        expect(copies({ DATA_WAY: way }, slow).last).toBe("done job=copy tables=4 rows=75");
        expect(run("dump", { DATA_FILE: "slow.dump" }, slow).last).toContain("done job=dump");
        expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
      } finally {
        for (const host of [live, copy]) sql(host, "ALTER ROLE opscrew RESET ALL;", "postgres");
      }
      fresh(live, 40);
      fresh(copy, 25);
    },
  );

  /** Ends the connection that keeps the copy's snapshot. */
  const ENDS =
    "  echo \"SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction';\" | origin postgres > /dev/null\n";

  it("keeps the live one in place when the copy's snapshot is gone", () => {
    fresh(live, 40);
    const env = { DATA_WAY: "in-place" };
    const gone = inject(world.script, "  step=drop\n", ENDS);
    expect(copies(env, gone).last).toMatch(/reason=connection-lost app=in text=/);
    expect(orders()).toBe("40");
    // Nor is it the data's fault when it goes while the source is tried.
    const early = inject(world.script, "  step=schema\n  pg_dump", ENDS);
    expect(copies(env, early).last).toMatch(/step=schema reason=connection-lost app=in/);
    expect(orders()).toBe("40");
    expect(copies(env).last).toBe("done job=copy tables=4 rows=75");
  });

  it("tells a connection that ended from an error that only names one", () => {
    const texts: [text: string, word: string][] = [
      ["server closed the connection unexpectedly", "connection-lost"],
      ["FATAL:  terminating connection due to transaction timeout", "connection-lost"],
      ["pg_dump: error: query failed: FATAL:  terminating connection", "connection-lost"],
      [
        "pg_dump: detail: Error message from server: SSL SYSCALL error: EOF detected",
        "connection-lost",
      ],
      ["FATAL:  sorry, too many clients already", "connection-lost"],
      ["ERROR:  view server closed the connection does not exist", "error"],
      ['pg_dump: error: query failed: ERROR:  column "No space left" does not exist', "error"],
      ["ERROR:  function permission denied() does not exist", "error"],
      ["ERROR:  permission denied for table items", "permission"],
      ['ERROR:  could not extend file "base/1/2": No space left on device', "no-space"],
      ['connection to server at "live" failed: Connection refused', "unreachable"],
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
  });

  it.each([
    "stamp",
    // It says the same as a connection that ended.
    "server closed the connection unexpectedly",
  ])("keeps the live data in place until the source has shown that it loads (%s)", (name) => {
    fresh(live, 40);
    fresh(copy, 25);
    if (name !== "stamp") sql(copy, `ALTER FUNCTION shop.stamp() RENAME TO "${name}";`);
    // A server without that function: the view can't be made there.
    const breaks = world.script.replace(
      '  listed "$work/schema"',
      '  listed "$work/schema"\n  sed -i "/ FUNCTION shop /d" "$work/list"',
    );
    const { last } = copies({ DATA_WAY: "in-place" }, breaks);
    expect(last).toMatch(/^failed job=copy step=schema reason=not-loadable app=in text=/);
    expect(orders()).toBe("40");
    expect(copies({ DATA_WAY: "in-place" }).last).toBe("done job=copy tables=4 rows=75");
    fresh(copy, 25);
  });

  it("says that the app is out when the server is gone in place", () => {
    fresh(live, 40);
    const env = { DATA_WAY: "in-place" };
    const lost = world.script.replace(
      '  section post-data "$work/schema"',
      '  DATA_HOST=nowhere\n  section post-data "$work/schema"',
    );
    expect(copies(env, lost).last).toMatch(/app=out/);
    expect(copies({ ...env, DATA_HOST: "nowhere" }).last).toContain(
      "reason=unreachable app=unknown",
    );
    expect(copies(env).last).toBe("done job=copy tables=4 rows=75");
  });

  it("changes the names while the app holds connections", () => {
    fresh(live, 40);
    const app = world.background(live, [
      "psql",
      "-U",
      "opscrew",
      "-d",
      "app",
      "-c",
      "SELECT pg_sleep(600)",
    ]);
    expect(copies().last).toBe("done job=copy tables=4 rows=75");
    app.kill();
    expect(orders()).toBe("25");
  });

  it("changes the names while several copies of the app keep connecting", () => {
    fresh(live, 40);
    // Each opens a connection, writes, and opens the next at once, whatever it was told.
    const write = "INSERT INTO shop.orders (item, note) VALUES (1, 'again')";
    const again = `until [ -e /tmp/stop ]; do psql -X -q -U opscrew -d app -c "${write}"; done`;
    const apps = Array.from({ length: 6 }, () => world.background(live, ["sh", "-c", again]));
    try {
      expect(copies().last).toMatch(/^done job=copy tables=4 rows=\d+$/);
      // They are all back, on the new data: what they write goes there.
      const had = Number(orders());
      expect(had).toBeGreaterThanOrEqual(25);
      sql(live, "SELECT pg_sleep(2);");
      expect(Number(orders())).toBeGreaterThan(had);
      expect(run("undo", { DATA_RUN: "snap-1" }).last).toBe("done job=undo back=yes");
      expect(Number(orders())).toBeGreaterThan(40);
    } finally {
      world.exec(live, ["touch", "/tmp/stop"], "");
      for (const one of apps) one.kill();
    }
    sql(live, "SELECT pg_sleep(1);");
    world.exec(live, ["rm", "/tmp/stop"], "");
  });

  it("says how large the databases are, and changes nothing", () => {
    fresh(live, 40);
    const before = look();
    const { last } = run("look");
    expect(last).toMatch(
      /^done job=look run=- at=- app=in back=yes free=yes bytes=\d{7,} others=\d{7,} extensions=citext$/,
    );
    sql(live, `CREATE EXTENSION "uuid-ossp"`);
    expect(run("look").last).toMatch(/ extensions=citext,uuid-ossp$/);
    sql(live, `DROP EXTENSION "uuid-ossp"`);
    expect(look()).toBe(before);
    expect(run("look", { DATA_NAME: "missing" }).last).toContain("reason=no-database");
    expect(run("look", { DATA_HOST: "nowhere" }).last).toContain("reason=unreachable app=unknown");
  });

  it.each(["beside", "in-place"])(
    "puts a copy that something still writes to in the live one's place, %s",
    async (way) => {
      fresh(live, 40);
      fresh(copy, 25);
      // As a job of pg_cron's does, or a subscription.
      world.background(copy, [
        ...["psql", "-U", "postgres", "-d", "app", "-c"],
        "DO $$ BEGIN FOR i IN 1..900 LOOP INSERT INTO shop.orders (note) VALUES ('tick'); COMMIT; PERFORM pg_sleep(0.1); END LOOP; END $$",
      ]);
      const written = () => Number(sql(copy, "SELECT count(*) FROM shop.orders;"));
      await until(() => written() > 26);
      const { last, output } = copies({ DATA_WAY: way });
      const [, source] = /count of=source tables=4 rows=(\d+)/.exec(output) ?? [];
      expect(last).toBe(`done job=copy tables=4 rows=${source}`);
      expect(written()).toBeGreaterThan(Number(source) - 50);
      fresh(copy, 25);
    },
  );

  it.each([
    [
      "a subscription",
      "CREATE SUBSCRIPTION theirs CONNECTION 'host=nowhere' PUBLICATION p WITH (connect = false);",
      "ALTER SUBSCRIPTION theirs SET (slot_name = NONE); DROP SUBSCRIPTION theirs;",
    ],
    [
      "a slot that another database reads",
      "SELECT pg_create_logical_replication_slot('theirs', 'pgoutput');",
      "SELECT pg_drop_replication_slot('theirs');",
    ],
  ])("changes nothing while the live database has %s", (_name, made, gone) => {
    fresh(live, 40);
    const before = look();
    sql(live, made);
    try {
      for (const way of ["beside", "in-place"]) {
        expect(copies({ DATA_WAY: way }).last).toBe(
          "failed job=copy step=replication reason=logical-replication app=in",
        );
      }
      expect(run("look").last).toMatch(/ others=\d+ replicates=yes extensions=\S+$/);
      expect(look()).toBe(before);
    } finally {
      sql(live, gone);
    }
    expect(copies().last).toBe("done job=copy tables=4 rows=75");
  });

  it("lets no second job in beside one, and keeps no lock of a killed one", async () => {
    fresh(live, 40);
    const waits = world.script.replace("begin() {\n", (line) => `${line}  sleep 40\n`);
    expect(waits).not.toBe(world.script);
    const first = world.taskBeside(
      {
        ...{ DATA_JOB: "copy", DATA_HOST: live, DATA_PORT: "5432", DATA_NAME: "app" },
        ...{ DATA_SOURCE_HOST: copy, DATA_DISK_BYTES: DISK, DATA_RUN: "snap-1" },
        PGSSLMODE: "disable",
      },
      waits,
    );
    await until(
      () => sql(live, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory';") === "1",
    );
    expect(copies().last).toBe("failed job=copy step=alone reason=other-job app=unknown");
    expect(run("check").last).toMatch(/^done /);
    expect(await first).toBe("done job=copy tables=4 rows=75");
    expect(copies({}, cut(world.script, "finished() {")).status).not.toBe(0);
    const from = Date.now();
    expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
    expect(Date.now() - from).toBeLessThan(10_000);
  });

  it("puts an empty copy in the live one's place", () => {
    fresh(live, 40);
    fresh(copy, 0);
    expect(copies().last).toBe("done job=copy tables=0 rows=0");
    fresh(copy, 25);
  });

  it("takes the way of MySQL where the disk has no room for both", () => {
    fresh(live, 40);
    const before = look();
    const small = { DATA_DISK_BYTES: "1000000" };
    const { last } = copies(small);
    expect(last).toMatch(
      /failed job=copy step=space reason=no-space app=in needs=\d+ disk=1000000$/,
    );
    expect(orders()).toBe("40");
    expect(copies({ DATA_WAY: "in-place" }).last).toBe("done job=copy tables=4 rows=75");
    expect(run("undo", { DATA_RUN: "snap-1" }).last).toContain("reason=no-way-back");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before.replace("|the shop", "|"));
  });

  it.each([
    ["before the new database is made", "begin() {", 40],
    ["while it loads", "  through pg_dump -h", 40],
    ["before the names change", '  trade "$new" "$old"', 40],
  ])("goes on after a cut %s", (_name, at, had) => {
    fresh(live, had);
    const before = look();
    expect(copies({}, cut(world.script, at)).status).not.toBe(0);
    expect(orders()).toBe(String(had));
    expect(copies().last).toBe("done job=copy tables=4 rows=75");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before);
  });

  it("goes on after a cut between the lock and the new name, or opens the app again", () => {
    for (const next of ["copy", "undo"]) {
      fresh(live, 40);
      const script = world.script.replace(
        "BEGIN;\nSELECT format('ALTER DATABASE %I RENAME TO $2'",
        // Killed while the app is locked out, and nothing after it reaches the server.
        (begin) => `\\! kill -9 $$; sleep 20\n${begin}`,
      );
      expect(script).not.toBe(world.script);
      expect(copies({}, script).status).not.toBe(0);
      expect(
        sql(live, "SELECT datallowconn FROM pg_database WHERE datname = 'app';", "postgres"),
      ).toBe("f");
      // Closed to the app, it isn't finished.
      expect(run("finish", { DATA_RUN: "snap-1" }).last).toContain("reason=unfinished app=out");
      expect((next === "copy" ? copies() : run("undo", { DATA_RUN: "snap-1" })).last).toContain(
        "done",
      );
      expect(orders()).toBe(next === "copy" ? "25" : "40");
    }
  });

  it.each([
    ["with the old one still there", "    live postgres << 'SQL' > /dev/null || lost"],
    ["while it loads", "  through pg_dump -h"],
    ["before it has its name", '  trade "$new" "$old"'],
  ])("goes on in place after a cut %s", (_name, at) => {
    fresh(live, 40);
    const before = look();
    const way = { DATA_WAY: "in-place" };
    expect(copies(way, cut(world.script, at)).status).not.toBe(0);
    // Twice: what a cut run leaves is enough for the next to be cut as well.
    expect(copies(way, cut(world.script, at)).status).not.toBe(0);
    expect(copies(way).last).toBe("done job=copy tables=4 rows=75");
    run("finish", { DATA_RUN: "snap-1" });
    expect(look()).toBe(before.replace("|the shop", "|"));
  });

  it("dumps to a file and loads it, without its users", () => {
    fresh(live, 40);
    const dump = run("dump", { DATA_FILE: "app.dump" });
    expect(dump.last).toMatch(/^done job=dump tables=4 rows=120 bytes=\d+$/);
    const [, sha = ""] = /sha256=([0-9a-f]{64})/.exec(dump.output) ?? [];
    fresh(live, 3);
    const load = {
      DATA_FILE: "app.dump",
      DATA_RUN: "move-1",
      DATA_DISK_BYTES: DISK,
      DATA_SOURCE_BYTES: "9000000",
      DATA_OWNERS: "drop",
    };
    expect(run("load", { ...load, DATA_SHA256: "0".repeat(64) }).last).toContain(
      "reason=other-file",
    );
    expect(run("load", { ...load, DATA_FILE: "none.dump" }).last).toContain("reason=no-file");
    expect(run("load", { ...load, DATA_SHA256: sha }).last).toBe("done job=load tables=4 rows=120");
    expect(orders()).toBe("40");
  });

  it("refuses an extension the live one doesn't offer, and a newer version, before any change", () => {
    fresh(live, 40);
    const lacks = world.script.replace(
      "SELECT name FROM pg_available_extensions;",
      "SELECT 'plpgsql';",
    );
    expect(copies({}, lacks).last).toBe(
      "failed job=copy step=extensions reason=no-extension app=in extension=citext",
    );
    const newer = world.script.replace('from=$(version origin "$DATA_NAME")', "from=99");
    expect(copies({}, newer).last).toBe("failed job=copy step=versions reason=newer-engine app=in");
    expect(orders()).toBe("40");
  });

  it("keeps the app on its data when a load fails, and never prints the password or a row", () => {
    fresh(live, 40);
    const at = "  through pg_dump -h";
    const failing = (text: string) =>
      copies(
        {},
        world.script.replace(
          at,
          () => `  through sh -c 'printf %s "$1"; echo; exit 1' - "${text}"\n${at}`,
        ),
      );
    const { last, output } = failing(
      "DO \\$f\\$ BEGIN RAISE EXCEPTION USING MESSAGE = \\$m\\$as $DATA_PASSWORD said\\$m\\$; END \\$f\\$;",
    );
    expect(last).toContain(
      "failed job=copy step=load reason=error app=in text=ERROR:  as (hidden) said",
    );
    expect(output).not.toContain(PASSWORD);
    const quoted = failing("SELECT 'secret-row'::int;");
    expect(quoted.last).toContain("invalid input syntax for type integer");
    expect(quoted.output).not.toContain("secret-row");
    expect(orders()).toBe("40");
  });

  it("says which login or address is wrong", () => {
    fresh(live, 40);
    expect(run("check", { DATA_USER: "nobody" }).last).toContain("reason=login");
    expect(run("check", { DATA_HOST: "nowhere" }).last).toContain("reason=unreachable");
    expect(run("check", { DATA_NAME: "missing" }).last).toBe(
      "failed job=check step=read reason=no-database app=in",
    );
    expect(run("check", { DATA_PASSWORD: "" }).last).toContain("reason=no-login");
    expect(run("check", { DATA_HOST: "-h" }).last).toContain("reason=bad-host");
  });
});
