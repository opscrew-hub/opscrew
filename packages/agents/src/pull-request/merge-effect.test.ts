import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import type { PlanFacts } from "./facts";
import { mergeEffect } from "./merge-effect";

describe("mergeEffect", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "opscrew-merge-effect-"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const workflow = async (plan: DeployPlan, paths: string[]) => {
    const file = join(root, plan.cicd.workflowPath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
      file,
      `on:\n  push:\n    paths:\n${paths.map((p) => `      - "${p}"\n`).join("")}`,
    );
  };
  const effect = (plan: DeployPlan, changed: string[], plans: PlanFacts[] = []) =>
    mergeEffect({
      root,
      plan,
      facts: { changes: changed.map((path) => ({ path, added: false })), plans },
      flag: "",
    });
  const on = (environment: NonNullable<DeployPlan["environment"]>, workflowPath: string) =>
    DeployPlanSchema.parse({
      ...testPlan(),
      app: {
        ...testPlan().app,
        name: environment.name === undefined ? "shop" : `shop-${environment.name}`,
      },
      environment,
      cicd: { ...testPlan().cicd, workflowPath },
    });

  it("follows the deploy workflow's own path filter", async () => {
    const plan = testPlan();
    await workflow(plan, ["opscrew/plan.yaml", "src/**"]);
    expect(await effect(plan, ["opscrew/plan.yaml"])).toBe("Merging this deploys the app.");
    expect(await effect(plan, ["opscrew/RUNBOOK.md"])).toBe(
      "Merging this starts no deploy: it changes none of the files the deploy pipeline watches.",
    );
  });

  it("says that a promoted environment deploys by a promotion", async () => {
    const plan = on(
      { deploySource: { from: "promote", source: "staging" }, runner: "github" },
      ".github/workflows/opscrew-deploy.yml",
    );
    expect(await effect(plan, ["opscrew/plan.yaml"])).toBe(
      "Merging this deploys nothing by itself: `opscrew promote --to prod` does, with the build that `staging` runs.",
    );
  });

  it("names another environment that the same merge deploys", async () => {
    const plan = testPlan();
    const staging = on(
      { name: "staging", deploySource: { from: "main" }, runner: "github" },
      ".github/workflows/opscrew-deploy-staging.yml",
    );
    const facts: PlanFacts = {
      file: "opscrew/environments/staging/plan.yaml",
      place: "staging",
      was: { state: "missing" },
      is: { state: "read", plan: staging },
    };
    await workflow(plan, ["opscrew/plan.yaml"]);
    await workflow(staging, [facts.file]);
    expect(await effect(plan, ["opscrew/plan.yaml", facts.file], [facts])).toBe(
      "Merging this deploys the app. It deploys `staging` too.",
    );
    expect(await effect(plan, [facts.file], [facts])).toBe("Merging this deploys `staging`.");
  });
});
