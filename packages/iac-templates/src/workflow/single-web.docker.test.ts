// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the test container entrypoint.
/**
 * Real Docker proof for `app.single: true` (#623): a small web app that takes an exclusive
 * kernel file lock (`flock -n`) in a persistent volume (`storage.volumes`), deployed twice
 * (`v1` -> `v2`) and then with a broken version (`v3`) that fails its health check, followed by
 * `rollbackCommands`:
 * - each deploy stops the old container cleanly (honoring `stop_grace_period`) before starting the
 *   new one;
 * - the broken version fails its health check and is removed, and `rollbackCommands` brings `v2`
 *   back;
 * - the two versions never run together (`flock -n` never contends, `overlap.log` never exists,
 *   and `events.log` records `STOP` of the old version before `START` of the next).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker daemon. Cleans up every container,
 * volume, network, image and temp folder it creates.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { EDGE_PROJECT } from "../edge";
import { IMAGES } from "../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { runtimeDir } from "../runtime-dir";
import { withBuild } from "./__fixtures__/plans";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";
import { storageVolumeFolders } from "./shared";
import { rollbackCommands, switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the app.single test on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `single${RUN}`;
const TEST_EDGE_PROJECT = `opscrew-single-edge-${RUN}`;
const IMAGE_V1 = `opscrew-single-v1-${RUN}:v1`;
const IMAGE_V2 = `opscrew-single-v2-${RUN}:v2`;
const IMAGE_BROKEN = `opscrew-single-bad-${RUN}:v3`;

const madeImages: string[] = [];
const pulledBases: string[] = [];
let createdEdgeNetwork = false;
let workDir: string | undefined;

function singleWebPlan(): DeployPlan {
  const base = withBuild(testPlan(), "railpack", { language: "node", version: "22" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      name: APP,
      single: true,
      build: { ...base.app.build, probe: "wget" },
    },
    services: [],
    dns: { provider: "none", proxied: false },
    deploy: {
      strategy: "recreate",
      drainSeconds: 10,
      snapshots: false,
    },
    storage: {
      volumes: [{ name: "state", dir: "state" }],
    },
  });
}

function realDockerPath(): string {
  const res = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" });
  return res.stdout.trim() || "docker";
}

function hasNetwork(name: string): boolean {
  return spawnSync("docker", ["network", "inspect", name], { stdio: "ignore" }).status === 0;
}

/**
 * Tiny busybox web server that acquires an exclusive non-blocking `flock` lock in `stateDir`.
 * If another container still holds the lock, it appends `OVERLAP <version>` to `overlap.log` and
 * exits 99. On SIGTERM, it sleeps 1 s (proving `stop_grace_period` lets the old copy finish),
 * appends `STOP <version>` to `events.log`, stops `httpd` and exits 0.
 */
function buildLockAppImage(
  tag: string,
  stateDir: string,
  version: string,
  mode: "ok" | "broken",
): void {
  const entrypoint = [
    "#!/bin/sh",
    "set -eu",
    `STATE=${JSON.stringify(stateDir)}`,
    `VER=${JSON.stringify(version)}`,
    `MODE=${JSON.stringify(mode)}`,
    'mkdir -p "$STATE" /www/api',
    'exec 9>"$STATE/app.lock"',
    "if ! flock -n 9; then",
    '  printf "OVERLAP %s\\n" "$VER" >> "$STATE/overlap.log"',
    "  exit 99",
    "fi",
    'printf "START %s\\n" "$VER" >> "$STATE/events.log"',
    'if [ "$MODE" = "ok" ]; then',
    '  printf "%s\\n" "$VER" > /www/api/health',
    "fi",
    'httpd -f -p "${PORT:-3000}" -h /www 9>&- &',
    "child=$!",
    "on_term() {",
    "  sleep 1",
    '  printf "STOP %s\\n" "$VER" >> "$STATE/events.log"',
    '  kill "$child" 2>/dev/null || true',
    '  wait "$child" 2>/dev/null || true',
    "  exit 0",
    "}",
    "trap on_term TERM INT",
    'wait "$child"',
  ].join("\n");

  const encoded = Buffer.from(`${entrypoint}\n`, "utf8").toString("base64");
  const dockerfile = [
    `FROM ${IMAGES.busybox.ref}`,
    `RUN mkdir -p ${stateDir} && printf '%s' '${encoded}' | base64 -d > /start.sh && chmod 755 /start.sh`,
    'CMD ["/start.sh"]',
  ].join("\n");
  docker(["build", "-q", "-t", tag, "-"], { input: `${dockerfile}\n` });
  madeImages.push(tag);
}

/** Reads a file from the Compose volume `volume` using busybox, or returns `undefined` if absent. */
function readVolumeFile(volume: string, file: string): string | undefined {
  const res = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${volume}:/v:ro`,
      IMAGES.busybox.ref,
      "sh",
      "-c",
      `if [ -f /v/${file} ]; then cat /v/${file}; else exit 44; fi`,
    ],
    { encoding: "utf8" },
  );
  if (res.status === 44) return undefined;
  if (res.status !== 0) {
    throw new Error(`Failed reading ${file} from ${volume}: ${res.stderr}`);
  }
  return res.stdout;
}

afterAll(() => {
  for (const project of [APP, TEST_EDGE_PROJECT]) {
    for (const [kind, list] of [
      ["rm", ["ps", "-aq"]],
      ["volume", ["volume", "ls", "-q"]],
      ["network", ["network", "ls", "-q"]],
    ] as const) {
      const ids = spawnSync(
        "docker",
        [...list, "--filter", `label=com.docker.compose.project=${project}`],
        { encoding: "utf8" },
      )
        .stdout.split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (ids.length === 0) continue;
      if (kind === "rm") spawnSync("docker", ["rm", "-f", "-v", ...ids], { stdio: "ignore" });
      else spawnSync("docker", [kind, "rm", ...ids], { stdio: "ignore" });
    }
  }
  if (createdEdgeNetwork) {
    spawnSync("docker", ["network", "rm", EDGE_PROJECT], { stdio: "ignore" });
  }
  for (const img of madeImages) {
    spawnSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
  }
  for (const img of pulledBases) {
    spawnSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
  }
  if (workDir !== undefined) {
    rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);

describe.skipIf(Boolean(reason))("app.single recreate and rollback on Docker (#623)", () => {
  it("never runs two web containers at once across two deploys and a failed deploy rollback", () => {
    for (const base of [IMAGES.busybox.ref, IMAGES.kamalProxy.ref, IMAGES.caddy.ref]) {
      if (!hasImage(base)) {
        docker(["pull", "-q", base]);
        pulledBases.push(base);
      }
    }
    createdEdgeNetwork = !hasNetwork(EDGE_PROJECT);

    const plan = singleWebPlan();
    const stateFolder = storageVolumeFolders(plan)[0]?.folder;
    if (stateFolder === undefined) throw new Error("Expected state volume folder in plan.");

    buildLockAppImage(IMAGE_V1, stateFolder, "v1", "ok");
    buildLockAppImage(IMAGE_V2, stateFolder, "v2", "ok");
    buildLockAppImage(IMAGE_BROKEN, stateFolder, "v3", "broken");

    workDir = mkdtempSync(join(tmpdir(), `opscrew-single-${RUN}-`));
    const appsDir = join(workDir, "apps");
    const appDir = join(appsDir, APP);
    const edgeDir = join(workDir, "edge");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(edgeDir, "sites"), { recursive: true });
    writeFileSync(join(appDir, "app.env"), "APP_MODE=single\n");
    const prefix = `${runtimeDir(plan)}/`;
    for (const file of [
      renderCompose(plan),
      ...renderRuntimeFiles(plan),
      ...renderEdgeSite(plan, testContext()),
    ]) {
      const rel = file.path.startsWith(prefix) ? file.path.slice(prefix.length) : file.path;
      const target = join(appDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      // Drop host ports from edge/compose.yaml so the isolated test Caddy never clashes with
      // ports 80/443 on the runner host.
      const content =
        rel === "edge/compose.yaml"
          ? file.content.replace(/^ {4}ports:\n(?: {6}- .+\n)+/m, "")
          : file.content;
      writeFileSync(target, content);
    }

    const realDocker = realDockerPath();
    fakeBin(workDir, {
      docker: [
        "#!/bin/sh",
        'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
        'if [ "$1" = logout ]; then exit 0; fi',
        'if [ "$1" = compose ] && [ "$2" = -p ] && [ "$3" = opscrew-edge ]; then',
        `  shift 3; exec "${realDocker}" compose -p ${TEST_EDGE_PROJECT} "$@"`,
        "fi",
        `exec "${realDocker}" "$@"`,
      ].join("\n"),
      flock: "#!/bin/sh\nexit 0",
    });

    const env = {
      WORK: workDir,
      OPSCREW_APPS_DIR: appsDir.replaceAll("\\", "/"),
      OPSCREW_EDGE_DIR: edgeDir.replaceAll("\\", "/"),
      MSYS_NO_PATHCONV: "1",
      MSYS2_ARG_CONV_EXCL: "*",
    };

    const composeFile = join(appDir, "compose.yaml");
    const stateVolume = `${APP}_vol_state`;
    const runningImage = () => {
      const id = docker(["compose", "-f", composeFile, "ps", "-q", "app"]).trim();
      expect(id).not.toBe("");
      return docker(["inspect", "--format", "{{.Config.Image}}", id]).trim();
    };
    const healthAnswer = () =>
      docker([
        "compose",
        "-f",
        composeFile,
        "exec",
        "-T",
        "app",
        "wget",
        "-qO-",
        "http://127.0.0.1:3000/api/health",
      ]).trim();

    // 1. First deploy (v1): acquires exclusive lock and serves v1.
    const deploy1 = runSh(switchCommands(plan, []), [IMAGE_V1], env);
    expect(deploy1.status, deploy1.output).toBe(0);
    expect(runningImage()).toBe(IMAGE_V1);
    expect(healthAnswer()).toBe("v1");
    expect(readVolumeFile(stateVolume, "overlap.log")).toBeUndefined();
    expect(readVolumeFile(stateVolume, "events.log")?.trim().split("\n")).toEqual(["START v1"]);

    // 2. Second deploy (v2): v1 stops cleanly (STOP v1) BEFORE v2 starts (START v2).
    writeFileSync(join(appDir, ".env.previous"), readFileSync(join(appDir, ".env"), "utf8"));
    const deploy2 = runSh(switchCommands(plan, []), [IMAGE_V2], env);
    expect(deploy2.status, deploy2.output).toBe(0);
    expect(runningImage()).toBe(IMAGE_V2);
    expect(healthAnswer()).toBe("v2");
    expect(readVolumeFile(stateVolume, "overlap.log")).toBeUndefined();
    expect(readVolumeFile(stateVolume, "events.log")?.trim().split("\n")).toEqual([
      "START v1",
      "STOP v1",
      "START v2",
    ]);

    // 3. Broken deploy (v3): v2 stops first, v3 acquires the lock, fails its health check, and is
    //    removed without ever overlapping with v2.
    writeFileSync(join(appDir, ".env.previous"), readFileSync(join(appDir, ".env"), "utf8"));
    const deploy3 = runSh(switchCommands(plan, []), [IMAGE_BROKEN], env);
    expect(deploy3.status).not.toBe(0);
    expect(deploy3.output).toContain("did not pass its health check");
    expect(existsSync(join(appDir, ".failed-deploy", "app.log"))).toBe(true);
    expect(docker(["compose", "-f", composeFile, "ps", "-aq", "app"]).trim()).toBe("");
    expect(readVolumeFile(stateVolume, "overlap.log")).toBeUndefined();

    // 4. Rollback: v2 comes back cleanly and acquires the lock with zero overlap.
    const rolled = runSh(rollbackCommands(plan), [IMAGE_BROKEN], env);
    expect(rolled.status, rolled.output).toBe(0);
    expect(rolled.stdout).toBe("restored");
    expect(runningImage()).toBe(IMAGE_V2);
    expect(healthAnswer()).toBe("v2");
    expect(readVolumeFile(stateVolume, "overlap.log")).toBeUndefined();
    expect(readVolumeFile(stateVolume, "events.log")?.trim().split("\n")).toEqual([
      "START v1",
      "STOP v1",
      "START v2",
      "STOP v2",
      "START v3",
      "START v2",
    ]);
  }, 180_000);
});
