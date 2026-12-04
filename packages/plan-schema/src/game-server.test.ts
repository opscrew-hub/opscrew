import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import {
  DECLARED_BY_DESIGN,
  DEFAULT_GAME_BACKUP_MAX_COUNT,
  DEFAULT_GAME_MIN_FREE_DISK_MB,
  DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS,
  DeclaredAppSchema,
  DeployPlanSchema,
  GAME_SERVER_ACTIONS,
  GameServerAgentSchema,
  gameServerAgentOf,
  isSecretGameConfigKey,
  readArtifact,
} from "./index";

const PLAN_FIXTURE = path.resolve(import.meta.dirname, "__fixtures__/plan.yaml");

async function basePlan() {
  return readArtifact("plan", PLAN_FIXTURE);
}

const VALID_FULL_AGENT = {
  enabled: true,
  allowedActions: [...GAME_SERVER_ACTIONS],
  writableConfigs: [
    {
      path: "server.properties",
      allowedKeys: ["motd", "difficulty", "max-players", "pvp", "view-distance"],
    },
    {
      path: "config/gameplay.toml",
      allowedKeys: ["gamemode", "level_name", "compass-enabled"],
    },
  ],
  updateLimits: {
    requireBackupFirst: true as const,
  },
  backupLimits: {
    dir: "backups/worlds",
  },
};

describe("GameServerAgentSchema and DeployPlanSchema.gameServer", () => {
  it("applies documented defaults for updateLimits and backupLimits", () => {
    const parsed = GameServerAgentSchema.parse(VALID_FULL_AGENT);
    expect(parsed.enabled).toBe(true);
    expect(parsed.allowedActions).toEqual([...GAME_SERVER_ACTIONS]);
    expect(parsed.updateLimits).toEqual({
      requireBackupFirst: true,
      minIntervalSeconds: DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS,
      minFreeDiskMb: DEFAULT_GAME_MIN_FREE_DISK_MB,
    });
    expect(parsed.backupLimits).toEqual({
      dir: "backups/worlds",
      maxCount: DEFAULT_GAME_BACKUP_MAX_COUNT,
      minFreeDiskMb: DEFAULT_GAME_MIN_FREE_DISK_MB,
    });
  });

  it("accepts minimal lifecycle-only agent without writableConfigs, updateLimits, or backupLimits", () => {
    const parsed = GameServerAgentSchema.parse({
      enabled: true,
      allowedActions: ["start", "stop", "restart", "status", "console-stream", "console-command"],
    });
    expect(parsed.writableConfigs).toBeUndefined();
    expect(parsed.updateLimits).toBeUndefined();
    expect(parsed.backupLimits).toBeUndefined();
  });

  it("returns undefined from gameServerAgentOf when absent or disabled", async () => {
    const base = await basePlan();
    expect(gameServerAgentOf(base)).toBeUndefined();

    const disabled = DeployPlanSchema.parse({
      ...base,
      gameServer: {
        agent: {
          enabled: false,
          allowedActions: ["status"],
        },
      },
    });
    expect(gameServerAgentOf(disabled)).toBeUndefined();

    const enabled = DeployPlanSchema.parse({
      ...base,
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(gameServerAgentOf(enabled)?.enabled).toBe(true);
  });

  it("accepts gameServer.agent on cloud VPS and own Linux server targets", async () => {
    const base = await basePlan();
    const cloud = DeployPlanSchema.safeParse({
      ...base,
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(cloud.success).toBe(true);

    const own = DeployPlanSchema.safeParse({
      ...base,
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(own.success).toBe(true);
  });

  it("rejects empty, duplicate, or unknown allowedActions", () => {
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: [],
      }).success,
    ).toBe(false);

    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["start", "start"],
      }).success,
    ).toBe(false);

    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["wipe-world"],
      }).success,
    ).toBe(false);
  });

  it("requires non-empty writableConfigs when config-edit is allowed", () => {
    const missing = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["status", "config-edit"],
    });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues[0]?.path).toEqual(["writableConfigs"]);

    const empty = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [],
    });
    expect(empty.success).toBe(false);
    expect(empty.error?.issues[0]?.path).toEqual(["writableConfigs"]);

    const emptyKeys = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: [] }],
    });
    expect(emptyKeys.success).toBe(false);

    const dupKeys = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: ["motd", "motd"] }],
    });
    expect(dupKeys.success).toBe(false);

    const dupPaths = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [
        { path: "server.properties", allowedKeys: ["motd"] },
        { path: "./server.properties", allowedKeys: ["difficulty"] },
      ],
    });
    expect(dupPaths.success).toBe(false);
  });

  it.each([
    "/etc/passwd",
    "/srv/apps/game/server.properties",
    "C:/game/server.properties",
    "config\\server.properties",
    "..",
    "../app.env",
    "config/../../.env",
    ".",
    "./",
    ".env",
    "sub/.env",
    ".env.local",
    "app.env",
    "agent.env",
    "config/game.env",
    "tls/server.pem",
    "private.key",
    "secrets.yaml",
    "config/secrets.json",
    "opscrew/plan.yaml",
    "./opscrew/plan.yaml",
    "OPSCREW/declared.yaml",
    ".ssh/authorized_keys",
  ])("refuses forbidden writable config path %j", (badPath) => {
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: badPath, allowedKeys: ["motd"] }],
    });
    expect(parsed.success, badPath).toBe(false);
  });

  it.each([
    "PASSWORD",
    "PASS",
    "SECRET",
    "TOKEN",
    "KEY",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE",
    "RCON_PASSWORD",
    "ADMIN_PASSWORD",
    "API_KEY",
    "rcon.password",
    "rconPassword",
    "admin-pass",
    "server_secret",
    "bearerToken",
    "ssh-key",
    "auth_mode",
    "db_credentials",
    "privateKey",
    "rconpassword",
  ])("refuses secret-shaped writable config key %j", (badKey) => {
    expect(isSecretGameConfigKey(badKey), badKey).toBe(true);
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: [badKey] }],
    });
    expect(parsed.success, badKey).toBe(false);
  });

  it.each([
    "motd",
    "difficulty",
    "max-players",
    "max_players",
    "pvp",
    "view-distance",
    "level-name",
    "gamemode",
    "online-mode",
    "compass-enabled",
  ])("allows safe non-secret config key %j", (goodKey) => {
    expect(isSecretGameConfigKey(goodKey), goodKey).toBe(false);
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: [goodKey] }],
    });
    expect(parsed.success, goodKey).toBe(true);
  });

  it("enforces updateLimits and backupLimits requirements and numeric boundaries", () => {
    // game-update requires both updateLimits and backupLimits
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
      }).success,
    ).toBe(false);

    // requireBackupFirst must be literal true
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: false },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    // missing backupLimits with game-update
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true },
      }).success,
    ).toBe(false);

    // missing backupLimits with world-backup
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
      }).success,
    ).toBe(false);

    // minIntervalSeconds < 60
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 59 },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    // updateLimits.minFreeDiskMb < 100
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true, minFreeDiskMb: 99 },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    // backupLimits boundaries: maxCount < 1, maxCount > 100, minFreeDiskMb < 100, unsafe dir
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", maxCount: 0 },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", maxCount: 101 },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", minFreeDiskMb: 50 },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "/var/backups" },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "../backups" },
      }).success,
    ).toBe(false);

    // exact lower/upper bounds accepted
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update", "world-backup"],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 60, minFreeDiskMb: 100 },
        backupLimits: { dir: "backups", maxCount: 100, minFreeDiskMb: 100 },
      }).success,
    ).toBe(true);
  });

  it("refuses gameServer.agent on unsupported targets and preview environments", async () => {
    const base = await basePlan();

    const unsupportedTargets = [
      {
        label: "portainer",
        plan: {
          ...base,
          target: {
            provider: "portainer" as const,
            mode: "portainer-stack" as const,
            environmentId: 1,
            arch: "amd64" as const,
            redeploy: "updater" as const,
            web: { mode: "caddy" as const },
          },
          security: { httpAllowedFrom: "any" as const },
        },
      },
      {
        label: "localhost",
        plan: {
          ...base,
          target: {
            provider: "localhost" as const,
            mode: "local-compose" as const,
            arch: "amd64" as const,
            ports: { http: 8080 as const, https: 8443 as const },
            image: "local-build" as const,
          },
          dns: { provider: "none" as const, proxied: false },
          security: { httpAllowedFrom: "any" as const },
        },
      },
      {
        label: "cloudflare-workers",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "cloudflare-workers" as const,
            mode: "workers-assets" as const,
            worker: "my-game",
            render: "static" as const,
            notFound: "none" as const,
            site: {
              tool: "node" as const,
              packageManager: "pnpm" as const,
              nodeVersion: "24",
              command: "pnpm run build",
              outputDir: "dist",
            },
          },
        },
      },
      {
        label: "github-pages",
        plan: {
          ...base,
          app: { ...base.app, env: [] },
          services: [],
          externalServices: [],
          dns: {
            provider: "cloudflare" as const,
            domain: "docs.example.com",
            zone: "example.com",
            proxied: false,
            www: false,
          },
          security: { httpAllowedFrom: "any" as const, wafCustomRules: false },
          deployment: { url: "https://docs.example.com" },
          target: {
            provider: "github-pages" as const,
            mode: "pages-workflow" as const,
            site: { tool: "hugo" as const, command: "hugo --minify", outputDir: "public" },
          },
        },
      },
      {
        label: "hosting",
        plan: {
          ...base,
          app: { ...base.app, env: [] },
          services: [],
          externalServices: [],
          security: { httpAllowedFrom: "any" as const },
          target: {
            provider: "hosting" as const,
            panel: "cpanel" as const,
            app: "php" as const,
            webRoot: "public",
            php: { version: "8.3" as const, via: "handler" as const },
          },
        },
      },
      {
        label: "aws",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "aws" as const,
            mode: "aws-managed" as const,
            region: "us-east-1",
            preset: "lean" as const,
            compute: "lightsail-containers" as const,
            components: {
              compute: {
                service: "lightsail-containers",
                why: "Flat-rate HTTPS container.",
                alternatives: [],
                monthlyCostUsd: 7,
                config: { power: "nano", scale: 1 },
              },
              network: {
                service: "vpc-public-strict-sg",
                why: "No NAT Gateway.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { natGateway: false },
              },
            },
          },
        },
      },
      {
        label: "azure",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "azure" as const,
            mode: "azure-managed" as const,
            region: "westeurope",
            preset: "lean" as const,
            compute: "container-apps" as const,
            components: {
              compute: {
                service: "container-apps",
                why: "Consumption plan.",
                alternatives: [],
                monthlyCostUsd: 8,
                config: { minReplicas: 0, maxReplicas: 3 },
              },
              network: {
                service: "vnet-private-delegation",
                why: "Private VNet delegation.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { natGateway: false },
              },
            },
          },
        },
      },
      {
        label: "gcp",
        plan: {
          ...base,
          services: [],
          target: {
            provider: "gcp" as const,
            mode: "gcp-managed" as const,
            region: "us-central1",
            preset: "lean" as const,
            compute: "cloud-run" as const,
            components: {
              compute: {
                service: "cloud-run",
                why: "Scale-to-zero Cloud Run v2.",
                alternatives: [],
                monthlyCostUsd: 5,
                config: { minInstances: 0, maxInstances: 4 },
              },
              network: {
                service: "direct-vpc-egress",
                why: "Direct VPC Egress.",
                alternatives: [],
                monthlyCostUsd: 0,
                config: { cloudNat: false },
              },
            },
          },
        },
      },
    ];

    for (const { label, plan } of unsupportedTargets) {
      // Confirm the target plan itself is valid without gameServer.agent.
      const baseline = DeployPlanSchema.safeParse(plan);
      expect(baseline.error?.issues ?? [], `${label} baseline`).toEqual([]);
      const result = DeployPlanSchema.safeParse({
        ...plan,
        gameServer: { agent: VALID_FULL_AGENT },
      });
      expect(result.success, label).toBe(false);
      const issue = result.error?.issues.find((i) => i.path.join(".") === "gameServer.agent");
      expect(issue?.message, label).toMatch(/cloud server.*own Linux server/i);
    }

    const preview = DeployPlanSchema.safeParse({
      ...previewPlanOf(base),
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(preview.success).toBe(false);
    expect(
      preview.error?.issues.find((i) => i.path.join(".") === "gameServer.agent")?.message,
    ).toMatch(/preview environment/i);
  });

  it("refuses gameServer in DeclaredAppSchema as a design/plan-only field", () => {
    const parsed = DeclaredAppSchema.safeParse({
      schemaVersion: 1,
      gameServer: { agent: { enabled: true, allowedActions: ["status"] } },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toBe(DECLARED_BY_DESIGN);
  });
});
