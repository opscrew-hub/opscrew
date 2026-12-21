/**
 * Live Docker container test of three game apps on one Docker host (feature 092 US7, SC-9208,
 * T9216): two `armarserver` projects and one `vhserver` project rendered by `renderCompose`, each
 * running a synthetic A2S_INFO responder in `IMAGES.nodeAlpine`.
 *
 * Verifies:
 * 1. All three rendered projects answer A2S_INFO on their published ports on `127.0.0.1` with
 *    their own map, folder, game, maxPlayers, and published game port advertised via EDF 0x80.
 * 2. Each container enforces its own distinct rendered memory limit and exposes no fake secrets
 *    in its A2S replies or logs.
 * 3. Updating the first app (`v1` -> `v2`), rolling it back (`v2` -> `v1`), and removing it
 *    leave the other two containers' IDs, start times, data checksums, and A2S answers unchanged.
 * 4. Every container, network, volume, built test image, and temp folder is removed in a `finally`
 *    block (and an `afterAll` safety net), pass or fail.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Linux Docker engine.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { IMAGES } from "../pins";
import { skipReason } from "../workflow/__fixtures__/sh";
import {
  allocateFreeUdpPorts,
  type ParsedA2sInfo,
  queryA2sOnce,
  waitForA2s,
} from "./__fixtures__/game-apps/a2s-client";
import {
  buildGameAppPlan,
  MULTI_GAME_APP_SPECS,
  type MultiGameAppSpec,
  renderSyntheticGameConfig,
} from "./__fixtures__/game-apps/plans";
import {
  GAME_AGENT_BACKUP_PREFIX,
  GAME_AGENT_CONTROL_PREFIX,
  GAME_AGENT_DATA_PREFIX,
} from "./game-agent";
import { renderCompose } from "./index";

const reason = skipReason();
if (reason) {
  console.warn(`[iac-templates] skipping multi-game Docker host container test (T9216): ${reason}`);
}

const FIXTURE_DIR = fileURLToPath(new URL("./__fixtures__/game-apps", import.meta.url));
const TEMPLATES_ROOT = join(FIXTURE_DIR, "templates");
const RESPONDER_SCRIPT = readFileSync(join(FIXTURE_DIR, "a2s-responder.mjs"), "utf8");
const DOCKER_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  MSYS_NO_PATHCONV: "1",
  MSYS2_ARG_CONV_EXCL: "*",
};

interface RunningAppFixture {
  readonly spec: MultiGameAppSpec;
  readonly project: string;
  readonly containerName: string;
  readonly dir: string;
  readonly dataDir: string;
  readonly memoryMb: number;
  readonly gamePort: number;
  readonly queryPort: number;
  readonly secrets: readonly string[];
}

interface InspectedContainer {
  readonly id: string;
  readonly startedAt: string;
  readonly memoryBytes: number;
  readonly image: string;
  readonly composeProject: string;
}

interface AppSnapshot {
  readonly containerId: string;
  readonly startedAt: string;
  readonly dataChecksums: Readonly<Record<string, string>>;
  readonly a2s: ParsedA2sInfo;
}

/** Recursively hashes every file under `root` keyed by its POSIX relative path. */
function directoryChecksums(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else {
        const rel = relative(root, full).replaceAll("\\", "/");
        out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

function composeFor(app: RunningAppFixture, args: string[]): string {
  return docker(["compose", "-p", app.project, "-f", join(app.dir, "compose.yaml"), ...args], {
    cwd: app.dir,
    env: { ...DOCKER_ENV, COMPOSE_PROJECT_NAME: app.project },
  });
}

function writeDotEnv(app: RunningAppFixture, image: string): void {
  writeFileSync(
    join(app.dir, ".env"),
    `APP_IMAGE=${image}\nOPSCREW_DEPLOY_UID=1000\nOPSCREW_DEPLOY_GID=1000\n`,
    "utf8",
  );
}

/** Reads container metadata for `names` in a single `docker inspect` call. */
function inspectContainers(names: readonly string[]): InspectedContainer[] {
  const format = [
    "{{.Id}}",
    "{{.State.StartedAt}}",
    "{{.HostConfig.Memory}}",
    "{{.Config.Image}}",
    '{{index .Config.Labels "com.docker.compose.project"}}',
  ].join("\t");
  const lines = docker(["inspect", "--format", format, ...names], { env: DOCKER_ENV })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.map((line) => {
    const [id, startedAt, memory, image, composeProject] = line.split("\t");
    return {
      id: id ?? "",
      startedAt: startedAt ?? "",
      memoryBytes: Number(memory),
      image: image ?? "",
      composeProject: composeProject ?? "",
    };
  });
}

async function snapshotApps(apps: readonly RunningAppFixture[]): Promise<AppSnapshot[]> {
  const inspected = inspectContainers(apps.map((app) => app.containerName));
  return Promise.all(
    apps.map(async (app, i) => {
      const info = inspected[i] as InspectedContainer;
      const { info: a2s } = await waitForA2s("127.0.0.1", app.queryPort);
      return {
        containerId: info.id,
        startedAt: info.startedAt,
        dataChecksums: directoryChecksums(app.dataDir),
        a2s,
      };
    }),
  );
}

function buildResponderImage(
  tag: string,
  baseRef: string,
  version: string,
  buildContextDir: string,
  copyScript: boolean,
): void {
  const lines = [
    `FROM ${baseRef}`,
    `ENV RELEASE_VERSION=${version}`,
    ...(copyScript
      ? ["COPY a2s-responder.mjs /opt/a2s-responder.mjs", 'CMD ["node", "/opt/a2s-responder.mjs"]']
      : []),
    "",
  ];
  writeFileSync(join(buildContextDir, "Dockerfile"), lines.join("\n"), "utf8");
  docker(["build", "-q", "-t", tag, buildContextDir], { env: DOCKER_ENV });
}

let activeCleanup: (() => void) | undefined;

afterAll(() => {
  activeCleanup?.();
}, 300_000);

describe.skipIf(reason !== undefined)(
  "two armarserver apps and one vhserver app in containers (092, US7, T9216)",
  { timeout: 600_000 },
  () => {
    it("runs all three rendered projects on 127.0.0.1 and keeps apps 2 and 3 untouched across update, rollback, and removal of app 1", async () => {
      const runId = randomBytes(3).toString("hex");
      const imageV1 = `opscrew-t9216-${runId}:v1`;
      const imageV2 = `opscrew-t9216-${runId}:v2`;
      const pulledBase = !hasImage(IMAGES.nodeAlpine.ref);
      const madeImages: string[] = [];
      const apps: RunningAppFixture[] = [];
      const root = mkdtempSync(join(tmpdir(), `opscrew-t9216-${runId}-`));
      let cleanedUp = false;

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        const containersToRemove = spawnSync("docker", ["ps", "-aq", "--filter", `name=${runId}`], {
          env: DOCKER_ENV,
          encoding: "utf8",
        })
          .stdout.split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        if (containersToRemove.length > 0) {
          spawnSync("docker", ["rm", "-f", "-v", ...containersToRemove], {
            env: DOCKER_ENV,
            stdio: "ignore",
          });
        }
        const networksToRemove = spawnSync(
          "docker",
          ["network", "ls", "-q", "--filter", `name=${runId}`],
          { env: DOCKER_ENV, encoding: "utf8" },
        )
          .stdout.split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        if (networksToRemove.length > 0) {
          spawnSync("docker", ["network", "rm", ...networksToRemove], {
            env: DOCKER_ENV,
            stdio: "ignore",
          });
        }
        const volumesToRemove = spawnSync(
          "docker",
          ["volume", "ls", "-q", "--filter", `name=${runId}`],
          { env: DOCKER_ENV, encoding: "utf8" },
        )
          .stdout.split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
        if (volumesToRemove.length > 0) {
          spawnSync("docker", ["volume", "rm", ...volumesToRemove], {
            env: DOCKER_ENV,
            stdio: "ignore",
          });
        }
        if (madeImages.length > 0) {
          spawnSync("docker", ["rmi", "-f", ...madeImages], { env: DOCKER_ENV, stdio: "ignore" });
        }
        if (pulledBase) {
          spawnSync("docker", ["rmi", "-f", IMAGES.nodeAlpine.ref], {
            env: DOCKER_ENV,
            stdio: "ignore",
          });
        }
        rmSync(root, { recursive: true, force: true });
      };
      activeCleanup = cleanup;

      try {
        if (pulledBase) {
          docker(["pull", "-q", IMAGES.nodeAlpine.ref], { env: DOCKER_ENV });
        }

        const buildDir = join(root, "image-build");
        mkdirSync(buildDir, { recursive: true });
        writeFileSync(join(buildDir, "a2s-responder.mjs"), RESPONDER_SCRIPT, "utf8");
        buildResponderImage(imageV1, IMAGES.nodeAlpine.ref, "1.0.0", buildDir, true);
        madeImages.push(imageV1);
        buildResponderImage(imageV2, imageV1, "2.0.0", buildDir, false);
        madeImages.push(imageV2);

        const freePorts = await allocateFreeUdpPorts(MULTI_GAME_APP_SPECS.length * 2);
        // Distinct memory caps (small enough to run on any CI runner, distinct per app).
        const dockerMemoriesMb = [256, 384, 512];

        for (let i = 0; i < MULTI_GAME_APP_SPECS.length; i++) {
          const spec = MULTI_GAME_APP_SPECS[i] as MultiGameAppSpec;
          const gamePort = freePorts[i * 2] as number;
          const queryPort = freePorts[i * 2 + 1] as number;
          const memoryMb = dockerMemoriesMb[i] as number;
          const project = `${spec.id}-${runId}`;
          const dir = join(root, "apps", project);
          const dataDir = join(dir, GAME_AGENT_DATA_PREFIX, spec.dataDir);
          const controlDir = join(dir, GAME_AGENT_CONTROL_PREFIX, spec.dataDir);
          const backupDir = join(dir, GAME_AGENT_BACKUP_PREFIX, spec.backupDir);

          await materializeFixture(join(TEMPLATES_ROOT, spec.id), dir);
          mkdirSync(dataDir, { recursive: true });
          mkdirSync(controlDir, { recursive: true });
          mkdirSync(backupDir, { recursive: true });

          // Move materialized LinuxGSM secrets file into the app's mounted data directory.
          const topSecrets = join(dir, `secrets-${spec.serverScript}.cfg`);
          const lgsmSecretsPath = join(dataDir, spec.secretsFileRelPath);
          mkdirSync(dirname(lgsmSecretsPath), { recursive: true });
          writeFileSync(lgsmSecretsPath, readFileSync(topSecrets, "utf8"), "utf8");
          rmSync(topSecrets);

          // Seed synthetic game config and world save file inside each app's own data folder.
          const configPath = join(dataDir, spec.configFileRelPath);
          mkdirSync(dirname(configPath), { recursive: true });
          writeFileSync(
            configPath,
            renderSyntheticGameConfig(spec, { gamePort, queryPort }),
            "utf8",
          );
          const worldPath = join(dataDir, spec.worldFileRelPath);
          mkdirSync(dirname(worldPath), { recursive: true });
          writeFileSync(
            worldPath,
            `synthetic-world-bytes:${spec.id}:${spec.a2s.map}:${runId}\n`,
            "utf8",
          );

          // Append non-secret A2S responder config to the app's own app.env (beside its fake secrets).
          const existingAppEnv = readFileSync(join(dir, "app.env"), "utf8");
          writeFileSync(
            join(dir, "app.env"),
            [
              existingAppEnv.trimEnd(),
              `GAME_PORT=${gamePort}`,
              `QUERY_PORT=${queryPort}`,
              `GAME_MAP=${spec.a2s.map}`,
              `GAME_FOLDER=${spec.a2s.folder}`,
              `GAME_NAME=${spec.a2s.game}`,
              `GAME_MAX_PLAYERS=${spec.a2s.maxPlayers}`,
              `GAME_SERVER_LABEL=Synthetic ${project}`,
              `GAME_WORLD_FILE=/data/${spec.worldFileRelPath}`,
              "",
            ].join("\n"),
            "utf8",
          );

          // Render the real OpsCrew Compose file verbatim — no structural edits.
          const plan = buildGameAppPlan(spec, {
            appName: project,
            memoryMb,
            gamePort,
            queryPort,
          });
          writeFileSync(
            join(dir, "compose.yaml"),
            renderCompose(plan, { opscrewVersion: "0.2.18" }).content,
            "utf8",
          );

          const secrets = [
            fakeSecret("generic-password", spec.secretSeeds.adminPassword),
            fakeSecret("generic-password", spec.secretSeeds.rconPassword),
            fakeSecret("generic-password", spec.secretSeeds.agentToken),
            fakeSecret("generic-password", spec.secretSeeds.lgsmPassword),
          ];

          const appFixture: RunningAppFixture = {
            spec,
            project,
            containerName: `${project}-app-1`,
            dir,
            dataDir,
            memoryMb,
            gamePort,
            queryPort,
            secrets,
          };
          writeDotEnv(appFixture, imageV1);
          apps.push(appFixture);
        }

        // 1. Start all three rendered Compose projects on the same Docker host.
        for (const app of apps) {
          composeFor(app, ["up", "-d", "--no-deps", "app"]);
        }

        const allSecrets = apps.flatMap((a) => a.secrets);
        const inspectedInitial = inspectContainers(apps.map((app) => app.containerName));
        const initialSnapshots: AppSnapshot[] = [];

        for (let i = 0; i < apps.length; i++) {
          const app = apps[i] as RunningAppFixture;
          const containerInfo = inspectedInitial[i] as InspectedContainer;
          const { raw, info } = await waitForA2s("127.0.0.1", app.queryPort, {
            expectedVersion: "1.0.0",
          });
          expect(info.map).toBe(app.spec.a2s.map);
          expect(info.folder).toBe(app.spec.a2s.folder);
          expect(info.game).toBe(app.spec.a2s.game);
          expect(info.maxPlayers).toBe(app.spec.a2s.maxPlayers);
          expect(info.version).toBe("1.0.0");
          expect((info.edf ?? 0) & 0x80).toBe(0x80);
          expect(info.advertisedPort).toBe(app.gamePort);

          // Confirm Docker enforced the distinct memory limit and Compose project label.
          expect(containerInfo.memoryBytes).toBe(app.memoryMb * 1024 * 1024);
          expect(containerInfo.composeProject).toBe(app.project);
          expect(containerInfo.image).toBe(imageV1);

          // No secret ever leaks into A2S replies or container logs.
          const logs = docker(["logs", app.containerName], { env: DOCKER_ENV });
          const rawText = raw.toString("latin1");
          for (const secret of allSecrets) {
            expect(rawText).not.toContain(secret);
            expect(logs).not.toContain(secret);
          }

          initialSnapshots.push({
            containerId: containerInfo.id,
            startedAt: containerInfo.startedAt,
            dataChecksums: directoryChecksums(app.dataDir),
            a2s: info,
          });
        }

        const [app1, app2, app3] = apps as [
          RunningAppFixture,
          RunningAppFixture,
          RunningAppFixture,
        ];
        const [snap1Initial, snap2Before, snap3Before] = initialSnapshots as [
          AppSnapshot,
          AppSnapshot,
          AppSnapshot,
        ];

        // All three running containers have distinct IDs.
        expect(
          new Set([snap1Initial.containerId, snap2Before.containerId, snap3Before.containerId])
            .size,
        ).toBe(3);

        // 2. Update app 1 from v1 -> v2 (saving .env.previous as OpsCrew's deploy does).
        writeFileSync(
          join(app1.dir, ".env.previous"),
          readFileSync(join(app1.dir, ".env"), "utf8"),
          "utf8",
        );
        writeDotEnv(app1, imageV2);
        composeFor(app1, ["up", "-d", "--no-deps", "--remove-orphans", "app"]);

        const app1Updated = await waitForA2s("127.0.0.1", app1.queryPort, {
          expectedVersion: "2.0.0",
        });
        const [app1UpdatedInfo] = inspectContainers([app1.containerName]) as [InspectedContainer];
        expect(app1UpdatedInfo.id).not.toBe(snap1Initial.containerId);
        expect(app1UpdatedInfo.image).toBe(imageV2);
        expect(app1Updated.info.map).toBe(app1.spec.a2s.map);
        expect(app1Updated.info.folder).toBe(app1.spec.a2s.folder);
        expect(app1Updated.info.advertisedPort).toBe(app1.gamePort);
        expect(directoryChecksums(app1.dataDir)).toEqual(snap1Initial.dataChecksums);

        // Apps 2 and 3 are completely untouched after app 1's update.
        expect(await snapshotApps([app2, app3])).toEqual([snap2Before, snap3Before]);

        // 3. Release rollback of app 1 from v2 -> v1 (restoring .env from .env.previous).
        writeFileSync(
          join(app1.dir, ".env"),
          readFileSync(join(app1.dir, ".env.previous"), "utf8"),
          "utf8",
        );
        composeFor(app1, ["up", "-d", "--no-deps", "--remove-orphans", "app"]);

        const app1RolledBack = await waitForA2s("127.0.0.1", app1.queryPort, {
          expectedVersion: "1.0.0",
        });
        const [app1RolledBackInfo] = inspectContainers([app1.containerName]) as [
          InspectedContainer,
        ];
        expect(app1RolledBackInfo.id).not.toBe(app1UpdatedInfo.id);
        expect(app1RolledBackInfo.image).toBe(imageV1);
        expect(app1RolledBack.info.map).toBe(app1.spec.a2s.map);
        expect(app1RolledBack.info.folder).toBe(app1.spec.a2s.folder);
        expect(app1RolledBack.info.advertisedPort).toBe(app1.gamePort);
        expect(directoryChecksums(app1.dataDir)).toEqual(snap1Initial.dataChecksums);

        // Apps 2 and 3 are completely untouched after app 1's rollback.
        expect(await snapshotApps([app2, app3])).toEqual([snap2Before, snap3Before]);

        // 4. Removal of app 1 (compose down + delete app folder).
        composeFor(app1, ["down", "--volumes", "--remove-orphans", "--timeout", "5"]);
        rmSync(app1.dir, { recursive: true, force: true });

        // App 1 no longer has any containers or networks, and stops answering A2S.
        expect(
          docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${app1.project}`], {
            env: DOCKER_ENV,
          }),
        ).toBe("");
        expect(
          docker(
            ["network", "ls", "-q", "--filter", `label=com.docker.compose.project=${app1.project}`],
            { env: DOCKER_ENV },
          ),
        ).toBe("");
        await expect(queryA2sOnce("127.0.0.1", app1.queryPort, 750)).rejects.toThrow();

        // Apps 2 and 3 remain running with identical container IDs, start times, data checksums, and A2S answers.
        expect(await snapshotApps([app2, app3])).toEqual([snap2Before, snap3Before]);
      } finally {
        cleanup();
        activeCleanup = undefined;

        // Verify zero containers, networks, or volumes from this test run remain.
        const list = (args: string[]) =>
          docker(args, { env: DOCKER_ENV }).split("\n").filter(Boolean);
        expect(list(["ps", "-a", "--format", "{{.Names}}", "--filter", `name=${runId}`])).toEqual(
          [],
        );
        expect(
          list(["network", "ls", "--format", "{{.Name}}", "--filter", `name=${runId}`]),
        ).toEqual([]);
        expect(
          list(["volume", "ls", "--format", "{{.Name}}", "--filter", `name=${runId}`]),
        ).toEqual([]);
      }
    });
  },
);
