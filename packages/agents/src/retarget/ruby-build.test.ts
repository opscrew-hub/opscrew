// Feature 085 (T8507): a move keeps the plan's Ruby runtime and its tuning. Every runtime is let
// through the release gate, whatever the release's own gate holds.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { RUBY_RUNTIMES, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setEnabledRubyRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { APP, makeFacts, moveHarness } from "../testing";
import { run } from "./__fixtures__/assert";

setEnabledRubyRuntimesForTests(RUBY_RUNTIMES);

describe.skipIf(!findExecutable("git"))("runRetarget: a Ruby runtime (085)", () => {
  /** A move of a Rails app without a Dockerfile, as the last analyze found it. */
  async function railsMove() {
    const h = await moveHarness();
    await writeArtifact("architecture", h.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-11-20T09:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: makeFacts({
        name: APP,
        languages: ["ruby"],
        packageManager: "none",
        frameworks: [{ name: "rails", path: "." }],
      }),
      summary: "A Rails app.",
      risks: [],
      aiEnriched: false,
    });
    return h;
  }

  it("keeps the Ruby runtime and tuning design recorded", async () => {
    const h = await railsMove();
    const before = await readArtifact("plan", h.paths.files.plan);
    const ruby = {
      rubyRuntime: "puma" as const,
      rubyVersion: "3.4" as const,
      rubyWorkers: 4,
      rubyThreads: 5,
    };
    const build = {
      builder: "generated-dockerfile" as const,
      chosen: "auto" as const,
      reason: "A Ruby runtime.",
      runtime: { language: "ruby" as const, version: "3.4.2" },
      probe: "ruby" as const,
      ...ruby,
    };
    await writeArtifact("plan", h.paths.files.plan, { ...before, app: { ...before.app, build } });
    await writeFile(join(h.paths.root, before.app.dockerfile), "FROM scratch\n");
    await run(h, { confirmStart: async () => true });
    const plan = await readArtifact("plan", h.paths.files.plan);
    expect(plan.app.build).toMatchObject({ builder: "generated-dockerfile", ...ruby });
  });

  it("stops when the app's own Dockerfile was deleted, before a builder that can't take the runtime", async () => {
    const h = await railsMove();
    const before = await readArtifact("plan", h.paths.files.plan);
    const build = {
      builder: "own-dockerfile" as const,
      chosen: "auto" as const,
      reason: "The repository has its own Dockerfile.",
      runtime: { language: "ruby" as const, version: "3.4.2" },
      probe: "ruby" as const,
      rubyRuntime: "puma" as const,
    };
    await writeArtifact("plan", h.paths.files.plan, { ...before, app: { ...before.app, build } });
    await rm(join(h.paths.root, before.app.dockerfile), { force: true });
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
