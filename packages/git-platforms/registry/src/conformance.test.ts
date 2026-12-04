import { GIT_PLATFORM_CONTRACT_VERSION } from "@opscrew/contracts";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  detectGitPlatform,
  GIT_PLATFORMS,
  gitPlatform,
  gitPlatformByCicdProvider,
  gitPlatformWording,
  validateGitPlatform,
} from "./index";

describe("@opscrew/git-platforms registry conformance", () => {
  it("registers unique valid platform ids, cicd providers, and registry ids", () => {
    expect(GIT_PLATFORMS.map((p) => p.id)).toEqual([
      "github",
      "gitlab",
      "forgejo",
      "gitea",
      "azure-devops",
      "bitbucket",
    ]);
    expect(new Set(GIT_PLATFORMS.map((p) => p.id)).size).toBe(GIT_PLATFORMS.length);
    expect(new Set(GIT_PLATFORMS.map((p) => p.cicdProvider)).size).toBe(GIT_PLATFORMS.length);
    expect(new Set(GIT_PLATFORMS.map((p) => p.registryId)).size).toBe(GIT_PLATFORMS.length);

    for (const platform of GIT_PLATFORMS) {
      expect(platform.contractVersion).toBe(GIT_PLATFORM_CONTRACT_VERSION);
      expect(validateGitPlatform(platform)).toBe(platform);
      expect(gitPlatform(platform.id)).toBe(platform);
      expect(gitPlatformByCicdProvider(platform.cicdProvider)).toBe(platform);

      const image = platform.containerImage({ host: `${platform.id}.com`, fullPath: "Acme/Shop" });
      expect(image).toBe(image.toLowerCase());
      expect(image).toContain("acme/shop");
    }
  });

  it("detects GitHub, GitLab, and OPSCREW_GIT_PLATFORM self-managed overrides", () => {
    expect(detectGitPlatform("https://github.com/acme/shop.git")?.platform.id).toBe("github");
    expect(detectGitPlatform("git@gitlab.com:acme/sub/shop.git")?.platform.id).toBe("gitlab");
    const overridden = detectGitPlatform("https://code.corp.local/team/api.git", {
      OPSCREW_GIT_PLATFORM: "gitlab",
    });
    expect(overridden?.platform.id).toBe("gitlab");
    expect(overridden?.remote.fullPath).toBe("team/api");
  });

  it("detects Azure DevOps for spec US1's remotes, and every other platform for theirs", () => {
    for (const [url, owner] of [
      ["https://dev.azure.com/acme/Shop/_git/web", "acme/Shop"],
      ["https://acme@dev.azure.com/acme/Shop/_git/web", "acme/Shop"],
      ["https://acme.visualstudio.com/Shop/_git/web", "acme/Shop"],
      ["https://acme.visualstudio.com/DefaultCollection/Shop/_git/web", "acme/Shop"],
      ["git@ssh.dev.azure.com:v3/acme/Shop/web", "acme/Shop"],
      ["https://tfs.corp.example/DefaultCollection/Shop/_git/web", "DefaultCollection/Shop"],
      [
        "https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web",
        "tfs/DefaultCollection/Shop",
      ],
    ] as const) {
      const found = detectGitPlatform(url);
      expect(found?.platform.id, url).toBe("azure-devops");
      expect(found?.remote, url).toMatchObject({ owner, repo: "web", fullPath: `${owner}/web` });
    }
    for (const [url, id] of [
      ["https://github.com/acme/shop.git", "github"],
      ["git@gitlab.com:acme/sub/shop.git", "gitlab"],
      ["https://codeberg.org/acme/shop.git", "forgejo"],
      ["https://gitea.com/acme/shop.git", "gitea"],
      ["https://bitbucket.org/acme/shop.git", "bitbucket"],
      ["git@bitbucket.org:acme/shop.git", "bitbucket"],
    ] as const) {
      expect(detectGitPlatform(url)?.platform.id, url).toBe(id);
    }
  });

  it("matches plan-schema's cicd.provider and cicd.registry enums", () => {
    for (const platform of GIT_PLATFORMS) {
      const parsed = DeployPlanSchema.safeParse({
        schemaVersion: 1,
        createdAt: "2026-11-26T00:00:00.000Z",
        updatedAt: "2026-11-26T00:00:00.000Z",
        app: { name: "shop", port: 3000, healthPath: "/health", env: [] },
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: true,
        },
        services: [],
        externalServices: [],
        cost: {
          monthly: { amount: 5, currency: "EUR" },
          breakdown: [{ item: "server", monthly: { amount: 5, currency: "EUR" } }],
          pricesIncludeVat: false,
          source: "static",
          asOf: "2026-11-26T00:00:00.000Z",
        },
        codeChanges: [],
        infra: {},
        dns: { provider: "none", proxied: false },
        // Azure Pipelines (`acr`) requires registryHost; bitbucket-packages refuses it.
        cicd: {
          provider: platform.cicdProvider,
          registry: platform.registryId,
          ...(platform.registryId === "acr" ? { registryHost: "acmeshop.azurecr.io" } : {}),
          branch: "main",
        },
        security: {},
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });

  it("words what ensurePipeline does for every platform whose client has it, and Azure DevOps's remotes", () => {
    for (const platform of GIT_PLATFORMS) {
      const { client } = platform.createConnector({
        token: "x",
        fetch: async () => new Response(),
      });
      expect(gitPlatformWording(platform).pipelineAccess !== undefined, platform.id).toBe(
        client?.ensurePipeline !== undefined,
      );
    }
    const azure = gitPlatformWording(gitPlatform("azure-devops"));
    const access = azure.pipelineAccess?.({
      remote: { host: "dev.azure.com", owner: "acme/Shop", repo: "web", fullPath: "acme/Shop/web" },
      workflowFile: ".azure-pipelines/opscrew-deploy-staging.yml",
      environment: "staging",
      branch: "main",
    });
    expect(access).toContain(
      "Registers the pipeline .azure-pipelines/opscrew-deploy-staging.yml in the folder \\OpsCrew\\web and",
    );
    expect(access).toContain(
      "use the variable group opscrew-web-staging, the deploy key's secure file opscrew-web-staging-ssh-key and the environment opscrew-web-staging",
    );
    const detail = (url: string) => {
      const found = detectGitPlatform(url);
      return found && gitPlatformWording(found.platform).remoteDetail?.(found.remote);
    };
    expect(detail("https://dev.azure.com/acme/Shop/_git/web")).toBe(
      " (Azure DevOps Services: organisation acme, project Shop, repository web)",
    );
    expect(detail("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web")).toBe(
      " (Azure DevOps Server: collection tfs/DefaultCollection, project Shop, repository web)",
    );
    expect(gitPlatformWording(gitPlatform("gitlab"))).toEqual({});
  });

  it("throws INVALID_INPUT for unknown platform or CI/CD provider ids", () => {
    expect(() => gitPlatform("unknown")).toThrow(/does not support the git platform "unknown"/);
    expect(() => gitPlatformByCicdProvider("unknown-ci")).toThrow(
      /does not recognise the CI\/CD provider "unknown-ci"/,
    );
  });
});
