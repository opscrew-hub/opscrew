/**
 * Feature 088 (T8805, SC-8802): Hardened Rust Axum (`cargo-chef` -> `distroless/cc-debian12:nonroot`)
 * multi-stage Dockerfile smoke test on Docker. Verifies multi-arch (`amd64`/`arm64`) pinned images,
 * non-root uid 65532, `cap_drop: ALL`, `read_only: true`, zero shell/`rustc`/`cargo` in final
 * image, HTTP 200, and PID 1 `SIGTERM` graceful drain.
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
if (SKIP !== undefined) console.warn(`Skipping Rust hardened image smoke test: ${SKIP}.`);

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
  name: "rust-axum-fixture",
  languages: ["rust"],
  packageManager: "none",
  frameworks: [{ name: "axum", version: "0.8.0", path: "." }],
  appKind: "api",
  platformExport: { platform: "none", evidence: [] },
  build: {},
  runtimeVersions: { rust: "1.98" },
  envVars: [],
  services: [],
  docker: {},
  monorepo: false,
  appDir: ".",
  git: {},
  port: 8080,
};

describe.skipIf(SKIP !== undefined)("Rust Axum hardened distroless image on Docker (T8805)", () => {
  let tag = "";

  it("pins multi-arch amd64/arm64 cargo-chef builder and distroless cc images", () => {
    assertMultiArchPin(IMAGES.cargoChef.ref);
    assertMultiArchPin(IMAGES.distrolessCc.ref);
  });

  it("builds the hardened multi-stage cargo-chef image", () => {
    const dir = mkdtempSync(join(tmpdir(), "opscrew-rust-smoke-"));
    dirs.push(dir);
    const ctx = join(dir, "context");
    cpSync(fileURLToPath(new URL("./__fixtures__/rust-axum", import.meta.url)), ctx, {
      recursive: true,
    });
    const files = renderDockerAssets(FACTS, {
      appPort: 8080,
      healthPath: "/health",
      rustApp: {
        hasCargoToml: true,
        packageName: "rust-axum-fixture",
        binaryNames: ["rust-axum-fixture"],
        frameworks: ["axum"],
        rustVersion: "1.98",
      },
    });
    for (const file of files) writeFileSync(join(ctx, file.path), file.content);
    tag = `opscrew-rust-smoke-${randomBytes(4).toString("hex")}:test`;
    images.push(tag);
    docker(["build", "--progress=plain", "-t", tag, ctx]);

    const user = docker(["image", "inspect", "--format", "{{.Config.User}}", tag]);
    expect(user).toBe(DISTROLESS_NONROOT_USER);
  }, 1_800_000);

  it("serves HTTP 200 under read_only + cap_drop ALL, has no shell/rustc/cargo, and drains SIGTERM as PID 1", async () => {
    const container = await startHardenedContainer(tag, {
      port: 8080,
      tmpfs: DISTROLESS_TMPFS,
    });
    containers.push(container.id);

    const res = await fetch(`${container.baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      pid: 1,
      rust_log: "info",
    });

    assertNoShellOrToolchain(container.id, ["/bin/sh", "sh", "rustc", "cargo", "gcc"]);

    const drained = await verifySigtermDrain(container);
    expect(drained.status).toBe(200);
    expect(drained.body).toBe("drained");
    expect(drained.exitCode).toBe(0);
  });
});
