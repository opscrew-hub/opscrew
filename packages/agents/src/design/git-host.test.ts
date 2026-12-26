import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import { requirePlanRemote, requirePromotes, requireRootPipeline } from "../shared/git-platform";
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
    [
      "Bitbucket with the user's own runner",
      "git@bitbucket.org:acme/shop.git",
      {},
      ["cicd.runnerLabels=home, shop"],
      {
        provider: "bitbucket-pipelines",
        registry: "bitbucket-packages",
        workflowPath: "bitbucket-pipelines.yml",
        runnerLabels: ["home", "shop"],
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
    const staging = await later(prod, "https://codeberg.org/acme/shop.git", {}, "staging");
    const { plan } = await design(staging);
    expect(plan.cicd).toMatchObject({
      provider: "forgejo-actions",
      registry: "forgejo-registry",
      workflowPath: ".forgejo/workflows/opscrew-deploy-staging.yml",
    });
    await provisionAccepts(staging);
  });

  it("refuses a second environment on Bitbucket before it writes anything", async () => {
    const prod = await project("git@bitbucket.org:acme/shop.git");
    await design(prod);
    const staging = await later(prod, "git@bitbucket.org:acme/shop.git", {}, "staging");
    const error = await refusal(design(staging));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("Bitbucket");
    expect(error.message).toContain("one pipeline file");
    expect(error.hint).not.toContain("interview");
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

  it("names the form of a runner label it can't use, and refuses labels elsewhere", async () => {
    const deps = await project("git@bitbucket.org:acme/shop.git");
    const error = await refusal(design(deps, ["cicd.runnerLabels=home,linux.shell"]));
    expect(error.message).toContain("cicd.runnerLabels can't be linux.shell");
    expect(error.hint).toContain("--set cicd.runnerLabels=<label>,<label>");
    expect(existsSync(deps.paths.files.plan)).toBe(false);
    const github = await project("https://github.com/acme/shop.git");
    expect(await refusal(design(github, ["cicd.runnerLabels=home"]))).toMatchObject({
      code: "INVALID_INPUT",
    });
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

/** The further app `key` of `deps`' repository, with answers and facts of its own. */
async function furtherApp(deps: TestPhaseDeps, key: string, origin: string) {
  await mkdir(join(deps.paths.root, "sites", key), { recursive: true });
  await writeArtifact("app", join(deps.paths.root, "opscrew", "apps", key, "app.yaml"), {
    schemaVersion: 1,
    dir: `sites/${key}`,
  });
  const app = await createTestPhaseDeps({
    root: deps.paths.root,
    runner: gitAt(origin),
    app: key,
  });
  const architecture = await readArtifact("architecture", deps.paths.files.architecture);
  await writeArtifact("architecture", app.paths.files.architecture, {
    ...architecture,
    facts: { ...architecture.facts, name: key, appDir: `sites/${key}` },
  });
  await writeArtifact("requirements", app.paths.files.requirements, makeRequirements());
  return app;
}

describe("GitLab runs only the first app's prod's pipeline file (#594)", () => {
  const GITLAB = "https://gitlab.com/acme/shop.git";
  const MOVE = ["cicd.provider=gitlab-ci"];

  it("stops an environment and a further app until that prod is on GitLab", async () => {
    const prod = await project("https://github.com/acme/shop.git");
    await design(prod);
    const staging = await later(prod, GITLAB, {}, "staging");
    const error = await refusal(design(staging));
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error.message).toContain(".gitlab-ci.yml");
    expect(error.message).toContain("Nothing was written.");
    expect(error.hint).toContain("opscrew design --env prod --set cicd.provider=gitlab-ci");
    expect(existsSync(staging.paths.files.plan)).toBe(false);
    // The read-only preview says it with the options.
    const preview = await previewDesignOptions(staging, { catalog: euCatalog() });
    expect(preview.warnings.some((text) => text.includes(".gitlab-ci.yml"))).toBe(true);

    const docs = await furtherApp(prod, "docs", GITLAB);
    const app = await refusal(design(docs));
    expect(app.hint).toContain("opscrew design --app . --env prod --set cicd.provider=gitlab-ci");
    expect(existsSync(docs.paths.files.plan)).toBe(false);

    await design(await later(prod, GITLAB), MOVE);
    expect((await design(staging)).plan.cicd.workflowPath).toBe(
      ".gitlab/opscrew-deploy-staging.yml",
    );
    expect((await design(docs)).plan.cicd.workflowPath).toBe(".gitlab/opscrew-deploy-docs.yml");
    await provisionAccepts(staging);
  });

  it("moves a staging that exists only after prod", async () => {
    const github = "https://github.com/acme/shop.git";
    const prod = await project(github);
    await design(prod);
    await design(await later(prod, github, {}, "staging"));
    const staging = await later(prod, GITLAB, {}, "staging");
    const bytes = await readFile(staging.paths.files.plan, "utf8");
    expect((await refusal(design(staging, MOVE))).hint).toContain("--env prod --set");
    expect(await readFile(staging.paths.files.plan, "utf8")).toBe(bytes);
    await design(await later(prod, GITLAB), MOVE);
    expect((await design(staging, MOVE)).plan.cicd.provider).toBe("gitlab-ci");
  });

  it("says that it isn't possible yet while prod is on this computer, and to design a prod first without one", async () => {
    const prod = await project(GITLAB, {
      requirements: { provider: "localhost", region: undefined },
    });
    await runDesign(prod, { localhost: { arch: "x64", portFree: async () => true } });
    const docs = await furtherApp(prod, "docs", GITLAB);
    const here = await refusal(design(docs));
    expect(here.message).toContain("isn't possible yet");
    expect(here.message).toContain("this computer");

    const none = await project(GITLAB);
    const staging = await later(none, GITLAB, {}, "staging");
    const first = await refusal(design(staging));
    expect(first.hint).toContain("opscrew design --env prod");
    expect(first.hint).not.toContain("--set");
  });

  it("stops provision too, before it asks for a credential", async () => {
    const prod = await project(GITLAB);
    await design(prod);
    const staging = await later(prod, GITLAB, {}, "staging");
    await design(staging);
    const plan = await readArtifact("plan", prod.paths.files.plan);
    await writeArtifact("plan", prod.paths.files.plan, {
      ...plan,
      cicd: {
        ...plan.cicd,
        provider: "github-actions",
        registry: "ghcr",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
      },
    });
    const stop = await refusal(runProvision(staging, { planOnly: true }));
    expect(stop).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(stop.message).toContain("Nothing was changed.");
    expect(stop.hint).toContain("opscrew design --env prod --set cicd.provider=gitlab-ci");
  });
});

describe("a promoted environment where the pipeline promotes nothing (#594)", () => {
  const GITHUB = "https://github.com/acme/shop.git";
  const GITLAB = "https://gitlab.com/acme/shop.git";
  const STEP = "opscrew env set staging --from main --branch <branch>";

  /** Staging, promoted from prod, both on `origin`'s host. */
  async function promoted(origin: string, deployment: Partial<DeployPlan["deployment"]> = {}) {
    const prod = await project(origin);
    await design(prod);
    const staging = await later(prod, origin, {}, "staging");
    await design(staging);
    const plan = await readArtifact("plan", staging.paths.files.plan);
    await writeArtifact("plan", staging.paths.files.plan, {
      ...plan,
      environment: {
        name: "staging",
        runner: "github",
        deploySource: { from: "promote", source: "prod" },
      },
      deployment: { ...plan.deployment, ...deployment },
    });
    return { prod, staging };
  }

  it("isn't moved there while its plan says that it is promoted", async () => {
    const { prod, staging } = await promoted(GITHUB);
    const bytes = await readFile(staging.paths.files.plan, "utf8");
    await design(await later(prod, GITLAB), ["cicd.provider=gitlab-ci"]);
    const moved = await later(prod, GITLAB, {}, "staging");
    const error = await refusal(design(moved, ["cicd.provider=gitlab-ci"]));
    expect(error.message).toContain("GitLab pipeline promotes no image");
    expect(error.message).toContain("Nothing was written.");
    expect(error.hint).toContain(STEP);
    expect(await readFile(staging.paths.files.plan, "utf8")).toBe(bytes);
  });

  it("stops design and provision before it is deployed, and warns once it is", async () => {
    const { staging } = await promoted(GITLAB);
    const stop = await refusal(design(staging));
    expect(stop.message).toContain("GitLab pipeline promotes no image");
    expect(stop.hint).toContain(STEP);
    const provision = await refusal(runProvision(staging, { planOnly: true }));
    expect(provision).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(provision.message).toContain("GitLab pipeline promotes no image");
    expect(provision.message).toContain("Nothing was changed.");
    expect(provision.hint).toContain(STEP);

    const plan = await readArtifact("plan", staging.paths.files.plan);
    const warning = await requirePromotes(
      staging.paths,
      { ...plan, deployment: { ...plan.deployment, lastApplyAt: "2026-10-12T10:00:00.000Z" } },
      "Nothing was changed.",
    );
    expect(warning).toContain("Every push to main builds and deploys staging");
    expect(warning).toContain(STEP);
  });

  it("changes nothing on GitHub and Forgejo, whose workflows run the source's image", async () => {
    for (const origin of [GITHUB, "https://codeberg.org/acme/shop.git"]) {
      const { staging } = await promoted(origin);
      const { plan } = await design(staging);
      expect(plan.environment?.deploySource).toEqual({ from: "promote", source: "prod" });
    }
  });

  it("says on GitLab that the pipeline waits for prod's merge request until prod is deployed", async () => {
    const WAITS = "starts only after prod's merge request is merged";
    const prod = await project(GITLAB);
    expect((await design(prod)).warnings.join("\n")).not.toContain("merge request");
    const staging = await later(prod, GITLAB, {}, "staging");
    expect((await design(staging)).warnings.join("\n")).toContain(WAITS);
    const plan = await readArtifact("plan", prod.paths.files.plan);
    const at = "2026-10-12T10:00:00.000Z";
    await writeArtifact("plan", prod.paths.files.plan, {
      ...plan,
      deployment: { ...plan.deployment, lastApplyAt: at, firstDeployAt: at },
    });
    // Its first deploy was from GitHub: GitLab's file comes with prod's own merge request.
    const moved = (await design(staging)).warnings.join("\n");
    expect(moved).toContain(WAITS);
    expect(moved).toContain(".gitlab-ci.yml isn't in this checkout");
    await writeFile(join(prod.paths.root, ".gitlab-ci.yml"), "include: []\n");
    expect((await design(staging)).warnings.join("\n")).not.toContain("merge request");
  });

  it("only warns on GitLab about an environment that is already deployed when prod has no pipeline", async () => {
    const local = await project(GITLAB, {
      requirements: { provider: "localhost", region: undefined },
    });
    await runDesign(local, { localhost: { arch: "x64", portFree: async () => true } });
    const github = await project(GITHUB);
    await design(github);
    for (const [prod, says] of [
      [local, "prod is on this computer"],
      [github, "`opscrew design --env prod --set cicd.provider=gitlab-ci`"],
    ] as const) {
      const { paths } = await later(prod, GITLAB, {}, "staging");
      const asks = (deployed: boolean) =>
        requireRootPipeline(paths, { provider: "gitlab-ci", deployed }, "Nothing was changed.");
      const warning = await asks(true);
      expect(warning).toContain(says);
      expect(warning).toContain("only while .gitlab-ci.yml in the repository still includes");
      expect((await refusal(asks(false))).message).toContain("Nothing was changed.");
    }
  });
});

describe("the registry and the instance (#594)", () => {
  it.each([
    ["https://gitlab.com/acme/shop.git", "gitlab-registry"],
    ["https://codeberg.org/acme/shop.git", "forgejo-registry"],
    ["https://gitea.com/acme/shop.git", "gitea-registry"],
  ])("takes only the host's own registry's address for %s", async (origin, registry) => {
    const deps = await project(origin);
    for (const value of ["ghcr.io/acme", "ghcr.io", "docker.io", "acme.azurecr.io", "a.b/c"]) {
      const error = await refusal(design(deps, [`cicd.registryHost=${value}`]));
      expect(error, value).toMatchObject({ code: "INVALID_INPUT" });
      expect(error.message).toContain("cicd.registryHost");
      expect(error.hint).toContain("--set cicd.registryHost=");
    }
    expect(existsSync(deps.paths.files.plan)).toBe(false);
    const { plan } = await design(deps, ["cicd.registryHost=Registry.example.com:5050"]);
    expect(plan.cicd).toMatchObject({ registry, registryHost: "registry.example.com:5050" });
  });

  it.each(["GHCR.io/Acme", "ghcr.io"])(
    "knows %s as GitHub's registry on Azure DevOps",
    async (value) => {
      const deps = await project("https://dev.azure.com/acme/Shop/_git/web");
      const error = await refusal(design(deps, [`cicd.registryHost=${value}`]));
      expect(error.message).toContain("must be ghcr.io/<owner>, in lower case");
      expect(error.hint).toContain("--set cicd.registryHost=");
      expect(error.hint).not.toContain("interview");
    },
  );

  it("leaves the old instance's registry behind when it follows origin to another one", async () => {
    const env = { GITLAB_HOST: "git.example.com" };
    const deps = await project("https://git.example.com/acme/shop.git", { env });
    await design(deps, ["cicd.registryHost=registry.example.com"]);
    const bytes = await readFile(deps.paths.files.plan, "utf8");
    const moved = await later(deps, "https://git.example.net/acme/shop.git", {
      GITLAB_HOST: "git.example.net",
    });
    // Nothing set: the plan keeps its instance, and design says so with the step.
    const kept = await design(moved);
    expect(await readFile(deps.paths.files.plan, "utf8")).toBe(bytes);
    expect(kept.warnings.join("\n")).toContain("git.example.net");
    expect(kept.warnings.join("\n")).toContain("--set cicd.provider=gitlab-ci");
    const followed = await design(moved, ["cicd.provider=gitlab-ci"]);
    expect(followed.plan.cicd.host).toBe("git.example.net");
    expect(followed.plan.cicd.registryHost).toBeUndefined();
    expect(followed.warnings.join("\n")).toContain("cicd.registryHost (registry.example.com)");
  });

  it("names a mistake in the plan before a registry it can't read there", async () => {
    const origin = "https://dev.azure.com/acme/Shop/_git/web";
    const deps = await project(origin);
    await design(deps, ["cicd.registryHost=acmeshop.azurecr.io"]);
    const text = await readFile(deps.paths.files.plan, "utf8");
    await writeFile(deps.paths.files.plan, text.replace(/^infra:/m, "nonsense: 1\ninfra:"));
    const error = await refusal(design(await later(deps, origin)));
    expect(error).toMatchObject({ code: "ARTIFACT_INVALID" });
    expect(error.message).not.toContain("registry of its own");
  });

  it("takes a folder's address for one, not for a host", async () => {
    const deps = await project("file:///srv/git/shop.git");
    expect((await design(deps)).plan.cicd.provider).toBe("github-actions");
    expect(warningsOf(deps).join("\n")).not.toContain("GITLAB_HOST");
  });
});

describe("a plan that goes to this computer and back (#594)", () => {
  it("is GitHub's there, and origin's again on a server", async () => {
    const origin = "https://codeberg.org/acme/shop.git";
    const deps = await project(origin, { facts: nextPostgresFacts() });
    await design(deps);
    const to = async (requirements: Partial<Requirements>) => {
      const next = await later(deps, origin);
      await writeArtifact(
        "requirements",
        next.paths.files.requirements,
        makeRequirements({ answeredAt: "2026-10-12T07:00:00.000Z", ...requirements }),
      );
      return runDesign(next, {
        catalog: euCatalog(),
        localhost: { arch: "x64", portFree: async () => true },
      });
    };
    const here = await to({ provider: "localhost", region: undefined });
    expect(here.plan.target).toMatchObject({ provider: "localhost", image: "local-build" });
    expect(here.plan.cicd).toMatchObject({ provider: "github-actions", registry: "ghcr" });
    const back = await to({});
    expect(back.plan.cicd).toMatchObject({
      provider: "forgejo-actions",
      registry: "forgejo-registry",
      workflowPath: ".forgejo/workflows/opscrew-deploy.yml",
    });
    await provisionAccepts(deps);
  });
});
