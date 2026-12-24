import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext } from "../__fixtures__/plans";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { cloudflarePlan, NPM_SITE, pagesPlan, ssrPlan } from "../serverless/__fixtures__/plans";
import { nativePlan } from "./__fixtures__/native-servers";
import { inEnvironment, localhostPlan, serverPlan } from "./__fixtures__/plans";
import { deployJobName, renderWorkflow } from "./index";

const PROMOTED = { deploySource: { from: "promote", source: "staging" } } as const;
/** `target` on a hosting account. */
function hostingPlan(target: Record<string, unknown>): DeployPlan {
  const base = serverPlan();
  return DeployPlanSchema.parse({
    ...base,
    target: { provider: "hosting", app: "static", webRoot: ".", site: NPM_SITE, ...target },
    services: [],
    externalServices: [],
    dns: { provider: "none", domain: "shop.example.com", proxied: false, www: false },
    security: { ...base.security, httpAllowedFrom: "any" },
  });
}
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
    ["a hosting account with a panel", hostingPlan({ panel: "cpanel" })],
    ["an SFTP-only host", hostingPlan({ panel: "sftp" })],
  ])("names the job a pause skips in the workflow of %s", (_what, plan) => {
    const { jobs } = parse(renderWorkflow(plan, ctx).content) as {
      jobs: Record<string, { name: string; if?: string }>;
    };
    const skipped = Object.values(jobs).filter((one) => one.name === deployJobName(plan));
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.if).toContain("!contains(vars.OPSCREW_DEPLOY_PAUSED");
  });
});
