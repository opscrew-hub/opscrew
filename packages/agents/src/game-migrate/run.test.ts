import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ApplyOptions,
  type ApplyResult,
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrationRuntime,
  gameAgentStepScripts,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  gameMigrateStepScripts,
  HostApplyError,
  type HostPlan,
  type HostStepId,
  hostPlanHash,
  JOURNAL_HELPER_STAT,
  JOURNAL_SUDOERS_STAT,
  type LinuxGsmFacts,
  linuxGsmStepScripts,
  linuxGsmUfwComment,
  linuxGsmUnitName,
  linuxGsmUser,
  parseGameMigrateStepParams,
} from "@opscrew/connector-ssh-host";
import type { ApprovalRequest, RemoteExec } from "@opscrew/contracts";
import { generateAgeIdentity, OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  appDir,
  GAME_AGENT_SERVICE,
  gameAgentUploadLines,
  MOVE_COPIED_NOTICE_NO_WEB,
  MOVE_HELD_TEST,
  MOVE_HOLD_SENTINEL,
  MOVE_WAITING,
  renderCompose,
  renderGameAgentBounds,
  renderWorkflowFiles,
  shellQuote,
  switchCommands,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { inEnvironment } from "../promote/__fixtures__/world";
import { linuxGsmPortsOf } from "../provision/linuxgsm";
import type { DeployFilesProposal } from "../retarget/steps";
import { generatedValuesFile } from "../shared/app-secrets";
import {
  createTestPhaseDeps,
  FakeGitHub,
  FakeImageRegistry,
  FakeSecretStore,
  ScriptedApprovalHandler,
  withServerSecrets,
} from "../testing";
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
  buildRollbackHostPlan,
  checkMarkerWorkflow,
  GAME_MIGRATE_MOVE_HOLD_SENTINEL,
  type GameMigrationHostApi,
  isConnectionDroppedError,
  type PinnedBranchSnapshot,
  RemoteTransportError,
  type RunGameMigrationOptions,
  type RunGameMigrationResult,
  runGameMigration,
} from "./run";

/** Test-net RFC 5737 public IPv4 address (joined so no literal IP is scattered). */
const SERVER_IPV4 = [203, 0, 113, 42].join(".");
const VERIFIED_IMAGE_DIGEST = `sha256:${"b".repeat(64)}`;
const PINNED_COMMIT_SHA = "1234567890abcdef1234567890abcdef12345678";
const ARCHIVE_SHA = "c".repeat(64);
const ARCHIVE_BYTES = 512_000;
const ARCHIVE_FILES = 128;

/** Fake password used to assert Constitution IV (never appears in any output, state, record, or audit). */
function plantedSecret(): string {
  return fakeSecret("generic-password");
}

function makeConnectionDropError(stepLabel: string): Error {
  const err = new Error(`SSH connection dropped during ${stepLabel}`) as NodeJS.ErrnoException;
  err.code = "ECONNRESET";
  return err;
}

interface TimelineEntry {
  readonly event: string;
  readonly sourceRunning: boolean;
  readonly destRunning: boolean;
}

interface FaultInjection {
  /** Inject a non-connection failure inside a host step (`<step.id>` or `game-migrate:<phase>`). */
  failAtStep?: string;
  /** Partial failure inside `game-migrate:hold` AFTER recording `hold:started` and stopping source. */
  failMidHold?: boolean;
  /** Custom error thrown at `failAtStep` (for testing timeout vs transport cause classification). */
  failStepError?: (applied: HostStepId[]) => Error;
  /** Inject a connection drop (`ECONNRESET`) inside a host step (once, then cleared for rerun). */
  dropConnectionAtStep?: string;
  /** Inject a connection drop inside rollback step (once, then cleared for rerun). */
  dropConnectionDuringRollbackStep?: string;
  /** Fail deploy workflow with non-success conclusion. */
  failDeployWorkflow?: boolean;
  /** Custom error thrown by deploy workflow (e.g. "timed out waiting for workflow"). */
  deployWorkflowError?: Error;
  /** Drop connection during deploy workflow dispatch (once, then cleared for rerun). */
  dropConnectionAtDeployWorkflow?: boolean;
  /** Drop connection during `waitForDestinationCheck` inspect (persistently until cleared). */
  dropConnectionAtCheck?: boolean;
  /** Drop connection on ONE `waitForDestinationCheck` inspect poll, then succeed normally. */
  dropConnectionAtCheckOnce?: boolean;
  /** Fail `waitForDestinationCheck` (destination answers wrong map -> triggers automatic rollback). */
  failDestinationCheck?: boolean;
  /** Fail the pre-hold A2S baseline probe (`requireA2sBaselineBeforeHold`). */
  failPreHoldBaseline?: boolean;
  /** Hold the migration lock so concurrent runs are refused. */
  lockHeld?: boolean;
}

/**
 * Stateful fake migration server that simulates both Docker and native LinuxGSM runtimes,
 * enforces hash-bound host plans, tracks every start/stop transition (asserting source and
 * destination NEVER run simultaneously), tracks every deleted path (must stay empty on rollback),
 * and supports injecting step failures, connection drops, and lock contention.
 */
class StatefulFakeGameServer {
  readonly fromRuntime: GameMigrationRuntime;
  readonly toRuntime: GameMigrationRuntime;
  readonly appName: string;
  serverScript: string;
  readonly gameId: FixtureGameId;

  sourceRunning = true;
  destRunning = false;
  nativeUnitMasked = false;
  nativeInstalled = false;
  nativeAgentInstalled = false;
  marker: "absent" | "empty" | "copied" = "absent";
  destSeeded = false;
  deployedImageDigest: string | undefined;
  boundsSha256: string | undefined;
  state: GameMigrateState | undefined;
  installedLinuxGsm: {
    linuxgsmSha256?: string;
    unitSha256?: string;
    journalHelperSha256?: string;
    journalSudoersSha256?: string;
    nativeAgentSha256?: string;
  } = {};
  /** The ports ufw allows, one rule per port and protocol as in ufw, and the native game's own. */
  ufwOpen: string[] = [];
  ufwOwn: string[] = [];

  readonly timeline: TimelineEntry[] = [];
  readonly deletedPaths: string[] = [];
  readonly appliedPlans: { hash: string; steps: string[] }[] = [];
  readonly inspectCalls: { phase: string; hasDigest: boolean }[] = [];
  readonly faults: FaultInjection;
  private a2sCallIndex = 0;

  constructor(
    gameId: FixtureGameId,
    direction: "docker-to-native" | "native-to-docker",
    sourcePlan: DeployPlan,
    faults: FaultInjection = {},
  ) {
    this.gameId = gameId;
    this.fromRuntime = direction === "docker-to-native" ? "docker" : "linuxgsm";
    this.toRuntime = direction === "docker-to-native" ? "linuxgsm" : "docker";
    const spec = GAME_FIXTURES[gameId];
    this.appName = spec.appName;
    this.serverScript = spec.serverScript;
    this.faults = { ...faults };
    this.nativeInstalled = this.fromRuntime === "linuxgsm";
    this.nativeAgentInstalled = this.fromRuntime === "linuxgsm";
    this.deployedImageDigest = this.fromRuntime === "docker" ? VERIFIED_IMAGE_DIGEST : undefined;
    const srcBounds = renderGameAgentBounds(sourcePlan);
    this.boundsSha256 = srcBounds ? sha256Hex(srcBounds.content) : undefined;
    this.recordTimeline("init");
  }

  private recordTimeline(event: string): void {
    this.timeline.push({
      event,
      sourceRunning: this.sourceRunning,
      destRunning: this.destRunning,
    });
    if (this.sourceRunning && this.destRunning) {
      throw new Error(
        `INVARIANT VIOLATION (SC-9202): source and destination running simultaneously at "${event}"!`,
      );
    }
  }

  private appendStateEvent(
    id: string,
    phase: GameMigrateState["events"][number]["phase"],
    outcome: GameMigrateState["events"][number]["outcome"],
    updates?: Partial<Pick<GameMigrateState, "status" | "archiveSha256" | "sizes" | "baseline">>,
  ): void {
    const nowIso = "2026-12-20T12:00:00.000Z";
    const fromRoot =
      this.fromRuntime === "docker"
        ? gameMigrateDockerRoot(this.appName, "data")
        : gameMigrateNativeRoot(this.appName);
    const toRoot =
      this.toRuntime === "docker"
        ? gameMigrateDockerRoot(this.appName, "data")
        : gameMigrateNativeRoot(this.appName);
    const base: GameMigrateState = this.state ?? {
      schemaVersion: 1,
      id,
      app: this.appName,
      environment: "prod",
      fromRuntime: this.fromRuntime,
      toRuntime: this.toRuntime,
      fromRoot,
      toRoot,
      status: "in-progress",
      events: [],
    };
    this.state = GameMigrateStateSchema.parse({
      ...base,
      ...updates,
      events: [...base.events, { phase, at: nowIso, outcome }],
    });
  }

  /** Simulates the held deploy running after the Native -> Docker PR is merged. */
  simulateHeldDockerDeploy(): void {
    if (this.marker !== "empty") {
      throw new Error("Held Docker deploy expected empty .move.waiting marker");
    }
    this.deployedImageDigest = VERIFIED_IMAGE_DIGEST;
    // Held deploy creates container without starting it; destRunning MUST stay false.
    this.recordTimeline("held-docker-deploy");
  }

  /** Simulates the post-seed Docker deploy starting the game container when marker === "copied". */
  simulateStartDockerDeploy(): void {
    if (this.marker === "empty") {
      throw new Error("Deploy must NOT start Docker game while marker is empty");
    }
    this.destRunning = true;
    this.recordTimeline("docker-deploy-start-dest");
  }

  makeInspect(): GameMigrateInspectResult {
    const spec = GAME_FIXTURES[this.gameId];
    const nativeUser = linuxGsmUser(this.appName);
    const dir = this.fromRuntime === "docker" ? "docker-to-native" : "native-to-docker";
    const base = makeInspectFixture(this.gameId, dir);

    const dockerRunning =
      (this.fromRuntime === "docker" && this.sourceRunning) ||
      (this.toRuntime === "docker" && this.destRunning);
    const nativeRunning =
      (this.fromRuntime === "linuxgsm" && this.sourceRunning) ||
      (this.toRuntime === "linuxgsm" && this.destRunning);

    const listeners: GameMigrateInspectResult["listeners"][number][] = [];
    if (dockerRunning) {
      for (const p of spec.publicPorts) {
        listeners.push({
          proto: p.protocol,
          address: "0.0.0.0",
          port: p.port,
          process: "docker-proxy",
          owner: "root",
        });
      }
    }
    if (nativeRunning) {
      for (const p of spec.publicPorts) {
        listeners.push({
          proto: p.protocol,
          address: "0.0.0.0",
          port: p.port,
          process: this.serverScript,
          owner: nativeUser,
        });
      }
    }

    const containers: GameMigrateInspectResult["containers"] = dockerRunning
      ? [
          {
            name: `${this.appName}-app-1`,
            service: "app",
            state: "running",
            ports: spec.publicPorts
              .map((p) => `0.0.0.0:${p.port}->${p.port}/${p.protocol}`)
              .join(", "),
            id: "cid-app-1",
            startedAt: "2026-12-20T12:00:00.000000Z",
            restartCount: 0,
          },
          {
            name: `${this.appName}-${GAME_AGENT_SERVICE}-1`,
            service: GAME_AGENT_SERVICE,
            state: "running",
            ports: "",
            id: "cid-agent-1",
            startedAt: "2026-12-20T12:00:00.000000Z",
            restartCount: 0,
          },
        ]
      : [];

    const unit: GameMigrateInspectResult["unit"] = this.nativeInstalled
      ? {
          loadState: this.nativeUnitMasked ? "masked" : "loaded",
          activeState: nativeRunning ? "active" : "inactive",
          subState: nativeRunning ? "exited" : "dead",
          enabled: this.nativeUnitMasked ? "masked" : nativeRunning ? "enabled" : "disabled",
          restarts: 0,
          activeEnterMonotonicUsec: 500_000_000,
          agentActiveState: nativeRunning && this.nativeAgentInstalled ? "active" : "inactive",
          gameProcesses: nativeRunning ? 2 : 0,
        }
      : undefined;

    const destination: GameMigrateInspectResult["destination"] = this.destSeeded
      ? {
          state: "earlier-attempt",
          ...(this.state !== undefined
            ? { earlierAttemptId: this.state.id, earlierAttemptStatus: this.state.status }
            : {}),
        }
      : { state: "absent" };

    return {
      ...base,
      destination,
      listeners,
      unit,
      containers,
      imageEnv:
        this.deployedImageDigest !== undefined
          ? { GAMESERVER: this.serverScript, ...DOCKER_LINUXGSM_ENV_PATHS }
          : {},
    };
  }

  makeLinuxGsmFacts(): LinuxGsmFacts {
    const nativeRunning =
      (this.fromRuntime === "linuxgsm" && this.sourceRunning) ||
      (this.toRuntime === "linuxgsm" && this.destRunning);
    return {
      userPresent: this.nativeInstalled,
      userIds: this.nativeInstalled ? "1001:1001" : undefined,
      homePresent: this.nativeInstalled || (this.toRuntime === "linuxgsm" && this.destSeeded),
      homeStat: this.nativeInstalled ? "1001:1001:750" : undefined,
      tmuxDirPresent: this.nativeInstalled,
      tmuxDirStat: this.nativeInstalled ? "1001:1001:700" : undefined,
      envPresent: false,
      serverScriptPresent: this.nativeInstalled,
      gameFilesPresent:
        this.nativeInstalled && (this.fromRuntime === "linuxgsm" || this.destSeeded),
      unitActive: nativeRunning,
      unitEnabled: this.nativeInstalled && !this.nativeUnitMasked,
      unitFailed: false,
      ...(this.installedLinuxGsm.linuxgsmSha256 !== undefined
        ? { linuxgsmSha256: this.installedLinuxGsm.linuxgsmSha256 }
        : {}),
      ...(this.installedLinuxGsm.unitSha256 !== undefined
        ? { unitSha256: this.installedLinuxGsm.unitSha256 }
        : {}),
      ...(this.installedLinuxGsm.journalHelperSha256 !== undefined
        ? {
            journalHelperSha256: this.installedLinuxGsm.journalHelperSha256,
            journalHelperStat: JOURNAL_HELPER_STAT,
          }
        : {}),
      ...(this.installedLinuxGsm.journalSudoersSha256 !== undefined
        ? {
            journalSudoersSha256: this.installedLinuxGsm.journalSudoersSha256,
            journalSudoersStat: JOURNAL_SUDOERS_STAT,
          }
        : {}),
      nativeAgentPresent: this.nativeAgentInstalled,
      ...(this.installedLinuxGsm.nativeAgentSha256 !== undefined
        ? { nativeAgentSha256: this.installedLinuxGsm.nativeAgentSha256 }
        : {}),
      ufwOpen: [...this.ufwOpen],
      ufwOwn: [...this.ufwOwn],
    };
  }

  /** Creates a fake A2S socket factory reflecting the server's live source/destination running state. */
  createA2sSocketFactory() {
    return createFakeA2sSockets(() => {
      const idx = this.a2sCallIndex++;
      // Allow failing the second baseline probe (right before hold) while letting preview pass.
      if (this.faults.failPreHoldBaseline && idx === 1) {
        return { answers: [{ error: new Error("ECONNREFUSED") }] };
      }
      if (this.destRunning) {
        if (this.faults.failDestinationCheck) {
          return {
            answers: [
              {
                reply: gameFixtureA2sReply(this.gameId, {
                  map: "WrongCorruptedMap",
                  name: DISTINCTIVE_SERVER_NAME,
                }),
              },
            ],
          };
        }
        return {
          answers: [{ reply: gameFixtureA2sReply(this.gameId, { name: DISTINCTIVE_SERVER_NAME }) }],
        };
      }
      if (this.sourceRunning) {
        return {
          answers: [{ reply: gameFixtureA2sReply(this.gameId, { name: DISTINCTIVE_SERVER_NAME }) }],
        };
      }
      return { answers: [{ error: new Error("ECONNREFUSED") }] };
    });
  }

  asHostApi(): GameMigrationHostApi {
    return {
      inspect: async (_remote, params) => {
        this.inspectCalls.push({
          phase: String(params.phase ?? ""),
          hasDigest: typeof params.dockerImageDigest === "string",
        });
        if (this.faults.dropConnectionAtCheckOnce && this.destRunning) {
          this.faults.dropConnectionAtCheckOnce = undefined;
          throw makeConnectionDropError("transient destination check inspect");
        }
        if (this.faults.dropConnectionAtCheck && this.destRunning) {
          throw makeConnectionDropError("destination check inspect");
        }
        return this.makeInspect();
      },
      readState: async () => (this.state ? structuredClone(this.state) : undefined),
      listStates: async () => (this.state ? [structuredClone(this.state)] : []),
      writeState: async (_remote, _app, _id, next) => {
        if (this.faults.lockHeld) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `Another game migration run for ${this.appName} (${next.id}) is already in progress. Wait for it to finish and try again.`,
          );
        }
        this.state = GameMigrateStateSchema.parse(structuredClone(next));
      },
      readLinuxGsm: async () => this.makeLinuxGsmFacts(),
      readGameAgentBoundsSha256: async () => this.boundsSha256,
      readDeployedImageDigest: async () => this.deployedImageDigest,
      isLockHeld: async () => this.faults.lockHeld === true,
      apply: async (_remote, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> => {
        const actualHash = hostPlanHash(plan);
        if (actualHash !== options.approvedHash) {
          throw new OpsCrewError(
            "PLAN_NOT_APPROVED",
            `Host plan hash mismatch: approved ${options.approvedHash}, got ${actualHash}.`,
          );
        }
        if (this.faults.lockHeld) {
          throw new OpsCrewError(
            "PHASE_PRECONDITION",
            `Another game migration run for ${this.appName} is already in progress. Wait for it to finish and try again.`,
          );
        }

        const applied: HostStepId[] = [];
        const isRollbackPlan = plan.steps.some(
          (s) => s.id === "game-migrate" && s.params.phase === "release",
        );

        for (const step of plan.steps) {
          if (step.state !== "change") continue;
          const label =
            step.id === "game-migrate" ? `game-migrate:${String(step.params.phase)}` : step.id;

          if (isRollbackPlan && this.faults.dropConnectionDuringRollbackStep === label) {
            this.faults.dropConnectionDuringRollbackStep = undefined;
            throw makeConnectionDropError(`rollback:${label}`);
          }
          if (!isRollbackPlan && this.faults.dropConnectionAtStep === label) {
            this.faults.dropConnectionAtStep = undefined;
            throw makeConnectionDropError(label);
          }
          if (!isRollbackPlan && this.faults.failAtStep === label) {
            if (this.faults.failStepError !== undefined) {
              throw this.faults.failStepError([...applied]);
            }
            throw new HostApplyError(
              "COMMAND_FAILED",
              `Simulated step failure at ${label} (secret=${plantedSecret()}, host=${SERVER_IPV4}, name=${DISTINCTIVE_SERVER_NAME})`,
              applied,
            );
          }

          if (step.id === "game-migrate") {
            const phase = String(step.params.phase);
            const id = String(step.params.id);
            if (phase === "prepare") {
              this.marker = "empty";
              this.appendStateEvent(id, "prepare", "started");
              this.appendStateEvent(id, "prepare", "ok");
              this.recordTimeline("prepare");
            } else if (phase === "hold") {
              this.appendStateEvent(id, "hold", "started");
              this.sourceRunning = false;
              if (this.fromRuntime === "linuxgsm") {
                this.nativeUnitMasked = true;
              } else {
                this.marker = "empty";
              }
              if (this.faults.failMidHold) {
                this.faults.failMidHold = undefined;
                this.recordTimeline("hold-partial-fail");
                throw new HostApplyError(
                  "COMMAND_FAILED",
                  `Simulated mid-hold failure after stopping source (${SERVER_IPV4}, ${DISTINCTIVE_SERVER_NAME})`,
                  applied,
                );
              }
              this.appendStateEvent(id, "hold", "ok");
              this.recordTimeline("hold");
            } else if (phase === "backup") {
              this.appendStateEvent(id, "backup", "started");
              this.appendStateEvent(id, "backup", "ok", {
                archiveSha256: ARCHIVE_SHA,
                sizes: {
                  carriedBytes: ARCHIVE_BYTES,
                  carriedFiles: ARCHIVE_FILES,
                  archiveBytes: ARCHIVE_BYTES,
                },
              });
              this.recordTimeline("backup");
            } else if (phase === "seed-docker") {
              this.appendStateEvent(id, "seed-docker", "started");
              this.destSeeded = true;
              this.marker = "copied";
              this.appendStateEvent(id, "seed-docker", "ok");
              this.recordTimeline("seed-docker");
            } else if (phase === "settle") {
              this.appendStateEvent(id, "settle", "started");
              this.marker = "absent";
              this.appendStateEvent(id, "settle", "ok");
              this.recordTimeline("settle");
            } else if (phase === "release") {
              this.appendStateEvent(id, "release", "started");
              if (this.fromRuntime === "linuxgsm") {
                this.marker = "empty";
                this.destRunning = false;
                this.recordTimeline("release-stop-docker-dest");
                this.nativeUnitMasked = false;
                this.sourceRunning = true;
                this.recordTimeline("release-start-native-source");
              } else {
                if (this.destRunning) {
                  throw new HostApplyError(
                    "COMMAND_FAILED",
                    "Native destination still running during release",
                    applied,
                  );
                }
                this.marker = "absent";
                this.sourceRunning = true;
                this.recordTimeline("release-start-docker-source");
              }
              this.appendStateEvent(id, "release", "ok");
            }
          } else if (step.id === "linuxgsm") {
            if (step.params.remove === true) {
              if (step.params.purgeData === true) {
                this.deletedPaths.push(gameMigrateNativeRoot(this.appName));
              }
              // Its own rules go, but those of the ports it keeps, which ufw relabels in place.
              const keep = String(step.params.retainPorts ?? "").split(" ");
              this.ufwOpen = this.ufwOpen.filter(
                (rule) => !this.ufwOwn.includes(rule) || keep.includes(rule),
              );
              this.ufwOwn = [];
              this.destRunning = false;
              this.nativeInstalled = false;
              this.recordTimeline("linuxgsm-remove-stop-dest");
            } else {
              expect(step.params.seedFrom).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
              // A port ufw already allows keeps its rule; the others get the game's own comment.
              const wanted = String(step.params.ufwPublicPorts ?? "")
                .split(" ")
                .filter((rule) => rule !== "" && !this.ufwOpen.includes(rule));
              this.ufwOpen.push(...wanted);
              this.ufwOwn.push(...wanted);
              this.destSeeded = true;
              this.nativeInstalled = true;
              this.destRunning = true;
              this.installedLinuxGsm = {
                ...this.installedLinuxGsm,
                linuxgsmSha256: String(step.params.linuxgsmSha256),
                unitSha256: String(step.params.unitSha256),
                journalHelperSha256: String(step.params.journalHelperSha256),
                journalSudoersSha256: String(step.params.journalSudoersSha256),
              };
              this.recordTimeline("linuxgsm-install-start-dest");
            }
          } else if (step.id === "game-agent") {
            if (step.params.native === true && step.params.remove === true) {
              this.nativeAgentInstalled = false;
              this.installedLinuxGsm.nativeAgentSha256 = undefined;
              this.recordTimeline("native-game-agent-remove");
            } else if (step.params.native === true) {
              this.nativeAgentInstalled = true;
              this.boundsSha256 = String(step.params.boundsSha256 ?? this.boundsSha256);
              if (typeof step.params.installationSha256 === "string") {
                this.installedLinuxGsm.nativeAgentSha256 = step.params.installationSha256;
              }
              this.recordTimeline("native-game-agent-install");
            } else {
              this.boundsSha256 = String(step.params.boundsSha256 ?? this.boundsSha256);
              this.recordTimeline("game-agent-bounds");
            }
          }
          applied.push(step.id);
        }

        this.appliedPlans.push({ hash: actualHash, steps: applied });
        return { applied, skipped: [] };
      },
    };
  }
}

const FAKE_REMOTE: RemoteExec = {
  host: SERVER_IPV4,
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

const DOCKER_WORKFLOW_WITH_SENTINEL = [
  "name: Deploy",
  "on: [push, workflow_dispatch]",
  "jobs:",
  "  deploy:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: |",
  `          ${GAME_MIGRATE_MOVE_HOLD_SENTINEL}`,
  `          if [ "$MODE" = deploy ] && [ -f ${MOVE_WAITING} ] && [ "$(cat ${MOVE_WAITING})" != copied ]; then`,
  "            docker compose up --no-start --no-deps app",
  "            exit 0",
  "          fi",
  "          docker compose up -d --no-deps --remove-orphans app",
].join("\n");

const DOCKER_WORKFLOW_OLD_NO_SENTINEL = [
  "name: Deploy",
  "on: [push, workflow_dispatch]",
  "jobs:",
  "  deploy:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: |",
  `          if [ "\${2:-}" = rollback ] && [ -f ${MOVE_WAITING} ]; then exit 1; fi`,
  "          docker compose up -d --no-deps --remove-orphans app",
].join("\n");

const NATIVE_LINUXGSM_WORKFLOW = [
  "name: Check LinuxGSM",
  "on: [push, workflow_dispatch]",
  "jobs:",
  "  deploy:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: systemctl is-active --quiet opscrew-gamesrv-valheim.service",
].join("\n");

interface HarnessOptions {
  readonly gameId: FixtureGameId;
  readonly direction: "docker-to-native" | "native-to-docker";
  readonly interactive?: boolean;
  readonly workflowOnBranch?: string;
  readonly faults?: FaultInjection;
  /** Changes both designed plans the same way, such as RCON for their agents. */
  readonly both?: (plan: DeployPlan) => DeployPlan;
  /** Changes the designed source plan. */
  readonly source?: (plan: DeployPlan) => DeployPlan;
  /** Changes the designed destination plan, such as its LinuxGSM ports. */
  readonly destination?: (plan: DeployPlan) => DeployPlan;
}

async function createRunHarness(opts: HarnessOptions) {
  const pair = await designGamePlanPair(opts.gameId, { direction: opts.direction });
  const both = opts.both ?? ((plan: DeployPlan) => plan);
  const baseSource = both(opts.direction === "docker-to-native" ? pair.docker : pair.native);
  const source = opts.source?.(baseSource) ?? baseSource;
  const designed = both(opts.direction === "docker-to-native" ? pair.native : pair.docker);
  const destination = opts.destination?.(designed) ?? designed;

  let approveDecision: (req: ApprovalRequest) => boolean = () => true;
  const approvalRequests: ApprovalRequest[] = [];
  const approvalHandler = new ScriptedApprovalHandler((req) => {
    approvalRequests.push(req);
    return approveDecision(req);
  });
  const deps = await createTestPhaseDeps({
    interactive: opts.interactive ?? true,
    approvalHandler,
    clock: { now: () => new Date("2026-12-20T12:00:00.000Z") },
  });
  await writeFile(
    join(deps.paths.root, "Dockerfile"),
    `FROM gameservermanagers/gameserver:${GAME_FIXTURES[opts.gameId].imageTag}\n`,
    "utf8",
  );
  await writeArtifact("plan", deps.paths.files.plan, destination);

  const github = new FakeMigrationGitHub();
  github.setPlan(source.cicd.branch, "opscrew/plan.yaml", source);

  const branchFiles = new Map<string, string>();
  const defaultWorkflow =
    opts.workflowOnBranch ??
    (opts.direction === "docker-to-native"
      ? DOCKER_WORKFLOW_WITH_SENTINEL
      : NATIVE_LINUXGSM_WORKFLOW);
  branchFiles.set(source.cicd.workflowPath, defaultWorkflow);

  const server = new StatefulFakeGameServer(opts.gameId, opts.direction, source, opts.faults);
  const a2s = server.createA2sSocketFactory();

  let nowMs = Date.parse("2026-12-20T12:00:00.000Z");
  const proposedPrs: { planRuntime: string; filePaths: string[]; branch: string }[] = [];
  const dispatchedDeploys: { digest: string; runtime: string }[] = [];

  const buildOptions = (
    overrides: Partial<RunGameMigrationOptions> = {},
  ): RunGameMigrationOptions => {
    const { services: overrideServices, ...restOverrides } = overrides;
    return {
      github,
      owner: "acme",
      repo: "gameserver",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      randomBytes: () => new Uint8Array([0x1a, 0x2b, 0x3c]),
      ...restOverrides,
      services: {
        host: server.asHostApi(),
        createSocket: a2s.createSocket,
        a2sDeadlineMs: 50,
        now: () => nowMs,
        sleep: async (ms: number) => {
          nowMs += ms;
        },
        readBranchSnapshot: async (): Promise<PinnedBranchSnapshot> => ({
          commitSha: PINNED_COMMIT_SHA,
          read: async (path) => branchFiles.get(path),
        }),
        renderDeployFiles: async (plan) => {
          const isNative = gameServerRuntimeOf(plan) === "linuxgsm";
          return [
            {
              path: plan.cicd.workflowPath,
              kind: "workflow",
              content: isNative ? NATIVE_LINUXGSM_WORKFLOW : DOCKER_WORKFLOW_WITH_SENTINEL,
            },
            ...(isNative
              ? []
              : [
                  {
                    path: "opscrew/runtime/compose.yaml",
                    kind: "runtime" as const,
                    content: renderCompose(plan).content,
                  },
                ]),
          ];
        },
        proposeDeployFiles: async ({ plan, files, branch }): Promise<DeployFilesProposal> => {
          const isNative = gameServerRuntimeOf(plan) === "linuxgsm";
          // Check if branch already matches rendered workflow
          const wf = files.find((f) => f.kind === "workflow");
          if (wf && branchFiles.get(wf.path) === wf.content) {
            return { kind: "merged" };
          }
          proposedPrs.push({
            planRuntime: isNative ? "linuxgsm" : "docker",
            filePaths: files.map((f) => f.path),
            branch,
          });
          const prUrl = `https://github.com/acme/gameserver/pull/${proposedPrs.length + 10}`;
          return { kind: "proposed", branch, prUrl, merge: `Merge ${prUrl}` };
        },
        runDeployWorkflow: async ({ plan, digest }) => {
          if (server.faults.dropConnectionAtDeployWorkflow) {
            server.faults.dropConnectionAtDeployWorkflow = undefined;
            throw makeConnectionDropError("deploy-workflow");
          }
          dispatchedDeploys.push({ digest, runtime: gameServerRuntimeOf(plan) });
          if (server.faults.deployWorkflowError !== undefined) {
            throw server.faults.deployWorkflowError;
          }
          if (server.faults.failDeployWorkflow) {
            throw new OpsCrewError(
              "COMMAND_FAILED",
              `The deploy workflow did not succeed (failure): https://github.com/acme/gameserver/actions/runs/99.`,
            );
          }
          server.simulateStartDockerDeploy();
        },
        ...overrideServices,
      },
    };
  };

  /** Simulates merging the Native -> Docker PR and running the held Docker deploy. */
  const mergeDockerPrAndRunHeldDeploy = () => {
    branchFiles.set(destination.cicd.workflowPath, DOCKER_WORKFLOW_WITH_SENTINEL);
    branchFiles.set("opscrew/runtime/compose.yaml", renderCompose(destination).content);
    server.simulateHeldDockerDeploy();
  };

  /** Verifies Constitution IV / SC-9207: zero fake secret, server IP, or server name anywhere. */
  const assertNoLeaks = async (result?: RunGameMigrationResult | Error) => {
    const planText = await readFile(deps.paths.files.plan, "utf8");
    const blobs = [
      deps.reporter.text(),
      planText,
      JSON.stringify(deps.audit.entries),
      JSON.stringify(deps.approvals),
      JSON.stringify(server.state ?? {}),
      result instanceof Error
        ? `${result.message}\n${result instanceof OpsCrewError ? (result.hint ?? "") : ""}`
        : JSON.stringify(result ?? {}),
    ].join("\n");
    expect(blobs).not.toContain(plantedSecret());
    expect(blobs).not.toContain(SERVER_IPV4);
    expect(blobs).not.toContain(DISTINCTIVE_SERVER_NAME);
  };

  return {
    deps,
    source,
    destination,
    github,
    branchFiles,
    server,
    proposedPrs,
    dispatchedDeploys,
    approvalRequests,
    buildOptions,
    mergeDockerPrAndRunHeldDeploy,
    assertNoLeaks,
    setApproveDecision: (fn: (req: ApprovalRequest) => boolean) => {
      approveDecision = fn;
    },
    advanceClock: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("T9211: marker workflow check (Core Lead tightened markerWorkflowStop)", () => {
  it("passes on a LinuxGSM workflow (no docker compose) and records pinned commit SHA", async () => {
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker" });
    const res = await checkMarkerWorkflow({
      deps: h.deps,
      plan: h.destination,
      branch: h.source.cicd.branch,
      snapshot: {
        commitSha: PINNED_COMMIT_SHA,
        read: async (p) =>
          p === h.source.cicd.workflowPath ? NATIVE_LINUXGSM_WORKFLOW : undefined,
      },
    });
    expect(res).toEqual({ ok: true, mode: "linuxgsm", commitSha: PINNED_COMMIT_SHA });
    expect(
      h.deps.audit.entries.some(
        (e) =>
          e.action === "game-migrate:marker-workflow-check" &&
          e.target === PINNED_COMMIT_SHA &&
          e.decision === "allow",
      ),
    ).toBe(true);
  });

  it("passes on a Docker workflow WITH `# opscrew:move-hold v1` sentinel and records pinned commit SHA", async () => {
    const h = await createRunHarness({ gameId: "armarserver", direction: "docker-to-native" });
    const res = await checkMarkerWorkflow({
      deps: h.deps,
      plan: h.source,
      branch: h.source.cicd.branch,
      snapshot: {
        commitSha: PINNED_COMMIT_SHA,
        read: async (p) =>
          p === h.source.cicd.workflowPath ? DOCKER_WORKFLOW_WITH_SENTINEL : undefined,
      },
    });
    expect(res).toEqual({ ok: true, mode: "docker-hold", commitSha: PINNED_COMMIT_SHA });
  });

  it("stops BEFORE any server touch on an old Docker workflow WITHOUT `# opscrew:move-hold v1` (proposes update PR for Docker -> native)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      workflowOnBranch: DOCKER_WORKFLOW_OLD_NO_SENTINEL,
    });
    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("marker-workflow-stop");
    expect(result.done).toBe(false);
    expect(result.workflowCommitSha).toBe(PINNED_COMMIT_SHA);
    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.server.marker).toBe("absent");
    expect(h.proposedPrs).toHaveLength(1);
    expect(result.next.join(" ")).toContain("Merge");
    await h.assertNoLeaks(result);
  });

  it("fails closed BEFORE any server touch when workflow is unreadable, missing, or unparseable YAML", async () => {
    for (const [label, content] of [
      ["missing", undefined],
      ["unparseable", "jobs: [unclosed: {yaml"],
    ] as const) {
      const h = await createRunHarness({
        gameId: "vhserver",
        direction: "native-to-docker",
      });
      if (content === undefined) {
        h.branchFiles.delete(h.source.cicd.workflowPath);
      } else {
        h.branchFiles.set(h.source.cicd.workflowPath, content);
      }
      await expect(runGameMigration(h.deps, h.buildOptions()), `case: ${label}`).rejects.toThrow(
        OpsCrewError,
      );
      expect(h.server.appliedPlans).toHaveLength(0);
      expect(h.server.marker).toBe("absent");
    }
  });
});

describe("T9211: Accept #1 — Native to Docker, first run", () => {
  it("settles whose keys the recovery copy goes to before any work", async () => {
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker" });
    await writeFile(
      join(h.deps.paths.root, "opscrew/.sops.yaml"),
      `creation_rules:\n  - path_regex: 'secrets\\.sops\\.json$'\n    age: ${generateAgeIdentity().recipient}\n`,
    );
    const deps = { ...h.deps, interactive: false };
    await expect(runGameMigration(deps, h.buildOptions())).rejects.toThrow(
      "opscrew/.sops.yaml in this repository names the age key",
    );
    expect(h.server.marker).toBe("absent");
    expect(h.server.appliedPlans).toHaveLength(0);
  });

  it("stops before any work when the server's Docker is 29.4.2 (#653)", async () => {
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker" });
    const remote = {
      host: "server",
      run: async () => ({ exitCode: 0, stdout: "29.4.2\n", stderr: "" }),
    };
    await expect(runGameMigration(h.deps, h.buildOptions({ remote }))).rejects.toThrow(
      /Docker 29\.4\.2.*Nothing was changed/s,
    );
    expect(h.server.appliedPlans).toHaveLength(0);
  });

  it("applies prepare (without dockerImageDigest), saves started record, opens Docker PR, and stops with 'merge it, then run again'", async () => {
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker" });
    const result = await runGameMigration(h.deps, h.buildOptions());

    expect(result.outcome).toBe("pr-pending");
    expect(result.step).toBe("started");
    expect(result.done).toBe(false);
    expect(result.migrationId).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
    expect(result.workflowCommitSha).toBe(PINNED_COMMIT_SHA);
    expect(result.plans).toHaveLength(1);
    expect(result.plans[0]?.role).toBe("prepare");
    // Core Lead ruling: dockerImageDigest MUST be omitted on prepare (never a zero-digest placeholder),
    // and the generated step MUST validate through ssh-host's real parseGameMigrateStepParams & gameMigrateStepScripts.
    const prepareStep = result.plans[0]?.plan.steps[0];
    expect(prepareStep?.id).toBe("game-migrate");
    expect(prepareStep?.params.phase).toBe("prepare");
    expect(prepareStep?.params.dockerImageDigest).toBeUndefined();
    expect(prepareStep !== undefined && "dockerImageDigest" in prepareStep.params).toBe(false);
    if (prepareStep === undefined) throw new Error("Expected prepare step");
    const parsedPrepare = parseGameMigrateStepParams(prepareStep.params);
    expect("dockerImageDigest" in parsedPrepare).toBe(false);
    expect(parsedPrepare.phase).toBe("prepare");
    const prepareScripts = gameMigrateStepScripts(prepareStep);
    expect(prepareScripts.apply).toContain("# opscrew-host: game-migrate.prepare.apply");

    // Server marker written, native source still running untouched.
    expect(h.server.marker).toBe("empty");
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    expect(h.server.appliedPlans).toHaveLength(1);

    // Working copy plan saved with gameServer.migration at step: "started".
    const saved = await readArtifact("plan", h.deps.paths.files.plan);
    const mig = gameServerMigrationOf(saved);
    expect(mig).toBeDefined();
    expect(mig?.id).toBe(result.migrationId);
    expect(mig?.step).toBe("started");
    expect(mig?.from.runtime).toBe("linuxgsm");
    expect(mig?.archive).toBeUndefined();

    // PR opened with Docker files and reply says "merge it, then run again".
    expect(h.proposedPrs).toHaveLength(1);
    expect(h.proposedPrs[0]?.planRuntime).toBe("docker");
    expect(result.next.join(" ").toLowerCase()).toContain("merge");
    expect(result.next.join(" ").toLowerCase()).toContain("run");
    expect(result.next.join(" ").toLowerCase()).toContain("again");

    await h.assertNoLeaks(result);
  });
});

describe("T9211: Accept #2 — While the marker holds (rendered start script & Compose file)", () => {
  it("Docker Compose mounts game-data in app & game-agent, rendered start script holds all of them when .move.waiting is empty, and game-agent upload skips worldDir while held", async () => {
    expect(GAME_MIGRATE_MOVE_HOLD_SENTINEL).toBe(MOVE_HOLD_SENTINEL);
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const dockerPlan = pair.docker;
    const compose = renderCompose(dockerPlan).content;
    // Verify which services mount ./game-data/data in the rendered Compose file.
    expect(compose).toContain("./game-data/data:/data");
    expect(compose).toContain("./game-data/data:/game-data");

    const startLines = switchCommands(dockerPlan, []);
    const startScript = startLines.join("\n");
    const holdIdx = startScript.indexOf(GAME_MIGRATE_MOVE_HOLD_SENTINEL);
    const noStartIdx = startScript.indexOf("docker compose up --no-start --no-deps app");
    const firstUpDIdx = startScript.indexOf("docker compose up -d");
    const agentUpIdx = startScript.indexOf(GAME_AGENT_SERVICE);

    expect(holdIdx).toBeGreaterThanOrEqual(0);
    expect(noStartIdx).toBeGreaterThan(holdIdx);
    // The hold block exits 0 BEFORE any `docker compose up -d` (for app OR game-agent).
    const holdBlock = startScript.slice(holdIdx, firstUpDIdx);
    expect(holdBlock).toContain("exit 0");
    expect(holdBlock).not.toContain("docker compose up -d");
    expect(firstUpDIdx).toBeGreaterThan(noStartIdx);
    if (agentUpIdx >= 0) {
      expect(agentUpIdx).toBeGreaterThan(noStartIdx);
    }
    // No-web game server uses MOVE_COPIED_NOTICE_NO_WEB (never claims "its domain still leads").
    expect(startScript).toContain(shellQuote(MOVE_COPIED_NOTICE_NO_WEB));
    expect(startScript).not.toContain("its domain still leads");

    // Game-agent upload step skips creating game-data/<dataDir>/<worldDir> while MOVE_HELD_TEST holds,
    // so game-data/data stays empty for `seed-docker`.
    const worldDir = GAME_FIXTURES.vhserver.dockerWorldDir;
    const uploadCmds = gameAgentUploadLines(dockerPlan, appDir(dockerPlan), (cmd) => cmd).join(
      "\n",
    );
    const heldMkdirPattern = `if ${MOVE_HELD_TEST}; then mkdir -p `;
    const heldMkdirIdx = uploadCmds.indexOf(heldMkdirPattern);
    expect(heldMkdirIdx).toBeGreaterThanOrEqual(0);
    const elseIdx = uploadCmds.indexOf("; else mkdir -p ", heldMkdirIdx);
    expect(elseIdx).toBeGreaterThan(heldMkdirIdx);
    const heldMkdirBranch = uploadCmds.slice(heldMkdirIdx, elseIdx);
    expect(heldMkdirBranch).toContain("game-data/data");
    expect(heldMkdirBranch).not.toContain(`game-data/data/${worldDir}`);
    const unheldMkdirBranch = uploadCmds.slice(elseIdx, uploadCmds.indexOf("; fi", elseIdx));
    expect(unheldMkdirBranch).toContain(`game-data/data/${worldDir}`);

    // Real rendered Docker workflow passes checkMarkerWorkflow as "docker-hold".
    const ctx = {
      opscrewVersion: "0.0.0-test",
      github: { owner: "acme", repo: "gameserver" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForGameMigrate092",
    };
    const dockerFiles = renderWorkflowFiles(dockerPlan, ctx);
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker" });
    const dockerMap = new Map(dockerFiles.map((f) => [f.path, f.content]));
    const checkedDocker = await checkMarkerWorkflow({
      deps: h.deps,
      plan: dockerPlan,
      branch: dockerPlan.cicd.branch,
      snapshot: { commitSha: PINNED_COMMIT_SHA, read: async (p) => dockerMap.get(p) },
    });
    expect(checkedDocker).toEqual({
      ok: true,
      mode: "docker-hold",
      commitSha: PINNED_COMMIT_SHA,
    });
  });

  it("during Docker to native, a deploy of either runtime's rendered workflow never starts the Docker game while marker holds", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const ctx = {
      opscrewVersion: "0.0.0-test",
      github: { owner: "acme", repo: "gameserver" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForGameMigrate092",
    };

    // 1. Rendered Docker workflow holds at .move.waiting sentinel before any `docker compose up -d`.
    const dockerFiles = renderWorkflowFiles(pair.docker, ctx);
    // The start script is in the workflow, or in a file of its own when it is too long for it.
    const starting = dockerFiles.filter((f) => f.content.includes(GAME_MIGRATE_MOVE_HOLD_SENTINEL));
    expect(starting).toHaveLength(1);
    const startText = starting[0]?.content ?? "";
    const holdIdx = startText.indexOf(GAME_MIGRATE_MOVE_HOLD_SENTINEL);
    const upDIdx = startText.indexOf("docker compose up -d");
    expect(upDIdx).toBeGreaterThan(holdIdx);
    expect(startText.slice(holdIdx, upDIdx)).toContain("exit 0");

    // 2. Rendered native LinuxGSM workflow contains NO `docker compose up` for the game at all.
    const nativeFiles = renderWorkflowFiles(pair.native, ctx);
    const nativeCombined = nativeFiles.map((f) => f.content).join("\n");
    expect(nativeCombined).not.toContain("docker compose");
    expect(nativeCombined).toContain(linuxGsmUnitName(pair.native.app.name));

    // 3. Real rendered workflows pass checkMarkerWorkflow with expected modes.
    const h = await createRunHarness({ gameId: "armarserver", direction: "docker-to-native" });
    const nativeMap = new Map(nativeFiles.map((f) => [f.path, f.content]));
    const checkedNative = await checkMarkerWorkflow({
      deps: h.deps,
      plan: pair.native,
      branch: pair.native.cicd.branch,
      snapshot: { commitSha: PINNED_COMMIT_SHA, read: async (p) => nativeMap.get(p) },
    });
    expect(checkedNative).toEqual({
      ok: true,
      mode: "linuxgsm",
      commitSha: PINNED_COMMIT_SHA,
    });
  });
});

function planAt<T>(plans: readonly T[], index: number): T {
  const entry = plans[index];
  if (entry === undefined) {
    throw new Error(`Expected plan at index ${index}, got length ${plans.length}`);
  }
  return entry;
}

describe("T9211: Accept #3 — Cutover run (both directions, multi-plan hashes, non-interactive approvals, pre-hold baseline)", () => {
  it("Docker to native: lists cutover + rollback plans with hashes, requires each --approve non-interactively, checks baseline before hold, cuts over, and opens native PR after check", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      interactive: false,
    });

    // 1. --plan-only lists both plans with hashes and mutates nothing.
    const preview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
    expect(preview.outcome).toBe("plan-only");
    expect(preview.plans.map((p) => p.role)).toEqual(["cutover", "rollback"]);
    const cutoverPlan = planAt(preview.plans, 0);
    const rollbackPlan = planAt(preview.plans, 1);
    const cutoverHash = cutoverPlan.hash;
    const rollbackHash = rollbackPlan.hash;
    expect(cutoverHash).toMatch(/^[0-9a-f]{64}$/);
    expect(rollbackHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cutoverPlan.plan.steps.map((s) => s.id)).toEqual([
      "game-migrate",
      "game-migrate",
      "linuxgsm",
      "game-agent",
    ]);
    // Every generated `game-migrate` step validates through ssh-host's real schema & script renderer.
    for (const entry of preview.plans) {
      for (const step of entry.plan.steps) {
        if (step.id === "game-migrate") {
          expect(parseGameMigrateStepParams(step.params).dockerImageDigest).toBe(
            VERIFIED_IMAGE_DIGEST,
          );
          expect(gameMigrateStepScripts(step).apply).toContain("# opscrew-host: game-migrate.");
        }
      }
    }
    expect(h.server.appliedPlans).toHaveLength(0);

    // 2. Non-interactive with only cutover hash (missing rollback hash) refuses BEFORE any server change!
    await expect(
      runGameMigration(h.deps, h.buildOptions({ approveHashes: [cutoverHash] })),
    ).rejects.toThrow(/approve/i);
    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.proposedPrs).toHaveLength(0);

    // 3. Non-interactive with BOTH hashes executes cutover, checks destination, records cut-over + archive, opens native PR AFTER check.
    h.setApproveDecision((req) => [cutoverHash, rollbackHash].includes(req.planHash ?? ""));

    const result = await runGameMigration(
      h.deps,
      h.buildOptions({ approveHashes: [cutoverHash, rollbackHash] }),
    );
    expect(result.outcome).toBe("cut-over");
    expect(result.step).toBe("cut-over");
    expect(result.done).toBe(true);
    expect(result.archive).toEqual({
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    expect(h.server.sourceRunning).toBe(false);
    expect(h.server.destRunning).toBe(true);
    expect(h.server.state?.status).toBe("cut-over");

    // Record on disk says cut-over with archive.
    const saved = await readArtifact("plan", h.deps.paths.files.plan);
    expect(gameServerMigrationOf(saved)).toMatchObject({
      id: result.migrationId,
      step: "cut-over",
      archive: { sha256: ARCHIVE_SHA, bytes: ARCHIVE_BYTES, files: ARCHIVE_FILES },
    });

    // Native PR opened AFTER check passed.
    expect(h.proposedPrs).toHaveLength(1);
    expect(h.proposedPrs[0]?.planRuntime).toBe("linuxgsm");
    await h.assertNoLeaks(result);
  });

  it("Native to Docker: lists cutover + settle + rollback plans with hashes, requires ALL 3 --approve hashes non-interactively, dispatches deploy, checks destination, settles, and saves cut-over", async () => {
    const h = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
      interactive: true,
    });
    // First run: prepare + PR.
    const first = await runGameMigration(h.deps, h.buildOptions());
    expect(first.outcome).toBe("pr-pending");

    // User merges PR -> held deploy pulls image (dest stays stopped).
    h.mergeDockerPrAndRunHeldDeploy();
    expect(h.server.destRunning).toBe(false);
    expect(h.server.sourceRunning).toBe(true);

    // Switch to non-interactive for second run (cutover).
    h.deps.interactive = false;
    const planPreview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
    expect(planPreview.plans.map((p) => p.role)).toEqual(["cutover", "settle", "rollback"]);
    const cutover = planAt(planPreview.plans, 0);
    const settle = planAt(planPreview.plans, 1);
    const rollback = planAt(planPreview.plans, 2);
    expect(
      cutover.plan.steps.map((s) => (s.id === "game-migrate" ? s.params.phase : s.id)),
    ).toEqual(["hold", "backup", "seed-docker", "game-agent"]);
    for (const entry of planPreview.plans) {
      for (const step of entry.plan.steps) {
        if (step.id === "game-migrate") {
          expect(parseGameMigrateStepParams(step.params).dockerImageDigest).toBe(
            VERIFIED_IMAGE_DIGEST,
          );
          expect(gameMigrateStepScripts(step).apply).toContain("# opscrew-host: game-migrate.");
        }
      }
    }

    // Missing settle hash -> refused before any server change.
    await expect(
      runGameMigration(h.deps, h.buildOptions({ approveHashes: [cutover.hash, rollback.hash] })),
    ).rejects.toThrow(/approve/i);
    expect(h.server.appliedPlans).toHaveLength(1); // Only first run's prepare!

    // Supply all 3 hashes -> cutover -> deploy workflow -> check -> settle!
    const all3 = [cutover.hash, settle.hash, rollback.hash];
    h.setApproveDecision((req) => all3.includes(req.planHash ?? ""));

    const result = await runGameMigration(h.deps, h.buildOptions({ approveHashes: all3 }));
    expect(result.outcome).toBe("cut-over");
    expect(result.step).toBe("cut-over");
    expect(result.done).toBe(true);
    expect(result.archive).toEqual({
      sha256: ARCHIVE_SHA,
      bytes: ARCHIVE_BYTES,
      files: ARCHIVE_FILES,
    });
    expect(h.dispatchedDeploys).toEqual([{ digest: VERIFIED_IMAGE_DIGEST, runtime: "docker" }]);
    expect(h.server.marker).toBe("absent");
    expect(h.server.sourceRunning).toBe(false);
    expect(h.server.destRunning).toBe(true);
    expect(h.server.state?.status).toBe("cut-over");

    const saved = await readArtifact("plan", h.deps.paths.files.plan);
    expect(gameServerMigrationOf(saved)?.step).toBe("cut-over");
    await h.assertNoLeaks(result);
  });

  it("refuses before hold with zero server changes if pre-hold A2S baseline fails", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: { failPreHoldBaseline: true },
    });
    await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow(OpsCrewError);
    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
  });
});

describe("T9211: Accept #4 & #5 — Automatic rollback on every failure after hold (never two at once, zero deletions)", () => {
  for (const failCase of [
    { label: "backup failure", faults: { failAtStep: "game-migrate:backup" } },
    { label: "linuxgsm failure", faults: { failAtStep: "linuxgsm" } },
    { label: "game-agent failure", faults: { failAtStep: "game-agent" } },
    { label: "failed destination check", faults: { failDestinationCheck: true } },
  ]) {
    it(`Docker -> native rolls back automatically on ${failCase.label}`, async () => {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        faults: failCase.faults,
      });

      const result = await runGameMigration(h.deps, h.buildOptions());
      expect(result.outcome).toBe("rolled-back");
      expect(result.step).toBe("rolled-back");
      expect(result.done).toBe(false);
      expect(result.sourceVerified).toBe(true);

      // Source runs again, destination stopped with ports free, ZERO deletions!
      expect(h.server.sourceRunning).toBe(true);
      expect(h.server.destRunning).toBe(false);
      expect(h.server.deletedPaths).toEqual([]);
      expect(h.server.state?.status).toBe("rolled-back");

      // Plan record went back to source runtime with no migration record.
      const saved = await readArtifact("plan", h.deps.paths.files.plan);
      expect(gameServerRuntimeOf(saved)).toBe("docker");
      expect(gameServerMigrationOf(saved)).toBeUndefined();

      // Reply names destination copy and --discard.
      const reply = [result.failureReason ?? "", ...result.next].join("\n");
      expect(reply).toContain(gameMigrateNativeRoot(h.source.app.name));
      expect(reply).toContain("--discard");

      // Never two at once across the entire timeline!
      expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
      await h.assertNoLeaks(result);
    });
  }

  for (const failCase of [
    { label: "backup failure", faults: { failAtStep: "game-migrate:backup" } },
    { label: "seed-docker failure", faults: { failAtStep: "game-migrate:seed-docker" } },
    { label: "game-agent failure", faults: { failAtStep: "game-agent" } },
    { label: "deploy workflow failure", faults: { failDeployWorkflow: true } },
    { label: "failed destination check", faults: { failDestinationCheck: true } },
    { label: "settle failure", faults: { failAtStep: "game-migrate:settle" } },
  ]) {
    it(`Native -> Docker rolls back automatically on ${failCase.label}`, async () => {
      const h = await createRunHarness({
        gameId: "vhserver",
        direction: "native-to-docker",
      });
      const first = await runGameMigration(h.deps, h.buildOptions());
      expect(first.outcome).toBe("pr-pending");
      h.mergeDockerPrAndRunHeldDeploy();

      Object.assign(h.server.faults, failCase.faults);
      const result = await runGameMigration(h.deps, h.buildOptions());

      expect(result.outcome).toBe("rolled-back");
      expect(result.step).toBe("rolled-back");
      expect(result.done).toBe(false);
      expect(result.sourceVerified).toBe(true);

      // Source runs again, destination stopped, ZERO deletions, state says rolled-back!
      expect(h.server.sourceRunning).toBe(true);
      expect(h.server.destRunning).toBe(false);
      expect(h.server.deletedPaths).toEqual([]);
      expect(h.server.state?.status).toBe("rolled-back");

      // Plan record restored back to native source runtime.
      const saved = await readArtifact("plan", h.deps.paths.files.plan);
      expect(gameServerRuntimeOf(saved)).toBe("linuxgsm");
      expect(gameServerMigrationOf(saved)).toBeUndefined();

      const reply = [result.failureReason ?? "", ...result.next].join("\n");
      expect(reply).toContain(gameMigrateDockerRoot(h.source.app.name, "data"));
      expect(reply).toContain("--discard");

      // Never two at once across the entire timeline!
      expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
      await h.assertNoLeaks(result);
    });
  }
});

describe("T9211: Accept #6 — Interruption & retry at every step (SC-9204)", () => {
  for (const dropStep of [
    "game-migrate:hold",
    "game-migrate:backup",
    "linuxgsm",
    "game-agent",
    "check",
  ] as const) {
    it(`Docker -> native interrupted at ${dropStep}, then rerun, ends identically to uninterrupted run with fresh hashes`, async () => {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        faults:
          dropStep === "check"
            ? { dropConnectionAtCheck: true }
            : { dropConnectionAtStep: dropStep },
      });

      // Capture initial hashes before run 1.
      const initialPreview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
      const initialCutoverHash = planAt(initialPreview.plans, 0).hash;

      // Run 1 drops connection at dropStep (does NOT roll back!).
      await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow();
      h.server.faults.dropConnectionAtCheck = undefined;
      expect(h.server.state?.status).not.toBe("rolled-back");

      // If at least one step finished before the drop, rerun MUST produce a new hash and reject old --approve hash!
      if (dropStep !== "game-migrate:hold") {
        h.deps.interactive = false;
        const rerunPreview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
        const rerunCutover = planAt(rerunPreview.plans, 0);
        const rerunRollback = planAt(rerunPreview.plans, 1);
        expect(rerunCutover.plan.steps.some((s) => s.state === "in-place")).toBe(true);
        expect(rerunCutover.hash).not.toBe(initialCutoverHash);

        // Old hash MUST NOT apply!
        await expect(
          runGameMigration(
            h.deps,
            h.buildOptions({ approveHashes: [initialCutoverHash, rerunRollback.hash] }),
          ),
        ).rejects.toThrow(/approve/i);
        h.deps.interactive = true;
      }

      // Run 2 resumes and completes identically to uninterrupted run!
      const final = await runGameMigration(h.deps, h.buildOptions());
      expect(final.outcome).toBe("cut-over");
      expect(final.step).toBe("cut-over");
      expect(final.archive).toEqual({
        sha256: ARCHIVE_SHA,
        bytes: ARCHIVE_BYTES,
        files: ARCHIVE_FILES,
      });
      expect(h.server.sourceRunning).toBe(false);
      expect(h.server.destRunning).toBe(true);
      expect(h.server.state?.status).toBe("cut-over");
      expect(h.proposedPrs).toHaveLength(1);
      expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
    });
  }

  for (const dropStep of [
    "game-migrate:hold",
    "game-migrate:backup",
    "game-migrate:seed-docker",
    "game-agent",
    "deploy-workflow",
    "check",
    "game-migrate:settle",
  ] as const) {
    it(`Native -> Docker interrupted at ${dropStep}, then rerun, ends identically to uninterrupted run with fresh hashes`, async () => {
      const h = await createRunHarness({
        gameId: "vhserver",
        direction: "native-to-docker",
      });
      expect((await runGameMigration(h.deps, h.buildOptions())).outcome).toBe("pr-pending");
      h.mergeDockerPrAndRunHeldDeploy();

      const initialPreview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
      const initialCutoverHash = planAt(initialPreview.plans, 0).hash;

      if (dropStep === "deploy-workflow") {
        h.server.faults.dropConnectionAtDeployWorkflow = true;
      } else if (dropStep === "check") {
        h.server.faults.dropConnectionAtCheck = true;
      } else {
        h.server.faults.dropConnectionAtStep = dropStep;
      }

      await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow();
      h.server.faults.dropConnectionAtCheck = undefined;
      expect(h.server.state?.status).not.toBe("rolled-back");

      if (dropStep !== "game-migrate:hold") {
        h.deps.interactive = false;
        const rerunPreview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
        const rerunCutover = planAt(rerunPreview.plans, 0);
        expect(rerunCutover.plan.steps.some((s) => s.state === "in-place")).toBe(true);
        expect(rerunCutover.hash).not.toBe(initialCutoverHash);

        // Old hash MUST NOT apply!
        const staleHashes = [initialCutoverHash, ...rerunPreview.plans.slice(1).map((p) => p.hash)];
        await expect(
          runGameMigration(h.deps, h.buildOptions({ approveHashes: staleHashes })),
        ).rejects.toThrow(/approve/i);
        h.deps.interactive = true;
      }

      const final = await runGameMigration(h.deps, h.buildOptions());
      expect(final.outcome).toBe("cut-over");
      expect(final.step).toBe("cut-over");
      expect(final.archive).toEqual({
        sha256: ARCHIVE_SHA,
        bytes: ARCHIVE_BYTES,
        files: ARCHIVE_FILES,
      });
      expect(h.server.marker).toBe("absent");
      expect(h.server.sourceRunning).toBe(false);
      expect(h.server.destRunning).toBe(true);
      expect(h.server.state?.status).toBe("cut-over");
      expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
    });
  }

  it("an interrupted rollback resumes and finishes FIRST before anything else", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: {
        failDestinationCheck: true,
        dropConnectionDuringRollbackStep: "game-migrate:release",
      },
    });

    // Run 1 fails destination check, starts rollback, then drops connection inside release!
    await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow();
    expect(h.server.state?.events.some((e) => e.phase === "release")).toBe(true);
    expect(h.server.state?.status).toBe("in-progress");

    // Run 2 sees the interrupted rollback and MUST finish rolling back FIRST (never retries cutover).
    const appliedBefore = h.server.appliedPlans.length;
    const resumed = await runGameMigration(h.deps, h.buildOptions());
    expect(resumed.outcome).toBe("rolled-back");
    expect(resumed.step).toBe("rolled-back");
    expect(resumed.sourceVerified).toBe(true);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    expect(h.server.deletedPaths).toEqual([]);
    expect(h.server.state?.status).toBe("rolled-back");
    // Only the rollback plan was applied on resume (no cutover steps!).
    const resumeApplied = h.server.appliedPlans.slice(appliedBefore);
    expect(resumeApplied).toHaveLength(1);
    expect(resumeApplied[0]?.steps).toContain("game-migrate");
    expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
    await h.assertNoLeaks(resumed);
  });
});

describe("T9211: Accept #7 & #8 — Concurrent lock & Audit/Secrets invariants", () => {
  it("stops with a plain-English message when the migration lock is held, without mutating or rolling back", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: { lockHeld: true },
    });
    const err = await runGameMigration(h.deps, h.buildOptions()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpsCrewError);
    expect((err as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((err as OpsCrewError).message.toLowerCase()).toContain("already in progress");
    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    await h.assertNoLeaks(err as Error);
  });

  it("records ONLY step ids, SHA-256 hash, and outcome in applied-plan audit entries, with zero secret/IP/server-name leaks", async () => {
    const h = await createRunHarness({ gameId: "armarserver", direction: "docker-to-native" });
    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("cut-over");

    const hostApplyAudits = h.deps.audit.entries.filter(
      (e) => e.kind === "remote-exec" && e.action.startsWith("game-migrate:"),
    );
    expect(hostApplyAudits.length).toBeGreaterThanOrEqual(1);
    for (const entry of hostApplyAudits) {
      expect(entry.target).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.detail).toMatch(/^steps=[a-z0-9,:-]+ outcome=(ok|failed|interrupted)$/);
      expect(entry.detail).not.toContain(SERVER_IPV4);
      expect(entry.detail).not.toContain(DISTINCTIVE_SERVER_NAME);
      expect(entry.detail).not.toContain(plantedSecret());
    }
    await h.assertNoLeaks(result);
  });
});

describe("T9211: Review hardening — Blocking #1-#7 & Non-blocking #1-#5", () => {
  it("Blocking #1: isConnectionDroppedError matches ONLY real transport errors, never step/workflow timeouts", () => {
    // Real socket codes and RemoteTransportError match.
    for (const code of [
      "ECONNRESET",
      "EPIPE",
      "ECONNREFUSED",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ECONNABORTED",
    ]) {
      const err = Object.assign(new Error("socket failed"), { code });
      expect(isConnectionDroppedError(err), `plain ${code}`).toBe(true);
      expect(
        isConnectionDroppedError(
          new HostApplyError("COMMAND_FAILED", "lost link", [], { cause: err }),
        ),
        `HostApplyError cause ${code}`,
      ).toBe(true);
    }
    expect(isConnectionDroppedError(new RemoteTransportError("transport broken"))).toBe(true);
    expect(
      isConnectionDroppedError(
        new HostApplyError("COMMAND_FAILED", "lost link", [], {
          cause: new RemoteTransportError("transport broken"),
        }),
      ),
    ).toBe(true);

    // ETIMEDOUT matches ONLY non-HostApplyError transport failures, NEVER HostApplyError.
    const etimedout = Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(isConnectionDroppedError(etimedout)).toBe(true);
    expect(
      isConnectionDroppedError(
        new HostApplyError("COMMAND_FAILED", "step timed out", ["game-migrate"], {
          cause: etimedout,
        }),
      ),
    ).toBe(false);

    // Message strings without transport codes NEVER match!
    expect(
      isConnectionDroppedError(
        new OpsCrewError("COMMAND_FAILED", "timed out waiting for workflow"),
      ),
    ).toBe(false);
    expect(
      isConnectionDroppedError(
        new HostApplyError("COMMAND_FAILED", "ssh connection timed out during step", [
          "game-migrate",
        ]),
      ),
    ).toBe(false);
  });

  it("Blocking #1a: Native -> Docker deploy workflow rejecting with 'timed out waiting for workflow' rolls back automatically", async () => {
    const h = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
      faults: {
        deployWorkflowError: new OpsCrewError(
          "COMMAND_FAILED",
          "Running the deploy workflow failed: timed out waiting for workflow run 42.",
        ),
      },
    });
    expect((await runGameMigration(h.deps, h.buildOptions())).outcome).toBe("pr-pending");
    h.mergeDockerPrAndRunHeldDeploy();

    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("rolled-back");
    expect(result.sourceVerified).toBe(true);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    expect(h.server.deletedPaths).toEqual([]);
    await h.assertNoLeaks(result);
  });

  it("Blocking #1b: HostApplyError whose step timed out rolls back automatically (never treated as dropped link)", async () => {
    const etimedout = Object.assign(new Error("command timed out"), { code: "ETIMEDOUT" });
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: {
        failAtStep: "game-migrate:backup",
        failStepError: (applied) =>
          new HostApplyError(
            "COMMAND_FAILED",
            "OpsCrew stopped while backing up: step timed out after 300s (ssh connection idle).",
            applied,
            { cause: etimedout },
          ),
      },
    });

    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("rolled-back");
    expect(result.sourceVerified).toBe(true);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    expect(h.server.deletedPaths).toEqual([]);
    await h.assertNoLeaks(result);
  });

  it("Blocking #2: non-interactive run with approveHashes: undefined ALWAYS refuses before any server change and NEVER calls approvals.request", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      interactive: false,
    });
    expect(h.approvalRequests).toHaveLength(0);

    await expect(
      runGameMigration(h.deps, h.buildOptions({ approveHashes: undefined })),
    ).rejects.toThrow(/missing --approve/i);

    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.approvalRequests).toHaveLength(0);
    expect(h.server.sourceRunning).toBe(true);
  });

  it("Blocking #3: Portainer, legacy docker-compose, docker stack, and unrecognized workflows without sentinel stop via marker-workflow-stop before any server touch", async () => {
    const workflows: [string, string][] = [
      [
        "portainer",
        [
          "name: Deploy Portainer",
          "on: [push]",
          "jobs:",
          "  deploy:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: curl -fsSL https://portainer.local/api/stacks/1?endpointId=1",
        ].join("\n"),
      ],
      [
        "legacy-docker-compose",
        [
          "name: Deploy",
          "on: [push]",
          "jobs:",
          "  deploy:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: docker-compose up -d app",
        ].join("\n"),
      ],
      [
        "docker-stack",
        [
          "name: Deploy",
          "on: [push]",
          "jobs:",
          "  deploy:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: docker stack deploy -c compose.yaml reforger",
        ].join("\n"),
      ],
      [
        "unrecognized-custom",
        [
          "name: Custom Deploy",
          "on: [push]",
          "jobs:",
          "  deploy:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: ./scripts/custom-start.sh",
        ].join("\n"),
      ],
    ];

    for (const [label, wf] of workflows) {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        workflowOnBranch: wf,
      });
      const res = await runGameMigration(h.deps, h.buildOptions());
      expect(res.outcome, `workflow=${label}`).toBe("marker-workflow-stop");
      expect(res.workflowCommitSha, `workflow=${label}`).toBe(PINNED_COMMIT_SHA);
      expect(h.server.appliedPlans, `workflow=${label}`).toHaveLength(0);
      expect(h.server.sourceRunning, `workflow=${label}`).toBe(true);
    }
  });

  it("Blocking #4: §3b rolled-back state checks verifySourceAfterRollback and missing resolvedAddress honestly (never claims verified when down)", async () => {
    // Case A: server already recorded `rolled-back`, but source is NOT running -> sourceVerified: false, plan NOT restored.
    const h1 = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
    });
    const migrationId = "m-20261220-1a2b3c";
    await writeArtifact("plan", h1.deps.paths.files.plan, {
      ...h1.destination,
      gameServer: {
        ...h1.destination.gameServer,
        runtime: "linuxgsm",
        migration: {
          id: migrationId,
          startedAt: "2026-12-20T12:00:00.000Z",
          step: "started",
          from: {
            runtime: "docker",
            ...(h1.source.gameServer?.agent !== undefined
              ? { agent: h1.source.gameServer.agent }
              : {}),
          },
        },
      },
    });
    h1.server.sourceRunning = false;
    h1.server.destRunning = false;
    h1.server.state = GameMigrateStateSchema.parse({
      schemaVersion: 1,
      id: migrationId,
      app: h1.destination.app.name,
      environment: "prod",
      fromRuntime: "docker",
      toRuntime: "linuxgsm",
      fromRoot: gameMigrateDockerRoot(h1.destination.app.name, "data"),
      toRoot: gameMigrateNativeRoot(h1.destination.app.name),
      status: "rolled-back",
      events: [{ phase: "release", at: "2026-12-20T12:00:00.000Z", outcome: "ok" }],
      baseline: {
        map: GAME_FIXTURES.armarserver.a2s.map,
        folder: GAME_FIXTURES.armarserver.a2s.folder,
        game: GAME_FIXTURES.armarserver.a2s.game,
        maxPlayers: GAME_FIXTURES.armarserver.a2s.maxPlayers,
      },
    });

    const unverified = await runGameMigration(h1.deps, h1.buildOptions());
    expect(unverified.outcome).toBe("rolled-back");
    expect(unverified.sourceVerified).toBe(false);
    expect(unverified.next.join(" ").toLowerCase()).not.toContain("is running again");
    // plan.yaml MUST NOT be prematurely restored while source is unverified.
    const planAfter = await readArtifact("plan", h1.deps.paths.files.plan);
    expect(gameServerMigrationOf(planAfter)?.id).toBe(migrationId);

    // Case B: missing resolvedAddress -> refuses with PHASE_PRECONDITION (never claims sourceVerified: true).
    const optsMissingAddr = h1.buildOptions({ hostAddress: undefined });
    await expect(runGameMigration(h1.deps, optsMissingAddr)).rejects.toThrow(
      /public IPv4 address/i,
    );
  });

  it("Blocking #5: missing githubApi (Docker destination) and missing resolvedAddress refuse BEFORE approvePlansUpFront with zero server changes", async () => {
    // 5a: Native -> Docker cutover without githubApi and without injected runDeployWorkflow -> refuses BEFORE approvals!
    const hDocker = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
    });
    expect((await runGameMigration(hDocker.deps, hDocker.buildOptions())).outcome).toBe(
      "pr-pending",
    );
    hDocker.mergeDockerPrAndRunHeldDeploy();
    const approvalsBefore = hDocker.approvalRequests.length;
    const appliedBefore = hDocker.server.appliedPlans.length;

    const baseOpts = hDocker.buildOptions();
    const errMissingApi = await runGameMigration(hDocker.deps, {
      ...baseOpts,
      services: {
        ...baseOpts.services,
        runDeployWorkflow: undefined,
        githubApi: undefined,
      },
    }).catch((e: unknown) => e);
    expect(errMissingApi).toBeInstanceOf(OpsCrewError);
    expect((errMissingApi as OpsCrewError).code).toBe("CREDENTIALS_MISSING");
    expect((errMissingApi as OpsCrewError).message).toContain("Nothing on the server was changed.");
    expect(hDocker.approvalRequests.length).toBe(approvalsBefore);
    expect(hDocker.server.appliedPlans.length).toBe(appliedBefore);

    // 5b: Resuming post-hold cutover without resolvedAddress -> refuses BEFORE approvals!
    const hAddr = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: { dropConnectionAtStep: "game-migrate:backup" },
    });
    await expect(runGameMigration(hAddr.deps, hAddr.buildOptions())).rejects.toThrow();
    const addrApprovalsBefore = hAddr.approvalRequests.length;
    const addrAppliedBefore = hAddr.server.appliedPlans.length;

    const errMissingAddr = await runGameMigration(
      hAddr.deps,
      hAddr.buildOptions({ hostAddress: undefined }),
    ).catch((e: unknown) => e);
    expect(errMissingAddr).toBeInstanceOf(OpsCrewError);
    expect((errMissingAddr as OpsCrewError).message).toContain(
      "Nothing on the server was changed.",
    );
    expect(hAddr.approvalRequests.length).toBe(addrApprovalsBefore);
    expect(hAddr.server.appliedPlans.length).toBe(addrAppliedBefore);
  });

  it("starts the Docker destination of an environment that takes only promotions with its image's tag, and stops before any approval when GitHub doesn't show its build", async () => {
    const both = (plan: DeployPlan) =>
      DeployPlanSchema.parse({
        ...plan,
        environment: {
          ...plan.environment,
          deploySource: { from: "promote", source: "staging" },
        },
      });
    const h = await createRunHarness({ gameId: "vhserver", direction: "native-to-docker", both });
    await writeArtifact(
      "plan",
      environmentPaths(h.deps.paths, "staging").files.plan,
      inEnvironment(h.destination, "staging", { deploySource: { from: "main" } }),
    );
    expect((await runGameMigration(h.deps, h.buildOptions())).outcome).toBe("pr-pending");
    h.mergeDockerPrAndRunHeldDeploy();

    const registry = new FakeImageRegistry();
    const commit = "1".repeat(40);
    const runs: { ref: string; inputs?: Record<string, string> | undefined }[] = [];
    const base = h.buildOptions();
    const options: RunGameMigrationOptions = {
      ...base,
      services: {
        ...base.services,
        runDeployWorkflow: undefined,
        githubApi: {
          getRepoVariable: async () => undefined,
          taggedDigest: async (_owner, _image, tag) => registry.tags.get(tag),
          imageFacts: async (_owner, _image, digest) => registry.facts.get(digest),
          workflowRun: async (_owner, _repo, id) => registry.runs.get(id),
          dispatchWorkflow: async (_owner, _repo, _file, ref, inputs) => {
            runs.push({ ref, inputs });
            return { runId: 99, url: "https://github.com/acme/gameserver/actions/runs/99" };
          },
          waitForWorkflowRun: async () => {
            h.server.simulateStartDockerDeploy();
            return {
              id: 99,
              conclusion: "success",
              htmlUrl: "https://github.com/acme/gameserver/actions/runs/99",
            };
          },
        },
      },
    };
    const asked = h.approvalRequests.length;
    const applied = h.server.appliedPlans.length;
    const error = await runGameMigration(h.deps, options).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect((error as OpsCrewError).message).toContain("Nothing was changed.");
    expect(h.approvalRequests).toHaveLength(asked);
    expect(h.server.appliedPlans).toHaveLength(applied);

    registry.build(VERIFIED_IMAGE_DIGEST, { runId: 501, commit, repository: "acme/gameserver" });
    expect((await runGameMigration(h.deps, options)).outcome).toBe("cut-over");
    expect(runs).toEqual([
      { ref: "main", inputs: { digest: VERIFIED_IMAGE_DIGEST, tag: `${commit}-staging` } },
    ]);
  });

  it("Blocking #6: pre-approved Docker -> native rollback has ZERO destroy-class steps, is no-op-safe before LinuxGSM install, and applies exact pre-approved rollback hash on failure at hold, backup, linuxgsm(seedFrom), and destination check", async () => {
    // 6a: Inspect real rollback plan & ssh-host scripts directly.
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const rollbackEntry = buildRollbackHostPlan({
      source: pair.docker,
      destination: pair.native,
      baseParams: {
        app: pair.docker.app.name,
        environment: "prod",
        id: "m-20261220-1a2b3c",
        fromRuntime: "docker",
        toRuntime: "linuxgsm",
        fromRoot: gameMigrateDockerRoot(pair.docker.app.name, "data"),
        toRoot: gameMigrateNativeRoot(pair.docker.app.name),
        serverScript: "armarserver",
        dockerImageDigest: VERIFIED_IMAGE_DIGEST,
        dockerServices: ["app", "opscrew-game-agent"],
        carried: "serverfiles",
        publicPorts: "2001/udp 17777/udp",
      },
      forPreApproval: true,
    });
    expect(rollbackEntry.plan.purpose).toBe("setup");
    for (const step of rollbackEntry.plan.steps) {
      expect(step.params.purgeData).not.toBe(true);
      expect(step.params.deleteData).not.toBe(true);
      if (step.id === "linuxgsm") {
        const scripts = linuxGsmStepScripts(step);
        // Check returns state=in-place when LinuxGSM wasn't installed yet, and PURGE_DATA=0.
        expect(scripts.check).toContain("echo state=in-place");
        expect(scripts.apply).toContain("PURGE_DATA='0'");
      } else if (step.id === "game-agent") {
        if (step.params.native === true) {
          expect(step.params).toEqual({
            native: true,
            app: pair.docker.app.name,
            remove: true,
            keepBounds: true,
          });
        } else {
          const scripts = gameAgentStepScripts(step);
          expect(scripts.check).toContain("state=in-place");
        }
      } else if (step.id === "game-migrate") {
        const scripts = gameMigrateStepScripts(step);
        expect(scripts.apply).toContain("# opscrew-host: game-migrate.release.apply");
      }
    }

    // 6b: Docker -> native applies exact pre-approved rollback hash (with allowDestroy: false!)
    // on failure at EACH of: hold (partial), backup, linuxgsm(seedFrom), and destination check.
    const cases: [string, FaultInjection][] = [
      ["hold", { failMidHold: true }],
      ["backup", { failAtStep: "game-migrate:backup" }],
      ["linuxgsm(seedFrom)", { failAtStep: "linuxgsm" }],
      ["destination-check", { failDestinationCheck: true }],
    ];

    for (const [label, faults] of cases) {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        faults,
      });
      const preview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
      const preApprovedRollbackHash = planAt(preview.plans, 1).hash;

      const result = await runGameMigration(h.deps, h.buildOptions());
      expect(result.outcome, `case=${label}`).toBe("rolled-back");
      expect(result.sourceVerified, `case=${label}`).toBe(true);
      expect(
        h.server.appliedPlans.some((p) => p.hash === preApprovedRollbackHash),
        `case=${label} must apply exact pre-approved rollback hash`,
      ).toBe(true);
      // Confirm allowDestroy: false passes against the approval store for the rollback hash.
      await expect(
        h.deps.approvals.assertApprovedHostPlan(preApprovedRollbackHash, { allowDestroy: false }),
      ).resolves.toBeDefined();
      expect(h.server.sourceRunning, `case=${label}`).toBe(true);
      expect(h.server.destRunning, `case=${label}`).toBe(false);
      expect(h.server.deletedPaths, `case=${label}`).toEqual([]);
      expect(h.server.timeline.every((t) => !(t.sourceRunning && t.destRunning))).toBe(true);
      await h.assertNoLeaks(result);
    }
  });

  it("Blocking #7: §3b interrupted rollback finishes cleanly even when live .env APP_IMAGE is absent", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: {
        failDestinationCheck: true,
        dropConnectionDuringRollbackStep: "game-migrate:release",
      },
    });

    // Run 1 records cutover digest in state.json and release:started, then drops mid-release.
    await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow();
    expect(h.server.state?.events.some((e) => e.phase === "release")).toBe(true);

    // Simulate missing/deleted `/srv/apps/<app>/.env` before resume!
    h.server.deployedImageDigest = undefined;

    const resumed = await runGameMigration(h.deps, h.buildOptions());
    expect(resumed.outcome).toBe("rolled-back");
    expect(resumed.sourceVerified).toBe(true);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    expect(h.server.deletedPaths).toEqual([]);
    await h.assertNoLeaks(resumed);
  });

  it("Non-blocking #1: re-checks branch head SHA right before hold (stops untouched) and right before runDeploy (rolls back)", async () => {
    const newCommitSha = "fedcba0987654321fedcba0987654321fedcba09";

    // Case A: branch changes between checkMarkerWorkflow and hold -> refuses BEFORE hold with 0 server changes.
    const hPreHold = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
    });
    let snapshotReadsA = 0;
    const optsA = hPreHold.buildOptions({
      services: {
        readBranchSnapshot: async () => ({
          commitSha: snapshotReadsA++ === 0 ? PINNED_COMMIT_SHA : newCommitSha,
          read: async (p) => hPreHold.branchFiles.get(p),
        }),
      },
    });
    await expect(runGameMigration(hPreHold.deps, optsA)).rejects.toThrow(/deploy branch.*changed/i);
    expect(hPreHold.server.appliedPlans).toHaveLength(0);
    expect(hPreHold.server.sourceRunning).toBe(true);

    // Case B: Native -> Docker branch changes between hold and runDeploy -> refuses uninspected deploy and rolls back!
    const hPreDeploy = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
    });
    expect((await runGameMigration(hPreDeploy.deps, hPreDeploy.buildOptions())).outcome).toBe(
      "pr-pending",
    );
    hPreDeploy.mergeDockerPrAndRunHeldDeploy();

    let snapshotReadsB = 0;
    const optsB = hPreDeploy.buildOptions({
      services: {
        readBranchSnapshot: async () => {
          snapshotReadsB++;
          // Reads 1 (checkMarkerWorkflow) & 2 (before hold) see pinned SHA; Read 3 (before runDeploy) sees new push!
          return {
            commitSha: snapshotReadsB <= 2 ? PINNED_COMMIT_SHA : newCommitSha,
            read: async (p) => hPreDeploy.branchFiles.get(p),
          };
        },
      },
    });
    const rolledBack = await runGameMigration(hPreDeploy.deps, optsB);
    expect(rolledBack.outcome).toBe("rolled-back");
    expect(rolledBack.sourceVerified).toBe(true);
    expect(hPreDeploy.dispatchedDeploys).toHaveLength(0);
    expect(hPreDeploy.server.sourceRunning).toBe(true);
    expect(hPreDeploy.server.destRunning).toBe(false);
    await hPreDeploy.assertNoLeaks(rolledBack);
  });

  it("Non-blocking #2: §8c transient inspect drop followed by genuine check failure triggers rollback (never misclassified as dropped)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: {
        dropConnectionAtCheckOnce: true,
        failDestinationCheck: true,
      },
    });

    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("rolled-back");
    expect(result.sourceVerified).toBe(true);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.server.destRunning).toBe(false);
    await h.assertNoLeaks(result);
  });

  it("Non-blocking #4 & #5: honors options.branch and ensures failureReason/next never embed resolvedAddress or A2S server name", async () => {
    // Non-blocking #4: options.branch ("production") is passed to proposeDeployFiles.
    const hBranch = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
    });
    hBranch.github.setPlan("production", "opscrew/plan.yaml", hBranch.source);
    const prRes = await runGameMigration(
      hBranch.deps,
      hBranch.buildOptions({ branch: "production" }),
    );
    expect(prRes.outcome).toBe("pr-pending");
    expect(hBranch.proposedPrs[0]?.branch).toBe("production");

    // Non-blocking #5: even if a failure message contains SERVER_IPV4, DISTINCTIVE_SERVER_NAME, and secret,
    // result.failureReason and result.next NEVER embed any of them.
    const hLeak = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: {
        failAtStep: "game-migrate:backup",
        failStepError: (applied) =>
          new HostApplyError(
            "COMMAND_FAILED",
            `backup failed on ${SERVER_IPV4} (${DISTINCTIVE_SERVER_NAME}) token=${plantedSecret()}`,
            applied,
          ),
      },
    });
    const rolled = await runGameMigration(hLeak.deps, hLeak.buildOptions());
    expect(rolled.outcome).toBe("rolled-back");
    expect(rolled.failureReason).toBeDefined();
    for (const text of [rolled.failureReason ?? "", ...rolled.next]) {
      expect(text).not.toContain(SERVER_IPV4);
      expect(text).not.toContain(DISTINCTIVE_SERVER_NAME);
      expect(text).not.toContain(plantedSecret());
    }
    await hLeak.assertNoLeaks(rolled);
  });

  it("Round 2 N1: Native -> Docker never opens a Docker PR on marker-workflow-stop before prepare creates .move.waiting, and real renderWorkflowFiles output classifies cleanly on cloud and own-server targets", async () => {
    // 1. Native -> Docker with an old Docker workflow (missing sentinel) stops with marker-workflow-stop
    //    and opens ZERO pull requests (never opens a Docker PR before prepare writes .move.waiting!).
    const hNative = await createRunHarness({
      gameId: "vhserver",
      direction: "native-to-docker",
      workflowOnBranch: DOCKER_WORKFLOW_OLD_NO_SENTINEL,
    });
    const stopRes = await runGameMigration(hNative.deps, hNative.buildOptions());
    expect(stopRes.outcome).toBe("marker-workflow-stop");
    expect(stopRes.proposal).toBeUndefined();
    expect(hNative.proposedPrs).toHaveLength(0);
    expect(hNative.server.appliedPlans).toHaveLength(0);
    expect(hNative.server.marker).toBe("absent");

    // 2. Real renderWorkflowFiles(...) output for BOTH cloud (hetzner) and own-server (own) targets
    //    classifies native plans as "linuxgsm" and Docker plans as "docker-hold" cleanly.
    const pair = await designGamePlanPair("vhserver", { direction: "native-to-docker" });
    const ownTarget = {
      provider: "own" as const,
      mode: "vps-compose" as const,
      arch: "amd64" as const,
      access: "public" as const,
      edge: "caddy" as const,
    };
    const cases: { label: string; plan: DeployPlan; expectedMode: "linuxgsm" | "docker-hold" }[] = [
      { label: "cloud-native", plan: pair.native, expectedMode: "linuxgsm" },
      {
        label: "own-native",
        plan: DeployPlanSchema.parse({ ...pair.native, target: ownTarget }),
        expectedMode: "linuxgsm",
      },
      { label: "cloud-docker", plan: pair.docker, expectedMode: "docker-hold" },
      {
        label: "own-docker",
        plan: DeployPlanSchema.parse({ ...pair.docker, target: ownTarget }),
        expectedMode: "docker-hold",
      },
    ];
    const ctx = {
      opscrewVersion: "0.0.0-test",
      github: { owner: "acme", repo: "gameserver" },
      deploySshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForGameMigrate092",
    };

    for (const { label, plan, expectedMode } of cases) {
      const rendered = renderWorkflowFiles(plan, ctx);
      const fileMap = new Map(rendered.map((f) => [f.path, f.content]));
      const checked = await checkMarkerWorkflow({
        deps: hNative.deps,
        plan,
        branch: plan.cicd.branch,
        snapshot: { commitSha: PINNED_COMMIT_SHA, read: async (p) => fileMap.get(p) },
      });
      expect(checked, `rendered workflow case=${label}`).toEqual({
        ok: true,
        mode: expectedMode,
        commitSha: PINNED_COMMIT_SHA,
      });
    }
  });
});

describe("091: RCON's password on a move to native", () => {
  const SECRET = "OPSCREW_GAME_RCON_PASSWORD";
  const withRcon = (plan: DeployPlan): DeployPlan =>
    DeployPlanSchema.parse({
      ...plan,
      app: {
        ...plan.app,
        env: [...plan.app.env, { name: "RCON_PASSWORD", secret: true, source: "generated" }],
      },
      gameServer: {
        ...plan.gameServer,
        agent: {
          ...plan.gameServer?.agent,
          rcon: {
            port: 19999,
            passwordVar: "RCON_PASSWORD",
            protocol: "bercon",
            dialect: "arma-reforger",
          },
          controls: [{ id: "players.list", version: 1, handler: "players.list" }],
        },
      },
    });
  async function setup(faults?: FaultInjection, more = (plan: DeployPlan) => plan) {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      both: (plan) => more(withRcon(plan)),
      ...(faults === undefined ? {} : { faults }),
    });
    // As a provision before the move left them.
    for (const file of [generatedValuesFile(h.deps), h.deps.paths.files.deploySecrets]) {
      await mkdir(dirname(file), { recursive: true });
    }
    const api = new FakeGitHub();
    const githubSetup = { api, owner: "acme", repo: "gameserver", defaultBranch: "main" };
    /** The secret's value when the native deploy's pull request was opened. */
    const atProposal: (string | undefined)[] = [];
    const propose = h.buildOptions().services?.proposeDeployFiles;
    const options = (more: Partial<RunGameMigrationOptions> = {}) =>
      h.buildOptions({
        ...more,
        services: {
          githubSetup,
          proposeDeployFiles: async (input) => {
            atProposal.push(api.secrets.get(SECRET));
            if (propose === undefined) throw new Error("The harness proposes no files.");
            return propose(input);
          },
        },
      });
    const generated = async () =>
      JSON.parse(await readFile(generatedValuesFile(h.deps), "utf8")) as {
        env?: Record<string, string>;
      };
    return { h, api, atProposal, options, generated };
  }

  it("keeps the password the game has, says so with the plans, and sets it before the pull request", async () => {
    const { h, api, atProposal, options, generated } = await setup();
    const password = fakeSecret("generic-password", "migrate-rcon").replace(/[^A-Za-z0-9]/g, "");
    expect(password).toMatch(/^[A-Za-z0-9]{24,128}$/);
    const values = { env: { RCON_PASSWORD: password, OTHER: "kept" }, dbPassword: "kept-too" };
    await writeFile(generatedValuesFile(h.deps), JSON.stringify(values), "utf8");
    await writeFile(
      h.deps.paths.files.deploySecrets,
      JSON.stringify({ repo: "acme/gameserver", names: ["OPSCREW_HOST"], host: "server" }),
      "utf8",
    );

    const preview = await runGameMigration(h.deps, options({ planOnly: true }));
    expect(preview.outcome).toBe("plan-only");
    const line = `OpsCrew sets the secret ${SECRET} in the repository's GitHub Actions secrets`;
    expect(h.deps.reporter.text()).toContain(line);
    expect(h.deps.reporter.text()).toContain("The game keeps the RCON password it has.");
    expect(api.secrets.size).toBe(0);

    const result = await runGameMigration(h.deps, options());
    expect(result.outcome).toBe("cut-over");
    expect(h.approvalRequests.length).toBeGreaterThan(0);
    for (const request of h.approvalRequests) expect(request.details).toContain(line);
    expect(atProposal).toEqual([password]);
    expect(await generated()).toEqual(values);
    // A provision without RCON later finds the name in the record and deletes the secret.
    expect(JSON.parse(await readFile(h.deps.paths.files.deploySecrets, "utf8"))).toMatchObject({
      names: [SECRET, "OPSCREW_HOST"],
      host: "server",
    });
    expect(h.deps.audit.entries.map((entry) => entry.action)).toContain(`set secret ${SECRET}`);
    const shown = [
      h.deps.reporter.text(),
      JSON.stringify([h.deps.audit.entries, h.approvalRequests, result, h.server.state]),
      await readFile(h.deps.paths.files.plan, "utf8"),
    ].join("\n");
    expect(shown).not.toContain(password);
    await h.assertNoLeaks(result);
  });

  it("generates one as provision does when there is none, keeps it, and sets the same on a rerun", async () => {
    const { h, api, atProposal, options, generated } = await setup();
    const result = await runGameMigration(h.deps, options());
    expect(result.outcome).toBe("cut-over");
    expect(h.approvalRequests[0]?.details).toContain("a new one that OpsCrew generates");
    const password = (await generated()).env?.RCON_PASSWORD;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(atProposal).toEqual([password]);

    // The run again after the cutover: also what repairs a secret that didn't arrive.
    api.secrets.clear();
    expect((await runGameMigration(h.deps, options())).outcome).toBe("cut-over");
    expect(atProposal).toEqual([password, password]);
  });

  it("with --plan-only after the cutover, says what is left and changes nothing", async () => {
    const { h, api, atProposal, options } = await setup();
    expect((await runGameMigration(h.deps, options())).outcome).toBe("cut-over");
    api.secrets.clear();
    const before = {
      plan: await readFile(h.deps.paths.files.plan, "utf8"),
      applied: h.server.appliedPlans.length,
      proposals: atProposal.length,
      audited: h.deps.audit.entries.filter((entry) => entry.kind === "secret-set").length,
    };
    const preview = await runGameMigration(h.deps, options({ planOnly: true }));
    expect(preview).toMatchObject({ outcome: "plan-only", step: "cut-over", plans: [] });
    expect(preview.proposal).toBeUndefined();
    expect(preview.next.join("\n")).toContain(`to set the secret ${SECRET} before it`);
    expect(preview.next.join("\n")).toContain("opscrew game migrate --finish");
    expect(api.secrets.size).toBe(0);
    expect({
      plan: await readFile(h.deps.paths.files.plan, "utf8"),
      applied: h.server.appliedPlans.length,
      proposals: atProposal.length,
      audited: h.deps.audit.entries.filter((entry) => entry.kind === "secret-set").length,
    }).toEqual(before);
  });

  it("writes it on the app's own server where the plan keeps the deploy secrets there (122)", async () => {
    const store = new FakeSecretStore({ OPSCREW_APP_ENV: "" }, FAKE_REMOTE);
    const { h, api, options, generated } = await setup(undefined, withServerSecrets);
    await store.reach(h.deps);
    const atProposal: (string | undefined)[] = [];
    const onServer = (): RunGameMigrationOptions => {
      const all = options();
      const propose = all.services?.proposeDeployFiles;
      return {
        ...all,
        services: {
          ...all.services,
          remote: store.remote,
          secretsHost: store.services.host,
          proposeDeployFiles: async (input) => {
            atProposal.push(store.secrets?.[SECRET]);
            if (propose === undefined) throw new Error("The harness proposes no files.");
            return propose(input);
          },
        },
      };
    };
    const result = await runGameMigration(h.deps, onServer());
    expect(result.outcome).toBe("cut-over");
    const password = (await generated()).env?.RCON_PASSWORD as string;
    expect(password).toMatch(/^[A-Za-z0-9]{32}$/);
    // Before the pull request, beside what was there, and none of it at the Git host.
    expect(atProposal).toEqual([password]);
    expect(store.secrets).toEqual({ OPSCREW_APP_ENV: "", [SECRET]: password });
    expect(api.secrets.size).toBe(0);
    // Its plan is approved before the game stops, with the move's own.
    const [write] = store.applied;
    expect(store.applied).toHaveLength(1);
    const asked = h.approvalRequests.find(({ details }) => details.includes(`new: ${SECRET}`));
    expect(asked?.planHash).toBe(hostPlanHash(write?.plan as HostPlan));
    expect(JSON.stringify([h.approvalRequests, h.deps.audit.entries, write?.plan])).not.toContain(
      password,
    );
    expect(h.deps.reporter.text()).not.toContain(password);
  });

  it("stops no game when the write on the app's own server is refused (122)", async () => {
    const store = new FakeSecretStore({ OPSCREW_APP_ENV: "" }, FAKE_REMOTE);
    const { h, options } = await setup(undefined, withServerSecrets);
    await store.reach(h.deps);
    h.setApproveDecision((request) => !request.details.includes(`new: ${SECRET}`));
    const all = options();
    await expect(
      runGameMigration(h.deps, {
        ...all,
        services: { ...all.services, remote: store.remote, secretsHost: store.services.host },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(store.applied).toEqual([]);
    expect(h.server.appliedPlans).toEqual([]);
    expect(h.server.sourceRunning).toBe(true);
  });

  it("changes nothing on the server without GitHub's access, or with a password the agent can't take", async () => {
    const { h, options, api } = await setup();
    await writeFile(
      generatedValuesFile(h.deps),
      JSON.stringify({ env: { RCON_PASSWORD: "too-short" } }),
      "utf8",
    );
    await expect(runGameMigration(h.deps, options())).rejects.toThrow(
      "RCON's password in RCON_PASSWORD isn't 24 to 128 letters and digits",
    );
    await writeFile(generatedValuesFile(h.deps), "{}", "utf8");
    const { githubSetup: _setup, ...services } = options().services ?? {};
    await expect(runGameMigration(h.deps, { ...options(), services })).rejects.toThrow();
    expect(h.server.appliedPlans).toHaveLength(0);
    expect(h.server.sourceRunning).toBe(true);
    expect(h.approvalRequests).toHaveLength(0);
    expect(api.secrets.size).toBe(0);
  });

  it("sets nothing when the move rolls back, and shows no such line without RCON", async () => {
    const { h, api, options } = await setup({ failDestinationCheck: true });
    expect((await runGameMigration(h.deps, options())).outcome).toBe("rolled-back");
    expect(api.secrets.size).toBe(0);

    const plain = await createRunHarness({ gameId: "armarserver", direction: "docker-to-native" });
    await runGameMigration(plain.deps, plain.buildOptions());
    expect(plain.deps.reporter.text()).not.toContain(SECRET);
    expect(plain.approvalRequests.map((r) => r.details).join("\n")).not.toContain(SECRET);
  });
});

describe("#666: a Docker game with rcon.commands moves to native", () => {
  it.each([
    ["the deploy branch already has the native plan", "native"],
    ["the deploy branch's plan can't be read", "unreadable"],
  ] as const)(
    "resumes when %s, and a rollback puts back the field and its password variable",
    async (_label, branchPlan) => {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        source: withRconCommands,
        faults: { dropConnectionAtStep: "linuxgsm" },
      });
      expect(h.destination.app.env.map((variable) => variable.name)).not.toContain("RCON_PASSWORD");
      await expect(runGameMigration(h.deps, h.buildOptions())).rejects.toThrow();
      const recorded = await readArtifact("plan", h.deps.paths.files.plan);
      expect(gameServerMigrationOf(recorded)?.from.agent?.rcon?.commands).toBe(true);

      const path = "opscrew/plan.yaml";
      if (branchPlan === "native") h.github.setPlan(h.source.cicd.branch, path, recorded);
      else h.github.setFile(h.source.cicd.branch, path, "app: [unclosed");
      h.server.faults.failDestinationCheck = true;
      const result = await runGameMigration(h.deps, h.buildOptions());

      expect(result.outcome).toBe("rolled-back");
      expect(h.server.sourceRunning).toBe(true);
      const restored = await readArtifact("plan", h.deps.paths.files.plan);
      expect(restored.gameServer).toEqual(h.source.gameServer);
      expect(restored.app.env).toEqual(h.source.app.env);
    },
  );
});

describe("094: a game migration's ports and ufw rules (the core lead's 092 ruling)", () => {
  /** Arma Reforger's ports as `linuxgsm.ports`: its game port written as LinuxGSM's `port`. */
  const withPorts = (plan: DeployPlan): DeployPlan =>
    DeployPlanSchema.parse({
      ...plan,
      gameServer: {
        ...plan.gameServer,
        linuxgsm: {
          ...plan.gameServer?.linuxgsm,
          ports: [
            { name: "game", protocol: "udp", default: 2001, set: [{ lgsm: "port" }] },
            { name: "query", protocol: "udp", default: 17777, set: "derived" },
          ],
        },
      },
    });

  it("Docker -> native: the cutover writes a lone game's ports and allows them in ufw on a server OpsCrew created, as the game starts", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      destination: withPorts,
    });
    const seenPorts: unknown[] = [];
    const host = h.server.asHostApi();
    const options = h.buildOptions({
      services: {
        host: {
          ...host,
          readLinuxGsm: async (_remote, _app, _script, ports) => {
            seenPorts.push(ports);
            return h.server.makeLinuxGsmFacts();
          },
        },
      },
    });

    const preview = await runGameMigration(h.deps, { ...options, planOnly: true });
    const install = planAt(preview.plans, 0).plan.steps.find((step) => step.id === "linuxgsm");
    if (install === undefined) throw new Error("Expected the native destination's install");
    expect(install.params).toMatchObject({
      seedFrom: expect.stringMatching(/^m-[0-9]{8}-[0-9a-f]{6}$/),
      portVariables: "port=2001",
      ufwPublicPorts: "2001/udp 17777/udp",
      ufwComment: linuxGsmUfwComment(h.destination.app.name),
    });
    expect(install.title).toContain("write its ports as");
    expect(install.title).toContain('allow 2001/udp and 17777/udp in ufw with the comment "');
    const scripts = linuxGsmStepScripts(install);
    expect(scripts.apply).toContain("PORT_VARS='port=2001'");
    expect(scripts.apply).toContain('ufw allow "$r" comment "$UFW_COMMENT"');
    // The inspection reads the same ports the step writes.
    expect(seenPorts).toContainEqual(linuxGsmPortsOf(h.destination));

    const result = await runGameMigration(h.deps, options);
    expect(result.outcome).toBe("cut-over");
    expect(h.server.ufwOpen).toEqual(["2001/udp", "17777/udp"]);
    expect(h.server.ufwOwn).toEqual(["2001/udp", "17777/udp"]);
  });

  it("Docker -> native rollback keeps the Docker source's ports in ufw, which the native cutover allowed (same ports)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      faults: { failDestinationCheck: true },
    });
    const preview = await runGameMigration(h.deps, h.buildOptions({ planOnly: true }));
    const removal = planAt(preview.plans, 1).plan.steps.find((step) => step.id === "linuxgsm");
    expect(removal?.params).toEqual({
      app: h.destination.app.name,
      remove: true,
      retainPorts: "2001/udp 17777/udp",
    });

    const result = await runGameMigration(h.deps, h.buildOptions());
    expect(result.outcome).toBe("rolled-back");
    // Allowed by the cutover under the game's own comment, then kept for the Docker source.
    expect(h.server.ufwOpen).toEqual(["2001/udp", "17777/udp"]);
    expect(h.server.ufwOwn).toEqual([]);
  });

  it("pre-flight renders destination files BEFORE touching the server so render errors never happen after cutover (issue #632 item 2)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
    });
    const planBefore = await readFile(h.deps.paths.files.plan, "utf8");
    const renderCalls: string[] = [];

    await expect(
      runGameMigration(
        h.deps,
        h.buildOptions({
          services: {
            renderDeployFiles: async (plan) => {
              renderCalls.push(gameServerRuntimeOf(plan));
              throw new OpsCrewError("INVALID_INPUT", "Simulated destination render failure");
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("Simulated destination render failure"),
    });

    expect(renderCalls).toEqual(["linuxgsm"]);
    expect(h.server.appliedPlans).toEqual([]);
    expect(h.server.state).toBeUndefined();
    expect(await readFile(h.deps.paths.files.plan, "utf8")).toBe(planBefore);
  });

  it("derives a deterministic migration id across --plan-only and first --approve run, and a fresh id for a later move after finish or abort (issue #632 item 5)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      interactive: false,
    });
    // Omit randomBytes so real deterministic id derivation runs.
    const optsWithoutRandom = (extra: Partial<RunGameMigrationOptions> = {}) => {
      const built = h.buildOptions(extra);
      const { randomBytes: _drop, ...rest } = built;
      return rest;
    };

    // 1. Two --plan-only runs before starting yield the exact same migration id and hashes.
    const previewA = await runGameMigration(h.deps, optsWithoutRandom({ planOnly: true }));
    const previewB = await runGameMigration(h.deps, optsWithoutRandom({ planOnly: true }));
    expect(previewA.migrationId).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
    expect(previewB.migrationId).toBe(previewA.migrationId);
    expect(previewB.plans.map((p) => p.hash)).toEqual(previewA.plans.map((p) => p.hash));

    // 2. Non-interactive first run approves using the hashes printed by --plan-only!
    const approveHashes = previewA.plans.filter((p) => p.hasChanges).map((p) => p.hash);
    const cutOver = await runGameMigration(h.deps, optsWithoutRandom({ approveHashes }));
    expect(cutOver.outcome).toBe("cut-over");
    expect(cutOver.migrationId).toBe(previewA.migrationId);

    // 3. Simulate a subsequent move of the same app with the exact same source & destination plans
    //    (e.g., after an earlier move was finished or aborted and discarded): must get a NEW id!
    await writeArtifact("plan", h.deps.paths.files.plan, h.destination);
    h.server.state = undefined;
    h.server.sourceRunning = true;
    h.server.destRunning = false;
    h.server.destSeeded = false;
    h.server.nativeInstalled = false;
    h.server.nativeAgentInstalled = false;

    const previewNextA = await runGameMigration(h.deps, optsWithoutRandom({ planOnly: true }));
    const previewNextB = await runGameMigration(h.deps, optsWithoutRandom({ planOnly: true }));
    expect(previewNextA.migrationId).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
    expect(previewNextA.migrationId).not.toBe(previewA.migrationId);
    // And the second move's --plan-only is STILL deterministic until it starts!
    expect(previewNextB.migrationId).toBe(previewNextA.migrationId);
    expect(previewNextB.plans.map((p) => p.hash)).toEqual(previewNextA.plans.map((p) => p.hash));
  });

  it("automatic rollback restores exact source processes.workers in BOTH directions and older migrations without from.workers stop before touching the server (issue #632)", async () => {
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

    // 1. Docker (with `agent` worker + deploy.healthTimeoutSeconds: 300 + healthCheck: linuxgsm)
    //    -> native automatic rollback restores Docker's worker, healthTimeoutSeconds, healthCheck,
    //    and deployment.gameRuntime!
    const h1 = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      source: (p) =>
        DeployPlanSchema.parse({
          ...p,
          app: { ...p.app, healthCheck: { kind: "linuxgsm", installSeconds: 2400 } },
          deploy: { ...p.deploy, healthTimeoutSeconds: 300 },
          processes: { ...p.processes, workers: [agentWorker] },
        }),
      faults: { failDestinationCheck: true },
    });
    const res1 = await runGameMigration(h1.deps, h1.buildOptions());
    expect(res1.outcome).toBe("rolled-back");
    const restored1 = await readArtifact("plan", h1.deps.paths.files.plan);
    expect(gameServerRuntimeOf(restored1)).toBe("docker");
    expect(restored1.deployment.gameRuntime).toBe("docker");
    expect(restored1.deploy.healthTimeoutSeconds).toBe(300);
    expect(restored1.app.healthCheck).toEqual({ kind: "linuxgsm", installSeconds: 2400 });
    expect(restored1.processes.workers.map((w) => w.name)).toEqual(["agent"]);

    // 2. Native (no workers, no healthTimeoutSeconds, healthCheck: process) -> Docker (with `agent`
    //    worker + healthTimeoutSeconds: 300 + healthCheck: linuxgsm) automatic rollback restores
    //    native `workers: []`, strips healthTimeoutSeconds, restores process healthCheck, and sets
    //    deployment.gameRuntime: "linuxgsm"!
    const h2 = await createRunHarness({
      gameId: "armarserver",
      direction: "native-to-docker",
      destination: (p) =>
        DeployPlanSchema.parse({
          ...p,
          app: { ...p.app, healthCheck: { kind: "linuxgsm", installSeconds: 2400 } },
          deploy: { ...p.deploy, healthTimeoutSeconds: 300 },
          processes: { ...p.processes, workers: [agentWorker] },
        }),
      faults: { failDestinationCheck: true },
    });
    // Prepare first, then mark branch merged + held deploy so cutover runs and rolls back.
    const prep2 = await runGameMigration(h2.deps, h2.buildOptions());
    expect(prep2.outcome).toBe("pr-pending");
    h2.mergeDockerPrAndRunHeldDeploy();
    const res2 = await runGameMigration(h2.deps, h2.buildOptions());
    expect(res2.outcome).toBe("rolled-back");
    const restored2 = await readArtifact("plan", h2.deps.paths.files.plan);
    expect(gameServerRuntimeOf(restored2)).toBe("linuxgsm");
    expect(restored2.deployment.gameRuntime).toBe("linuxgsm");
    expect(restored2.deploy.healthTimeoutSeconds).toBeUndefined();
    expect(restored2.app.healthCheck).toEqual({ kind: "process" });
    expect(restored2.processes.workers).toEqual([]);

    // 3. Resuming an older-version migration without `from.workers` when branch already switched
    //    stops cleanly BEFORE touching the server!
    const h3 = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
    });
    const olderPlan = DeployPlanSchema.parse({
      ...h3.destination,
      gameServer: {
        ...h3.destination.gameServer,
        runtime: "linuxgsm",
        migration: {
          id: "m-20261218-1a2b3c",
          startedAt: "2026-12-18T14:30:00Z",
          step: "started",
          from: {
            runtime: "docker",
            ...(h3.source.gameServer?.agent !== undefined
              ? { agent: h3.source.gameServer.agent }
              : {}),
          },
        },
      },
    });
    await writeArtifact("plan", h3.deps.paths.files.plan, olderPlan);
    h3.github.setPlan(h3.destination.cicd.branch, "opscrew/plan.yaml", h3.destination);

    await expect(runGameMigration(h3.deps, h3.buildOptions())).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(
        /earlier version.*from\.workers.*Nothing on the server was changed/i,
      ),
    });
    expect(h3.server.appliedPlans).toEqual([]);
  });

  it("reads server migration states via required host.listStates when deriving a deterministic id (issue #632 review finding 6)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      interactive: false,
    });
    const built = h.buildOptions({ planOnly: true });
    const { randomBytes: _drop, ...optsNoRandom } = built;

    const first = await runGameMigration(h.deps, optsNoRandom);
    const listCalls: string[] = [];
    const second = await runGameMigration(h.deps, {
      ...optsNoRandom,
      services: {
        ...optsNoRandom.services,
        host: {
          ...h.server.asHostApi(),
          listStates: async (_remote, app) => {
            listCalls.push(app);
            return [
              GameMigrateStateSchema.parse({
                schemaVersion: 1,
                id: first.migrationId,
                app,
                environment: "prod",
                fromRuntime: "docker",
                toRuntime: "linuxgsm",
                fromRoot: `/srv/apps/${app}/game-data/data`,
                toRoot: `/srv/gamesrv/${app}`,
                status: "finished",
                events: [{ phase: "purge-source", at: "2026-12-26T00:00:00Z", outcome: "ok" }],
              }),
            ];
          },
        },
      },
    });
    expect(listCalls).toEqual([h.destination.app.name]);
    expect(second.migrationId).not.toBe(first.migrationId);
  });

  it("resumes a recorded migration by falling back to migration.from when opscrew/plan.yaml is missing on the deploy branch (re-review finding 3)", async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
    });
    // Run to cut-over first so migration.from (with workers) is recorded, then delete plan.yaml
    // from the fake deploy branch and resume (e.g. re-running after cutover).
    const first = await runGameMigration(h.deps, h.buildOptions());
    expect(first.outcome).toBe("cut-over");
    const savedCutOver = await readArtifact("plan", h.deps.paths.files.plan);
    expect(savedCutOver.deployment.gameRuntime).toBe("linuxgsm");

    // Remove opscrew/plan.yaml from the deploy branch -> `readSourcePlanFromBranch` throws
    // PHASE_PRECONDITION ("could not find opscrew/plan.yaml"), which MUST fall back to
    // `recorded.from` rather than failing the resume!
    const emptyGithub = new FakeMigrationGitHub();
    const resumed = await runGameMigration(h.deps, {
      ...h.buildOptions(),
      github: emptyGithub,
    });
    expect(resumed.outcome).toBe("cut-over");
    expect(resumed.migrationId).toBe(first.migrationId);
  });
});

describe("a game that LinuxGSM starts with a public password", () => {
  it("says before the approval who may still have rights from its time in Docker", async () => {
    for (const [script, words] of [
      ["pzserver", "check the game's list of admins"],
      ["armarserver", undefined],
    ] as const) {
      const h = await createRunHarness({
        gameId: "armarserver",
        direction: "docker-to-native",
        destination: (plan) =>
          DeployPlanSchema.parse({
            ...plan,
            gameServer: {
              ...plan.gameServer,
              linuxgsm: { ...plan.gameServer?.linuxgsm, serverScript: script },
            },
          }),
      });
      h.server.serverScript = script;
      await runGameMigration(h.deps, { ...h.buildOptions(), planOnly: true });
      const shown = h.deps.reporter.text();
      if (words === undefined) expect(shown).not.toContain("everybody can look up");
      else {
        expect(shown).toContain("a new one takes no rights back");
        expect(shown).toContain(words);
      }
    }
  });
});

describe("a game whose files need a Steam login (#636)", () => {
  const setup = async () => {
    const h = await createRunHarness({
      gameId: "armarserver",
      direction: "docker-to-native",
      destination: (plan) =>
        DeployPlanSchema.parse({
          ...plan,
          gameServer: {
            ...plan.gameServer,
            linuxgsm: { ...plan.gameServer?.linuxgsm, serverScript: "arma3server" },
          },
        }),
    });
    await writeFile(
      join(h.deps.paths.root, "Dockerfile"),
      "FROM gameservermanagers/gameserver:arma3\n",
    );
    h.server.serverScript = "arma3server";
    return h;
  };

  it("doesn't move to native LinuxGSM before both values are set", async () => {
    const h = await setup();
    const error = await runGameMigration(h.deps, h.buildOptions()).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    if (!(error instanceof OpsCrewError)) throw new Error(`Expected a refusal: ${String(error)}`);
    expect(error.code).toBe("CREDENTIALS_MISSING");
    expect(error.hint).toContain("opscrew values set OPSCREW_GAME_STEAM_USER");
    expect(error.hint).toContain("opscrew values set OPSCREW_GAME_STEAM_PASSWORD");
    expect(h.approvalRequests).toEqual([]);
    expect(h.server.appliedPlans).toEqual([]);
  });

  it("sends the login with the cutover only, and shows it nowhere", async () => {
    const h = await setup();
    const password = fakeSecret("generic-password", "migrate-steam");
    const file = join(h.deps.paths.projectHomeDir, "steam_login.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        OPSCREW_GAME_STEAM_USER: "opscrew_games",
        OPSCREW_GAME_STEAM_PASSWORD: password,
      }),
    );
    const options = h.buildOptions();
    const host = h.server.asHostApi();
    const sent: unknown[] = [];
    const result = await runGameMigration(h.deps, {
      ...options,
      services: {
        ...options.services,
        host: {
          ...host,
          apply: async (remote, plan, applyOptions) => {
            if (Object.keys(applyOptions.secrets ?? {}).length > 0) {
              sent.push([plan.steps.map((step) => step.id), applyOptions.secrets]);
            }
            return host.apply(remote, plan, applyOptions);
          },
        },
      },
    });
    expect(result.outcome).toBe("cut-over");
    expect(sent).toEqual([
      [
        ["game-migrate", "game-migrate", "linuxgsm", "game-agent"],
        { steamUser: "opscrew_games", steamPassword: password },
      ],
    ]);
    const shown = [
      h.deps.reporter.text(),
      JSON.stringify([h.deps.audit.entries, h.approvalRequests, result]),
      await readFile(h.deps.paths.files.plan, "utf8"),
    ].join("\n");
    expect(shown).not.toContain(password);
  });
});
