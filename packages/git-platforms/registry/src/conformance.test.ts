import { GIT_PLATFORM_CONTRACT_VERSION } from "@opscrew/contracts";
import { isForbidden } from "@opscrew/core";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  detectGitPlatform,
  GIT_PLATFORMS,
  gitPlatform,
  gitPlatformByCicdProvider,
  gitPlatformPlanning,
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

  it("tells a token that may not look at a secret (403) from a wrong one (401) on every platform", async () => {
    for (const platform of GIT_PLATFORMS) {
      const owner = platform.id === "azure-devops" ? "acme/Shop" : "acme";
      const environment =
        platform.id === "bitbucket" ? { environment: "opscrew-production" } : undefined;
      const options = platform.id === "azure-devops" ? { environment: "production" } : environment;
      const remote = {
        host: platform.defaultHost,
        owner,
        repo: "shop",
        fullPath: `${owner}/shop`,
      };
      for (const status of [401, 403]) {
        const { client } = platform.createConnector({
          token: "the-token",
          host: platform.defaultHost,
          remote,
          fetch: async () => new Response(JSON.stringify({ message: "no" }), { status }),
        });
        const error = await client?.secretExists(remote, "OPSCREW_HOST", options).catch((e) => e);
        expect(error, `${platform.id} ${status}`).toMatchObject({ code: "CREDENTIALS_INVALID" });
        expect(isForbidden(error), `${platform.id} ${status}`).toBe(status === 403);
      }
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
      expect(gitPlatformWording(platform).recoveryKeyAccess !== undefined, platform.id).toBe(
        client?.limitRepositorySecrets !== undefined,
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
    expect(access).not.toContain("agent pool");
    const withPool = azure.pipelineAccess?.({
      remote: { host: "dev.azure.com", owner: "acme/Shop", repo: "web", fullPath: "acme/Shop/web" },
      workflowFile: ".azure-pipelines/opscrew-deploy.yml",
      environment: "production",
      branch: "main",
      pool: "Home",
    });
    expect(withPool).toContain("use the agent pool Home too");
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

  it("hands secrets over sealed only on GitHub, and asks a typed consent for shared secrets only on Bitbucket", () => {
    const ids = (which: (platform: (typeof GIT_PLATFORMS)[number]) => boolean) =>
      GIT_PLATFORMS.filter(which).map((platform) => platform.id);
    expect(ids((platform) => platform.sealsRunSecrets === true)).toEqual(["github"]);
    expect(ids((platform) => gitPlatformWording(platform).sharedSecrets !== undefined)).toEqual([
      "bitbucket",
    ]);
    const shared = gitPlatformWording(gitPlatform("bitbucket")).sharedSecrets;
    expect(shared?.environment).toBe("opscrew-cloud");
    expect(
      shared?.consent({
        host: "bitbucket.org",
        owner: "acme",
        repo: "shop",
        fullPath: "acme/shop",
      }),
    ).toBe(
      "Everyone who can push to acme/shop will be able to read these secrets and, with them, this app's servers and data. Bitbucket can only limit this on Premium.",
    );
  });

  it("knows of each platform what a new plan needs, whose machines run it and how it lists runs", () => {
    const facts = Object.fromEntries(
      GIT_PLATFORMS.map((platform) => [
        platform.id,
        {
          planning: gitPlatformPlanning(platform),
          wording: Object.keys(gitPlatformWording(platform)).sort(),
          machines: platform.machines,
          wholeRepository: platform.runs?.wholeRepository,
        },
      ]),
    );
    const nothing = { wording: [], machines: undefined, wholeRepository: undefined };
    expect(facts).toEqual({
      github: { ...nothing, planning: {} },
      gitlab: {
        ...nothing,
        planning: { hostVariable: "GITLAB_HOST", rootPipeline: true, promotesNothing: true },
        wholeRepository: true,
      },
      forgejo: { ...nothing, planning: { hostVariable: "FORGEJO_HOST" } },
      gitea: { ...nothing, planning: { hostVariable: "GITEA_HOST" } },
      "azure-devops": {
        planning: {
          hostVariable: "AZURE_DEVOPS_HOST",
          externalRegistry: "required",
          ownPool: true,
          promotesNothing: true,
        },
        wording: ["pipelineAccess", "recoveryKeyAccess", "recoveryKeyPlace", "remoteDetail"],
        machines: "Microsoft's machines",
        wholeRepository: undefined,
      },
      bitbucket: {
        planning: {
          externalRegistry: "optional",
          promotesNothing: true,
          registryNote:
            "The pipeline pushes the app's image to Bitbucket Packages, which needs Bitbucket's Standard or Premium plan and a package you create and link first.",
        },
        wording: ["recoveryKeyPlace", "secretsNotice", "sharedSecrets"],
        machines: undefined,
        wholeRepository: true,
      },
    });
  });

  it("knows of each platform what a change request's text may be", () => {
    const facts = GIT_PLATFORMS.map(({ id, changeRequestText }) => [
      id,
      changeRequestText.maxLength,
      changeRequestText.undocumented === undefined ? "documented" : "undocumented",
      changeRequestText.comments,
      changeRequestText.folds ? "folds" : "no folds",
    ]);
    expect(facts).toEqual([
      ["github", 65_536, "undocumented", "html", "folds"],
      ["gitlab", 1_048_576, "documented", "html", "folds"],
      ["forgejo", 65_536, "undocumented", "html", "folds"],
      ["gitea", 65_536, "undocumented", "html", "folds"],
      ["azure-devops", 4_000, "documented", "html", "no folds"],
      ["bitbucket", 32_768, "undocumented", "reference", "no folds"],
    ]);
  });

  it("reads an open change request's whole text on every platform, and says when it isn't there", async () => {
    for (const platform of GIT_PLATFORMS) {
      const owner = platform.id === "azure-devops" ? "acme/Shop" : "acme";
      const remote = {
        host: platform.defaultHost,
        owner,
        repo: "shop",
        fullPath: `${owner}/shop`,
      };
      const find = async (text: object) => {
        // Every platform's own names for the same things: each client takes the ones it knows.
        const pull = {
          ...{ number: 7, iid: 7, id: 7, pullRequestId: 7, title: "Deploy" },
          ...{ html_url: "https://git.example/7", web_url: "https://git.example/7" },
          ...{ source_branch: "opscrew/deploy", target_branch: "main" },
          ...{ sourceRefName: "refs/heads/opscrew/deploy", targetRefName: "refs/heads/main" },
          head: { ref: "opscrew/deploy" },
          base: { ref: "main" },
          source: { branch: { name: "opscrew/deploy" } },
          destination: { branch: { name: "main" } },
          ...text,
        };
        const repo = {
          ...{ id: "1", name: "shop", webUrl: "https://git.example/shop" },
          project: { id: "1", name: "Shop" },
        };
        const list = platform.id === "azure-devops" || platform.id === "bitbucket";
        const { client } = platform.createConnector({
          token: "the-token",
          host: platform.defaultHost,
          remote,
          fetch: async (url) => {
            const one = { ...pull, repository: repo };
            const many = list ? { value: [one], values: [one] } : [one];
            if (/\/7(\?|$)/.test(String(url))) return new Response(JSON.stringify(one));
            return new Response(
              JSON.stringify(/pull|merge_requests/.test(String(url)) ? many : repo),
            );
          },
        });
        return client?.findOpenChangeRequest(remote, "opscrew/deploy", "main");
      };
      const whole = "What changes\n".repeat(200);
      expect(await find({ body: whole, description: whole }), platform.id).toMatchObject({
        number: 7,
        body: whole,
      });
      expect((await find({ body: null, description: null }))?.body, platform.id).toBe("");
      if (platform.id === "azure-devops") continue; // It leaves an empty one out.
      expect(await find({}), platform.id).not.toHaveProperty("body");
    }
  });

  it("throws INVALID_INPUT for unknown platform or CI/CD provider ids", () => {
    expect(() => gitPlatform("unknown")).toThrow(/does not support the git platform "unknown"/);
    expect(() => gitPlatformByCicdProvider("unknown-ci")).toThrow(
      /does not recognise the CI\/CD provider "unknown-ci"/,
    );
  });
});

/** Feature 102: what publishing needs of a platform, as each one's API spells it. */
const PUBLISHING = {
  github: {
    base: "https://api.github.com",
    own: "POST /user/repos",
    org: "POST /orgs/acme/repos",
    repo: "/repos/acme/shop",
    created: {
      full_name: "acme/shop",
      private: true,
      default_branch: "main",
      html_url: "https://github.com/acme/shop",
    },
    body: { name: "shop", private: true, auto_init: false },
    taken: {
      status: 422,
      body: {
        message: "Repository creation failed.",
        errors: [{ message: "name already exists on this account" }],
      },
    },
    takenText: /name already exists on this account/,
    scope: /repo scope/,
    states: [
      [{ "/repos/acme/shop": { status: 404, body: {} } }, undefined],
      [
        {
          "/repos/acme/shop": { body: {} },
          "/repos/acme/shop/commits": {
            status: 409,
            body: { message: "Git Repository is empty." },
          },
        },
        true,
      ],
      [{ "/repos/acme/shop": { body: {} }, "/repos/acme/shop/commits": { body: [{}] } }, false],
    ],
  },
  gitlab: {
    base: "https://gitlab.com/api/v4",
    own: "POST /projects",
    org: "POST /projects",
    repo: "/projects/acme%2Fshop",
    created: {
      id: 7,
      path_with_namespace: "acme/shop",
      visibility: "private",
      default_branch: null,
      web_url: "https://gitlab.com/acme/shop",
    },
    body: {
      name: "shop",
      path: "shop",
      visibility: "private",
      initialize_with_readme: false,
    },
    orgBody: { namespace_id: 42 },
    taken: { status: 400, body: { message: { path: ["has already been taken"] } } },
    takenText: /already taken/,
    scope: /api scope/,
    states: undefined,
  },
  ...Object.fromEntries(
    (
      [
        ["forgejo", "codeberg.org"],
        ["gitea", "gitea.com"],
      ] as const
    ).map(([id, host]) => [
      id,
      {
        base: `https://${host}/api/v1`,
        own: "POST /user/repos",
        org: "POST /orgs/acme/repos",
        repo: "/repos/acme/shop",
        created: {
          id: 7,
          full_name: "acme/shop",
          private: true,
          default_branch: "main",
          html_url: `https://${host}/acme/shop`,
        },
        body: { name: "shop", private: true, auto_init: false },
        taken: {
          status: 409,
          body: { message: "The repository with the same name already exists." },
        },
        takenText: /already taken/,
        scope: /write:user and write:repository/,
        states: undefined,
      },
    ]),
  ),
} as const;

describe("publishing to a git platform (feature 102)", () => {
  const clientOf = (id: string, routes: Parameters<typeof fakeFetch>[0]) => {
    const spec = PUBLISHING[id as keyof typeof PUBLISHING];
    const platform = gitPlatform(id);
    const token = fakeSecret("generic-password", id);
    const { fetch, calls } = fakeFetch(routes, { base: spec.base });
    const { client } = platform.createConnector({ token, host: platform.defaultHost, fetch });
    if (client?.createRepository === undefined || client.repositoryIsEmpty === undefined) {
      throw new Error(`${id} can't be published to`);
    }
    const create = client.createRepository.bind(client);
    const isEmpty = client.repositoryIsEmpty.bind(client);
    return { spec, create, isEmpty, calls, token, host: platform.defaultHost };
  };

  it("has both operations on the four platforms, and neither on the others", () => {
    for (const platform of GIT_PLATFORMS) {
      const { client } = platform.createConnector({
        token: "x",
        fetch: async () => new Response(),
      });
      const both = platform.id in PUBLISHING;
      expect(client?.createRepository !== undefined, platform.id).toBe(both);
      expect(client?.repositoryIsEmpty !== undefined, platform.id).toBe(both);
    }
  });

  it.each(Object.keys(PUBLISHING))("%s: creates a private, empty repository", async (id) => {
    const { spec, create, calls } = clientOf(id, {
      [PUBLISHING[id as keyof typeof PUBLISHING].own]: {
        status: 201,
        body: PUBLISHING[id as keyof typeof PUBLISHING].created,
      },
      [PUBLISHING[id as keyof typeof PUBLISHING].org]: {
        status: 201,
        body: PUBLISHING[id as keyof typeof PUBLISHING].created,
      },
      "GET /namespaces/acme": { body: { id: 42 } },
    });
    expect(await create({ name: "shop" })).toMatchObject({
      fullPath: "acme/shop",
      visibility: "private",
      private: true,
    });
    expect(calls.map((call) => [`${call.method} ${call.path}`, call.body])).toEqual([
      [spec.own, spec.body],
    ]);
    await create({ owner: "acme", name: "shop" });
    const last = calls.at(-1);
    expect(`${last?.method} ${last?.path}`).toBe(spec.org);
    expect(last?.body).toEqual({ ...spec.body, ...("orgBody" in spec ? spec.orgBody : {}) });
  });

  it.each(Object.keys(PUBLISHING))("%s: says plainly why it created nothing", async (id) => {
    const { own, taken, takenText, scope } = PUBLISHING[id as keyof typeof PUBLISHING];
    const refused = clientOf(id, { [own]: [taken, { status: 403, body: { message: "no" } }] });
    await expect(refused.create({ name: "shop" })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(takenText),
      hint: expect.stringContaining("--name"),
    });
    const error = await refused.create({ name: "shop" }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "CREDENTIALS_INVALID",
      hint: expect.stringMatching(scope),
    });
    expect(JSON.stringify(error)).not.toContain(refused.token);
  });

  it.each(Object.keys(PUBLISHING))("%s: tells absent, empty and used apart", async (id) => {
    const { states, repo, created } = PUBLISHING[id as keyof typeof PUBLISHING];
    const field = id === "gitlab" ? "empty_repo" : "empty";
    const cases = states ?? [
      [{ [repo]: { status: 404, body: {} } }, undefined],
      [{ [repo]: { body: { ...created, [field]: true } } }, true],
      [{ [repo]: { body: { ...created, [field]: false } } }, false],
      [{ [repo]: { body: created } }, false],
    ];
    for (const [routes, expected] of cases) {
      const { isEmpty, host } = clientOf(id, routes as Parameters<typeof fakeFetch>[0]);
      const remote = { host, owner: "acme", repo: "shop", fullPath: "acme/shop" };
      expect(await isEmpty(remote)).toBe(expected);
    }
  });

  it("names a missing group or organisation", async () => {
    const gitlab = clientOf("gitlab", { "/namespaces/acme": { status: 404, body: {} } });
    await expect(gitlab.create({ owner: "acme", name: "shop" })).rejects.toThrow(/no group acme/);
    const gitea = clientOf("gitea", { "/orgs/acme/repos": { status: 404, body: {} } });
    await expect(gitea.create({ owner: "acme", name: "shop" })).rejects.toThrow(
      /no organisation acme/,
    );
  });
});
