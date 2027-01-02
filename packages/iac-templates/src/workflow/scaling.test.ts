// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash and GitHub Actions syntax, not JavaScript templates.
// Feature 033 (T3307 & T3308): serial 1-by-1 rolling deploy, rollback, and secret rotation across
// web and worker copy servers, keeping single-copy workflows unchanged.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_SERVER, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { withMonitoring } from "./__fixtures__/plans";
import { fakeBin, runSh, shWorks } from "./__fixtures__/sh";
import {
  copyServerEnvSecrets,
  copyServerPrepullCommands,
  copyServerRollbackCommands,
  copyServerSwitchCommands,
  deploySecretNamesFor,
  maskFileScript,
  serviceEnvSecret,
} from "./index";
import { type RotateStep, renderRotateScript, rotateEnvFiles } from "./rotate";

const WG_KEY = (n: number) => `${String(n).repeat(42)}A=`;

type Step = { id?: string; name?: string; if?: string; run?: string; env?: Record<string, string> };

function scaledPlan(
  options: {
    withPooler?: boolean;
    withWorkerCopy?: boolean;
    withHybridCache?: boolean;
    monitoring?: boolean;
  } = {},
) {
  const base = testPlan({ domain: "shop.example.com" });
  const servers: NonNullable<typeof base.servers> = [
    {
      name: "web-2",
      target: {
        provider: "hetzner",
        mode: "vps-compose",
        location: "fsn1",
        serverType: "cx22",
        backups: false,
      },
    },
    ...(options.withWorkerCopy
      ? [
          {
            name: "worker-1",
            target: {
              provider: "own" as const,
              mode: "vps-compose" as const,
              arch: "amd64" as const,
            },
          },
        ]
      : []),
  ];
  const members = [
    { name: APP_SERVER, address: "10.200.0.1", port: 51820, publicKey: WG_KEY(1) },
    { name: "web-2", address: "10.200.0.2", port: 51820, publicKey: WG_KEY(2) },
    ...(options.withWorkerCopy
      ? [{ name: "worker-1", address: "10.200.0.3", port: 51820, publicKey: WG_KEY(3) }]
      : []),
  ];
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, servers: ["web-2"] },
    servers,
    services: [
      {
        name: "db",
        kind: "postgres",
        version: "17",
        enabled: true,
        memoryMb: 512,
        reason: "Primary database",
        licence: "PostgreSQL",
        options: options.withPooler
          ? { logins: "separate" as const, pooler: "pgbouncer" as const }
          : {},
      },
      ...(options.withHybridCache
        ? [
            {
              name: "cache",
              kind: "valkey" as const,
              version: "8",
              enabled: true,
              memoryMb: 128,
              reason: "Session cache",
              licence: "BSD-3-Clause",
              options: { mode: "cache" as const },
              server: "web-2",
            },
          ]
        : []),
    ],
    processes: {
      workers: options.withWorkerCopy
        ? [
            {
              name: "jobs",
              command: "node worker.js",
              source: "procfile" as const,
              enabled: true,
              count: 1,
              memoryMb: 256,
              servers: ["worker-1"],
            },
          ]
        : [],
      cron: [],
    },
    network: {
      range: "10.200.0.0/24",
      members,
    },
  });
}

function monitoredScaledPlan(options: Parameters<typeof scaledPlan>[0] = {}) {
  return withMonitoring(scaledPlan(options));
}

function deploySteps(plan: ReturnType<typeof scaledPlan>): Step[] {
  const wf = parse(workflowWithScripts(plan, testContext()).content) as {
    jobs: { deploy: { steps: Step[] } };
  };
  return wf.jobs.deploy.steps;
}

describe("Caddy's memory limit (target.caddyMemoryMb) with copies on other servers", () => {
  it("sets the edge up on the app's server only: the copy servers run no edge and no Caddy", () => {
    const base = scaledPlan({ withWorkerCopy: true, withHybridCache: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      target: { ...base.target, caddyMemoryMb: 256 },
    });
    const steps = deploySteps(plan);
    const start = steps.find((s) => s.id === "start");
    expect(start?.run).toContain("_caddy_mine=");
    expect(start?.run).toContain("x-opscrew-edge-version");
    const onCopies = steps.filter(
      (s) => s !== start && /web-2|web_2|worker-1|worker_1/.test(`${s.id ?? ""} ${s.name ?? ""}`),
    );
    expect(onCopies.map((s) => s.id ?? s.name)).toEqual(
      expect.arrayContaining(["copy_web_2", "copy_worker_1"]),
    );
    // The web copy's own proxy, which the app server's Caddy reaches over the private network.
    expect(onCopies.find((s) => s.id === "copy_web_2")?.run).toContain("app-proxy");
    for (const step of onCopies) {
      const name = step.id ?? step.name;
      expect(step.run ?? "", name).not.toContain("_caddy_mine");
      expect(step.run ?? "", name).not.toContain("x-opscrew-edge-version");
    }
  });
});

describe("033 copy-server deploy secrets & serial rolling workflow (T3307)", () => {
  it("lists per-copy-server app.env and optional worker.db.env deploy secrets", () => {
    const plan = scaledPlan({ withPooler: true, withWorkerCopy: true });
    const names = deploySecretNamesFor(plan);
    expect(names).toContain(copyServerEnvSecrets("web-2").appEnv);
    expect(names).not.toContain(copyServerEnvSecrets("web-2").workerDbEnv);
    expect(names).toContain(copyServerEnvSecrets("worker-1").appEnv);
    expect(names).toContain(copyServerEnvSecrets("worker-1").workerDbEnv);
    expect(names).toContain("OPSCREW_SERVER_WEB_2_HOST");
    expect(names).toContain("OPSCREW_SERVER_WORKER_1_HOST");
  });

  it("orders SSH setup -> prepull -> app start -> serial copy switches -> health -> rollback", () => {
    const plan = scaledPlan({ withPooler: true, withWorkerCopy: true });
    const steps = deploySteps(plan);
    const at = (label: string) => steps.findIndex((s) => s.id === label || s.name === label);

    expect(at("Configure SSH for the app's other servers")).toBeGreaterThan(-1);
    expect(at("Prepare and pre-pull on copy server web-2")).toBeGreaterThan(
      at("Configure SSH for the app's other servers"),
    );
    expect(at("Prepare and pre-pull on copy server worker-1")).toBeGreaterThan(
      at("Prepare and pre-pull on copy server web-2"),
    );
    expect(at("start")).toBeGreaterThan(at("Prepare and pre-pull on copy server worker-1"));
    expect(at("copy_web_2")).toBeGreaterThan(at("start"));
    expect(at("copy_worker_1")).toBeGreaterThan(at("copy_web_2"));
    expect(at("health")).toBeGreaterThan(at("copy_worker_1"));
    expect(at("Roll back to the previous version")).toBeGreaterThan(at("health"));

    const rollback = steps[at("Roll back to the previous version")];
    expect(rollback?.if).toContain("steps.copy_web_2.outcome == 'failure'");
    expect(rollback?.if).toContain("steps.copy_worker_1.outcome == 'cancelled'");
    expect(rollback?.env).toHaveProperty("SERVER_HOST_WEB_2");
    expect(rollback?.env).toHaveProperty("SERVER_HOST_WORKER_1");
    expect(rollback?.run).toContain("for server in worker-1 web-2; do");
  });

  it("handles hybrid servers (backing service + web copy) without starting app prematurely", () => {
    const plan = scaledPlan({ withHybridCache: true });
    const steps = deploySteps(plan);
    const updateCache = steps.find((s) => s.name === "Update the services on the server web-2");
    expect(updateCache).toBeDefined();
    expect(updateCache?.env).toHaveProperty("OPSCREW_SERVER_WEB_2_APP_ENV");
    expect(updateCache?.env).toHaveProperty("IMAGE");
    expect(updateCache?.run).toContain("docker compose pull cache");
    expect(updateCache?.run).toContain("docker compose up -d --no-deps --wait cache");
    expect(updateCache?.run).not.toContain("docker compose up -d --wait --remove-orphans");

    const prepull = steps.find((s) => s.name === "Prepare and pre-pull on copy server web-2");
    expect(prepull).toBeDefined();
    // Hybrid server already uploaded compose.yaml & app.env in the service update step.
    expect(prepull?.run).not.toContain("scp ");
    expect(prepull?.run).toContain("docker compose pull app app-proxy");
  });

  it("starts no worker before the migrations on a server that holds only a standby beside it", () => {
    const base = scaledPlan({ withWorkerCopy: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((service) =>
        service.name === "db" ? { ...service, replica: { server: "worker-1" } } : service,
      ),
    });
    const update = deploySteps(plan).find(
      (step) => step.name === "Update the services on the server worker-1",
    );
    // Without names, Compose pulls and starts everything in the file: the new worker as well.
    expect(update?.run).toContain("docker compose up -d --no-deps --wait db\n");
    expect(update?.run).not.toMatch(/docker compose (pull|up -d --no-deps --wait) *$/m);
  });

  it("includes copy-server app.env in maskFileScript when monitoring is enabled", () => {
    const plan = monitoredScaledPlan({ withPooler: true, withWorkerCopy: true });
    const webMask = maskFileScript(plan, "web-2");
    expect(webMask).toContain("app.env");
    expect(webMask).not.toContain("worker.db.env");
    const workerMask = maskFileScript(plan, "worker-1");
    expect(workerMask).toContain("app.env");
    expect(workerMask).toContain("worker.db.env");
  });

  it.skipIf(!shWorks())(
    "generates POSIX-valid shell scripts for prepull, switch, and rollback",
    () => {
      const plan = scaledPlan({ withPooler: true, withWorkerCopy: true });
      const scripts = [
        copyServerPrepullCommands(plan, "web-2"),
        copyServerPrepullCommands(plan, "worker-1"),
        copyServerSwitchCommands(plan, "web-2"),
        copyServerSwitchCommands(plan, "worker-1"),
        copyServerRollbackCommands(plan, "web-2"),
        copyServerRollbackCommands(plan, "worker-1"),
      ];
      for (const lines of scripts) {
        const res = spawnSync("sh", ["-n"], { input: `${lines.join("\n")}\n`, encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      }
      const webSwitch = copyServerSwitchCommands(plan, "web-2").join("\n");
      expect(webSwitch).toContain("docker compose port app-proxy 80");
      expect(webSwitch).toContain("kamal-proxy list");
      expect(webSwitch).toContain("if command -v curl > /dev/null 2>&1; then");
      expect(webSwitch).toContain("http://10.200.0.2:18090/api/health");
      expect(webSwitch).toContain("Host: shop.example.com");
      expect(webSwitch).not.toContain("opscrew-edge");

      const workerSwitch = copyServerSwitchCommands(plan, "worker-1").join("\n");
      expect(workerSwitch).not.toContain("app-proxy");
      expect(workerSwitch).toContain("docker compose up -d --no-deps jobs");
    },
  );

  it("refuses database-mutating rollbacks in switchCommands and rolls back copies even when DB put-back gets stuck", () => {
    const base = scaledPlan({ withWorkerCopy: true });
    const withRemoteDb = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, snapshots: true },
      servers: [
        ...(base.servers ?? []),
        {
          name: "db-box",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "fsn1",
            serverType: "cx22",
            backups: false,
          },
        },
      ],
      services: base.services.map((s) => ({ ...s, server: "db-box" })),
      network: {
        range: base.network?.range ?? "10.200.0.0/24",
        members: [
          ...(base.network?.members ?? []),
          { name: "db-box", address: "10.200.0.4", port: 51820, publicKey: WG_KEY(4) },
        ],
      },
    });
    const steps = deploySteps(withRemoteDb);
    const start = steps.find((s) => s.id === "start");
    expect(start?.run).toContain(
      "This environment runs copies across several servers, which would keep serving while the database changes",
    );
    const rollback = steps.find((s) => s.name === "Roll back to the previous version");
    expect(rollback?.run).toContain("copy_server_sh()");
    // Copy rollback runs both on the stuck DB put-back path and on the normal rollback path.
    const matches = rollback?.run?.match(/copy_server_sh "\$server" "\$IMAGE"/g) ?? [];
    expect(matches.length).toBe(2);
  });
});

describe("033 secret rotation across copy servers (T3308)", () => {
  const dbStep: RotateStep = {
    service: "db",
    envFile: "db.env",
    mode: "swap",
    begin: [["sh", "-c", "change"]],
    finish: [],
    recreate: false,
  };
  const cacheStep: RotateStep = {
    service: "cache",
    envFile: "cache.env",
    mode: "dual",
    begin: [["sh", "-c", "add"]],
    finish: [["sh", "-c", "drop"]],
    recreate: false,
  };

  it("includes app.env and optional worker.db.env in rotateEnvFiles on copy servers", () => {
    const plan = scaledPlan({ withPooler: true, withWorkerCopy: true });
    expect(rotateEnvFiles(plan, [], "web-2")).toEqual(["app.env"]);
    expect(rotateEnvFiles(plan, [], "worker-1")).toEqual(["app.env", "worker.db.env"]);
  });

  it.skipIf(!shWorks())(
    "uses split begin/finish on APP_SERVER and pure copies, and begin/switch/finish on hybrid copies",
    () => {
      const plan = scaledPlan({ withPooler: true, withWorkerCopy: true, withHybridCache: true });

      const appScript = renderRotateScript(plan, [dbStep], APP_SERVER).join("\n");
      expect(appScript).toContain("begin | finish)");
      expect(appScript).toContain("switching the app to the new values");

      const hybridScript = renderRotateScript(plan, [cacheStep], "web-2").join("\n");
      expect(hybridScript).toContain("begin | switch | finish)");
      expect(hybridScript).toContain("10.200.0.2:18090");

      const pureCopyScript = renderRotateScript(plan, [], "worker-1").join("\n");
      expect(pureCopyScript).toContain("begin | finish)");
      expect(pureCopyScript).toContain("worker.db.env");
      expect(pureCopyScript).not.toContain("app-proxy");

      for (const script of [appScript, hybridScript, pureCopyScript]) {
        const res = spawnSync("sh", ["-n"], { input: `${script}\n`, encoding: "utf8" });
        expect(res.status, res.stderr).toBe(0);
      }
    },
  );
});

describe.skipIf(!shWorks())(
  "a copy server's rollback when the app server's start failed (077)",
  () => {
    const RUNNING = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
    const OLDER = `ghcr.io/acme/shop@sha256:${"9".repeat(64)}`;
    const BEFORE = "GREETING=hello-from-before";
    const NOW = "GREETING=hello-from-the-new-run";
    let work = "";
    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-copy-rollback-")).replaceAll("\\", "/");
      fakeBin(work, {
        // `ssh … deploy@host <command>` runs the command here, /srv mapped to $WORK/srv; `sh -s`
        // reads its script on stdin, as over SSH. A command holding SSH_FAIL_ON fails, as does a
        // `compose pull` with PULL_FAIL.
        ssh: [
          "#!/usr/bin/env bash",
          'while [[ "$1" != deploy@* ]]; do shift; done',
          "shift",
          'if [[ -n "${SSH_FAIL_ON:-}" && "$*" == *"$SSH_FAIL_ON"* ]]; then exit 255; fi',
          'if [[ "$1" == sh && "$2" == -s ]]; then shift 3; exec sh -s -- "$@"; fi',
          'cmd="$*"',
          'exec sh -c "${cmd//\\/srv\\//$WORK/srv/}"',
        ].join("\n"),
        scp: "#!/bin/sh\nexit 0",
        flock: "#!/bin/sh\nexit 0",
        docker: [
          "#!/bin/sh",
          'echo "docker $*" >> "$WORK/docker.log"',
          'if [ "$1" = login ]; then cat > /dev/null; fi',
          'if [ "$2" = pull ] && [ -n "${PULL_FAIL:-}" ]; then exit 1; fi',
        ].join("\n"),
      });
      mkdirSync(join(work, "srv", "apps", "shop"), { recursive: true });
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    const appFile = (name: string) => join(work, "srv", "apps", "shop", name);
    const read = (name: string) =>
      existsSync(appFile(name)) ? readFileSync(appFile(name), "utf8").trim() : undefined;
    const env = () => ({ WORK: work, OPSCREW_APPS_DIR: `${work}/srv/apps` });

    /** Runs the deploy step `name` of `plan` as GitHub Actions does, with `extra` in its env. */
    const runStep = (
      plan: ReturnType<typeof scaledPlan>,
      name: string,
      extra: Record<string, string>,
    ) => {
      const step = deploySteps(plan).find((s) => s.name === name);
      expect(step?.run, name).toBeDefined();
      const script = join(work, "step.sh");
      writeFileSync(script, step?.run ?? "");
      const res = spawnSync("bash", [script], {
        env: {
          ...process.env,
          ...env(),
          PATH: `${work}/bin:${process.env.PATH ?? ""}`,
          HOST: "203.0.113.11",
          IMAGE: RUNNING,
          GITHUB_ACTOR: "octocat",
          RUNNER_TEMP: `${work}/tmp`,
          REGISTRY_TOKEN: "registry-token-placeholder",
          GITHUB_RUN_ID: "4242",
          GITHUB_RUN_ATTEMPT: "1",
          ...extra,
        },
        encoding: "utf8",
      });
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    };
    const bytes = (name: string) =>
      existsSync(appFile(name)) ? readFileSync(appFile(name), "utf8") : undefined;
    /**
     * The rollback step after a step before the start failed, with the outcomes of the steps that
     * keep the values (`outcomes`, the others skipped). Every server is this one folder here.
     */
    const rollBack = (plan: ReturnType<typeof scaledPlan>, outcomes: Record<string, string>) => {
      mkdirSync(join(work, "tmp"), { recursive: true });
      return runStep(plan, "Roll back to the previous version", {
        STARTED: "skipped",
        UPLOAD: "skipped",
        VALUES_WEB_2: "skipped",
        VALUES_WORKER_1: "skipped",
        SERVER_HOST_WEB_2: "203.0.113.12",
        SERVER_HOST_WORKER_1: "203.0.113.11",
        ...outcomes,
      });
    };

    it("a pre-pull that fails after writing the values leaves them to the rollback step, which puts app.env back byte for byte (T7718)", () => {
      const plan = monitoredScaledPlan({ withWorkerCopy: true });
      const values = `${BEFORE}\r\nLAST=no-newline-at-the-end`;
      const name = "Prepare and pre-pull on copy server worker-1";
      const secret = copyServerEnvSecrets("worker-1").appEnv;
      for (const first of [false, true]) {
        rmSync(appFile("app.env"), { force: true });
        rmSync(appFile("mask.re"), { force: true });
        // A first deploy there has neither file yet.
        if (!first) {
          writeFileSync(appFile("app.env"), values);
          writeFileSync(appFile("mask.re"), "(hello-from-before)");
        }
        const failed = runStep(plan, name, { [secret]: NOW, PULL_FAIL: "1" });
        expect(failed.status).not.toBe(0);
        expect(read("app.env")).toBe(NOW);
        const back = rollBack(plan, { VALUES_WEB_2: "success", VALUES_WORKER_1: "failure" });
        expect(back.status).toBe(1);
        expect(back.output).toContain("the servers keep the version and the values they had");
        expect(bytes("app.env")).toBe(first ? undefined : values);
        // The new values stay masked too: masking more is safe.
        expect(bytes("mask.re")).toBe(
          first ? "(hello-from-the-new-run)" : "(hello-from-the-new-run|hello-from-before)",
        );
        expect(existsSync(appFile(".values.before"))).toBe(false);
      }

      // The same step that succeeds writes them as before.
      const written = runStep(plan, name, { [secret]: NOW });
      expect(written.status, written.output).toBe(0);
      expect(read("app.env")).toBe(NOW);
      expect(read("mask.re")).toBe("(hello-from-the-new-run)");
      // The kept copy (no app.env: a first deploy there, and the mask the rollback left) stays for
      // the rollback step until the start, with the run that kept it.
      expect(readdirSync(appFile(".values.before")).sort()).toEqual(["mask.re", "run"]);
      expect(readFileSync(appFile(".values.before/run"), "utf8")).toBe("4242.1\n");
    });

    it("a services step on a copy that fails after writing app.env leaves it to the rollback step, which puts it back (T7718)", () => {
      const plan = monitoredScaledPlan({ withHybridCache: true });
      const values = `${BEFORE}\r\nLAST=no-newline-at-the-end`;
      writeFileSync(appFile("app.env"), values);
      writeFileSync(appFile("mask.re"), "(hello-from-before)");
      const update = (failOn: string) =>
        runStep(plan, "Update the services on the server web-2", {
          [copyServerEnvSecrets("web-2").appEnv]: NOW,
          RUNNING,
          MODE: "deploy",
          SSH_FAIL_ON: failOn,
        });
      // While its files are on their way, nothing the copy uses changes (#789).
      const stopped = update("cat > /srv/apps/shop/.upload/mask.re");
      expect(stopped.status).not.toBe(0);
      expect(stopped.output).toContain("The version that runs there keeps its files as they were.");
      expect(bytes("app.env")).toBe(values);
      expect(bytes("mask.re")).toBe("(hello-from-before)");
      expect(bytes("app.env.previous")).toBeUndefined();
      // Then they are in place, and its services' script fails.
      const failed = update("sh -s -- ghcr.io");
      expect(failed.status).not.toBe(0);
      expect(bytes("app.env.previous"), failed.output).toBe(values);
      expect(read("app.env")).toBe(NOW);
      const back = rollBack(plan, { VALUES_WEB_2: "failure" });
      expect(back.status).toBe(1);
      expect(bytes("app.env")).toBe(values);
      expect(bytes("mask.re")).toBe("(hello-from-the-new-run|hello-from-before)");
      expect(existsSync(appFile(".values.before"))).toBe(false);
    });

    it("puts the copy's values back and leaves it on the image it runs, after an earlier deploy finished there", () => {
      for (const monitored of [false, true]) {
        const plan = monitored
          ? monitoredScaledPlan({ withWorkerCopy: true })
          : scaledPlan({ withWorkerCopy: true });
        // What the last deploy, which finished, left on worker-1.
        rmSync(join(work, "docker.log"), { force: true });
        writeFileSync(appFile(".env"), `APP_IMAGE=${RUNNING}\n`);
        writeFileSync(appFile(".env.previous"), `APP_IMAGE=${OLDER}\n`);
        writeFileSync(appFile("app.env"), `${BEFORE}\n`);
        writeFileSync(appFile(".start.switched"), "");
        // This run's step on worker-1 before the app's start: the new values of a rollout of them.
        const step = deploySteps(plan).find(
          (s) => s.name === "Prepare and pre-pull on copy server worker-1",
        );
        const script = join(work, "prepull.sh");
        writeFileSync(script, step?.run ?? "");
        const prepull = spawnSync("bash", [script], {
          env: {
            ...process.env,
            ...env(),
            PATH: `${work}/bin:${process.env.PATH ?? ""}`,
            HOST: "203.0.113.11",
            IMAGE: RUNNING,
            GITHUB_ACTOR: "octocat",
            RUNNER_TEMP: `${work}/tmp`,
            REGISTRY_TOKEN: "registry-token-placeholder",
            GITHUB_RUN_ID: "4242",
            GITHUB_RUN_ATTEMPT: "1",
            [copyServerEnvSecrets("worker-1").appEnv]: NOW,
          },
          encoding: "utf8",
        });
        expect(prepull.status, `${prepull.stdout}${prepull.stderr}`).toBe(0);
        expect(read("app.env")).toBe(NOW);
        if (monitored) expect(read("mask.re")).toBe("(hello-from-the-new-run)");

        // The app server's start failed, so the copy's deploy step never ran.
        const rollback = runSh(copyServerRollbackCommands(plan, "worker-1"), [RUNNING], env());
        expect(rollback.stdout, rollback.output).toBe("unchanged");
        expect(read(".env")).toBe(`APP_IMAGE=${RUNNING}`);
        expect(read(".env.previous")).toBe(`APP_IMAGE=${OLDER}`);
        expect(read("app.env")).toBe(BEFORE);
        if (monitored) expect(read("mask.re")).toBe("(hello-from-before)");
        expect(readFileSync(join(work, "docker.log"), "utf8")).not.toContain("compose up");
      }
    });

    it("with monitoring, a copy that runs a service masks that service's values again beside the app's", () => {
      const plan = monitoredScaledPlan({ withHybridCache: true });
      // What this run's step on web-2 left before the app's start failed: the new values beside
      // the ones before them, and the cache's settings, which web-2 runs.
      writeFileSync(appFile(".env"), `APP_IMAGE=${RUNNING}\n`);
      writeFileSync(appFile("app.env.previous"), `${BEFORE}\n`);
      writeFileSync(appFile("app.env"), `${NOW}\n`);
      writeFileSync(appFile("cache.env"), "CACHE_SETTING=kept-by-the-cache-env\n");

      const rollback = runSh(copyServerRollbackCommands(plan, "web-2"), [RUNNING], env());
      expect(rollback.stdout, rollback.output).toBe("unchanged");
      expect(read("app.env")).toBe(BEFORE);
      expect(read("mask.re")).toBe("(kept-by-the-cache-env|hello-from-before)");
    });
  },
);

describe.skipIf(!shWorks())(
  "the values a step before the start kept, on several copy servers (077, T7718)",
  () => {
    const RUNNING = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
    const HOSTS = {
      "web-2": "203.0.113.12",
      "web-3": "203.0.113.13",
      "worker-1": "203.0.113.14",
    } as const;
    type Server = keyof typeof HOSTS;
    const BEFORE = { "web-2": "GREETING=web-2-before\r\nLAST=x", "web-3": "GREETING=web-3-before" };
    const MASK = { "web-2": "(web-2-before)", "web-3": "(web-3-before)" };
    const NOW = "GREETING=hello-from-the-new-run";
    /** The rollback step's message once it put this run's values back before the start. */
    const PUT_BACK =
      "::error::The deploy stopped before the new version started; the servers keep the version and the values they had.";
    let work = "";

    /** web-2 and web-3, two web copies with no services, with monitoring (so a mask.re). */
    function twoCopies() {
      const base = monitoredScaledPlan();
      const web3 = { ...(base.servers?.[0] ?? {}), name: "web-3" };
      return DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, servers: ["web-2", "web-3"] },
        servers: [...(base.servers ?? []), web3],
        network: {
          ...base.network,
          members: [
            ...(base.network?.members ?? []),
            { name: "web-3", address: "10.200.0.3", port: 51820, publicKey: WG_KEY(3) },
          ],
        },
      });
    }

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-kept-values-")).replaceAll("\\", "/");
      fakeBin(work, {
        // `ssh … deploy@<host> …` runs here in $WORK/hosts/<host>, /srv mapped there, a script on
        // stdin (`sh -s`) included.
        ssh: [
          "#!/usr/bin/env bash",
          'while [[ "$1" != deploy@* ]]; do shift; done',
          'root="$WORK/hosts/${1#deploy@}"',
          "shift",
          'export OPSCREW_APPS_DIR="$root/srv/apps"',
          'if [[ "$1" == sh && "$2" == -s ]]; then',
          "  shift 3",
          '  script="$(cat)"',
          '  printf "%s\\n" "${script//\\/srv\\//$root/srv/}" | sh -s -- "$@"',
          "  exit",
          "fi",
          'cmd="$*"',
          'exec sh -c "${cmd//\\/srv\\//$root/srv/}"',
        ].join("\n"),
        scp: "#!/bin/sh\nexit 0",
        flock: "#!/bin/sh\nexit 0",
        docker: [
          "#!/bin/sh",
          'if [ "$1" = login ]; then cat > /dev/null; fi',
          'if [ "$2" = pull ] && [ -n "${PULL_FAIL:-}" ]; then exit 1; fi',
          // Services publish their ports on web-2's private address, which only web-2 checks.
          'if [ "$2" = port ]; then echo "10.200.0.2:$4"; fi',
        ].join("\n"),
      });
      mkdirSync(join(work, "tmp"), { recursive: true });
      for (const host of [...Object.values(HOSTS), "203.0.113.10"]) {
        mkdirSync(join(work, "hosts", host, "srv", "apps", "shop"), { recursive: true });
      }
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    const onHost = (server: Server, name: string) =>
      join(work, "hosts", HOSTS[server], "srv", "apps", "shop", name);
    const bytes = (server: Server, name: string) =>
      existsSync(onHost(server, name)) ? readFileSync(onHost(server, name), "utf8") : undefined;
    const runStep = (step: Step | undefined, extra: Record<string, string>) => {
      expect(step?.run).toBeDefined();
      const script = join(work, "step.sh");
      writeFileSync(script, step?.run ?? "");
      const res = spawnSync("bash", [script], {
        env: {
          ...process.env,
          WORK: work,
          PATH: `${work}/bin:${process.env.PATH ?? ""}`,
          HOST: "203.0.113.10",
          SERVER_HOST_WEB_2: HOSTS["web-2"],
          SERVER_HOST_WEB_3: HOSTS["web-3"],
          SERVER_HOST_WORKER_1: HOSTS["worker-1"],
          IMAGE: RUNNING,
          RUNNING,
          MODE: "deploy",
          GITHUB_ACTOR: "octocat",
          RUNNER_TEMP: `${work}/tmp`,
          REGISTRY_TOKEN: "registry-token-placeholder",
          GITHUB_RUN_ID: "4242",
          GITHUB_RUN_ATTEMPT: "1",
          ...extra,
        },
        encoding: "utf8",
      });
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    };
    /** The step `name` of `steps`, on `server`, with its new app.env. */
    const onServer = (
      steps: Step[],
      name: string,
      server: Server,
      extra: Record<string, string> = {},
    ) =>
      runStep(
        steps.find((s) => s.name === name),
        { HOST: HOSTS[server], [copyServerEnvSecrets(server).appEnv]: NOW, ...extra },
      );
    /**
     * The rollback step after a step before the start failed, with the outcomes of the steps that
     * keep the values (`outcomes`, the others skipped).
     */
    const rollBack = (steps: Step[], outcomes: Record<string, string>) =>
      runStep(
        steps.find((s) => s.name === "Roll back to the previous version"),
        {
          STARTED: "skipped",
          UPLOAD: "skipped",
          VALUES_WEB_2: "skipped",
          VALUES_WEB_3: "skipped",
          VALUES_WORKER_1: "skipped",
          ...outcomes,
        },
      );
    /** The outcomes of the pre-pulls of {@link prepullBoth}. */
    const BOTH = { VALUES_WEB_2: "success", VALUES_WEB_3: "failure" };
    /** web-2's pre-pull succeeds, web-3's fails at the pull, after writing the new values. */
    const prepullBoth = (plan: ReturnType<typeof twoCopies>) => {
      for (const server of ["web-2", "web-3"] as const) {
        writeFileSync(onHost(server, "app.env"), BEFORE[server]);
        writeFileSync(onHost(server, "mask.re"), MASK[server]);
      }
      const steps = deploySteps(plan);
      const prepull = (server: Server, extra: Record<string, string> = {}) =>
        onServer(steps, `Prepare and pre-pull on copy server ${server}`, server, extra);
      const web2 = prepull("web-2");
      expect(web2.status, web2.output).toBe(0);
      expect(bytes("web-2", "app.env")).toBe(`${NOW}\n`);
      expect(prepull("web-3", { PULL_FAIL: "1" }).status).not.toBe(0);
      expect(bytes("web-3", "app.env")).toBe(`${NOW}\n`);
      return steps;
    };

    it("when a later step fails before the start, the rollback step puts web-2's values back too", () => {
      const plan = twoCopies();
      const steps = prepullBoth(plan);
      const rollback = steps.find((s) => s.name === "Roll back to the previous version");
      expect(rollback?.if).toContain("steps.start.outcome == 'skipped'");
      expect(rollback?.env).toMatchObject({
        UPLOAD: "${{ steps.upload.outcome }}",
        VALUES_WEB_2: "${{ steps.values_web_2.outcome }}",
        VALUES_WEB_3: "${{ steps.values_web_3.outcome }}",
      });
      expect(steps.find((s) => s.id === "values_web_2")?.name).toBe(
        "Prepare and pre-pull on copy server web-2",
      );
      const back = rollBack(steps, BOTH);
      expect(back.status).toBe(1);
      expect(back.output).toBe(`${PUT_BACK}\n`);
      for (const server of ["web-2", "web-3"] as const) {
        expect(bytes(server, "app.env")).toBe(BEFORE[server]);
        expect(bytes(server, "mask.re")).toBe(
          `(hello-from-the-new-run|${MASK[server].slice(1, -1)})`,
        );
        expect(existsSync(onHost(server, ".values.before"))).toBe(false);
      }
    });

    it("a later run that fails before its start leaves the values an earlier run kept alone", () => {
      const plan = twoCopies();
      const steps = prepullBoth(plan);
      // Another run, and a retry of the same run, whose pre-pull on web-2 failed before it kept
      // anything there.
      const later: Record<string, string>[] = [
        { GITHUB_RUN_ID: "4243" },
        { GITHUB_RUN_ATTEMPT: "2" },
      ];
      for (const other of later) {
        const back = rollBack(steps, { VALUES_WEB_2: "failure", ...other });
        expect(back.status).toBe(1);
        expect(back.output).toBe(
          "::warning::The values kept on the copy server web-2 (.values.before) are not this run's, so OpsCrew left app.env and mask.re there as they are.\n",
        );
        expect(bytes("web-2", "app.env")).toBe(`${NOW}\n`);
        expect(existsSync(onHost("web-2", ".values.before"))).toBe(true);
      }
      // The run that kept them puts them back.
      const same = rollBack(steps, BOTH);
      expect(same.status).toBe(1);
      expect(same.output).toBe(`${PUT_BACK}\n`);
      expect(bytes("web-2", "app.env")).toBe(BEFORE["web-2"]);
      expect(existsSync(onHost("web-2", ".values.before"))).toBe(false);
    });

    it("puts back the values of a copy whose services already run this run's values, masking both", () => {
      const plan = monitoredScaledPlan({ withHybridCache: true, withWorkerCopy: true });
      const cache = "CACHE_SETTING=cache-value-of-the-new-run";
      writeFileSync(onHost("web-2", "app.env"), BEFORE["web-2"]);
      writeFileSync(onHost("web-2", "mask.re"), MASK["web-2"]);
      writeFileSync(onHost("worker-1", "app.env"), "GREETING=worker-1-before");
      writeFileSync(onHost("worker-1", "mask.re"), "(worker-1-before)");
      const steps = deploySteps(plan);
      // web-2's services step writes the copy's values and starts its cache on the new ones.
      const services = onServer(steps, "Update the services on the server web-2", "web-2", {
        [serviceEnvSecret("cache")]: cache,
      });
      expect(services.status, services.output).toBe(0);
      expect(bytes("web-2", "cache.env")).toBe(`${cache}\n`);
      expect(bytes("web-2", "mask.re")).toBe("(cache-value-of-the-new-run|hello-from-the-new-run)");
      const pull = onServer(steps, "Prepare and pre-pull on copy server web-2", "web-2");
      expect(pull.status, pull.output).toBe(0);
      // A later pre-pull fails.
      const worker = "Prepare and pre-pull on copy server worker-1";
      expect(onServer(steps, worker, "worker-1", { PULL_FAIL: "1" }).status).not.toBe(0);

      const back = rollBack(steps, { VALUES_WEB_2: "success", VALUES_WORKER_1: "failure" });
      expect(back.status).toBe(1);
      expect(back.output).toBe(`${PUT_BACK}\n`);
      // The app on web-2 still runs the values before: they are back, byte for byte.
      expect(bytes("web-2", "app.env")).toBe(BEFORE["web-2"]);
      expect(bytes("web-2", "cache.env")).toBe(`${cache}\n`);
      // Its cache runs the new ones: the mask matches both.
      const mask = bytes("web-2", "mask.re") ?? "";
      expect(mask).toBe("(cache-value-of-the-new-run|hello-from-the-new-run|web-2-before)");
      for (const value of [
        "web-2-before",
        "cache-value-of-the-new-run",
        "hello-from-the-new-run",
      ]) {
        expect(`a log line with ${value} in it`.replace(new RegExp(mask, "g"), "****")).toBe(
          "a log line with **** in it",
        );
      }
      expect(bytes("worker-1", "app.env")).toBe("GREETING=worker-1-before");
      for (const server of ["web-2", "worker-1"] as const) {
        expect(existsSync(onHost(server, ".values.before"))).toBe(false);
      }
    });

    it("keeps the kept copy when putting app.env back fails, and puts it back on the next try", () => {
      const plan = twoCopies();
      const steps = prepullBoth(plan);
      fakeBin(work, {
        // A cp whose arguments hold CP_FAIL fails; any other is the system's.
        cp: [
          "#!/bin/sh",
          'case "$*" in *"${CP_FAIL:-cp never fails}"*) echo "cp: cannot write" >&2; exit 1 ;; esac',
          'command -p cp "$@"',
        ].join("\n"),
        // With PUT_FAIL, app.env's text goes neither into the file nor in its place.
        ...Object.fromEntries(
          ["dd", "mv"].map((name) => [
            name,
            [
              "#!/bin/sh",
              `case "$*" in *.values.before/app.env*) if [ -n "\${PUT_FAIL:-}" ]; then echo "${name}: cannot write" >&2; exit 1; fi ;; esac`,
              `command -p ${name} "$@"`,
            ].join("\n"),
          ]),
        ),
      });
      const failed = rollBack(steps, { ...BOTH, PUT_FAIL: "1" });
      expect(failed.status).toBe(1);
      expect(failed.output).toContain(
        "::error::The deploy stopped before the new version started, and OpsCrew could not put back the values the app runs with (app.env and mask.re) on every server where this run wrote them. Run the deploy again.",
      );
      for (const server of ["web-2", "web-3"] as const) {
        expect(bytes(server, "app.env")).toBe(`${NOW}\n`);
        expect(bytes(server, ".values.before/app.env")).toBe(BEFORE[server]);
        expect(bytes(server, ".values.before/mask.re")).toBe(MASK[server]);
        expect(bytes(server, ".values.before/run")).toBe("4242.1\n");
      }
      const again = rollBack(steps, BOTH);
      expect(again.output).toBe(`${PUT_BACK}\n`);
      for (const server of ["web-2", "web-3"] as const) {
        expect(bytes(server, "app.env")).toBe(BEFORE[server]);
      }

      // A copy that fails while it is kept gets no run, so no rollback puts it back.
      const keep = onServer(steps, "Prepare and pre-pull on copy server web-2", "web-2", {
        CP_FAIL: "shop/mask.re",
      });
      expect(keep.status).not.toBe(0);
      expect(bytes("web-2", ".values.before/app.env")).toBe(BEFORE["web-2"]);
      expect(existsSync(onHost("web-2", ".values.before/run"))).toBe(false);
      expect(bytes("web-2", "app.env")).toBe(BEFORE["web-2"]);
    });
  },
);
