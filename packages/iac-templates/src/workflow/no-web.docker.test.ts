/**
 * Real Docker test of `switchCommands` and `rollbackCommands` for an app without a web process
 * (T6804, FR-6807, FR-6808, SC-6802):
 * 1. A process that keeps running passes (`app.healthCheck.kind: process`).
 * 2. A process that exits fails with the process-check message, and `rollbackCommands` starts the
 *    previous image.
 * 3. A `command` health check that fails fails with its message (naming the command) and removes
 *    the failed container; a passing `command` health check succeeds.
 * 4. A site file left from an earlier web deploy (`$EDGE_DIR/sites/<app>.caddy`) is removed and
 *    the edge reloads.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker daemon. Cleans up every container,
 * network, image and temp folder it creates.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { noWebCommandPlan, noWebProcessPlan } from "../__fixtures__/plans";
import { EDGE_PROXY_KEY } from "../edge";
import { IMAGES } from "../pins";
import { renderCompose } from "../runtime";
import { fakeBin, runSh, skipReason } from "./__fixtures__/sh";
import { rollbackCommands, switchCommands } from "./switch";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the no-web deploy test on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `noweb${RUN}`;
const EDGE_PROJECT = `opscrew-noweb-edge-${RUN}`;
const IMAGE_GOOD = `opscrew-noweb-good-${RUN}:v1`;
const IMAGE_EXIT = `opscrew-noweb-exit-${RUN}:v2`;
const IMAGE_UNHEALTHY = `opscrew-noweb-bad-${RUN}:v3`;
const IMAGE_EDGE = `opscrew-noweb-edge-${RUN}:v1`;

const madeImages: string[] = [];
let pulledBase = false;
let workDir: string | undefined;
let edgeStarted = false;
let edgeComposeFile: string | undefined;

function planFor(
  healthCheck: { kind: "process" } | { kind: "command"; command: string },
): DeployPlan {
  const base =
    healthCheck.kind === "process" ? noWebProcessPlan() : noWebCommandPlan(healthCheck.command);
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, name: APP },
  });
}

function buildTinyImage(tag: string, lines: readonly string[]): void {
  const dockerfile = [`FROM ${IMAGES.busybox.ref}`, ...lines].join("\n");
  docker(["build", "-q", "-t", tag, "-"], { input: `${dockerfile}\n` });
  madeImages.push(tag);
}

/**
 * Finds the real `docker` binary path so our test shim can skip only `docker compose pull` (for
 * locally built test images) and `docker logout` while forwarding every real Docker command.
 */
function realDockerPath(): string {
  const res = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" });
  return res.stdout.trim() || "docker";
}

afterAll(() => {
  if (edgeStarted && edgeComposeFile !== undefined) {
    spawnSync("docker", ["compose", "-p", EDGE_PROJECT, "-f", edgeComposeFile, "down", "-v"], {
      stdio: "ignore",
    });
  }
  for (const [kind, list] of [
    ["rm", ["ps", "-aq"]],
    ["volume", ["volume", "ls", "-q"]],
    ["network", ["network", "ls", "-q"]],
  ] as const) {
    const ids = spawnSync(
      "docker",
      [...list, "--filter", `label=com.docker.compose.project=${APP}`],
      { encoding: "utf8" },
    )
      .stdout.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) continue;
    if (kind === "rm") spawnSync("docker", ["rm", "-f", "-v", ...ids], { stdio: "ignore" });
    else spawnSync("docker", [kind, "rm", ...ids], { stdio: "ignore" });
  }
  for (const img of madeImages) {
    spawnSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
  }
  if (pulledBase) {
    spawnSync("docker", ["rmi", "-f", IMAGES.busybox.ref], { stdio: "ignore" });
  }
  if (workDir !== undefined) {
    rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);

describe.skipIf(Boolean(reason))("no-web start and rollback scripts on Docker (T6804)", () => {
  it("passes for a running process, rolls back an exiting one, fails an unhealthy command, and removes an earlier site", () => {
    if (!hasImage(IMAGES.busybox.ref)) {
      docker(["pull", "-q", IMAGES.busybox.ref]);
      pulledBase = true;
    }

    // Build three tiny test images + one edge-reload stub image.
    buildTinyImage(IMAGE_GOOD, [
      'CMD ["sh", "-c", "touch /tmp/healthy && echo good-started && sleep 3600"]',
    ]);
    buildTinyImage(IMAGE_EXIT, ['CMD ["sh", "-c", "echo exiting-now >&2; exit 42"]']);
    buildTinyImage(IMAGE_UNHEALTHY, ['CMD ["sh", "-c", "echo unhealthy-started && sleep 3600"]']);
    buildTinyImage(IMAGE_EDGE, [
      "RUN mkdir -p /usr/local/bin && printf '#!/bin/sh\\necho \"reloaded $*\" >> /reload/log\\n' > /usr/local/bin/curl && chmod +x /usr/local/bin/curl",
      'CMD ["sleep", "3600"]',
    ]);

    workDir = mkdtempSync(join(tmpdir(), `opscrew-noweb-${RUN}-`));
    const appsDir = join(workDir, "apps");
    const appDir = join(appsDir, APP);
    const edgeDir = join(workDir, "edge");
    const reloadDir = join(workDir, "reload");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(edgeDir, "sites"), { recursive: true });
    mkdirSync(reloadDir, { recursive: true });
    writeFileSync(join(appDir, "app.env"), "BOT_MODE=test\n");

    const realDocker = realDockerPath();
    // Pass through every real Docker command except `compose pull` and `logout` (test images are local),
    // and rewrite `-p opscrew-edge` to this test's isolated EDGE_PROJECT so a local opscrew-edge stack
    // on the host is never touched or removed.
    fakeBin(workDir, {
      docker: [
        "#!/bin/sh",
        'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
        'if [ "$1" = logout ]; then exit 0; fi',
        'if [ "$1" = compose ] && [ "$2" = -p ] && [ "$3" = opscrew-edge ]; then',
        `  shift 3; exec "${realDocker}" compose -p ${EDGE_PROJECT} "$@"`,
        "fi",
        `exec "${realDocker}" "$@"`,
      ].join("\n"),
      // Provide a minimal flock shim for Windows/macOS Git Bash hosts without flock.
      flock: "#!/bin/sh\nexit 0",
    });

    const env = {
      WORK: workDir,
      OPSCREW_APPS_DIR: appsDir.replaceAll("\\", "/"),
      OPSCREW_EDGE_DIR: edgeDir.replaceAll("\\", "/"),
      MSYS_NO_PATHCONV: "1",
      MSYS2_ARG_CONV_EXCL: "*",
    };

    // 4a. Plant an earlier site file + another app's site file + running stub edge proxy (FR-6808)
    // before the first no-web deploy.
    const earlierSite = join(edgeDir, "sites", `${APP}.caddy`);
    const otherSite = join(edgeDir, "sites", "other-app.caddy");
    writeFileSync(earlierSite, `${APP}.example.com {\n  reverse_proxy app-proxy:80\n}\n`);
    writeFileSync(otherSite, "other.example.com {\n  reverse_proxy other-kamal-proxy:80\n}\n");
    edgeComposeFile = join(edgeDir, "compose.yaml");
    writeFileSync(
      edgeComposeFile,
      [
        `${EDGE_PROXY_KEY}: caddy`,
        `name: ${EDGE_PROJECT}`,
        "services:",
        "  caddy:",
        `    image: ${IMAGE_EDGE}`,
        "    volumes:",
        `      - ${reloadDir.replaceAll("\\", "/")}:/reload`,
        "",
      ].join("\n"),
    );
    docker(["compose", "-p", EDGE_PROJECT, "-f", edgeComposeFile, "up", "-d"]);
    edgeStarted = true;

    // 1. Process check passes for a container that keeps running, AND removes earlier site + reloads edge.
    const processPlan = planFor({ kind: "process" });
    writeFileSync(join(appDir, "compose.yaml"), renderCompose(processPlan).content);
    const deployGood = runSh(switchCommands(processPlan, []), [IMAGE_GOOD], env);
    expect(deployGood.status, deployGood.output).toBe(0);
    expect(existsSync(earlierSite)).toBe(false);
    expect(existsSync(otherSite)).toBe(true);
    // Caddy's admin API (curl in its image) loads the configuration without the earlier site.
    expect(readFileSync(join(reloadDir, "log"), "utf8")).toContain(
      "reloaded -sS --fail-with-body -H Content-Type:text/caddyfile --data-binary @/etc/caddy/Caddyfile http://127.0.0.1:2019/load",
    );
    const runningGood = docker(["compose", "-f", join(appDir, "compose.yaml"), "ps", "-q", "app"]);
    expect(docker(["inspect", "--format", "{{.Config.Image}}", runningGood])).toBe(IMAGE_GOOD);

    // 2. Process check fails for an exiting container, and rollback restores IMAGE_GOOD.
    writeFileSync(join(appDir, ".env.previous"), readFileSync(join(appDir, ".env"), "utf8"));
    const deployExit = runSh(switchCommands(processPlan, []), [IMAGE_EXIT], env);
    expect(deployExit.status).not.toBe(0);
    expect(deployExit.output).toContain("did not keep running for 30 seconds");
    expect(existsSync(join(appDir, ".failed-deploy", "app.log"))).toBe(true);

    const rolledBack = runSh(rollbackCommands(processPlan), [IMAGE_EXIT], env);
    expect(rolledBack.status, rolledBack.output).toBe(0);
    expect(rolledBack.stdout).toBe("restored");
    const runningAfterRollback = docker([
      "compose",
      "-f",
      join(appDir, "compose.yaml"),
      "ps",
      "-q",
      "app",
    ]);
    expect(docker(["inspect", "--format", "{{.Config.Image}}", runningAfterRollback])).toBe(
      IMAGE_GOOD,
    );

    // 3a. Command check: passes when the command exits 0.
    const commandPlan = planFor({ kind: "command", command: "test -f /tmp/healthy" });
    writeFileSync(join(appDir, "compose.yaml"), renderCompose(commandPlan).content);
    const deployCmdGood = runSh(switchCommands(commandPlan, []), [IMAGE_GOOD], env);
    expect(deployCmdGood.status, deployCmdGood.output).toBe(0);

    // 3b. Command check: fails with its message when the command never exits 0, removes the failed
    // container, keeps its log, and rollback restores IMAGE_GOOD.
    writeFileSync(join(appDir, ".env.previous"), readFileSync(join(appDir, ".env"), "utf8"));
    const deployUnhealthy = runSh(switchCommands(commandPlan, []), [IMAGE_UNHEALTHY], env);
    expect(deployUnhealthy.status).not.toBe(0);
    expect(deployUnhealthy.output).toContain("did not pass its health check");
    expect(deployUnhealthy.output).toContain("test -f /tmp/healthy");
    expect(deployUnhealthy.output).toContain("app.healthCheck");
    expect(existsSync(join(appDir, ".failed-deploy", "app.log"))).toBe(true);
    expect(docker(["compose", "-f", join(appDir, "compose.yaml"), "ps", "-aq", "app"]).trim()).toBe(
      "",
    );

    const rolledBackCmd = runSh(rollbackCommands(commandPlan), [IMAGE_UNHEALTHY], env);
    expect(rolledBackCmd.status, rolledBackCmd.output).toBe(0);
    expect(rolledBackCmd.stdout).toBe("restored");
    const runningAfterCmdRollback = docker([
      "compose",
      "-f",
      join(appDir, "compose.yaml"),
      "ps",
      "-q",
      "app",
    ]);
    expect(docker(["inspect", "--format", "{{.Config.Image}}", runningAfterCmdRollback])).toBe(
      IMAGE_GOOD,
    );
  }, 300_000);
});
