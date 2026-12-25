import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { OpsCrewError } from "@opscrew/core";
import { renderDeployment } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  type Requirements,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { recordOwnServerAnswers } from "../interview";
import type { OwnServerFacts } from "../providers";
import { setupGitPlatform } from "../provision/git-platform";
import { deploymentRenderContext } from "../provision/render";
import { runProvision } from "../provision/run";
import { requirePlanRemote } from "../shared/git-platform";
import {
  createTestPhaseDeps,
  euCatalog,
  makeRequirements,
  nextPostgresFacts,
  ScriptedRunner,
  staticSpaFacts,
  type TestPhaseDeps,
} from "../testing";
import { previewDesignOptions, runDesign } from "./run";

const DEPLOY_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly opscrew-test";
const FACTS: OwnServerFacts = {
  arch: "amd64",
  vcpus: 4,
  memoryGb: 8,
  diskFreeGb: 120,
  os: "Ubuntu 24.04",
};

/** Git whose `origin` is `origin` (none when undefined); every other command fails. */
const gitAt = (origin: string | undefined) =>
  new ScriptedRunner((_command, args) => {
    if (args.includes("--is-inside-work-tree")) {
      return { exitCode: 0, stdout: "true\n", stderr: "" };
    }
    return args.includes("get-url") && origin !== undefined
      ? { exitCode: 0, stdout: `${origin}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "" };
  });

interface Project {
  requirements?: Partial<Requirements>;
  env?: Record<string, string>;
  facts?: ReturnType<typeof staticSpaFacts>;
}

async function project(origin: string | undefined, options: Project = {}): Promise<TestPhaseDeps> {
  const deps = await createTestPhaseDeps({
    runner: gitAt(origin),
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  await writeArtifact("architecture", deps.paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T10:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: options.facts ?? staticSpaFacts(),
    summary: "A test app.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact(
    "requirements",
    deps.paths.files.requirements,
    makeRequirements(options.requirements),
  );
  return deps;
}

/** The same project later, with `origin` and `env`. */
const later = (
  deps: TestPhaseDeps,
  origin: string | undefined,
  env: Record<string, string> = {},
  environment?: string,
) =>
  createTestPhaseDeps({
    root: deps.paths.root,
    runner: gitAt(origin),
    env,
    ...(environment === undefined ? {} : { environment }),
  });

const design = (deps: TestPhaseDeps, setFlags?: string[]) =>
  runDesign(deps, { catalog: euCatalog(), ...(setFlags === undefined ? {} : { setFlags }) });

const warningsOf = (deps: TestPhaseDeps) =>
  deps.reporter.lines.filter((line) => line.level === "warn").map((line) => line.message);

async function refusal(promise: Promise<unknown>): Promise<OpsCrewError> {
  return promise.then(
    () => {
      throw new Error("It was not refused.");
    },
    (error: unknown) => error as OpsCrewError,
  );
}

/** What provision checks and renders for `plan`, read back from plan.yaml. */
async function provisionAccepts(deps: TestPhaseDeps): Promise<DeployPlan> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const { remote } = await requirePlanRemote(deps, plan);
  const context = await deploymentRenderContext(deps, {
    plan,
    requirements: undefined,
    github: { owner: remote.owner, repo: remote.repo },
    deployPublicKey: DEPLOY_KEY,
    cloudflare: undefined,
    server: { ipv4: "203.0.113.10" },
  });
  const paths = renderDeployment(plan, context).map((file) => file.path);
  expect(paths).toContain(plan.cicd.workflowPath);
  // Past the platform, the remote, the instance and Azure's pool: only the token is missing.
  const stop = await refusal(setupGitPlatform(deps, plan, { client: null }));
  expect(stop).toMatchObject({ code: "CREDENTIALS_MISSING" });
  return plan;
}

describe("a new plan takes the repository's own Git host (#594)", () => {
  it.each([
    [
      "GitLab",
      "git@gitlab.com:acme/shop.git",
      {},
      [],
      { provider: "gitlab-ci", registry: "gitlab-registry", workflowPath: ".gitlab-ci.yml" },
    ],
    [
      "a self-managed GitLab",
      "https://git.example.com/acme/shop.git",
      { GITLAB_HOST: "git.example.com" },
      [],
      {
        provider: "gitlab-ci",
        registry: "gitlab-registry",
        workflowPath: ".gitlab-ci.yml",
        host: "git.example.com",
      },
    ],
    [
      "Codeberg",
      "https://codeberg.org/acme/shop.git",
      {},
      [],
      {
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
      },
    ],
    [
      "a self-hosted Forgejo",
      "git@git.example.com:acme/shop.git",
      { FORGEJO_HOST: "git.example.com:3000" },
      [],
      {
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
        host: "git.example.com:3000",
      },
    ],
    [
      "Gitea",
      "https://gitea.com/acme/shop.git",
      {},
      [],
      {
        provider: "gitea-actions",
        registry: "gitea-registry",
        workflowPath: ".gitea/workflows/opscrew-deploy.yml",
      },
    ],
    [
      "a self-hosted Gitea",
      "https://git.example.com/acme/shop.git",
      { GITEA_HOST: "https://git.example.com/" },
      [],
      {
        provider: "gitea-actions",
        registry: "gitea-registry",
        workflowPath: ".gitea/workflows/opscrew-deploy.yml",
        host: "git.example.com",
      },
    ],
    [
      "Azure DevOps Services",
      "https://dev.azure.com/acme/Shop/_git/web",
      {},
      ["cicd.registryHost=acmeshop.azurecr.io"],
      {
        provider: "azure-pipelines",
        registry: "acr",
        registryHost: "acmeshop.azurecr.io",
        workflowPath: ".azure-pipelines/opscrew-deploy.yml",
      },
    ],
    [
      "Azure DevOps Server",
      "https://tfs.example.com/DefaultCollection/Shop/_git/web",
      { AZURE_DEVOPS_HOST: "tfs.example.com" },
      ["cicd.registryHost=ghcr.io/acme", "cicd.pool=Linux-Docker"],
      {
        provider: "azure-pipelines",
        registry: "ghcr",
        registryHost: "ghcr.io/acme",
        pool: "Linux-Docker",
        workflowPath: ".azure-pipelines/opscrew-deploy.yml",
        host: "tfs.example.com",
      },
    ],
    [
      "Bitbucket",
      "git@bitbucket.org:acme/shop.git",
      {},
      [],
      {
        provider: "bitbucket-pipelines",
        registry: "bitbucket-packages",
        workflowPath: "bitbucket-pipelines.yml",
      },
    ],
    [
      "Bitbucket with Docker Hub",
      "git@bitbucket.org:acme/shop.git",
      {},
      ["cicd.registryHost=docker.io/acme"],
      {
        provider: "bitbucket-pipelines",
        registry: "docker-hub",
        registryHost: "docker.io/acme",
        workflowPath: "bitbucket-pipelines.yml",
      },
    ],
  ] as const)(
    "on %s, provision accepts the plan as design wrote it",
    async (_name, origin, env, set, cicd) => {
      const deps = await project(origin, { env: { ...env } });
      const { plan } = await design(deps, [...set]);
      const rest = {
        branch: "main",
        deployTags: { enabled: false, release: false },
        imageRetention: { enabled: true, keep: 10 },
      };
      expect(plan.cicd).toEqual({ ...cicd, ...rest });
      expect(plan.supplyChain.sign).toBe(false);
      expect((await provisionAccepts(deps)).cicd).toEqual(plan.cicd);
      // Nothing about the instance is left to say, and a later design changes nothing.
      expect(warningsOf(deps).join("\n")).not.toMatch(/_HOST|--set cicd\.provider/);
      const bytes = await readFile(deps.paths.files.plan, "utf8");
      await design(await later(deps, origin, { ...env }));
      expect(await readFile(deps.paths.files.plan, "utf8")).toBe(bytes);
    },
  );

  it("writes the same bytes and says the same on GitHub, without git and without an origin", async () => {
    const written: { bytes: string; said: string[] }[] = [];
    for (const origin of [undefined, "", "https://github.com/acme/shop.git", "/srv/git/shop.git"]) {
      const deps = await project(origin, {
        requirements: { signImages: true, deployTags: "tag" },
      });
      const { plan } = await design(deps);
      expect(plan.cicd).toMatchObject({ provider: "github-actions", registry: "ghcr" });
      expect(plan.supplyChain.sign).toBe(true);
      written.push({
        bytes: await readFile(deps.paths.files.plan, "utf8"),
        said: warningsOf(deps),
      });
    }
    for (const each of written) expect(each).toEqual(written[0]);
  });

  it("leaves signing and deploy tags out where the host can't have them, and says why", async () => {
    const deps = await project("https://codeberg.org/acme/shop.git", {
      requirements: { signImages: true, deployTags: "tag-and-release" },
    });
    const { plan, warnings } = await design(deps);
    expect(plan.supplyChain.sign).toBe(false);
    expect(plan.cicd.deployTags).toEqual({ enabled: false, release: false });
    expect(warnings).toContain(
      "Left out of the plan: signing images and tagging deploys. OpsCrew does that only for a repository on GitHub so far, and this one is on Forgejo.",
    );
  });

  it("gives a new environment origin's host when prod's plan still names GitHub", async () => {
    const prod = await project("https://github.com/acme/shop.git");
    await design(prod);
    const staging = await later(prod, "https://gitlab.com/acme/shop.git", {}, "staging");
    const { plan } = await design(staging);
    expect(plan.cicd).toMatchObject({
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: ".gitlab/opscrew-deploy-staging.yml",
    });
    await provisionAccepts(staging);
  });

  it("refuses a second environment on Bitbucket before it writes anything", async () => {
    const prod = await project("git@bitbucket.org:acme/shop.git");
    await design(prod);
    const staging = await later(prod, "git@bitbucket.org:acme/shop.git", {}, "staging");
    const error = await refusal(design(staging));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("OpsCrew can't plan this on Bitbucket");
    expect(error.message).toContain("Nothing was written.");
    expect(existsSync(staging.paths.files.plan)).toBe(false);
  });
});

describe("what only the user knows (#594)", () => {
  it("asks for Azure DevOps' registry before it writes anything, naming the field and the guide", async () => {
    const deps = await project("https://dev.azure.com/acme/Shop/_git/web");
    const error = await refusal(design(deps));
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error.message).toContain("cicd.registryHost");
    expect(error.message).toContain("Nothing was written.");
    expect(error.hint).toContain("opscrew design --set cicd.registryHost=<name>.azurecr.io");
    expect(error.hint).toContain("guide on Azure DevOps");
    expect(existsSync(deps.paths.files.plan)).toBe(false);
    // The read-only preview says it with the options.
    const preview = await previewDesignOptions(deps, { catalog: euCatalog() });
    expect(preview.options.length).toBeGreaterThan(0);
    expect(preview.warnings.some((text) => text.includes("cicd.registryHost"))).toBe(true);
  });

  it("asks for an Azure DevOps Server's agent pool in the same message", async () => {
    const deps = await project("https://tfs.example.com/DefaultCollection/Shop/_git/web", {
      env: { AZURE_DEVOPS_HOST: "tfs.example.com" },
    });
    const error = await refusal(design(deps));
    expect(error.hint).toContain(
      "opscrew design --set cicd.registryHost=<name>.azurecr.io --set cicd.pool=<pool>",
    );
  });

  it("names the shape of a registry it can't use", async () => {
    const deps = await project("https://dev.azure.com/acme/Shop/_git/web");
    const error = await refusal(design(deps, ["cicd.registryHost=registry.example.com"]));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("must be <name>.azurecr.io");
    expect(existsSync(deps.paths.files.plan)).toBe(false);
  });

  it("changes the registry of a plan that exists, and refuses fields it doesn't take", async () => {
    const origin = "https://dev.azure.com/acme/Shop/_git/web";
    const deps = await project(origin);
    await design(deps, ["cicd.registryHost=acmeshop.azurecr.io"]);
    const again = await design(await later(deps, origin), ["cicd.registryHost=ghcr.io/acme"]);
    expect(again.plan.cicd).toMatchObject({ registry: "ghcr", registryHost: "ghcr.io/acme" });
    for (const flag of ["cicd.host=git.example.com", "cicd.pool", "cicd.branch=main"]) {
      expect(await refusal(design(deps, [flag]))).toMatchObject({ code: "INVALID_INPUT" });
    }
    const github = await project("https://github.com/acme/shop.git");
    expect(await refusal(design(github, ["cicd.pool=mine"]))).toMatchObject({
      code: "INVALID_INPUT",
    });
  });
});

describe("a self-managed instance nothing on this computer names (#594, GHSA-f4v5)", () => {
  it("says once which variable to set, and leaves the token unused", async () => {
    const token = "a-token-for-gitlab-com-only";
    const deps = await project("https://gitlab.example.com/acme/shop.git", {
      env: { GITLAB_TOKEN: token },
    });
    const { plan, warnings } = await design(deps);
    expect(plan.cicd).toMatchObject({ provider: "gitlab-ci", host: "gitlab.example.com" });
    const said = warnings.filter((text) => text.includes("GITLAB_HOST"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("GITLAB_HOST=gitlab.example.com");
    // cicd.host in the plan never makes the instance trusted: provision refuses to use the token.
    const stop = await refusal(
      setupGitPlatform(deps, await readArtifact("plan", deps.paths.files.plan)),
    );
    expect(stop).toMatchObject({ code: "CREDENTIALS_MISSING" });
    expect(stop.message).toContain("nothing says that it is for gitlab.example.com");
  });

  it("doesn't guess a host nothing recognises: GitHub's plan as before, and the variables once", async () => {
    const deps = await project("https://me:pass@code.example.com/acme/shop.git");
    const { plan, warnings } = await design(deps);
    expect(plan.cicd).toMatchObject({ provider: "github-actions", registry: "ghcr" });
    const said = warnings.filter((text) => text.includes("code.example.com"));
    expect(said).toHaveLength(1);
    for (const name of ["GITLAB_HOST", "FORGEJO_HOST", "GITEA_HOST"]) {
      expect(said[0]).toContain(name);
    }
    expect(said[0]).not.toContain("pass@");
    // Named, the same plan is one step from right.
    const named = await later(deps, "https://code.example.com/acme/shop.git", {
      GITEA_HOST: "code.example.com",
    });
    const fixed = await design(named, ["cicd.provider=gitea-actions"]);
    expect(fixed.plan.cicd).toMatchObject({ provider: "gitea-actions", host: "code.example.com" });
    await provisionAccepts(named);
  });
});

describe("a plan that exists keeps its host (#594)", () => {
  const STEP = "opscrew design --set cicd.provider=gitlab-ci";

  it("says at design and at provision how to follow origin, in one step that works", async () => {
    const deps = await project("https://github.com/acme/shop.git", {
      requirements: { signImages: true, deployTags: "tag" },
    });
    await design(deps);
    const bytes = await readFile(deps.paths.files.plan, "utf8");
    const moved = await later(deps, "https://gitlab.com/acme/shop.git");
    const kept = await design(moved);
    expect(kept.plan.cicd.provider).toBe("github-actions");
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(bytes);
    expect(kept.warnings.filter((text) => text.includes(STEP))).toHaveLength(1);

    const stop = await refusal(runProvision(moved, { planOnly: true }));
    expect(stop).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The plan targets GitHub (github-actions), but origin points to GitLab (gitlab.com/acme/shop).",
    });
    expect(stop.hint).toContain(STEP);

    const fixed = await design(moved, ["cicd.provider=gitlab-ci"]);
    expect(fixed.plan.cicd).toMatchObject({
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      workflowPath: ".gitlab-ci.yml",
      deployTags: { enabled: false, release: false },
    });
    expect(fixed.plan.supplyChain.sign).toBe(false);
    expect(fixed.plan.createdAt).toBe(kept.plan.createdAt);
    await provisionAccepts(moved);
  });

  it("only follows origin: another provider than its host's is refused", async () => {
    const deps = await project("https://gitlab.com/acme/shop.git");
    const error = await refusal(design(deps, ["cicd.provider=forgejo-actions"]));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("GitLab");
    expect(error.hint).toContain("cicd.provider=gitlab-ci");
  });

  it("goes back to GitHub too, without the other host's fields", async () => {
    const deps = await project("https://dev.azure.com/acme/Shop/_git/web");
    await design(deps, ["cicd.registryHost=acmeshop.azurecr.io"]);
    const moved = await later(deps, "https://github.com/acme/shop.git");
    const { plan } = await design(moved, ["cicd.provider=github-actions"]);
    expect(plan.cicd).toEqual({
      provider: "github-actions",
      registry: "ghcr",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      deployTags: { enabled: false, release: false },
      imageRetention: { enabled: true, keep: 10 },
    });
  });
});

describe("what the host can't do is refused at design (#594)", () => {
  it.each([
    "portainer",
    "aws",
    "azure",
    "gcp",
    "cloudflare-workers",
    "github-pages",
    "hosting",
  ] as const)(
    "refuses %s off GitHub with the reason, in the preview and in design",
    async (provider) => {
      const deps = await project("https://gitlab.com/acme/shop.git", {
        requirements: { provider, region: undefined },
      });
      for (const run of [
        () => design(deps),
        () => previewDesignOptions(deps, { catalog: euCatalog() }),
      ]) {
        const error = await refusal(run());
        expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
        expect(error.message).toContain("GitLab");
        expect(error.message).toContain("Nothing was written.");
        expect(error.hint).toContain("opscrew interview");
      }
      expect(existsSync(deps.paths.files.plan)).toBe(false);
    },
  );

  it("refuses encryption at rest off GitHub, with a step that works there", async () => {
    const deps = await project("https://gitlab.com/acme/shop.git", {
      requirements: { encryptData: true },
      facts: nextPostgresFacts(),
    });
    const error = await refusal(design(deps));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("requires GitHub Actions");
    expect(error.hint).toContain("--no-encrypt-data");
    expect(error.hint).not.toContain("Switch `cicd.provider`");
    expect(await refusal(previewDesignOptions(deps, { catalog: euCatalog() }))).toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it("behind a Cloudflare Tunnel, deploys on the server with GitLab and is refused with Azure and Bitbucket", async () => {
    const own = async (origin: string) => {
      const deps = await project(origin, {
        requirements: {
          provider: "own",
          region: undefined,
          dnsProvider: "cloudflare",
          domain: "example.com",
        },
      });
      await recordOwnServerAnswers(deps.paths, {
        host: "203.0.113.10",
        port: 22,
        user: "deploy",
        agent: true,
        reachable: true,
        serve: "tunnel",
      });
      return deps;
    };
    const gitlab = await own("https://gitlab.com/acme/shop.git");
    const { plan } = await runDesign(gitlab, { ownServer: { facts: FACTS } });
    expect(plan.target).toMatchObject({ access: "tunnel" });
    expect(plan.environment?.runner).toBe("server");
    expect(DeployPlanSchema.safeParse(plan).success).toBe(true);
    expect(
      warningsOf(gitlab).filter((text) => text.includes("environment.runner: server")),
    ).toHaveLength(1);

    for (const [origin, set] of [
      ["https://dev.azure.com/acme/Shop/_git/web", ["cicd.registryHost=ghcr.io/acme"]],
      ["git@bitbucket.org:acme/shop.git", []],
    ] as const) {
      const deps = await own(origin);
      const error = await refusal(
        runDesign(deps, { ownServer: { facts: FACTS }, setFlags: [...set] }),
      );
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
      expect(error.message).toContain("the tunnel doesn't open to it");
      expect(error.hint).toContain("opscrew interview");
      expect(existsSync(deps.paths.files.plan)).toBe(false);
    }
  });

  it("runs on this computer from any host, building the image here", async () => {
    const deps = await project("https://gitlab.com/acme/shop.git", {
      requirements: { provider: "localhost", region: undefined },
      facts: nextPostgresFacts(),
    });
    const { plan, warnings } = await runDesign(deps, {
      localhost: { arch: "x64", portFree: async () => true },
    });
    expect(plan.target).toMatchObject({ provider: "localhost", image: "local-build" });
    expect(warnings.join("\n")).not.toContain("cicd.provider");
    // The local runner deploys only an image GitHub Actions built.
    const local = await later(deps, "https://gitlab.com/acme/shop.git", {}, "local");
    const error = await refusal(
      runDesign(local, {
        environment: { deploySource: { from: "main" }, runner: "local" },
        localhost: { arch: "x64", portFree: async () => true },
      }),
    );
    expect(error.message).toContain("can't run on this computer yet");
    expect(existsSync(local.paths.files.plan)).toBe(false);
  });
});
