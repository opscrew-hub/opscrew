import { readFile } from "node:fs/promises";
import {
  type ApplyOptions,
  type ApplyResult,
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrationRuntime,
  gameMigrateDir,
  gameMigrateDockerBackupDir,
  gameMigrateDockerControlDir,
  gameMigrateDockerRecoveryDir,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  HostApplyError,
  type HostPlan,
  type HostStepId,
  hostPlanHash,
  type LinuxGsmFacts,
  linuxGsmUser,
  parseGameMigrateStepParams,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { renderGameAgentBounds } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  gameServerAgentOf,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { DeployFilesProposal } from "../retarget/steps";
import { asLastProvisioned, provisionedPlanSha256 } from "../shared/provisioned-plan";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import {
  createFakeA2sSockets,
  DISTINCTIVE_SERVER_NAME,
  gameFixtureA2sReply,
} from "./__fixtures__/a2s";
import {
  designGamePlanPair,
  FakeMigrationGitHub,
  type FixtureGameId,
  GAME_FIXTURES,
  makeInspectFixture,
  withRconCommands,
} from "./__fixtures__/plans";
import {
  type AbortGameMigrationOptions,
  abortGameMigration,
  type DestinationWorldChangeCheck,
  type DiscardGameMigrationOptions,
  defaultGameMigrationEndHost,
  discardGameMigration,
  type FinishGameMigrationOptions,
  finishGameMigration,
  type GameMigrationEndHostApi,
  type OpenPullRequestInfo,
} from "./end";
import type { PinnedBranchSnapshot } from "./run";

/** RFC 5737 TEST-NET-3 address (joined so no literal IP is scattered). */
const SERVER_IPV4 = [203, 0, 113, 42].join(".");
const VERIFIED_IMAGE_DIGEST = `sha256:${"b".repeat(64)}`;
const PINNED_COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const ARCHIVE_SHA = "c".repeat(64);
const ARCHIVE_BYTES = 512_000;
const ARCHIVE_FILES = 128;
const MIGRATION_ID = "m-20261218-a1b2c3";
const STARTED_AT = "2026-12-18T12:00:00.000Z";

function plantedSecret(): string {
  return fakeSecret("generic-password");
}

function withRecordedMigration(
  plan: DeployPlan,
  source: DeployPlan,
  step: "started" | "cut-over",
  archive?: { sha256: string; bytes: number; files: number },
): DeployPlan {
  const fromRuntime = gameServerRuntimeOf(source);
  return DeployPlanSchema.parse({
    ...plan,
    gameServer: {
      ...plan.gameServer,
      runtime: gameServerRuntimeOf(plan),
      migration: {
        id: MIGRATION_ID,
        startedAt: STARTED_AT,
        step,
        from: {
          runtime: fromRuntime,
          ...(source.gameServer?.linuxgsm !== undefined
            ? { linuxgsm: source.gameServer.linuxgsm }
            : {}),
          ...(source.gameServer?.agent !== undefined ? { agent: source.gameServer.agent } : {}),
          workers: source.processes.workers,
          ...(source.deploy.healthTimeoutSeconds !== undefined
            ? { healthTimeoutSeconds: source.deploy.healthTimeoutSeconds }
            : {}),
          ...(source.app.healthCheck !== undefined ? { healthCheck: source.app.healthCheck } : {}),
        },
        ...(archive !== undefined ? { archive } : {}),
      },
    },
  });
}

function makeDeployFiles(runtime: GameMigrationRuntime, appName: string) {
  return [
    {
      path: ".github/workflows/deploy.yml",
      kind: "workflow" as const,
      content: `name: deploy-${runtime}\n# runtime=${runtime} app=${appName}\n`,
    },
    {
      path: `opscrew/runtime/compose.yaml`,
      kind: "runtime" as const,
      content: `# compose runtime=${runtime} app=${appName}\n`,
    },
  ];
}

function makeBranchSnapshot(
  files: Readonly<Record<string, string>>,
  commitSha = PINNED_COMMIT_SHA,
): PinnedBranchSnapshot {
  return {
    commitSha,
    read: async (path: string) => files[path],
  };
}

interface FakeEndGameServerConfig {
  readonly gameId: FixtureGameId;
  readonly direction: "docker-to-native" | "native-to-docker";
  readonly sourcePlan: DeployPlan;
  readonly initialState?: GameMigrateState | undefined;
  readonly extraStates?: readonly GameMigrateState[] | undefined;
  readonly sourceRunning?: boolean;
  readonly destRunning?: boolean;
  readonly nativeUnitMasked?: boolean;
  readonly nativeInstalled?: boolean;
  readonly nativeAgentInstalled?: boolean;
  readonly marker?: "absent" | "empty" | "copied";
  readonly deployedImageDigest?: string | undefined;
  readonly archiveValid?: boolean;
  readonly archiveMismatchReason?: string;
  readonly destWorldChanged?: DestinationWorldChangeCheck;
  readonly dockerReleaseCompose?: { readonly ok: boolean; readonly reason?: string };
  readonly lockHeld?: boolean;
  readonly pathSizes?: Readonly<Record<string, number>>;
  readonly failApplyGuard?: boolean;
  readonly omitReadLinuxGsm?: boolean;
  readonly nativeGameProcesses?: number;
}

class FakeEndGameServer {
  readonly gameId: FixtureGameId;
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly appName: string;
  readonly serverScript: string;
  readonly fromRoot: string;
  readonly toRoot: string;
  readonly backupDir: string;

  sourceRunning: boolean;
  destRunning: boolean;
  nativeUnitMasked: boolean;
  nativeInstalled: boolean;
  nativeAgentInstalled: boolean;
  marker: "absent" | "empty" | "copied";
  deployedImageDigest: string | undefined;
  archiveValid: boolean;
  archiveMismatchReason: string;
  destWorldChanged: DestinationWorldChangeCheck;
  dockerReleaseCompose: { readonly ok: boolean; readonly reason?: string };
  lockHeld: boolean;
  boundsSha256: string | undefined;
  failApplyGuard: boolean;
  omitReadLinuxGsm: boolean;
  nativeGameProcesses: number | undefined;

  readonly states = new Map<string, GameMigrateState>();
  readonly pathSizes: Record<string, number>;
  readonly deletedPaths: string[] = [];
  readonly appliedPlans: { hash: string; deleteData?: boolean; steps: string[] }[] = [];
  readonly readLinuxGsmCalls: number[] = [];

  constructor(cfg: FakeEndGameServerConfig) {
    this.gameId = cfg.gameId;
    this.fromRuntime = cfg.direction === "docker-to-native" ? "docker" : "linuxgsm";
    this.toRuntime = cfg.direction === "docker-to-native" ? "linuxgsm" : "docker";
    const spec = GAME_FIXTURES[cfg.gameId];
    this.appName = spec.appName;
    this.serverScript = spec.serverScript;
    this.fromRoot =
      this.fromRuntime === "docker"
        ? gameMigrateDockerRoot(this.appName, "data")
        : gameMigrateNativeRoot(this.appName);
    this.toRoot =
      this.toRuntime === "docker"
        ? gameMigrateDockerRoot(this.appName, "data")
        : gameMigrateNativeRoot(this.appName);
    this.backupDir = gameMigrateDir(this.appName, MIGRATION_ID);

    this.sourceRunning = cfg.sourceRunning ?? false;
    this.destRunning = cfg.destRunning ?? true;
    this.nativeUnitMasked = cfg.nativeUnitMasked ?? this.fromRuntime === "linuxgsm";
    this.nativeInstalled = cfg.nativeInstalled ?? true;
    this.nativeAgentInstalled = cfg.nativeAgentInstalled ?? true;
    this.marker = cfg.marker ?? "absent";
    this.deployedImageDigest =
      "deployedImageDigest" in cfg ? cfg.deployedImageDigest : VERIFIED_IMAGE_DIGEST;
    this.archiveValid = cfg.archiveValid ?? true;
    this.archiveMismatchReason =
      cfg.archiveMismatchReason ??
      "Migration archive SHA-256 mismatch: the backup file changed since it was verified.";
    this.destWorldChanged = cfg.destWorldChanged ?? { status: "unchanged" };
    this.dockerReleaseCompose = cfg.dockerReleaseCompose ?? { ok: true };
    this.lockHeld = cfg.lockHeld ?? false;
    this.failApplyGuard = cfg.failApplyGuard ?? false;
    this.omitReadLinuxGsm = cfg.omitReadLinuxGsm ?? false;
    this.nativeGameProcesses = cfg.nativeGameProcesses;

    const srcBounds = renderGameAgentBounds(cfg.sourcePlan);
    this.boundsSha256 = srcBounds ? sha256Hex(srcBounds.content) : undefined;

    if (cfg.initialState !== undefined) {
      this.states.set(cfg.initialState.id, cfg.initialState);
    }
    for (const s of cfg.extraStates ?? []) {
      this.states.set(s.id, s);
    }

    const dockerBackupDir = gameServerAgentOf(cfg.sourcePlan)?.backupLimits?.dir ?? "world-backups";
    this.pathSizes = {
      [gameMigrateDockerRoot(this.appName, "data")]: 5_120_000_000,
      [gameMigrateDockerBackupDir(this.appName, dockerBackupDir)]: 256_000_000,
      [gameMigrateDockerControlDir(this.appName, "data")]: 4_096,
      [gameMigrateDockerRecoveryDir(this.appName, "data")]: 8_192,
      [gameMigrateNativeRoot(this.appName)]: 2_240_000_000,
      [this.backupDir]: 1_900_000_000,
      ...cfg.pathSizes,
    };
  }

  inspectResult(): GameMigrateInspectResult {
    const spec = GAME_FIXTURES[this.gameId];
    const nativeUser = linuxGsmUser(this.appName);
    const nativeRunning =
      (this.fromRuntime === "linuxgsm" && this.sourceRunning) ||
      (this.toRuntime === "linuxgsm" && this.destRunning);
    const dockerRunning =
      (this.fromRuntime === "docker" && this.sourceRunning) ||
      (this.toRuntime === "docker" && this.destRunning);

    const listeners: GameMigrateInspectResult["listeners"] = nativeRunning
      ? spec.publicPorts.map((p) => ({
          proto: p.protocol,
          address: "0.0.0.0",
          port: p.port,
          process: this.serverScript,
          owner: nativeUser,
        }))
      : dockerRunning
        ? spec.publicPorts.map((p) => ({
            proto: p.protocol,
            address: "0.0.0.0",
            port: p.port,
            process: "docker-proxy",
            owner: "root",
          }))
        : [];

    const containers: GameMigrateInspectResult["containers"] = dockerRunning
      ? [
          {
            name: `${this.appName}-app-1`,
            service: "app",
            state: "running",
            ports: spec.publicPorts
              .map((p) => `0.0.0.0:${p.port}->${p.port}/${p.protocol}`)
              .join(", "),
          },
          {
            name: `${this.appName}-opscrew-game-agent-1`,
            service: "opscrew-game-agent",
            state: "running",
            ports: "",
          },
        ]
      : [
          {
            name: `${this.appName}-app-1`,
            service: "app",
            state: "exited",
            ports: "",
          },
        ];

    return makeInspectFixture(
      this.gameId,
      this.fromRuntime === "docker" ? "docker-to-native" : "native-to-docker",
      {
        listeners,
        containers,
        ...(this.nativeInstalled
          ? {
              unit: {
                loadState: this.nativeUnitMasked ? "masked" : "loaded",
                activeState: nativeRunning ? "active" : "inactive",
                subState: nativeRunning ? "running" : "dead",
                enabled: this.nativeUnitMasked ? "masked" : "enabled",
                restarts: 0,
                activeEnterMonotonicUsec: 120_000_000,
                agentActiveState: nativeRunning ? "active" : "inactive",
                gameProcesses:
                  this.nativeGameProcesses !== undefined
                    ? this.nativeGameProcesses
                    : nativeRunning
                      ? 2
                      : 0,
              },
            }
          : { unit: undefined }),
        imageEnv:
          this.deployedImageDigest !== undefined
            ? { GAMESERVER: this.serverScript, ...DOCKER_LINUXGSM_ENV_PATHS }
            : {},
      },
    );
  }

  hostApi(): GameMigrationEndHostApi {
    const api: GameMigrationEndHostApi = {
      inspect: async () => this.inspectResult(),
      readState: async (_remote, _app, id) => {
        const s = this.states.get(id);
        return s ? structuredClone(s) : undefined;
      },
      writeState: async (_remote, _app, id, state) => {
        this.states.set(id, GameMigrateStateSchema.parse(state));
      },
      listStates: async () => [...this.states.values()].map((s) => structuredClone(s)),
      measurePaths: async (_remote, paths) => {
        const out: Record<string, number> = {};
        for (const p of paths) {
          out[p] = this.pathSizes[p] ?? 0;
        }
        return out;
      },
      verifyArchive: async () =>
        this.archiveValid ? { ok: true } : { ok: false, reason: this.archiveMismatchReason },
      checkDestinationChangedSinceSeed: async () => this.destWorldChanged,
      checkDockerReleaseCompose: async () => this.dockerReleaseCompose,
      readGameAgentBoundsSha256: async () => this.boundsSha256,
      readDeployedImageDigest: async () => this.deployedImageDigest,
      readServerScriptFromImage: async () =>
        this.deployedImageDigest !== undefined ? this.serverScript : undefined,
      isLockHeld: async () => this.lockHeld,
      apply: async (_remote, plan: HostPlan, opts: ApplyOptions): Promise<ApplyResult> => {
        const hash = hostPlanHash(plan);
        if (opts.approvedHash.toLowerCase() !== hash) {
          throw new OpsCrewError("PLAN_HASH_MISMATCH", "Host plan hash mismatch.");
        }
        const applied: HostStepId[] = [];
        const skipped: HostStepId[] = [];
        const stepLabels: string[] = [];

        for (const step of plan.steps) {
          if (step.state !== "change") {
            skipped.push(step.id);
            continue;
          }
          const label =
            step.id === "game-migrate" ? `game-migrate:${String(step.params.phase)}` : step.id;
          stepLabels.push(label);

          if (step.id === "game-migrate") {
            const parsed = parseGameMigrateStepParams(step.params);
            if (parsed.phase === "purge-source") {
              if (this.failApplyGuard || !this.archiveValid || !this.destRunning) {
                throw new HostApplyError(
                  "COMMAND_FAILED",
                  "purge-source guard failed on the server (archive or running destination check).",
                  applied,
                );
              }
              if (parsed.guardOnly === true) {
                const cur = this.states.get(parsed.id);
                if (cur !== undefined) {
                  this.states.set(
                    parsed.id,
                    GameMigrateStateSchema.parse({ ...cur, status: "purging" }),
                  );
                }
                applied.push(step.id);
                continue;
              }
              if (parsed.fromRuntime === "docker") {
                this.deletedPaths.push(parsed.fromRoot);
                if (parsed.dockerBackupDir !== undefined) {
                  this.deletedPaths.push(
                    gameMigrateDockerBackupDir(parsed.app, parsed.dockerBackupDir),
                  );
                }
                const dataDir = parsed.fromRoot.slice(`/srv/apps/${parsed.app}/game-data/`.length);
                this.deletedPaths.push(gameMigrateDockerControlDir(parsed.app, dataDir));
                this.deletedPaths.push(gameMigrateDockerRecoveryDir(parsed.app, dataDir));
              }
              this.deletedPaths.push(gameMigrateDir(parsed.app, parsed.id));
              this.states.delete(parsed.id);
              applied.push(step.id);
              continue;
            }

            if (parsed.phase === "discard") {
              const cur = this.states.get(parsed.id);
              if (
                cur === undefined ||
                (cur.status !== "aborted" && cur.status !== "rolled-back") ||
                this.destRunning
              ) {
                throw new HostApplyError(
                  "COMMAND_FAILED",
                  "discard guard failed on the server.",
                  applied,
                );
              }
              if (parsed.guardOnly === true) {
                applied.push(step.id);
                continue;
              }
              if (parsed.toRuntime === "docker") {
                this.deletedPaths.push(parsed.toRoot);
              }
              this.deletedPaths.push(gameMigrateDir(parsed.app, parsed.id));
              this.states.delete(parsed.id);
              applied.push(step.id);
              continue;
            }

            if (parsed.phase === "release") {
              const cur = this.states.get(parsed.id);
              const held = cur?.events.some((e) => e.phase === "hold") === true;
              if (!held) {
                // Before hold: only remove `.move.waiting` marker, never stop/touch source.
                this.marker = "absent";
                applied.push(step.id);
                continue;
              }
              if (parsed.fromRuntime === "linuxgsm") {
                this.marker = "empty";
                this.destRunning = false;
                this.nativeUnitMasked = false;
                this.sourceRunning = true;
              } else {
                this.destRunning = false;
                this.marker = "absent";
                this.sourceRunning = true;
              }
              applied.push(step.id);
              continue;
            }
          }

          if (step.id === "linuxgsm") {
            if (step.params.remove === true) {
              const removingSource = this.fromRuntime === "linuxgsm";
              if (removingSource) this.sourceRunning = false;
              else this.destRunning = false;
              if (step.params.purgeData === true) {
                this.deletedPaths.push(gameMigrateNativeRoot(this.appName));
                this.nativeInstalled = false;
                this.nativeAgentInstalled = false;
              }
            }
            applied.push(step.id);
            continue;
          }

          if (step.id === "game-agent") {
            if (step.params.remove === true) {
              this.nativeAgentInstalled = false;
            } else if (typeof step.params.boundsSha256 === "string") {
              this.boundsSha256 = step.params.boundsSha256;
            }
            applied.push(step.id);
            continue;
          }

          applied.push(step.id);
        }

        this.appliedPlans.push({
          hash,
          ...(plan.deleteData !== undefined ? { deleteData: plan.deleteData } : {}),
          steps: stepLabels,
        });
        return { applied, skipped };
      },
    };

    if (!this.omitReadLinuxGsm) {
      return {
        ...api,
        readLinuxGsm: async (): Promise<LinuxGsmFacts> => {
          this.readLinuxGsmCalls.push(1);
          const nativeRunning =
            (this.fromRuntime === "linuxgsm" && this.sourceRunning) ||
            (this.toRuntime === "linuxgsm" && this.destRunning);
          return {
            userPresent: this.nativeInstalled,
            homePresent: this.nativeInstalled,
            tmuxDirPresent: this.nativeInstalled,
            envPresent: false,
            serverScriptPresent: this.nativeInstalled,
            gameFilesPresent: this.nativeInstalled,
            unitActive: nativeRunning,
            unitEnabled: this.nativeInstalled && !this.nativeUnitMasked,
            unitFailed: false,
            nativeAgentPresent: this.nativeAgentInstalled,
          };
        },
      };
    }

    return {
      ...api,
      readLinuxGsm: undefined,
    };
  }
}

const dummyRemote: RemoteExec = {
  host: SERVER_IPV4,
  run: async () => {
    throw new Error("FakeEndGameServer should intercept all host calls");
  },
};

function makeState(
  server: FakeEndGameServer,
  overrides: Partial<GameMigrateState> = {},
): GameMigrateState {
  const spec = GAME_FIXTURES[server.gameId];
  return GameMigrateStateSchema.parse({
    schemaVersion: 1,
    id: MIGRATION_ID,
    app: server.appName,
    environment: "prod",
    fromRuntime: server.fromRuntime,
    toRuntime: server.toRuntime,
    fromRoot: server.fromRoot,
    toRoot: server.toRoot,
    status: "cut-over",
    events: [
      {
        phase: "inspect",
        at: STARTED_AT,
        outcome: "ok",
        detail: `cutover digest=${VERIFIED_IMAGE_DIGEST}`,
      },
      { phase: "hold", at: "2026-12-18T12:01:00.000Z", outcome: "ok" },
      { phase: "backup", at: "2026-12-18T12:02:00.000Z", outcome: "ok" },
      ...(server.toRuntime === "docker"
        ? [
            {
              phase: "seed-docker" as const,
              at: "2026-12-18T12:03:00.000Z",
              outcome: "ok" as const,
            },
            { phase: "settle" as const, at: "2026-12-18T12:04:00.000Z", outcome: "ok" as const },
          ]
        : []),
    ],
    sizes: {
      carriedBytes: ARCHIVE_BYTES,
      carriedFiles: ARCHIVE_FILES,
      archiveBytes: ARCHIVE_BYTES,
    },
    archiveSha256: ARCHIVE_SHA,
    baseline: {
      map: spec.a2s.map,
      folder: spec.a2s.folder,
      game: spec.a2s.game,
      maxPlayers: spec.a2s.maxPlayers,
    },
    ...overrides,
  });
}

function assertNoSensitiveLeaks(
  blobs: readonly unknown[],
  secret: string,
  extraForbidden: readonly string[] = [],
): void {
  const combined = blobs.map((b) => (typeof b === "string" ? b : JSON.stringify(b))).join("\n");
  expect(combined).not.toContain(secret);
  expect(combined).not.toContain(SERVER_IPV4);
  expect(combined).not.toContain(DISTINCTIVE_SERVER_NAME);
  for (const forbidden of extraForbidden) {
    expect(combined).not.toContain(forbidden);
  }
}

// =============================================================================================
// 1. `--finish` (`finishGameMigration`)
// =============================================================================================

describe("finishGameMigration (--finish)", () => {
  it("refuses when no migration is recorded in opscrew/plan.yaml with zero deletions", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.native);
    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
    });

    await expect(
      finishGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });

  it("refuses before destination deploy files are merged on the deploy branch, naming the open PR", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    // Branch still has Docker files, NOT the native destination files.
    const dockerFiles = Object.fromEntries(
      makeDeployFiles("docker", pair.native.app.name).map((f) => [f.path, f.content]),
    );
    const openPr: OpenPullRequestInfo = {
      url: "https://github.com/acme/reforger/pull/42",
      number: 42,
      title: "Switch reforger deploy files to native LinuxGSM",
    };

    const err = await finishGameMigration(deps, {
      remote: dummyRemote,
      owner: "acme",
      repo: "reforger",
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        findOpenPullRequest: async () => openPr,
      },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message).toContain("https://github.com/acme/reforger/pull/42");
    expect((err as OpsCrewError).hint).toContain("opscrew game migrate --finish");
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
    expect((deps.approvalHandler as ScriptedApprovalHandler).requests).toHaveLength(0);
  });

  it("refuses when purge-source preconditions fail (changed archive SHA-256) with zero deletions", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
      archiveValid: false,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", pair.native.app.name).map((f) => [f.path, f.content]),
    );

    const err = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message.toLowerCase()).toContain("sha-256");
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
    expect((deps.approvalHandler as ScriptedApprovalHandler).requests).toHaveLength(0);
  });

  it("refuses when destination is not running (both pre-approval and via host guard) with zero deletions", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const deps = await createTestPhaseDeps({ interactive: true });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: false,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    const dockerFiles = Object.fromEntries(
      makeDeployFiles("docker", pair.docker.app.name).map((f) => [f.path, f.content]),
    );

    const err = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message.toLowerCase()).toContain("not running");
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });

  it("refuses via the host plan's purge-source guard on apply without clearing plan.yaml or deleting anything", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
      failApplyGuard: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", pair.native.app.name).map((f) => [f.path, f.content]),
    );

    await expect(
      finishGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: {
          host: server.hostApi(),
          readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
          renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        },
      }),
    ).rejects.toBeInstanceOf(HostApplyError);
    expect(server.deletedPaths).toEqual([]);
    const stillRecorded = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerMigrationOf(stillRecorded)?.id).toBe(MIGRATION_ID);
  });

  it("enforces Constitution I destroy gate: refuses wrong app name (interactive & --confirm) and missing/stale --approve hash with zero deletions", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", pair.native.app.name).map((f) => [f.path, f.content]),
    );

    // 1. Plan-only to learn exact hash without deleting anything.
    const planDeps = await createTestPhaseDeps({ interactive: false });
    await writeArtifact("plan", planDeps.paths.files.plan, recordedPlan);
    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    const commonOpts = (): FinishGameMigrationOptions => ({
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    });

    const preview = await finishGameMigration(planDeps, { ...commonOpts(), planOnly: true });
    expect(preview.outcome).toBe("plan-only");
    expect(preview.plans).toHaveLength(1);
    const exactHash = preview.plans[0]?.hash ?? "";
    expect(exactHash).toHaveLength(64);
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);

    // 2. Non-interactive missing --confirm refuses with zero deletions.
    await expect(
      finishGameMigration(planDeps, {
        ...commonOpts(),
        approveHashes: [exactHash],
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.deletedPaths).toEqual([]);

    // 3. Non-interactive wrong --confirm refuses with zero deletions.
    await expect(
      finishGameMigration(planDeps, {
        ...commonOpts(),
        approveHashes: [exactHash],
        confirm: "wrong-app",
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.deletedPaths).toEqual([]);

    // 4. Non-interactive missing --approve hash refuses with zero deletions.
    await expect(
      finishGameMigration(planDeps, {
        ...commonOpts(),
        confirm: pair.native.app.name,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.deletedPaths).toEqual([]);

    // 5. Non-interactive stale/wrong --approve hash refuses with zero deletions.
    await expect(
      finishGameMigration(planDeps, {
        ...commonOpts(),
        approveHashes: ["f".repeat(64)],
        confirm: pair.native.app.name,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.deletedPaths).toEqual([]);

    // 6. Interactive mode: typing another app name fails ApprovalGate phrase check with zero deletions!
    const wrongTypedHandler = new ScriptedApprovalHandler((_req: ApprovalRequest) => ({
      approved: true,
      confirmation: "some-other-app",
    }));
    const interactiveDeps = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: wrongTypedHandler,
    });
    await writeArtifact("plan", interactiveDeps.paths.files.plan, recordedPlan);

    await expect(finishGameMigration(interactiveDeps, commonOpts())).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(wrongTypedHandler.requests).toHaveLength(1);
    expect(wrongTypedHandler.requests[0]?.allowDestroy).toBe(true);
    expect(wrongTypedHandler.requests[0]?.confirmPhrase).toBe(pair.native.app.name);
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });

  it("finishes Docker -> native: lists every deleted folder with sizes, removes migration record, publishes final files when branch needs them, and leaks nothing", async () => {
    const secret = plantedSecret();
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });

    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ interactive: false, approvalHandler: handler });
    deps.redactor.addLiteral(secret, "game-secret");
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    // Branch has destination deploy files merged, but `opscrew/plan.yaml` on branch still has `migration`.
    const nativeFiles = Object.fromEntries([
      ...makeDeployFiles("linuxgsm", pair.native.app.name).map((f) => [f.path, f.content]),
      ["opscrew/plan.yaml", JSON.stringify(recordedPlan)],
    ]);

    const proposals: { plan: DeployPlan; branch: string }[] = [];
    const proposeDeployFiles = async (input: {
      plan: DeployPlan;
      files: readonly { path: string; kind: string; content: string }[];
      branch: string;
    }): Promise<DeployFilesProposal> => {
      proposals.push({ plan: input.plan, branch: input.branch });
      return {
        kind: "proposed",
        branch: input.branch,
        prUrl: "https://github.com/acme/reforger/pull/55",
        merge: "Merge https://github.com/acme/reforger/pull/55",
      };
    };

    const planOnly = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      planOnly: true,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles,
      },
    });
    const hash = planOnly.plans[0]?.hash ?? "";
    expect(hash).toHaveLength(64);

    const result = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      approveHashes: [hash],
      confirm: pair.native.app.name,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles,
      },
    });

    expect(result.outcome).toBe("finished");
    expect(result.done).toBe(true);
    expect(result.migrationId).toBe(MIGRATION_ID);
    expect(result.proposal?.kind).toBe("proposed");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toBeDefined();
    if (proposals[0] !== undefined) {
      expect(gameServerMigrationOf(proposals[0].plan)).toBeUndefined();
    }

    // Lists every deleted folder with sizes!
    const expectedFolders = [
      gameMigrateDockerRoot("reforger", "data"),
      gameMigrateDockerBackupDir("reforger", "world-backups"),
      gameMigrateDockerControlDir("reforger", "data"),
      gameMigrateDockerRecoveryDir("reforger", "data"),
      gameMigrateDir("reforger", MIGRATION_ID),
    ];
    expect(result.deletedFolders.map((f) => f.path)).toEqual(expectedFolders);
    for (const folder of result.deletedFolders) {
      expect(folder.bytes).toBeGreaterThan(0);
      expect(handler.requests[0]?.details).toContain(folder.path);
      expect(deps.reporter.text()).toContain(folder.path);
    }
    expect(handler.requests[0]?.allowDestroy).toBe(true);
    expect(handler.requests[0]?.confirmPhrase).toBe("reforger");

    // Server deleted exact source + backup folders, NEVER native destination!
    expect(server.deletedPaths).toEqual(expectedFolders);
    expect(server.deletedPaths).not.toContain(gameMigrateNativeRoot("reforger"));
    expect(server.appliedPlans[0]?.deleteData).toBe(true);

    // `opscrew/plan.yaml` now keeps destination runtime (`linuxgsm`) with `migration` removed!
    const savedPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(savedPlan)).toBe("linuxgsm");
    expect(gameServerMigrationOf(savedPlan)).toBeUndefined();

    // Minimal audit + zero secret/IP/server-name leakage!
    const finishAudit = deps.audit.entries.find((e) => e.action === "game-migrate:finish");
    expect(finishAudit).toBeDefined();
    expect(finishAudit?.target).toBe(hash);
    expect(finishAudit?.decision).toBe("approved");
    expect(finishAudit?.detail).toContain("outcome=ok");
    const savedPlanRaw = await readFile(deps.paths.files.plan, "utf8");
    assertNoSensitiveLeaks(
      [result, deps.reporter.text(), handler.requests, deps.audit.entries, savedPlanRaw],
      secret,
    );
  });

  it("finishes Native -> Docker passing inspected currentLinuxGsm (never fabricated) and keeping agent bounds", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    const dockerFiles = Object.fromEntries([
      ...makeDeployFiles("docker", pair.docker.app.name).map((f) => [f.path, f.content]),
      ["opscrew/plan.yaml", JSON.stringify(pair.docker)],
    ]);

    // Refuses if `readLinuxGsm` is unavailable (never fabricates LinuxGSM facts!).
    const failDeps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", failDeps.paths.files.plan, recordedPlan);
    const noInspectServer = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: true,
      omitReadLinuxGsm: true,
    });
    noInspectServer.states.set(MIGRATION_ID, makeState(noInspectServer));
    await expect(
      finishGameMigration(failDeps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: {
          host: noInspectServer.hostApi(),
          readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
          renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(noInspectServer.deletedPaths).toEqual([]);

    // With inspected LinuxGSM facts: guard step runs FIRST, then native removal with purgeData & keepAgentBounds, then purge-source!
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);
    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    const result = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    });

    expect(result.outcome).toBe("finished");
    expect(server.readLinuxGsmCalls.length).toBeGreaterThanOrEqual(1);
    const planSteps = result.plans[0]?.plan.steps ?? [];
    expect(planSteps[0]?.id).toBe("game-migrate");
    expect(planSteps[0]?.params.guardOnly).toBe(true);
    const linuxgsmStep = planSteps.find((s) => s.id === "linuxgsm");
    expect(linuxgsmStep?.params.purgeData).toBe(true);
    const agentStep = planSteps.find((s) => s.id === "game-agent");
    expect(agentStep?.params.keepBounds).toBe(true);
    expect(server.deletedPaths).toEqual([
      gameMigrateNativeRoot("valheim"),
      gameMigrateDir("valheim", MIGRATION_ID),
    ]);
    expect(server.deletedPaths).not.toContain(gameMigrateDockerRoot("valheim", "data"));
    const savedPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(savedPlan)).toBe("docker");
    expect(gameServerMigrationOf(savedPlan)).toBeUndefined();
  });

  it("resumes an interrupted rollback (release:started) FIRST before --finish deletes anything", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "started");
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(
      MIGRATION_ID,
      makeState(server, {
        status: "in-progress",
        events: [
          {
            phase: "inspect",
            at: STARTED_AT,
            outcome: "ok",
            detail: `cutover digest=${VERIFIED_IMAGE_DIGEST}`,
          },
          { phase: "hold", at: "2026-12-18T12:01:00.000Z", outcome: "ok" },
          {
            phase: "release",
            at: "2026-12-18T12:05:00.000Z",
            outcome: "started",
            detail: `automatic rollback started digest=${VERIFIED_IMAGE_DIGEST}`,
          },
        ],
      }),
    );

    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const result = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(result.outcome).toBe("resumed-rollback");
    expect(result.done).toBe(false);
    expect(result.deletedFolders).toEqual([]);
    expect(server.deletedPaths).toEqual([]);
    expect(server.sourceRunning).toBe(true);
    expect(server.destRunning).toBe(false);
    expect(server.states.get(MIGRATION_ID)?.status).toBe("rolled-back");
    const savedPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(savedPlan)).toBe("docker");
    expect(gameServerMigrationOf(savedPlan)).toBeUndefined();
  });
});

// =============================================================================================
// 2. `--abort` (`abortGameMigration`)
// =============================================================================================

describe("abortGameMigration (--abort)", () => {
  it("says plainly when no move is recorded and changes nothing", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);
    const beforeYaml = await readFile(deps.paths.files.plan, "utf8");

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: true,
      destRunning: false,
    });
    const github = new FakeMigrationGitHub();

    const result = await abortGameMigration(deps, {
      github,
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    });

    expect(result.outcome).toBe("no-migration");
    expect(result.done).toBe(true);
    expect(result.plans).toEqual([]);
    expect(result.next.join(" ").toLowerCase()).toContain("no game runtime migration");
    expect(server.appliedPlans).toEqual([]);
    expect(server.deletedPaths).toEqual([]);
    expect(github.writes).toEqual([]);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(beforeYaml);
  });

  it("before hold (Native -> Docker waiting for PR): only removes .move.waiting, restores plan, marks aborted, names open PR, never deletes source", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "started");
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: true,
      destRunning: false,
      nativeUnitMasked: false,
      marker: "empty",
      deployedImageDigest: undefined, // PR never merged, so Docker image not built yet!
    });
    server.states.set(
      MIGRATION_ID,
      GameMigrateStateSchema.parse({
        schemaVersion: 1,
        id: MIGRATION_ID,
        app: "valheim",
        environment: "prod",
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        fromRoot: gameMigrateNativeRoot("valheim"),
        toRoot: gameMigrateDockerRoot("valheim", "data"),
        status: "in-progress",
        events: [{ phase: "prepare", at: STARTED_AT, outcome: "ok" }],
      }),
    );

    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", "valheim").map((f) => [f.path, f.content]),
    );
    const openPr: OpenPullRequestInfo = {
      url: "https://github.com/acme/valheim/pull/77",
      number: 77,
      title: "Move valheim deploy files to Docker",
    };

    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "valheim",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        findOpenPullRequest: async () => openPr,
      },
    });

    expect(result.outcome).toBe("aborted");
    expect(result.done).toBe(true);
    expect(result.beforeHold).toBe(true);
    expect(result.openPr?.url).toBe("https://github.com/acme/valheim/pull/77");
    expect(result.next.join("\n")).toContain("https://github.com/acme/valheim/pull/77");
    expect(result.next.join("\n").toLowerCase()).toContain("close");

    // Non-destructive `release` plan only removed `.move.waiting`; native source stayed running and untouched!
    expect(server.marker).toBe("absent");
    expect(server.sourceRunning).toBe(true);
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toHaveLength(1);
    expect(server.appliedPlans[0]?.deleteData).toBeUndefined();
    expect(
      (deps.approvalHandler as ScriptedApprovalHandler).requests[0]?.allowDestroy,
    ).toBeUndefined();
    expect(server.states.get(MIGRATION_ID)?.status).toBe("aborted");

    // `opscrew/plan.yaml` restored back to `from` (`linuxgsm`) with `migration` removed.
    const restoredPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(restoredPlan)).toBe("linuxgsm");
    expect(gameServerMigrationOf(restoredPlan)).toBeUndefined();
  });

  it("after cut-over: reports whether destination world changed since seed BEFORE approval, runs non-destructive release, restores plan, opens PR to restore source deploy files, and names --discard", async () => {
    const secret = plantedSecret();
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });

    let reportedChangedBeforeApproval = false;
    const approvalHandler = new ScriptedApprovalHandler((req) => {
      reportedChangedBeforeApproval =
        req.details.toLowerCase().includes("changed since the seed") ||
        req.details.toLowerCase().includes("world changed");
      return true;
    });
    const deps = await createTestPhaseDeps({
      interactive: true,
      approvalHandler,
    });
    deps.redactor.addLiteral(secret, "game-secret");
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
      destWorldChanged: {
        status: "changed",
        summary:
          "Destination world files changed since the seed (e.g. players played on the new runtime).",
      },
    });
    server.states.set(MIGRATION_ID, makeState(server));

    // Deploy branch currently holds the native destination's files -> abort must open a PR putting Docker's back!
    const nativeBranchFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]),
    );
    const proposals: { plan: DeployPlan; branch: string }[] = [];
    const proposeDeployFiles = async (input: {
      plan: DeployPlan;
      files: readonly { path: string; kind: string; content: string }[];
      branch: string;
    }): Promise<DeployFilesProposal> => {
      proposals.push({ plan: input.plan, branch: input.branch });
      return {
        kind: "proposed",
        branch: input.branch,
        prUrl: "https://github.com/acme/reforger/pull/88",
        merge: "Merge https://github.com/acme/reforger/pull/88",
      };
    };

    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles,
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(reportedChangedBeforeApproval).toBe(true);
    expect(result.outcome).toBe("aborted");
    expect(result.done).toBe(true);
    expect(result.beforeHold).toBe(false);
    expect(result.destinationChanged?.status).toBe("changed");
    expect(result.sourceVerified).toBe(true);
    expect(result.destinationCopyPath).toBe(gameMigrateNativeRoot("reforger"));
    expect(result.backupDir).toBe(gameMigrateDir("reforger", MIGRATION_ID));

    // Non-destructive release: zero deletions, source running again, destination stopped!
    expect(server.deletedPaths).toEqual([]);
    expect(server.sourceRunning).toBe(true);
    expect(server.destRunning).toBe(false);
    expect(server.appliedPlans[0]?.deleteData).toBeUndefined();
    expect(approvalHandler.requests[0]?.allowDestroy).toBeUndefined();
    expect(server.states.get(MIGRATION_ID)?.status).toBe("aborted");

    // Restored `opscrew/plan.yaml` back to Docker without `migration`.
    const restoredPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(restoredPlan)).toBe("docker");
    expect(gameServerMigrationOf(restoredPlan)).toBeUndefined();

    // Opened PR putting source's deploy files back!
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toBeDefined();
    if (proposals[0] !== undefined) {
      expect(gameServerRuntimeOf(proposals[0].plan)).toBe("docker");
    }
    expect(result.proposal?.kind).toBe("proposed");

    // Names destination copy and `--discard`.
    const joinedNext = result.next.join("\n");
    expect(joinedNext).toContain(gameMigrateNativeRoot("reforger"));
    expect(joinedNext).toContain("opscrew game migrate --discard");

    // Privacy & audit checks.
    const abortAudit = deps.audit.entries.find((e) => e.action === "game-migrate:abort");
    expect(abortAudit).toBeDefined();
    expect(abortAudit?.decision).toBe("approved");
    expect(abortAudit?.detail).toContain("outcome=ok");
    const restoredRaw = await readFile(deps.paths.files.plan, "utf8");
    assertNoSensitiveLeaks(
      [
        result,
        deps.reporter.text(),
        approvalHandler.requests,
        deps.audit.entries,
        restoredRaw,
        server.states.get(MIGRATION_ID),
      ],
      secret,
    );
  });

  it("puts back a Docker plan's rcon.commands and its password variable (#666)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const source = withRconCommands(pair.docker);
    expect(pair.native.app.env.map((variable) => variable.name)).not.toContain("RCON_PASSWORD");
    const deps = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const archive = { sha256: ARCHIVE_SHA, bytes: ARCHIVE_BYTES, files: ARCHIVE_FILES };
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      withRecordedMigration(pair.native, source, "cut-over", archive),
    );
    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: source,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));
    const files = makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]);
    const proposed: DeployPlan[] = [];
    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });

    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(Object.fromEntries(files)),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles: async ({ plan, branch }) => {
          proposed.push(plan);
          const prUrl = "https://github.com/acme/reforger/pull/88";
          return { kind: "proposed", branch, prUrl, merge: `Merge ${prUrl}` };
        },
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(result.outcome).toBe("aborted");
    const restored = await readArtifact("plan", deps.paths.files.plan);
    expect(proposed).toHaveLength(1);
    for (const plan of [restored, ...proposed]) {
      expect(plan.gameServer).toEqual(source.gameServer);
      expect(plan.app.env).toEqual(source.app.env);
    }
  });

  it("non-interactive --abort requires --approve <hash> and refuses missing or stale hashes before any change", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    const deps = await createTestPhaseDeps({ interactive: false });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));
    const dockerFiles = Object.fromEntries(
      makeDeployFiles("docker", "valheim").map((f) => [f.path, f.content]),
    );

    const baseOpts: AbortGameMigrationOptions = {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    };

    // Missing hash -> refuses!
    await expect(abortGameMigration(deps, baseOpts)).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    // Stale hash -> refuses!
    await expect(
      abortGameMigration(deps, { ...baseOpts, approveHashes: ["0".repeat(64)] }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.appliedPlans).toEqual([]);
    expect(server.deletedPaths).toEqual([]);
  });

  it("after seed with unchanged world and source deploy files already on branch: reports unchanged before approval and skips unnecessary PR", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });

    let reportedUnchangedBeforeApproval = false;
    const approvalHandler = new ScriptedApprovalHandler((req) => {
      reportedUnchangedBeforeApproval = req.details
        .toLowerCase()
        .includes("no changes were detected");
      return true;
    });
    const deps = await createTestPhaseDeps({ interactive: true, approvalHandler });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
      destWorldChanged: { status: "unchanged" },
    });
    server.states.set(MIGRATION_ID, makeState(server));

    // Branch STILL has Docker (source) deploy files -> no restore PR needed!
    const dockerBranchFiles = Object.fromEntries(
      makeDeployFiles("docker", "reforger").map((f) => [f.path, f.content]),
    );
    let proposeCalled = false;
    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });

    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles: async () => {
          proposeCalled = true;
          return { kind: "merged" };
        },
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(reportedUnchangedBeforeApproval).toBe(true);
    expect(result.outcome).toBe("aborted");
    expect(result.destinationChanged?.status).toBe("unchanged");
    expect(proposeCalled).toBe(false);
    expect(result.proposal).toBeUndefined();
    expect(server.deletedPaths).toEqual([]);
    expect(server.sourceRunning).toBe(true);
  });

  it("resumes an interrupted rollback (release:started) cleanly via --abort", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "started");
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: true,
      nativeUnitMasked: true,
    });
    server.states.set(
      MIGRATION_ID,
      makeState(server, {
        status: "in-progress",
        events: [
          {
            phase: "inspect",
            at: STARTED_AT,
            outcome: "ok",
            detail: `cutover digest=${VERIFIED_IMAGE_DIGEST}`,
          },
          { phase: "hold", at: "2026-12-18T12:01:00.000Z", outcome: "ok" },
          {
            phase: "release",
            at: "2026-12-18T12:05:00.000Z",
            outcome: "started",
            detail: `automatic rollback started digest=${VERIFIED_IMAGE_DIGEST}`,
          },
        ],
      }),
    );

    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", "valheim").map((f) => [f.path, f.content]),
    );
    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("vhserver") }],
    });

    const result = await abortGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(result.outcome).toBe("aborted");
    expect(result.sourceVerified).toBe(true);
    expect(server.sourceRunning).toBe(true);
    expect(server.destRunning).toBe(false);
    expect(server.deletedPaths).toEqual([]);
    expect(server.states.get(MIGRATION_ID)?.status).toBe("aborted");
  });
});

// =============================================================================================
// 3. `--discard` (`discardGameMigration`)
// =============================================================================================

describe("discardGameMigration (--discard)", () => {
  it.each(["in-progress", "cut-over", "purging", "missing"] as const)(
    "refuses when attempt status is %s with zero deletions",
    async (statusCase) => {
      const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
      const deps = await createTestPhaseDeps({ interactive: true });
      await writeArtifact("plan", deps.paths.files.plan, pair.docker);

      const server = new FakeEndGameServer({
        gameId: "armarserver",
        direction: "docker-to-native",
        sourcePlan: pair.docker,
        sourceRunning: true,
        destRunning: false,
      });
      if (statusCase !== "missing") {
        server.states.set(MIGRATION_ID, makeState(server, { status: statusCase }));
      }

      await expect(
        discardGameMigration(deps, {
          remote: dummyRemote,
          hostAddress: SERVER_IPV4,
          services: { host: server.hostApi() },
        }),
      ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(server.deletedPaths).toEqual([]);
      expect(server.appliedPlans).toEqual([]);
    },
  );

  it("refuses if the destination is still running with zero deletions", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.native);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: false,
      destRunning: true, // Docker destination still running!
    });
    server.states.set(MIGRATION_ID, makeState(server, { status: "aborted" }));

    const err = await discardGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message.toLowerCase()).toContain("still running");
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });

  it("enforces Constitution I destroy gate and deletes EXACTLY the aborted attempt's Docker destination + migration folder (never live native source)", async () => {
    const secret = plantedSecret();
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ interactive: false, approvalHandler: handler });
    deps.redactor.addLiteral(secret, "game-secret");
    await writeArtifact("plan", deps.paths.files.plan, pair.native);

    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: true,
      destRunning: false,
      nativeUnitMasked: false,
    });
    server.states.set(MIGRATION_ID, makeState(server, { status: "aborted" }));

    const baseOpts: DiscardGameMigrationOptions = {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    };

    const preview = await discardGameMigration(deps, { ...baseOpts, planOnly: true });
    expect(preview.outcome).toBe("plan-only");
    const hash = preview.plans[0]?.hash ?? "";
    expect(hash).toHaveLength(64);
    expect(server.deletedPaths).toEqual([]);

    // Wrong confirm refuses with zero deletions.
    await expect(
      discardGameMigration(deps, { ...baseOpts, approveHashes: [hash], confirm: "other-app" }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    // Missing approve hash refuses with zero deletions.
    await expect(
      discardGameMigration(deps, { ...baseOpts, confirm: "valheim" }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(server.deletedPaths).toEqual([]);

    // Interactive mode with wrong typed app name refuses with zero deletions!
    const wrongInteractiveHandler = new ScriptedApprovalHandler(() => ({
      approved: true,
      confirmation: "not-valheim",
    }));
    const interactiveDeps = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: wrongInteractiveHandler,
    });
    await writeArtifact("plan", interactiveDeps.paths.files.plan, pair.native);
    await expect(discardGameMigration(interactiveDeps, baseOpts)).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(wrongInteractiveHandler.requests[0]?.allowDestroy).toBe(true);
    expect(wrongInteractiveHandler.requests[0]?.confirmPhrase).toBe("valheim");
    expect(server.deletedPaths).toEqual([]);

    // Valid hash + confirm deletes EXACTLY destination copy + attempt folder (NEVER live native source!).
    const result = await discardGameMigration(deps, {
      ...baseOpts,
      approveHashes: [hash],
      confirm: "valheim",
    });

    expect(result.outcome).toBe("discarded");
    expect(result.done).toBe(true);
    expect(result.migrationId).toBe(MIGRATION_ID);

    const expectedDeleted = [
      gameMigrateDockerRoot("valheim", "data"),
      gameMigrateDir("valheim", MIGRATION_ID),
    ];
    expect(result.deletedFolders.map((f) => f.path)).toEqual(expectedDeleted);
    for (const folder of result.deletedFolders) {
      expect(folder.bytes).toBeGreaterThan(0);
      expect(handler.requests[0]?.details).toContain(folder.path);
    }
    expect(handler.requests[0]?.allowDestroy).toBe(true);
    expect(handler.requests[0]?.confirmPhrase).toBe("valheim");
    expect(server.deletedPaths).toEqual(expectedDeleted);
    expect(server.deletedPaths).not.toContain(gameMigrateNativeRoot("valheim"));
    expect(server.appliedPlans[0]?.deleteData).toBe(true);

    // Audit & privacy checks.
    const discardAudit = deps.audit.entries.find((e) => e.action === "game-migrate:discard");
    expect(discardAudit).toBeDefined();
    expect(discardAudit?.target).toBe(hash);
    expect(discardAudit?.decision).toBe("approved");
    expect(discardAudit?.detail).toContain("outcome=ok");
    assertNoSensitiveLeaks(
      [result, deps.reporter.text(), handler.requests, deps.audit.entries],
      secret,
    );
  });

  it("discards a rolled-back Docker -> native attempt using planGameMigrateDiscard with inspected currentLinuxGsm (never deletes live Docker source)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: true,
      destRunning: false,
      nativeInstalled: true,
      nativeAgentInstalled: true,
    });
    server.states.set(MIGRATION_ID, makeState(server, { status: "rolled-back" }));

    const result = await discardGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    });

    expect(result.outcome).toBe("discarded");
    expect(server.readLinuxGsmCalls.length).toBeGreaterThanOrEqual(1);
    const planSteps = result.plans[0]?.plan.steps ?? [];
    expect(planSteps[0]?.id).toBe("game-migrate");
    expect(planSteps[0]?.params.guardOnly).toBe(true);
    const linuxgsmStep = planSteps.find((s) => s.id === "linuxgsm");
    expect(linuxgsmStep?.params.purgeData).toBe(true);
    const agentStep = planSteps.find((s) => s.id === "game-agent");
    expect(agentStep?.params.keepBounds).toBe(true);

    // Deleted EXACTLY `/srv/gamesrv/reforger` + attempt folder; NEVER `/srv/apps/reforger/game-data/data`!
    expect(server.deletedPaths).toEqual([
      gameMigrateNativeRoot("reforger"),
      gameMigrateDir("reforger", MIGRATION_ID),
    ]);
    expect(server.deletedPaths).not.toContain(gameMigrateDockerRoot("reforger", "data"));
  });

  it("resumes an interrupted rollback (release:started) FIRST before --discard deletes anything", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "started");
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(
      MIGRATION_ID,
      makeState(server, {
        status: "in-progress",
        events: [
          {
            phase: "inspect",
            at: STARTED_AT,
            outcome: "ok",
            detail: `cutover digest=${VERIFIED_IMAGE_DIGEST}`,
          },
          { phase: "hold", at: "2026-12-18T12:01:00.000Z", outcome: "ok" },
          {
            phase: "release",
            at: "2026-12-18T12:05:00.000Z",
            outcome: "started",
            detail: `automatic rollback started digest=${VERIFIED_IMAGE_DIGEST}`,
          },
        ],
      }),
    );

    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const result = await discardGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(result.outcome).toBe("resumed-rollback");
    expect(result.done).toBe(false);
    expect(result.deletedFolders).toEqual([]);
    expect(server.deletedPaths).toEqual([]);
    expect(server.sourceRunning).toBe(true);
    expect(server.destRunning).toBe(false);
    expect(server.states.get(MIGRATION_ID)?.status).toBe("rolled-back");
  });

  it("refuses concurrent runs when migration lock is held across finish, abort, and discard", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
      lockHeld: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    await expect(
      finishGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    await expect(
      abortGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    // Lock held on aborted attempt refuses `--discard` too.
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);
    server.states.set(MIGRATION_ID, makeState(server, { status: "aborted" }));
    await expect(
      discardGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });
});

// =============================================================================================
// 4. PR #479 review hardening (live-data protection, fail-closed checks, before-hold & Case B)
// =============================================================================================

describe("PR #479 review hardening", () => {
  it("Blocking #1a: --discard refuses when target.toRoot matches current plan's live runtime/root", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    // Live plan now runs NATIVE (`/srv/gamesrv/reforger`), matching the aborted attempt's `toRoot`!
    await writeArtifact("plan", deps.paths.files.plan, pair.native);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: false,
    });
    server.states.set(MIGRATION_ID, makeState(server, { status: "aborted" }));

    const err = await discardGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message).toContain("current opscrew/plan.yaml runs");
    expect(server.deletedPaths).toEqual([]);
    expect(server.appliedPlans).toEqual([]);
  });

  it("Blocking #1b: --discard refuses when target.toRoot is referenced by an active/finished state or a newer attempt", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.native);

    // Case 1: another `finished` attempt shares `target.toRoot`.
    const serverFinished = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: true,
      destRunning: false,
    });
    const olderId = "m-20261217-111111";
    const newerId = "m-20261218-222222";
    serverFinished.states.set(
      olderId,
      makeState(serverFinished, {
        id: olderId,
        status: "aborted",
        events: [{ phase: "hold", at: "2026-12-17T10:00:00.000Z", outcome: "ok" }],
      }),
    );
    serverFinished.states.set(
      newerId,
      makeState(serverFinished, {
        id: newerId,
        status: "finished",
        events: [{ phase: "purge-source", at: "2026-12-18T10:00:00.000Z", outcome: "ok" }],
      }),
    );

    await expect(
      discardGameMigration(deps, {
        migrationId: olderId,
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: serverFinished.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(serverFinished.deletedPaths).toEqual([]);

    // Case 2: a newer `aborted` attempt shares `target.toRoot` when targeting the older attempt.
    const serverNewer = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: true,
      destRunning: false,
    });
    serverNewer.states.set(
      olderId,
      makeState(serverNewer, {
        id: olderId,
        status: "aborted",
        events: [{ phase: "hold", at: "2026-12-17T10:00:00.000Z", outcome: "ok" }],
      }),
    );
    serverNewer.states.set(
      newerId,
      makeState(serverNewer, {
        id: newerId,
        status: "aborted",
        events: [{ phase: "hold", at: "2026-12-18T10:00:00.000Z", outcome: "ok" }],
      }),
    );

    const err = await discardGameMigration(deps, {
      migrationId: olderId,
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: serverNewer.hostApi() },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message).toContain("newer migration attempt");
    expect(serverNewer.deletedPaths).toEqual([]);
  });

  it("Blocking #2: refuses empty dockerServices on --finish and --discard, and refuses native gameProcesses === 0 on --finish", async () => {
    // 1. Empty `dockerServices` on `--finish` (Native -> Docker) refuses fail-closed!
    const vhPair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      withRecordedMigration(vhPair.docker, vhPair.native, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: ARCHIVE_BYTES,
        files: ARCHIVE_FILES,
      }),
    );
    const vhServer = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: vhPair.native,
      sourceRunning: false,
      destRunning: true,
    });
    vhServer.states.set(MIGRATION_ID, makeState(vhServer));
    const dockerFiles = Object.fromEntries(
      makeDeployFiles("docker", "valheim").map((f) => [f.path, f.content]),
    );

    await expect(
      finishGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        dockerServices: [],
        services: {
          host: vhServer.hostApi(),
          readBranchSnapshot: async () => makeBranchSnapshot(dockerFiles),
          renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(vhServer.deletedPaths).toEqual([]);

    // 2. Empty `dockerServices` on `--discard` (Native -> Docker aborted) refuses fail-closed!
    await writeArtifact("plan", deps.paths.files.plan, vhPair.native);
    vhServer.destRunning = false;
    vhServer.sourceRunning = true;
    vhServer.states.set(MIGRATION_ID, makeState(vhServer, { status: "aborted" }));
    await expect(
      discardGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        dockerServices: [],
        services: { host: vhServer.hostApi() },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(vhServer.deletedPaths).toEqual([]);

    // 3. Native destination with `activeState === "active"` but `gameProcesses === 0` refuses `--finish`!
    const armarPair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      withRecordedMigration(armarPair.native, armarPair.docker, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: ARCHIVE_BYTES,
        files: ARCHIVE_FILES,
      }),
    );
    const armarServer = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: armarPair.docker,
      sourceRunning: false,
      destRunning: true,
      nativeGameProcesses: 0,
    });
    armarServer.states.set(MIGRATION_ID, makeState(armarServer));
    const nativeFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]),
    );

    const err = await finishGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: armarServer.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    }).catch((e) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message).toContain("gameProcesses: 0");
    expect(armarServer.deletedPaths).toEqual([]);
  });

  it("Blocking #3: measurePaths fails closed on symlink exit 3, non-zero exit, and missing path output", async () => {
    const defaultHost = defaultGameMigrationEndHost("/srv/apps/reforger", "root");
    const paths = [gameMigrateNativeRoot("reforger"), gameMigrateDir("reforger", MIGRATION_ID)];

    // Exit 3 symlink refusal -> throws PHASE_PRECONDITION (never returns 0 B!).
    const symlinkRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({
        exitCode: 3,
        stdout: "",
        stderr:
          "opscrew: Refusing a symbolic link at /srv/gamesrv/reforger while measuring deletion sizes.\n",
      }),
    };
    await expect(defaultHost.measurePaths?.(symlinkRemote, paths)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });

    // Exit 1 command failure -> throws PHASE_PRECONDITION.
    const errRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "du: permission denied\n" }),
    };
    await expect(defaultHost.measurePaths?.(errRemote, paths)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });

    // Exit 0 with missing path in stdout -> throws PHASE_PRECONDITION (never fakes 0 B!).
    const partialRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({
        exitCode: 0,
        stdout: `${paths[0]}\t1024\n`,
        stderr: "",
      }),
    };
    await expect(defaultHost.measurePaths?.(partialRemote, paths)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
  });

  it("Blocking #4: --discard refuses cleanly without fabricating serverScript when plan, saved plans, and image env lack it", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: true,
      destRunning: false,
    });
    server.states.set(MIGRATION_ID, makeState(server, { status: "aborted" }));

    let inspectCalled = false;
    const host = {
      ...server.hostApi(),
      readServerScriptFromImage: async () => undefined,
      inspect: async () => {
        inspectCalled = true;
        return server.inspectResult();
      },
    };

    await expect(
      discardGameMigration(deps, {
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host },
      }),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(inspectCalled).toBe(false);
    expect(server.deletedPaths).toEqual([]);
  });

  it("Blocking #5: --discard with interrupted rollback (release:started) and NO recorded migration refuses pointing to opscrew game migrate without applying", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({ interactive: true });
    // Plan has NO `gameServer.migration` recorded!
    await writeArtifact("plan", deps.paths.files.plan, pair.docker);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(
      MIGRATION_ID,
      makeState(server, {
        status: "in-progress",
        events: [
          {
            phase: "inspect",
            at: STARTED_AT,
            outcome: "ok",
            detail: `cutover digest=${VERIFIED_IMAGE_DIGEST}`,
          },
          { phase: "hold", at: "2026-12-18T12:01:00.000Z", outcome: "ok" },
          {
            phase: "release",
            at: "2026-12-18T12:05:00.000Z",
            outcome: "started",
            detail: `automatic rollback started digest=${VERIFIED_IMAGE_DIGEST}`,
          },
        ],
      }),
    );

    const err = await discardGameMigration(deps, {
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: { host: server.hostApi() },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).hint).toContain("opscrew game migrate");
    expect(server.appliedPlans).toEqual([]);
    expect(server.deletedPaths).toEqual([]);
  });

  it("Should-fix #6: before-hold --abort ignores stale .env digest and degrades gracefully if restoring deploy PR fails", async () => {
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const recordedPlan = withRecordedMigration(pair.docker, pair.native, "started");
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const staleEnvDigest = `sha256:${"e".repeat(64)}`;
    let readEnvCalled = false;
    const server = new FakeEndGameServer({
      gameId: "vhserver",
      direction: "native-to-docker",
      sourcePlan: pair.native,
      sourceRunning: true,
      destRunning: false,
      nativeUnitMasked: false,
      marker: "empty",
      deployedImageDigest: staleEnvDigest,
    });
    server.states.set(
      MIGRATION_ID,
      GameMigrateStateSchema.parse({
        schemaVersion: 1,
        id: MIGRATION_ID,
        app: "valheim",
        environment: "prod",
        fromRuntime: "linuxgsm",
        toRuntime: "docker",
        fromRoot: gameMigrateNativeRoot("valheim"),
        toRoot: gameMigrateDockerRoot("valheim", "data"),
        status: "in-progress",
        events: [{ phase: "prepare", at: STARTED_AT, outcome: "ok" }],
      }),
    );

    const dockerBranchFiles = Object.fromEntries(
      makeDeployFiles("docker", "valheim").map((f) => [f.path, f.content]),
    );
    const host: GameMigrationEndHostApi = {
      ...server.hostApi(),
      readDeployedImageDigest: async () => {
        readEnvCalled = true;
        return staleEnvDigest;
      },
    };

    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "valheim",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host,
        readBranchSnapshot: async () => makeBranchSnapshot(dockerBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        proposeDeployFiles: async () => {
          throw new OpsCrewError("COMMAND_FAILED", "GitHub API temporarily unavailable");
        },
      },
    });

    expect(readEnvCalled).toBe(false);
    expect(result.outcome).toBe("aborted");
    expect(result.beforeHold).toBe(true);
    expect(result.plans[0]?.plan.steps[0]?.params.dockerImageDigest).not.toBe(staleEnvDigest);
    expect(server.marker).toBe("absent");
    expect(deps.reporter.text()).toContain("GitHub API temporarily unavailable");
  });

  it("Should-fix #7: Case B --abort names any still-open destination PR when deploy branch still holds source files", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const recordedPlan = withRecordedMigration(pair.native, pair.docker, "cut-over", {
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    const deps = await createTestPhaseDeps({ interactive: true });
    await writeArtifact("plan", deps.paths.files.plan, recordedPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      sourceRunning: false,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    // Branch still has Docker (source) files, while native PR #99 is still open!
    const dockerBranchFiles = Object.fromEntries(
      makeDeployFiles("docker", "reforger").map((f) => [f.path, f.content]),
    );
    const a2s = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });

    const result = await abortGameMigration(deps, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(dockerBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        findOpenPullRequest: async () => ({
          url: "https://github.com/acme/reforger/pull/99",
          number: 99,
          title: "Switch reforger to native LinuxGSM",
        }),
        createSocket: a2s.createSocket,
        sleep: async () => {},
      },
    });

    expect(result.outcome).toBe("aborted");
    expect(result.openPr?.url).toBe("https://github.com/acme/reforger/pull/99");
    expect(result.next.join("\n")).toContain("https://github.com/acme/reforger/pull/99");
    expect(result.next.join("\n").toLowerCase()).toContain("close");
  });

  it("Should-fix #8: isLockHeld fails closed on non-zero exit, symlink exit 3, or unexpected output", async () => {
    const defaultHost = defaultGameMigrationEndHost("/srv/apps/reforger", "root");

    const errRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({ exitCode: 1, stdout: "", stderr: "sudo: a password is required\n" }),
    };
    await expect(
      defaultHost.isLockHeld?.(errRemote, "reforger", MIGRATION_ID),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    const symlinkRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({
        exitCode: 3,
        stdout: "",
        stderr:
          "opscrew: Refusing a symbolic link at /srv/opscrew/game-migrations/reforger/m-20261218-a1b2c3/lock in the migration lock path.\n",
      }),
    };
    await expect(
      defaultHost.isLockHeld?.(symlinkRemote, "reforger", MIGRATION_ID),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    const garbledRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({ exitCode: 0, stdout: "maybe\n", stderr: "" }),
    };
    await expect(
      defaultHost.isLockHeld?.(garbledRemote, "reforger", MIGRATION_ID),
    ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });

    const heldRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({ exitCode: 0, stdout: "held\n", stderr: "" }),
    };
    expect(await defaultHost.isLockHeld?.(heldRemote, "reforger", MIGRATION_ID)).toBe(true);

    const freeRemote: RemoteExec = {
      host: SERVER_IPV4,
      run: async () => ({ exitCode: 0, stdout: "free\n", stderr: "" }),
    };
    expect(await defaultHost.isLockHeld?.(freeRemote, "reforger", MIGRATION_ID)).toBe(false);
  });

  it("refuses --abort before touching the server on an older-version migration without gameServer.migration.from.workers (issue #632)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    // Simulate a migration recorded by an older OpsCrew version (no `from.workers` field).
    const olderPlan = DeployPlanSchema.parse({
      ...pair.native,
      gameServer: {
        ...pair.native.gameServer,
        runtime: "linuxgsm",
        migration: {
          id: MIGRATION_ID,
          startedAt: STARTED_AT,
          step: "cut-over",
          from: {
            runtime: "docker",
            ...(pair.docker.gameServer?.agent !== undefined
              ? { agent: pair.docker.gameServer.agent }
              : {}),
          },
          archive: { sha256: ARCHIVE_SHA, bytes: 2048, files: 12 },
        },
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, olderPlan);

    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      destRunning: true,
    });
    server.states.set(MIGRATION_ID, makeState(server));

    await expect(
      abortGameMigration(deps, {
        owner: "acme",
        repo: "reforger",
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /earlier version.*from\.workers.*Nothing on the server was changed/i,
      ),
      hint: expect.stringMatching(/processes\.workers.*gameServer\.migration\.from\.workers/i),
    });
    expect(server.appliedPlans).toEqual([]);
  });

  it("--abort restores exact source processes.workers in BOTH directions from migration.from.workers (issue #632)", async () => {
    const agentWorker = {
      name: "agent",
      command: "node /game-agent/agent.mjs",
      source: "user" as const,
      count: 1,
      single: false,
      stopGraceSeconds: 30,
      memoryMb: 128,
      enabled: true,
    };

    // 1. Docker -> native abort restores Docker's `agent` worker!
    const pair1 = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const dockerWithAgent = DeployPlanSchema.parse({
      ...pair1.docker,
      processes: { ...pair1.docker.processes, workers: [agentWorker] },
    });
    const deps1 = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact(
      "plan",
      deps1.paths.files.plan,
      withRecordedMigration(pair1.native, dockerWithAgent, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const server1 = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: dockerWithAgent,
      destRunning: true,
    });
    server1.states.set(MIGRATION_ID, makeState(server1));
    const a2s1 = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const aborted1 = await abortGameMigration(deps1, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server1.hostApi(),
        readBranchSnapshot: async () =>
          makeBranchSnapshot(
            Object.fromEntries(
              makeDeployFiles("docker", "reforger").map((f) => [f.path, f.content]),
            ),
          ),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        createSocket: a2s1.createSocket,
        sleep: async () => {},
      },
    });
    expect(aborted1.outcome).toBe("aborted");
    const restored1 = await readArtifact("plan", deps1.paths.files.plan);
    expect(gameServerRuntimeOf(restored1)).toBe("docker");
    expect(restored1.processes.workers.map((w) => w.name)).toEqual(["agent"]);

    // 2. Native -> Docker abort (where Docker destination added `agent` worker) restores native `workers: []`!
    const pair2 = await designGamePlanPair("armarserver", { direction: "native-to-docker" });
    const dockerDestWithAgent = DeployPlanSchema.parse({
      ...pair2.docker,
      processes: { ...pair2.docker.processes, workers: [agentWorker] },
    });
    const deps2 = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact(
      "plan",
      deps2.paths.files.plan,
      withRecordedMigration(dockerDestWithAgent, pair2.native, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const server2 = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "native-to-docker",
      sourcePlan: pair2.native,
      destRunning: true,
      nativeUnitMasked: true,
    });
    server2.states.set(MIGRATION_ID, makeState(server2));
    const a2s2 = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const aborted2 = await abortGameMigration(deps2, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server2.hostApi(),
        readBranchSnapshot: async () =>
          makeBranchSnapshot(
            Object.fromEntries(
              makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]),
            ),
          ),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        createSocket: a2s2.createSocket,
        sleep: async () => {},
      },
    });
    expect(aborted2.outcome).toBe("aborted");
    const restored2 = await readArtifact("plan", deps2.paths.files.plan);
    expect(gameServerRuntimeOf(restored2)).toBe("linuxgsm");
    expect(restored2.processes.workers).toEqual([]);
  });

  it("--finish records provisionedPlanSha256 only when the source plan was recorded as provisioned (issue #632)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });

    // Case A: Source was NOT recorded as provisioned -> --finish omits provisionedPlanSha256 / provisionedBy.
    const depsUnprov = await createTestPhaseDeps({
      version: "0.2.18",
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const {
      provisionedPlanSha256: _s1,
      provisionedBy: _b1,
      ...unprovDeployment
    } = pair.docker.deployment;
    const unprovSource = DeployPlanSchema.parse({ ...pair.docker, deployment: unprovDeployment });
    const unprovDest = DeployPlanSchema.parse({ ...pair.native, deployment: unprovDeployment });
    await writeArtifact(
      "plan",
      depsUnprov.paths.files.plan,
      withRecordedMigration(unprovDest, unprovSource, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const serverA = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: unprovSource,
      destRunning: true,
    });
    serverA.states.set(MIGRATION_ID, makeState(serverA));
    const nativeBranchFiles = Object.fromEntries(
      makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]),
    );
    const resA = await finishGameMigration(depsUnprov, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      confirm: "reforger",
      services: {
        host: serverA.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    });
    expect(resA.outcome).toBe("finished");
    const finishedA = await readArtifact("plan", depsUnprov.paths.files.plan);
    expect(finishedA.deployment.provisionedPlanSha256).toBeUndefined();
    expect(finishedA.deployment.provisionedBy).toBeUndefined();
    expect(finishedA.deployment.gameRuntime).toBe("linuxgsm");

    // Case B: Source WAS recorded as provisioned (by 0.2.17) -> --finish updates provisionedPlanSha256 keeping provisionedBy.
    const depsProv = await createTestPhaseDeps({
      version: "0.2.18",
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const provSource = DeployPlanSchema.parse({
      ...unprovSource,
      deployment: {
        ...unprovDeployment,
        provisionedPlanSha256: provisionedPlanSha256(unprovSource, "0.2.17"),
        provisionedBy: "0.2.17",
      },
    });
    const provDest = DeployPlanSchema.parse({
      ...unprovDest,
      deployment: provSource.deployment,
    });
    await writeArtifact(
      "plan",
      depsProv.paths.files.plan,
      withRecordedMigration(provDest, provSource, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const serverB = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: provSource,
      destRunning: true,
    });
    serverB.states.set(MIGRATION_ID, makeState(serverB));
    const resB = await finishGameMigration(depsProv, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      confirm: "reforger",
      services: {
        host: serverB.hostApi(),
        readBranchSnapshot: async () => makeBranchSnapshot(nativeBranchFiles),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
      },
    });
    expect(resB.outcome).toBe("finished");
    const finishedB = await readArtifact("plan", depsProv.paths.files.plan);
    expect(finishedB.deployment.provisionedBy).toBe("0.2.17");
    expect(finishedB.deployment.gameRuntime).toBe("linuxgsm");
    expect(asLastProvisioned(finishedB)).toBe(true);
  });

  it("re-review finding 5: --abort refuses BEFORE approval or stopping native when compose.yaml lost game services and no source-compose.yaml exists", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    let approvalsAsked = 0;
    const deps = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => {
        approvalsAsked += 1;
        return true;
      }),
    });
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      withRecordedMigration(pair.native, pair.docker, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const server = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: pair.docker,
      destRunning: true,
      dockerReleaseCompose: {
        ok: false,
        reason:
          "Compose file /srv/apps/reforger/compose.yaml no longer defines Docker source services (app opscrew-game-agent), and no saved copy exists.",
      },
    });
    server.states.set(MIGRATION_ID, makeState(server));

    await expect(
      abortGameMigration(deps, {
        owner: "acme",
        repo: "reforger",
        remote: dummyRemote,
        hostAddress: SERVER_IPV4,
        services: { host: server.hostApi() },
      }),
    ).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /Refusing to abort and stop.*no longer defines Docker source/i,
      ),
    });
    expect(approvalsAsked).toBe(0);
    expect(server.appliedPlans).toEqual([]);
    expect(server.destRunning).toBe(true);

    // Also test defaultGameMigrationEndHost.checkDockerReleaseCompose response parsing directly.
    const defaultHost = defaultGameMigrationEndHost("/srv/apps/reforger", "root");
    const okRes = await defaultHost.checkDockerReleaseCompose?.(
      { host: SERVER_IPV4, run: async () => ({ exitCode: 0, stdout: "OK\n", stderr: "" }) },
      { app: "reforger", id: MIGRATION_ID, dockerServices: ["app", "opscrew-game-agent"] },
    );
    expect(okRes).toEqual({ ok: true });
    const badRes = await defaultHost.checkDockerReleaseCompose?.(
      {
        host: SERVER_IPV4,
        run: async () => ({ exitCode: 0, stdout: "BAD:no saved copy\n", stderr: "" }),
      },
      { app: "reforger", id: MIGRATION_ID, dockerServices: ["app", "opscrew-game-agent"] },
    );
    expect(badRes).toEqual({ ok: false, reason: "no saved copy" });
  });

  it("re-review finding 6 (#621): --abort restores deploy.healthTimeoutSeconds on Docker->native and strips it on native->Docker, updating deployment.gameRuntime", async () => {
    // 1. Docker (healthTimeoutSeconds: 300 + healthCheck: linuxgsm) -> native abort restores
    //    both and sets gameRuntime: "docker".
    const pair1 = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const dockerWithTimeout = DeployPlanSchema.parse({
      ...pair1.docker,
      app: { ...pair1.docker.app, healthCheck: { kind: "linuxgsm", installSeconds: 2400 } },
      deploy: { ...pair1.docker.deploy, healthTimeoutSeconds: 300 },
    });
    const deps1 = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact(
      "plan",
      deps1.paths.files.plan,
      withRecordedMigration(pair1.native, dockerWithTimeout, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const server1 = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "docker-to-native",
      sourcePlan: dockerWithTimeout,
      destRunning: true,
    });
    server1.states.set(MIGRATION_ID, makeState(server1));
    const a2s1 = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const aborted1 = await abortGameMigration(deps1, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server1.hostApi(),
        readBranchSnapshot: async () =>
          makeBranchSnapshot(
            Object.fromEntries(
              makeDeployFiles("docker", "reforger").map((f) => [f.path, f.content]),
            ),
          ),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        createSocket: a2s1.createSocket,
        sleep: async () => {},
      },
    });
    expect(aborted1.outcome).toBe("aborted");
    const restored1 = await readArtifact("plan", deps1.paths.files.plan);
    expect(restored1.deploy.healthTimeoutSeconds).toBe(300);
    expect(restored1.app.healthCheck).toEqual({ kind: "linuxgsm", installSeconds: 2400 });
    expect(restored1.deployment.gameRuntime).toBe("docker");

    // 2. Native (healthCheck: process) -> Docker (healthTimeoutSeconds: 300 + healthCheck: linuxgsm)
    //    abort strips healthTimeoutSeconds, restores process healthCheck, and sets gameRuntime: "linuxgsm".
    const pair2 = await designGamePlanPair("armarserver", { direction: "native-to-docker" });
    const dockerDestWithTimeout = DeployPlanSchema.parse({
      ...pair2.docker,
      app: { ...pair2.docker.app, healthCheck: { kind: "linuxgsm", installSeconds: 2400 } },
      deploy: { ...pair2.docker.deploy, healthTimeoutSeconds: 300 },
    });
    const deps2 = await createTestPhaseDeps({
      interactive: true,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeArtifact(
      "plan",
      deps2.paths.files.plan,
      withRecordedMigration(dockerDestWithTimeout, pair2.native, "cut-over", {
        sha256: ARCHIVE_SHA,
        bytes: 2048,
        files: 12,
      }),
    );
    const server2 = new FakeEndGameServer({
      gameId: "armarserver",
      direction: "native-to-docker",
      sourcePlan: pair2.native,
      destRunning: true,
      nativeUnitMasked: true,
    });
    server2.states.set(MIGRATION_ID, makeState(server2));
    const a2s2 = createFakeA2sSockets({
      answers: [{ reply: gameFixtureA2sReply("armarserver") }],
    });
    const aborted2 = await abortGameMigration(deps2, {
      owner: "acme",
      repo: "reforger",
      remote: dummyRemote,
      hostAddress: SERVER_IPV4,
      services: {
        host: server2.hostApi(),
        readBranchSnapshot: async () =>
          makeBranchSnapshot(
            Object.fromEntries(
              makeDeployFiles("linuxgsm", "reforger").map((f) => [f.path, f.content]),
            ),
          ),
        renderDeployFiles: async (p) => makeDeployFiles(gameServerRuntimeOf(p), p.app.name),
        createSocket: a2s2.createSocket,
        sleep: async () => {},
      },
    });
    expect(aborted2.outcome).toBe("aborted");
    const restored2 = await readArtifact("plan", deps2.paths.files.plan);
    expect(restored2.deploy.healthTimeoutSeconds).toBeUndefined();
    expect(restored2.app.healthCheck).toEqual({ kind: "process" });
    expect(restored2.deployment.gameRuntime).toBe("linuxgsm");
  });
});
