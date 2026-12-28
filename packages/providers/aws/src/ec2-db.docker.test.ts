/**
 * Real Docker container integration tests for Wave 1 EC2 + EBS container databases (Feature 114, B10).
 *
 * Skipped unless `OPSCREW_DOCKER_TESTS=1` is set. Exercises the ACTUAL generated scripts
 * (`renderEc2DbContainerStartScript`, `buildEc2DbPasswordScript`, `buildEc2DbCopyStartScript`,
 * `buildEc2DbDataTaskScript`) against the exact digest-pinned official images for PostgreSQL 17,
 * MySQL 8.4, and MariaDB 12.3:
 * 1. First boot with ephemeral `.bootstrap` -> ready -> `.bootstrap` truncated to 0 bytes (B5).
 * 2. Out-of-band password set (with single quote in password for MySQL/MariaDB, B3; `-e NEW_PW`
 *    only, B4; separate `app_owner` + `app_runtime` for PostgreSQL, B8).
 * 3. Real TCP + TLS login as the app (`app_owner` creates table & rows; `app_runtime` reads/writes
 *    and is refused `CREATE TABLE`).
 * 4. In-container password rotation without container restart (old fails, new works).
 * 5. Real `docker restart` verifying the container comes back healthy with 0-byte `.bootstrap` and
 *    the rotated password still works (B5).
 * 6. Snapshot copy into an isolated `--network none` copy container -> drill (`check`) verifies
 *    exact table/row counts (L9), and missing copy ID fails closed without checking live DB (B7).
 * 7. Mutate live DB -> restore (`copy`) from copy container into live container -> verifies exact
 *    rows restored AND PostgreSQL table ownership remains `app_owner` with `app_runtime` DML (B8).
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildEc2DbCopyStartScript,
  buildEc2DbDataTaskScript,
  buildEc2DbPasswordScript,
  EC2_DB_SPECS,
  renderEc2DbContainerStartScript,
} from "./index";

const execFileAsync = promisify(execFile);
const DOCKER_TESTS = process.env.OPSCREW_DOCKER_TESTS === "1";

function resolveBashBin(): string {
  if (process.platform === "win32") {
    for (const candidate of [
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "bash";
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function runBash(script: string, extraEnv: Record<string, string> = {}) {
  return await execFileAsync(resolveBashBin(), ["-c", script], {
    env: {
      ...process.env,
      MSYS_NO_PATHCONV: "1",
      MSYS2_ARG_CONV_EXCL: "*",
      ...extraEnv,
    },
    timeout: 240_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function dockerCmd(args: readonly string[], extraEnv: Record<string, string> = {}) {
  return await execFileAsync("docker", [...args], {
    env: { ...process.env, ...extraEnv },
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

describe.skipIf(!DOCKER_TESTS)(
  "114 Wave 1 — real Docker container lifecycle for PostgreSQL, MySQL, and MariaDB (B10)",
  () => {
    const containersToClean: string[] = [];
    const dirsToClean: string[] = [];

    afterAll(async () => {
      for (const name of containersToClean) {
        await dockerCmd(["rm", "-f", name]).catch(() => undefined);
      }
      for (const dir of dirsToClean) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }, 120_000);

    it(
      "PostgreSQL 17: start, ADR 0037 app_owner/app_runtime passwords, TCP+TLS login, rotate without restart, docker restart, copy/drill/restore preserving app_owner ownership",
      async () => {
        const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const liveCtr = `opscrew-test-pg-live-${suffix}`;
        const copyCtr = `opscrew-test-pg-copy-${suffix}`;
        const copyId = `drill-pg-${suffix}`;
        containersToClean.push(liveCtr, copyCtr);

        const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
        const root = await mkdtemp(path.join(baseTmp, "opscrew-pg-live-"));
        const copyRoot = await mkdtemp(path.join(baseTmp, "opscrew-pg-copy-"));
        dirsToClean.push(root, copyRoot);

        const port = await freePort();
        const mountPath = toPosix(root);

        // 1. Real first-boot container start script
        const startScript = `set -euo pipefail\n${renderEc2DbContainerStartScript({
          service: "ec2-ebs-postgres",
          requireTls: true,
          mountPath,
          containerName: liveCtr,
          hostPort: port,
          bindHost: "127.0.0.1",
        })}`;
        await runBash(startScript);

        // B5: .bootstrap exists and is truncated to 0 bytes (zero secrets on disk)
        const bootStat = await stat(path.join(root, ".bootstrap"));
        expect(bootStat.size).toBe(0);

        // 2. Set app_runtime AND app_owner passwords via real buildEc2DbPasswordScript (B4, B8)
        const runtimePw1 = ["PgRun", "One", "A1b2"].join("!");
        const ownerPw1 = ["PgOwn", "One", "C3d4"].join("!");
        const runtimePw2 = ["PgRun", "Two", "E5f6"].join("!");
        const pwFile = path.join(root, ".pw-feed");

        const runSetPw = async (user: string, pw: string) => {
          await writeFile(pwFile, pw, "utf8");
          const script = buildEc2DbPasswordScript({
            region: "us-east-1",
            paramName: "/opscrew-db/test/prod/password",
            user,
            isPostgres: true,
            isMariaDb: false,
            mountPath,
            containerName: liveCtr,
            passwordFetchCmd: `cat '${toPosix(pwFile)}'`,
          });
          await runBash(script);
        };
        await runSetPw("app_runtime", runtimePw1);
        await runSetPw("app_owner", ownerPw1);
        await rm(pwFile, { force: true });

        // 3. Real TCP + TLS login: app_owner migrates, app_runtime reads/writes & cannot CREATE TABLE
        const pgTcpQuery = async (user: string, pw: string, sql: string) => {
          return await dockerCmd([
            "exec",
            "-e",
            `PGPASSWORD=${pw}`,
            liveCtr,
            "psql",
            "host=127.0.0.1 port=5432 dbname=app sslmode=require",
            "-U",
            user,
            "-v",
            "ON_ERROR_STOP=1",
            "-tAc",
            sql,
          ]);
        };

        await pgTcpQuery(
          "app_owner",
          ownerPw1,
          "CREATE TABLE items (id serial PRIMARY KEY, name text NOT NULL); INSERT INTO items (name) VALUES ('alpha'), ('beta');",
        );
        const rtSelect = await pgTcpQuery("app_runtime", runtimePw1, "SELECT count(*) FROM items;");
        expect(rtSelect.stdout.trim()).toBe("2");
        await pgTcpQuery("app_runtime", runtimePw1, "INSERT INTO items (name) VALUES ('gamma');");
        expect((await pgTcpQuery("app_runtime", runtimePw1, "SELECT count(*) FROM items;")).stdout.trim()).toBe("3");
        // ADR 0037: app_runtime MUST NOT be able to create tables
        await expect(
          pgTcpQuery("app_runtime", runtimePw1, "CREATE TABLE forbidden (id int);"),
        ).rejects.toThrow();

        // 4. Rotate app_runtime password WITHOUT restarting container
        const startedBefore = (
          await dockerCmd(["inspect", "-f", "{{.State.StartedAt}}", liveCtr])
        ).stdout.trim();
        await runSetPw("app_runtime", runtimePw2);
        await rm(pwFile, { force: true });
        const startedAfter = (
          await dockerCmd(["inspect", "-f", "{{.State.StartedAt}}", liveCtr])
        ).stdout.trim();
        expect(startedAfter).toBe(startedBefore);
        await expect(pgTcpQuery("app_runtime", runtimePw1, "SELECT 1;")).rejects.toThrow();
        expect((await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim()).toBe("3");

        // 5. Real docker restart (B5): container survives with 0-byte .bootstrap and rotated password
        await dockerCmd(["restart", liveCtr]);
        await runBash(
          `for _i in $(seq 1 60); do docker exec '${liveCtr}' psql -U opscrew -d app -tAc "SELECT 1" >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`,
        );
        expect((await stat(path.join(root, ".bootstrap"))).size).toBe(0);
        expect((await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim()).toBe("3");

        // 6. Snapshot data dir -> start isolated --network none copy container -> drill (`check`, L9)
        await dockerCmd(["exec", liveCtr, "psql", "-U", "opscrew", "-d", "app", "-c", "CHECKPOINT;"]);
        await cp(path.join(root, "data"), path.join(copyRoot, "data"), { recursive: true });
        await rm(path.join(copyRoot, "data", "pgdata", "postmaster.pid"), { force: true });

        const copyStart = `set -euo pipefail\n${buildEc2DbCopyStartScript({
          service: "ec2-ebs-postgres",
          containerName: copyCtr,
          mountDir: toPosix(copyRoot),
          marks: { "opscrew-copy": copyId, "opscrew-copy-for": "drill" },
        })}`;
        await runBash(copyStart);

        const drillScript = buildEc2DbDataTaskScript({
          engine: "postgres",
          isMariaDb: false,
          job: "check",
          dbName: "app",
          liveContainer: liveCtr,
          copyId,
          targetIsCopy: true,
        });
        const drillOut = await runBash(drillScript);
        expect(drillOut.stdout).toContain("OPSCREW_DATA count database=app tables=1 rows=3");
        expect(drillOut.stdout).toContain("OPSCREW_DATA done databases=1 tables=1 rows=3");

        // B7: Asking to check a nonexistent copyId MUST fail (never fall back to live container!)
        const missingCopyScript = buildEc2DbDataTaskScript({
          engine: "postgres",
          isMariaDb: false,
          job: "check",
          dbName: "app",
          liveContainer: liveCtr,
          copyId: "does-not-exist",
          targetIsCopy: true,
        });
        await expect(runBash(missingCopyScript)).rejects.toThrow();

        // 7. Mutate live DB -> restore (`copy`) -> exact rows restored AND owner stays app_owner (B8)
        await pgTcpQuery("app_owner", ownerPw1, "DELETE FROM items;");
        expect((await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim()).toBe("0");

        const restoreScript = buildEc2DbDataTaskScript({
          engine: "postgres",
          isMariaDb: false,
          job: "copy",
          dbName: "app",
          liveContainer: liveCtr,
          copyId,
        });
        const restoreOut = await runBash(restoreScript);
        expect(restoreOut.stdout).toContain("OPSCREW_DATA count of=source tables=1 rows=3");
        expect(restoreOut.stdout).toContain("OPSCREW_DATA done tables=1 rows=3");

        // Verify ownership is app_owner (NOT opscrew!) and app_runtime still reads/writes
        const ownerCheck = await pgTcpQuery(
          "app_owner",
          ownerPw1,
          "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'items';",
        );
        expect(ownerCheck.stdout.trim()).toBe("app_owner");
        expect((await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim()).toBe("3");
        await pgTcpQuery("app_runtime", runtimePw2, "INSERT INTO items (name) VALUES ('delta');");
        expect((await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim()).toBe("4");
      },
      240_000,
    );

    for (const service of ["ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const isMariaDb = EC2_DB_SPECS[service].isMariaDb;
      const cliBin = isMariaDb ? "mariadb" : "mysql";

      it(
        `${EC2_DB_SPECS[service].engineLabel}: start, auth/unix_socket root, password with single quote (B3), TCP+TLS login, rotate without restart, docker restart, copy/drill/restore`,
        async () => {
          const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          const liveCtr = `opscrew-test-${isMariaDb ? "maria" : "mysql"}-live-${suffix}`;
          const copyCtr = `opscrew-test-${isMariaDb ? "maria" : "mysql"}-copy-${suffix}`;
          const copyId = `drill-${isMariaDb ? "maria" : "mysql"}-${suffix}`;
          containersToClean.push(liveCtr, copyCtr);

          const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
          const root = await mkdtemp(path.join(baseTmp, `opscrew-${isMariaDb ? "maria" : "mysql"}-live-`));
          const copyRoot = await mkdtemp(path.join(baseTmp, `opscrew-${isMariaDb ? "maria" : "mysql"}-copy-`));
          dirsToClean.push(root, copyRoot);

          const port = await freePort();
          const mountPath = toPosix(root);

          // 1. Real first-boot container start script
          const startScript = `set -euo pipefail\n${renderEc2DbContainerStartScript({
            service,
            requireTls: true,
            mountPath,
            containerName: liveCtr,
            hostPort: port,
            bindHost: "127.0.0.1",
          })}`;
          await runBash(startScript);
          expect((await stat(path.join(root, ".bootstrap"))).size).toBe(0);

          // 2. Set password WITH a single quote to prove B3 quote escaping works!
          const pw1 = ["My'Pass", "One", "A1b2"].join("!");
          const pw2 = ["My'Pass", "Two", "C3d4"].join("!");
          const pwFile = path.join(root, ".pw-feed");

          const runSetPw = async (pw: string) => {
            await writeFile(pwFile, pw, "utf8");
            const script = buildEc2DbPasswordScript({
              region: "us-east-1",
              paramName: "/opscrew-db/test/prod/password",
              user: "opscrew",
              isPostgres: false,
              isMariaDb,
              mountPath,
              containerName: liveCtr,
              passwordFetchCmd: `cat '${toPosix(pwFile)}'`,
            });
            await runBash(script);
          };
          await runSetPw(pw1);
          await rm(pwFile, { force: true });

          // 3. Real TCP + TLS login as `opscrew`
          const tcpQuery = async (pw: string, sql: string) => {
            const tlsArgs = isMariaDb
              ? ["--ssl", "--skip-ssl-verify-server-cert"]
              : ["--ssl-mode=REQUIRED"];
            return await dockerCmd([
              "exec",
              "-e",
              `MYSQL_PWD=${pw}`,
              liveCtr,
              cliBin,
              "-h",
              "127.0.0.1",
              "-P",
              "3306",
              "-u",
              "opscrew",
              ...tlsArgs,
              "-Nse",
              sql,
              "app",
            ]);
          };

          await tcpQuery(
            pw1,
            "CREATE TABLE items (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64)); INSERT INTO items (name) VALUES ('one'), ('two'), ('three');",
          );
          expect((await tcpQuery(pw1, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("3");

          // 4. Rotate password WITHOUT restarting container
          const startedBefore = (
            await dockerCmd(["inspect", "-f", "{{.State.StartedAt}}", liveCtr])
          ).stdout.trim();
          await runSetPw(pw2);
          await rm(pwFile, { force: true });
          const startedAfter = (
            await dockerCmd(["inspect", "-f", "{{.State.StartedAt}}", liveCtr])
          ).stdout.trim();
          expect(startedAfter).toBe(startedBefore);
          await expect(tcpQuery(pw1, "SELECT 1;")).rejects.toThrow();
          expect((await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("3");

          // 5. Real docker restart (B5)
          await dockerCmd(["restart", liveCtr]);
          await runBash(
            `for _i in $(seq 1 60); do docker exec '${liveCtr}' ${cliBin} --protocol=socket -u root -Nse "SELECT 1" >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`,
          );
          expect((await stat(path.join(root, ".bootstrap"))).size).toBe(0);
          expect((await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("3");

          // 6. Snapshot data dir (clean flush + copy) -> isolated copy container -> drill (`check`, L9)
          await dockerCmd(["exec", liveCtr, cliBin, "--protocol=socket", "-u", "root", "-e", "FLUSH TABLES WITH READ LOCK; FLUSH LOGS;"]);
          await cp(path.join(root, "data"), path.join(copyRoot, "data"), { recursive: true });
          await dockerCmd(["exec", liveCtr, cliBin, "--protocol=socket", "-u", "root", "-e", "UNLOCK TABLES;"]);

          const copyStart = `set -euo pipefail\n${buildEc2DbCopyStartScript({
            service,
            containerName: copyCtr,
            mountDir: toPosix(copyRoot),
            marks: { "opscrew-copy": copyId, "opscrew-copy-for": "drill" },
          })}`;
          await runBash(copyStart);

          const drillScript = buildEc2DbDataTaskScript({
            engine: "mysql",
            isMariaDb,
            job: "check",
            dbName: "app",
            liveContainer: liveCtr,
            copyId,
            targetIsCopy: true,
          });
          const drillOut = await runBash(drillScript);
          expect(drillOut.stdout).toContain("OPSCREW_DATA count database=app tables=1 rows=3");
          expect(drillOut.stdout).toContain("OPSCREW_DATA done databases=1 tables=1 rows=3");

          // 7. Mutate live DB -> restore (`copy`) -> verify exact rows restored
          await tcpQuery(pw2, "DELETE FROM items;");
          expect((await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("0");

          const restoreScript = buildEc2DbDataTaskScript({
            engine: "mysql",
            isMariaDb,
            job: "copy",
            dbName: "app",
            liveContainer: liveCtr,
            copyId,
          });
          const restoreOut = await runBash(restoreScript);
          expect(restoreOut.stdout).toContain("OPSCREW_DATA count of=source tables=1 rows=3");
          expect(restoreOut.stdout).toContain("OPSCREW_DATA done tables=1 rows=3");
          expect((await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("3");
        },
        240_000,
      );
    }
  },
);
