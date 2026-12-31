/**
 * The sessions these packages open on an app's PostgreSQL as its superuser, on a real one whose owner
 * login made some of PostgreSQL's names a second time, before PostgreSQL's own: a move's read of the
 * size, advise's check with its slow queries, the replication readings, and the looks before an
 * extension or a rebuild use none of those, and answer as before.
 *
 * It needs Docker with Compose, so it runs only with OPSCREW_DOCKER_TESTS=1. The run removes its
 * project and folder.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { NodeCommandRunner } from "@opscrew/core";
import {
  fakeSecret,
  OWN_NAMES_FIRST,
  OWN_NAMES_IN_PUBLIC,
  ownNamesUsed,
} from "@opscrew/core/testing";
import { shellQuote } from "@opscrew/iac-templates";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseCommand, HOLD_SCHEMAS, readDatabase, STATEMENTS_SCHEMA } from "../advise/database";
import { enableProbeScript } from "../provision/postgres-enable-extension";
import { rebuildCatalogQueries } from "../provision/postgres-rebuild-host";
import { primaryScript, readingCommand, standbyScript } from "../replica/readings";
import { databaseSize } from "../retarget/server-ops";

const reason =
  process.env.OPSCREW_DOCKER_TESTS !== "1"
    ? "set OPSCREW_DOCKER_TESTS=1 to run it"
    : spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status !== 0
      ? "Docker with Compose is not available"
      : undefined;
if (reason) console.warn(`[agents] skipping PostgreSQL's sessions on Docker: ${reason}`);

const HOOK_MS = 300_000;

describe.skipIf(reason !== undefined).each([16, 17])(
  "the superuser's sessions on PostgreSQL %i",
  (major) => {
    const APP = `opscrew-sessions-${randomBytes(3).toString("hex")}`;
    let dir = "";

    /** This computer's shell as the server's, with the app's folder there in its place here. */
    const runner = new NodeCommandRunner();
    const server: RemoteExec = {
      host: "localhost",
      run: (command, options) =>
        runner.run(
          "sh",
          ["-c", command.replaceAll(new RegExp(`'?/srv/apps/${APP}'?`, "g"), shellQuote(dir))],
          {
            ...(options?.input === undefined ? {} : { input: options.input }),
            ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          },
        ),
    };
    function compose(args: string[], input = ""): string {
      const run = spawnSync("docker", ["compose", ...args], { cwd: dir, input, encoding: "utf8" });
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
      return `${run.stdout}${run.stderr}`;
    }
    const psql = (login: string, sql: string) =>
      compose(
        ["exec", "-T", "db"].concat(
          `psql -X -q -At -v ON_ERROR_STOP=1 -U ${login} -d app`.split(" "),
        ),
        sql,
      );
    const used = () => ownNamesUsed(compose(["logs", "--no-log-prefix", "db"]));
    /** `command`'s output, once it succeeded. */
    async function run(command: string, input?: string): Promise<string> {
      const result = await server.run(command, input === undefined ? {} : { input });
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    }

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "opscrew-sessions-"));
      writeFileSync(
        join(dir, "compose.yaml"),
        [
          `name: ${APP}`,
          "services:",
          "  db:",
          `    image: postgres:${major}-alpine`,
          '    command: ["postgres", "-c", "shared_preload_libraries=pg_stat_statements"]',
          "    environment:",
          "      POSTGRES_USER: app",
          "      POSTGRES_DB: app",
          `      POSTGRES_PASSWORD: ${fakeSecret("generic-password", APP)}`,
          "    healthcheck:",
          '      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U app -d app"]',
          "      interval: 1s",
          "      retries: 60",
          "",
        ].join("\n"),
      );
      compose(["up", "-d", "--wait"]);
      psql(
        "app",
        "CREATE EXTENSION pg_stat_statements; CREATE ROLE app_owner LOGIN; ALTER DATABASE app OWNER TO app_owner; ALTER SCHEMA public OWNER TO app_owner;",
      );
      psql("app_owner", "CREATE TABLE t (id int); INSERT INTO t VALUES (1), (2);");
      psql("app_owner", OWN_NAMES_IN_PUBLIC);
      psql("app_owner", OWN_NAMES_FIRST);
    }, HOOK_MS);

    afterAll(() => {
      spawnSync("docker", ["compose", "down", "-v", "--remove-orphans"], { cwd: dir });
      rmSync(dir, { recursive: true, force: true });
    }, HOOK_MS);

    it("use none of the names the database's owner made", async () => {
      const redact = (text: string) => text;
      const folder = `/srv/apps/${APP}`;
      expect(await databaseSize(server, { redact, folder })).toBeGreaterThan(0);

      const target = { app: APP, server: "app", service: "db", major };
      const { reading, notRead } = await readDatabase(server, {
        ...target,
        granted: true,
        now: () => new Date(),
        redact,
      });
      expect(notRead).toEqual([]);
      expect(reading.publicCreates).toBe(false);
      expect(reading.sizeBytes).toBeGreaterThan(0);
      // The extension's view is found in its own schema.
      expect(JSON.stringify(reading)).toMatch(/INSERT INTO t VALUES/i);

      const command = readingCommand({ app: APP, db: "db" });
      expect(await run(command, primaryScript())).toContain("==opscrew-replica:wal");
      expect(await run(command, standbyScript())).toContain("f");

      expect(await run(enableProbeScript(APP, "db", ["pgcrypto"]))).toContain("avail=pgcrypto|");
      const id = `id="$(docker compose -p ${APP} ps -q db)"`;
      expect(await run([id, ...rebuildCatalogQueries()].join("\n"))).toContain("sizeBytes=");
      expect(used()).toEqual([]);

      // The size read without the fixed settings, so that the log would show the others.
      psql("app", "SELECT pg_database_size('app');");
      expect(used()).toEqual(["app app"]);
    }, 180_000);

    it("keep the schemas' names while advise reads and uses one", async () => {
      const command = databaseCommand(APP, "db");
      const holding = run(
        command,
        `${HOLD_SCHEMAS}\n${STATEMENTS_SCHEMA}\nSELECT pg_sleep(2.5);\nCOMMIT;\n`,
      );
      const sleeping =
        "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name = 'opscrew-advise' AND wait_event = 'PgSleep';";
      const deadline = Date.now() + 10_000;
      while (!psql("app", sleeping).startsWith("1")) {
        if (Date.now() > deadline) throw new Error("The session did not start.");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const rename = (to: string) =>
        spawnSync(
          "docker",
          ["compose", "exec", "-T", "db", "psql", "-X", "-U", "app_owner", "-d", "app"],
          {
            cwd: dir,
            encoding: "utf8",
            input: `SET lock_timeout = '300ms'; ALTER SCHEMA public RENAME TO ${to};`,
          },
        );
      expect(rename("other").stderr).toContain("lock timeout");
      await holding;
      expect(psql("app", "SELECT pg_catalog.to_regnamespace('public') IS NOT NULL;")).toBe("t\n");
    }, 60_000);
  },
);
