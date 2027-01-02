// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Compose and shell syntax in expected contents, not JavaScript templates.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { localhostPlan } from "../edge/__fixtures__/localhost";
import { workflowWithScripts } from "../workflow/__fixtures__/deploy-scripts";
import { fakeBin, runSh, runShLost, shWorks, write } from "../workflow/__fixtures__/sh";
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

  it("omits canary workflow inputs and guard when scaling.canary.enabled is not set", () => {
    const workflow = renderWorkflow(plainPlan, WORKFLOW_CTX).content;
    expect(workflow).not.toContain("canary_percent");
    expect(workflow).not.toContain("opscrew canary promote");
    expect(switchCommands(plainPlan, []).join("\n")).not.toContain("opscrew canary promote");
  });

  it("renders canary dispatch inputs, skips after-deploy labeling, and cleans up partial starts when enabled", () => {
    // A rollback script longer than GitHub allows inline has its own file.
    const workflow = renderWorkflowFiles(scaled, WORKFLOW_CTX)
      .map((file) => file.content)
      .join("\n");
    expect(workflow).toContain("canary_percent:");
    expect(workflow).toContain("inputs.mode == 'canary'");
    expect(workflow).toContain("inputs.mode != 'canary'");
    expect(workflow).toContain('if [[ "$MODE" == canary ]]; then');
    const run = '"$GITHUB_RUN_ID.${GITHUB_RUN_ATTEMPT:-1}"';
    // ssh drops an empty word: the percent is 0 in a normal deploy.
    expect(workflow).toContain(`sh -s -- "$IMAGE" "$MODE" "\${CANARY_PERCENT:-0}" ${run} <`);
    expect(workflow).toContain(`sh -s -- ${run} < "$RUNNER_TEMP/canary-rollback.sh"`);
    expect(workflow).toContain(`copy_server_sh web-2 ${run} < "$RUNNER_TEMP/canary-rollback.sh"`);
    // A cancel between two servers fails no step, so a canary's run goes by the job alone.
    expect(workflow).toMatch(
      /if: \(failure\(\) \|\| cancelled\(\)\) && \(inputs\.mode == 'canary' \|\| /,
    );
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

  it("renders canary scripts that are valid sh", () => {
    const withRelease = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, releaseCommand: "node migrate.js" },
    });
    const copy = copyServerSwitchCommands(scaled, "web-2");
    for (const lines of [
      switchCommands(withRelease, []),
      canaryRollbackCommands(withRelease),
      copy,
    ]) {
      const syntax = spawnSync("sh", ["-n"], { input: `${lines.join("\n")}\n`, encoding: "utf8" });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
    expect(copy.join("\n")).toContain("opscrew canary promote");
    expect(copy.join("\n")).toContain('if [ "$MODE" = canary ]; then');
    expect(copy.join("\n")).toContain("rm -f .canary.promoted");
  });

  describe.skipIf(!shWorks())("on a server with a fake Docker", { timeout: 180_000 }, () => {
    const digest = `ghcr.io/acme/shop@sha256:${"0".repeat(63)}1`;
    /** The workflow run's id and attempt, as the job gives them to its scripts. */
    const RUN = "812.1";
    const start = [digest, "canary", "10", RUN];
    const withRelease = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, releaseCommand: "node migrate.js" },
    });
    const list = (rollout: object) => ({ shop: { targets: ["shop-app-1:3000"], rollout } });
    const emptyRollout = list({ enabled: false, percentage: 0, targets: [] });
    const activeRollout = list({ enabled: true, percentage: 10, targets: ["shop-canary-1:3000"] });

    let work = "";
    const appFile = (name: string) => join(work, "apps", "shop", name);
    const calls = () => readFileSync(join(work, "docker.log"), "utf8");
    /** What fails on the server: each is a file the fake Docker looks for. */
    const breaks = (...flags: ("rollout-deploy" | "list" | "ps" | "rm")[]) => {
      for (const flag of ["rollout-deploy", "list", "ps", "rm"]) {
        rmSync(join(work, `fail-${flag}`), { force: true });
      }
      for (const flag of flags) write(join(work, `fail-${flag}`), "1");
    };
    const env = () => ({
      WORK: work.replaceAll("\\", "/"),
      OPSCREW_APPS_DIR: join(work, "apps").replaceAll("\\", "/"),
      OPSCREW_EDGE_DIR: join(work, "edge").replaceAll("\\", "/"),
    });
    const run = (lines: readonly string[], payload: unknown, args: string[]) => {
      write(join(work, "kamal-list.json"), JSON.stringify(payload, null, 2));
      write(join(work, "docker.log"), "");
      return runSh(lines, args, env());
    };
    const deploy = (payload: unknown, args: string[]) =>
      run(switchCommands(withRelease, []), payload, args);
    const cleanUp = (payload: unknown, id: string = RUN) =>
      run(canaryRollbackCommands(withRelease), payload, [id]);
    const expectUntouched = () => {
      for (const change of ["rollout disable", "rollout remove", "rm -sf canary"]) {
        expect(calls()).not.toContain(change);
      }
    };

    beforeEach(() => {
      work = mkdtempSync(join(tmpdir(), "opscrew-canary-guard-"));
      write(appFile(".keep"), "");
      write(join(work, "edge", ".keep"), "");
      fakeBin(work, {
        docker: [
          "#!/bin/sh",
          `printf '%s\\n' "$*" >> '${work.replaceAll("\\", "/")}/docker.log'`,
          // A Docker that can't answer: neither Compose nor docker ps lists the proxy.
          `if [ -f '${work.replaceAll("\\", "/")}/fail-ps' ] && { [ "$1" = ps ] || [ "$2" = ps ]; }; then exit 1; fi`,
          'if [ "$1" = "ps" ]; then',
          '  case "$*" in *label=com.docker.compose.project=*label=com.docker.compose.service=app-proxy*) echo cid-proxy ;; esac',
          // A canary that `docker compose rm` could not remove.
          `  case "$*" in *label=com.docker.compose.project=*label=com.docker.compose.service=canary*label=com.docker.compose.oneoff=False*) if [ -f '${work.replaceAll("\\", "/")}/fail-rm' ]; then echo cid-canary; fi ;; esac`,
          "  exit 0",
          "fi",
          'if [ "$1" = "compose" ] && [ "$2" = "ps" ] && [ "$3" = "-q" ] && [ "$4" = "app-proxy" ]; then',
          "  echo cid-proxy",
          "  exit 0",
          "fi",
          'if [ "$1" = "compose" ] && [ "$2" = "exec" ] && [ "$6" = "list" ]; then',
          `  if [ -f '${work.replaceAll("\\", "/")}/fail-list' ]; then exit 1; fi`,
          `  cat '${work.replaceAll("\\", "/")}/kamal-list.json'`,
          "  exit 0",
          "fi",
          'if [ "$1" = "compose" ] && [ "$2" = "exec" ] && [ "$6" = "rollout" ] && [ "$7" = "deploy" ]; then',
          `  if [ -f '${work.replaceAll("\\", "/")}/fail-rollout-deploy' ]; then exit 1; fi`,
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
    });
    afterEach(() => rmSync(work, { recursive: true, force: true }));

    it("refuses a deploy before its pull while a rollout is active", () => {
      const refused = deploy(activeRollout, [digest]);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("opscrew canary promote");
      expect(refused.stdout).not.toContain("REACHED_PULL");
    });

    it("deploys while no rollout is active", () => {
      const reached = deploy(emptyRollout, [digest]);
      expect(reached.status, reached.output).toBe(99);
      expect(reached.stdout).toContain("REACHED_PULL");
    });

    it("looks at the app's own share only, whatever else its proxy serves (126)", () => {
      const other = { targets: ["127.0.0.1:8081"], rollout: { enabled: false, targets: [] } };
      const beside = (app: object) => ({
        "opscrew-balancer-check": other,
        ...app,
        "shop-admin-stats": other,
      });
      const reached = deploy(beside(emptyRollout), [digest]);
      expect(reached.status, reached.output).toBe(99);
      const refused = deploy(beside(activeRollout), [digest]);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("opscrew canary abort");
      write(appFile(".canary.run"), `${RUN}\n`);
      expect(cleanUp(beside(activeRollout)).stdout).toMatch(/^left: the canary container and its/);
      expect(cleanUp(beside(emptyRollout)).stdout).toBe("cleaned");
    });

    it("finds the share of an app named as the list names a rollout (126, finding 49)", () => {
      const named = DeployPlanSchema.parse({
        ...withRelease,
        app: { ...withRelease.app, name: "rollout" },
      });
      write(join(work, "apps", "rollout", ".keep"), "");
      const other = { targets: ["127.0.0.1:8081"], rollout: { enabled: false, targets: [] } };
      const attempt = ({ shop }: { shop: object }) =>
        run(
          switchCommands(named, []),
          { "opscrew-balancer-check": other, rollout: shop, "rollout-admin-stats": other },
          [digest],
        );
      const reached = attempt(emptyRollout);
      expect(reached.status, reached.output).toBe(99);
      const refused = attempt(activeRollout);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("opscrew canary abort");
    });

    it("refuses a deploy when kamal-proxy can't say whether a rollout is active", () => {
      breaks("list");
      const refused = deploy(emptyRollout, [digest]);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("could not read kamal-proxy state");
      expect(refused.stdout).not.toContain("REACHED_PULL");
    });

    it("refuses a deploy when Docker can't say whether app-proxy runs (#611, finding 1)", () => {
      breaks("ps");
      const refused = deploy(emptyRollout, [digest]);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("Docker could not say");
      expect(refused.stdout).not.toContain("REACHED_PULL");
    });

    it("starts no canary when Docker can't say whether app-proxy runs (#611, finding 1)", () => {
      breaks("ps");
      const refused = deploy(emptyRollout, start);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("Docker could not say");
      expect(calls()).not.toContain("--force-recreate canary");
    });

    it("starts no canary while the app is held", () => {
      write(appFile(".snapshots/.held"), "restore");
      const held = deploy(emptyRollout, start);
      expect(held.status, held.output).toBe(1);
      expect(calls()).not.toContain("pull canary");
    });

    it("starts a canary: pulls it, runs the release, sets its share and logs out", () => {
      const started = deploy(emptyRollout, start);
      expect(started.status, started.output).toBe(0);
      for (const call of [
        "compose --profile canary pull canary",
        "compose run --rm --no-deps -T release",
        "compose --profile canary up -d --no-deps --force-recreate canary",
        "compose exec -T app-proxy kamal-proxy rollout deploy shop --target shop-canary-1:3000 --drain-timeout 30s",
        "compose exec -T app-proxy kamal-proxy rollout set shop --percent 10",
        "compose exec -T app-proxy kamal-proxy rollout enable shop",
        "logout ghcr.io",
      ]) {
        expect(calls()).toContain(call);
      }
      expect(readFileSync(appFile("release.log"), "utf8")).toContain("migration-ran");
      expect(readFileSync(appFile(".start.outcome"), "utf8").trim()).toBe("finished");
    });

    it("forgets an earlier canary's promotion when it starts one (#611, finding 3)", () => {
      write(appFile(".canary.promoted"), "image=x\n");
      const started = deploy(emptyRollout, start);
      expect(started.status, started.output).toBe(0);
      expect(existsSync(appFile(".canary.promoted"))).toBe(false);
    });

    it("removes a canary that fails its health check", () => {
      breaks("rollout-deploy");
      const failed = deploy(emptyRollout, start);
      expect(failed.status, failed.output).toBe(1);
      expect(calls()).toContain("compose --profile canary rm -sf canary");
      expect(calls()).toContain("logout ghcr.io");
      expect(failed.stdout).toContain(
        "so OpsCrew removed it and left production traffic unchanged",
      );
      // Nothing is left for the job's cleanup.
      expect(cleanUp(emptyRollout).stdout).toBe("unchanged");
    });

    it("says what is left when a failed canary can't be removed (#611, finding 11)", () => {
      breaks("rollout-deploy", "rm");
      const failed = deploy(emptyRollout, start);
      expect(failed.status, failed.output).toBe(1);
      expect(failed.stdout).toContain("did not pass its health check");
      expect(failed.stdout).toContain("Left on this server: the canary container.");
      expect(failed.stdout).toContain("opscrew canary abort");
      expect(failed.stdout).not.toContain("OpsCrew removed it");
      // The job's cleanup still knows that it is this run's.
      expect(cleanUp(emptyRollout).stdout).toBe("left: the canary container");
    });

    it("takes away a canary this run started, when a copy server fails later (#611, finding 10)", () => {
      expect(deploy(emptyRollout, start).status).toBe(0);
      const cleaned = cleanUp(emptyRollout);
      expect(cleaned.status, cleaned.output).toBe(0);
      expect(cleaned.stdout).toBe("cleaned");
      expect(calls()).toContain("rollout disable shop");
      expect(calls()).toContain("compose --profile canary rm -sf canary");
      expect(cleanUp(emptyRollout).stdout).toBe("unchanged");
    });

    it("takes away this run's canary to the end when the connection is lost (#671)", () => {
      expect(deploy(emptyRollout, start).status).toBe(0);
      write(join(work, "docker.log"), "");
      expect(runShLost(canaryRollbackCommands(withRelease), [RUN], env())).toBe(0);
      expect(calls()).toContain("rollout disable shop");
      expect(calls()).toContain("compose --profile canary rm -sf canary");
      expect(existsSync(appFile(".canary.run"))).toBe(false);
    });

    it("leaves a canary of another run or attempt alone (#611, finding 10)", () => {
      expect(deploy(emptyRollout, start).status).toBe(0);
      // A start that is refused doesn't make the running canary its own.
      const refused = deploy(activeRollout, [digest, "canary", "25", "812.2"]);
      expect(refused.status, refused.output).toBe(1);
      expect(refused.stdout).toContain("opscrew canary promote");
      for (const id of ["812.2", "813.1", "812", ""]) {
        const other = cleanUp(activeRollout, id);
        expect(other.status, other.output).toBe(0);
        expect(other.stdout).toBe("unchanged");
        expectUntouched();
      }
    });

    it.each(["canary", "finished", "kept"])(
      "leaves a canary alone on a server whose file names no run (outcome %s) (#611, finding 10)",
      (outcome) => {
        write(appFile(".start.outcome"), `${outcome}\n`);
        expect(cleanUp(activeRollout).stdout).toBe("unchanged");
        expectUntouched();
      },
    );

    it("tells a canary of another run from its own while the app is held", () => {
      write(appFile(".snapshots/.held"), "restore");
      expect(cleanUp(activeRollout).stdout).toBe("unchanged");
      write(appFile(".canary.run"), `${RUN}\n`);
      expect(cleanUp(activeRollout).stdout).toMatch(/^held/);
      expectUntouched();
    });

    it("keeps the container while kamal-proxy can't say whether it gets visitors (#611, finding 11)", () => {
      write(appFile(".canary.run"), `${RUN}\n`);
      breaks("list");
      const blind = cleanUp(emptyRollout);
      expect(blind.status, blind.output).toBe(0);
      expect(blind.stdout).toContain(
        "left: the canary container, and maybe its share of the visitors (kamal-proxy did not answer",
      );
      // An abort needs the proxy too.
      expect(blind.stdout).toContain(
        "first start it with `docker compose up -d --no-deps app-proxy` in /srv/apps/shop",
      );
      expect(calls()).not.toContain("rm -sf canary");
    });

    it("keeps the container while its share of the visitors stays (#611, finding 11)", () => {
      write(appFile(".canary.run"), `${RUN}\n`);
      expect(cleanUp(activeRollout).stdout).toBe(
        "left: the canary container and its share of the visitors",
      );
      expect(calls()).not.toContain("rm -sf canary");
    });

    it("doesn't call the container gone when Docker can't say (#611, finding 11)", () => {
      write(appFile(".canary.run"), `${RUN}\n`);
      breaks("ps");
      expect(cleanUp(emptyRollout).stdout).toBe(
        "left: maybe the canary container (Docker did not answer)",
      );
    });

    it("tries again after a cleanup that left the container (#611, finding 11)", () => {
      write(appFile(".canary.run"), `${RUN}\n`);
      breaks("rm");
      expect(cleanUp(emptyRollout).stdout).toBe("left: the canary container");
      breaks();
      expect(cleanUp(emptyRollout).stdout).toBe("cleaned");
    });
  });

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
              GITHUB_RUN_ID: "812",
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
        const cleaned = job("cleaned\n");
        expect(cleaned).toContain(gone);
        expect(cleaned).not.toContain("canary abort");
        // Nothing of this run was there: a canary of another run may be.
        const unchanged = job("unchanged\n");
        expect(unchanged).toContain("this run left no canary on the servers");
        expect(unchanged).not.toContain(gone);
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
