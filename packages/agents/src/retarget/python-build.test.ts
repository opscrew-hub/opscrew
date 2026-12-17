// Feature 084 (T8407): a move keeps the plan's Python runtime and its tuning. Every runtime is let
// through the release gate, whatever the release's own gate holds.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { PYTHON_RUNTIMES, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setEnabledPythonRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { APP, makeFacts, moveHarness } from "../testing";
import { run } from "./__fixtures__/assert";

setEnabledPythonRuntimesForTests(PYTHON_RUNTIMES);

describe.skipIf(!findExecutable("git"))("runRetarget: a Python runtime (084)", () => {
  it("keeps the Python runtime and tuning design recorded", async () => {
    const h = await moveHarness();
    await writeArtifact("architecture", h.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-11-20T09:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: makeFacts({
        name: APP,
        languages: ["python"],
        packageManager: "pip",
        frameworks: [{ name: "fastapi", path: "." }],
      }),
      summary: "An API.",
      risks: [],
      aiEnriched: false,
    });
    const before = await readArtifact("plan", h.paths.files.plan);
    const python = {
      pythonRuntime: "granian" as const,
      pythonInterface: "asgi" as const,
      pythonWorkers: 4,
      pythonWorkerMemoryMb: 96,
    };
    const build = {
      builder: "generated-dockerfile" as const,
      chosen: "auto" as const,
      reason: "OpsCrew has a Dockerfile for FastAPI.",
      runtime: { language: "python" as const, version: "3.14" },
      probe: "python" as const,
      ...python,
    };
    await writeArtifact("plan", h.paths.files.plan, { ...before, app: { ...before.app, build } });
    await writeFile(join(h.paths.root, before.app.dockerfile), "FROM scratch\n");
    await run(h, { confirmStart: async () => true });
    const plan = await readArtifact("plan", h.paths.files.plan);
    expect(plan.app.build).toMatchObject({ builder: "generated-dockerfile", ...python });
  });
});
