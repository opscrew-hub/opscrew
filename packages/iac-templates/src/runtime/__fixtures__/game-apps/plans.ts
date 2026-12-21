import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";

export type MultiGameAppId = "armar-alpha" | "armar-bravo" | "valheim-one";

export interface MultiGameAppSpec {
  readonly id: MultiGameAppId;
  readonly serverScript: "armarserver" | "vhserver";
  readonly dataDir: string;
  readonly worldDir: string;
  readonly backupDir: string;
  readonly memoryMb: number;
  readonly gamePort: number;
  readonly queryPort: number;
  readonly hostname: string;
  readonly worldFileRelPath: string;
  readonly configFileRelPath: string;
  readonly secretsFileRelPath: string;
  readonly a2s: {
    readonly map: string;
    readonly folder: string;
    readonly game: string;
    readonly maxPlayers: number;
  };
  /** Seeds used with `fakeSecret("generic-password", seed)` and `{{FAKE:generic-password:<seed>}}`. */
  readonly secretSeeds: {
    readonly adminPassword: string;
    readonly rconPassword: string;
    readonly agentToken: string;
    readonly lgsmPassword: string;
  };
}

/**
 * Three Docker game apps sharing one host: two `armarserver` apps and one `vhserver` app
 * (feature 092 US7, SC-9208, T9216).
 */
export const MULTI_GAME_APP_SPECS: readonly MultiGameAppSpec[] = [
  {
    id: "armar-alpha",
    serverScript: "armarserver",
    dataDir: "armar-alpha",
    worldDir: "serverfiles/profile",
    backupDir: "armar-alpha-worlds",
    memoryMb: 2048,
    gamePort: 2001,
    queryPort: 17777,
    hostname: "armar-alpha.example.com",
    worldFileRelPath: "serverfiles/profile/save-alpha.bin",
    configFileRelPath: "serverfiles/armarserver_config.json",
    secretsFileRelPath: "config-lgsm/armarserver/secrets-armarserver.cfg",
    a2s: {
      map: "Everon",
      folder: "armareforger-alpha",
      game: "Arma Reforger",
      maxPlayers: 32,
    },
    secretSeeds: {
      adminPassword: "t9216-armar-alpha-admin",
      rconPassword: "t9216-armar-alpha-rcon",
      agentToken: "t9216-armar-alpha-agent",
      lgsmPassword: "t9216-armar-alpha-lgsm",
    },
  },
  {
    id: "armar-bravo",
    serverScript: "armarserver",
    dataDir: "armar-bravo",
    worldDir: "serverfiles/profile",
    backupDir: "armar-bravo-worlds",
    memoryMb: 3072,
    gamePort: 2011,
    queryPort: 17787,
    hostname: "armar-bravo.example.com",
    worldFileRelPath: "serverfiles/profile/save-bravo.bin",
    configFileRelPath: "serverfiles/armarserver_config.json",
    secretsFileRelPath: "config-lgsm/armarserver/secrets-armarserver.cfg",
    a2s: {
      map: "Arland",
      folder: "armareforger-bravo",
      game: "Arma Reforger",
      maxPlayers: 48,
    },
    secretSeeds: {
      adminPassword: "t9216-armar-bravo-admin",
      rconPassword: "t9216-armar-bravo-rcon",
      agentToken: "t9216-armar-bravo-agent",
      lgsmPassword: "t9216-armar-bravo-lgsm",
    },
  },
  {
    id: "valheim-one",
    serverScript: "vhserver",
    dataDir: "vh-one",
    worldDir: ".config/unity3d/IronGate/Valheim/worlds_local",
    backupDir: "vh-one-worlds",
    memoryMb: 4096,
    gamePort: 2456,
    queryPort: 2457,
    hostname: "valheim-one.example.com",
    worldFileRelPath: ".config/unity3d/IronGate/Valheim/worlds_local/midgard.db",
    configFileRelPath: "config-lgsm/vhserver/vhserver.cfg",
    secretsFileRelPath: "config-lgsm/vhserver/secrets-vhserver.cfg",
    a2s: {
      map: "Midgard",
      folder: "valheim-one",
      game: "Valheim",
      maxPlayers: 10,
    },
    secretSeeds: {
      adminPassword: "t9216-valheim-one-admin",
      rconPassword: "t9216-valheim-one-rcon",
      agentToken: "t9216-valheim-one-agent",
      lgsmPassword: "t9216-valheim-one-lgsm",
    },
  },
] as const;

export interface BuildGameAppPlanOptions {
  /** Override `app.name` (e.g. with a unique run suffix for live Docker container tests). */
  readonly appName?: string;
  /** Override `app.memoryMb`. */
  readonly memoryMb?: number;
  /** Override the game UDP port. */
  readonly gamePort?: number;
  /** Override the A2S query UDP port. */
  readonly queryPort?: number;
}

/**
 * Builds a validated Docker game server `DeployPlan` for one of the T9216 fixture apps on a
 * shared own Linux host.
 */
export function buildGameAppPlan(
  spec: MultiGameAppSpec,
  options: BuildGameAppPlanOptions = {},
): DeployPlan {
  const appName = options.appName ?? spec.id;
  const memoryMb = options.memoryMb ?? spec.memoryMb;
  const gamePort = options.gamePort ?? spec.gamePort;
  const queryPort = options.queryPort ?? spec.queryPort;

  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-12-18T12:00:00.000Z",
    updatedAt: "2026-12-18T12:00:00.000Z",
    app: {
      name: appName,
      healthCheck: { kind: "process" },
      memoryMb,
      publicPorts: [
        { port: gamePort, protocol: "udp", purpose: `${spec.serverScript} game traffic` },
        { port: queryPort, protocol: "udp", purpose: `${spec.serverScript} A2S query` },
      ],
      build: {
        builder: "own-dockerfile",
        chosen: "auto",
        reason: `Synthetic ${spec.serverScript} Docker game image`,
        probe: "none",
        runtime: { language: "node", version: "24" },
      },
      env: [
        { name: "GAME_ADMIN_PASSWORD", secret: true, source: "generated" },
        { name: "RCON_PASSWORD", secret: true, source: "generated" },
      ],
    },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: "amd64",
      access: "public",
    },
    deploy: { strategy: "recreate", drainSeconds: 30 },
    services: [],
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 0, currency: "EUR" } }],
      pricesIncludeVat: true,
      source: "static",
      asOf: "2026-12-18T00:00:00.000Z",
    },
    codeChanges: [],
    infra: {},
    dns: { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    gameServer: {
      runtime: "docker",
      agent: {
        enabled: true,
        dataDir: spec.dataDir,
        appDataPath: "/data",
        console: "linuxgsm",
        worldDir: spec.worldDir,
        allowedActions: ["status", "start", "stop", "restart", "world-backup", "game-update"],
        updateLimits: {
          requireBackupFirst: true,
          minIntervalSeconds: 300,
          minFreeDiskMb: 1024,
        },
        backupLimits: {
          dir: spec.backupDir,
          maxCount: 10,
          minFreeDiskMb: 1024,
        },
        query: {
          protocol: "a2s",
          port: queryPort,
        },
      },
    },
  });
}

/**
 * Renders the synthetic game configuration file that records the game's advertised port
 * (matching its published `gamePort` and `queryPort`). Holds no secrets.
 */
export function renderSyntheticGameConfig(
  spec: MultiGameAppSpec,
  ports: { gamePort: number; queryPort: number } = {
    gamePort: spec.gamePort,
    queryPort: spec.queryPort,
  },
): string {
  if (spec.serverScript === "armarserver") {
    return `${JSON.stringify(
      {
        bindAddress: "0.0.0.0",
        bindPort: ports.gamePort,
        publicPort: ports.gamePort,
        a2s: {
          address: "0.0.0.0",
          port: ports.queryPort,
        },
        game: {
          name: `Synthetic ${spec.id}`,
          scenarioId: spec.a2s.map,
          maxPlayers: spec.a2s.maxPlayers,
        },
      },
      null,
      2,
    )}\n`;
  }
  return [
    `# Synthetic ${spec.id} LinuxGSM instance config`,
    `port="${ports.gamePort}"`,
    `queryport="${ports.queryPort}"`,
    `worldname="${spec.a2s.map}"`,
    `servername="Synthetic ${spec.id}"`,
    "",
  ].join("\n");
}
