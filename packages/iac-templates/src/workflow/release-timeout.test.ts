// `deploy.releaseTimeoutMinutes` (#664): the release command's own limit, wherever one is set or
// waited for, and unchanged without it.
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { localhostHostname } from "../edge";
import { portainerTestPlan } from "../portainer-target/__fixtures__/plans";
import { renderPortainerStack } from "../portainer-target/stack";
import { localhostPlan } from "./__fixtures__/plans";
import { renderWorkflowFiles } from "./index";
import { deployJobMinutes } from "./job-limit";
import { switchCommands } from "./switch";

const RELEASE = "npm run migrate";
const base = testPlan({ domain: "shop.example.com" });
/** `plan` with a release command and its limit. */
const limited = (plan: DeployPlan, minutes?: number, cicd: object = {}): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, releaseCommand: RELEASE },
    cicd: {
      ...plan.cicd,
      ...(Object.keys(cicd).length > 0 ? { workflowPath: undefined } : {}),
      ...cicd,
    },
    deploy: {
      ...plan.deploy,
      ...(minutes === undefined ? {} : { releaseTimeoutMinutes: minutes }),
    },
  });
const files = (plan: DeployPlan) =>
  renderWorkflowFiles(plan, {
    ...testContext(),
    pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAA" },
  })
    .map((file) => file.content)
    .join("\n");

const GITLAB = { provider: "gitlab-ci", registry: "gitlab-registry" };
const AZURE = { provider: "azure-pipelines", registry: "ghcr", registryHost: "ghcr.io/acme" };
const BITBUCKET = {
  provider: "bitbucket-pipelines",
  registry: "ghcr",
  registryHost: "ghcr.io/acme",
};

describe("deploy.releaseTimeoutMinutes", () => {
  it("ends the command on a server and this computer at the plan's time", () => {
    const script = (plan: DeployPlan) => switchCommands(plan, []).join("\n");
    expect(script(limited(base))).toContain("timeout -s KILL 3600");
    const longer = script(limited(base, 240));
    expect(longer).toContain("timeout -s KILL 14400");
    expect(longer).toContain("-ge 14400 ]");
    expect(longer).toContain("within 240 minutes");
    expect(longer).not.toContain("KILL 3600");
    const local = limited(localhostPlan(), 5);
    const site = localhostHostname(local, false);
    expect(
      switchCommands(local, [], {
        originTls: false,
        additions: false,
        localhost: { hostname: site },
      }).join("\n"),
    ).toContain("timeout -s KILL 300");
  });

  it("renders the same files as before when it is the target's own limit", () => {
    expect(files(limited(base, 60))).toBe(files(limited(base)));
    const portainer = portainerTestPlan({ redeploy: "updater" });
    expect(files(limited(portainer, 20))).toBe(files(limited(portainer)));
  });

  it("gives the deploy's job the time, in whole hours and within its Git host's own", () => {
    const minutes = (limit: number | undefined, cicd: object, more: object = {}) =>
      deployJobMinutes({ ...limited(base, limit, cicd), ...more } as DeployPlan);
    expect(deployJobMinutes(base)).toBeUndefined();
    for (const cicd of [GITLAB, AZURE, BITBUCKET]) {
      expect(minutes(undefined, cicd)).toBe(120);
      expect(minutes(90, cicd)).toBe(120);
      expect(minutes(91, cicd)).toBe(180);
    }
    expect(minutes(300, AZURE)).toBe(360);
    // With the longest health check it would need more than GitLab.com's machines give a job.
    expect(
      minutes(120, GITLAB, {
        deploy: { ...base.deploy, releaseTimeoutMinutes: 120, healthTimeoutSeconds: 900 },
      }),
    ).toBe(180);
    expect(files(limited(base, 120, GITLAB))).toMatch(/timeout: "?3 hours/);
    expect(files(limited(base, 300, AZURE))).toContain("timeoutInMinutes: 360");
    expect(files(limited(base, 300, BITBUCKET))).toContain("max-time: 360");
    expect(files(limited(base, undefined, BITBUCKET))).not.toContain("max-time:");
  });

  it("holds in a Portainer, and the deploy waits five minutes longer", () => {
    const plan = portainerTestPlan({ redeploy: "updater" });
    const longer = files(limited(plan, 60));
    // 65 minutes, a check every 10 seconds.
    expect(longer).toContain("$(seq 1 390)");
    expect(longer).toContain("has 60 minutes there");
    expect(files(limited(plan))).toContain("$(seq 1 150)");
    const stack = renderPortainerStack(limited(plan, 60), testContext()).content;
    expect(stack).toContain("timeout -s KILL 3600");
    expect(stack).toContain("within 60 minutes");
  });
});
