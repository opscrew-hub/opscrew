import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PhaseDeps } from "../context";
import { keepPendingRotation } from "../rotate/values-pending";
import type { DeployPause } from "../shared/deploy-pause";
import { createTestPhaseDeps, testPlan } from "../testing";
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
  const effect = async (
    plan: DeployPlan,
    changed: string[],
    plans: PlanFacts[] = [],
    o: { paused?: DeployPause; deps?: Pick<PhaseDeps, "paths" | "redactor"> } = {},
  ) =>
    mergeEffect(o.deps ?? (await createTestPhaseDeps({ root })), {
      plan,
      facts: { changes: changed.map((path) => ({ path, added: false })), plans },
      flag: "",
      paused: o.paused,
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

  describe("while the deploys are paused", () => {
    const since = "2026-10-11T11:00:00.000Z";
    const PLAN = "opscrew/plan.yaml";
    const ROLLBACK: DeployPause = {
      reason: "rollback",
      since,
      image: `sha256:${"ab".repeat(32)}`,
      commit: "c".repeat(40),
    };
    /** `plan` with the record of a database promoted at `since`. */
    const promoted = (plan: DeployPlan): DeployPlan => ({
      ...plan,
      deployment: {
        ...plan.deployment,
        replicas: { db: { server: "app", major: 17, fencedAt: since } },
      },
    });
    const own = (was: DeployPlan, is: DeployPlan): PlanFacts => ({
      file: PLAN,
      place: "prod",
      was: { state: "read", plan: was },
      is: { state: "read", plan: is },
    });

    it("after a rollback, names the command that resumes them", async () => {
      const plan = testPlan();
      await workflow(plan, [PLAN]);
      expect(await effect(plan, [PLAN], [], { paused: ROLLBACK })).toBe(
        "Deploys are paused after a rollback, so merging this doesn't deploy the app until `opscrew rollback --resume --deploy` resumes them.",
      );
      // A merge that starts no deploy anyway still says so.
      expect(await effect(plan, ["opscrew/RUNBOOK.md"], [], { paused: ROLLBACK })).toContain(
        "Merging this starts no deploy",
      );
    });

    it("after a rollback, a promoted environment takes no promotion either", async () => {
      const plan = on(
        { deploySource: { from: "promote", source: "staging" }, runner: "github" },
        ".github/workflows/opscrew-deploy.yml",
      );
      expect(await effect(plan, [PLAN], [], { paused: ROLLBACK })).toBe(
        "Deploys are paused after a rollback, and `opscrew promote --to prod` refuses until `opscrew rollback --resume` resumes them.",
      );
    });

    it("still names another environment that the same merge deploys", async () => {
      const plan = testPlan();
      const staging = on(
        { name: "staging", deploySource: { from: "main" }, runner: "github" },
        ".github/workflows/opscrew-deploy-staging.yml",
      );
      const file = "opscrew/environments/staging/plan.yaml";
      await workflow(plan, [PLAN]);
      await workflow(staging, [file]);
      expect(
        await effect(
          plan,
          [PLAN, file],
          [
            {
              file,
              place: "staging",
              was: { state: "missing" },
              is: { state: "read", plan: staging },
            },
          ],
          { paused: ROLLBACK },
        ),
      ).toMatch(/^Deploys are paused after a rollback, .* It deploys `staging`\.$/);
    });

    it("for a rotation begun on another computer, says where it ends", async () => {
      const plan = testPlan();
      await workflow(plan, [PLAN]);
      const paused: DeployPause = { reason: "rotation", since, hash: "a".repeat(64) };
      expect(await effect(plan, [PLAN], [], { paused })).toBe(
        "Deploys are paused for a credential rotation's window, begun on another computer: `opscrew rotate` with its services, or with `--undo`, ends it there. Until then, merging this doesn't deploy the app.",
      );
    });

    it("knows this computer's unfinished rotation without being told", async () => {
      const plan = testPlan();
      await workflow(plan, [PLAN]);
      const deps = await createTestPhaseDeps({ root });
      const pending = { names: ["db"], services: {}, hash: "b".repeat(64) };
      // Only shown so far: it holds nothing.
      await keepPendingRotation(deps, { ...pending, step: "planned" });
      expect(await effect(plan, [PLAN], [], { deps })).toBe("Merging this deploys the app.");
      await keepPendingRotation(deps, { ...pending, step: "started" });
      expect(await effect(plan, [PLAN], [], { deps })).toBe(
        "Deploys are paused for a credential rotation's window: `opscrew rotate db` or `opscrew rotate db --undo` ends it. Until then, merging this doesn't deploy the app.",
      );
      // One that runs on this computer pauses no deploy.
      await keepPendingRotation(deps, { ...pending, step: "started", target: "localhost" });
      expect(await effect(plan, [PLAN], [], { deps })).toBe("Merging this deploys the app.");
    });

    it("after a database's promotion, until the branch has the promoted plan", async () => {
      const plan = testPlan();
      const is = promoted(plan);
      await workflow(plan, [PLAN]);
      const paused: DeployPause = { reason: "promote", since };
      expect(await effect(is, [PLAN], [own(plan, is)], { paused })).toBe(
        "Deploys are paused for a database's promotion, so merging this doesn't deploy the app until `opscrew provision` runs again after the merge.",
      );
      // The run that opens this one resumes them.
      expect(await effect(is, [PLAN], [own(is, is)], { paused })).toBe(
        "Merging this deploys the app.",
      );
    });

    it("keeps its sentence for a pause whose command ends it in the same run", async () => {
      const plan = testPlan();
      await workflow(plan, [PLAN]);
      expect(await effect(plan, [PLAN], [], { paused: { reason: "move", since } })).toBe(
        "Merging this deploys the app.",
      );
    });
  });
});
