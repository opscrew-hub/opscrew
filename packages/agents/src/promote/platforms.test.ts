import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { rollback } from "../rollback";
import { createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { promoteWorld } from "./__fixtures__/world";
import { requireOnGitHub } from "./platforms";
import { promote } from "./run";

const PLATFORMS = [
  { provider: "forgejo-actions", registry: "forgejo-registry", name: "Forgejo" },
  { provider: "gitea-actions", registry: "gitea-registry", name: "Gitea" },
  { provider: "gitlab-ci", registry: "gitlab-registry", name: "GitLab" },
  {
    provider: "azure-pipelines",
    registry: "acr",
    registryHost: "acmeshop.azurecr.io",
    name: "Azure DevOps",
  },
  { provider: "bitbucket-pipelines", registry: "bitbucket-packages", name: "Bitbucket" },
] as const;
type Platform = (typeof PLATFORMS)[number];

/** Prod, deployed from main, with its repository on `platform`. */
function planOn({ name: _name, ...cicd }: Platform): DeployPlan {
  return DeployPlanSchema.parse({
    ...testPlan({ deployed: true }),
    cicd: { ...cicd, branch: "main" },
  });
}

/** The hint `requireOnGitHub` refuses `plan` with. */
function hintOf(plan: DeployPlan, what: "promotion" | "rollback"): string {
  try {
    requireOnGitHub(plan, what);
  } catch (error) {
    return (error as { hint: string }).hint;
  }
  throw new Error("not refused");
}

describe("rollback and promote for a repository that isn't on GitHub", () => {
  it.each(PLATFORMS)(
    "$name: rollback stops before anything else, --list and --resume too",
    async (platform) => {
      const runner = new ScriptedRunner(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      const deps = await createTestPhaseDeps({ runner });
      await writeArtifact("plan", deps.paths.files.plan, planOn(platform));
      for (const options of [{}, { list: true }, { resume: true }]) {
        await expect(rollback(deps, options)).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: `\`opscrew rollback\` works only for a repository on GitHub so far, and this one is on ${platform.name}. Nothing was changed.`,
          hint: expect.stringContaining("by hand"),
        });
      }
      expect(runner.calls).toEqual([]);
      expect(deps.approvalHandler).toMatchObject({ requests: [] });
    },
  );

  it("promote stops before anything else, a rollback with a digest too", async () => {
    const forgejo = (plan: DeployPlan) =>
      DeployPlanSchema.parse({
        ...plan,
        cicd: { provider: "forgejo-actions", registry: "forgejo-registry", branch: "main" },
      });
    const world = await promoteWorld({ prod: forgejo, staging: forgejo });
    const { deps, services } = world;
    await expect(promote(deps, { target: "prod", services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "`opscrew promote` works only for a repository on GitHub so far, and this one is on Forgejo. Nothing was deployed.",
      hint: expect.stringContaining("rollback off"),
    });
    const digest = `sha256:${"a".repeat(64)}`;
    await expect(promote(deps, { target: "prod", digest, services })).rejects.toMatchObject({
      hint: expect.stringContaining("rollback ticked"),
    });
    expect(world.driftPaths).toEqual([]);
    expect(world.handler.requests).toEqual([]);
    expect(world.github.dispatches).toEqual([]);
  });

  it("names the workflow and its inputs on Forgejo and Gitea", () => {
    for (const [platform, file] of [
      [PLATFORMS[0], ".forgejo/workflows/opscrew-deploy.yml"],
      [PLATFORMS[1], ".gitea/workflows/opscrew-deploy.yml"],
    ] as const) {
      const hint = hintOf(planOn(platform), "rollback");
      expect(hint).toContain(`choose ${file}, then Run workflow on the branch main with digest`);
      expect(hint).toContain("tag (that image's commit tag");
      expect(hint).toContain("rollback ticked");
    }
    // A promoted environment's workflow runs on the default branch.
    const staged = planOn(PLATFORMS[0]);
    const promoted = {
      ...staged,
      environment: { ...staged.environment, deploySource: { from: "promote", source: "staging" } },
    } as DeployPlan;
    expect(hintOf(promoted, "promotion")).toContain("on the repository's default branch");
  });

  it("names the pipeline and its inputs on GitLab, Azure DevOps and Bitbucket", () => {
    const [, , gitlab, azure, bitbucket] = PLATFORMS;
    const previous = "the image's digest, sha256:… (your registry's tag opscrew-prod-previous";
    expect(hintOf(planOn(gitlab), "rollback")).toContain(
      `with the inputs mode (rollback), target (production) and rollback_to (${previous}`,
    );
    expect(hintOf(planOn(azure), "rollback")).toContain(
      `with the parameters mode (rollback) and rollback_to (${previous}`,
    );
    expect(hintOf(planOn(bitbucket), "rollback")).toContain(
      `the custom pipeline rollback, with the variable OPSCREW_ROLLBACK_TO (${previous}`,
    );
    for (const platform of [gitlab, azure, bitbucket]) {
      const hint = hintOf(planOn(platform), "promotion");
      expect(hint).toContain("Merge the version you want into main.");
      expect(hint).toContain("opscrew env set prod --from main --branch <branch>");
    }
  });

  it("lets a repository on GitHub through", () => {
    expect(() => requireOnGitHub(testPlan(), "rollback")).not.toThrow();
  });
});
