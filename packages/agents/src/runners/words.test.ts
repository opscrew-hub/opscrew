import { CICD_PROVIDERS } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  deployJobPlace,
  hostedMachines,
  pipelineBuilds,
  pipelinePlace,
  secretsPlace,
} from "./words";

describe("whose machines a pipeline runs on (#638)", () => {
  it("names the Git host's machines, or the user's own there", () => {
    expect(pipelinePlace(undefined)).toBe("GitHub's machines");
    expect(pipelinePlace({ provider: "github-actions" })).toBe("GitHub's machines");
    expect(pipelinePlace({ provider: "bitbucket-pipelines" })).toBe("Bitbucket's machines");
    expect(pipelinePlace({ provider: "azure-pipelines" })).toBe("Microsoft's machines");
    expect(pipelinePlace({ provider: "azure-pipelines", pool: "Home" })).toBe(
      "your agent pool Home",
    );
    const bitbucket = { provider: "bitbucket-pipelines" as const, runnerLabels: ["home", "shop"] };
    expect(pipelinePlace(bitbucket)).toBe("your runner (home, shop)");
    expect(deployJobPlace("github", undefined, bitbucket)).toBe("your runner (home, shop)");
    expect(pipelineBuilds(bitbucket)).toBe("your runner (home, shop) builds its image");
    expect(pipelineBuilds({ provider: "github-actions" })).toBe(
      "GitHub's machines build its image",
    );
  });

  it("has words for every Git host (119)", () => {
    expect(CICD_PROVIDERS.map(hostedMachines)).toEqual([
      "GitHub's machines",
      "GitLab's machines",
      "Forgejo's machines",
      "Gitea's machines",
      "Microsoft's machines",
      "Bitbucket's machines",
    ]);
    expect(CICD_PROVIDERS.map((provider) => secretsPlace({ provider }))).toEqual([
      "GitHub Actions",
      "GitLab",
      "Forgejo",
      "Gitea",
      "Azure DevOps",
      "Bitbucket",
    ]);
  });

  it("keeps OpsCrew's own runners' words", () => {
    expect(deployJobPlace("github", undefined)).toBe("GitHub's machines");
    expect(deployJobPlace("server", undefined)).toBe("a runner on the server");
    expect(deployJobPlace("host", "home")).toBe("the runner machine home");
  });
});
