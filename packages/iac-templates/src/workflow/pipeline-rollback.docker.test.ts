// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell syntax in test container entrypoint and pipeline script.
/**
 * Real Docker proof for #659: renders a real GitLab CI pipeline for a `deploy.strategy: recreate`
 * app with a worker, deploys `v1`, then deploys a broken `v2` whose health check fails, and runs
 * the rendered pipeline's `after_script` rollback against the live Docker daemon:
 * - `v1` web serves `/api/health` (`v1`) and `v1` worker runs;
 * - `v2` fails its health check and is removed;
 * - the pipeline's rendered `after_script` runs `rollbackCommands` and brings both `v1` web and
 *   `v1` worker back up cleanly, with `/api/health` answering `v1` again.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1` and a running Docker daemon. Cleans up every container
 * (`rm -f -v`), volume, network, image, and temp folder it creates.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { docker, hasImage } from "../__fixtures__/docker";
import { testContext, testPlan } from "../__fixtures__/plans";
import { EDGE_PROJECT } from "../edge";
import { IMAGES } from "../pins";
import { renderCompose, renderEdgeSite, renderRuntimeFiles } from "../runtime";
import { withBuild } from "./__fixtures__/plans";
import { fakeBin, skipReason } from "./__fixtures__/sh";
import { renderGitLabPipeline } from "./gitlab";

const reason = skipReason();
if (reason) console.warn(`[iac-templates] skipping pipeline rollback test on Docker: ${reason}`);

const RUN = randomBytes(3).toString("hex");
const APP = `piperb${RUN}`;
const TEST_EDGE_PROJECT = `opscrew-piperb-edge-${RUN}`;
const IMAGE_BASE = `registry.gitlab.com/acme/${APP}`;
const DIGEST_V1 = `sha256:${"1".repeat(64)}`;
const DIGEST_V2 = `sha256:${"2".repeat(64)}`;
const IMAGE_V1_TAG = `opscrew-piperb-v1-${RUN}:v1`;
const IMAGE_V2_TAG = `opscrew-piperb-v2-${RUN}:v2`;
const IMAGE_V1_REF = `${IMAGE_BASE}@${DIGEST_V1}`;
const IMAGE_V2_REF = `${IMAGE_BASE}@${DIGEST_V2}`;

const madeImages: string[] = [];
const pulledBases: string[] = [];
let createdEdgeNetwork = false;
const workDirs: string[] = [];

function recreatePlan(): DeployPlan {
  const base = withBuild(testPlan(), "railpack", { language: "node", version: "22" });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      name: APP,
      build: { ...base.app.build, probe: "wget" },
    },
    services: [],
    processes: {
      workers: [{ name: "worker", command: "/worker.sh", source: "user", stopGraceSeconds: 10 }],
      cron: [],
    },
    dns: { provider: "none", proxied: false },
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      branch: "main",
    },
    deploy: {
      strategy: "recreate",
      drainSeconds: 5,
      snapshots: false,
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

function buildAppImage(tag: string, version: string, healthy: boolean): void {
  const start = [
    "#!/bin/sh",
    "set -eu",
    "mkdir -p /www/api",
    ...(healthy ? [`printf '%s\\n' ${JSON.stringify(version)} > /www/api/health`] : []),
    'exec httpd -f -p "${PORT:-3000}" -h /www',
  ].join("\n");
  const worker = [
    "#!/bin/sh",
    "set -eu",
    'trap "exit 0" TERM INT',
    "while :; do sleep 1; done",
  ].join("\n");
  const write = (text: string, file: string) =>
    `printf '%s' '${Buffer.from(`${text}\n`, "utf8").toString("base64")}' | base64 -d > ${file} && chmod 755 ${file}`;
  const dockerfile = [
    `FROM ${IMAGES.busybox.ref}`,
    `RUN ${write(start, "/start.sh")} && ${write(worker, "/worker.sh")}`,
    'ENTRYPOINT ["/bin/sh", "-c"]',
    'CMD ["exec /start.sh"]',
  ].join("\n");
  docker(["build", "-q", "-t", tag, "-"], { input: `${dockerfile}\n` });
  madeImages.push(tag);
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
  for (const dir of workDirs) rmSync(dir, { recursive: true, force: true });
}, 60_000);

describe.skipIf(Boolean(reason))("pipeline recreate deploy rollback on Docker (#659)", () => {
  it("restores the previous version and its worker via the rendered GitLab after_script when a recreate deploy fails", () => {
    for (const base of [IMAGES.busybox.ref, IMAGES.kamalProxy.ref, IMAGES.caddy.ref]) {
      if (!hasImage(base)) {
        docker(["pull", "-q", base]);
        pulledBases.push(base);
      }
    }
    createdEdgeNetwork ||= !hasNetwork(EDGE_PROJECT);

    buildAppImage(IMAGE_V1_TAG, "v1", true);
    buildAppImage(IMAGE_V2_TAG, "v2", false);

    const plan = recreatePlan();
    const ctx = testContext({ github: { owner: "acme", repo: APP } });
    const pipeline = renderGitLabPipeline(plan, ctx);
    const docs = parseAllDocuments(pipeline.content).map((d) => {
      expect(d.errors).toEqual([]);
      return d.toJS() as Record<string, Record<string, unknown>>;
    });
    const jobs = docs[docs.length - 1] as Record<string, Record<string, unknown>>;
    const deployScript = ((jobs.deploy?.script as string[] | undefined) ?? []).join("\n");
    const afterScript = ((jobs.deploy?.after_script as string[] | undefined) ?? []).join("\n");

    const workDir = mkdtempSync(join(tmpdir(), `opscrew-piperb-${RUN}-`)).replaceAll("\\", "/");
    workDirs.push(workDir);
    const repoDir = join(workDir, "repo");
    const appsDir = join(workDir, "srv", "apps");
    const appDir = join(appsDir, APP);
    const edgeDir = join(workDir, "srv", "edge");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(edgeDir, "sites"), { recursive: true });

    for (const file of [
      renderCompose(plan),
      ...renderRuntimeFiles(plan),
      ...renderEdgeSite(plan, ctx),
    ]) {
      const target = join(repoDir, file.path);
      mkdirSync(dirname(target), { recursive: true });
      const content = file.path.endsWith("edge/compose.yaml")
        ? file.content.replace(/^ {4}ports:\n(?: {6}- .+\n)+/m, "")
        : file.content;
      writeFileSync(target, content);
    }

    const realDocker = realDockerPath();
    fakeBin(workDir, {
      docker: [
        "#!/bin/sh",
        'if [ "$1" = login ] || [ "$1" = logout ]; then exit 0; fi',
        'if [ "$1" = compose ] && [ "$2" = pull ]; then exit 0; fi',
        'if [ "$1" = image ] && [ "$2" = inspect ]; then exit 0; fi',
        'if [ "$1" = compose ] && [ "$2" = -p ] && [ "$3" = opscrew-edge ]; then',
        `  shift 3; exec "${realDocker}" compose -p ${TEST_EDGE_PROJECT} "$@"`,
        "fi",
        // Map the digest-pinned test refs in APP_IMAGE and .env to the locally built test images.
        `case "\${APP_IMAGE:-}" in ${IMAGE_V1_REF}) APP_IMAGE=${IMAGE_V1_TAG}; export APP_IMAGE ;; ${IMAGE_V2_REF}) APP_IMAGE=${IMAGE_V2_TAG}; export APP_IMAGE ;; esac`,
        'if [ "$1" = compose ] && [ -f .env ]; then',
        `  sed -i -e 's|${IMAGE_V1_REF}|${IMAGE_V1_TAG}|g' -e 's|${IMAGE_V2_REF}|${IMAGE_V2_TAG}|g' .env`,
        "fi",
        // Keep .env referencing the digest after Compose finishes so rollback's grep matches $1.
        `rc=0; "${realDocker}" "$@" || rc=$?`,
        'if [ "$1" = compose ] && [ -f .env ]; then',
        `  sed -i -e 's|${IMAGE_V1_TAG}|${IMAGE_V1_REF}|g' -e 's|${IMAGE_V2_TAG}|${IMAGE_V2_REF}|g' .env`,
        "fi",
        'exit "$rc"',
      ].join("\n"),
      ssh: [
        "#!/usr/bin/env bash",
        'while [[ "$1" != deploy@* ]]; do shift; done',
        "shift",
        'if [[ "$1" == sh && "$2" == -s ]]; then',
        "  shift 3",
        '  script="$(cat)"',
        '  printf "%s\\n" "${script//\\/srv\\//$WORK/srv/}" | sh -s -- "$@"',
        "else",
        '  sh -c "${*//\\/srv\\//$WORK/srv/}"',
        "fi",
      ].join("\n"),
      scp: [
        "#!/usr/bin/env bash",
        'dest="${*: -1}"; dest="$WORK${dest#*:}"',
        'mkdir -p "$dest"',
        'for arg in "$@"; do if [[ "$arg" == opscrew/* && -e "$arg" ]]; then cp -r "$arg" "$dest"; fi; done',
      ].join("\n"),
      flock: "#!/bin/sh\nexit 0",
    });

    const runPipelineScript = (
      script: string,
      image: string,
      extra: Record<string, string> = {},
    ) => {
      const file = join(workDir, "step.sh");
      writeFileSync(file, script);
      return spawnSync("sh", [file], {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${workDir}/bin:${process.env.PATH ?? ""}`,
          WORK: workDir,
          HOME: workDir,
          OPSCREW_APPS_DIR: appsDir,
          OPSCREW_EDGE_DIR: edgeDir,
          CI_REGISTRY: "registry.gitlab.com",
          CI_REGISTRY_IMAGE: IMAGE_BASE,
          CI_REGISTRY_USER: "gitlab-ci-token",
          CI_JOB_TOKEN: "job-tok",
          APP_IMAGE: image,
          OPSCREW_HOST: "203.0.113.10",
          OPSCREW_SSH_PRIVATE_KEY: "dummy-key",
          OPSCREW_SSH_KNOWN_HOSTS: "203.0.113.10 ssh-ed25519 AAAA",
          OPSCREW_APP_ENV: "APP_MODE=prod",
          ...extra,
        },
        encoding: "utf8",
      });
    };

    const composeFile = join(appDir, "compose.yaml");
    const runningImage = (service: string) => {
      const id = docker(["compose", "-f", composeFile, "ps", "-q", service]).trim();
      expect(id, `${service} container is running`).not.toBe("");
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

    // 1. First deploy (v1): web and worker both start on v1; after_script skips on success.
    const deploy1 = runPipelineScript(deployScript, IMAGE_V1_REF);
    expect(deploy1.status, `${deploy1.stdout}\n${deploy1.stderr}`).toBe(0);
    const after1 = runPipelineScript(afterScript, IMAGE_V1_REF, { CI_JOB_STATUS: "success" });
    expect(after1.status, after1.stderr).toBe(0);
    expect(runningImage("app")).toBe(IMAGE_V1_TAG);
    expect(runningImage("worker")).toBe(IMAGE_V1_TAG);
    expect(healthAnswer()).toBe("v1");

    // 2. Broken deploy (v2): v1 stops, v2 fails its health check and is removed.
    const deploy2 = runPipelineScript(deployScript, IMAGE_V2_REF);
    expect(deploy2.status).not.toBe(0);
    expect(`${deploy2.stdout}\n${deploy2.stderr}`).toContain(
      "The app is down until OpsCrew puts the previous version back.",
    );
    expect(existsSync(join(appDir, ".failed-deploy", "app.log"))).toBe(true);
    expect(docker(["compose", "-f", composeFile, "ps", "-aq", "app"]).trim()).toBe("");

    // 3. GitLab after_script runs on failure: brings both v1 web and v1 worker back cleanly.
    const after2 = runPipelineScript(afterScript, IMAGE_V2_REF, { CI_JOB_STATUS: "failed" });
    expect(`${after2.stdout}\n${after2.stderr}`).toContain(
      "The deploy failed; OpsCrew restored the previous version.",
    );
    expect(runningImage("app")).toBe(IMAGE_V1_TAG);
    expect(runningImage("worker")).toBe(IMAGE_V1_TAG);
    expect(healthAnswer()).toBe("v1");
  }, 300_000);
});
