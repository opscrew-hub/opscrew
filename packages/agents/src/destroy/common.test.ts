import { PlantedRepositoryError } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedRunner, testPlan } from "../testing";
import { containerImagesLeft, previewsRepository, resolveGitHub } from "./common";

describe("resolveGitHub", () => {
  it("stops when Git refuses the project's folder, rather than leave the deploy secrets", async () => {
    const stderr =
      "fatal: cannot use bare repository '/repo/apps/web' (safe.bareRepository is 'explicit')\n";
    const runner = new ScriptedRunner(() => ({ exitCode: 128, stdout: "", stderr }));
    const deps = await createTestPhaseDeps({ runner });
    await expect(resolveGitHub(deps, testPlan(), {})).rejects.toBeInstanceOf(
      PlantedRepositoryError,
    );
    expect(deps.reporter.text()).not.toContain("cannot remove the deploy secrets");
  });
});

describe("a preview environment's teardown on GitLab (#800)", () => {
  const plan = testPlan();
  const previews = {
    ...plan,
    cicd: { ...plan.cicd, provider: "gitlab-ci" as const },
    environment: {
      name: "preview",
      previews: { domain: "example.net", cap: 3, lifetimeDays: 7, seed: null },
    },
  } as typeof plan;
  const github = {
    elsewhere: {
      platform: "GitLab",
      repository: "acme/web/shop",
      secrets: [],
      image: "registry.gitlab.com/acme/web/shop",
    },
  } as unknown as Parameters<typeof containerImagesLeft>[0];

  it("names the project whose previews go, and the images nothing deletes", () => {
    expect(previewsRepository(github)).toEqual({ repository: "acme/web/shop" });
    expect(previewsRepository({ ...github, elsewhere: undefined })).toEqual({});
    expect(containerImagesLeft(github, previews)).toBe(
      "The previews' images (registry.gitlab.com/acme/web/shop:mr-*): OpsCrew deletes none of them; a cleanup policy of the project's container registry can.",
    );
    expect(containerImagesLeft(github, plan)).toContain(
      "The app's container images in their registry (registry.gitlab.com/acme/web/shop)",
    );
  });
});
