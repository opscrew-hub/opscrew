/**
 * Real Docker tests for PostgreSQL extensions (feature 045):
 * 1. Fresh `pgvector/pgvector:0.8.7-pg17-trixie` with `logins: separate` + `vector` & `pg_trgm`:
 *    superuser setup before `loginsSetup` and migrations, `app_owner` creates vector(3) table +
 *    HNSW/trgm indexes, `app_runtime` inserts & queries `<->`, and `pg_dump` + `loginsLoad`
 *    restores cleanly while `app_owner` stays non-superuser.
 * 2. `postgis/postgis:17-3.7-alpine` with `logins: separate` + `postgis` & `postgis_raster`:
 *    geometry data and `spatial_ref_sys` are preserved across in-place restore, drill
 *    (`setup: true`), and move (`setup: false`), while `app_owner` remains non-superuser and
 *    `app_runtime` queries geometry & `spatial_ref_sys`. Also verifies that 047's `loginsSetup`
 *    keeps superuser ownership on an extension-created schema (e.g. `topology` from
 *    `postgis_topology`, whose `pg_depend` entry has `deptype = 'n'`).
 * 3. T4508's candidate volume: an Alpine `postgres:17` source on a named volume with separate
 *    logins and populated, indexed non-ASCII rows, a sequence, an identity and constraints, dumped
 *    and loaded with `loginsLoad({ extensions: ["vector"] })` into a new named volume on the
 *    Debian pgvector image, which keeps vector, the rows, owners and grants; the same load refuses
 *    the source's own image (no vector) before dropping anything, and the source volume restarts
 *    unchanged. The restore's install refuses the owner's `public` and changes no extension, and a
 *    dump the source took with its single login, before the split, loads into a candidate with
 *    separate logins the same way.
 *
 * Runs only with OPSCREW_DOCKER_TESTS=1. Removes every container and volume it creates in afterAll.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import {
  extensionsCheck,
  extensionsInstall,
  extensionsSetup,
  extensionsUpdate,
  extensionsUpdateCheck,
} from "./postgres-extensions";
import {
  loginsCheck,
  loginsLoad,
  loginsSetup,
  OWNER_PASSWORD_ENV,
  POSTGRES_OWNER,
  POSTGRES_RUNTIME,
  type PostgresLogin,
  RUNTIME_PASSWORD_ENV,
} from "./postgres-logins";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping PostgreSQL extensions on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const started: string[] = [];
const volumes: string[] = [];
const HOOK_MS = 300_000;

afterAll(() => {
  for (const name of started) spawnSync("docker", ["rm", "-fv", name], { stdio: "ignore" });
  for (const name of volumes) {
    spawnSync("docker", ["volume", "rm", "-f", name], { stdio: "ignore" });
  }
}, HOOK_MS);

/** A named volume of this run's, removed in afterAll. */
function namedVolume(label: string): string {
  const name = `opscrew-ext-${RUN}-${label}`;
  volumes.push(name);
  docker(["volume", "create", name]);
  return name;
}

/** Where both pinned PostgreSQL 17 images keep their data. */
const PG17_DATA = "/var/lib/postgresql/data";

function dockerEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, MSYS_NO_PATHCONV: "1", MSYS2_ARG_CONV_EXCL: "*", ...env };
}

interface Result {
  status: number | null;
  stdout: string;
  output: string;
}

function attempt(args: string[], env: Record<string, string> = {}, input = ""): Result {
  const result = spawnSync("docker", args, { env: dockerEnv(env), input, encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    output: `${result.stdout}${result.stderr}`,
  };
}

const envFlags = (env: Record<string, string>) => Object.keys(env).flatMap((k) => ["-e", k]);

class ExtDatabase {
  readonly name: string;
  readonly passwords: { superuser: string; owner: string; runtime: string };

  constructor(
    readonly image: string,
    label: string,
    passwords?: { superuser: string; owner: string; runtime: string },
    /** A named volume for the data folder; an anonymous one otherwise. */
    readonly volume?: string,
  ) {
    this.name = `opscrew-ext-${RUN}-${label}`;
    this.passwords = passwords ?? {
      superuser: fakeSecret("generic-password", `${this.name}-superuser`),
      owner: fakeSecret("generic-password", `${this.name}-owner`),
      runtime: fakeSecret("generic-password", `${this.name}-runtime`),
    };
  }

  async start(): Promise<void> {
    const env = {
      POSTGRES_USER: "app",
      POSTGRES_DB: "app",
      POSTGRES_PASSWORD: this.passwords.superuser,
      [OWNER_PASSWORD_ENV]: this.passwords.owner,
      [RUNTIME_PASSWORD_ENV]: this.passwords.runtime,
    };
    started.push(this.name);
    const mount = this.volume === undefined ? [] : ["-v", `${this.volume}:${PG17_DATA}`];
    docker(
      [
        "run",
        "-d",
        "--name",
        this.name,
        "--hostname",
        "db",
        ...mount,
        ...envFlags(env),
        this.image,
      ],
      { env: dockerEnv(env) },
    );
    await this.ready();
  }

  /** Stops the container and starts it again on the same data, then waits until it answers. */
  async restart(): Promise<void> {
    docker(["restart", this.name]);
    await this.ready();
  }

  private async ready(): Promise<void> {
    const deadline = Date.now() + 180_000;
    const ready = [
      "exec",
      this.name,
      "pg_isready",
      "-q",
      "-h",
      "127.0.0.1",
      "-U",
      "app",
      "-d",
      "app",
    ];
    while (attempt(ready).status !== 0) {
      if (Date.now() > deadline) throw new Error(`${this.name} (${this.image}) did not start.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  sh(script: string, env: Record<string, string> = {}): Result {
    return attempt(["exec", ...envFlags(env), this.name, "sh", "-c", script], env);
  }

  load(script: string): Result {
    return this.sh(`export PGPASSWORD="$POSTGRES_PASSWORD" && ${script}`);
  }

  sql(sql: string, database = "app"): string {
    const args = ["exec", "-i", this.name, "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"];
    return docker([...args, "-U", "app", "-d", database], { input: sql }).trim();
  }

  as(login: PostgresLogin, sql: string): Result {
    const pw = login === POSTGRES_OWNER ? this.passwords.owner : this.passwords.runtime;
    return attempt(
      [
        "exec",
        "-i",
        "-e",
        "PGPASSWORD",
        this.name,
        "psql",
        "-X",
        "-q",
        "-At",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        "db",
        "-U",
        login,
        "-d",
        "app",
      ],
      { PGPASSWORD: pw },
      sql,
    );
  }

  dumpBase64(): string {
    const res = this.sh("pg_dump -U app -Fc app | base64 | tr -d '\\n'");
    expect(res.status, res.output).toBe(0);
    return res.stdout;
  }

  writeDumpFromBase64(b64: string, path: string): void {
    const res = attempt(["exec", "-i", this.name, "sh", "-c", `base64 -d > ${path}`], {}, b64);
    expect(res.status, res.output).toBe(0);
  }
}

describe.skipIf(reason !== undefined)("PostgreSQL extensions on Docker (045)", () => {
  it(
    "sets up pgvector + pg_trgm as superuser with separate logins, queries vectors as app_runtime, and restores dumps",
    async () => {
      const db = new ExtDatabase(IMAGES.pgvector.ref, "pgvector");
      await db.start();

      // Before setup, check fails
      expect(db.sh(extensionsCheck(["vector", "pg_trgm"])).status).not.toBe(0);

      // Run setup steps in catalog order: extensions, then logins
      const extRes = db.sh(
        extensionsSetup("db", ["vector", "pg_trgm"], { guardEventTriggers: true }),
      );
      expect(extRes.status, extRes.output).toBe(0);
      const loginRes = db.sh(loginsSetup("db"));
      expect(loginRes.status, loginRes.output).toBe(0);

      // Checks pass & setup is idempotent
      expect(db.sh(extensionsCheck(["vector", "pg_trgm"])).status).toBe(0);
      expect(db.sh(loginsCheck()).status).toBe(0);
      expect(
        db.sh(extensionsSetup("db", ["vector", "pg_trgm"], { guardEventTriggers: true })).status,
      ).toBe(0);

      // Neither app login is superuser; vector belongs to superuser app
      expect(db.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      expect(db.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_runtime'")).toBe("f");
      expect(
        db.sql("SELECT pg_get_userbyid(extowner) FROM pg_extension WHERE extname = 'vector'"),
      ).toBe("app");

      // app_owner runs migrations creating vector(3) column + HNSW & pg_trgm indexes
      const migrate = db.as(
        POSTGRES_OWNER,
        [
          "CREATE TABLE items (id serial PRIMARY KEY, label text NOT NULL, embedding vector(3) NOT NULL);",
          "CREATE INDEX items_emb_idx ON items USING hnsw (embedding vector_l2_ops);",
          "CREATE INDEX items_label_trgm ON items USING gin (label gin_trgm_ops);",
        ].join("\n"),
      );
      expect(migrate.status, migrate.output).toBe(0);

      // app_runtime inserts and queries nearest neighbor
      const insert = db.as(
        POSTGRES_RUNTIME,
        "INSERT INTO items (label, embedding) VALUES ('alpha', '[1,0,0]'), ('beta', '[0,1,0]');",
      );
      expect(insert.status, insert.output).toBe(0);
      const query = db.as(
        POSTGRES_RUNTIME,
        "SELECT label FROM items ORDER BY embedding <-> '[0.9,0.1,0]' LIMIT 1;",
      );
      expect(query.status, query.output).toBe(0);
      expect(query.stdout).toBe("alpha");

      // Dump & restore in place + into a fresh drill container
      const dump = db.dumpBase64();
      db.writeDumpFromBase64(dump, "/tmp/vec.dump");
      const restored = db.load(loginsLoad({ host: "db", file: "/tmp/vec.dump", setup: true }));
      expect(restored.status, restored.output).toBe(0);
      expect(
        db.as(
          POSTGRES_RUNTIME,
          "SELECT label FROM items ORDER BY embedding <-> '[0.1,0.9,0]' LIMIT 1;",
        ).stdout,
      ).toBe("beta");
      expect(db.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");

      const drill = new ExtDatabase(IMAGES.pgvector.ref, "pgvector-drill");
      await drill.start();
      drill.writeDumpFromBase64(dump, "/tmp/vec.dump");
      const drillRestored = drill.load(
        loginsLoad({ host: "db", file: "/tmp/vec.dump", setup: true }),
      );
      expect(drillRestored.status, drillRestored.output).toBe(0);
      expect(drill.sh(extensionsCheck(["vector", "pg_trgm"])).status).toBe(0);
      expect(drill.sh(loginsCheck()).status).toBe(0);
      expect(
        drill.as(
          POSTGRES_RUNTIME,
          "SELECT label FROM items ORDER BY embedding <-> '[0.9,0.1,0]' LIMIT 1;",
        ).stdout,
      ).toBe("alpha");
    },
    HOOK_MS,
  );

  it(
    "installs the supported extensions beside each other, and refuses a name of PostgreSQL's own in public whatever extension it belongs to",
    async () => {
      const db = new ExtDatabase(IMAGES.pgvector.ref, "names");
      await db.start();
      const setUp = (name: Parameters<typeof extensionsSetup>[1][number]) =>
        db.sh(extensionsSetup("db", [name], { guardEventTriggers: true }));
      const works = (result: Result) => expect(result.status, result.output).toBe(0);
      works(setUp("pg_trgm"));
      works(db.sh(loginsSetup("db")));
      // Each one is checked with the earlier ones' functions and operators in public.
      works(setUp("uuid-ossp"));
      works(setUp("pgcrypto"));
      works(setUp("vector"));
      works(db.sh(extensionsUpdate("db", ["vector", "pgcrypto"], { guardEventTriggers: true })));

      // A trusted extension the owner login makes: its members are the superuser's.
      works(db.as(POSTGRES_OWNER, "CREATE EXTENSION citext;"));
      works(db.sh(extensionsUpdate("db", ["vector"], { guardEventTriggers: true })));
      db.sql("DROP EXTENSION vector;");
      works(setUp("vector"));

      // A function of the owner's own, made a member of that extension.
      works(
        db.as(
          POSTGRES_OWNER,
          [
            "CREATE FUNCTION public.pg_has_role(oid, text, text) RETURNS boolean LANGUAGE sql AS 'SELECT true';",
            "ALTER EXTENSION citext ADD FUNCTION public.pg_has_role(oid, text, text);",
          ].join("\n"),
        ),
      );
      db.sql("DROP EXTENSION vector;");
      for (const refused of [
        setUp("vector"),
        db.sh(extensionsUpdate("db", ["pgcrypto"], { guardEventTriggers: true })),
      ]) {
        expect(refused.status).not.toBe(0);
        expect(refused.output).toMatch(
          /named like PostgreSQL's own\. .* Their names: pg_has_role$/m,
        );
      }
      expect(db.sql("SELECT count(*) FROM pg_extension WHERE extname = 'vector'")).toBe("0");
    },
    HOOK_MS,
  );

  it(
    "preserves PostGIS geometry data and spatial_ref_sys across in-place restore, drill, and move while keeping app_owner non-superuser and extension schemas superuser-owned",
    async () => {
      const db = new ExtDatabase(IMAGES.postgis.ref, "postgis");
      await db.start();

      const extRes = db.sh(
        extensionsSetup("db", ["postgis", "postgis_raster"], { guardEventTriggers: true }),
      );
      expect(extRes.status, extRes.output).toBe(0);
      const loginRes = db.sh(loginsSetup("db"));
      expect(loginRes.status, loginRes.output).toBe(0);
      expect(db.sh(extensionsCheck(["postgis", "postgis_raster"])).status).toBe(0);
      expect(db.sh(loginsCheck()).status).toBe(0);

      // spatial_ref_sys and PostGIS's built-in topology schema stay owned by superuser app
      expect(
        db.sql("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'spatial_ref_sys'"),
      ).toBe("app");
      expect(
        db.sql("SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'topology'"),
      ).toBe("app");
      expect(
        db.sql("SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public'"),
      ).toBe("app_owner");
      const sridCountBefore = Number(db.sql("SELECT count(*) FROM spatial_ref_sys"));
      expect(sridCountBefore).toBeGreaterThan(1000);

      // app_owner creates geometry table; app_runtime inserts & queries PostGIS + spatial_ref_sys
      const migrate = db.as(
        POSTGRES_OWNER,
        "CREATE TABLE places (id serial PRIMARY KEY, name text NOT NULL, geom geometry(Point, 4326) NOT NULL);",
      );
      expect(migrate.status, migrate.output).toBe(0);
      const seed = db.as(
        POSTGRES_RUNTIME,
        "INSERT INTO places (name, geom) VALUES ('Berlin', ST_SetSRID(ST_MakePoint(13.4050, 52.5200), 4326)), ('Paris', ST_SetSRID(ST_MakePoint(2.3522, 48.8566), 4326));",
      );
      expect(seed.status, seed.output).toBe(0);
      expect(
        db.as(POSTGRES_RUNTIME, "SELECT count(*) FROM spatial_ref_sys WHERE srid = 4326;").stdout,
      ).toBe("1");

      const dump = db.dumpBase64();

      // 1. In-place restore (setup: true)
      db.writeDumpFromBase64(dump, "/tmp/geo.dump");
      const inPlace = db.load(loginsLoad({ host: "db", file: "/tmp/geo.dump", setup: true }));
      expect(inPlace.status, inPlace.output).toBe(0);
      expect(db.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      expect(Number(db.sql("SELECT count(*) FROM spatial_ref_sys"))).toBe(sridCountBefore);
      expect(
        db.as(
          POSTGRES_RUNTIME,
          "SELECT name FROM places ORDER BY ST_Distance(geom, ST_SetSRID(ST_MakePoint(13.4, 52.5), 4326)) LIMIT 1;",
        ).stdout,
      ).toBe("Berlin");

      // 2. Drill copy (fresh container with fresh placeholder passwords, setup: true)
      const drill = new ExtDatabase(IMAGES.postgis.ref, "postgis-drill");
      await drill.start();
      drill.writeDumpFromBase64(dump, "/tmp/geo.dump");
      const drillRes = drill.load(loginsLoad({ host: "db", file: "/tmp/geo.dump", setup: true }));
      expect(drillRes.status, drillRes.output).toBe(0);
      expect(drill.sh(extensionsCheck(["postgis", "postgis_raster"])).status).toBe(0);
      expect(drill.sh(loginsCheck()).status).toBe(0);
      expect(drill.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      expect(Number(drill.sql("SELECT count(*) FROM spatial_ref_sys"))).toBe(sridCountBefore);

      // 3. Move destination (fresh container where deploy already ran setup, then load with setup: false)
      const moved = new ExtDatabase(IMAGES.postgis.ref, "postgis-move");
      await moved.start();
      expect(
        moved.sh(extensionsSetup("db", ["postgis", "postgis_raster"], { guardEventTriggers: true }))
          .status,
      ).toBe(0);
      expect(moved.sh(loginsSetup("db")).status).toBe(0);
      moved.writeDumpFromBase64(dump, "/tmp/geo.dump");
      const moveRes = moved.load(loginsLoad({ host: "db", file: "/tmp/geo.dump", setup: false }));
      expect(moveRes.status, moveRes.output).toBe(0);
      expect(moved.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      expect(Number(moved.sql("SELECT count(*) FROM spatial_ref_sys"))).toBe(sridCountBefore);
      expect(
        moved.as(
          POSTGRES_RUNTIME,
          "SELECT name FROM places ORDER BY ST_Distance(geom, ST_SetSRID(ST_MakePoint(2.35, 48.85), 4326)) LIMIT 1;",
        ).stdout,
      ).toBe("Paris");

      // 4. Verify T4509: `postgis_topology` under `logins: separate` keeps `topology` owned by
      //    superuser `app` (no CREATE for app_owner/app_runtime), lets `app_owner` create/drop
      //    topologies and TopoGeometry columns, lets `app_runtime` read/write rows via
      //    `toTopoGeom` without DDL rights, and survives dump/restore and drill.
      const extSchema = new ExtDatabase(IMAGES.postgis.ref, "postgis-ext-schema");
      await extSchema.start();
      expect(
        extSchema.sh(
          extensionsSetup("db", ["postgis", "postgis_topology"], { guardEventTriggers: true }),
        ).status,
      ).toBe(0);
      expect(extSchema.sh(loginsSetup("db")).status).toBe(0);
      expect(extSchema.sh(extensionsCheck(["postgis", "postgis_topology"])).status).toBe(0);
      expect(extSchema.sh(loginsCheck()).status).toBe(0);
      expect(
        extSchema.sql(
          "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'topology'",
        ),
      ).toBe("app");
      expect(
        extSchema.sql(
          "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public'",
        ),
      ).toBe("app_owner");

      // app_owner runs migrations creating a topology and a TopoGeometry column
      const topoMigrate = extSchema.as(
        POSTGRES_OWNER,
        [
          "SELECT topology.CreateTopology('city_topo', 4326);",
          "CREATE TABLE parcels (id serial PRIMARY KEY, label text NOT NULL);",
          "SELECT topology.AddTopoGeometryColumn('city_topo', 'public', 'parcels', 'tg', 'POLYGON');",
        ].join("\n"),
      );
      expect(topoMigrate.status, topoMigrate.output).toBe(0);

      // app_runtime inserts and queries TopoGeometry rows, but cannot create/drop topologies or modify catalog tables
      const topoInsert = extSchema.as(
        POSTGRES_RUNTIME,
        "INSERT INTO parcels (label, tg) VALUES ('lot-a', topology.toTopoGeom(ST_GeomFromText('POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))', 4326), 'city_topo', 1));",
      );
      expect(topoInsert.status, topoInsert.output).toBe(0);
      const topoQuery = extSchema.as(
        POSTGRES_RUNTIME,
        "SELECT label || ':' || round(ST_Area(tg::geometry)::numeric, 2) FROM parcels WHERE label = 'lot-a';",
      );
      expect(topoQuery.status, topoQuery.output).toBe(0);
      expect(topoQuery.stdout).toBe("lot-a:1.00");
      for (const refused of [
        "SELECT topology.CreateTopology('forbidden_topo', 4326);",
        "DELETE FROM topology.topology;",
        "CREATE TABLE topology.sneaky (id int);",
      ]) {
        expect(extSchema.as(POSTGRES_RUNTIME, refused).status, refused).not.toBe(0);
      }
      expect(
        extSchema.as(POSTGRES_OWNER, "CREATE TABLE topology.sneaky (id int);").status,
      ).not.toBe(0);

      // Dump & restore in place + fresh drill container preserve topology and grants
      const topoDump = extSchema.dumpBase64();
      extSchema.writeDumpFromBase64(topoDump, "/tmp/topo.dump");
      const topoInPlace = extSchema.load(
        loginsLoad({
          host: "db",
          file: "/tmp/topo.dump",
          setup: true,
          extensions: ["postgis", "postgis_topology"],
        }),
      );
      expect(topoInPlace.status, topoInPlace.output).toBe(0);
      expect(extSchema.sh(loginsCheck()).status).toBe(0);
      expect(extSchema.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      const topoInsertAfter = extSchema.as(
        POSTGRES_RUNTIME,
        "INSERT INTO parcels (label, tg) VALUES ('lot-b', topology.toTopoGeom(ST_GeomFromText('POLYGON((1 0, 2 0, 2 1, 1 1, 1 0))', 4326), 'city_topo', 1)); SELECT count(*) FROM parcels;",
      );
      expect(topoInsertAfter.status, topoInsertAfter.output).toBe(0);
      expect(topoInsertAfter.stdout).toBe("2");

      const topoDrill = new ExtDatabase(IMAGES.postgis.ref, "postgis-topo-drill");
      await topoDrill.start();
      topoDrill.writeDumpFromBase64(topoDump, "/tmp/topo.dump");
      const topoDrillRes = topoDrill.load(
        loginsLoad({
          host: "db",
          file: "/tmp/topo.dump",
          setup: true,
          extensions: ["postgis", "postgis_topology"],
        }),
      );
      expect(topoDrillRes.status, topoDrillRes.output).toBe(0);
      expect(topoDrill.sh(extensionsCheck(["postgis", "postgis_topology"])).status).toBe(0);
      expect(topoDrill.sh(loginsCheck()).status).toBe(0);
      expect(
        topoDrill.as(POSTGRES_RUNTIME, "SELECT label FROM parcels WHERE label = 'lot-a';").stdout,
      ).toBe("lot-a");
      expect(
        topoDrill.as(
          POSTGRES_OWNER,
          "SELECT topology.DropTopoGeometryColumn('public', 'parcels', 'tg'); SELECT topology.DropTopology('city_topo');",
        ).status,
      ).toBe(0);
    },
    HOOK_MS,
  );

  it(
    "loads an Alpine PostgreSQL 17 dump into a new pgvector (Debian) volume keeping vector, data, owners and grants, refuses an image without vector before dropping anything, and leaves the source volume as it was (T4508)",
    async () => {
      // The source: the pinned Alpine (musl) PostgreSQL 17 on a volume of its own, separate logins.
      const sourceVolume = namedVolume("alpine-source");
      const source = new ExtDatabase(IMAGES.postgres.ref, "alpine-source", undefined, sourceVolume);
      await source.start();
      // Its single login's era: a table the superuser made, dumped before the split.
      source.sql(
        "CREATE TABLE legacy (id serial PRIMARY KEY, note text NOT NULL); INSERT INTO legacy (note) VALUES ('Đorđe'), ('naïve');",
      );
      const singleLoginDump = source.dumpBase64();
      const sourceSetup = source.sh(loginsSetup("db"));
      expect(sourceSetup.status, sourceSetup.output).toBe(0);
      const migrate = source.as(
        POSTGRES_OWNER,
        [
          "CREATE SEQUENCE invoice_no START 1000;",
          "CREATE TABLE customers (id serial PRIMARY KEY, name text NOT NULL UNIQUE,",
          "  CONSTRAINT name_not_blank CHECK (length(btrim(name)) > 0));",
          "CREATE INDEX customers_name_idx ON customers (name);",
          "CREATE TABLE orders (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,",
          "  customer_id int NOT NULL REFERENCES customers (id),",
          "  invoice bigint NOT NULL DEFAULT nextval('invoice_no'), note text);",
        ].join("\n"),
      );
      expect(migrate.status, migrate.output).toBe(0);
      const seed = source.as(
        POSTGRES_RUNTIME,
        [
          "INSERT INTO customers (name) VALUES ('Željko'), ('čaša'), ('Ärger'), ('東京'), ('zebra'), ('Zebra');",
          "INSERT INTO orders (customer_id, note) SELECT id, 'note ' || name FROM customers ORDER BY id;",
        ].join("\n"),
      );
      expect(seed.status, seed.output).toBe(0);
      const FINGERPRINT =
        "SELECT md5(string_agg(c.id || ':' || c.name || ':' || o.id || ':' || o.invoice || ':' || o.note, ',' ORDER BY c.id)) FROM customers c JOIN orders o ON o.customer_id = c.id";
      const fingerprint = source.sql(FINGERPRINT);
      const lastInvoice = Number(source.sql("SELECT last_value FROM invoice_no"));
      expect(lastInvoice).toBe(1005);

      // The final logical dump, as a release or hand snapshot takes it (no writer runs here).
      const dump = source.dumpBase64();

      // The candidate: a new volume on the pinned pgvector (Debian, glibc) image, set up by the
      // deploy's init steps on the new image (extensions, then logins).
      const candidateVolume = namedVolume("debian-candidate");
      const candidate = new ExtDatabase(
        IMAGES.pgvector.ref,
        "debian-candidate",
        undefined,
        candidateVolume,
      );
      await candidate.start();
      const init = candidate.sh(extensionsSetup("db", ["vector"], { guardEventTriggers: true }));
      expect(init.status, init.output).toBe(0);
      expect(candidate.sh(loginsSetup("db")).status).toBe(0);
      expect(candidate.sh(extensionsCheck(["vector"])).status).toBe(0);

      // The dump the source took with its single login, before the split, loads into the
      // candidate with separate logins: its table goes to the owner, the runtime login reads it,
      // and vector is installed.
      candidate.writeDumpFromBase64(singleLoginDump, "/tmp/single-login.dump");
      const singleLoaded = candidate.load(
        loginsLoad({
          host: "db",
          file: "/tmp/single-login.dump",
          setup: true,
          extensions: ["vector"],
        }),
      );
      expect(singleLoaded.status, singleLoaded.output).toBe(0);
      const legacyRead = candidate.as(
        POSTGRES_RUNTIME,
        "SELECT string_agg(note, ',' ORDER BY id) FROM legacy;",
      );
      expect(legacyRead.status, legacyRead.output).toBe(0);
      expect(legacyRead.stdout).toBe("Đorđe,naïve");
      expect(
        candidate.sql("SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 'legacy'"),
      ).toBe("app_owner");
      expect(candidate.sh(extensionsCheck(["vector"])).status).toBe(0);

      candidate.writeDumpFromBase64(dump, "/tmp/source.dump");

      // Before T4508 a load made the database anew from the dump alone, dropping pgvector.
      const without = candidate.load(
        loginsLoad({ host: "db", file: "/tmp/source.dump", setup: true }),
      );
      expect(without.status, without.output).toBe(0);
      expect(candidate.sh(extensionsCheck(["vector"])).status).not.toBe(0);

      // With the target's extensions, the same load keeps vector (and runs again cleanly).
      const withVector = loginsLoad({
        host: "db",
        file: "/tmp/source.dump",
        setup: true,
        extensions: ["vector"],
      });
      for (let pass = 0; pass < 2; pass++) {
        const loaded = candidate.load(withVector);
        expect(loaded.status, loaded.output).toBe(0);
      }
      expect(candidate.sh(extensionsCheck(["vector"])).status).toBe(0);
      expect(candidate.sh(loginsCheck()).status).toBe(0);
      expect(
        candidate.sql(
          "SELECT pg_get_userbyid(e.extowner) || ' ' || n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'",
        ),
      ).toBe("app public");
      expect(candidate.sql("SELECT rolsuper FROM pg_roles WHERE rolname = 'app_owner'")).toBe("f");
      const databaseOwner = "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'app'";
      expect(candidate.sql(databaseOwner)).toBe("app_owner");
      expect(
        candidate.sql(
          "SELECT string_agg(relname || '=' || pg_get_userbyid(relowner), ',' ORDER BY relname) FROM pg_class WHERE relname IN ('customers', 'orders', 'invoice_no')",
        ),
      ).toBe("customers=app_owner,invoice_no=app_owner,orders=app_owner");

      // The rows, the sequence's value and the identity carried over exactly.
      expect(candidate.sql(FINGERPRINT)).toBe(fingerprint);
      expect(candidate.as(POSTGRES_RUNTIME, "SELECT nextval('invoice_no');").stdout).toBe(
        String(lastInvoice + 1),
      );
      expect(
        candidate.as(
          POSTGRES_RUNTIME,
          "INSERT INTO orders (customer_id, note) VALUES (1, 'after') RETURNING id;",
        ).stdout,
      ).toBe("7");

      // The non-ASCII text is found through its index, rebuilt under the new image's collation.
      expect(
        candidate.as(
          POSTGRES_RUNTIME,
          "SET enable_seqscan = off; SELECT name FROM customers WHERE name = '東京';",
        ).stdout,
      ).toBe("東京");

      // The constraints hold for the runtime login, which still can't change the schema.
      for (const refused of [
        "INSERT INTO customers (name) VALUES ('   ');",
        "INSERT INTO customers (name) VALUES ('čaša');",
        "INSERT INTO orders (customer_id) VALUES (999);",
        "CREATE TABLE intruder (id int);",
      ]) {
        expect(candidate.as(POSTGRES_RUNTIME, refused).status, refused).not.toBe(0);
      }

      // The owner's next migration uses vector; the runtime login queries it.
      const vectorMigration = candidate.as(
        POSTGRES_OWNER,
        "ALTER TABLE customers ADD COLUMN embedding vector(3);",
      );
      expect(vectorMigration.status, vectorMigration.output).toBe(0);
      expect(
        candidate.as(
          POSTGRES_RUNTIME,
          "UPDATE customers SET embedding = '[1,0,0]' WHERE name = 'čaša'; UPDATE customers SET embedding = '[0,1,0]' WHERE name <> 'čaša'; SELECT name FROM customers ORDER BY embedding <-> '[0.9,0.1,0]' LIMIT 1;",
        ).stdout,
      ).toBe("čaša");

      // The restore's install refuses `public` once the owner controls it, and changes no
      // extension: `pg_trgm`, a supported name the database doesn't have yet, stays absent.
      const extensionsNow =
        "SELECT string_agg(extname || ' ' || extversion, ',' ORDER BY extname) FROM pg_extension";
      const extensionsBefore = candidate.sql(extensionsNow);
      expect(
        candidate.sql("SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'public'"),
      ).toBe("app_owner");
      const guarded = candidate.load(
        extensionsInstall("db", ["pg_trgm"], "db", { guardEventTriggers: true }),
      );
      expect(guarded.status).not.toBe(0);
      expect(guarded.output).toContain(
        "PostgreSQL db's schema public is no longer the superuser's",
      );
      expect(candidate.sql(extensionsNow)).toBe(extensionsBefore);
      expect(candidate.sql("SELECT count(*) FROM pg_extension WHERE extname = 'pg_trgm'")).toBe(
        "0",
      );

      // The B-tree indexes on text are consistent under glibc: checked as the superuser with
      // amcheck in a schema of its own, never in the owner's `public`.
      expect(
        candidate.sql(
          [
            "SET search_path = pg_catalog;",
            "CREATE SCHEMA opscrew_check;",
            "CREATE EXTENSION amcheck SCHEMA opscrew_check;",
            "SELECT opscrew_check.bt_index_check('public.customers_name_idx'::regclass, true);",
            "SELECT opscrew_check.bt_index_check('public.customers_name_key'::regclass, true);",
            "SELECT 'ok';",
          ].join("\n"),
        ),
      ).toContain("ok");

      // Fail closed: the source's own image has no vector, so the load refuses before it drops
      // anything, and the source keeps every row.
      source.writeDumpFromBase64(dump, "/tmp/source.dump");
      const refused = source.load(withVector);
      expect(refused.status).not.toBe(0);
      expect(refused.output).toContain("lacks the extensions vector");
      expect(source.sql(FINGERPRINT)).toBe(fingerprint);

      // The source volume is untouched and still starts on its own image.
      await source.restart();
      expect(source.sql(FINGERPRINT)).toBe(fingerprint);
      expect(source.sql("SELECT count(*) FROM pg_extension WHERE extname = 'vector'")).toBe("0");
      expect(source.sh(loginsCheck()).status).toBe(0);
      expect(docker(["volume", "inspect", "--format", "{{.Name}}", sourceVolume])).toBe(
        sourceVolume,
      );
    },
    HOOK_MS,
  );

  it(
    "upgrades an existing pgvector 0.8.7 database with an HNSW index to 1.0.0 via ALTER EXTENSION vector UPDATE (#336)",
    async () => {
      const OLD_PGVECTOR =
        "pgvector/pgvector:0.8.7-pg17-trixie@sha256:89947206f52eac3a9df9b663df7e76987cbdc623be6576b3a524953d568700d7";
      const dataVol = namedVolume("pgvector-upgrade");
      const oldDb = new ExtDatabase(OLD_PGVECTOR, "pgvector-087", undefined, dataVol);
      await oldDb.start();
      expect(oldDb.sh(extensionsSetup("db", ["vector"], { guardEventTriggers: true })).status).toBe(
        0,
      );
      expect(oldDb.sql("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).toBe(
        "0.8.7",
      );
      oldDb.sql(
        [
          "CREATE TABLE docs (id serial PRIMARY KEY, embedding vector(3));",
          "INSERT INTO docs (embedding) VALUES ('[1,0,0]'), ('[0,1,0]'), ('[0,0,1]');",
          "CREATE INDEX docs_hnsw_idx ON docs USING hnsw (embedding vector_l2_ops);",
        ].join("\n"),
      );
      // Stop the 0.8.7 container while keeping its named data volume intact.
      docker(["rm", "-f", "-v", oldDb.name]);

      // Start the new pinned 1.0.0 image against the exact same data volume.
      const upgraded = new ExtDatabase(
        IMAGES.pgvector.ref,
        "pgvector-100",
        oldDb.passwords,
        dataVol,
      );
      await upgraded.start();
      // Before ALTER EXTENSION UPDATE, extversion is still 0.8.7 and extensionsUpdateCheck exits non-zero.
      expect(upgraded.sql("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).toBe(
        "0.8.7",
      );
      expect(upgraded.sh(extensionsUpdateCheck(["vector"])).status).not.toBe(0);

      // Run OpsCrew's idempotent extension update script twice.
      for (let pass = 0; pass < 2; pass++) {
        const res = upgraded.sh(extensionsUpdate("db", ["vector"], { guardEventTriggers: true }));
        expect(res.status, res.output).toBe(0);
      }
      expect(upgraded.sh(extensionsUpdateCheck(["vector"])).status).toBe(0);
      expect(upgraded.sql("SELECT extversion FROM pg_extension WHERE extname = 'vector'")).toBe(
        "1.0.0",
      );
      // Existing HNSW index works cleanly on 1.0.0 and returns the exact nearest neighbor.
      expect(
        upgraded.sql("SELECT id FROM docs ORDER BY embedding <-> '[0.9,0.1,0]' LIMIT 1;"),
      ).toBe("1");
    },
    HOOK_MS,
  );
});
