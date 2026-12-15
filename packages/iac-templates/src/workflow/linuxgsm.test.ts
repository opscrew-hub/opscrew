import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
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
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { DEPLOY_SECRETS, deploySecretNamesFor, renderWorkflowFiles } from "./index";
import { snapshotParts } from "./snapshots";

function nativePlan(provider: "own" | "hetzner" = "own") {
  const base = noWebProcessPlan({ provider, builder: "railpack" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: [{ port: 2001, protocol: "udp", purpose: "Game traffic" }],
    },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    observability: { check: { enabled: false } },
  });
}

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

  it("permits bounded native data actions and refuses incomplete grants or unsupported CI", () => {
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
    expect(() => checkGameServerAgent(gitlab)).toThrow(/GitHub Actions/);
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
      expect(text).toContain("snapshot.sh.new");
      expect(text).toContain("snapshot.sh take scheduled");
      expect(text).toContain("| crontab -");
    },
  );

  it("refuses extra servers rather than silently ignoring their services", () => {
    const split = splitPlan();
    const plan = DeployPlanSchema.parse({
      ...nativePlan("hetzner"),
      target: split.target,
      services: split.services,
      servers: split.servers,
      network: split.network,
    });
    expect(() => renderDeployment(plan, testContext())).toThrow(/LinuxGSM.*extra servers/);
    expect(() => renderWorkflowFiles(plan, testContext())).toThrow(/LinuxGSM.*extra servers/);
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
