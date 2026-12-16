// biome-ignore-all lint/suspicious/noTemplateCurlyInString: testing Docker Compose interpolation payload rejection.
import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import {
  DECLARED_BY_DESIGN,
  DEFAULT_GAME_APP_DATA_PATH,
  DEFAULT_GAME_BACKUP_MAX_COUNT,
  DEFAULT_GAME_DATA_DIR,
  DEFAULT_GAME_MIN_FREE_DISK_MB,
  DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS,
  DeclaredAppSchema,
  DeployPlanSchema,
  GAME_APP_TMUX_ROOT,
  GAME_SERVER_ACTIONS,
  GAME_SERVER_CONSOLES,
  GameServerAgentSchema,
  gamePathsOverlap,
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
  worldDir: "world",
  allowedActions: [...GAME_SERVER_ACTIONS],
  writableConfigs: [
    {
      path: "server.properties",
      allowedKeys: ["motd", "difficulty", "max-players", "pvp", "view-distance"],
    },
    {
      path: "config/gameplay.ini",
      allowedKeys: ["gamemode", "level_name", "tick-rate"],
    },
  ],
  updateLimits: {
    requireBackupFirst: true as const,
    buildMarkerPath: "version.txt",
  },
  backupLimits: {
    dir: "backups/worlds",
  },
};

function recreateDeploy(base: Awaited<ReturnType<typeof basePlan>>) {
  return { ...base.deploy, strategy: "recreate" as const };
}

describe("GameServerAgentSchema and DeployPlanSchema.gameServer", () => {
  it("applies documented defaults for dataDir, updateLimits, and backupLimits", () => {
    const parsed = GameServerAgentSchema.parse(VALID_FULL_AGENT);
    expect(parsed.enabled).toBe(true);
    expect(parsed.dataDir).toBe(DEFAULT_GAME_DATA_DIR);
    expect(parsed.worldDir).toBe("world");
    expect(parsed.allowedActions).toEqual([...GAME_SERVER_ACTIONS]);
    expect(parsed.updateLimits).toEqual({
      requireBackupFirst: true,
      minIntervalSeconds: DEFAULT_GAME_UPDATE_MIN_INTERVAL_SECONDS,
      minFreeDiskMb: DEFAULT_GAME_MIN_FREE_DISK_MB,
      buildMarkerPath: "version.txt",
    });
    expect(parsed.backupLimits).toEqual({
      dir: "backups/worlds",
      maxCount: DEFAULT_GAME_BACKUP_MAX_COUNT,
      minFreeDiskMb: DEFAULT_GAME_MIN_FREE_DISK_MB,
    });
  });

  it("accepts minimal lifecycle-only agent without worldDir, writableConfigs, updateLimits, or backupLimits", () => {
    const parsed = GameServerAgentSchema.parse({
      enabled: true,
      allowedActions: ["start", "stop", "restart", "status", "console-stream", "console-command"],
    });
    expect(parsed.dataDir).toBe(DEFAULT_GAME_DATA_DIR);
    expect(parsed.worldDir).toBeUndefined();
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
      deploy: recreateDeploy(base),
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(gameServerAgentOf(enabled)?.enabled).toBe(true);
  });

  it("accepts gameServer.agent on cloud VPS and own Linux server targets with recreate strategy", async () => {
    const base = await basePlan();
    const cloud = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(cloud.success).toBe(true);

    const own = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" },
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(own.success).toBe(true);
  });

  it("refuses rolling deploy strategy, scaling, and extra app copies when gameServer.agent is enabled (N2)", async () => {
    const base = await basePlan();
    const rolling = DeployPlanSchema.safeParse({
      ...base,
      deploy: { ...base.deploy, strategy: "rolling" },
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(rolling.success).toBe(false);
    expect(
      rolling.error?.issues.find((i) => i.path.join(".") === "deploy.strategy")?.message,
    ).toMatch(/recreate/i);

    const withScaling = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      scaling: { loadBalancer: { kind: "edge", policy: "round_robin" } },
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(withScaling.success).toBe(false);
    expect(withScaling.error?.issues.find((i) => i.path.join(".") === "scaling")?.message).toMatch(
      /single stateful container/i,
    );

    const withExtraCopy = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      servers: [
        {
          name: "copy-2",
          target: {
            provider: "hetzner",
            mode: "vps-compose",
            location: "nbg1",
            serverType: "cx23",
            backups: false,
          },
        },
      ],
      app: { ...base.app, servers: ["copy-2"] },
      gameServer: { agent: VALID_FULL_AGENT },
    });
    expect(withExtraCopy.success).toBe(false);
    expect(
      withExtraCopy.error?.issues.find((i) => i.path.join(".") === "app.servers")?.message,
    ).toMatch(/single stateful container/i);
  });

  it.each([
    "game-agent",
    "game-agent-extra",
    "agent",
    "edge",
    "services",
    "tls",
    "opscrew",
    "game-backups",
    "game-control",
    "backups",
    "crontab",
    "compose.yaml",
    "game-agent/nested",
    "agent/sub",
  ])("refuses reserved OpsCrew runtime name %j for dataDir (N3)", (badDataDir) => {
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      dataDir: badDataDir,
      allowedActions: ["status"],
    });
    expect(parsed.success, badDataDir).toBe(false);
  });

  it.each([
    "config/settings.json",
    "config/game.yaml",
    "config/game.yml",
    "config/world.toml",
    "config/server.xml",
    "server",
  ])(
    "refuses unsupported structured config file extension %j in writableConfigs (S5)",
    (badCfg) => {
      const parsed = GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["config-edit"],
        writableConfigs: [{ path: badCfg, allowedKeys: ["motd"] }],
      });
      expect(parsed.success, badCfg).toBe(false);
    },
  );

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
        { path: "server.properties", allowedKeys: ["difficulty"] },
      ],
    });
    expect(dupPaths.success).toBe(false);
  });

  it.each([
    // Compose $ interpolation & short-volume syntax exploits (review-177 #1)
    "${U:-..}/${U:-.env}",
    "${APP_DIR}/server.properties",
    "$HOME/server.properties",
    "config:ro",
    "config,type=bind",
    "config with spaces/server.properties",
    "config//server.properties",
    "config/",
    // Absolute, drive letters, backslashes, traversal, dot segments
    "/etc/passwd",
    "/srv/apps/game/server.properties",
    "C:/game/server.properties",
    "config\\server.properties",
    "..",
    "../app.env",
    "config/../../.env",
    ".",
    "./",
    "./server.properties",
    // Env, certs, keys, SSH, git, netrc, opscrew, secrets at any segment
    ".env",
    "sub/.env",
    ".env.local",
    "app.env",
    "agent.env",
    "config/game.env",
    "tls/server.pem",
    "private.key",
    "keystore.p12",
    "cert.pfx",
    "truststore.jks",
    "secrets.yaml",
    "config/secrets.json",
    "secrets/db.toml",
    "config/secrets/override.toml",
    "opscrew/plan.yaml",
    "OPSCREW/declared.yaml",
    ".ssh/authorized_keys",
    "keys/authorized_keys",
    "id_rsa",
    "keys/id_rsa.pub",
    "id_ed25519",
    "keys/id_ed25519",
    ".netrc",
    "sub/.netrc",
    ".git/config",
    "repo/.git/HEAD",
  ])("refuses forbidden relative path %j", (badPath) => {
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: badPath, allowedKeys: ["motd"] }],
    });
    expect(parsed.success, badPath).toBe(false);

    const badDataDir = GameServerAgentSchema.safeParse({
      enabled: true,
      dataDir: badPath,
      allowedActions: ["status"],
    });
    expect(badDataDir.success, `dataDir: ${badPath}`).toBe(false);
  });

  it.each([
    ["config-lgsm/x/common.cfg", "shell scripts"],
    ["lgsm/config-lgsm/x/x.cfg", "shell scripts"],
    ["LGSM/server.cfg", "shell scripts"],
    ["serverfiles/Config-LGSM/x/x.cfg", "shell scripts"],
    ["secrets-common.cfg", "hold secrets"],
    ["config-lgsm/x/Secrets-x.cfg", "shell scripts"],
    ["serverfiles/SECRETS-armarserver.cfg", "hold secrets"],
    [".tmux.conf", "not as a game config"],
    ["serverfiles/.profile.cfg", "not as a game config"],
    [".config/tmux/tmux.conf", "not as a game config"],
    [".config/TMUX/tmux.conf", "not as a game config"],
    [".config/environment.d/game.conf", "not as a game config"],
    [".config/systemd/user/game.conf", "not as a game config"],
    [".config/pip/pip.conf", "not as a game config"],
    [".PIP/pip.conf", "not as a game config"],
    [".gnupg/gpg.conf", "not as a game config"],
    ["home/gnupg/gpg.conf", "not as a game config"],
  ])("keeps LinuxGSM's own config file %j out of writableConfigs", (badPath, why) => {
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: badPath, allowedKeys: ["motd"] }],
    });
    expect(parsed.success, badPath).toBe(false);
    const message = parsed.error?.issues[0]?.message ?? "";
    expect(message).toContain(why);
    expect(message).toContain("remove");
  });

  it.each([
    ["config-lgsm/x/common.cfg", "shell scripts"],
    ["lgsm/config-lgsm/x/x.cfg", "shell scripts"],
    ["LGSM/version.txt", "shell scripts"],
    ["secrets-common.cfg", "hold secrets"],
    ["serverfiles/Secrets-x.cfg", "hold secrets"],
    [".tmux.conf", "not as a game config"],
    [".config/tmux/tmux.conf", "not as a game config"],
    ["Systemd/version.txt", "not as a game config"],
  ])("keeps LinuxGSM's own file %j out of buildMarkerPath", (badPath, why) => {
    const parsed = GameServerAgentSchema.safeParse({
      ...VALID_FULL_AGENT,
      updateLimits: { ...VALID_FULL_AGENT.updateLimits, buildMarkerPath: badPath },
    });
    expect(parsed.success, badPath).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["updateLimits", "buildMarkerPath"]);
    const message = parsed.error?.issues[0]?.message ?? "";
    expect(message).toContain(why);
    expect(message).toContain("choose another marker file");
  });

  it.each([
    "version.txt",
    "steamapps/appmanifest_294420.acf",
    "lgsm-version.txt",
    ".klei/DoNotStarveTogether/version.txt",
  ])("still accepts the game's own build marker %j", (goodPath) => {
    const parsed = GameServerAgentSchema.safeParse({
      ...VALID_FULL_AGENT,
      updateLimits: { ...VALID_FULL_AGENT.updateLimits, buildMarkerPath: goodPath },
    });
    expect(parsed.success, goodPath).toBe(true);
  });

  it.each([
    "serverfiles/server.cfg",
    "lgsm-notes.txt",
    "config/lgsmish/server.cfg",
    "secretsauce.cfg",
    ".klei/DoNotStarveTogether/Cluster_1/cluster.ini",
    ".config/unity3d/Company/Game/prefs.txt",
    "tmux-notes.txt",
  ])("still grants the game's own config file %j", (goodPath) => {
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: goodPath, allowedKeys: ["motd"] }],
    });
    expect(parsed.success, goodPath).toBe(true);
  });

  it.each([
    "PASSWORD",
    "PASS",
    "PW",
    "PWD",
    "SECRET",
    "TOKEN",
    "KEY",
    "AUTH",
    "CREDENTIAL",
    "PRIVATE",
    "SALT",
    "WEBHOOK",
    "DSN",
    "COOKIE",
    "SESSION",
    "CERT",
    "RCON_PASSWORD",
    "ADMIN_PASSWORD",
    "API_KEY",
    "rcon.password",
    "rconPassword",
    "admin-pass",
    "serverpass",
    "joinpass",
    "serverpw",
    "admin_pw",
    "discord_webhook",
    "sentry_dsn",
    "session_id",
    "auth_cookie",
    "tls_cert",
    "hash_salt",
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
    "spawn-protection",
    "white-list",
    "tick-rate",
  ])("allows safe non-secret config key %j", (goodKey) => {
    expect(isSecretGameConfigKey(goodKey), goodKey).toBe(false);
    const parsed = GameServerAgentSchema.safeParse({
      enabled: true,
      allowedActions: ["config-edit"],
      writableConfigs: [{ path: "server.properties", allowedKeys: [goodKey] }],
    });
    expect(parsed.success, goodKey).toBe(true);
  });

  it("enforces worldDir, updateLimits, backupLimits, numeric boundaries, and non-overlap rules", () => {
    // game-update requires updateLimits, backupLimits, and worldDir
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
      }).success,
    ).toBe(false);

    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    // world-backup requires worldDir and backupLimits
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        allowedActions: ["world-backup"],
        worldDir: "world",
      }).success,
    ).toBe(false);

    // requireBackupFirst must be literal true
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: false },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);

    // backupLimits.dir MUST NOT overlap worldDir (equal, ancestor, descendant)
    for (const [worldDir, backupDir] of [
      ["world", "world"],
      ["world", "world/backups"],
      ["saves/world", "saves"],
    ] as const) {
      expect(gamePathsOverlap(worldDir, backupDir)).toBe(true);
      const overlap = GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir,
        allowedActions: ["world-backup"],
        backupLimits: { dir: backupDir },
      });
      expect(overlap.success, `${worldDir} vs ${backupDir}`).toBe(false);
      expect(overlap.error?.issues[0]?.path).toEqual(["backupLimits", "dir"]);
    }

    // backupLimits.dir MUST NOT overlap any writableConfigs path (equal, ancestor, descendant)
    for (const [cfgPath, backupDir] of [
      ["config/server.properties", "config"],
      ["config/server.properties", "config/server.properties"],
      ["config/sub/game.ini", "config"],
    ] as const) {
      const overlap = GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["config-edit", "world-backup"],
        writableConfigs: [{ path: cfgPath, allowedKeys: ["motd"] }],
        backupLimits: { dir: backupDir },
      });
      expect(overlap.success, `${cfgPath} vs ${backupDir}`).toBe(false);
      expect(overlap.error?.issues[0]?.path).toEqual(["backupLimits", "dir"]);
    }

    // numeric bounds
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 59 },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["game-update"],
        updateLimits: { requireBackupFirst: true, minFreeDiskMb: 99 },
        backupLimits: { dir: "backups" },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", maxCount: 0 },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", maxCount: 101 },
      }).success,
    ).toBe(false);
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["world-backup"],
        backupLimits: { dir: "backups", minFreeDiskMb: 50 },
      }).success,
    ).toBe(false);

    // exact lower/upper bounds accepted
    expect(
      GameServerAgentSchema.safeParse({
        enabled: true,
        worldDir: "world",
        allowedActions: ["game-update", "world-backup"],
        updateLimits: { requireBackupFirst: true, minIntervalSeconds: 60, minFreeDiskMb: 100 },
        backupLimits: { dir: "backups", maxCount: 100, minFreeDiskMb: 100 },
      }).success,
    ).toBe(true);
  });

  it("refuses enabled gameServer.agent on unsupported targets and previews, while allowing enabled: false", async () => {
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
      const baseline = DeployPlanSchema.safeParse(plan);
      expect(baseline.error?.issues ?? [], `${label} baseline`).toEqual([]);

      // Disabled agent is allowed on any target (nothing is installed).
      const disabled = DeployPlanSchema.safeParse({
        ...plan,
        gameServer: { agent: { ...VALID_FULL_AGENT, enabled: false } },
      });
      expect(disabled.error?.issues ?? [], `${label} disabled`).toEqual([]);

      // Enabled agent is refused on non-server targets.
      const enabled = DeployPlanSchema.safeParse({
        ...plan,
        gameServer: { agent: VALID_FULL_AGENT },
      });
      expect(enabled.success, label).toBe(false);
      const issue = enabled.error?.issues.find((i) => i.path.join(".") === "gameServer.agent");
      expect(issue?.message, label).toMatch(/cloud server.*own Linux server/i);
    }

    const previewDisabled = DeployPlanSchema.safeParse({
      ...previewPlanOf(base),
      gameServer: { agent: { ...VALID_FULL_AGENT, enabled: false } },
    });
    expect(previewDisabled.error?.issues ?? []).toEqual([]);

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

describe("gameServer.agent.console: how console-command reaches the game", () => {
  it("stays absent when not set, and takes attach, linuxgsm or rcon", () => {
    expect(GameServerAgentSchema.parse(VALID_FULL_AGENT)).not.toHaveProperty("console");
    for (const kind of GAME_SERVER_CONSOLES) {
      const rcon = kind === "rcon" ? { rcon: { port: 25575, passwordVar: "RCON_PASSWORD" } } : {};
      expect(
        GameServerAgentSchema.parse({ ...VALID_FULL_AGENT, console: kind, ...rcon }).console,
      ).toBe(kind);
    }
    const parsed = GameServerAgentSchema.safeParse({ ...VALID_FULL_AGENT, console: "telnet" });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["console"]);
  });

  it("takes rcon's port and password variable exactly when console is rcon", () => {
    expect(GAME_SERVER_CONSOLES).toContain("rcon");
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD" };
    expect(
      GameServerAgentSchema.parse({ ...VALID_FULL_AGENT, console: "rcon", rcon }),
    ).toMatchObject({ console: "rcon", rcon });
    expect(GameServerAgentSchema.parse(VALID_FULL_AGENT)).not.toHaveProperty("rcon");

    const missing = GameServerAgentSchema.safeParse({ ...VALID_FULL_AGENT, console: "rcon" });
    expect(missing.error?.issues.map((i) => i.path)).toEqual([["rcon"]]);
    expect(missing.error?.issues[0]?.message).toMatch(/is required with console: rcon/);

    for (const kind of ["attach", "linuxgsm", undefined]) {
      const parsed = GameServerAgentSchema.safeParse({ ...VALID_FULL_AGENT, console: kind, rcon });
      expect(
        parsed.error?.issues.map((i) => i.path),
        String(kind),
      ).toEqual([["rcon"]]);
      expect(parsed.error?.issues[0]?.message).toMatch(/is only for console: rcon/);
    }
  });

  it("refuses an rcon port outside 1–65535, a password variable that isn't a variable name, or another field", () => {
    const withRcon = (rcon: Record<string, unknown>) =>
      GameServerAgentSchema.safeParse({ ...VALID_FULL_AGENT, console: "rcon", rcon });
    for (const port of [0, 65536, 25575.5, "25575"]) {
      expect(withRcon({ port, passwordVar: "RCON_PASSWORD" }).error?.issues[0]?.path).toEqual([
        "rcon",
        "port",
      ]);
    }
    for (const passwordVar of ["RCON-PASSWORD", "1PASS", "", "RCON PASSWORD"]) {
      expect(withRcon({ port: 25575, passwordVar }).error?.issues[0]?.path).toEqual([
        "rcon",
        "passwordVar",
      ]);
    }
    expect(withRcon({ port: 25575 }).error?.issues[0]?.path).toEqual(["rcon", "passwordVar"]);
    expect(
      withRcon({ port: 25575, passwordVar: "RCON_PASSWORD", password: "x" }).error?.issues[0]?.code,
    ).toBe("unrecognized_keys");
  });

  it("keeps appDataPath apart from the game's tmux folder, whatever the deploy user's UID, with linuxgsm alone", () => {
    expect(GAME_APP_TMUX_ROOT).toBe("/tmp");
    for (const appDataPath of ["/tmp", "/tmp/tmux-1000", "/tmp/tmux-1001/world", "/tmp/game"]) {
      const linuxgsm = { ...VALID_FULL_AGENT, console: "linuxgsm", appDataPath };
      const parsed = GameServerAgentSchema.safeParse(linuxgsm);
      expect(parsed.success, appDataPath).toBe(false);
      expect(parsed.error?.issues[0]?.path, appDataPath).toEqual(["appDataPath"]);
      expect(GameServerAgentSchema.safeParse({ ...linuxgsm, console: "attach" }).success).toBe(
        true,
      );
    }
  });
});

describe("gameServer.agent.appDataPath: where the game's container sees the shared data folder", () => {
  const ownBuild = {
    builder: "own-dockerfile" as const,
    chosen: "auto" as const,
    reason: "Dockerfile found",
    runtime: { language: "other" as const },
    probe: "none" as const,
    workdir: "/app",
  };

  it("defaults to /game-data and accepts another absolute container folder", () => {
    expect(GameServerAgentSchema.parse(VALID_FULL_AGENT).appDataPath).toBe(
      DEFAULT_GAME_APP_DATA_PATH,
    );
    expect(DEFAULT_GAME_APP_DATA_PATH).toBe("/game-data");
    expect(
      GameServerAgentSchema.parse({ ...VALID_FULL_AGENT, appDataPath: "/data" }).appDataPath,
    ).toBe("/data");
  });

  it("refuses a relative, traversing, root, system or control-folder path", () => {
    for (const appDataPath of [
      "data",
      "/",
      "/etc",
      "/proc/game",
      "/data/../etc",
      "/data:ro",
      "/game data",
      "/opscrew-control",
      "/opscrew-control/world",
    ]) {
      const parsed = GameServerAgentSchema.safeParse({ ...VALID_FULL_AGENT, appDataPath });
      expect(parsed.success, appDataPath).toBe(false);
      expect(parsed.error?.issues[0]?.path, appDataPath).toEqual(["appDataPath"]);
    }
  });

  it("refuses a storage folder of the app at the same path, inside it or around it", async () => {
    const base = await basePlan();
    const plan = (storage: Record<string, unknown>, appDataPath = "/data") => ({
      ...base,
      app: { ...base.app, build: ownBuild },
      deploy: recreateDeploy(base),
      storage,
      gameServer: { agent: { ...VALID_FULL_AGENT, appDataPath } },
    });
    const at = (parsed: ReturnType<typeof DeployPlanSchema.safeParse>) =>
      (parsed.error?.issues ?? [])
        .filter((issue) => issue.path.join(".") === "gameServer.agent.appDataPath")
        .map((issue) => issue.message);

    for (const [storage, field] of [
      [{ volumes: [{ name: "world", dir: "/data" }] }, "storage.volumes[0].dir"],
      [{ volumes: [{ name: "saves", dir: "/data/saves" }] }, "storage.volumes[0].dir"],
      [{ files: { dir: "/srv" }, volumes: [{ name: "x", dir: "/x" }] }, undefined],
      [{ sqlite: { dir: "/data/db" } }, "storage.sqlite.dir"],
      [{ files: { dir: "/data" } }, "storage.files.dir"],
    ] as const) {
      const messages = at(DeployPlanSchema.safeParse(plan(storage)));
      if (field === undefined) {
        expect(messages, JSON.stringify(storage)).toEqual([]);
        continue;
      }
      expect(messages, field).toHaveLength(1);
      expect(messages[0], field).toContain(field);
      expect(messages[0], field).toContain("shared game-data folder");
    }
    // A folder around it, and a relative one resolved against the image's working folder.
    expect(
      at(DeployPlanSchema.safeParse(plan({ files: { dir: "/srv" } }, "/srv/game"))),
    ).toHaveLength(1);
    expect(
      at(DeployPlanSchema.safeParse(plan({ files: { dir: "saves" } }, "/app/saves"))),
    ).toHaveLength(1);
    // The default path is checked too.
    expect(
      at(
        DeployPlanSchema.safeParse(
          plan({ volumes: [{ name: "gd", dir: "/game-data" }] }, "/game-data"),
        ),
      ),
    ).toHaveLength(1);
    // The image's own folder (build.workdir /app), or a folder around it, would hide its code.
    expect(at(DeployPlanSchema.safeParse(plan({}, "/app")))).toEqual([
      "must not be the app's own folder (/app): the shared game-data folder mounted there would hide the app's code from its image; set appDataPath to another folder, such as /data",
    ]);
    expect(at(DeployPlanSchema.safeParse(plan({}, "/app/data")))).toEqual([]);
    const nested = DeployPlanSchema.safeParse({
      ...plan({}, "/srv"),
      app: { ...base.app, build: { ...ownBuild, workdir: "/srv/game" } },
    });
    expect(at(nested)).toEqual([
      "must not contain the app's own folder (/srv/game): the shared game-data folder mounted at /srv would hide the app's code from its image; set appDataPath to another folder, such as /data",
    ]);
    // A disabled agent mounts nothing, so nothing is refused.
    const disabled = DeployPlanSchema.safeParse({
      ...plan({ volumes: [{ name: "world", dir: "/data" }] }),
      gameServer: { agent: { ...VALID_FULL_AGENT, enabled: false, appDataPath: "/data" } },
    });
    expect(disabled.error?.issues ?? []).toEqual([]);
  });

  it("leaves a companion's own mount at the same path alone: it is another container", async () => {
    const base = await basePlan();
    const parsed = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      storage: { volumes: [{ name: "cache", dir: "cache" }] },
      companions: [
        {
          name: "valkey",
          image: { repository: "valkey/valkey", tag: "8", digest: `sha256:${"a".repeat(64)}` },
          memoryMb: 128,
          volumes: [{ volume: "cache", target: "/data" }],
        },
      ],
      gameServer: { agent: { ...VALID_FULL_AGENT, appDataPath: "/data" } },
    });
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});
