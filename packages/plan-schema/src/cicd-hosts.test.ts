import { describe, expect, it } from "vitest";
import {
  CICD_HOSTS,
  CICD_PROVIDERS,
  CICD_REGISTRIES,
  type CicdProvider,
  cicdHost,
  DEFAULT_CICD_PROVIDER,
  DeployPlanSchema,
  onGitHub,
  ownMachineField,
  workflowPathFor,
} from "./index";

/** The paths before the table (feature 119), for the first app's prod and a longer name. */
const PATHS: Record<CicdProvider, readonly [string, string]> = {
  "github-actions": [
    ".github/workflows/opscrew-deploy.yml",
    ".github/workflows/opscrew-deploy-docs-staging.yml",
  ],
  "gitlab-ci": [".gitlab-ci.yml", ".gitlab/opscrew-deploy-docs-staging.yml"],
  "forgejo-actions": [
    ".forgejo/workflows/opscrew-deploy.yml",
    ".forgejo/workflows/opscrew-deploy-docs-staging.yml",
  ],
  "gitea-actions": [
    ".gitea/workflows/opscrew-deploy.yml",
    ".gitea/workflows/opscrew-deploy-docs-staging.yml",
  ],
  "azure-pipelines": [
    ".azure-pipelines/opscrew-deploy.yml",
    ".azure-pipelines/opscrew-deploy-docs-staging.yml",
  ],
  "bitbucket-pipelines": ["bitbucket-pipelines.yml", "bitbucket-pipelines.yml"],
};

/** What each host's row says, but its names and paths. */
const FACTS = {
  "github-actions": ["ghcr", "own", undefined, true, undefined, false, true, 0],
  "gitlab-ci": ["gitlab-registry", "own", undefined, true, undefined, true, false, 1],
  "forgejo-actions": ["forgejo-registry", "own", undefined, true, "optional-token", false, true, 4],
  "gitea-actions": ["gitea-registry", "own", undefined, true, "optional-token", false, true, 4],
  "azure-pipelines": ["acr", "external", "pool", false, "user-and-token", true, false, 1],
  "bitbucket-pipelines": [
    "bitbucket-packages",
    "own-or-external",
    "runnerLabels",
    false,
    undefined,
    true,
    false,
    1,
  ],
} satisfies Record<CicdProvider, unknown>;

describe("the Git hosts' pipelines", () => {
  it("are the ones a plan may name, with their registries", () => {
    const { provider, registry } = DeployPlanSchema.in.shape.cicd.shape;
    expect(CICD_PROVIDERS).toEqual(provider.unwrap().options);
    expect(CICD_REGISTRIES).toEqual(registry.unwrap().options);
    expect(DEFAULT_CICD_PROVIDER).toBe(provider.parse(undefined));
    expect(Object.keys(CICD_HOSTS)).toEqual([...CICD_PROVIDERS]);
  });

  it.each(CICD_PROVIDERS)("%s keeps its paths in every app and environment", (provider) => {
    const [first, further] = PATHS[provider];
    expect(workflowPathFor(undefined, undefined, provider)).toBe(first);
    expect(workflowPathFor(undefined, "prod", provider)).toBe(first);
    expect(workflowPathFor("docs", "staging", provider)).toBe(further);
    expect(workflowPathFor("docs", "prod", provider)).toBe(further.replace("-staging", ""));
    expect(workflowPathFor(undefined, "staging", provider)).toBe(further.replace("-docs", ""));
  });

  it.each(CICD_PROVIDERS)("%s says what a plan may use there", (provider) => {
    const host = CICD_HOSTS[provider];
    expect([
      host.registry,
      host.registryMode,
      host.ownMachine,
      host.serverRunner,
      host.registryLogin(host.registry),
      host.sshOnly,
      host.filtersPaths,
      host.refuses.length,
    ]).toEqual(FACTS[provider]);
    expect(ownMachineField(provider)).toBe(host.ownMachine);
    expect(onGitHub({ provider })).toBe(host.platformId === "github");
    expect(host.pipeline).toMatch(new RegExp(`^${host.platform.split(" ")[0]} `));
  });

  it("needs a login on Bitbucket only for a registry that isn't Bitbucket's", () => {
    const { registryLogin } = CICD_HOSTS["bitbucket-pipelines"];
    expect(["ghcr", "docker-hub", "acr", undefined].map(registryLogin)).toEqual(
      Array(4).fill("user-and-token"),
    );
  });

  it("knows no other host", () => {
    for (const other of [undefined, "jenkins", "toString"]) {
      expect(cicdHost(other)).toBeUndefined();
      expect(ownMachineField(other)).toBeUndefined();
    }
  });
});
