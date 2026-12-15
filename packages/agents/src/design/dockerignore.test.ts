import { DOCKERIGNORE_RECOMMENDED_RULES } from "@opscrew/iac-templates";
import { type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { deriveCodeChanges } from "./code-changes";
import { analyzeDockerignore, patchDockerignore } from "./dockerignore";

function baseFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return ProjectFactsSchema.parse({
    name: "shop",
    languages: ["typescript"],
    packageManager: "pnpm",
    appKind: "api",
    frameworks: [],
    platformExport: { platform: "none", evidence: [] },
    build: {},
    runtimeVersions: {},
    envVars: [],
    services: [],
    monorepo: false,
    appDir: ".",
    docker: {},
    git: {},
    ...overrides,
  });
}

describe("outdated .dockerignore detection and minimal patching (#374)", () => {
  it("detects missing recommended exclusions and produces an idempotent minimal patch preserving custom rules", () => {
    const existing = ["# Custom project rules", "local-scratch/", ".git/", ""].join("\n");
    const first = patchDockerignore(existing);
    expect(first.changed).toBe(true);
    expect(first.conflicts).toEqual([]);
    // `.git/` already covers `.git`, so `.git` is NOT duplicated.
    expect(first.missing).not.toContain(".git");
    expect(first.missing).toContain(".env");
    expect(first.missing).toContain(".opscrew");
    expect(first.content.startsWith(existing)).toBe(true);
    expect(first.content).toContain("# Added by OpsCrew (recommended exclusions):");
    expect(first.content).toContain("local-scratch/");

    // Second pass is 100% idempotent.
    const second = patchDockerignore(first.content);
    expect(second.changed).toBe(false);
    expect(second.missing).toEqual([]);
    expect(second.content).toBe(first.content);
  });

  it("explains negation conflicts instead of silently overriding custom negation order", () => {
    const existing = [".git", "dist", "!dist", "!opscrew", ""].join("\n");
    const analysis = analyzeDockerignore(existing);
    expect(analysis.conflicts).toContain("opscrew");
    expect(analysis.missing).not.toContain("opscrew");

    const patched = patchDockerignore(existing);
    expect(patched.conflicts).toContain("opscrew");
    expect(patched.content).toContain("!opscrew");
    expect(patched.content).not.toMatch(/# Added by OpsCrew[\s\S]*\nopscrew\n/);
  });

  it("derives an update task for an incomplete .dockerignore and respects Dockerfile-specific overrides & monorepo boundaries", () => {
    const facts = baseFacts({
      docker: { dockerfile: "Dockerfile", dockerignore: ".dockerignore" },
    });
    const incomplete = deriveCodeChanges(facts, "own-dockerfile", undefined, {
      files: ["Dockerfile", ".dockerignore"],
      dockerignores: { ".dockerignore": ".git\nnode_modules\n" },
    });
    const task = incomplete.find((c) => c.kind === "dockerignore");
    expect(task).toBeDefined();
    expect(task?.path).toBe(".dockerignore");
    expect(task?.reason).toContain("missing recommended exclusions");

    // Complete .dockerignore produces no task.
    const complete = deriveCodeChanges(facts, "own-dockerfile", undefined, {
      files: ["Dockerfile", ".dockerignore"],
      dockerignores: { ".dockerignore": `${DOCKERIGNORE_RECOMMENDED_RULES.join("\n")}\n` },
    });
    expect(complete.find((c) => c.kind === "dockerignore")).toBeUndefined();

    // Dockerfile-specific `<Dockerfile>.dockerignore` override is checked instead of root `.dockerignore`.
    const monoFacts = baseFacts({
      appDir: "apps/api",
      monorepo: true,
      docker: { dockerfile: "apps/api/Dockerfile", dockerignore: ".dockerignore" },
    });
    const override = deriveCodeChanges(monoFacts, "own-dockerfile", undefined, {
      files: [".dockerignore", "apps/api/Dockerfile", "apps/api/Dockerfile.dockerignore"],
      dockerignores: {
        ".dockerignore": `${DOCKERIGNORE_RECOMMENDED_RULES.join("\n")}\n`,
        "apps/api/Dockerfile.dockerignore": ".git\n",
      },
    });
    const overrideTask = override.find((c) => c.kind === "dockerignore");
    expect(overrideTask?.path).toBe("apps/api/Dockerfile.dockerignore");
  });

  it("skips container-only recommendations for native apps without a container build", () => {
    const nativeFacts = baseFacts({
      appKind: "worker",
      docker: {},
    });
    const changes = deriveCodeChanges(nativeFacts, undefined, undefined, {
      files: ["README.md"],
    });
    expect(changes.find((c) => c.kind === "dockerfile")).toBeUndefined();
    expect(changes.find((c) => c.kind === "dockerignore")).toBeUndefined();
    expect(changes.find((c) => c.kind === "health-endpoint")).toBeUndefined();
  });
});
