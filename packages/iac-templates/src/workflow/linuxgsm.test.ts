import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { noWebProcessPlan, testContext } from "../__fixtures__/plans";
import { renderDeployment } from "../render";
import { renderRunbook } from "../runbook";
import { renderCompose } from "../runtime";
import {
  buildGameAgentBounds,
  checkGameServerAgent,
  renderGameAgentFiles,
} from "../runtime/game-agent";
import { nativePlan, nativeServersPlan } from "./__fixtures__/native-servers";
import { inEnvironment } from "./__fixtures__/plans";
import { DEPLOY_SECRETS, deploySecretNamesFor, renderWorkflowFiles } from "./index";
import { snapshotParts } from "./snapshots";

describe("bare-metal LinuxGSM deployment (#367)", () => {
  it.each(["own", "hetzner"] as const)("leaves the game port to systemd on %s", (provider) => {
    const plan = nativePlan(provider);
    const files = renderDeployment(plan, testContext());
    const compose = renderCompose(plan);
    expect(parse(compose.content).services).not.toHaveProperty("app");
    expect(compose.content).not.toMatch(/APP_IMAGE|2001:2001/);
    if (provider === "hetzner") {
      const vars = files.find((file) => file.path.endsWith("/terraform.tfvars.json"));
      expect(JSON.parse(vars?.content ?? "{}").public_ports).toEqual([
        { port: 2001, protocol: "udp" },
      ]);
    }
    const runbook = renderRunbook(plan, testContext());
    expect(runbook.content).toContain("opscrew-gamesrv-bot.service");
    expect(runbook.content).toContain("## Connect to the server");
    expect(runbook.content).toContain("deploy_key deploy@");
    expect(runbook.content).toContain("| Cost |");
    expect(runbook.content).toContain("## Components");
    expect(runbook.content).toContain("## Check for drift");
    expect(runbook.content).toContain("## Security");
    expect(runbook.content).toContain("sudo journalctl -u opscrew-gamesrv-bot.service");
    expect(runbook.content).toContain("## Tear it down");
    expect(runbook.content).toContain("opscrew destroy");
    if (provider === "own") expect(runbook.content).toContain("## Backups");
    expect(runbook.content).not.toMatch(
      /Container keeps running|GitHub Container Registry|the web process|Only Caddy publishes/,
    );
    expect(runbook.content).not.toMatch(/docker compose .*app|builds the image/i);
  });

  it("warns about game data on Hetzner with backups off and no database", () => {
    const base = nativePlan("hetzner");
    const plan = DeployPlanSchema.parse({ ...base, target: { ...base.target, backups: false } });
    const { content } = renderRunbook(plan, testContext());
    expect(content).not.toContain("this app keeps no database");
    expect(content).toContain("Game data at risk");
    expect(content).toContain("/srv/gamesrv/bot");
  });

  it("leaves TCP ports to systemd for another game without a Railpack build", () => {
    const base = nativePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: {
        ...base.app,
        name: "sandbox",
        publicPorts: [{ port: 25565, protocol: "tcp", purpose: "Game traffic" }],
      },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "mcserver" } },
    });
    const files = renderDeployment(plan, testContext());
    expect(renderRunbook(plan, testContext()).content).toContain("mcserver");
    expect(files.find((file) => file.path === plan.cicd.workflowPath)?.content).toContain(
      "opscrew-gamesrv-sandbox.service",
    );
    const runtime = files
      .filter((file) => file.kind === "runtime" || file.kind === "workflow")
      .map((file) => file.content)
      .join("\n");
    expect(runtime).not.toMatch(/25565:25565|APP_IMAGE|Railpack|docker build/i);
  });

  it("checks the approved service over pinned SSH with no image or app build step", () => {
    const plan = nativePlan();
    const [workflow, ...scripts] = renderWorkflowFiles(plan, testContext({ sshPort: 2222 }));
    const { jobs, on } = parse(workflow.content);
    expect(jobs.deploy.if).toContain("refs/heads/main");
    expect(jobs.deploy.if).toContain("OPSCREW_DEPLOY_PAUSED");
    expect(jobs.deploy.environment).toBe("production");
    expect(jobs.deploy.permissions).toEqual({});
    expect(on.workflow_dispatch).toEqual({});
    expect(workflow.content).toContain("StrictHostKeyChecking=yes");
    expect(workflow.content).toContain("Port=2222");
    const text = [workflow, ...scripts].map((file) => file.content).join("\n");
    expect(text).toContain("systemctl is-active");
    expect(text).toContain("opscrew-gamesrv-bot.service");
    expect(text).not.toMatch(
      /docker|railpack|buildpack|APP_IMAGE|OPSCREW_BUILD|ghcr\.io|packages: write/i,
    );
    expect(text).not.toMatch(/systemctl (?:start|stop|restart|enable)|auto-install/);
    expect(deploySecretNamesFor(plan)).toEqual([
      DEPLOY_SECRETS.host,
      DEPLOY_SECRETS.sshKey,
      DEPLOY_SECRETS.knownHosts,
    ]);
  });

  it("never renders a second copy of the game for the LinuxGSM console", () => {
    const plan = DeployPlanSchema.parse({
      ...nativePlan(),
      gameServer: {
        ...nativePlan().gameServer,
        agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
      },
    });
    const files = renderDeployment(plan, testContext());
    const runtime = files
      .filter((file) => file.kind === "runtime")
      .map((f) => f.content)
      .join("\n");
    expect(runtime).not.toMatch(/APP_IMAGE|opscrew-console-relay|docker\.sock/);
    expect(renderGameAgentFiles(plan)).toEqual([]);
    expect(buildGameAgentBounds(plan)).toMatchObject({
      service: "opscrew-gamesrv-bot.service",
      allowedActions: ["status"],
      redactionSource: "agent-token",
    });
  });

  it.each(["ssh", "server"])(
    "delivers just the scoped action credentials on %s (#381)",
    (runner) => {
      const base = nativePlan();
      const plan = DeployPlanSchema.parse({
        ...inEnvironment(base, { name: "staging", ...(runner === "server" ? { runner } : {}) }),
        gameServer: {
          ...base.gameServer,
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "start", "stop", "restart"],
          },
        },
      });
      const [workflow] = renderWorkflowFiles(plan, testContext());
      const deploy = parse(workflow.content).jobs.deploy;
      expect(deploy.permissions).toEqual({});
      const delivery = deploy.steps.filter(
        (s: { env?: Record<string, string> }) => s.env?.OPSCREW_GAME_AGENT_TOKEN,
      );
      expect(delivery).toHaveLength(1);
      expect(delivery[0].env.OPSCREW_GAME_AGENT_URL).toBe(`\${{ vars.OPSCREW_GAME_AGENT_URL }}`);
      expect(delivery[0].env.OPSCREW_GAME_AGENT_TOKEN).toBe(
        `\${{ secrets.OPSCREW_STAGING_GAME_AGENT_TOKEN }}`,
      );
      expect(delivery[0].run).toContain("umask 077");
      expect(delivery[0].run).toContain("mktemp");
      expect(delivery[0].run).toContain("mv -fT");
      expect(delivery[0].run).toContain("game-agent.env");
      expect(delivery[0].run).toContain("rm -f");
      expect(delivery[0].run).toContain(
        "systemctl is-active --quiet opscrew-game-agent-bot-staging.service",
      );
      expect(delivery[0].run).toContain("printf");
      expect(delivery[0].run).not.toContain("secrets.");
      expect(delivery[0].run.includes("deploy@")).toBe(runner === "ssh");
      expect(workflow.content).not.toMatch(
        /docker|\.mjs|\.sock|apt-get|sudo|auto-install|console-relay/i,
      );
      expect(renderRunbook(plan, testContext()).content).toContain(
        "opscrew-game-agent-bot-staging.service",
      );
      expect(renderWorkflowFiles(base, testContext())[0].content).not.toMatch(
        /GAME_AGENT_TOKEN|game-agent\.env/,
      );
    },
  );

  const bash = findExecutable("bash");
  it.skipIf(!bash)("executes credential rotation and removal without exposing values", () => {
    const base = nativePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { runner: "server" },
      gameServer: {
        ...base.gameServer,
        agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
      },
    });
    const [workflow] = renderWorkflowFiles(plan, testContext());
    const step = parse(workflow.content).jobs.deploy.steps.find(
      (s: { env?: Record<string, string> }) => s.env?.OPSCREW_GAME_AGENT_TOKEN,
    );
    const dir = mkdtempSync(join(tmpdir(), "opscrew-game-credentials-"));
    const file = join(dir, "game-agent.env");
    const url = "wss://dashboard.example.com/game-agent";
    const run = (token: string, address = url) => {
      const result = spawnSync(bash as string, ["-e"], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          OPSCREW_GAME_AGENT_URL: address,
          OPSCREW_GAME_AGENT_TOKEN: token,
        },
        input: `systemctl() { return 0; }\n${step.run.replaceAll("/srv/apps/bot", ".")}`,
        encoding: "utf8",
      });
      if (token) expect(result.stdout + result.stderr).not.toContain(token);
      return result.status;
    };
    try {
      for (const address of [url, "wss://[::1]:8443/tenant/a%20b/game-agent/"]) {
        const value = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
        expect(run(value, address)).toBe(0);
        if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(readFileSync(file, "utf8")).toBe(
          `OPSCREW_GAME_AGENT_URL=${address}\nOPSCREW_GAME_AGENT_TOKEN=${value}\n`,
        );
      }
      expect(run("")).toBe(0);
      expect(existsSync(file)).toBe(false);
      expect(run("broken\nTOKEN=bad")).not.toBe(0);
      for (const invalid of [
        "ws://example.com/game-agent",
        "wss://user@example.com/game",
        "wss://example.com/game?bad",
        "wss://example.com/game#bad",
      ]) {
        expect(
          run(`opscrew_game_agent_${randomBytes(32).toString("base64url")}`, invalid),
        ).not.toBe(0);
      }
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers RCON's password with the agent's credentials only for a plan with rcon (feature 091)", () => {
    const base = nativePlan();
    const planWith = (more: object, linuxgsm = base.gameServer?.linuxgsm) =>
      DeployPlanSchema.parse({
        ...base,
        environment: { runner: "server" },
        gameServer: {
          ...base.gameServer,
          linuxgsm,
          agent: {
            enabled: true,
            console: "linuxgsm",
            allowedActions: ["status", "world-backup"],
            worldDir: "world",
            backupLimits: { dir: "backups", maxCount: 3, minFreeDiskMb: 1024 },
            ...more,
          },
        },
      });
    const controls = [{ id: "players.list", version: 1, handler: "players.list" }];
    const rcon = {
      port: 19999,
      passwordVar: "RCON_PASSWORD",
      protocol: "bercon",
      dialect: "arma-reforger",
    };
    const stepOf = (more: object, linuxgsm?: { serverScript: string }) => {
      const [workflow] = renderWorkflowFiles(planWith(more, linuxgsm), testContext());
      return parse(workflow.content).jobs.deploy.steps.find(
        (s: { env?: Record<string, string> }) => s.env?.OPSCREW_GAME_AGENT_TOKEN,
      );
    };
    const plain = stepOf({});
    expect(JSON.stringify(plain)).not.toContain("RCON");
    // Controls of actions alone need no password.
    expect(
      stepOf({ controls: [{ id: "gamesrv.status-now", version: 1, handler: "status" }] }),
    ).toEqual(plain);
    const step = stepOf({ rcon, controls });
    const { OPSCREW_GAME_RCON_PASSWORD: password, ...env } = step.env;
    expect(password).toBe(`\${{ secrets.OPSCREW_GAME_RCON_PASSWORD }}`);
    expect(env).toEqual(plain.env);
    // Provision stores what the workflow reads, from the same list.
    expect(deploySecretNamesFor(planWith({ rcon, controls }))).toEqual([
      ...deploySecretNamesFor(planWith({})),
      "OPSCREW_GAME_RCON_PASSWORD",
    ]);
    // The value goes only into Bash's own printf, piped to the file: no echo, no command's argument,
    // and no other tool's environment.
    const uses = step.run
      .split("\n")
      .filter((line: string) => /\$\{?_rcon|RCON_PASSWORD/.test(line));
    expect(uses.map((line: string) => line.trim().split(" ").slice(0, 2).join(" "))).toEqual([
      `_rcon="\${OPSCREW_GAME_RCON_PASSWORD:-}"`,
      "unset OPSCREW_GAME_RCON_PASSWORD",
      "elif [[",
      "echo \"::error::RCON's",
      "printf 'OPSCREW_GAME_AGENT_URL=%s\\nOPSCREW_GAME_AGENT_TOKEN=%s\\nOPSCREW_GAME_RCON_PASSWORD=%s\\n'",
    ]);
    expect(uses.find((line: string) => line.includes("echo"))).not.toContain("$_rcon");
    expect(step.run).toContain("export -n _rcon");
    if (!bash) return;
    const dir = mkdtempSync(join(tmpdir(), "opscrew-game-rcon-"));
    const file = join(dir, "game-agent.env");
    const token = `opscrew_game_agent_${randomBytes(32).toString("base64url")}`;
    const url = "wss://dashboard.example.com/game-agent";
    const run = (value: string, script: string = step.run) => {
      const result = spawnSync(bash, ["-e"], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          OPSCREW_GAME_AGENT_URL: url,
          OPSCREW_GAME_AGENT_TOKEN: token,
          OPSCREW_GAME_RCON_PASSWORD: value,
        },
        input: `systemctl() { return 0; }\n${script.replaceAll("/srv/apps/bot", ".")}`,
        encoding: "utf8",
      });
      const output = result.stdout + result.stderr;
      if (value) expect(output).not.toContain(value);
      return { status: result.status, output };
    };
    try {
      const good = fakeSecret("generic-password", "deploy-rcon").replaceAll("-", "");
      expect(run(good).status).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(
        `OPSCREW_GAME_AGENT_URL=${url}\nOPSCREW_GAME_AGENT_TOKEN=${token}\nOPSCREW_GAME_RCON_PASSWORD=${good}\n`,
      );
      for (const bad of ["", good.slice(0, 23), `${good}\nOTHER=1`, `${good}"`]) {
        const refused = run(bad);
        expect(refused.status).toBe(1);
        expect(refused.output).toContain("isn't 24 to 128 letters and digits");
        expect(existsSync(file)).toBe(false);
      }

      // A game that makes its console's token itself (#601): the agent runs without it meanwhile.
      const own = stepOf(
        {
          console: "rcon",
          rcon: { port: 7777, passwordVar: "RCON_PASSWORD", protocol: "satisfactory" },
        },
        { serverScript: "sfserver" },
      );
      const waiting = run("", own.run);
      expect(waiting.status).toBe(0);
      expect(waiting.output).toContain("::warning::The game's remote console waits for its token.");
      expect(waiting.output).toContain("opscrew values set RCON_PASSWORD");
      const connection = `OPSCREW_GAME_AGENT_URL=${url}\nOPSCREW_GAME_AGENT_TOKEN=${token}\n`;
      expect(readFileSync(file, "utf8")).toBe(connection);
      const key = `${Buffer.from('{"pl":"APIToken"}').toString("base64")}.${"AB12".repeat(32)}`;
      expect(run(key, own.run).status).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(`${connection}OPSCREW_GAME_RCON_PASSWORD=${key}\n`);
      for (const bad of [good, `${key}\nOTHER=1`, `${key}"`]) {
        const refused = run(bad, own.run);
        expect(refused.status).toBe(1);
        expect(refused.output).toContain("doesn't look like one the game makes");
        expect(existsSync(file)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("permits bounded native data actions and refuses incomplete grants", () => {
    const base = nativePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      gameServer: {
        ...base.gameServer,
        agent: {
          enabled: true,
          console: "linuxgsm",
          allowedActions: ["world-backup", "game-update", "config-edit"],
          updateLimits: { requireBackupFirst: true },
          writableConfigs: [{ path: "server.cfg", allowedKeys: ["name"] }],
          worldDir: "world",
          backupLimits: { dir: "backups", maxCount: 3, minFreeDiskMb: 1024 },
        },
      },
    });
    expect(() => checkGameServerAgent(plan)).not.toThrow();
    expect(renderWorkflowFiles(plan, testContext())[0].content).not.toContain("docker");
    expect(snapshotParts(plan).map((part) => part.kind)).not.toContain("game-data");
    expect(snapshotParts(plan).map((part) => part.kind)).not.toContain("game-backups");
    const runbook = renderRunbook(plan, testContext()).content;
    expect(runbook).toContain("/srv/gamesrv/bot/serverfiles/world");
    expect(runbook).toContain("/srv/gamesrv/bot/game-backups/backups");
    expect(runbook).toContain("before retrying");
    const agent = plan.gameServer?.agent;
    if (agent === undefined) throw new Error("Missing test agent");
    const broken = {
      ...plan,
      gameServer: { ...plan.gameServer, agent: { ...agent, backupLimits: undefined } },
    };
    expect(() => checkGameServerAgent(broken)).toThrow(/bounds|backup/);
    const badKey = {
      ...agent,
      writableConfigs: [{ path: "server.cfg", allowedKeys: ["name=unsafe"] }],
    };
    expect(() =>
      checkGameServerAgent({ ...plan, gameServer: { ...plan.gameServer, agent: badKey } }),
    ).toThrow(/config key/);
    const gitlab = DeployPlanSchema.parse({
      ...base,
      cicd: {
        ...base.cicd,
        provider: "gitlab-ci",
        workflowPath: ".gitlab-ci.yml",
        registry: "gitlab-registry",
      },
      gameServer: {
        ...base.gameServer,
        agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
      },
    });
    // Every platform delivers its credentials (#637).
    expect(() => checkGameServerAgent(gitlab)).not.toThrow();
    const noConsole = { ...agent, console: undefined };
    expect(() =>
      checkGameServerAgent({ ...plan, gameServer: { ...plan.gameServer, agent: noConsole } }),
    ).toThrow(/requires.*linuxgsm/i);
  });

  it("keeps separate services without requiring an image for the game", () => {
    const plan = DeployPlanSchema.parse({
      ...nativePlan(),
      services: noWebProcessPlan({ postgres: true }).services,
    });
    const services = parse(renderCompose(plan).content).services;
    expect(services.db).toBeDefined();
    expect(services.app).toBeUndefined();
    const [workflow] = renderWorkflowFiles(plan, testContext());
    expect(parse(workflow.content).jobs.deploy.permissions).toEqual({ contents: "read" });
    const runbook = renderRunbook(plan, testContext());
    expect(runbook.content).toContain("PostgreSQL");
    expect(runbook.content).toContain("opscrew snapshot");
    expect(workflow.content).toContain("docker compose up -d");
    // The database snapshot helper can read optional prior image metadata from .env.
    expect(workflow.content).not.toMatch(/Railpack|docker (?:build|push|login)|\$APP_IMAGE/);
    expect(workflow.content).toContain("opscrew-gamesrv-bot.service");
  });

  it.each(["ssh", "server"])(
    "keeps scheduled database backups without stale values on %s",
    (runner) => {
      const plan = DeployPlanSchema.parse({
        ...nativePlan(),
        ...(runner === "server" ? { environment: { runner } } : {}),
        services: noWebProcessPlan({ postgres: true }).services,
        snapshots: { schedule: { every: "6h", keep: 2 } },
      });
      const text = renderWorkflowFiles(plan, testContext())
        .map((file) => file.content)
        .join("\n");
      expect(text).not.toContain(".values.before");
      expect(text).toContain("/.upload/snapshot.sh");
      expect(text).toContain("snapshot.sh take scheduled");
      expect(text).toContain("| crontab -");
    },
  );

  it("deploys the services on extra servers rather than ignoring them (093)", () => {
    const plan = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    expect(() => renderDeployment(plan, testContext())).not.toThrow();
    const [workflow] = renderWorkflowFiles(plan, testContext());
    const names = parse(workflow.content).jobs.deploy.steps.map((s: { name?: string }) => s.name);
    expect(names).toContain("Configure SSH for the app's other servers");
    expect(names).toContain("Update the services on the server data");
  });

  it("uses the server runner without SSH credentials", () => {
    const plan = DeployPlanSchema.parse({
      ...nativePlan(),
      environment: { runner: "server" },
    });
    const [workflow] = renderWorkflowFiles(plan, testContext());
    expect(workflow.content).toContain("runs-on: [self-hosted, opscrew-bot-prod]");
    expect(workflow.content).toContain("systemctl is-active");
    expect(workflow.content).not.toContain("OPSCREW_SSH");
    expect(deploySecretNamesFor(plan)).toEqual([]);
  });

  it.each(["docker", undefined])("keeps the image and port for runtime %s", (runtime) => {
    const plan = DeployPlanSchema.parse({ ...nativePlan(), gameServer: { runtime } });
    expect(parse(renderCompose(plan).content).services.app.ports).toEqual(["2001:2001/udp"]);
    expect(renderWorkflowFiles(plan, testContext())[0].content).toContain("Railpack");
  });
});
