// Feature 086 (T8607): what adapt writes for a plan with a JavaScript runtime. Every runtime is let
// through the release gate, whatever the release's own gate holds.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeAgentRuntime, fakeSecret } from "@opscrew/core/testing";
import { JS_RUNTIMES, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setEnabledJsRuntimesForTests } from "@opscrew/plan-schema/testing";
import { describe, expect, it } from "vitest";
import { makeFacts, ScriptedApprovalHandler } from "../testing";
import { createTestRepo, FakeGitHub, GIT, nextChanges } from "./__fixtures__/repo";
import { runAdapt } from "./run";

setEnabledJsRuntimesForTests(JS_RUNTIMES);

describe.skipIf(GIT === undefined)("runAdapt: a JavaScript runtime (086)", () => {
  it("adds a settings file with a registry's token to the .dockerignore the app has", async () => {
    const runtime = new FakeAgentRuntime({
      phases: { adapt: async () => ({ costUsd: 0, model: "none", output: { changes: [] } }) },
    });
    const { deps, root } = await createTestRepo({
      facts: makeFacts({
        name: "shop",
        languages: ["typescript"],
        packageManager: "bun",
        frameworks: [],
        envVars: [],
        port: 3000,
      }),
      changes: nextChanges().filter((change) => change.kind === "dockerignore"),
      files: {
        "package.json": '{"scripts":{"start":"bun index.ts"},"dependencies":{"elysia":"1.4.0"}}',
        "index.ts": "export {};\n",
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
          runtime: { language: "node", version: "24" },
          probe: "bun",
          jsRuntime: "bun",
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
