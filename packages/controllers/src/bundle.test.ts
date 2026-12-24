import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLOUD_PROVIDER_POOL_TEXTS } from "@opscrew/contracts";
import { sha256Hex } from "@opscrew/core";
import { TOKEN_PATTERNS } from "@opscrew/core/redact";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { buildDecisionScript } from "../scripts/gen-bundle";
import { CONTROLLER_DECISION_SCRIPT, CONTROLLER_DECISION_SHA256 } from "./generated/bundle";
import { CONTROLLER_DECISION_VERSION } from "./generated/version";

const CURRENT_DIGEST = `ghcr.io/acme/shop@sha256:${"a".repeat(64)}`;
const PREVIOUS_DIGEST = `ghcr.io/acme/shop@sha256:${"b".repeat(64)}`;
const MIGRATION_HASH = "c".repeat(64);
const NOW = 1_760_000_000_000;

async function runBundle(input: string) {
  const dir = await tempDir("opscrew-controller-bundle-");
  const script = join(dir, "controller-decision.mjs");
  await writeFile(script, CONTROLLER_DECISION_SCRIPT, "utf8");
  const system = process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {};
  const run = spawnSync(process.execPath, [script], {
    input,
    env: system,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("the controller decision bundle", () => {
  it("is the committed one: run gen:bundle after changing the decision program", async () => {
    const built = await buildDecisionScript();
    expect(CONTROLLER_DECISION_SCRIPT).toBe(built);
    expect(CONTROLLER_DECISION_SHA256).toBe(sha256Hex(CONTROLLER_DECISION_SCRIPT));
  }, 30_000);

  it("names its version and how it is made", () => {
    const header = CONTROLLER_DECISION_SCRIPT.split("\n").slice(0, 3).join("\n");
    expect(header).toContain(CONTROLLER_DECISION_VERSION);
    expect(header).toContain("pnpm --filter @opscrew/controllers gen:bundle");
  });

  it("imports only node:process and the pure node:path (zero fs, network, or child_process access)", () => {
    const specifiers = [
      ...CONTROLLER_DECISION_SCRIPT.matchAll(
        /^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm,
      ),
      ...CONTROLLER_DECISION_SCRIPT.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...CONTROLLER_DECISION_SCRIPT.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
      ...CONTROLLER_DECISION_SCRIPT.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    expect([...new Set(specifiers)].sort()).toEqual(["node:path", "node:process"]);
    expect(CONTROLLER_DECISION_SCRIPT).not.toMatch(/Dynamic require of/);
  });

  it("has none of the texts on a pool's place, so another wording leaves it as it is", () => {
    const texts = Object.values(CLOUD_PROVIDER_POOL_TEXTS).flatMap((t) => t?.setup ?? []);
    expect(texts).not.toEqual([]);
    for (const text of texts) expect(CONTROLLER_DECISION_SCRIPT).not.toContain(text);
  });

  it("stays under 1 MiB", () => {
    expect(Buffer.byteLength(CONTROLLER_DECISION_SCRIPT, "utf8")).toBeLessThanOrEqual(1024 * 1024);
  });

  it("holds no secret-shaped literal", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      const found = CONTROLLER_DECISION_SCRIPT.match(new RegExp(pattern.source, pattern.flags));
      expect(found, id).toBeNull();
    }
  });

  it("evaluates a crash-loop rollback-once request on stdin -> stdout", async () => {
    const payload = JSON.stringify({
      controller: "crash-loop",
      policy: {
        app: "shop",
        environment: "prod",
        restartThreshold: 3,
        observationWindowSeconds: 300,
        previousReleaseSource: "recorded-digest",
      },
      state: { disarmed: false, rolledBackReleases: [] },
      observation: {
        releaseDigest: CURRENT_DIGEST,
        initialHealthCheckPassed: true,
        deployedAtMs: NOW - 60_000,
        restartCount: 3,
        releaseMarkers: {
          currentMigrationRecord: MIGRATION_HASH,
          previousMigrationRecord: MIGRATION_HASH,
        },
      },
      sources: { recordedDigestImage: PREVIOUS_DIGEST },
      nowMs: NOW,
    });
    const res = await runBundle(payload);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    const decision = JSON.parse(res.stdout);
    expect(decision).toMatchObject({
      action: "rollback-once",
      fromDigest: CURRENT_DIGEST,
      toDigest: PREVIOUS_DIGEST,
      resolvedFrom: "recorded-digest",
      databaseStep: "keep",
      disarmController: true,
      alertOwner: true,
    });
  });

  it("fails closed (exit 1) on invalid JSON or invalid policy", async () => {
    const badJson = await runBundle("{not-json");
    expect(badJson.status).toBe(1);
    expect(badJson.stdout).toBe("");
    expect(badJson.stderr).toContain("valid JSON");

    const badPolicy = await runBundle(
      JSON.stringify({
        controller: "crash-loop",
        policy: { app: "shop", environment: "prod", previousReleaseSource: "opscrew-previous-tag" },
        state: { disarmed: false, rolledBackReleases: [] },
        observation: {},
        sources: {},
        nowMs: NOW,
      }),
    );
    expect(badPolicy.status).toBe(1);
    expect(badPolicy.stdout).toBe("");
    expect(badPolicy.stderr).toContain("Invalid controller decision input");
  });
});
