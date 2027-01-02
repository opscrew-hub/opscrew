import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { type DeployPlan, serializeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createProject, createTestPhaseDeps, projectRunner, testPlan } from "../testing";
import { branchFacts, stagedFacts } from "./facts";

const plan = testPlan();
const withVariable = (name: string): DeployPlan => ({
  ...plan,
  app: { ...plan.app, env: [...plan.app.env, { name, secret: true, source: "user" }] },
});

/** A project whose branch `work` starts at main, with what a commit on it needs. */
async function repository() {
  const project = await createProject(plan);
  const deps = await createTestPhaseDeps({ root: project.root, runner: projectRunner() });
  const git = (...args: string[]) => project.git(project.root, ...args);
  const write = async (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(project.root, path)), { recursive: true });
      await writeFile(join(project.root, path), content);
    }
    await git("add", "-A");
  };
  const commit = async (files: Record<string, string>, message = "change") => {
    await write(files);
    await git("commit", "-q", "-m", message);
  };
  await commit({ "opscrew/plan.yaml": serializeArtifact("plan", plan) }, "plan");
  return { root: project.root, deps, git, write, commit };
}

describe.skipIf(!findExecutable("git"))("branchFacts", () => {
  it("compares with the commit the branch left, not with what main has now", async () => {
    const r = await repository();
    await r.git("checkout", "-q", "-b", "work");
    await r.commit({ "opscrew/plan.yaml": serializeArtifact("plan", withVariable("MINE")) });
    await r.git("checkout", "-q", "main");
    await r.commit({ "opscrew/plan.yaml": serializeArtifact("plan", withVariable("THEIRS")) });
    await r.git("checkout", "-q", "work");
    const facts = await branchFacts(r.deps, "main", ["opscrew/plan.yaml"]);
    expect(facts.changes).toEqual([{ path: "opscrew/plan.yaml", added: false }]);
    const [one] = facts.plans;
    expect(one).toMatchObject({ file: "opscrew/plan.yaml", place: "prod" });
    const names = (side: typeof one extends infer T ? T : never, at: "was" | "is") => {
      const state = side?.[at];
      return state?.state === "read" ? state.plan.app.env.map(({ name }) => name) : undefined;
    };
    expect(names(one, "was")).not.toContain("THEIRS");
    expect(names(one, "is")).toContain("MINE");
    expect(facts.onlyThisRun).toBe(true);
  });

  it("says when a plan was not there, is gone or can't be read", async () => {
    const r = await repository();
    const STAGING = "opscrew/environments/staging/plan.yaml";
    const ADMIN = "opscrew/apps/admin/plan.yaml";
    await r.commit({ [STAGING]: "schemaVersion: 999\n" });
    await r.git("checkout", "-q", "-b", "work");
    await rm(join(r.root, "opscrew/plan.yaml"));
    await r.commit({
      [STAGING]: serializeArtifact("plan", plan),
      [ADMIN]: serializeArtifact("plan", plan),
    });
    const facts = await branchFacts(r.deps, "main", []);
    const states = Object.fromEntries(
      facts.plans.map(({ place, was, is }) => [place, [was.state, is.state]]),
    );
    expect(states).toEqual({
      "admin/prod": ["missing", "read"],
      staging: ["unreadable", "read"],
      prod: ["read", "missing"],
    });
    expect(facts.onlyThisRun).toBe(false);
  });

  it("collects the new values of every commit of the branch", async () => {
    const r = await repository();
    await r.git("checkout", "-q", "-b", "work");
    const copy = "opscrew/secrets.sops.json";
    await r.commit({ [copy]: "1" }, "one\n\nOpsCrew-New-Values: prod: A");
    await r.commit({ [copy]: "2" }, "two\n\nOpsCrew-New-Values: prod: B");
    const named = await branchFacts(r.deps, "main", [copy]);
    expect(Object.fromEntries(named.newValues.named)).toEqual({ prod: ["A", "B"] });
    expect(named.newValues.unnamed).toBe(false);
    await r.commit({ [copy]: "3" }, "the user's own");
    expect((await branchFacts(r.deps, "main", [])).newValues.unnamed).toBe(true);
  });

  it("says when a commit names one environment's new values and changes another's copy too", async () => {
    const r = await repository();
    await r.git("checkout", "-q", "-b", "work");
    const both = {
      "opscrew/secrets.sops.json": "1",
      "opscrew/environments/staging/secrets.sops.json": "1",
    };
    await r.commit(both, "both\n\nOpsCrew-New-Values: prod: A");
    const { newValues, commits } = await branchFacts(r.deps, "main", []);
    expect(Object.fromEntries(newValues.named)).toEqual({ prod: ["A"] });
    expect(newValues.unnamed).toBe(true);
    expect(commits).toEqual([(await r.git("rev-parse", "HEAD")).trim()]);
  });

  it("reads which OpsCrew wrote the files before and now", async () => {
    const r = await repository();
    const file = (version: string, text: string) =>
      `# opscrew: generator=${version} template=compose@1 digest=sha256:${"a".repeat(64)}\n${text}\n`;
    const path = "opscrew/runtime/compose.yaml";
    await r.commit({ [path]: file("0.2.17", "services: {}") });
    await r.git("checkout", "-q", "-b", "work");
    await r.commit({ [path]: file("0.2.18", "services: {} # new") });
    expect((await branchFacts(r.deps, "main", [])).version).toEqual({
      was: "0.2.17",
      is: "0.2.18",
    });
  });

  it("fails when git can't tell where the branch left main", async () => {
    const r = await repository();
    await r.git("checkout", "-q", "--orphan", "work");
    await r.commit({ "a.txt": "a" });
    await expect(branchFacts(r.deps, "main", [])).rejects.toThrow("git merge-base failed");
  });

  it("reads what is staged for the next commit's message", async () => {
    const r = await repository();
    await r.write({ "opscrew/plan.yaml": serializeArtifact("plan", withVariable("NEW")) });
    const facts = await stagedFacts(r.deps, ["opscrew/plan.yaml"], "");
    const is = facts.plans[0]?.is;
    expect(is?.state === "read" && is.plan.app.env.some(({ name }) => name === "NEW")).toBe(true);
  });
});
