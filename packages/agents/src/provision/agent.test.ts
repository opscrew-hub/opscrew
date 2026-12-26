/**
 * Whether OpsCrew's agent for the dashboard runs for an environment (feature 040, T4009): the
 * token by its name only, in the deploy job's GitHub environment or the repository, and the
 * repository's `OPSCREW_AGENT_URL`; what provision renders, says and writes in its pull request.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { findExecutable, OpsCrewError, resolveProjectPaths, tokenRefused } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { deploySecretName, runtimeDir } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { appPlan } from "../apps/__fixtures__/sites";
import { hostingTestPlan } from "../hosting/__fixtures__/account";
import { localPlan } from "../localhost/__fixtures__/computer";
import { hasDeployment } from "../shared/server-address";
import { readWorkflowScripts } from "../shared/workflow-scripts";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  firstAppLook,
  noOtherApps,
  portainerPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { agentPullRequestParagraph, reportServerAgent, serverAgentOf } from "./agent";
import { previewDeploymentFiles } from "./render";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const URL_VARIABLE = "OPSCREW_AGENT_URL";
const DASHBOARD = "wss://app.example.com/agent";

/** Every GitHub call `github` gets, with its arguments, through the returned API. */
function recorded(github: FakeGitHub): { api: FakeGitHub; calls: string[] } {
  const calls: string[] = [];
  const api = new Proxy(github, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(`${String(property)} ${JSON.stringify(args)}`);
        return value.apply(target, args);
      };
    },
  });
  return { api, calls };
}

/** Stores `name` with `value` in the GitHub environment `environment`, or the repository. */
function storeToken(github: FakeGitHub, name: string, value: string, environment?: string): void {
  if (environment === undefined) {
    github.secrets.set(name, value);
    return;
  }
  const secrets = github.environments.get(environment) ?? new Map<string, string>();
  secrets.set(name, value);
  github.environments.set(environment, secrets);
}

/** The further app `docs`'s staging, its secrets in its own GitHub environment (`docs-staging`). */
function docsStaging(): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: { ...base.app, key: "docs", name: "docs-staging" },
    environment: { name: "staging", secrets: "environment" },
  });
}

/** A project root for `plan` with GitHub's fake; the token's value is a fake secret. */
async function reading(plan: DeployPlan = testPlan()) {
  const deps = await createTestPhaseDeps();
  const github = new FakeGitHub();
  const token = fakeSecret("github-token");
  const { api, calls } = recorded(github);
  const read = () => serverAgentOf(deps, plan, { api, owner: "acme", repo: "shop" });
  return { deps, github, token, calls, read, plan };
}

/** Writes `content` at `path` below the project's root. */
async function commit(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

describe("serverAgentOf", () => {
  it("is on for the first app's prod with the token in its production environment and the URL", async () => {
    const s = await reading();
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token, "production");
    s.github.variables.set(URL_VARIABLE, DASHBOARD);

    expect(await s.read()).toEqual({ serverAgent: "on", token: true, committed: false });
    // Names only: the token's value is never asked for, so no call holds it.
    expect(s.calls).toEqual([
      'environmentSecretExists ["acme","shop","production","OPSCREW_AGENT_TOKEN"]',
      'actionsSecretExists ["acme","shop","OPSCREW_AGENT_TOKEN"]',
      `getRepoVariable ["acme","shop","${URL_VARIABLE}"]`,
    ]);
    expect(s.calls.join("\n")).not.toContain(s.token);
  });

  it("is on with the token in the repository, GitHub's fallback for the environment's", async () => {
    const s = await reading();
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token);
    s.github.variables.set(URL_VARIABLE, DASHBOARD);

    expect((await s.read()).serverAgent).toBe("on");
    expect(s.calls.join("\n")).not.toContain(s.token);
  });

  it("asks for a further app's staging token by its own name, in its own environment", async () => {
    const s = await reading(docsStaging());
    s.github.variables.set(URL_VARIABLE, DASHBOARD);
    // Prod's token never stands in for staging's.
    storeToken(s.github, "OPSCREW_DOCS_AGENT_TOKEN", s.token, "docs-production");
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token);
    expect((await s.read()).serverAgent).toBeUndefined();

    storeToken(s.github, "OPSCREW_DOCS_STAGING_AGENT_TOKEN", s.token, "docs-staging");
    expect((await s.read()).serverAgent).toBe("on");
    expect(s.calls).toContain(
      'environmentSecretExists ["acme","shop","docs-staging","OPSCREW_DOCS_STAGING_AGENT_TOKEN"]',
    );
    expect(s.calls.join("\n")).not.toContain(s.token);
  });

  it("is off without the token, saying so, and never asks for the URL", async () => {
    const s = await reading();
    s.github.variables.set(URL_VARIABLE, DASHBOARD);

    const agent = await s.read();
    expect(agent).toMatchObject({ serverAgent: undefined, token: false });
    expect(agent.reason).toContain("no token for OpsCrew's agent (OPSCREW_AGENT_TOKEN)");
    expect(s.calls.some((call) => call.startsWith("getRepoVariable"))).toBe(false);
  });

  it("is off with the token but no URL, naming the variable to set", async () => {
    const s = await reading();
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token);

    const agent = await s.read();
    expect(agent).toMatchObject({ serverAgent: undefined, token: true });
    expect(agent.reason).toBe(
      "This environment has the dashboard's token for OpsCrew's agent (OPSCREW_AGENT_TOKEN), but the repository has no variable OPSCREW_AGENT_URL, so OpsCrew installs no agent. Set OPSCREW_AGENT_URL to the dashboard's wss:// address, then run `opscrew provision` again.",
    );
  });

  it("refuses any URL but wss:// with a host and no credentials, never repeating it", async () => {
    const password = fakeSecret("generic-password");
    for (const url of [
      "https://app.example.com/agent",
      "ws://app.example.com/agent",
      `wss://agent:${password}@app.example.com/agent`,
      "wss://",
      "app.example.com/agent",
    ]) {
      const s = await reading();
      storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token);
      s.github.variables.set(URL_VARIABLE, url);

      const agent = await s.read();
      expect(agent, url).toMatchObject({ serverAgent: undefined, token: true });
      expect(agent.reason).toContain(
        "The repository variable OPSCREW_AGENT_URL is not a wss:// address with a host and no user name or password",
      );
      expect(agent.reason).not.toContain(password);
      expect(agent.reason).not.toContain("app.example.com");
    }
  });

  it("is off in the user's Portainer, saying why, when the token is there", async () => {
    const s = await reading(portainerPlan());
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token, "production");
    s.github.variables.set(URL_VARIABLE, DASHBOARD);

    const agent = await s.read();
    expect(agent).toMatchObject({ serverAgent: undefined, token: true, committed: false });
    expect(agent.reason).toBe(
      "This environment has the dashboard's token for OpsCrew's agent (OPSCREW_AGENT_TOKEN), but the agent runs only on the app's server, a server OpsCrew created or one you own, so OpsCrew installs none in your existing Portainer. The dashboard keeps reading the app's logs through GitHub Actions.",
    );
    expect(s.calls.some((call) => call.startsWith("getRepoVariable"))).toBe(false);
  });

  it("says where it can't run on a hosting account and on this computer, when the token is there", async () => {
    for (const [plan, where] of [
      [hostingTestPlan(), "on a hosting account"],
      [localPlan(), "on this computer"],
    ] as const) {
      const s = await reading(plan);
      storeToken(s.github, deploySecretName(plan, "OPSCREW_AGENT_TOKEN"), s.token);
      const agent = await s.read();
      expect(agent).toMatchObject({ serverAgent: undefined, token: true });
      expect(agent.reason).toContain(`so OpsCrew installs none ${where}.`);
    }
  });

  it("is removed instead of off once the committed workflow has the agent's lines", async () => {
    const s = await reading();
    expect((await s.read()).serverAgent).toBeUndefined();

    await commit(
      s.deps.paths.root,
      s.plan.cicd.workflowPath,
      "for service in opscrew-agent-proxy opscrew-agent; do\n",
    );
    expect((await s.read()).serverAgent).toBe("removed");
    // A bad URL removes it too.
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", s.token);
    s.github.variables.set(URL_VARIABLE, "ws://app.example.com/agent");
    expect((await s.read()).serverAgent).toBe("removed");
  });

  it("removes the agent identified by Compose even if the previous workflow helper is missing", async () => {
    const s = await reading();
    await commit(
      s.deps.paths.root,
      `${runtimeDir(s.plan)}/compose.yaml`,
      "services:\n  opscrew-agent: {}\n",
    );
    await commit(
      s.deps.paths.root,
      s.plan.cicd.workflowPath,
      'steps:\n  - run: |\n      exec bash -e "$GITHUB_WORKSPACE/opscrew/deploy-steps/deploy-start.sh"\n',
    );
    expect(await s.read()).toMatchObject({ serverAgent: "removed", committed: true });
  });

  it("keeps what the committed compose.yaml has when GitHub refuses the read, and says so", async () => {
    const s = await reading();
    await commit(
      s.deps.paths.root,
      `${runtimeDir(s.plan)}/compose.yaml`,
      "services:\n  app: {}\n  opscrew-agent: {}\n",
    );
    s.github.environmentSecretExists = async () => {
      throw new OpsCrewError(
        "CREDENTIALS_INVALID",
        "GitHub refused to read whether the secret OPSCREW_AGENT_TOKEN of the environment production exists: the token needs Environments: Read.",
      );
    };

    const agent = await s.read();
    expect(agent).toMatchObject({ serverAgent: "on", committed: true });
    expect(agent.warning).toBe(
      "OpsCrew could not read from GitHub whether this environment has the dashboard's token for OpsCrew's agent (OPSCREW_AGENT_TOKEN), so the agent stays as the committed files have it: GitHub refused to read whether the secret OPSCREW_AGENT_TOKEN of the environment production exists: the token needs Environments: Read.",
    );
    const deps = await createTestPhaseDeps();
    reportServerAgent(deps, agent);
    expect(deps.reporter.text()).toContain("so the agent stays as the committed files have it");
  });

  it("without GitHub keeps what the committed compose.yaml has", async () => {
    const s = await reading();
    const offline = () => serverAgentOf(s.deps, s.plan);
    expect(await offline()).toEqual({ serverAgent: undefined, committed: false });

    const compose = `${runtimeDir(s.plan)}/compose.yaml`;
    await commit(s.deps.paths.root, compose, "services:\n  app: {}\n");
    expect((await offline()).serverAgent).toBeUndefined();
    await commit(s.deps.paths.root, s.plan.cicd.workflowPath, "  opscrew-agent-proxy\n");
    expect((await offline()).serverAgent).toBe("removed");
    await commit(s.deps.paths.root, compose, "services:\n  app: {}\n  opscrew-agent: {}\n");
    expect(await offline()).toEqual({ serverAgent: "on", committed: true });
    expect(s.calls).toEqual([]);
  });
});

describe("agentPullRequestParagraph", () => {
  it("speaks only when the run adds or removes the agent", () => {
    const added = agentPullRequestParagraph({ serverAgent: "on", committed: false });
    expect(added).toContain("this pull request adds the agent (`opscrew-agent`)");
    expect(added).toContain("It can't change anything on the server");
    expect(added).toContain("up to 96 MB of the server's memory");
    expect(added).toContain("https://docs.opscrew.dev/server-agent/");
    const removed = agentPullRequestParagraph({ serverAgent: "removed", committed: true });
    expect(removed).toContain("this pull request removes the agent");
    expect(removed).toContain(
      "removes the agent (`opscrew-agent`) and its proxy (`opscrew-agent-proxy`) with their files",
    );
    expect(removed).toContain(
      "deletes the agent's files there, its token file (`agent.env`) with them",
    );
    expect(removed).toContain("https://docs.opscrew.dev/server-agent/");

    expect(agentPullRequestParagraph({ serverAgent: "on", committed: true })).toBeUndefined();
    expect(agentPullRequestParagraph({ serverAgent: "removed", committed: false })).toBe(undefined);
    expect(agentPullRequestParagraph({ serverAgent: undefined, committed: false })).toBe(undefined);
  });
});

/** A Hetzner app's project with GitHub's fake, recorded; everything approved. */
async function project(plan = testPlan()) {
  const created = await createProject(plan);
  await writeFile(join(created.root, "production.env"), "STRIPE_SECRET_KEY=sk_test_1\n");
  const github = new FakeGitHub();
  const { api, calls } = recorded(github);
  const deps = await createTestPhaseDeps({
    root: created.root,
    env: {
      ...process.env,
      OPSCREW_HOME: join(created.root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      OPSCREW_APP_ENV_FILE: "production.env",
    },
    runner: projectRunner(),
    approvalHandler: new ScriptedApprovalHandler(() => true),
  });
  const services: ProvisionServices = {
    otherApps: hasDeployment(await readArtifact("plan", deps.paths.files.plan))
      ? await firstAppLook(deps.paths)
      : { inspect: noOtherApps },
    engine: async () => new FakeEngine(),
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    github: api,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
  };
  const file = (path: string) => readFile(join(created.root, path), "utf8");
  return { ...created, deps, github, calls, services, plan, file };
}

describe.skipIf(!findExecutable("git"))("provision beside an app with a secret of its name", () => {
  it("stops in a plan-only run and in one without secrets, before anything is made (#642)", async () => {
    const base = testPlan();
    // Its service's env file would be OPSCREW_SERVICE_X_APP_ENV, as the app service-x's APP_ENV.
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map((service, i) =>
        i === 0 ? { ...service, name: "x-app" } : service,
      ),
    });
    const s = await project(plan);
    const further = resolveProjectPaths(s.root, { env: s.deps.env, app: "service-x" });
    await writeArtifact("app", join(s.root, "opscrew/apps/service-x/app.yaml"), {
      schemaVersion: 1,
      dir: "sites/x",
    });
    await writeArtifact(
      "plan",
      further.files.plan,
      appPlan("service-x", undefined, testPlan({ deployed: true })),
    );
    const engine = new FakeEngine();
    const services = { ...s.services, engine: async () => engine };
    // The names need no look at GitHub's secrets: a token refused it (#644) hides no clash.
    let refused = 0;
    const refuse = async () => {
      refused += 1;
      throw tokenRefused(403, "GitHub refused to read a secret (HTTP 403).");
    };
    for (const [options, readable] of [
      [{ planOnly: true }, true],
      [{ planOnly: true, secrets: false }, true],
      [{ planOnly: true }, false],
    ] as const) {
      if (!readable) {
        Object.assign(s.github, {
          actionsSecretExists: refuse,
          environmentSecretExists: refuse,
          actionsSecretUpdatedAt: refuse,
          environmentSecretUpdatedAt: refuse,
        });
      }
      await expect(runProvision(s.deps, { services, ...options })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "The first app's prod and the app service-x's prod both need a value of their own in the secret OPSCREW_SERVICE_X_APP_ENV, in the same place, so one would get the other's. Nothing was changed.",
        hint: expect.stringContaining("rename the service x-app everywhere"),
      });
    }
    expect(refused).toBeGreaterThan(0);
    expect(engine.calls).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("provision and OpsCrew's agent", () => {
  it("renders the agent with the token and the URL, says so in the pull request, and never reads the token", async () => {
    const s = await project();
    const token = fakeSecret("github-token");
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", token);
    s.github.variables.set(URL_VARIABLE, DASHBOARD);
    s.deps.redactor.addLiteral(token, "OPSCREW_AGENT_TOKEN");

    await runProvision(s.deps, { services: s.services });

    const runtime = runtimeDir(s.plan);
    const compose = parse(await s.file(`${runtime}/compose.yaml`)) as {
      services: Record<string, unknown>;
    };
    expect(Object.keys(compose.services)).toEqual(
      expect.arrayContaining(["opscrew-agent", "opscrew-agent-proxy"]),
    );
    await expect(s.file(`${runtime}/agent/agent.mjs`)).resolves.not.toBe("");
    await expect(s.file(`${runtime}/agent/Caddyfile`)).resolves.toContain("opscrew");
    const workflow = await s.file(s.plan.cicd.workflowPath);
    expect(workflow).toContain("secrets.OPSCREW_AGENT_TOKEN }}");
    expect(workflow).toContain("vars.OPSCREW_AGENT_URL }}");
    const body = s.github.pulls[0]?.body ?? "";
    expect(body).toContain("**OpsCrew's agent for the dashboard:**");
    expect(body).toContain("up to 96 MB");
    expect(body).toContain("https://docs.opscrew.dev/server-agent/");

    // The token's value is in no GitHub call, printed line, audit entry or pull request.
    const everything = [
      ...s.calls,
      s.deps.reporter.text(),
      JSON.stringify(s.deps.audit.entries),
      JSON.stringify(s.github.pulls),
      workflow,
    ].join("\n");
    expect(everything).not.toContain(token);
    expect(s.calls.filter((call) => call.includes("OPSCREW_AGENT_TOKEN"))).toEqual([
      'environmentSecretExists ["acme","shop","production","OPSCREW_AGENT_TOKEN"]',
      'actionsSecretExists ["acme","shop","OPSCREW_AGENT_TOKEN"]',
    ]);

    // The preview (`opscrew_render`, drift) asks GitHub the same way: nothing differs.
    const preview = await previewDeploymentFiles(s.deps, { services: s.services });
    expect(preview.changed).toEqual([]);
    expect(preview.created).toEqual([]);
  });

  it("with a bad URL, says what to set and renders exactly the files without a token", async () => {
    const without = await project();
    await runProvision(without.deps, { services: without.services });
    const s = await project();
    const password = fakeSecret("generic-password");
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", fakeSecret("github-token"));
    s.github.variables.set(URL_VARIABLE, `wss://agent:${password}@app.example.com/agent`);

    await runProvision(s.deps, { services: s.services });

    const warnings = s.deps.reporter.lines.filter((line) => line.level === "warn");
    expect(warnings.map((line) => line.message)).toContainEqual(
      expect.stringContaining(
        "The repository variable OPSCREW_AGENT_URL is not a wss:// address with a host and no user name or password",
      ),
    );
    expect(s.deps.reporter.text()).not.toContain(password);
    for (const path of [`${runtimeDir(s.plan)}/compose.yaml`, s.plan.cicd.workflowPath]) {
      expect(await s.file(path), path).toBe(await without.file(path));
    }
    expect(s.github.pulls[0]?.body).not.toContain("OpsCrew's agent");
  });

  it("removes the agent once the token goes, and the pull request says so", async () => {
    const s = await project();
    const token = fakeSecret("github-token");
    storeToken(s.github, "OPSCREW_AGENT_TOKEN", token);
    s.github.variables.set(URL_VARIABLE, DASHBOARD);
    await runProvision(s.deps, { services: s.services });
    await s.git(s.root, "checkout", "-q", "main");
    await s.git(s.root, "merge", "-q", "opscrew/deploy-setup");

    s.github.secrets.delete("OPSCREW_AGENT_TOKEN");
    await runProvision(s.deps, { services: s.services });

    const compose = await s.file(`${runtimeDir(s.plan)}/compose.yaml`);
    expect(compose).not.toContain("opscrew-agent");
    // The agent's files leave the repository: the pull request shows their deletion.
    const folder = `${runtimeDir(s.plan)}/agent`;
    expect(existsSync(join(s.root, folder))).toBe(false);
    const head = s.github.pulls.at(-1)?.head ?? "";
    expect(await s.git(s.root, "ls-tree", "-r", "--name-only", "main", "--", folder)).not.toBe("");
    expect(await s.git(s.root, "ls-tree", "-r", "--name-only", head, "--", folder)).toBe("");
    expect(await s.git(s.root, "diff", "--name-status", "main", head, "--", folder)).toBe(
      `D\t${folder}/Caddyfile\nD\t${folder}/agent.mjs`,
    );
    const workflow = await readWorkflowScripts(s.plan, (path) =>
      s.git(s.root, "show", `${head}:${path}`),
    );
    expect(workflow).toContain("for service in opscrew-agent-proxy opscrew-agent; do");
    expect(workflow).not.toContain("OPSCREW_AGENT_TOKEN");
    const body = s.github.pulls.at(-1)?.body ?? "";
    expect(body).toContain("**OpsCrew's agent for the dashboard goes:**");
    // No token found: nothing is said in the run's output.
    expect(s.deps.reporter.text()).not.toContain("OpsCrew installs no agent");
  });
});
