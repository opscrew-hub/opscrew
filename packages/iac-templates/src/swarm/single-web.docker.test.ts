// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in the test container entrypoint.
/**
 * Real Docker Swarm proof for `app.single: true` (#623): a small web app that takes an exclusive
 * kernel file lock (`flock -n`) in a persistent volume (`storage.volumes`), deployed onto a
 * single-node Docker Swarm twice (`v1` -> `v2`) and then with a broken version (`v3`) whose health
 * check fails:
 * - each deploy stops the old task cleanly (honoring `stop_grace_period` and `order: stop-first`)
 *   before starting the new one;
 * - Swarm automatically rolls `v3` back to `v2` with `rollback_config.order: stop-first`;
 * - the two versions never run together (`flock -n` never contends, `overlap.log` never exists,
 *   and `events.log` strictly alternates `START` / `STOP`, ending with `START v2`).
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker daemon. Leaves Swarm inactive again
 * in `afterAll` when this test initialized it.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { IMAGES } from "../pins";
import { PORTAINER_IMAGE_PLACEHOLDER } from "../portainer-target";
import { withBuild } from "../workflow/__fixtures__/plans";
import { skipReason } from "../workflow/__fixtures__/sh";
import { storageVolumeFolders } from "../workflow/shared";
import { renderSwarmStack } from "./index";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping the Swarm app.single test: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `ssingle${RUN}`;
const STACK = `opscrew-${APP}`;
const SERVICE = `${STACK}_app`;
const IMAGE_V1 = `opscrew-swarm-single-v1-${RUN}:v1`;
const IMAGE_V2 = `opscrew-swarm-single-v2-${RUN}:v2`;
const IMAGE_BROKEN = `opscrew-swarm-single-bad-${RUN}:v3`;

const madeImages: string[] = [];
const pulledBases: string[] = [];
let initializedSwarm = false;
let deployedStack = false;
let workDir: string | undefined;

function singleSwarmPlan(): DeployPlan {
  const base = withBuild(testPlan(), "railpack", { language: "node", version: "22" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      name: APP,
      env: [],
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

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitUntil(label: string, timeoutMs: number, check: () => boolean): void {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    sleepMs(1000);
  }
  const ps = spawnSync("docker", ["service", "ps", "--no-trunc", SERVICE], { encoding: "utf8" });
  const inspect = spawnSync("docker", ["service", "inspect", SERVICE], { encoding: "utf8" });
  throw new Error(
    `Timed out waiting for ${label} (${timeoutMs}ms).\nservice ps:\n${ps.stdout}${ps.stderr}\nservice inspect:\n${inspect.stdout.slice(0, 2000)}`,
  );
}

function serviceUpdateState(): string {
  const res = spawnSync(
    "docker",
    [
      "service",
      "inspect",
      SERVICE,
      "--format",
      "{{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}",
    ],
    { encoding: "utf8" },
  );
  return res.status === 0 ? res.stdout.trim() : "";
}

function serviceSpecImage(): string {
  const res = spawnSync(
    "docker",
    ["service", "inspect", SERVICE, "--format", "{{.Spec.TaskTemplate.ContainerSpec.Image}}"],
    { encoding: "utf8" },
  );
  return res.status === 0 ? res.stdout.trim() : "";
}

function runningHealthyContainerFor(image: string): boolean {
  const ids = spawnSync(
    "docker",
    [
      "ps",
      "-q",
      "--filter",
      `label=com.docker.swarm.service.name=${SERVICE}`,
      "--filter",
      "status=running",
    ],
    { encoding: "utf8" },
  )
    .stdout.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length !== 1) return false;
  const info = spawnSync(
    "docker",
    [
      "inspect",
      "--format",
      "{{.Config.Image}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}",
      ids[0] ?? "",
    ],
    { encoding: "utf8" },
  ).stdout.trim();
  return info === `${image}|healthy`;
}

function stackDeploy(stackFile: string, template: string, image: string): void {
  writeFileSync(stackFile, template.replaceAll(PORTAINER_IMAGE_PLACEHOLDER, image));
  const res = spawnSync(
    "docker",
    ["stack", "deploy", "-c", stackFile, "--resolve-image", "never", STACK],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`docker stack deploy (${image}) failed: ${res.stdout}\n${res.stderr}`);
  }
}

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
  if (deployedStack) {
    spawnSync("docker", ["stack", "rm", STACK], { stdio: "ignore" });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const containers = spawnSync(
        "docker",
        ["ps", "-aq", "--filter", `label=com.docker.stack.namespace=${STACK}`],
        { encoding: "utf8" },
      ).stdout.trim();
      const networks = spawnSync(
        "docker",
        ["network", "ls", "-q", "--filter", `label=com.docker.stack.namespace=${STACK}`],
        { encoding: "utf8" },
      ).stdout.trim();
      if (containers === "" && networks === "") break;
      sleepMs(500);
    }
    const volumes = [
      ...new Set([
        `${STACK}_state`,
        ...spawnSync(
          "docker",
          ["volume", "ls", "-q", "--filter", `label=com.docker.stack.namespace=${STACK}`],
          { encoding: "utf8" },
        )
          .stdout.split("\n")
          .map((s) => s.trim())
          .filter(Boolean),
      ]),
    ];
    spawnSync("docker", ["volume", "rm", "-f", ...volumes], { stdio: "ignore" });
  }
  for (const img of madeImages) {
    spawnSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
  }
  for (const img of pulledBases) {
    spawnSync("docker", ["rmi", "-f", img], { stdio: "ignore" });
  }
  if (initializedSwarm) {
    spawnSync("docker", ["swarm", "leave", "--force"], { stdio: "ignore" });
  }
  if (workDir !== undefined) {
    rmSync(workDir, { recursive: true, force: true });
  }
}, 90_000);

describe.skipIf(Boolean(reason))(
  "app.single stop-first deploy and rollback on a 1-node Docker Swarm (#623)",
  () => {
    it("never runs two web tasks at once across deploy v1, deploy v2, and automatic rollback from broken v3", () => {
      if (!hasImage(IMAGES.busybox.ref)) {
        docker(["pull", "-q", IMAGES.busybox.ref]);
        pulledBases.push(IMAGES.busybox.ref);
      }

      const state = docker(["info", "--format", "{{.Swarm.LocalNodeState}}"]).trim();
      if (state !== "active") {
        docker(["swarm", "init", "--advertise-addr", "127.0.0.1"]);
        initializedSwarm = true;
      }
      const dataNodeId = docker(["info", "--format", "{{.Swarm.NodeID}}"]).trim();
      expect(dataNodeId).toMatch(/^[a-z0-9]{25}$/);

      const plan = singleSwarmPlan();
      const stateFolder = storageVolumeFolders(plan)[0]?.folder;
      if (stateFolder === undefined) throw new Error("Expected state volume folder in plan.");

      buildLockAppImage(IMAGE_V1, stateFolder, "v1", "ok");
      buildLockAppImage(IMAGE_V2, stateFolder, "v2", "ok");
      buildLockAppImage(IMAGE_BROKEN, stateFolder, "v3", "broken");

      const rendered = renderSwarmStack(plan, testContext(), {
        configs: "file",
        dataNodeId,
        web: { mode: "none" },
      });
      expect(rendered.stack.content).toContain("stop_grace_period: 15s");
      expect(rendered.stack.content).toContain("order: stop-first");
      expect(rendered.stack.content).toContain("failure_action: rollback");
      expect(rendered.stack.content).toContain(`node.id == ${dataNodeId}`);

      workDir = mkdtempSync(join(tmpdir(), `opscrew-swarm-single-${RUN}-`));
      const stackFile = join(workDir, "swarm-stack.yaml");
      const stackTemplate = rendered.stack.content;

      // 1. First deploy (v1)
      stackDeploy(stackFile, stackTemplate, IMAGE_V1);
      deployedStack = true;
      waitUntil("v1 healthy", 60_000, () => runningHealthyContainerFor(IMAGE_V1));

      // 2. Second deploy (v2) — stops v1 before starting v2
      stackDeploy(stackFile, stackTemplate, IMAGE_V2);
      waitUntil(
        "v2 update completed",
        90_000,
        () => serviceUpdateState() === "completed" && runningHealthyContainerFor(IMAGE_V2),
      );

      // 3. Broken deploy (v3) — fails healthcheck, Swarm automatically rolls back to v2 with stop-first
      stackDeploy(stackFile, stackTemplate, IMAGE_BROKEN);
      waitUntil(
        "v3 rollback_completed back to v2",
        180_000,
        () =>
          serviceUpdateState() === "rollback_completed" &&
          serviceSpecImage() === IMAGE_V2 &&
          runningHealthyContainerFor(IMAGE_V2),
      );

      // Inspect the shared volume: zero overlaps, strict STOP-before-START sequence ending on v2.
      const volume =
        spawnSync(
          "docker",
          ["volume", "ls", "-q", "--filter", `label=com.docker.stack.namespace=${STACK}`],
          { encoding: "utf8" },
        )
          .stdout.split("\n")
          .map((s) => s.trim())
          .find((name) => name.endsWith("_state")) ?? `${STACK}_state`;
      expect(readVolumeFile(volume, "overlap.log")).toBeUndefined();

      const events = (readVolumeFile(volume, "events.log") ?? "")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(events[0]).toBe("START v1");
      expect(events[1]).toBe("STOP v1");
      expect(events[2]).toBe("START v2");
      expect(events[3]).toBe("STOP v2");
      expect(events[4]).toBe("START v3");
      expect(events[5]).toBe("STOP v3");
      expect(events.at(-1)).toBe("START v2");
      for (let i = 0; i < events.length; i += 2) {
        expect(events[i]).toMatch(/^START /);
        if (i + 1 < events.length) {
          const ver = events[i]?.slice("START ".length);
          expect(events[i + 1]).toBe(`STOP ${ver}`);
        }
      }
    }, 300_000);
  },
);
