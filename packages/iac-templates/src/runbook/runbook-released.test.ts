// Feature 123: the runbook where the user releases the app (T12307): nothing in it waits for a pipeline.
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderRunbook } from "./index";

const ctx = testContext({ projectId: "shop-0123456789ab" });

describe("renderRunbook where no pipeline deploys the app (123)", () => {
  it.each([
    { on: "a server OpsCrew created", base: testPlan({ domain: "shop.example.com" }) },
    { on: "the user's own server", base: testPlan({ provider: "own" }) },
  ])("says how a release, a rollback and a fix work on $on", ({ base }) => {
    const plan = DeployPlanSchema.parse({
      ...base,
      environment: { deploySource: { from: "main" }, runner: "none", secrets: "server" },
    });
    const { content } = renderRunbook(plan, ctx);
    expect(content).toContain("| Deploys | only with `opscrew release`, from your own computer;");
    expect(content).toContain(`\`localhost/opscrew/${plan.app.name}\`, on the server only`);
    expect(content).toContain("1. You run `opscrew release` on your computer.");
    expect(content).toContain("`opscrew rollback` starts the image that ran before");
    expect(content).toContain("`docker image prune -a` deletes the latter");
    expect(content).toContain("revert the bad commit, then `opscrew release`");
    expect(content).toContain("`opscrew release --again` so the app gets them.");
    expect(content).toContain("whether the last release failed");
    for (const wrong of [
      plan.cicd.workflowPath,
      "You push to",
      "every push",
      "OPSCREW_DEPLOY_PAUSED",
      "rollback --resume",
      "what the runner runs",
      "re-run the",
      "GitHub Container Registry) |",
    ]) {
      expect(content, wrong).not.toContain(wrong);
    }
  });
});
