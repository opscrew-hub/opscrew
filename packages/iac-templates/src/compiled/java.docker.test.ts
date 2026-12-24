/**
 * Feature 088 (T8804, SC-8802): Hardened Java/Kotlin multi-stage Dockerfile smoke test on Docker.
 * Verifies multi-arch (`amd64`/`arm64`) pinned images, non-root uid 65532, `cap_drop: ALL`,
 * `read_only: true`, zero shell/JDK compiler in final image, HTTP 200, and PID 1 `SIGTERM` drain.
 *
 * Runs only with `OPSCREW_DOCKER_TESTS=1`.
 */
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { afterAll, describe, expect, it } from "vitest";
import { docker } from "../__fixtures__/docker";
import { renderDockerAssets } from "../docker";
import { IMAGES } from "../pins";
import {
  assertMultiArchPin,
  assertNoShellOrToolchain,
  startHardenedContainer,
  verifySigtermDrain,
} from "./__fixtures__/docker-smoke";
import { DISTROLESS_NONROOT_USER, DISTROLESS_TMPFS } from "./server";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping Java hardened image smoke test: ${SKIP}.`);

const images: string[] = [];
const containers: string[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const id of containers) {
    try {
      docker(["rm", "-f", "-v", id], { timeoutMs: 30_000 });
    } catch {
      // already removed
    }
  }
  for (const tag of images) {
    try {
      docker(["image", "rm", "-f", tag], { timeoutMs: 120_000 });
    } catch {
      // ignore cleanup error
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}, 120_000);

const FACTS: ProjectFacts = {
  name: "java-http",
  languages: ["java"],
  packageManager: "none",
  frameworks: [{ name: "spring-boot", version: "3.4.0", path: "." }],
  appKind: "api",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: { java: "21" },
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
  port: 8080,
};

describe.skipIf(SKIP !== undefined)("Java hardened distroless image on Docker (T8804)", () => {
  let tag = "";

  it("pins multi-arch amd64/arm64 builder and distroless JRE images", () => {
    assertMultiArchPin(IMAGES.maven21.ref);
    assertMultiArchPin(IMAGES.distrolessJava21.ref);
  });

  it("builds the hardened multi-stage image", () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-java-smoke-"));
    dirs.push(dir);
    const ctx = join(dir, "context");
    cpSync(fileURLToPath(new URL("./__fixtures__/java-http", import.meta.url)), ctx, {
      recursive: true,
    });
    const files = renderDockerAssets(FACTS, {
      appPort: 8080,
      healthPath: "/health",
      javaApp: {
        buildTool: "maven",
        wrapper: false,
        framework: "spring-boot",
        springServer: "tomcat",
        javaVersion: "21",
      },
      drainSeconds: 10,
    });
    for (const file of files) writeFileSync(join(ctx, file.path), file.content);
    tag = `opscrew-java-smoke-${randomBytes(4).toString("hex")}:test`;
    images.push(tag);
    docker(["build", "--quiet", "-t", tag, ctx]);

    const user = docker(["image", "inspect", "--format", "{{.Config.User}}", tag]);
    expect(user).toBe(DISTROLESS_NONROOT_USER);
  }, 1_800_000);

  it("serves HTTP 200 under read_only + cap_drop ALL, has no shell/javac, and drains SIGTERM as PID 1", async () => {
    const container = await startHardenedContainer(tag, {
      port: 8080,
      tmpfs: DISTROLESS_TMPFS,
    });
    containers.push(container.id);

    const res = await fetch(`${container.baseUrl}/health`, {
      headers: { "X-Forwarded-Proto": "https" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      pid: 1,
      serverShutdown: "graceful",
      forwardHeaders: "framework",
      xForwardedProto: "https",
    });
    expect(String(body.javaToolOptions)).toContain("-XX:MaxRAMPercentage=75.0");

    assertNoShellOrToolchain(container.id, ["/bin/sh", "sh", "javac", "mvn"]);

    const drained = await verifySigtermDrain(container);
    expect(drained.status).toBe(200);
    expect(drained.body).toBe("drained");
    expect([0, 143]).toContain(drained.exitCode);
  });
});
