// Feature 086 (T8607): a move keeps the plan's JavaScript runtime and Deno's permissions. Every
// runtime is let through the release gate, whatever the release's own gate holds.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { JS_RUNTIMES, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setEnabledJsRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { APP, makeFacts, moveHarness } from "../testing";
import { run } from "./__fixtures__/assert";

setEnabledJsRuntimesForTests(JS_RUNTIMES);

describe.skipIf(!findExecutable("git"))("runRetarget: a JavaScript runtime (086)", () => {
  /** A move of an Oak app on Deno, whose Dockerfile is in the repository or not. */
  async function denoMove(dockerfile: boolean) {
    const h = await moveHarness();
    await writeArtifact("architecture", h.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-12-23T09:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: makeFacts({
        name: APP,
        languages: ["typescript"],
        packageManager: "none",
        frameworks: [],
        appKind: "unknown",
      }),
      summary: "An Oak app.",
      risks: [],
      aiEnriched: false,
    });
    const before = await readArtifact("plan", h.paths.files.plan);
    const build = {
      builder: "generated-dockerfile" as const,
      chosen: "auto" as const,
      reason: "A JavaScript runtime.",
      runtime: { language: "node" as const, version: "24" },
      probe: "deno" as const,
      jsRuntime: "deno" as const,
      denoPermissions: ["net=0.0.0.0:3000", "env", "read=/app"],
    };
    await writeArtifact("plan", h.paths.files.plan, { ...before, app: { ...before.app, build } });
    const path = join(h.paths.root, before.app.dockerfile);
    if (dockerfile) await writeFile(path, "FROM scratch\n");
    else await rm(path, { force: true });
    return { h, build };
  }

  it("keeps the runtime and the permissions design recorded", async () => {
    const { h, build } = await denoMove(true);
    await run(h, { confirmStart: async () => true });
    const plan = await readArtifact("plan", h.paths.files.plan);
    expect(plan.app.build).toEqual(build);
    expect(plan.retarget).toBeDefined();
  });

  it("stops when the runtime's Dockerfile was deleted, before anything changes", async () => {
    const { h, build } = await denoMove(false);
    await expect(run(h, { confirmStart: async () => true })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The new side's builder needs a Dockerfile this repository lacks: run `opscrew design` and `opscrew adapt` first. Nothing was changed.",
    });
    const plan = await readArtifact("plan", h.paths.files.plan);
    expect(plan.app.build).toEqual(build);
    expect(plan.retarget).toBeUndefined();
  });
});
