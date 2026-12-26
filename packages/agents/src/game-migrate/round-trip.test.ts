/**
 * End-to-end fake-world test covering a catalog-like game server moving in BOTH directions:
 *   Docker -> native LinuxGSM (`design` -> refused by provision/render/workflows -> `game migrate
 *   --plan-only` -> `game migrate --approve` -> PR merge -> `game migrate --finish`)
 *   and then native LinuxGSM -> Docker (`design` -> `game migrate --plan-only` -> `prepare` ->
 *   Docker PR merge + held deploy -> `game migrate --plan-only` -> cutover `--approve` ->
 *   `game migrate --finish`).
 *
 * Proves all 6 items of issue #632 working together with real `runDesign`, real
 * `renderDeployment` / `renderWorkflowFiles`, real deterministic migration ids (no `randomBytes`
 * override), catalog `agent` worker handling, and automatic agent path rebasing.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
  type GameMigrateState,
  GameMigrateStateSchema,
  type GameMigrationRuntime,
  gameMigrateDockerRoot,
  gameMigrateNativeRoot,
  type HostPlan,
  type HostStepId,
  hostPlanHash,
  type LinuxGsmFacts,
  linuxGsmUser,
} from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { materializeFixture } from "@opscrew/core/testing";
import {
  type RenderedFile,
  renderDeployment,
  renderGameAgentBounds,
  renderWorkflowFiles,
} from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  gameServerMigrationOf,
  gameServerRuntimeOf,
  readArtifact,
  serializeArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { runDesign } from "../design/run";
import { previewDeploymentFiles, runProvision } from "../provision";
import { deploymentRenderContext } from "../provision/render";
import { updateWorkflows } from "../provision/workflows-update";
import type { DeployFilesProposal } from "../retarget/steps";
import { prepareRenderedFile } from "../shared";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { createTestPhaseDeps, euCatalog, makeRequirements, SERVER_IPV4 } from "../testing";
import { a2sConnectionRefused, buildA2sInfoReply, createFakeA2sSockets } from "./__fixtures__/a2s";
import { FakeMigrationGitHub } from "./__fixtures__/plans";
import { finishGameMigration, type GameMigrationEndHostApi } from "./end";
import { type PinnedBranchSnapshot, runGameMigration } from "./run";

const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;
const ARCHIVE_SHA = "b".repeat(64);
const COMMIT_SHA = "c".repeat(40);
const FAKE_REMOTE: RemoteExec = {
  host: SERVER_IPV4,
  run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
};

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Stateful fake server simulating BOTH runtimes across multiple consecutive migrations of one app.
 * Enforces SC-9202: Docker and native LinuxGSM NEVER run simultaneously.
 */
class RoundTripFakeServer {
  dockerRunning = true;
  nativeRunning = false;
  nativeInstalled = false;
  nativeAgentInstalled = false;
  dockerDataPresent = true;
  nativeDataPresent = false;
  marker: "absent" | "empty" | "copied" = "absent";
  deployedImageDigest: string | undefined = IMAGE_DIGEST;
  boundsSha256: string | undefined;
  state: GameMigrateState | undefined;
  readonly statesById = new Map<string, GameMigrateState>();
  readonly a2s = createFakeA2sSockets(() => {
    if (!this.dockerRunning && !this.nativeRunning) {
      return { answers: [{ error: a2sConnectionRefused() }] };
    }
    return {
      answers: [
        {
          reply: buildA2sInfoReply({
            name: "Catalog Arma Server",
            map: "Everon",
            folder: "armareforger",
            game: "Arma Reforger",
            players: 4,
            maxPlayers: 32,
            gamePort: 2001,
          }),
        },
      ],
    };
  });

  constructor(
    readonly appName: string,
    readonly serverScript: string,
  ) {}

  private assertExclusive(where: string) {
    if (this.dockerRunning && this.nativeRunning) {
      throw new Error(`Docker and native ran simultaneously at ${where}`);
    }
  }

  makeLinuxGsmFacts(): LinuxGsmFacts {
    return {
      userPresent: this.nativeInstalled,
      userIds: this.nativeInstalled ? "1001:1001" : undefined,
      homePresent: this.nativeInstalled || this.nativeDataPresent,
      homeStat: this.nativeInstalled ? "1001:1001:750" : undefined,
      tmuxDirPresent: this.nativeInstalled,
      tmuxDirStat: this.nativeInstalled ? "1001:1001:700" : undefined,
      envPresent: false,
      serverScriptPresent: this.nativeInstalled,
      gameFilesPresent: this.nativeInstalled && this.nativeDataPresent,
      unitActive: this.nativeRunning,
      unitEnabled: this.nativeInstalled && this.nativeRunning,
      unitFailed: false,
      nativeAgentPresent: this.nativeAgentInstalled,
      ufwOpen: [],
      ufwOwn: [],
    };
  }

  makeInspect(
    fromRuntime: GameMigrationRuntime,
    toRuntime: GameMigrationRuntime,
  ): GameMigrateInspectResult {
    const dockerEntries = [
      { name: "serverfiles", kind: "dir" as const, bytes: 100_000, files: 10 },
      { name: "config-lgsm", kind: "dir" as const, bytes: 2_000, files: 2 },
      { name: "custom-home.ini", kind: "file" as const, bytes: 256, files: 1 },
    ];
    const nativeEntries = [
      { name: "serverfiles", kind: "dir" as const, bytes: 100_000, files: 10 },
      { name: "lgsm", kind: "dir" as const, bytes: 2_000, files: 2 },
      { name: "custom-home.ini", kind: "file" as const, bytes: 256, files: 1 },
    ];
    const sourcePresent =
      fromRuntime === "docker" ? this.dockerDataPresent : this.nativeDataPresent;
    const destPresent = toRuntime === "docker" ? this.dockerDataPresent : this.nativeDataPresent;

    const listeners: GameMigrateInspectResult["listeners"][number][] = [];
    if (this.dockerRunning) {
      listeners.push(
        { proto: "udp", address: "0.0.0.0", port: 2001, process: "docker-proxy", owner: "root" },
        { proto: "udp", address: "0.0.0.0", port: 17777, process: "docker-proxy", owner: "root" },
      );
    }
    if (this.nativeRunning) {
      const user = linuxGsmUser(this.appName);
      listeners.push(
        { proto: "udp", address: "0.0.0.0", port: 2001, process: this.serverScript, owner: user },
        { proto: "udp", address: "0.0.0.0", port: 17777, process: this.serverScript, owner: user },
      );
    }

    return {
      source: {
        status: sourcePresent ? "present" : "absent",
        entries: fromRuntime === "docker" ? dockerEntries : nativeEntries,
        linksOutside: [],
        linksOldHome: [],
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
        state: destPresent ? "earlier-attempt" : "absent",
        ...(destPresent && this.state !== undefined ? { earlierAttemptId: this.state.id } : {}),
      },
      diskFree: {
        backup: {
          mountPoint: "/",
          filesystem: "/dev/sda1",
          availableBytes: 20 * 1024 * 1024 * 1024,
        },
        destination: {
          mountPoint: "/",
          filesystem: "/dev/sda1",
          availableBytes: 20 * 1024 * 1024 * 1024,
        },
      },
      listeners,
      ...(this.nativeInstalled
        ? {
            unit: {
              loadState: "loaded",
              activeState: this.nativeRunning ? "active" : "inactive",
              subState: this.nativeRunning ? "exited" : "dead",
              enabled: this.nativeRunning ? "enabled" : "disabled",
              restarts: 0,
              activeEnterMonotonicUsec: 500_000_000,
              agentActiveState:
                this.nativeRunning && this.nativeAgentInstalled ? "active" : "inactive",
              gameProcesses: this.nativeRunning ? 2 : 0,
            },
          }
        : {}),
      containers: this.dockerRunning
        ? [
            {
              name: `${this.appName}-app-1`,
              service: "app",
              state: "running",
              ports: "0.0.0.0:2001->2001/udp, 0.0.0.0:17777->17777/udp",
              id: "cid-app-1",
              startedAt: "2026-12-26T12:00:00.000000Z",
              restartCount: 0,
            },
            {
              name: `${this.appName}-agent-1`,
              service: "agent",
              state: "running",
              ports: "",
              id: "cid-agent-1",
              startedAt: "2026-12-26T12:00:00.000000Z",
              restartCount: 0,
            },
            {
              name: `${this.appName}-opscrew-game-agent-1`,
              service: "opscrew-game-agent",
              state: "running",
              ports: "",
              id: "cid-game-agent-1",
              startedAt: "2026-12-26T12:00:00.000000Z",
              restartCount: 0,
            },
          ]
        : [],
      imageEnv: {
        GAMESERVER: this.serverScript,
        ...DOCKER_LINUXGSM_ENV_PATHS,
      },
    };
  }

  asHostApi(): GameMigrationEndHostApi {
    return {
      inspect: async (_remote, params) =>
        this.makeInspect(
          params.fromRuntime as GameMigrationRuntime,
          params.toRuntime as GameMigrationRuntime,
        ),
      readState: async (_remote, _app, id) => this.statesById.get(id),
      writeState: async (_remote, _app, id, state) => {
        this.state = state;
        this.statesById.set(id, state);
      },
      listStates: async () => [...this.statesById.values()],
      readLinuxGsm: async () => this.makeLinuxGsmFacts(),
      readGameAgentBoundsSha256: async () => this.boundsSha256,
      readDeployedImageDigest: async () => this.deployedImageDigest,
      isLockHeld: async () => false,
      measurePaths: async (_remote, paths) => Object.fromEntries(paths.map((p) => [p, 4096])),
      verifyArchive: async () => ({ ok: true }),
      checkDestinationChangedSinceSeed: async () => ({ status: "unchanged" }),
      apply: async (_remote, plan: HostPlan, opts) => {
        if (opts.approvedHash !== hostPlanHash(plan)) {
          throw new Error("Host plan hash mismatch");
        }
        const applied: HostStepId[] = [];
        for (const step of plan.steps) {
          if (step.state !== "change") continue;
          applied.push(step.id);
          if (step.id === "game-migrate") {
            const phase = String(step.params.phase);
            const id = String(step.params.id);
            const fromRuntime = step.params.fromRuntime as GameMigrationRuntime;
            const toRuntime = step.params.toRuntime as GameMigrationRuntime;
            const fromRoot =
              fromRuntime === "docker"
                ? gameMigrateDockerRoot(this.appName, "data")
                : gameMigrateNativeRoot(this.appName);
            const toRoot =
              toRuntime === "docker"
                ? gameMigrateDockerRoot(this.appName, "data")
                : gameMigrateNativeRoot(this.appName);
            const baseState: GameMigrateState = this.statesById.get(id) ?? {
              schemaVersion: 1,
              id,
              app: this.appName,
              environment: "prod",
              fromRuntime,
              toRuntime,
              fromRoot,
              toRoot,
              status: "in-progress",
              events: [],
            };
            const recordEv = (
              evPhase: GameMigrateState["events"][number]["phase"],
              extra?: Partial<GameMigrateState>,
            ) => {
              const next = GameMigrateStateSchema.parse({
                ...baseState,
                ...this.statesById.get(id),
                ...extra,
                events: [
                  ...(this.statesById.get(id)?.events ?? baseState.events),
                  { phase: evPhase, at: "2026-12-26T12:00:00.000Z", outcome: "ok" as const },
                ],
              });
              this.state = next;
              this.statesById.set(id, next);
            };
            if (phase === "prepare") {
              this.marker = "empty";
              recordEv("prepare");
            } else if (phase === "hold") {
              if (fromRuntime === "docker") {
                this.dockerRunning = false;
                this.marker = "empty";
              } else {
                this.nativeRunning = false;
              }
              recordEv("hold");
            } else if (phase === "backup") {
              recordEv("backup", {
                archiveSha256: ARCHIVE_SHA,
                sizes: { carriedBytes: 102_000, carriedFiles: 12, archiveBytes: 40_000 },
              });
            } else if (phase === "seed-docker") {
              this.dockerDataPresent = true;
              this.marker = "copied";
              recordEv("seed-docker");
            } else if (phase === "settle") {
              this.marker = "absent";
              recordEv("settle");
            } else if (phase === "purge-source") {
              if (step.params.guardOnly !== true) {
                if (fromRuntime === "docker") this.dockerDataPresent = false;
                else this.nativeDataPresent = false;
              }
            }
          } else if (step.id === "linuxgsm") {
            if (step.params.remove === true) {
              this.nativeRunning = false;
              this.nativeInstalled = false;
              if (step.params.purgeData === true) this.nativeDataPresent = false;
            } else {
              this.nativeInstalled = true;
              this.nativeDataPresent = true;
              this.nativeRunning = true;
            }
          } else if (step.id === "game-agent") {
            if (step.params.remove === true) {
              this.nativeAgentInstalled = false;
            } else {
              this.boundsSha256 =
                typeof step.params.boundsSha256 === "string"
                  ? step.params.boundsSha256
                  : this.boundsSha256;
              if (step.params.serverScript !== undefined) {
                this.nativeAgentInstalled = true;
              }
            }
          }
          this.assertExclusive(step.id);
        }
        return { applied, skipped: [] };
      },
    };
  }
}

describe("end-to-end fake-world game runtime migration in BOTH directions (issue #632)", () => {
  it("runs design -> game migrate -> --finish from Docker to native AND back to Docker on a catalog-like game", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-game-roundtrip-"));
    dirs.push(root);
    await materializeFixture(join(EXAMPLES, "express-api"), root);
    await writeFile(join(root, "Dockerfile"), "FROM gameservermanagers/gameserver:armar\n");

    const deps = await createTestPhaseDeps({
      root,
      version: "0.2.18",
      interactive: false,
    });
    await runAnalyze(deps, { ai: false });
    await writeArtifact(
      "requirements",
      deps.paths.files.requirements,
      makeRequirements({
        provider: "hetzner",
        region: "eu-central",
        domain: undefined,
        dnsProvider: "none",
        budgetMonthly: { amount: 40, currency: "EUR" },
      }),
    );

    const writeDeclaredYaml = async (lines: string[]) => {
      await mkdir(join(root, "opscrew"), { recursive: true });
      await writeFile(join(root, "opscrew", "declared.yaml"), `${lines.join("\n")}\n`, "utf8");
    };

    const dockerDeclared = [
      "schemaVersion: 1",
      "app:",
      "  healthCheck: { kind: process }",
      "  build: { builder: own-dockerfile }",
      "  dockerfile: Dockerfile",
      "  publicPorts:",
      "    - { port: 2001, protocol: udp, purpose: Game traffic }",
      "    - { port: 17777, protocol: udp, purpose: A2S query }",
      "processes:",
      "  workers:",
      '    - { name: agent, command: "node agent.mjs", memoryMb: 128, enabled: true }',
    ];
    await writeDeclaredYaml(dockerDeclared);

    // Initial deployed Docker catalog game (with `agent` worker, worldDir, writableConfigs, buildMarkerPath, query).
    const initialDesign = await runDesign(deps, { catalog: euCatalog() });
    const dockerBase = DeployPlanSchema.parse({
      ...initialDesign.plan,
      deploy: { ...initialDesign.plan.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "docker",
        agent: {
          enabled: true,
          dataDir: "data",
          appDataPath: "/data",
          console: "linuxgsm",
          worldDir: "serverfiles/profile",
          allowedActions: [
            "status",
            "start",
            "stop",
            "restart",
            "console-command",
            "config-edit",
            "world-backup",
            "game-update",
          ],
          writableConfigs: [
            {
              path: "serverfiles/armarserver_config.json",
              format: "json",
              fields: [
                {
                  pointer: "/game/maxPlayers",
                  type: "integer",
                  access: "read-write",
                  min: 1,
                  max: 128,
                },
              ],
            },
            {
              path: "custom-home.ini",
              format: "ini",
              fields: [
                {
                  pointer: "/Server/MaxPlayers",
                  type: "integer",
                  access: "read-write",
                  min: 1,
                  max: 128,
                },
              ],
            },
          ],
          backupLimits: { dir: "worlds", maxCount: 7, minFreeDiskMb: 1024 },
          updateLimits: {
            requireBackupFirst: true,
            minIntervalSeconds: 300,
            minFreeDiskMb: 1024,
            buildMarkerPath: "serverfiles/version.txt",
          },
          query: { protocol: "a2s", port: 17777 },
        },
      },
      deployment: { ...initialDesign.plan.deployment, lastApplyAt: "2026-12-01T00:00:00.000Z" },
    });
    const deployedDocker = DeployPlanSchema.parse({
      ...dockerBase,
      deployment: {
        ...dockerBase.deployment,
        provisionedPlanSha256: provisionedPlanSha256(dockerBase, deps.version),
        provisionedBy: deps.version,
      },
    });
    await writeArtifact("plan", deps.paths.files.plan, deployedDocker);

    // Real rendered files helper using `@opscrew/iac-templates` (proves zero render errors!).
    const renderRealFiles = async (plan: DeployPlan) => {
      const ctx = await deploymentRenderContext(deps, {
        plan,
        requirements: undefined,
        github: { owner: "acme", repo: "armar-game" },
        deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew",
        cloudflare: undefined,
      });
      const files = [...renderDeployment(plan, ctx), ...renderWorkflowFiles(plan, ctx)];
      const byPath = new Map(files.map((f) => [f.path, f]));
      return [...byPath.values()];
    };

    // Seed fake GitHub deploy branch with the deployed Docker plan + rendered Docker files.
    const branchFiles = new Map<string, string>();
    const github = new FakeMigrationGitHub();
    const applyFileToBranch = async (f: RenderedFile) => {
      const prepared = prepareRenderedFile(f, branchFiles.get(f.path), deps.version);
      branchFiles.set(f.path, prepared.content);
      await mkdir(dirname(join(root, f.path)), { recursive: true });
      await writeFile(join(root, f.path), prepared.content, "utf8");
    };
    const syncBranch = async (plan: DeployPlan) => {
      const planYaml = serializeArtifact("plan", plan);
      github.setPlan(plan.cicd.branch, "opscrew/plan.yaml", plan);
      branchFiles.set("opscrew/plan.yaml", planYaml);
      const files = await renderRealFiles(plan);
      for (const f of files) {
        await applyFileToBranch(f);
      }
    };
    await syncBranch(deployedDocker);

    const server = new RoundTripFakeServer(deployedDocker.app.name, "armarserver");
    const initBounds = renderGameAgentBounds(deployedDocker);
    server.boundsSha256 = initBounds ? sha256Hex(initBounds.content) : undefined;

    let nowMs = Date.parse("2026-12-26T12:00:00.000Z");
    let pendingPrFiles: readonly RenderedFile[] = [];
    const proposedPrs: string[] = [];

    const makeServices = () => ({
      host: server.asHostApi(),
      createSocket: server.a2s.createSocket,
      a2sDeadlineMs: 50,
      now: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
      },
      readBranchSnapshot: async (): Promise<PinnedBranchSnapshot> => ({
        commitSha: COMMIT_SHA,
        read: async (path) => branchFiles.get(path),
      }),
      renderDeployFiles: renderRealFiles,
      proposeDeployFiles: async ({
        files,
        branch,
      }: {
        plan: DeployPlan;
        files: readonly RenderedFile[];
        branch: string;
      }): Promise<DeployFilesProposal> => {
        pendingPrFiles = files;
        const prUrl = `https://github.com/acme/armar-game/pull/${proposedPrs.length + 1}`;
        proposedPrs.push(prUrl);
        return { kind: "proposed", branch, prUrl, merge: `Merge ${prUrl}` };
      },
      runDeployWorkflow: async ({ plan }: { plan: DeployPlan }) => {
        server.dockerRunning = true;
        const bounds = renderGameAgentBounds(plan);
        server.boundsSha256 = bounds ? sha256Hex(bounds.content) : undefined;
      },
    });

    const mergePendingPr = async (planForBranch: DeployPlan) => {
      for (const f of pendingPrFiles) {
        await applyFileToBranch(f);
      }
      github.setPlan(planForBranch.cicd.branch, "opscrew/plan.yaml", planForBranch);
      branchFiles.set("opscrew/plan.yaml", serializeArtifact("plan", planForBranch));
      pendingPrFiles = [];
    };

    // =========================================================================
    // DIRECTION 1: Docker -> native LinuxGSM
    // =========================================================================
    await writeDeclaredYaml([
      ...dockerDeclared,
      "game:",
      "  runtime: linuxgsm",
      "  linuxgsm: { serverScript: armarserver }",
    ]);
    const designedNative = await runDesign(deps, { catalog: euCatalog() });
    expect(designedNative.plan.gameServer?.runtime).toBe("linuxgsm");
    expect(designedNative.plan.processes.workers).toEqual([]);
    expect(designedNative.plan.gameServer?.agent?.worldDir).toBe("profile");

    // Operational commands refuse to apply the unmigrated Docker -> native switch!
    for (const attempt of [
      () => runProvision(deps, { planOnly: true }),
      () => runProvision(deps),
      () => previewDeploymentFiles(deps),
      () => updateWorkflows(deps),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("opscrew game migrate"),
      });
    }

    // `game migrate --plan-only` (deterministic id, NO randomBytes override!)
    const preview1 = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      planOnly: true,
      services: makeServices(),
    });
    expect(preview1.outcome).toBe("plan-only");
    const id1 = preview1.migrationId;
    expect(id1).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);

    // Approve using exact hashes printed by `--plan-only`!
    const cutover1 = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      approveHashes: preview1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
      services: makeServices(),
    });
    expect(cutover1.outcome).toBe("cut-over");
    expect(cutover1.migrationId).toBe(id1);
    expect(server.nativeRunning).toBe(true);
    expect(server.dockerRunning).toBe(false);
    expect(pendingPrFiles.length).toBeGreaterThan(0);

    // Merge the native PR on the fake branch.
    const planAfterCutover1 = await readArtifact("plan", deps.paths.files.plan);
    await mergePendingPr(planAfterCutover1);

    // `--finish --plan-only` -> `--finish --approve --confirm`
    const finishPreview1 = await finishGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      planOnly: true,
      services: makeServices(),
    });
    expect(finishPreview1.outcome).toBe("plan-only");

    const finish1 = await finishGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      confirm: deployedDocker.app.name,
      approveHashes: finishPreview1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
      services: makeServices(),
    });
    expect(finish1.outcome).toBe("finished");
    expect(server.dockerDataPresent).toBe(false);
    expect(server.nativeRunning).toBe(true);

    const finishedNativePlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(finishedNativePlan)).toBe("linuxgsm");
    expect(gameServerMigrationOf(finishedNativePlan)).toBeUndefined();
    expect(finishedNativePlan.deployment.provisionedPlanSha256).toBe(
      provisionedPlanSha256(finishedNativePlan, deps.version),
    );
    await syncBranch(finishedNativePlan);

    // =========================================================================
    // DIRECTION 2: native LinuxGSM -> Docker
    // =========================================================================
    await writeDeclaredYaml([
      ...dockerDeclared,
      "game:",
      "  runtime: docker",
      "  console: linuxgsm",
    ]);
    const designedDocker = await runDesign(deps, { catalog: euCatalog() });
    expect(designedDocker.plan.gameServer?.runtime).toBe("docker");
    expect(designedDocker.plan.processes.workers.map((w) => w.name)).toEqual(["agent"]);
    expect(designedDocker.plan.gameServer?.agent?.appDataPath).toBe("/data");
    expect(designedDocker.plan.gameServer?.agent?.worldDir).toBe("serverfiles/profile");
    expect(designedDocker.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe(
      "serverfiles/version.txt",
    );

    // First run (prepare): `--plan-only` -> `--approve`
    const prepPreview = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      planOnly: true,
      services: makeServices(),
    });
    expect(prepPreview.outcome).toBe("plan-only");
    const id2 = prepPreview.migrationId;
    expect(id2).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
    expect(id2).not.toBe(id1);

    const prepared = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      approveHashes: prepPreview.plans.filter((p) => p.hasChanges).map((p) => p.hash),
      services: makeServices(),
    });
    expect(prepared.outcome).toBe("pr-pending");
    expect(prepared.migrationId).toBe(id2);
    expect(server.marker).toBe("empty");
    expect(server.nativeRunning).toBe(true);
    expect(server.dockerRunning).toBe(false);

    // Merge the Docker PR + simulate held Docker deploy pulling image.
    await mergePendingPr(finishedNativePlan);
    server.deployedImageDigest = IMAGE_DIGEST;

    // Second run (cutover): `--plan-only` -> `--approve`
    const preview2 = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      planOnly: true,
      services: makeServices(),
    });
    expect(preview2.outcome).toBe("plan-only");
    expect(preview2.migrationId).toBe(id2);

    const cutover2 = await runGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      otherApps: [],
      approveHashes: preview2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
      services: makeServices(),
    });
    expect(cutover2.outcome).toBe("cut-over");
    expect(cutover2.migrationId).toBe(id2);
    expect(server.dockerRunning).toBe(true);
    expect(server.nativeRunning).toBe(false);
    expect(server.marker).toBe("absent");

    // `--finish --plan-only` -> `--finish --approve --confirm`
    const finishPreview2 = await finishGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      planOnly: true,
      services: makeServices(),
    });
    expect(finishPreview2.outcome).toBe("plan-only");

    const finish2 = await finishGameMigration(deps, {
      github,
      owner: "acme",
      repo: "armar-game",
      remote: FAKE_REMOTE,
      hostAddress: SERVER_IPV4,
      confirm: deployedDocker.app.name,
      approveHashes: finishPreview2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
      services: makeServices(),
    });
    expect(finish2.outcome).toBe("finished");
    expect(server.nativeDataPresent).toBe(false);
    expect(server.dockerRunning).toBe(true);

    const finalDockerPlan = await readArtifact("plan", deps.paths.files.plan);
    expect(gameServerRuntimeOf(finalDockerPlan)).toBe("docker");
    expect(gameServerMigrationOf(finalDockerPlan)).toBeUndefined();
    expect(finalDockerPlan.processes.workers.map((w) => w.name)).toEqual(["agent"]);
    expect(await readFile(deps.paths.files.plan, "utf8")).toContain("runtime: docker");
  });
});
