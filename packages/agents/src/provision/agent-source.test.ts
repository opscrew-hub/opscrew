/**
 * Which Git host `design`, `drift` and a render's preview ask about OpsCrew's agent when the plan
 * isn't on GitHub (#667), and when they ask none, so that the committed files decide.
 */
import type { FetchLike, GitPlatformClient } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { runDesign } from "../design/run";
import {
  createTestPhaseDeps,
  euCatalog,
  makeRequirements,
  nextPostgresFacts,
  ScriptedRunner,
  testPlan,
} from "../testing";
import { platformAgentSource } from "./agent-source";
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
