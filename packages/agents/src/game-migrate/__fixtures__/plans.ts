import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
  type GameMigrationRuntime,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import { fakeSecret } from "@opscrew/core/testing";
import {
  type DeployPlan,
  DeployPlanSchema,
  writeArtifact,
} from "@opscrew/plan-schema";
import { stringify as stringifyYaml } from "yaml";
import { runDesign } from "../../design";
import { createTestPhaseDeps, euCatalog, makeRequirements, staticSpaFacts } from "../../testing";
import type { A2SBaselineProbe, A2SBaselineProbeOutcome } from "../refusals";

export type FixtureGameId = "armarserver" | "vhserver";

export interface GameFixtureSpec {
  readonly serverScript: FixtureGameId;
  readonly appName: string;
  readonly imageTag: string;
  readonly queryPort: number;
  readonly gamePort: number;
  readonly publicPorts: readonly { port: number; protocol: "tcp" | "udp"; containerPort?: number }[];
  readonly memoryMb: number;
  readonly dockerWorldDir: string;
  readonly nativeWorldDir: string;
  readonly dockerWritableConfig: string;
  readonly nativeWritableConfig: string;
  readonly a2s: {
    readonly map: string;
    readonly folder: string;
    readonly game: string;
    readonly maxPlayers: number;
    readonly gamePort: number;
  };
}

export const GAME_FIXTURES: Readonly<Record<FixtureGameId, GameFixtureSpec>> = {
  armarserver: {
    serverScript: "armarserver",
    appName: "reforger",
    imageTag: "armar",
    queryPort: 17777,
    gamePort: 2001,
    publicPorts: [
      { port: 2001, protocol: "udp" },
      { port: 17777, protocol: "udp" },
    ],
    memoryMb: 2048,
    dockerWorldDir: "serverfiles/profile",
    nativeWorldDir: "profile",
    dockerWritableConfig: "serverfiles/armarserver_config.json",
    nativeWritableConfig: "armarserver_config.json",
    a2s: {
      map: "Everon",
      folder: "armareforger",
      game: "Arma Reforger",
      maxPlayers: 32,
      gamePort: 2001,
    },
  },
  vhserver: {
    serverScript: "vhserver",
    appName: "valheim",
    imageTag: "vh",
    queryPort: 2457,
    gamePort: 2456,
    publicPorts: [
      { port: 2456, protocol: "udp" },
      { port: 2457, protocol: "udp" },
    ],
    memoryMb: 2048,
    dockerWorldDir: "serverfiles/worlds",
    nativeWorldDir: "worlds",
    dockerWritableConfig: "serverfiles/server.cfg",
    nativeWritableConfig: "server.cfg",
    a2s: {
      map: "Midgard",
      folder: "valheim",
      game: "Valheim",
      maxPlayers: 10,
      gamePort: 2456,
    },
  },
};

export interface DesignedPlanPair {
  readonly docker: DeployPlan;
  readonly native: DeployPlan;
}

const DOCKER_CAP_ADD = ["CHOWN", "SETUID", "SETGID", "DAC_OVERRIDE", "FOWNER"] as const;

/**
 * Runs `runDesign` on declared fixtures to produce a Docker plan and a native LinuxGSM plan for
 * `game` (tasks.md Fixtures). Supports overriding memory or public port `containerPort` to build
 * the refused pairs cleanly through real `runDesign`.
 */
export async function designGamePlanPair(
  gameId: FixtureGameId,
  options: {
    /** Start from `native` and re-design to `docker`, or vice versa (default: `docker` then `native`). */
    readonly direction?: "docker-to-native" | "native-to-docker";
    /** Override destination memoryMb to produce a refused pair that also changes memory. */
    readonly destinationMemoryMb?: number;
    /** Override a public port's containerPort to differ from port (refused pair). */
    readonly mismatchedContainerPort?: boolean;
    /** Clock timestamps for first and second design runs (tests timestamp-only diffs). */
    readonly timestamps?: readonly [string, string];
  } = {},
): Promise<DesignedPlanPair> {
  const spec = GAME_FIXTURES[gameId];
  const direction = options.direction ?? "docker-to-native";
  const [t1, t2] = options.timestamps ?? [
    "2026-12-18T12:00:00.000Z",
    "2026-12-18T12:05:00.000Z",
  ];
  const publicPorts = spec.publicPorts.map((p, idx) =>
    options.mismatchedContainerPort && idx === 0
      ? { port: p.port, protocol: p.protocol, containerPort: p.port + 100 }
      : { port: p.port, protocol: p.protocol },
  );

  const buildDeclaredYaml = (runtime: GameMigrationRuntime, memoryMb: number) =>
    stringifyYaml({
      schemaVersion: 1,
      app: {
        healthCheck: { kind: "process" },
        buildContext: ".",
        dockerfile: "Dockerfile",
        memoryMb,
        publicPorts,
        ...(runtime === "docker" ? { capAdd: [...DOCKER_CAP_ADD] } : {}),
        build: { builder: "own-dockerfile" },
      },
      game:
        runtime === "linuxgsm"
          ? {
              runtime: "linuxgsm",
              linuxgsm: { serverScript: spec.serverScript },
              console: "linuxgsm",
              agent: {
                enabled: true,
                dataDir: "data",
                appDataPath: "/game-data",
                console: "linuxgsm",
                allowedActions: ["status", "start", "stop", "restart", "world-backup"],
                worldDir: spec.nativeWorldDir,
                backupLimits: { dir: "world-backups", maxCount: 10, minFreeDiskMb: 1024 },
                query: { protocol: "a2s", port: spec.queryPort },
              },
            }
          : {
              runtime: "docker",
              console: "linuxgsm",
            },
    });

  const dockerAgent = {
    enabled: true as const,
    dataDir: "data",
    appDataPath: "/data",
    console: "linuxgsm" as const,
    allowedActions: ["status", "start", "stop", "restart", "world-backup"] as const,
    worldDir: spec.dockerWorldDir,
    backupLimits: { dir: "world-backups", maxCount: 10, minFreeDiskMb: 1024 },
    query: { protocol: "a2s" as const, port: spec.queryPort },
  };

  let nowIso = t1;
  const deps = await createTestPhaseDeps({
    clock: { now: () => new Date(nowIso) },
  });
  await writeFile(
    join(deps.paths.root, "Dockerfile"),
    `FROM gameservermanagers/gameserver:${spec.imageTag}\n`,
    "utf8",
  );
  const baseFacts = staticSpaFacts();
  const facts = {
    ...baseFacts,
    appKind: "worker" as const,
    docker: { ...baseFacts.docker, dockerfile: "Dockerfile" },
  };
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: t1,
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: `Synthetic ${spec.serverScript} game server.`,
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements({
      provider: "hetzner",
      region: "eu-central",
      budgetMonthly: { amount: 40, currency: "EUR" },
    }),
  );

  const runOne = async (runtime: GameMigrationRuntime, memoryMb: number): Promise<DeployPlan> => {
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(deps.paths.files.declared, buildDeclaredYaml(runtime, memoryMb), "utf8");
    const result = await runDesign(deps, { catalog: euCatalog() });
    // Keep app.name deterministic for golden outputs and attach Docker agent when design ran fresh.
    if (runtime === "docker") {
      const updated = DeployPlanSchema.parse({
        ...result.plan,
        app: { ...result.plan.app, name: spec.appName },
        deploy: { ...result.plan.deploy, strategy: "recreate" },
        gameServer: {
          runtime: "docker",
          agent: dockerAgent,
        },
      });
      await writeArtifact("plan", deps.paths.files.plan, updated);
      return updated;
    }
    const updated = DeployPlanSchema.parse({
      ...result.plan,
      app: { ...result.plan.app, name: spec.appName },
    });
    await writeArtifact("plan", deps.paths.files.plan, updated);
    return updated;
  };

  if (direction === "docker-to-native") {
    const docker = await runOne("docker", spec.memoryMb);
    nowIso = t2;
    const native = await runOne("linuxgsm", options.destinationMemoryMb ?? spec.memoryMb);
    return { docker, native };
  }
  const native = await runOne("linuxgsm", spec.memoryMb);
  nowIso = t2;
  const docker = await runOne("docker", options.destinationMemoryMb ?? spec.memoryMb);
  return { docker, native };
}

/** Convenience builder for the memory-changed refused pair (tasks.md Fixtures). */
export function memoryChangedPlanPair(gameId: FixtureGameId = "armarserver") {
  return designGamePlanPair(gameId, {
    direction: "docker-to-native",
    destinationMemoryMb: GAME_FIXTURES[gameId].memoryMb + 1024,
  });
}

/** Convenience builder for the mismatched `containerPort` refused pair (tasks.md Fixtures). */
export function mismatchedPortPlanPair(gameId: FixtureGameId = "armarserver") {
  return designGamePlanPair(gameId, {
    direction: "docker-to-native",
    mismatchedContainerPort: true,
  });
}

/**
 * Synthetic server inspection fixture for `gameId` moving in `direction`, matching the R4 layout
 * trees (`dockerArmar()` and `nativeValheim()`).
 */
export function makeInspectFixture(
  gameId: FixtureGameId,
  direction: "docker-to-native" | "native-to-docker",
  overrides: Partial<GameMigrateInspectResult> = {},
): GameMigrateInspectResult {
  const spec = GAME_FIXTURES[gameId];
  const fromRuntime: GameMigrationRuntime = direction === "docker-to-native" ? "docker" : "linuxgsm";
  const nativeUser = linuxGsmUser(spec.appName);
  const dockerEntries: GameMigrateInspectResult["source"]["entries"] =
    gameId === "armarserver"
      ? [
          { name: ".machine-id", kind: "file", bytes: 33, files: 1 },
          { name: ".steam", kind: "dir", bytes: 120 * 1024 * 1024, files: 42 },
          { name: "backup", kind: "dir", bytes: 256 * 1024 * 1024, files: 3 },
          { name: "config-lgsm", kind: "dir", bytes: 16 * 1024, files: 4 },
          { name: "data", kind: "dir", bytes: 4 * 1024 * 1024, files: 12 },
          { name: "log", kind: "dir", bytes: 12 * 1024 * 1024, files: 18 },
          { name: "serverfiles", kind: "dir", bytes: 5 * 1024 * 1024 * 1024, files: 1240 },
        ]
      : [
          { name: ".config", kind: "dir", bytes: 48 * 1024 * 1024, files: 12 },
          { name: ".machine-id", kind: "file", bytes: 33, files: 1 },
          { name: "backup", kind: "dir", bytes: 128 * 1024 * 1024, files: 2 },
          { name: "config-lgsm", kind: "dir", bytes: 12 * 1024, files: 4 },
          { name: "data", kind: "dir", bytes: 3 * 1024 * 1024, files: 10 },
          { name: "log", kind: "dir", bytes: 8 * 1024 * 1024, files: 11 },
          { name: "serverfiles", kind: "dir", bytes: 2 * 1024 * 1024 * 1024, files: 310 },
        ];

  const nativeEntries: GameMigrateInspectResult["source"]["entries"] =
    gameId === "armarserver"
      ? [
          { name: ".opscrew-config-recovery", kind: "dir", bytes: 8 * 1024, files: 2 },
          { name: ".steam", kind: "dir", bytes: 120 * 1024 * 1024, files: 42 },
          { name: ".tmux", kind: "dir", bytes: 0, files: 0 },
          { name: "armarserver", kind: "file", bytes: 14 * 1024, files: 1 },
          { name: "game-backups", kind: "dir", bytes: 512 * 1024 * 1024, files: 4 },
          { name: "lgsm", kind: "dir", bytes: 180 * 1024 * 1024, files: 95 },
          { name: "linuxgsm.sh", kind: "file", bytes: 24 * 1024, files: 1 },
          { name: "log", kind: "dir", bytes: 12 * 1024 * 1024, files: 18 },
          { name: "serverfiles", kind: "dir", bytes: 5 * 1024 * 1024 * 1024, files: 1240 },
        ]
      : [
          { name: ".config", kind: "dir", bytes: 48 * 1024 * 1024, files: 12 },
          { name: ".opscrew-config-recovery", kind: "dir", bytes: 8 * 1024, files: 2 },
          { name: ".tmux", kind: "dir", bytes: 0, files: 0 },
          { name: "game-backups", kind: "dir", bytes: 256 * 1024 * 1024, files: 3 },
          { name: "lgsm", kind: "dir", bytes: 160 * 1024 * 1024, files: 88 },
          { name: "linuxgsm.sh", kind: "file", bytes: 24 * 1024, files: 1 },
          { name: "log", kind: "dir", bytes: 8 * 1024 * 1024, files: 11 },
          { name: "serverfiles", kind: "dir", bytes: 2 * 1024 * 1024 * 1024, files: 310 },
          { name: "vhserver", kind: "file", bytes: 14 * 1024, files: 1 },
        ];

  const base: GameMigrateInspectResult = {
    source: {
      status: "present",
      entries: fromRuntime === "docker" ? dockerEntries : nativeEntries,
      linksOutside: [],
      linksOldHome:
        fromRuntime === "docker"
          ? [".steam/sdk64/steamclient.so"]
          : [".steam/sdk64/steamclient.so"],
      hardLinks: [],
      devices: [],
      fifos: [],
      sockets: [],
      collisions: [],
      unsafeNameCount: 0,
      oldPathFiles: [],
      hasCrontab: false,
      unreadable: false,
      readErrors: [],
    },
    destination: {
      state: "absent",
    },
    diskFree: {
      backup: {
        filesystem: "/dev/sda1",
        availableBytes: 40 * 1024 * 1024 * 1024,
        mountPoint: "/",
      },
      destination: {
        filesystem: "/dev/sda1",
        availableBytes: 40 * 1024 * 1024 * 1024,
        mountPoint: "/",
      },
    },
    listeners: spec.publicPorts.map((p) => ({
      proto: p.protocol,
      address: "0.0.0.0",
      port: p.port,
      process: fromRuntime === "docker" ? "docker-proxy" : spec.serverScript,
      owner: fromRuntime === "docker" ? "root" : nativeUser,
    })),
    ...(fromRuntime === "linuxgsm"
      ? {
          unit: {
            loadState: "loaded",
            activeState: "active",
            subState: "running",
            enabled: "enabled",
            restarts: 0,
            activeEnterMonotonicUsec: 120_000_000,
            agentActiveState: "active",
            gameProcesses: 2,
          },
        }
      : {}),
    containers:
      fromRuntime === "docker"
        ? [
            {
              name: `${spec.appName}-app-1`,
              service: "app",
              state: "running",
              ports: spec.publicPorts.map((p) => `0.0.0.0:${p.port}->${p.port}/${p.protocol}`).join(", "),
            },
            {
              name: `${spec.appName}-opscrew-game-agent-1`,
              service: "opscrew-game-agent",
              state: "running",
              ports: "",
            },
          ]
        : [],
    imageEnv:
      fromRuntime === "docker"
        ? {
            GAMESERVER: spec.serverScript,
            ...DOCKER_LINUXGSM_ENV_PATHS,
          }
        : {},
  };

  return {
    ...base,
    ...overrides,
    source: { ...base.source, ...overrides.source },
    destination: { ...base.destination, ...overrides.destination },
    diskFree: { ...base.diskFree, ...overrides.diskFree },
  };
}

/** Fake GitHub client that serves files by `ref:path` and records any attempted write. */
export class FakeMigrationGitHub {
  readonly reads: { owner: string; repo: string; path: string; ref: string }[] = [];
  readonly writes: string[] = [];
  private readonly files = new Map<string, string>();

  setFile(ref: string, path: string, content: string): void {
    this.files.set(`${ref}:${path}`, content);
  }

  setPlan(ref: string, path: string, plan: DeployPlan): void {
    this.setFile(ref, path, stringifyYaml(plan));
  }

  async fileText(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | undefined> {
    this.reads.push({ owner, repo, path, ref });
    return this.files.get(`${ref}:${path}`);
  }

  /** Sentinel write method so tests can prove no write occurred. */
  async createPullRequest(): Promise<never> {
    this.writes.push("createPullRequest");
    throw new Error("Unexpected GitHub write during preview/refusal");
  }
}

/** Fake server recorder proving preview/refusals never apply any host plan. */
export class FakeMigrationServer {
  readonly applies: string[] = [];
  readonly inspects: string[] = [];

  recordInspect(label: string): void {
    this.inspects.push(label);
  }

  async apply(planHash: string): Promise<never> {
    this.applies.push(planHash);
    throw new Error(`Unexpected host apply (${planHash}) during preview/refusal`);
  }
}

/** Synthetic A2S baseline probe fixture (replaces real socket until T9210). */
export function makeBaselineProbe(
  gameId: FixtureGameId,
  override?: A2SBaselineProbeOutcome,
): A2SBaselineProbe {
  const spec = GAME_FIXTURES[gameId];
  return async () =>
    override ?? {
      ok: true,
      baseline: {
        map: spec.a2s.map,
        folder: spec.a2s.folder,
        game: spec.a2s.game,
        maxPlayers: spec.a2s.maxPlayers,
        gamePort: spec.a2s.gamePort,
      },
    };
}

/** Synthetic fixture password used to prove Constitution IV (zero secret leakage). */
export function fixtureGamePassword(): string {
  return fakeSecret("generic-password");
}

/** Expected roots for a fixture game. */
export function fixtureRoots(gameId: FixtureGameId): { dockerRoot: string; nativeRoot: string } {
  const spec = GAME_FIXTURES[gameId];
  return {
    dockerRoot: gameMigrateDockerRoot(spec.appName, "data"),
    nativeRoot: gameMigrateNativeRoot(spec.appName),
  };
}

/** `docker` with `rcon.commands` (#666) and the generated password variable design adds for it. */
export function withRconCommands(docker: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...docker,
    app: {
      ...docker.app,
      env: [...docker.app.env, { name: "RCON_PASSWORD", secret: true, source: "generated" }],
    },
    gameServer: {
      ...docker.gameServer,
      agent: {
        ...docker.gameServer?.agent,
        rcon: { port: 27015, passwordVar: "RCON_PASSWORD", commands: true },
      },
    },
  });
}
