// Feature 085 (T8507): what adapt writes for a plan with a Ruby runtime. Every runtime is let through
// the release gate, whatever the release's own gate holds.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeAgentRuntime, fakeSecret } from "@opscrew/core/testing";
import { RUBY_RUNTIMES, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setEnabledRubyRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { makeFacts, ScriptedApprovalHandler } from "../testing";
import { createTestRepo, FakeGitHub, GIT, nextChanges } from "./__fixtures__/repo";
import { runAdapt } from "./run";

setEnabledRubyRuntimesForTests(RUBY_RUNTIMES);

describe.skipIf(GIT === undefined)("runAdapt: a Ruby runtime (085)", () => {
  it("adds a settings file with a registry's token to the .dockerignore the app has", async () => {
    const runtime = new FakeAgentRuntime({
      phases: { adapt: async () => ({ costUsd: 0, model: "none", output: { changes: [] } }) },
    });
    const { deps, root } = await createTestRepo({
      facts: makeFacts({
        name: "shop",
        languages: ["ruby"],
        packageManager: "none",
        frameworks: [{ name: "rails", path: "." }],
        envVars: [],
        port: 3000,
      }),
      changes: nextChanges().filter((change) => change.kind === "dockerignore"),
      files: {
        Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.0"\ngem "puma"\n',
        ".dockerignore": "# Ours\n/tmp/*\n",
        ".npmrc": `//npm.example.com/:_authToken=${fakeSecret("generic-password", "npm")}\n`,
        "admin/.yarnrc.yml": "nodeLinker: node-modules\n",
      },
      depsOptions: { approvalHandler: new ScriptedApprovalHandler(() => true), runtime },
    });
    const before = await readArtifact("plan", deps.paths.files.plan);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...before,
      app: {
        ...before.app,
        port: 3000,
        env: [],
        build: {
          builder: "generated-dockerfile",
          chosen: "auto",
          reason: "The reason.",
          runtime: { language: "ruby", version: "3.4" },
          probe: "ruby",
          rubyRuntime: "puma",
          rubyVersion: "3.4",
        },
      },
    });
    await runAdapt(deps, { github: new FakeGitHub(), push: false });
    const lines = (await readFile(join(root, ".dockerignore"), "utf8")).split("\n");
    expect(lines.slice(0, 2)).toEqual(["# Ours", "/tmp/*"]);
    expect(lines).toContain(".npmrc");
    expect(lines.join("\n")).not.toContain("yarnrc");
    expect(runtime.requests).toHaveLength(0);
  });
});
