// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose and shell syntax in expected contents, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { fakeBin, runSh, shWorks, write } from "../workflow/__fixtures__/sh";
import { renderWorkflow, renderWorkflowFiles } from "../workflow/index";
import {
  canaryRollbackCommands,
  copyServerSwitchCommands,
  switchCommands,
} from "../workflow/switch";
import { renderCompose, renderServerCompose } from "./index";

const withCanary = (plan: ReturnType<typeof testPlan>) =>
  DeployPlanSchema.parse({ ...plan, scaling: { canary: { enabled: true } } });

const WORKFLOW_CTX = {
  opscrewVersion: "0.1.0",
  github: { owner: "acme", repo: "shop" },
  deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForCanaryWorkflow",
};

describe("canary Compose service profile (058)", () => {
  it("omits the canary service by default when scaling.canary.enabled is not set", () => {
    const doc = parse(renderCompose(testPlan({ domain: "shop.example.com" })).content) as {
      services: Record<string, unknown>;
    };
    expect(doc.services.canary).toBeUndefined();
  });

  it("renders a canary service under profiles: [canary] when scaling.canary.enabled is true", () => {
    const base = testPlan({ domain: "shop.example.com", postgres: true });
    const plan = DeployPlanSchema.parse({
      ...base,
      scaling: { canary: { enabled: true } },
      app: {
        ...base.app,
        port: 4000,
        memoryMb: 512,
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "test",
          runtime: { language: "node", version: "24" },
          probe: "node",
        },
      },
      storage: { files: { dir: "uploads" } },
    });
    const doc = parse(renderCompose(plan).content) as {
      services: Record<string, Record<string, unknown>>;
    };
    const { app, canary } = doc.services;
    expect(canary).toBeDefined();
    expect(canary?.profiles).toEqual(["canary"]);
    expect(canary?.image).toBe(
      "${CANARY_IMAGE:-${APP_IMAGE:?APP_IMAGE is not set; deploy with the OpsCrew workflow}}",
    );
    expect(canary?.restart).toBe("unless-stopped");
    expect(canary?.env_file).toEqual(app?.env_file);
    expect(canary?.environment).toEqual(app?.environment);
    expect(canary?.volumes).toEqual(app?.volumes);
    expect(canary?.mem_limit).toBe(app?.mem_limit);
    expect(canary?.memswap_limit).toBe(app?.memswap_limit);
    expect(canary?.cap_drop).toEqual(["ALL"]);
    expect(canary?.security_opt).toEqual(["no-new-privileges:true"]);
    expect(canary?.networks).toEqual(["internal"]);
    expect(canary?.depends_on).toEqual(app?.depends_on);
  });

  it("omits the canary service on localhost Compose files and refuses scaling.canary on localhost", () => {
    expect(
      DeployPlanSchema.safeParse({
        ...localhostPlan(),
        scaling: { canary: { enabled: true } },
      }).success,
    ).toBe(false);
    const localDoc = parse(renderCompose(localhostPlan()).content) as {
      services: Record<string, unknown>;
    };
    expect(localDoc.services.canary).toBeUndefined();
  });

  it("renders the canary service on web copy servers (not service-only) when scaling.canary.enabled is true", () => {
    const base = testPlan({ domain: "shop.example.com" });
    const key = (n: number) => `${String(n).repeat(42)}A=`;
    const plan = DeployPlanSchema.parse({
      ...base,
      scaling: { canary: { enabled: true } },
      app: { ...base.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
        {
          name: "db-1",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      services: base.services.map((s) => ({ ...s, server: "db-1" })),
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: key(1) },
          { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key(2) },
          { name: "db-1", address: "10.200.4.3", port: 51820, publicKey: key(3) },
        ],
      },
    });
    const web2 = parse(renderServerCompose(plan, "web-2").content) as {
      services: Record<string, Record<string, unknown>>;
    };
    expect(web2.services.canary?.profiles).toEqual(["canary"]);
    expect(web2.services.canary?.image).toContain("CANARY_IMAGE");
    expect(web2.services.canary?.env_file).toEqual(["app.env"]);

    const db1 = parse(renderServerCompose(plan, "db-1").content) as {
      services: Record<string, unknown>;
    };
    expect(db1.services.canary).toBeUndefined();
  });
});

describe("deploy workflow canary mode and active-rollout guard (058)", () => {
  const plainPlan = testPlan({ domain: "shop.example.com" });
  const plan = withCanary(plainPlan);

  it("omits canary workflow inputs and guard when scaling.canary.enabled is not set", () => {
    const workflow = renderWorkflow(plainPlan, WORKFLOW_CTX).content;
    expect(workflow).not.toContain("canary_percent");
    expect(workflow).not.toContain("opscrew canary promote");
    expect(switchCommands(plainPlan, []).join("\n")).not.toContain("opscrew canary promote");
  });

  it("renders canary dispatch inputs, skips after-deploy labeling, and cleans up partial starts when enabled", () => {
    const key = (n: number) => `${String(n).repeat(42)}A=`;
    const scaled = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, servers: ["web-2"] },
      servers: [
        {
          name: "web-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cpx22",
            backups: false,
          },
        },
      ],
      network: {
        range: "10.200.4.0/24",
        members: [
          { name: "app", address: "10.200.4.1", port: 51820, publicKey: key(1) },
          { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key(2) },
        ],
      },
    });
    // A rollback script longer than GitHub allows inline has its own file.
    const workflow = renderWorkflowFiles(scaled, WORKFLOW_CTX)
      .map((file) => file.content)
      .join("\n");
    expect(workflow).toContain("canary_percent:");
    expect(workflow).toContain("inputs.mode == 'canary'");
    expect(workflow).toContain("inputs.mode != 'canary'");
    expect(workflow).toContain('if [[ "$MODE" == canary ]]; then');
    expect(workflow).toContain('copy_server_sh web-2 < "$RUNNER_TEMP/canary-rollback.sh"');
    expect(switchCommands(plan, [], undefined, { preview: true }).join("\n")).not.toContain(
      "opscrew canary promote",
    );
  });

  it("checks rollback approval before checking active canary rollout", () => {
    const withDb = withCanary(testPlan({ domain: "shop.example.com", postgres: true }));
    const script = switchCommands(withDb, []).join("\n");
    const approvalPos = script.indexOf(".rollback-database");
    const rolloutPos = script.indexOf("kamal-proxy list --json");
    expect(approvalPos).toBeGreaterThan(-1);
    expect(rolloutPos).toBeGreaterThan(approvalPos);
  });

  it.skipIf(!shWorks())(
    "refuses deploys when kamal-proxy list --json reports an active rollout and executes MODE=canary end-to-end",
    () => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-canary-guard-"));
      try {
        const apps = join(work, "apps");
        const edge = join(work, "edge");
        const appDirPath = join(apps, "shop");
        write(join(appDirPath, ".keep"), "");
        write(join(edge, ".keep"), "");
        const withRelease = DeployPlanSchema.parse({
          ...plan,
          app: { ...plan.app, releaseCommand: "node migrate.js" },
        });
        const lines = switchCommands(withRelease, []);
        const script = lines.join("\n");
        const syntax = spawnSync("sh", ["-n"], { input: `${script}\n`, encoding: "utf8" });
        expect(syntax.status, syntax.stderr).toBe(0);

        const cleanupSyntax = spawnSync("sh", ["-n"], {
          input: `${canaryRollbackCommands(withRelease).join("\n")}\n`,
          encoding: "utf8",
        });
        expect(cleanupSyntax.status, cleanupSyntax.stderr).toBe(0);

        const listFile = join(work, "kamal-list.json");
        const logFile = join(work, "docker.log");
        const failDeployFlag = join(work, "fail-rollout-deploy");
        const failListFlag = join(work, "fail-list");
        const failPsFlag = join(work, "fail-ps");
        const canaryStaysFlag = join(work, "canary-stays");
        const posixListFile = listFile.replaceAll("\\", "/");
        const posixLogFile = logFile.replaceAll("\\", "/");
        const posixFailDeploy = failDeployFlag.replaceAll("\\", "/");
        const posixFailList = failListFlag.replaceAll("\\", "/");
        const posixFailPs = failPsFlag.replaceAll("\\", "/");
        const posixCanaryStays = canaryStaysFlag.replaceAll("\\", "/");
        fakeBin(work, {
          docker: [
            "#!/bin/sh",
            `printf '%s\\n' "$*" >> '${posixLogFile}'`,
            // A Docker that can't answer: neither Compose nor docker ps lists the proxy.
            `if [ -f '${posixFailPs}' ] && { [ "$1" = ps ] || [ "$2" = ps ]; }; then exit 1; fi`,
            'if [ "$1" = "ps" ]; then',
            '  case "$*" in *label=com.docker.compose.project=shop*label=com.docker.compose.service=app-proxy*) echo cid-proxy ;; esac',
            // A canary that `docker compose rm` could not remove.
            `  case "$*" in *label=com.docker.compose.project=shop*label=com.docker.compose.service=canary*label=com.docker.compose.oneoff=False*) if [ -f '${posixCanaryStays}' ]; then echo cid-canary; fi ;; esac`,
            "  exit 0",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "ps" ] && [ "$3" = "-q" ] && [ "$4" = "app-proxy" ]; then',
            "  echo cid-proxy",
            "  exit 0",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "exec" ] && [ "$6" = "list" ]; then',
            `  if [ -f '${posixFailList}' ]; then exit 1; fi`,
            `  cat '${posixListFile}'`,
            "  exit 0",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "exec" ] && [ "$6" = "rollout" ] && [ "$7" = "deploy" ]; then',
            `  if [ -f '${posixFailDeploy}' ]; then exit 1; fi`,
            "  exit 0",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "pull" ]; then',
            '  echo "REACHED_PULL"',
            "  exit 99",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "--profile" ] && [ "$4" = "ps" ] && [ "$5" = "-q" ]; then',
            "  echo cid-canary",
            "  exit 0",
            "fi",
            'if [ "$1" = "inspect" ]; then',
            "  echo '/shop-canary-1'",
            "  exit 0",
            "fi",
            'if [ "$1" = "compose" ] && [ "$2" = "run" ]; then',
            '  echo "migration-ran"',
            "  exit 0",
            "fi",
            "exit 0",
          ].join("\n"),
          flock: "#!/bin/sh\nexit 0",
        });

        const digest =
          "ghcr.io/acme/shop@sha256:0000000000000000000000000000000000000000000000000000000000000001";
        const runArgs = (payload: unknown, args: string[]) => {
          write(listFile, JSON.stringify(payload, null, 2));
          write(logFile, "");
          return runSh(lines, args, {
            WORK: work.replaceAll("\\", "/"),
            OPSCREW_APPS_DIR: apps.replaceAll("\\", "/"),
            OPSCREW_EDGE_DIR: edge.replaceAll("\\", "/"),
          });
        };

        const emptyRollout = {
          shop: {
            targets: ["shop-app-1:3000"],
            rollout: { enabled: false, percentage: 0, targets: [] },
          },
        };

        // 1. Active rollout -> refused before pull.
        const enabled = runArgs(
          {
            shop: {
              targets: ["shop-app-1:3000"],
              rollout: { enabled: true, percentage: 10, targets: ["shop-canary-1:3000"] },
            },
          },
          [digest],
        );
        expect(enabled.status, enabled.output).toBe(1);
        expect(enabled.stdout, enabled.output).toContain("opscrew canary promote");
        expect(enabled.stdout).not.toContain("REACHED_PULL");

        // 2. Normal deploy with empty rollout -> reaches pull.
        const clean = runArgs(emptyRollout, [digest]);
        expect(clean.status, clean.output).toBe(99);
        expect(clean.stdout, clean.output).toContain("REACHED_PULL");

        // 3. MODE=canary with .snapshots/.held -> refused before pull.
        write(join(appDirPath, ".snapshots", ".held"), "restore");
        const held = runArgs(emptyRollout, [digest, "canary", "10"]);
        expect(held.status, held.output).toBe(1);
        expect(readFileSync(logFile, "utf8")).not.toContain("pull canary");
        rmSync(join(appDirPath, ".snapshots"), { recursive: true, force: true });

        // 4. MODE=canary with clean rollout -> pulls canary, runs release into release.log, starts canary, sets 10%, enables rollout, logs out.
        // An earlier canary's promotion says nothing of this one (#611, finding 3).
        write(join(appDirPath, ".canary.promoted"), "image=x\n");
        const started = runArgs(emptyRollout, [digest, "canary", "10"]);
        expect(existsSync(join(appDirPath, ".canary.promoted"))).toBe(false);
        expect(started.status, started.output).toBe(0);
        const calls = readFileSync(logFile, "utf8");
        expect(calls).toContain("compose --profile canary pull canary");
        expect(calls).toContain("compose run --rm --no-deps -T release");
        expect(calls).toContain("compose --profile canary up -d --no-deps --force-recreate canary");
        expect(calls).toContain(
          "compose exec -T app-proxy kamal-proxy rollout deploy shop --target shop-canary-1:3000 --drain-timeout 30s",
        );
        expect(calls).toContain(
          "compose exec -T app-proxy kamal-proxy rollout set shop --percent 10",
        );
        expect(calls).toContain("compose exec -T app-proxy kamal-proxy rollout enable shop");
        expect(calls).toContain("logout ghcr.io");
        expect(readFileSync(join(appDirPath, "release.log"), "utf8")).toContain("migration-ran");
        expect(readFileSync(join(appDirPath, ".start.outcome"), "utf8").trim()).toBe("finished");

        // 4b. After a successful canary start, canaryRollbackCommands sees `finished` (not `canary`)
        // and prints `unchanged`, leaving the running canary untouched even if a later dispatch fails early.
        write(logFile, "");
        const afterSuccessCleanup = runSh(canaryRollbackCommands(withRelease), [], {
          WORK: work.replaceAll("\\", "/"),
          OPSCREW_APPS_DIR: apps.replaceAll("\\", "/"),
          OPSCREW_EDGE_DIR: edge.replaceAll("\\", "/"),
        });
        expect(afterSuccessCleanup.status, afterSuccessCleanup.output).toBe(0);
        expect(afterSuccessCleanup.stdout.trim()).toBe("unchanged");
        const afterSuccessCalls = readFileSync(logFile, "utf8");
        expect(afterSuccessCalls).not.toContain("rollout disable");
        expect(afterSuccessCalls).not.toContain("rollout remove");
        expect(afterSuccessCalls).not.toContain("rm -sf canary");

        // 5. MODE=canary when rollout deploy fails -> cleans up canary container and leaves exit 1.
        write(failDeployFlag, "1");
        const failed = runArgs(emptyRollout, [digest, "canary", "10"]);
        expect(failed.status, failed.output).toBe(1);
        const failCalls = readFileSync(logFile, "utf8");
        expect(failCalls).toContain("compose --profile canary rm -sf canary");
        expect(failCalls).toContain("logout ghcr.io");
        expect(failed.stdout).toContain(
          "so OpsCrew removed it and left production traffic unchanged",
        );

        // 5a. The container can't be removed: the start says what is left, never that it is gone.
        write(canaryStaysFlag, "1");
        const stays = runArgs(emptyRollout, [digest, "canary", "10"]);
        expect(stays.status, stays.output).toBe(1);
        expect(stays.stdout).toContain("did not pass its health check");
        expect(stays.stdout).toContain("Left on this server: the canary container.");
        expect(stays.stdout).toContain("opscrew canary abort");
        expect(stays.stdout).not.toContain("OpsCrew removed it");
        rmSync(canaryStaysFlag, { force: true });
        rmSync(failDeployFlag, { force: true });

        // 5b. Partial start cleanup: `.start.outcome` has `canary` -> canaryRollbackCommands cleans up and prints `cleaned`.
        write(join(appDirPath, ".start.outcome"), "canary\n");
        write(logFile, "");
        const cleaned = runSh(canaryRollbackCommands(withRelease), [], {
          WORK: work.replaceAll("\\", "/"),
          OPSCREW_APPS_DIR: apps.replaceAll("\\", "/"),
          OPSCREW_EDGE_DIR: edge.replaceAll("\\", "/"),
        });
        expect(cleaned.status, cleaned.output).toBe(0);
        expect(cleaned.stdout.trim()).toBe("cleaned");
        const cleanCalls = readFileSync(logFile, "utf8");
        expect(cleanCalls).toContain("rollout disable shop");
        expect(cleanCalls).toContain("compose --profile canary rm -sf canary");

        // 5c. Active rollout at 10% (with leftover `.start.outcome = canary`), then a refused
        // MODE=canary start followed by canaryRollbackCommands -> active canary stays untouched!
        write(join(appDirPath, ".start.outcome"), "canary\n");
        const activeRollout = {
          shop: {
            targets: ["shop-app-1:3000"],
            rollout: { enabled: true, percentage: 10, targets: ["shop-canary-1:3000"] },
          },
        };
        const refusedStart = runArgs(activeRollout, [digest, "canary", "25"]);
        expect(refusedStart.status, refusedStart.output).toBe(1);
        expect(refusedStart.stdout, refusedStart.output).toContain("opscrew canary promote");
        expect(readFileSync(join(appDirPath, ".start.outcome"), "utf8").trim()).toBe("started");

        write(logFile, "");
        const skippedCleanup = runSh(canaryRollbackCommands(withRelease), [], {
          WORK: work.replaceAll("\\", "/"),
          OPSCREW_APPS_DIR: apps.replaceAll("\\", "/"),
          OPSCREW_EDGE_DIR: edge.replaceAll("\\", "/"),
        });
        expect(skippedCleanup.status, skippedCleanup.output).toBe(0);
        expect(skippedCleanup.stdout.trim()).toBe("unchanged");
        const untouchedCalls = readFileSync(logFile, "utf8");
        expect(untouchedCalls).not.toContain("rollout disable");
        expect(untouchedCalls).not.toContain("rollout remove");
        expect(untouchedCalls).not.toContain("rm -sf canary");

        // 5d. Fail closed: when app-proxy is running but `kamal-proxy list --json` fails, deploy is refused.
        write(failListFlag, "1");
        const failClosed = runArgs(emptyRollout, [digest]);
        expect(failClosed.status, failClosed.output).toBe(1);
        expect(failClosed.stdout, failClosed.output).toContain("could not read kamal-proxy state");
        expect(failClosed.stdout).not.toContain("REACHED_PULL");
        rmSync(failListFlag, { force: true });

        // 5e. Docker can't say whether app-proxy runs: no deploy over a canary that may be active, and
        // no cleanup that leaves the split without its canary (#611, finding 1).
        write(failPsFlag, "1");
        for (const args of [[digest], [digest, "canary", "10"]]) {
          const unknown = runArgs(emptyRollout, args);
          expect(unknown.status, unknown.output).toBe(1);
          expect(unknown.stdout, unknown.output).toContain("Docker could not say");
          expect(unknown.stdout).not.toContain("REACHED_PULL");
          expect(readFileSync(logFile, "utf8")).not.toContain("--force-recreate canary");
        }
        write(join(appDirPath, ".start.outcome"), "canary\n");
        write(logFile, "");
        const rollback = (payload: unknown) => {
          write(listFile, JSON.stringify(payload, null, 2));
          write(logFile, "");
          return runSh(canaryRollbackCommands(withRelease), [], {
            WORK: work.replaceAll("\\", "/"),
            OPSCREW_APPS_DIR: apps.replaceAll("\\", "/"),
            OPSCREW_EDGE_DIR: edge.replaceAll("\\", "/"),
          });
        };
        const outcome = () => readFileSync(join(appDirPath, ".start.outcome"), "utf8").trim();
        write(failListFlag, "1");
        const blind = rollback(emptyRollout);
        expect(blind.status, blind.output).toBe(0);
        expect(blind.stdout).toBe(
          "left: the canary container, and maybe its share of the visitors (kamal-proxy did not answer)",
        );
        expect(readFileSync(logFile, "utf8")).not.toContain("rm -sf canary");
        rmSync(failListFlag, { force: true });

        // 5f. Each part of the cleanup that fails is named, and the next cleanup tries again.
        const unsure = rollback(emptyRollout);
        expect(unsure.stdout, unsure.output).toBe(
          "left: maybe the canary container (Docker did not answer)",
        );
        rmSync(failPsFlag, { force: true });
        const split = rollback(activeRollout);
        expect(split.stdout, split.output).toBe(
          "left: the canary container and its share of the visitors",
        );
        // The visitors' share still goes to it.
        expect(readFileSync(logFile, "utf8")).not.toContain("rm -sf canary");
        write(canaryStaysFlag, "1");
        const container = rollback(emptyRollout);
        expect(container.stdout, container.output).toBe("left: the canary container");
        expect(outcome()).toBe("canary");
        rmSync(canaryStaysFlag, { force: true });
        const second = rollback(emptyRollout);
        expect(second.stdout, second.output).toBe("cleaned");
        expect(existsSync(join(appDirPath, ".start.outcome"))).toBe(false);

        // 6. Copy server canary script syntax is valid sh.
        const key = (n: number) => `${String(n).repeat(42)}A=`;
        const scaled = DeployPlanSchema.parse({
          ...plan,
          app: { ...plan.app, servers: ["web-2"] },
          servers: [
            {
              name: "web-2",
              target: {
                provider: "hetzner",
                mode: "vps-compose",
                location: "nbg1",
                serverType: "cpx22",
                backups: false,
              },
            },
          ],
          network: {
            range: "10.200.4.0/24",
            members: [
              { name: "app", address: "10.200.4.1", port: 51820, publicKey: key(1) },
              { name: "web-2", address: "10.200.4.2", port: 51820, publicKey: key(2) },
            ],
          },
        });
        const copyScript = copyServerSwitchCommands(scaled, "web-2").join("\n");
        const copySyntax = spawnSync("sh", ["-n"], { input: `${copyScript}\n`, encoding: "utf8" });
        expect(copySyntax.status, copySyntax.stderr).toBe(0);
        expect(copyScript).toContain("opscrew canary promote");
        expect(copyScript).toContain('if [ "$MODE" = canary ]; then');
        expect(copyScript).toContain("rm -f .canary.promoted");
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!shWorks())(
    "says in the job what the cleanup left on the server, and that all is gone only when it is",
    () => {
      const work = mkdtempSync(join(tmpdir(), "opscrew-canary-job-")).replaceAll("\\", "/");
      try {
        const parsed = parse(workflowWithScripts(plan, testContext()).content) as {
          jobs: { deploy: { steps: { name?: string; run?: string }[] } };
        };
        const run = parsed.jobs.deploy.steps.find(
          (s) => s.name === "Roll back to the previous version",
        )?.run;
        write(`${work}/step.sh`, `export PATH="$(cd "$WORK/bin" && pwd):$PATH"\n${run}`);
        fakeBin(work, {
          ssh: '#!/bin/sh\ncat > /dev/null\ncat "$WORK/said"\nexit "$SSH_CODE"',
        });
        const job = (said: string, code = 0) => {
          write(`${work}/said`, said);
          const ran = spawnSync("bash", ["-e", `${work}/step.sh`], {
            env: {
              ...process.env,
              WORK: work,
              SSH_CODE: String(code),
              RUNNER_TEMP: work,
              HOST: "198.51.100.10",
              MODE: "canary",
              STARTED: "failure",
              UPLOAD: "success",
            },
            encoding: "utf8",
          });
          expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(1);
          return ran.stdout;
        };
        const gone = "OpsCrew removed the canary container and rollout split";
        for (const said of ["cleaned\n", "unchanged\n"]) {
          expect(job(said)).toContain(gone);
          expect(job(said)).not.toContain("canary abort");
        }
        for (const [said, code, why] of [
          ["left: the canary container\n", 0, "It left the canary container."],
          ["held\n", 0, "Another operation holds the app there"],
          ["", 255, "The cleanup did not run to its end there."],
        ] as const) {
          const output = job(said, code);
          expect(output).toContain(why);
          expect(output).toContain("on the app server");
          expect(output).toContain("`opscrew canary abort`");
          expect(output).not.toContain(gone);
        }
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  );
});
