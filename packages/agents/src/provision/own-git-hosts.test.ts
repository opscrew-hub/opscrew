/**
 * `opscrew provision` on a server the user owns, for a repository on another Git host than GitHub
 * (feature 102): Azure DevOps, whose project and repository names may have a space, and Bitbucket,
 * whose pipeline file holds the server's address.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { ED25519_FINGERPRINT, ownProject } from "../drift/__fixtures__/own-project";
import { FakeGitPlatform, OWN_IPV4, ownPlan } from "../testing";
import { runProvision } from "./run";

const AZURE = {
  provider: "azure-pipelines",
  registry: "acr",
  registryHost: "acmeshop.azurecr.io",
  branch: "main",
};

/** The project, its `origin` at `origin` on Azure DevOps, and its provision. */
async function azureProject(origin: string) {
  const s = await ownProject({ plan: DeployPlanSchema.parse({ ...ownPlan(), cicd: AZURE }) });
  await s.git(s.root, "remote", "set-url", "origin", origin);
  await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
  const platform = Object.assign(new FakeGitPlatform(), {
    ensurePipeline: async () => undefined,
    restrictPipelineVariables: async () => undefined,
  });
  const services = { ...s.services, github: null, gitPlatform: platform.client };
  const env = {
    ...s.deps.env,
    OPSCREW_REGISTRY_USER: "acmeshop",
    OPSCREW_REGISTRY_TOKEN: fakeSecret("generic-password", "registry"),
  };
  const provision = () =>
    runProvision({ ...s.deps, env }, { services, hostKey: ED25519_FINGERPRINT });
  return { ...s, provision };
}

describe.skipIf(!findExecutable("git"))("provision on an own server from Bitbucket", () => {
  it("says in the approval that the pipeline file holds the server's address (#638)", async () => {
    const cicd = {
      provider: "bitbucket-pipelines",
      registry: "bitbucket-packages",
      branch: "main",
    };
    const s = await ownProject({ plan: DeployPlanSchema.parse({ ...ownPlan(), cicd }) });
    await s.git(s.root, "remote", "set-url", "origin", "https://bitbucket.org/acme/shop.git");
    await s.git(s.root, "remote", "set-url", "--push", "origin", s.bare);
    const services = { ...s.services, github: null, gitPlatform: new FakeGitPlatform().client };
    await runProvision(s.deps, { services, hostKey: ED25519_FINGERPRINT });
    const writes = s.handler.requests.filter(
      (request) =>
        request.kind === "repo-write" && request.details.includes("bitbucket-pipelines.yml"),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const { details } of writes) {
      expect(details).toContain(
        "bitbucket-pipelines.yml holds your server's address and its SSH host key",
      );
    }
    const pipeline = await readFile(join(s.root, "bitbucket-pipelines.yml"), "utf8");
    expect(pipeline).toContain(OWN_IPV4);
  });
});

describe.skipIf(!findExecutable("git"))("provision on an own server from Azure DevOps", () => {
  it.each([
    "https://acme@dev.azure.com/acme/My%20Project/_git/My%20Repo",
    "git@ssh.dev.azure.com:v3/acme/My%20Project/My%20Repo",
  ])("sets the server up for %s", async (origin) => {
    const s = await azureProject(origin);
    await s.provision();
    const [setup] = s.host.applies;
    if (setup === undefined) throw new Error("no host plan was applied");
    expect(setup.plan.findings).toEqual([]);
    const reasonOf = (id: string) => setup.plan.steps.find((step) => step.id === id)?.reason;
    expect(reasonOf("deploy-key")).toContain('The pipeline of its repository deploys "shop"');
    expect(JSON.stringify(setup.plan)).not.toContain("GitHub Actions");
    // The pipeline reads its own repository: no name with a space in it, escaped or not.
    const pipeline = await readFile(join(s.root, ".azure-pipelines/opscrew-deploy.yml"), "utf8");
    expect(pipeline).not.toMatch(/My(?: |%20)(?:Project|Repo)/);
  });

  it("refuses a name with another character before any change, and never repeats origin", async () => {
    const token = fakeSecret("generic-password", "azure-origin");
    const s = await azureProject(
      `https://ana:${token}@dev.azure.com/acme/My%20Project%20(old)/_git/shop`,
    );
    const error = await s.provision().then(
      () => undefined,
      (thrown: unknown) => thrown as OpsCrewError,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/remote named origin.*spaces.*Nothing was changed\.$/),
      hint: expect.stringContaining("git remote set-url origin"),
    });
    expect(s.host.applies).toEqual([]);
    expect(s.engine.applies).toEqual([]);
    expect(`${error?.message}${error?.hint}${s.deps.reporter.text()}`).not.toContain(token);
  });
});
