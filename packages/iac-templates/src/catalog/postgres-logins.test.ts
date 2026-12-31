import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import type { PostgresExtension } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { fakeBin, shWorks } from "../workflow/__fixtures__/sh";
import {
  LOGINS_LOAD_NOTE,
  loginPassword,
  loginsCheck,
  loginsGrants,
  loginsLoad,
  loginsLoadNotes,
  loginsSetup,
  OWNER_PASSWORD_ENV,
  POSTGRES_OWNER,
  POSTGRES_RUNTIME,
  RUNTIME_PASSWORD_ENV,
} from "./postgres-logins";

const root = mkdtempSync(join(tmpdir(), "opscrew-postgres-logins-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The values the scripts' environment holds, as the database's container has them. */
const PASSWORDS = {
  POSTGRES_PASSWORD: fakeSecret("generic-password", "superuser"),
  [OWNER_PASSWORD_ENV]: fakeSecret("generic-password", "owner"),
  [RUNTIME_PASSWORD_ENV]: fakeSecret("generic-password", "runtime"),
  OPSCREW_NEW: fakeSecret("generic-password", "new"),
  OPSCREW_OLD: fakeSecret("generic-password", "old"),
};

/**
 * A fake program that records its arguments (one per `[…]`), its stdin and the list file after
 * `-L`, prints `$<NAME>_PRINTS` and exits with `$<NAME>_EXIT` (`PSQL_…`, `PG_RESTORE_…`), or with 1
 * after all that when its arguments match the pattern `$<NAME>_FAILS`.
 */
function recorder(name: string): string {
  const prefix = name.toUpperCase();
  return [
    "#!/bin/sh",
    `printf '${name}' >> "$WORK/calls"`,
    'for a in "$@"; do printf \' [%s]\' "$a" >> "$WORK/calls"; done',
    'echo >> "$WORK/calls"',
    'prev=; for a in "$@"; do [ "$prev" != -L ] || { cat "$a"; echo ==; } >> "$WORK/lists"; prev="$a"; done',
    // `-f <file>`: the file `$<NAME>_WRITES` goes to.
    `prev=; for a in "$@"; do [ "$prev" != -f ] || printf '%s\\n' "\${${prefix}_WRITES:-}" > "$a"; prev="$a"; done`,
    `cat >> "$WORK/stdin-${name}"`,
    `[ -z "\${${prefix}_PRINTS:-}" ] || echo "$${prefix}_PRINTS"`,
    `[ -z "\${${prefix}_FAILS:-}" ] || case "$*" in $${prefix}_FAILS) exit 1 ;; esac`,
    `exit "\${${prefix}_EXIT:-0}"`,
  ].join("\n");
}

/** `awk` or `cp` as it is, but failing after its work when its arguments match `$<NAME>_FAILS`. */
function failing(name: string): string {
  const fails = `$${name.toUpperCase()}_FAILS`;
  return [
    "#!/bin/sh",
    `PATH="\${PATH#*:}"`,
    `${name} "$@" || exit`,
    `case "$*" in ${fails}) exit 2 ;; esac`,
  ].join("\n");
}

/**
 * `script` in a file of a new folder: Git Bash's sh, started from Node on Windows, cuts an argument
 * after about 8,190 characters, which these scripts pass.
 */
function scriptFile(script: string): string {
  const file = join(mkdtempSync(join(root, "script-")), "script.sh");
  writeFileSync(file, script);
  return file.replaceAll("\\", "/");
}

/** Runs `script` with sh, fake `psql` and `pg_restore` first on PATH and the passwords in its env. */
function run(script: string, env: Record<string, string> = {}) {
  const work = mkdtempSync(join(root, "run-")).replaceAll("\\", "/");
  fakeBin(work, {
    psql: recorder("psql"),
    pg_restore: recorder("pg_restore"),
    ...("AWK_FAILS" in env ? { awk: failing("awk") } : {}),
    ...("CP_FAILS" in env ? { cp: failing("cp") } : {}),
  });
  const file = scriptFile(`PATH="$(cd "$WORK/bin" && pwd):$PATH"; export PATH; ${script}`);
  const result = spawnSync("sh", [file], {
    input: "",
    env: { ...process.env, ...PASSWORDS, WORK: work, ...env },
    encoding: "utf8",
  });
  const read = (file: string) =>
    existsSync(join(work, file)) ? readFileSync(join(work, file), "utf8") : "";
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: read("calls").split("\n").filter(Boolean),
    psqlStdin: read("stdin-psql"),
    /** The list files given to `pg_restore -L`, in order. */
    lists: read("lists").split("==\n").slice(0, -1),
  };
}

/** Every script the module gives, by name. */
const SCRIPTS: Record<string, string> = {
  setup: loginsSetup("db"),
  grants: loginsGrants(),
  "grants over TCP": loginsGrants("db"),
  check: loginsCheck(),
  "check over TCP": loginsCheck("db"),
  "owner's password": loginPassword(POSTGRES_OWNER),
  "runtime's password": loginPassword(POSTGRES_RUNTIME),
  "load with the setup": loginsLoad({ host: "db", file: "/backup/app.dump", setup: true }),
  "load without the setup": loginsLoad({ host: "db", file: "/backup/app.dump", setup: false }),
  "load with the target's extensions": loginsLoad({
    host: "db",
    file: "/backup/app.dump",
    setup: true,
    extensions: ["vector", "pg_trgm"],
  }),
};

describe("the logins' names", () => {
  it("are fixed", () => {
    expect([POSTGRES_OWNER, POSTGRES_RUNTIME]).toEqual(["app_owner", "app_runtime"]);
    expect([OWNER_PASSWORD_ENV, RUNTIME_PASSWORD_ENV]).toEqual([
      "OPSCREW_OWNER_PASSWORD",
      "OPSCREW_RUNTIME_PASSWORD",
    ]);
  });
});

describe.skipIf(!shWorks())("the logins' scripts", () => {
  it.each(Object.entries(SCRIPTS))("%s is sh", (_name, script) => {
    const parsed = spawnSync("sh", ["-n", scriptFile(script)], { encoding: "utf8" });
    expect(parsed.stderr).toBe("");
    expect(parsed.status).toBe(0);
  });

  it.each(Object.entries(SCRIPTS))("%s puts no password in an argument", (_name, script) => {
    expect(script).not.toMatch(/env\s+-i[^\n]*PGPASSWORD=/);
    const { calls } = run(script, { PSQL_PRINTS: "2", PSQL_EXIT: "1" });
    const ran = run(script, { PSQL_PRINTS: "2" });
    for (const text of [...calls, ...ran.calls, ran.psqlStdin, script]) {
      for (const value of Object.values(PASSWORDS)) expect(text).not.toContain(value);
    }
    expect(ran.calls.length).toBeGreaterThan(0);
  });

  it("names the service only in the setup's refusals", () => {
    const [db, other] = [loginsSetup("db"), loginsSetup("cache")];
    const lines = (text: string) => text.split("\n");
    const differ = lines(db).filter((line, i) => line !== lines(other)[i]);
    expect(differ).toEqual([
      expect.stringContaining("PostgreSQL db has event triggers"),
      // By the connection limit, then by the loan.
      expect.stringContaining("A restore of PostgreSQL db was cut off before it ended"),
      // Which of the two depends on the rights the login has.
      expect.stringContaining(
        "already exists in db with other rights than OpsCrew gives it. Drop or rename it, then deploy again.",
      ),
      expect.stringContaining(
        "A restore of PostgreSQL db was cut off before it ended, so its data may be incomplete. Run the restore again, then deploy again.",
      ),
    ]);
  });
});

describe.skipIf(!shWorks())("the setup", () => {
  const ran = run(loginsSetup("db"));
  const sql = ran.psqlStdin.trim().split("\n");

  it("is one psql transaction as the superuser over the socket, stopping at the first error", () => {
    expect(ran.status).toBe(0);
    expect(ran.calls).toHaveLength(1);
    expect(ran.calls[0]).toMatch(/^psql .*\[-v\] \[ON_ERROR_STOP=1\]/);
    expect(ran.calls[0]).toContain("[-U] [app] [-d] [app]");
    expect(ran.calls[0]).not.toContain("[-h]");
    // PostgreSQL 16 doesn't know this one, so no startup option can name it.
    expect(sql[0]).toMatch(/^DO .*170000 .*set_config\('transaction_timeout', '0', false\)/);
    expect(sql[1]).toBe("BEGIN;");
    expect(sql.at(-1)).toBe("COMMIT;");
    expect(sql.filter((line) => /^(BEGIN|COMMIT|ROLLBACK);$/.test(line))).toHaveLength(2);
  });

  it("binds each password with \\getenv after turning statement logging off", () => {
    const off = sql.indexOf("SET LOCAL log_statement = 'none';");
    expect(off).toBeGreaterThan(0);
    const getenv = sql.flatMap((line, i) => (line.startsWith("\\getenv") ? [i] : []));
    expect(getenv.map((i) => sql[i])).toEqual([
      `\\getenv owner_password ${OWNER_PASSWORD_ENV}`,
      `\\getenv runtime_password ${RUNTIME_PASSWORD_ENV}`,
    ]);
    expect(Math.min(...getenv)).toBeGreaterThan(off);
    expect(ran.psqlStdin).toContain(
      "CREATE ROLE app_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'owner_password';",
    );
    expect(ran.psqlStdin).toContain(
      "CREATE ROLE app_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD :'runtime_password';",
    );
  });

  it("holds the grants part, which the loads run alone, without a password", () => {
    const grants = run(loginsGrants());
    expect(grants.calls).toHaveLength(1);
    // The SQL without the transaction and its settings.
    const body = (text: string) =>
      text
        .split("\n")
        .filter((line) => !/^(BEGIN|COMMIT);$|^SET LOCAL /.test(line))
        .join("\n");
    expect(body(ran.psqlStdin)).toContain(body(grants.psqlStdin).trim());
    expect(grants.psqlStdin).not.toMatch(/getenv|PASSWORD/);
    expect(grants.psqlStdin.trim().split("\n")[0]).toBe("BEGIN;");
    expect(grants.psqlStdin.trim().split("\n").at(-1)).toBe("COMMIT;");
    for (const line of [
      "ALTER DATABASE app OWNER TO app_owner;",
      "REVOKE TEMPORARY ON DATABASE app FROM PUBLIC;",
      "REVOKE ALL ON SCHEMA public FROM PUBLIC;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT USAGE ON SCHEMAS TO app_runtime;",
    ]) {
      expect(grants.psqlStdin).toContain(line);
    }
    expect(grants.psqlStdin).toContain(
      "IF EXISTS (SELECT FROM pg_extension WHERE extname = 'postgis_topology') THEN",
    );
    expect(grants.psqlStdin).toContain("GRANT USAGE ON SCHEMA topology TO app_owner;");
    expect(grants.psqlStdin).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE topology.topology, topology.layer TO app_owner;",
    );
    expect(grants.psqlStdin).toContain(
      "GRANT USAGE, SELECT ON SEQUENCE topology.topology_id_seq TO app_owner;",
    );
    expect(grants.psqlStdin).toContain("GRANT USAGE ON SCHEMA topology TO app_runtime;");
    expect(grants.psqlStdin).toContain(
      "GRANT SELECT ON TABLE topology.topology, topology.layer TO app_runtime;",
    );
    expect(grants.psqlStdin).not.toMatch(/GRANT CREATE ON SCHEMA topology/);
    expect(grants.psqlStdin).not.toMatch(/REVOKE CONNECT/);
    expect(grants.psqlStdin).not.toMatch(/REASSIGN OWNED/);
  });

  it("gives the runtime login its rights on what exists only before the owner's default privileges", () => {
    const grants = run(loginsGrants()).psqlStdin.split("\n");
    // Granting on everything again would undo a migration's narrowing.
    expect(grants.join("\n")).not.toMatch(/ON ALL (TABLES|SEQUENCES) IN SCHEMA/);
    const first = grants.indexOf("\\if :first_grants");
    const end = grants.indexOf("\\endif", first);
    expect(grants[first - 1]).toContain("NOT EXISTS (SELECT FROM pg_default_acl");
    const inside = grants.slice(first, end).join("\n");
    for (const grant of [
      "GRANT USAGE ON SCHEMA %I TO app_runtime",
      "GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO app_runtime",
      "GRANT USAGE, SELECT ON SEQUENCE %s TO app_runtime",
      "GRANT SELECT, UPDATE ON LARGE OBJECT %s TO app_runtime",
    ]) {
      expect(inside).toContain(grant);
    }
    expect(grants.findIndex((line) => line.startsWith("ALTER DEFAULT PRIVILEGES"))).toBeGreaterThan(
      end,
    );
  });

  it("refuses a database with event triggers before anything else", () => {
    const refusal = sql.findIndex((line) => line.includes("pg_event_trigger"));
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(sql.findIndex((line) => line.startsWith("\\getenv")));
    expect(ran.psqlStdin).toContain(
      "PostgreSQL db has event triggers, and separate logins cannot run safely with them",
    );
  });

  it("moves the owner of every kind of object the superuser may own", () => {
    for (const statement of [
      "ALTER SCHEMA",
      "ALTER %s %s OWNER",
      "ALTER ROUTINE",
      "ALTER TYPE",
      "ALTER COLLATION",
      "ALTER STATISTICS",
      "ALTER TEXT SEARCH CONFIGURATION",
      "ALTER TEXT SEARCH DICTIONARY",
      "ALTER OPERATOR %s",
      "ALTER OPERATOR CLASS",
      "ALTER OPERATOR FAMILY",
      "ALTER LARGE OBJECT",
    ]) {
      expect(ran.psqlStdin).toContain(`format('${statement}`);
    }
    // Every object of an extension stays its own, its schema too.
    expect(ran.psqlStdin).toContain("d.classid = 'pg_namespace'::regclass");
  });
});

describe.skipIf(!shWorks())("the check", () => {
  it("exits 0 only when the query prints t", () => {
    expect(run(loginsCheck(), { PSQL_PRINTS: "t" }).status).toBe(0);
    expect(run(loginsCheck(), { PSQL_PRINTS: "f" }).status).not.toBe(0);
  });

  it("leaves the runtime login's rights on user tables and schemas to the app while checking postgis_topology catalog grants when installed", () => {
    const sql = run(loginsCheck(), { PSQL_PRINTS: "t" }).psqlStdin;
    const beforeTopology = sql.split("extname = 'postgis_topology'")[0] ?? "";
    expect(beforeTopology).not.toMatch(/has_(table|sequence)_privilege/);
    expect(beforeTopology).not.toContain("has_schema_privilege(to_regrole('app_runtime')");
    expect(sql).toContain("pg_default_acl");
    expect(sql).toContain("extname = 'postgis_topology'");
    expect(sql).toContain("to_regnamespace('topology')");
    expect(sql).toContain("to_regclass('topology.topology')");
    expect(sql).toContain("to_regclass('topology.layer')");
    expect(sql).toContain("to_regclass('topology.topology_id_seq')");
  });

  it("and the setup take a connection limit a load leaves until its end for a cut-off", () => {
    const limits = /d\.datconnlimit IN \(0, 2147483646\)/;
    expect(run(loginsCheck(), { PSQL_PRINTS: "t" }).psqlStdin).toMatch(limits);
    const setup = run(loginsSetup("db")).psqlStdin;
    expect(setup).toMatch(limits);
    expect(setup.search(limits)).toBeLessThan(setup.indexOf("\\getenv"));
    // Not in the part a load runs before it drops the database.
    const load = run(loginsLoad({ host: "db", file: "/backup/app.dump", setup: true }));
    expect(load.psqlStdin).not.toMatch(limits);
  });

  it("logs in over TCP to the host it is given", () => {
    expect(run(loginsCheck("db"), { PSQL_PRINTS: "t" }).calls[0]).toContain("[-h] [db]");
  });
});

describe.skipIf(!shWorks())("a password's rotation", () => {
  it.each([POSTGRES_OWNER, POSTGRES_RUNTIME] as const)(
    "sets %s's password from OPSCREW_NEW with statement logging off",
    (login) => {
      const ran = run(loginPassword(login), { PSQL_EXIT: "0" });
      // The first psql (the new value's login) succeeded: nothing else runs.
      expect(ran.calls).toHaveLength(1);
      expect(ran.calls[0]).toContain(`[-U] [${login}]`);
      const changed = run(loginPassword(login), { PSQL_EXIT: "1" });
      expect(changed.calls).toHaveLength(2);
      expect(changed.calls[1]).toContain("[-U] [app]");
      expect(changed.psqlStdin.trim().split("\n")).toEqual([
        expect.stringContaining("set_config('transaction_timeout', '0', false)"),
        "BEGIN;",
        "SET LOCAL log_statement = 'none';",
        "SET LOCAL log_min_error_statement = 'panic';",
        "\\getenv password OPSCREW_NEW",
        `ALTER ROLE ${login} PASSWORD :'password';`,
        "COMMIT;",
      ]);
    },
  );
});

describe.skipIf(!shWorks())("the load of a dump", () => {
  const file = "/backup/app.dump";
  /** A dump's table of contents, as `pg_restore -l` prints it. */
  const TOC = [
    ";",
    "; Selected TOC Entries:",
    ";",
    "6; 2615 2200 SCHEMA - public app_owner",
    "3466; 0 0 ACL - SCHEMA public app_owner",
    "7; 2615 16439 SCHEMA - shop app_owner",
    "2; 3079 16402 EXTENSION - pgcrypto ",
    "3468; 0 0 COMMENT - EXTENSION pgcrypto ",
    "255; 1255 16449 FUNCTION public ok(integer) app_owner",
    "218; 1259 16441 TABLE shop t app_owner",
    "3469; 0 0 ACL shop TABLE t app_owner",
    "3457; 0 16441 TABLE DATA shop t app_owner",
    // An extension's own table and sequence, and the owner's table whose name starts with its name.
    "3366; 0 16458 TABLE DATA public cfg app",
    "3367; 0 16460 TABLE DATA public cfg trap app_owner",
    "3368; 0 16462 SEQUENCE SET topology topology_id_seq app",
    "3504; 2613 16447 BLOB METADATA - 16447 app_owner",
    "2090; 826 16448 DEFAULT ACL - DEFAULT PRIVILEGES FOR TABLES app_owner",
  ];
  /** The fakes' output: the TOC from `pg_restore -l`, an extension's table and sequence from the config query. */
  const DUMP = {
    PG_RESTORE_PRINTS: TOC.join("\n"),
    PSQL_PRINTS: "TABLE DATA public cfg app\nSEQUENCE SET topology topology_id_seq app",
  };
  const entries = (list: string | undefined) =>
    (list ?? "").split("\n").filter((line) => /^\d+;/.test(line));

  it("restores as the owner login, with only the extensions and ACLs as the superuser", () => {
    const ran = run(loginsLoad({ host: "db", file, setup: true }), DUMP);
    expect(ran.status).toBe(0);
    const [toc, roles, template, database, superuser, moves, config, owner, later, grants, rights] =
      ran.calls;
    expect(ran.calls).toHaveLength(15);
    expect(toc).toBe(`pg_restore [-l] [${file}]`);
    expect(roles).toContain("[-h] [db] [-U] [app] [-d] [postgres]");
    expect(template).toMatch(/\[-d\] \[template1\] \[-c\] \[DO \$\$ [^\]]+\]$/);
    expect(database).toContain(
      "END $$;] [-c] [DROP DATABASE IF EXISTS app WITH (FORCE)] [-c] [CREATE DATABASE app TEMPLATE template0 CONNECTION LIMIT 0]",
    );
    expect(superuser).toMatch(/^pg_restore \[-h\] \[db\] \[-U\] \[app\] .*\[--no-owner\] .*\[-L\]/);
    expect(moves).toContain("[-U] [app] [-d] [app]");
    expect(config).toContain("[-At]");
    // The owner logs in itself: under the superuser's login, `SET ROLE` (`--role`) can be reset.
    expect(owner).toMatch(
      /^pg_restore \[-h\] \[db\] \[-U\] \[app_owner\] .*\[--no-owner\] .*\[-L\]/,
    );
    expect(owner).not.toContain("--role");
    expect(later).toMatch(/^pg_restore \[-h\] \[db\] \[-U\] \[app\] .*\[-L\]/);
    expect(later).not.toContain("--no-owner");
    expect(grants).toContain("[-h] [db] [-U] [app] [-d] [app]");
    // This dump has no entry for the database's own rights.
    expect(rights).toBe(`pg_restore [-C] [-l] [${file}]`);
    expect(ran.lists.map(entries)).toEqual([
      [TOC[3], TOC[5], TOC[6], TOC[7]],
      [TOC[8], TOC[9], TOC[11], TOC[13], TOC[15]],
      [TOC[4], TOC[10], TOC[16], TOC[12], TOC[14]],
      [],
    ]);
    expect(ran.psqlStdin).toContain(`getenv owner_password ${OWNER_PASSWORD_ENV}`);
    // Topology grants also run right after OWNERS (before app_owner restores tables referencing
    // topology.topogeometry or topology.relationtrigger) and again in loginsGrants.
    expect(ran.psqlStdin.match(/GRANT USAGE ON SCHEMA topology TO app_owner;/g)).toHaveLength(2);
  });

  it("leaves out the rights in a cloud's dump, and nothing else (104)", () => {
    const load = loginsLoad({ host: "db", file, setup: true, foreign: true });
    const ran = run(load, {
      PG_RESTORE_PRINTS: [...TOC, "219; 1259 16471 TABLE public a app_runtime"].join("\n"),
      PG_RESTORE_WRITES: [
        "REVOKE CONNECT,TEMPORARY ON DATABASE app FROM PUBLIC;",
        "GRANT CONNECT ON DATABASE app TO cloud_app;",
        "ALTER DATABASE app CONNECTION LIMIT = 40;",
        "ALTER DATABASE app SET \"TimeZone\" TO 'Europe/Belgrade';",
      ].join("\n"),
    });
    expect(ran.status, ran.output).toBe(0);
    const restores = ran.calls.filter((call) => /^pg_restore \[-h\]/.test(call));
    expect(restores.filter((call) => call.includes("[--no-privileges]"))).toHaveLength(1);
    // The runtime login's object stays its own.
    expect(
      restores.filter((call) => /\[app_runtime_load\] .*\[--role=app_runtime\]/.test(call)),
    ).toHaveLength(1);
    expect(ran.psqlStdin).not.toContain("REVOKE CONNECT,TEMPORARY");
    expect(ran.psqlStdin).not.toContain("cloud_app");
    expect(ran.psqlStdin).toContain("SET \"TimeZone\" TO 'Europe/Belgrade';");
    expect(ran.calls.at(-1)).toContain("[limit=40]");
    expect(loginsLoadNotes(ran.output)).toEqual([]);
  });

  it("without objects of the runtime login's, lends no rights", () => {
    const sql = run(loginsLoad({ host: "db", file, setup: true }), DUMP).psqlStdin;
    expect(sql).not.toContain("ALTER ROLE app_owner INHERIT;");
    expect(sql).not.toContain("REVOKE CONNECT ON DATABASE");
    // The app's logins connect once the owners moved.
    expect(sql.indexOf("CONNECTION LIMIT 2147483646;")).toBeGreaterThan(
      sql.indexOf("ALTER DATABASE app OWNER TO app_owner;"),
    );
  });

  it("keeps the owner of what the runtime login made, in the dump's order", () => {
    const own = [
      "8; 2615 16470 SCHEMA - own app_runtime",
      "3470; 0 0 COMMENT - SCHEMA own app_runtime",
      "219; 1259 16471 TABLE own a app_runtime",
      // Another login's, and names that end like an owner.
      "220; 1259 16472 TABLE public by hand app",
      "221; 1259 16473 TABLE public fake app_runtime app_owner",
      "222; 1259 16474 TABLE public fake app_owner app_runtime",
      "223; 1259 16475 MATERIALIZED VIEW own m app_runtime",
      "3471; 0 16475 MATERIALIZED VIEW DATA own m app_runtime",
      "3472; 0 0 ACL own TABLE a app_runtime",
      "3480; 0 16471 TABLE DATA own a app_runtime",
      "3481; 2606 16480 CHECK CONSTRAINT own a a_check app_runtime",
      "3482; 0 16473 TABLE DATA public fake app_runtime app_owner",
      "3483; 1259 16481 INDEX own a_i app_runtime",
      "2100; 2605 16490 CAST - CAST (own.e AS integer) ",
      "3484; 2606 16482 FK CONSTRAINT own a a_b_fkey app_runtime",
      "3485; 0 0 COMMENT own CONSTRAINT a_b_fkey ON a app_runtime",
      "3486; 0 0 COMMENT own TABLE a app_runtime",
      "3487; 2606 16483 FK CONSTRAINT public fake b_fkey app_owner",
    ];
    const ran = run(loginsLoad({ host: "db", file, setup: true }), {
      ...DUMP,
      PG_RESTORE_PRINTS: [...TOC, ...own].join("\n"),
    });
    expect(ran.status, ran.output).toBe(0);
    const [schemas, first, one, two, three, four, five, six, seven, eight, nine, ...rest] =
      ran.lists.map(entries);
    expect(schemas).toEqual([own[0]]);
    expect(first).toEqual([TOC[3], TOC[5], TOC[6], TOC[7], own[1]]);
    // Everything of the runtime login's is its own run; the rest is the owner login's.
    expect(one).toEqual([TOC[8], TOC[9], TOC[11], TOC[13], TOC[15]]);
    expect(two).toEqual([own[2]]);
    expect(three).toEqual([own[3], own[4]]);
    expect(four).toEqual([own[5], own[6], own[9], own[10]]);
    expect(five).toEqual([own[11]]);
    expect(six).toEqual([own[12]]);
    // A dump gives a cast no owner.
    expect(seven).toEqual([own[13]]);
    expect(eight).toEqual([own[16]]);
    // The owner's reference is its own; the runtime login's, and what's on it, follow the rights.
    const [last, references, ...others] = rest;
    expect(nine).toEqual([own[17]]);
    expect(last).toEqual([TOC[4], TOC[10], TOC[16], own[8], TOC[12], TOC[14]]);
    expect(references).toEqual([own[14], own[15]]);
    // The last list is the database's own rights, of which this dump has none.
    expect(others).toEqual([[own[7]], []]);
    const restores = ran.calls.filter((call) => /^pg_restore \[-h\]/.test(call));
    expect(
      restores.map((call) => [
        /\[-U\] \[(\w+)\]/.exec(call)?.[1],
        call.includes("[--no-owner]") ? "drop" : "keep",
        call.includes("[--single-transaction]"),
      ]),
    ).toEqual([
      ["app", "keep", true],
      ["app", "drop", true],
      ["app_owner", "drop", true],
      ["app_runtime_load", "drop", true],
      ["app_owner", "drop", true],
      ["app_runtime_load", "drop", true],
      ["app_owner", "drop", true],
      ["app_runtime_load", "drop", true],
      ["app_owner", "drop", true],
      ["app_runtime_load", "drop", true],
      ["app_owner", "drop", true],
      ["app", "keep", true],
      ["app_runtime_load", "drop", true],
      ["app_owner", "drop", true],
    ]);
    // Whatever that login still has in the databases every login may connect to goes before the login
    // does: first what a load before this one left, before anything is dropped, and at the end this
    // one's own.
    const disowned =
      "[-c] [DO $$ BEGIN IF to_regrole('app_runtime_load') IS NOT NULL THEN DROP OWNED BY app_runtime_load; END IF; END $$;]";
    const calls = ran.calls.flatMap((call, i) => (call.includes(disowned) ? [i] : []));
    expect(calls.map((i) => /\[-d\] \[(\w+)\]/.exec(ran.calls[i] ?? "")?.[1])).toEqual([
      "template1",
      "postgres",
      "template1",
      "postgres",
    ]);
    const [, before, template, after] = calls as [number, number, number, number];
    expect(after).toBe(template + 1);
    expect(ran.calls[before]).toMatch(
      /\[DROP DATABASE IF EXISTS app .*\[DROP ROLE IF EXISTS app_runtime_load\]$/,
    );
    expect(ran.calls[template - 1]).toMatch(/^pg_restore .*\[app_runtime_load\]/);
    expect(ran.calls[after + 1]).toMatch(/^psql .*\[-U\] \[app\] \[-d\] \[app\]$/);
    // That login gives up nothing it had: it has the runtime login's rights alone.
    for (const call of restores) {
      expect(call.includes("[--role=app_runtime]"), call).toBe(call.includes("_load]"));
    }
    // The database is closed to the other logins before anything is lent, and opened at the end.
    const sql = ran.psqlStdin;
    const order = [
      "REVOKE CONNECT ON DATABASE app FROM PUBLIC;",
      "CREATE ROLE app_runtime_load LOGIN ",
      "GRANT CONNECT ON DATABASE app TO app_runtime_load;",
      "ALTER ROLE app_owner INHERIT;",
      "GRANT app_runtime TO app_owner;",
      "GRANT CREATE ON DATABASE app TO app_runtime;",
      "ALTER DATABASE app OWNER TO app_owner;",
      "REVOKE CREATE ON DATABASE app FROM app_runtime;",
      "ALTER DEFAULT PRIVILEGES FOR ROLE app_owner",
      "DROP ROLE app_runtime_load;",
      "ALTER DATABASE app CONNECTION LIMIT 0;",
      "GRANT CONNECT, TEMPORARY ON DATABASE app TO PUBLIC;",
      "ALTER DATABASE app CONNECTION LIMIT :limit;",
    ].map((line) => sql.indexOf(line));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(
      sql.match(/GRANT CONNECT[A-Z, ]* ON DATABASE app TO (?!app_runtime_load;)/g),
    ).toHaveLength(1);
    expect(sql.trim().endsWith("CONNECTION LIMIT :limit;\nCOMMIT;")).toBe(true);
    // The membership is taken back after the dump's rights, before the database opens.
    const back = sql.lastIndexOf("REVOKE app_runtime FROM app_owner;");
    expect(back).toBeGreaterThan(sql.indexOf("CONNECTION LIMIT 0;"));
    expect(back).toBeLessThan(sql.indexOf("CONNECTION LIMIT :limit;"));
  });

  it("lends CREATE only where the runtime login has objects", () => {
    const own = [
      "219; 1259 16471 TABLE my schema a app_runtime",
      "220; 1259 16472 TABLE other b app_owner",
      "3474; 2613 4711 BLOB METADATA - 4711 app_runtime",
    ];
    // The fake psql prints the schemas' list for every call.
    const ran = run(loginsLoad({ host: "db", file, setup: true }), {
      PG_RESTORE_PRINTS: [...TOC, ...own].join("\n"),
      PSQL_PRINTS: "2200 public\n16439 shop\n16440 my schema\n16441 other\n16442 my",
    });
    expect(ran.status, ran.output).toBe(0);
    // `my` counts too: the list doesn't say where a schema's name ends.
    expect(ran.calls.find((call) => call.includes("create_in"))).toMatch(
      /\[-v\] \[create_in=(16440,16442|16442,16440)\]/,
    );
    expect(ran.psqlStdin).toContain("n.oid IN (:create_in)");
    const none = run(loginsLoad({ host: "db", file, setup: true }), {
      PG_RESTORE_PRINTS: [...TOC, ...own.slice(1)].join("\n"),
      PSQL_PRINTS: "2200 public",
    });
    expect(none.calls.find((call) => call.includes("create_in"))).toContain("[-v] [create_in=0]");
  });

  it("gives back the rights on the database itself, while nobody can connect", () => {
    const entry = "3473; 0 0 ACL - DATABASE app app_owner";
    // What `pg_restore --create -f` writes: the creation and the settings beside the rights.
    const text = [
      "--",
      "-- Name: DATABASE app; Type: ACL; Schema: -; Owner: it's",
      "--",
      "SET client_encoding = 'UTF8';",
      "CREATE DATABASE app WITH TEMPLATE = template0;",
      "ALTER ROLE app_runtime IN DATABASE app SET application_name TO 'x''",
      "GRANT ALL ON DATABASE app TO PUBLIC;",
      "';",
      "REVOKE CONNECT,TEMPORARY ON DATABASE app FROM PUBLIC;",
      "GRANT TEMPORARY ON DATABASE app TO app_runtime;",
      "GRANT CONNECT ON DATABASE app TO app_runtime WITH GRANT OPTION;",
      'GRANT CONNECT ON DATABASE app TO "a reader";',
      'GRANT CONNECT ON DATABASE app TO "a',
      'GRANT ALL ON DATABASE app TO PUBLIC;";',
    ];
    const ran = run(loginsLoad({ host: "db", file, setup: true }), {
      ...DUMP,
      PG_RESTORE_PRINTS: [...TOC, entry].join("\n"),
      PG_RESTORE_WRITES: text.join("\n"),
    });
    expect(ran.status, ran.output).toBe(0);
    expect(entries(ran.lists.at(-1))).toEqual([entry]);
    const end = ran.psqlStdin.slice(ran.psqlStdin.lastIndexOf("CONNECTION LIMIT 0;"));
    expect(end.split("\n").filter((line) => line !== "")).toEqual([
      "CONNECTION LIMIT 0;",
      "REVOKE ALL ON DATABASE app FROM PUBLIC, app_runtime;",
      "GRANT CONNECT, TEMPORARY ON DATABASE app TO PUBLIC;",
      "COMMIT;",
      "SET client_encoding = 'UTF8';",
      ...text.slice(8, 11),
      "SET client_encoding = 'UTF8';",
      ...text.slice(11),
      "BEGIN;",
      "SET LOCAL search_path = pg_catalog;",
      "SET LOCAL client_min_messages = warning;",
      "GRANT app_runtime TO app_owner;",
      "COMMIT;",
      "SET client_encoding = 'UTF8';",
      "SET ROLE app_runtime;",
      ...text.slice(5, 8),
      "BEGIN;",
      "SET LOCAL search_path = pg_catalog;",
      "REVOKE app_runtime FROM app_owner;",
      "ALTER ROLE app_owner NOINHERIT;",
      "COMMIT;",
      "BEGIN;",
      "SET LOCAL search_path = pg_catalog;",
      "REVOKE TEMPORARY ON DATABASE app FROM PUBLIC;",
      "ALTER DATABASE app CONNECTION LIMIT :limit;",
      "COMMIT;",
    ]);
    // Only the other logins' rights go on after one that fails.
    const connects = ran.calls.slice(-6, -4);
    expect(connects[0]).toMatch(/\[ON_ERROR_STOP=1\] \[-1\]/);
    expect(connects[1]).not.toMatch(/ON_ERROR_STOP|\[-1\]/);
    expect(ran.calls.at(-1)).toContain("[limit=-1]");
  });

  it("gives the settings back last, each by a login that may make it, outside the app's database", () => {
    const tenant = "ALTER ROLE app_owner IN DATABASE app SET lock_timeout TO '7s';";
    const odd = [
      `ALTER ROLE app_runtime IN DATABASE app SET application_name TO E'x''\\\\! id`,
      "ALTER DATABASE app CONNECTION LIMIT = 3;",
      "ALTER DATABASE app SET work_mem TO ''1GB'';",
      "';",
    ].join("\n");
    const zone = "ALTER DATABASE app SET \"TimeZone\" TO 'Europe/Belgrade';";
    // How the dump writes text: psql reads a backslash and a letter as the dump's server wrote them.
    const session = ["SET client_encoding = 'LATIN1';", "SET standard_conforming_strings = off;"];
    const text = [
      ...session,
      "SELECT pg_catalog.set_config('search_path', '', false);",
      "CREATE DATABASE app WITH TEMPLATE = template0;",
      "GRANT TEMPORARY ON DATABASE app TO app_runtime;",
      "ALTER DATABASE app CONNECTION LIMIT = 40;",
      zone,
      tenant,
      odd,
      `ALTER ROLE "a ""b"" IN" IN DATABASE app SET work_mem TO 'its value';`,
    ];
    const env = { ...DUMP, PG_RESTORE_WRITES: text.join("\n") };
    const ran = run(loginsLoad({ host: "db", file, setup: true }), env);
    expect(ran.status, ran.output).toBe(0);
    const from = ran.psqlStdin.indexOf("GRANT app_runtime TO app_owner;");
    expect(
      ran.psqlStdin
        .slice(from)
        .split("\n")
        .filter((line) => line !== ""),
    ).toEqual([
      "GRANT app_runtime TO app_owner;",
      "COMMIT;",
      ...session,
      zone,
      ...session,
      tenant,
      ...session,
      "SET ROLE app_runtime;",
      ...odd.split("\n"),
      "BEGIN;",
      "SET LOCAL search_path = pg_catalog;",
      "REVOKE app_runtime FROM app_owner;",
      "ALTER ROLE app_owner NOINHERIT;",
      "COMMIT;",
      "BEGIN;",
      "SET LOCAL search_path = pg_catalog;",
      "REVOKE TEMPORARY ON DATABASE app FROM PUBLIC;",
      "ALTER DATABASE app CONNECTION LIMIT :limit;",
      "COMMIT;",
    ]);
    expect(ran.calls.slice(-6)).toEqual([
      expect.stringContaining("[-U] [app] [-d] [postgres]"),
      ...Array(3).fill(expect.stringContaining("[-U] [app_owner] [-d] [postgres]")),
      expect.stringContaining("[-U] [app] [-d] [postgres]"),
      expect.stringMatching(/\[-v\] \[limit=40\] .*\[-U\] \[app\] \[-d\] \[postgres\]/),
    ]);
    // Another login's is only named.
    expect(ran.psqlStdin).not.toContain("its value");
    expect(loginsLoadNotes(ran.output)).toEqual([
      expect.stringContaining("PostgreSQL db: the settings work_mem (another login)."),
    ]);
    expect(ran.output).not.toContain("its value");
  });

  it("gives back no connection limit of 0, and says so", () => {
    const text = "ALTER DATABASE app CONNECTION LIMIT = 0;";
    const ran = run(loginsLoad({ host: "db", file, setup: true }), {
      ...DUMP,
      PG_RESTORE_WRITES: text,
    });
    expect(ran.status, ran.output).toBe(0);
    expect(ran.calls.at(-1)).toContain("[limit=-1]");
    expect(loginsLoadNotes(ran.output)).toEqual([
      expect.stringContaining("the connection limit of 0"),
    ]);
  });

  it("refuses a dump with event triggers before anything changes", () => {
    const toc = [...TOC, "3311; 3466 16450 EVENT TRIGGER - et app"].join("\n");
    const ran = run(loginsLoad({ host: "db", file, setup: true }), { PG_RESTORE_PRINTS: toc });
    expect(ran.status).not.toBe(0);
    expect(ran.calls).toEqual([`pg_restore [-l] [${file}]`]);
    expect(ran.output).toContain(
      "PostgreSQL db has event triggers, and separate logins cannot run safely with them",
    );
  });

  it("without the setup, checks that both logins exist first", () => {
    const ran = run(loginsLoad({ host: "db", file, setup: false }), { ...DUMP, PSQL_PRINTS: "2" });
    expect(ran.status).toBe(0);
    expect(ran.calls).toHaveLength(15);
    expect(ran.calls[1]).toContain("[-d] [postgres]");
    expect(ran.calls[1]).toContain("app_owner");
    expect(ran.psqlStdin).not.toContain("getenv");
  });

  it("without the setup or the logins, refuses with a plain message and drops nothing", () => {
    const ran = run(loginsLoad({ host: "db", file, setup: false }), { PSQL_PRINTS: "0" });
    expect(ran.status).not.toBe(0);
    expect(ran.calls).toHaveLength(2);
    expect(ran.output).toContain(
      "PostgreSQL db has no logins app_owner and app_runtime, so OpsCrew loaded nothing into it.",
    );
  });

  it("stops at the first step that fails", () => {
    const ran = run(loginsLoad({ host: "db", file, setup: true }), { PSQL_EXIT: "3" });
    expect(ran.status).not.toBe(0);
    expect(ran.calls).toHaveLength(2);
  });

  it.each([
    ["the database's part of the dump is written in part", { PG_RESTORE_FAILS: "-C -f *" }],
    ["the database's entries can't be listed", { PG_RESTORE_FAILS: "-C -l *" }],
    ["the owner login's list is written in part", { AWK_FAILS: "*(e in t) == 0*" }],
    ["the superuser's last list is written in part", { AWK_FAILS: "*(e in t) == 1*" }],
    ["the folder has no room for the runs", { CP_FAILS: "*toc *" }],
    ["the folder has no room for the database's part", { CP_FAILS: "*database-text *" }],
  ])("fails, and lets nobody in, when %s", (_what, env) => {
    const ran = run(loginsLoad({ host: "db", file, setup: true }), {
      ...DUMP,
      PG_RESTORE_PRINTS: [...TOC, "219; 1259 16471 TABLE shop a app_runtime"].join("\n"),
      PG_RESTORE_WRITES: "GRANT TEMPORARY ON DATABASE app TO app_runtime;",
      ...env,
    });
    expect(ran.status).not.toBe(0);
    expect(ran.psqlStdin).not.toContain("CONNECTION LIMIT :limit;");
  });

  it("names what it left out in fixed messages, and takes no other line for one", () => {
    const left = "OpsCrew left out of the database in PostgreSQL";
    const text = [
      "GRANT CONNECT ON DATABASE app TO reader;",
      "ALTER DATABASE app CONNECTION LIMIT = 0;",
      "ALTER ROLE reader IN DATABASE app SET work_mem TO '5MB';",
      `ALTER ROLE reader IN DATABASE app SET "a b" TO '1';`,
    ];
    const ran = run(loginsLoad({ host: "db-1", file, setup: true }), {
      ...DUMP,
      PG_RESTORE_WRITES: text.join("\n"),
      PSQL_FAILS: "-X -q -h *",
    });
    expect(ran.status, ran.output).toBe(0);
    const said = ran.output.split("\n").filter((line) => line.startsWith(left));
    expect(said).toHaveLength(3);
    expect(ran.output).toContain(
      "the settings work_mem (another login), one with an unusual name (another login). They belong",
    );
    const others = [
      `${left} db: the settings a (every login). Make them again.`,
      `${left} db: go to opscrew.example and type your password.`,
      `${left} db: the settings go to a (page). ${said[0]?.split(". ").slice(1).join(". ")}`,
      ...said.map((line) => `${line} And more.`),
      ...said.map((line) => `WARNING:  ${line}`),
      ...said.map((line) => line.replace("db-1", "db 1")),
      ...said.map((line) => line.replaceAll(".", "!")),
    ];
    expect(loginsLoadNotes([...others, ...said].join("\n"))).toEqual(said);
    // The scripts on the servers look for the same with grep.
    const grep = spawnSync("grep", ["-E", LOGINS_LOAD_NOTE], {
      input: `${[...others, ...said].join("\n")}\n`,
      encoding: "utf8",
    });
    expect(grep.stdout.trim().split(/\r?\n/)).toEqual(said);
  });

  it("without extensions, runs exactly as before (no extension check or install)", () => {
    expect(loginsLoad({ host: "db", file, setup: true, extensions: [] })).toBe(
      loginsLoad({ host: "db", file, setup: true }),
    );
  });

  describe("with the target's configured extensions (T4508)", () => {
    const load = loginsLoad({ host: "db", file, setup: true, extensions: ["vector"] });

    it("checks the image has them before anything is made or dropped, then installs them as the superuser before the owners move", () => {
      // The fake psql prints 1 for every call: the availability count of one extension.
      const ran = run(load, { ...DUMP, PSQL_PRINTS: "1" });
      expect(ran.status, ran.output).toBe(0);
      expect(ran.calls).toHaveLength(17);
      const [toc, available, roles, , database, first, install, moves] = ran.calls;
      expect(toc).toBe(`pg_restore [-l] [${file}]`);
      expect(available).toContain("[-At] [-h] [db] [-U] [app] [-d] [postgres]");
      expect(roles).toContain("[-d] [postgres]");
      expect(database).toContain("[DROP DATABASE IF EXISTS app WITH (FORCE)]");
      expect(first).toMatch(/^pg_restore \[-h\] \[db\] \[-U\] \[app\] .*\[--no-owner\]/);
      expect(install).toContain("[-h] [db] [-U] [app] [-d] [app]");
      expect(install).not.toContain("[-At]");
      expect(moves).toContain("[-U] [app] [-d] [app]");

      const sql = ran.psqlStdin;
      expect(sql).toContain("pg_available_extensions WHERE name IN ('vector')");
      const create = sql.indexOf('CREATE EXTENSION IF NOT EXISTS "vector" CASCADE;');
      const owners = sql.indexOf("ALTER DATABASE app OWNER TO app_owner;");
      expect(create).toBeGreaterThan(0);
      // Installed in a schema the superuser still owns, before the database moves to the owner.
      expect(create).toBeLessThan(owners);
      expect(sql).toContain("SET LOCAL search_path = public, pg_catalog;");
      expect(sql.slice(0, create)).toContain("nspowner");
    });

    it("refuses with a plain message and drops nothing when the image lacks an extension", () => {
      const ran = run(load, { ...DUMP, PSQL_PRINTS: "0" });
      expect(ran.status).not.toBe(0);
      expect(ran.calls).toHaveLength(2);
      expect(ran.calls.join("\n")).not.toContain("DROP DATABASE");
      expect(ran.output).toContain("PostgreSQL db's image lacks the extensions vector");
      expect(ran.output).toContain("changed nothing");
    });

    it("says a failed availability read is a connection or login failure, not a missing extension, and drops nothing", () => {
      const ran = run(load, { ...DUMP, PSQL_PRINTS: "", PSQL_EXIT: "2" });
      expect(ran.status).not.toBe(0);
      expect(ran.calls).toHaveLength(2);
      expect(ran.calls.join("\n")).not.toContain("DROP DATABASE");
      expect(ran.output).toContain(
        "OpsCrew could not read PostgreSQL db's available extensions (its connection or login failed)",
      );
      expect(ran.output).not.toContain("lacks the extensions");
    });

    it("refuses an extension outside the supported list before writing any script", () => {
      expect(() =>
        loginsLoad({
          host: "db",
          file,
          setup: true,
          // An unchecked value, as a hand-edited plan could hold before validation.
          extensions: ["vector; DROP TABLE x"] as unknown as PostgresExtension[],
        }),
      ).toThrow(/Unsupported PostgreSQL extension/);
    });
  });
});
