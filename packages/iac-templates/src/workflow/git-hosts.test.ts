// Feature 119: what OpsCrew's pipeline is like on each Git host, in one table.
import { GIT_PLATFORMS } from "@opscrew/git-platforms";
import {
  CICD_PROVIDERS,
  type CicdProvider,
  type DeployPlan,
  DeployPlanSchema,
} from "@opscrew/plan-schema";
import { describe, expect, it, vi } from "vitest";
import { testContext, testPlan } from "../__fixtures__/plans";
import type { RuntimeContext } from "../runtime";
import type { RenderedFile } from "../types";
import { forgeHosts, onForge } from "./forgejo-gitea";
import { PIPELINE_FACTS } from "./git-host-facts";
import { type GitHubRenderers, PIPELINES } from "./git-hosts";
import { renderWorkflowFiles } from "./index";

const CICD: Record<CicdProvider, Partial<DeployPlan["cicd"]>> = {
  "github-actions": { registry: "ghcr" },
  "gitlab-ci": { registry: "gitlab-registry" },
  "forgejo-actions": { registry: "forgejo-registry" },
  "gitea-actions": { registry: "gitea-registry" },
  "azure-pipelines": { registry: "acr", registryHost: "acmeshop.azurecr.io" },
  "bitbucket-pipelines": { registry: "bitbucket-packages" },
};

function planOn(
  provider: CicdProvider,
  cicd: Partial<DeployPlan["cicd"]> = {},
  key?: string,
): DeployPlan {
  const base = testPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    cicd: { provider, branch: "main", ...CICD[provider] },
  });
  // Also what the schema would refuse, such as Azure Pipelines without a registry.
  return {
    ...plan,
    app: { ...plan.app, ...(key === undefined ? {} : { key }) },
    cicd: { ...plan.cicd, ...cicd },
  };
}

const context = (): RuntimeContext => ({
  ...testContext(),
  pinnedTarget: { host: "198.51.100.10", knownHosts: "198.51.100.10 ssh-ed25519 AAAATestKey" },
});

const never: GitHubRenderers = {
  deploy: () => {
    throw new Error("not GitHub's");
  },
  inline: () => {
    throw new Error("not GitHub's");
  },
};

describe("PIPELINES", () => {
  it("has a row for each value of cicd.provider, and each is a platform's", () => {
    expect(Object.keys(PIPELINES).sort()).toEqual([...CICD_PROVIDERS].sort());
    expect(GIT_PLATFORMS.map((platform) => platform.cicdProvider).sort()).toEqual(
      [...CICD_PROVIDERS].sort(),
    );
  });

  it("renders the pipelines that aren't GitHub's by themselves", () => {
    for (const provider of ["gitlab-ci", "azure-pipelines", "bitbucket-pipelines"] as const) {
      const plan = planOn(provider);
      const ctx = context();
      expect(PIPELINES[provider].render(plan, ctx, never), provider).toEqual(
        renderWorkflowFiles(plan, ctx),
      );
    }
  });

  it("adapts a server's workflow in one file for Forgejo and Gitea, and leaves GitHub's as it is", () => {
    const file: RenderedFile = {
      path: ".github/workflows/opscrew-deploy.yml",
      kind: "workflow",
      content: "# image: ghcr.io/acme/shop\n",
    };
    const github = { deploy: vi.fn(() => [file, file] as never), inline: vi.fn(() => file) };
    const ctx = context();
    for (const [provider, host] of [
      ["forgejo-actions", "codeberg.org"],
      ["gitea-actions", "gitea.com"],
    ] as const) {
      const plan = planOn(provider);
      const files = PIPELINES[provider].render(plan, ctx, github);
      expect(files).toHaveLength(1);
      expect(files[0].content).toBe(`# image: ${host}/acme/shop\n`);
      expect(github.inline).toHaveBeenLastCalledWith(plan, ctx);
    }
    expect(github.deploy).not.toHaveBeenCalled();
    const plan = planOn("github-actions");
    expect(PIPELINES["github-actions"].render(plan, ctx, github)).toEqual([file, file]);
    expect(github.deploy).toHaveBeenCalledWith(plan, ctx);
  });

  it("names the app's image, with placeholders for what isn't known of the repository", () => {
    const git = { owner: "Acme", repo: "Shop_Web" };
    const cases: [
      CicdProvider,
      Partial<DeployPlan["cicd"]>,
      known: string,
      further: string,
      unknown: string,
    ][] = [
      [
        "github-actions",
        {},
        "ghcr.io/acme/shop_web",
        "ghcr.io/acme/shop_web/docs",
        "ghcr.io/<owner>/<repo>",
      ],
      [
        "gitlab-ci",
        {},
        "registry.gitlab.com/acme/shop_web",
        "registry.gitlab.com/acme/shop_web/docs",
        "registry.gitlab.com/<owner>/<repo>",
      ],
      [
        "gitlab-ci",
        { host: "https://GitLab.example.com:8443/" },
        "registry.gitlab.example.com/acme/shop_web",
        "registry.gitlab.example.com/acme/shop_web/docs",
        "registry.gitlab.example.com/<owner>/<repo>",
      ],
      [
        "gitlab-ci",
        { host: "gitlab.example.com", registryHost: " https://registry.example.com:5050/ " },
        "registry.example.com:5050/acme/shop_web",
        "registry.example.com:5050/acme/shop_web/docs",
        "registry.example.com:5050/<owner>/<repo>",
      ],
      [
        "forgejo-actions",
        {},
        "codeberg.org/acme/shop_web",
        "codeberg.org/acme/shop_web/docs",
        "codeberg.org/<owner>/<repo>",
      ],
      [
        "forgejo-actions",
        { host: "git.example.com:3000", registryHost: "https://Images.example.com/" },
        "images.example.com/acme/shop_web",
        "images.example.com/acme/shop_web/docs",
        "images.example.com/<owner>/<repo>",
      ],
      [
        "gitea-actions",
        {},
        "gitea.com/acme/shop_web",
        "gitea.com/acme/shop_web/docs",
        "gitea.com/<owner>/<repo>",
      ],
      [
        "gitea-actions",
        { host: "git.example.com:3000" },
        "git.example.com:3000/acme/shop_web",
        "git.example.com:3000/acme/shop_web/docs",
        "git.example.com:3000/<owner>/<repo>",
      ],
      [
        "azure-pipelines",
        {},
        "acmeshop.azurecr.io/shop-web",
        "acmeshop.azurecr.io/shop-web-docs",
        // The app's name stands for the repository's: it is all the image's name holds.
        "acmeshop.azurecr.io/shop",
      ],
      [
        "azure-pipelines",
        { registry: "ghcr", registryHost: undefined },
        "ghcr.io/acme/shop_web",
        "ghcr.io/acme/shop_web/docs",
        "ghcr.io/<owner>/<repo>",
      ],
      [
        "bitbucket-pipelines",
        {},
        "crg.apkg.io/acme/shop_web",
        "crg.apkg.io/acme/shop_web/docs",
        "crg.apkg.io/<owner>/<repo>",
      ],
      [
        "bitbucket-pipelines",
        { registry: "docker-hub", registryHost: "docker.io/acme" },
        "docker.io/acme/shop_web",
        "docker.io/acme/shop_web/docs",
        "docker.io/acme/<repo>",
      ],
      [
        "bitbucket-pipelines",
        { registry: "ghcr", registryHost: undefined },
        "ghcr.io/acme/shop_web",
        "ghcr.io/acme/shop_web/docs",
        "ghcr.io/<owner>/<repo>",
      ],
    ];
    for (const [provider, cicd, known, further, unknown] of cases) {
      const { image } = PIPELINES[provider];
      const plan = planOn(provider, cicd);
      const about = `${provider} ${JSON.stringify(cicd)}`;
      expect(image(plan, git), about).toBe(known);
      expect(image(planOn(provider, cicd, "docs"), git), about).toBe(further);
      expect(image(plan), about).toBe(unknown);
      expect(image(plan, {}), about).toBe(unknown);
    }
  });

  it("names the deployment environment, on Bitbucket one of OpsCrew's own", () => {
    for (const provider of CICD_PROVIDERS) {
      expect(PIPELINES[provider].environmentName(planOn(provider)), provider).toBe(
        provider === "bitbucket-pipelines" ? "opscrew-production" : "production",
      );
    }
  });

  it("keeps a preview environment's secrets where its jobs run, and every other's in its environment (#775)", () => {
    const environment = {
      name: "preview",
      deploySource: { from: "main" as const },
      runner: "github" as const,
      previews: { cap: 3, lifetimeDays: 7, domain: "preview.example.com", seed: null },
    };
    const { secretsScope, environmentName } = PIPELINES["gitlab-ci"];
    for (const key of [undefined, "docs"]) {
      const plan = planOn("gitlab-ci", {}, key);
      expect(secretsScope?.(plan)).toBe(environmentName(plan));
      const preview = { ...plan, environment };
      const text = renderWorkflowFiles(preview, context())
        .map(({ content }) => content)
        .join("\n");
      const names = [...text.matchAll(/name: "?(review\/[^"\n]+)/g)].map(([, name = ""]) => name);
      // `preview_up` and `preview_down`. The `*` stands for the number alone.
      expect(names).toHaveLength(2);
      for (const name of names) {
        expect(name.replace("$CI_MERGE_REQUEST_IID", "*")).toBe(secretsScope?.(preview));
      }
    }
    for (const provider of CICD_PROVIDERS.filter((other) => other !== "gitlab-ci")) {
      expect(PIPELINES[provider].secretsScope, provider).toBeUndefined();
    }
  });

  it("says what is true of one host or two", () => {
    const having = (member: keyof (typeof PIPELINES)[CicdProvider]) =>
      CICD_PROVIDERS.filter((provider) => PIPELINES[provider][member] === true);
    expect(having("pinsServerAddress")).toEqual(["bitbucket-pipelines"]);
    expect(having("singleFile")).toEqual(["bitbucket-pipelines"]);
    expect(having("namesInstance")).toEqual(["forgejo-actions", "gitea-actions"]);
    expect(having("secretsByEnvironment")).toEqual([
      "github-actions",
      "gitlab-ci",
      "azure-pipelines",
      "bitbucket-pipelines",
    ]);
    expect(CICD_PROVIDERS.filter((provider) => PIPELINES[provider].formerEnvironment)).toEqual([
      "gitlab-ci",
    ]);
    expect(CICD_PROVIDERS.filter((provider) => PIPELINES[provider].everyEnvironment)).toEqual([
      "gitlab-ci",
    ]);
    expect(CICD_PROVIDERS.map((provider) => PIPELINES[provider].runId)).toEqual([
      "GITHUB_RUN_ID",
      "CI_PIPELINE_ID",
      "GITHUB_RUN_ID",
      "GITHUB_RUN_ID",
      "BUILD_BUILDID",
      "BITBUCKET_BUILD_NUMBER",
    ]);
    expect(CICD_PROVIDERS.filter((provider) => onForge(planOn(provider)))).toEqual(
      having("namesInstance"),
    );
  });

  it("says where a game agent's address and token go, and which command stores a value", () => {
    const place = (provider: CicdProvider) => PIPELINES[provider].valuesPlace(["ADDRESS", "TOKEN"]);
    expect(CICD_PROVIDERS.map(place)).toEqual([
      "the repository's Actions variable ADDRESS and its Actions secret TOKEN",
      "the project's CI/CD variables ADDRESS and TOKEN (masked) on GitLab",
      "the repository's Actions variable ADDRESS and its Actions secret TOKEN",
      "the repository's Actions variable ADDRESS and its Actions secret TOKEN",
      "the variables ADDRESS and TOKEN (secret) of the environment's variable group in Azure Pipelines",
      "the secured variable ADDRESS (the address, a space and the token) of the environment's deployment variables on Bitbucket",
    ]);
    for (const provider of CICD_PROVIDERS) {
      expect(PIPELINES[provider].storeValue(planOn(provider), "RCON"), provider).toBe(
        provider === "azure-pipelines" || provider === "bitbucket-pipelines"
          ? "opscrew provision, which asks for RCON"
          : "opscrew values set RCON",
      );
    }
  });

  it("takes Forgejo's and Gitea's public instance from their platforms", () => {
    expect(forgeHosts(planOn("forgejo-actions"))).toEqual({
      host: "codeberg.org",
      registryHost: "codeberg.org",
    });
    expect(forgeHosts(planOn("gitea-actions"))).toEqual({
      host: "gitea.com",
      registryHost: "gitea.com",
    });
  });

  it("defines Forgejo and Gitea run records only on those hosts", () => {
    expect(CICD_PROVIDERS.filter((p) => PIPELINES[p].forgeRunRecord !== undefined)).toEqual([
      "forgejo-actions",
      "gitea-actions",
    ]);
  });

  it("names the job of the written pipeline that deploys, where its own result counts (#775)", () => {
    const hosts = CICD_PROVIDERS.filter((p) => PIPELINES[p].deployJob !== undefined);
    expect(hosts).toEqual(["gitlab-ci", "forgejo-actions", "gitea-actions", "bitbucket-pipelines"]);
    for (const provider of hosts) {
      const plan = planOn(provider);
      const [pipeline] = renderWorkflowFiles(plan, context());
      const job = PIPELINES[provider].deployJob?.name(plan);
      // GitLab's jobs are keys of the file.
      const lines = (pipeline?.content ?? "")
        .split("\n")
        .map((line) => line.replace(/^ +(- )?/, ""));
      expect(lines.includes(`name: ${job}`) || lines.includes(`${job}:`), provider).toBe(true);
    }
  });

  it("names the jobs that use a preview environment's key, where previews run (#775)", () => {
    const base = planOn("gitlab-ci");
    const plan = {
      ...base,
      environment: {
        name: "preview",
        deploySource: { from: "main" as const },
        runner: "github" as const,
        previews: { cap: 3, lifetimeDays: 7, domain: "preview.example.com", seed: null },
      },
    };
    const [pipeline] = renderWorkflowFiles(plan, context());
    const jobs = PIPELINES["gitlab-ci"].previewJobs?.(plan) ?? [];
    expect(jobs).toHaveLength(2);
    for (const job of jobs) expect(pipeline?.content).toContain(`\n${job}:\n`);
  });

  it("provides manualDeployHint (and manualDeployCommand on GitHub) for every CicdProvider", () => {
    for (const provider of CICD_PROVIDERS) {
      const plan = planOn(provider);
      const hint = PIPELINE_FACTS[provider].manualDeployHint(plan, "deploy/staging");
      expect(hint, provider).toContain("deploy/staging");
      expect(PIPELINES[provider].manualDeployHint(plan, "deploy/staging")).toBe(hint);
    }
    const ghPlan = planOn("github-actions");
    expect(PIPELINE_FACTS["github-actions"].manualDeployCommand?.(ghPlan, "main")).toBe(
      "gh workflow run opscrew-deploy.yml --ref main",
    );
    expect(PIPELINE_FACTS["github-actions"].manualDeployHint(ghPlan, "main")).toContain(
      "`gh workflow run opscrew-deploy.yml --ref main`",
    );
    expect(PIPELINE_FACTS["github-actions"].manualDeployHint(ghPlan, "main")).toContain(
      "Run workflow",
    );
    expect(
      PIPELINE_FACTS["forgejo-actions"].manualDeployHint(planOn("forgejo-actions"), "main"),
    ).toContain("Forgejo Actions (Run workflow)");
    expect(
      PIPELINE_FACTS["gitea-actions"].manualDeployHint(planOn("gitea-actions"), "main"),
    ).toContain("Gitea Actions (Run workflow)");
  });

  it("chooses the renderer from PIPELINES with no fallback to GitHub", () => {
    const bogus = {
      ...planOn("github-actions"),
      cicd: { ...planOn("github-actions").cicd, provider: "unknown-host" as CicdProvider },
    };
    expect(() => renderWorkflowFiles(bogus, context())).toThrow();
  });
});
