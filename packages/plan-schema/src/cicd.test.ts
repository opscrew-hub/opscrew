import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { previewPlanOf } from "./__fixtures__/preview-plan";
import { workflowPathFor } from "./apps";
import { DeployPlanSchema, parseArtifact } from "./index";

const PLAN_FIXTURE = new URL("./__fixtures__/plan.yaml", import.meta.url);

function basePlan(overrides: Record<string, unknown> = {}) {
  return {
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
    cicd: { provider: "github-actions", branch: "main" },
    security: {},
    ...overrides,
  };
}

describe("CI/CD provider and registry validation (042)", () => {
  it("defaults cicd.registry from cicd.provider when omitted", () => {
    const gh = DeployPlanSchema.parse(basePlan());
    expect(gh.cicd.registry).toBe("ghcr");

    const gl = DeployPlanSchema.parse(
      basePlan({ cicd: { provider: "gitlab-ci", branch: "main" } }),
    );
    expect(gl.cicd.registry).toBe("gitlab-registry");
    expect(gl.cicd.workflowPath).toBe(".gitlab-ci.yml");

    const fj = DeployPlanSchema.parse(
      basePlan({ cicd: { provider: "forgejo-actions", branch: "main" } }),
    );
    expect(fj.cicd.registry).toBe("forgejo-registry");
    expect(fj.cicd.workflowPath).toBe(".forgejo/workflows/opscrew-deploy.yml");

    const gt = DeployPlanSchema.parse(
      basePlan({ cicd: { provider: "gitea-actions", branch: "main" } }),
    );
    expect(gt.cicd.registry).toBe("gitea-registry");
    expect(gt.cicd.workflowPath).toBe(".gitea/workflows/opscrew-deploy.yml");
  });

  it("refuses mismatched cicd.provider and cicd.registry pairs", () => {
    const badGitLab = DeployPlanSchema.safeParse(
      basePlan({ cicd: { provider: "gitlab-ci", registry: "ghcr", branch: "main" } }),
    );
    expect(badGitLab.success).toBe(false);
    expect(badGitLab.error?.issues[0]?.message).toContain(
      'must be "gitlab-registry" when cicd.provider is "gitlab-ci"',
    );

    const badForgejo = DeployPlanSchema.safeParse(
      basePlan({ cicd: { provider: "forgejo-actions", registry: "ghcr", branch: "main" } }),
    );
    expect(badForgejo.success).toBe(false);
    expect(badForgejo.error?.issues[0]?.message).toContain(
      'must be "forgejo-registry" when cicd.provider is "forgejo-actions"',
    );

    const badGitea = DeployPlanSchema.safeParse(
      basePlan({
        cicd: { provider: "gitea-actions", registry: "forgejo-registry", branch: "main" },
      }),
    );
    expect(badGitea.success).toBe(false);
    expect(badGitea.error?.issues[0]?.message).toContain(
      'must be "gitea-registry" when cicd.provider is "gitea-actions"',
    );

    const badGitHub = DeployPlanSchema.safeParse(
      basePlan({
        cicd: { provider: "github-actions", registry: "gitlab-registry", branch: "main" },
      }),
    );
    expect(badGitHub.success).toBe(false);
    expect(badGitHub.error?.issues[0]?.message).toContain(
      'must be "ghcr" when cicd.provider is "github-actions"',
    );
  });

  it("refuses deploy tags on Forgejo and Gitea, whose workflows have no such job", () => {
    const issues = (provider: string, enabled: boolean) =>
      (
        DeployPlanSchema.safeParse(
          basePlan({ cicd: { provider, branch: "main", deployTags: { enabled } } }),
        ).error?.issues ?? []
      ).map((i) => ({ path: i.path.join("."), message: i.message }));
    for (const [provider, name] of [
      ["forgejo-actions", "Forgejo"],
      ["gitea-actions", "Gitea"],
    ] as const) {
      expect(issues(provider, true), provider).toEqual([
        {
          path: "cicd.deployTags.enabled",
          message: `must be false with cicd.provider "${provider}": the job that tags deploys works only on GitHub, not on ${name}; set cicd.deployTags.enabled to false`,
        },
      ]);
      expect(issues(provider, false), provider).toEqual([]);
    }
    for (const provider of ["github-actions", "gitlab-ci"]) {
      expect(issues(provider, true), provider).toEqual([]);
    }
  });

  it("refuses signing and previews on Forgejo and Gitea, whose workflows have neither", async () => {
    const prod = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "fixture");
    const { previews } = previewPlanOf(prod).environment ?? {};
    expect(previews).toBeDefined();
    const issues = (provider: string, more: Record<string, unknown>) =>
      (
        DeployPlanSchema.safeParse(basePlan({ cicd: { provider, branch: "main" }, ...more })).error
          ?.issues ?? []
      ).map((i) => ({ path: i.path.join("."), message: i.message }));
    for (const [provider, name] of [
      ["forgejo-actions", "Forgejo"],
      ["gitea-actions", "Gitea"],
    ] as const) {
      expect(issues(provider, { supplyChain: { sign: true } }), provider).toEqual([
        {
          path: "supplyChain.sign",
          message: `must be false with cicd.provider "${provider}": images are signed with the identity GitHub gives a workflow, which ${name} has no equivalent of here; set supplyChain.sign to false`,
        },
      ]);
      expect(issues(provider, { supplyChain: { sign: false } }), provider).toEqual([]);
      const { workflowPath: _path, registry: _registry, ...cicd } = prod.cicd;
      const preview = DeployPlanSchema.safeParse({
        ...previewPlanOf(prod),
        cicd: { ...cicd, provider },
      });
      expect(preview.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([
        [
          "environment.previews",
          `can't be used with cicd.provider "${provider}" yet: the preview workflow works only on GitHub and GitLab, not on ${name}; remove environment.previews`,
        ],
      ]);
    }
    expect(issues("github-actions", { supplyChain: { sign: true } })).toEqual([]);
  });

  it("refuses non-VPS targets with gitlab-ci, forgejo-actions, and gitea-actions", () => {
    const cases: Array<Record<string, unknown>> = [
      {
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "proxy", port: 8080 },
        },
      },
      {
        target: {
          provider: "github-pages",
          mode: "pages-workflow",
          site: { tool: "none", outputDir: "dist" },
        },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
        security: { wafCustomRules: false },
      },
      {
        target: {
          provider: "cloudflare-workers",
          mode: "workers-assets",
          worker: "shop",
          render: "static",
          notFound: "none",
          site: { tool: "none", outputDir: "dist" },
        },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true },
      },
      {
        target: {
          provider: "hosting",
          panel: "cpanel",
          app: "php",
          webRoot: "public",
        },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: false },
        security: { wafCustomRules: false },
      },
      {
        target: {
          provider: "localhost",
          mode: "local-compose",
          arch: "amd64",
          ports: { https: 8443, http: 8080 },
          image: "registry",
          edge: "caddy",
        },
      },
    ];
    const providers = [
      { provider: "gitlab-ci", registry: "gitlab-registry" },
      { provider: "forgejo-actions", registry: "forgejo-registry" },
      { provider: "gitea-actions", registry: "gitea-registry" },
      {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
      },
      { provider: "bitbucket-pipelines", registry: "bitbucket-packages" },
    ] as const;
    for (const overrides of cases) {
      // Valid under github-actions, refused specifically by checkCicd under non-GitHub providers.
      const gh = DeployPlanSchema.safeParse(basePlan(overrides));
      expect(gh.success, JSON.stringify(gh.error?.issues)).toBe(true);
      for (const host of providers) {
        const parsed = DeployPlanSchema.safeParse(
          basePlan({ ...overrides, cicd: { ...host, branch: "main" } }),
        );
        expect(parsed.success, host.provider).toBe(false);
        expect(
          parsed.error?.issues.some((i) =>
            i.message.includes("supported only for cloud server and own-server targets"),
          ),
        ).toBe(true);
      }
    }
  });
});

describe("Azure Pipelines (059)", () => {
  const azure = (cicd: Record<string, unknown> = {}) => ({
    provider: "azure-pipelines",
    registryHost: "acmeshop.azurecr.io",
    branch: "main",
    ...cicd,
  });
  const issuesOf = (plan: Record<string, unknown>) => {
    const result = DeployPlanSchema.safeParse(plan);
    expect(result.success).toBe(false);
    return result.error?.issues.map((i) => ({ path: i.path.join("."), message: i.message })) ?? [];
  };

  it("parses with acr as the default registry and the .azure-pipelines file", () => {
    const plan = DeployPlanSchema.parse(basePlan({ cicd: azure() }));
    expect(plan.cicd.provider).toBe("azure-pipelines");
    expect(plan.cicd.registry).toBe("acr");
    expect(plan.cicd.registryHost).toBe("acmeshop.azurecr.io");
    expect(plan.cicd.workflowPath).toBe(".azure-pipelines/opscrew-deploy.yml");
  });

  it("accepts acr, ghcr and docker-hub, each with its own host's shape", () => {
    const good = [
      ["acr", "acmeshop.azurecr.io"],
      ["acr", "acmeshop.azurecr.io/team"],
      ["ghcr", "ghcr.io/acme"],
      ["ghcr", "ghcr.io/acme-shop"],
      ["docker-hub", "docker.io/acme"],
      ["docker-hub", "docker.io/acme2"],
    ] as const;
    for (const [registry, registryHost] of good) {
      const parsed = DeployPlanSchema.safeParse(
        basePlan({ cicd: azure({ registry, registryHost }) }),
      );
      expect(parsed.success, `${registry} ${registryHost}`).toBe(true);
    }
  });

  it("refuses another registry with azure-pipelines", () => {
    for (const registry of ["gitlab-registry", "forgejo-registry", "gitea-registry"]) {
      expect(issuesOf(basePlan({ cicd: azure({ registry }) }))).toEqual([
        {
          path: "cicd.registry",
          message:
            'must be "acr", "ghcr" or "docker-hub" when cicd.provider is "azure-pipelines": Azure DevOps has no container registry of its own, so the pipeline pushes to yours',
        },
      ]);
    }
    expect(DeployPlanSchema.safeParse(basePlan({ cicd: azure({ registry: "ecr" }) })).success).toBe(
      false,
    );
  });

  it("refuses acr and docker-hub with every other provider", () => {
    for (const provider of ["github-actions", "gitlab-ci", "forgejo-actions", "gitea-actions"]) {
      for (const registry of ["acr", "docker-hub"]) {
        const found = issuesOf(basePlan({ cicd: { provider, registry, branch: "main" } }));
        expect(found.map((i) => i.path)).toEqual(["cicd.registry"]);
        expect(found[0]?.message).toContain(`when cicd.provider is "${provider}"`);
      }
    }
  });

  it("requires cicd.registryHost", () => {
    expect(issuesOf(basePlan({ cicd: azure({ registryHost: undefined }) }))).toEqual([
      {
        path: "cicd.registryHost",
        message:
          'is required when cicd.provider is "azure-pipelines": the registry the pipeline pushes the image to, such as acmeshop.azurecr.io; set cicd.registryHost to it',
      },
    ]);
  });

  it("refuses a registryHost without its registry's shape, naming the shape", () => {
    const bad = [
      ["acr", "AcmeShop.azurecr.io"],
      ["acr", "acmeshop.azurecr.io/"],
      ["acr", "acmeshop.azurecr.io/team/web"],
      ["acr", "https://acmeshop.azurecr.io"],
      ["acr", "ghcr.io/acme"],
      ["acr", "acme-shop.azurecr.io"],
      ["acr", "evil.example.com/.azurecr.io"],
      ["ghcr", "ghcr.io"],
      ["ghcr", "ghcr.io/Acme"],
      ["ghcr", "ghcr.io/acme/web"],
      ["ghcr", "acmeshop.azurecr.io"],
      ["docker-hub", "docker.io"],
      ["docker-hub", "docker.io/Acme"],
      ["docker-hub", "hub.docker.com/acme"],
      ["docker-hub", "docker.io/acme web"],
    ] as const;
    const shapes = {
      acr: "<name>.azurecr.io or <name>.azurecr.io/<namespace>",
      ghcr: "ghcr.io/<owner>",
      "docker-hub": "docker.io/<namespace>",
    } as const;
    for (const [registry, registryHost] of bad) {
      const found = issuesOf(basePlan({ cicd: azure({ registry, registryHost }) }));
      expect(found, `${registry} ${registryHost}`).toEqual([
        {
          path: "cicd.registryHost",
          message: `must be ${shapes[registry]}, in lower case, with cicd.registry "${registry}"; set cicd.registryHost to your registry's address`,
        },
      ]);
    }
  });

  it("takes cicd.pool only with azure-pipelines", () => {
    const plan = DeployPlanSchema.parse(basePlan({ cicd: azure({ pool: "Default" }) }));
    expect(plan.cicd.pool).toBe("Default");
    expect(DeployPlanSchema.safeParse(basePlan({ cicd: azure({ pool: "" }) })).success).toBe(false);
    const defaults = {
      "github-actions": "ghcr",
      "gitlab-ci": "gitlab-registry",
      "forgejo-actions": "forgejo-registry",
      "gitea-actions": "gitea-registry",
    };
    for (const [provider, registry] of Object.entries(defaults)) {
      const cicd = { provider, registry, pool: "Default", branch: "main" };
      expect(issuesOf(basePlan({ cicd }))).toEqual([
        {
          path: "cicd.pool",
          message:
            'is only for cicd.provider "azure-pipelines": the agent pool its pipeline runs on; remove cicd.pool',
        },
      ]);
    }
  });

  it("refuses previews", async () => {
    const prod = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "fixture");
    const { workflowPath: _path, registry: _registry, ...cicd } = prod.cicd;
    const preview = previewPlanOf(prod) as unknown as Record<string, unknown>;
    expect(DeployPlanSchema.safeParse(preview).success).toBe(true);
    expect(issuesOf({ ...preview, cicd: { ...cicd, ...azure() } })).toEqual([
      {
        path: "environment.previews",
        message:
          "can't be used with cicd.provider \"azure-pipelines\" yet: Azure Repos pipelines can't start on a pull request from the pipeline file (a branch policy would be needed), so previews come in a later release; remove environment.previews",
      },
    ]);
  });

  it("refuses a runner other than the hosted default", () => {
    const message =
      'must be "github" (the platform\'s hosted machines) with cicd.provider "azure-pipelines": Azure DevOps has no short-lived agent registration token, so OpsCrew would have to put a PAT on the server; v1 deploys from Microsoft-hosted agents over SSH; set environment.runner to "github", or remove it';
    const staging = (runner: string) =>
      basePlan({
        app: { name: "shop-staging", port: 3000, healthPath: "/health", env: [] },
        environment: {
          name: "staging",
          runner,
          ...(runner === "host" ? { runnerHost: { name: "builder", arch: "amd64" } } : {}),
        },
      });
    for (const runner of ["server", "host"]) {
      expect(DeployPlanSchema.safeParse(staging(runner)).success, runner).toBe(true);
      expect(issuesOf({ ...staging(runner), cicd: azure() })).toEqual([
        { path: "environment.runner", message },
      ]);
    }
    // `local` is refused on a server anyway; Azure Pipelines refuses it too.
    expect(issuesOf({ ...staging("local"), cicd: azure() })).toContainEqual({
      path: "environment.runner",
      message,
    });
    expect(DeployPlanSchema.safeParse({ ...staging("github"), cicd: azure() }).success).toBe(true);
  });

  it("refuses a target other than a cloud server or the user's own server, as for GitLab", () => {
    const found = issuesOf(
      basePlan({
        target: {
          provider: "portainer",
          mode: "portainer-stack",
          environmentId: 1,
          arch: "amd64",
          redeploy: "updater",
          web: { mode: "proxy", port: 8080 },
        },
        cicd: azure(),
      }),
    );
    expect(found).toEqual([
      {
        path: "cicd.provider",
        message: 'is supported only for cloud server and own-server targets (not "portainer")',
      },
    ]);
  });

  it("refuses what GitLab's and Azure's pipelines don't deploy: a tunnel, extra servers, an edge's origin header", () => {
    const gitlab = { provider: "gitlab-ci", branch: "main" };
    const forgejo = { provider: "forgejo-actions", branch: "main" };
    const tunnel = (cicd: Record<string, unknown>, runner = "github") =>
      basePlan({
        target: { provider: "own", mode: "vps-compose", arch: "amd64", access: "tunnel" },
        dns: { provider: "cloudflare", domain: "shop.example.com", proxied: true },
        environment: { runner },
        cicd,
      });
    const reach = "its pipeline reaches the server over SSH, which the tunnel doesn't open to it";
    expect(issuesOf(tunnel(azure()))).toEqual([
      {
        path: "target.access",
        message: `can't be "tunnel" with cicd.provider "azure-pipelines" yet: ${reach}; set target.access to "public"`,
      },
    ]);
    expect(issuesOf(tunnel(gitlab))).toEqual([
      {
        path: "target.access",
        message: `can't be "tunnel" with cicd.provider "gitlab-ci" unless the deploy runs on the server: ${reach}; set environment.runner to "server", or target.access to "public"`,
      },
    ]);
    // A runner on the server deploys there, without SSH; Forgejo's workflow has the tunnel's SSH.
    expect(DeployPlanSchema.safeParse(tunnel(gitlab, "server")).success).toBe(true);
    expect(DeployPlanSchema.safeParse(tunnel(forgejo)).success).toBe(true);

    const servers = (cicd: Record<string, unknown>) =>
      basePlan({
        servers: [
          {
            name: "data",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "hel1",
              serverType: "cpx32",
              backups: true,
            },
          },
        ],
        cicd,
      });
    for (const cicd of [azure(), gitlab]) {
      expect(issuesOf(servers(cicd))).toContainEqual({
        path: "servers",
        message: `can't be used with cicd.provider "${cicd.provider}" yet: its pipeline deploys to the app's server only; move the services to the app's server (remove their server) and remove servers`,
      });
    }
    // Created servers too (feature 100): nothing but the app's server would get a release.
    const created = (cicd: Record<string, unknown>) =>
      basePlan({
        scaling: { pool: { provider: "hetzner", location: "nbg1", sizes: [], slots: [] } },
        cicd,
      });
    const bitbucket = { provider: "bitbucket-pipelines", registry: "bitbucket-packages" };
    for (const cicd of [azure(), gitlab, bitbucket]) {
      expect(issuesOf(created(cicd))).toContainEqual({
        path: "scaling.pool",
        message: `can't be used with cicd.provider "${cicd.provider}" yet: its pipeline deploys to the app's server only, so the copies on created servers would keep an old release; deploy with GitHub, Forgejo or Gitea Actions, or remove scaling.pool and poolMode: "on-demand"`,
      });
    }
    const pipelineOf = (cicd: Record<string, unknown>) =>
      (DeployPlanSchema.safeParse(created(cicd)).error?.issues ?? []).filter((i) =>
        i.message.includes("its pipeline deploys"),
      );
    expect(pipelineOf(forgejo)).toEqual([]);

    const serversIssue = DeployPlanSchema.safeParse(servers(forgejo)).error?.issues ?? [];
    expect(serversIssue.map((i) => i.path.join("."))).not.toContain("servers");

    const edge = (cicd: Record<string, unknown>, provider: string, httpAllowedFrom: string) =>
      basePlan({
        dns: { provider, domain: "shop.example.com", proxied: true },
        security: { httpAllowedFrom },
        cicd,
      });
    for (const cicd of [azure(), gitlab]) {
      for (const provider of ["bunny", "gcore"]) {
        expect(issuesOf(edge(cicd, provider, "edge"))).toEqual([
          {
            path: "security.httpAllowedFrom",
            message: `can't be "edge" with ${provider} and cicd.provider "${cicd.provider}" yet: ${provider} reaches the server with OpsCrew's origin header, which this pipeline doesn't put on the server; use Cloudflare's proxy (dns.provider "cloudflare"), or set security.httpAllowedFrom to "any" (the server then also answers requests that don't come through ${provider})`,
          },
        ]);
      }
      expect(DeployPlanSchema.safeParse(edge(cicd, "bunny", "any")).success).toBe(true);
    }
    expect(DeployPlanSchema.safeParse(edge(forgejo, "bunny", "edge")).success).toBe(true);
  });

  it("names a further app's and environment's file by key and environment", () => {
    expect(workflowPathFor(undefined, undefined, "azure-pipelines")).toBe(
      ".azure-pipelines/opscrew-deploy.yml",
    );
    expect(workflowPathFor(undefined, "prod", "azure-pipelines")).toBe(
      ".azure-pipelines/opscrew-deploy.yml",
    );
    expect(workflowPathFor("docs", undefined, "azure-pipelines")).toBe(
      ".azure-pipelines/opscrew-deploy-docs.yml",
    );
    expect(workflowPathFor(undefined, "staging", "azure-pipelines")).toBe(
      ".azure-pipelines/opscrew-deploy-staging.yml",
    );
    expect(workflowPathFor("docs", "staging", "azure-pipelines")).toBe(
      ".azure-pipelines/opscrew-deploy-docs-staging.yml",
    );
  });
});

describe("Bitbucket Pipelines (062)", () => {
  const issuesOf = (plan: unknown) => {
    const result = DeployPlanSchema.safeParse(plan);
    expect(result.success).toBe(false);
    return (result.error?.issues ?? []).map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
  };
  const bitbucket = (cicd: Record<string, unknown> = {}) => ({
    provider: "bitbucket-pipelines",
    registry: "bitbucket-packages",
    branch: "main",
    ...cicd,
  });

  it("requires explicit cicd.registry (no default) and uses bitbucket-pipelines.yml", () => {
    const missingRegistry = DeployPlanSchema.safeParse(
      basePlan({ cicd: { provider: "bitbucket-pipelines", branch: "main" } }),
    );
    expect(missingRegistry.success).toBe(false);
    expect(missingRegistry.error?.issues[0]?.message).toContain("bitbucket-packages");
    expect(missingRegistry.error?.issues[0]?.message).toContain("ghcr");
    expect(missingRegistry.error?.issues[0]?.message).toContain("docker-hub");

    const plan = DeployPlanSchema.parse(basePlan({ cicd: bitbucket() }));
    expect(plan.cicd.provider).toBe("bitbucket-pipelines");
    expect(plan.cicd.registry).toBe("bitbucket-packages");
    expect(plan.cicd.workflowPath).toBe("bitbucket-pipelines.yml");
    expect(workflowPathFor("docs", "staging", "bitbucket-pipelines")).toBe(
      "bitbucket-pipelines.yml",
    );
  });

  it("refuses app.key, non-production environments, previews, and self-hosted runners in v1 with exact paths and reasons", async () => {
    // app.key (multi-app)
    expect(
      issuesOf(
        basePlan({
          app: { name: "docs", key: "docs", port: 3000, healthPath: "/health", env: [] },
          cicd: bitbucket(),
        }),
      ),
    ).toEqual([
      {
        path: "app.key",
        message:
          'can\'t be used with cicd.provider "bitbucket-pipelines" in v1: Bitbucket Pipelines reads a single bitbucket-pipelines.yml file at the repository root, so multiple apps in one repository would overwrite each other; deploy one app per repository or remove app.key',
      },
    ]);

    // Non-production environment
    expect(
      issuesOf(
        basePlan({
          app: { name: "shop-staging", port: 3000, healthPath: "/health", env: [] },
          environment: { name: "staging" },
          cicd: bitbucket(),
        }),
      ),
    ).toEqual([
      {
        path: "environment.name",
        message:
          "can't be used with cicd.provider \"bitbucket-pipelines\" in v1: Bitbucket Pipelines reads a single bitbucket-pipelines.yml file at the repository root, so a second environment would replace production's file; deploy production only in v1",
      },
    ]);

    // Previews: start from a valid preview plan so ONLY Bitbucket's own v1 refusals fire.
    const prod = parseArtifact("plan", await readFile(PLAN_FIXTURE, "utf8"), "fixture");
    const preview = previewPlanOf(prod) as unknown as Record<string, unknown>;
    expect(DeployPlanSchema.safeParse(preview).success).toBe(true);
    expect(issuesOf({ ...preview, cicd: bitbucket() })).toEqual([
      {
        path: "environment.name",
        message:
          "can't be used with cicd.provider \"bitbucket-pipelines\" in v1: Bitbucket Pipelines reads a single bitbucket-pipelines.yml file at the repository root, so a second environment would replace production's file; deploy production only in v1",
      },
      {
        path: "environment.previews",
        message:
          'can\'t be used with cicd.provider "bitbucket-pipelines" yet: pull-request previews are not built for Bitbucket Pipelines in v1; remove environment.previews',
      },
    ]);

    // runner: server and runner: host
    const runnerMessage =
      'must be "github" (the pipeline\'s own machines) with cicd.provider "bitbucket-pipelines": OpsCrew installs no Bitbucket runner; set environment.runner to "github", or remove it. To deploy from a runner you already have, name its labels in cicd.runnerLabels';
    expect(
      issuesOf(
        basePlan({
          environment: { runner: "server" },
          cicd: bitbucket(),
        }),
      ),
    ).toEqual([{ path: "environment.runner", message: runnerMessage }]);
    expect(
      issuesOf(
        basePlan({
          environment: { runner: "host", runnerHost: { name: "builder", arch: "amd64" } },
          cicd: bitbucket(),
        }),
      ),
    ).toEqual([{ path: "environment.runner", message: runnerMessage }]);
  });

  it("takes the labels of the user's own runner, with bitbucket-pipelines alone", () => {
    const plan = DeployPlanSchema.parse(
      basePlan({ cicd: bitbucket({ runnerLabels: ["home", "shop.v2"] }) }),
    );
    expect(plan.cicd.runnerLabels).toEqual(["home", "shop.v2"]);
    expect(DeployPlanSchema.parse(basePlan({ cicd: bitbucket() })).cicd).not.toHaveProperty(
      "runnerLabels",
    );
    expect(
      issuesOf(
        basePlan({
          cicd: {
            provider: "github-actions",
            registry: "ghcr",
            runnerLabels: ["home"],
            branch: "main",
          },
        }),
      ),
    ).toEqual([
      {
        path: "cicd.runnerLabels",
        message:
          'is only for cicd.provider "bitbucket-pipelines": the labels of your own Bitbucket runner; remove cicd.runnerLabels',
      },
    ]);
  });

  it("refuses runner labels Bitbucket doesn't take, its own, a repeat, none and too many", () => {
    const refused = (runnerLabels: unknown) =>
      issuesOf(basePlan({ cicd: bitbucket({ runnerLabels }) }));
    for (const label of ["Home", "my-runner", "a b", "", ".a", "a.", "a..b", "${{X}}", "é"]) {
      expect(refused([label]), label).toEqual([
        { path: "cicd.runnerLabels.0", message: expect.stringMatching(/^must be 1-50 lower-case/) },
      ]);
    }
    expect(refused(["a".repeat(51)])).toHaveLength(1);
    expect(
      DeployPlanSchema.safeParse(basePlan({ cicd: bitbucket({ runnerLabels: ["a".repeat(50)] }) }))
        .success,
    ).toBe(true);
    for (const label of ["self.hosted", "linux", "linux.arm64"]) {
      expect(refused(["home", label])).toEqual([
        {
          path: "cicd.runnerLabels.1",
          message: expect.stringContaining("OpsCrew adds that label itself"),
        },
      ]);
    }
    for (const label of ["linux.shell", "windows", "macos"]) {
      expect(refused([label])).toEqual([
        {
          path: "cicd.runnerLabels.0",
          message: expect.stringContaining("need a Linux Docker runner"),
        },
      ]);
    }
    expect(refused(["home", "home"])).toEqual([
      { path: "cicd.runnerLabels", message: "must name each label once" },
    ]);
    expect(refused([])).toHaveLength(1);
    expect(refused(Array.from({ length: 11 }, (_, i) => `l${i}`))).toHaveLength(1);
  });

  it("refuses cicd.registryHost with bitbucket-packages so BITBUCKET_PACKAGES_TOKEN is never sent to an arbitrary host", () => {
    expect(issuesOf(basePlan({ cicd: bitbucket({ registryHost: "evil.example.com" }) }))).toEqual([
      {
        path: "cicd.registryHost",
        message:
          'is refused when cicd.registry is "bitbucket-packages": Bitbucket Packages always pushes to crg.apkg.io/<workspace>/<repo> using BITBUCKET_PACKAGES_TOKEN; remove cicd.registryHost, or choose an external registry ("ghcr", "docker-hub", or "acr")',
      },
    ]);
  });

  it("accepts external registries (ghcr, docker-hub, acr) when registryHost matches their shape", () => {
    for (const [registry, registryHost] of [
      ["ghcr", "ghcr.io/acme"],
      ["docker-hub", "docker.io/acme"],
      ["acr", "acmeshop.azurecr.io"],
    ] as const) {
      const parsed = DeployPlanSchema.safeParse(
        basePlan({ cicd: bitbucket({ registry, registryHost }) }),
      );
      expect(parsed.success, `${registry} ${registryHost}`).toBe(true);
    }
    // Missing registryHost for external registry is refused.
    expect(issuesOf(basePlan({ cicd: bitbucket({ registry: "ghcr" }) }))).toEqual([
      {
        path: "cicd.registryHost",
        message:
          'is required when cicd.provider is "bitbucket-pipelines" with cicd.registry "ghcr": set cicd.registryHost to your registry\'s address',
      },
    ]);
    // Unsupported registry or Azure-only pool is refused.
    expect(issuesOf(basePlan({ cicd: bitbucket({ registry: "gitlab-registry" }) }))).toEqual([
      {
        path: "cicd.registry",
        message:
          'must be "bitbucket-packages", "acr", "ghcr" or "docker-hub" when cicd.provider is "bitbucket-pipelines"',
      },
    ]);
    expect(issuesOf(basePlan({ cicd: bitbucket({ pool: "Default" }) }))).toEqual([
      {
        path: "cicd.pool",
        message:
          'is only for cicd.provider "azure-pipelines": the agent pool its pipeline runs on; remove cicd.pool',
      },
    ]);
  });

  it("refuses bitbucket-packages on other CI/CD providers and third-party origin-header edges", () => {
    expect(
      issuesOf(
        basePlan({
          cicd: { provider: "github-actions", registry: "bitbucket-packages", branch: "main" },
        }),
      ),
    ).toEqual([
      {
        path: "cicd.registry",
        message: 'must be "ghcr" when cicd.provider is "github-actions"',
      },
    ]);
    expect(
      issuesOf(
        basePlan({
          dns: { provider: "bunny", domain: "shop.example.com", proxied: true },
          security: { httpAllowedFrom: "edge" },
          cicd: bitbucket(),
        }),
      ),
    ).toEqual([
      {
        path: "security.httpAllowedFrom",
        message:
          'can\'t be "edge" with bunny and cicd.provider "bitbucket-pipelines" yet: bunny reaches the server with OpsCrew\'s origin header, which this pipeline doesn\'t put on the server; use Cloudflare\'s proxy (dns.provider "cloudflare"), or set security.httpAllowedFrom to "any" (the server then also answers requests that don\'t come through bunny)',
      },
    ]);
  });
});
