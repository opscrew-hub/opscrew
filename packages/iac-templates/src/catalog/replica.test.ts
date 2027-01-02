// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions syntax, not JavaScript templates.
// Feature 057: the rendered primary and standby, the replication login, the deploy's start rule
// for the standby, and the app's read variables (T5702).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSTGRES_NO_TRANSACTION_LIMIT } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, type PlanService } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testCloudflareAccount, testContext } from "../__fixtures__/plans";
import { renderDrill } from "../drill";
import { renderDeployment } from "../render";
import {
  publishedOnNetwork,
  renderCompose,
  renderRuntimeFiles,
  renderServerCompose,
} from "../runtime";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { snapshotScript } from "../workflow/snapshot-script";
import { snapshotParts } from "../workflow/snapshots";
import { withAppEnv, withLogins, withPooler, withServices } from "./__fixtures__/plans";
import {
  appVariables,
  initStepsFor,
  releaseVariables,
  serviceRotation,
  serviceSecrets,
  serviceSpec,
  workerVariables,
} from "./index";
import { SESSION_OPTIONS } from "./postgres-extensions";
import {
  DEFAULT_MAX_SLOT_WAL_KEEP_GB,
  HBA_FILE,
  REPLICATOR_PASSWORD_ENV,
  standbyStart,
} from "./replica";
import type { ServiceContext } from "./types";

type ComposeService = Record<string, unknown> & {
  command?: string[];
  env_file?: string[];
  depends_on?: Record<string, { condition: string }>;
  labels?: Record<string, string>;
  ports?: string[];
  profiles?: string[];
  volumes?: string[];
};

/** A WireGuard public key made at runtime from `seed`, never a literal. */
const wgKey = (seed: string) => createHash("sha256").update(seed).digest("base64");

const hetzner = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "nbg1",
  serverType: "cx33",
  backups: true,
};

interface ReplicaOptions {
  /** The primary's server: `data` (an extra server, the default) or `app`. */
  primary?: "data" | "app";
  /** `services[].replica`'s other fields. */
  replica?: Record<string, unknown>;
  /** `deployment.replicas.db`. */
  record?: Record<string, unknown>;
  /** The PostgreSQL's options. */
  options?: Record<string, unknown>;
  /** A Valkey (`cache`) on the standby's server too. */
  cacheOnStandby?: boolean;
  /** Plan fields on top. */
  fields?: Record<string, unknown>;
}

/**
 * `shop` with its PostgreSQL `db` on the extra server `data` (or the app's server) and a standby on
 * the extra server `standby`, all on the private network: the app `.1`, then `data` `.2` and
 * `standby` `.3` (or `standby` `.2` without `data`).
 */
function replicaPlan(o: ReplicaOptions = {}): DeployPlan {
  const servers = o.primary === "app" ? ["standby"] : ["data", "standby"];
  return withServices(
    [
      {
        kind: "postgres",
        ...(o.primary === "app" ? {} : { server: "data" }),
        replica: { server: "standby", ...o.replica },
        ...(o.options === undefined ? {} : { options: o.options }),
      },
      ...(o.cacheOnStandby ? [{ kind: "valkey" as const, server: "standby" }] : []),
    ],
    {
      servers: servers.map((name) => ({ name, target: hetzner })),
      network: {
        range: "10.200.4.0/24",
        members: ["app", ...servers].map((name, i) => ({
          name,
          address: `10.200.4.${i + 1}`,
          port: 51820,
          publicKey: wgKey(name),
        })),
      },
      ...(o.record === undefined
        ? {}
        : { deployment: { replicas: { db: { server: "standby", major: 17, ...o.record } } } }),
      ...o.fields,
    },
  );
}

/** {@link replicaPlan} without the standby: `db` on `data`, no `standby` server. */
function withoutReplica(): DeployPlan {
  const plan = replicaPlan();
  return DeployPlanSchema.parse({
    ...plan,
    servers: plan.servers?.filter((s) => s.name !== "standby"),
    network: {
      ...plan.network,
      members: plan.network?.members.filter((m) => m.name !== "standby"),
    },
    services: plan.services.map(({ replica: _replica, ...service }) => service),
  });
}

function services(content: string): Record<string, ComposeService> {
  return (parse(content) as { services: Record<string, ComposeService> }).services;
}

/** The service `db` of the server `server`'s Compose file. */
function dbOn(plan: DeployPlan, server: string): ComposeService {
  const file = server === "app" ? renderCompose(plan) : renderServerCompose(plan, server);
  const db = services(file.content).db;
  if (db === undefined) throw new Error(`no db on ${server}`);
  return db;
}

const db = (plan: DeployPlan): PlanService => {
  const service = plan.services.find((s) => s.name === "db");
  if (service === undefined) throw new Error("no db");
  return service;
};

/** The context of `db`, its secrets as `<name>`, read on `consumerServer`. */
function ctx(plan: DeployPlan, consumerServer?: string): ServiceContext {
  return {
    plan,
    service: db(plan),
    secretRef: (secret) => `<${secret}>`,
    ...(consumerServer === undefined ? {} : { consumerServer }),
  };
}

const COMMAND = [
  "postgres",
  "-c",
  "wal_level=replica",
  "-c",
  "wal_log_hints=on",
  "-c",
  "max_slot_wal_keep_size=10GB",
  "-c",
  `hba_file=${HBA_FILE}`,
];

describe("the primary's and the standby's Compose services", () => {
  it("runs the primary with the replication settings and the mounted pg_hba.conf, published on its server's private address", () => {
    const primary = dbOn(replicaPlan(), "data");
    expect(primary.command).toEqual(COMMAND);
    expect(primary.volumes).toEqual([
      "/srv/data/shop/db:/var/lib/postgresql/data",
      `./services/db/pg_hba.conf:${HBA_FILE}:ro`,
    ]);
    expect(primary.ports).toEqual(["10.200.4.2:5432:5432"]);
    expect(primary.profiles).toBeUndefined();
    expect(primary.labels?.["dev.opscrew.config-sha256"]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("caps the slot at maxSlotWalKeepGb, and at 10 GB without it", () => {
    expect(DEFAULT_MAX_SLOT_WAL_KEEP_GB).toBe(10);
    const capped = dbOn(replicaPlan({ replica: { maxSlotWalKeepGb: 8 } }), "data");
    expect(capped.command).toContain("max_slot_wal_keep_size=8GB");
    expect(capped.command).not.toContain("max_slot_wal_keep_size=10GB");
  });

  it("keeps the slot capped while the app moves off a lost server that had the standby", () => {
    const moving = (lost: boolean, record: Record<string, unknown> = {}) => {
      const plan = withoutReplica();
      return DeployPlanSchema.parse({
        ...plan,
        deployment: { replicas: { db: { server: "app", major: 17, ...record } } },
        retarget: {
          from: { target: plan.target },
          step: "started",
          startedAt: "2026-12-24T10:00:00.000Z",
          ...(lost ? { lost: { confirmedAt: "2026-12-24T10:00:00.000Z", proof: "silent" } } : {}),
        },
      });
    };
    expect(dbOn(moving(true), "data").command).toEqual([
      "postgres",
      "-c",
      "max_slot_wal_keep_size=10GB",
    ]);
    // Any other database runs as before: no lost server, no standby left over, or a stopped one.
    expect(dbOn(moving(false), "data").command).toBeUndefined();
    expect(dbOn(withoutReplica(), "data").command).toBeUndefined();
    const promoted = moving(true, { fencedAt: "2026-12-02T10:00:00.000Z" });
    expect(dbOn(promoted, "data").command).toBeUndefined();
  });

  it("renders the standby as the primary's service under its name, in the standby profile, published on its own server", () => {
    const plan = replicaPlan();
    const primary = dbOn(plan, "data");
    const standby = dbOn(plan, "standby");
    const { ports, profiles, ...same } = standby;
    expect(profiles).toEqual(["standby"]);
    expect(ports).toEqual(["10.200.4.3:5432:5432"]);
    const { ports: _ports, ...primaryRest } = primary;
    expect(same).toEqual(primaryRest);
    expect(standby.env_file).toEqual(["db.env"]);
    expect(Object.keys(services(renderServerCompose(plan, "standby").content))).toEqual(["db"]);
  });

  it("puts the pooler beside the standby, in its profile, published on the standby's address", () => {
    const plan = replicaPlan({ options: { logins: "separate", pooler: "pgbouncer" } });
    const standby = services(renderServerCompose(plan, "standby").content);
    expect(Object.keys(standby)).toEqual(["db", "db-pooler"]);
    expect(standby["db-pooler"]?.profiles).toEqual(["standby"]);
    expect(standby["db-pooler"]?.ports).toEqual(["10.200.4.3:6432:6432"]);
    expect(standby["db-pooler"]?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    const primary = services(renderServerCompose(plan, "data").content)["db-pooler"];
    expect(primary?.profiles).toBeUndefined();
    expect(primary?.ports).toEqual(["10.200.4.2:6432:6432"]);
  });

  it("publishes a primary on the app's server on that server's private address, which the app still waits for", () => {
    const plan = replicaPlan({ primary: "app" });
    const app = services(renderCompose(plan).content);
    expect(app.db?.ports).toEqual(["10.200.4.1:5432:5432"]);
    expect(app.db?.command).toEqual(COMMAND);
    expect(app.app?.depends_on).toEqual({ db: { condition: "service_healthy" } });
    expect(publishedOnNetwork(plan, "app")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.1" },
    ]);
    expect(dbOn(plan, "standby").ports).toEqual(["10.200.4.2:5432:5432"]);
  });

  it("leaves a standby out of what the deploy repairs on the network, and out of what the app waits for", () => {
    // After a promotion moved the primary off the app's server: the old primary is the standby.
    const plan = replicaPlan({ primary: "app" });
    const promoted = DeployPlanSchema.parse({
      ...plan,
      services: plan.services.map((s) => ({ ...s, server: "standby", replica: { server: "app" } })),
      deployment: {
        replicas: { db: { server: "app", major: 17, fencedAt: "2026-12-02T10:00:00.000Z" } },
      },
    });
    expect(publishedOnNetwork(replicaPlan(), "standby")).toEqual([]);
    const app = services(renderCompose(promoted).content);
    expect(app.db?.profiles).toEqual(["standby"]);
    expect(app.db?.ports).toEqual(["10.200.4.1:5432:5432"]);
    expect(app.app?.depends_on).toBeUndefined();
  });
});

describe("pg_hba.conf", () => {
  it("is rendered once, with the image's rules and one replication line per server's private address", () => {
    const files = renderRuntimeFiles(replicaPlan()).filter((f) => f.path.endsWith("pg_hba.conf"));
    expect(files.map((f) => f.path)).toEqual(["opscrew/runtime/services/db/pg_hba.conf"]);
    expect(files[0]?.content.split("\n")).toEqual([
      "# Generated by OpsCrew from opscrew/plan.yaml; `opscrew provision` regenerates it.",
      "# The image's own rules, then the standby's replication login from each server's private address.",
      "local   all             all                                     trust",
      "host    all             all             127.0.0.1/32            trust",
      "host    all             all             ::1/128                 trust",
      "local   replication     all                                     trust",
      "host    replication     all             127.0.0.1/32            trust",
      "host    replication     all             ::1/128                 trust",
      "host all all all scram-sha-256",
      "host replication replicator 10.200.4.2/32 scram-sha-256",
      "host replication replicator 10.200.4.3/32 scram-sha-256",
      "",
    ]);
  });

  it("stays the same through a promotion's rewrite of the plan, its lines by address", () => {
    const hba = (plan: DeployPlan) =>
      renderRuntimeFiles(plan).find((f) => f.path.endsWith("pg_hba.conf"))?.content;
    for (const plan of [replicaPlan(), replicaPlan({ primary: "app" })]) {
      const primary = db(plan).server ?? "app";
      const standby = db(plan).replica?.server ?? "";
      // The promotion swaps the two servers and records the old primary, fenced.
      const promoted = DeployPlanSchema.parse({
        ...plan,
        services: plan.services.map((s) =>
          s.name === "db" ? { ...s, server: standby, replica: { server: primary } } : s,
        ),
        deployment: {
          ...plan.deployment,
          replicas: { db: { server: primary, major: 17, fencedAt: "2026-12-02T10:00:00.000Z" } },
        },
      });
      expect(hba(promoted)).toBe(hba(plan));
    }
    // By number, not by text: 10.200.4.9 before 10.200.4.10.
    const wide = replicaPlan({
      fields: {
        network: {
          range: "10.200.4.0/24",
          members: [
            ["app", 1],
            ["data", 10],
            ["standby", 9],
          ].map(([name, last]) => ({
            name,
            address: `10.200.4.${last}`,
            port: 51820,
            publicKey: wgKey(String(name)),
          })),
        },
      },
    });
    expect(hba(wide)?.split("\n").slice(-3)).toEqual([
      "host replication replicator 10.200.4.9/32 scram-sha-256",
      "host replication replicator 10.200.4.10/32 scram-sha-256",
      "",
    ]);
  });
});

describe("the replication login", () => {
  it("is a generated secret with no rotation, and the database's rotation still plans", () => {
    const plan = replicaPlan({ options: { logins: "separate" } });
    expect(serviceSecrets(db(plan)).map((s) => s)).toContainEqual({
      name: "replicator-password",
      format: "hex32",
    });
    const rotation = serviceRotation(db(plan));
    expect(rotation.secrets.flatMap((r) => r.secrets)).toEqual([
      "password",
      "owner-password",
      "runtime-password",
    ]);
    for (const secret of rotation.secrets) {
      expect(() => [secret.begin(ctx(plan)), secret.finish(ctx(plan))]).not.toThrow();
    }
  });

  it("reaches the database's env file on both servers and no other rendered file", () => {
    const plan = replicaPlan();
    const value = fakeSecret("generic-password", "replicator");
    const env = serviceSpec("postgres").environment({
      plan,
      service: db(plan),
      secretRef: (name) => (name === "replicator-password" ? value : `<${name}>`),
    });
    expect(env[REPLICATOR_PASSWORD_ENV]).toBe(value);
    const files = renderDeployment(plan, testContext({ cloudflare: testCloudflareAccount() }));
    for (const file of files) expect(file.content).not.toContain(value);
    // Both servers' steps write db.env from the database's one deploy secret.
    const steps = deploySteps(plan);
    for (const server of ["data", "standby"]) {
      const step = steps.find((s) => s.name === `Update the services on the server ${server}`);
      expect(step?.env?.OPSCREW_SERVICE_DB_ENV).toBe("${{ secrets.OPSCREW_SERVICE_DB_ENV }}");
      expect(step?.run).toContain("/srv/apps/shop/.upload/db.env");
    }
  });

  it("is made by a setup step on the primary's server only", () => {
    const plan = replicaPlan({ options: { logins: "separate" } });
    const steps = initStepsFor(plan, "data");
    expect(steps.map((s) => s.service)).toEqual(["db", "db"]);
    const step = steps[1];
    expect(step?.check.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(step?.run.slice(0, 2)).toEqual(["sh", "-c"]);
    // Single-quoted for the shell: each of the SQL's quotes is '\''.
    expect(step?.check[2]).toContain(
      String.raw`rolname = '\''replicator'\'' AND rolcanlogin AND rolreplication`,
    );
    // The SQL psql reads, as the shell's printf writes it.
    const [printf, psql] = (step?.run[2] ?? "").split(" | ");
    expect(psql).toBe(`${SESSION_OPTIONS} psql -X -q -v ON_ERROR_STOP=1 -U app -d app`);
    const sql = spawnSync("sh", ["-c", printf ?? ""], { encoding: "utf8" }).stdout.split("\n");
    expect(sql.slice(0, 4)).toEqual([
      POSTGRES_NO_TRANSACTION_LIMIT,
      "BEGIN;",
      "SET LOCAL log_statement = 'none';",
      "SET LOCAL log_min_error_statement = 'panic';",
    ]);
    expect(sql.slice(-4)).toEqual([
      `\\getenv password ${REPLICATOR_PASSWORD_ENV}`,
      "CREATE ROLE replicator LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD :'password';",
      "COMMIT;",
      "",
    ]);
    expect(initStepsFor(plan, "standby")).toEqual([]);
    expect(initStepsFor(replicaPlan({ primary: "app" }), "app").map((s) => s.service)).toEqual([
      "db",
    ]);
  });
});

type Step = { name?: string; run?: string; env?: Record<string, string> };

function deploySteps(plan: DeployPlan): Step[] {
  const content = workflowWithScripts(plan, testContext()).content;
  return (parse(content) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
}

describe("the standby's deploy step", () => {
  it("updates the standby's server before the primary's", () => {
    const names = deploySteps(replicaPlan())
      .map((s) => s.name ?? "")
      .filter((name) => name.startsWith("Update the services on the server"));
    expect(names).toEqual([
      "Update the services on the server standby",
      "Update the services on the server data",
    ]);
  });

  it("starts the standby only by its own rule, with its pg_hba.conf uploaded", () => {
    const steps = deploySteps(replicaPlan());
    const standby = steps.find((s) => s.name === "Update the services on the server standby");
    const run = standby?.run ?? "";
    expect(run).toContain("scp -r");
    expect(run).toContain("opscrew/runtime/services/db ");
    for (const line of standbyStart(replicaPlan(), "standby")) expect(run).toContain(line);
    expect(run).not.toContain("docker compose up -d --wait --remove-orphans");
    const data = steps.find((s) => s.name === "Update the services on the server data")?.run;
    expect(data).toContain("docker compose up -d --wait --remove-orphans");
    expect(data).not.toContain("standby.signal");
  });

  it("adds the rule after the other services on a server that runs more than the standby", () => {
    const plan = replicaPlan({ cacheOnStandby: true });
    const run =
      deploySteps(plan).find((s) => s.name === "Update the services on the server standby")?.run ??
      "";
    const up = run.indexOf("docker compose up -d --wait --remove-orphans");
    expect(up).toBeGreaterThan(-1);
    expect(run.indexOf("standby.signal")).toBeGreaterThan(up);
    expect(services(renderServerCompose(plan, "standby").content).cache?.profiles).toBeUndefined();
  });

  it("has no rule without a standby on the server", () => {
    expect(standbyStart(replicaPlan(), "data")).toEqual([]);
    expect(standbyStart(replicaPlan(), "app")).toEqual([]);
  });
});

describe.skipIf(spawnSync("sh", ["-c", "exit 0"]).status !== 0)(
  "the standby's start rule on the server",
  () => {
    let work = "";
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-standby-")).replaceAll("\\", "/");
      mkdirSync(join(work, "bin"));
      // `compose run` prints `copy` when $WORK/signal exists and `none` otherwise; it fails with
      // the code in $WORK/run-exit when there is one (Compose's own failure), and prints the text
      // in $WORK/answer instead when there is one; `compose ps -aq` prints the containers in
      // $WORK/ids.
      writeFileSync(
        join(work, "bin", "docker"),
        [
          "#!/bin/sh",
          'echo "docker $*" >> "$WORK/docker.log"',
          'if [ "$1 $2" = "compose run" ] && [ -f "$WORK/run-exit" ]; then echo "Error response from daemon: no space left on device" >&2; exit "$(cat "$WORK/run-exit")"; fi',
          'if [ "$1 $2" = "compose run" ] && [ -f "$WORK/answer" ]; then cat "$WORK/answer"; exit 0; fi',
          'if [ "$1 $2" = "compose run" ]; then if [ -f "$WORK/signal" ]; then echo copy; else echo none; fi; exit 0; fi',
          'if [ "$1 $2 $3" = "compose ps -aq" ]; then cat "$WORK/ids" 2> /dev/null; exit 0; fi',
          // `compose port` fails when $WORK/noport exists: the standby came up without its port.
          'if [ "$1 $2" = "compose port" ]; then [ ! -f "$WORK/noport" ]; exit $?; fi',
          "exit 0",
        ].join("\n"),
        { mode: 0o755 },
      );
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    /** The one-off that reads the standby's folder, as the docker stub logs it. */
    const RUN =
      "docker compose run --rm --no-deps -T --entrypoint sh db -c if [ -f /var/lib/postgresql/data/standby.signal ]; then echo copy; else echo none; fi";

    function start(o: {
      signal: boolean;
      ids?: string;
      noPort?: boolean;
      runExit?: number;
      answer?: string;
    }) {
      if (o.signal) writeFileSync(join(work, "signal"), "");
      if (o.answer !== undefined) writeFileSync(join(work, "answer"), o.answer);
      if (o.runExit !== undefined) writeFileSync(join(work, "run-exit"), String(o.runExit));
      if (o.noPort) writeFileSync(join(work, "noport"), "");
      if (o.ids !== undefined) writeFileSync(join(work, "ids"), `${o.ids}\n`);
      const plan = replicaPlan({ options: { logins: "separate", pooler: "pgbouncer" } });
      const script = join(work, "start.sh");
      writeFileSync(
        script,
        [
          'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
          "set -eu",
          ...standbyStart(plan, "standby"),
          "echo done",
        ].join("\n"),
      );
      const result = spawnSync("sh", [script], {
        env: { ...process.env, WORK: work },
        encoding: "utf8",
      });
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        log: readFileSync(join(work, "docker.log"), "utf8").trim().split("\n"),
      };
    }

    it("starts the standby and its pooler, restart back on, when its folder holds standby.signal", () => {
      const { status, output, log } = start({ signal: true, ids: "c1 c2" });
      expect(status).toBe(0);
      expect(output.trim()).toBe("done");
      expect(log).toEqual([
        "docker compose ps -aq db db-pooler",
        RUN,
        "docker update --restart=unless-stopped c1 c2",
        "docker compose up -d --no-deps --wait db db-pooler",
        "docker compose port db 5432",
      ]);
    });

    it("recreates a standby that came up without its published port", () => {
      const { status, log } = start({ signal: true, ids: "c1 c2", noPort: true });
      expect(status).toBe(0);
      expect(log.slice(-2)).toEqual([
        "docker compose port db 5432",
        "docker compose up -d --no-deps --force-recreate --wait db db-pooler",
      ]);
    });

    it("keeps them stopped with their restart off without it, saying why", () => {
      const { status, output, log } = start({ signal: false, ids: "c1 c2" });
      expect(status).toBe(0);
      expect(output).toContain(
        "The standby db on the server standby holds no copy of its primary (no standby.signal in its data folder), so OpsCrew keeps it stopped.",
      );
      expect(log.slice(2)).toEqual([
        "docker update --restart=no c1 c2",
        "docker compose stop db db-pooler",
      ]);
      expect(log.join("\n")).not.toContain("up -d");
    });

    it("fails the step and leaves the standby as it was when Compose itself fails", () => {
      // Compose exits 1 for its own failures too (a pull, an address in use), as `test` did for a
      // missing file: neither code is read as the folder's answer.
      for (const [signal, runExit] of [
        [true, 1],
        [false, 1],
        [false, 125],
      ] as const) {
        rmSync(join(work, "docker.log"), { force: true });
        rmSync(join(work, "signal"), { force: true });
        const { status, output, log } = start({ signal, ids: "c1 c2", runExit });
        expect(status).toBe(runExit);
        expect(output).not.toContain("done");
        expect(output).toContain("Error response from daemon: no space left on device");
        expect(output).toContain(
          "OpsCrew could not check whether the standby db on the server standby holds a copy of its primary",
        );
        expect(log).toEqual(["docker compose ps -aq db db-pooler", RUN]);
      }
    });

    it("fails the step when the one-off answers neither copy nor none", () => {
      // What an entrypoint or a shell profile printed before the answer, say.
      const answer = "starting\ncopy\n";
      const { status, output, log } = start({ signal: true, ids: "c1 c2", answer });
      expect(status).toBe(1);
      expect(output).not.toContain("done");
      expect(output).toContain(
        "OpsCrew could not check whether the standby db on the server standby holds a copy of its primary",
      );
      expect(log).toEqual(["docker compose ps -aq db db-pooler", RUN]);
    });

    it("starts nothing on a new server, where no container exists yet", () => {
      const { status, log } = start({ signal: false });
      expect(status).toBe(0);
      expect(log.slice(2)).toEqual(["docker compose stop db db-pooler"]);
    });
  },
);

describe("the app's read variables", () => {
  it("name the primary until the standby is recorded, then the standby", () => {
    expect(appVariables(ctx(replicaPlan()))).toEqual({
      DATABASE_URL: "postgresql://app:<password>@10.200.4.2:5432/app",
      DATABASE_REPLICA_URL: "postgresql://app:<password>@10.200.4.2:5432/app",
    });
    expect(appVariables(ctx(replicaPlan({ record: {} }))).DATABASE_REPLICA_URL).toBe(
      "postgresql://app:<password>@10.200.4.3:5432/app",
    );
  });

  it("name the primary again once the record is fenced", () => {
    const fenced = replicaPlan({ record: { fencedAt: "2026-12-02T10:00:00.000Z" } });
    expect(appVariables(ctx(fenced)).DATABASE_REPLICA_URL).toBe(
      "postgresql://app:<password>@10.200.4.2:5432/app",
    );
  });

  it("name the standby by its Compose name on its own server, and the primary by its own", () => {
    expect(appVariables(ctx(replicaPlan({ record: {} }), "standby")).DATABASE_REPLICA_URL).toBe(
      "postgresql://app:<password>@db:5432/app",
    );
    const onApp = replicaPlan({ primary: "app" });
    expect(appVariables(ctx(onApp)).DATABASE_REPLICA_URL).toBe(
      "postgresql://app:<password>@db:5432/app",
    );
  });

  it("reach PostgreSQL itself with the app's login beside a pooler", () => {
    const plan = replicaPlan({ options: { logins: "separate", pooler: "pgbouncer" }, record: {} });
    expect(appVariables(ctx(plan))).toEqual({
      DATABASE_URL: "postgresql://app_runtime:<runtime-password>@10.200.4.2:6432/app",
      DATABASE_REPLICA_URL: "postgresql://app_runtime:<runtime-password>@10.200.4.3:5432/app",
    });
  });

  it("add DB_READ_HOST and DB_READ_PORT for an app that reads the split settings", () => {
    const plan = withAppEnv(replicaPlan({ record: {} }), ["DB_HOST", "DB_PORT", "DB_PASSWORD"]);
    expect(appVariables(ctx(plan))).toMatchObject({
      DB_READ_HOST: "10.200.4.3",
      DB_READ_PORT: "5432",
    });
    expect(appVariables(ctx(replicaPlan({ record: {} })))).not.toHaveProperty("DB_READ_HOST");
  });

  it("are in neither the release's nor the workers' own env files", () => {
    const secret = (service: PlanService, name: string) => `<${service.name}:${name}>`;
    const plan = withAppEnv(withPooler(withLogins(replicaPlan({ record: {} }))), [
      "DATABASE_URL",
      "DB_HOST",
      "DB_PASSWORD",
    ]);
    for (const variables of [releaseVariables(plan, secret), workerVariables(plan, secret)]) {
      expect(Object.keys(variables)).not.toEqual(expect.arrayContaining(["DATABASE_REPLICA_URL"]));
      expect(variables).not.toHaveProperty("DATABASE_REPLICA_URL");
      expect(variables).not.toHaveProperty("DB_READ_HOST");
      expect(variables).not.toHaveProperty("DB_READ_PORT");
    }
    expect(releaseVariables(plan, secret).DATABASE_URL).toContain("app_owner");
  });

  it("are none without a standby", () => {
    expect(Object.keys(appVariables(ctx(withoutReplica())))).toEqual(["DATABASE_URL"]);
  });
});

describe("snapshots and drills", () => {
  it("never name the standby's server, and render the same as without a standby", () => {
    const plan = replicaPlan();
    expect(snapshotParts(plan, "standby")).toEqual([]);
    expect(snapshotScript(plan, "standby")).toEqual([]);
    // But for what it says while a promotion or a move holds the app, which only an app with a
    // standby or a bucket on R2 has.
    const said = snapshotScript(plan, "data").map((line) =>
      line.replace(/"held (?:promotion|move) "\*\) .*? ;; /g, ""),
    );
    expect(said).toEqual(snapshotScript(withoutReplica(), "data"));
    const drill = (p: DeployPlan) =>
      renderDrill(
        p,
        { id: "20261202T100000Z", parts: ["db"] },
        {
          image: `ghcr.io/acme/shop@sha256:${"ab".repeat(32)}`,
          env: { app: "", services: { db: "" } },
        },
      );
    expect(drill(plan)).toEqual(drill(withoutReplica()));
    for (const file of drill(plan)) expect(file.content).not.toMatch(/standby|10\.200\.4\.3/);
  });
});
