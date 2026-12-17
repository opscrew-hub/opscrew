// Feature 084 (T8407) with the release gate as it is: no Python runtime has passed its smoke tests
// on amd64 and arm64 yet (`ENABLED_PYTHON_RUNTIMES` is empty), so design takes and proposes none.
// When the first runtime is enabled, this file's expectations change with the gate.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Architecture, ENABLED_PYTHON_RUNTIMES, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, euCatalog, makeFacts, makeRequirements } from "../testing";
import { pythonSetFlags } from "./python-runtime";
import { runDesign } from "./run";

describe("design: Python runtimes behind the release gate (084)", () => {
  it("has no runtime enabled yet", () => {
    expect(ENABLED_PYTHON_RUNTIMES).toEqual([]);
  });

  it("refuses --set build.pythonRuntime with the schema's reason", () => {
    expect(() => pythonSetFlags(["build.pythonRuntime=granian"])).toThrow(
      "--set build.pythonRuntime=granian: build.pythonRuntime can't be set yet: no Python runtime is available in this release (none has passed its smoke tests on amd64 and arm64); remove pythonRuntime, and the app builds as it does today.",
    );
  });

  it("proposes no runtime, and designs a Python app as before", async () => {
    const deps = await createTestPhaseDeps();
    await writeFile(join(deps.paths.root, "requirements.txt"), "fastapi\ngranian\n");
    await writeFile(
      join(deps.paths.root, "main.py"),
      "from fastapi import FastAPI\napp = FastAPI()\n",
    );
    const architecture: Architecture = {
      schemaVersion: 1,
      generatedAt: "2026-10-11T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: makeFacts({
        name: "api",
        languages: ["python"],
        packageManager: "pip",
        port: 8000,
        frameworks: [{ name: "fastapi", path: "." }],
      }),
      summary: "An app.",
      risks: [],
      aiEnriched: false,
    };
    await writeArtifact("architecture", deps.paths.files.architecture, architecture);
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    const result = await runDesign(deps, { catalog: euCatalog() });
    expect(result.plan.app.build).toMatchObject({ builder: "generated-dockerfile" });
    expect(result.plan.app.build).not.toHaveProperty("pythonRuntime");
    expect(deps.reporter.text()).not.toContain("pythonRuntime");
    await expect(
      runDesign(deps, { catalog: euCatalog(), setFlags: ["build.pythonRuntime=granian"] }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});
