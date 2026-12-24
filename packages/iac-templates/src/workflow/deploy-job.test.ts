import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { cloudflarePlan, pagesPlan, ssrPlan } from "../serverless/__fixtures__/plans";
import { nativePlan } from "./__fixtures__/native-servers";
import { inEnvironment, localhostPlan, serverPlan } from "./__fixtures__/plans";
import { deployJobName, renderWorkflow } from "./index";

const PROMOTED = { deploySource: { from: "promote", source: "staging" } } as const;
const ctx = { ...testContext(), localhost: { hostname: "shop.localhost" }, builderBranch: "main" };

describe("deployJobName", () => {
  it.each<[string, DeployPlan]>([
    ["a server", serverPlan()],
    ["a promoted server environment", inEnvironment(serverPlan(), PROMOTED)],
    ["this computer's runner", localhostPlan()],
    ["Portainer", portainerTestPlan()],
    ["a native game", nativePlan()],
    ["a site on Cloudflare", cloudflarePlan()],
    ["a server-rendered site on Cloudflare", ssrPlan()],
    ["a site on GitHub Pages", pagesPlan()],
  ])("names the job a pause skips in the workflow of %s", (_what, plan) => {
    const { jobs } = parse(renderWorkflow(plan, ctx).content) as {
      jobs: Record<string, { name: string; if?: string }>;
    };
    expect(jobs.deploy?.name).toBe(deployJobName(plan));
    expect(jobs.deploy?.if).toContain("OPSCREW_DEPLOY_PAUSED");
  });
});
