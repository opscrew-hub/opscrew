// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
// Feature 018: the deploy updates the app's extra servers before the switch, and repairs a port
// published on a private address that came up unpublished (T1807, research R5a).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { garageStoragePlan } from "../catalog/__fixtures__/plans";
import { POOLER_PORT } from "../catalog/pooler";
import { renderCompose } from "../runtime";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { inEnvironment, jobYaml, linksPlan, serverPlan, splitPlan } from "./__fixtures__/plans";
import { FAKE_DF, FAKE_FLOCK, FAKE_SSH, fakeBin, runSh, shWorks, write } from "./__fixtures__/sh";
import { DEPLOY_SECRETS, deploySecretNamesFor, serverDeploySecrets } from "./index";
import { portRepair, standbysPublished } from "./servers";
import { snapshotScript } from "./snapshot-script";
import { ROLLBACK_APPROVAL_FILE, RUNNING_FILE } from "./snapshots";
import {
  runningCommands,
  STOPPED_MARKER,
  serverCommands,
  serverRollbackCommands,
  switchCommands,
} from "./switch";

type Step = {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
};

const ctx = testContext();
const content = (plan: DeployPlan) => workflowWithScripts(plan, ctx).content;
const steps = (plan: DeployPlan): Step[] =>
  (parse(content(plan)) as { jobs: { deploy: { steps: Step[] } } }).jobs.deploy.steps;
const stepOf = (plan: DeployPlan, name: string) => {
  const found = steps(plan).find((s) => s.id === name || s.name === name);
  if (found === undefined) throw new Error(`no step ${name}`);
  return found;
};

const CONFIGURE = "Configure SSH for the app's other servers";
const DATA = "Update the services on the server data";
const BOX = "Update the services on the server box-2";
/** The step that stops the job while a restore holds the app, then reads the app's version. */
const HELD = "outgoing";

/** `plan` as prod with its deploys on `runner`. */
const on = (plan: DeployPlan, runner: "github" | "server" | "host") =>
  inEnvironment(plan, {
    runner,
    ...(runner === "host" ? { runnerHost: { name: "build-box", arch: "amd64" } } : {}),
  });

describe("the extra servers' deploy secrets", () => {
  it("names each server's host and known hosts after its name, upper-cased with - as _", () => {
    expect(serverDeploySecrets("data")).toEqual({
      host: "OPSCREW_SERVER_DATA_HOST",
      knownHosts: "OPSCREW_SERVER_DATA_KNOWN_HOSTS",
    });
    expect(serverDeploySecrets("box-2")).toEqual({
      host: "OPSCREW_SERVER_BOX_2_HOST",
      knownHosts: "OPSCREW_SERVER_BOX_2_KNOWN_HOSTS",
    });
  });

  it("lists them with the app's own, from GitHub's machines", () => {
    expect(deploySecretNamesFor(splitPlan())).toEqual([
      DEPLOY_SECRETS.host,
      DEPLOY_SECRETS.sshKey,
      DEPLOY_SECRETS.knownHosts,
      "OPSCREW_SERVER_DATA_HOST",
      "OPSCREW_SERVER_DATA_KNOWN_HOSTS",
      "OPSCREW_SERVER_BOX_2_HOST",
      "OPSCREW_SERVER_BOX_2_KNOWN_HOSTS",
      DEPLOY_SECRETS.appEnv,
      "OPSCREW_SERVICE_DB_ENV",
      "OPSCREW_SERVICE_DOCS_ENV",
      "OPSCREW_SERVICE_ORDERS_ENV",
      "OPSCREW_SERVICE_CACHE_ENV",
      DEPLOY_SECRETS.originTls,
      DEPLOY_SECRETS.buildEnv,
      DEPLOY_SECRETS.buildSecrets,
    ]);
  });

  it("adds the deploy key for the server's runner, and only known hosts once public SSH is closed", () => {
    const names = (plan: DeployPlan) =>
      deploySecretNamesFor(plan).filter((name) => /SERVER_|SSH|_HOST/.test(name));
    expect(names(on(splitPlan(), "server"))).toEqual([
      DEPLOY_SECRETS.sshKey,
      "OPSCREW_SERVER_DATA_HOST",
      "OPSCREW_SERVER_DATA_KNOWN_HOSTS",
      "OPSCREW_SERVER_BOX_2_HOST",
      "OPSCREW_SERVER_BOX_2_KNOWN_HOSTS",
    ]);
    expect(names(on(splitPlan({ publicSsh: false }), "server"))).toEqual([
      DEPLOY_SECRETS.sshKey,
      "OPSCREW_SERVER_DATA_KNOWN_HOSTS",
      "OPSCREW_SERVER_BOX_2_KNOWN_HOSTS",
    ]);
  });
});

describe("the deploy job with extra servers", () => {
  it("updates each extra server, in plan order, before the app's upload and switch", () => {
    const all = steps(splitPlan());
    const at = (name: string) => all.findIndex((s) => s.id === name || s.name === name);
    expect(at(CONFIGURE)).toBeGreaterThan(-1);
    expect(at(CONFIGURE)).toBeLessThan(at(DATA));
    expect(at(DATA)).toBeLessThan(at(BOX));
    // The app's SSH comes first: the job stops there while a restore holds the app.
    expect(at("Configure SSH with the pinned host key")).toBeLessThan(at(HELD));
    expect(at(HELD)).toBeLessThan(at(CONFIGURE));
    expect(at(BOX)).toBeLessThan(at("Upload runtime files and environment"));
    expect(at(BOX)).toBeLessThan(at("start"));
  });

  it("writes the deploy key and every server's known hosts into the job's temp folder", () => {
    const step = stepOf(splitPlan(), CONFIGURE);
    expect(step.env).toEqual({
      SSH_KEY: "${{ secrets.OPSCREW_SSH_PRIVATE_KEY }}",
      OPSCREW_SERVER_DATA_KNOWN_HOSTS: "${{ secrets.OPSCREW_SERVER_DATA_KNOWN_HOSTS }}",
      OPSCREW_SERVER_BOX_2_KNOWN_HOSTS: "${{ secrets.OPSCREW_SERVER_BOX_2_KNOWN_HOSTS }}",
    });
    expect(step.run).toContain(
      `printf '%s\\n' "$OPSCREW_SERVER_DATA_KNOWN_HOSTS" "$OPSCREW_SERVER_BOX_2_KNOWN_HOSTS" > "$RUNNER_TEMP/opscrew-servers/known_hosts"`,
    );
  });

  it("uploads a server's Compose file, its services' settings and env files, then starts them and repairs their ports", () => {
    const plan = splitPlan();
    const data = stepOf(plan, DATA);
    // The image, the mode and the running image: for the snapshot before each release, which
    // prod takes by default.
    expect(data.env).toEqual({
      HOST: "${{ secrets.OPSCREW_SERVER_DATA_HOST }}",
      IMAGE: "${{ needs.build.outputs.image || needs.verify.outputs.image }}",
      MODE: "${{ inputs.rollback && 'rollback' || 'deploy' }}",
      OPSCREW_SERVICE_DB_ENV: "${{ secrets.OPSCREW_SERVICE_DB_ENV }}",
      OPSCREW_SERVICE_DOCS_ENV: "${{ secrets.OPSCREW_SERVICE_DOCS_ENV }}",
      RUNNING: "${{ steps.outgoing.outputs.image }}",
    });
    const run = data.run ?? "";
    expect(run).toContain(
      `scp "\${ssh_opts[@]}" opscrew/runtime/servers/data/compose.yaml "deploy@\${HOST}:/srv/apps/shop/.upload/compose.yaml" || upload_failed`,
    );
    expect(run).toContain("cat > /srv/apps/shop/.upload/db.env");
    expect(run).toContain("cat > /srv/apps/shop/.upload/docs.env");
    expect(run).not.toContain("orders.env");
    expect(run).toContain("docker compose pull\n");
    expect(run).toContain("docker compose up -d --wait --remove-orphans\n");
    expect(run).toContain("if ! published db 5432 10.200.4.2:5432; then");
    expect(run).toContain("if ! published docs 27017 10.200.4.2:27017; then");
    expect(run).toContain("docker compose up -d --force-recreate --no-deps --wait db");
    // MongoDB's replica set is set up where MongoDB runs, and a failure names that server.
    expect(run).toContain("docker compose exec -T docs");
    expect(run).toContain(
      "::error::The one-time setup of the docs service failed, so the new version was not started and the previous version keeps serving. The step'\\''s output stays on the server data in '\"$APPS_DIR\"'/shop/init.log (it can quote a key, so it is not printed here): fix the cause and push again.",
    );

    const box = stepOf(plan, BOX).run ?? "";
    expect(box).toContain(
      `scp -r "\${ssh_opts[@]}" opscrew/runtime/services/orders "deploy@\${HOST}:/srv/apps/shop/.upload/services/" || upload_failed`,
    );
    expect(box).toContain("if ! published orders 3306 10.200.4.3:3306; then");
  });

  it("connects to an extra own server on its SSH port, and refuses a port that isn't one", () => {
    const plan = splitPlan();
    const withPorts = (serverSshPorts: Record<string, number>) => {
      const rendered = parse(workflowWithScripts(plan, { ...ctx, serverSshPorts }).content) as {
        jobs: { deploy: { steps: Step[] } };
      };
      const run = (name: string) =>
        rendered.jobs.deploy.steps.find((step) => step.name === name)?.run ?? "";
      return { data: run(DATA), box: run(BOX) };
    };
    const { data, box } = withPorts({ "box-2": 2222, data: 22 });
    expect(box).toContain(
      "-o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=10 -o Port=2222)",
    );
    expect(data).toContain(
      "-o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=10)",
    );
    expect(() => withPorts({ "box-2": 70000 })).toThrow(/not a whole number between 1 and 65535/);
  });

  it("leaves the extra servers' services and their env files off the app's server", () => {
    const plan = splitPlan();
    const upload = stepOf(plan, "Upload runtime files and environment");
    expect(Object.keys(upload.env ?? {})).toContain("OPSCREW_SERVICE_CACHE_ENV");
    expect(Object.keys(upload.env ?? {})).not.toContain("OPSCREW_SERVICE_DB_ENV");
    const start = stepOf(plan, "start").run ?? "";
    expect(start).toContain("docker compose up -d --no-deps --wait cache\n");
    expect(start).not.toContain("exec -T docs");
  });

  it("repairs the port of a service published on the app server's private address before the switch", () => {
    const start = stepOf(splitPlan(), "start").run ?? "";
    const repair = start.indexOf("if ! published cache 6379 10.200.4.1:6379; then");
    expect(repair).toBeGreaterThan(start.indexOf("docker compose up -d --no-deps --wait cache"));
    expect(repair).toBeLessThan(start.indexOf("kamal-proxy deploy"));
  });

  it("renders the deploy job as committed", () => {
    expect(jobYaml(content(splitPlan()), "deploy")).toMatchSnapshot();
  });

  it("reads the app's version before the extra servers and restores their snapshot only with snapshots on (US7)", () => {
    const staging = inEnvironment(splitPlan(), { name: "staging" });
    const names = (plan: DeployPlan) => steps(plan).map((s) => s.id ?? s.name);
    const added = [
      "outgoing",
      "others",
      "Forget the app's hold for its other servers",
      "Record the running version on the app's other servers",
    ] as const;
    expect(names(staging).filter((name) => added.some((a) => a === name))).toEqual([...added]);
    // The app's SSH comes first, then the version that runs, then the extra servers.
    const order = [
      "Configure SSH with the pinned host key",
      "outgoing",
      CONFIGURE,
      DATA,
      "others",
      "start",
    ];
    expect(order.map((name) => names(staging).indexOf(name))).toEqual(
      [...order.map((name) => names(staging).indexOf(name))].sort((x, y) => x - y),
    );
    expect(stepOf(staging, DATA).run).toContain(
      `ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s -- "$IMAGE" "$MODE" "$RUNNING" <<'REMOTE'`,
    );
    // The rollback step also runs after a cancel between the change on the other servers and start:
    // a skipped start runs it, whatever came before (T7718).
    expect(stepOf(staging, "Roll back to the previous version").if).toContain(
      "steps.start.outcome == 'skipped'",
    );
    expect(stepOf(staging, "Roll back to the previous version").env).toMatchObject({
      OTHERS: "${{ steps.others.outcome }}",
      STARTED: "${{ steps.start.outcome }}",
    });
    expect(stepOf(staging, "start").run).toContain(
      `sh -s -- "$IMAGE" "$MODE" "$RESTORED" < "$RUNNER_TEMP/opscrew-start.sh"`,
    );

    // Snapshots off: the deploy job is the one without them, step for step.
    const off = DeployPlanSchema.parse({
      ...staging,
      deploy: { ...staging.deploy, snapshots: false },
    });
    expect(names(off).filter((name) => added.some((a) => a === name))).toEqual([HELD]);
    expect(stepOf(off, DATA).run).toContain(
      `ssh "\${ssh_opts[@]}" "deploy@\${HOST}" sh -s <<'REMOTE'`,
    );
    // A restore can still hold the app: the job checks that first.
    expect(names(off).indexOf("Configure SSH with the pinned host key")).toBeLessThan(
      names(off).indexOf(HELD),
    );
    expect(names(off).indexOf(HELD)).toBeLessThan(names(off).indexOf(CONFIGURE));

    // A stuck rollback names a restore of each part the server's copy holds: after the down
    // migrations, its databases only.
    const knex = DeployPlanSchema.parse({
      ...staging,
      app: {
        ...staging.app,
        releaseCommand: "npx knex migrate:latest",
        migrations: {
          tool: "knex",
          status: "npx knex migrate:list",
          down: "npx knex migrate:down",
        },
      },
      services: [
        ...staging.services,
        {
          ...staging.services[0],
          name: "queue",
          kind: "valkey",
          version: "8",
          options: { mode: "queue" },
          server: "data",
        },
      ],
    });
    const restore = (only: string) => `\\\`opscrew restore --env staging $hex --only ${only}\\\``;
    const rollbackRun = stepOf(knex, "Roll back to the previous version").run;
    expect(rollbackRun).toContain(
      `data:snapshot) commands="$commands ${["db", "docs", "queue"].map(restore).join(" ")}" ;;`,
    );
    expect(rollbackRun).toContain(
      `data:migrations) commands="$commands ${["db", "docs"].map(restore).join(" ")}" ;;`,
    );

    // A schedule alone keeps .running there too (D13), so its snapshots know their version.
    const scheduled = DeployPlanSchema.parse({ ...off, snapshots: { schedule: {} } });
    expect(names(scheduled).filter((name) => added.some((a) => a === name))).toEqual([
      HELD,
      "Record the running version on the app's other servers",
    ]);
  });
});

describe("an extra server a moving service leaves (T1811)", () => {
  /** `orders` moving from box-2, where it ran alone, to the app's server, at `step`. */
  const moving = (step: "deployed" | "switched") =>
    DeployPlanSchema.parse({
      ...splitPlan(),
      services: splitPlan().services.map(({ server, ...service }) =>
        service.name === "orders" ? service : { ...service, server },
      ),
      move: { service: "orders", from: "box-2", to: "app", step, copy: "dump" },
    });

  it("updates it while its old copy runs there, until the switch", () => {
    expect(steps(moving("deployed")).map((s) => s.name)).toContain(BOX);
  });

  it("skips the deploy job while the move's window pauses the app's deploys", () => {
    const deploy = (plan: DeployPlan) =>
      (parse(content(plan)) as { jobs: { deploy: { if?: string } } }).jobs.deploy;
    for (const step of ["deployed", "switched"] as const) {
      // A move's own deploy in its window gives the digest (FR-3027): it is not paused.
      expect(deploy(moving(step)).if).toContain(
        `(inputs.rollback || inputs.digest || !contains(vars.OPSCREW_DEPLOY_PAUSED, '"shop/prod"'))`,
      );
    }
    expect(deploy(inEnvironment(moving("deployed"), { name: "staging" })).if).toContain(
      `'"shop/staging"'`,
    );
    // The condition is there with or without a move: a rollback pauses deploys too (019).
    expect(deploy(splitPlan()).if).toBe(deploy(moving("deployed")).if);
  });

  it("skips it once it has nothing to run, instead of starting an empty project", () => {
    const plan = moving("switched");
    expect(steps(plan).map((s) => s.name)).not.toContain(BOX);
    expect(steps(plan).map((s) => s.name)).toContain(DATA);
    expect(Object.keys(stepOf(plan, CONFIGURE).env ?? {})).not.toContain(
      "OPSCREW_SERVER_BOX_2_KNOWN_HOSTS",
    );
  });
});

describe("with public SSH closed", () => {
  it("refuses to render for GitHub's machines and a runner machine, with the reason", () => {
    for (const runner of ["github", "host"] as const) {
      const render = () => content(on(splitPlan({ publicSsh: false }), runner));
      expect(render).toThrow(OpsCrewError);
      expect(render).toThrow(/Public SSH is closed on the app's servers/);
    }
  });

  it("reaches the extra servers at their private addresses, from the server's runner", () => {
    const plan = on(splitPlan({ publicSsh: false }), "server");
    expect(stepOf(plan, DATA).env?.HOST).toBe("10.200.4.2");
    expect(stepOf(plan, BOX).env?.HOST).toBe("10.200.4.3");
    const names = steps(plan).map((s) => s.name);
    expect(names).toContain("Copy the runtime files and environment into the app's folder");
    expect(names).not.toContain("Configure SSH with the pinned host key");
  });
});

describe("a plan without servers and network", () => {
  it("has no extra server steps and no port repair", () => {
    const text = content(serverPlan());
    expect(text).not.toContain(CONFIGURE);
    expect(text).not.toContain("published()");
    expect(text).not.toContain("OPSCREW_SERVER_");
  });
});

describe.skipIf(spawnSync("sh", ["-c", "exit 0"]).status !== 0)("the published-port repair", () => {
  let work = "";
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-repair-")).replaceAll("\\", "/");
    mkdirSync(join(work, "bin"));
    // `docker compose port <service> <port>` prints what $WORK/port-<service> holds (fails when
    // unpublished); a forced recreate publishes $WORK/want-<service>, unless BROKEN is set.
    writeFileSync(
      join(work, "bin", "docker"),
      [
        "#!/bin/sh",
        'echo "docker $*" >> "$WORK/docker.log"',
        'if [ "$1 $2" = "compose port" ]; then cat "$WORK/port-$3" 2> /dev/null || exit 1; exit 0; fi',
        'if [ "$4" = "--force-recreate" ] && [ -z "${BROKEN:-}" ]; then',
        '  for last; do :; done; cp "$WORK/want-$last" "$WORK/port-$last"',
        "fi",
      ].join("\n"),
      { mode: 0o755 },
    );
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /** Runs the repair of the server `data`, with db's port published as `published` (if any). */
  function repair(published: string | undefined, env: Record<string, string> = {}) {
    const plan = DeployPlanSchema.parse({
      ...splitPlan(),
      services: splitPlan().services.filter((s) => s.name !== "docs"),
    });
    writeFileSync(join(work, "want-db"), "10.200.4.2:5432\n");
    if (published !== undefined) writeFileSync(join(work, "port-db"), `${published}\n`);
    const script = join(work, "repair.sh");
    writeFileSync(
      script,
      [
        'export PATH="$(cd "$WORK/bin" && pwd):$PATH"',
        "set -eu",
        ...portRepair(plan, "data"),
        "echo done",
      ].join("\n"),
    );
    const result = spawnSync("sh", [script], {
      env: { ...process.env, WORK: work, ...env },
      encoding: "utf8",
    });
    let log = "";
    try {
      log = readFileSync(join(work, "docker.log"), "utf8");
    } catch {
      // No docker call.
    }
    return { status: result.status, output: `${result.stdout}${result.stderr}`, log };
  }

  it("leaves a service alone whose port is published on the private address", () => {
    const { status, output, log } = repair("10.200.4.2:5432");
    expect(status).toBe(0);
    expect(output.trim()).toBe("done");
    expect(log).not.toContain("--force-recreate");
  });

  it("recreates a service that came up without its port, then checks again", () => {
    const { status, output, log } = repair(undefined);
    expect(status).toBe(0);
    expect(output).toContain(
      "::warning::The db service on the server data was running without its port 10.200.4.2:5432",
    );
    expect(log).toContain("docker compose up -d --force-recreate --no-deps --wait db");
    expect(output.trim().endsWith("done")).toBe(true);
  });

  it("recreates a service published on another address", () => {
    const { status, log } = repair("0.0.0.0:5432");
    expect(status).toBe(0);
    expect(log).toContain("--force-recreate");
  });

  it("stops the deploy when the port is still missing after the recreate", () => {
    const { status, output } = repair(undefined, { BROKEN: "1" });
    expect(status).toBe(1);
    expect(output).toContain(
      "::error::The db service on the server data is still not published on 10.200.4.2:5432 after OpsCrew recreated it, so the deploy stopped before the app changed.",
    );
    expect(output).not.toContain("done");
  });
});

describe("a PostgreSQL standby on the app's servers (057, T5711)", () => {
  /** {@link splitPlan} with `db`'s standby on `server` (beside `orders` on `box-2`), `fields` on db. */
  const withStandby = (server: string, fields: Record<string, unknown> = {}) => {
    const plan = splitPlan();
    return DeployPlanSchema.parse({
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db" ? { ...s, ...fields, replica: { server } } : s,
      ),
      ...(server === "app"
        ? {
            // The app's server holds a standby only after a promotion: the old primary, fenced.
            deployment: {
              ...plan.deployment,
              replicas: { db: { server: "app", major: 17, fencedAt: "2026-12-02T10:00:00.000Z" } },
            },
          }
        : {}),
    });
  };
  const POOLER = { options: { logins: "separate", pooler: "pgbouncer" } };

  it("never repairs a standby's port, which only its own start rule starts", () => {
    const standby = withStandby("box-2", POOLER);
    const repair = portRepair(standby, "box-2").join("\n");
    expect(repair).toContain("published orders 3306 10.200.4.3:3306");
    expect(repair).not.toMatch(/\bdb\b|db-pooler|5432|6432/);
    expect(portRepair(standby, "box-2")).toEqual(portRepair(splitPlan(), "box-2"));
    // After a promotion the old primary on the app's server is the standby.
    const app = portRepair(withStandby("app", POOLER), "app").join("\n");
    expect(app).toContain("published cache 6379 10.200.4.1:6379");
    expect(app).not.toMatch(/\bdb\b|db-pooler|5432|6432/);
  });

  it("takes the app's lock on every extra server before anything starts there, a standby alone too (#592)", () => {
    const beside = withStandby("box-2");
    const alone = DeployPlanSchema.parse({
      ...beside,
      services: beside.services.filter((service) => service.name !== "orders"),
    });
    for (const plan of [splitPlan(), beside, alone]) {
      for (const name of [DATA, BOX]) {
        const run = stepOf(plan, name).run ?? "";
        const script = run.slice(run.lastIndexOf("sh -s"));
        expect(script.split("exec 7> .start.lock")).toHaveLength(2);
        // It says what it waits for before it waits (review of #595).
        const at = ["flock -n 7", "this deploy waits until it ends", "flock 7;"].map((part) =>
          script.indexOf(part),
        );
        expect(at[0]).toBeGreaterThan(-1);
        expect([...at].sort((a, b) => a - b)).toEqual(at);
        expect(at[2]).toBeLessThan(script.indexOf("docker compose"));
        // The connection of a step that waits shows whether it still lives.
        expect(run).toMatch(/ssh_opts=\(.* -o ServerAliveInterval=30 -o ServerAliveCountMax=10\)/);
        expect(script).not.toMatch(/sh \.\/snapshot\.sh/);
      }
    }
  });

  it("names a deploy among what may keep the rollback's step on an extra server waiting", () => {
    expect(serverRollbackCommands(splitPlan(), "data").join("\n")).toContain(
      "A deploy, a snapshot or a restore on the server data kept the app",
    );
  });

  it("lists each standby a server publishes, with its pooler's port when it has one", () => {
    expect(standbysPublished(withStandby("box-2"), "box-2")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.3" },
    ]);
    expect(standbysPublished(withStandby("box-2", POOLER), "box-2")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.3" },
      { service: "db-pooler", port: POOLER_PORT, address: "10.200.4.3" },
    ]);
    // The primary's server and the others publish no standby.
    expect(standbysPublished(withStandby("box-2", POOLER), "data")).toEqual([]);
    expect(standbysPublished(withStandby("box-2", POOLER), "app")).toEqual([]);
  });

  it("publishes a standby's pooler on the app's server only beside the app's copies elsewhere, as its Compose file does", () => {
    const standby = withStandby("app", POOLER);
    expect(standbysPublished(standby, "app")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.1" },
    ]);
    const ports = parse(renderCompose(standby).content).services.db.ports;
    expect(ports).toEqual(["10.200.4.1:5432:5432"]);
    expect(parse(renderCompose(standby).content).services["db-pooler"].ports).toBeUndefined();
    const copies = DeployPlanSchema.parse({
      ...standby,
      app: { ...standby.app, servers: ["box-2"] },
    });
    expect(standbysPublished(copies, "app")).toEqual([
      { service: "db", port: 5432, address: "10.200.4.1" },
      { service: "db-pooler", port: POOLER_PORT, address: "10.200.4.1" },
    ]);
    expect(parse(renderCompose(copies).content).services["db-pooler"].ports).toEqual([
      "10.200.4.1:6432:6432",
    ]);
  });

  it("lists none without a standby", () => {
    for (const server of ["app", "data", "box-2"]) {
      expect(standbysPublished(splitPlan(), server)).toEqual([]);
    }
  });
});

/** Why the deploy stops on the storage server `files` without its volume (076). */
const STOPPED = "The storage volume isn't mounted on files; run `npx opscrew status`";

describe("the deploy on the storage server (076, T7609)", () => {
  const STORAGE = "Update the services on the server files";

  it("checks the volume on the server before it changes anything there", () => {
    const run = stepOf(garageStoragePlan(), STORAGE).run ?? "";
    const check = run.indexOf("mountpoint -q /srv/storage");
    expect(check).toBeGreaterThan(-1);
    expect(run).toContain("/srv/storage/.opscrew-volume");
    expect(run).toContain("'opscrew-volume 1 shop files'");
    expect(run).toContain("mounted on files; run `npx opscrew status`");
    for (const change of ["mkdir -p", "scp ", "cat > ", "docker compose"]) {
      expect(check).toBeLessThan(run.indexOf(change));
    }
  });

  it.each([
    ["a server OpsCrew creates", garageStoragePlan(), "/srv/storage"],
    ["a server the user owns", garageStoragePlan({ dir: "/mnt/files" }), "/mnt/files"],
  ])(
    "creates no folder under the storage root on %s, so Garage can't start without the volume (SC-7603)",
    (_, plan, root) => {
      const text = content(plan);
      // T7617 keeps snapshots in <root>/.snapshots/<id>/, guarded by snapshot_take's volume mount
      // and marker check before mkdir -p <root>/.snapshots.
      const read = [...text.matchAll(/[^\n]+/g)].filter(
        ([line]) => line.includes(root) && !line.includes(`${root}/.snapshots`),
      );
      // Only controlled drill paths and read-only space checks may refer to the root here.
      // The drill's scratch directory, like snapshots, needs its own volume guard.
      const drillStart = text.indexOf("_drill_kind=manual");
      expect(drillStart).toBeGreaterThan(-1);
      const drill = text.slice(drillStart);
      const marker = drill.indexOf(`${root}/.opscrew-volume`);
      const scratchLine = `_drill_dir=${root}/.drill/"$_drill_id"`;
      const scratch = drill.indexOf(scratchLine);
      const create = drill.indexOf('mkdir -p "$_drill_dir"');
      expect(marker).toBeGreaterThan(-1);
      expect(scratch).toBeGreaterThan(marker);
      expect(create).toBeGreaterThan(scratch);
      if (root === "/srv/storage") {
        const mount = drill.indexOf(`mountpoint -q ${root}`);
        expect(mount).toBeGreaterThan(-1);
        expect(mount).toBeLessThan(scratch);
      }
      const drillLines = new Set([
        `for _drill_c in ${root}/.drill/*/compose.yaml; do`,
        `rm -rf ${root}/.drill`,
        `[ -e ${root}/.drill ] && return 0`,
        scratchLine,
        `_drill_free_kb="$(df -Pk ${root} | awk 'NR == 2 {print $4}')"`,
      ]);
      expect(read.length).toBeGreaterThan(0);
      for (const match of read) {
        const line = match[0];
        if (match.index > drillStart + marker && drillLines.has(line.trim())) continue;
        expect(line).toMatch(/mountpoint -q |\/\.opscrew-volume |\[ -x |chmod o\+x |df -Pk /);
      }
      expect(text).not.toContain(`${root}/shop`);
    },
  );

  it("checks the storage volume mount and marker in snapshot_take before mkdir -p <root>/.snapshots (SC-7603)", () => {
    for (const [plan, root, needsMountpoint] of [
      [garageStoragePlan(), "/srv/storage", true],
      [garageStoragePlan({ dir: "/mnt/files" }), "/mnt/files", false],
    ] as const) {
      const text = content(plan);
      const takeStart = text.indexOf("snapshot_take()");
      expect(takeStart).toBeGreaterThan(-1);
      const takeBody = text.slice(takeStart);
      const markerCheck = takeBody.indexOf(`${root}/.opscrew-volume`);
      const mkdirSnapshots = takeBody.indexOf(`mkdir -p ${root}/.snapshots`);
      expect(markerCheck).toBeGreaterThan(-1);
      expect(mkdirSnapshots).toBeGreaterThan(markerCheck);
      if (needsMountpoint) {
        const mountCheck = takeBody.indexOf(`mountpoint -q ${root}`);
        expect(mountCheck).toBeGreaterThan(-1);
        expect(mountCheck).toBeLessThan(mkdirSnapshots);
      }
      expect(takeBody).toContain("npx opscrew status");
    }
  });

  it("checks that the storage folder is traversable before checking its marker (L3)", () => {
    for (const [plan, root] of [
      [garageStoragePlan(), "/srv/storage"],
      [garageStoragePlan({ dir: "/mnt/files" }), "/mnt/files"],
    ] as const) {
      const run = stepOf(plan, "Update the services on the server files").run ?? "";
      const dirCheck = run.indexOf(`if [ -d ${root} ] && ! [ -x ${root} ]; then`);
      const markerCheck = run.indexOf(`if [ -e ${root}/.opscrew-volume ]`);
      expect(dirCheck).toBeGreaterThan(-1);
      expect(markerCheck).toBeGreaterThan(dirCheck);
      expect(run).toContain(`sudo chmod o+x ${root}`);
    }
  });

  it("checks no volume on the other servers", () => {
    for (const plan of [splitPlan(), serverPlan()]) {
      expect(content(plan)).not.toMatch(/mountpoint|\.opscrew-volume|isn't mounted/);
    }
  });
});

describe.skipIf(!shWorks())("the storage volume's check on a fake server (076, T7609)", () => {
  let work = "";
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "opscrew-storage-check-")).replaceAll("\\", "/");
    const log = (name: string) => `echo "${name} $*" >> "$WORK/calls.log"`;
    fakeBin(work, {
      // A mount point once $WORK/mounted exists.
      mountpoint: ["#!/bin/sh", log("mountpoint"), '[ -f "$WORK/mounted" ]'].join("\n"),
      docker: [
        "#!/bin/sh",
        log("docker"),
        'if [ "$1 $2" = "compose port" ]; then echo "10.200.4.2:$4"; fi',
      ].join("\n"),
      scp: ["#!/bin/sh", log("scp")].join("\n"),
      crontab: ["#!/bin/sh", "exit 1"].join("\n"),
      // The deploy user can't read the marker once $WORK/unreadable exists.
      head: [
        "#!/bin/sh",
        'for arg; do case "$arg" in *.opscrew-volume) if [ -f "$WORK/unreadable" ]; then echo "head: $arg: Permission denied" >&2; exit 1; fi ;; esac; done',
        'exec /usr/bin/head "$@"',
      ].join("\n"),
    });
  });
  afterEach(() => rmSync(work, { recursive: true, force: true }));

  /**
   * Runs the storage server's step of `plan` on a fake server: its root `root` mounted or not,
   * with `marker` in its marker file (none without), which the deploy user can't read with
   * `unreadable`.
   */
  function deploy(
    plan: DeployPlan,
    root: string,
    mounted: boolean,
    marker?: string,
    unreadable = false,
    unenterable = false,
  ) {
    mkdirSync(`${work}${root}`, { recursive: true });
    if (mounted) write(`${work}/mounted`, "");
    if (unreadable) write(`${work}/unreadable`, "");
    if (marker !== undefined) write(`${work}${root}/.opscrew-volume`, `${marker}\n`);
    if (unenterable) chmodSync(`${work}${root}`, 0o600);
    const file = join(work, "step.sh");
    const run = stepOf(plan, "Update the services on the server files").run;
    writeFileSync(file, `export PATH="$(cd "$WORK/bin" && pwd):$PATH"\n${FAKE_SSH}\n${run}`);
    try {
      const result = spawnSync("bash", [file], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.20",
          RUNNER_TEMP: `${work}/tmp`,
          OPSCREW_SERVICE_BUCKET_ENV: "BUCKET=placeholder",
        },
        encoding: "utf8",
      });
      const calls = existsSync(`${work}/calls.log`)
        ? readFileSync(`${work}/calls.log`, "utf8")
        : "";
      return {
        status: result.status,
        output: `${result.stdout}${result.stderr}`,
        calls,
        // Anything the step changes on the server: its folder, a copied file, a container.
        changed: existsSync(`${work}/srv/apps`) || /^(scp|docker) /m.test(calls),
      };
    } finally {
      if (unenterable) chmodSync(`${work}${root}`, 0o755);
    }
  }

  const MARKER = "opscrew-volume 1 shop files";
  const created = garageStoragePlan();
  const own = garageStoragePlan({ dir: "/mnt/files" });
  const ownMount = garageStoragePlan({ dir: "/mnt/files", mount: true });

  it.each([
    ["a created server, mounted and marked", created, "/srv/storage", true, MARKER],
    ["a server the user owns, marked", own, "/mnt/files", false, MARKER],
    [
      "a server the user owns, a mount point as planned, marked",
      ownMount,
      "/mnt/files",
      true,
      MARKER,
    ],
  ] as const)("deploys on %s", (_, plan, root, mounted, marker) => {
    const { status, output, calls, changed } = deploy(plan, root, mounted, marker);
    expect(output).not.toContain("isn't mounted");
    expect(status, output).toBe(0);
    expect(changed).toBe(true);
    expect(calls).toContain("docker compose up -d --wait --remove-orphans");
    // `mountpoint` only where the volume must be one.
    expect(calls.includes(`mountpoint -q ${work}${root}`)).toBe(plan !== own);
  });

  it.each([
    ["a created server without its volume mounted", created, "/srv/storage", false, undefined],
    [
      "a created server's volume mounted without its marker",
      created,
      "/srv/storage",
      true,
      undefined,
    ],
    [
      "a created server's volume marked for another app",
      created,
      "/srv/storage",
      true,
      "opscrew-volume 1 blog files",
    ],
    [
      "a created server's volume marked for another server",
      created,
      "/srv/storage",
      true,
      "opscrew-volume 1 shop data",
    ],
    ["a server the user owns without the marker", own, "/mnt/files", false, undefined],
    [
      "a server the user owns whose folder isn't a mount point as planned",
      ownMount,
      "/mnt/files",
      false,
      MARKER,
    ],
  ] as const)("stops before any change on %s", (_, plan, root, mounted, marker) => {
    const { status, output, changed } = deploy(plan, root, mounted, marker);
    expect(status).toBe(1);
    expect(output).toContain(`::error::${STOPPED}`);
    expect(changed).toBe(false);
  });

  it.each([
    ["a created server", created, "/srv/storage", true],
    ["a server the user owns", own, "/mnt/files", false],
  ] as const)(
    "says so when the deploy user can't read the marker on %s",
    (_, plan, root, mounted) => {
      const { status, output, changed } = deploy(plan, root, mounted, MARKER, true);
      expect(status).toBe(1);
      // The fake server keeps its folders in $WORK.
      expect(output.replaceAll(work, "")).toContain(
        `::error::The storage volume's marker ${root}/.opscrew-volume on files can't be read by the deploy user; make ${root}/.opscrew-volume readable by the deploy user (for example \`sudo chmod o+r ${root}/.opscrew-volume\` on files), then deploy again. The deploy changed nothing on that server.`,
      );
      expect(output).not.toContain("isn't mounted");
      expect(changed).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "says so when the deploy user can't enter the storage folder on a server the user owns",
    () => {
      const { status, output, changed } = deploy(own, "/mnt/files", false, MARKER, false, true);
      expect(status).toBe(1);
      expect(output.replaceAll(work, "")).toContain(
        "::error::The storage volume's folder /mnt/files on files can't be entered by the deploy user; make /mnt/files traversable by the deploy user (for example `sudo chmod o+x /mnt/files` on files), then deploy again. The deploy changed nothing on that server.",
      );
      expect(output).not.toContain("isn't mounted");
      expect(changed).toBe(false);
    },
  );
});

/**
 * {@link garageStoragePlan} with the storage server's Garage in each release snapshot and the
 * scheduled ones, so a rollback may change its data and the deploy records the running version
 * there.
 */
function snapshottedStoragePlan(own?: { dir: string; mount?: boolean }): DeployPlan {
  const plan = garageStoragePlan(own);
  return {
    ...plan,
    deploy: { ...plan.deploy, snapshotStop: ["bucket"] },
    snapshots: { schedule: { stop: ["bucket"] } },
  };
}

describe("the storage volume's check before the rollback and the running record (076)", () => {
  const IMAGE = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
  const OTHER = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
  const plan = snapshottedStoragePlan();

  it("puts the check first in the storage server's rollback script, which the deploy's steps send", () => {
    const script = serverRollbackCommands(plan, "files");
    const check = script.findIndex((line) => line.includes("mountpoint -q /srv/storage"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(script.findIndex((line) => line.startsWith("cd ")));
    for (const name of ["others", "Roll back to the previous version"]) {
      expect(stepOf(plan, name).run).toContain(
        'mountpoint -q /srv/storage || [ "$(head -c 256 /srv/storage/.opscrew-volume',
      );
    }
  });

  it.each([
    ["files", plan],
    ["data", splitPlan()],
  ])("lets the rollback on %s go on to its end when the connection is lost (#671)", (name, of) => {
    expect(serverRollbackCommands(of, name)).toContain("roll_back() (");
  });

  it("sends the storage server its own running record's script, with the check first", () => {
    const run = stepOf(plan, "Record the running version on the app's other servers").run ?? "";
    expect(run).toContain(`cat > "$RUNNER_TEMP/opscrew-running-files.sh" <<'REMOTE'`);
    expect(run).toContain(
      `server_sh files "$running" < "$RUNNER_TEMP/opscrew-running-files.sh" || echo`,
    );
    const script = runningCommands(plan, "files");
    const check = script.findIndex((line) => line.includes("mountpoint -q /srv/storage"));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(script.findIndex((line) => line.includes(".running")));
  });

  it("checks no volume in another server's scripts", () => {
    expect(runningCommands(plan)).toEqual(runningCommands(plan, "app"));
    expect(runningCommands(plan).join("\n")).not.toMatch(/mountpoint|\.opscrew-volume/);
  });

  describe.skipIf(!shWorks())("on a fake server", () => {
    let work = "";
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-storage-scripts-")).replaceAll("\\", "/");
      // A mount point once $WORK/mounted exists.
      fakeBin(work, {
        mountpoint: ["#!/bin/sh", '[ -f "$WORK/mounted" ]'].join("\n"),
        flock: FAKE_FLOCK,
      });
      mkdirSync(`${work}/srv/apps/shop`, { recursive: true });
      mkdirSync(`${work}/srv/storage`, { recursive: true });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    /** Runs `script` on the fake server, its `/srv/` in $WORK, with the volume there or not. */
    function onServer(script: string[], args: string[], volume: boolean) {
      if (volume) {
        write(`${work}/mounted`, "");
        write(`${work}/srv/storage/.opscrew-volume`, "opscrew-volume 1 shop files\n");
      }
      return runSh(
        script.map((line) => line.replaceAll("/srv/", `${work}/srv/`)),
        args,
        { WORK: work, OPSCREW_APPS_DIR: `${work}/srv/apps`, OPSCREW_EDGE_DIR: `${work}/srv/edge` },
      );
    }

    it("keeps the rollback's one-time approval when the volume isn't mounted", () => {
      const approval = `${work}/srv/apps/shop/${ROLLBACK_APPROVAL_FILE}`;
      write(approval, "approved\n");
      const { status, output } = onServer(
        serverRollbackCommands(plan, "files"),
        ["check", IMAGE],
        false,
      );
      expect(status).toBe(1);
      expect(output).toContain(`::error::${STOPPED}`);
      expect(existsSync(approval)).toBe(true);
    });

    it("records the running version only on the mounted volume's server", () => {
      const record = `${work}/srv/apps/shop/${RUNNING_FILE}`;
      const missing = onServer(runningCommands(plan, "files"), [OTHER], false);
      expect(missing.status).toBe(1);
      expect(missing.output).toContain(`::error::${STOPPED}`);
      expect(existsSync(record)).toBe(false);
      const mounted = onServer(runningCommands(plan, "files"), [OTHER], true);
      expect(mounted.status, mounted.output).toBe(0);
      expect(readFileSync(record, "utf8")).toBe(`${OTHER}\n`);
    });

    it("wakes stopped data services on an extra server before snapshot and up, and removes .stopped (T7908)", () => {
      const split = splitPlan();
      const script = serverCommands(split, "data", []);
      expect(script.join("\n")).toContain(`if [ -f ${STOPPED_MARKER} ]; then`);
      expect(script.join("\n")).toContain("for _s in db docs; do");
      expect(script.join("\n")).toContain("docker compose start --wait $_wake_svcs");
      expect(script.join("\n")).toContain(`rm -f ${STOPPED_MARKER}`);

      fakeBin(work, {
        docker: [
          "#!/bin/sh",
          'echo "docker $*" >> "$WORK/docker.log"',
          'if [ "$1" = compose ] && [ "$2" = ps ]; then echo c1; fi',
          'if [ "$1" = compose ] && [ "$2" = port ] && [ "$3" = db ]; then echo 10.200.4.2:5432; fi',
          'if [ "$1" = compose ] && [ "$2" = port ] && [ "$3" = docs ]; then echo 10.200.4.2:27017; fi',
        ].join("\n"),
      });
      const snapScript = `${work}/srv/apps/shop/snapshot.sh`;
      // Read for its functions: as a script of its own it would wait for the lock the step holds.
      write(snapScript, 'snapshot_cmd_take() { echo "snapshot take $*" >> "$WORK/docker.log"; }\n');
      chmodSync(snapScript, 0o755);
      const marker = `${work}/srv/apps/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      const res = runSh(script, [IMAGE, "deploy", OTHER], {
        WORK: work,
        OPSCREW_APPS_DIR: `${work}/srv/apps`,
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
      });
      expect(res.status, res.output).toBe(0);
      expect(existsSync(marker)).toBe(false);
      const log = readFileSync(`${work}/docker.log`, "utf8").split("\n");
      // The app's lock on that server first, once, before anything there (#592).
      expect(log.map((line) => line === "flock -n 7").indexOf(true)).toBe(0);
      expect(log.filter((line) => line.startsWith("flock"))).toHaveLength(1);
      const startIdx = log.indexOf("docker compose start --wait db docs");
      const snapIdx = log.findIndex((l) => l.startsWith("snapshot take release"));
      const upIdx = log.indexOf("docker compose up -d --wait --remove-orphans");
      expect(startIdx).toBeGreaterThanOrEqual(0);
      expect(snapIdx).toBeGreaterThan(startIdx);
      expect(upIdx).toBeGreaterThan(snapIdx);
    });

    it("on an extra server skips a newly added data service with no container yet", () => {
      const split = splitPlan();
      const script = serverCommands(split, "data", []);
      fakeBin(work, {
        docker: [
          "#!/bin/sh",
          'echo "docker $*" >> "$WORK/docker.log"',
          'if [ "$1" = compose ] && [ "$2" = ps ] && [ "$3" = -aq ]; then if [ "$4" = db ]; then echo c1; fi; exit 0; fi',
          'if [ "$1" = compose ] && [ "$2" = ps ]; then echo c1; fi',
          'if [ "$1" = compose ] && [ "$2" = start ]; then for _a in "$@"; do if [ "$_a" = docs ]; then echo "no container docs" >&2; exit 1; fi; done; fi',
          'if [ "$1" = compose ] && [ "$2" = port ] && [ "$3" = db ]; then echo 10.200.4.2:5432; fi',
          'if [ "$1" = compose ] && [ "$2" = port ] && [ "$3" = docs ]; then echo 10.200.4.2:27017; fi',
        ].join("\n"),
      });
      const snapScript = `${work}/srv/apps/shop/snapshot.sh`;
      // Read for its functions: as a script of its own it would wait for the lock the step holds.
      write(snapScript, 'snapshot_cmd_take() { echo "snapshot take $*" >> "$WORK/docker.log"; }\n');
      chmodSync(snapScript, 0o755);
      const marker = `${work}/srv/apps/shop/${STOPPED_MARKER}`;
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      const res = runSh(script, [IMAGE, "deploy", OTHER], {
        WORK: work,
        OPSCREW_APPS_DIR: `${work}/srv/apps`,
        OPSCREW_EDGE_DIR: `${work}/srv/edge`,
      });
      expect(res.status, res.output).toBe(0);
      expect(existsSync(marker)).toBe(false);
      const log = readFileSync(`${work}/docker.log`, "utf8").split("\n");
      expect(log).toContain("docker compose start --wait db");
      expect(
        log.some((l) => l.startsWith("docker compose start --wait") && l.includes("docs")),
      ).toBe(false);
    });

    describe("an extra server whose database moves to another image", () => {
      const withVector = DeployPlanSchema.parse({
        ...splitPlan(),
        services: splitPlan().services.map((service) =>
          service.kind === "postgres"
            ? { ...service, options: { ...service.options, extensions: ["vector"] } }
            : service,
        ),
      });
      /** Its script's status, output, and docker calls and snapshots in order. */
      const update = (
        env: Record<string, string>,
        { mode = "deploy", plan = splitPlan(), running = IMAGE } = {},
      ) => {
        fakeBin(work, {
          docker: [
            "#!/bin/sh",
            'echo "docker $*" >> "$WORK/docker.log"',
            'for last in "$@"; do :; done',
            'case "$1 $2 $3" in',
            '  "compose ps "*) echo "$4" ;;',
            '  "inspect -f {{.Config.Image}}") echo db@pinned ;;',
            '  "inspect -f "*) if [ -f "$WORK/up" ]; then echo "running healthy"; else case " ${HALTED:-} ${BROKEN:-} " in *" $4 "*) echo "exited " ;; *) case " ${UNWELL:-} " in *" $4 "*) echo "restarting " ;; *) echo "running healthy" ;; esac ;; esac; fi ;;',
            '  "compose config --images") echo dependency; if [ "$4" = "${MOVED:-}" ]; then echo db@newer; else echo db@pinned; fi ;;',
            '  "compose port db") echo 10.200.4.2:5432 ;;',
            '  "compose port docs") echo 10.200.4.2:27017 ;;',
            '  "compose up -d") case " $* " in *" --no-recreate "*) case " ${BROKEN:-} " in *" $last "*) exit 1 ;; esac ;; *) touch "$WORK/up" ;; esac ;;',
            "esac",
          ].join("\n"),
        });
        for (const name of ["docker.log", "up"]) rmSync(`${work}/${name}`, { force: true });
        write(
          `${work}/srv/apps/shop/snapshot.sh`,
          'snapshot_cmd_take() { echo "snapshot take $*" >> "$WORK/docker.log"; return "${TAKE:-0}"; }\n',
        );
        const res = runSh(serverCommands(plan, "data", []), [IMAGE, mode, running], {
          WORK: work,
          OPSCREW_APPS_DIR: `${work}/srv/apps`,
          OPSCREW_EDGE_DIR: `${work}/srv/edge`,
          ...env,
        });
        const log = readFileSync(`${work}/docker.log`, "utf8").split("\n");
        return {
          ...res,
          log,
          up: log.indexOf("docker compose up -d --wait --remove-orphans"),
          taken: log.flatMap((line, i) => (line.startsWith("snapshot take release") ? [i] : [])),
        };
      };

      it("marks an earlier copy of the running version that it can't or doesn't replace (#778)", () => {
        const part = `${work}/srv/apps/shop/.snapshots/${"b".repeat(64)}`;
        for (const [env, mode, marked] of [
          [{}, "deploy", false],
          [{ TAKE: "2" }, "deploy", true],
          [{}, "rollback", true],
        ] as const) {
          rmSync(part, { recursive: true, force: true });
          write(`${part}/about.json`, "{}\n");
          const result = update(env, { mode, running: OTHER });
          expect(result.status, result.output).toBe(0);
          expect(existsSync(`${part}/older`), mode).toBe(marked);
          expect(existsSync(`${part}/about.json`)).toBe(true);
        }
      });

      it("copies its data for the same version only then (#766)", () => {
        for (const [env, mode, count] of [
          [{}, "deploy", 0],
          [{ MOVED: "docs" }, "deploy", 1],
          [{ MOVED: "docs" }, "rollback", 0],
        ] as const) {
          const result = update(env, { mode });
          expect(result.status, result.output).toBe(0);
          expect(result.taken).toHaveLength(count);
          for (const i of result.taken) expect(i).toBeLessThan(result.up);
          if (count > 0) expect(result.output).toContain("use opscrew restore with its id");
        }
      });

      it("starts a stopped one and copies it (#773)", () => {
        const { status, output, log, taken, up } = update({ MOVED: "docs", HALTED: "docs" });
        expect(status, output).toBe(0);
        const start = log.indexOf("docker compose up -d --no-deps --no-recreate --wait docs");
        expect(start).toBeGreaterThan(-1);
        expect(taken).toHaveLength(1);
        expect(start).toBeLessThan(taken[0] ?? -1);
        expect(taken[0]).toBeLessThan(up);
        expect(log[taken[0] ?? -1]).not.toContain("--skip docs");
      });

      it.each(["UNWELL", "BROKEN"])(
        "leaves out one that isn't healthy, and copies all after (%s, #773)",
        (state) => {
          for (const running of [IMAGE, `ghcr.io/acme/shop@sha256:${"9".repeat(64)}`]) {
            const { status, output, log, taken, up } = update(
              { MOVED: "docs", [state]: "docs" },
              { running },
            );
            expect(status, output).toBe(0);
            expect(output).toContain("::warning::docs on the server data isn't healthy");
            expect(taken).toHaveLength(2);
            const [early = -1, late = -1] = taken;
            expect(early).toBeLessThan(up);
            expect(log[early]).toContain("--skip docs");
            expect(late).toBeGreaterThan(up);
            expect(log[late]).not.toContain("--skip docs");
          }
        },
      );

      it("never moves pgvector without its copy when the disk is low (#773)", () => {
        const low = { TAKE: "2", MOVED: "db" };
        const other = update(low);
        expect(other.status, other.output).toBe(0);
        expect(other.output).toContain("::warning::The disk that holds");
        const vector = update(low, { plan: withVector });
        expect(vector.status).toBe(1);
        expect(vector.output).toContain(
          "::error::OpsCrew could not take a snapshot on the server data before upgrading pgvector, because the disk that holds",
        );
        expect(vector.output).toContain("less than 1 GiB or 10% free");
        expect(vector.up).toBe(-1);
        // Another service's move leaves pgvector where it is.
        expect(update({ ...low, MOVED: "docs" }, { plan: withVector }).status).toBe(0);
        // No copy of a broken one can succeed.
        const broken = update({ MOVED: "db", UNWELL: "db" }, { plan: withVector });
        expect(broken.status, broken.output).toBe(0);
      });
    });

    it("gives the start script no empty word before the restored servers (#611)", () => {
      const plan = DeployPlanSchema.parse({
        ...splitPlan(),
        scaling: { canary: { enabled: true } },
      });
      // An empty word is lost on its way through ssh, and the words after it move up.
      expect(content(plan)).toContain(
        'sh -s -- "$IMAGE" "$MODE" "${CANARY_PERCENT:-0}" "$GITHUB_RUN_ID.${GITHUB_RUN_ATTEMPT:-1}" "$RESTORED" <',
      );
      const script = switchCommands(plan, []).join("\n");
      expect(script).toContain('CANARY_PERCENT="${3:-}"');
      expect(script).toContain('_canary_run="${4:-}"');
      expect(script).toContain("others=\"$(printf '%s' \"${5:-}\" | tr , ' ')\"");
    });

    it("refuses a canary rollout on a stopped app before updating any extra server (L4)", () => {
      const plan = DeployPlanSchema.parse({
        ...splitPlan(),
        scaling: { canary: { enabled: true } },
      });
      const parsed = steps(plan);
      const outgoingIdx = parsed.findIndex((s) => s.id === HELD);
      const extraIdx = parsed.findIndex((s) => s.name === DATA);
      expect(outgoingIdx).toBeGreaterThan(-1);
      expect(extraIdx).toBeGreaterThan(outgoingIdx);
      const outgoingRun = parsed[outgoingIdx]?.run ?? "";
      expect(outgoingRun).toContain('if [[ "${MODE:-deploy}" = canary ]]; then');
      expect(outgoingRun).toContain(STOPPED_MARKER);
      expect(outgoingRun).toContain(
        "The app is stopped; run `opscrew start` before starting a canary rollout",
      );

      // Run the parsed outgoing step with bash and a stub ssh that executes the remote check
      // against our temp app folder.
      fakeBin(work, {
        ssh: [
          "#!/bin/sh",
          // heldCheck / pauseCheck / readRunning pass a command string; the canary guard passes
          // no remote command and pipes a heredoc on stdin.
          'if [ "$#" -gt 0 ]; then last=""; for a in "$@"; do last="$a"; done; case "$last" in *restore.hold*|*paused*) exit 0 ;; *.env*) exit 0 ;; esac; fi',
          'sed "s|/srv/apps|$WORK/srv/apps|g" | sh -s',
        ].join("\n"),
      });
      const posixWork = work.replaceAll("\\", "/");
      const marker = `${work}/srv/apps/shop/${STOPPED_MARKER}`;
      const ghOut = `${work}/gh-output`;
      write(ghOut, "");
      const scriptFile = `${work}/outgoing.sh`;
      write(scriptFile, outgoingRun);

      // With .stopped present -> exits 1 with the refusal message.
      write(marker, '{"version":1,"stoppedAt":"2026-12-12T10:00:00Z"}\n');
      const refused = spawnSync("bash", [scriptFile], {
        env: {
          ...process.env,
          PATH: `${work}/bin:${process.env.PATH ?? ""}`,
          WORK: posixWork,
          HOST: "198.51.100.10",
          SSH_KEY: "fake-key",
          KNOWN_HOSTS: "198.51.100.10 ssh-ed25519 AAAA",
          RUNNER_TEMP: posixWork,
          GITHUB_OUTPUT: ghOut,
          MODE: "canary",
        },
        encoding: "utf8",
      });
      const refusedOut = `${refused.stdout ?? ""}${refused.stderr ?? ""}`;
      expect(refused.status, refusedOut).toBe(1);
      expect(refusedOut).toContain(
        "The app is stopped; run `opscrew start` before starting a canary rollout, so OpsCrew changed nothing.",
      );

      // Without .stopped -> exits 0.
      rmSync(marker);
      const allowed = spawnSync("bash", [scriptFile], {
        env: {
          ...process.env,
          PATH: `${work}/bin:${process.env.PATH ?? ""}`,
          WORK: posixWork,
          HOST: "198.51.100.10",
          SSH_KEY: "fake-key",
          KNOWN_HOSTS: "198.51.100.10 ssh-ed25519 AAAA",
          RUNNER_TEMP: posixWork,
          GITHUB_OUTPUT: ghOut,
          MODE: "canary",
        },
        encoding: "utf8",
      });
      const allowedOut = `${allowed.stdout ?? ""}${allowed.stderr ?? ""}`;
      expect(allowed.status, allowedOut).toBe(0);
    });
  });
});

describe("the release snapshot on a storage server without services (076, #778)", () => {
  const STEP = "Update snapshots on the storage server files";
  /** {@link linksPlan} on each Git host whose pipeline has steps for the app's other servers. */
  const HOSTS = ["github-actions", "forgejo-actions", "gitea-actions"] as const;
  const onHost = (provider: (typeof HOSTS)[number], deploy: object = {}) => {
    const plan = linksPlan();
    const { workflowPath: _path, registry: _registry, ...cicd } = plan.cicd;
    return DeployPlanSchema.parse({
      ...plan,
      deploy: { ...plan.deploy, ...deploy },
      ...(provider === "github-actions"
        ? {}
        : { cicd: { ...cicd, provider, host: "git.example.com" } }),
    });
  };
  const OLD = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
  const NEW = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;

  it.each(HOSTS)("takes the server's part before the app's switch on %s", (provider) => {
    const plan = onHost(provider);
    const step = stepOf(plan, STEP);
    expect(step.env).toMatchObject({
      IMAGE: expect.stringContaining("outputs.image"),
      MODE: expect.any(String),
      RUNNING: expect.stringContaining("steps.outgoing.outputs."),
    });
    expect(step.run).toContain(`sh -s -- "$IMAGE" "$MODE" "$RUNNING" <<'REMOTE'`);
    expect(step.run).toContain(
      'snapshot_cmd_take release --version "sha256:${running##*@sha256:}" > /dev/null || snap=$?',
    );
    // No Compose service runs there: nothing is left out for want of a container.
    expect(step.run).not.toContain('skip="$skip --skip $part"');
    const names = steps(plan).map((s) => s.id ?? s.name);
    expect(names.indexOf("outgoing")).toBeLessThan(names.indexOf(STEP));
    expect(names.indexOf(STEP)).toBeLessThan(names.indexOf("start"));
  });

  it.each(HOSTS)("only uploads its snapshot.sh without release snapshots on %s", (provider) => {
    const step = stepOf(onHost(provider, { snapshots: false }), STEP);
    expect(Object.keys(step.env ?? {})).toEqual(["HOST"]);
    expect(step.run).toContain("/snapshot.sh");
    expect(step.run).not.toContain("snap=$?");
  });

  it("names the storage folder's snapshots in the rollback's script", () => {
    const script = serverRollbackCommands(linksPlan(), "files").join("\n");
    expect(script).toContain(
      "is no longer complete on the server files (in /mnt/files/.snapshots)",
    );
    expect(script).toContain('$(cat /mnt/files/.snapshots/"$target"/taken)');
  });

  describe.skipIf(!shWorks())("on a fake server", () => {
    let work = "";
    const taken = () => `${work}/mnt/files/.snapshots/${"a".repeat(64)}`;
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-storage-release-")).replaceAll("\\", "/");
      fakeBin(work, {
        // The tar, then its count and size; nothing works once $WORK/broken exists.
        docker: [
          "#!/bin/sh",
          '[ ! -f "$WORK/broken" ] || exit 1',
          'case "$*" in *"tar -tvf"*) cat > /dev/null; echo "1 4" ;; *) echo tar ;; esac',
        ].join("\n"),
        crontab: ["#!/bin/sh", "exit 1"].join("\n"),
        df: FAKE_DF,
        flock: FAKE_FLOCK,
      });
      write(`${work}/mnt/files/.opscrew-volume`, "opscrew-volume 1 shop files\n");
      write(`${work}/mnt/files/shop/files/a.txt`, "data");
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    /** Runs the storage server's step of a deploy of NEW while `running` runs. */
    function deploy(running: string, mode = "deploy") {
      const file = join(work, "step.sh");
      const { run } = stepOf(linksPlan(), STEP);
      writeFileSync(file, `export PATH="$(cd "$WORK/bin" && pwd):$PATH"\n${FAKE_SSH}\n${run}`);
      const result = spawnSync("bash", [file], {
        env: {
          ...process.env,
          WORK: work,
          HOST: "203.0.113.20",
          RUNNER_TEMP: `${work}/tmp`,
          IMAGE: NEW,
          MODE: mode,
          RUNNING: running,
        },
        encoding: "utf8",
      });
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    }

    it("copies the files as the outgoing version's snapshot", () => {
      const { status, output } = deploy(OLD);
      expect(status, output).toBe(0);
      expect(output).toContain(
        "OpsCrew took a snapshot of the data on the server files before this release: a rollback to the previous version can restore it.",
      );
      expect(JSON.parse(readFileSync(`${taken()}/about.json`, "utf8"))).toMatchObject({
        kind: "release",
        version: `sha256:${"a".repeat(64)}`,
        services: [{ name: "files", kind: "storage-files", file: "storage-files.tar", files: 1 }],
      });
    });

    it("stops the deploy when the copy fails, and keeps no half of it", () => {
      write(`${work}/broken`, "");
      const { status, output } = deploy(OLD);
      expect(status).toBe(1);
      expect(output).toContain(
        "::error::The snapshot of the data on the server files before this release failed, so the new version was not started and the previous version keeps serving.",
      );
      expect(existsSync(taken())).toBe(false);
    });

    it("warns and goes on when the disk is too full for a copy", () => {
      write(`${work}/disk-full`, "");
      const { status, output } = deploy(OLD);
      expect(status, output).toBe(0);
      expect(output).toContain("::warning::The disk that holds ");
      expect(output).toContain("so OpsCrew takes no snapshot of the data there this time");
      expect(existsSync(taken())).toBe(false);
    });

    /** No room for anything on the storage volume: `df` says so, and no folder can be made there. */
    const fillVolume = () => {
      write(`${work}/disk-full`, "");
      fakeBin(work, {
        mkdir: [
          "#!/bin/sh",
          'case "$*" in *"/mnt/files"*) echo "mkdir: No space left on device" >&2; exit 1 ;; esac',
          'exec /bin/mkdir "$@"',
        ].join("\n"),
      });
    };

    it("warns and goes on when nothing at all can be written to the volume", () => {
      fillVolume();
      const { status, output } = deploy(OLD);
      expect(status, output).toBe(0);
      expect(output).toContain("so OpsCrew takes no snapshot of the data there this time");
      expect(existsSync(taken())).toBe(false);
    });

    it("keeps no copy for a rollback when even its mark can't be written", () => {
      expect(deploy(OLD).status).toBe(0);
      fillVolume();
      // Stands for a file the full volume can't create.
      symlinkSync(`${work}/missing/older`, `${taken()}/older`);
      const { status, output } = deploy(OLD);
      expect(status, output).toBe(0);
      expect(existsSync(`${taken()}/about.json`)).toBe(false);
      expect(existsSync(`${taken()}/older`)).toBe(true);
      expect(existsSync(`${taken()}/storage-files.tar`)).toBe(true);
    });

    it("marks an earlier copy of the version a rollback leaves, before the rollback changes data", () => {
      expect(deploy(OLD).status).toBe(0);
      const { status, output } = deploy(OLD, "rollback");
      expect(status, output).toBe(0);
      expect(existsSync(`${taken()}/about.json`)).toBe(true);
      expect(existsSync(`${taken()}/older`)).toBe(true);
      const names = steps(linksPlan()).map((s) => s.id ?? s.name);
      expect(names.indexOf(STEP)).toBeLessThan(names.indexOf("others"));
    });

    it("takes its empty part of Garage that no release copies, however full the volume is", () => {
      write(`${work}/disk-full`, "");
      const moved = (line: string) =>
        line.replaceAll("/srv/", `${work}/srv/`).replaceAll("/mnt/", `${work}/mnt/`);
      const app = `${work}/srv/apps/shop`;
      const script = snapshotScript(garageStoragePlan({ dir: "/mnt/files" }), "files");
      write(`${app}/snapshot.sh`, `${script.map(moved).join("\n")}\n`);
      const { status, output } = runSh(
        [
          `cd ${app}`,
          "OPSCREW_SNAPSHOT_FUNCTIONS=1 . ./snapshot.sh",
          `snapshot_cmd_take release --version sha256:${"a".repeat(64)}`,
        ],
        [],
        { WORK: work },
      );
      expect(status, output).toBe(0);
      expect(JSON.parse(readFileSync(`${taken()}/about.json`, "utf8")).services).toEqual([
        { name: "bucket", kind: "garage", skipped: true },
      ]);
    });

    it("marks an earlier copy of the same version when the disk is too full for a new one", () => {
      expect(deploy(OLD).status).toBe(0);
      const older = `${taken()}/older`;
      expect(existsSync(older)).toBe(false);
      write(`${work}/disk-full`, "");
      const full = deploy(OLD);
      expect(full.status, full.output).toBe(0);
      expect(existsSync(`${taken()}/about.json`)).toBe(true);
      expect(existsSync(older)).toBe(true);
      // The next copy takes its place, and is the last deploy's again.
      rmSync(`${work}/disk-full`);
      expect(deploy(OLD).status).toBe(0);
      expect(existsSync(`${taken()}/about.json`)).toBe(true);
      expect(existsSync(older)).toBe(false);
    });

    it.each([
      ["a first deploy", "", "deploy"],
      ["a deploy of the version that runs", NEW, "deploy"],
      ["a rollback", OLD, "rollback"],
    ])("takes none on %s", (_, running, mode) => {
      const { status, output } = deploy(running, mode);
      expect(status, output).toBe(0);
      expect(existsSync(`${work}/mnt/files/.snapshots`)).toBe(false);
    });
  });
});
