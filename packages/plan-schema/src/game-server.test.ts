// biome-ignore-all lint/suspicious/noTemplateCurlyInString: testing Docker Compose interpolation payload rejection.
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { CLOUD_PROVIDER_IDS } from "@opscrew/contracts";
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
  DOCKER_COMMAND_RCON_PROTOCOLS,
  formatGameConfigPointer,
  GAME_APP_TMUX_ROOT,
  GAME_CONFIG_FORMATS,
  GAME_CONFIG_LIMITS,
  GAME_CONTROL_HANDLER_IDS,
  GAME_CONTROL_HANDLERS,
  GAME_CONTROL_ID_RE,
  GAME_CONTROL_LIMITS,
  GAME_CONTROL_PARAM_NAME_RE,
  GAME_MIGRATION_ID_RE,
  GAME_MIGRATION_STEPS,
  GAME_QUERY_PROTOCOLS,
  GAME_RCON_DIALECT_IDS,
  GAME_RCON_DIALECTS,
  GAME_RCON_PROTOCOLS,
  GAME_SERVER_ACTIONS,
  GAME_SERVER_CONSOLES,
  GameControlSchema,
  GameMigrationArchiveSchema,
  GameMigrationFromSchema,
  GameMigrationSchema,
  GameMigrationStepSchema,
  GameQueryProtocolSchema,
  GameServerAgentSchema,
  GameServerQuerySchema,
  GameServerRconSchema,
  GameServerSchema,
  gameConfigPointerIssue,
  gameControlDialectIssue,
  gamePathsOverlap,
  gameRconPermission,
  gameRconZeroId,
  gameServerAgentOf,
  gameServerMigrationOf,
  isSecretGameConfigKey,
  LINUXGSM_PORT_NAME_RE,
  LINUXGSM_PORT_VARIABLE_RE,
  LINUXGSM_RCON_PROTOCOLS,
  LinuxGsmConfigSchema,
  linuxGsmOf,
  parseGameConfigPointer,
  readArtifact,
} from "./index";
import { toJsonSchemas } from "./json-schema";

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
    ...["script-debugger-passcode", "text-filtering-config", "keyPassphrase"],
    "privateKey",
    "rconpassword",
    ...["pass", "rconpass", "serverPass", "lobbypass", "LobbyPass", "ByPass"],
    // Tickets a game sells stay secret-shaped, and so does a compound of an ordinary word.
    ...[
      "gamepass",
      "battlepass",
      "seasonpass",
      "multipass",
      "bandpass",
      "mycompass",
      "CompassPass",
    ],
    ...[
      "compass_pass",
      "Overpass_Token",
      "Bypass_Password",
      "bypass_key",
      "BypassToken",
      "bypass_pass",
    ],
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
    ...["bypass", "BYPASS", "Bypass_X", "rcon_bypass", "Bypass_Buildable_Placement"],
    ...["compass", "ShowCompass", "SafehouseAllowTrepass", "allow_trespass", "Encompass"],
    ...["overpass", "UNDERPASS", "surpass", "gyrocompass", "astrocompass"],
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

describe("typed writableConfigs entries (feature 089, ADR 0043 2026-12-16 amendment)", () => {
  const sha256 = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");

  /** An enabled agent granting `config-edit` on `entries`. */
  const agentWith = (...entries: unknown[]) => ({
    enabled: true,
    allowedActions: ["status", "config-edit"],
    writableConfigs: entries,
  });

  /** Every issue of parsing `agent`, as `path: message`. */
  const issuesOf = (agent: unknown) =>
    (GameServerAgentSchema.safeParse(agent).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  const typed = (
    format: string,
    path: string,
    fields: unknown[],
    extra: Record<string, unknown> = {},
  ) => ({ path, format, fields, ...extra });

  const intField = (pointer: string, extra: Record<string, unknown> = {}) => ({
    pointer,
    type: "integer",
    min: 0,
    max: 100,
    ...extra,
  });

  /** One field of `file`, refused at its pointer. */
  const pointerIssues = (format: string, file: string, field: Record<string, unknown>) =>
    issuesOf(agentWith(typed(format, file, [field])));

  describe("byte identity for plans without typed entries", () => {
    const fixtures = path.resolve(import.meta.dirname, "__fixtures__");

    // Recorded before typed entries existed: values at 0f00430db, schemas at a53d7ce1f (main);
    // the plan and declared schemas re-pinned at e3f913f3a, after feature 085's Ruby fields,
    // and the architecture, declared and plan schemas re-pinned after feature 087's Elixir fields.
    // The declared schema re-pinned after feature 091's T9113 reworded game.rcon's description.
    // The declared and plan schemas re-pinned after #629's security.probeRule.
    // The plan schema re-pinned after feature 113's environment.previews.privateImage.
    // The plan schema re-pinned after feature 127's environment.encryptedFiles.
    // The plan schema re-pinned after #785's retarget.from.scheduleStop.
    const BEFORE = {
      "plan.yaml": "840f365f6c73e5be81fb61baacbfec35e975bebfb6afb456049316dd85e5bcb0",
      "plan-no-web.yaml": "9bbfd275ca0d97932755b8df04561a81de0515c2bf38aadb1107515ab7caee0e",
      "before-placement/plan-cloudflare-workers.yaml":
        "64a810a1e3a5f766632c3e7a7a7395313d9ab57e0803cf20336179ffe93e28ff",
      "before-placement/plan-digitalocean.yaml":
        "0202db171fcfa48d3428b19cb579e4709aed7420992fbc6ff9f0fd3391a576b6",
      "before-placement/plan-github-pages.yaml":
        "321ae55e8ffe8cd10a1c77d7fd1df3f656f40b58df1de373334e9824bfadcf3c",
      "before-placement/plan-hetzner.yaml":
        "bb9748bc1cfcdb028ae0651b6a64b3c5cf9863618e76300a1f64340f932d5235",
      "before-placement/plan-localhost.yaml":
        "36d0ac144d4b0e505f0ddd2d75f9fa081c1868be549725ae75531da2e66f233f",
      "before-placement/plan-own.yaml":
        "4b9540df526f4e39d545f6299877ef7bed5e1049c25045973d2106eb2000a16c",
      "before-placement/plan-portainer.yaml":
        "215d16431302e70e6a1ef871331534ff580886502a2870a44a86561f1264d2cf",
      "legacy plan": "c364173f1ac479f638a64a38bc0b52773171b8ae6268e5b425f88079c4716201",
      "legacy declared": "c9d05b3dca2b23f56949696be582431769dc9f92a2f5f4deef41fcd6deddae82",
      "schema app": "50defe16a399ff2e902248f47eb3bffcd4c9ed04d28fbc2c0c7d87b315df405c",
      "schema declared": "fd4d756ec99151ab0c6a80b173a5d75838999b3d539c693d0aefd241dc3705b5",
      "schema architecture": "1bb6131eac5776f8e38829b7fc6312569aef702fe20bb94641701b6192073d3d",
      "schema requirements": "09e6e326aaa604422b02f4a6caec9c95859a800c5224b90cc09c0273bace58e5",
      "schema plan": "5a43c94bccd8dfec90aaf87af07ebfd03e01fb9c72038c5dfdb96e6825921534",
      "schema credentials": "af61145a075699203195868646dcc112147808ea51c9d8c436b9b357fd34962c",
    };

    it("parses every fixture plan and a legacy plan and declared app to the same value", async () => {
      const files = [
        "plan.yaml",
        "plan-no-web.yaml",
        ...(await readdir(path.join(fixtures, "before-placement"))).map(
          (file) => `before-placement/${file}`,
        ),
      ];
      const now: Record<string, string> = {};
      for (const file of files) {
        now[file] = sha256(await readArtifact("plan", path.join(fixtures, file)));
      }
      const base = await basePlan();
      now["legacy plan"] = sha256(
        DeployPlanSchema.parse({
          ...base,
          deploy: recreateDeploy(base),
          gameServer: { agent: VALID_FULL_AGENT },
        }),
      );
      const entry = { path: "server.cfg", allowedKeys: ["hostname", "maxplayers"] };
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          console: "linuxgsm",
          agent: {
            enabled: true,
            allowedActions: ["status", "config-edit"],
            writableConfigs: [entry],
          },
        },
      });
      // The recorded value named serverfiles/server.cfg, which a declared app may no longer do
      // (#559): only the path is put back, so the hash still covers everything else.
      const agent = declared.game?.agent;
      const parsed = agent && "writableConfigs" in agent ? agent.writableConfigs?.[0] : undefined;
      expect(parsed).toEqual(entry);
      if (parsed !== undefined) parsed.path = "serverfiles/server.cfg";
      now["legacy declared"] = sha256(declared);
      const expected = Object.fromEntries(
        Object.entries(BEFORE).filter(([name]) => !name.startsWith("schema ")),
      );
      expect(now).toEqual(expected);
    });

    it("changes the generated schemas only by the typed entry beside the legacy one", () => {
      const typedBranches: unknown[] = [];
      const queries: unknown[] = [];
      const controls: unknown[] = [];
      const protocols: unknown[] = [];
      const dialects: unknown[] = [];
      const rconCommands: unknown[] = [];
      const linuxGsmFields: Record<string, unknown[]> = {
        diskGb: [],
        ports: [],
        portOffset: [],
        startScript: [],
      };
      const sharedPorts: unknown[] = [];
      const sharedWeb: unknown[] = [];
      const gameRuntimeRecords: unknown[] = [];
      const migrations: unknown[] = [];
      const declaredConfigs: unknown[] = [];
      const declaredBuildMarkers: unknown[] = [];
      const webCopies: unknown[] = [];
      const encryptedNetworks: unknown[] = [];
      const streaming: unknown[] = [];
      /**
       * The schema with each `writableConfigs` union put back to its legacy branch, each
       * agent's optional `query` (feature 090) and `controls` and each `rcon`'s optional
       * `protocol` and `dialect` (feature 091) and `commands` (#666) left out,
       * `gameServer.migration` (feature 092)
       * left out, feature 088's optional compiled build fields and feature 086's `jsRuntime` and
       * `denoPermissions` left out, and each linuxgsm's optional `diskGb`, `ports` and
       * `portOffset` and each cloud target's optional `sharedPorts` (feature 094) and
       * `sharedWeb`, and the deployment's `webPortsOpenTo` (feature 108) left out, the web app's
       * optional `replicas` and each Swarm target's `overlayEncrypted` (feature 113) left out, and
       * the declared app's optional `game.writableConfigs` (#559), `game.buildMarkerPath` (#635)
       * and each linuxgsm's optional `startScript` (#609) left out, and the app's optional
       * `streaming` left out.
       */
      const laterBuildKeys = new Set([
        "jvmMaxRamPercentage",
        "javaNativeImage",
        "goCgoEnabled",
        "dotnetNativeAot",
        "jsRuntime",
        "denoPermissions",
      ]);
      /** The cloud providers of that time: a later one's package alone adds it (ADR 0041). */
      const providersThen: readonly string[] = [
        "hetzner",
        "digitalocean",
        "contabo",
        "ovhcloud",
        "kamatera",
        "linode",
        "vultr",
        "scaleway",
        "upcloud",
        "ionos",
        "netcup",
        "proxmox",
        "ovhcloudvps",
      ];
      const providersSince = new Set<unknown>([
        ...CLOUD_PROVIDER_IDS.filter((id) => !providersThen.includes(id)),
        // Feature 111: existing Kubernetes cluster target.
        "kubernetes",
      ]);
      const legacyOnly = (node: unknown): unknown => {
        if (Array.isArray(node)) {
          const then = node.filter((one) => !providersSince.has(one));
          // Feature 119: the buckets' providers have the registry's order.
          if (then.join() === "r2,hetzner,digitalocean,contabo,garage") {
            return ["r2", "digitalocean", "hetzner", "contabo", "garage"];
          }
          return then.map(legacyOnly);
        }
        if (typeof node !== "object" || node === null) return node;
        const out: Record<string, unknown> = {};
        const gameServerProperties = "linuxgsm" in node && "agent" in node && "migration" in node;
        const agentProperties = "allowedActions" in node && "query" in node;
        const declaredGameProperties =
          "linuxgsm" in node && "agent" in node && "writableConfigs" in node;
        const rconProperties = "passwordVar" in node && "protocol" in node;
        const linuxGsmProperties = "serverScript" in node && "ports" in node;
        const cloudTargetProperties = "serverType" in node && "sharedPorts" in node;
        const buildProperties = "builder" in node && "jvmMaxRamPercentage" in node;
        for (const [key, value] of Object.entries(node)) {
          // Feature 098: the plan's `designOption`, which the declared app names only to refuse it.
          if (key === "designOption" && "schemaVersion" in node) continue;
          // Feature 103: the app as a mail server, in the plan and in the declared app.
          if (key === "mailServer" && "schemaVersion" in node) continue;
          const linuxGsmField = linuxGsmProperties ? linuxGsmFields[key] : undefined;
          if (linuxGsmField !== undefined) {
            linuxGsmField.push(value);
            continue;
          }
          if (cloudTargetProperties && key === "sharedPorts") {
            sharedPorts.push(value);
            continue;
          }
          // And `deployment.webPortsOpenTo`, whom the last apply opened the web ports to.
          if (
            (cloudTargetProperties && key === "sharedWeb") ||
            ("lastApplyAt" in node && key === "webPortsOpenTo")
          ) {
            sharedWeb.push(value);
            continue;
          }
          // Issue #632: `deployment.gameRuntime`, recorded for games by provision/migrate.
          if ("lastApplyAt" in node && key === "gameRuntime") {
            gameRuntimeRecords.push(value);
            continue;
          }
          if (gameServerProperties && key === "migration") {
            migrations.push(value);
            continue;
          }
          if (declaredGameProperties && key === "writableConfigs") {
            declaredConfigs.push(value);
            continue;
          }
          if (declaredGameProperties && key === "buildMarkerPath") {
            declaredBuildMarkers.push(value);
            continue;
          }
          if (agentProperties && key === "query") {
            queries.push(value);
            continue;
          }
          if (agentProperties && key === "controls") {
            controls.push(value);
            continue;
          }
          if (rconProperties && key === "protocol") {
            protocols.push(value);
            continue;
          }
          if (rconProperties && key === "dialect") {
            dialects.push(value);
            continue;
          }
          if (rconProperties && key === "commands") {
            rconCommands.push(value);
            continue;
          }
          // Feature 091's rcon.zeroId (#505).
          if (rconProperties && key === "zeroId") continue;
          if (buildProperties && laterBuildKeys.has(key)) {
            continue;
          }
          // Feature 100: PgBouncer's optional limits beside `pooler`.
          if ("pooler" in node && (key === "poolSize" || key === "maxClients")) continue;
          // Feature 085: the Ruby runtimes its release gate opened, and T8508's build secret.
          if (key === "rubyRuntime" && buildProperties) {
            out[key] = { ...(legacyOnly(value) as object), enum: [] };
            continue;
          }
          // Feature 083: Swoole and RoadRunner, which its release gate opened.
          if (key === "phpRuntime" && buildProperties) {
            const runtime = value as { enum: string[] };
            out[key] = {
              ...(legacyOnly(value) as object),
              enum: runtime.enum.filter((name) => name !== "swoole" && name !== "roadrunner"),
            };
            continue;
          }
          // Feature 086: the health probes of Bun's and Deno's images, which hold no `node`.
          if (key === "probe" && buildProperties) {
            const probe = value as { enum: string[] };
            out[key] = {
              ...(legacyOnly(value) as object),
              enum: probe.enum.filter((tool) => tool !== "bun" && tool !== "deno"),
            };
            continue;
          }
          if (key === "description" && typeof value === "string") {
            // Feature 086 took the secret for a JavaScript runtime too.
            out[key] = value
              .replace("COMPOSER_AUTH, a Ruby or JavaScript app's NPM_TOKEN)", "COMPOSER_AUTH)")
              // Issue #600 took RCON to bare metal too.
              .replace(
                "RCON; on bare metal only for the games OpsCrew sets RCON up for, in game.agent)",
                "RCON, Docker runtime only)",
              )
              // Issue #666's rcon.commands.
              .replace(
                " With console: linuxgsm, commands: true sends console-command over RCON too, so its reply carries the game's answer.",
                "",
              )
              .replace(
                "(declare that variable in app.env only with commands: true, and with secret: true),",
                "(never declare that variable in app.env),",
              );
            continue;
          }
          // Feature 100: PgBouncer's optional limits beside `pooler`.
          if ("pooler" in node && (key === "poolSize" || key === "maxClients")) continue;
          // Feature 100: `scaling.workerAutoscale` and `scaling.pool` beside `scaling.autoscale`.
          if ("autoscale" in node && (key === "workerAutoscale" || key === "pool")) continue;
          // Feature 106: `tuning`, the servers it is on, and `tuning` before a move.
          if ("dataEncryption" in node && key === "tuning") continue;
          if ("running" in node && key === "tuning") continue;
          if ("generatedBy" in node && key === "tuned") continue;
          // Feature 120: `adminPorts`, and a page's grant to a device (`access: admin`).
          if (key === "adminPorts" && "schemaVersion" in node) continue;
          if (key === "access" && "device" in node && "service" in node) {
            const access = value as { enum: string[] };
            out[key] = { ...access, enum: access.enum.filter((name) => name !== "admin") };
            continue;
          }
          // Issue #599: the names an edge has its certificates for.
          if ("generatedBy" in node && key === "edgeNames") continue;
          // Feature 105: `retarget.lost`, a move off a server that is gone.
          if ("oldAppStoppedAt" in node && key === "lost") continue;
          // Feature 104: `retarget.from.plan`, the old side's plan during a move to a cloud.
          if ("running" in node && "tuning" in node && key === "plan") continue;
          // Feature 111: existing Kubernetes cluster target in `plan.target` and `retarget.from.target`.
          if (key === "target" && "schemaVersion" in node) {
            const targets = value as {
              oneOf?: { properties?: { provider?: { const?: string } } }[];
            };
            if (Array.isArray(targets.oneOf)) {
              out[key] = legacyOnly({
                ...targets,
                oneOf: targets.oneOf.filter(
                  (branch) => branch.properties?.provider?.const !== "kubernetes",
                ),
              });
              continue;
            }
          }
          // And its `target`, which can be such a cloud's in a move from there.
          if ("running" in node && "tuning" in node && key === "target") {
            const targets = value as { oneOf: { properties: { mode: { const: string } } }[] };
            const managed = ["aws-managed", "azure-managed", "gcp-managed", "kubernetes"];
            out[key] = legacyOnly({
              ...targets,
              oneOf: targets.oneOf.filter(
                ({ properties }) => !managed.includes(properties.mode.const),
              ),
            });
            continue;
          }
          // Feature 100: a pool can stop making servers for the web copies (a maximum of 1).
          if (key === "maxCopies" && "statelessCopies" in node) {
            out[key] = { ...(value as object), minimum: 2 };
            continue;
          }
          // Feature 100: a metric the autoscaler never measured is gone.
          if (key === "metric" && "scaleOutAbove" in node) {
            const metric = value as { enum: string[] };
            out[key] = { ...metric, enum: [...metric.enum, "request_latency_ms"] };
            continue;
          }
          // Feature 109: the app's own client for Google Cloud Storage.
          if (key === "googleStorage" && "objectStorage" in node) continue;
          // Issue #540: what the user chose with `--set`, which a cloud's target keeps.
          if (key === "choices" && "preset" in node && "pins" in node) continue;
          // `target.web.ipv6` of a Portainer target: Caddy's network with IPv6.
          if (key === "ipv6" && "records" in node) continue;
          // `app.publicPortsIpv6`: public ports over IPv6.
          if (key === "publicPortsIpv6" && "publicPorts" in node) continue;
          // Issue #638: the labels of the user's own Bitbucket runner.
          if (key === "runnerLabels" && "pool" in node) continue;
          // Issue #617: how a folder is copied, a companion's shared memory, a new copy's time.
          if (key === "snapshot" && "dir" in node && "purpose" in node) continue;
          if (key === "shmSizeMb" && "memoryMb" in node && "tmpfs" in node) continue;
          if (key === "dependsOn" && "releaseCommand" in node) continue;
          if (key === "healthTimeoutSeconds" && ("drainSeconds" in node || "healthPath" in node)) {
            continue;
          }
          // Issue #664: the release command's own limit.
          if (
            key === "releaseTimeoutMinutes" &&
            ("drainSeconds" in node || "releaseCommand" in node)
          ) {
            continue;
          }
          // Feature 113: how many copies of the web app a Docker Swarm runs (`deployment.replicas`,
          // the database's standby servers, is not it), and its networks' encryption.
          if (key === "replicas" && "releaseCommand" in node) {
            webCopies.push(value);
            continue;
          }
          if (key === "overlayEncrypted" && "swarm" in node) {
            encryptedNetworks.push(value);
            continue;
          }
          // Feature 113 (Wave 2): optional reverse proxy choice on a Portainer Swarm (`target.edge`).
          if (key === "edge" && "environmentId" in node) {
            continue;
          }
          // Feature 113 (Wave 3): optional Swarm publishMode on PublicPortSchema.
          if (key === "publishMode" && "protocol" in node && "containerPort" in node) {
            continue;
          }
          // Feature 112: `deployment.loadBalancer.healthGate` cutover state for adding the gate to an active LB.
          if (key === "healthGate" && "rollbackAt" in node && "stage" in node) continue;
          // Feature 126: `deployment.loadBalancer.unfinished`, a stage whose run stopped.
          if (key === "unfinished" && "rollbackAt" in node && "stage" in node) continue;
          // Feature 126: `deployment.loadBalancer.canaryFront`, a canary's container there.
          if (key === "canaryFront" && "rollbackAt" in node && "stage" in node) continue;
          // Feature 126: `deployment.privateNetwork.joining`, a server whose restart didn't finish.
          if (key === "joining" && "servers" in node && "provider" in node) continue;
          // Feature 120 wave 2: `deployment.publicAdminPages` records provisioned public admin pages.
          if (key === "publicAdminPages" && "lastApplyAt" in node) continue;
          // Feature 116 (T11607): optional `environment.encryptedEnvFile`.
          if (key === "encryptedEnvFile" && "deploySource" in node && "runner" in node) continue;
          // Feature 123: `environment.runner: none`, no pipeline deploys.
          if (key === "runner" && "deploySource" in node) {
            const { enum: runners, ...runner } = value as { enum: string[] };
            out[key] = { ...runner, enum: runners.filter((one) => one !== "none") };
            continue;
          }
          // Feature 113 (T11320): optional `scaling.swarmAutoscale`.
          if (key === "swarmAutoscale" && "autoscale" in node && "workerAutoscale" in node)
            continue;
          // Issue #623: `app.single`, a web process that must never run twice.
          if (key === "single" && "healthCheck" in node && "healthPath" in node) continue;
          // `app.streaming`, an app whose answers never end.
          if (key === "streaming" && "healthCheck" in node && "healthPath" in node) {
            streaming.push(value);
            continue;
          }
          // Issue #650: the check of LinuxGSM's game, the third kind.
          if (key === "healthCheck" && "healthPath" in node) {
            const check = value as { oneOf: unknown[]; description: string };
            out[key] = legacyOnly({
              ...check,
              oneOf: check.oneOf.slice(0, 2),
              description: check.description.replace(
                "process, command or linuxgsm",
                "process or command",
              ),
            });
            continue;
          }
          const items = (value as { items?: { anyOf?: unknown[] } } | null)?.items;
          if (key === "writableConfigs" && items?.anyOf !== undefined) {
            expect(items.anyOf).toHaveLength(2);
            typedBranches.push(items.anyOf[1]);
            out[key] = { ...(value as object), items: items.anyOf[0] };
          } else {
            out[key] = legacyOnly(value);
          }
        }
        return out;
      };
      const schemas = toJsonSchemas();
      const now = Object.fromEntries(
        Object.entries(schemas).map(([kind, schema]) => [
          `schema ${kind}`,
          sha256(legacyOnly(schema)),
        ]),
      );
      const expected = Object.fromEntries(
        Object.entries(BEFORE).filter(([name]) => name.startsWith("schema ")),
      );
      expect(now).toEqual(expected);
      // The plan's gameServer.agent and the declared app's game.agent, each the same new shape.
      expect(typedBranches).toHaveLength(2);
      expect(typedBranches[1]).toEqual(typedBranches[0]);
      expect(typedBranches[0]).toMatchObject({
        type: "object",
        additionalProperties: false,
        required: ["path", "format", "fields"],
        properties: {
          format: { enum: [...GAME_CONFIG_FORMATS] },
          requireStopped: { type: "boolean" },
          fields: { minItems: 1, maxItems: 200, items: { oneOf: expect.any(Array) } },
        },
      });
      // #559: only the declared app's game gains the list on its own, with the agent's entries.
      expect(declaredConfigs).toHaveLength(1);
      expect(declaredConfigs[0]).toMatchObject({
        type: "array",
        items: { anyOf: [expect.any(Object), typedBranches[0]] },
      });
      // #635: only the declared app's game gains the build marker path on its own.
      expect(declaredBuildMarkers).toHaveLength(1);
      expect(declaredBuildMarkers[0]).toMatchObject({
        type: "string",
        minLength: 1,
      });
      // Feature 090: the plan's gameServer.agent and the declared app's game.agent each gain the
      // same optional query, and nothing else changes.
      expect(queries).toHaveLength(2);
      expect(queries[1]).toEqual(queries[0]);
      expect(queries[0]).toEqual({
        type: "object",
        properties: {
          protocol: { type: "string", enum: [...GAME_QUERY_PROTOCOLS] },
          port: { type: "integer", minimum: 1, maximum: 65535 },
        },
        required: ["protocol", "port"],
        additionalProperties: false,
      });
      // Feature 091: the plan's gameServer.agent and the declared app's game.agent each gain the
      // same optional controls, and the plan's and the declared app's rcon (both of the plan's
      // gameServer.agent.rcon, the declared game.agent.rcon and game.rcon) the same optional
      // protocol.
      expect(controls).toHaveLength(2);
      expect(controls[1]).toEqual(controls[0]);
      expect(controls[0]).toMatchObject({
        type: "array",
        maxItems: 32,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "version", "handler"],
          properties: {
            id: { type: "string", pattern: GAME_CONTROL_ID_RE.source },
            version: { type: "integer", minimum: 1, maximum: 999 },
            handler: { enum: [...GAME_CONTROL_HANDLER_IDS] },
            requires: {
              type: "object",
              additionalProperties: false,
              properties: {
                runtime: { enum: ["docker", "linuxgsm"] },
                console: { enum: [...GAME_SERVER_CONSOLES] },
                dialect: { enum: [...GAME_RCON_DIALECT_IDS] },
              },
            },
            params: {
              type: "object",
              propertyNames: { type: "string", pattern: GAME_CONTROL_PARAM_NAME_RE.source },
              additionalProperties: { oneOf: expect.any(Array) },
            },
          },
        },
      });
      expect(protocols).toHaveLength(3);
      for (const protocol of protocols) {
        expect(protocol).toEqual({
          type: "string",
          enum: [...GAME_RCON_PROTOCOLS, ...LINUXGSM_RCON_PROTOCOLS],
        });
      }
      expect(dialects).toHaveLength(3);
      for (const dialect of dialects) {
        expect(dialect).toEqual({ type: "string", enum: [...GAME_RCON_DIALECT_IDS] });
      }
      expect(rconCommands).toEqual(Array(3).fill({ type: "boolean", const: true }));
      // Feature 094: the plan's gameServer.linuxgsm and the declared app's game.linuxgsm each gain
      // the same optional diskGb and ports; portOffset is the plan's, and design's in the declared
      // app. The plan's target and its move's old target each gain the same optional sharedPorts.
      const { diskGb, ports, portOffset, startScript } = linuxGsmFields;
      expect(startScript).toHaveLength(2);
      expect(diskGb).toEqual([
        { type: "integer", minimum: 1, maximum: 4096 },
        { type: "integer", minimum: 1, maximum: 4096 },
      ]);
      expect(ports).toHaveLength(2);
      expect(ports?.[1]).toEqual(ports?.[0]);
      expect(ports?.[0]).toMatchObject({
        type: "array",
        minItems: 1,
        maxItems: 16,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "protocol", "default", "set"],
          properties: {
            name: { type: "string", pattern: LINUXGSM_PORT_NAME_RE.source },
            protocol: { enum: ["tcp", "udp"] },
            default: { type: "integer", minimum: 1, maximum: 65535 },
            public: { type: "boolean", default: true },
            set: {
              anyOf: [
                { type: "string", enum: ["derived", "agent"] },
                {
                  type: "array",
                  minItems: 1,
                  maxItems: 4,
                  items: {
                    anyOf: [
                      {
                        additionalProperties: false,
                        required: ["lgsm"],
                        properties: { lgsm: { pattern: LINUXGSM_PORT_VARIABLE_RE.source } },
                      },
                      {
                        additionalProperties: false,
                        required: ["file", "format", "pointer"],
                        properties: { format: { enum: ["json", "ini", "properties", "keyvalue"] } },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });
      // Feature 092: only plan.schema.json's gameServer gains the optional migration record;
      // declared.schema.json and every other schema stay byte-identical.
      expect(migrations).toHaveLength(1);
      expect(migrations[0]).toMatchObject({
        type: "object",
        additionalProperties: false,
        required: ["id", "startedAt", "step", "from"],
        properties: {
          id: { type: "string", pattern: GAME_MIGRATION_ID_RE.source },
          startedAt: { type: "string", format: "date-time" },
          step: { type: "string", enum: [...GAME_MIGRATION_STEPS] },
          from: {
            type: "object",
            additionalProperties: false,
            required: ["runtime"],
            properties: {
              runtime: { type: "string", enum: ["docker", "linuxgsm"] },
              linuxgsm: { type: "object", additionalProperties: false },
              agent: { type: "object", additionalProperties: false },
            },
          },
          archive: {
            type: "object",
            additionalProperties: false,
            required: ["sha256", "bytes", "files"],
            properties: {
              sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
              bytes: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
              files: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            },
          },
        },
      });
      expect(portOffset).toHaveLength(2);
      expect(portOffset).toContainEqual({ type: "integer", minimum: 0, maximum: 1000 });
      expect(portOffset).toContainEqual({ description: "Set by design, not declared.", not: {} });
      // Feature 108: the same two targets' optional sharedWeb, and the deployment's webPortsOpenTo.
      expect(sharedWeb).toEqual([
        { type: "string", enum: ["cloudflare"] },
        { type: "string", enum: ["any", "cloudflare", "bunny", "gcore", "fastly"] },
        { type: "string", enum: ["cloudflare"] },
      ]);
      // The plan's app and the declared app each gain the same optional streaming, only ever true.
      expect(streaming).toEqual(
        Array(2).fill({ type: "boolean", const: true, description: expect.any(String) }),
      );
      // Feature 113: the plan's app.replicas, which the declared app names only to refuse it, and
      // overlayEncrypted of the two targets that can be a Swarm (each also where the app moved from).
      expect(webCopies).toHaveLength(2);
      expect(webCopies).toContainEqual({ type: "integer", minimum: 1, maximum: 50 });
      expect(webCopies).toContainEqual({ description: "Set by design, not declared.", not: {} });
      expect(encryptedNetworks).toEqual(Array(4).fill({ type: "boolean", const: true }));
      // Issue #632: optional deployment.gameRuntime for games.
      expect(gameRuntimeRecords).toEqual([{ type: "string", enum: ["docker", "linuxgsm"] }]);
      expect(sharedPorts).toHaveLength(2);
      expect(sharedPorts[1]).toEqual(sharedPorts[0]);
      expect(sharedPorts[0]).toEqual({
        type: "array",
        maxItems: 128,
        items: {
          type: "object",
          properties: {
            app: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,40}$" },
            port: { type: "integer", minimum: 1, maximum: 65535 },
            protocol: { type: "string", enum: ["tcp", "udp"] },
          },
          required: ["app", "port", "protocol"],
          additionalProperties: false,
        },
      });
    });
  });

  it("parses a typed entry for each format, defaulting access to read-write", () => {
    const entries = [
      typed("json", "serverfiles/armarserver_config.json", [
        { pointer: "/game/name", type: "string", maxLength: 64 },
        { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
        { pointer: "/game/visible", type: "boolean" },
        { pointer: "/game/gameProperties/disableThirdPerson", type: "boolean" },
        { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
      ]),
      typed(
        "ini",
        "ShooterGame/Saved/Config/LinuxServer/GameUserSettings.ini",
        [
          { pointer: "/ServerSettings/DifficultyOffset", type: "number", min: 0, max: 1 },
          { pointer: "/~1Script~1ShooterGame.ShooterGameMode/bUseCorpseLocator", type: "boolean" },
          { pointer: "/GlobalSetting", type: "string", maxLength: 8, enum: ["a", "b"] },
        ],
        { requireStopped: true },
      ),
      typed("properties", "server.properties", [
        { pointer: "/motd", type: "string", maxLength: 59 },
        { pointer: "/difficulty", type: "string", maxLength: 8, enum: ["easy", "hard"] },
        { pointer: "/pvp", type: "boolean", text: ["true", "false"] },
      ]),
      typed("keyvalue", "serverfiles/cfg/server.cfg", [
        { pointer: "/hostname", type: "string", maxLength: 64 },
        { pointer: "/sv_cheats", type: "boolean", text: ["1", "0"] },
      ]),
    ];
    const parsed = GameServerAgentSchema.parse(agentWith(...entries));
    expect(parsed.writableConfigs).toHaveLength(4);
    const [json] = parsed.writableConfigs ?? [];
    expect(json).toMatchObject({ format: "json" });
    expect(parsed.writableConfigs?.[1]).toMatchObject({
      fields: [{ access: "read-write" }, { access: "read-write" }, { access: "read-write" }],
    });
    expect(json && "fields" in json ? json.fields.map((field) => field.access) : []).toEqual([
      "read-write",
      "read-write",
      "read-write",
      "read-write",
      "read",
    ]);
    // A legacy entry beside typed ones is unchanged.
    const mixed = GameServerAgentSchema.parse(
      agentWith(entries[0], { path: "lgsm-free.cfg", allowedKeys: ["motd"] }),
    );
    expect(mixed.writableConfigs?.[1]).toEqual({ path: "lgsm-free.cfg", allowedKeys: ["motd"] });
  });

  it("round-trips ~0 and ~1 through parseGameConfigPointer and formatGameConfigPointer", () => {
    const pointer = "/~1Script~1ShooterGame.ShooterGameMode/a~0b/~01";
    const tokens = parseGameConfigPointer(pointer);
    expect(tokens).toEqual(["/Script/ShooterGame.ShooterGameMode", "a~b", "~1"]);
    expect(formatGameConfigPointer(tokens)).toBe(pointer);
    expect(parseGameConfigPointer(formatGameConfigPointer(["~/", "x"]))).toEqual(["~/", "x"]);
    expect(() => parseGameConfigPointer("game/name")).toThrow(/start with \//);
    expect(() => parseGameConfigPointer("/a~2")).toThrow(/~0/);
  });

  describe("refusals of the entry", () => {
    it("refuses an entry with both allowedKeys and fields", () => {
      expect(
        issuesOf(
          agentWith({ ...typed("json", "a.json", [intField("/a")]), allowedKeys: ["motd"] }),
        ),
      ).toEqual([
        "writableConfigs.0: has both allowedKeys and fields: keep allowedKeys for a key=value file edited by key, or format and fields for a typed file, never both",
      ]);
    });

    it("refuses a format whose extension doesn't fit the path", () => {
      expect(issuesOf(agentWith(typed("json", "server.cfg", [intField("/a")])))).toEqual([
        "writableConfigs.0.path: must end in .json, .eco, .config for format: json; choose the format that fits the file, or another file",
      ]);
      expect(issuesOf(agentWith(typed("properties", "a.json", [intField("/a")])))[0]).toContain(
        "must end in .properties for format: properties",
      );
      expect(issuesOf(agentWith(typed("ini", "a.txt", [intField("/a")])))[0]).toContain(
        "must end in .ini, .cfg, .conf for format: ini",
      );
    });

    it.each([
      ["lgsm/config-lgsm/x/x.cfg", "keyvalue", "shell scripts"],
      ["serverfiles/Config-LGSM/x.ini", "ini", "shell scripts"],
      ["serverfiles/secrets-armarserver.cfg", "keyvalue", "hold secrets"],
      ["LGSM/settings.json", "json", "shell scripts"],
      [".settings.json", "json", "starts with `.`"],
      ["serverfiles/.server.ini", "ini", "starts with `.`"],
      ["tmux/game.conf", "ini", "the system reads"],
      ["systemd/user/game.conf", "keyvalue", "the system reads"],
      ["environment.d/game.conf", "keyvalue", "the system reads"],
      ["pip/pip.conf", "ini", "the system reads"],
      ["gnupg/gpg.conf", "keyvalue", "the system reads"],
    ])("refuses typed path %j exactly as legacy entries are refused", (badPath, format, why) => {
      const issues = issuesOf(agentWith(typed(format, badPath, [intField("/a")])));
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatch(/^writableConfigs\.0\.path: /);
      expect(issues[0]).toContain(why);
      expect(issues[0]).toContain("remove this writableConfigs entry");
      expect(issues).toEqual(issuesOf(agentWith({ path: badPath, allowedKeys: ["motd"] })));
    });

    it("refuses more than 8 typed files", () => {
      const files = Array.from({ length: 9 }, (_, i) =>
        typed("json", `c${i}.json`, [intField("/a")]),
      );
      expect(issuesOf(agentWith(...files.slice(0, 8)))).toEqual([]);
      expect(issuesOf(agentWith(...files))).toEqual([
        "writableConfigs: has 9 typed files, over the 8 a plan may grant; drop some, or move their fields into fewer files",
      ]);
    });

    it("refuses more than 200 fields in one file (FR-8985)", () => {
      const fields = Array.from({ length: 201 }, (_, i) => intField(`/f${i}`));
      expect(issuesOf(agentWith(typed("json", "a.json", fields.slice(0, 200))))).toEqual([]);
      expect(issuesOf(agentWith(typed("json", "a.json", fields)))).toEqual([
        "writableConfigs.0: fields: may list at most 200 fields in one file; grant fewer fields",
      ]);
    });

    it("refuses writableConfigs whose JSON reaches 40 KiB, and keeps the most it accepts under it", () => {
      const pointer = (file: number, field: number) =>
        `/f${String(file)}/k${String(field).padStart(2, "0")}/${"x".repeat(length)}`;
      let length = 1;
      const grant = () =>
        Array.from({ length: GAME_CONFIG_LIMITS.typedFiles }, (_, file) =>
          typed(
            "json",
            `c${file}.json`,
            Array.from({ length: 50 }, (_, field) => intField(pointer(file, field))),
          ),
        );
      // Grow every pointer until the grant reaches the budget: the one before is the most accepted.
      while (issuesOf(agentWith(...grant())).length === 0) length += 1;
      expect(issuesOf(agentWith(...grant()))).toEqual([
        expect.stringMatching(
          /^writableConfigs: takes \d+ bytes as JSON, reaching the 40 KiB \(40960 bytes\) the bounds manifest allows; grant fewer fields/,
        ),
      ]);
      length -= 1;
      const most = GameServerAgentSchema.parse(agentWith(...grant()));
      const bytes = new TextEncoder().encode(JSON.stringify(most.writableConfigs)).length;
      expect(bytes).toBeLessThan(40 * 1024);
      expect(bytes).toBeGreaterThan(40 * 1024 - 400);
    });

    it("keeps the legacy refusals and messages", () => {
      expect(
        issuesOf(agentWith({ path: "config-lgsm/x/common.cfg", allowedKeys: ["motd"] }))[0],
      ).toContain("remove this writableConfigs entry");
      expect(issuesOf(agentWith({ path: "settings.json", allowedKeys: ["motd"] }))[0]).toContain(
        "must use a supported key=value config extension",
      );
      expect(
        issuesOf(
          agentWith(
            { path: "server.properties", allowedKeys: ["motd"] },
            typed("properties", "server.properties", [intField("/max-players")]),
          ),
        ),
      ).toEqual([
        'writableConfigs.1.path: repeats "server.properties" in writableConfigs; combine its fields into a single entry',
      ]);
    });
  });

  describe("refusals of the pointer", () => {
    it.each([
      ["json", "/a/b/c/d/e/f/g/h/i", "names 9 nested members, over the 8 a json pointer may name"],
      ["ini", "/Section/Key/Member/More", "must be /<key>, /<section>/<key>, or"],
      ["properties", "/a/b", "must be /<key> in a properties file"],
      ["keyvalue", "/a/b", "must be /<key> in a keyvalue file"],
    ])("refuses the wrong depth for %s: %j", (format, pointer, message) => {
      const file = { json: "a.json", ini: "a.ini", properties: "a.properties", keyvalue: "a.txt" }[
        format
      ];
      expect(pointerIssues(format, file ?? "", intField(pointer))).toEqual([
        expect.stringContaining(`writableConfigs.0.fields.0.pointer: ${message}`),
      ]);
      expect(pointerIssues(format, file ?? "", intField("/a"))).toEqual([]);
    });

    it("refuses a pointer over 256 characters", () => {
      const at = (length: number) => intField(`/${"a".repeat(length - 1)}`);
      expect(pointerIssues("json", "a.json", at(256))).toEqual([]);
      expect(pointerIssues("json", "a.json", at(257))).toEqual([
        "writableConfigs.0.fields.0.pointer: is 257 characters long, over the 256 a pointer may have; drop this field",
      ]);
    });

    it.each(["/caf\u00e9", "/tab\there", "/new\nline", '/say"hi"', "/back\\slash", "/\u007f"])(
      "refuses a character outside printable ASCII, or a quote or backslash: %j",
      (pointer) => {
        expect(pointerIssues("json", "a.json", intField(pointer))).toEqual([
          'writableConfigs.0.fields.0.pointer: must be printable ASCII without " or \\; drop this field',
        ]);
      },
    );

    it.each(["game/name", "", "/a//b", "/a/", "/a~2"])(
      "refuses a malformed pointer %j",
      (pointer) => {
        const issues = pointerIssues("json", "a.json", intField(pointer));
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatch(/^writableConfigs\.0\.fields\.0\.pointer: /);
      },
    );

    it.each(["+ActiveMaps", "-ActiveMaps", ".Value", "!Bans"])(
      "refuses an ini key starting with %j's first character",
      (key) => {
        expect(pointerIssues("ini", "a.ini", intField(`/Section/${key}`))).toEqual([
          expect.stringMatching(
            /^writableConfigs\.0\.fields\.0\.pointer: names ".+", whose leading . marks an Unreal list line rather than one value; drop this field$/,
          ),
        ]);
        expect(pointerIssues("ini", "a.ini", intField(`/${key}`))).toHaveLength(1);
        // The section's name may start with them; only keys are lines of their own.
        expect(pointerIssues("ini", "a.ini", intField(`/${key}/MaxPlayers`))).toEqual([]);
      },
    );

    it("refuses duplicate and overlapping pointers", () => {
      expect(
        issuesOf(agentWith(typed("json", "a.json", [intField("/game/x"), intField("/game/x")]))),
      ).toEqual(["writableConfigs.0.fields.1.pointer: repeats /game/x; keep one field for it"]);
      expect(
        issuesOf(agentWith(typed("json", "a.json", [intField("/game/x"), intField("/game")]))),
      ).toEqual([
        "writableConfigs.0.fields.1.pointer: overlaps /game/x: a field names one value, never a member, section or key holding another; drop one of them",
      ]);
      expect(
        issuesOf(agentWith(typed("json", "a.json", [intField("/game"), intField("/game/x")]))),
      ).toHaveLength(1);
      // Siblings, and names that only share a prefix, don't overlap.
      expect(
        issuesOf(
          agentWith(
            typed("json", "a.json", [
              intField("/game/x"),
              intField("/game/xy"),
              intField("/gamer"),
            ]),
          ),
        ),
      ).toEqual([]);
    });

    it.each([
      "/password",
      "/rcon/password",
      "/adminPassword/x",
      "/game/passwordAdmin/x",
      "/a/b/serverToken",
      "/~1Script~1Session/MaxPlayers",
    ])("refuses the secret-shaped token in %j, even read-only", (pointer) => {
      for (const access of ["read", "read-write"]) {
        expect(pointerIssues("json", "a.json", intField(pointer, { access }))).toEqual([
          expect.stringMatching(
            /^writableConfigs\.0\.fields\.0\.pointer: names ".+", which looks like a secret or credential, so not even access: read may grant it \(ADR 0043 D6\); drop this field$/,
          ),
        ]);
      }
    });

    it.each([
      "PORT",
      "IP",
      "ADDRESS",
      "BIND",
      "HOST",
      "URL",
      "URI",
      "ENDPOINT",
      "RCON",
      "QUERY",
      "EXEC",
      "CMD",
      "COMMAND",
      "SCRIPT",
      "PATH",
      "DIR",
      "DIRECTORY",
      "FOLDER",
      "FILE",
      "MOD",
      "MODS",
      "PLUGIN",
      "PLUGINS",
      "WORKSHOP",
    ])("refuses read-write on a field named with %s, and grants it read", (part) => {
      for (const pointer of [
        `/server_${part.toLowerCase()}`,
        `/game/server${part[0]}${part.slice(1).toLowerCase()}`,
      ]) {
        const format = pointer.split("/").length === 2 ? "properties" : "json";
        const file = format === "json" ? "a.json" : "a.properties";
        expect(pointerIssues(format, file, intField(pointer))).toEqual([
          expect.stringContaining(
            `writableConfigs.0.fields.0.pointer: names "${pointer.split("/").pop()}", whose ${part} marks a port, address, command, code, file location, mod, admin, moderator or database that owners may not change; set access: read, or drop this field`,
          ),
        ]);
        expect(pointerIssues(format, file, intField(pointer, { access: "read" }))).toEqual([]);
      }
    });

    it.each([
      "/serverport",
      "/warpath",
      "/curl",
      "/rconport",
      "/queryport",
      "/game/serverhost",
      "/webhookurl",
      "/savedir",
      "/logpath",
      "/startcommand",
      "/runcmd",
      "/bindaddress",
    ])("refuses read-write on the compound name %j, and grants it read", (pointer) => {
      const format = pointer.split("/").length === 2 ? "properties" : "json";
      const file = format === "json" ? "a.json" : "a.properties";
      const issues = pointerIssues(format, file, intField(pointer));
      // webhookurl is also secret-shaped (WEBHOOK), which no access may grant.
      expect(issues).toHaveLength(1);
      if (pointer !== "/webhookurl") {
        expect(issues[0]).toContain("set access: read");
        expect(pointerIssues(format, file, intField(pointer, { access: "read" }))).toEqual([]);
      }
    });

    it("checks only the field's own key, never its section or parent names", () => {
      const ark = "/~1Script~1ShooterGame.ShooterGameMode";
      expect(pointerIssues("ini", "Game.ini", intField(`${ark}/bUseCorpseLocator`))).toEqual([]);
      expect(
        pointerIssues("ini", "Game.ini", intField(`${ark}/MaxNumberOfPlayersInTribe`)),
      ).toEqual([]);
      expect(pointerIssues("ini", "Game.ini", intField(`${ark}/RconPort`))).toEqual([
        expect.stringContaining('names "RconPort", whose RCON'),
      ]);
      expect(pointerIssues("json", "a.json", intField("/network/hostPort/maxPlayers"))).toEqual([]);
      expect(pointerIssues("json", "a.json", intField("/mods/workshop/enabledCount"))).toEqual([]);
    });

    it("lets read-write names through that only contain those letters", () => {
      for (const pointer of [
        "/gamemode",
        "/game_mode",
        "/level-name",
        "/hostname",
        "/ship",
        "/portal",
        "/crossplaySupport",
        "/allowTeleport",
        "/ghostMode",
      ]) {
        expect(pointerIssues("properties", "a.properties", intField(pointer)), pointer).toEqual([]);
      }
    });
  });

  describe("refusals of the limits", () => {
    const field = (extra: Record<string, unknown>) => pointerIssues("json", "a.json", extra);

    it("refuses a string without maxLength, or with maxLength over 256", () => {
      expect(field({ pointer: "/a", type: "string" })).toEqual([
        "writableConfigs.0: fields.0.maxLength: is required for a string field: set it from 1 to 256 bytes",
      ]);
      expect(field({ pointer: "/a", type: "string", maxLength: 256 })).toEqual([]);
      expect(field({ pointer: "/a", type: "string", maxLength: 257 })).toEqual([
        "writableConfigs.0.fields.0.maxLength: counts UTF-8 bytes and may be at most 256; lower it, or drop this field",
      ]);
      expect(field({ pointer: "/a", type: "string", maxLength: 0 })).toHaveLength(1);
    });

    it("refuses min above max, and an unsafe integer limit", () => {
      expect(field(intField("/a", { min: 5, max: 4 }))).toEqual([
        "writableConfigs.0.fields.0.min: must not be above max; swap min and max, or fix one of them",
      ]);
      expect(field({ pointer: "/a", type: "number", min: 1.5, max: 1 })).toEqual([
        "writableConfigs.0.fields.0.min: must not be above max; swap min and max, or fix one of them",
      ]);
      expect(
        field(intField("/a", { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER })),
      ).toEqual([]);
      for (const unsafe of [2 ** 53, -(2 ** 53)]) {
        const issues = field(intField("/a", unsafe > 0 ? { max: unsafe } : { min: unsafe }));
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatch(
          /^writableConfigs\.0(\.fields\.0\.(min|max)|: fields\.0\.(min|max)): must be a safe integer/,
        );
      }
      expect(field({ pointer: "/a", type: "integer", min: 0 })).toEqual([
        "writableConfigs.0: fields.0.max: is required for an integer field: set a safe integer",
      ]);
      expect(
        field({ pointer: "/a", type: "number", min: 0, max: Number.POSITIVE_INFINITY }),
      ).toHaveLength(1);
    });

    it("refuses an enum with more than 32 values, or a value over 64 characters", () => {
      const values = (count: number) => Array.from({ length: count }, (_, i) => `v${i}`);
      const withEnum = (list: string[]) =>
        field({ pointer: "/a", type: "string", maxLength: 256, enum: list });
      expect(withEnum(values(32))).toEqual([]);
      expect(withEnum(values(33))).toEqual([
        "writableConfigs.0: fields.0.enum: may list at most 32 values; drop enum and rely on maxLength, or list fewer",
      ]);
      expect(withEnum(["a".repeat(64)])).toEqual([]);
      expect(withEnum(["a".repeat(65)])).toEqual([
        "writableConfigs.0.fields.0.enum.0: must be 1 to 64 characters; shorten the value",
      ]);
    });

    it("refuses boolean spellings that are the same or unsafe in a text file", () => {
      const bool = (text: unknown) =>
        pointerIssues("properties", "a.properties", { pointer: "/pvp", type: "boolean", text });
      expect(bool(["on", "off"])).toEqual([]);
      expect(bool(["1", "1"])).toEqual([
        "writableConfigs.0.fields.0.text: must give two different spellings, such as [1, 0]",
      ]);
      expect(bool(["yes\nrcon=1", "no"])).toHaveLength(1);
    });
  });

  it("refuses dataDir: game-config-recovery, where the agent keeps its recovery copies", () => {
    expect(
      issuesOf({ enabled: true, dataDir: "game-config-recovery", allowedActions: ["status"] }),
    ).toEqual([
      'dataDir: must not use OpsCrew\'s reserved runtime name "game-config-recovery"; choose a dedicated data folder name such as "data"',
    ]);
  });

  it("checks typed pointers with the declared app's game.agent too", () => {
    const declared = (pointer: string) =>
      DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          console: "linuxgsm",
          agent: agentWith(typed("json", "a.json", [intField(pointer)])),
        },
      });
    expect(declared("/game/maxPlayers").success).toBe(true);
    expect(declared("/game/bindPort").error?.issues[0]?.path).toEqual([
      "game",
      "agent",
      "writableConfigs",
      0,
      "fields",
      0,
      "pointer",
    ]);
  });

  it("names every format's own check through gameConfigPointerIssue", () => {
    expect(gameConfigPointerIssue("/game/bindPort", "json", "read")).toBeUndefined();
    expect(gameConfigPointerIssue("/game/bindPort", "json", "read-write")).toContain(
      "access: read",
    );
  });

  describe("a name that says what owners may not change, in any form (FR-8906)", () => {
    it.each([
      // Plurals, whole words and compounds.
      ...["/startupCommands", "/paths", "/urls", "/serverIPs", "/hosts", "/Files", "/addresses"],
      ...["/bindAddresses", "/directories", "/proxies", "/libraries", "/serverports", "/scripts"],
      // Code, launch options and what is loaded.
      ...["/gamedll", "/clientDll", "/fs_game", "/fs_basepath", "/javaArgs", "/jvm_args", "/argv"],
      ...["/addon", "/addons", "/module", "/modules", "/serverExe", "/executable", "/library"],
      ...["/logFilename", "/world_filename", "/FileNames"],
      // Whom the server trusts, and what it connects to.
      ...["/admin", "/adminIds", "/superadmins", "/admins/bob", "/server/Admins/bob/level"],
      ...["/serverAdmins", "/admin1", "/adminlist", "/admin_ids", "/adminSteamIDs", "/admins_file"],
      ...["/adminlist/bob", "/admin_users"],
      ...["/proxy", "/database", "/databases", "/connectionString", "/ConnectionStrings"],
      ...["/db_connection_string", "/connectionstring"],
      // Launch options, compounds of script, and moderators like admins.
      ...[
        "/launchOptions",
        "/launch_options",
        "/launchoptions",
        "/LaunchOption",
        "/launchOptions/0",
      ],
      ...[
        "/JavaOptions",
        "/JVM_OPTIONS",
        "/java8Options",
        "/startupOptions",
        "/serverLaunchOptions",
      ],
      ...["/JAVA_OPTS", "/JVM_OPTS", "/javaOpts", "/launchopts", "/STARTUP_OPT", "/JAVA_OPTS/0"],
      ...["/filterscripts", "/filterscript", "/gamescript", "/startscripts", "/filterscripts/0"],
      ...["/moderator", "/moderators", "/moderatorIds", "/moderators/bob", "/moderator_list"],
      ...["/globalModerators", "/moderatorSteamIDs", "/moderators_file"],
    ])("keeps %j read-only", (pointer) => {
      expect(gameConfigPointerIssue(pointer, "json", "read-write")).toContain("access: read");
      expect(gameConfigPointerIssue(pointer, "json", "read")).toBeUndefined();
    });

    it.each([
      ...["/maxPlayers", "/slots", "/hostname", "/server_name", "/motd", "/difficulty", "/levels"],
      ...["/supports", "/reports", "/ghosts", "/profiles", "/teleports", "/viewports", "/sports"],
      ...["/gameModes", "/modifiers", "/enableModeration", "/bosses", "/classes", "/lives"],
      ...["/connectionTimeout", "/connections", "/strings", "/cargoSize", "/targets", "/largest"],
      ...["/chips", "/ships", "/clips", "/administration", "/approximate", "/baseDamage"],
      ...["/exempt", "/execution", "/models", "/fsaa", "/skills", "/difficultyOffset"],
      ...["/g_talkingghosts", "/ghost", "/talkingghost", "/only_admins_can_pause_the_game"],
      ...["/admins_only", "/AdminLogging", "/adminNameColor", "/badminton", "/fastteleport"],
      // Words that end like a short part, in the singular and the plural.
      ...["/tips", "/equips", "/trips", "/flipSpeed", "/reflexes", "/indexes", "/complexes"],
      ...[
        "/hexes",
        "/axes",
        "/passports",
        "/seaport",
        "/nadirs",
        "/empaths",
        "/hurls",
        "/headdresses",
        "/footpaths",
        "/girls",
      ],
      ...["/missiles", "/tiles", "/graphs", "/ghostSpeed", "/crossplaysupport", "/targetSkulls"],
      ...["/Description", "/serverDescription", "/descriptions", "/Subscription", "/subscriptions"],
      ...["/Transcript", "/transcripts", "/chatTranscript", "/manuscripts", "/postscript"],
      ...[
        "/subscript",
        "/conscripts",
        "/nondescript",
        "/scriptures",
        "/resources",
        "/maxResources",
      ],
      ...[
        "/options",
        "/graphicsOptions",
        "/gameOptions",
        "/launch",
        "/launchDelay",
        "/startupTime",
      ],
      ...["/startupDelayOptions", "/moderators_can_kick", "/ModeratorNameColor", "/moderation"],
      ...["/moderator/level", "/ModeratorSettings/slots", "/moderate"],
      ...["/commands/home", "/plugins/0/slots", "/admin/level", "/AdminSettings/slots"],
    ])("keeps the ordinary setting %j editable", (pointer) => {
      expect(gameConfigPointerIssue(pointer, "json", "read-write")).toBeUndefined();
    });
  });

  describe("review #407", () => {
    const props = (pointer: string, extra: Record<string, unknown> = {}) =>
      pointerIssues("properties", "a.properties", intField(pointer, extra));

    it("refuses a properties key that starts with !, which Java reads as a comment", () => {
      expect(gameConfigPointerIssue("/!motd", "properties", "read")).toContain("comment");
      expect(gameConfigPointerIssue("/motd!", "properties", "read")).toBeUndefined();
    });

    it.each(["/Port2", "/QueryPort2", "/ServerIPv6", "/MaxIPv4Clients", "/bind_ipv6"])(
      "splits digits and IPv from %j's name parts, so it stays read-only",
      (pointer) => {
        expect(props(pointer)).toEqual([expect.stringContaining("set access: read")]);
        expect(props(pointer, { access: "read" })).toEqual([]);
      },
    );

    it.each([
      "/bReportStats",
      "/allowImport",
      "/exportSaves",
      "/transportSpeed",
      "/viewportScale",
      "/sportMode",
      "/airportCount",
      "/nadirAngle",
    ])("keeps the common game word in %j editable", (pointer) => {
      expect(props(pointer)).toEqual([]);
    });

    it("compares ini sections and keys without letter case", () => {
      const ini = (...pointers: string[]) =>
        issuesOf(
          agentWith(
            typed(
              "ini",
              "a.ini",
              pointers.map((pointer) => intField(pointer)),
            ),
          ),
        );
      expect(ini("/S/MaxPlayers", "/s/maxplayers")).toEqual([
        "writableConfigs.0.fields.1.pointer: repeats /S/MaxPlayers; keep one field for it",
      ]);
      expect(ini("/S", "/s/MaxPlayers")).toEqual([
        expect.stringContaining("writableConfigs.0.fields.1.pointer: overlaps /S:"),
      ]);
      // json keeps letter case: two members.
      expect(
        issuesOf(agentWith(typed("json", "a.json", [intField("/a/B"), intField("/a/b")]))),
      ).toEqual([]);
    });

    it.each(["/a=b", "/a:b", "/a b", "/a[b", "/a]b", "/a;b", "/a#b"])(
      "refuses %j as a key in a text file",
      (pointer) => {
        for (const [format, file] of [
          ["properties", "a.properties"],
          ["keyvalue", "a.txt"],
          ["ini", "a.ini"],
        ]) {
          expect(pointerIssues(format ?? "", file ?? "", intField(pointer)), format).toEqual([
            expect.stringMatching(
              /^writableConfigs\.0\.fields\.0\.pointer: names the key ".+", which holds =, :, a space, \[, \], ; or #, so no line of a text file can set it; drop this field$/,
            ),
          ]);
        }
      },
    );

    it("refuses ] in an ini section name, and accepts other punctuation there", () => {
      expect(pointerIssues("ini", "a.ini", intField("/Sec]tion/MaxPlayers"))).toEqual([
        'writableConfigs.0.fields.0.pointer: names the section "Sec]tion", which holds ], so no [section] line can name it; drop this field',
      ]);
      expect(pointerIssues("ini", "a.ini", intField("/~1Script~1Game.Mode/MaxPlayers"))).toEqual(
        [],
      );
    });

    it("accepts a json member named with digits only", () => {
      for (const pointer of ["/1/ExpRatio", "/players/0", "/0"]) {
        expect(pointerIssues("json", "a.json", intField(pointer)), pointer).toEqual([]);
      }
    });

    it.each([
      ...["/ports/1", "/bindPort/1", "/adminIds/1", "/plugins/0", "/plugins/0/1"],
      ...["/serverport/1/2", "/net/IPs/0", "/bindAddresses/0", "/Admins/3"],
    ])("keeps %j read-only, whose own name is only digits, for the name above it", (pointer) => {
      expect(pointerIssues("json", "a.json", intField(pointer))).toEqual([
        expect.stringContaining("set access: read"),
      ]);
      expect(pointerIssues("json", "a.json", intField(pointer, { access: "read" }))).toEqual([]);
    });

    it.each(["/1/ExpRatio", "/plugins/0/slots", "/supports/1", "/levels/1", "/7/8"])(
      "keeps %j editable",
      (pointer) => {
        expect(pointerIssues("json", "a.json", intField(pointer))).toEqual([]);
      },
    );

    it.each(["/list/-", "/-/a", "/-"])("refuses the array index in json pointer %j", (pointer) => {
      expect(pointerIssues("json", "a.json", intField(pointer))).toEqual([
        expect.stringMatching(
          /^writableConfigs\.0\.fields\.0\.pointer: names ".+", an array index; a field names an object member, never an array element, so drop this field$/,
        ),
      ]);
      expect(pointerIssues("json", "a.json", intField("/players0/a1"))).toEqual([]);
    });

    it("refuses enum values that are empty, hold control characters, repeat, or exceed maxLength", () => {
      const withEnum = (values: string[], maxLength = 8) =>
        pointerIssues("json", "a.json", { pointer: "/a", type: "string", maxLength, enum: values });
      expect(withEnum([""])).toEqual([
        "writableConfigs.0.fields.0.enum.0: must be 1 to 64 characters; drop the empty value",
      ]);
      expect(withEnum(["a\tb"])).toEqual([
        "writableConfigs.0.fields.0.enum.0: must not hold control characters such as a tab or a line break; drop the value",
      ]);
      expect(withEnum(["easy", "easy"])).toEqual([
        "writableConfigs.0.fields.0.enum: must not repeat a value; list each value once",
      ]);
      // \u00e9 takes two bytes in UTF-8: three of them are 6 bytes, over maxLength 5.
      expect(withEnum(["\u00e9\u00e9\u00e9"], 5)).toEqual([
        "writableConfigs.0.fields.0.enum.0: takes 6 UTF-8 bytes, over maxLength (5); raise maxLength or drop the value",
      ]);
      expect(withEnum(["\u00e9\u00e9\u00e9"], 6)).toEqual([]);
    });

    it("refuses text on a json boolean, which keeps JSON's own true and false", () => {
      const bool = { pointer: "/pvp", type: "boolean", text: ["1", "0"] };
      expect(pointerIssues("json", "a.json", bool)).toEqual([
        "writableConfigs.0.fields.0.text: is not for json, toml and lua files, which have their own true and false; remove text",
      ]);
      expect(pointerIssues("ini", "a.ini", bool)).toEqual([]);
    });

    it("says plainly what a wrong type, format, limit or entry should be", () => {
      expect(pointerIssues("json", "a.json", { pointer: "/a", type: "text" })).toEqual([
        expect.stringContaining("type must be string, integer, number or boolean"),
      ]);
      expect(issuesOf(agentWith(typed("csv", "a.csv", [intField("/a")])))).toEqual([
        expect.stringContaining(
          "format must be json (.json, .eco, .config), ini (.ini, .cfg, .conf), properties (.properties), keyvalue (.properties, .ini, .cfg, .conf, .txt), cvars (.cfg, .con), xml (.xml, .conf), yaml (.yml, .yaml, .txt), armacfg (.cfg), sii (.sii, .cfg), toml (.toml), lua (.lua, .cfg), unturned (.txt) or miniyaml (.yaml)",
        ),
      ]);
      expect(pointerIssues("json", "a.json", intField("/a", { max: 1.5 }))).toEqual([
        expect.stringContaining("must be a safe integer"),
      ]);
      expect(
        pointerIssues("json", "a.json", { pointer: "/a", type: "number", min: 0, max: "9" }),
      ).toEqual([expect.stringContaining("must be a finite number")]);
      expect(issuesOf(agentWith("server.properties"))).toEqual([
        "writableConfigs.0: must be an object: { path, allowedKeys } for a key=value file, or { path, format, fields } for a typed file",
      ]);
    });

    it("names the field and the fix for a declared app's typed grant", () => {
      const declared = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          console: "linuxgsm",
          agent: agentWith(typed("json", "a.json", [{ pointer: "/a", type: "string" }])),
        },
      });
      expect(
        declared.error?.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      ).toEqual([
        "game.agent: writableConfigs.0: fields.0.maxLength: is required for a string field: set it from 1 to 256 bytes",
      ]);
      // { enabled: false } still parses, and a malformed one says what it must be.
      const off = (agent: unknown) =>
        DeclaredAppSchema.safeParse({
          schemaVersion: 1,
          game: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" }, agent },
        });
      expect(off({ enabled: false }).success).toBe(true);
    });

    it("shows the pointer's length and characters in the generated schema", () => {
      const schemas = toJsonSchemas() as unknown as {
        plan: {
          properties: {
            gameServer: { properties: { agent: { properties: Record<string, unknown> } } };
          };
        };
      };
      const items = (
        schemas.plan.properties.gameServer.properties.agent.properties.writableConfigs as {
          items: { anyOf: { properties: { fields: { items: { oneOf: unknown[] } } } }[] };
        }
      ).items.anyOf[1]?.properties.fields.items.oneOf[0];
      expect(items).toMatchObject({
        properties: { pointer: { type: "string", maxLength: 256, pattern: expect.any(String) } },
      });
    });
  });
});

describe("gameServer.agent.query: player counts from the game's query port (feature 090)", () => {
  const query = { protocol: "a2s", port: 17777 };
  const agent = (extra: Record<string, unknown> = {}) => ({
    enabled: true,
    console: "linuxgsm",
    allowedActions: ["status", "start", "stop", "restart"],
    query,
    ...extra,
  });

  /** Every issue of parsing `value` as an agent, as `path: message`. */
  const issuesOf = (value: unknown) =>
    (GameServerAgentSchema.safeParse(value).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  it("lists a2s alone, with no default", () => {
    expect(GAME_QUERY_PROTOCOLS).toEqual(["a2s"]);
    expect(GameQueryProtocolSchema.parse("a2s")).toBe("a2s");
    const { query: _query, ...without } = agent();
    expect(GameServerAgentSchema.parse(without)).not.toHaveProperty("query");
  });

  it("parses with runtime: linuxgsm and with Docker, unchanged", async () => {
    const base = await basePlan();
    const native = DeployPlanSchema.parse({
      ...base,
      deploy: recreateDeploy(base),
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        agent: agent(),
      },
    });
    expect(native.gameServer?.agent?.query).toEqual(query);
    const docker = DeployPlanSchema.parse({
      ...base,
      deploy: recreateDeploy(base),
      gameServer: { agent: agent({ console: "attach" }) },
    });
    expect(docker.gameServer?.agent?.query).toEqual(query);
    expect(
      DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: { runtime: "docker", agent: agent({ console: undefined }) },
      }).gameServer?.agent?.query,
    ).toEqual(query);
    expect(GameServerQuerySchema.parse({ port: 27016, protocol: "a2s" })).toEqual({
      protocol: "a2s",
      port: 27016,
    });
  });

  it("carries a declared native game.agent's query", () => {
    const declared = DeclaredAppSchema.parse({
      schemaVersion: 1,
      game: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "armarserver" },
        console: "linuxgsm",
        agent: { enabled: true, allowedActions: ["status"], query },
      },
    });
    expect(declared.game?.agent).toMatchObject({ query });
  });

  describe("refusals, each naming the field and what to do", () => {
    for (const protocol of ["minecraft", "A2S", ""]) {
      it(`refuses the protocol ${JSON.stringify(protocol)}, naming the supported list`, () => {
        expect(issuesOf(agent({ query: { protocol, port: 17777 } }))).toEqual([
          expect.stringMatching(/^query\.protocol: .*\ba2s\b.*remove query/),
        ]);
      });
    }

    it("refuses a missing protocol", () => {
      expect(issuesOf(agent({ query: { port: 17777 } }))).toEqual([
        expect.stringMatching(/^query\.protocol: is required.*\ba2s\b/),
      ]);
    });

    it("refuses a missing port", () => {
      expect(issuesOf(agent({ query: { protocol: "a2s" } }))).toEqual([
        expect.stringMatching(/^query\.port: is required.*1 to 65535/),
      ]);
    });

    for (const port of [0, 65536]) {
      it(`refuses port ${port}`, () => {
        expect(issuesOf(agent({ query: { protocol: "a2s", port } }))).toEqual([
          expect.stringMatching(
            /^query\.port: must be 1 to 65535: the port the game answers queries on/,
          ),
        ]);
      });
    }

    for (const port of [17777.5, "17777"]) {
      it(`refuses the port ${JSON.stringify(port)}, which isn't an integer`, () => {
        expect(issuesOf(agent({ query: { protocol: "a2s", port } }))).toEqual([
          expect.stringMatching(/^query\.port: .*whole number from 1 to 65535/),
        ]);
      });
    }

    it("refuses an extra key, since the object is strict", () => {
      expect(issuesOf(agent({ query: { ...query, host: "127.0.0.1" } }))).toEqual([
        expect.stringMatching(/^query: takes only protocol and port; remove host/),
      ]);
    });

    it("refuses a query that isn't an object", () => {
      expect(issuesOf(agent({ query: "a2s:17777" }))).toEqual([
        expect.stringMatching(/^query: must be \{ protocol: a2s, port: .* \}/),
      ]);
    });

    it("refuses query without status in allowedActions, saying to add status", () => {
      expect(issuesOf(agent({ allowedActions: ["start", "stop"] }))).toEqual([
        expect.stringMatching(/^query: .*add status to allowedActions/),
      ]);
      expect(issuesOf(agent({ allowedActions: ["status"] }))).toEqual([]);
    });
  });
});

describe("gameServer.agent.controls and rcon.protocol (feature 091, ADR 0043 Amendment A)", () => {
  /** The example controls of plan.md D1 that run action handlers, and test.ping. */
  const CONTROLS = [
    { id: "gamesrv.restart-now", version: 1, handler: "restart" },
    { id: "gamesrv.status", version: 3, handler: "status" },
    {
      id: "gamesrv.console-tail",
      version: 1,
      handler: "console-stream",
      params: { tail: { type: "integer", min: 10, max: 200 } },
    },
    {
      id: "test.ping",
      version: 1,
      handler: "test.ping",
      params: {
        note: { type: "string", pattern: "^[a-z ]+$", maxLength: 64 },
        count: { type: "integer", min: 0, max: 10 },
        loud: { type: "boolean" },
        mood: { type: "enum", values: ["calm", "busy"] },
      },
    },
  ];

  const agent = (extra: Record<string, unknown> = {}) => ({
    enabled: true,
    allowedActions: ["status", "restart", "console-stream"],
    controls: CONTROLS,
    ...extra,
  });

  /** A control with `extra` over `test.ping`'s. */
  const control = (extra: Record<string, unknown> = {}) => ({
    id: "test.ping",
    version: 1,
    handler: "test.ping",
    ...extra,
  });

  /** Every issue of parsing `value` as an agent, as `path: message`. */
  const issuesOf = (value: unknown) =>
    (GameServerAgentSchema.safeParse(value).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  /** Every issue of one control `params` entry named `name`. */
  const paramIssues = (param: unknown, name = "count") =>
    issuesOf(agent({ controls: [control({ params: { [name]: param } })] }));

  /** Every issue of parsing `gameServer` in a plan, as `path: message`. */
  const planIssues = async (gameServer: unknown) => {
    const base = await basePlan();
    return (
      DeployPlanSchema.safeParse({ ...base, deploy: recreateDeploy(base), gameServer }).error
        ?.issues ?? []
    ).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  /** Every issue of parsing a declared app's `game`, as `path: message`. */
  const declaredIssues = (game: unknown) =>
    (DeclaredAppSchema.safeParse({ schemaVersion: 1, game }).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  const NATIVE = { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } };

  describe("rcon.protocol", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD" };

    it("lists source and bercon, parses source, and writes no default when it is absent", () => {
      expect(GAME_RCON_PROTOCOLS).toEqual(["source", "bercon"]);
      expect(GameServerRconSchema.parse({ ...rcon, protocol: "source" })).toEqual({
        ...rcon,
        protocol: "source",
      });
      expect(GameServerRconSchema.parse(rcon)).not.toHaveProperty("protocol");
      const parsed = GameServerAgentSchema.parse(
        agent({ console: "rcon", rcon: { ...rcon, protocol: "source" } }),
      );
      expect(parsed.rcon).toEqual({ ...rcon, protocol: "source" });
      expect(GameServerAgentSchema.parse(agent({ console: "rcon", rcon })).rcon).toEqual(rcon);
    });

    it("carries the declared app's game.rcon protocol", () => {
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { runtime: "docker", console: "rcon", rcon: { ...rcon, protocol: "source" } },
      });
      expect(declared.game?.rcon).toEqual({ ...rcon, protocol: "source" });
    });

    it("refuses the protocols of bare-metal games in Docker (#601)", () => {
      for (const protocol of LINUXGSM_RCON_PROTOCOLS) {
        const parsed = GameServerSchema.safeParse({
          agent: agent({ console: "rcon", rcon: { ...rcon, protocol } }),
        });
        expect(parsed.error?.issues.map((issue) => issue.message)).toEqual([
          DOCKER_COMMAND_RCON_PROTOCOLS.some((one) => one === protocol)
            ? `is ${protocol}, which in Docker OpsCrew speaks only for console commands, with console: linuxgsm and rcon.commands: true; set those, or set source or bercon`
            : `is ${protocol}, which only some games on bare metal speak, with runtime: linuxgsm and console: rcon; set source or bercon`,
        ]);
      }
    });

    for (const protocol of ["BERCON", "SOURCE", "ssh", ""]) {
      it(`refuses the protocol ${JSON.stringify(protocol)}, naming the supported list`, () => {
        expect(issuesOf(agent({ console: "rcon", rcon: { ...rcon, protocol } }))).toEqual([
          expect.stringMatching(/^rcon\.protocol: must be one of: source, bercon\b.*leave it out/),
        ]);
      });
    }
  });

  describe("rcon.commands (#666)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD", commands: true };
    const inDocker = (fields: Record<string, unknown>) =>
      issuesOf(agent({ console: "linuxgsm", rcon, ...fields }));

    it("goes beside console: linuxgsm in Docker, with a protocol and a dialect or without", () => {
      for (const own of [
        rcon,
        { ...rcon, protocol: "source" },
        { ...rcon, protocol: "bercon" },
        { ...rcon, protocol: "bercon", dialect: "arma-reforger" },
        ...DOCKER_COMMAND_RCON_PROTOCOLS.map((protocol) => ({ ...rcon, protocol })),
      ]) {
        const given = agent({ console: "linuxgsm", rcon: own });
        expect(GameServerSchema.parse({ agent: given }).agent?.rcon).toEqual(own);
        expect(
          DeclaredAppSchema.parse({ schemaVersion: 1, game: { console: "linuxgsm", rcon: own } })
            .game?.rcon,
        ).toEqual(own);
      }
      // Without the field, a dialect is still what lets rcon stay beside another console.
      const { commands: _commands, ...without } = rcon;
      expect(inDocker({ rcon: without })).toEqual([expect.stringMatching(/^rcon: is only for/)]);
    });

    it("is true or left out, and needs RCON's port and password variable", () => {
      expect(inDocker({ rcon: { ...rcon, commands: false } })).toEqual([
        "rcon.commands: must be true, or left out: true sends console commands over RCON and returns the game's answer",
      ]);
      expect(inDocker({ rcon: { port: 25575, commands: true } })).toEqual([
        expect.stringMatching(/^rcon\.passwordVar: /),
      ]);
      expect(inDocker({ rcon: { passwordVar: "RCON_PASSWORD", commands: true } })).toEqual([
        expect.stringMatching(/^rcon\.port: /),
      ]);
    });

    it("speaks Rust's, 7 Days to Die's and FiveM's protocols too, and no other one of bare metal", () => {
      expect(DOCKER_COMMAND_RCON_PROTOCOLS).toEqual(["webrcon", "telnet", "fivem"]);
      const messages = (protocol: string, dialect?: string) =>
        GameServerSchema.safeParse({
          agent: agent({
            console: "linuxgsm",
            rcon: { ...rcon, protocol, ...(dialect === undefined ? {} : { dialect }) },
          }),
        }).error?.issues.map((issue) => issue.message);
      for (const protocol of LINUXGSM_RCON_PROTOCOLS) {
        if (DOCKER_COMMAND_RCON_PROTOCOLS.some((one) => one === protocol)) continue;
        expect(messages(protocol)).toEqual([
          expect.stringContaining(`is ${protocol}, which only some games on bare metal speak`),
        ]);
      }
      // Rust's controls stay on bare metal.
      expect(messages("webrcon", "rust")).toEqual([
        expect.stringContaining("is rust, which OpsCrew reaches only on bare metal"),
      ]);
    });

    it("is refused with any other console, saying why", () => {
      expect(inDocker({ console: "rcon" })).toEqual([
        "rcon.commands: can't be set with console: rcon, which already sends console commands over RCON and returns the game's answer; remove commands",
      ]);
      for (const console of ["attach", undefined]) {
        expect(inDocker({ console })).toEqual([
          expect.stringMatching(/^rcon\.commands: works only with console: linuxgsm; set /),
        ]);
      }
    });

    it("is refused on bare metal, in the plan and in the declared app", () => {
      const message = expect.stringMatching(/^works only in Docker \(runtime: "docker"\)/);
      const messages = (error: { issues: { message: string }[] } | undefined) =>
        error?.issues.map((issue) => issue.message);
      const dialect = { ...rcon, protocol: "bercon", dialect: "arma-reforger" };
      for (const own of [rcon, dialect]) {
        const given = agent({ console: "linuxgsm", rcon: own });
        expect(messages(GameServerSchema.safeParse({ ...NATIVE, agent: given }).error)).toEqual([
          message,
        ]);
        for (const game of [
          { ...NATIVE, agent: given },
          { ...NATIVE, console: "linuxgsm", rcon: own },
          { ...NATIVE, rcon: own },
        ]) {
          expect(messages(DeclaredAppSchema.safeParse({ schemaVersion: 1, game }).error)).toEqual([
            message,
          ]);
        }
      }
    });
  });

  describe("rcon.zeroId (#505)", () => {
    const rcon = { port: 25575, passwordVar: "RCON_PASSWORD", zeroId: true };

    it("goes with source, named or left out, in the plan and in the declared app", () => {
      for (const [console, own] of [
        ["rcon", rcon],
        ["rcon", { ...rcon, protocol: "source" }],
        ["linuxgsm", { ...rcon, protocol: "source", commands: true }],
      ] as const) {
        const given = agent({ console, rcon: own });
        expect(GameServerSchema.parse({ agent: given }).agent?.rcon).toEqual(own);
        expect(
          DeclaredAppSchema.parse({ schemaVersion: 1, game: { console, rcon: own } }).game?.rcon,
        ).toEqual(own);
      }
      const { zeroId: _zeroId, ...without } = rcon;
      expect(GameServerRconSchema.parse(without)).toEqual(without);
    });

    it("is refused as anything but true, with another protocol, and with a dialect", () => {
      expect(issuesOf(agent({ console: "rcon", rcon: { ...rcon, zeroId: false } }))).toEqual([
        expect.stringMatching(/^rcon\.zeroId: must be true, or left out: /),
      ]);
      expect(issuesOf(agent({ console: "rcon", rcon: { ...rcon, protocol: "bercon" } }))).toEqual([
        "rcon.zeroId: is only for protocol: source, and this one is bercon; remove zeroId, or set protocol: source",
      ]);
      expect(
        issuesOf(
          agent({ console: "linuxgsm", rcon: { ...rcon, protocol: "source", dialect: "ark" } }),
        ),
      ).toEqual([
        "rcon.zeroId: can't be set with dialect ark, which already says how its game answers; remove zeroId",
      ]);
    });

    it("is refused on bare metal, where the game's entry says it", () => {
      const given = agent({ console: "rcon", rcon: { ...rcon, protocol: "source" } });
      const palworld = { runtime: "linuxgsm", linuxgsm: { serverScript: "pwserver" } };
      for (const result of [
        GameServerSchema.safeParse({ ...palworld, agent: given }),
        DeclaredAppSchema.safeParse({ schemaVersion: 1, game: { ...palworld, agent: given } }),
      ]) {
        expect(result.error?.issues.map((issue) => issue.message)).toEqual([
          expect.stringMatching(/^works only in Docker .* Remove zeroId$/),
        ]);
      }
    });

    it("follows from the dialects whose games LINUXGSM_RCON_GAMES marks, and from no other", () => {
      const own = GAME_RCON_DIALECT_IDS.filter((dialect) => gameRconZeroId({ dialect }));
      expect(own).toEqual(["conan", "palworld"]);
      expect(gameRconZeroId({ zeroId: true })).toBe(true);
      expect(gameRconZeroId({})).toBe(false);
      expect(gameRconZeroId(undefined)).toBe(false);
    });
  });

  describe("parsing", () => {
    it("parses the controls of plan.md D1 that run action handlers, and test.ping, as written", () => {
      expect(GameServerAgentSchema.parse(agent()).controls).toEqual(CONTROLS);
      const { controls: _controls, ...without } = agent();
      expect(GameServerAgentSchema.parse(without)).not.toHaveProperty("controls");
    });

    it("parses controls in a Docker plan and a native one, with requires that match", async () => {
      const base = await basePlan();
      const docker = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: {
          agent: agent({
            controls: [
              ...CONTROLS,
              control({ id: "test.docker", requires: { runtime: "docker", console: "attach" } }),
            ],
          }),
        },
      });
      expect(docker.gameServer?.agent?.controls).toHaveLength(5);
      const native = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: {
          ...NATIVE,
          agent: agent({
            console: "linuxgsm",
            controls: [
              ...CONTROLS,
              control({
                id: "test.native",
                requires: { runtime: "linuxgsm", console: "linuxgsm" },
              }),
            ],
          }),
        },
      });
      expect(native.gameServer?.agent?.controls?.[4]).toEqual(
        control({ id: "test.native", requires: { runtime: "linuxgsm", console: "linuxgsm" } }),
      );
    });

    it("carries a declared native game.agent's controls", () => {
      const controls = [
        ...CONTROLS,
        control({ id: "test.native", requires: { runtime: "linuxgsm", console: "linuxgsm" } }),
      ];
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { ...NATIVE, console: "linuxgsm", agent: agent({ controls }) },
      });
      expect(declared.game?.agent).toMatchObject({ controls });
    });

    it("lists the action handlers and test.ping, never console-command or config-edit", () => {
      expect(GAME_CONTROL_HANDLER_IDS).toEqual([
        "start",
        "stop",
        "restart",
        "status",
        "console-stream",
        "world-backup",
        "game-update",
        "test.ping",
        "players.list",
        "players.kick",
        "players.ban",
        "players.ban-permanent",
        "bans.list",
        "bans.remove",
      ]);
      expect(GAME_CONTROL_HANDLER_IDS).not.toContain("console-command");
      expect(GAME_CONTROL_HANDLER_IDS).not.toContain("config-edit");
      expect(GAME_CONTROL_HANDLERS["console-stream"]).toEqual({
        action: "console-stream",
        params: { tail: { type: "integer", min: 1, max: 500 } },
      });
      expect(GAME_CONTROL_HANDLERS["test.ping"]).toEqual({ params: "any" });
      expect(GAME_CONTROL_HANDLERS.restart).toEqual({ action: "restart", params: {} });
      expect(GAME_CONTROL_LIMITS).toMatchObject({ controls: 32, version: 999 });
    });

    it("takes console-stream's tail at its own limits, or without params", () => {
      for (const params of [{ tail: { type: "integer", min: 1, max: 500 } }, undefined]) {
        expect(
          GameControlSchema.safeParse(control({ handler: "console-stream", params })).success,
        ).toBe(true);
      }
    });
  });

  describe("refusals, each naming the field and what to do", () => {
    it("refuses more than 32 controls", () => {
      const many = Array.from({ length: 33 }, (_, index) => control({ id: `test.ping-${index}` }));
      expect(issuesOf(agent({ controls: many }))).toEqual([
        expect.stringMatching(/^controls: may list at most 32 controls; .*drop/),
      ]);
      expect(issuesOf(agent({ controls: many.slice(0, 32) }))).toEqual([]);
    });

    it("refuses two controls with the same id", () => {
      expect(issuesOf(agent({ controls: [control(), control({ version: 2 })] }))).toEqual([
        expect.stringMatching(
          /^controls\.1\.id: repeats test\.ping .*give each control its own id/,
        ),
      ]);
    });

    for (const id of [
      "ping",
      "Test.ping",
      "t.ping",
      "test.ping.more",
      "test.-ping",
      "test_x.ping",
    ]) {
      it(`refuses the id ${JSON.stringify(id)}`, () => {
        expect(issuesOf(agent({ controls: [control({ id })] }))).toEqual([
          expect.stringMatching(/^controls\.0\.id: must be a namespaced id such as players\.kick/),
        ]);
      });
    }

    for (const version of [0, 1000, 1.5]) {
      it(`refuses the version ${version}`, () => {
        expect(issuesOf(agent({ controls: [control({ version })] }))).toEqual([
          expect.stringMatching(/^controls\.0\.version: must be a whole number from 1 to 999/),
        ]);
      });
    }

    it("refuses an unknown handler, naming the built-in ones", () => {
      expect(issuesOf(agent({ controls: [control({ handler: "shell" })] }))).toEqual([
        expect.stringMatching(
          /^controls\.0\.handler: must be one of: start, .*test\.ping, .*bans\.remove, the handlers built into the agent/,
        ),
      ]);
    });

    for (const handler of ["console-command", "config-edit"]) {
      it(`refuses ${handler} as a handler`, () => {
        expect(
          issuesOf(
            agent({
              allowedActions: ["status", "console-command", "config-edit"],
              writableConfigs: [{ path: "server.properties", allowedKeys: ["motd"] }],
              controls: [control({ handler })],
            }),
          ),
        ).toEqual([
          expect.stringMatching(
            new RegExp(
              `^controls\\.0\\.handler: ${handler} is never a control's handler.*grant it in allowedActions instead`,
            ),
          ),
        ]);
      });
    }

    it("refuses an action handler whose action allowedActions doesn't grant", () => {
      expect(
        issuesOf(agent({ controls: [control({ id: "gamesrv.stop", handler: "stop" })] })),
      ).toEqual([
        expect.stringMatching(
          /^controls\.0\.handler: runs the stop action, which allowedActions doesn't grant.*add stop to allowedActions, or remove this control/,
        ),
      ]);
    });

    it("refuses requires.runtime that doesn't match the plan's runtime", async () => {
      expect(
        await planIssues({
          agent: agent({ controls: [control({ requires: { runtime: "linuxgsm" } })] }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^gameServer\.agent\.controls\.0\.requires\.runtime: is linuxgsm, but the game server runs with runtime docker; .*remove/,
        ),
      ]);
      expect(
        declaredIssues({
          ...NATIVE,
          console: "linuxgsm",
          agent: agent({ controls: [control({ requires: { runtime: "docker" } })] }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^game\.agent\.controls\.0\.requires\.runtime: is docker, but the game server runs with runtime linuxgsm/,
        ),
      ]);
    });

    it("refuses requires.console that doesn't match the plan's console", async () => {
      expect(
        await planIssues({
          agent: agent({ controls: [control({ requires: { console: "rcon" } })] }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^gameServer\.agent\.controls\.0\.requires\.console: is rcon, but the agent's console is attach; .*remove/,
        ),
      ]);
      expect(
        declaredIssues({
          ...NATIVE,
          agent: agent({ controls: [control({ requires: { console: "attach" } })] }),
        }),
      ).toEqual([
        expect.stringMatching(
          /^game\.agent\.controls\.0\.requires\.console: is attach, but the agent's console is linuxgsm/,
        ),
      ]);
    });

    for (const name of ["Count", "1count", "count-x", "count_x", `c${"x".repeat(32)}`]) {
      it(`refuses the parameter name ${JSON.stringify(name)}`, () => {
        expect(paramIssues({ type: "boolean" }, name)).toEqual([
          expect.stringMatching(
            new RegExp(`^controls\\.0\\.params\\.${name}: must be a name such as durationSeconds`),
          ),
        ]);
      });
    }

    for (const name of [
      "adminPassword",
      "apiKey",
      "rconPw",
      "sessionId",
      "bypass",
      "compass",
      "allowTrespass",
    ]) {
      it(`refuses the secret-shaped parameter name ${name}`, () => {
        expect(paramIssues({ type: "boolean" }, name)).toEqual([
          expect.stringMatching(
            new RegExp(`^controls\\.0\\.params\\.${name}: looks like a secret or credential`),
          ),
        ]);
      });
    }

    it("refuses a string without pattern", () => {
      expect(paramIssues({ type: "string", maxLength: 16 })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.pattern: is required for a string/),
      ]);
    });

    it("refuses a string without maxLength", () => {
      expect(paramIssues({ type: "string", pattern: "^[a-z]+$" })).toEqual([
        expect.stringMatching(
          /^controls\.0\.params\.count\.maxLength: is required for a string .*1 to 128/,
        ),
      ]);
    });

    for (const pattern of ["[a-z]+$", "^[a-z]+", "^[a-z]+\\$", "a"]) {
      it(`refuses the unanchored pattern ${JSON.stringify(pattern)}`, () => {
        expect(paramIssues({ type: "string", pattern, maxLength: 16 })).toEqual([
          expect.stringMatching(
            /^controls\.0\.params\.count\.pattern: must start with \^ and end with \$/,
          ),
        ]);
      });
    }

    it("refuses a pattern that isn't a valid regular expression", () => {
      expect(paramIssues({ type: "string", pattern: "^[a-z+$", maxLength: 16 })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.pattern: is not a valid regular/),
      ]);
    });

    for (const pattern of ["^(?i:a|A)+$", "^(?-i:a)$", "^(?i-s:a)$"]) {
      it(`refuses the flag switch in ${JSON.stringify(pattern)}`, () => {
        expect(paramIssues({ type: "string", pattern, maxLength: 16 })).toEqual([
          expect.stringMatching(
            /^controls\.0\.params\.count\.pattern: switches flags inside a group/,
          ),
        ]);
      });
    }

    for (const pattern of [
      "^(a+)+$",
      "^(?:[a-z]*-?)*$",
      "^(?:a?){40}$",
      "^(?<word>\\p{L}+ ?)+$",
      "^((ab+)c){2,}$",
      "^(?:a{0}b|b)+$",
      "^(?:a|a)*$",
      "^(?:a|ab)+$",
      "^(?:[a-z]|b)+$",
      "^(?:(?:a|\\w)c)+$",
      "^(?:|a)+$",
    ]) {
      it(`refuses the pattern ${JSON.stringify(pattern)}, which could hang the agent`, () => {
        expect(paramIssues({ type: "string", pattern, maxLength: 16 })).toEqual([
          expect.stringMatching(
            /^controls\.0\.params\.count\.pattern: repeats a group .* could hang the agent; repeat a single set/,
          ),
        ]);
      });
    }

    for (const pattern of [
      // OpsCrew's own: a player's name and an identity id.
      "^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$",
      "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$",
      "^[A-Za-z0-9 ]+$",
      "^[a-z]+(?:-[a-z]+)?$",
      "^(?:[0-9]{4}-){3}[0-9]{4}$",
      "^(?:red|blue|green)$",
      "^(?:ab|c)+$",
      "^[(+)*|]+\\)+\\|$",
      // Neither opens a group: a class, and an optional parenthesis.
      "^[(?i:]+$",
      "^\\(?i:$",
    ]) {
      it(`takes the pattern ${JSON.stringify(pattern)}`, () => {
        expect(paramIssues({ type: "string", pattern, maxLength: 64 })).toEqual([]);
      });
    }

    it("takes a top-level alternation, which the agents' wrapped form bounds as a whole", () => {
      const pattern = "^a|b$";
      expect(paramIssues({ type: "string", pattern, maxLength: 16 })).toEqual([]);
      // The agents test values against this wrapped form (T9108), never the bare pattern.
      const wrapped = new RegExp(`^(?:${pattern})$`, "u");
      expect(["a", "b"].map((value) => wrapped.test(value))).toEqual([true, true]);
      expect(["a-free-text", "free-text-b"].map((value) => wrapped.test(value))).toEqual([
        false,
        false,
      ]);
    });

    for (const maxLength of [0, 129]) {
      it(`refuses maxLength ${maxLength}`, () => {
        expect(paramIssues({ type: "string", pattern: "^[a-z]+$", maxLength })).toEqual([
          expect.stringMatching(/^controls\.0\.params\.count\.maxLength: .*1 to 128/),
        ]);
      });
    }

    it("refuses min above max", () => {
      expect(paramIssues({ type: "integer", min: 5, max: 4 })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.min: must not be above max; swap/),
      ]);
    });

    for (const limit of [2 ** 60, 1.5]) {
      it(`refuses the integer limit ${limit}`, () => {
        expect(paramIssues({ type: "integer", min: 0, max: limit })).toEqual([
          expect.stringMatching(/^controls\.0\.params\.count\.max: must be a safe integer/),
        ]);
      });
    }

    it("refuses an integer without its limits", () => {
      expect(paramIssues({ type: "integer", min: 0 })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.max: is required for an integer/),
      ]);
    });

    it("refuses an enum over 32 values", () => {
      const values = Array.from({ length: 33 }, (_, index) => `v${index}`);
      expect(paramIssues({ type: "enum", values })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.values: may list at most 32 values/),
      ]);
      expect(paramIssues({ type: "enum", values: values.slice(0, 32) })).toEqual([]);
    });

    it("refuses an enum value over 64 characters", () => {
      expect(paramIssues({ type: "enum", values: ["a", "x".repeat(65)] })).toEqual([
        expect.stringMatching(/^controls\.0\.params\.count\.values\.1: must be 1 to 64 characters/),
      ]);
    });

    it("refuses an unknown parameter type", () => {
      expect(paramIssues({ type: "number", min: 0, max: 1 })).toEqual([
        expect.stringMatching(
          /^controls\.0\.params\.count\.type: must be string, integer, boolean or enum$/,
        ),
      ]);
    });

    it("refuses a parameter an action handler doesn't take", () => {
      expect(
        issuesOf(
          agent({
            controls: [control({ handler: "restart", params: { tail: { type: "boolean" } } })],
          }),
        ),
      ).toEqual([
        expect.stringMatching(
          /^controls\.0\.params\.tail: restart takes no parameters; remove tail/,
        ),
      ]);
      expect(
        issuesOf(
          agent({
            controls: [
              control({
                handler: "console-stream",
                params: { lines: { type: "integer", min: 1, max: 5 } },
              }),
            ],
          }),
        ),
      ).toEqual([
        expect.stringMatching(
          /^controls\.0\.params\.lines: console-stream takes only tail; remove lines/,
        ),
      ]);
    });

    for (const [min, max] of [
      [0, 100],
      [1, 501],
    ]) {
      it(`refuses console-stream's tail from ${min} to ${max}, wider than 1 to 500`, () => {
        expect(
          issuesOf(
            agent({
              controls: [
                control({
                  handler: "console-stream",
                  params: { tail: { type: "integer", min, max } },
                }),
              ],
            }),
          ),
        ).toEqual([
          expect.stringMatching(
            /^controls\.0\.params\.tail: must stay within 1 to 500, console-stream's own limits for tail; narrow min and max/,
          ),
        ]);
      });
    }

    it("refuses console-stream's tail of another type", () => {
      expect(
        issuesOf(
          agent({
            controls: [
              control({ handler: "console-stream", params: { tail: { type: "boolean" } } }),
            ],
          }),
        ),
      ).toEqual([
        expect.stringMatching(
          /^controls\.0\.params\.tail: must be an integer, as console-stream's tail is/,
        ),
      ]);
    });

    it("refuses an extra key on a control and on requires", () => {
      expect(issuesOf(agent({ controls: [control({ command: "say hi" })] }))).toEqual([
        expect.stringMatching(/^controls\.0: .*command/),
      ]);
      expect(
        issuesOf(agent({ controls: [control({ requires: { protocol: "bercon" } })] })),
      ).toEqual([expect.stringMatching(/^controls\.0\.requires: .*protocol/)]);
    });
  });
});

describe("bercon, the arma-reforger dialect, moderation handlers and native RCON (feature 091, ADR 0043 Amendment B)", () => {
  const RCON = {
    port: 19999,
    passwordVar: "RCON_PASSWORD",
    protocol: "bercon",
    dialect: "arma-reforger",
  };
  const LEGACY_RCON = { port: 25575, passwordVar: "RCON_PASSWORD" };
  const NATIVE = { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } };
  /** The moderation controls of plan.md D1. */
  const MODERATION = [
    { id: "players.list", version: 1, handler: "players.list" },
    { id: "players.kick", version: 1, handler: "players.kick" },
    {
      id: "players.ban-temporary",
      version: 1,
      handler: "players.ban",
      params: { durationSeconds: { type: "integer", min: 300, max: 604800 } },
    },
    { id: "players.ban-permanent", version: 1, handler: "players.ban-permanent" },
    { id: "bans.list", version: 1, handler: "bans.list" },
    { id: "bans.remove", version: 1, handler: "bans.remove" },
  ];
  const CONTROLS = [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }, ...MODERATION];

  const agent = (extra: Record<string, unknown> = {}) => ({
    enabled: true,
    allowedActions: ["status", "restart"],
    ...extra,
  });

  /** Every issue of parsing `gameServer` in a plan, as `path: message`. */
  const planIssues = async (gameServer: unknown) => {
    const base = await basePlan();
    return (
      DeployPlanSchema.safeParse({ ...base, deploy: recreateDeploy(base), gameServer }).error
        ?.issues ?? []
    ).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  /** Every issue of parsing a declared app's `game`, as `path: message`. */
  const declaredIssues = (game: unknown) =>
    (DeclaredAppSchema.safeParse({ schemaVersion: 1, game }).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  describe("D1's table, for the plan and the declared app", () => {
    it("docker, console rcon, protocol absent or source, no dialect: console-command as today", async () => {
      for (const rcon of [LEGACY_RCON, { ...LEGACY_RCON, protocol: "source" }]) {
        expect(await planIssues({ agent: agent({ console: "rcon", rcon }) })).toEqual([]);
        expect(declaredIssues({ runtime: "docker", console: "rcon", rcon })).toEqual([]);
      }
    });

    it("docker, console rcon, bercon with arma-reforger or no dialect: console-command and controls", async () => {
      const { dialect: _dialect, ...bercon } = RCON;
      for (const [rcon, controls] of [
        [RCON, CONTROLS],
        [bercon, CONTROLS.slice(0, 1)],
      ] as const) {
        expect(await planIssues({ agent: agent({ console: "rcon", rcon, controls }) })).toEqual([]);
        expect(declaredIssues({ runtime: "docker", console: "rcon", rcon })).toEqual([]);
      }
    });

    it("docker, console attach or linuxgsm, with the dialect: controls only", async () => {
      for (const console of ["attach", "linuxgsm"]) {
        const parsed = DeployPlanSchema.parse({
          ...(await basePlan()),
          deploy: recreateDeploy(await basePlan()),
          gameServer: { agent: agent({ console, rcon: RCON, controls: CONTROLS }) },
        });
        expect(parsed.gameServer?.agent?.rcon).toEqual(RCON);
        expect(parsed.gameServer?.agent?.controls).toEqual(CONTROLS);
        expect(declaredIssues({ runtime: "docker", console, rcon: RCON })).toEqual([]);
      }
    });

    it("linuxgsm with armarserver, console linuxgsm, bercon and arma-reforger: plan.md D1's example", async () => {
      const gameServer = {
        ...NATIVE,
        agent: agent({ console: "linuxgsm", rcon: RCON, controls: CONTROLS }),
      };
      const base = await basePlan();
      const parsed = DeployPlanSchema.parse({ ...base, deploy: recreateDeploy(base), gameServer });
      expect(parsed.gameServer?.agent).toMatchObject({ rcon: RCON, controls: CONTROLS });
      const declared = DeclaredAppSchema.parse({
        schemaVersion: 1,
        game: { ...NATIVE, console: "linuxgsm", agent: agent({ rcon: RCON, controls: CONTROLS }) },
      });
      expect(declared.game?.agent).toMatchObject({ rcon: RCON, controls: CONTROLS });
    });

    it("keeps a control's requires.dialect in gameServer.migration.from (feature 092)", () => {
      const control = { ...MODERATION[0], requires: { dialect: "arma-reforger" } };
      const from = {
        ...NATIVE,
        agent: agent({ console: "linuxgsm", rcon: RCON, controls: [control] }),
      };
      expect(GameMigrationFromSchema.safeParse(from).error?.issues ?? []).toEqual([]);
    });
  });

  describe("refusals, each saying what to change", () => {
    it("refuses dialect arma-reforger with protocol source, or with protocol left out", async () => {
      for (const protocol of ["source", undefined]) {
        const rcon = { ...RCON, protocol };
        const said = protocol ?? "left out, which means source";
        expect(await planIssues({ agent: agent({ console: "rcon", rcon }) })).toEqual([
          `gameServer.agent.rcon.protocol: is ${said}, but dialect arma-reforger speaks bercon; set protocol: bercon`,
        ]);
        expect(declaredIssues({ runtime: "docker", console: "rcon", rcon })).toEqual([
          `game.rcon.protocol: is ${said}, but dialect arma-reforger speaks bercon; set protocol: bercon`,
        ]);
      }
    });

    it("refuses rcon natively without dialect", async () => {
      const { dialect: _dialect, ...bercon } = RCON;
      const list = GAME_RCON_DIALECT_IDS.join(", ");
      const message = `serves only controls with console: linuxgsm, and they need its dialect; set rcon.dialect (${list}) with its protocol, or remove rcon`;
      expect(
        await planIssues({ ...NATIVE, agent: agent({ console: "linuxgsm", rcon: bercon }) }),
      ).toEqual([`gameServer.agent.rcon: ${message}`]);
      expect(
        declaredIssues({ ...NATIVE, console: "linuxgsm", agent: agent({ rcon: bercon }) }),
      ).toEqual([
        `game.agent.rcon: serves only controls without console: rcon, and they need its dialect; set rcon.dialect (${list}) with its protocol, or remove rcon`,
      ]);
    });

    it("refuses rcon natively with another serverScript", async () => {
      const other = { runtime: "linuxgsm", linuxgsm: { serverScript: "mcserver" } };
      const message =
        'with dialect arma-reforger is only for linuxgsm.serverScript: armarserver on runtime: "linuxgsm", not mcserver; remove rcon, or set runtime: "docker" to reach this game over RCON';
      expect(
        await planIssues({ ...other, agent: agent({ console: "linuxgsm", rcon: RCON }) }),
      ).toEqual([`gameServer.agent.rcon: ${message}`]);
      expect(
        declaredIssues({ ...other, console: "linuxgsm", agent: agent({ rcon: RCON }) }),
      ).toEqual([`game.agent.rcon: ${message}`]);
      expect(declaredIssues({ ...other, console: "linuxgsm", rcon: RCON })).toEqual([
        `game.rcon: ${message}`,
      ]);
    });

    it("refuses console: rcon natively for a game without an RCON entry, with one message", async () => {
      const today =
        'cannot be "rcon" with runtime: "linuxgsm" and linuxgsm.serverScript: armarserver: on bare metal its RCON serves only controls, with console: linuxgsm and rcon.dialect: arma-reforger. Set console to "linuxgsm", which sends console commands through the game\'s tmux session (or use runtime: "docker" to reach the game over RCON)';
      expect(
        await planIssues({ ...NATIVE, agent: agent({ console: "rcon", rcon: RCON }) }),
      ).toEqual([`gameServer.console: ${today}`]);
      expect(declaredIssues({ ...NATIVE, console: "rcon", rcon: RCON })).toEqual([
        `game.console: ${today}`,
      ]);
    });

    it("refuses rcon in Docker with neither console: rcon nor a dialect", async () => {
      const { dialect: _dialect, ...bercon } = RCON;
      const list = GAME_RCON_DIALECT_IDS.join(", ");
      expect(await planIssues({ agent: agent({ console: "attach", rcon: bercon }) })).toEqual([
        `gameServer.agent.rcon: serves only controls with console: attach, and they need its dialect; set rcon.dialect (${list}) with its protocol, set console: rcon, or remove rcon`,
      ]);
      expect(declaredIssues({ runtime: "docker", console: "linuxgsm", rcon: bercon })).toEqual([
        `game.rcon: serves only controls with console: linuxgsm, and they need its dialect; set rcon.dialect (${list}) with its protocol, or remove rcon`,
      ]);
    });

    it("refuses a moderation handler without a dialect", async () => {
      const list = GAME_RCON_DIALECT_IDS.join(", ");
      for (const control of MODERATION) {
        expect(
          await planIssues({
            agent: agent({ console: "rcon", rcon: LEGACY_RCON, controls: [control] }),
          }),
          control.handler,
        ).toEqual([
          `gameServer.agent.controls.0.handler: runs ${control.handler} through the game's RCON, which needs rcon.dialect; set rcon with protocol and dialect (${list}), or remove this control`,
        ]);
      }
      expect(
        await planIssues({ agent: agent({ console: "attach", controls: MODERATION.slice(0, 1) }) }),
      ).toEqual([
        `gameServer.agent.controls.0.handler: runs players.list through the game's RCON, which needs rcon.dialect; set rcon with protocol and dialect (${list}), or remove this control`,
      ]);
    });

    it("refuses a moderation handler with a dialect that lacks it", () => {
      const { "bans.remove": _remove, ...handlers } = GAME_RCON_DIALECTS["arma-reforger"].handlers;
      const lacking = {
        lacking: {
          protocol: "bercon" as const,
          transport: "udp" as const,
          docker: true,
          playerId: GAME_RCON_DIALECTS["arma-reforger"].playerId,
          handlers,
          unsupported: [],
        },
      };
      expect(gameControlDialectIssue("bans.remove", "lacking", lacking)).toBe(
        "runs bans.remove, which dialect lacking doesn't support; remove this control",
      );
      expect(gameControlDialectIssue("bans.list", "lacking", lacking)).toBeUndefined();
      // Action handlers and test.ping need no dialect.
      expect(gameControlDialectIssue("restart", undefined)).toBeUndefined();
      expect(gameControlDialectIssue("test.ping", undefined)).toBeUndefined();
      for (const control of MODERATION) {
        expect(
          gameControlDialectIssue(control.handler as "players.list", "arma-reforger"),
        ).toBeUndefined();
      }
    });

    it("refuses requires.dialect that doesn't match rcon.dialect", async () => {
      const control = {
        id: "test.ping",
        version: 1,
        handler: "test.ping",
        requires: { dialect: "arma-reforger" },
      };
      expect(
        await planIssues({
          agent: agent({ console: "rcon", rcon: LEGACY_RCON, controls: [control] }),
        }),
      ).toEqual([
        "gameServer.agent.controls.0.requires.dialect: is arma-reforger, but rcon has no dialect; set rcon.dialect: arma-reforger with its protocol, or remove this control",
      ]);
      expect(
        declaredIssues({ ...NATIVE, console: "linuxgsm", agent: agent({ controls: [control] }) }),
      ).toEqual([
        "game.agent.controls.0.requires.dialect: is arma-reforger, but rcon has no dialect; set rcon.dialect: arma-reforger with its protocol, or remove this control",
      ]);
      expect(
        await planIssues({ agent: agent({ console: "rcon", rcon: RCON, controls: [control] }) }),
      ).toEqual([]);
    });

    const ban = (min: number, max: number) =>
      planIssues({
        agent: agent({
          console: "rcon",
          rcon: RCON,
          controls: [
            {
              id: "players.ban",
              version: 1,
              handler: "players.ban",
              params: { durationSeconds: { type: "integer", min, max } },
            },
          ],
        }),
      });

    for (const [min, max] of [
      [59, 3600],
      [60, 31_536_001],
      [-1, 3600],
    ] as const) {
      it(`refuses players.ban's durationSeconds from ${min} to ${max}, outside 60 to 31536000`, async () => {
        expect(await ban(min, max)).toEqual([
          "gameServer.agent.controls.0.params.durationSeconds: must stay within 60 to 31536000, players.ban's own limits for durationSeconds; narrow min and max",
        ]);
      });
    }

    it("refuses players.ban's durationSeconds with min 0, a permanent ban", async () => {
      expect(await ban(0, 3600)).toEqual([
        "gameServer.agent.controls.0.params.durationSeconds: must not take 0, which bans permanently; grant players.ban-permanent for that, and keep min within 60 to 31536000",
      ]);
      expect(await ban(60, 31_536_000)).toEqual([]);
    });

    it("refuses a moderation handler's fixed argument changed, or one it doesn't take", async () => {
      const kick = (params: unknown) =>
        planIssues({
          agent: agent({
            console: "rcon",
            rcon: RCON,
            controls: [{ id: "players.kick", version: 1, handler: "players.kick", params }],
          }),
        });
      expect(
        await kick({ playerName: { type: "string", pattern: "^.+$", maxLength: 64 } }),
      ).toEqual([
        expect.stringMatching(
          /^gameServer\.agent\.controls\.0\.params\.playerName: must be players\.kick's own playerName/,
        ),
      ]);
      expect(await kick({ reason: { type: "string", pattern: "^.+$", maxLength: 64 } })).toEqual([
        "gameServer.agent.controls.0.params.reason: players.kick takes only playerId, playerName; remove reason",
      ]);
      expect(await kick({ playerId: { type: "integer", min: 0, max: 2 ** 31 } })).toEqual([
        "gameServer.agent.controls.0.params.playerId: must stay within 0 to 2147483647, players.kick's own limits for playerId; narrow min and max",
      ]);
    });
  });

  describe("the tables", () => {
    it("lists all twenty-one dialects with anchored string or integer ids (<= 64 chars), nativeServerScripts, and transports (T9119-T9137)", () => {
      expect(GAME_RCON_DIALECT_IDS).toEqual([
        "arma-reforger",
        "minecraft-java",
        "quake3",
        "rtcw",
        "enemy-territory",
        "quake2",
        "quakeworld",
        "cod4x",
        "rust",
        "source-engine",
        "cs2",
        "squad",
        "ark",
        "sandstorm",
        "factorio",
        "zomboid",
        "goldsrc",
        "battleye",
        "conan",
        "palworld",
        "seven-days",
      ]);
      expect(GAME_RCON_DIALECTS["arma-reforger"]).toMatchObject({
        protocol: "bercon",
        transport: "udp",
        docker: true,
        nativeServerScripts: ["armarserver"],
        unsupported: ["announce"],
      });
      for (const id of GAME_RCON_DIALECT_IDS) {
        const spec = GAME_RCON_DIALECTS[id];
        expect(["tcp", "udp"]).toContain(spec.transport);
        if (spec.playerId.type === "string") {
          expect(spec.playerId.pattern.startsWith("^")).toBe(true);
          expect(spec.playerId.pattern.endsWith("$")).toBe(true);
          expect(spec.playerId.maxLength).toBeLessThanOrEqual(64);
        }
        if ("banId" in spec && spec.banId.type === "string") {
          expect(spec.banId.pattern.startsWith("^")).toBe(true);
          expect(spec.banId.pattern.endsWith("$")).toBe(true);
          expect(spec.banId.maxLength).toBeLessThanOrEqual(64);
        }
      }
    });

    it("accepts Minecraft Java, id's games, CoD4x, and Rust with their exact scripts, ids, and handlers (T9120-T9121)", async () => {
      const mcRcon = {
        port: 25575,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "minecraft-java",
      };
      const mcControls = [
        { id: "players.list", version: 1, handler: "players.list" },
        { id: "players.kick", version: 1, handler: "players.kick" },
        { id: "players.ban-permanent", version: 1, handler: "players.ban-permanent" },
        { id: "bans.list", version: 1, handler: "bans.list" },
        { id: "bans.remove", version: 1, handler: "bans.remove" },
      ];
      expect(
        await planIssues({ agent: agent({ console: "rcon", rcon: mcRcon, controls: mcControls }) }),
      ).toEqual([]);
      for (const script of ["mcserver", "pmcserver"]) {
        expect(
          await planIssues({
            runtime: "linuxgsm",
            linuxgsm: { serverScript: script },
            agent: agent({ console: "linuxgsm", rcon: mcRcon, controls: mcControls }),
          }),
          script,
        ).toEqual([]);
      }
      // Minecraft Java omits temporary players.ban (Minecraft has no timed ban command).
      expect(
        await planIssues({
          agent: agent({
            console: "rcon",
            rcon: mcRcon,
            controls: [{ id: "players.ban", version: 1, handler: "players.ban" }],
          }),
        }),
      ).toEqual([
        "gameServer.agent.controls.0.handler: runs players.ban, which dialect minecraft-java doesn't support; remove this control",
      ]);

      // Wave 7 Source RCON dialects (T9125, T9127, T9129, T9130, T9131, T9133, T9134).
      // Source engine accepts TF2/CS:S/CS:GO/GMod/L4D2 and refuses l4dserver.
      const srcRcon = {
        port: 27015,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "source-engine",
      };
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "tf2server" },
          agent: agent({
            console: "linuxgsm",
            rcon: srcRcon,
            controls: [{ id: "bans.remove", version: 1, handler: "bans.remove" }],
          }),
        }),
      ).toEqual([]);
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "l4dserver" },
          agent: agent({
            console: "linuxgsm",
            rcon: srcRcon,
            controls: [{ id: "players.list", version: 1, handler: "players.list" }],
          }),
        }),
      ).toEqual([
        'gameServer.agent.rcon: with dialect source-engine is only for linuxgsm.serverScript: tf2server, cssserver, csgoserver, gmodserver, l4d2server on runtime: "linuxgsm", not l4dserver; remove rcon, or set runtime: "docker" to reach this game over RCON',
      ]);
      // Sandstorm accepts inssserver and refuses insserver (the 2014 Source game).
      const sandstormRcon = {
        port: 27015,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "sandstorm",
      };
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "inssserver" },
          agent: agent({
            console: "linuxgsm",
            rcon: sandstormRcon,
            controls: [{ id: "bans.remove", version: 1, handler: "bans.remove" }],
          }),
        }),
      ).toEqual([]);
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "insserver" },
          agent: agent({
            console: "linuxgsm",
            rcon: sandstormRcon,
            controls: [{ id: "players.list", version: 1, handler: "players.list" }],
          }),
        }),
      ).toEqual([
        'gameServer.agent.rcon: with dialect sandstorm is only for linuxgsm.serverScript: inssserver on runtime: "linuxgsm", not insserver; remove rcon, or set runtime: "docker" to reach this game over RCON',
      ]);
      // CS2, Squad, ARK, Factorio, Zomboid, GoldSrc, BattlEye, Rust, Conan, Palworld, 7D2D parse on their LinuxGSM scripts and refuse unsupported handlers.
      for (const [dialect, protocol, script, badHandler] of [
        ["cs2", "source", "cs2server", "players.ban-permanent"],
        ["squad", "source", "squadserver", "bans.list"],
        ["squad", "source", "squad44server", "players.ban"],
        ["ark", "source", "arkserver", "bans.remove"],
        ["factorio", "source", "fctrserver", "players.ban"],
        ["zomboid", "source", "pzserver", "players.ban-permanent"],
        ["goldsrc", "goldsrc", "csserver", "announce"],
        ["battleye", "bercon", "arma3server", "announce"],
        ["battleye", "bercon", "dayzserver", "announce"],
        ["rust", "webrcon", "rustserver", "players.ban"],
        ["conan", "source", "ceserver", "bans.list"],
        ["palworld", "source", "pwserver", "players.ban-permanent"],
        ["seven-days", "telnet", "sdtdserver", "bans.remove"],
      ] as const) {
        const rcon = { port: 27015, passwordVar: "RCON_PASSWORD", protocol, dialect };
        expect(
          await planIssues({
            runtime: "linuxgsm",
            linuxgsm: { serverScript: script },
            agent: agent({
              console: "linuxgsm",
              rcon,
              controls: [{ id: "players.kick", version: 1, handler: "players.kick" }],
            }),
          }),
          `${dialect}/${script}`,
        ).toEqual([]);
        if (badHandler !== "announce") {
          expect(
            await planIssues({
              runtime: "linuxgsm",
              linuxgsm: { serverScript: script },
              agent: agent({
                console: "linuxgsm",
                rcon,
                controls: [{ id: "bad.ctrl", version: 1, handler: badHandler }],
              }),
            }),
            `${dialect}/${badHandler}`,
          ).toEqual([
            `gameServer.agent.controls.0.handler: runs ${badHandler}, which dialect ${dialect} doesn't support; remove this control`,
          ]);
        }
      }

      // Enemy Territory accepts both etlserver and wetserver for players.list, refuses players.kick and Docker.
      const etRcon = {
        port: 27960,
        passwordVar: "RCON_PASSWORD",
        protocol: "quake",
        dialect: "enemy-territory",
      };
      for (const script of ["etlserver", "wetserver"]) {
        expect(
          await planIssues({
            runtime: "linuxgsm",
            linuxgsm: { serverScript: script },
            agent: agent({
              console: "linuxgsm",
              rcon: etRcon,
              controls: [{ id: "players.list", version: 1, handler: "players.list" }],
            }),
          }),
          script,
        ).toEqual([]);
      }
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "etlserver" },
          agent: agent({
            console: "linuxgsm",
            rcon: etRcon,
            controls: [{ id: "players.kick", version: 1, handler: "players.kick" }],
          }),
        }),
      ).toEqual([
        "gameServer.agent.controls.0.handler: runs players.kick, which dialect enemy-territory doesn't support; remove this control",
      ]);
      expect(await planIssues({ agent: agent({ console: "attach", rcon: etRcon }) })).not.toEqual(
        [],
      );

      // CoD4x enforces 30-day ban maximum and omits bans.list.
      const cod4xRcon = {
        port: 28960,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "cod4x",
      };
      expect(
        await planIssues({
          agent: agent({
            console: "rcon",
            rcon: cod4xRcon,
            controls: [
              {
                id: "players.ban",
                version: 1,
                handler: "players.ban",
                params: { durationSeconds: { type: "integer", min: 60, max: 2_592_000 } },
              },
              { id: "bans.remove", version: 1, handler: "bans.remove" },
            ],
          }),
        }),
      ).toEqual([]);
      expect(
        await planIssues({
          agent: agent({
            console: "rcon",
            rcon: cod4xRcon,
            controls: [
              {
                id: "players.ban",
                version: 1,
                handler: "players.ban",
                params: { durationSeconds: { type: "integer", min: 60, max: 2_592_001 } },
              },
            ],
          }),
        }),
      ).toEqual([
        "gameServer.agent.controls.0.params.durationSeconds: must stay within 60 to 2592000, players.ban's own limits for durationSeconds; narrow min and max",
      ]);

      // Rust supports players.list alone over webrcon natively.
      expect(
        await planIssues({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "rustserver" },
          agent: agent({
            console: "linuxgsm",
            rcon: {
              port: 28016,
              passwordVar: "RCON_PASSWORD",
              protocol: "webrcon",
              dialect: "rust",
            },
            controls: [{ id: "players.list", version: 1, handler: "players.list" }],
          }),
        }),
      ).toEqual([]);
    });

    it("gives the moderation handlers their fixed arguments (spec FR-9151) and no action", () => {
      const player = {
        playerId: { type: "integer", min: 0, max: 2_147_483_647 },
        playerName: {
          type: "string",
          pattern: "^[^\\p{Cc}\\u2028\\u2029\\u202A-\\u202E\\u2066-\\u2069]*$",
          maxLength: 64,
        },
      };
      const page = { type: "integer", min: 1, max: 40 };
      expect({
        "players.list": GAME_CONTROL_HANDLERS["players.list"],
        "players.kick": GAME_CONTROL_HANDLERS["players.kick"],
        "players.ban": GAME_CONTROL_HANDLERS["players.ban"],
        "players.ban-permanent": GAME_CONTROL_HANDLERS["players.ban-permanent"],
        "bans.list": GAME_CONTROL_HANDLERS["bans.list"],
        "bans.remove": GAME_CONTROL_HANDLERS["bans.remove"],
      }).toEqual({
        "players.list": { moderation: true, params: {} },
        "players.kick": { moderation: true, params: player },
        "players.ban": {
          moderation: true,
          params: { ...player, durationSeconds: { type: "integer", min: 60, max: 31_536_000 } },
        },
        "players.ban-permanent": { moderation: true, params: player },
        "bans.list": { moderation: true, params: { page } },
        "bans.remove": {
          moderation: true,
          params: {
            identityId: {
              type: "string",
              pattern:
                "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$",
              maxLength: 36,
            },
            page,
          },
        },
      });
      const name = new RegExp(`^(?:${player.playerName.pattern})$`, "u");
      expect(["", "Zoë the 2nd", 'a "quoted" #name;'].every((value) => name.test(value))).toBe(
        true,
      );
      expect(
        [
          "line\nbreak",
          "tab\there",
          "nul\u0000",
          "ls\u2028sep",
          "ps\u2029sep",
          "lre\u202A",
          "rle\u202B",
          "pdf\u202C",
          "lro\u202D",
          "rlo\u202E",
          "lri\u2066",
          "rli\u2067",
          "fsi\u2068",
          "pdi\u2069",
        ].some((value) => name.test(value)),
      ).toBe(false);
      const identity = new RegExp(
        `^(?:${GAME_CONTROL_HANDLERS["bans.remove"].params.identityId.pattern})$`,
        "u",
      );
      expect(identity.test("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe(true);
      expect(identity.test("0f8fad5b-d9cb-469f-a165-70867728950e #kick 1")).toBe(false);
    });

    it("refuses writableConfigs grants on RCON settings for dialects too: each pointer, parent, case and ./ (T9119)", async () => {
      const armaWith = (writableConfigs: unknown[]) => ({
        ...NATIVE,
        agent: agent({
          console: "linuxgsm",
          rcon: RCON,
          allowedActions: ["status", "config-edit"],
          writableConfigs,
        }),
      });
      const jsonGrant = (path: string, pointer: string, access: "read" | "read-write" = "read") => [
        {
          path,
          format: "json",
          fields: [{ pointer, type: "string", maxLength: 64, access }],
        },
      ];
      // Every written pointer, read or write, plus parent /rcon and case/./ variants.
      for (const [path, pointer, access] of [
        ["armarserver_config.json", "/rcon/address", "read"],
        ["armarserver_config.json", "/rcon/port", "read-write"],
        ["armarserver_config.json", "/rcon/permission", "read"],
        ["armarserver_config.json", "/rcon/password", "read"],
        ["armarserver_config.json", "/rcon", "read"],
        ["armarserver_config.json", "/rcon", "read-write"],
        ["ArmarServer_Config.json", "/rcon/port", "read"],
        ["./armarserver_config.json", "/rcon/port", "read"],
        ["./ArmarServer_Config.json", "/rcon", "read"],
      ] as const) {
        const issues = await planIssues(armaWith(jsonGrant(path, pointer, access)));
        expect(issues.join("\n"), `${path} ${pointer} ${access}`).toContain(
          "a setting of the game's RCON",
        );
        const declIssues = declaredIssues({
          ...NATIVE,
          agent: agent({
            console: "linuxgsm",
            rcon: RCON,
            allowedActions: ["status", "config-edit"],
            writableConfigs: jsonGrant(path, pointer, access),
          }),
        });
        expect(declIssues.join("\n"), `declared ${path} ${pointer}`).toContain(
          "a setting of the game's RCON",
        );
      }
      // Flat allowedKeys on RCON parent or leaf keys are refused too.
      expect(
        (
          await planIssues(armaWith([{ path: "ArmarServer_Config.json", allowedKeys: ["rcon"] }]))
        ).join("\n"),
      ).toContain("a setting of the game's RCON");
      // Non-RCON fields in armarserver_config.json (including /a2s/port) stay allowed.
      expect(
        await planIssues(
          armaWith(jsonGrant("armarserver_config.json", "/game/name", "read-write")),
        ),
      ).toEqual([]);
      expect(
        await planIssues(armaWith(jsonGrant("armarserver_config.json", "/a2s/port", "read"))),
      ).toEqual([]);
      // LINUXGSM_RCON_GAMES dialect (minecraft-java with console: linuxgsm) also refuses its RCON settings.
      const mcRcon = {
        port: 25575,
        passwordVar: "RCON_PASSWORD",
        protocol: "source",
        dialect: "minecraft-java",
      };
      for (const path of ["server.properties", "Server.Properties", "./server.properties"]) {
        expect(
          (
            await planIssues({
              runtime: "linuxgsm",
              linuxgsm: { serverScript: "mcserver" },
              agent: agent({
                console: "linuxgsm",
                rcon: mcRcon,
                allowedActions: ["status", "config-edit"],
                writableConfigs: [{ path, allowedKeys: ["rcon.port"] }],
              }),
            })
          ).join("\n"),
          path,
        ).toContain("a setting of the game's RCON");
      }
    });
  });

  describe("gameRconPermission", () => {
    const withControls = (handlers: readonly string[], rcon: unknown = RCON) =>
      gameRconPermission(
        GameServerAgentSchema.parse(
          agent({
            console: "linuxgsm",
            rcon,
            controls: handlers.map((handler) => ({
              id: `ctl.${handler.replace(".", "-")}`,
              version: 1,
              handler,
            })),
          }),
        ),
      );

    it("is monitor when players.list is the only moderation handler", () => {
      expect(withControls(["players.list"])).toBe("monitor");
      expect(withControls(["players.list", "restart", "test.ping"])).toBe("monitor");
    });

    it("is admin when any other moderation handler is granted", () => {
      for (const handler of [
        "players.kick",
        "players.ban",
        "players.ban-permanent",
        "bans.list",
        "bans.remove",
      ]) {
        expect(withControls(["players.list", handler]), handler).toBe("admin");
        expect(withControls([handler]), handler).toBe("admin");
      }
    });

    it("is monitor with a dialect and no moderation handler, and undefined without a dialect", () => {
      expect(withControls([])).toBe("monitor");
      expect(withControls(["restart"])).toBe("monitor");
      expect(gameRconPermission({})).toBeUndefined();
      expect(gameRconPermission({ rcon: GameServerRconSchema.parse(LEGACY_RCON) })).toBeUndefined();
      const { dialect: _dialect, ...bercon } = RCON;
      expect(gameRconPermission({ rcon: GameServerRconSchema.parse(bercon) })).toBeUndefined();
    });
  });

  it("keeps the existing rcon messages for plans without the new fields", async () => {
    expect(await planIssues({ agent: agent({ console: "attach", rcon: LEGACY_RCON }) })).toEqual([
      "gameServer.agent.rcon: is only for console: rcon; remove it, or set console: rcon",
    ]);
    expect(await planIssues({ agent: agent({ console: "rcon" }) })).toEqual([
      "gameServer.agent.rcon: is required with console: rcon: the port the game listens on for RCON and the variable holding its password, such as { port: 25575, passwordVar: RCON_PASSWORD }",
    ]);
    expect(
      await planIssues({ ...NATIVE, agent: agent({ console: "linuxgsm", rcon: LEGACY_RCON }) }),
    ).toEqual([
      "gameServer.agent.rcon: is only for console: rcon; remove it, or set console: rcon",
    ]);
    expect(declaredIssues({ runtime: "docker", console: "attach", rcon: LEGACY_RCON })).toEqual([
      "game.rcon: is only for console: rcon; remove it, or set console: rcon",
    ]);
  });
});

describe("gameServer.linuxgsm ports, portOffset and diskGb (feature 094)", () => {
  const NO_WEB_PLAN = path.resolve(import.meta.dirname, "__fixtures__/plan-no-web.yaml");

  /** Valheim's ports from plan.md D2: the query port is the game port plus 1. */
  const VALHEIM = [
    { name: "game", protocol: "udp", default: 2456, set: [{ lgsm: "port" }] },
    { name: "query", protocol: "udp", default: 2457, set: "derived" },
  ];

  /** Arma Reforger's from plan.md D2, one port in two fields, without RCON's `set: agent` (Q9). */
  const ARMA = [
    {
      name: "game",
      protocol: "udp",
      default: 2001,
      set: [
        { file: "armarserver_config.json", format: "json", pointer: "/bindPort" },
        { file: "armarserver_config.json", format: "json", pointer: "/publicPort" },
      ],
    },
    {
      name: "query",
      protocol: "udp",
      default: 17777,
      set: [{ file: "armarserver_config.json", format: "json", pointer: "/a2s/port" }],
    },
  ];

  /** Arma Reforger's ports and RCON's, which the native agent's RCON writes (Q9), moved by 10. */
  const ARMA_RCON = {
    serverScript: "armarserver",
    ports: [
      ...ARMA,
      { name: "rcon", protocol: "udp", default: 19999, public: false, set: "agent" },
    ],
    portOffset: 10,
  };

  /** A native agent with feature 091's RCON on `rconPort`, or without RCON. */
  const rconAgent = (rconPort?: number) => ({
    enabled: true,
    console: "linuxgsm",
    allowedActions: ["status"],
    ...(rconPort === undefined
      ? {}
      : {
          rcon: {
            port: rconPort,
            passwordVar: "RCON_PASSWORD",
            protocol: "bercon",
            dialect: "arma-reforger",
          },
        }),
  });

  const udp = (...ports: number[]) => ports.map((port) => ({ port, protocol: "udp" }));

  /** A native game's plan without web: `linuxgsm` beside its script, and its public ports. */
  async function nativePlan(
    linuxgsm: Record<string, unknown>,
    publicPorts: unknown[],
    extra: Record<string, unknown> = {},
  ) {
    const base = await readArtifact("plan", NO_WEB_PLAN);
    return {
      ...base,
      app: { ...base.app, publicPorts },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "vhserver", ...linuxgsm } },
      ...extra,
    };
  }

  /** Every issue of parsing `plan`, as `path: message`. */
  const planIssues = (plan: unknown) =>
    (DeployPlanSchema.safeParse(plan).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );

  /** Every issue of parsing a native game's `gameServer` with `linuxgsm` and `agent`. */
  const gameIssues = (linuxgsm: Record<string, unknown>, agent?: unknown) => {
    const game = { runtime: "linuxgsm", linuxgsm: { serverScript: "vhserver", ...linuxgsm } };
    return (GameServerSchema.safeParse({ ...game, agent }).error?.issues ?? []).map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
  };

  /** A port with one target, as `set` gives it. */
  const port = (name: string, defaultPort: number, ...set: unknown[]) => ({
    name,
    protocol: "udp",
    default: defaultPort,
    set,
  });

  /** A target in a config file, as `set` gives it. */
  const file = (name: string, format = "ini", pointer = "/port") => ({
    file: name,
    format,
    pointer,
  });

  it("parses Valheim's and Arma Reforger's ports from plan.md D2, with and without portOffset", async () => {
    const games: [readonly object[], readonly number[]][] = [
      [VALHEIM, [2456, 2457]],
      [ARMA, [2001, 17777]],
    ];
    for (const [ports, defaults] of games) {
      for (const offset of [undefined, 10]) {
        const moved = defaults.map((one) => one + (offset ?? 0));
        const plan = DeployPlanSchema.parse(
          await nativePlan({ ports, portOffset: offset, diskGb: 8 }, udp(...moved)),
        );
        const linuxgsm = linuxGsmOf(plan);
        expect(linuxgsm?.portOffset).toBe(offset);
        expect(linuxgsm?.diskGb).toBe(8);
        // public defaults to true; nothing else is added.
        expect(linuxgsm?.ports).toEqual(ports.map((entry) => ({ ...entry, public: true })));
      }
    }
  });

  it("parses a native game sharing a server with memoryMb, diskGb and ports, and refuses each one missing by name", async () => {
    const shares = {
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        shares: { app: "first-app", provider: "hetzner" },
        edge: "caddy",
      },
    };
    const full = { memoryMb: 4096, diskGb: 8, ports: VALHEIM };
    const shared = DeployPlanSchema.parse(await nativePlan(full, udp(2456, 2457), shares));
    expect(linuxGsmOf(shared)).toMatchObject({ memoryMb: 4096, diskGb: 8 });
    for (const field of ["memoryMb", "diskGb", "ports"] as const) {
      const { [field]: _missing, ...rest } = full;
      expect(planIssues(await nativePlan(rest, udp(2456, 2457), shares))).toEqual([
        `gameServer.linuxgsm: needs linuxgsm.${field} on a shared server (target.shares): OpsCrew counts every game's memory and disk on the server and moves its ports apart from the other apps'; set it, or give the game a server of its own`,
      ]);
    }
    expect(planIssues(await nativePlan({}, udp(2456, 2457), shares))).toEqual([
      expect.stringMatching(
        /^gameServer\.linuxgsm: needs linuxgsm\.memoryMb, linuxgsm\.diskGb and linuxgsm\.ports on a shared server .*; set them, or/,
      ),
    ]);
  });

  describe("refusals of an entry, each naming the field and what to do", () => {
    it("refuses a duplicate name", () => {
      expect(gameIssues({ ports: [VALHEIM[0], { ...VALHEIM[1], name: "game" }] })).toEqual([
        "linuxgsm.ports.1.name: repeats game; give each port its own name",
      ]);
    });

    it("refuses two entries with the same port and protocol, but not on two protocols", () => {
      expect(gameIssues({ ports: [VALHEIM[0], { ...VALHEIM[1], default: 2456 }] })).toEqual([
        "linuxgsm.ports.1.default: is 2456/udp, as port game is; list each port once",
      ]);
      const tcp = { ...VALHEIM[1], default: 2456, protocol: "tcp" };
      expect(gameIssues({ ports: [VALHEIM[0], tcp] })).toEqual([]);
    });

    it("refuses a default plus portOffset under 1024 or over 65535", () => {
      expect(gameIssues({ ports: [port("game", 80, { lgsm: "port" })] })).toEqual([
        "linuxgsm.ports.0.default: is 80, under 1024, which the game's own Linux user can't open; set the game to a port from 1024 up, in its config and here",
      ]);
      const over = gameIssues({ ports: [port("game", 65000, { lgsm: "port" })], portOffset: 1000 });
      expect(over).toEqual([
        "linuxgsm.ports.0.default: moves to 66000 with portOffset 1000, over 65535, the highest port; lower portOffset",
      ]);
    });

    it("refuses ports of which none has targets", () => {
      expect(gameIssues({ ports: [VALHEIM[1]] })).toEqual([
        expect.stringMatching(
          /^linuxgsm\.ports: must have at least one port with targets in set: .*; give the game's main port its LinuxGSM setting or config field$/,
        ),
      ]);
    });

    it("takes set: agent with feature 091's agent.rcon on that moved port (plan.md Q9)", () => {
      expect(gameIssues(ARMA_RCON, rconAgent(20009))).toEqual([]);
      expect(gameIssues({ ports: [VALHEIM[0], { ...VALHEIM[1], set: "auto" }] })).toEqual([
        expect.stringMatching(
          /^linuxgsm\.ports\.1\.set: must be "derived" .*, "agent" .* or a list of 1 to 4 targets/,
        ),
      ]);
    });
  });

  describe("refusals of a target, each naming the field and what to do", () => {
    it("takes LinuxGSM port settings and refuses another variable", () => {
      for (const lgsm of ["port", "queryport", "rconport", "port2port"]) {
        expect(gameIssues({ ports: [port("game", 2456, { lgsm })] })).toEqual([]);
      }
      for (const lgsm of ["Port", "servername", "query_port", "1port", `${"a".repeat(32)}port`]) {
        expect(gameIssues({ ports: [port("game", 2456, { lgsm })] })).toEqual([
          "linuxgsm.ports.0.set.0.lgsm: must be a LinuxGSM port setting, lowercase letters and digits ending in port, such as port or queryport; use the name the game's _default.cfg gives it",
        ]);
      }
    });

    it("refuses a file in lgsm or config-lgsm, a secrets-* file and an absolute path", () => {
      for (const [name, why] of [
        ["lgsm/config-lgsm/vhserver/vhserver.cfg", "inside LinuxGSM's own `lgsm` folder"],
        ["config-lgsm/vhserver.cfg", "inside LinuxGSM's own `config-lgsm` folder"],
        ["secrets-vhserver.cfg", "a LinuxGSM `secrets-*` file"],
      ] as const) {
        expect(gameIssues({ ports: [port("game", 2456, file(name))] })).toEqual([
          expect.stringMatching(
            new RegExp(
              `^linuxgsm\\.ports\\.0\\.set\\.0\\.file: must not be ${why.replace(/[*]/g, "\\*")}.*; name the game's own config file, or write a LinuxGSM setting with \\{ lgsm: <name> \\}$`,
            ),
          ),
        ]);
      }
      const absolute = file("/home/vhserver/server.cfg");
      expect(gameIssues({ ports: [port("game", 2456, absolute)] })).toEqual([
        expect.stringMatching(
          /^linuxgsm\.ports\.0\.set\.0\.file: must be a relative path .*absolute path.*; give the game's config file relative to serverfiles/,
        ),
      ]);
    });

    it("refuses a format whose extension doesn't fit", () => {
      const properties = file("server.properties", "json");
      expect(gameIssues({ ports: [port("game", 2456, properties)] })).toEqual([
        "linuxgsm.ports.0.set.0.file: must end in .json, .eco, .config for format: json; choose the format that fits the file, or another file",
      ]);
    });

    it("refuses a pointer feature 089 refuses, and takes a port-named one", () => {
      const secret = file("server.json", "json", "/rcon/password");
      expect(gameIssues({ ports: [port("game", 2001, secret)] })).toEqual([
        expect.stringMatching(
          /^linuxgsm\.ports\.0\.set\.0\.pointer: names "password", which looks like a secret/,
        ),
      ]);
      const element = file("server.json", "json", "/players/-");
      expect(gameIssues({ ports: [port("game", 2001, element)] })).toEqual([
        expect.stringMatching(/^linuxgsm\.ports\.0\.set\.0\.pointer: names "-", an array index/),
      ]);
      // 089 keeps a granted port field read-only; a port target writes exactly such a field.
      const bindPort = file("server.json", "json", "/game/bindPort");
      expect(gameIssues({ ports: [port("game", 2001, bindPort)] })).toEqual([]);
      for (const [name, pointer, format] of [
        ["a2s.json", "/a2s/port", "json"],
        ["server.ini", "/QueryPort", "ini"],
        ["server.properties", "/server-port", "properties"],
      ] as const) {
        expect(gameIssues({ ports: [port("game", 2001, file(name, format, pointer))] })).toEqual(
          [],
        );
      }
      // Only the port-named part of 089's rule is lifted: an address or a command stays refused.
      for (const [pointer, key, part] of [
        ["/bindAddress", "bindAddress", "BIND"],
        ["/startCommand", "startCommand", "COMMAND"],
        ["/modsDir", "modsDir", "MODS"],
      ] as const) {
        expect(
          gameIssues({ ports: [port("game", 2001, file("a.json", "json", pointer))] }),
        ).toEqual([
          `linuxgsm.ports.0.set.0.pointer: names "${key}", whose ${part} marks a port, address, command, code, file location, mod, admin, moderator or database that owners may not change; point this target at the port's own field`,
        ]);
      }
      // A port part elsewhere in the name isn't enough: the key's own name decides.
      for (const pointer of ["/rconPortCommand", "/queryPortHost", "/portDir"]) {
        const issues = gameIssues({ ports: [port("game", 2001, file("a.json", "json", pointer))] });
        expect(issues, pointer).toHaveLength(1);
        expect(issues[0], pointer).toMatch(/; point this target at the port's own field$/);
      }
      expect(
        gameIssues({ ports: [port("game", 2001, file("a.json", "json", "/queryPort2"))] }),
      ).toEqual([]);
    });

    it("refuses two targets on the same variable, or on the same file and pointer", () => {
      const twice = [port("game", 2456, { lgsm: "port" }), port("query", 2457, { lgsm: "port" })];
      expect(gameIssues({ ports: twice })).toEqual([
        "linuxgsm.ports.1.set.0.lgsm: writes the LinuxGSM setting port, which a target of port game writes already; keep one target for it",
      ]);
      const bindPort = file("a.json", "json", "/bindPort");
      expect(gameIssues({ ports: [port("game", 2001, bindPort, bindPort)] })).toEqual([
        "linuxgsm.ports.0.set.1.pointer: writes /bindPort of a.json, which a target of port game writes already; keep one target for it",
      ]);
    });

    it("counts an ini pointer in another letter case as the same target", () => {
      const upper = file("server.ini", "ini", "/Server/Port");
      const lower = file("server.ini", "ini", "/server/port");
      expect(gameIssues({ ports: [port("game", 2456, upper, lower)] })).toEqual([
        "linuxgsm.ports.0.set.1.pointer: writes /server/port of server.ini, which a target of port game writes already; keep one target for it",
      ]);
    });

    it("compares a target's file by its normalized path", () => {
      const dotted = file("./a.json", "json", "/bindPort");
      const plain = file("a.json", "json", "/bindPort");
      expect(gameIssues({ ports: [port("game", 2001, dotted, plain)] })).toEqual([
        expect.stringMatching(
          /^linuxgsm\.ports\.0\.set\.0\.file: must not contain `\.` path segments/,
        ),
        "linuxgsm.ports.0.set.1.pointer: writes /bindPort of a.json, which a target of port game writes already; keep one target for it",
      ]);
    });
  });

  describe("refusals in the plan, each naming the field and what to do", () => {
    it("refuses portOffset without ports, or outside 0 to 1000", () => {
      expect(gameIssues({ portOffset: 10 })).toEqual([
        "linuxgsm.portOffset: is only for a game with ports: it moves the ports linuxgsm.ports lists; remove portOffset, or list the game's ports",
      ]);
      for (const portOffset of [-1, 1001]) {
        expect(gameIssues({ ports: VALHEIM, portOffset })).toEqual([
          "linuxgsm.portOffset: must be a whole number from 0 to 1000: how far every port in linuxgsm.ports moves, such as 10",
        ]);
      }
    });

    it("refuses a public port's moved port missing from app.publicPorts, or an extra port there", async () => {
      const valheim = { ports: VALHEIM, portOffset: 10 };
      expect(planIssues(await nativePlan(valheim, udp(2466)))).toEqual([
        "app.publicPorts: must list 2467/udp, where linuxgsm.ports' public query port moves to; add it, or set public: false on that port",
      ]);
      expect(planIssues(await nativePlan(valheim, udp(2466, 2467, 27015)))).toEqual([
        "app.publicPorts.2: is 27015/udp, where no port in gameServer.linuxgsm.ports moves to: with ports set, app.publicPorts lists exactly the game's public ports; remove it, or add it to linuxgsm.ports",
      ]);
    });

    it("refuses a port that isn't public in app.publicPorts", async () => {
      const ports = [
        VALHEIM[0],
        {
          name: "rcon",
          protocol: "tcp",
          default: 2458,
          public: false,
          set: [{ lgsm: "rconport" }],
        },
      ];
      const listed = [...udp(2456), { port: 2458, protocol: "tcp" }];
      expect(planIssues(await nativePlan({ ports }, listed))).toEqual([
        "app.publicPorts.1: is 2458/tcp, linuxgsm.ports' rcon port, which is not public; remove it, or set public: true on that port",
      ]);
      expect(planIssues(await nativePlan({ ports }, udp(2456)))).toEqual([]);
    });

    it("refuses agent.query.port that is no moved udp port", () => {
      const agent = (queryPort: number) => ({
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status"],
        query: { protocol: "a2s", port: queryPort },
      });
      const valheim = { ports: VALHEIM, portOffset: 10 };
      expect(gameIssues(valheim, agent(2467))).toEqual([]);
      expect(gameIssues(valheim, agent(2457))).toEqual([
        "agent.query.port: is 2457, where no udp port in linuxgsm.ports moves to; set it to the moved query port, 2466 or 2467",
      ]);
    });

    it("refuses RCON's port with a protocol its RCON doesn't run over, naming ports[].protocol", () => {
      const rcon = { name: "rcon", protocol: "tcp", default: 19999, public: false };
      const expected =
        "linuxgsm.ports.2.protocol: is tcp, but agent.rcon on this port speaks bercon, which runs over udp; set protocol: udp";
      for (const set of ["agent", "derived"]) {
        expect(
          gameIssues({ ...ARMA_RCON, ports: [...ARMA, { ...rcon, set }] }, rconAgent(20009)),
          set,
        ).toEqual([expected]);
      }
    });

    it("refuses set: agent without agent.rcon, naming ports[].set", () => {
      const issue =
        'linuxgsm.ports.2.set: is "agent", but the agent has no rcon to write port rcon; add agent.rcon on port 20009, or list the port\'s targets in set';
      expect(gameIssues(ARMA_RCON, rconAgent())).toEqual([issue]);
      expect(gameIssues(ARMA_RCON)).toEqual([issue]);
    });

    it("refuses set: agent when agent.rcon is on another moved port, naming ports[].set", () => {
      // 17787 is where the query port moves: a port of linuxgsm.ports, but not this one.
      expect(gameIssues(ARMA_RCON, rconAgent(17787))).toEqual([
        'linuxgsm.ports.2.set: is "agent", but agent.rcon.port is 17787, not 20009, where port rcon moves; set agent.rcon.port to 20009, or list the port\'s targets in set',
      ]);
    });

    it("refuses agent.rcon.port that no port in linuxgsm.ports moves to", () => {
      // RCON's own port before portOffset moves it, with no port of linuxgsm.ports on it.
      expect(gameIssues({ ...ARMA_RCON, ports: ARMA }, rconAgent(19999))).toEqual([
        'agent.rcon.port: is 19999, where no port in linuxgsm.ports moves to; list the game\'s RCON port there with set: "agent", and set this to where it moves',
      ]);
    });

    it("refuses a writableConfigs field or key that a target writes, in the plan and the declared app", () => {
      const minecraft = [
        port("game", 25565, file("server.properties", "properties", "/server-port")),
      ];
      const agent = (...writableConfigs: unknown[]) => ({
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "config-edit"],
        writableConfigs,
      });
      const typed = {
        path: "armarserver_config.json",
        format: "json",
        fields: [
          { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 },
          { pointer: "/bindPort", type: "integer", min: 1, max: 65535, access: "read" },
        ],
      };
      const legacy = { path: "server.properties", allowedKeys: ["motd", "server-port"] };
      const typedIssue =
        "agent.writableConfigs.0.fields.1.pointer: names /bindPort of armarserver_config.json, which linuxgsm.ports' game port writes, and the agent never changes a port; remove this field";
      const legacyIssue =
        "agent.writableConfigs.0.allowedKeys.1: names server-port of server.properties, which linuxgsm.ports' game port writes, and the agent never changes a port; remove this key";
      expect(gameIssues({ ports: ARMA }, agent(typed))).toEqual([typedIssue]);
      expect(gameIssues({ ports: minecraft }, agent(legacy))).toEqual([legacyIssue]);
      // Other fields and keys of those files stay grantable.
      const otherField = { ...typed, fields: [typed.fields[0]] };
      expect(gameIssues({ ports: ARMA }, agent(otherField))).toEqual([]);
      const otherKey = { ...legacy, allowedKeys: ["motd"] };
      expect(gameIssues({ ports: minecraft }, agent(otherKey))).toEqual([]);
      const declared = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver", ports: ARMA },
          console: "linuxgsm",
          agent: agent(typed),
        },
      });
      const declaredIssues = (declared.error?.issues ?? []).map(
        (issue) => `${issue.path.join(".")}: ${issue.message}`,
      );
      expect(declaredIssues).toEqual([`game.${typedIssue}`]);
    });

    it("refuses a writableConfigs field holding a target's field, and an ini field or key in another letter case", () => {
      const agent = (writableConfig: unknown) => ({
        enabled: true,
        console: "linuxgsm",
        allowedActions: ["status", "config-edit"],
        writableConfigs: [writableConfig],
      });
      const maxPlayers = { pointer: "/game/maxPlayers", type: "integer", min: 1, max: 128 };
      const a2s = {
        path: "armarserver_config.json",
        format: "json",
        fields: [maxPlayers, { pointer: "/a2s", type: "integer", min: 1, max: 65535 }],
      };
      expect(gameIssues({ ports: ARMA }, agent(a2s))).toEqual([
        "agent.writableConfigs.0.fields.1.pointer: names /a2s of armarserver_config.json, which linuxgsm.ports' query port writes, and the agent never changes a port; remove this field",
      ]);
      const ini = [port("game", 2456, file("server.ini", "ini", "/Server/Port"))];
      const typed = {
        path: "server.ini",
        format: "ini",
        fields: [
          { pointer: "/Server/MaxPlayers", type: "integer", min: 1, max: 64 },
          { pointer: "/server/port", type: "integer", min: 1, max: 65535, access: "read" },
        ],
      };
      expect(gameIssues({ ports: ini }, agent(typed))).toEqual([
        "agent.writableConfigs.0.fields.1.pointer: names /server/port of server.ini, which linuxgsm.ports' game port writes, and the agent never changes a port; remove this field",
      ]);
      const legacy = { path: "server.ini", allowedKeys: ["motd", "PORT"] };
      expect(gameIssues({ ports: ini }, agent(legacy))).toEqual([
        "agent.writableConfigs.0.allowedKeys.1: names PORT of server.ini, which linuxgsm.ports' game port writes, and the agent never changes a port; remove this key",
      ]);
    });

    it("refuses diskGb outside 1 to 4096", () => {
      expect(gameIssues({ diskGb: 4096 })).toEqual([]);
      for (const diskGb of [0, 4097, 2.5]) {
        expect(gameIssues({ diskGb })).toEqual([
          "linuxgsm.diskGb: must be a whole number of GB from 1 to 4096: the disk the game's installation and worlds need, such as 8",
        ]);
      }
    });
  });
});

describe("gameServer.migration: moving a game server between Docker and native LinuxGSM (feature 092)", () => {
  const VALID_ID = "m-20261218-1a2b3c";
  const VALID_STARTED_AT = "2026-12-18T14:30:00Z";
  const VALID_SHA256 = "a".repeat(64);
  const VALID_ARCHIVE = { sha256: VALID_SHA256, bytes: 1_048_576, files: 42 };

  const DOCKER_AGENT = {
    enabled: true,
    appDataPath: "/data",
    console: "linuxgsm" as const,
    allowedActions: ["status" as const, "start" as const, "stop" as const, "restart" as const],
    query: { protocol: "a2s" as const, port: 17777 },
  };

  const NATIVE_AGENT = {
    enabled: true,
    console: "linuxgsm" as const,
    allowedActions: ["status" as const, "start" as const, "stop" as const, "restart" as const],
    query: { protocol: "a2s" as const, port: 17777 },
  };

  const NATIVE_LINUXGSM = {
    serverScript: "armarserver",
    aptPackages: ["libcurl4" as const],
    memoryMb: 4096,
    cpuQuotaPercent: 200,
  };

  /** A valid `docker -> linuxgsm` gameServer object at `step`, with optional overrides. */
  const dockerToNative = (
    migrationOverrides: Record<string, unknown> = {},
    gameOverrides: Record<string, unknown> = {},
  ) => ({
    runtime: "linuxgsm",
    linuxgsm: NATIVE_LINUXGSM,
    agent: NATIVE_AGENT,
    migration: {
      id: VALID_ID,
      startedAt: VALID_STARTED_AT,
      step: "started",
      from: {
        runtime: "docker",
        agent: DOCKER_AGENT,
      },
      ...migrationOverrides,
    },
    ...gameOverrides,
  });

  /** A valid `linuxgsm -> docker` gameServer object at `step`, with optional overrides. */
  const nativeToDocker = (
    migrationOverrides: Record<string, unknown> = {},
    gameOverrides: Record<string, unknown> = {},
  ) => ({
    runtime: "docker",
    agent: DOCKER_AGENT,
    migration: {
      id: VALID_ID,
      startedAt: VALID_STARTED_AT,
      step: "started",
      from: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "vhserver" },
        agent: NATIVE_AGENT,
      },
      ...migrationOverrides,
    },
    ...gameOverrides,
  });

  const planIssues = async (gameServer: unknown, planOverrides: Record<string, unknown> = {}) => {
    const base = await basePlan();
    const result = DeployPlanSchema.safeParse({
      ...base,
      deploy: recreateDeploy(base),
      ...planOverrides,
      gameServer,
    });
    return (result.error?.issues ?? []).map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  };

  describe("parsing", () => {
    it("exports GAME_MIGRATION_ID_RE, GAME_MIGRATION_STEPS and step schema", () => {
      expect(GAME_MIGRATION_ID_RE.source).toBe("^m-[0-9]{8}-[0-9a-f]{6}$");
      expect(GAME_MIGRATION_STEPS).toEqual(["started", "cut-over"]);
      expect(GameMigrationStepSchema.parse("started")).toBe("started");
      expect(GameMigrationStepSchema.parse("cut-over")).toBe("cut-over");
    });

    it("parses docker -> linuxgsm at started and at cut-over with archive", async () => {
      const base = await basePlan();
      expect(gameServerMigrationOf(base)).toBeUndefined();

      const started = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: dockerToNative(),
      });
      expect(gameServerMigrationOf(started)).toEqual({
        id: VALID_ID,
        startedAt: VALID_STARTED_AT,
        step: "started",
        from: {
          runtime: "docker",
          agent: GameServerAgentSchema.parse(DOCKER_AGENT),
        },
      });

      const cutOver = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: dockerToNative({
          step: "cut-over",
          startedAt: "2026-12-18T14:30:00+01:00",
          archive: VALID_ARCHIVE,
        }),
      });
      expect(gameServerMigrationOf(cutOver)).toMatchObject({
        id: VALID_ID,
        startedAt: "2026-12-18T14:30:00+01:00",
        step: "cut-over",
        archive: VALID_ARCHIVE,
      });
    });

    it("parses linuxgsm -> docker at started and at cut-over with archive (explicit or omitted runtime)", async () => {
      const base = await basePlan();
      const started = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: nativeToDocker(),
      });
      expect(gameServerMigrationOf(started)).toEqual({
        id: VALID_ID,
        startedAt: VALID_STARTED_AT,
        step: "started",
        from: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "vhserver" },
          agent: GameServerAgentSchema.parse(NATIVE_AGENT),
        },
      });

      // Omitted gameServer.runtime defaults to "docker", so linuxgsm -> docker parses too.
      const cutOverOmitted = DeployPlanSchema.parse({
        ...base,
        deploy: recreateDeploy(base),
        gameServer: nativeToDocker(
          { step: "cut-over", archive: { sha256: VALID_SHA256, bytes: 0, files: 0 } },
          { runtime: undefined },
        ),
      });
      expect(gameServerMigrationOf(cutOverOmitted)?.step).toBe("cut-over");
      expect(gameServerMigrationOf(cutOverOmitted)?.archive).toEqual({
        sha256: VALID_SHA256,
        bytes: 0,
        files: 0,
      });
    });

    it("parses from.linuxgsm and from.agent with the existing LinuxGsmConfigSchema and GameServerAgentSchema", () => {
      const parsedFrom = GameMigrationFromSchema.parse({
        runtime: "linuxgsm",
        linuxgsm: NATIVE_LINUXGSM,
        agent: {
          ...NATIVE_AGENT,
          writableConfigs: [
            {
              path: "serverfiles/armarserver_config.json",
              format: "json",
              fields: [{ pointer: "/game/maxPlayers", type: "integer", min: 1, max: 64 }],
            },
          ],
          controls: [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }],
        },
      });
      expect(parsedFrom.linuxgsm).toEqual(LinuxGsmConfigSchema.parse(NATIVE_LINUXGSM));
      expect(parsedFrom.agent).toEqual(
        GameServerAgentSchema.parse({
          ...NATIVE_AGENT,
          writableConfigs: [
            {
              path: "serverfiles/armarserver_config.json",
              format: "json",
              fields: [{ pointer: "/game/maxPlayers", type: "integer", min: 1, max: 64 }],
            },
          ],
          controls: [{ id: "gamesrv.restart-now", version: 1, handler: "restart" }],
        }),
      );

      // Invalid from.linuxgsm and from.agent are refused by the existing schemas.
      expect(
        GameMigrationFromSchema.safeParse({
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "BAD_SCRIPT!" },
        }).success,
      ).toBe(false);
      expect(
        GameMigrationFromSchema.safeParse({
          runtime: "docker",
          agent: {
            enabled: true,
            allowedActions: ["config-edit"],
            writableConfigs: [{ path: "server.properties", allowedKeys: ["admin_password"] }],
          },
        }).success,
      ).toBe(false);
      // from.linuxgsm is required for from.runtime: "linuxgsm" and refused for "docker".
      expect(GameMigrationFromSchema.safeParse({ runtime: "linuxgsm" }).success).toBe(false);
      expect(
        GameMigrationFromSchema.safeParse({
          runtime: "docker",
          linuxgsm: { serverScript: "armarserver" },
        }).success,
      ).toBe(false);
    });
  });

  describe("refusals, each naming the field and what to do", () => {
    it.each([
      "m-2026121-1a2b3c",
      "m-20261218-1A2B3C",
      "x-20261218-1a2b3c",
      "m-20261218-1a2b3c4",
      "",
    ])("refuses id %j outside ^m-[0-9]{8}-[0-9a-f]{6}$", async (badId) => {
      const issues = await planIssues(dockerToNative({ id: badId }));
      expect(issues).toEqual([
        expect.stringMatching(
          /^gameServer\.migration\.id: .*id.*m-YYYYMMDD-<6 lowercase hex>.*(?:restore|opscrew game migrate)/,
        ),
      ]);
    });

    it.each(["2026-12-18", "2026-12-18 14:30:00Z", "not-a-date", "2026-13-01T00:00:00Z"])(
      "refuses startedAt %j that isn't RFC 3339",
      async (badStartedAt) => {
        const issues = await planIssues(dockerToNative({ startedAt: badStartedAt }));
        expect(issues).toEqual([
          expect.stringMatching(
            /^gameServer\.migration\.startedAt: .*startedAt.*RFC 3339.*(?:restore|opscrew game migrate)/,
          ),
        ]);
      },
    );

    it.each(["finished", "aborted", "prepared", ""])("refuses unknown step %j", async (badStep) => {
      const issues = await planIssues(dockerToNative({ step: badStep }));
      expect(issues).toEqual([
        expect.stringMatching(
          /^gameServer\.migration\.step: .*step.*started.*cut-over.*(?:restore|opscrew game migrate)/,
        ),
      ]);
    });

    it("refuses from.runtime equal to gameServer.runtime (linuxgsm, explicit docker, and omitted docker)", async () => {
      const sameNative = await planIssues(
        dockerToNative({
          from: { runtime: "linuxgsm", linuxgsm: NATIVE_LINUXGSM, agent: NATIVE_AGENT },
        }),
      );
      expect(sameNative).toEqual([
        expect.stringMatching(
          /^gameServer\.migration\.from\.runtime: .*from\.runtime.*gameServer\.runtime.*(?:restore|opscrew game migrate|remove)/,
        ),
      ]);

      const sameDockerExplicit = await planIssues(
        nativeToDocker({ from: { runtime: "docker", agent: DOCKER_AGENT } }),
      );
      expect(sameDockerExplicit).toEqual([
        expect.stringMatching(
          /^gameServer\.migration\.from\.runtime: .*from\.runtime.*gameServer\.runtime.*(?:restore|opscrew game migrate|remove)/,
        ),
      ]);

      const sameDockerOmitted = await planIssues(
        nativeToDocker(
          { from: { runtime: "docker", agent: DOCKER_AGENT } },
          { runtime: undefined },
        ),
      );
      expect(sameDockerOmitted).toEqual([
        expect.stringMatching(
          /^gameServer\.migration\.from\.runtime: .*from\.runtime.*gameServer\.runtime.*(?:restore|opscrew game migrate|remove)/,
        ),
      ]);
    });

    it("refuses a migration nested inside from", async () => {
      const issues = await planIssues(
        dockerToNative({
          from: {
            runtime: "docker",
            agent: DOCKER_AGENT,
            migration: {
              id: VALID_ID,
              startedAt: VALID_STARTED_AT,
              step: "started",
              from: { runtime: "linuxgsm", linuxgsm: NATIVE_LINUXGSM },
            },
          },
        }),
      );
      expect(issues).toEqual([
        expect.stringMatching(/^gameServer\.migration\.from: .*migration.*from.*remove/),
      ]);
    });

    it("refuses an extra key on migration, migration.from and migration.archive (every object is strict)", async () => {
      const extraOnMigration = await planIssues(dockerToNative({ owner: "root" }));
      expect(extraOnMigration).toEqual([
        expect.stringMatching(/^gameServer\.migration: .*owner.*remove|remove.*owner/),
      ]);

      const extraOnFrom = await planIssues(
        dockerToNative({ from: { runtime: "docker", agent: DOCKER_AGENT, extra: true } }),
      );
      expect(extraOnFrom).toEqual([
        expect.stringMatching(/^gameServer\.migration\.from: .*extra.*remove|remove.*extra/),
      ]);

      const extraOnArchive = await planIssues(
        dockerToNative({
          step: "cut-over",
          archive: { ...VALID_ARCHIVE, path: "/srv/opscrew/source.tar" },
        }),
      );
      expect(extraOnArchive).toEqual([
        expect.stringMatching(/^gameServer\.migration\.archive: .*path.*remove|remove.*path/),
      ]);

      expect(GameMigrationSchema.safeParse("not-an-object").success).toBe(false);
      expect(GameMigrationArchiveSchema.safeParse("not-an-object").success).toBe(false);
    });

    it.each(["A".repeat(64), "a".repeat(63), "a".repeat(65), "g".repeat(64)])(
      "refuses archive.sha256 %j that isn't 64 lowercase hex characters",
      async (badSha) => {
        const issues = await planIssues(
          dockerToNative({ step: "cut-over", archive: { ...VALID_ARCHIVE, sha256: badSha } }),
        );
        expect(issues).toEqual([
          expect.stringMatching(
            /^gameServer\.migration\.archive\.sha256: .*sha256.*64 lowercase hex.*(?:restore|opscrew game migrate)/,
          ),
        ]);
      },
    );

    it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1024"])(
      "refuses archive.bytes %j that isn't a safe non-negative integer",
      async (badBytes) => {
        const issues = await planIssues(
          dockerToNative({ step: "cut-over", archive: { ...VALID_ARCHIVE, bytes: badBytes } }),
        );
        expect(issues).toEqual([
          expect.stringMatching(
            /^gameServer\.migration\.archive\.bytes: .*bytes.*non-negative.*integer.*(?:restore|opscrew game migrate)/,
          ),
        ]);
      },
    );

    it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "42"])(
      "refuses archive.files %j that isn't a safe non-negative integer",
      async (badFiles) => {
        const issues = await planIssues(
          dockerToNative({ step: "cut-over", archive: { ...VALID_ARCHIVE, files: badFiles } }),
        );
        expect(issues).toEqual([
          expect.stringMatching(
            /^gameServer\.migration\.archive\.files: .*files.*non-negative.*integer.*(?:restore|opscrew game migrate)/,
          ),
        ]);
      },
    );

    it("refuses migration beside retarget", async () => {
      const base = await basePlan();
      const issues = await planIssues(dockerToNative(), {
        retarget: {
          from: { target: base.target, deploy: base.deploy },
          step: "started",
          startedAt: VALID_STARTED_AT,
        },
      });
      expect(issues).toContainEqual(
        expect.stringMatching(
          /^gameServer\.migration: .*retarget.*opscrew retarget.*opscrew game migrate/,
        ),
      );
      // Also refused when runtime is docker and agent is absent (early-return guard).
      const dockerNoAgentIssues = await planIssues(nativeToDocker({}, { agent: undefined }), {
        retarget: {
          from: { target: base.target, deploy: base.deploy },
          step: "started",
          startedAt: VALID_STARTED_AT,
        },
      });
      expect(dockerNoAgentIssues).toContainEqual(
        expect.stringMatching(/^gameServer\.migration: .*retarget/),
      );
    });

    it("refuses migration beside cloudflareMove", async () => {
      const issues = await planIssues(dockerToNative(), {
        cloudflareMove: {
          zone: "example.com",
          from: { accountId: "1".repeat(32), zoneId: "2".repeat(32) },
          to: { accountId: "3".repeat(32) },
          dsAtStart: false,
          step: "started",
          startedAt: VALID_STARTED_AT,
        },
      });
      expect(issues).toContainEqual(
        expect.stringMatching(
          /^gameServer\.migration: .*cloudflareMove.*opscrew cloudflare move.*opscrew game migrate/,
        ),
      );
    });

    it("refuses migration beside dataEncryption", async () => {
      const issues = await planIssues(dockerToNative(), {
        dataEncryption: { backing: "file", sizeGb: 20 },
      });
      expect(issues).toContainEqual(
        expect.stringMatching(
          /^gameServer\.migration: .*dataEncryption.*(?:opscrew game migrate|dataEncryption)/,
        ),
      );
    });

    it("refuses migration inside declared.yaml game section", () => {
      const declared = DeclaredAppSchema.safeParse({
        schemaVersion: 1,
        game: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          migration: {
            id: VALID_ID,
            startedAt: VALID_STARTED_AT,
            step: "started",
            from: { runtime: "docker" },
          },
        },
      });
      expect(declared.success).toBe(false);
    });

    it("accepts optional migration.from.workers and preserves exact bytes when omitted (issue #632)", async () => {
      const withoutWorkers = dockerToNative();
      expect(await planIssues(withoutWorkers)).toEqual([]);
      const parsedWithout = GameMigrationFromSchema.parse(withoutWorkers.migration.from);
      expect("workers" in parsedWithout).toBe(false);
      expect(JSON.stringify(GameMigrationFromSchema.parse(parsedWithout))).toBe(
        JSON.stringify(parsedWithout),
      );

      const withWorkers = dockerToNative({
        from: {
          runtime: "docker",
          agent: DOCKER_AGENT,
          workers: [
            {
              name: "agent",
              command: "node /game-agent/agent.mjs",
              source: "user",
              count: 1,
              single: false,
              stopGraceSeconds: 30,
              memoryMb: 128,
              enabled: true,
            },
          ],
        },
      });
      expect(await planIssues(withWorkers)).toEqual([]);
      const parsedWith = GameMigrationFromSchema.parse(withWorkers.migration.from);
      expect(parsedWith.workers).toHaveLength(1);
      expect(parsedWith.workers?.[0]?.name).toBe("agent");

      const emptyWorkers = nativeToDocker({
        from: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          workers: [],
        },
      });
      expect(await planIssues(emptyWorkers)).toEqual([]);
    });

    it("accepts optional migration.from.healthTimeoutSeconds (Docker source only) and deployment.gameRuntime, keeping exact bytes when omitted (issue #632)", async () => {
      const withTimeout = dockerToNative({
        from: {
          runtime: "docker",
          agent: DOCKER_AGENT,
          workers: [],
          healthTimeoutSeconds: 300,
        },
      });
      expect(await planIssues(withTimeout)).toEqual([]);
      expect(GameMigrationFromSchema.parse(withTimeout.migration.from).healthTimeoutSeconds).toBe(
        300,
      );

      // Native source cannot carry healthTimeoutSeconds.
      const nativeWithTimeout = nativeToDocker({
        from: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          workers: [],
          healthTimeoutSeconds: 300,
        },
      });
      expect(await planIssues(nativeWithTimeout)).toContainEqual(
        expect.stringMatching(/gameServer\.migration\.from\.healthTimeoutSeconds/),
      );

      // Optional migration.from.healthCheck (#650, #632): Docker source accepts `kind: "linuxgsm"`,
      // native source accepts `kind: "process"` and refuses `kind: "linuxgsm"`.
      const withLinuxGsmCheck = dockerToNative({
        from: {
          runtime: "docker",
          agent: DOCKER_AGENT,
          workers: [],
          healthCheck: { kind: "linuxgsm", installSeconds: 2400 },
        },
      });
      expect(await planIssues(withLinuxGsmCheck)).toEqual([]);
      expect(GameMigrationFromSchema.parse(withLinuxGsmCheck.migration.from).healthCheck).toEqual({
        kind: "linuxgsm",
        installSeconds: 2400,
      });

      const nativeWithProcessCheck = nativeToDocker({
        from: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          workers: [],
          healthCheck: { kind: "process" },
        },
      });
      expect(await planIssues(nativeWithProcessCheck)).toEqual([]);

      const nativeWithLinuxGsmCheck = nativeToDocker({
        from: {
          runtime: "linuxgsm",
          linuxgsm: { serverScript: "armarserver" },
          workers: [],
          healthCheck: { kind: "linuxgsm" },
        },
      });
      expect(await planIssues(nativeWithLinuxGsmCheck)).toContainEqual(
        expect.stringMatching(/gameServer\.migration\.from\.healthCheck\.kind/),
      );

      // deployment.gameRuntime accepts "docker" | "linuxgsm" and keeps bytes unchanged when omitted.
      const base = await basePlan();
      expect("gameRuntime" in base.deployment).toBe(false);
      expect(
        await planIssues(dockerToNative(), {
          deployment: { ...base.deployment, gameRuntime: "docker" },
        }),
      ).toEqual([]);
      expect(
        await planIssues(nativeToDocker(), {
          deployment: { ...base.deployment, gameRuntime: "linuxgsm" },
        }),
      ).toEqual([]);
      expect(
        await planIssues(dockerToNative(), {
          deployment: { ...base.deployment, gameRuntime: "other" },
        }),
      ).toContainEqual(expect.stringMatching(/deployment\.gameRuntime/));
    });
  });
});
