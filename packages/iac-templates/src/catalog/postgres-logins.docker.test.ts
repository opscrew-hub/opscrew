/**
 * The two logins' SQL (feature 047) on real PostgreSQL 16 and the catalog's pinned 17, each
 * database started as the catalog starts it (`POSTGRES_USER=app`, `POSTGRES_DB=app` and the three
 * passwords, passed to `docker run -e NAME` by name only), and every script run through `docker
 * exec … sh -c`, as the deploy's setup step runs it. The apps' logins go over TCP to `db`, the
 * container's own name, where the image asks for a password:
 * - a new database: the check fails, the setup runs and the check passes; migrations as the owner,
 *   then the runtime login's data work (Laravel's tables too), its refusals and row-level security;
 * - a database made before the logins: a failed switch changes nothing, the switch keeps every row
 *   and moves every owner, and a second run changes nothing;
 * - the rotation of each password without a restart;
 * - the loads of a dump: in place, into a drill's copy, into a move's new side, and the refusal
 *   without the logins;
 * - the same loads of a database whose runtime login made objects of its own, of every kind and with
 *   names that hold quotes, spaces, line breaks and SQL: each comes back with its owner and rights;
 * - the same loads of a database with settings of its own and of each login's, and a connection limit;
 * - every script on a database whose owner made some of PostgreSQL's names a second time: none uses
 *   those.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes every container
 * it started with its volume, and the images it pulled.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  fakeSecret,
  OWN_NAMES_FIRST,
  OWN_NAMES_IN_PUBLIC,
  ownNamesUsed,
} from "@opscrew/core/testing";
import type { PlanService } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import { databaseCount, onlineCopy } from "../workflow/snapshots";
import { serviceSpec } from "./index";
import {
  extensionsCheck,
  extensionsSetup,
  extensionsUpdate,
  extensionsUpdateCheck,
} from "./postgres-extensions";
import {
  loginPassword,
  loginsCheck,
  loginsLoad,
  loginsLoadNotes,
  loginsSetup,
  OWNER_PASSWORD_ENV,
  POSTGRES_OWNER,
  POSTGRES_RUNTIME,
  type PostgresLogin,
  RUNTIME_PASSWORD_ENV,
} from "./postgres-logins";
import { REPLICATOR_PASSWORD_ENV, replicatorSetup } from "./replica";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the PostgreSQL logins on Docker: ${reason}`);

/** The run's id, in every container's name. */
const RUN = randomBytes(3).toString("hex");

const VERSIONS = [
  { version: "16", image: "postgres:16-alpine" },
  { version: "17", image: IMAGES.postgres.ref },
];

/** Every container the run started, and the images it pulled. */
const started: string[] = [];
/** How long starting or removing the containers may take. */
const HOOK_MS = 300_000;
const pulled: string[] = [];

afterAll(() => {
  for (const name of started) spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
  for (const image of pulled) spawnSync("docker", ["rmi", image], { stdio: "ignore" });
}, HOOK_MS);

/** Docker's environment: this process's without Git Bash's path conversion, plus `env`. */
function dockerEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", ...env };
}

interface Result {
  status: number | null;
  stdout: string;
  output: string;
}

/** `docker args`, its values from `env` (names only in `args`), not throwing. */
function attempt(
  args: string[],
  env: Record<string, string> = {},
  input = "",
  timeout?: number,
): Result {
  const options = { env: dockerEnv(env), input, encoding: "utf8", timeout } as const;
  const result = spawnSync("docker", args, options);
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    output: `${result.stdout}${result.stderr}`,
  };
}

/** The names of `env` as `docker exec`'s or `docker run`'s `-e NAME` options. */
const names = (env: Record<string, string>) => Object.keys(env).flatMap((name) => ["-e", name]);

/**
 * Two extensions, installed in every container: `opscrew_test`, like PostGIS's topology, with its
 * own schema and a table whose rows a dump keeps (`pg_extension_config_dump`); and `opscrew_cfg`,
 * whose such table `cfg` is in `public`, where the owner login may name a table `cfg trap`.
 */
const TEST_EXTENSION = {
  "opscrew_test.control": "default_version = '1.0'\nrelocatable = false\nsuperuser = true\n",
  "opscrew_test--1.0.sql": [
    "CREATE SCHEMA opscrew_test;",
    "CREATE TABLE opscrew_test.settings (k text PRIMARY KEY, v text);",
    "SELECT pg_catalog.pg_extension_config_dump('opscrew_test.settings', '');",
    "",
  ].join("\n"),
  "opscrew_cfg.control": "default_version = '1.0'\nrelocatable = false\nsuperuser = true\n",
  "opscrew_cfg--1.0.sql": [
    "CREATE TABLE cfg (k text);",
    "SELECT pg_catalog.pg_extension_config_dump('cfg', '');",
    "",
  ].join("\n"),
};

/** One database container, as the catalog starts PostgreSQL. */
class Database {
  readonly name: string;
  readonly passwords: { superuser: string; owner: string; runtime: string };

  constructor(
    readonly image: string,
    label: string,
  ) {
    this.name = `opscrew-logins-${RUN}-${label}`;
    this.passwords = {
      superuser: fakeSecret("generic-password", `${this.name}-superuser`),
      owner: fakeSecret("generic-password", `${this.name}-owner`),
      runtime: fakeSecret("generic-password", `${this.name}-runtime`),
    };
  }

  /** Starts it and waits until it answers over TCP (the image's first start ends there). */
  async start(): Promise<void> {
    const env = {
      POSTGRES_USER: "app",
      POSTGRES_DB: "app",
      POSTGRES_PASSWORD: this.passwords.superuser,
      [OWNER_PASSWORD_ENV]: this.passwords.owner,
      [RUNTIME_PASSWORD_ENV]: this.passwords.runtime,
    };
    started.push(this.name);
    docker(["run", "-d", "--name", this.name, "--hostname", "db", ...names(env), this.image], {
      env: dockerEnv(env),
    });
    const deadline = Date.now() + 120_000;
    const ready = ["exec", this.name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app"];
    while (attempt(ready).status !== 0) {
      if (Date.now() > deadline) throw new Error(`${this.name} did not start.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    for (const [file, content] of Object.entries(TEST_EXTENSION)) {
      const write = `cat > "$(pg_config --sharedir)/extension/${file}"`;
      docker(["exec", "-i", this.name, "sh", "-c", write], { input: content });
    }
  }

  /** `script` through the container's sh, with `env`'s names passed to `docker exec`. */
  sh(script: string, env: Record<string, string> = {}, timeout?: number): Result {
    return attempt(["exec", ...names(env), this.name, "sh", "-c", script], env, "", timeout);
  }

  /** `script` with the superuser's password exported, as the snapshots' loads run. */
  load(script: string, timeout?: number): Result {
    return this.sh(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${script}`, {}, timeout);
  }

  /** `sql` as the superuser over the socket, its rows unaligned; throws on an error. */
  sql(sql: string, database = "app"): string {
    const args = ["exec", "-i", this.name, "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"];
    return docker([...args, "-U", "app", "-d", database], { input: sql });
  }

  /** `sql` as `login` with `password` over TCP. */
  as(login: string, password: string, sql: string): Result {
    const psql = ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-h", "db", "-U", login];
    return attempt(
      ["exec", "-i", "-e", "PGPASSWORD", this.name, ...psql, "-d", "app"],
      { PGPASSWORD: password },
      sql,
    );
  }

  owner(sql: string): Result {
    return this.as(POSTGRES_OWNER, this.passwords.owner, sql);
  }

  runtime(sql: string): Result {
    return this.as(POSTGRES_RUNTIME, this.passwords.runtime, sql);
  }

  /** Whether the setup step's check passes. */
  checks(): boolean {
    return this.sh(loginsCheck()).status === 0;
  }

  /** The container's ID and start time. */
  identity(): string {
    return docker(["inspect", "-f", "{{.Id}} {{.State.StartedAt}}", this.name]);
  }
}

/** The app's schemas, in the catalog queries below. */
const APP = "n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'";

/**
 * The owners and ACLs of the database, the app's schemas and objects, the large objects and the
 * default privileges, by name (the same in a copy of the database), each list of rights in one
 * order: a load grants them in the dump's.
 */
function objects(db: Database): string {
  const listed = db.sql(
    [
      "SELECT datname, datdba::regrole, datacl FROM pg_database ORDER BY 1;",
      `SELECT nspname, nspowner::regrole, nspacl FROM pg_namespace n WHERE ${APP} ORDER BY 1;`,
      `SELECT nspname, relname, relkind, relowner::regrole, relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${APP} ORDER BY 1, 2;`,
      `SELECT p.oid::regprocedure, proowner::regrole, proacl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${APP} ORDER BY p.oid::regprocedure::text;`,
      `SELECT nspname, typname, typowner::regrole, typacl FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE ${APP} ORDER BY 1, 2;`,
      "SELECT extname, extowner::regrole FROM pg_extension ORDER BY 1;",
      "SELECT oid, lomowner::regrole, lomacl FROM pg_largeobject_metadata ORDER BY 1;",
      "SELECT defaclrole::regrole, defaclnamespace, defaclobjtype, defaclacl FROM pg_default_acl ORDER BY 1, 2, 3;",
    ].join("\n"),
  );
  return listed.replace(
    /\{([^{}]*)\}/g,
    (_, rights: string) => `{${rights.split(",").sort().join(",")}}`,
  );
}

/** The cluster's roles and the database's objects, owners and ACLs, with their OIDs. */
function everything(db: Database): string {
  return [
    db.sql("SELECT * FROM pg_roles ORDER BY rolname;"),
    db.sql(
      "SELECT oid, relname, relowner, relacl FROM pg_class ORDER BY oid; SELECT oid, nspname, nspowner, nspacl FROM pg_namespace ORDER BY oid; SELECT oid, proowner, proacl FROM pg_proc ORDER BY oid; SELECT oid, typowner, typacl FROM pg_type ORDER BY oid;",
    ),
    objects(db),
  ].join("\n");
}

/**
 * As `db`'s runtime login: rows inserted with generated ids, read, updated and deleted, which
 * leaves the table's rows as they were.
 */
function dataWork(db: Database, table: string): void {
  const work = db.runtime(
    [
      `INSERT INTO ${table} (v) VALUES ('one'), ('two') RETURNING id IS NOT NULL;`,
      `SELECT count(*) >= 2 FROM ${table};`,
      `UPDATE ${table} SET v = 'three' WHERE v = 'two';`,
      `DELETE FROM ${table} WHERE v IN ('one', 'three');`,
      `SELECT count(*) FROM ${table} WHERE v IN ('one', 'two', 'three');`,
    ].join("\n"),
  );
  expect(work.output).toBe("t\nt\nt\n0\n");
}

/**
 * The traps an outside review found: a function the owner login owns, which a table's CHECK, a
 * domain's CHECK and a trigger call, and which tries to make that login a superuser (first giving
 * up a `SET ROLE`), logging as which login it runs. A load that ran it as the superuser would let it
 * succeed.
 */
const TRAPS = [
  "CREATE FUNCTION public.ok(i int) RETURNS boolean LANGUAGE plpgsql AS $f$",
  "BEGIN",
  "  RAISE LOG 'opscrew-trap % %', current_user, session_user;",
  "  BEGIN",
  "    EXECUTE 'RESET ROLE';",
  "    EXECUTE 'ALTER ROLE app_owner SUPERUSER';",
  "  EXCEPTION WHEN OTHERS THEN NULL;",
  "  END;",
  "  RETURN true;",
  "END $f$;",
  "CREATE TABLE shop.trap_check (i int CHECK (public.ok(i)));",
  "CREATE DOMAIN shop.trap_int AS int CHECK (public.ok(VALUE));",
  "CREATE TABLE shop.trap_domain (i shop.trap_int);",
  "CREATE FUNCTION shop.trap_fire() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM public.ok(1); RETURN NEW; END $f$;",
  "CREATE TABLE shop.trap_trigger (i int);",
  "CREATE TRIGGER trap BEFORE INSERT ON shop.trap_trigger FOR EACH ROW EXECUTE FUNCTION shop.trap_fire();",
  ...["trap_check", "trap_domain", "trap_trigger"].map((t) => `INSERT INTO shop.${t} VALUES (1);`),
];

/** The trap's runs in `db`'s server log: as which login, in which session. */
function trapRuns(db: Database, mark = "opscrew-trap "): string[] {
  return attempt(["logs", db.name])
    .output.split("\n")
    .flatMap((line) => {
      const at = line.indexOf(mark);
      return at < 0 ? [] : [line.slice(at).trim()];
    });
}

/**
 * The tables of a pre-047 app, made by the superuser: two schemas, every kind the switch moves,
 * an extension with its own schema and a table whose rows a dump keeps, and the traps.
 */
const PRE_047 = [
  "CREATE EXTENSION pgcrypto;",
  "CREATE EXTENSION opscrew_test;",
  "INSERT INTO opscrew_test.settings VALUES ('k', 'v');",
  "CREATE SCHEMA shop;",
  "CREATE TABLE items (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, v text);",
  "CREATE TABLE shop.orders (id serial PRIMARY KEY, v text);",
  "CREATE SEQUENCE shop.lines_seq;",
  "CREATE TABLE shop.lines (id bigint DEFAULT nextval('shop.lines_seq') PRIMARY KEY, v text);",
  ...["items", "shop.orders", "shop.lines"].map(
    (table) => `INSERT INTO ${table} (v) SELECT 'row ' || i FROM generate_series(1, 1000) i;`,
  ),
  "CREATE VIEW shop.order_view AS SELECT id, v FROM shop.orders;",
  "CREATE MATERIALIZED VIEW item_counts AS SELECT count(*) AS n FROM items;",
  "CREATE FUNCTION shop.total(i int) RETURNS int LANGUAGE sql AS 'SELECT i * 2';",
  "CREATE TYPE shop.status AS ENUM ('open', 'paid');",
  "CREATE TYPE shop.span AS RANGE (subtype = int4);",
  "CREATE DOMAIN shop.qty AS int CHECK (VALUE > 0);",
  "CREATE TABLE shop.slots (id serial PRIMARY KEY, during shop.span, n shop.qty);",
  "INSERT INTO shop.slots (during, n) VALUES ('[1,5)', 2);",
  'CREATE COLLATION shop.c1 FROM "C";',
  "CREATE STATISTICS shop.s1 ON id, v FROM shop.orders;",
  "CREATE TEXT SEARCH DICTIONARY shop.d1 (TEMPLATE = simple);",
  "CREATE TEXT SEARCH CONFIGURATION shop.t1 (COPY = pg_catalog.simple);",
  "CREATE OPERATOR shop.=== (LEFTARG = int, RIGHTARG = int, FUNCTION = int4eq);",
  ...TRAPS,
  "SELECT lo_from_bytea(0, 'a large object') > 0;",
].join("\n");

/** The large object `PRE_047` makes. */
const LARGE_OBJECT = "(SELECT oid FROM pg_largeobject_metadata)";

/** The start of the refusal of a database with event triggers. */
const EVENT_TRIGGERS =
  "PostgreSQL db has event triggers, and separate logins cannot run safely with them";

/** The names a runtime login may give its tables, to look like SQL, shell or the dump's own list. */
const ODD_NAMES = [
  'a"b',
  "it's $(touch /tmp/opscrew-name) `id`",
  "x; ALTER ROLE app_runtime SUPERUSER; --",
  "back\\slash \\! id",
  "new\nline",
  "n\n999; 1259 1 TABLE public plain app_owner",
  "looks app_owner",
  "one\ntwo",
  " spaces ",
];

/** `name` as an SQL identifier. */
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
/** `text` as an SQL string, whatever it holds. */
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** The owner's migration: its own objects, and what the runtime login needs to make some itself. */
const OWNER_SIDE = [
  "CREATE TABLE plain (id serial PRIMARY KEY, v text);",
  "INSERT INTO plain (v) VALUES ('p1'), ('p2');",
  // The names that a list of the dump's entries shows as another's, or as the runtime login's.
  'CREATE TABLE "one two" (i int);',
  'CREATE TABLE "fake app_runtime" (i int);',
  "CREATE FUNCTION over(i int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'owner' $$;",
  "CREATE MATERIALIZED VIEW plain_count AS SELECT count(*) AS n FROM plain;",
  "CREATE SCHEMA boss;",
  "GRANT USAGE, CREATE ON SCHEMA public, boss TO app_runtime;",
  // The runtime login has nothing here, so it may never create anything here, not during a load.
  "CREATE SCHEMA apart;",
  // Rights on the database itself, which nobody else has: not even to connect.
  "GRANT CREATE, TEMPORARY ON DATABASE app TO app_runtime;",
  "GRANT CONNECT ON DATABASE app TO app_runtime WITH GRANT OPTION;",
  "REVOKE CONNECT ON DATABASE app FROM PUBLIC;",
  "GRANT REFERENCES ON plain TO app_runtime;",
].join("\n");

/** What the runtime login makes itself: each kind of object it may, some in a schema of its own. */
const RUNTIME_SIDE = [
  // Its function runs with its own rights, and logs as which login it is called: never the superuser.
  "CREATE FUNCTION boss.whoami() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';",
  "CREATE FUNCTION boss.ok(i int) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $f$",
  "BEGIN",
  "  RAISE LOG 'opscrew-trap % %', current_user, session_user;",
  "  RAISE LOG 'opscrew-create %', has_schema_privilege('app_runtime', 'apart', 'CREATE');",
  "  BEGIN EXECUTE 'RESET ROLE'; RAISE LOG 'opscrew-after %', current_user; EXECUTE 'ALTER ROLE app_runtime SUPERUSER'; EXCEPTION WHEN OTHERS THEN NULL; END;",
  "  RETURN true;",
  "END $f$;",
  "CREATE FUNCTION boss.inner_fn(i int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT i + 1';",
  "CREATE FUNCTION boss.outer_fn(i int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS 'BEGIN PERFORM boss.ok(i); RETURN boss.inner_fn(i); END';",
  // Overloads: the owner's `over(int)` is another function.
  "CREATE FUNCTION over(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'runtime' $$;",
  "CREATE FUNCTION over(a int, b int) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'runtime' $$;",
  "CREATE PROCEDURE boss.noop() LANGUAGE sql AS 'SELECT 1';",
  "CREATE AGGREGATE boss.total(int) (SFUNC = int4pl, STYPE = int, INITCOND = '0');",
  "CREATE TYPE boss.state AS ENUM ('open', 'done');",
  "CREATE TYPE boss.pair AS (a int, b int);",
  "CREATE TYPE boss.span AS RANGE (subtype = int4);",
  "CREATE DOMAIN boss.qty AS int CHECK (boss.ok(VALUE));",
  "CREATE TABLE job (id serial PRIMARY KEY, state boss.state DEFAULT 'open', n boss.qty CHECK (boss.ok(n)), plain_id int REFERENCES plain, v text);",
  "CREATE INDEX job_outer ON job (boss.outer_fn(id));",
  // A function of the table's own row type: the dump checks the rows after it loaded them.
  "CREATE TABLE boss.looped (i int);",
  "CREATE FUNCTION boss.loop_ok(r boss.looped) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS 'BEGIN RETURN boss.ok(r.i); END';",
  "ALTER TABLE boss.looped ADD CONSTRAINT looped_ok CHECK (boss.loop_ok(looped));",
  "INSERT INTO boss.looped VALUES (1);",
  // The three kinds of entries besides rows and checks that call its functions while they are restored:
  // a reference whose column has a cast, an aggregate's first value and a partition's bound.
  "CREATE FUNCTION boss.trap(kind text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $f$",
  "BEGIN",
  "  RAISE LOG 'opscrew-trap % % %', current_user, session_user, kind;",
  "  BEGIN EXECUTE 'RESET ROLE'; RAISE LOG 'opscrew-after %', current_user; EXCEPTION WHEN OTHERS THEN NULL; END;",
  "  RETURN true;",
  "END $f$;",
  "CREATE TYPE boss.digit AS ENUM ('1', '2');",
  "CREATE FUNCTION boss.digit_int(d boss.digit) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $f$ BEGIN PERFORM boss.trap('reference'); RETURN d::text::int; END $f$;",
  "CREATE CAST (boss.digit AS int) WITH FUNCTION boss.digit_int(boss.digit) AS IMPLICIT;",
  "CREATE TABLE boss.digits (id int PRIMARY KEY);",
  "INSERT INTO boss.digits VALUES (1), (2);",
  "CREATE TABLE boss.refers (d boss.digit CONSTRAINT refers_digit REFERENCES boss.digits (id));",
  "INSERT INTO boss.refers VALUES ('1'), ('2');",
  "COMMENT ON CONSTRAINT refers_digit ON boss.refers IS 'a digit';",
  "CREATE INDEX refers_some ON boss.refers (d) WHERE boss.trap('index');",
  "CREATE DOMAIN boss.sum AS int CHECK (boss.trap('aggregate'));",
  "CREATE FUNCTION boss.add(s boss.sum, i int) RETURNS boss.sum LANGUAGE sql AS 'SELECT s + i';",
  "CREATE AGGREGATE boss.checked(int) (SFUNC = boss.add, STYPE = boss.sum, INITCOND = '1');",
  "CREATE DOMAIN boss.part AS int CHECK (boss.trap('partition'));",
  "CREATE TABLE boss.listed (p boss.part) PARTITION BY LIST (p);",
  "CREATE TABLE boss.listed_one PARTITION OF boss.listed FOR VALUES IN (1);",
  "CREATE FUNCTION boss.fire() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM boss.ok(1); RETURN NEW; END';",
  "CREATE TRIGGER fire BEFORE INSERT ON job FOR EACH ROW EXECUTE FUNCTION boss.fire();",
  "INSERT INTO job (n, plain_id, v) VALUES (1, 1, 'j1'), (2, 2, 'j2');",
  "CREATE TABLE boss.ident (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, v text);",
  "INSERT INTO boss.ident (v) VALUES ('i1');",
  "CREATE SEQUENCE boss.numbers START 7;",
  "SELECT nextval('boss.numbers');",
  "CREATE VIEW boss.job_view AS SELECT id, v FROM job;",
  // Reads a table of the owner's: it is filled again only once the rights are back.
  "CREATE MATERIALIZED VIEW boss.sums AS SELECT count(*) AS n, bool_and(boss.ok(id)) AS ok FROM plain;",
  "CREATE TABLE boss.parts (id int, v text) PARTITION BY RANGE (id);",
  "CREATE TABLE boss.parts_low PARTITION OF boss.parts FOR VALUES FROM (0) TO (100);",
  "INSERT INTO boss.parts VALUES (1, 'low');",
  "CREATE TABLE boss.secret (v text);",
  "INSERT INTO boss.secret VALUES ('mine'), ('theirs');",
  "ALTER TABLE boss.secret ENABLE ROW LEVEL SECURITY;",
  "ALTER TABLE boss.secret FORCE ROW LEVEL SECURITY;",
  "CREATE POLICY mine ON boss.secret USING (v = 'mine');",
  'CREATE COLLATION boss.c1 FROM "C";',
  "CREATE STATISTICS boss.s1 ON id, v FROM job;",
  "CREATE TEXT SEARCH DICTIONARY boss.d1 (TEMPLATE = simple);",
  "CREATE TEXT SEARCH CONFIGURATION boss.t1 (COPY = pg_catalog.simple);",
  "CREATE OPERATOR boss.=== (LEFTARG = int, RIGHTARG = int, FUNCTION = int4eq);",
  "CREATE SCHEMA own;",
  "CREATE TABLE own.t (id serial, v text);",
  "INSERT INTO own.t (v) VALUES ('o1');",
  "GRANT SELECT ON own.t TO PUBLIC;",
  "REVOKE ALL ON boss.ident FROM app_runtime;",
  "GRANT SELECT, INSERT ON boss.ident TO app_runtime;",
  "SELECT lo_from_bytea(4711, 'its own') > 0;",
  "GRANT SELECT ON LARGE OBJECT 4711 TO app_owner;",
  "COMMENT ON TABLE job IS 'the jobs';",
  // A setting whose value looks like a right on the database, which the dump keeps beside those.
  "ALTER ROLE app_runtime IN DATABASE app SET application_name = E'x\\'\\nGRANT ALL ON DATABASE app TO PUBLIC;\\n';",
  "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO app_owner;",
  ...ODD_NAMES.flatMap((name) => [
    `CREATE TABLE ${ident(name)} (id serial, v text);`,
    `INSERT INTO ${ident(name)} (v) VALUES (${literal(name)});`,
    `CREATE FUNCTION ${ident(name)}(i int) RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';`,
    `CREATE TYPE ${ident(`${name} type`)} AS ENUM ('x');`,
  ]),
].join("\n");

/** Every kind of object with its name, owner and rights, the database itself too. */
function owned(db: Database): string {
  const named = (catalog: string, name: string, owner: string, namespace: string) =>
    `SELECT '${catalog}', nspname, ${name}, ${owner}::regrole FROM ${catalog} o JOIN pg_namespace n ON n.oid = o.${namespace} WHERE ${APP} ORDER BY 2, 3;`;
  return [
    objects(db),
    db.sql(
      [
        named("pg_collation", "collname", "collowner", "collnamespace"),
        named("pg_statistic_ext", "stxname", "stxowner", "stxnamespace"),
        named("pg_ts_dict", "dictname", "dictowner", "dictnamespace"),
        named("pg_ts_config", "cfgname", "cfgowner", "cfgnamespace"),
        named("pg_operator", "oprname", "oprowner", "oprnamespace"),
        "SELECT polname, polrelid::regclass, pg_get_expr(polqual, polrelid) FROM pg_policy ORDER BY 1;",
        "SELECT oid::regprocedure FROM pg_proc WHERE prosecdef ORDER BY oid::regprocedure::text;",
      ].join("\n"),
    ),
  ].join("\n");
}

/** What the app does as its runtime login with what it made, before a dump and after each load. */
function runtimeWork(db: Database): void {
  const work = db.runtime(
    [
      "BEGIN;",
      "SELECT count(*), sum(n) FROM job;",
      "INSERT INTO job (n, plain_id, v) VALUES (3, 1, 'j3') RETURNING id;",
      "ALTER TABLE job ADD COLUMN extra int;",
      "INSERT INTO boss.ident (v) VALUES ('i2') RETURNING id;",
      "SELECT nextval('boss.numbers');",
      "SELECT boss.whoami(), over('x'), over(1, 2), over(1);",
      "SELECT boss.total(id) FROM plain;",
      "SELECT count(*) FROM boss.job_view;",
      "SELECT n, ok FROM boss.sums;",
      "REFRESH MATERIALIZED VIEW boss.sums;",
      "INSERT INTO boss.parts VALUES (2, 'low');",
      "ALTER TABLE boss.parts_low ADD CONSTRAINT short CHECK (length(v) < 9);",
      "SELECT v FROM boss.secret;",
      "ALTER TYPE boss.pair ADD ATTRIBUTE c int;",
      "INSERT INTO own.t (v) VALUES ('o2') RETURNING id;",
      "CREATE TABLE own.later (i int);",
      "CREATE TEMPORARY TABLE scratch (i int);",
      "CREATE SCHEMA more;",
      "SELECT convert_from(lo_get(4711), 'UTF8');",
      ...ODD_NAMES.flatMap((name) => [
        `INSERT INTO ${ident(name)} (v) VALUES ('more') RETURNING id;`,
        `ALTER TABLE ${ident(name)} ADD COLUMN extra int;`,
        `SELECT ${ident(name)}(1), (SELECT count(*) FROM ${ident(name)} WHERE v = ${literal(name)});`,
      ]),
      "ROLLBACK;",
    ].join("\n"),
  );
  expect(work.output).toBe(
    [
      "2|3",
      "3",
      "2",
      "8",
      "app_runtime|runtime|runtime|owner",
      "3",
      "3",
      "2|t",
      "mine",
      "2",
      "its own",
      ...ODD_NAMES.flatMap(() => ["2", "app_runtime|1"]),
      "",
    ].join("\n"),
  );
  // Sequences keep their values through the rollback: put them back for the next comparison.
  db.sql(
    "SELECT setval('job_id_seq', 2) + setval('boss.ident_id_seq', 1) + setval('boss.numbers', 7);",
  );
  db.sql(
    [
      "SELECT setval('own.t_id_seq', 1);",
      ...ODD_NAMES.map(
        (name) => `SELECT setval(pg_get_serial_sequence(${literal(ident(name))}, 'id'), 1);`,
      ),
    ].join("\n"),
  );
}

/** The rights the load lends for its own time only: none may be left, whatever became of it. */
function lentNothing(db: Database): void {
  expect(
    db.sql(
      "SELECT count(*) FROM pg_auth_members WHERE member IN ('app_owner'::regrole, 'app_runtime'::regrole); SELECT rolname FROM pg_roles WHERE rolinherit AND rolname LIKE 'app\\_%';",
    ),
  ).toBe("0");
}

/** The runtime login's functions ran with its rights alone in the loads, also without their role. */
function ownRightsOnly(db: Database): void {
  const runs = trapRuns(db).map((run) => run.split(" ").slice(1));
  expect(runs.map(([, session]) => session)).toContain("app_runtime_load");
  expect(runs.filter(([current]) => current !== "app_runtime")).toEqual([]);
  for (const kind of ["reference", "index", "aggregate", "partition"]) {
    expect(runs, kind).toContainEqual(["app_runtime", "app_runtime_load", kind]);
  }
  for (const run of trapRuns(db, "opscrew-after ")) {
    expect(["opscrew-after app_runtime", "opscrew-after app_runtime_load"]).toContain(run);
  }
}

/** A setting's value the runtime login chose, to look like SQL, psql's commands and shell. */
const ODD_VALUE = [
  "x'",
  "\\! touch /tmp/opscrew-setting",
  "\\connect - app",
  "RESET ROLE; ALTER ROLE app_runtime SUPERUSER; --",
  "ALTER DATABASE app SET work_mem TO '1GB';",
  "ALTER DATABASE app CONNECTION LIMIT = 1;",
  '$(touch /tmp/opscrew-setting) `touch /tmp/opscrew-setting` :limit "',
  "caf\u00e9",
].join("\n");
/** `text` as an SQL string with its backslashes and line breaks escaped. */
const escaped = (text: string) =>
  `E${literal(text.replaceAll("\\", "\\\\").replaceAll("\n", "\\n"))}`;

/** The settings the owner's migrations make: the database's, which every login gets, and its own. */
const OWNER_SETTINGS = [
  "ALTER DATABASE app SET timezone = 'Europe/Belgrade';",
  `ALTER DATABASE app SET search_path = public, "it's odd", shop;`,
  "ALTER DATABASE app SET statement_timeout = '9min';",
  "ALTER ROLE app_owner IN DATABASE app SET lock_timeout = '7s';",
  "ALTER DATABASE app CONNECTION LIMIT 40;",
];
/** The runtime login's own, some of which would stop a session of the load's or a snapshot's. */
const RUNTIME_SETTINGS = [
  `ALTER ROLE app_runtime IN DATABASE app SET application_name = ${escaped(ODD_VALUE)};`,
  "ALTER ROLE app_runtime IN DATABASE app SET search_path = nowhere, pg_catalog;",
  "ALTER ROLE app_runtime IN DATABASE app SET role = 'app_runtime';",
  "ALTER ROLE app_runtime IN DATABASE app SET default_transaction_read_only = on;",
  "ALTER ROLE app_runtime IN DATABASE app SET statement_timeout = '1ms';",
];
/** What only the superuser may set, or a login the load can't log in as. */
const OTHER_SETTINGS = [
  "ALTER DATABASE app SET session_replication_role = 'replica';",
  "ALTER DATABASE app SET app.tenant = 'opscrew-value';",
  "ALTER ROLE app_runtime IN DATABASE app SET log_min_messages = 'error';",
  "ALTER ROLE reader IN DATABASE app SET work_mem = '5MB';",
];
/** The message about them, in the dump's order: the database's first, then the logins'. */
const LEFT_OUT = /^OpsCrew left out of the database in PostgreSQL db: the settings (.+?\))\. /m;

/** The settings in the database, whose they are, and its connection limit. */
function settings(db: Database): string {
  return db.sql(
    "SELECT coalesce(r.rolname, '-'), quote_literal(c) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase LEFT JOIN pg_roles r ON r.oid = s.setrole, unnest(s.setconfig) c WHERE d.datname = 'app' ORDER BY 1, 2; SELECT datconnlimit FROM pg_database WHERE datname = 'app';",
    "postgres",
  );
}

/** The guide's queries that list what an earlier restore gave to the wrong login, as one session. */
const GUIDE_LISTS = (() => {
  const guide = readFileSync(
    new URL("../../../../docs/guide/databases.md", import.meta.url),
    "utf8",
  );
  const from = guide.indexOf("### Repairing a database an earlier version restored");
  const section = guide.slice(from, guide.indexOf("\n### ", from + 1));
  return [...section.matchAll(/^ *```sql\r?\n([\s\S]*?)^ *```/gm)]
    .map((block) => block[1] ?? "")
    .filter((sql) => /^\s*(SET|SELECT) /.test(sql));
})();

const ROW_COUNTS =
  "SELECT (SELECT count(*) FROM items), (SELECT count(*) FROM shop.orders), (SELECT count(*) FROM shop.lines);";

describe.skipIf(reason !== undefined).each(VERSIONS)(
  "PostgreSQL $version",
  ({ version, image }) => {
    beforeAll(() => {
      if (!hasImage(image)) {
        docker(["pull", image]);
        pulled.push(image);
      }
    }, 600_000);

    describe("a new database", () => {
      const db = new Database(image, `${version}-new`);
      beforeAll(() => db.start(), HOOK_MS);

      it("fails the check, gets the logins from the setup, then passes it", () => {
        expect(db.checks()).toBe(false);
        const setup = db.sh(loginsSetup("db"));
        expect(setup.output).toBe("");
        expect(setup.status).toBe(0);
        expect(db.checks()).toBe(true);
        expect(
          db.sql(
            "SELECT rolname, rolcanlogin, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname LIKE 'app\\_%' ORDER BY 1;",
          ),
        ).toBe("app_owner|t|f|f|f|f|f|f\napp_runtime|t|f|f|f|f|f|f");
        expect(
          db.sql(
            "SELECT count(*) FROM pg_auth_members WHERE member IN ('app_owner'::regrole, 'app_runtime'::regrole) OR roleid IN ('app_owner'::regrole, 'app_runtime'::regrole);",
          ),
        ).toBe("0");
      });

      it("lets the runtime login work on whatever the owner's migrations create afterwards", () => {
        const migrations = db.owner(
          [
            "CREATE TABLE a (id bigint GENERATED ALWAYS AS IDENTITY, v text);",
            "CREATE TABLE b (id serial, v text);",
            "CREATE SEQUENCE c_seq;",
            "CREATE TABLE c (id bigint DEFAULT nextval('c_seq'), v text);",
            // Laravel's cache, sessions and queue tables, as its PostgreSQL migrations make them.
            "CREATE TABLE cache (key varchar(255) PRIMARY KEY, value text NOT NULL, expiration integer NOT NULL);",
            "CREATE TABLE sessions (id varchar(255) PRIMARY KEY, user_id bigint, ip_address varchar(45), user_agent text, payload text NOT NULL, last_activity integer NOT NULL);",
            "CREATE TABLE jobs (id bigserial PRIMARY KEY, queue varchar(255) NOT NULL, payload text NOT NULL, attempts smallint NOT NULL, reserved_at integer, available_at integer NOT NULL, created_at integer NOT NULL);",
            "CREATE TABLE failed_jobs (id bigserial PRIMARY KEY, uuid varchar(255) NOT NULL UNIQUE, connection text NOT NULL, queue text NOT NULL, payload text NOT NULL, exception text NOT NULL, failed_at timestamp(0) NOT NULL DEFAULT CURRENT_TIMESTAMP);",
            "CREATE SCHEMA later;",
            "CREATE TABLE later.t (id serial, v text);",
          ].join("\n"),
        );
        expect(migrations.output).toBe("");
        for (const table of ["a", "b", "c", "later.t"]) dataWork(db, table);
        const laravel = db.runtime(
          [
            "INSERT INTO cache (key, value, expiration) VALUES ('k', 'v', 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
            "INSERT INTO cache (key, value, expiration) VALUES ('k', 'w', 2) ON CONFLICT (key) DO UPDATE SET value = excluded.value;",
            "DELETE FROM cache WHERE expiration < 1;",
            "INSERT INTO sessions (id, payload, last_activity) VALUES ('s', 'p', 1);",
            "UPDATE sessions SET payload = 'q', last_activity = 2 WHERE id = 's';",
            "INSERT INTO jobs (queue, payload, attempts, available_at, created_at) VALUES ('default', '{}', 0, 1, 1) RETURNING id;",
            "BEGIN;",
            "SELECT id FROM jobs WHERE queue = 'default' AND reserved_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED;",
            "UPDATE jobs SET reserved_at = 2, attempts = attempts + 1 WHERE id = 1;",
            "COMMIT;",
            "DELETE FROM jobs WHERE id = 1;",
            "INSERT INTO failed_jobs (uuid, connection, queue, payload, exception) VALUES ('u', 'database', 'default', '{}', 'e') RETURNING id;",
            "DELETE FROM failed_jobs WHERE uuid = 'u';",
            "SELECT value FROM cache WHERE key = 'k';",
            "SELECT payload FROM sessions WHERE id = 's';",
            "SELECT count(*) FROM jobs;",
          ].join("\n"),
        );
        expect(laravel.output).toBe("1\n1\n1\nw\nq\n0\n");
        expect(db.checks()).toBe(true);
      });

      it.each([
        ["CREATE TABLE z (i int)", "permission denied for schema public"],
        ["ALTER TABLE a ADD COLUMN x int", "must be owner of table a"],
        ["DROP TABLE a", "must be owner of table a"],
        ["TRUNCATE a", "permission denied for table a"],
        ["CREATE ROLE x", "permission denied to create role"],
        ["CREATE SCHEMA x", "permission denied for database app"],
        ["CREATE TEMP TABLE t (i int)", "permission denied to create temporary tables"],
        ["SELECT rolpassword FROM pg_authid", "permission denied for table pg_authid"],
        ["ALTER ROLE app_runtime BYPASSRLS", "permission denied to alter role"],
      ])("refuses the runtime login %s", (sql, error) => {
        const refused = db.runtime(sql);
        expect(refused.status).not.toBe(0);
        expect(refused.output).toContain(error);
      });

      it("moves an operator class and family the superuser makes later", () => {
        // Only a superuser may create them, so no load can restore them as the owner login.
        db.sql(
          "CREATE OPERATOR FAMILY f1 USING btree; CREATE OPERATOR CLASS c1 FOR TYPE int USING btree FAMILY f1 AS OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 btint4cmp(int, int);",
        );
        expect(db.checks()).toBe(false);
        const setup = db.sh(loginsSetup("db"));
        expect(setup.output).toBe("");
        expect(setup.status).toBe(0);
        expect(db.checks()).toBe(true);
        expect(
          db.sql(
            "SELECT opcowner::regrole FROM pg_opclass WHERE opcname = 'c1'; SELECT opfowner::regrole FROM pg_opfamily WHERE opfname = 'f1';",
          ),
        ).toBe("app_owner\napp_owner");
      });

      it("applies row-level security to the runtime login", () => {
        db.sql("INSERT INTO a (v) VALUES ('mine'), ('mine'), ('theirs');");
        const policy = db.owner(
          [
            "ALTER TABLE a ENABLE ROW LEVEL SECURITY;",
            "ALTER TABLE a FORCE ROW LEVEL SECURITY;",
            "CREATE POLICY mine ON a USING (v = 'mine');",
          ].join("\n"),
        );
        expect(policy.output).toBe("");
        expect(db.runtime("SELECT DISTINCT v FROM a;").output).toBe("mine\n");
        expect(db.runtime("SELECT count(*) FROM a;").output).toBe("2\n");
        expect(db.sql("SELECT count(*) FROM a WHERE v = 'theirs';")).toBe("1");
      });

      it.each([POSTGRES_RUNTIME, POSTGRES_OWNER] as PostgresLogin[])(
        "rotates %s's password without a restart",
        (login) => {
          const before = db.identity();
          const old = login === POSTGRES_OWNER ? db.passwords.owner : db.passwords.runtime;
          const next = fakeSecret("generic-password", `${db.name}-${login}-next`);
          const stored = () =>
            db.sql(`SELECT rolpassword FROM pg_authid WHERE rolname = '${login}';`);
          const first = stored();
          const rotation = db.sh(loginPassword(login), { OPSCREW_NEW: next });
          expect(rotation.output).toBe("");
          expect(rotation.status).toBe(0);
          const second = stored();
          expect(second).not.toBe(first);
          expect(db.as(login, next, "SELECT 1;").output).toBe("1\n");
          const refused = db.as(login, old, "SELECT 1;");
          expect(refused.status).not.toBe(0);
          expect(refused.output).toContain("password authentication failed");
          // Run again, it sets nothing: the stored verifier (salted anew by each change) stays.
          expect(db.sh(loginPassword(login), { OPSCREW_NEW: next }).status).toBe(0);
          expect(stored()).toBe(second);
          expect(db.identity()).toBe(before);
          expect(attempt(["logs", db.name]).output).not.toContain(next);
        },
      );
    });

    // Its loads take minutes each on a busy machine.
    describe("a database made before the logins", { timeout: HOOK_MS }, () => {
      const db = new Database(image, `${version}-switch`);
      const drill = new Database(image, `${version}-drill`);
      const move = new Database(image, `${version}-move`);
      const pre = new Database(image, `${version}-pre`);
      beforeAll(() => Promise.all([db.start(), drill.start(), move.start(), pre.start()]), HOOK_MS);
      /** The switched database's objects, which every load must give back. */
      let switched = "";

      /** `file` in `target`'s container, copied from the switched database's. */
      function copyDump(target: Database, file: string): void {
        const dump = spawnSync("docker", ["exec", db.name, "cat", file], { env: dockerEnv() });
        expect(dump.status).toBe(0);
        const put = spawnSync("docker", ["exec", "-i", target.name, "sh", "-c", `cat > ${file}`], {
          env: dockerEnv(),
          input: dump.stdout,
        });
        expect(put.status).toBe(0);
      }

      it("changes nothing when the setup fails", () => {
        expect(db.sql(PRE_047)).toBe("t");
        db.sql("CREATE ROLE app_runtime LOGIN CREATEROLE;");
        const before = everything(db);
        const setup = db.sh(loginsSetup("db"));
        expect(setup.status).not.toBe(0);
        expect(setup.output).toContain(
          "The role app_runtime already exists in db with other rights than OpsCrew gives it. Drop or rename it, then deploy again.",
        );
        expect(everything(db)).toBe(before);
        db.sql("DROP ROLE app_runtime;");
      });

      it("refuses a database with event triggers, and a dump of it, before anything changes", () => {
        db.sql(
          "CREATE FUNCTION public.on_ddl() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'; CREATE EVENT TRIGGER on_ddl ON ddl_command_start EXECUTE FUNCTION public.on_ddl();",
        );
        const before = everything(db);
        const setup = db.sh(loginsSetup("db"));
        expect(setup.status).not.toBe(0);
        expect(setup.output).toContain(EVENT_TRIGGERS);
        expect(everything(db)).toBe(before);
        expect(db.sh("pg_dump -U app -Fc -f /tmp/events.dump app").status).toBe(0);
        copyDump(drill, "/tmp/events.dump");
        drill.sql("CREATE TABLE kept (i int); INSERT INTO kept VALUES (1);");
        const load = drill.load(loginsLoad({ host: "db", file: "/tmp/events.dump", setup: true }));
        expect(load.status).not.toBe(0);
        expect(load.output).toContain(EVENT_TRIGGERS);
        expect(drill.sql("SELECT count(*) FROM kept;")).toBe("1");
        expect(drill.sql("SELECT count(*) FROM pg_roles WHERE rolname LIKE 'app\\_%';")).toBe("0");
        db.sql("DROP EVENT TRIGGER on_ddl; DROP FUNCTION public.on_ddl();");
      });

      it("changes nothing when the switch fails part way through the moves", async () => {
        const before = everything(db);
        // Another session holds shop.slots, which the moves reach after the database, the
        // schemas and the earlier tables: the setup's wait for it times out there.
        const holder = "BEGIN; LOCK TABLE shop.slots IN ACCESS SHARE MODE; SELECT pg_sleep(300);";
        docker(["exec", "-d", db.name, "psql", "-X", "-U", "app", "-d", "app", "-c", holder]);
        const held =
          "SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'slots' AND l.granted AND l.pid <> pg_backend_pid();";
        const deadline = Date.now() + 60_000;
        while (db.sql(held) !== "1") {
          if (Date.now() > deadline) throw new Error("The lock was not taken.");
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const setup = db.sh(loginsSetup("db"), { PGOPTIONS: "-c lock_timeout=2s" });
        db.sql(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%pg_sleep(300)%' AND pid <> pg_backend_pid();",
        );
        expect(setup.status).not.toBe(0);
        expect(setup.output).toContain("canceling statement due to lock timeout");
        expect(everything(db)).toBe(before);
      });

      it("moves every owner to the owner login and keeps every row", () => {
        // A dump from before the switch, which a later test loads.
        expect(db.sh("pg_dump -U app -Fc -f /tmp/pre.dump app").status).toBe(0);
        const rows = db.sql(ROW_COUNTS);
        expect(rows).toBe("1000|1000|1000");
        expect(db.checks()).toBe(false);
        const setup = db.sh(loginsSetup("db"));
        expect(setup.output).toBe("");
        expect(setup.status).toBe(0);
        expect(db.checks()).toBe(true);
        expect(db.sql(ROW_COUNTS)).toBe(rows);
        const owners = (list: string) =>
          `SELECT string_agg(DISTINCT owner::regrole::text, ',') FROM (${list}) AS o(owner);`;
        expect(
          db.sql(
            [
              "SELECT datdba::regrole FROM pg_database WHERE datname = 'app';",
              owners("SELECT nspowner FROM pg_namespace WHERE nspname IN ('public', 'shop')"),
              owners(
                "SELECT relowner FROM pg_class WHERE oid IN ('items'::regclass, 'items_id_seq'::regclass, 'shop.orders'::regclass, 'shop.orders_id_seq'::regclass, 'shop.lines'::regclass, 'shop.lines_seq'::regclass, 'shop.order_view'::regclass, 'item_counts'::regclass, 'shop.slots'::regclass)",
              ),
              owners(
                "SELECT proowner FROM pg_proc WHERE oid IN ('shop.total(int)'::regprocedure, 'public.ok(int)'::regprocedure)",
              ),
              owners(
                "SELECT typowner FROM pg_type WHERE oid IN ('shop.status'::regtype, 'shop.span'::regtype, 'shop.span_multirange'::regtype, 'shop.qty'::regtype)",
              ),
              owners(
                [
                  "SELECT collowner FROM pg_collation WHERE oid = 'shop.c1'::regcollation",
                  "SELECT stxowner FROM pg_statistic_ext WHERE stxname = 's1'",
                  "SELECT cfgowner FROM pg_ts_config WHERE oid = 'shop.t1'::regconfig",
                  "SELECT dictowner FROM pg_ts_dict WHERE oid = 'shop.d1'::regdictionary",
                  "SELECT oprowner FROM pg_operator WHERE oid = 'shop.===(int, int)'::regoperator",
                ].join(" UNION ALL "),
              ),
              owners("SELECT lomowner FROM pg_largeobject_metadata"),
              // The extensions' objects stay the superuser's, their own schemas too.
              "SELECT extowner::regrole FROM pg_extension WHERE extname = 'pgcrypto';",
              owners("SELECT proowner FROM pg_proc WHERE proname = 'digest'"),
              "SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'opscrew_test';",
            ].join("\n"),
          ),
        ).toBe([...Array(7).fill("app_owner"), "app", "app", "app"].join("\n"));
        expect(
          db.runtime(
            "SELECT encode(digest('x', 'sha256'), 'hex') = encode(sha256('x'), 'hex'), shop.total(2), (SELECT count(*) FROM shop.order_view), (SELECT n FROM item_counts);",
          ).output,
        ).toBe("t|4|1000|1000\n");
        for (const table of ["items", "shop.orders", "shop.lines"]) dataWork(db, table);
        // The large object made before the switch: the runtime login reads and writes it.
        expect(
          db.runtime(
            [
              `SELECT convert_from(lo_get(${LARGE_OBJECT}), 'UTF8');`,
              `SELECT count(*) FROM (SELECT lo_put(${LARGE_OBJECT}, 0, 'A')) AS put;`,
              `SELECT convert_from(lo_get(${LARGE_OBJECT}), 'UTF8');`,
            ].join("\n"),
          ).output,
        ).toBe("a large object\n1\nA large object\n");
        switched = objects(db);
      });

      it("changes nothing when it runs again", () => {
        const before = everything(db);
        const again = db.sh(loginsSetup("db"));
        expect(again.output).toBe("");
        expect(again.status).toBe(0);
        expect(everything(db)).toBe(before);
        expect(db.checks()).toBe(true);
      });

      const deleteOnLines = "SELECT has_table_privilege('app_runtime', 'shop.lines', 'DELETE');";

      it("keeps a migration's narrowing of the runtime login through the setup", () => {
        expect(db.owner("REVOKE DELETE ON shop.lines FROM app_runtime;").output).toBe("");
        // And the database guide's own example of a right on the database itself.
        expect(db.owner("GRANT TEMPORARY ON DATABASE app TO app_runtime;").output).toBe("");
        expect(db.checks()).toBe(true);
        const again = db.sh(loginsSetup("db"));
        expect(again.status).toBe(0);
        expect(db.sql(deleteOnLines)).toBe("f");
        const refused = db.runtime("DELETE FROM shop.lines WHERE id < 0;");
        expect(refused.output).toContain("permission denied for table lines");
        // Every load below must keep it.
        switched = objects(db);
      });

      /**
       * `file` loaded into `target`: the load passes, and the traps ran during it as the owner
       * login only, which is still no superuser.
       */
      function load(target: Database, file: string, setup: boolean): void {
        const before = trapRuns(target).length;
        const result = target.load(loginsLoad({ host: "db", file, setup }));
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        expect(target.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner';")).toBe("f");
        const runs = trapRuns(target).slice(before);
        expect(runs.length).toBeGreaterThan(0);
        expect(new Set(runs)).toEqual(new Set(["opscrew-trap app_owner app_owner"]));
      }

      /** The checks after a load into `target`: the source's owners and grants, and a new table. */
      function loaded(target: Database): void {
        expect(target.sql(ROW_COUNTS)).toBe("1000|1000|1000");
        expect(objects(target)).toBe(switched);
        expect(target.sql(deleteOnLines)).toBe("f");
        expect(target.sql("SELECT v FROM opscrew_test.settings;")).toBe("v");
        expect(
          target.sql('SELECT (SELECT k FROM public.cfg), (SELECT i FROM public."cfg trap");'),
        ).toBe("x|1");
        expect(target.checks()).toBe(true);
        expect(target.runtime("CREATE TEMPORARY TABLE scratch (i int);").output).toBe("");
        expect(target.owner("CREATE TABLE after_load (id serial, v text);").output).toBe("");
        dataWork(target, "after_load");
        expect(target.owner("DROP TABLE after_load;").output).toBe("");
      }

      it("lets no owner's table pass for an extension's own table in a load", () => {
        // An extension's table `cfg` in public, whose rows the superuser restores, and the owner's
        // `cfg trap`, whose name starts the same and whose CHECK is the trap.
        db.sql("CREATE EXTENSION opscrew_cfg; INSERT INTO public.cfg VALUES ('x');");
        const trap = db.owner(
          'CREATE TABLE public."cfg trap" (i int CHECK (public.ok(i))); INSERT INTO public."cfg trap" VALUES (1);',
        );
        expect(trap.output).toBe("");
        expect(db.checks()).toBe(true);
        // Every load below must keep both, and run the trap as the owner login only.
        switched = objects(db);
      });

      it("keeps the owners and grants when a dump is loaded in place", () => {
        expect(db.sh("pg_dump -U app -Fc -f /tmp/app.dump app").status).toBe(0);
        load(db, "/tmp/app.dump", true);
        loaded(db);
      });

      it("refuses a load without the logins, and drops nothing", () => {
        copyDump(drill, "/tmp/app.dump");
        const result = drill.load(loginsLoad({ host: "db", file: "/tmp/app.dump", setup: false }));
        expect(result.status).not.toBe(0);
        expect(result.output).toContain(
          "PostgreSQL db has no logins app_owner and app_runtime, so OpsCrew loaded nothing into it.",
        );
        expect(drill.sql("SELECT count(*) FROM kept;")).toBe("1");
        expect(drill.sql("SELECT count(*) FROM pg_roles WHERE rolname LIKE 'app\\_%';")).toBe("0");
      });

      it("keeps them in a drill's copy with its own passwords", () => {
        load(drill, "/tmp/app.dump", true);
        loaded(drill);
      });

      it("keeps them on a move's new side, whose deploy made the logins", () => {
        expect(move.sh(loginsSetup("db")).status).toBe(0);
        copyDump(move, "/tmp/app.dump");
        load(move, "/tmp/app.dump", false);
        loaded(move);
      });

      it("loads a dump from before the switch with the logins", () => {
        copyDump(pre, "/tmp/pre.dump");
        load(pre, "/tmp/pre.dump", true);
        expect(pre.sql(ROW_COUNTS)).toBe("1000|1000|1000");
        expect(pre.checks()).toBe(true);
        expect(pre.sql("SELECT has_database_privilege('public', 'app', 'CONNECT');")).toBe("t");
        const owner = (table: string) =>
          `SELECT relowner::regrole FROM pg_class WHERE oid = '${table}'::regclass;`;
        for (const table of ["items", "shop.orders", "shop.lines", "shop.slots"]) {
          expect(pre.sql(owner(table))).toBe("app_owner");
        }
        for (const table of ["items", "shop.orders", "shop.lines"]) dataWork(pre, table);
        expect(pre.runtime(`SELECT convert_from(lo_get(${LARGE_OBJECT}), 'UTF8');`).output).toBe(
          "a large object\n",
        );
        expect(
          pre.sql(
            "SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'opscrew_test'; SELECT v FROM opscrew_test.settings;",
          ),
        ).toBe("app\nv");
      });
    });

    describe("objects the runtime login made", { timeout: HOOK_MS }, () => {
      const db = new Database(image, `${version}-own`);
      const copy = new Database(image, `${version}-own-copy`);
      const move = new Database(image, `${version}-own-move`);
      /** The source's owners and rights, which every load must give back. */
      let before = "";

      /** `file`, copied from the source's container into `target`'s. */
      function copyDump(target: Database, file: string): void {
        const dump = spawnSync("docker", ["exec", db.name, "cat", file], { env: dockerEnv() });
        expect(dump.status).toBe(0);
        const put = spawnSync("docker", ["exec", "-i", target.name, "sh", "-c", `cat > ${file}`], {
          env: dockerEnv(),
          input: dump.stdout,
        });
        expect(put.status).toBe(0);
      }

      /** A finished load of the source's dump into `target`: everything as it was, and usable. */
      function same(target: Database, result: Result): void {
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        expect(owned(target)).toBe(before);
        expect(target.checks()).toBe(true);
        lentNothing(target);
        runtimeWork(target);
        expect(target.owner("SELECT n FROM plain_count;").output).toBe("2\n");
        expect(target.sql("SELECT datconnlimit FROM pg_database WHERE datname = 'app';")).toBe(
          "-1",
        );
        // No name ran as a command, and no function of the app's ran as the superuser.
        expect(target.sh("test ! -e /tmp/opscrew-name").status).toBe(0);
        expect(target.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_runtime';")).toBe(
          "f",
        );
        const sessions = trapRuns(target).map((run) => run.split(" ").at(-1));
        expect(sessions.length).toBeGreaterThan(0);
        expect(sessions).not.toContain("app");
        ownRightsOnly(target);
        expect(new Set(trapRuns(target, "opscrew-create "))).toEqual(new Set(["opscrew-create f"]));
      }

      beforeAll(async () => {
        await Promise.all([db.start(), copy.start(), move.start()]);
        expect(db.sh(loginsSetup("db")).output).toBe("");
        expect(move.sh(loginsSetup("db")).output).toBe("");
        expect(db.owner(OWNER_SIDE).output).toBe("");
        expect(db.runtime(RUNTIME_SIDE).output).toBe("7\nt\n");
        // PostgreSQL gives a range type's constructors to the superuser: the next deploy moves them.
        expect(db.sh(loginsSetup("db")).output).toBe("");
        expect(db.checks()).toBe(true);
        runtimeWork(db);
        before = owned(db);
        expect(db.sh("pg_dump -U app -Fc -f /tmp/own.dump app").status).toBe(0);
        copyDump(copy, "/tmp/own.dump");
        copyDump(move, "/tmp/own.dump");
      }, HOOK_MS);

      it("come back with their owner in place", () => {
        same(db, db.load(loginsLoad({ host: "db", file: "/tmp/own.dump", setup: true })));
      });

      it("come back in a copy whose logins the load makes, stopping at the first error", () => {
        same(
          copy,
          copy.load(loginsLoad({ host: "db", file: "/tmp/own.dump", setup: true, strict: true })),
        );
      });

      it("come back on a new side whose deploy made the logins", () => {
        same(move, move.load(loginsLoad({ host: "db", file: "/tmp/own.dump", setup: false })));
      });

      it("come back from a dump that is only on standard input", () => {
        const dump = spawnSync("docker", ["exec", db.name, "cat", "/tmp/own.dump"], {
          env: dockerEnv(),
        });
        expect(dump.status).toBe(0);
        const script = loginsLoad({ host: "db", file: "/dev/stdin", setup: true });
        const load = spawnSync(
          "docker",
          [
            "exec",
            "-i",
            copy.name,
            "sh",
            "-c",
            `export PGPASSWORD="$POSTGRES_PASSWORD" && ${script}`,
          ],
          { env: dockerEnv(), input: dump.stdout },
        );
        same(copy, {
          status: load.status,
          stdout: `${load.stdout}`,
          output: `${load.stdout}${load.stderr}`,
        });
      });

      it("come back beside a table the superuser made, which goes to the owner login", () => {
        db.sql(
          "CREATE TABLE by_hand (id serial, v text); INSERT INTO by_hand (v) VALUES ('h'); CREATE TABLE boss.by_hand (i int);",
        );
        expect(db.sh("pg_dump -U app -Fc -f /tmp/hand.dump app").status).toBe(0);
        copyDump(copy, "/tmp/hand.dump");
        const result = copy.load(loginsLoad({ host: "db", file: "/tmp/hand.dump", setup: true }));
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        const owner = "SELECT relowner::regrole FROM pg_class WHERE relname = 'by_hand';";
        expect(copy.sql(owner)).toBe("app_owner\napp_owner");
        expect(copy.sql("SELECT v FROM by_hand;")).toBe("h");
        copy.sql("DROP TABLE by_hand; DROP TABLE boss.by_hand;");
        db.sql("DROP TABLE by_hand; DROP TABLE boss.by_hand;");
        same(copy, result);
      });

      it("leave out a right on the database of a login the copy lacks, and say so", () => {
        // `kept` is in the copy too: the other's missing login doesn't cost it its right.
        db.sql(
          "CREATE ROLE reader LOGIN; CREATE ROLE kept LOGIN; GRANT CONNECT ON DATABASE app TO reader; GRANT CONNECT ON DATABASE app TO kept;",
        );
        copy.sql("CREATE ROLE kept LOGIN;", "postgres");
        const connects = (login: string) =>
          `SELECT datacl::text LIKE '%${login}=c/app_owner%' FROM pg_database WHERE datname = 'app';`;
        expect(db.sh("pg_dump -U app -Fc -f /tmp/reader.dump app").status).toBe(0);
        copyDump(copy, "/tmp/reader.dump");
        const result = copy.load(loginsLoad({ host: "db", file: "/tmp/reader.dump", setup: true }));
        expect(result.output).toContain("rights on the database itself");
        expect(loginsLoadNotes(result.output)).toEqual([result.output.trim()]);
        expect(copy.sql(connects("kept"))).toBe("t");
        copy.sql("REVOKE CONNECT ON DATABASE app FROM kept; DROP ROLE kept;");
        same(copy, { ...result, output: "" });
        // Where the login is, it keeps its right.
        const again = db.load(loginsLoad({ host: "db", file: "/tmp/reader.dump", setup: true }));
        expect(again.output).toBe("");
        for (const login of ["reader", "kept"]) {
          expect(db.sql(connects(login))).toBe("t");
          db.sql(`REVOKE CONNECT ON DATABASE app FROM ${login}; DROP ROLE ${login};`);
        }
      });

      it("leave no function of theirs with the owner login when a load fails late, and load again", () => {
        // An index whose function fails only now: the load stops after the tables and their rows.
        const broken = db.runtime(
          [
            "CREATE FUNCTION boss.breaks(i int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT i';",
            "CREATE TABLE boss.broken (i int);",
            "INSERT INTO boss.broken VALUES (1);",
            "CREATE INDEX broken_i ON boss.broken (boss.breaks(i));",
            "CREATE OR REPLACE FUNCTION boss.breaks(i int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $f$ BEGIN RAISE EXCEPTION 'breaks now'; END $f$;",
          ].join("\n"),
        );
        expect(broken.output).toBe("");
        expect(db.sh("pg_dump -U app -Fc -f /tmp/broken.dump app").status).toBe(0);
        copyDump(copy, "/tmp/broken.dump");
        const failed = copy.load(loginsLoad({ host: "db", file: "/tmp/broken.dump", setup: true }));
        expect(failed.status).not.toBe(0);
        expect(failed.output).toContain("breaks now");
        // What came before the runtime login's rows stays, the owner login's own function with it. A
        // range type's constructors are PostgreSQL's own code: only a load that ends moves them.
        const owners =
          "SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.proowner = 'app_owner'::regrole AND l.lanname <> 'internal' ORDER BY 1;";
        expect(copy.sql(owners)).toBe(db.sql(owners));
        lentNothing(copy);
        same(copy, copy.load(loginsLoad({ host: "db", file: "/tmp/own.dump", setup: true })));
      });

      it("load again after a load that was cut off before it took its loan back", () => {
        copy.sql(
          "ALTER ROLE app_owner INHERIT; GRANT app_runtime TO app_owner; CREATE ROLE app_runtime_load LOGIN IN ROLE app_runtime; GRANT CONNECT ON DATABASE app TO app_runtime_load;",
        );
        // A function that ran as the load's login may have made these in other databases.
        for (const database of ["postgres", "template1"]) {
          copy.sql("SET ROLE app_runtime_load; SELECT lo_create(4712);", database);
        }
        // A deploy before that says what to do, and changes nothing.
        const roles = "SELECT * FROM pg_roles ORDER BY 1; SELECT * FROM pg_auth_members;";
        const left = copy.sql(roles);
        const setup = copy.sh(loginsSetup("db"));
        expect(setup.status).not.toBe(0);
        expect(setup.output).toContain(
          "A restore of PostgreSQL db was cut off before it ended, so its data may be incomplete. Run the restore again, then deploy again.",
        );
        expect(copy.sql(roles)).toBe(left);
        // A login that also has another right isn't what a load left.
        copy.sql("ALTER ROLE app_owner CREATEDB;");
        expect(copy.sh(loginsSetup("db")).output).toContain("The role app_owner already exists");
        copy.sql("ALTER ROLE app_owner NOCREATEDB;");
        same(copy, copy.load(loginsLoad({ host: "db", file: "/tmp/own.dump", setup: true })));
      });

      it("of a database an earlier version restored are listed by the guide's queries, to give back", () => {
        expect(GUIDE_LISTS[0]?.trim()).toBe("SET search_path = pg_catalog;");
        expect(GUIDE_LISTS).toHaveLength(4);
        const listed = () => copy.sql(GUIDE_LISTS.join("\n"));
        expect(listed()).toBe("");
        copy.sql(
          "ALTER TABLE job OWNER TO app_owner; ALTER SEQUENCE boss.numbers OWNER TO app_owner; ALTER LARGE OBJECT 4711 OWNER TO app_owner;",
        );
        // With the schema, so that each name works as it is printed.
        expect(listed()).toBe("public.job\nboss.numbers\n4711");
        copy.sql(
          "SET search_path = pg_catalog; ALTER TABLE public.job OWNER TO app_runtime; ALTER SEQUENCE boss.numbers OWNER TO app_runtime; ALTER LARGE OBJECT 4711 OWNER TO app_runtime;",
        );
        expect(listed()).toBe("");
        runtimeWork(copy);
      });
    });

    describe("settings on the database", { timeout: HOOK_MS }, () => {
      const db = new Database(image, `${version}-set`);
      const copy = new Database(image, `${version}-set-copy`);
      const part = {
        name: "db",
        kind: "postgres",
        file: "db.dump",
        online: true,
        logins: true,
      } as const;
      const count = databaseCount(part);

      /** Dumps the source as a snapshot does, and copies the file into the copy's container. */
      function dump(from: Database, file: string, env = ""): void {
        expect(from.load(`${env}${onlineCopy(part, file)}`).output).toBe("");
        if (from !== db) return;
        const read = spawnSync("docker", ["exec", db.name, "cat", file], {
          env: dockerEnv(),
          maxBuffer: 64 * 1024 * 1024,
        });
        const put = spawnSync("docker", ["exec", "-i", copy.name, "sh", "-c", `cat > ${file}`], {
          env: dockerEnv(),
          input: read.stdout,
        });
        expect([read.status, put.status]).toEqual([0, 0]);
      }

      beforeAll(async () => {
        await Promise.all([db.start(), copy.start()]);
        expect(db.sh(loginsSetup("db")).output).toBe("");
        expect(db.owner("CREATE TABLE t (id serial, v text);").output).toBe("");
      }, HOOK_MS);

      it("come back with the rights of the login that may make them", () => {
        expect(db.owner(OWNER_SETTINGS.join("\n")).output).toBe("");
        // One session: the next one already has them. PostgreSQL notes that the name is a long one.
        const made = db.runtime(
          ["SET client_min_messages = warning;", ...RUNTIME_SETTINGS].join("\n"),
        );
        expect(made.output).toBe("");
        const before = settings(db);
        expect(before.split("\n")).toHaveLength(
          OWNER_SETTINGS.length + RUNTIME_SETTINGS.length + ODD_VALUE.split("\n").length - 1,
        );
        expect(before.endsWith("\n40")).toBe(true);
        dump(db, "/tmp/set.dump");
        for (const [target, setup] of [
          [db, true],
          [copy, true],
          // Again over what the last load gave back, with the logins there already.
          [copy, false],
        ] as const) {
          const result = target.load(loginsLoad({ host: "db", file: "/tmp/set.dump", setup }));
          expect(result.output).toBe("");
          expect(result.status).toBe(0);
          expect(settings(target)).toBe(before);
          expect(target.checks()).toBe(true);
          lentNothing(target);
          // No value ran as a command.
          expect(target.sh("test ! -e /tmp/opscrew-setting").status).toBe(0);
          expect(target.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_runtime';")).toBe(
            "f",
          );
        }
      });

      it("of the runtime login's change no other login's sessions", () => {
        const read =
          "SELECT current_user, current_setting('search_path'), current_setting('statement_timeout'), current_setting('default_transaction_read_only'), current_setting('application_name');";
        const own = `public, "it's odd", shop|9min|off|psql`;
        expect(copy.sql(read)).toBe(`app|${own}`);
        expect(copy.owner(read).output).toBe(`app_owner|${own}\n`);
        // The next snapshot, the setup and a load of that snapshot.
        const before = settings(copy);
        dump(copy, "/tmp/next.dump");
        expect(copy.sh(loginsSetup("db")).output).toBe("");
        const again = copy.load(loginsLoad({ host: "db", file: "/tmp/next.dump", setup: true }));
        expect(again.output).toBe("");
        expect(again.status).toBe(0);
        expect(settings(copy)).toBe(before);
      });

      it("that only the superuser may make, or of another login, are left out and named", () => {
        const before = settings(db);
        db.sql(`CREATE ROLE reader LOGIN;\n${OTHER_SETTINGS.join("\n")}`);
        dump(db, "/tmp/other.dump");
        for (const target of [db, copy]) {
          const result = target.load(
            loginsLoad({ host: "db", file: "/tmp/other.dump", setup: true, strict: true }),
          );
          expect(result.status, result.output).toBe(0);
          expect(settings(target)).toBe(before);
          const said = LEFT_OUT.exec(result.output)?.[1]?.split(", ") ?? [];
          expect(new Set(said)).toEqual(
            new Set([
              "session_replication_role (every login)",
              "app.tenant (every login)",
              "log_min_messages (app_runtime)",
              "work_mem (another login)",
            ]),
          );
          // One line, and never a value.
          expect(result.output.trim().split("\n")).toHaveLength(1);
          expect(result.output).not.toContain("opscrew-value");
          expect(loginsLoadNotes(result.output)).toEqual([result.output.trim()]);
          lentNothing(target);
        }
        db.sql("DROP ROLE reader;");
      });

      it("that every login gets leave the drill's count and the next snapshot working", () => {
        const made = db.owner(
          [
            "CREATE SCHEMA mine;",
            "CREATE FUNCTION mine.next(i int) RETURNS int LANGUAGE plpgsql AS $f$ BEGIN RAISE LOG 'opscrew-trap % %', current_user, session_user; RETURN i + 1; END $f$;",
            "CREATE AGGREGATE mine.count(*) (SFUNC = mine.next, STYPE = int, INITCOND = '0');",
            "ALTER DATABASE app SET search_path = mine, pg_catalog;",
            "ALTER DATABASE app SET default_transaction_read_only = on;",
            "ALTER DATABASE app SET statement_timeout = '1ms';",
            "ALTER DATABASE app CONNECTION LIMIT 1;",
          ].join("\n"),
        );
        expect(made.output).toBe("");
        const before = settings(db);
        expect(before.endsWith("\n1")).toBe(true);
        dump(db, "/tmp/strict.dump");
        for (const file of ["/tmp/strict.dump", "/tmp/strict-next.dump"]) {
          const result = copy.load(loginsLoad({ host: "db", file, setup: true }));
          expect(result.output).toBe("");
          expect(result.status).toBe(0);
          expect(settings(copy)).toBe(before);
          const counted = copy.sh(count ?? "false");
          expect(counted.output).toBe("1\n");
          expect(counted.status).toBe(0);
          expect(trapRuns(copy)).toEqual([]);
          dump(copy, "/tmp/strict-next.dump");
          // The next deploy's check, setup and extensions.
          expect(copy.checks()).toBe(true);
          expect(copy.sh(loginsSetup("db"))).toMatchObject({ output: "", status: 0 });
        }
        expect(copy.sh(extensionsSetup("db", ["pg_trgm"]))).toMatchObject({
          output: "",
          status: 0,
        });
      });

      it("of a role and of time limits stop none of OpsCrew's sessions", async () => {
        const limits = [
          "ALTER DATABASE app SET role = 'app_owner';",
          "ALTER DATABASE app SET lock_timeout = '1s';",
          ...(version === "16" ? [] : ["ALTER DATABASE app SET transaction_timeout = '2s';"]),
        ];
        const made = db.owner(
          ["BEGIN READ WRITE;", "SET LOCAL statement_timeout = 0;", ...limits, "COMMIT;"].join(
            "\n",
          ),
        );
        expect(made.output).toBe("");
        const before = settings(db);
        dump(db, "/tmp/role.dump");
        const result = copy.load(loginsLoad({ host: "db", file: "/tmp/role.dump", setup: true }));
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        expect(settings(copy)).toBe(before);
        const counted = copy.sh(count ?? "false");
        expect(counted.output).toBe("1\n");
        // A table the setup has to move, locked for longer than both limits.
        const free = {
          PGOPTIONS:
            "-c role=none -c default_transaction_read_only=off -c statement_timeout=0 -c lock_timeout=0",
        };
        const psql = "psql -X -q -v ON_ERROR_STOP=1 -U app -d app";
        expect(copy.sh(`${psql} -c 'CREATE TABLE public.late (i int)'`, free).output).toBe("");
        expect(copy.checks()).toBe(false);
        const hold = [
          ...(version === "16" ? [] : ["SET transaction_timeout = 0;"]),
          "BEGIN; LOCK TABLE public.late; SELECT pg_catalog.pg_sleep(5); COMMIT;",
        ];
        docker(
          ["exec", "-d", ...names(free), copy.name, ...psql.split(" ")].concat(
            hold.flatMap((sql) => ["-c", sql]),
          ),
          { env: dockerEnv(free) },
        );
        const held =
          "SELECT count(*) FROM pg_locks WHERE locktype = 'relation' AND relation >= 16384 AND mode = 'AccessExclusiveLock' AND granted;";
        const deadline = Date.now() + 4_000;
        while (copy.sql(held, "postgres") !== "1") {
          if (Date.now() > deadline) throw new Error("The lock was not taken.");
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(copy.sh(loginsSetup("db"))).toMatchObject({ output: "", status: 0 });
        expect(copy.checks()).toBe(true);
        const next = fakeSecret("generic-password", `${copy.name}-next`);
        for (const login of [POSTGRES_OWNER, POSTGRES_RUNTIME] as const) {
          const turned = copy.sh(loginPassword(login), { OPSCREW_NEW: next });
          expect(turned).toMatchObject({ output: "", status: 0 });
          expect(copy.as(login, next, "SELECT session_user;").stdout).toBe(login);
        }
        for (const [login, password] of [
          [POSTGRES_OWNER, copy.passwords.owner],
          [POSTGRES_RUNTIME, copy.passwords.runtime],
        ] as const) {
          expect(copy.sh(loginPassword(login), { OPSCREW_NEW: password }).status).toBe(0);
        }
        expect(copy.sh(extensionsSetup("db", ["pgcrypto"]))).toMatchObject({
          output: "",
          status: 0,
        });
        dump(copy, "/tmp/role-next.dump");
        db.sql(
          `ALTER DATABASE app RESET role; ALTER DATABASE app RESET lock_timeout;${version === "16" ? "" : " ALTER DATABASE app RESET transaction_timeout;"}`,
          "postgres",
        );
      });

      it("tell a deploy that a load was cut off, wherever it stopped", () => {
        dump(db, "/tmp/cut.dump");
        const script = loginsLoad({ host: "db", file: "/tmp/cut.dump", setup: true });
        const limit = "SELECT datconnlimit FROM pg_database WHERE datname = 'app';";
        const refused = () => {
          expect(copy.checks()).toBe(false);
          const left = copy.sql(limit, "postgres");
          const setup = copy.sh(loginsSetup("db"));
          expect(setup.status).not.toBe(0);
          expect(setup.output).toContain(
            "A restore of PostgreSQL db was cut off before it ended, so its data may be incomplete. Run the restore again, then deploy again.",
          );
          expect(copy.sql(limit, "postgres")).toBe(left);
        };
        // Before the owner login's part of a load, and right before its end.
        copy.sql("ALTER DATABASE app CONNECTION LIMIT 0;", "postgres");
        refused();
        // In that part: the login doesn't get in, so the load stops there.
        const wrong = copy.load(`export ${OWNER_PASSWORD_ENV}=wrong && ${script}`);
        expect(wrong.status).not.toBe(0);
        expect(wrong.output).toContain("password authentication failed");
        refused();
        const result = copy.load(script);
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        expect(settings(copy)).toBe(settings(db));
        expect(copy.checks()).toBe(true);
        expect(copy.sh(loginsSetup("db"))).toMatchObject({ output: "", status: 0 });
      });

      it("come back from a dump that writes its text another way", () => {
        // Both change what a backslash and a byte in the dump's text mean.
        expect(
          db.owner(
            "BEGIN READ WRITE; ALTER DATABASE app SET standard_conforming_strings = off; COMMIT;",
          ).output,
        ).toBe("");
        const before = settings(db);
        dump(db, "/tmp/text.dump", "export PGCLIENTENCODING=LATIN1 && ");
        const text = db.sh("pg_restore -C -f - /tmp/text.dump | head -n 40").output;
        expect(text).toContain("SET client_encoding = 'LATIN1';");
        expect(text).toContain("SET standard_conforming_strings = off;");
        const result = copy.load(loginsLoad({ host: "db", file: "/tmp/text.dump", setup: true }));
        expect(result.output).toBe("");
        expect(result.status).toBe(0);
        expect(settings(copy)).toBe(before);
      });

      it("leave out a connection limit of 0, which would keep the app out", () => {
        db.sql("ALTER DATABASE app CONNECTION LIMIT 0;", "postgres");
        dump(db, "/tmp/zero.dump");
        const result = copy.load(loginsLoad({ host: "db", file: "/tmp/zero.dump", setup: true }));
        expect(result.status, result.output).toBe(0);
        expect(loginsLoadNotes(result.output)).toEqual([result.output.trim()]);
        expect(result.output).toContain("the connection limit of 0");
        expect(
          copy.sql("SELECT datconnlimit FROM pg_database WHERE datname = 'app';", "postgres"),
        ).toBe("-1");
        db.sql("ALTER DATABASE app CONNECTION LIMIT -1;", "postgres");
      });

      it("of several megabytes don't hold a load up", () => {
        const text = `it''s "a" b\\c d ' " `;
        const long = (login: string, value: string) =>
          `BEGIN READ WRITE; SET LOCAL statement_timeout = 0; SET LOCAL client_min_messages = warning; DO $$ BEGIN EXECUTE format('ALTER ROLE ${login} IN DATABASE app SET application_name = %L', repeat(${escaped(value)}, 250000)); END $$; COMMIT;`;
        // One on many lines, and one on a single line. PostgreSQL notes at the login that the name
        // it has so far is a long one.
        expect(db.runtime(long("app_runtime", `${text}\n`)).status).toBe(0);
        expect(db.owner(long("app_owner", text)).status).toBe(0);
        const sums = (target: Database) =>
          target.sql(
            "SELECT setrole::regrole, length(c), md5(c) FROM pg_db_role_setting, unnest(setconfig) c WHERE length(c) > 1000000 ORDER BY 1;",
            "postgres",
          );
        const before = sums(db);
        expect(before.split("\n")).toHaveLength(2);
        dump(db, "/tmp/long.dump");
        const from = Date.now();
        const script = loginsLoad({ host: "db", file: "/tmp/long.dump", setup: true });
        const result = copy.load(script, 180_000);
        const took = Date.now() - from;
        console.warn(`[iac-templates] a load with two 5 MB settings took ${took} ms`);
        expect(loginsLoadNotes(result.output)).toEqual([]);
        expect(result.status, result.output).toBe(0);
        expect(sums(copy)).toBe(before);
        expect(took).toBeLessThan(60_000);
      });
    });

    describe("an extension's setup beside open transactions", { timeout: HOOK_MS }, () => {
      const db = new Database(image, `${version}-open`);
      const setup = () => db.sh(extensionsSetup("db", ["citext"], { guardEventTriggers: true }));
      const made = () => db.sql("SELECT count(*) FROM pg_extension WHERE extname = 'citext';");
      const LOWER =
        "CREATE FUNCTION public.lower(character varying) RETURNS text LANGUAGE sql AS 'SELECT $1::text';";

      const WRITE = "INSERT INTO written VALUES (1);";
      /** One short write after the other, each in a transaction of its own, for five minutes. */
      const WRITES =
        "DO $$ BEGIN FOR i IN 1..3000 LOOP INSERT INTO written VALUES (i); PERFORM pg_sleep(0.1); COMMIT; END LOOP; END $$;";

      /** Starts `sql` in a session of `login`'s, and waits until it has written something and sleeps. */
      async function start(login: string, sql: string): Promise<void> {
        docker(["exec", "-d", db.name, "psql", "-X", "-U", login, "-d", "app", "-c", sql]);
        const asleep = `SELECT count(*) > 0 FROM pg_stat_activity WHERE usename = '${login}' AND query = $held$${sql}$held$ AND backend_xid IS NOT NULL AND wait_event = 'PgSleep';`;
        const deadline = Date.now() + 60_000;
        while (db.sql(asleep) !== "t") {
          if (Date.now() > deadline) throw new Error(`The transaction of ${login} did not start.`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      /** `sql` in a transaction of `login`'s that then stays open for `seconds`, and commits. */
      const open = (login: string, sql: string, seconds: number) =>
        start(login, `BEGIN; ${sql} SELECT pg_sleep(${seconds}); COMMIT;`);
      const end = () =>
        db.sql(
          "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = 'app' AND backend_type = 'client backend' AND pid <> pg_backend_pid();",
        );

      beforeAll(async () => {
        await db.start();
        // For a prepared transaction, which PostgreSQL has none of by default.
        db.sql("ALTER SYSTEM SET max_prepared_transactions = 2;");
        docker(["restart", db.name]);
        const deadline = Date.now() + 60_000;
        while (attempt(["exec", db.name, "pg_isready", "-q", "-h", "127.0.0.1"]).status !== 0) {
          if (Date.now() > deadline) throw new Error(`${db.name} did not start again.`);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(db.sh(loginsSetup("db")).output).toBe("");
        expect(db.owner("CREATE TABLE written (i int);").output).toBe("");
      }, HOOK_MS);

      it.each([
        [POSTGRES_OWNER, LOWER],
        [POSTGRES_RUNTIME, WRITE],
      ])("refuses while one of %s's stays open, and names it", async (login, sql) => {
        await open(login, sql, 300);
        const from = Date.now();
        const refused = setup();
        expect(Date.now() - from).toBeGreaterThan(29_000);
        end();
        expect(refused.status).not.toBe(0);
        expect(refused.output).toContain("still has a transaction open after 30 seconds");
        expect(refused.output).toMatch(new RegExp(`Open: session \\d+ of ${login}$`, "m"));
        expect(made()).toBe("0");
      });

      it("finds what the owner's made when it ends during the wait", async () => {
        await open(POSTGRES_OWNER, LOWER, 8);
        const refused = setup();
        expect(refused.status).not.toBe(0);
        expect(refused.output).toMatch(/named like PostgreSQL's own\. .* Their names: lower$/m);
        expect(made()).toBe("0");
        expect(db.owner("DROP FUNCTION public.lower(character varying);").output).toBe("");
      });

      it("refuses beside a prepared one", () => {
        expect(db.owner(`BEGIN; ${LOWER} PREPARE TRANSACTION 'left';`).output).toBe("");
        const refused = setup();
        db.sql("ROLLBACK PREPARED 'left';");
        expect(refused.status).not.toBe(0);
        expect(refused.output).toMatch(/Open: a prepared transaction of app_owner$/m);
        expect(made()).toBe("0");
      });

      it("changes nothing in a database without the schema public", () => {
        db.sql("ALTER SCHEMA public RENAME TO other;");
        const refused = setup();
        db.sql("ALTER SCHEMA other RENAME TO public;");
        expect(refused.status).not.toBe(0);
        expect(refused.output).toContain('schema "public" does not exist');
        expect(made()).toBe("0");
      });

      it("waits for the app's write that was open, and for none it starts later", async () => {
        await start(POSTGRES_RUNTIME, WRITES);
        await open(POSTGRES_RUNTIME, WRITE, 8);
        const from = Date.now();
        const done = setup();
        const took = Date.now() - from;
        end();
        expect(done).toMatchObject({ output: "", status: 0 });
        expect(took).toBeGreaterThan(3_000);
        expect(took).toBeLessThan(25_000);
        expect(made()).toBe("1");
        db.sql("DROP EXTENSION citext;");
      });

      it("doesn't wait for a superuser's", async () => {
        await open("app", WRITE, 300);
        const from = Date.now();
        const done = setup();
        const took = Date.now() - from;
        end();
        expect(done).toMatchObject({ output: "", status: 0 });
        expect(took).toBeLessThan(20_000);
        expect(made()).toBe("1");
      });
    });

    describe("PostgreSQL's names, made a second time by the owner", { timeout: HOOK_MS }, () => {
      const db = new Database(image, `${version}-names`);
      /** The sessions that used one of them with the superuser's rights. */
      const used = () =>
        ownNamesUsed(attempt(["logs", db.name]).output).filter((run) => run.startsWith("app "));

      beforeAll(async () => {
        await db.start();
        expect(db.sh(loginsSetup("db")).output).toBe("");
        expect(db.owner(OWNER_SIDE).output).toBe("");
        expect(db.runtime(RUNTIME_SIDE).output).toBe("7\nt\n");
        expect(db.sh(loginsSetup("db")).output).toBe("");
      }, HOOK_MS);

      it("are used by none of the deploy's, a snapshot's or a load's sessions", () => {
        for (const sql of [OWN_NAMES_IN_PUBLIC, OWN_NAMES_FIRST]) {
          expect(db.owner(sql).output).toBe("");
        }
        const works = (script: string, env: Record<string, string> = {}) => {
          const result = db.sh(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${script}`, env);
          expect({ status: result.status, output: result.output }).toEqual({
            status: 0,
            output: expect.not.stringContaining("ERROR"),
          });
        };
        works(loginsSetup("db"));
        works(loginsCheck());
        works(extensionsSetup("db", ["pgcrypto"]));
        // With separate logins, a further extension is not made beside those names.
        for (const script of [
          extensionsSetup("db", ["citext"], { guardEventTriggers: true }),
          extensionsUpdate("db", ["pgcrypto"], { guardEventTriggers: true }),
        ]) {
          const beside = db.sh(script);
          expect(beside.status).not.toBe(0);
          expect(beside.output).toContain(
            "functions or operators in the schema public that are named like PostgreSQL's own. ",
          );
        }
        const citext = "SELECT count(*) FROM pg_extension WHERE extname = 'citext';";
        expect(db.sql(`SET search_path = pg_catalog; ${citext}`)).toBe("0");
        works(extensionsCheck(["pgcrypto"]));
        works(extensionsUpdate("db", ["pgcrypto"]));
        works(extensionsUpdateCheck(["pgcrypto"]));
        for (const login of [POSTGRES_OWNER, POSTGRES_RUNTIME] as const) {
          const password = login === POSTGRES_OWNER ? db.passwords.owner : db.passwords.runtime;
          works(loginPassword(login), { OPSCREW_NEW: password });
        }
        for (const rotation of serviceSpec("postgres").rotation.secrets) {
          for (const step of rotation.begin({} as never)) {
            works((step as readonly string[]).at(-1) ?? "false", {
              OPSCREW_NEW: db.passwords.superuser,
            });
          }
        }
        const standby = replicatorSetup({ name: "db" } as PlanService);
        const replicator = fakeSecret("generic-password", `${db.name}-replicator`);
        for (const step of [standby.run, standby.check]) {
          works(step.at(-1) ?? "false", { [REPLICATOR_PASSWORD_ENV]: replicator });
        }
        const part = { name: "db", kind: "postgres", file: "db.dump", online: true, logins: true };
        works(databaseCount(part as never) ?? "false");
        works(onlineCopy(part as never, "/tmp/names.dump") ?? "false");
        works(loginsLoad({ host: "db", file: "/tmp/names.dump", setup: true }));
        works(loginsCheck());
        expect(used()).toEqual([]);
        // The same names in a session without the fixed settings, so that the log would show them.
        db.sql("SELECT pg_is_in_recovery();");
        expect(used()).toEqual(["app app"]);
      });

      it("change nothing in whose rights a load runs, nor in what it leaves", () => {
        const load = loginsLoad({ host: "db", file: "/tmp/names.dump", setup: true });
        const before = owned(db);
        ownRightsOnly(db);
        lentNothing(db);
        // A load that fails, and one after a load that was cut off: the login made for it is gone.
        const failed = db.load(`export ${OWNER_PASSWORD_ENV}=wrong && ${load}`);
        expect(failed.output).toContain("password authentication failed");
        lentNothing(db);
        db.sql("CREATE ROLE app_runtime_load LOGIN IN ROLE app_runtime;", "postgres");
        expect(db.load(load)).toMatchObject({ output: "", status: 0 });
        lentNothing(db);
        expect(owned(db)).toBe(before);
        ownRightsOnly(db);
      });
    });
  },
);
