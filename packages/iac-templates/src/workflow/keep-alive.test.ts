import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { SSH_KEEP_ALIVE } from "./shared";

/*
 * A release command, an image pull or a snapshot can be silent for minutes (#622): on every Git
 * host, each connection the deploy opens to run something on the server is kept alive.
 */

const base = testPlan({ domain: "shop.example.com" });
const on = (cicd: object): DeployPlan =>
  DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, releaseCommand: "npm run migrate" },
    cicd: { ...base.cicd, workflowPath: undefined, ...cicd },
  });

/** The declarations of the options every `ssh` of the pipeline takes. */
const OPTIONS = /ssh_opts=\(.*\)|SSH_OPTS=\\?"-i [^"]*/g;

/*
 * GitLab's and Azure's jobs end after an hour by default: with a release command, whose own limit
 * that is, the job gets more, so the deploy says what happened.
 */
describe("the deploy job's own limit", () => {
  const without = (plan: DeployPlan): DeployPlan => ({
    ...plan,
    app: { ...plan.app, releaseCommand: undefined },
  });
  it.each([
    ["GitLab", on({ provider: "gitlab-ci", registry: "gitlab-registry" }), "timeout: 2 hours"],
    [
      "Azure",
      on({ provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" }),
      "timeoutInMinutes: 120",
    ],
  ])("outlasts the release command's on %s", (_name, plan, line) => {
    const { content } = workflowWithScripts(plan, testContext());
    expect(content.split("\n").filter((one) => one.trim() === line)).toHaveLength(1);
    expect(workflowWithScripts(without(plan), testContext()).content).not.toContain(line);
  });
});

describe("a deploy's SSH connections", () => {
  it.each([
    ["GitHub", on({})],
    ["Forgejo", on({ provider: "forgejo-actions", registry: "forgejo-registry" })],
    [
      "Gitea",
      on({ provider: "gitea-actions", registry: "gitea-registry", host: "git.example.com" }),
    ],
    ["GitLab", on({ provider: "gitlab-ci", registry: "gitlab-registry" })],
    ["Bitbucket", on({ provider: "bitbucket-pipelines", registry: "bitbucket-packages" })],
    [
      "Azure",
      on({ provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" }),
    ],
  ])("are kept alive on %s", (_name, plan) => {
    const pinned = { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAA" };
    const { content } = workflowWithScripts(plan, { ...testContext(), pinnedTarget: pinned });
    const options = content.match(OPTIONS) ?? [];
    expect(options.length).toBeGreaterThan(0);
    for (const one of options) expect(one).toContain(SSH_KEEP_ALIVE);
  });
});
