// Feature 085 (T8507): `opscrew design` for a Ruby app with a Ruby runtime, and what adapt renders
// of it, with the release gate as it is: every runtime passed its smoke tests on amd64 and arm64.
// The tests that empty it keep what design does for a release that takes none.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import {
  ENABLED_RUBY_RUNTIMES,
  type ProjectFacts,
  RUBY_RUNTIMES,
  writeArtifact,
} from "@opscrew/plan-schema";
import { setEnabledRubyRuntimesForTests } from "@opscrew/plan-schema/testing";
import { afterEach, describe, expect, it } from "vitest";
import { renderDockerFiles } from "../adapt/build-files";
import {
  createTestPhaseDeps,
  euCatalog,
  makeFacts,
  makeRequirements,
  type TestPhaseDeps,
} from "../testing";
import { runDesign } from "./run";

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
});

const rails = (o: Partial<ProjectFacts> = {}) =>
  makeFacts({
    name: "shop",
    languages: ["ruby"],
    packageManager: "none",
    frameworks: [{ name: "rails", path: "." }],
    appKind: "fullstack",
    port: 3000,
    runtimeVersions: { ruby: "3.4.2" },
    ...o,
  });

const FILES = {
  Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.0"\ngem "puma"\ngem "bootsnap"\n',
  ".ruby-version": "3.4.2\n",
  "config/environments/production.rb":
    "Rails.application.configure do\n  config.assume_ssl = true\n  config.force_ssl = true\nend\n",
};

async function setup(
  files: Record<string, string> = {},
  facts: ProjectFacts = rails(),
): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps();
  for (const [path, text] of Object.entries({ ...FILES, ...files })) {
    await mkdir(dirname(join(deps.paths.root, path)), { recursive: true });
    await writeFile(join(deps.paths.root, path), text);
  }
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-12-23T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts,
    summary: "A Rails app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
  return deps;
}

const design = (deps: TestPhaseDeps, ...setFlags: string[]) =>
  runDesign(deps, { catalog: euCatalog(), setFlags });

/** The files adapt renders for the plan, with the registry out of reach. */
async function rendered(deps: TestPhaseDeps, plan: Awaited<ReturnType<typeof design>>["plan"]) {
  const fetch = async () => {
    throw new Error("offline");
  };
  const files = await renderDockerFiles({ fetch }, rails(), plan, {
    dockerfile: true,
    warn: () => undefined,
    root: deps.paths.root,
  });
  return (path: string) => files.find((file) => file.path === path)?.content ?? "";
}

describe("design: Ruby runtimes (085)", () => {
  it("serves the app with the runtime --set names, keeps it, and adapt renders it", async () => {
    const deps = await setup();
    const first = await design(deps, "build.rubyRuntime=puma", "build.rubyWorkers=2");
    expect(first.plan.app.build).toMatchObject({
      builder: "generated-dockerfile",
      chosen: "auto",
      probe: "ruby",
      runtime: { language: "ruby", version: "3.4.2" },
      rubyRuntime: "puma",
      rubyVersion: "3.4",
      rubyWorkers: 2,
    });
    expect(first.plan.codeChanges.map((change) => change.kind)).toContain("dockerfile");
    expect(deps.reporter.text()).not.toContain("SECRET_KEY_BASE");

    const again = await design(deps);
    expect(again.plan.app.build).toEqual(first.plan.app.build);
    expect(deps.reporter.text()).not.toContain("The Ruby build changes");

    const dockerfile = (await rendered(deps, again.plan))("Dockerfile");
    expect(dockerfile).toContain('(rubyRuntime "puma" in opscrew/plan.yaml)');
    expect(dockerfile).toContain("OPSCREW_RUBY_FIXED_WORKERS=2");
    // Detection's signals reach the renderer: Bootsnap is in the Gemfile.
    expect(dockerfile).toContain("bootsnap precompile");
  });

  it("proposes the runtime with its plan diff, and changes nothing by itself", async () => {
    const deps = await setup();
    const { plan } = await design(deps);
    expect(plan.app.build?.builder).not.toBe("generated-dockerfile");
    expect(plan.app.build).not.toHaveProperty("rubyRuntime");
    expect(deps.reporter.text()).toContain("opscrew design --set build.rubyRuntime=puma");
    expect(deps.reporter.text()).toContain("+ app.build.rubyRuntime: puma");
  });

  it("leaves an app planned before the gate opened as it was, and only proposes", async () => {
    expect(ENABLED_RUBY_RUNTIMES).toEqual(RUBY_RUNTIMES);
    restore = setEnabledRubyRuntimesForTests([]);
    const deps = await setup();
    const before = await design(deps);
    restore();
    restore = undefined;
    const after = await design(deps);
    expect(after.plan).toEqual(before.plan);
    expect(deps.reporter.text()).toContain("opscrew design --set build.rubyRuntime=puma");
  });

  it("designs a Ruby app as before while the release gate is empty", async () => {
    restore = setEnabledRubyRuntimesForTests([]);
    const deps = await setup();
    const { plan } = await design(deps);
    expect(plan.app.build).not.toHaveProperty("rubyRuntime");
    expect(deps.reporter.text()).not.toContain("rubyRuntime");
    await expect(design(deps, "build.rubyRuntime=puma")).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("refuses a Ruby setting for another language's app", async () => {
    const node = makeFacts({ name: "web", languages: ["typescript"] });
    await expect(design(await setup({}, node), "build.rubyRuntime=puma")).rejects.toThrow(
      /only for a Ruby app/,
    );
  });

  it("refuses a Ruby version OpsCrew has no image for", async () => {
    const deps = await setup(
      { ".ruby-version": "3.1.4\n" },
      rails({ runtimeVersions: { ruby: "3.1.4" } }),
    );
    await expect(design(deps, "build.rubyRuntime=puma")).rejects.toThrow(
      /OpsCrew can't write its Dockerfile for rubyRuntime "puma"/,
    );
  });

  it("checks the app's own Dockerfile, and warns about Rails' settings", async () => {
    const own = rails({ docker: { dockerfile: "Dockerfile" } });
    const baked = await setup(
      { Dockerfile: 'FROM ruby:3.4\nCOPY config/master.key config/\nCMD ["bin/rails", "s"]\n' },
      own,
    );
    await expect(design(baked, "build.rubyRuntime=puma")).rejects.toThrow(
      /its check of the app's Ruby settings found 1 problem/,
    );
    const redirects = await setup({
      "config/environments/production.rb": "config.force_ssl = true\n",
    });
    await design(redirects, "build.rubyRuntime=puma");
    expect(redirects.reporter.text()).toContain("(config/environments/production.rb:1)");
  });

  it("keeps a settings file with a registry's token out of the image, and says so", async () => {
    const token = fakeSecret("generic-password", "npm");
    const deps = await setup({
      ".npmrc": `//npm.example.com/:_authToken=${token}\n`,
      "admin/.yarnrc.yml": "nodeLinker: node-modules\n",
    });
    const { plan } = await design(deps, "build.rubyRuntime=puma");
    const output = deps.reporter.text();
    expect(output).toContain(".npmrc holds a package registry's token");
    expect(output).not.toContain(token);
    const ignore = (await rendered(deps, plan))(".dockerignore").split("\n");
    expect(ignore).toContain(".npmrc");
    expect(ignore).not.toContain("admin/.yarnrc.yml");
  });
});
