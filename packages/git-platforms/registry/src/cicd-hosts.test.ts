// Feature 119: what a plan may say on a Git host (plan-schema's table) and what the platform does
// (its package) are two homes, since plan-schema can't import the platforms. They name the same.
import { CICD_HOSTS, CICD_PROVIDERS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { GIT_PLATFORMS, gitPlatformByCicdProvider, gitPlatformPlanning } from "./index";

describe("CICD_HOSTS and the Git platforms", () => {
  it("have the same hosts, with the same ids, names and registries", () => {
    expect(
      GIT_PLATFORMS.map(({ cicdProvider, id, displayName, registryId }) => ({
        cicdProvider,
        id,
        displayName,
        registryId,
      })),
    ).toEqual(
      CICD_PROVIDERS.map((cicdProvider) => {
        const { platformId, platform, registry } = CICD_HOSTS[cicdProvider];
        return { cicdProvider, id: platformId, displayName: platform, registryId: registry };
      }),
    );
  });

  it("agree on a login for a registry of the user's and on an agent pool", () => {
    for (const provider of CICD_PROVIDERS) {
      const { externalRegistry, ownPool } = gitPlatformPlanning(
        gitPlatformByCicdProvider(provider),
      );
      const { registryLogin, ownMachine } = CICD_HOSTS[provider];
      expect(registryLogin("docker-hub") === "user-and-token", provider).toBe(
        externalRegistry !== undefined,
      );
      expect(ownMachine === "pool", provider).toBe(ownPool === true);
    }
  });
});
