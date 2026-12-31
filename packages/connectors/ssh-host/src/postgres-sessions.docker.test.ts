/**
 * The sessions the server's scripts open on an app's PostgreSQL, on a real one whose owner login made
 * some of PostgreSQL's names a second time, first only in `public` and then also before PostgreSQL's
 * own: a device's and the monitoring login's state, making and removal ({@link grantEngine}) and the
 * scheduled check's read of a standby use none of those. And what becomes of a login's sessions and
 * of what it made when it is removed. On PostgreSQL 14, which lets every login create in `public`, a
 * device's can't after its grant, and the app's still can.
 *
 * It needs Docker, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes its container.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  fakeSecret,
  OWN_NAMES_FIRST,
  OWN_NAMES_IN_PUBLIC,
  ownNamesUsed,
} from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MONITOR_GRANT } from "./__fixtures__/helpers";
import { checkKeyCommand } from "./constants";
import { type GrantParams, grantEngine } from "./grant";

const reason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0
      ? "Docker is not available"
      : undefined;
if (reason)
  console.warn(`[connector-ssh-host] skipping PostgreSQL's sessions on Docker: ${reason}`);

const HOOK_MS = 300_000;

describe.skipIf(reason !== undefined).each(["postgres:16-alpine", "postgres:17-alpine"])(
  "the sessions on %s",
  (image) => {
    const name = `opscrew-sessions-${randomBytes(3).toString("hex")}`;
    const env = {
      ...process.env,
      MSYS_NO_PATHCONV: "1",
      MSYS2_ARG_CONV_EXCL: "*",
      POSTGRES_USER: "app",
      POSTGRES_DB: "app",
      POSTGRES_PASSWORD: fakeSecret("generic-password", name),
    };

    function docker(args: string[], input = ""): { status: number | null; output: string } {
      const run = spawnSync("docker", args, { env, input, encoding: "utf8" });
      return { status: run.status, output: `${run.stdout}${run.stderr}` };
    }
    /** `sql` as `login` over the socket, as the image's own tools connect. */
    function psql(login: string, sql: string): string {
      const args = ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", login, "-d", "app"];
      const run = docker(["exec", "-i", name, ...args], sql);
      expect(run.status, run.output).toBe(0);
      return run.output;
    }
    /** `sql` through the script's own client in the container. */
    function grant(params: GrantParams, sql: string): string {
      const run = docker(["exec", "-i", name, "sh", "-c", grantEngine(params).client], sql);
      expect(run.status, run.output).toBe(0);
      return run.output;
    }
    const used = () => ownNamesUsed(docker(["logs", name]).output);

    const DEVICE: GrantParams = {
      service: "db",
      kind: "postgres",
      login: "laptop",
      access: "read-only",
      remove: false,
    };
    const LOGINS: GrantParams[] = [DEVICE, { ...DEVICE, access: "full" }, MONITOR_GRANT];

    /** Each login made, read, given a new password and removed, as the grant step does. */
    function everyLogin(): void {
      for (const params of LOGINS) {
        const engine = grantEngine(params);
        const password = "0".repeat(32);
        const start = engine.prelude;
        grant(params, `${start} ${engine.create.join(password)} ${engine.access}`);
        grant(params, `${start} ${engine.update.join(password)} ${engine.access}`);
        expect(grant(params, engine.state)).toContain(`opscrew-login=${engine.want}`);
        grant(params, `${start} ${engine.drop}`);
        expect(grant(params, engine.state)).toBe("opscrew-read\n");
      }
    }

    beforeAll(async () => {
      const passed = ["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"].flatMap((v) => [
        "-e",
        v,
      ]);
      const started = docker(["run", "-d", "--name", name, ...passed, image]);
      expect(started.status, started.output).toBe(0);
      const deadline = Date.now() + 120_000;
      while (docker(["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app"]).status) {
        if (Date.now() > deadline) throw new Error(`${name} did not start.`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      psql("app", "CREATE ROLE app_owner LOGIN; ALTER DATABASE app OWNER TO app_owner;");
      psql("app", "ALTER SCHEMA public OWNER TO app_owner;");
    }, HOOK_MS);

    afterAll(() => {
      docker(["rm", "-fv", name]);
    }, HOOK_MS);

    it("use none of the names the owner made in public", () => {
      psql("app_owner", OWN_NAMES_IN_PUBLIC);
      everyLogin();
      expect(used()).toEqual([]);
      // The same statement without the fixed settings, and with nothing set on the database.
      psql("app", grantEngine({ ...DEVICE, login: "app_owner" }).state);
      expect(used().length).toBeGreaterThan(0);
      expect(new Set(used())).toEqual(new Set(["app app"]));
    }, 120_000);

    it("use none that the database's own search_path puts first", () => {
      psql("app_owner", OWN_NAMES_FIRST);
      const before = used().length;
      everyLogin();
      const read = /exec -T -e PGOPTIONS='([^']+)' \$s (psql .*?) <\/dev\/null/.exec(
        checkKeyCommand("/srv/storage", true),
      );
      const check = docker([
        ...["exec", "-e", `PGOPTIONS=${read?.[1]}`, name, "sh", "-c", read?.[2] ?? "false"],
      ]);
      expect(check).toEqual({ status: 0, output: "3|f|0\n" });
      expect(used()).toHaveLength(before);
    }, 120_000);

    /** A session of `login`'s that stays open for a while, with a function of its own. */
    function longSession(login: string): Promise<string> {
      const run = spawn("docker", ["exec", "-i", name, "psql", "-X", "-qAt", "-U", login, "app"], {
        env,
      });
      let output = "";
      for (const stream of [run.stdout, run.stderr]) {
        stream.on("data", (part: Buffer) => {
          output += part.toString();
        });
      }
      run.stdin.end(
        [
          "CREATE FUNCTION pg_temp.f() RETURNS text LANGUAGE sql SECURITY DEFINER AS 'SELECT current_user::text';",
          "SELECT 'before ' || pg_temp.f();",
          "SELECT pg_sleep(10);",
          "SELECT 'after ' || pg_temp.f();",
        ].join("\n"),
      );
      return new Promise((resolve) => run.on("close", () => resolve(output)));
    }
    /** `login` made as the grant step makes it. */
    function make(params: GrantParams): void {
      const engine = grantEngine(params);
      grant(params, `${engine.prelude} ${engine.create.join("0".repeat(32))} ${engine.access}`);
    }
    /** The step's removal of the login, whatever comes of it. */
    function remove(params: GrantParams): { status: number | null; output: string } {
      const { client, prelude, drop } = grantEngine(params);
      return docker(["exec", "-i", name, "sh", "-c", client], `${prelude}\n${drop}\n`);
    }
    const read = (sql: string) => psql("app", `SET search_path = pg_catalog; ${sql}`).trim();

    describe.each([true, false])("a login's removal, with an owner login: %s", (separate) => {
      beforeAll(() => {
        psql("app", "ALTER DATABASE app RESET search_path;");
        if (!separate) psql("app", "ALTER ROLE app_owner RENAME TO other_owner;");
      });
      afterAll(() => {
        if (!separate) psql("app", "ALTER ROLE other_owner RENAME TO app_owner;");
      });

      it.each([DEVICE, MONITOR_GRANT])(
        "ends its sessions first: $login",
        async (params) => {
          make(params);
          const session = longSession(params.login);
          const asleep = `SELECT count(*) FROM pg_stat_activity WHERE usename = '${params.login}' AND wait_event = 'PgSleep';`;
          const deadline = Date.now() + 9_000;
          while (read(asleep) !== "1") {
            if (Date.now() > deadline) throw new Error("The login's session did not start.");
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          expect(remove(params)).toEqual({ status: 0, output: "" });
          const output = await session;
          expect(output).toContain(`before ${params.login}`);
          expect(output).not.toContain("after ");
          expect(grant(params, grantEngine(params).state)).toBe("opscrew-read\n");
        },
        60_000,
      );

      it("never gives the superuser what the login made", () => {
        make(DEVICE);
        psql("app", "CREATE SCHEMA drawer; GRANT USAGE, CREATE ON SCHEMA drawer TO laptop;");
        psql(
          "laptop",
          [
            "CREATE FUNCTION drawer.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1';",
            "CREATE TABLE drawer.kept (i int);",
            "INSERT INTO drawer.kept VALUES (1);",
          ].join("\n"),
        );
        const owner = "SELECT relowner::regrole FROM pg_class WHERE relname = 'kept';";
        const removed = remove(DEVICE);
        if (separate) {
          expect(removed).toEqual({ status: 0, output: "" });
          expect(read(owner)).toBe("app_owner");
        } else {
          // Nothing with rows in it is deleted, and the login is closed already.
          expect(removed.status).not.toBe(0);
          expect(removed.output).toContain("The login laptop can no longer log in");
          expect(read(owner)).toBe("laptop");
          expect(read("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'laptop';")).toBe("f");
          psql("app", "ALTER TABLE drawer.kept OWNER TO other_owner;");
          expect(remove(DEVICE)).toEqual({ status: 0, output: "" });
        }
        expect(read("SELECT count(*) FROM pg_proc WHERE proname = 'f';")).toBe("0");
        expect(
          psql("app", "SELECT i FROM drawer.kept; DROP TABLE drawer.kept; DROP SCHEMA drawer;"),
        ).toBe("1\n");
        expect(grant(DEVICE, grantEngine(DEVICE).state)).toBe("opscrew-read\n");
      }, 60_000);
    });
  },
);

describe.skipIf(reason !== undefined)("a device's login on postgres:14-alpine", () => {
  const name = `opscrew-sessions-${randomBytes(3).toString("hex")}`;
  const env = { ...process.env, POSTGRES_PASSWORD: fakeSecret("generic-password", name) };
  const engine = grantEngine({
    service: "db",
    kind: "postgres",
    login: "laptop",
    access: "read-only",
    remove: false,
  });
  function docker(args: string[], input = ""): { status: number | null; output: string } {
    const run = spawnSync("docker", args, { env, input, encoding: "utf8" });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  }
  const client = (sql: string) => docker(["exec", "-i", name, "sh", "-c", engine.client], sql);
  const as = (login: string, sql: string) =>
    docker(["exec", "-i", name, "psql", "-X", "-qAt", "-U", login, "-d", "app"], `${sql}\n`);

  beforeAll(async () => {
    const user = ["-e", "POSTGRES_USER=app", "-e", "POSTGRES_DB=app", "-e", "POSTGRES_PASSWORD"];
    const started = docker(["run", "-d", "--name", name, ...user, "postgres:14-alpine"]);
    expect(started.status, started.output).toBe(0);
    const deadline = Date.now() + 120_000;
    while (docker(["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "app"]).status) {
      if (Date.now() > deadline) throw new Error(`${name} did not start.`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }, HOOK_MS);

  afterAll(() => {
    docker(["rm", "-fv", name]);
  }, HOOK_MS);

  it("creates nothing in public, where the app's own still does", () => {
    const f = "CREATE FUNCTION public.f() RETURNS int LANGUAGE sql AS 'SELECT 1';";
    // A grant of an earlier OpsCrew, which left every login that right.
    const before =
      'CREATE ROLE "laptop" WITH LOGIN; GRANT pg_read_all_data TO "laptop"; CREATE TABLE public.items (id int);';
    expect(client(before)).toEqual({ status: 0, output: "" });
    expect(client(engine.state).output).toContain("opscrew-login=other");
    expect(as("laptop", `${f} DROP FUNCTION public.f();`)).toEqual({ status: 0, output: "" });

    expect(client(`${engine.prelude} ${engine.access}`)).toEqual({ status: 0, output: "" });
    expect(client(engine.state).output).toContain("opscrew-login=read-only");
    expect(as("laptop", f).output).toContain("permission denied for schema public");
    expect(as("laptop", "SELECT count(*) FROM public.items;").output).toBe("0\n");
    // The app's one login is the superuser.
    const own =
      "CREATE TABLE public.more (id int); DROP TABLE public.more; DROP TABLE public.items;";
    expect(as("app", own)).toEqual({ status: 0, output: "" });
  }, 60_000);

  it("gets its access in a database without the schema public too", () => {
    const start = `${engine.prelude} ${engine.drop}`;
    const made = `${engine.prelude} ${engine.create.join("0".repeat(32))} ${engine.access}`;
    expect(client(start)).toEqual({ status: 0, output: "" });
    expect(as("app", "DROP SCHEMA public;")).toEqual({ status: 0, output: "" });
    expect(client(made)).toEqual({ status: 0, output: "" });
    expect(client(engine.state).output).toContain("opscrew-login=read-only");
  }, 60_000);
});

describe.skipIf(reason !== undefined).each([
  ["mysql", "mysql:8.4", "MYSQL_ROOT_PASSWORD"],
  ["mariadb", "mariadb:10.11", "MARIADB_ROOT_PASSWORD"],
] as const)("a login removed from %s", (kind, image, variable) => {
  const name = `opscrew-sessions-${randomBytes(3).toString("hex")}`;
  const env = {
    ...process.env,
    [variable]: fakeSecret("generic-password", name),
    MYSQL_PWD: "0".repeat(32),
  };
  const engine = grantEngine({
    service: "db",
    kind,
    login: "laptop",
    access: "full",
    remove: false,
  });
  function docker(args: string[], input = ""): { status: number | null; output: string } {
    const run = spawnSync("docker", args, { env, input, encoding: "utf8" });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  }
  /** `sql` through the step's own client, which signs in as root. */
  const client = (sql: string) =>
    docker(["exec", "-i", name, "bash", "-c", engine.rootClient ?? "false"], sql);

  beforeAll(async () => {
    const started = docker(["run", "-d", "--name", name, "-e", variable, image]);
    expect(started.status, started.output).toBe(0);
    const deadline = Date.now() + 240_000;
    // The image's first start is on the socket alone: only the real one listens on TCP.
    const ready = `${kind} -h 127.0.0.1 -u nobody 2>&1 | grep -q "Access denied"`;
    while (docker(["exec", name, "bash", "-c", ready]).status !== 0) {
      if (Date.now() > deadline) throw new Error(`${name} did not start.`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }, HOOK_MS);

  afterAll(() => {
    docker(["rm", "-fv", name]);
  }, HOOK_MS);

  it("keeps no session", async () => {
    const made = client(
      `CREATE DATABASE app; ${engine.create.join("0".repeat(32))} ${engine.access}`,
    );
    expect(made).toEqual({ status: 0, output: "" });
    const open = spawn(
      "docker",
      ["exec", "-e", "MYSQL_PWD", name, kind, "-h", "127.0.0.1", "-u", "laptop", "app"].concat([
        "-e",
        "SELECT SLEEP(40); SELECT 'after';",
      ]),
      { env },
    );
    let output = "";
    open.stdout.on("data", (part: Buffer) => {
      output += part.toString();
    });
    const ended = new Promise((resolve) => open.on("close", resolve));
    const sessions = () => client(engine.sessions ?? "").output.trim();
    const deadline = Date.now() + 20_000;
    while (sessions() === "") {
      if (Date.now() > deadline) throw new Error("The login's session did not start.");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(client(engine.drop)).toEqual({ status: 0, output: "" });
    // Its removal alone leaves the session, which the step then ends.
    expect(sessions()).toMatch(/^KILL \d+;$/);
    expect(client(sessions()).status).toBe(0);
    await ended;
    expect(output).not.toContain("after");
    expect(sessions()).toBe("");
  }, 90_000);
});
