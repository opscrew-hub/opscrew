import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { testContext, testPlan } from "../__fixtures__/plans";
import { renderCheck } from "../check";
import { renderSftpWorkflow } from "../hosting";
import { NPM_SITE } from "../serverless/__fixtures__/plans";
import { workflowWithScripts } from "./__fixtures__/deploy-scripts";
import { renderWorkflow } from "./index";
import { SSH_KEEP_ALIVE } from "./shared";

/*
 * A release command, an image pull or a snapshot can be silent for minutes (#622): on every Git
 * host, each connection to a server is kept alive, an upload's too.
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
/** A line that opens a connection (not Cloudflare's own `access ssh`). */
const CONNECTS = /(?<!access )\b(?:ssh|scp|sftp) (?=[-$"])/;

/** Every connection of `content` is kept alive, by its own options or the declared ones. */
function expectKeptAlive(content: string): void {
  for (const one of content.match(OPTIONS) ?? []) expect(one).toContain(SSH_KEEP_ALIVE);
  const lines = content.split("\n").filter((line) => CONNECTS.test(line));
  expect(lines.length).toBeGreaterThan(0);
  const bare = lines.filter(
    (line) => !line.includes(SSH_KEEP_ALIVE) && !/\$SSH_OPTS|\$\{ssh_opts\[@\]\}/.test(line),
  );
  expect(bare).toEqual([]);
}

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

  it("outlasts it in GitLab's preview job too, which also builds the image", () => {
    const plan = on({ provider: "gitlab-ci", registry: "gitlab-registry" });
    const previews = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, name: "shop-preview" },
      dns: { provider: "cloudflare", zone: "example.com", proxied: true },
      environment: {
        name: "preview",
        previews: { domain: "preview.example.com", lifetimeDays: 7 },
      },
    });
    const jobOf = (one: DeployPlan) =>
      parse(renderWorkflow(one, testContext()).content)["preview_up-preview"];
    expect(jobOf(previews).timeout).toBe("2 hours");
    expect(jobOf(without(previews)).script).toBeDefined();
    expect(jobOf(without(previews)).timeout).toBeUndefined();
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
    expect((content.match(OPTIONS) ?? []).length).toBeGreaterThan(0);
    expectKeptAlive(content);
  });

  it("are kept alive in the scheduled check's unlock and on an SFTP-only host", () => {
    const encrypted = DeployPlanSchema.parse({
      ...base,
      observability: { check: { enabled: true } },
      dataEncryption: { backing: "file", sizeGb: 20 },
    });
    const repo = { owner: "acme", name: "shop", public: false };
    const files = renderCheck({ plans: [encrypted], repo });
    const workflow = files.find((file) => file.path.endsWith(".yml"))?.content ?? "";
    expect(workflow).toContain("unlock");
    expectKeptAlive(workflow);
    const hosting = DeployPlanSchema.parse({
      ...base,
      target: { provider: "hosting", panel: "sftp", app: "static", webRoot: ".", site: NPM_SITE },
      services: [],
      externalServices: [],
      dns: { provider: "none", domain: "shop.example.com", proxied: false, www: false },
      security: { ...base.security, httpAllowedFrom: "any" },
    });
    expectKeptAlive(renderSftpWorkflow(hosting).content);
  });
});
