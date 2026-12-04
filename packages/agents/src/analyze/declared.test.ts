import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exists } from "@opscrew/core";
import { materializeFixture } from "@opscrew/core/testing";
import { ArtifactError, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { runAnalyze } from "./run";

const examples = fileURLToPath(new URL("../../../../examples/", import.meta.url));

async function fixtureRepo(example = "express-api") {
  const root = await mkdtemp(join(tmpdir(), `opscrew-analyze-declared-${example}-`));
  await materializeFixture(join(examples, example), root);
  return root;
}

describe("runAnalyze with opscrew/declared.yaml (066 T6603)", () => {
  it("refuses an invalid opscrew/declared.yaml early without writing architecture.json", async () => {
    const root = await fixtureRepo();
    const deps = await createTestPhaseDeps({ root });
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\ntarget:\n  provider: hetzner\n",
      "utf8",
    );

    const error = await runAnalyze(deps, { ai: false }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).message).toContain("declared.yaml");
    expect((error as ArtifactError).message).toContain("is set by design, not declared");
    expect(await exists(deps.paths.files.architecture)).toBe(false);
  });

  it("refuses an invalid declared.yaml for a further app", async () => {
    const root = await fixtureRepo();
    const deps = await createTestPhaseDeps({ root, app: "api" });
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(deps.paths.files.declared, "schemaVersion: 1\nunknownField: 123\n", "utf8");

    const error = await runAnalyze(deps, { ai: false }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).message.replaceAll("\\", "/")).toContain(
      "apps/api/declared.yaml",
    );
    expect(await exists(deps.paths.files.architecture)).toBe(false);
  });

  it("succeeds with a valid fragment and keeps pure detected facts in architecture.json", async () => {
    const root = await fixtureRepo();
    const deps = await createTestPhaseDeps({ root });
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(
      deps.paths.files.declared,
      "schemaVersion: 1\napp:\n  port: 8080\n  healthPath: /healthz\n",
      "utf8",
    );

    const result = await runAnalyze(deps, { ai: false });
    const written = await readArtifact("architecture", deps.paths.files.architecture);
    // architecture.json holds what detection found, not the fragment's overrides.
    expect(written.facts.port).not.toBe(8080);
    expect(result.architecture.facts.port).toBe(written.facts.port);
  });
});
