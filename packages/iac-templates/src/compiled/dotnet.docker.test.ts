/**
 * Feature 088 (T8804, SC-8802): Hardened .NET Kestrel chiseled multi-stage Dockerfile smoke test
 * on Docker. Verifies multi-arch (`amd64`/`arm64`) pinned images, non-root uid 1654,
 * `cap_drop: ALL`, `read_only: true`, zero shell/SDK in final image, HTTP 200,
 * `DOTNET_GCHeapHardLimitPercent=0x4B`, and PID 1 `SIGTERM` graceful drain.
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
import { DOTNET_CHISELED_TMPFS, DOTNET_CHISELED_USER } from "./server";

const SKIP =
  process.env.OPSCREW_DOCKER_TESTS === "1" ? undefined : "set OPSCREW_DOCKER_TESTS=1 to run it";
if (SKIP !== undefined) console.warn(`Skipping .NET hardened image smoke test: ${SKIP}.`);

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
  name: "DotnetFixture",
  languages: ["other"],
  packageManager: "none",
  frameworks: [{ name: "aspnet-core", version: "10.0", path: "." }],
  appKind: "api",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: { dotnet: "10.0" },
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
  port: 8080,
};

describe.skipIf(SKIP !== undefined)(".NET hardened chiseled image on Docker (T8804)", () => {
  let tag = "";

  it("pins multi-arch amd64/arm64 SDK and chiseled ASP.NET runtime images", () => {
    assertMultiArchPin(IMAGES.dotnet10Sdk.ref);
    assertMultiArchPin(IMAGES.dotnet10Aspnet.ref);
  });

  it("builds the hardened multi-stage image", () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-dotnet-smoke-"));
    dirs.push(dir);
    const ctx = join(dir, "context");
    cpSync(fileURLToPath(new URL("./__fixtures__/dotnet-kestrel", import.meta.url)), ctx, {
      recursive: true,
    });
    const files = renderDockerAssets(FACTS, {
      appPort: 8080,
      healthPath: "/health",
      dotnetApp: {
        webProject: "App.csproj",
        assemblyName: "DotnetFixture",
        kestrel: true,
        targetFramework: "10.0",
      },
    });
    for (const file of files) writeFileSync(join(ctx, file.path), file.content);
    tag = `opscrew-dotnet-smoke-${randomBytes(4).toString("hex")}:test`;
    images.push(tag);
    docker(["build", "--quiet", "-t", tag, ctx]);

    const user = docker(["image", "inspect", "--format", "{{.Config.User}}", tag]);
    expect(user).toBe(DOTNET_CHISELED_USER);
  }, 1_800_000);

  it("serves HTTP 200 under read_only + cap_drop ALL, has no shell, and drains SIGTERM as PID 1", async () => {
    const container = await startHardenedContainer(tag, {
      port: 8080,
      tmpfs: DOTNET_CHISELED_TMPFS,
    });
    containers.push(container.id);

    const res = await fetch(`${container.baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      pid: 1,
      environment: "Production",
      gcHardLimit: "0x4B",
      diagnostics: "0",
      forwardedHeadersEnabled: "true",
    });

    assertNoShellOrToolchain(container.id, ["/bin/sh", "sh", "bash", "clang", "gcc"]);

    const drained = await verifySigtermDrain(container);
    expect(drained.status).toBe(200);
    expect(drained.body).toBe("drained");
    expect(drained.exitCode).toBe(0);
  });
});
