import { deployJobName } from "@opscrew/iac-templates";
import { expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { followDeploy } from "./deploy-run";

type GitHub = Parameters<typeof followDeploy>[2];

it("follows a deploy run its release command's hour longer (#622)", async () => {
  const deps = await createTestPhaseDeps();
  const plan = testPlan();
  const waits: (number | undefined)[] = [];
  const url = "https://github.com/acme/shop/actions/runs/42";
  const api = {
    dispatchWorkflow: async () => ({ runId: 42, url }),
    waitForWorkflowRun: async (_owner: string, _repo: string, o: { timeoutMs?: number }) => {
      waits.push(o.timeoutMs);
      return { id: 42, status: "completed", conclusion: "success", htmlUrl: url, headSha: "" };
    },
    runAttemptJobs: async () => [{ name: deployJobName(plan), conclusion: "success" }],
  } as unknown as GitHub["api"];
  const github = { api, owner: "acme", repo: "shop", defaultBranch: "main" };
  for (const app of [plan.app, { ...plan.app, releaseCommand: "npm run migrate" }]) {
    await followDeploy(deps, { ...plan, app }, github, {
      workflowFile: "opscrew-deploy.yml",
      ref: "main",
      inputs: {},
      target: "prod",
      command: "opscrew promote",
      detail: "a test",
      waits: "nothing changed",
    });
  }
  expect(waits).toEqual([30 * 60_000, 90 * 60_000]);
});
