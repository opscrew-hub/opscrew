// Issue #514: a move keeps the build design recorded, for every language, or stops before it writes
// the plan. Python's and Ruby's own cases are in python-build.test.ts and ruby-build.test.ts.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable } from "@opscrew/core";
import {
  type AppBuild,
  type ProjectFacts,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { APP, makeFacts, moveHarness } from "../testing";
import { run } from "./__fixtures__/assert";

const laravel: Partial<ProjectFacts> = {
  languages: ["php"],
  packageManager: "none",
  frameworks: [{ name: "laravel", path: "." }],
};

const language = (name: string, frameworks: ProjectFacts["frameworks"] = []) =>
  ({ languages: [name], packageManager: "none", frameworks }) as Partial<ProjectFacts>;

const build = (o: Partial<AppBuild> & Pick<AppBuild, "builder" | "runtime">): AppBuild => ({
  chosen: "auto",
  reason: "As design chose.",
  probe: "none",
  ...o,
});

describe.skipIf(!findExecutable("git"))("runRetarget: the recorded build (#514)", () => {
  /** A move of an app with `facts` and `recorded` as its build, and its Dockerfile when asked. */
  async function move(
    facts: Partial<ProjectFacts>,
    recorded: AppBuild,
    dockerfile: "generated" | "own" | "absent",
  ) {
    const h = await moveHarness();
    const before = await readArtifact("plan", h.paths.files.plan);
    const path = before.app.dockerfile;
    await writeArtifact("architecture", h.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-12-23T09:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: makeFacts({
        name: APP,
        ...facts,
        ...(dockerfile === "absent" ? {} : { docker: { dockerfile: path } }),
      }),
      summary: "An app.",
      risks: [],
      aiEnriched: false,
    });
    await writeArtifact("plan", h.paths.files.plan, {
      ...before,
      app: { ...before.app, build: recorded },
    });
    if (dockerfile === "absent") await rm(join(h.paths.root, path), { force: true });
    else await writeFile(join(h.paths.root, path), "FROM scratch\n");
    const moved = run(h, { confirmStart: async () => true });
    return { moved, after: () => readArtifact("plan", h.paths.files.plan) };
  }

  const kept: [string, Partial<ProjectFacts>, AppBuild, "generated" | "own" | "absent"][] = [
    [
      "Go in OpsCrew's Dockerfile",
      language("go"),
      build({
        builder: "generated-dockerfile",
        runtime: { language: "go", version: "1.24" },
        goCgoEnabled: true,
      }),
      "generated",
    ],
    [
      "Java in OpsCrew's Dockerfile, chosen by the user",
      language("java"),
      build({
        builder: "generated-dockerfile",
        chosen: "user",
        runtime: { language: "java", version: "21" },
        jvmMaxRamPercentage: 60,
      }),
      "generated",
    ],
    [
      "Elixir's versions",
      language("elixir", [{ name: "phoenix", path: "." }]),
      build({
        builder: "generated-dockerfile",
        runtime: { language: "elixir", version: "1.17" },
        elixirVersion: "1.17",
        otpVersion: "27",
      }),
      "generated",
    ],
    [
      "PHP-FPM in the user's Dockerfile",
      laravel,
      build({
        builder: "own-dockerfile",
        runtime: { language: "php", version: "8.4" },
        phpRuntime: "php-fpm",
      }),
      "own",
    ],
    [
      "FrankenPHP with Railpack",
      laravel,
      build({
        builder: "railpack",
        runtime: { language: "php", version: "8.4" },
        probe: "php",
        phpRuntime: "frankenphp",
      }),
      "absent",
    ],
  ];
  it.each(kept)("keeps %s", async (_name, facts, recorded, dockerfile) => {
    const { moved, after } = await move(facts, recorded, dockerfile);
    await moved;
    const { builder, chosen, runtime, probe, reason, ...settings } = recorded;
    expect((await after()).app.build).toMatchObject({ builder, chosen, ...settings });
    if (builder === "generated-dockerfile") expect((await after()).app.build).toEqual(recorded);
  });

  it("stops when the Dockerfile of a PHP runtime Railpack can't run was deleted", async () => {
    const recorded = build({
      builder: "own-dockerfile",
      runtime: { language: "php", version: "8.4" },
      phpRuntime: "php-fpm",
    });
    const { moved, after } = await move(laravel, recorded, "absent");
    await expect(moved).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
    const plan = await after();
    expect(plan.app.build).toEqual(recorded);
    expect(plan.retarget).toBeUndefined();
  });
});
