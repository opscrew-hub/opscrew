import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CADDY_RELOAD as SSH_HOST_CADDY_RELOAD } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { CADDY_RELOAD, loginsLoad, shellQuote } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, type HealthCheck } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { sshArgs } from "../shared";
import { ScriptedRunner, testPlan } from "../testing";
import {
  PRISMA_P3018,
  RELEASE_OUTPUT_FRAGMENTS,
  SQLALCHEMY_ERROR,
} from "./__fixtures__/release-output";
import {
  appReadyTimeoutMs,
  copyDump,
  databaseSize,
  dumpDatabase,
  dumpPath,
  hasReleaseService,
  isAppHealthy,
  isAppReady,
  markBeside,
  markMove,
  moveTimeoutMs,
  readDeployed,
  recreateDatabase,
  reloadEdge,
  removeDump,
  requireServicesUp,
  restoreDatabase,
  runRelease,
  startService,
  stopService,
  verifyDump,
  waitAppHealthy,
  waitAppReady,
} from "./server-ops";

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
const fail = (stderr: string, stdout = ""): CommandResult => ({ exitCode: 1, stdout, stderr });

class FakeRemote implements RemoteExec {
  readonly calls: { command: string; timeoutMs?: number }[] = [];
  constructor(
    readonly host: string,
    private readonly script: (command: string) => CommandResult | Promise<CommandResult> = () =>
      ok(),
  ) {}
  async run(command: string, options: { timeoutMs?: number } = {}): Promise<CommandResult> {
    this.calls.push({ command, ...(options.timeoutMs !== undefined ? options : {}) });
    return this.script(command);
  }
}

const identity = (text: string) => text;
const MIN = 60_000;
const MB = 1024 * 1024;
const FOLDER = "/srv/apps/shop";
/** What the release command's run takes. */
const RELEASE_OPS = { folder: FOLDER, app: "shop" };

async function caught(promise: Promise<unknown>): Promise<OpsCrewError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OpsCrewError);
    return error as OpsCrewError;
  }
  throw new Error("expected the operation to fail");
}

describe("moveTimeoutMs", () => {
  it("scales with the database size between a floor and a ceiling", () => {
    expect(moveTimeoutMs(0)).toBe(5 * MIN);
    expect(moveTimeoutMs(1)).toBe(6 * MIN);
    expect(moveTimeoutMs(100 * MB)).toBe(6 * MIN);
    expect(moveTimeoutMs(100 * MB + 1)).toBe(7 * MIN);
    expect(moveTimeoutMs(10 * 1024 * MB)).toBe(5 * MIN + Math.ceil((10 * 1024) / 100) * MIN);
    expect(moveTimeoutMs(10 ** 13)).toBe(6 * 60 * MIN);
    expect(moveTimeoutMs(Number.NaN)).toBe(6 * 60 * MIN);
    expect(moveTimeoutMs(-5)).toBe(5 * MIN);
  });
});

describe("services", () => {
  it("stops and starts the app in its folder and the edge's Caddy in /srv/edge", async () => {
    const remote = new FakeRemote("203.0.113.10");
    await stopService(remote, "app", { redact: identity, folder: FOLDER });
    await startService(remote, "app", { redact: identity, folder: FOLDER });
    await stopService(remote, "caddy", { redact: identity, folder: FOLDER });
    await startService(remote, "caddy", { redact: identity, folder: FOLDER });
    expect(remote.calls).toEqual([
      { command: "cd /srv/apps/shop && docker compose stop app", timeoutMs: 2 * MIN },
      {
        command:
          "cd /srv/apps/shop && if [ -f .maintenance ]; then exit 79; fi && docker compose up -d app",
        timeoutMs: 5 * MIN,
      },
      { command: "cd /srv/edge && docker compose stop caddy", timeoutMs: 2 * MIN },
      { command: "cd /srv/edge && docker compose up -d caddy", timeoutMs: 5 * MIN },
    ]);
  });

  // On Linux only: it runs the commands with sh.
  it.skipIf(process.platform === "win32")(
    "starts neither the app nor its workers once `opscrew maintenance on` closed it, and starts them on a server without its marker",
    async () => {
      const folder = await mkdtemp(
        join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "opscrew-start-"),
      );
      try {
        const stub = join(folder, "bin");
        await mkdir(stub);
        await writeFile(join(stub, "docker"), '#!/bin/sh\necho "$*" >> started\n', { mode: 0o755 });
        let afterApp = async () => {};
        const remote = new FakeRemote("203.0.113.10", async (command) => {
          const ran = spawnSync("sh", ["-c", command], {
            env: { PATH: `${stub}:${process.env.PATH}` },
            encoding: "utf8",
          });
          await afterApp();
          return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr };
        });
        const started = () => readFile(join(folder, "started"), "utf8").catch(() => "");
        const start = () =>
          startService(remote, "app", { redact: identity, folder, processes: ["mailer", "cron"] });

        // A new server has no marker.
        await start();
        expect(await started()).toBe("compose up -d app\ncompose up -d mailer cron\n");

        await rm(join(folder, "started"));
        await writeFile(join(folder, ".maintenance"), "{}\n");
        expect(await caught(start())).toMatchObject({
          code: "PHASE_PRECONDITION",
          message: "The app is closed for maintenance, so OpsCrew did not start it.",
        });
        expect(await started()).toBe("");

        // Closed between the two starts.
        await rm(join(folder, ".maintenance"));
        afterApp = () => writeFile(join(folder, ".maintenance"), "{}\n");
        expect((await caught(start())).message).toContain("closed for maintenance");
        expect(await started()).toBe("compose up -d app\n");
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  it("stops and starts nginx on the nginx edge, named in its steps", async () => {
    const remote = new FakeRemote("203.0.113.10");
    await stopService(remote, "nginx", { redact: identity, folder: FOLDER });
    await startService(remote, "nginx", { redact: identity, folder: FOLDER });
    expect(remote.calls.map((call) => call.command)).toEqual([
      "cd /srv/edge && docker compose stop nginx",
      "cd /srv/edge && docker compose up -d nginx",
    ]);
    const error = await caught(
      stopService(new FakeRemote("h", () => fail("no such service")), "nginx", {
        redact: identity,
        folder: FOLDER,
      }),
    );
    expect(error.message).toContain("stop nginx");
  });

  it("reloads each proxy keeping its configuration on an error, OpenLiteSpeed with its edge's own check", async () => {
    const remote = new FakeRemote("203.0.113.10");
    for (const proxy of ["caddy", "nginx", "openlitespeed"] as const) {
      await reloadEdge(remote, proxy, { redact: identity, folder: FOLDER });
    }
    expect(remote.calls.map((call) => call.command)).toEqual([
      "cd /srv/edge && docker compose exec -T caddy curl -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load -H Cache-Control:must-revalidate < /dev/null",
      "cd /srv/edge && docker compose exec -T nginx sh -c 'nginx -t -q && nginx -s reload' < /dev/null",
      "cd /srv/edge && docker compose exec -T openlitespeed sh /etc/opscrew/reload.sh < /dev/null",
    ]);
    const error = await caught(
      reloadEdge(
        new FakeRemote("h", () => fail("OpenLiteSpeed refused the configuration")),
        "openlitespeed",
        {
          redact: identity,
          folder: FOLDER,
        },
      ),
    );
    expect(error.message).toContain("reload OpenLiteSpeed");
  });

  it("names the step and host and passes stderr through the redactor", async () => {
    const token = fakeSecret("github-token");
    const redactor = new Redactor();
    redactor.addLiteral(token, "github-token");
    const remote = new FakeRemote("203.0.113.10", () =>
      fail(`Error response from daemon: denied ${token}\n`),
    );
    const error = await caught(
      startService(remote, "app", { redact: redactor.redact, folder: FOLDER }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("start the app");
    expect(error.message).toContain("203.0.113.10");
    expect(error.message).toContain("Error response from daemon");
    expect(error.message).not.toContain(token);
    expect(error.hint).toContain("docker compose ps");
  });

  it("truncates long stderr", async () => {
    const remote = new FakeRemote("h", () => fail("x".repeat(5000)));
    const error = await caught(stopService(remote, "caddy", { redact: identity, folder: FOLDER }));
    expect(error.message).toContain("stop Caddy");
    expect(error.message.length).toBeLessThan(800);
    expect(error.message).toContain("…");
  });

  it("reports a timeout and a connection failure", async () => {
    const timedOut = new FakeRemote("h", () => ({
      exitCode: 124,
      stdout: "",
      stderr: "",
      timedOut: true,
    }));
    const error = await caught(stopService(timedOut, "app", { redact: identity, folder: FOLDER }));
    expect(error.message).toMatch(/did not finish within 2 minutes/);

    const throwing = new FakeRemote("h", () => {
      throw new Error("spawn ssh ENOENT");
    });
    const thrown = await caught(
      startService(throwing, "caddy", { redact: identity, folder: FOLDER }),
    );
    expect(thrown.code).toBe("COMMAND_FAILED");
    expect(thrown.message).toContain("start Caddy");
    expect(thrown.message).toContain("spawn ssh ENOENT");
  });
});

describe("app health", () => {
  it("asks the app from a one-off container on the app's internal network using the server's pinned edge image", async () => {
    const remote = new FakeRemote("h");
    expect(await isAppHealthy(remote, 3000, "/healthz", "caddy", "shop")).toBe(true);
    // nginx's image is Alpine, with busybox wget too; OpenLiteSpeed's Ubuntu has GNU wget.
    expect(await isAppHealthy(remote, 3000, "/healthz", "nginx", "shop")).toBe(true);
    expect(await isAppHealthy(remote, 3000, "/healthz", "openlitespeed", "shop")).toBe(true);
    expect(remote.calls).toHaveLength(3);
    for (const [i, proxy] of (["caddy", "nginx", "openlitespeed"] as const).entries()) {
      const call = remote.calls[i];
      expect(call?.timeoutMs).toBe(MIN);
      expect(call?.command).toContain(
        "docker ps --filter label=com.docker.compose.project=shop --filter label=com.docker.compose.service=app --format '{{.Names}}' | head -n 1",
      );
      expect(call?.command).toContain(`/srv/edge/compose.yaml`);
      expect(call?.command).toContain(`--pull never --network shop_internal --entrypoint wget`);
      expect(call?.command).toContain(`'  ${proxy}:'`);
      expect(call?.command).toContain(`"http://$name:3000/healthz"`);
    }
  });

  it("asks the app's web container Compose runs, whatever its number (a rolling deploy's shop-app-2)", async () => {
    // A server where the rolling deploy left shop-app-2: a probe of shop-app-1 finds nothing.
    const remote = new FakeRemote("h", (command) =>
      command.includes("shop-app-1") ||
      !command.includes(
        "docker ps --filter label=com.docker.compose.project=shop --filter label=com.docker.compose.service=app --format '{{.Names}}' | head -n 1",
      )
        ? fail("wget: bad address 'shop-app-1'")
        : ok(),
    );
    expect(await isAppHealthy(remote, 3000, "/healthz", "caddy", "shop")).toBe(true);
    expect(remote.calls[0]?.command).toContain(
      `--pull never --network shop_internal --entrypoint wget`,
    );
    const late = await caught(
      waitAppHealthy(new FakeRemote("h", () => fail("no app container runs")), 3000, "/up", {
        redact: identity,
        folder: FOLDER,
        app: "shop",
        edge: "caddy",
        timeoutMs: 10_000,
        now: (() => {
          let t = 0;
          return () => (t += 5_000);
        })(),
        sleep: async () => {},
      }),
    );
    expect(late.message).toContain("did not answer on http://shop-app-<n>:3000/up");
    expect(late.message).toContain("no app container runs");
  });

  it("is false on a failed check, a timeout or a connection error", async () => {
    expect(
      await isAppHealthy(
        new FakeRemote("h", () => fail("wget: bad address")),
        80,
        "/",
        "caddy",
        "shop",
      ),
    ).toBe(false);
    expect(
      await isAppHealthy(
        new FakeRemote("h", () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: true })),
        80,
        "/",
        "caddy",
        "shop",
      ),
    ).toBe(false);
    expect(
      await isAppHealthy(
        new FakeRemote("h", () => {
          throw new Error("connection reset");
        }),
        80,
        "/",
        "caddy",
        "shop",
      ),
    ).toBe(false);
  });

  it("refuses paths that are not safe to put in the command", async () => {
    const remote = new FakeRemote("h");
    for (const path of ["health", "/'; reboot; '", "/a b", "/$(id)", "/`id`"]) {
      const error = await caught(isAppHealthy(remote, 3000, path, "caddy", "shop"));
      expect(error.code).toBe("INVALID_INPUT");
    }
    expect(remote.calls).toEqual([]);
  });

  it("waits until the app answers, with a fake clock", async () => {
    let t = 0;
    const sleeps: number[] = [];
    let n = 0;
    const remote = new FakeRemote("h", () => (++n >= 3 ? ok() : fail("connection refused")));
    await waitAppHealthy(remote, 8080, "/up", {
      redact: identity,
      folder: FOLDER,
      app: "shop",
      edge: "caddy",
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    expect(n).toBe(3);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it("throws a plain error naming the host when the app never answers", async () => {
    let t = 0;
    const token = fakeSecret("github-token");
    const remote = new FakeRemote("2001:db8::1", () => fail(`wget: server returned 500 ${token}`));
    const error = await caught(
      waitAppHealthy(remote, 3000, "/health", {
        redact: (text) => text.split(token).join("[redacted]"),
        folder: FOLDER,
        app: "shop",
        edge: "caddy",
        timeoutMs: 60_000,
        intervalMs: 10_000,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("2001:db8::1");
    expect(error.message).toContain("within 1 minute");
    expect(error.message).toContain("server returned 500");
    expect(error.message).not.toContain(token);
    expect(error.hint).toContain("docker compose logs --tail 200 app");
    expect(remote.calls.length).toBe(7);
  });
});

describe("database", () => {
  it("reads the database size in bytes", async () => {
    const remote = new FakeRemote("h", () => ok("123456789\n"));
    expect(await databaseSize(remote, { redact: identity, folder: FOLDER })).toBe(123_456_789);
    expect(remote.calls).toEqual([
      {
        command: `cd /srv/apps/shop && docker compose exec -T -e 'PGOPTIONS=-c search_path=pg_catalog -c role=none -c statement_timeout=0 -c lock_timeout=0' db psql -X -U app -d app -tAc "select pg_database_size('app')"`,
        timeoutMs: MIN,
      },
    ]);
  });

  it("fails plainly on unexpected size output", async () => {
    const error = await caught(
      databaseSize(new FakeRemote("h", () => ok("oops\n")), { redact: identity, folder: FOLDER }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("database size");
    const failed = await caught(
      databaseSize(new FakeRemote("h", () => fail('service "db" is not running')), {
        redact: identity,
        folder: FOLDER,
      }),
    );
    expect(failed.message).toContain('service "db" is not running');
  });

  it("dumps into a private file in the app's folder with a size-scaled timeout", async () => {
    const remote = new FakeRemote("h");
    await dumpDatabase(remote, 250 * MB, { redact: identity, folder: FOLDER });
    expect(dumpPath(FOLDER)).toBe("/srv/apps/shop/opscrew-move.dump");
    expect(remote.calls).toEqual([
      {
        command:
          "cd /srv/apps/shop && umask 077 && rm -f /srv/apps/shop/opscrew-move.dump && docker compose exec -T db pg_dump -U app -Fc app > /srv/apps/shop/opscrew-move.dump",
        timeoutMs: moveTimeoutMs(250 * MB),
      },
    ]);
    // With the app's two logins, whatever role the database gives its sessions.
    const own = new FakeRemote("h");
    await dumpDatabase(own, 0, { redact: identity, folder: FOLDER, logins: true });
    expect(own.calls[0]?.command).toContain("pg_dump -U app --role=app -Fc app >");
  });

  it("restores into the app database in one transaction", async () => {
    const remote = new FakeRemote("h");
    await restoreDatabase(remote, 0, { redact: identity, folder: FOLDER });
    expect(remote.calls).toEqual([
      {
        command:
          "cd /srv/apps/shop && chmod 600 /srv/apps/shop/opscrew-move.dump && docker compose exec -T db pg_restore -U app -d app --no-owner --single-transaction < /srv/apps/shop/opscrew-move.dump",
        timeoutMs: 5 * MIN,
      },
    ]);
  });

  it("with two logins, loads the dump in the database's container, owned by app_owner with its grants", async () => {
    const note =
      "OpsCrew left out of the database in PostgreSQL db: the settings app.tenant (every login). They belong to a login other than app_owner and app_runtime, or PostgreSQL did not let these two make them. If the app needs them, make them again as the superuser.";
    const remote = new FakeRemote("h", () => ({
      ...ok(),
      stderr: `ERROR: a row of data\n${note}\n`,
    }));
    const options = { redact: identity, folder: FOLDER, logins: true } as const;
    expect(await restoreDatabase(remote, 0, options)).toEqual([note]);
    const load = `export PGPASSWORD="$POSTGRES_PASSWORD" && ${loginsLoad({ host: "db", file: "/dev/stdin", setup: true })}`;
    expect(remote.calls).toEqual([
      {
        command: `cd /srv/apps/shop && chmod 600 /srv/apps/shop/opscrew-move.dump && docker compose exec -T db sh -c ${shellQuote(load)} < /srv/apps/shop/opscrew-move.dump`,
        timeoutMs: 5 * MIN,
      },
    ]);
  });

  it("recreates the app database empty from the maintenance database, ending stray sessions", async () => {
    const remote = new FakeRemote("h");
    await recreateDatabase(remote, { redact: identity, folder: FOLDER });
    expect(remote.calls).toEqual([
      {
        command:
          "cd /srv/apps/shop && docker compose exec -T db psql -U app -d postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE IF EXISTS app WITH (FORCE)' -c 'CREATE DATABASE app OWNER app TEMPLATE template0'",
        timeoutMs: 2 * MIN,
      },
    ]);
    const error = await caught(
      recreateDatabase(
        new FakeRemote("198.51.100.7", () => fail('psql: error: database "postgres" not found')),
        { redact: identity, folder: FOLDER },
      ),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("empty the database on 198.51.100.7");
    expect(error.hint).toContain("docker compose logs --tail 100 db");
  });

  it("never puts dump output or row data into errors", async () => {
    const stderr = [
      'pg_restore: error: COPY failed for table "users": ERROR:  duplicate key value violates unique constraint "users_pkey"',
      "DETAIL:  Key (email)=(someone@example.com) already exists.",
      'CONTEXT:  COPY users, line 1: "1\tsomeone@example.com\tsecret-row"',
      "Command was: INSERT INTO users VALUES (1, 'secret-row');",
      "    continued secret-row",
      "pg_restore: warning: errors ignored on restore: 1",
    ].join("\n");
    const remote = new FakeRemote("198.51.100.7", () => fail(stderr, "PGDMP binary dump bytes"));
    const error = await caught(restoreDatabase(remote, 0, { redact: identity, folder: FOLDER }));
    expect(error.message).toContain("restore the database");
    expect(error.message).toContain("198.51.100.7");
    expect(error.message).toContain("duplicate key value");
    expect(error.message).toContain("errors ignored on restore");
    expect(error.message).not.toContain("someone@example.com");
    expect(error.message).not.toContain("secret-row");
    expect(error.message).not.toContain("PGDMP");

    const dump = await caught(
      dumpDatabase(new FakeRemote("h", () => fail("pg_dump: error: x", "PGDMP")), 0, {
        redact: identity,
        folder: FOLDER,
      }),
    );
    expect(dump.message).toContain("dump the database");
    expect(dump.message).not.toContain("PGDMP");
  });

  it("removes the dump and ignores a missing file", async () => {
    const remote = new FakeRemote("h");
    await removeDump(remote, { redact: identity, folder: FOLDER });
    expect(remote.calls).toEqual([
      { command: "rm -f /srv/apps/shop/opscrew-move.dump", timeoutMs: MIN },
    ]);
    const error = await caught(
      removeDump(new FakeRemote("h", () => ({ exitCode: 255, stdout: "", stderr: "timeout" })), {
        redact: identity,
        folder: FOLDER,
      }),
    );
    expect(error.message).toContain("remove the database dump");
  });
});

describe("copyDump", () => {
  it("copies between the servers through this computer with the pinned host keys", async () => {
    const runner = new ScriptedRunner();
    await copyDump(runner, {
      from: "203.0.113.10",
      to: "198.51.100.7",
      keyFile: "/home/u/.opscrew/k",
      knownHostsFile: "/home/u/.opscrew/known_hosts",
      sizeBytes: 50 * MB,
      redact: identity,
      folder: FOLDER,
    });
    expect(runner.calls).toEqual([
      {
        command: "scp",
        args: [
          "-3",
          "-i",
          "/home/u/.opscrew/k",
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "UserKnownHostsFile=/home/u/.opscrew/known_hosts",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "ForwardAgent=no",
          "-P",
          "22",
          "deploy@203.0.113.10:/srv/apps/shop/opscrew-move.dump",
          "deploy@198.51.100.7:/srv/apps/shop/opscrew-move.dump",
        ],
        options: { timeoutMs: 6 * MIN },
      },
    ]);
  });

  it("uses the same SSH options as sshArgs", async () => {
    const runner = new ScriptedRunner();
    await copyDump(runner, {
      from: "a.example",
      to: "b.example",
      keyFile: "k",
      knownHostsFile: "kh",
      sizeBytes: 0,
      redact: identity,
      folder: FOLDER,
    });
    const ssh = sshArgs({ host: "x", keyFile: "k", knownHostsFile: "kh" });
    const options = ssh.slice(0, ssh.indexOf("-p"));
    expect(runner.calls[0]?.args.slice(1, 1 + options.length)).toEqual(options);
  });

  it("puts IPv6 addresses in brackets", async () => {
    const runner = new ScriptedRunner();
    await copyDump(runner, {
      from: "2001:db8::1",
      to: "2001:db8::2",
      keyFile: "k",
      knownHostsFile: "kh",
      sizeBytes: 0,
      redact: identity,
      folder: FOLDER,
    });
    expect(runner.calls[0]?.args.slice(-2)).toEqual([
      "deploy@[2001:db8::1]:/srv/apps/shop/opscrew-move.dump",
      "deploy@[2001:db8::2]:/srv/apps/shop/opscrew-move.dump",
    ]);
  });

  it("refuses host names that scp would read as options or paths", async () => {
    const runner = new ScriptedRunner();
    for (const host of ["-oProxyCommand=x", "a b", "h/x", "", "user@h"]) {
      const error = await caught(
        copyDump(runner, {
          from: host,
          to: "b",
          keyFile: "k",
          knownHostsFile: "kh",
          sizeBytes: 0,
          redact: identity,
          folder: FOLDER,
        }),
      );
      expect(error.code).toBe("INVALID_INPUT");
    }
    expect(runner.calls).toEqual([]);
  });

  it("names both hosts on failure with redacted stderr and a size-scaled timeout", async () => {
    const token = fakeSecret("github-token");
    const runner = new ScriptedRunner(() => ({
      exitCode: 1,
      stdout: "PGDMP",
      stderr: `Host key verification failed. ${token}`,
    }));
    const error = await caught(
      copyDump(runner, {
        from: "203.0.113.10",
        to: "198.51.100.7",
        keyFile: "k",
        knownHostsFile: "kh",
        sizeBytes: 1024 * MB,
        redact: (text) => text.split(token).join("[redacted]"),
        folder: FOLDER,
      }),
    );
    expect(runner.calls[0]?.options?.timeoutMs).toBe(moveTimeoutMs(1024 * MB));
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("copy the database dump");
    expect(error.message).toContain("203.0.113.10");
    expect(error.message).toContain("198.51.100.7");
    expect(error.message).toContain("Host key verification failed");
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain("PGDMP");
  });
});

describe("a move's marker on the new server (FR-3027)", () => {
  const IMAGE = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
  const ops = { redact: identity, folder: FOLDER };

  it("writes the marker in the app's folder, made first, then copied, and removes it", async () => {
    const remote = new FakeRemote("h");
    await markMove(remote, "waiting", ops);
    await markMove(remote, "copied", ops);
    await markMove(remote, undefined, ops);
    expect(remote.calls).toEqual([
      {
        command: "mkdir -p /srv/apps/shop && : > /srv/apps/shop/.move.waiting",
        timeoutMs: MIN,
      },
      {
        // The first thing on a new server when the move copies no data: it has no folder yet.
        command: "mkdir -p /srv/apps/shop && printf '%s\\n' copied > /srv/apps/shop/.move.waiting",
        timeoutMs: MIN,
      },
      { command: "rm -f /srv/apps/shop/.move.waiting", timeoutMs: MIN },
    ]);
    const error = await caught(
      markMove(new FakeRemote("h", () => fail("Permission denied")), "waiting", ops),
    );
    expect(error.message).toBe("Could not hold the app for its data on h: Permission denied");
  });

  it("keeps the workers and cron stopped by a marker of their own", async () => {
    const remote = new FakeRemote("h");
    await markBeside(remote, true, ops);
    await markBeside(remote, false, ops);
    expect(remote.calls.map(({ command }) => command)).toEqual([
      "mkdir -p /srv/apps/shop && : > /srv/apps/shop/.move.beside",
      "rm -f /srv/apps/shop/.move.beside",
    ]);
  });

  it("reads the image the deploy left, and whether the move's marker holds the app", async () => {
    const answer = (image: string, marker: string) =>
      new FakeRemote("h", () => ok(`image=${image}\nmarker=${marker}\n`));
    // The marker holds the app whatever a later run recorded: an empty one waits for the data.
    expect(await readDeployed(answer(IMAGE, ""), ops)).toEqual({ image: IMAGE, waiting: true });
    expect(await readDeployed(answer(IMAGE, "copied"), ops)).toEqual({
      image: IMAGE,
      waiting: false,
    });
    expect(await readDeployed(answer(IMAGE, "none"), ops)).toEqual({
      image: IMAGE,
      waiting: false,
    });
    // A release that failed before the switch wrote no .env; anything but a digest is none.
    expect(await readDeployed(answer("", ""), ops)).toEqual({ image: undefined, waiting: false });
    expect(await readDeployed(answer("ghcr.io/acme/shop:latest", ""), ops)).toEqual({
      image: undefined,
      waiting: false,
    });
    const remote = answer(IMAGE, "none");
    await readDeployed(remote, ops);
    expect(remote.calls[0]?.command).toBe(
      "cd /srv/apps/shop && printf 'image=%s\\nmarker=%s\\n' \"$(sed -n 's/^APP_IMAGE=//p' .env 2> /dev/null)\" \"$(cat .move.waiting 2> /dev/null || echo none)\"",
    );
  });

  it("accepts the image and the services running, and names a service that does not run", async () => {
    const remote = new FakeRemote("h", () => ok("db\ncache\n"));
    await requireServicesUp(remote, ["db", "cache"], ops);
    expect(remote.calls).toEqual([
      {
        command:
          "cd /srv/apps/shop && docker image inspect --format '{{.Id}}' \"$(sed -n 's/^APP_IMAGE=//p' .env)\" > /dev/null && docker compose ps --status running --services",
        timeoutMs: MIN,
      },
    ]);
    const stopped = await caught(
      requireServicesUp(new FakeRemote("h", () => ok("db\n")), ["db", "cache"], ops),
    );
    expect(stopped.message).toBe(
      "The deploy on h left cache not running, so the app's data can't be copied there yet.",
    );
    const missing = await caught(
      requireServicesUp(new FakeRemote("h", () => fail("No such image")), ["db"], ops),
    );
    expect(missing.message).toBe(
      "Could not check the app's image and services on h: No such image",
    );
  });
});

describe("verifyDump", () => {
  const hash = "a".repeat(64);

  it("checks that Postgres can read the dump and returns its SHA-256", async () => {
    const remote = new FakeRemote("h", () => ok(`${hash}  ${dumpPath(FOLDER)}\n`));
    expect(await verifyDump(remote, 250 * MB, { redact: identity, folder: FOLDER })).toBe(hash);
    expect(remote.calls).toEqual([
      {
        command:
          "cd /srv/apps/shop && docker compose exec -T db pg_restore --list < /srv/apps/shop/opscrew-move.dump > /dev/null && sha256sum /srv/apps/shop/opscrew-move.dump",
        timeoutMs: moveTimeoutMs(250 * MB),
      },
    ]);
  });

  it("fails plainly on an unreadable dump or a missing checksum", async () => {
    const unreadable = await caught(
      verifyDump(
        new FakeRemote("198.51.100.7", () =>
          fail("pg_restore: error: input file does not appear to be a valid archive"),
        ),
        0,
        { redact: identity, folder: FOLDER },
      ),
    );
    expect(unreadable.code).toBe("COMMAND_FAILED");
    expect(unreadable.message).toContain("read the database dump on 198.51.100.7");
    expect(unreadable.message).toContain("does not appear to be a valid archive");
    expect(unreadable.hint).toContain("opscrew retarget");
    const garbled = await caught(
      verifyDump(new FakeRemote("h", () => ok("oops\n")), 0, { redact: identity, folder: FOLDER }),
    );
    expect(garbled.message).toContain("did not report a checksum");
  });
});

describe("a service moving between the app's servers (feature 018)", () => {
  const options = {
    redact: identity,
    folder: FOLDER,
    database: "orders",
    command: "opscrew provision",
  };

  it("runs the database's commands in the moving service, and its hints name the command", async () => {
    const remote = new FakeRemote("h", (command) =>
      command.includes("sha256sum") ? ok(`${"b".repeat(64)}  x\n`) : ok("42\n"),
    );
    expect(await databaseSize(remote, options)).toBe(42);
    await dumpDatabase(remote, 0, options);
    await verifyDump(remote, 0, options);
    await recreateDatabase(remote, options);
    await restoreDatabase(remote, 0, options);
    const execs = remote.calls.map(
      (call) => /docker compose exec -T (?:-e '[^']*' )?(\S+)/.exec(call.command)?.[1],
    );
    expect(execs).toEqual(["orders", "orders", "orders", "orders", "orders"]);

    const failing = new FakeRemote("h", () => fail("no such service"));
    expect((await caught(databaseSize(failing, options))).hint).toContain(
      "docker compose logs --tail 100 orders",
    );
    expect((await caught(verifyDump(failing, 0, options))).hint).toContain("`opscrew provision`");
    expect((await caught(stopService(failing, "app", options))).hint).toContain(
      "then run `opscrew provision` again",
    );
  });

  it("copies the dump over the servers' own SSH port", async () => {
    const runner = new ScriptedRunner(() => fail("Connection refused"));
    const error = await caught(
      copyDump(runner, {
        ...options,
        from: "203.0.113.10",
        to: "198.51.100.7",
        keyFile: "k",
        knownHostsFile: "kh",
        sizeBytes: 0,
        port: 2222,
      }),
    );
    const args = runner.calls[0]?.args ?? [];
    expect(args[args.indexOf("-P") + 1]).toBe("2222");
    expect(error.hint).toContain("then run `opscrew provision` again");
  });
});

describe("the release command in the maintenance window", () => {
  it("finds the release service in the server's compose file", async () => {
    const remote = new FakeRemote("h", () => ok("app\nrelease\ndb\ncaddy\n"));
    expect(await hasReleaseService(remote, { redact: identity, folder: FOLDER })).toBe(true);
    expect(remote.calls).toEqual([
      {
        command: "cd /srv/apps/shop && docker compose --profile release config --services",
        timeoutMs: MIN,
      },
    ]);
    const without = new FakeRemote("h", () => ok("app\ndb\ncaddy\n"));
    expect(await hasReleaseService(without, { redact: identity, folder: FOLDER })).toBe(false);
    const similar = new FakeRemote("h", () => ok("app\nrelease-notes\n"));
    expect(await hasReleaseService(similar, { redact: identity, folder: FOLDER })).toBe(false);
    const error = await caught(
      hasReleaseService(new FakeRemote("h", () => fail("no configuration file provided")), {
        redact: identity,
        folder: FOLDER,
      }),
    );
    expect(error.message).toContain("read the Compose services on h");
  });

  it("runs the release service in a one-off container with a deploy's time at least", async () => {
    const remote = new FakeRemote("h");
    await runRelease(remote, 250 * MB, RELEASE_OPS);
    expect(remote.calls).toHaveLength(1);
    const { command, timeoutMs } = remote.calls[0] ?? { command: "" };
    // The server ends the command at its limit; this computer waits longer, for the lock too.
    expect(timeoutMs).toBe(67 * MIN);
    // Under the app's start lock, a release container left there goes first (#622).
    const steps = [
      "cd /srv/apps/shop && exec 7> .start.lock && ",
      "flock -w 300 7",
      "--filter label=com.docker.compose.project=shop --filter label=com.docker.compose.service=release --filter label=com.docker.compose.oneoff=True",
      "docker rm --force",
      "timeout -s KILL 3600 docker compose run --rm --no-deps -T release ",
    ].map((step) => command.indexOf(step));
    expect(steps[0]).toBe(0);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    // A larger database gets more, up to the move's 6 hours.
    const large = new FakeRemote("h");
    await runRelease(large, 10 * 1024 * MB, RELEASE_OPS);
    await runRelease(large, Number.POSITIVE_INFINITY, RELEASE_OPS);
    expect(large.calls.map((call) => call.timeoutMs)).toEqual([115 * MIN, 367 * MIN]);
    // The plan's own limit is a floor too (#664).
    const longer = new FakeRemote("h");
    await runRelease(longer, 250 * MB, { ...RELEASE_OPS, releaseMinutes: 180 });
    expect(longer.calls[0]?.timeoutMs).toBe(187 * MIN);
    expect(longer.calls[0]?.command).toContain(`timeout -s KILL ${180 * 60} docker compose run`);
    expect(large.calls[0]?.command).toContain(`timeout -s KILL ${108 * 60} docker compose run`);
    expect(large.calls[1]?.command).toContain(`timeout -s KILL ${360 * 60} docker compose run`);
  });

  /**
   * Runs what {@link runRelease} sends in a real shell, with a fake Docker, clock and lock: the
   * release command exits with `exitCode` after `seconds`.
   */
  const onServer = async (
    given: { exitCode: number; seconds: number; busy?: boolean; stuck?: boolean; gone?: boolean },
    use: (run: () => Promise<void>, seen: () => Promise<string>) => Promise<void>,
  ) => {
    const folder = await mkdtemp(join(tmpdir(), "opscrew-release-"));
    try {
      const bin = join(folder, "bin");
      await mkdir(bin);
      const tool = (name: string, lines: string[]) =>
        writeFile(join(bin, name), `${["#!/bin/sh", ...lines].join("\n")}\n`, { mode: 0o755 });
      const log = join(folder, "calls");
      await writeFile(log, "");
      await writeFile(join(folder, "now"), "1000");
      await tool("date", [`cat "${folder}/now"`]);
      await tool("flock", [`echo "flock $*" >> "${log}"`, `exit ${given.busy === true ? 1 : 0}`]);
      await tool("timeout", [`echo "timeout $1 $2 $3" >> "${log}"`, "shift 3", 'exec "$@"']);
      await tool("docker", [
        `echo "docker $1 $2" >> "${log}"`,
        'case "$1" in',
        // A release container is there once the command ran, until it is removed.
        `  ps) if [ -f "${folder}/left" ]; then echo c1; fi ;;`,
        `  rm) ${given.stuck === true ? "exit 1" : `rm -f "${folder}/left"`} ;;`,
        `  compose) echo "opscrew: busy"; : > "${folder}/left"`,
        `    echo ${1000 + given.seconds} > "${folder}/now"; exit ${given.exitCode} ;;`,
        "esac",
      ]);
      const remote = new FakeRemote("h", (command) => {
        const done = spawnSync(
          "sh",
          ["-c", given.gone === true ? `exec >&-; ${command}` : command],
          {
            encoding: "utf8",
            env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
          },
        );
        return { exitCode: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
      });
      await use(
        () => runRelease(remote, 0, { ...RELEASE_OPS, folder }),
        () => readFile(log, "utf8"),
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  };

  it.skipIf(process.platform === "win32")(
    "the server itself ends a release command at its limit, and tells that by the time it took",
    async () => {
      await onServer({ exitCode: 0, seconds: 30 }, async (run, seen) => {
        await run();
        expect(await seen()).toContain("timeout -s KILL 3600\ndocker compose run");
      });
      // Killed at the limit: its container goes, on the server, whatever became of the connection.
      await onServer({ exitCode: 137, seconds: 3600 }, async (run, seen) => {
        expect((await caught(run())).message).toContain(
          "it didn't finish within 60 minutes, so it was stopped;",
        );
        expect(await seen()).toContain("docker rm --force");
      });
      await onServer({ exitCode: 137, seconds: 3600, stuck: true }, async (run) => {
        expect((await caught(run())).message).toContain(
          "it didn't finish within 60 minutes, and it may still run there;",
        );
      });
      // The kernel kills one that takes too much memory with the same code, long before.
      await onServer({ exitCode: 137, seconds: 30 }, async (run) => {
        expect((await caught(run())).message).toContain("it exited with code 137 ");
      });
      // Its own 255 and 75 are its exit codes, not a lost connection or a held lock.
      for (const exitCode of [255, 75]) {
        await onServer({ exitCode, seconds: 30 }, async (run) => {
          expect((await caught(run())).message).toContain(`it exited with code ${exitCode} `);
        });
      }
      // Nobody listens any more once it has the lock: the command never starts.
      await onServer({ exitCode: 0, seconds: 0, gone: true }, async (run, seen) => {
        await caught(run());
        expect(await seen()).not.toContain("docker compose");
      });
      await onServer({ exitCode: 0, seconds: 0, busy: true }, async (run, seen) => {
        expect((await caught(run())).message).toContain("still runs there");
        expect(await seen()).toBe("flock -w 300 7\n");
      });
    },
  );

  it("a lost connection stops the release command, or says how long it may still run", async () => {
    const lost = (command: string): CommandResult =>
      command.includes("-T release")
        ? { exitCode: 255, stdout: "", stderr: "client_loop: send disconnect: Broken pipe" }
        : ok();
    const back = new FakeRemote("h", lost);
    const stopped = await caught(runRelease(back, 0, RELEASE_OPS));
    expect(stopped.message).toContain("the SSH connection was lost, so OpsCrew stopped it");
    expect(back.calls).toHaveLength(2);
    expect(back.calls[1]?.command).toContain("docker rm --force");
    // The connection is gone for the removal too.
    const gone = new FakeRemote("h", () => ({ exitCode: 255, stdout: "", stderr: "" }));
    const left = await caught(runRelease(gone, 0, RELEASE_OPS));
    expect(left.message).toContain(
      "the SSH connection was lost, so it may still run there; the server ends it after 60 minutes",
    );
    for (const error of [stopped, left]) {
      expect(error.hint).toContain("run `opscrew retarget` again");
    }
  });

  it("waits for the start lock, then says what may hold it and to run the move again", async () => {
    const held = new FakeRemote("h", () => ({
      exitCode: 75,
      stdout: "opscrew: busy\n",
      stderr: "",
    }));
    const error = await caught(runRelease(held, 0, RELEASE_OPS));
    expect(error.message).toContain(
      "a deploy, a snapshot or an earlier run of the release command still runs there",
    );
    expect(error.message).not.toContain("it ran only on the copy");
    expect(error.hint).toBe("Let it end, then run `opscrew retarget` again.");
  });

  it.each([
    { tool: "Prisma P3018", stderr: PRISMA_P3018 },
    { tool: "SQLAlchemy", stderr: SQLALCHEMY_ERROR },
  ])("a failed release ($tool) shows the exit code and none of its output", async ({ stderr }) => {
    const remote = new FakeRemote("198.51.100.7", () => ({
      exitCode: 1,
      stdout: stderr,
      stderr,
    }));
    const error = await caught(runRelease(remote, 0, RELEASE_OPS));
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toBe(
      "Could not run the release command (app.releaseCommand in opscrew/plan.yaml) on 198.51.100.7: it exited with code 1 (it ran only on the copy of the database on the new server; your users' data on the old server is untouched).",
    );
    expect(error.hint).toContain(
      "as deploy there, `cd /srv/apps/shop && docker compose run --rm --no-deps -T release`",
    );
    expect(error.hint).toContain("app.releaseCommand");
    expect(error.hint).not.toContain("198.51.100.7");
    for (const fragment of RELEASE_OUTPUT_FRAGMENTS) {
      expect(`${error.message}\n${error.hint}`).not.toContain(fragment);
    }
  });

  it("a release that times out or loses the connection says so plainly", async () => {
    const slow = new FakeRemote("h", () => ({
      exitCode: 1,
      stdout: "",
      stderr: SQLALCHEMY_ERROR,
      timedOut: true,
    }));
    const late = await caught(runRelease(slow, 0, RELEASE_OPS));
    expect(late.message).toContain(
      "it didn't finish within 60 minutes, and it may still run there; check that it exits when its work is done",
    );
    // Its container outlives the connection: the move stops it.
    const hangs = new FakeRemote("h", (command: string) => ({
      exitCode: command.includes("-T release") ? 1 : 0,
      stdout: "",
      stderr: "",
      timedOut: command.includes("-T release"),
    }));
    const stopped = await caught(runRelease(hangs, 0, RELEASE_OPS));
    expect(stopped.message).toContain("it didn't finish within 60 minutes, so it was stopped;");
    expect(hangs.calls[1]?.command).toContain(
      "--filter label=com.docker.compose.project=shop --filter label=com.docker.compose.service=release --filter label=com.docker.compose.oneoff=True",
    );
    // Nothing ran: an earlier command couldn't be stopped.
    for (const [exitCode, stdout, why] of [
      [76, "opscrew: stuck\n", "one of an earlier run may still run there and couldn't be stopped"],
      [75, "", "it exited with code 75"],
    ] as const) {
      const held = new FakeRemote("h", () => ({ exitCode, stdout, stderr: "" }));
      expect((await caught(runRelease(held, 0, RELEASE_OPS))).message).toContain(why);
    }
    const broken = new FakeRemote("h", () => {
      throw new Error(SQLALCHEMY_ERROR);
    });
    const lost = await caught(runRelease(broken, 0, RELEASE_OPS));
    expect(lost.message).toContain("the SSH connection failed");
    for (const fragment of RELEASE_OUTPUT_FRAGMENTS) {
      expect(`${late.message}${late.hint}${lost.message}${lost.hint}`).not.toContain(fragment);
    }
  });
});

function noWebPlan(healthCheck: HealthCheck): DeployPlan {
  const base = testPlan({ deployed: true });
  const { port: _port, healthPath: _healthPath, ...appRest } = base.app;
  return DeployPlanSchema.parse({
    ...base,
    app: { ...appRest, name: "bot", healthCheck },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: { provider: "none", proxied: false, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}

describe("waitAppReady and isAppReady (FR-6812)", () => {
  it("delegates to waitAppHealthy for a web plan without changing its HTTP probe", async () => {
    const plan = testPlan({ deployed: true });
    const remote = new FakeRemote("203.0.113.10");
    await waitAppReady(remote, plan, {
      redact: identity,
      folder: FOLDER,
      sleep: async () => {},
    });
    expect(remote.calls).toHaveLength(1);
    expect(remote.calls[0]?.command).toContain("--entrypoint wget");
    expect(remote.calls[0]?.command).toContain("http://$name:3000/api/health");
    expect(await isAppReady(remote, plan)).toBe(true);
  });

  it("polls docker inspect until a process-check app stays running without restarting for 30s", async () => {
    const plan = noWebPlan({ kind: "process" });
    let t = 0;
    let poll = 0;
    const remote = new FakeRemote("203.0.113.10", () => {
      poll++;
      // Starts exited, then runs steadily with restartCount=0.
      return ok(poll === 1 ? "exited false 0 \n" : "running false 0 \n");
    });
    await waitAppReady(remote, plan, {
      redact: identity,
      folder: "/srv/apps/bot",
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(remote.calls.every((c) => c.command.includes("docker inspect"))).toBe(true);
    expect(remote.calls.some((c) => c.command.includes("wget"))).toBe(false);
    // Poll 1: exited (t=0); Poll 2: running baseline (t=5s); Polls 3..8: running up to t=35s (30s elapsed).
    expect(t).toBe(35_000);
    expect(await isAppReady(remote, plan)).toBe(true);
  });

  it("resets stability on restart and fails when a process-check app keeps restarting or exits", async () => {
    const plan = noWebPlan({ kind: "process" });
    let t = 0;
    let restarts = 0;
    const remote = new FakeRemote("203.0.113.10", () => ok(`running false ${++restarts} \n`));
    const error = await caught(
      waitAppReady(remote, plan, {
        redact: identity,
        folder: "/srv/apps/bot",
        timeoutMs: 25_000,
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("did not pass its process check");
    expect(error.message).toContain("restarted");

    const exited = new FakeRemote("203.0.113.10", () => ok("exited false 1 \n"));
    expect(await isAppReady(exited, plan)).toBe(false);
  });

  it("for kind=linuxgsm, wants the game up and gives an install its time (#650)", async () => {
    const plan = noWebPlan({ kind: "linuxgsm" });
    const installing = new FakeRemote("203.0.113.10", () => ok("running false 0 starting\n"));
    expect(await isAppReady(installing, plan)).toBe(false);
    const up = new FakeRemote("203.0.113.10", () => ok("running false 0 healthy\n"));
    expect(await isAppReady(up, plan)).toBe(true);
    expect(appReadyTimeoutMs(plan)).toBe(1_830_000);
    expect(appReadyTimeoutMs(noWebPlan({ kind: "linuxgsm", installSeconds: 300 }))).toBe(330_000);
  });

  it("for kind=command, waits until healthy and stable, and fails when unhealthy", async () => {
    const plan = noWebPlan({ kind: "command", command: "python -m bot.health" });
    let t = 0;
    let poll = 0;
    const remote = new FakeRemote("203.0.113.10", () => {
      poll++;
      return ok(poll <= 2 ? "running false 0 starting\n" : "running false 0 healthy\n");
    });
    await waitAppReady(remote, plan, {
      redact: identity,
      folder: "/srv/apps/bot",
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    // Poll 1..2 starting (t=0, 5s); Poll 3 healthy baseline (t=10s); healthy for 30s -> t=40s.
    expect(t).toBe(40_000);
    expect(await isAppReady(remote, plan)).toBe(true);

    let t2 = 0;
    const unhealthy = new FakeRemote("203.0.113.10", () => ok("running false 0 unhealthy\n"));
    expect(await isAppReady(unhealthy, plan)).toBe(false);
    const error = await caught(
      waitAppReady(unhealthy, plan, {
        redact: identity,
        folder: "/srv/apps/bot",
        timeoutMs: 10_000,
        now: () => t2,
        sleep: async (ms) => {
          t2 += ms;
        },
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("unhealthy");
  });

  it("extends waitAppReady default timeout to max(5m, startPeriodSeconds + 90s + 30s) for command checks (#300)", async () => {
    const plan = noWebPlan({
      kind: "command",
      command: "python -m bot.health",
      startPeriodSeconds: 600,
    });
    // Becomes healthy at 10 minutes (600_000 ms), past the 5-minute default, then stays stable 30s.
    let t = 0;
    const remote = new FakeRemote("203.0.113.10", () =>
      ok(t < 600_000 ? "running false 0 starting\n" : "running false 0 healthy\n"),
    );
    await waitAppReady(remote, plan, {
      redact: identity,
      folder: "/srv/apps/bot",
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    expect(t).toBe(630_000);

    // Never becomes healthy -> times out at 12 minutes (600 + 90 + 30 = 720s).
    let t2 = 0;
    const stuck = new FakeRemote("203.0.113.10", () => ok("running false 0 starting\n"));
    const error = await caught(
      waitAppReady(stuck, plan, {
        redact: identity,
        folder: "/srv/apps/bot",
        now: () => t2,
        sleep: async (ms) => {
          t2 += ms;
        },
      }),
    );
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toContain("12 minutes");
  });
});

describe("the edge's Caddy reload", () => {
  it("is the same command in ssh-host's host plans as in the deploy scripts", () => {
    expect(SSH_HOST_CADDY_RELOAD).toBe(CADDY_RELOAD);
  });
});
