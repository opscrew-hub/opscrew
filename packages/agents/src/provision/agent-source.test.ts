/**
 * Which Git host `design`, `drift` and a render's preview ask about OpsCrew's agent when the plan
 * isn't on GitHub (#667), and when they ask none, so that the committed files decide.
 */
import type { FetchLike, GitPlatformClient } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design/run";
import { gitClient } from "../shared/github";
import {
  createTestPhaseDeps,
  euCatalog,
  FakeGitHub,
  makeRequirements,
  nextPostgresFacts,
  ScriptedRunner,
  testPlan,
} from "../testing";
import { platformAgentSource, warnUnavailableServerAgent } from "./agent-source";
import { deploymentPreviewContext } from "./render";

const GITLAB = "https://gitlab.com/acme/shop.git";

const gitlabPlan = (): DeployPlan => {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
  });
};

/** Git whose `origin` is `origin`; every other command fails. */
const gitAt = (origin: string) =>
  new ScriptedRunner((_command, args) => {
    if (args.includes("--is-inside-work-tree")) {
      return { exitCode: 0, stdout: "true\n", stderr: "" };
    }
    return args.includes("get-url")
      ? { exitCode: 0, stdout: `${origin}\n`, stderr: "" }
      : { exitCode: 1, stdout: "", stderr: "" };
  });

/** The requests for the agent's variables, and those for any secret or variable to GitHub's API. */
const agentReads = (asked: string[]) =>
  asked.filter((url) => url.startsWith("https://gitlab.com/") && url.includes("OPSCREW_AGENT_"));
const toGitHub = (asked: string[]) =>
  asked.filter((url) => /^https:\/\/api\.github\.com\/.*\/(secrets|variables)\//.test(url));

/** GitLab with both of the agent's variables, and the address of every request. */
function gitlab() {
  const asked: string[] = [];
  const fetch = (async (input: Parameters<FetchLike>[0]) => {
    const url = String(input);
    asked.push(url);
    const there = url.includes("/variables/OPSCREW_AGENT_");
    return new Response(JSON.stringify(there ? { value: "wss://app.example.com/agent" } : {}), {
      status: there ? 200 : 404,
    });
  }) as FetchLike;
  return { asked, fetch };
}

const withToken = () => ({ GITLAB_TOKEN: fakeSecret("generic-password", "gitlab") });

describe("platformAgentSource (#667)", () => {
  it("is the plan's own host, through the client given or one with the user's token", async () => {
    const deps = await createTestPhaseDeps({ runner: gitAt(GITLAB), env: withToken() });
    const own = await platformAgentSource(deps, gitlabPlan());
    expect(own).toMatchObject({
      platform: { displayName: "GitLab" },
      remote: { fullPath: "acme/shop" },
    });
    expect(own?.client).toBeDefined();
    const client = {} as GitPlatformClient;
    expect((await platformAgentSource(deps, gitlabPlan(), client))?.client).toBe(client);
  });

  it("is none with a null client, without a token and while origin is on another host", async () => {
    const plan = gitlabPlan();
    const asked = gitAt(GITLAB);
    const deps = await createTestPhaseDeps({ runner: asked, env: withToken() });
    expect(await platformAgentSource(deps, plan, null)).toBeUndefined();
    expect(asked.calls).toEqual([]);

    const noToken = await createTestPhaseDeps({ runner: gitAt(GITLAB) });
    expect(await platformAgentSource(noToken, plan)).toBeUndefined();

    for (const origin of ["https://codeberg.org/acme/shop.git", "https://github.com/acme/shop"]) {
      const elsewhere = await createTestPhaseDeps({ runner: gitAt(origin), env: withToken() });
      expect(await platformAgentSource(elsewhere, plan), origin).toBeUndefined();
    }
  });

  it("passes on an error that isn't meant for the user", async () => {
    const runner = new ScriptedRunner(() => {
      throw new TypeError("a bug");
    });
    const deps = await createTestPhaseDeps({ runner, env: withToken() });
    await expect(platformAgentSource(deps, gitlabPlan())).rejects.toThrow("a bug");
  });
});

describe("who asks another host about the agent (#667)", () => {
  it("a render's preview asks the plan's own", async () => {
    const { asked, fetch } = gitlab();
    const deps = await createTestPhaseDeps({ runner: gitAt(GITLAB), env: withToken(), fetch });
    const { serverAgent } = await deploymentPreviewContext(deps, gitlabPlan());
    expect(serverAgent).toBe("on");
    expect(agentReads(asked)).toHaveLength(2);
    expect(toGitHub(asked)).toEqual([]);

    // No client: nobody is asked, and nothing is committed that runs the agent.
    asked.length = 0;
    const none = await deploymentPreviewContext(deps, gitlabPlan(), {
      services: { gitPlatform: null },
    });
    expect(none.serverAgent).toBeUndefined();
    expect(agentReads(asked)).toEqual([]);
  });

  it("design asks the plan's own, never GitHub's API", async () => {
    const { asked, fetch } = gitlab();
    const env = { ...withToken(), GITHUB_TOKEN: fakeSecret("github-token") };
    const deps = await createTestPhaseDeps({ runner: gitAt(GITLAB), env, fetch });
    await writeArtifact("architecture", deps.paths.files.architecture, {
      schemaVersion: 1,
      generatedAt: "2026-10-11T10:00:00.000Z",
      generator: { tool: "opscrew", version: "0.0.0-test" },
      facts: { ...nextPostgresFacts(), git: { owner: "acme", repo: "shop" } },
      summary: "A test app.",
      risks: [],
      aiEnriched: false,
    });
    await writeArtifact("requirements", deps.paths.files.requirements, makeRequirements());
    await writeArtifact("plan", deps.paths.files.plan, gitlabPlan());
    await runDesign(deps, { catalog: euCatalog() });
    expect(agentReads(asked)).not.toEqual([]);
    expect(toGitHub(asked)).toEqual([]);
  });
});

describe("warnUnavailableServerAgent (#667)", () => {
  const GITHUB = "https://github.com/acme/shop.git";
  const unavailableGitHubPlan = (): DeployPlan =>
    DeployPlanSchema.parse({
      ...testPlan(),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
    });
  const unavailableGitLabPlan = (): DeployPlan =>
    DeployPlanSchema.parse({
      ...gitlabPlan(),
      target: {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        swarm: true,
      },
    });

  it("warns once on an unavailable target when the plan's own Git host has the token", async () => {
    const github = new FakeGitHub();
    github.secrets.set("OPSCREW_AGENT_TOKEN", "stored");
    const ghDeps = await createTestPhaseDeps({ runner: gitAt(GITHUB) });
    await warnUnavailableServerAgent(ghDeps, unavailableGitHubPlan(), gitClient(ghDeps), {
      github,
    });
    const ghWarnings = ghDeps.reporter.lines.filter((line) => line.level === "warn");
    expect(ghWarnings).toHaveLength(1);
    expect(ghWarnings[0]?.message).toContain("so OpsCrew installs none on your own Docker Swarm.");

    const platform = {
      secretExists: async (_remote, name, options) =>
        name === "OPSCREW_AGENT_TOKEN" && options?.environment === "production",
    } as GitPlatformClient;
    const glDeps = await createTestPhaseDeps({ runner: gitAt(GITLAB) });
    await warnUnavailableServerAgent(glDeps, unavailableGitLabPlan(), gitClient(glDeps), {
      gitPlatform: platform,
    });
    const glWarnings = glDeps.reporter.lines.filter((line) => line.level === "warn");
    expect(glWarnings).toHaveLength(1);
    expect(glWarnings[0]?.message).toContain("so OpsCrew installs none on your own Docker Swarm.");
    expect(glWarnings[0]?.message).not.toContain("GitHub Actions");
  });

  it("says nothing and never fails when the Git host has no token or doesn't answer", async () => {
    // Missing token on GitHub and GitLab.
    const noGhToken = await createTestPhaseDeps({ runner: gitAt(GITHUB) });
    await expect(
      warnUnavailableServerAgent(noGhToken, unavailableGitHubPlan(), gitClient(noGhToken)),
    ).resolves.toBeUndefined();
    expect(noGhToken.reporter.lines.filter((line) => line.level === "warn")).toEqual([]);

    const noGlToken = await createTestPhaseDeps({ runner: gitAt(GITLAB) });
    await expect(
      warnUnavailableServerAgent(noGlToken, unavailableGitLabPlan(), gitClient(noGlToken)),
    ).resolves.toBeUndefined();
    expect(noGlToken.reporter.lines.filter((line) => line.level === "warn")).toEqual([]);

    // Host lookup error on GitHub and GitLab.
    const failingGitHub = new FakeGitHub();
    failingGitHub.environmentSecretExists = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub is unreachable");
    };
    failingGitHub.actionsSecretExists = async () => {
      throw new OpsCrewError("PROVIDER_ERROR", "GitHub is unreachable");
    };
    const ghErrDeps = await createTestPhaseDeps({ runner: gitAt(GITHUB) });
    await expect(
      warnUnavailableServerAgent(ghErrDeps, unavailableGitHubPlan(), gitClient(ghErrDeps), {
        github: failingGitHub,
      }),
    ).resolves.toBeUndefined();
    expect(ghErrDeps.reporter.lines.filter((line) => line.level === "warn")).toEqual([]);

    const failingPlatform = {
      secretExists: async () => {
        throw new OpsCrewError("PROVIDER_ERROR", "GitLab refused the request");
      },
    } as unknown as GitPlatformClient;
    const glErrDeps = await createTestPhaseDeps({ runner: gitAt(GITLAB) });
    await expect(
      warnUnavailableServerAgent(glErrDeps, unavailableGitLabPlan(), gitClient(glErrDeps), {
        gitPlatform: failingPlatform,
      }),
    ).resolves.toBeUndefined();
    expect(glErrDeps.reporter.lines.filter((line) => line.level === "warn")).toEqual([]);
  });
});
