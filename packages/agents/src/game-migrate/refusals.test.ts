import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DOCKER_LINUXGSM_ENV_PATHS,
  type GameMigrateInspectResult,
} from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, portainerPlan } from "../testing";
import {
  designGamePlanPair,
  FakeMigrationGitHub,
  FakeMigrationServer,
  type FixtureGameId,
  fixtureGamePassword,
  makeBaselineProbe,
  makeInspectFixture,
  memoryChangedPlanPair,
  mismatchedPortPlanPair,
} from "./__fixtures__/plans";
import { previewGameMigration } from "./preview";
import {
  type A2SBaselineProbeOutcome,
  evaluateGameMigrationRefusals,
  evaluatePlanRefusals,
  type GameMigrationRefusalCode,
} from "./refusals";

/** Captures a deterministic SHA-256 snapshot of every file under `root` to prove zero disk writes. */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(full, nextRel);
      } else if (entry.isFile()) {
        const bytes = await readFile(full);
        out[nextRel] = createHash("sha256").update(bytes).digest("hex");
      }
    }
  }
  await walk(root, "");
  return out;
}

interface RunRefusalScenarioOptions {
  gameId?: FixtureGameId;
  direction?: "docker-to-native" | "native-to-docker";
  mutateSource?: (plan: DeployPlan) => DeployPlan;
  mutateDest?: (plan: DeployPlan) => DeployPlan;
  inspectOverrides?: Partial<GameMigrateInspectResult>;
  baseline?: A2SBaselineProbeOutcome;
  otherApps?: readonly string[];
  removeDockerfile?: boolean;
  sourceHasScriptConfigDir?: boolean;
  existingCarriedPaths?: ReadonlySet<string>;
  verifyDestinationImage?: boolean;
}

/**
 * Runs the full `previewGameMigration` pipeline end-to-end on a temp working copy, fake GitHub,
 * and fake server, asserting that:
 * 1. it rejects with `OpsCrewError("PHASE_PRECONDITION")` naming what to do next;
 * 2. the fake server recorded zero applies;
 * 3. the fake GitHub recorded zero writes;
 * 4. the working copy is byte-for-byte identical before and after;
 * 5. no fixture secret appears in the error message or hint.
 */
async function expectRefusedWithNoChanges(
  options: RunRefusalScenarioOptions,
  expectedCode: GameMigrationRefusalCode,
  expectedMessagePattern: RegExp,
  expectedHintPattern: RegExp,
): Promise<OpsCrewError> {
  const gameId = options.gameId ?? "armarserver";
  const direction = options.direction ?? "docker-to-native";
  const pair = await designGamePlanPair(gameId, { direction });
  const rawSource = direction === "docker-to-native" ? pair.docker : pair.native;
  const rawDest = direction === "docker-to-native" ? pair.native : pair.docker;
  const source = options.mutateSource ? options.mutateSource(rawSource) : rawSource;
  const dest = options.mutateDest ? options.mutateDest(rawDest) : rawDest;

  const secret = fixtureGamePassword();
  const deps = await createTestPhaseDeps();
  await writeArtifact("plan", deps.paths.files.plan, dest);
  if (!options.removeDockerfile) {
    await writeFile(
      join(deps.paths.root, "Dockerfile"),
      `FROM gameservermanagers/gameserver:${gameId === "armarserver" ? "armar" : "vh"}\n`,
      "utf8",
    );
  } else {
    await rm(join(deps.paths.root, "Dockerfile"), { force: true });
  }

  const github = new FakeMigrationGitHub();
  github.setPlan(dest.cicd.branch, "opscrew/plan.yaml", source);
  const server = new FakeMigrationServer();
  const inspect = makeInspectFixture(gameId, direction, options.inspectOverrides);
  const beforeTree = await snapshotTree(deps.paths.root);

  let caught: unknown;
  try {
    await previewGameMigration(deps, {
      github,
      owner: "acme",
      repo: `${gameId}-repo`,
      planOnly: true,
      inspect: async () => {
        server.recordInspect("inspect");
        return inspect;
      },
      probeBaseline: makeBaselineProbe(gameId, options.baseline),
      otherApps: options.otherApps ?? [],
      ...(options.sourceHasScriptConfigDir !== undefined
        ? { sourceHasScriptConfigDir: options.sourceHasScriptConfigDir }
        : {}),
      ...(options.existingCarriedPaths !== undefined
        ? { existingCarriedPaths: options.existingCarriedPaths }
        : {}),
      ...(options.verifyDestinationImage !== undefined
        ? { verifyDestinationImage: options.verifyDestinationImage }
        : {}),
    });
  } catch (error) {
    caught = error;
  }

  // Verify the pure evaluator also surfaces the expected refusal code.
  const refusals = evaluateGameMigrationRefusals({
    source,
    destination: dest,
    inspect,
    baseline:
      options.baseline ?? (await makeBaselineProbe(gameId)({ port: 17777, protocol: "a2s" })),
    otherApps: options.otherApps ?? [],
    dockerfileExists: !options.removeDockerfile,
    dockerfilePath: "Dockerfile",
    sourceHasScriptConfigDir: options.sourceHasScriptConfigDir,
    existingCarriedPaths: options.existingCarriedPaths,
    verifyDestinationImage: options.verifyDestinationImage,
  });
  expect(refusals.map((r) => r.code)).toContain(expectedCode);

  expect(caught).toBeInstanceOf(OpsCrewError);
  const err = caught as OpsCrewError;
  expect(err.code).toBe("PHASE_PRECONDITION");
  expect(err.message).toMatch(expectedMessagePattern);
  expect(err.message).toContain("Nothing was changed.");
  expect(err.hint).toBeDefined();
  expect(err.hint ?? "").toMatch(expectedHintPattern);

  // SC-9205: refusals change nothing.
  expect(server.applies).toEqual([]);
  expect(github.writes).toEqual([]);
  const afterTree = await snapshotTree(deps.paths.root);
  expect(afterTree).toEqual(beforeTree);

  // SC-9207: zero secret leakage.
  expect(err.message).not.toContain(secret);
  expect(err.hint ?? "").not.toContain(secret);

  return err;
}

function requireAgent(plan: DeployPlan) {
  const agent = plan.gameServer?.agent;
  if (agent === undefined) throw new Error("expected fixture plan to have gameServer.agent");
  return agent;
}

function requireBuild(plan: DeployPlan) {
  const build = plan.app.build;
  if (build === undefined) throw new Error("expected fixture plan to have app.build");
  return build;
}

describe("game-migrate refusals (T9209, FR-9212, SC-9205)", () => {
  it("refuses a target that is not a cloud VPS or standalone own server (e.g. Portainer)", async () => {
    const pPlan = portainerPlan();
    await expectRefusedWithNoChanges(
      {
        mutateSource: () => pPlan,
        mutateDest: () => pPlan,
      },
      "unsupported-target",
      /cloud server.*own server|portainer/i,
      /opscrew retarget|cloud server/i,
    );
  });

  it("refuses when the plans do not change gameServer.runtime", async () => {
    await expectRefusedWithNoChanges(
      {
        direction: "docker-to-native",
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              runtime: "docker",
              agent: {
                ...requireAgent(dest),
                appDataPath: "/data",
                worldDir: "serverfiles/profile",
              },
            },
          }),
      },
      "same-runtime",
      /both.*docker|does not change/i,
      /declared\.yaml|opscrew design|plan\.yaml/i,
    );
  });

  it("refuses when the plans also change memory (memoryChangedPlanPair)", async () => {
    const { docker, native } = await memoryChangedPlanPair("armarserver");
    await expectRefusedWithNoChanges(
      {
        mutateSource: () => docker,
        mutateDest: () => native,
      },
      "extra-plan-changes",
      /app\.memoryMb/i,
      /opscrew provision|--finish/i,
    );
  });

  it("refuses when the plans also change gameServer.agent.allowedActions, query.port, backupLimits, or dataDir", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                allowedActions: [
                  "status",
                  "start",
                  "stop",
                  "restart",
                  "world-backup",
                  "console-stream",
                ],
              },
            },
          }),
      },
      "extra-plan-changes",
      /allowedActions/i,
      /opscrew provision|--finish/i,
    );

    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                query: { protocol: "a2s", port: 27015 },
              },
            },
          }),
      },
      "extra-plan-changes",
      /gameServer\.agent\.query/i,
      /opscrew provision|--finish/i,
    );

    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                backupLimits: { dir: "world-backups", maxCount: 25, minFreeDiskMb: 1024 },
              },
            },
          }),
      },
      "extra-plan-changes",
      /gameServer\.agent\.backupLimits/i,
      /opscrew provision|--finish/i,
    );

    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                dataDir: "other-data",
              },
            },
          }),
      },
      "extra-plan-changes",
      /gameServer\.agent\.dataDir/i,
      /opscrew provision|--finish/i,
    );
  });

  it("refuses a Docker side with the game agent disabled", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            gameServer: { runtime: "docker" },
          }),
      },
      "docker-agent-disabled",
      /gameServer\.agent.*enabled/i,
      /enable.*gameServer\.agent|opscrew provision/i,
    );
  });

  it("refuses a Docker side whose appDataPath is not /data", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            gameServer: {
              runtime: "docker",
              agent: { ...requireAgent(src), appDataPath: "/game-data" },
            },
          }),
      },
      "docker-app-data-path",
      /appDataPath.*\/data/i,
      /\/data/i,
    );
  });

  it("refuses a Docker side whose console is not linuxgsm", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            gameServer: {
              runtime: "docker",
              agent: { ...requireAgent(src), console: "attach" },
            },
          }),
      },
      "docker-console-not-linuxgsm",
      /console.*linuxgsm/i,
      /console.*linuxgsm/i,
    );
  });

  it("refuses a Docker image whose LGSM_* paths differ from research.md R3", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          imageEnv: {
            GAMESERVER: "armarserver",
            ...DOCKER_LINUXGSM_ENV_PATHS,
            LGSM_CONFIG: "/custom/config-lgsm",
          },
        },
      },
      "docker-image-incompatible",
      /LGSM_CONFIG.*\/data\/config-lgsm/i,
      /docker-linuxgsm|GAMESERVER|LGSM_/i,
    );
  });

  it("refuses when the Docker image GAMESERVER differs from the native serverScript", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          imageEnv: {
            GAMESERVER: "vhserver",
            ...DOCKER_LINUXGSM_ENV_PATHS,
          },
        },
      },
      "game-script-mismatch",
      /vhserver.*armarserver/i,
      /same game|serverScript|Dockerfile/i,
    );
  });

  it("refuses a source without config-lgsm/<script>/ or with an empty serverfiles folder", async () => {
    await expectRefusedWithNoChanges(
      {
        sourceHasScriptConfigDir: false,
      },
      "source-layout-missing",
      /config-lgsm\/armarserver/i,
      /config-lgsm|start the game/i,
    );

    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: {
            ...makeInspectFixture("armarserver", "docker-to-native").source,
            entries: [
              { name: "config-lgsm", kind: "dir", bytes: 4096, files: 2 },
              { name: "serverfiles", kind: "dir", bytes: 0, files: 0 },
            ],
          },
        },
      },
      "source-layout-missing",
      /non-empty.*serverfiles|serverfiles.*missing/i,
      /serverfiles|install/i,
    );
  });

  it("refuses a Docker destination whose builder is not own-dockerfile or whose Dockerfile is missing", async () => {
    await expectRefusedWithNoChanges(
      {
        gameId: "vhserver",
        direction: "native-to-docker",
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            app: {
              ...dest.app,
              build: {
                ...requireBuild(dest),
                builder: "railpack",
                chosen: "auto",
              },
            },
          }),
      },
      "docker-destination-dockerfile",
      /own-dockerfile/i,
      /Dockerfile|opscrew design/i,
    );

    await expectRefusedWithNoChanges(
      {
        gameId: "vhserver",
        direction: "native-to-docker",
        removeDockerfile: true,
      },
      "docker-destination-dockerfile",
      /Dockerfile.*missing|not found/i,
      /Dockerfile|LinuxGSM/i,
    );
  });

  it("refuses a native source whose game user has a crontab and names the command that lists it", async () => {
    await expectRefusedWithNoChanges(
      {
        gameId: "vhserver",
        direction: "native-to-docker",
        inspectOverrides: {
          source: {
            ...makeInspectFixture("vhserver", "native-to-docker").source,
            hasCrontab: true,
          },
        },
      },
      "native-crontab-present",
      /gamesrv-valheim.*crontab/i,
      /crontab -u gamesrv-valheim -l/i,
    );
  });

  it("refuses hytserver on the denylist", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              linuxgsm: { serverScript: "hytserver" },
            },
          }),
        inspectOverrides: {
          imageEnv: {
            GAMESERVER: "hytserver",
            ...DOCKER_LINUXGSM_ENV_PATHS,
          },
        },
      },
      "denied-game",
      /hytserver.*machine id|denylist/i,
      /cannot be migrated|fresh/i,
    );
  });

  it("refuses when gameServer.agent.query is missing", async () => {
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) => {
          const { query: _q, ...agentRest } = requireAgent(src);
          return DeployPlanSchema.parse({
            ...src,
            gameServer: { ...src.gameServer, agent: agentRest },
          });
        },
        mutateDest: (dest) => {
          const { query: _q, ...agentRest } = requireAgent(dest);
          return DeployPlanSchema.parse({
            ...dest,
            gameServer: { ...dest.gameServer, agent: agentRest },
          });
        },
      },
      "query-not-configured",
      /gameServer\.agent\.query/i,
      /protocol.*a2s|query/i,
    );
  });

  it("refuses a public port whose containerPort differs from port (mismatchedPortPlanPair)", async () => {
    const { docker, native } = await mismatchedPortPlanPair("armarserver");
    await expectRefusedWithNoChanges(
      {
        mutateSource: () => docker,
        mutateDest: () => native,
      },
      "public-port-mismatch",
      /2001\/udp.*containerPort/i,
      /containerPort.*port|app\.publicPorts/i,
    );
  });

  it("refuses when the query port or A2S-advertised game port is not in app.publicPorts", async () => {
    // Query port missing from app.publicPorts
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            app: { ...src.app, publicPorts: [{ port: 2001, protocol: "udp" }] },
          }),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            app: { ...dest.app, publicPorts: [{ port: 2001, protocol: "udp" }] },
          }),
      },
      "public-port-mismatch",
      /17777\/udp.*app\.publicPorts/i,
      /app\.publicPorts/i,
    );

    // Advertised A2S gamePort missing from app.publicPorts
    await expectRefusedWithNoChanges(
      {
        baseline: {
          ok: true,
          baseline: {
            map: "Everon",
            folder: "armareforger",
            game: "Arma Reforger",
            maxPlayers: 32,
            gamePort: 9999,
          },
        },
      },
      "public-port-mismatch",
      /9999.*app\.publicPorts/i,
      /app\.publicPorts/i,
    );
  });

  it("refuses when the source game is not running", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          containers: [{ name: "reforger-app-1", service: "app", state: "exited", ports: "" }],
        },
      },
      "source-not-running",
      /not running/i,
      /opscrew start|start the game/i,
    );

    await expectRefusedWithNoChanges(
      {
        gameId: "vhserver",
        direction: "native-to-docker",
        inspectOverrides: {
          unit: {
            loadState: "loaded",
            activeState: "inactive",
            subState: "dead",
            enabled: "enabled",
            restarts: 0,
            activeEnterMonotonicUsec: 0,
            agentActiveState: "inactive",
            gameProcesses: 0,
          },
        },
      },
      "source-not-running",
      /not running/i,
      /opscrew start|systemctl start/i,
    );
  });

  it("refuses when the source game does not answer A2S from this computer", async () => {
    await expectRefusedWithNoChanges(
      {
        baseline: { ok: false, reason: "timed out after 3s on 17777/udp" },
      },
      "a2s-baseline-failed",
      /did not answer A2S|17777/i,
      /firewall|running|query port/i,
    );
  });

  it("refuses a shared native destination (other apps or target.shares) and offers opscrew retarget then opscrew game migrate", async () => {
    // Case A: other OpsCrew apps on the server
    const errOther = await expectRefusedWithNoChanges(
      {
        otherApps: ["web-blog"],
      },
      "shared-native-destination",
      /other OpsCrew app.*web-blog/i,
      /opscrew retarget.*opscrew game migrate/i,
    );
    expect(errOther.hint).toContain("opscrew retarget");
    expect(errOther.hint).toContain("opscrew game migrate");

    // Case B: target.shares set on the Docker source running on a shared own server
    const errShares = await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            target: {
              provider: "own",
              mode: "vps-compose",
              arch: "amd64",
              access: "public",
              edge: "caddy",
              shares: { app: "first-app", provider: "hetzner" },
            },
          }),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            target: {
              provider: "own",
              mode: "vps-compose",
              arch: "amd64",
              access: "public",
              edge: "caddy",
            },
          }),
      },
      "shared-native-destination",
      /shares.*first-app/i,
      /opscrew retarget.*opscrew game migrate/i,
    );
    expect(errShares.hint).toContain("opscrew retarget");
    expect(errShares.hint).toContain("opscrew game migrate");
  });

  it("refuses when the destination folder holds an earlier attempt's copy and names --discard", async () => {
    const err = await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          destination: {
            state: "earlier-attempt",
            earlierAttemptId: "m-20261217-1a2b3c",
            earlierAttemptStatus: "rolled-back",
          },
        },
      },
      "destination-earlier-attempt",
      /earlier.*attempt.*m-20261217-1a2b3c/i,
      /opscrew game migrate --discard/i,
    );
    expect(err.hint).toContain("--discard");
  });

  it("refuses when the destination folder holds other files and tells the owner to move them away", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          destination: { state: "other-files", owner: "root:root", mode: "755" },
        },
      },
      "destination-not-empty",
      /already holds files/i,
      /move.*away|remove/i,
    );
  });

  it("refuses when free disk space is below twice the carried set plus reserve, showing the numbers", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          diskFree: {
            backup: {
              filesystem: "/dev/sda1",
              availableBytes: 2 * 1024 * 1024 * 1024,
              mountPoint: "/",
            },
            destination: {
              filesystem: "/dev/sda1",
              availableBytes: 2 * 1024 * 1024 * 1024,
              mountPoint: "/",
            },
          },
        },
      },
      "insufficient-disk-space",
      /free.*GB.*need|GB free/i,
      /free.*space|resize/i,
    );
  });

  it("refuses when a carried symbolic link leaves the game home", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: {
            ...makeInspectFixture("armarserver", "docker-to-native").source,
            linksOutside: ["serverfiles/bad-link"],
          },
        },
      },
      "links-outside-home",
      /serverfiles\/bad-link/i,
      /remove|inside the game home/i,
    );
  });

  it("refuses when a carried text file names the old home's absolute path, listing the files", async () => {
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: {
            ...makeInspectFixture("armarserver", "docker-to-native").source,
            oldPathFiles: ["serverfiles/armarserver_config.json"],
          },
        },
      },
      "old-paths-in-config",
      /serverfiles\/armarserver_config\.json/i,
      /replace|relative path|\/data/i,
    );
  });

  it("refuses when a destination agent path names nothing in the carried set after renames", async () => {
    // Docker -> native where worldDir has double `serverfiles/` prefix (matching source canonically
    // so the carried-set check fires directly)
    await expectRefusedWithNoChanges(
      {
        direction: "docker-to-native",
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            gameServer: {
              ...src.gameServer,
              agent: {
                ...requireAgent(src),
                worldDir: "serverfiles/serverfiles/profile",
              },
            },
          }),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                worldDir: "serverfiles/profile",
              },
            },
          }),
      },
      "agent-paths-not-carried",
      /worldDir.*serverfiles\/profile/i,
      /serverfiles|profile/i,
    );

    // Native -> Docker with existingCarriedPaths missing worldDir path (matching canonically)
    await expectRefusedWithNoChanges(
      {
        gameId: "vhserver",
        direction: "native-to-docker",
        existingCarriedPaths: new Set(["serverfiles/other-worlds"]),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                allowedActions: ["status", "start", "stop", "restart", "world-backup"],
                worldDir: "serverfiles/worlds",
              },
            },
          }),
      },
      "agent-paths-not-carried",
      /worldDir.*serverfiles\/worlds/i,
      /carried set|opscrew\/plan\.yaml/i,
    );

    // Destination writableConfigs and buildMarkerPath pointing at skipped/missing paths
    await expectRefusedWithNoChanges(
      {
        gameId: "armarserver",
        direction: "docker-to-native",
        existingCarriedPaths: new Set(["serverfiles/profile"]),
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            gameServer: {
              ...src.gameServer,
              agent: {
                ...requireAgent(src),
                allowedActions: [
                  "status",
                  "start",
                  "stop",
                  "restart",
                  "world-backup",
                  "config-edit",
                  "game-update",
                ],
                writableConfigs: [{ path: "serverfiles/missing.cfg", allowedKeys: ["maxPlayers"] }],
                updateLimits: {
                  minIntervalSeconds: 300,
                  requireBackupFirst: true,
                  buildMarkerPath: "serverfiles/missing-build.txt",
                },
              },
            },
          }),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              agent: {
                ...requireAgent(dest),
                allowedActions: [
                  "status",
                  "start",
                  "stop",
                  "restart",
                  "world-backup",
                  "config-edit",
                  "game-update",
                ],
                writableConfigs: [{ path: "missing.cfg", allowedKeys: ["maxPlayers"] }],
                updateLimits: {
                  minIntervalSeconds: 300,
                  requireBackupFirst: true,
                  buildMarkerPath: "missing-build.txt",
                },
              },
            },
          }),
      },
      "agent-paths-not-carried",
      /writableConfigs.*missing\.cfg/i,
      /carried set|opscrew\/plan\.yaml/i,
    );

    // A native `root: home` file starts in the home folder, not in serverfiles (089, #565).
    const field = { pointer: "/MaxPlayers", type: "integer", min: 1, max: 64 };
    const withFile = (plan: DeployPlan, entry: object) =>
      DeployPlanSchema.parse({
        ...plan,
        gameServer: {
          ...plan.gameServer,
          agent: {
            ...requireAgent(plan),
            allowedActions: ["status", "start", "stop", "restart", "world-backup", "config-edit"],
            writableConfigs: [
              { path: "Game/missing.ini", format: "ini", fields: [field], ...entry },
            ],
          },
        },
      });
    await expectRefusedWithNoChanges(
      {
        gameId: "armarserver",
        direction: "docker-to-native",
        existingCarriedPaths: new Set(["serverfiles/profile", "serverfiles/Game/missing.ini"]),
        mutateSource: (src) => withFile(src, {}),
        mutateDest: (dest) => withFile(dest, { root: "home" }),
      },
      "agent-paths-not-carried",
      /writableConfigs.*Game\/missing\.ini.*root: home/i,
      /carried set|opscrew\/plan\.yaml/i,
    );
  });

  it("refuses when dataEncryption is enabled", async () => {
    const enc = { backing: "file" as const, sizeGb: 20 };
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) => DeployPlanSchema.parse({ ...src, dataEncryption: enc }),
        mutateDest: (dest) => DeployPlanSchema.parse({ ...dest, dataEncryption: enc }),
      },
      "data-encryption-enabled",
      /dataEncryption|encryption at rest/i,
      /encryption|dataEncryption/i,
    );
  });

  it("refuses when another move is in progress (retarget, cloudflareMove, or gameServer.migration)", async () => {
    // Active gameServer.migration
    await expectRefusedWithNoChanges(
      {
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            gameServer: {
              ...dest.gameServer,
              migration: {
                id: "m-20261218-1a2b3c",
                startedAt: "2026-12-18T14:00:00Z",
                step: "started",
                from: {
                  runtime: "docker",
                  agent: {
                    ...requireAgent(dest),
                    appDataPath: "/data",
                    worldDir: "serverfiles/profile",
                  },
                },
              },
            },
          }),
      },
      "another-move-in-progress",
      /migration.*in progress|m-20261218-1a2b3c/i,
      /opscrew game migrate.*--finish.*--abort/i,
    );

    // Active cloudflareMove
    const cfDns = {
      provider: "cloudflare" as const,
      domain: "game.example.com",
      proxied: false,
      zone: "example.com",
    };
    const cfMove = {
      zone: "example.com",
      dsAtStart: false,
      step: "prepared" as const,
      startedAt: "2026-12-18T12:00:00Z",
      from: { accountId: "a".repeat(32), zoneId: "b".repeat(32) },
      to: { accountId: "c".repeat(32), zoneId: "d".repeat(32) },
    };
    const withCfMove = (plan: DeployPlan) => {
      const { healthCheck: _hc, ...appRest } = plan.app;
      return DeployPlanSchema.parse({
        ...plan,
        app: { ...appRest, port: 8080, healthPath: "/health" },
        dns: cfDns,
        cloudflareMove: cfMove,
      });
    };
    await expectRefusedWithNoChanges(
      {
        mutateSource: withCfMove,
        mutateDest: withCfMove,
      },
      "another-move-in-progress",
      /Cloudflare move/i,
      /opscrew cloudflare move/i,
    );

    // Active retarget
    await expectRefusedWithNoChanges(
      {
        mutateSource: (src) =>
          DeployPlanSchema.parse({
            ...src,
            retarget: {
              from: {
                target: src.target,
                deploy: src.deploy,
              },
              step: "created",
              startedAt: "2026-12-18T12:00:00Z",
            },
          }),
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            retarget: {
              from: {
                target: dest.target,
                deploy: dest.deploy,
              },
              step: "created",
              startedAt: "2026-12-18T12:00:00Z",
            },
          }),
      },
      "another-move-in-progress",
      /server move.*retarget/i,
      /opscrew retarget/i,
    );
  });

  it("refuses when source inspection reports unreadable tree, hard links, or layout collisions", async () => {
    const baseSource = makeInspectFixture("armarserver", "docker-to-native").source;
    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: { ...baseSource, unreadable: true, readErrors: ["source-entries"] },
        },
      },
      "source-unreadable",
      /could not read|unreadable/i,
      /permissions|owner/i,
    );

    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: { ...baseSource, hardLinks: ["serverfiles/dup.pak"] },
        },
      },
      "unsupported-file-types",
      /hard link.*serverfiles\/dup\.pak/i,
      /regular files|remove/i,
    );

    await expectRefusedWithNoChanges(
      {
        inspectOverrides: {
          source: { ...baseSource, collisions: ["lgsm"] },
        },
      },
      "layout-collision",
      /collide.*lgsm/i,
      /move or remove/i,
    );
  });

  it("refuses enabled workers, cron jobs, releaseCommand, or preview seed on a native destination by name before any change (issue #632 item 2)", async () => {
    await expectRefusedWithNoChanges(
      {
        direction: "docker-to-native",
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            processes: {
              ...dest.processes,
              workers: [
                {
                  name: "discord-bot",
                  command: "node bot.mjs",
                  source: "user",
                  count: 1,
                  single: false,
                  stopGraceSeconds: 30,
                  memoryMb: 128,
                  enabled: true,
                },
              ],
            },
          }),
      },
      "native-image-processes",
      /worker "discord-bot"/i,
      /processes\.workers/i,
    );

    await expectRefusedWithNoChanges(
      {
        direction: "docker-to-native",
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            processes: {
              ...dest.processes,
              cron: [
                {
                  name: "nightly-sync",
                  schedule: "0 3 * * *",
                  command: "node sync.mjs",
                  enabled: true,
                },
              ],
            },
          }),
      },
      "native-image-processes",
      /cron job "nightly-sync"/i,
      /processes\.cron/i,
    );

    await expectRefusedWithNoChanges(
      {
        direction: "docker-to-native",
        mutateDest: (dest) =>
          DeployPlanSchema.parse({
            ...dest,
            app: {
              ...dest.app,
              releaseCommand: "npm run db:migrate",
            },
          }),
      },
      "native-image-processes",
      /release command/i,
      /app\.releaseCommand/i,
    );

    // Defense-in-depth: `DeployPlanSchema` already forbids `environment.previews` on plans with
    // `app.healthCheck: { kind: "process" }` or `app.publicPorts`, so test `environment.previews.seed`
    // directly through `evaluatePlanRefusals` (matching `iac-templates/src/runtime/index.ts`).
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const withPreviewSeed: DeployPlan = {
      ...pair.native,
      environment: {
        name: "preview",
        deploySource: { from: "main" },
        runner: "github",
        previews: {
          domain: "preview.example.com",
          cap: 3,
          lifetimeDays: 7,
          seed: "npm run seed",
        },
      } as DeployPlan["environment"],
    };
    const previewRefusals = evaluatePlanRefusals({
      source: pair.docker,
      destination: withPreviewSeed,
    });
    expect(previewRefusals).toContainEqual(
      expect.objectContaining({
        code: "native-image-processes",
        message: expect.stringMatching(/preview seed/i),
        hint: expect.stringMatching(
          /Set `game\.runtime` back to `docker`.*environment\.previews\.seed.*opscrew provision.*linuxgsm/i,
        ),
      }),
    );

    // `seed: null` says that previews get none, so there is nothing to refuse.
    const { environment } = withPreviewSeed;
    const noSeed = evaluatePlanRefusals({
      source: pair.docker,
      destination: {
        ...withPreviewSeed,
        environment: { ...environment, previews: { ...environment?.previews, seed: null } },
      } as DeployPlan,
    });
    expect(noSeed.map(({ code }) => code)).not.toContain("native-image-processes");

    // Review finding 4: cron / releaseCommand / preview seed hint does NOT go in a circle —
    // following it (removing them while on Docker, provisioning so source no longer has them, then
    // switching to native) passes `evaluatePlanRefusals` cleanly!
    const dockerWithCronAndRelease = DeployPlanSchema.parse({
      ...pair.docker,
      app: { ...pair.docker.app, releaseCommand: "npm run db:migrate" },
      processes: {
        ...pair.docker.processes,
        cron: [
          {
            name: "nightly-sync",
            schedule: "0 3 * * *",
            command: "node sync.mjs",
            enabled: true,
          },
        ],
      },
    });
    const nativeWithCronAndRelease = DeployPlanSchema.parse({
      ...pair.native,
      app: { ...pair.native.app, releaseCommand: "npm run db:migrate" },
      processes: {
        ...pair.native.processes,
        cron: dockerWithCronAndRelease.processes.cron,
      },
    });
    const initialRefusals = evaluatePlanRefusals({
      source: dockerWithCronAndRelease,
      destination: nativeWithCronAndRelease,
    });
    expect(initialRefusals).toEqual([
      expect.objectContaining({
        code: "native-image-processes",
        hint: expect.stringMatching(
          /Set `game\.runtime` back to `docker`.*processes\.cron.*app\.releaseCommand.*opscrew design.*opscrew provision.*linuxgsm/i,
        ),
      }),
    ]);

    // Step 1 of the hint: remove cron and releaseCommand on Docker and provision -> source is now `pair.docker`
    // Step 2 of the hint: switch to native -> destination is now `pair.native`
    expect(
      evaluatePlanRefusals({
        source: pair.docker,
        destination: pair.native,
      }),
    ).toEqual([]);

    // Re-review finding 6 (#621): Docker game with `deploy.healthTimeoutSeconds` can move to
    // native (where design drops it) without triggering `extra-plan-changes`!
    const dockerWithHealthTimeout = DeployPlanSchema.parse({
      ...pair.docker,
      deploy: { ...pair.docker.deploy, healthTimeoutSeconds: 300 },
    });
    expect(
      evaluatePlanRefusals({
        source: dockerWithHealthTimeout,
        destination: pair.native,
      }),
    ).toEqual([]);

    // Round-3 finding 2 (#650): switching `app.healthCheck` strictly between `kind: "linuxgsm"`
    // (Docker) and `kind: "process"` (native) is allowed in both directions, while any other
    // `app.healthCheck` change (`command` <-> `process`, `command` <-> `linuxgsm`) stays refused.
    const dockerWithLinuxGsmCheck = DeployPlanSchema.parse({
      ...pair.docker,
      app: { ...pair.docker.app, healthCheck: { kind: "linuxgsm", installSeconds: 2400 } },
    });
    expect(
      evaluatePlanRefusals({
        source: dockerWithLinuxGsmCheck,
        destination: pair.native,
      }),
    ).toEqual([]);
    expect(
      evaluatePlanRefusals({
        source: pair.native,
        destination: dockerWithLinuxGsmCheck,
        dockerfileExists: true,
      }),
    ).toEqual([]);

    const dockerWithCommandCheck = DeployPlanSchema.parse({
      ...pair.docker,
      app: { ...pair.docker.app, healthCheck: { kind: "command", command: "true" } },
    });
    expect(
      evaluatePlanRefusals({
        source: dockerWithCommandCheck,
        destination: pair.native,
      }),
    ).toContainEqual(
      expect.objectContaining({
        code: "extra-plan-changes",
        message: expect.stringContaining("app.healthCheck"),
      }),
    );
  });

  it("refuses with switch-merged when the deploy branch already merged a runtime switch (both directions), and gives the way out in same-runtime without gameRuntime (#632)", async () => {
    const pair = await designGamePlanPair("armarserver");

    // 1. Docker -> native merged before migrating (`deployment.gameRuntime: "docker"`,
    //    `gameServer.runtime: "linuxgsm"` on both deploy branch and working copy).
    const mergedToNative = DeployPlanSchema.parse({
      ...pair.native,
      deployment: { ...pair.native.deployment, gameRuntime: "docker" },
    });
    const toNativeRefusals = evaluatePlanRefusals({
      source: mergedToNative,
      destination: mergedToNative,
    });
    expect(toNativeRefusals.map((r) => r.code)).toContain("switch-merged");
    expect(toNativeRefusals.map((r) => r.code)).not.toContain("same-runtime");
    const toNativeSwitch = toNativeRefusals.find((r) => r.code === "switch-merged");
    expect(toNativeSwitch?.message).toMatch(/linuxgsm.*docker/i);
    expect(toNativeSwitch?.hint).toMatch(
      /game\.runtime:\s*docker.*opscrew design.*merge.*linuxgsm.*opscrew game migrate.*before merging/i,
    );

    // 2. Native -> Docker merged before migrating (`deployment.gameRuntime: "linuxgsm"`,
    //    `gameServer.runtime: "docker"` on both deploy branch and working copy).
    const mergedToDocker = DeployPlanSchema.parse({
      ...pair.docker,
      deployment: { ...pair.docker.deployment, gameRuntime: "linuxgsm" },
    });
    const toDockerRefusals = evaluatePlanRefusals({
      source: mergedToDocker,
      destination: mergedToDocker,
      dockerfileExists: true,
    });
    expect(toDockerRefusals.map((r) => r.code)).toContain("switch-merged");
    expect(toDockerRefusals.map((r) => r.code)).not.toContain("same-runtime");
    const toDockerSwitch = toDockerRefusals.find((r) => r.code === "switch-merged");
    expect(toDockerSwitch?.message).toMatch(/docker.*linuxgsm/i);
    expect(toDockerSwitch?.hint).toMatch(
      /game\.runtime:\s*linuxgsm.*opscrew design.*merge.*docker.*opscrew game migrate.*before merging/i,
    );

    // 3. Even if the working copy was switched back without merging yet, the merged deploy
    //    branch still refuses with `switch-merged` (never guesses the old source settings and
    //    does not emit spurious `extra-plan-changes`).
    const localRevertedRefusals = evaluatePlanRefusals({
      source: mergedToNative,
      destination: pair.docker,
      dockerfileExists: true,
    });
    expect(localRevertedRefusals.map((r) => r.code)).toContain("switch-merged");
    expect(localRevertedRefusals.map((r) => r.code)).not.toContain("extra-plan-changes");

    // 4. Plan without `deployment.gameRuntime` (0.2.17) gets `same-runtime` with the way-out
    //    instructions in its hint (both Docker-Docker and native-native).
    const legacyDocker = DeployPlanSchema.parse({
      ...pair.docker,
      deployment: { ...pair.docker.deployment, gameRuntime: undefined },
    });
    const legacyNative = DeployPlanSchema.parse({
      ...pair.native,
      deployment: { ...pair.native.deployment, gameRuntime: undefined },
    });
    for (const [plan, backRuntime] of [
      [legacyDocker, "linuxgsm"],
      [legacyNative, "docker"],
    ] as const) {
      const legacyRefusals = evaluatePlanRefusals({
        source: plan,
        destination: plan,
        dockerfileExists: true,
      });
      expect(legacyRefusals.map((r) => r.code)).toContain("same-runtime");
      expect(legacyRefusals.map((r) => r.code)).not.toContain("switch-merged");
      const same = legacyRefusals.find((r) => r.code === "same-runtime");
      expect(same?.hint).toMatch(
        new RegExp(
          `already merged.*game\\.runtime:\\s*${backRuntime}.*opscrew design.*merge.*opscrew game migrate.*before merging`,
          "i",
        ),
      );
    }

    // 5. Source plan with an active `gameServer.migration` AND differing `deployment.gameRuntime`
    //    (e.g. deploy branch holding the cutover plan before `--finish`'s PR merges) emits
    //    `another-move-in-progress`, NOT `switch-merged`.
    const cutoverSource = DeployPlanSchema.parse({
      ...pair.native,
      deployment: { ...pair.native.deployment, gameRuntime: "docker" },
      gameServer: {
        ...pair.native.gameServer,
        migration: {
          id: "m-20261226-ab12cd",
          step: "cut-over",
          startedAt: "2026-12-26T12:00:00Z",
          from: {
            runtime: "docker",
            agent: pair.docker.gameServer?.agent,
          },
        },
      },
    });
    const cutoverRefusals = evaluatePlanRefusals({
      source: cutoverSource,
      destination: pair.native,
    });
    expect(cutoverRefusals.map((r) => r.code)).toContain("another-move-in-progress");
    expect(cutoverRefusals.map((r) => r.code)).not.toContain("switch-merged");

    // 6. Normal unmerged switch WITH `deployment.gameRuntime` matching `source` passes in both directions.
    const deployedDocker = DeployPlanSchema.parse({
      ...pair.docker,
      deployment: { ...pair.docker.deployment, gameRuntime: "docker" },
    });
    const deployedNative = DeployPlanSchema.parse({
      ...pair.native,
      deployment: { ...pair.native.deployment, gameRuntime: "linuxgsm" },
    });
    expect(
      evaluatePlanRefusals({
        source: deployedDocker,
        destination: pair.native,
      }),
    ).toEqual([]);
    expect(
      evaluatePlanRefusals({
        source: deployedNative,
        destination: pair.docker,
        dockerfileExists: true,
      }),
    ).toEqual([]);
  });

  it("refuses Own Swarm and Portainer Swarm targets with a clear Docker Swarm message (FR-11323)", async () => {
    const pair = await designGamePlanPair("armarserver", { direction: "docker-to-native" });
    const ownSwarmSource = {
      ...pair.docker,
      target: {
        provider: "own" as const,
        mode: "vps-compose" as const,
        arch: "amd64" as const,
        access: "public" as const,
        swarm: true as const,
      },
    } as DeployPlan;
    const ownRefusals = evaluatePlanRefusals({
      source: ownSwarmSource,
      destination: pair.native,
    });
    expect(ownRefusals).toContainEqual(
      expect.objectContaining({
        code: "unsupported-target",
        message: expect.stringContaining("a Docker Swarm"),
      }),
    );

    const portainerSwarmSource = {
      ...pair.docker,
      target: {
        ...portainerPlan().target,
        swarm: true as const,
      },
    } as DeployPlan;
    const portainerRefusals = evaluatePlanRefusals({
      source: portainerSwarmSource,
      destination: pair.native,
    });
    expect(portainerRefusals).toContainEqual(
      expect.objectContaining({
        code: "unsupported-target",
        message: expect.stringContaining("a Docker Swarm"),
      }),
    );
  });
});
