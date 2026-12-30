/**
 * Real Docker container integration tests for the EC2 + EBS container databases (Feature 114, B10).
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
 * 7. Mutate live DB -> restore (`copy`) from the copy container: one that is cut during the load, the
 *    same run again, and its end (`finish`, `undo`). After each, `look` says what is really there, and
 *    the app's own login shows whether it is out. All of the snapshot is back: PostgreSQL's owners
 *    and rights (B8), MySQL's and MariaDB's routines, triggers and events.
 *
 * Wave 4's MongoDB has a lifecycle of its own below. All of them run on Linux as root, as on the
 * database machine: the certificates have to belong to the container's own user.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postgresCopySocketDir } from "./ec2-postgres";
import {
  buildEc2DbCopyStartScript,
  buildEc2DbDataTaskScript,
  buildEc2DbPasswordScript,
  EC2_DB_SPECS,
  renderEc2DbContainerStartScript,
} from "./index";

const execFileAsync = promisify(execFile);
const DOCKER_TESTS = process.env.OPSCREW_DOCKER_TESTS === "1";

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

/** Runs a script as the database machine does: bash, as root. */
async function asRoot(script: string) {
  return await execFileAsync("sudo", ["-n", "bash", "-c", script], {
    env: { ...process.env },
    timeout: 300_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

/** Makes `docker` fail for the commands with `part` in them. */
const breaking = (part: string) =>
  `docker() { case "$*" in *'${part}'*) cat >/dev/null 2>&1 </dev/null; echo broken >&2; return 1 ;; esac; command docker "$@"; }`;

/** Shell code under which the database refuses SQL with `part` in it, which comes from stdin. */
const refusing = (part: string) =>
  `docker() { case "$*" in "exec -i "*) SQL="$(cat)"; case "$SQL" in *'${part}'*) echo refused >&2; return 1 ;; esac; printf '%s\\n' "$SQL" | command docker "$@" ;; *) command docker "$@" ;; esac; }`;

/** What a script that has to fail printed. */
async function failed(run: Promise<unknown>): Promise<{ stdout: string; stderr: string }> {
  try {
    await run;
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return { stdout: stdout ?? "", stderr: stderr ?? "" };
  }
  throw new Error("The script should have failed.");
}

async function dockerCmd(args: readonly string[], extraEnv: Record<string, string> = {}) {
  return await execFileAsync("docker", [...args], {
    env: { ...process.env, ...extraEnv },
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

describe.skipIf(!DOCKER_TESTS || process.platform !== "linux")(
  "114 Wave 1 — real Docker container lifecycle for PostgreSQL, MySQL, and MariaDB (B10)",
  () => {
    const containersToClean: string[] = [];
    const dirsToClean: string[] = [];

    afterAll(async () => {
      for (const name of containersToClean) {
        await dockerCmd(["rm", "-f", name]).catch(() => undefined);
      }
      for (const dir of dirsToClean) {
        await execFileAsync("sudo", ["-n", "rm", "-rf", dir]).catch(() => undefined);
      }
    }, 120_000);

    it("PostgreSQL 17: start, ADR 0037 app_owner/app_runtime passwords, TCP+TLS login, rotate without restart, docker restart, copy/drill/restore preserving app_owner ownership", async () => {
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
      await asRoot(startScript);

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
        await asRoot(script);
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
      expect(
        (await pgTcpQuery("app_runtime", runtimePw1, "SELECT count(*) FROM items;")).stdout.trim(),
      ).toBe("3");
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
      expect(
        (await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim(),
      ).toBe("3");

      // 5. Real docker restart (B5): container survives with 0-byte .bootstrap and rotated password
      await dockerCmd(["restart", liveCtr]);
      await asRoot(
        `for _i in $(seq 1 60); do docker exec '${liveCtr}' psql -U opscrew -d app -tAc "SELECT 1" >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`,
      );
      expect((await stat(path.join(root, ".bootstrap"))).size).toBe(0);
      expect(
        (await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim(),
      ).toBe("3");

      await pgTcpQuery(
        "app_owner",
        ownerPw1,
        "CREATE SCHEMA billing; CREATE TABLE billing.invoices (id int); INSERT INTO billing.invoices VALUES (1), (2);",
      );

      // 6. Snapshot data dir -> start isolated --network none copy container -> drill (`check`, L9)
      await dockerCmd(["exec", liveCtr, "psql", "-U", "opscrew", "-d", "app", "-c", "CHECKPOINT;"]);
      await asRoot(
        `cp -a '${root}/data' '${copyRoot}/data' && rm -f '${copyRoot}/data/pgdata/postmaster.pid'`,
      );

      const copyStart = `set -euo pipefail\n${buildEc2DbCopyStartScript({
        service: "ec2-ebs-postgres",
        containerName: copyCtr,
        mountDir: toPosix(copyRoot),
        marks: { "opscrew-copy": copyId, "opscrew-copy-for": "drill" },
        socketDir: postgresCopySocketDir(`${mountPath}/data`, copyId),
      })}`;
      await asRoot(copyStart);

      // The program every cloud's data task runs. This package may not depend on the one that has it,
      // so it comes from its file.
      const shared = (await import(
        new URL("../../../iac-templates/src/data-task/postgres.ts", import.meta.url).href
      )) as { readonly POSTGRES_ROLES_SCRIPT: string };
      const data = (
        job: string,
        run: string,
        more: {
          readonly copyId?: string;
          readonly targetIsCopy?: boolean;
          readonly way?: string;
          readonly before?: string;
          readonly inProgram?: string;
        } = {},
      ) => {
        const { before = "", inProgram = "", ...rest } = more;
        const script = buildEc2DbDataTaskScript({
          ...{ engine: "postgres", isMariaDb: false, job, dbName: "app", run },
          liveContainer: liveCtr,
          program: `${inProgram}\n${shared.POSTGRES_ROLES_SCRIPT}`,
          diskBytes: String(100 * 1024 ** 3),
          ...rest,
        });
        return asRoot(`export EC2_DB_LOCK_FILE='${root}/task.lock'\n${before}\n${script}`);
      };

      const drillOut = await data("check", "drill-1", { copyId, targetIsCopy: true });
      expect(drillOut.stdout).toContain("count of=live database=app tables=2 rows=5");
      expect(drillOut.stdout).toContain("done job=check databases=1 tables=2 rows=5");

      // B7: Asking to check a nonexistent copyId MUST fail (never fall back to live container!)
      const missing = await failed(
        data("check", "drill-1", { copyId: "does-not-exist", targetIsCopy: true }),
      );
      expect(missing.stdout).toContain("reason=unreachable");

      // 7. Mutate live DB -> restore
      await pgTcpQuery("app_owner", ownerPw1, "DELETE FROM items; DROP SCHEMA billing CASCADE;");
      const items = async () =>
        (await pgTcpQuery("app_runtime", runtimePw2, "SELECT count(*) FROM items;")).stdout.trim();
      const now = async (run: string) => (await data("look", run)).stdout;
      expect(await items()).toBe("0");
      expect(await now("restore-1")).toContain("run=- at=- app=in back=yes free=yes");
      const busy = await failed(
        data("copy", "restore-1", { copyId, before: 'exec 8>"$EC2_DB_LOCK_FILE"; flock 8' }),
      );
      expect(busy.stdout).toContain("reason=other-job");
      const gone = await failed(data("copy", "restore-1", { copyId: "does-not-exist" }));
      expect(gone.stdout).toContain("reason=unreachable app=in");

      // Beside the live one: the app keeps its data until the copy is whole, and after an undo.
      const cutLoad = `pg_dump() { case "$*" in *--section=data*) echo broken >&2; return 1 ;; esac; command pg_dump "$@"; }`;
      const beside = await failed(
        data("copy", "restore-1", { copyId, way: "beside", inProgram: cutLoad }),
      );
      expect(beside.stdout).toContain("step=load reason=error app=in");
      expect(await now("restore-1")).toContain("run=restore-1 at=part app=in back=yes");
      expect(await items()).toBe("0");
      expect((await data("copy", "restore-1", { copyId, way: "beside" })).stdout).toContain(
        "done job=copy tables=2 rows=5",
      );
      expect(await now("restore-1")).toContain("run=restore-1 at=loaded app=in back=yes free=no");
      expect(await items()).toBe("3");
      expect((await data("undo", "restore-1")).stdout).toContain("done job=undo back=yes");
      expect(await items()).toBe("0");
      expect(await now("restore-1")).toContain("run=- at=- app=in back=yes free=yes");

      // In its place: the app stays out of what is only half there, and nothing says it can go back.
      const inPlace = { copyId, way: "in-place" };
      const cut = await failed(data("copy", "restore-2", { ...inPlace, inProgram: cutLoad }));
      expect(cut.stdout).toContain("step=load reason=error app=out");
      expect(await now("restore-2")).toContain("run=restore-2 at=part app=out back=no free=yes");
      await expect(items()).rejects.toThrow(/does not exist/);
      expect((await failed(data("undo", "restore-2"))).stdout).toContain("reason=no-way-back");
      expect((await failed(data("finish", "restore-2"))).stdout).toContain("reason=unfinished");
      const restoreOut = await data("copy", "restore-2", inPlace);
      expect(restoreOut.stdout).toContain("count of=source tables=2 rows=5");
      expect(restoreOut.stdout).toContain("done job=copy tables=2 rows=5");
      expect(await now("restore-2")).toContain("run=restore-2 at=loaded app=in back=no free=no");

      // B8: ownership is app_owner (NOT opscrew!) in every schema and app_runtime still reads/writes
      const ownerCheck = await pgTcpQuery(
        "app_owner",
        ownerPw1,
        "SELECT string_agg(schemaname || '.' || tablename || ' ' || tableowner, ', ' ORDER BY 1) FROM pg_tables WHERE schemaname IN ('public', 'billing');",
      );
      expect(ownerCheck.stdout.trim()).toBe("billing.invoices app_owner, public.items app_owner");
      expect(await items()).toBe("3");
      await pgTcpQuery("app_runtime", runtimePw2, "INSERT INTO items (name) VALUES ('delta');");
      await pgTcpQuery("app_runtime", runtimePw2, "INSERT INTO billing.invoices VALUES (3);");
      expect(await items()).toBe("4");
      await expect(
        pgTcpQuery("app_runtime", runtimePw2, "CREATE TABLE forbidden (id int);"),
      ).rejects.toThrow();

      // The same run again only ends itself, also when the copy is gone; another one waits for it.
      await dockerCmd(["rm", "-f", "-v", copyCtr]);
      expect((await data("copy", "restore-2", inPlace)).stdout).toContain("done job=copy");
      expect((await failed(data("copy", "restore-3", inPlace))).stdout).toContain(
        "reason=other-run",
      );
      expect(await items()).toBe("4");
      await data("finish", "restore-2");
      expect(await now("restore-3")).toContain("run=- at=- app=in back=yes free=yes");
    }, 420_000);

    for (const service of ["ec2-ebs-mysql", "ec2-ebs-mariadb"] as const) {
      const isMariaDb = EC2_DB_SPECS[service].isMariaDb;
      const cliBin = isMariaDb ? "mariadb" : "mysql";

      it(`${EC2_DB_SPECS[service].engineLabel}: start, auth/unix_socket root, password with single quote (B3), TCP+TLS login, rotate without restart, docker restart, copy/drill/restore`, async () => {
        const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const liveCtr = `opscrew-test-${isMariaDb ? "maria" : "mysql"}-live-${suffix}`;
        const copyCtr = `opscrew-test-${isMariaDb ? "maria" : "mysql"}-copy-${suffix}`;
        const copyId = `drill-${isMariaDb ? "maria" : "mysql"}-${suffix}`;
        containersToClean.push(liveCtr, copyCtr);

        const baseTmp = process.env.OPSCREW_TEST_TMP || os.tmpdir();
        const root = await mkdtemp(
          path.join(baseTmp, `opscrew-${isMariaDb ? "maria" : "mysql"}-live-`),
        );
        const copyRoot = await mkdtemp(
          path.join(baseTmp, `opscrew-${isMariaDb ? "maria" : "mysql"}-copy-`),
        );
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
        await asRoot(startScript);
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
          await asRoot(script);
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
        await asRoot(
          `for _i in $(seq 1 60); do docker exec '${liveCtr}' ${cliBin} --protocol=socket -u root -Nse "SELECT 1" >/dev/null 2>&1 && exit 0; sleep 1; done; exit 1`,
        );
        expect((await stat(path.join(root, ".bootstrap"))).size).toBe(0);
        expect((await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim()).toBe("3");

        const asDbRoot = async (sql: string) =>
          (
            await dockerCmd([
              ...["exec", liveCtr, cliBin, "--protocol=socket", "-u", "root", "-Nse", sql, "app"],
            ])
          ).stdout.trim();
        await asDbRoot(
          "CREATE FUNCTION twice(n INT) RETURNS INT DETERMINISTIC RETURN n * 2; CREATE TRIGGER named BEFORE INSERT ON items FOR EACH ROW SET NEW.name = UPPER(NEW.name); CREATE EVENT later ON SCHEDULE EVERY 1 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO DELETE FROM items;",
        );

        // 6. Snapshot data dir (clean flush + copy) -> isolated copy container -> drill (`check`, L9)
        await dockerCmd([
          "exec",
          liveCtr,
          cliBin,
          "--protocol=socket",
          "-u",
          "root",
          "-e",
          "FLUSH TABLES WITH READ LOCK; FLUSH LOGS;",
        ]);
        await asRoot(
          `cp -a '${root}/data' '${copyRoot}/data' && find '${copyRoot}/data' -name '*.sock' -delete`,
        );
        await dockerCmd([
          "exec",
          liveCtr,
          cliBin,
          "--protocol=socket",
          "-u",
          "root",
          "-e",
          "UNLOCK TABLES;",
        ]);

        const copyStart = `set -euo pipefail\n${buildEc2DbCopyStartScript({
          service,
          containerName: copyCtr,
          mountDir: toPosix(copyRoot),
          marks: { "opscrew-copy": copyId, "opscrew-copy-for": "drill" },
        })}`;
        await asRoot(copyStart);

        const data = (
          job: string,
          run: string,
          more: {
            readonly copyId?: string;
            readonly targetIsCopy?: boolean;
            readonly before?: string;
          } = {},
        ) => {
          const { before = "", ...rest } = more;
          const script = buildEc2DbDataTaskScript({
            ...{ engine: "mysql", isMariaDb, job, dbName: "app", run, liveContainer: liveCtr },
            ...rest,
          });
          return asRoot(`export EC2_DB_LOCK_FILE='${root}/task.lock'\n${before}\n${script}`);
        };
        const drillOut = await data("check", "drill-1", { copyId, targetIsCopy: true });
        expect(drillOut.stdout).toContain("count of=live database=app tables=1 rows=3");
        expect(drillOut.stdout).toContain("done job=check databases=1 tables=1 rows=3");
        const missing = await failed(
          data("check", "drill-1", { copyId: "does-not-exist", targetIsCopy: true }),
        );
        expect(missing.stdout).toContain("reason=unreachable");

        // 7. Mutate live DB -> restore
        await asDbRoot(
          "DELETE FROM items; DROP FUNCTION twice; DROP TRIGGER named; DROP EVENT later;",
        );
        const items = async () =>
          (await tcpQuery(pw2, "SELECT COUNT(*) FROM items;")).stdout.trim();
        const now = async (run: string) => (await data("look", run)).stdout;
        expect(await items()).toBe("0");
        expect(await now("restore-1")).toContain("run=- at=- app=in back=yes free=yes");
        const busy = await failed(
          data("copy", "restore-1", { copyId, before: 'exec 8>"$EC2_DB_LOCK_FILE"; flock 8' }),
        );
        expect(busy.stdout).toContain("reason=other-job app=in");

        // The app can't be locked out: nothing is changed.
        const locked = await failed(
          data("copy", "restore-1", { copyId, before: refusing("ACCOUNT LOCK;") }),
        );
        expect(locked.stdout).toContain("step=lock reason=error app=in");
        expect(await items()).toBe("0");

        // A load that fails: the app stays out of what is only half there.
        const cut = await failed(
          data("copy", "restore-1", { copyId, before: breaking("--raw --max-allowed-packet=1G") }),
        );
        expect(cut.stdout).toContain("step=load reason=error app=out");
        expect(await now("restore-1")).toContain("run=restore-1 at=part app=out back=no free=yes");
        await expect(items()).rejects.toThrow(/locked/i);
        // A new password doesn't let it in either.
        await runSetPw(pw2);
        await rm(pwFile, { force: true });
        await expect(items()).rejects.toThrow(/locked/i);
        expect((await failed(data("undo", "restore-1"))).stdout).toContain("reason=no-way-back");
        expect((await failed(data("finish", "restore-1"))).stdout).toContain("reason=unfinished");
        expect((await failed(data("check", "backup-1"))).stdout).toContain("reason=unfinished");

        const restoreOut = await data("copy", "restore-1", { copyId });
        expect(restoreOut.stdout).toContain("count of=source tables=1 rows=3");
        expect(restoreOut.stdout).toContain("done job=copy tables=1 rows=3");
        expect(await now("restore-1")).toContain("run=restore-1 at=loaded app=in back=no free=no");
        expect(await items()).toBe("3");
        expect(
          await asDbRoot(
            "SELECT twice(2), (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'app'), (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = 'app');",
          ),
        ).toBe("4\t1\t1");

        // The same run again only ends itself, also when the copy is gone; another one waits for it.
        await dockerCmd(["rm", "-f", "-v", copyCtr]);
        await tcpQuery(pw2, "INSERT INTO items (name) VALUES ('four');");
        expect((await data("copy", "restore-1")).stdout).toContain("done job=copy");
        expect((await failed(data("copy", "restore-2", { copyId }))).stdout).toContain(
          "reason=other-run",
        );
        expect(await items()).toBe("4");
        expect((await failed(data("undo", "restore-1"))).stdout).toContain("reason=no-way-back");
        await data("finish", "restore-1");
        expect(await now("restore-2")).toContain("run=- at=- app=in back=yes free=yes");
      }, 420_000);
    }
  },
);

describe.skipIf(!DOCKER_TESTS || process.platform !== "linux")(
  "114 Wave 4 — real Docker container lifecycle for MongoDB",
  () => {
    const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    // The server that everything below speaks to; the last tests give each its own.
    let live = `opscrew-test-mongo-live-${suffix}`;
    const copy = `opscrew-test-mongo-copy-${suffix}`;
    const copyId = `restore-mongo-${suffix}`;
    const passwords = [1, 2, 3].map((one) => ["Mongo'Pass", String(one), suffix].join("$"));
    let root = "";
    let copyRoot = "";
    let port = 0;
    const containers = [live, copy];
    const folders: string[] = [];
    const folder = async (name: string) => {
      const made = await mkdtemp(path.join(process.env.OPSCREW_TEST_TMP || os.tmpdir(), name));
      folders.push(made);
      return made;
    };
    const startScript = () =>
      `set -euo pipefail\n${renderEc2DbContainerStartScript({
        service: "ec2-ebs-mongodb",
        requireTls: true,
        mountPath: root,
        containerName: live,
        hostPort: port,
        bindHost: "127.0.0.1",
      })}`;
    const logs = async () => {
      const { stdout, stderr } = await dockerCmd(["logs", "--tail", "400", live]);
      return `${stdout}${stderr}`;
    };
    const started = () =>
      asRoot(startScript()).catch(async (error: unknown) => {
        const said = await logs().catch(() => "");
        throw new Error(`${String(error)}\n${said.slice(-6000)}`);
      });

    beforeAll(async () => {
      port = await freePort();
      root = await folder("opscrew-mongo-live-");
      copyRoot = await folder("opscrew-mongo-copy-");
      await started();
    }, 300_000);

    afterAll(async () => {
      for (const name of containers) {
        await dockerCmd(["rm", "-f", "-v", name]).catch(() => undefined);
      }
      for (const dir of folders) {
        await execFileAsync("sudo", ["-n", "rm", "-rf", dir]).catch(() => undefined);
      }
    }, 120_000);

    const TLS = ["--tls", "--tlsCAFile", "/etc/opscrew-tls/ca.crt", "--tlsAllowInvalidHostnames"];
    const shell = async (args: readonly string[], code: string) =>
      (
        await dockerCmd([
          "exec",
          live,
          "mongosh",
          "mongodb://127.0.0.1:27017/app",
          "--quiet",
          ...args,
          "--eval",
          code,
        ])
      ).stdout.trim();
    const nobody = (code: string) => shell(TLS, code);
    const admin = (code: string) =>
      shell(
        [
          ...TLS,
          "--tlsCertificateKeyFile",
          "/etc/opscrew-tls/admin.pem",
          "--authenticationDatabase",
          "$external",
          "--authenticationMechanism",
          "MONGODB-X509",
        ],
        code,
      );
    const app = (password: string, code: string) =>
      shell([...TLS, "-u", "opscrew", "-p", password, "--authenticationDatabase", "admin"], code);

    /**
     * The app, as it connects from another machine with the address that OpsCrew gives it
     * (`databaseTlsQuery` in `packages/agents/src/shared/managed-services.ts`): to the published
     * port, from a container that knows no `opscrew-db`.
     */
    const OPTIONS =
      "authSource=admin&replicaSet=rs0&directConnection=true&tls=true&tlsAllowInvalidCertificates=true";
    const outside = async (password: string | undefined, code: string) =>
      (
        await dockerCmd([
          ...["run", "--rm", "--network", "host", "--entrypoint", "mongosh"],
          EC2_DB_SPECS["ec2-ebs-mongodb"].image,
          `mongodb://${password === undefined ? "" : `opscrew:${encodeURIComponent(password)}@`}127.0.0.1:${port}/app?${password === undefined ? OPTIONS.replace("replicaSet=rs0&", "") : OPTIONS}`,
          ...["--quiet", "--eval", code],
        ])
      ).stdout.trim();
    /** A transaction that is taken back and one that stays: `held` is how many documents that leaves. */
    const transaction = `const session = db.getMongo().startSession();
      const held = session.getDatabase("app").held;
      session.startTransaction(); held.insertOne({ of: "aborted" }); session.abortTransaction();
      session.withTransaction(() => { held.insertOne({ of: "a" }); held.insertOne({ of: "b" }); });
      print(db.held.countDocuments({}) + " " + db.held.countDocuments({ of: "aborted" }));`;
    const set = () =>
      admin(
        "const at = rs.status(); print(JSON.stringify([at.set, at.members.map((one) => [one.name, one.stateStr])]));",
      );
    const ALONE = '["rs0",[["opscrew-db:27017","PRIMARY"]]]';

    const setPassword = async (password: string) => {
      const file = path.join(root, ".pw-feed");
      await writeFile(file, password, "utf8");
      const { stdout, stderr } = await asRoot(
        buildEc2DbPasswordScript({
          region: "us-east-1",
          paramName: "/opscrew-db/test/prod/password",
          user: "opscrew",
          isPostgres: false,
          isMariaDb: false,
          isMongoDb: true,
          mountPath: root,
          containerName: live,
          passwordFetchCmd: `cat '${file}'`,
        }),
      );
      await rm(file, { force: true });
      expect(`${stdout}${stderr}`).not.toContain(password);
    };
    const data = (
      job: string,
      run: string,
      more: { copyId?: string; targetIsCopy?: boolean; before?: string } = {},
    ) =>
      asRoot(
        [
          `export EC2_DB_LOCK_FILE='${root}/task.lock'`,
          more.before ?? "",
          buildEc2DbDataTaskScript({
            engine: "mongodb",
            isMariaDb: false,
            job,
            dbName: "app",
            run,
            liveContainer: live,
            ...(more.copyId === undefined ? {} : { copyId: more.copyId }),
            ...(more.targetIsCopy === undefined ? {} : { targetIsCopy: more.targetIsCopy }),
          }),
        ].join("\n"),
      );
    const expectOneAdministrator = async () =>
      expect(
        JSON.parse(
          await admin(
            'print(JSON.stringify(["$external", "admin", "app"].map((name) => db.getSiblingDB(name).getUsers().users.map((one) => [one.user, one.roles]))));',
          ),
        ),
      ).toEqual([[["CN=opscrew-local-admin", [{ role: "root", db: "admin" }]]], [], []]);
    /** Not a reader, and not a first user through MongoDB's localhost exception. */
    const expectClosed = async (as: (code: string) => Promise<string>) => {
      for (const code of [
        "db.adminCommand({ listDatabases: 1 });",
        "db.items.findOne();",
        'db.getSiblingDB("admin").createUser({ user: "extra", pwd: "extra", roles: ["root"] });',
        'db.getSiblingDB("$external").runCommand({ createUser: "CN=extra", roles: [{ role: "root", db: "admin" }] });',
      ]) {
        const { stdout, stderr } = await failed(
          as(`const said = ${code} if (said?.ok === 0) throw new Error(said.errmsg);`),
        );
        expect(`${stdout}${stderr}`).toMatch(/requires authentication|not authorized/i);
      }
    };
    it("makes one administrator with a certificate and asks everyone to sign in", async () => {
      await expectOneAdministrator();
      await expectClosed(nobody);
      // Without TLS there is no answer at all.
      const plain = await failed(
        dockerCmd([
          "exec",
          live,
          "mongosh",
          "mongodb://127.0.0.1:27017/app?serverSelectionTimeoutMS=4000",
          "--quiet",
          "--eval",
          "db.runCommand({ ping: 1 });",
        ]),
      );
      expect(`${plain.stdout}${plain.stderr}`).toMatch(/MongoServerSelectionError|closed|reset/i);
      // No password is in the container's settings, where `docker inspect` would show it.
      expect((await dockerCmd(["inspect", "-f", "{{.Config.Env}}", live])).stdout).not.toMatch(
        /PASSWORD|ROOT_/,
      );
    }, 120_000);

    it("gives the app readWrite and dbAdmin on its own database, and no more", async () => {
      await setPassword(passwords[0] ?? "");
      const roles = JSON.parse(
        await admin(
          'print(JSON.stringify(db.getSiblingDB("admin").getUsers().users.map((one) => [one.user, one.roles.map(({ role, db }) => `${role}@${db}`).sort()])));',
        ),
      );
      expect(roles).toEqual([["opscrew", ["dbAdmin@app", "readWrite@app"]]]);

      const pw = passwords[0] ?? "";
      await app(pw, 'db.items.insertMany([{ name: "a" }, { name: "b" }, { name: "c" }]);');
      expect(await app(pw, "print(db.items.countDocuments({}));")).toBe("3");
      for (const code of [
        'db.getSiblingDB("admin").getUsers();',
        'db.getSiblingDB("other").items.insertOne({});',
        "db.adminCommand({ getCmdLineOpts: 1 });",
      ]) {
        const { stdout, stderr } = await failed(app(pw, code));
        expect(`${stdout}${stderr}`).toMatch(/not authorized/i);
      }
    }, 120_000);

    it("B-4: takes the app's transactions from its first start", async () => {
      expect(await set()).toBe(ALONE);
      expect(await outside(passwords[0] ?? "", transaction)).toBe("2 0");
    }, 120_000);

    it("changes the password without a restart and keeps it over one", async () => {
      const started = () => dockerCmd(["inspect", "-f", "{{.State.StartedAt}}", live]);
      const before = (await started()).stdout;
      await setPassword(passwords[1] ?? "");
      expect((await started()).stdout).toBe(before);
      const { stdout, stderr } = await failed(app(passwords[0] ?? "", "db.items.findOne();"));
      expect(`${stdout}${stderr}`).toMatch(/Authentication failed/i);
      expect(await app(passwords[1] ?? "", "print(db.items.countDocuments({}));")).toBe("3");

      await dockerCmd(["restart", live]);
      // The first program after a restart waits for the database by itself.
      await setPassword(passwords[1] ?? "");
      expect(await app(passwords[1] ?? "", "print(db.items.countDocuments({}));")).toBe("3");

      // B-4: the server still knows itself as the set's member, and the new password opens the same.
      expect(await set()).toBe(ALONE);
      expect(await outside(passwords[1] ?? "", transaction)).toBe("4 0");
      await app(passwords[1] ?? "", "db.held.drop();");
    }, 180_000);

    it("restores a snapshot whole, and keeps the app out until all of it is back", async () => {
      const pw = passwords[1] ?? "";
      // A session that has expired, a time series and a view are in the snapshot too.
      await app(
        pw,
        `db.sessions.insertMany([{ at: new Date(0) }, { at: new Date(0) }]);
         db.sessions.createIndex({ at: 1 }, { expireAfterSeconds: 60 });
         db.createCollection("figures", { timeseries: { timeField: "at" } });
         db.figures.insertMany([{ at: new Date(), v: 1 }, { at: new Date(), v: 2 }]);
         db.createView("names", "items", [{ $project: { name: 1 } }]);`,
      );
      // A disk snapshot is what a power cut leaves: the newest write is only in the log by then.
      await admin("db.adminCommand({ fsync: 1 });");
      await app(pw, 'db.items.insertOne({ name: "newest" }, { writeConcern: { w: 1, j: true } });');
      await dockerCmd(["kill", "--signal", "KILL", live]);
      await asRoot(`cp -a '${root}/data' '${copyRoot}/data'`);
      await dockerCmd(["start", live]);
      await setPassword(pw);
      await asRoot(
        `set -euo pipefail\n${buildEc2DbCopyStartScript({
          service: "ec2-ebs-mongodb",
          containerName: copy,
          mountDir: copyRoot,
          marks: { "opscrew-copy": copyId, "opscrew-copy-for": "restore" },
        })}`,
      );

      const checked = await data("check", "drill-1", { copyId, targetIsCopy: true });
      expect(checked.stdout).toContain("opscrew-data count of=live database=app tables=3 rows=");
      expect(checked.stdout).toContain("opscrew-data done job=check databases=1 tables=3 rows=");
      // Never the live database instead of a copy that isn't there.
      const missing = await failed(
        data("check", "drill-1", { copyId: "no-copy", targetIsCopy: true }),
      );
      expect(missing.stdout).toContain("reason=unreachable");

      await app(pw, 'db.items.drop(); db.later.insertOne({ name: "after the snapshot" });');
      const now = async () => (await data("look", "restore-1")).stdout;
      expect(await now()).toContain("run=- at=- app=in back=yes free=yes");

      // The app's rights can't be taken: nothing is changed.
      const locked = await failed(
        data("copy", "restore-1", { copyId, before: breaking("open([]") }),
      );
      expect(locked.stdout).toContain("step=lock reason=permission app=in");
      expect(await app(pw, "print(db.later.countDocuments({}));")).toBe("1");
      expect(await now()).toContain("at=- app=in");

      // Another job is still at it.
      const busy = await failed(
        data("copy", "restore-1", {
          copyId,
          before: `exec 8>"$EC2_DB_LOCK_FILE"; flock 8`,
        }),
      );
      expect(busy.stdout).toContain("reason=other-job app=in");

      // A load that fails: the app stays out of what is only half there.
      const cut = await failed(
        data("copy", "restore-1", { copyId, before: breaking("mongorestore") }),
      );
      expect(cut.stdout).toContain("step=load reason=error app=out");
      expect(await now()).toContain("run=restore-1 at=part app=out back=no free=yes");
      const refused = await failed(app(pw, "db.later.findOne();"));
      expect(`${refused.stdout}${refused.stderr}`).toMatch(/not authorized/i);
      expect((await failed(data("undo", "restore-1"))).stdout).toContain("reason=no-way-back");
      expect((await failed(data("check", "backup-1"))).stdout).toContain("reason=unfinished");
      // A new password doesn't let it in either.
      await setPassword(passwords[2] ?? "");
      await failed(app(passwords[2] ?? "", "db.later.findOne();"));

      const done = await data("copy", "restore-1", { copyId });
      expect(done.stdout).toMatch(/count of=source tables=3 rows=\d+ bytes=\d+/);
      expect(done.stdout).toMatch(/done job=copy tables=3 rows=\d+/);
      expect(await now()).toContain("run=restore-1 at=loaded app=in back=no free=no");
      const has = JSON.parse(
        await app(
          passwords[2] ?? "",
          'print(JSON.stringify([db.items.countDocuments({}), db.figures.countDocuments({}), db.names.countDocuments({}), db.getCollectionNames().includes("later")]));',
        ),
      );
      expect(has).toEqual([4, 2, 4, false]);
      // B-4: what came back takes transactions as before.
      expect(await set()).toBe(ALONE);
      expect(await outside(passwords[2] ?? "", transaction)).toBe("2 0");
      await app(passwords[2] ?? "", "db.held.drop();");

      // The same run again only ends itself, also when the copy is gone; another one waits for it.
      await dockerCmd(["rm", "-f", "-v", copy]);
      await app(passwords[2] ?? "", 'db.items.insertOne({ name: "after the restore" });');
      expect((await data("copy", "restore-1")).stdout).toContain("done job=copy");
      expect((await failed(data("copy", "restore-2", { copyId }))).stdout).toContain(
        "reason=other-run",
      );
      expect(await app(passwords[2] ?? "", "print(db.items.countDocuments({}));")).toBe("5");
      await data("finish", "restore-1");
      expect(await now()).toContain("run=- at=- app=in back=yes free=yes");
      expect(
        await app(
          passwords[2] ?? "",
          'print(db.getCollectionNames().includes("_opscrew_restore_state"));',
        ),
      ).toBe("false");
    }, 420_000);

    it("runs in the shell that Systems Manager is told to use, not in Ubuntu's sh", async () => {
      const { stderr } = await failed(execFileAsync("dash", ["-c", "set -euo pipefail"]));
      expect(stderr).toContain("pipefail");
    });

    // The machine stops during the first start. The image runs its setup only on an empty disk, so
    // the container's next start alone has no administrator and may have no set.
    it.each([
      { cut: "before the set is made", at: "if (db.hello()", next: "started" },
      { cut: "before the administrator is made", at: "const made =", next: "started" },
      { cut: "before the administrator is made", at: "const made =", next: "stopped" },
      { cut: "before the set is made", at: "if (db.hello()", next: "gone" },
    ])(
      "finishes a first start that was cut $cut, with the container $next",
      async ({ at, next }) => {
        live = `opscrew-test-mongo-cut-${containers.length}-${suffix}`;
        containers.push(live);
        root = await folder("opscrew-mongo-cut-");
        port = await freePort();
        const whole = startScript();
        const held = whole
          .replace(at, `print("the cut " + "is here"); sleep(600000);\n${at}`)
          .replace("seq 1 90", "seq 1 1");
        expect(held).toContain("the cut");
        expect(held).toContain("seq 1 1)");
        await failed(asRoot(held));
        await expect.poll(logs, { timeout: 60_000, interval: 500 }).toContain("the cut is here");
        // Another start leaves the setup that is still at work alone, and says what to do.
        const { stderr } = await failed(asRoot(whole.replace("seq 1 90", "seq 1 1")));
        expect(stderr).toContain("sudo cloud-init clean --reboot");
        expect(
          await nobody(
            'const at = db.hello().setName; print(at === undefined ? "no set" : db.getSiblingDB("$external").getUsers().users.length + " users");',
          ),
        ).toBe(at.startsWith("if") ? "no set" : "0 users");
        await dockerCmd(["kill", live]);

        if (next === "started") {
          await dockerCmd(["start", live]);
          await expect
            .poll(() => outside(undefined, "print(db.hello().ok);").catch(() => ""), {
              ...{ timeout: 60_000, interval: 1_000 },
            })
            .toBe("1");
          await expectClosed((code) => outside(undefined, code));
        }
        // A new machine has the same disk and no container.
        if (next === "gone") await dockerCmd(["rm", "-f", "-v", live]);

        await started();
        await expectOneAdministrator();
        await expectClosed(nobody);
        expect(await set()).toBe(ALONE);
        await setPassword(passwords[0] ?? "");
        expect(await outside(passwords[0] ?? "", transaction)).toBe("2 0");
        // And once more, which changes nothing.
        await started();
        expect(await outside(passwords[0] ?? "", transaction)).toBe("4 0");
      },
      300_000,
    );
  },
);
