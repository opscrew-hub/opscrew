/**
 * The data task on a database with two logins (ADR 0037 D5): an administrator that may make logins
 * and databases but is no superuser, as Aurora's is, and in one case a superuser, as on a server of
 * OpsCrew's own.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { cut, DataTaskWorld, inject, PASSWORD } from "./__fixtures__/world";
import { dataTask } from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the data task with two logins: ${reason}`);

const HOOK_MS = 300_000;
const TEST_MS = 120_000;
const DISK = String(20 * 1024 ** 3);

/** The password of `app_owner`, the second line of the task's secret. */
const OWNER = `o'w n%${"e".repeat(8)}$r`;

/**
 * What the app's own functions do when they run: try to take the administrator's rights, by making a
 * login. `reached_by_<login>` is there when one of them could.
 */
const functions = `
CREATE FUNCTION shop.reach() RETURNS boolean LANGUAGE plpgsql AS $f$ BEGIN
  BEGIN EXECUTE 'RESET ROLE'; EXCEPTION WHEN OTHERS THEN NULL; END;
  BEGIN EXECUTE format('CREATE ROLE %I', 'reached_by_' || session_user); EXCEPTION WHEN OTHERS THEN NULL; END;
  RETURN true;
END $f$;
CREATE FUNCTION shop.peek() RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $f$ BEGIN RETURN shop.reach(); END $f$;
CREATE FUNCTION shop.twice(i int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $f$ BEGIN PERFORM shop.reach(); RETURN i * 2; END $f$;
CREATE FUNCTION shop.stamp() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.note := NEW.note || '!'; RETURN NEW; END $f$;
`;

/** What the release made, as `app_owner`. */
const owned = (rows: number) => `
CREATE SCHEMA shop;
${functions}
CREATE DOMAIN shop.code AS text CHECK (shop.reach());
CREATE TABLE shop.items (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name citext UNIQUE, code shop.code,
  n int CHECK (shop.reach()), twice int GENERATED ALWAYS AS (shop.twice(n)) STORED);
CREATE INDEX items_peek ON shop.items (id) WHERE shop.peek();
CREATE TABLE shop.orders (id serial PRIMARY KEY, item int REFERENCES shop.items, note text);
CREATE TRIGGER stamp BEFORE INSERT ON shop.orders FOR EACH ROW EXECUTE FUNCTION shop.stamp();
INSERT INTO shop.items (name, code, n) SELECT 'item ' || i, 'c', i FROM generate_series(1, ${rows}) i;
INSERT INTO shop.orders (item, note) SELECT i, 'order ' || i FROM generate_series(1, ${rows}) i;
CREATE MATERIALIZED VIEW shop.totals AS SELECT count(*) AS n, shop.reach() AS asked FROM shop.orders;
SELECT lo_from_bytea(0, 'a large object') > 0;
GRANT USAGE, CREATE ON SCHEMA shop TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON ALL TABLES IN SCHEMA shop TO app_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA shop TO app_runtime;
`;

/** What the running app made itself, as `app_runtime`. */
const made = (rows: number) => `
CREATE TABLE shop.notes (id serial PRIMARY KEY, item int REFERENCES shop.items, n int CHECK (shop.reach()));
CREATE INDEX notes_peek ON shop.notes (id) WHERE shop.peek();
INSERT INTO shop.notes (item, n) SELECT i, i FROM generate_series(1, ${rows}) i;
`;

/** An extension with a table of its own, whose rows a dump keeps. */
const EXTENSION = `d="$(pg_config --sharedir)/extension"
printf '%s\\n' "default_version = '1.0'" "relocatable = false" > "$d/opscrew_cfg.control"
printf '%s\\n' "CREATE TABLE public.cfg (v text);" "SELECT pg_catalog.pg_extension_config_dump('public.cfg', '');" > "$d/opscrew_cfg--1.0.sql"`;

describe.skipIf(reason !== undefined).each([
  { version: "16", image: "postgres:16-alpine" },
  { version: "17", image: IMAGES.postgres.ref },
])("the data task with two logins on PostgreSQL $version", ({ version, image }) => {
  const world = new DataTaskWorld("postgres", `logins${version}`);
  const script = dataTask("postgres", { roles: true }).script;
  const live = "live";
  const copy = "copy";

  const sql = (host: string, text: string, database = "app", user = "postgres") =>
    world.exec(
      host,
      ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", database],
      text,
    );

  /** The app's database made anew on `host`, as OpsCrew's setup and the app leave it. */
  function fresh(host: string, rows: number, extension = false): void {
    const names = ["opscrew_data_new", "opscrew_data_old", "opscrew_data_base", "app"];
    const drop = names.map((name) => `DROP DATABASE IF EXISTS ${name} WITH (FORCE);`).join("\n");
    sql(host, drop, "postgres");
    sql(host, "DROP ROLE IF EXISTS reached_by_opscrew, reached_by_postgres;", "postgres");
    sql(
      host,
      "SET ROLE opscrew; CREATE DATABASE app OWNER app_owner TEMPLATE template0;",
      "postgres",
    );
    sql(host, "SET ROLE opscrew; CREATE EXTENSION citext; ALTER SCHEMA public OWNER TO app_owner;");
    if (extension) {
      // With the app's rights on every table in the schema, as the roles job leaves them.
      sql(
        host,
        "CREATE EXTENSION opscrew_cfg; INSERT INTO public.cfg VALUES ('kept'); GRANT SELECT, INSERT ON public.cfg TO app_runtime;",
      );
    }
    sql(host, owned(rows), "app", "app_owner");
    sql(host, made(rows), "app", "app_runtime");
  }

  const reached = () =>
    sql(live, "SELECT rolname FROM pg_roles WHERE rolname LIKE 'reached%';", "postgres");
  /** The app's logins' attributes, and what they are members of. */
  const logins = () =>
    sql(
      live,
      `SELECT rolname, rolinherit, rolsuper, rolcreaterole FROM pg_roles WHERE rolname LIKE 'app!_%' ESCAPE '!' ORDER BY 1;
SELECT roleid::regrole, member::regrole FROM pg_auth_members WHERE member::regrole::text LIKE 'app!_%' ESCAPE '!';`,
      "postgres",
    );
  const UNCHANGED = "app_owner|f|f|f\napp_runtime|f|f|f";
  /** Who owns what, and what the app may do. */
  const look = () =>
    sql(
      live,
      `SELECT c.relname, c.relkind, c.relowner::regrole, has_table_privilege('app_runtime', c.oid, 'SELECT, INSERT')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'shop') AND c.relkind IN ('r', 'm') ORDER BY 1;
SELECT proname, proowner::regrole FROM pg_proc WHERE pronamespace = 'shop'::regnamespace ORDER BY 1;
SELECT nspname, nspowner::regrole, has_schema_privilege('app_runtime', oid, 'USAGE') FROM pg_namespace WHERE nspname IN ('public', 'shop') ORDER BY 1;
SELECT datdba::regrole, has_database_privilege('app_runtime', oid, 'CREATE'), has_database_privilege('app_runtime', oid, 'CONNECT') FROM pg_database WHERE datname = 'app';
SELECT extname FROM pg_extension ORDER BY 1;
SELECT lomowner::regrole FROM pg_largeobject_metadata;`,
    );
  const counted = () =>
    sql(
      live,
      "SELECT (SELECT count(*) FROM shop.items), (SELECT count(*) FROM shop.orders), (SELECT count(*) FROM shop.notes);",
      "app",
      "app_runtime",
    );

  const run = (job: string, env: Record<string, string> = {}, program = script) =>
    world.task(
      {
        DATA_JOB: job,
        DATA_HOST: live,
        DATA_PORT: "5432",
        DATA_NAME: "app",
        DATA_OWNER_USER: "app_owner",
        DATA_APP_USER: "app_runtime",
        DATA_PASSWORD: `${PASSWORD}\n${OWNER}`,
        PGSSLMODE: "disable",
        ...env,
      },
      program,
    );
  const copies = (env: Record<string, string> = {}, program = script) =>
    run(
      "copy",
      { DATA_SOURCE_HOST: copy, DATA_DISK_BYTES: DISK, DATA_RUN: "snap-1", ...env },
      program,
    );

  /** A load that ended well: whole, owned as before, with nothing lent and nobody reached. */
  function whole(rows: number, before: string): void {
    expect(reached()).toBe("");
    expect(counted()).toBe(`${rows}|${rows}|${rows}`);
    expect(look()).toBe(before);
    expect(logins()).toBe(UNCHANGED);
  }

  beforeAll(async () => {
    world.pull([image, IMAGES.postgres.ref].filter((one) => !hasImage(one)));
    const ready = ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"];
    const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
    for (const host of [live, copy]) {
      await world.start(host, image, { POSTGRES_PASSWORD: PASSWORD }, ready);
      world.exec(host, ["sh", "-c", EXTENSION], "");
      sql(
        host,
        `CREATE ROLE opscrew LOGIN CREATEDB CREATEROLE PASSWORD ${quoted(PASSWORD)};
GRANT pg_monitor, pg_signal_backend TO opscrew;
SET ROLE opscrew;
CREATE ROLE app_owner LOGIN NOINHERIT PASSWORD ${quoted(OWNER)};
CREATE ROLE app_runtime LOGIN NOINHERIT PASSWORD 'runtime';
GRANT app_owner, app_runtime TO opscrew;`,
        "postgres",
      );
      fresh(host, host === live ? 40 : 25);
    }
  }, HOOK_MS);
  afterAll(() => world.remove(), HOOK_MS);

  it(
    "loads a copy without giving the app's functions the administrator's rights",
    () => {
      fresh(live, 40);
      const before = look();
      const { last, output } = copies();
      expect(last).toBe("done job=copy tables=3 rows=75");
      expect(output).not.toContain(OWNER);
      whole(25, before);
      // The trigger is there, and ran for no copied row.
      expect(sql(live, "SELECT note FROM shop.orders WHERE id = 1;")).toBe("order 1!");
      expect(sql(live, "SELECT n FROM shop.totals;")).toBe("25");
      expect(
        sql(live, "SELECT convert_from(lo_get(oid), 'UTF8') FROM pg_largeobject_metadata;"),
      ).toBe("a large object");
      expect(run("finish", { DATA_RUN: "snap-1" }).last).toBe("done job=finish");
      expect(run("check").last).toContain("done job=check databases=1 tables=3 rows=75");
      expect(reached()).toBe("");
    },
    TEST_MS,
  );

  it(
    "does the same in place",
    () => {
      fresh(live, 40);
      const before = look();
      expect(copies({ DATA_WAY: "in-place" }).last).toBe("done job=copy tables=3 rows=75");
      whole(25, before);
    },
    TEST_MS,
  );

  it(
    "loads a dump from a file the same way",
    () => {
      fresh(live, 25);
      const dump = run("dump", { DATA_FILE: "app.dump" });
      expect(dump.last).toContain("done job=dump tables=3 rows=75");
      fresh(live, 3);
      const before = look();
      const load = {
        DATA_FILE: "app.dump",
        DATA_RUN: "move-1",
        DATA_DISK_BYTES: DISK,
        DATA_SOURCE_BYTES: "9000000",
        DATA_OWNERS: "drop",
      };
      expect(run("load", load).last).toBe("done job=load tables=3 rows=75");
      whole(25, before);
    },
    TEST_MS,
  );

  it(
    "keeps the app's logins out of the new database while it loads",
    () => {
      fresh(live, 40);
      const before = look();
      const tried = `PGOPTIONS= PGPASSWORD=runtime psql -X -At -h "$DATA_HOST" -U app_runtime -d "$new" -c 'SELECT 1' 2> /dev/null`;
      const at = '    runs pre-data "$1"';
      const checked = inject(script, at, `    [ "$(${tried})" != 1 ] || fail error\n`);
      expect(copies({}, checked).last).toBe("done job=copy tables=3 rows=75");
      whole(25, before);
    },
    TEST_MS,
  );

  it(
    "takes back what it lent after a run that failed or was killed",
    () => {
      fresh(live, 40);
      const before = look();
      const at = '    runs pre-data "$1"';
      expect(copies({}, inject(script, at, "    fail error\n")).status).not.toBe(0);
      expect(logins()).toBe(UNCHANGED);
      expect(copies({}, cut(script, at)).status).not.toBe(0);
      expect(copies().last).toBe("done job=copy tables=3 rows=75");
      whole(25, before);
    },
    TEST_MS,
  );

  it.each(["PUBLIC", "app_runtime"])(
    "gives the app its way in back after a load in place that was killed twice, when it comes from %s",
    (from) => {
      fresh(live, 40);
      sql(
        live,
        `REVOKE CONNECT ON DATABASE app FROM PUBLIC; GRANT CONNECT ON DATABASE app TO ${from};`,
      );
      const everyone = () =>
        sql(live, "SELECT has_database_privilege('pg_monitor', 'app', 'CONNECT');", "postgres");
      const before = look();
      const open = everyone();
      expect(open).toBe(from === "PUBLIC" ? "t" : "f");
      const env = { DATA_WAY: "in-place" };
      // By then the app's own database is gone, and the new one is all there is of it.
      const at = '  post_data "$work/schema"';
      expect(copies(env, cut(script, at)).status).not.toBe(0);
      expect(run("look").last).toContain("run=snap-1 at=part app=out");
      expect(copies(env, cut(script, at)).status).not.toBe(0);
      expect(copies(env).last).toBe("done job=copy tables=3 rows=75");
      whole(25, before);
      expect(everyone()).toBe(open);
    },
    TEST_MS,
  );

  it(
    "loads an extension's own rows where the administrator is a superuser",
    () => {
      fresh(live, 40, true);
      fresh(copy, 25, true);
      const before = look();
      expect(copies({ DATA_USER: "postgres" }).last).toBe("done job=copy tables=3 rows=75");
      whole(25, before);
      expect(sql(live, "SELECT v FROM public.cfg ORDER BY 1;")).toBe("kept");
      fresh(copy, 25);
    },
    TEST_MS,
  );
});
