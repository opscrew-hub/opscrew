/**
 * End-to-end fake-world tests covering a catalog-like game server moving in BOTH directions
 * through the REAL `runDesign`, REAL `renderDeployment` / `renderWorkflowFiles`, and REAL
 * `proposeRenderedDeployFiles` / `publishDeploySetup` against a real local git repository +
 * `FakeGitHub` (issue #632, including review findings 1, 2, 10):
 *
 * 1. Full round-trip: Docker -> native (`design` -> refused by provision/render/workflows ->
 *    `game migrate --plan-only` -> `game migrate --approve` -> real PR merge -> `--finish`) and
 *    back native -> Docker (`design` -> `prepare` -> real PR merge carrying Docker `plan.yaml` ->
 *    cutover -> `--finish`).
 * 2. All 4 `--abort` matrix rows through real `publishDeploySetup`:
 *    - Docker -> native abort before merge (names open PR to close, restores `[agent]` worker)
 *    - Docker -> native abort after merge (publishes real Docker restore PR, restores `[agent]`)
 *    - Native -> Docker abort before merge (removes marker before hold, restores `workers: []`)
 *    - Native -> Docker abort after merge (publishes real native restore PR, restores `workers: []`)
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
import { findExecutable, sha256Hex } from "@opscrew/core";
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
  writeArtifact,
} from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { runAnalyze } from "../analyze";
import { runDesign } from "../design/run";
import { previewDeploymentFiles, runProvision } from "../provision";
import { deploymentRenderContext } from "../provision/render";
import { updateWorkflows } from "../provision/workflows-update";
import { gitClient, prepareRenderedFile } from "../shared";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import {
  createTestPhaseDeps,
  euCatalog,
  FakeGitHub,
  makeRequirements,
  projectRunner,
  SERVER_IPV4,
} from "../testing";
import { a2sConnectionRefused, buildA2sInfoReply, createFakeA2sSockets } from "./__fixtures__/a2s";
import { FakeMigrationGitHub } from "./__fixtures__/plans";
import { abortGameMigration, finishGameMigration, type GameMigrationEndHostApi } from "./end";
import { type PinnedBranchSnapshot, runGameMigration } from "./run";

const execFileAsync = promisify(execFile);
const EXAMPLES = fileURLToPath(new URL("../../../../examples/", import.meta.url));
const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;
const ARCHIVE_SHA = "b".repeat(64);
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

async function runGitRaw(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "OpsCrew Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "OpsCrew Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout;
}

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  return (await runGitRaw(cwd, ...args)).trim();
}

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

  assertExclusive(step: string): void {
    if (this.dockerRunning && this.nativeRunning) {
      throw new Error(`SC-9202 violation during ${step}: Docker and native ran simultaneously`);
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
      checkDockerReleaseCompose: async () => ({ ok: true }),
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
            } else if (phase === "release") {
              if (fromRuntime === "docker") {
                this.nativeRunning = false;
                this.marker = "absent";
                this.dockerRunning = true;
              } else {
                const existing = this.statesById.get(id);
                const held = existing?.events.some((e) => e.phase === "hold") ?? false;
                if (!held) {
                  this.marker = "absent";
                } else {
                  this.dockerRunning = false;
                  this.marker = "empty";
                  this.nativeRunning = true;
                }
              }
              recordEv("release");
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

const DOCKER_DECLARED = [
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

async function setupRoundTripWorld() {
  const base = await mkdtemp(join(tmpdir(), "opscrew-game-roundtrip-"));
  dirs.push(base);
  const remoteDir = join(base, "origin.git");
  const root = join(base, "repo");
  await mkdir(remoteDir, { recursive: true });
  await mkdir(root, { recursive: true });
  await runGit(remoteDir, "init", "--bare", "-b", "main");
  await runGit(root, "init", "-b", "main");
  await runGit(root, "config", "user.name", "OpsCrew Test");
  await runGit(root, "config", "user.email", "test@opscrew.dev");
  await runGit(root, "config", "commit.gpgsign", "false");
  await runGit(root, "remote", "add", "origin", remoteDir);

  await materializeFixture(join(EXAMPLES, "express-api"), root);
  await writeFile(join(root, "Dockerfile"), "FROM gameservermanagers/gameserver:armar\n");

  const deps = await createTestPhaseDeps({
    root,
    version: "0.2.18",
    interactive: false,
    runner: projectRunner(),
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

  await writeDeclaredYaml(DOCKER_DECLARED);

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
      gameRuntime: "docker",
    },
  });
  await writeArtifact("plan", deps.paths.files.plan, deployedDocker);

  // Real rendered files helper using `@opscrew/iac-templates` (proves zero render errors!).
  const renderRealFiles = async (plan: DeployPlan): Promise<readonly RenderedFile[]> => {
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

  // Write initial Docker deploy files and commit everything to real `main` + push to bare `origin`.
  const initFiles = await renderRealFiles(deployedDocker);
  for (const f of initFiles) {
    const prepared = prepareRenderedFile(f, undefined, deps.version);
    await mkdir(dirname(join(root, f.path)), { recursive: true });
    await writeFile(join(root, f.path), prepared.content, "utf8");
  }
  await runGit(root, "add", "-A");
  await runGit(root, "commit", "-q", "-m", "initial deployed docker catalog game");
  await runGit(root, "push", "-q", "-u", "origin", "main");

  const planReader = new FakeMigrationGitHub();
  planReader.setPlan("main", "opscrew/plan.yaml", deployedDocker);
  const fakeGitHubApi = new FakeGitHub();

  const server = new RoundTripFakeServer(deployedDocker.app.name, "armarserver");
  const initBounds = renderGameAgentBounds(deployedDocker);
  server.boundsSha256 = initBounds ? sha256Hex(initBounds.content) : undefined;

  let nowMs = Date.parse("2026-12-26T12:00:00.000Z");

  /** Reads committed files directly from the real `main` branch in git! */
  const readMainSnapshot = async (): Promise<PinnedBranchSnapshot> => {
    const commitSha = await runGit(root, "rev-parse", "main");
    return {
      commitSha,
      read: async (path: string) => {
        try {
          return await runGitRaw(root, "show", `main:${path}`);
        } catch {
          return undefined;
        }
      },
    };
  };

  /**
   * Simulates merging the pull request that REAL `publishDeploySetup` opened on `FakeGitHub`:
   * merges ONLY the PR branch that `publishDeploySetup` actually published (workflow, deploy steps,
   * and `compose.yaml` — NOT `opscrew/plan.yaml` unless the PR itself included `opscrew/plan.yaml`,
   * as `--finish` does). Pass `planForMain` only to test the variant where the user also committed
   * `opscrew/plan.yaml` onto `main` before merging.
   */
  const mergePublishedPr = async (planForMain?: DeployPlan) => {
    expect(fakeGitHubApi.pulls.length).toBeGreaterThan(0);
    const pr = fakeGitHubApi.pulls[fakeGitHubApi.pulls.length - 1];
    if (pr === undefined) throw new Error("expected an open pull request");
    // Keep any uncommitted working-tree plan.yaml so checkout/merge stays clean.
    const workingPlan = await readFile(deps.paths.files.plan, "utf8");
    const workingDeclared = await readFile(deps.paths.files.declared, "utf8");
    await runGit(root, "checkout", "--", "opscrew/plan.yaml", "opscrew/declared.yaml");
    await runGit(root, "checkout", "-q", "main");
    await runGit(root, "merge", "-q", "--no-edit", pr.head);
    if (planForMain !== undefined) {
      await writeArtifact("plan", deps.paths.files.plan, planForMain);
      await runGit(root, "add", "opscrew/plan.yaml");
      const status = await runGit(root, "status", "--porcelain", "opscrew/plan.yaml");
      if (status !== "") {
        await runGit(root, "commit", "-q", "-m", "commit plan.yaml on main");
      }
      planReader.setPlan("main", "opscrew/plan.yaml", planForMain);
    } else {
      const mainPlan = await readArtifact("plan", deps.paths.files.plan);
      planReader.setPlan("main", "opscrew/plan.yaml", mainPlan);
    }
    await runGit(root, "push", "-q", "origin", "main");
    await runGit(root, "branch", "-q", "-D", pr.head);
    await writeFile(deps.paths.files.plan, workingPlan, "utf8");
    await writeFile(deps.paths.files.declared, workingDeclared, "utf8");
    fakeGitHubApi.pulls.length = 0;
  };

  /** Syncs a finished plan + its rendered deploy files onto `main` cleanly. */
  const commitPlanAndFilesToMain = async (plan: DeployPlan) => {
    const workingDeclared = await readFile(deps.paths.files.declared, "utf8");
    const currentBranch = await runGit(root, "rev-parse", "--abbrev-ref", "HEAD");
    if (currentBranch !== "main") {
      await runGit(root, "checkout", "-q", "main");
    }
    await writeArtifact("plan", deps.paths.files.plan, plan);
    const files = await renderRealFiles(plan);
    for (const f of files) {
      const prepared = prepareRenderedFile(f, undefined, deps.version);
      await mkdir(dirname(join(root, f.path)), { recursive: true });
      await writeFile(join(root, f.path), prepared.content, "utf8");
    }
    await runGit(root, "add", "-A");
    const status = await runGit(root, "status", "--porcelain");
    if (status !== "") {
      await runGit(root, "commit", "-q", "-m", "sync finished runtime on main");
    }
    await runGit(root, "push", "-q", "origin", "main");
    planReader.setPlan("main", "opscrew/plan.yaml", plan);
    await writeFile(deps.paths.files.declared, workingDeclared, "utf8");
  };

  /**
   * Services wired to the REAL `proposeRenderedDeployFiles` / `publishDeploySetup` (NO
   * `proposeDeployFiles` mock!) via real `gitClient(deps)` + `FakeGitHub`.
   */
  const makeServices = () => ({
    host: server.asHostApi(),
    git: gitClient(deps),
    githubSetup: {
      api: fakeGitHubApi,
      owner: "acme",
      repo: "armar-game",
      defaultBranch: "main",
    },
    createSocket: server.a2s.createSocket,
    a2sDeadlineMs: 50,
    now: () => nowMs,
    sleep: async (ms: number) => {
      nowMs += ms;
    },
    readBranchSnapshot: readMainSnapshot,
    renderDeployFiles: renderRealFiles,
    findOpenPullRequest: async () => {
      const idx = fakeGitHubApi.pulls.length - 1;
      const open = idx >= 0 ? fakeGitHubApi.pulls[idx] : undefined;
      return open === undefined
        ? undefined
        : {
            url: `https://github.com/acme/armar-game/pull/${idx + 1}`,
            number: idx + 1,
            title: open.title,
          };
    },
    runDeployWorkflow: async ({ plan }: { plan: DeployPlan }) => {
      server.dockerRunning = true;
      const bounds = renderGameAgentBounds(plan);
      server.boundsSha256 = bounds ? sha256Hex(bounds.content) : undefined;
    },
  });

  return {
    root,
    deps,
    deployedDocker,
    planReader,
    fakeGitHubApi,
    server,
    writeDeclaredYaml,
    mergePublishedPr,
    commitPlanAndFilesToMain,
    makeServices,
  };
}

describe.skipIf(!findExecutable("git"))(
  "end-to-end fake-world game runtime migration in BOTH directions through real publishDeploySetup (issue #632)",
  () => {
    it("runs design -> game migrate -> real PR -> --finish from Docker to native AND back to Docker on a catalog-like game", async () => {
      const w = await setupRoundTripWorld();

      // =========================================================================
      // DIRECTION 1: Docker -> native LinuxGSM
      // =========================================================================
      await w.writeDeclaredYaml([
        ...DOCKER_DECLARED,
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
      ]);
      const designedNative = await runDesign(w.deps, { catalog: euCatalog() });
      expect(designedNative.plan.gameServer?.runtime).toBe("linuxgsm");
      expect(designedNative.plan.processes.workers).toEqual([]);
      expect(designedNative.plan.gameServer?.agent?.worldDir).toBe("profile");

      // Operational commands refuse to apply the unmigrated Docker -> native switch!
      for (const attempt of [
        () => runProvision(w.deps, { planOnly: true }),
        () => runProvision(w.deps),
        () => previewDeploymentFiles(w.deps),
        () => updateWorkflows(w.deps),
      ]) {
        await expect(attempt()).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          hint: expect.stringContaining("opscrew game migrate"),
        });
      }

      // `game migrate --plan-only` (deterministic id, NO randomBytes override!)
      const preview1 = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: w.makeServices(),
      });
      expect(preview1.outcome).toBe("plan-only");
      const id1 = preview1.migrationId;
      expect(id1).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);

      // Approve using exact hashes printed by `--plan-only`; publishes PR via REAL publishDeploySetup!
      const cutover1 = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: preview1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: w.makeServices(),
      });
      expect(cutover1.outcome).toBe("cut-over");
      expect(cutover1.migrationId).toBe(id1);
      expect(w.server.nativeRunning).toBe(true);
      expect(w.server.dockerRunning).toBe(false);
      // Real publishDeploySetup opened a pull request on FakeGitHub!
      expect(w.fakeGitHubApi.pulls).toHaveLength(1);
      expect(cutover1.proposal?.kind).toBe("proposed");

      // Merge ONLY what publishDeploySetup really published (workflow, deploy steps, compose.yaml —
      // `opscrew/plan.yaml` stays Docker on `main` until `--finish` publishes it; re-review finding 7).
      await w.mergePublishedPr();

      // `--finish --plan-only` -> `--finish --approve --confirm`
      const finishPreview1 = await finishGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: w.makeServices(),
      });
      expect(finishPreview1.outcome).toBe("plan-only");

      const finish1 = await finishGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        confirm: w.deployedDocker.app.name,
        approveHashes: finishPreview1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: w.makeServices(),
      });
      expect(finish1.outcome).toBe("finished");
      expect(w.server.dockerDataPresent).toBe(false);
      expect(w.server.nativeRunning).toBe(true);

      const finishedNativePlan = await readArtifact("plan", w.deps.paths.files.plan);
      expect(gameServerRuntimeOf(finishedNativePlan)).toBe("linuxgsm");
      expect(gameServerMigrationOf(finishedNativePlan)).toBeUndefined();
      expect(finishedNativePlan.deployment.gameRuntime).toBe("linuxgsm");
      expect(finishedNativePlan.deployment.provisionedPlanSha256).toBe(
        provisionedPlanSha256(finishedNativePlan, w.deps.version),
      );
      // `--finish` itself published the updated `opscrew/plan.yaml` in a real PR; merge it!
      expect(w.fakeGitHubApi.pulls).toHaveLength(1);
      await w.mergePublishedPr();

      // =========================================================================
      // DIRECTION 2: native LinuxGSM -> Docker
      // =========================================================================
      await w.writeDeclaredYaml([
        ...DOCKER_DECLARED,
        "game:",
        "  runtime: docker",
        "  console: linuxgsm",
      ]);
      const designedDocker = await runDesign(w.deps, { catalog: euCatalog() });
      expect(designedDocker.plan.gameServer?.runtime).toBe("docker");
      expect(designedDocker.plan.processes.workers.map((wk) => wk.name)).toEqual(["agent"]);
      expect(designedDocker.plan.gameServer?.agent?.appDataPath).toBe("/data");
      expect(designedDocker.plan.gameServer?.agent?.worldDir).toBe("serverfiles/profile");
      expect(designedDocker.plan.gameServer?.agent?.updateLimits?.buildMarkerPath).toBe(
        "serverfiles/version.txt",
      );

      // First run (prepare): `--plan-only` -> `--approve` (publishes Docker PR via REAL publishDeploySetup!)
      const prepPreview = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: w.makeServices(),
      });
      expect(prepPreview.outcome).toBe("plan-only");
      const id2 = prepPreview.migrationId;
      expect(id2).toMatch(/^m-[0-9]{8}-[0-9a-f]{6}$/);
      expect(id2).not.toBe(id1);

      const prepared = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: prepPreview.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: w.makeServices(),
      });
      expect(prepared.outcome).toBe("pr-pending");
      expect(prepared.migrationId).toBe(id2);
      expect(w.server.marker).toBe("empty");
      expect(w.server.nativeRunning).toBe(true);
      expect(w.server.dockerRunning).toBe(false);
      expect(w.fakeGitHubApi.pulls).toHaveLength(1);

      // Merge ONLY what publishDeploySetup really published (Docker workflow & compose.yaml —
      // `main`'s `opscrew/plan.yaml` stays native until `--finish` publishes it; re-review finding 7)
      // and simulate held Docker deploy pulling the image.
      await w.mergePublishedPr();
      w.server.deployedImageDigest = IMAGE_DIGEST;

      // Second run (cutover): `--plan-only` -> `--approve`
      const preview2 = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: w.makeServices(),
      });
      expect(preview2.outcome).toBe("plan-only");
      expect(preview2.migrationId).toBe(id2);

      const cutover2 = await runGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: preview2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: w.makeServices(),
      });
      expect(cutover2.outcome).toBe("cut-over");
      expect(cutover2.migrationId).toBe(id2);
      expect(w.server.dockerRunning).toBe(true);
      expect(w.server.nativeRunning).toBe(false);
      expect(w.server.marker).toBe("absent");

      // `--finish --plan-only` -> `--finish --approve --confirm`
      const finishPreview2 = await finishGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: w.makeServices(),
      });
      expect(finishPreview2.outcome).toBe("plan-only");

      const finish2 = await finishGameMigration(w.deps, {
        github: w.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        confirm: w.deployedDocker.app.name,
        approveHashes: finishPreview2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: w.makeServices(),
      });
      expect(finish2.outcome).toBe("finished");
      expect(w.server.nativeDataPresent).toBe(false);
      expect(w.server.dockerRunning).toBe(true);

      const finalDockerPlan = await readArtifact("plan", w.deps.paths.files.plan);
      expect(gameServerRuntimeOf(finalDockerPlan)).toBe("docker");
      expect(gameServerMigrationOf(finalDockerPlan)).toBeUndefined();
      expect(finalDockerPlan.deployment.gameRuntime).toBe("docker");
      expect(finalDockerPlan.processes.workers.map((wk) => wk.name)).toEqual(["agent"]);
      expect(await readFile(w.deps.paths.files.plan, "utf8")).toContain("runtime: docker");
    }, 120_000);

    it("Docker -> native --abort before merge AND after merge through real publishDeploySetup (restores Docker [agent] worker)", async () => {
      // --- Row 1: Docker -> native --abort BEFORE merge ---
      const wBefore = await setupRoundTripWorld();
      await wBefore.writeDeclaredYaml([
        ...DOCKER_DECLARED,
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
      ]);
      await runDesign(wBefore.deps, { catalog: euCatalog() });
      const prev1 = await runGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: wBefore.makeServices(),
      });
      const cut1 = await runGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: prev1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wBefore.makeServices(),
      });
      expect(cut1.outcome).toBe("cut-over");
      expect(wBefore.fakeGitHubApi.pulls).toHaveLength(1);
      const openPrUrl = "https://github.com/acme/armar-game/pull/1";

      const abortPrev1 = await abortGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: wBefore.makeServices(),
      });
      const aborted1 = await abortGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        approveHashes: abortPrev1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wBefore.makeServices(),
      });
      expect(aborted1.outcome).toBe("aborted");
      expect(wBefore.server.dockerRunning).toBe(true);
      expect(wBefore.server.nativeRunning).toBe(false);
      expect(aborted1.openPr?.url).toBe(openPrUrl);
      expect(aborted1.proposal).toBeUndefined();
      const restoredBefore = await readArtifact("plan", wBefore.deps.paths.files.plan);
      expect(gameServerRuntimeOf(restoredBefore)).toBe("docker");
      expect(restoredBefore.processes.workers.map((wk) => wk.name)).toEqual(["agent"]);

      // --- Row 2: Docker -> native --abort AFTER merge (opens real Docker restore PR!) ---
      const wAfter = await setupRoundTripWorld();
      await wAfter.writeDeclaredYaml([
        ...DOCKER_DECLARED,
        "game:",
        "  runtime: linuxgsm",
        "  linuxgsm: { serverScript: armarserver }",
      ]);
      await runDesign(wAfter.deps, { catalog: euCatalog() });
      const prev2 = await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: wAfter.makeServices(),
      });
      await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: prev2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wAfter.makeServices(),
      });
      const nativePlanAfterCut = await readArtifact("plan", wAfter.deps.paths.files.plan);
      await wAfter.mergePublishedPr(nativePlanAfterCut);

      const abortPrev2 = await abortGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: wAfter.makeServices(),
      });
      const aborted2 = await abortGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        approveHashes: abortPrev2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wAfter.makeServices(),
      });
      expect(aborted2.outcome).toBe("aborted");
      expect(aborted2.proposal?.kind).toBe("proposed");
      expect(wAfter.fakeGitHubApi.pulls).toHaveLength(1);
      expect(wAfter.server.dockerRunning).toBe(true);
      expect(wAfter.server.nativeRunning).toBe(false);
      const restoredAfter = await readArtifact("plan", wAfter.deps.paths.files.plan);
      expect(gameServerRuntimeOf(restoredAfter)).toBe("docker");
      expect(restoredAfter.processes.workers.map((wk) => wk.name)).toEqual(["agent"]);
    }, 120_000);

    it("native -> Docker --abort before merge AND after merge through real publishDeploySetup (restores native workers: [] and opens native restore PR)", async () => {
      /** Brings a fresh world onto a finished, provisioned native LinuxGSM deployment on `main`. */
      const setupNativeWorld = async () => {
        const w = await setupRoundTripWorld();
        await w.writeDeclaredYaml([
          ...DOCKER_DECLARED,
          "game:",
          "  runtime: linuxgsm",
          "  linuxgsm: { serverScript: armarserver }",
        ]);
        const designed = await runDesign(w.deps, { catalog: euCatalog() });
        const nativeProvisioned = DeployPlanSchema.parse({
          ...designed.plan,
          deployment: {
            ...designed.plan.deployment,
            provisionedPlanSha256: provisionedPlanSha256(designed.plan, w.deps.version),
            provisionedBy: w.deps.version,
            gameRuntime: "linuxgsm",
          },
        });
        await w.commitPlanAndFilesToMain(nativeProvisioned);
        w.server.dockerRunning = false;
        w.server.dockerDataPresent = false;
        w.server.nativeRunning = true;
        w.server.nativeInstalled = true;
        w.server.nativeAgentInstalled = true;
        w.server.nativeDataPresent = true;
        const bounds = renderGameAgentBounds(nativeProvisioned);
        w.server.boundsSha256 = bounds ? sha256Hex(bounds.content) : undefined;
        // Switch declared.yaml back to Docker (adding `agent` worker back) and run design!
        await w.writeDeclaredYaml([
          ...DOCKER_DECLARED,
          "game:",
          "  runtime: docker",
          "  console: linuxgsm",
        ]);
        await runDesign(w.deps, { catalog: euCatalog() });
        return w;
      };

      // --- Row 3: Native -> Docker --abort BEFORE merge (prepare ran, hold did not) ---
      const wBefore = await setupNativeWorld();
      const prepPrev = await runGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: wBefore.makeServices(),
      });
      const prepped = await runGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: prepPrev.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wBefore.makeServices(),
      });
      expect(prepped.outcome).toBe("pr-pending");
      expect(wBefore.fakeGitHubApi.pulls).toHaveLength(1);
      const openDockerPrUrl = "https://github.com/acme/armar-game/pull/1";

      const abortPrev1 = await abortGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: wBefore.makeServices(),
      });
      const aborted1 = await abortGameMigration(wBefore.deps, {
        github: wBefore.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        approveHashes: abortPrev1.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wBefore.makeServices(),
      });
      expect(aborted1.outcome).toBe("aborted");
      expect(aborted1.beforeHold).toBe(true);
      expect(wBefore.server.marker).toBe("absent");
      expect(wBefore.server.nativeRunning).toBe(true);
      expect(aborted1.openPr?.url).toBe(openDockerPrUrl);
      const restoredNativeBefore = await readArtifact("plan", wBefore.deps.paths.files.plan);
      expect(gameServerRuntimeOf(restoredNativeBefore)).toBe("linuxgsm");
      expect(restoredNativeBefore.processes.workers).toEqual([]);

      // --- Row 4: Native -> Docker --abort AFTER merge + cutover (real native restore PR via publishDeploySetup!) ---
      const wAfter = await setupNativeWorld();
      const prepPrev2 = await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: wAfter.makeServices(),
      });
      await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: prepPrev2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wAfter.makeServices(),
      });
      // Merge Docker PR carrying the Docker `plan.yaml` onto `main`, then complete cutover.
      const dockerPlanAfterPrepare = await readArtifact("plan", wAfter.deps.paths.files.plan);
      await wAfter.mergePublishedPr(dockerPlanAfterPrepare);
      wAfter.server.deployedImageDigest = IMAGE_DIGEST;

      const cutPrev2 = await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        planOnly: true,
        services: wAfter.makeServices(),
      });
      const cut2 = await runGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        otherApps: [],
        approveHashes: cutPrev2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wAfter.makeServices(),
      });
      expect(cut2.outcome).toBe("cut-over");
      expect(wAfter.server.dockerRunning).toBe(true);
      expect(wAfter.server.nativeRunning).toBe(false);

      // Abort AFTER merge: restores native `plan.yaml` (`workers: []`) AND publishes real native
      // restore PR through `publishDeploySetup` (proving `allowGameRuntimeSwitch: true`!).
      const abortPrev2 = await abortGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        planOnly: true,
        services: wAfter.makeServices(),
      });
      const aborted2 = await abortGameMigration(wAfter.deps, {
        github: wAfter.planReader,
        owner: "acme",
        repo: "armar-game",
        remote: FAKE_REMOTE,
        hostAddress: SERVER_IPV4,
        approveHashes: abortPrev2.plans.filter((p) => p.hasChanges).map((p) => p.hash),
        services: wAfter.makeServices(),
      });
      expect(aborted2.outcome).toBe("aborted");
      expect(aborted2.proposal?.kind).toBe("proposed");
      expect(wAfter.fakeGitHubApi.pulls).toHaveLength(1);
      expect(wAfter.server.nativeRunning).toBe(true);
      expect(wAfter.server.dockerRunning).toBe(false);
      const restoredNativeAfter = await readArtifact("plan", wAfter.deps.paths.files.plan);
      expect(gameServerRuntimeOf(restoredNativeAfter)).toBe("linuxgsm");
      expect(restoredNativeAfter.processes.workers).toEqual([]);
    }, 120_000);
  },
);
