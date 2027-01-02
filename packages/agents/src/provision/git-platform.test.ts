import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import type { GitPlatformClient, SealedSecretSink } from "@opscrew/contracts";
import {
  AGE_IDENTITY_LINE,
  ageKeyKind,
  agePostQuantumAvailable,
  ageRecipientOf,
  findExecutable,
  generateAgeIdentity,
  OpsCrewError,
  shortAgeRecipient,
  tokenRefused,
} from "@opscrew/core";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import { EDGE_PROVIDERS } from "@opscrew/edge-providers";
import { GIT_PLATFORMS, gitPlatform } from "@opscrew/git-platforms";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  gitlabEnvironmentName,
  renderWorkflowFiles,
  stampMarker,
  usesSharedOriginHeader,
} from "@opscrew/iac-templates";
import { CICD_PROVIDERS, DeployPlanSchema, workflowPathFor } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { FAKE_SOPS, FakeSops } from "../secrets/__fixtures__/fake-sops";
import { provisionedFiles, writeLocal } from "../secrets/__fixtures__/world";
import { sopsConfigFile } from "../secrets/store";
import { gitClient, repositoryPrivate } from "../shared/github";
import {
  createProject,
  createTestPhaseDeps,
  DEPLOYED_AT,
  FakeEngine,
  FakeGitPlatform,
  fakeSharedCloudflare,
  previewTestPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
} from "../testing";
import { noOtherApps } from "../testing/other-apps";
import { changePlatformAppValues, checkValueChange } from "../values";
import { writeAppValues } from "../values/record";
import {
  checkOwnRunner,
  prepareFirstRecoveryKey,
  publishPlatformChangeRequest,
  publishPlatformDeployment,
  RECOVERY_KEY_SECRET,
  registryLoginSecrets,
  removeGitHubWorkflow,
  setPlatformDeploySecrets,
  setupGitPlatform,
  storePlatformRecoveryKey,
  usesDirectPlatformSecrets,
} from "./git-platform";
import { followingPlans } from "./more-plans";
import { platformSecretsScope } from "./platform-environment";
import { DEPLOY_SETUP_BRANCH } from "./publish";
import { deploymentRenderContext } from "./render";
import { runProvision } from "./run";
import { consentToSharedSecrets, isSharedSecretsConsent } from "./secrets-consent";

function gitRunner(remoteUrl: string) {
  return {
    async run(command: string, args: readonly string[]) {
      if (command.includes("git")) {
        if (args.includes("--is-inside-work-tree")) {
          return { exitCode: 0, stdout: "true\n", stderr: "" };
        }
        if (args.includes("get-url")) {
          return { exitCode: 0, stdout: `${remoteUrl}\n`, stderr: "" };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    },
  };
}

function gitlabPlan() {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    dns: { provider: "none", proxied: false },
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      branch: "main",
      workflowPath: undefined,
    },
  });
}

/** A GitLab variable as the API stores it. */
type GitLabVariable = Record<string, unknown>;

/** The GitLab API of `acme/shop`, with the variables it keeps by `<name>@<scope>`. */
function fakeGitLab(
  vars: Map<string, GitLabVariable>,
  given: {
    /** Each branch, and whether it is protected. */
    branches: Record<string, boolean>;
    environments: string[];
  },
) {
  const written: Array<{ method: string; body: GitLabVariable }> = [];
  /** Every change, in order: of variables by name and scope, and the environments it made. */
  const changes: string[] = [];
  const project = "/projects/acme%2Fshop";
  const { fetch: others } = fakeFetch(
    {
      [`PUT ${project}`]: {
        body: { id: 42, ci_pipeline_variables_minimum_override_role: "no_one_allowed" },
      },
      [`GET ${project}`]: {
        body: {
          id: 42,
          path_with_namespace: "acme/shop",
          default_branch: "main",
          visibility: "private",
          web_url: "https://gitlab.com/acme/shop",
        },
      },
      [`GET ${project}/protected_environments`]: { status: 403, body: {} },
      ...Object.fromEntries(
        Object.entries(given.branches).map(([name, isProtected]) => [
          `GET ${project}/repository/branches/${name}`,
          { body: { name, protected: isProtected } },
        ]),
      ),
      [`GET ${project}/environments`]: {
        body: given.environments.map((name, at) => ({ id: at + 1, name })),
      },
    },
    { base: "https://gitlab.com/api/v4" },
  );
  const answer = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status });
  const fetch: typeof others = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = JSON.parse(String(init?.body ?? "{}")) as GitLabVariable;
    if (method === "POST" && url.pathname.endsWith(`${project}/environments`)) {
      changes.push(`environment ${String(body.name)}`);
      return answer(201, { id: 9, name: body.name });
    }
    const [, path, key] =
      /\/projects\/acme%2Fshop\/(variables)(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
    if (path === undefined) return others(input, init);
    if (key === undefined) {
      const at = `${String(body.key)}@${String(body.environment_scope ?? "*")}`;
      vars.set(at, body);
      written.push({ method, body });
      changes.push(`store ${at}`);
      return answer(201, body);
    }
    const at = `${decodeURIComponent(key)}@${url.searchParams.get("filter[environment_scope]") ?? "*"}`;
    if (!vars.has(at)) return answer(404, { message: "404" });
    if (method === "DELETE") {
      vars.delete(at);
      changes.push(`remove ${at}`);
      return answer(204, undefined);
    }
    if (method === "PUT") {
      vars.set(at, body);
      written.push({ method, body });
      changes.push(`store ${at}`);
    }
    return answer(200, { key });
  };
  /**
   * The variables GitLab gives a job in `environment`, by name: those whose scope matches, a
   * protected one only on a protected branch. Its `*` stops at a `/` here, as GitLab's docs don't say
   * that it doesn't.
   */
  const jobVariables = (environment: string, onProtectedBranch: boolean): string[] =>
    [...vars.values()]
      .filter(({ environment_scope: scope, protected: guarded }) => {
        const pattern = String(scope ?? "*")
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*");
        return (
          (scope === "*" || new RegExp(`^${pattern}$`).test(environment)) &&
          (guarded !== true || onProtectedBranch)
        );
      })
      .map((variable) => String(variable.key))
      .sort();
  return { fetch, written, changes, jobVariables };
}

describe("git-platform agents integration (GitLab)", () => {
  it("moves an environment's variables out of the production scope an earlier OpsCrew shared, once approved (#126 C5)", async () => {
    const base = gitlabPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop-staging" },
      environment: { name: "staging", secrets: "prefixed" },
    });
    const deleted: string[] = [];
    const stored: string[] = [];
    const client = {
      environmentCapability: async () => ({ available: true, protectedAvailable: false }),
      ensureEnvironment: async () => {},
      secretExists: async (_r: unknown, name: string, o?: { environment?: string }) =>
        o?.environment === "production" && name === "OPSCREW_STAGING_HOST",
      setSecret: async (_r: unknown, name: string, _v: string, o?: { environment?: string }) => {
        stored.push(`${name}@${o?.environment}`);
      },
      deleteSecret: async (_r: unknown, name: string, o?: { environment?: string }) => {
        deleted.push(`${name}@${o?.environment}`);
      },
      restrictPipelineVariables: async () => {
        stored.push("pipeline variables off");
      },
    } as unknown as GitPlatformClient;
    const setup = {
      platform: gitPlatform("gitlab"),
      remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client,
    } as Parameters<typeof setPlatformDeploySecrets>[1];
    const secrets = { OPSCREW_HOST: "198.51.100.10", OPSCREW_APP_ENV: "A=1\n" };

    const denied = new ScriptedApprovalHandler(() => false);
    const deniedDeps = await createTestPhaseDeps({ approvalHandler: denied });
    await expect(
      setPlatformDeploySecrets(deniedDeps, setup, plan, {
        environment: gitlabEnvironmentName(plan),
        secrets,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(denied.requests[0]?.details).toContain(
      "Turns off pipeline variables in the project holding acme/shop",
    );
    expect(denied.requests[0]?.details).toContain(
      "Removes the copies an earlier OpsCrew stored in the environment production:\n  OPSCREW_STAGING_HOST",
    );
    expect(deleted).toEqual([]);
    expect(stored).toEqual([]);

    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await setPlatformDeploySecrets(deps, setup, plan, {
      environment: gitlabEnvironmentName(plan),
      secrets,
    });
    // Pipeline variables go first: no secret is stored on a project that still lets them override.
    expect(stored).toEqual([
      "pipeline variables off",
      "OPSCREW_STAGING_APP_ENV@staging",
      "OPSCREW_STAGING_HOST@staging",
    ]);
    expect(deleted).toEqual(["OPSCREW_STAGING_HOST@production"]);
    expect(deps.reporter.text()).toContain(
      "Removed 1 earlier copy of them from the environment production.",
    );

    // Prod's own variables live in production: nothing is removed there.
    deleted.length = 0;
    await setPlatformDeploySecrets(deps, setup, base, {
      environment: gitlabEnvironmentName(base),
      secrets,
    });
    expect(deleted).toEqual([]);

    // When the platform refuses, its plain error stops the step before any secret is stored.
    stored.length = 0;
    const refusal = new OpsCrewError("CREDENTIALS_INVALID", "GitLab refused to set it.");
    const refusing = {
      ...setup,
      client: {
        ...client,
        restrictPipelineVariables: async () => {
          throw refusal;
        },
      },
    } as Parameters<typeof setPlatformDeploySecrets>[1];
    await expect(
      setPlatformDeploySecrets(deps, refusing, plan, {
        environment: gitlabEnvironmentName(plan),
        secrets,
      }),
    ).rejects.toBe(refusal);
    expect(stored).toEqual([]);
  });

  it("scopes each environment's and app's variables to its own GitLab environment, prefixed secrets too (#126 C5)", () => {
    const plan = gitlabPlan();
    const named = (o: Record<string, unknown>) => DeployPlanSchema.parse({ ...plan, ...o });
    expect(gitlabEnvironmentName(plan)).toBe("production");
    expect(
      gitlabEnvironmentName(
        named({
          app: { ...plan.app, name: "shop-staging" },
          environment: { name: "staging", secrets: "prefixed" },
        }),
      ),
    ).toBe("staging");
    expect(gitlabEnvironmentName(named({ app: { ...plan.app, key: "docs", name: "docs" } }))).toBe(
      "docs-production",
    );
  });

  it("gates secret upload and merge request creation behind approvals (Constitution I)", async () => {
    const token = fakeSecret("gitlab-token", "agents-gitlab");
    const { fetch, calls } = fakeFetch(
      {
        "PUT /projects/acme%2Fshop": {
          body: { id: 42, ci_pipeline_variables_minimum_override_role: "no_one_allowed" },
        },
        "GET /projects/acme%2Fshop": {
          body: {
            id: 42,
            path_with_namespace: "acme/shop",
            default_branch: "main",
            visibility: "private",
            web_url: "https://gitlab.com/acme/shop",
          },
        },
        "GET /projects/acme%2Fshop/protected_environments": {
          status: 403,
          body: { message: "403 Forbidden" },
        },
        "GET /projects/acme%2Fshop/environments": { body: [] },
        "POST /projects/acme%2Fshop/environments": {
          status: 201,
          body: { id: 1, name: "production" },
        },
        "GET /projects/acme%2Fshop/variables/OPSCREW_HOST": { status: 404, body: {} },
        "PUT /projects/acme%2Fshop/variables/OPSCREW_HOST": { status: 404, body: {} },
        "POST /projects/acme%2Fshop/variables": {
          status: 201,
          body: { key: "OPSCREW_HOST", value: "x" },
        },
        "GET /projects/acme%2Fshop/merge_requests": { body: [] },
        "POST /projects/acme%2Fshop/merge_requests": {
          status: 201,
          body: {
            iid: 5,
            web_url: "https://gitlab.com/acme/shop/-/merge_requests/5",
            title: "Add deploy",
            source_branch: "opscrew/deploy-setup",
            target_branch: "main",
          },
        },
      },
      { base: "https://gitlab.com/api/v4" },
    );

    const plan = gitlabPlan();

    // 1. Declining approvals performs zero mutating GitLab API calls.
    const deniedHandler = new ScriptedApprovalHandler(() => false);
    const deniedDeps = await createTestPhaseDeps({
      env: { GITLAB_TOKEN: token },
      runner: gitRunner("git@gitlab.com:acme/shop.git"),
      fetch,
      approvalHandler: deniedHandler,
    });
    expect(await repositoryPrivate(deniedDeps)).toBe(true);
    const deniedSetup = await setupGitPlatform(deniedDeps, plan);
    expect(deniedSetup.platform.id).toBe("gitlab");
    expect(deniedSetup.defaultBranch).toBe("main");
    expect(deniedSetup.containerImage).toBe("registry.gitlab.com/acme/shop");

    await expect(
      setPlatformDeploySecrets(deniedDeps, deniedSetup, plan, {
        environment: "production",
        secrets: { OPSCREW_HOST: "198.51.100.10" },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" } satisfies Partial<OpsCrewError>);
    const deniedMr = await publishPlatformChangeRequest(deniedDeps, deniedSetup, {
      head: "opscrew/deploy-setup",
      base: "main",
      title: "Add deploy",
      body: "Deploy setup",
    });
    expect(deniedMr.approved).toBe(false);
    expect(deniedMr.created).toBe(false);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(deniedHandler.requests.map((r) => r.kind)).toEqual(["github-secrets", "pull-request"]);

    // 2. Approving executes the mutations and audits them.
    const approvedHandler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      env: { GITLAB_TOKEN: token },
      runner: gitRunner("git@gitlab.com:acme/shop.git"),
      fetch,
      approvalHandler: approvedHandler,
    });
    const setup = await setupGitPlatform(deps, plan);
    const stored = await setPlatformDeploySecrets(deps, setup, plan, {
      environment: "production",
      secrets: { OPSCREW_HOST: "198.51.100.10" },
    });
    expect(stored.created).toEqual(["OPSCREW_HOST"]);
    expect(stored.updated).toEqual([]);

    const published = await publishPlatformChangeRequest(deps, setup, {
      head: "opscrew/deploy-setup",
      base: "main",
      title: "Add deploy",
      body: "Deploy setup",
    });
    expect(published.approved).toBe(true);
    expect(published.created).toBe(true);
    expect(published.changeRequest?.number).toBe(5);
    expect(approvedHandler.requests.map((r) => r.kind)).toEqual(["github-secrets", "pull-request"]);
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/projects/acme%2Fshop/variables"),
    ).toBe(true);
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/projects/acme%2Fshop/merge_requests"),
    ).toBe(true);
  });

  it.skipIf(!findExecutable("git"))(
    "runs runProvision end-to-end for a GitLab CI plan with approvals, CI variables, and merge request",
    async () => {
      const token = fakeSecret("gitlab-token", "provision-gitlab");
      const hcloud = fakeSecret("hcloud-token", "provision-gitlab");
      const stripe = fakeSecret("stripe-live-key", "provision-gitlab");
      const plan = gitlabPlan();
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "https://gitlab.com/acme/shop.git",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);

      const storedVars = new Map<string, string>();
      const { fetch, calls } = fakeFetch(
        {
          "PUT /projects/acme%2Fshop": {
            body: { id: 42, ci_pipeline_variables_minimum_override_role: "no_one_allowed" },
          },
          "GET /projects/acme%2Fshop": {
            body: {
              id: 42,
              path_with_namespace: "acme/shop",
              default_branch: "main",
              visibility: "private",
              web_url: "https://gitlab.com/acme/shop",
            },
          },
          "GET /projects/acme%2Fshop/protected_environments": {
            status: 403,
            body: { message: "403 Forbidden" },
          },
          "GET /projects/acme%2Fshop/repository/branches/main": {
            body: { name: "main", protected: true },
          },
          "GET /projects/acme%2Fshop/environments": { body: [] },
          "POST /projects/acme%2Fshop/environments": {
            status: 201,
            body: { id: 1, name: "production" },
          },
          "GET /projects/acme%2Fshop/merge_requests": { body: [] },
          "POST /projects/acme%2Fshop/merge_requests": {
            status: 201,
            body: {
              iid: 11,
              web_url: "https://gitlab.com/acme/shop/-/merge_requests/11",
              title: "Add OpsCrew deployment setup for shop",
              source_branch: DEPLOY_SETUP_BRANCH,
              target_branch: "main",
            },
          },
        },
        { base: "https://gitlab.com/api/v4" },
      );

      // Intercept variable existence/create/update calls dynamically for any OPSCREW_* secret name.
      const gitlabFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && /\/projects\/acme%2Fshop\/variables(?:$|\?)/.test(url)) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { key: string; value: string };
          storedVars.set(payload.key, payload.value);
          return new Response(JSON.stringify({ key: payload.key, value: payload.value }), {
            status: 201,
          });
        }
        const match = /\/projects\/acme%2Fshop\/variables\/([^/?]+)/.exec(url);
        if (match && (method === "GET" || method === "PUT")) {
          const key = decodeURIComponent(match[1] as string);
          if (method === "GET") {
            return new Response(
              JSON.stringify(storedVars.has(key) ? { key } : { message: "404" }),
              {
                status: storedVars.has(key) ? 200 : 404,
              },
            );
          }
          return new Response(JSON.stringify({ message: "404" }), { status: 404 });
        }
        return fetch(input, init);
      };

      const engine = new FakeEngine();
      const handler = new ScriptedApprovalHandler(() => true);
      const zone = new FakeZone();
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: {
          ...process.env,
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          HCLOUD_TOKEN: hcloud,
          GITLAB_TOKEN: token,
          OPSCREW_APP_ENV_FILE: "production.env",
        },
        runner: projectRunner(),
        approvalHandler: handler,
        fetch: gitlabFetch,
      });

      const result = await runProvision(deps, {
        services: {
          otherApps: { inspect: noOtherApps },
          engine: async () => engine,
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(zone),
        },
      });

      expect(handler.requests.map((r) => r.kind)).toEqual([
        "repo-write",
        "iac-apply",
        "github-secrets",
        "git-push",
        "pull-request",
      ]);
      expect(result).toMatchObject({
        applied: true,
        branch: DEPLOY_SETUP_BRANCH,
        pushed: true,
        prUrl: "https://gitlab.com/acme/shop/-/merge_requests/11",
      });

      const pipeline = await readFile(join(project.root, ".gitlab-ci.yml"), "utf8");
      expect(pipeline).toContain("OPSCREW_APP_ENV");
      expect(pipeline).toContain("docker login");
      expect(storedVars.has("OPSCREW_HOST")).toBe(true);
      expect(storedVars.has("OPSCREW_SSH_PRIVATE_KEY")).toBe(true);
      expect(storedVars.has("OPSCREW_SSH_KNOWN_HOSTS")).toBe(true);
      expect(storedVars.has("OPSCREW_APP_ENV")).toBe(true);
      expect(
        calls.some((c) => c.method === "POST" && c.path === "/projects/acme%2Fshop/merge_requests"),
      ).toBe(true);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "runs runProvision end-to-end for a Forgejo Actions plan with approvals, secrets (including OPSCREW_REGISTRY_TOKEN), and pull request",
    async () => {
      const token = fakeSecret("forgejo-token", "provision-forgejo");
      const registryToken = fakeSecret("forgejo-token", "provision-forgejo-registry");
      const hcloud = fakeSecret("hcloud-token", "provision-forgejo");
      const stripe = fakeSecret("stripe-live-key", "provision-forgejo");
      const plan = DeployPlanSchema.parse({
        ...testPlan(),
        dns: { provider: "none", proxied: false },
        cicd: {
          provider: "forgejo-actions",
          registry: "forgejo-registry",
          branch: "main",
          workflowPath: undefined,
        },
      });
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "https://codeberg.org/alice/shop.git",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);

      const storedSecrets = new Map<string, string>();
      const { fetch, calls } = fakeFetch(
        {
          "GET /repos/alice/shop": {
            body: {
              id: 77,
              full_name: "alice/shop",
              default_branch: "main",
              private: true,
              html_url: "https://codeberg.org/alice/shop",
            },
          },
          "GET /repos/alice/shop/pulls": { body: [] },
          "POST /repos/alice/shop/pulls": {
            status: 201,
            body: {
              number: 9,
              html_url: "https://codeberg.org/alice/shop/pulls/9",
              title: "Add OpsCrew deployment setup for shop",
              head: { ref: DEPLOY_SETUP_BRANCH },
              base: { ref: "main" },
            },
          },
        },
        { base: "https://codeberg.org/api/v1" },
      );

      const forgejoFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && /\/repos\/alice\/shop\/actions\/secrets\?/.test(url)) {
          return new Response(JSON.stringify([...storedSecrets.keys()].map((name) => ({ name }))), {
            status: 200,
          });
        }
        const putMatch = /\/repos\/alice\/shop\/actions\/secrets\/([^/?]+)/.exec(url);
        if (method === "PUT" && putMatch) {
          const name = decodeURIComponent(putMatch[1] as string);
          const payload = JSON.parse(String(init?.body ?? "{}")) as { data: string };
          storedSecrets.set(name, payload.data);
          return new Response(null, { status: 204 });
        }
        return fetch(input, init);
      };

      const engine = new FakeEngine();
      const handler = new ScriptedApprovalHandler(() => true);
      const zone = new FakeZone();
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: {
          ...process.env,
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          HCLOUD_TOKEN: hcloud,
          FORGEJO_TOKEN: token,
          OPSCREW_REGISTRY_TOKEN: registryToken,
          OPSCREW_APP_ENV_FILE: "production.env",
        },
        runner: projectRunner(),
        approvalHandler: handler,
        fetch: forgejoFetch,
      });

      const result = await runProvision(deps, {
        services: {
          otherApps: { inspect: noOtherApps },
          engine: async () => engine,
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(zone),
        },
      });

      expect(handler.requests.map((r) => r.kind)).toEqual([
        "repo-write",
        "iac-apply",
        "github-secrets",
        "git-push",
        "pull-request",
      ]);
      expect(result).toMatchObject({
        applied: true,
        branch: DEPLOY_SETUP_BRANCH,
        pushed: true,
        prUrl: "https://codeberg.org/alice/shop/pulls/9",
      });

      const workflow = await readFile(
        join(project.root, ".forgejo/workflows/opscrew-deploy.yml"),
        "utf8",
      );
      expect(workflow).toContain("registry: codeberg.org");
      expect(workflow).toContain(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: asserting Forgejo Actions expression syntax.
        "REGISTRY_TOKEN: ${{ secrets.OPSCREW_REGISTRY_TOKEN || secrets.GITHUB_TOKEN }}",
      );
      expect(storedSecrets.has("OPSCREW_HOST")).toBe(true);
      expect(storedSecrets.has("OPSCREW_SSH_PRIVATE_KEY")).toBe(true);
      expect(storedSecrets.has("OPSCREW_SSH_KNOWN_HOSTS")).toBe(true);
      expect(storedSecrets.has("OPSCREW_APP_ENV")).toBe(true);
      expect(storedSecrets.get("OPSCREW_REGISTRY_TOKEN")).toBe(registryToken);
      expect(calls.some((c) => c.method === "POST" && c.path === "/repos/alice/shop/pulls")).toBe(
        true,
      );
    },
  );
});

describe("the GitHub workflow of a repository moved to another platform (102)", () => {
  const PROD = ".github/workflows/opscrew-deploy.yml";
  const STAGING = ".github/workflows/opscrew-deploy-staging.yml";
  const DOCS = ".github/workflows/opscrew-deploy-docs.yml";
  const PREVIEW = ".github/workflows/opscrew-preview.yml";
  const OWN =
    "# Generated by OpsCrew from opscrew/plan.yaml; run `opscrew provision` again.\nname: x\n";

  async function moved(files: Record<string, string>, untracked: Record<string, string> = {}) {
    const { root, git } = await createProject(gitlabPlan());
    for (const [path, text] of Object.entries({ ...files, ...untracked })) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    await git(root, "add", ...Object.keys(files));
    await git(root, "commit", "-m", "from GitHub");
    const deps = await createTestPhaseDeps({ root, runner: projectRunner() });
    return { root, deps };
  }
  const planOf = (more: Record<string, unknown> = {}) =>
    DeployPlanSchema.parse({ ...gitlabPlan(), ...more });

  it.each([
    ["prod's", {}, PROD],
    [
      "another environment's",
      {
        app: { ...gitlabPlan().app, name: "shop-staging" },
        environment: { name: "staging", secrets: "prefixed" },
      },
      STAGING,
    ],
    ["a further app's", { app: { ...gitlabPlan().app, key: "docs", name: "docs" } }, DOCS],
  ])("removes %s own deploy workflow and no other", async (_, more, own) => {
    const all = { [PROD]: OWN, [STAGING]: OWN, [DOCS]: OWN, [PREVIEW]: OWN };
    const { root, deps } = await moved(all);
    expect(await removeGitHubWorkflow(deps, planOf(more))).toEqual([own]);
    for (const path of Object.keys(all)) expect(existsSync(join(root, path))).toBe(path !== own);
    expect(deps.reporter.text()).toContain(
      `The repository is on GitLab now, so the merge request removes ${own}. The old repository on GitHub keeps its workflow and deploy secrets, and can still deploy from there: delete the secrets in its Settings > Secrets and variables > Actions (and Settings > Environments), or turn Actions off in Settings > Actions.`,
    );
  });

  it("removes the scripts it ran with it, but not one the user edited (#749)", async () => {
    const script = (name: string, content = "echo x\n") => {
      const path = `opscrew/deploy-steps/${name}`;
      const template = { id: "deploy-steps", revision: 1 };
      return [path, stampMarker({ path, content, template }, "0.2.14").content] as const;
    };
    const [upload, start] = [script("deploy-upload.sh"), script("deploy-start.sh")];
    const attributes = script(".gitattributes", "*.sh text eol=lf\n");
    const runs = [upload, start].map(([path]) => `      - run: bash "$GITHUB_WORKSPACE/${path}"\n`);
    const { root, deps } = await moved({
      [PROD]: `${OWN}${runs.join("")}`,
      [upload[0]]: upload[1],
      [start[0]]: `${start[1]}# mine\n`,
      [attributes[0]]: attributes[1],
    });
    expect((await removeGitHubWorkflow(deps, planOf())).sort()).toEqual(
      [PROD, upload[0], attributes[0]].sort(),
    );
    expect(existsSync(join(root, upload[0]))).toBe(false);
    expect(existsSync(join(root, start[0]))).toBe(true);
    expect(deps.reporter.text()).toContain(`removes ${PROD} and the scripts it ran.`);
  });

  it("removes a preview environment's preview workflow", async () => {
    const { root, deps } = await moved({ [PROD]: OWN, [PREVIEW]: OWN });
    const plan = gitlabPlan();
    const previews = {
      ...plan,
      environment: { name: "preview", previews: { domain: "preview.example.com" } },
    } as unknown as typeof plan;
    expect(await removeGitHubWorkflow(deps, previews)).toEqual([PREVIEW]);
    expect(existsSync(join(root, PROD))).toBe(true);
  });

  it("removes it from the change too when a run that stopped had deleted it here", async () => {
    const { root, deps } = await moved({ [PROD]: OWN });
    await rm(join(root, PROD));
    expect(await removeGitHubWorkflow(deps, planOf())).toEqual([PROD]);
  });

  it("keeps a file OpsCrew did not write, one Git doesn't track, and every file on GitHub", async () => {
    const theirs = await moved({ [PROD]: "name: My own deploy\n" });
    expect(await removeGitHubWorkflow(theirs.deps, planOf())).toEqual([]);
    expect(existsSync(join(theirs.root, PROD))).toBe(true);

    const untracked = await moved({ "README.md": "x\n" }, { [PROD]: OWN });
    expect(await removeGitHubWorkflow(untracked.deps, planOf())).toEqual([]);
    expect(existsSync(join(untracked.root, PROD))).toBe(true);

    const github = await moved({ [PROD]: OWN });
    expect(await removeGitHubWorkflow(github.deps, testPlan())).toEqual([]);
    expect(existsSync(join(github.root, PROD))).toBe(true);
    for (const { deps } of [theirs, untracked, github]) expect(deps.reporter.text()).toBe("");
  });
});

describe("the Forgejo or Gitea instance of a plan (102)", () => {
  const forge = (provider: "forgejo-actions" | "gitea-actions", host?: string) =>
    DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      cicd: {
        provider,
        registry: provider === "forgejo-actions" ? "forgejo-registry" : "gitea-registry",
        branch: "main",
        ...(host === undefined ? {} : { host }),
      },
    });
  const ENV = { FORGEJO_HOST: "git.example.com:3000", GITEA_HOST: "code.example.com" };
  const depsAt = (origin: string) => createTestPhaseDeps({ env: ENV, runner: gitRunner(origin) });

  it("stops before anything is read when the plan's instance isn't origin's, naming the value to set", async () => {
    for (const [plan, origin, message, host] of [
      [
        forge("forgejo-actions"),
        "git@git.example.com:team/shop.git",
        "The repository's origin is on git.example.com:3000, but opscrew/plan.yaml has no cicd.host, so its workflow would use codeberg.org. Nothing was changed.",
        "git.example.com:3000",
      ],
      [
        forge("gitea-actions"),
        "https://code.example.com/team/shop.git",
        "The repository's origin is on code.example.com, but opscrew/plan.yaml has no cicd.host, so its workflow would use gitea.com. Nothing was changed.",
        "code.example.com",
      ],
      [
        forge("gitea-actions", "old.example.com"),
        "https://code.example.com/team/shop.git",
        "The repository's origin is on code.example.com, but cicd.host in opscrew/plan.yaml is old.example.com. Nothing was changed.",
        "code.example.com",
      ],
      [
        forge("forgejo-actions", "git.example.com:3000"),
        "https://codeberg.org/team/shop.git",
        "The repository's origin is on codeberg.org, but cicd.host in opscrew/plan.yaml is git.example.com:3000. Nothing was changed.",
        "codeberg.org",
      ],
    ] as const) {
      const refusal = {
        code: "PHASE_PRECONDITION",
        message,
        hint: `Set cicd.host to ${host} in opscrew/plan.yaml, then run the command again.`,
      };
      const deps = await depsAt(origin);
      // No client: a call to the platform would fail another way.
      await expect(setupGitPlatform(deps, plan)).rejects.toMatchObject(refusal);
      // Every other render of the workflow stops too.
      await expect(
        deploymentRenderContext(deps, {
          plan,
          requirements: undefined,
          github: { owner: "team", repo: "shop" },
          deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew",
          cloudflare: undefined,
        }),
      ).rejects.toMatchObject(refusal);
    }
  });

  it("names the platform, not cicd.host, when origin is on another platform", async () => {
    const plan = forge("forgejo-actions");
    const deps = await depsAt("https://github.com/acme/shop.git");
    const refusal = {
      code: "PHASE_PRECONDITION",
      message:
        "The plan targets Forgejo (forgejo-actions), but origin points to GitHub (github.com/acme/shop).",
      hint: `If the project deploys from GitHub now, run \`opscrew design --set cicd.provider=github-actions\` once: it changes the plan to GitHub and keeps the rest. Otherwise: ${gitPlatform("forgejo").texts.remoteFixHint}`,
    };
    await expect(setupGitPlatform(deps, plan)).rejects.toMatchObject(refusal);
    await expect(
      deploymentRenderContext(deps, {
        plan,
        requirements: undefined,
        github: { owner: "acme", repo: "shop" },
        deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew",
        cloudflare: undefined,
      }),
    ).rejects.toMatchObject(refusal);
  });

  it("goes on with the same instance, whose https port an SSH origin may leave out", async () => {
    const client = {
      getRepo: async () => ({ fullPath: "team/shop", defaultBranch: "main", private: true }),
      environmentCapability: async () => ({ available: false, protectedAvailable: false }),
    } as unknown as GitPlatformClient;
    for (const [plan, origin] of [
      [forge("forgejo-actions"), "https://codeberg.org/team/shop.git"],
      [forge("forgejo-actions", "git.example.com:3000"), "git@git.example.com:team/shop.git"],
      [forge("gitea-actions", "code.example.com:3443"), "git@code.example.com:team/shop.git"],
    ] as const) {
      const setup = await setupGitPlatform(await depsAt(origin), plan, { client });
      expect(setup.remote.fullPath).toBe("team/shop");
    }
  });
});

function azurePlan(cicd: Record<string, unknown> = {}) {
  return DeployPlanSchema.parse({
    ...testPlan(),
    dns: { provider: "none", proxied: false },
    cicd: {
      provider: "azure-pipelines",
      registry: "acr",
      registryHost: "acmeshop.azurecr.io",
      branch: "main",
      workflowPath: undefined,
      ...cicd,
    },
  });
}

/** A fake Azure DevOps client recording the calls provision makes, in order. */
function recordingAzureClient(calls: string[], overrides: Record<string, unknown> = {}) {
  return {
    getRepo: async () => ({
      fullPath: "acme/Shop/web",
      defaultBranch: "main",
      private: true,
      webUrl: "https://dev.azure.com/acme/Shop/_git/web",
    }),
    environmentCapability: async () => ({ available: true, protectedAvailable: true }),
    secretExists: async () => false,
    restrictPipelineVariables: async () => {
      calls.push("restrictPipelineVariables");
    },
    ensureEnvironment: async (_r: unknown, name: string) => {
      calls.push(`ensureEnvironment ${name}`);
    },
    ensurePipeline: async (_r: unknown, input: Record<string, string>) => {
      calls.push(`ensurePipeline ${input.workflowFile} ${input.environment} ${input.branch}`);
    },
    setSecret: async (_r: unknown, name: string, _v: string, o?: { environment?: string }) => {
      calls.push(`setSecret ${name}@${o?.environment}`);
    },
    deleteSecret: async (_r: unknown, name: string) => {
      calls.push(`deleteSecret ${name}`);
    },
    findOpenChangeRequest: async () => undefined,
    createChangeRequest: async () => ({
      number: 7,
      url: "https://dev.azure.com/acme/Shop/_git/web/pullrequest/7",
      title: "Add OpsCrew deployment setup for shop",
      head: DEPLOY_SETUP_BRANCH,
      base: "main",
    }),
    ...overrides,
  } as unknown as GitPlatformClient;
}

const AZURE_SERVICES = {
  host: "dev.azure.com",
  owner: "acme/Shop",
  repo: "web",
  fullPath: "acme/Shop/web",
};

describe("the approval for a Forgejo or Gitea registry token", () => {
  it.each([
    ["forgejo", "codeberg.org", undefined],
    ["gitea", "gitea.com", undefined],
    ["forgejo", "git.example.com", "registry.example.com:5050"],
  ] as const)("names %s's registry, only with a token", async (id, host, registryHost) => {
    const base = testPlan();
    const platform = gitPlatform(id);
    const plan = DeployPlanSchema.parse({
      ...base,
      supplyChain: { ...base.supplyChain, sign: false },
      cicd: {
        provider: platform.cicdProvider,
        registry: platform.registryId,
        branch: "main",
        host,
        ...(registryHost === undefined ? {} : { registryHost }),
      },
    });
    const setup = {
      platform,
      remote: { host, owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client: { environmentCapability: async () => ({ available: false }) },
    } as unknown as Parameters<typeof setPlatformDeploySecrets>[1];
    const detailsWith = async (secrets: Record<string, string>) => {
      const denied = new ScriptedApprovalHandler(() => false);
      const deps = await createTestPhaseDeps({ approvalHandler: denied });
      await expect(setPlatformDeploySecrets(deps, setup, plan, { secrets })).rejects.toMatchObject({
        code: "APPROVAL_REFUSED",
      });
      return denied.requests[0]?.details ?? "";
    };
    const token = fakeSecret("github-token", "forge-registry");
    const details = await detailsWith({
      OPSCREW_HOST: "198.51.100.10",
      OPSCREW_REGISTRY_TOKEN: token,
    });
    expect(details).toContain(
      `The pipeline pushes the image to the registry ${registryHost ?? host}, logging in with OPSCREW_REGISTRY_TOKEN.`,
    );
    expect(details).not.toContain(token);
    expect(await detailsWith({ OPSCREW_HOST: "198.51.100.10" })).not.toContain("registry");
  });
});

const REMOTES = {
  gitlab: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
  forgejo: { host: "codeberg.org", owner: "acme", repo: "shop", fullPath: "acme/shop" },
  gitea: { host: "gitea.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
  "azure-devops": AZURE_SERVICES,
  bitbucket: { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" },
};
type HostId = keyof typeof REMOTES;

/** The test plan of an app whose repository is on `id`. */
function platformPlan(id: HostId, deployment: Record<string, unknown> = {}) {
  const base = testPlan();
  const { cicdProvider, registryId } = gitPlatform(id);
  const plan =
    id === "azure-devops"
      ? azurePlan()
      : {
          ...base,
          dns: { provider: "none", proxied: false },
          cicd: {
            provider: cicdProvider,
            registry: registryId,
            branch: "main",
            workflowPath: undefined,
          },
        };
  return DeployPlanSchema.parse({ ...plan, deployment: { ...base.deployment, ...deployment } });
}

/** `id`'s repository with a fake client that records in `calls` what it changes, in order. */
function platformSetup(id: HostId, calls: string[], overrides: Record<string, unknown> = {}) {
  const azure = id === "azure-devops";
  const client = recordingAzureClient(calls, {
    ...(azure
      ? {
          limitRepositorySecrets: async (_r: unknown, input: { branch: string }) => {
            calls.push(`limitRepositorySecrets ${input.branch}`);
          },
        }
      : { ensurePipeline: undefined }),
    ...(azure || id === "gitlab" ? {} : { restrictPipelineVariables: undefined }),
    ...(id === "forgejo" || id === "gitea"
      ? {
          environmentCapability: async () => ({ available: false, protectedAvailable: false }),
        }
      : {}),
    ...overrides,
  });
  return {
    platform: gitPlatform(id),
    remote: REMOTES[id],
    client,
    defaultBranch: "main",
    containerImage: "registry.example.com/acme/shop",
  };
}

describe("the pipeline's agent pool on Azure DevOps", () => {
  const store = async (authorisePool: () => Promise<void>, pool?: string) => {
    const plan = azurePlan(pool === undefined ? {} : { pool });
    const calls: string[] = [];
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const setup = platformSetup("azure-devops", calls, {
      authorisePool: async (_r: unknown, input: Record<string, string>) => {
        calls.push(`authorisePool ${input.workflowFile} ${input.pool}`);
        await authorisePool();
      },
    });
    await setPlatformDeploySecrets(deps, setup, plan, {
      environment: "production",
      secrets: { OPSCREW_HOST: "198.51.100.10" },
    });
    return { calls, details: handler.requests[0]?.details ?? "", said: deps.reporter.text() };
  };

  it("is opened to the registered pipeline after the approval names it", async () => {
    const { calls, details } = await store(async () => {}, "Home");
    expect(calls).toEqual([
      "restrictPipelineVariables",
      "ensurePipeline .azure-pipelines/opscrew-deploy.yml production main",
      "authorisePool .azure-pipelines/opscrew-deploy.yml Home",
      "setSecret OPSCREW_HOST@production",
    ]);
    expect(details).toContain("It lets this pipeline use the agent pool Home too");
  });

  it("isn't touched without cicd.pool", async () => {
    const { calls, details } = await store(async () => {});
    expect(calls.join()).not.toContain("authorisePool");
    expect(details).not.toContain("agent pool");
  });

  it("only warns, with what to do, when Azure DevOps refuses", async () => {
    const { calls, said } = await store(async () => {
      throw new OpsCrewError("CREDENTIALS_INVALID", "Refused.", { hint: "Permit it yourself." });
    }, "Home");
    expect(said).toContain("Refused. Permit it yourself.");
    expect(calls.at(-1)).toBe("setSecret OPSCREW_HOST@production");
  });
});

describe("git-platform agents integration (Azure DevOps, 059)", () => {
  it("lists the registry, the pipeline's resources and the project-wide setting, then calls in FR-5919's order", async () => {
    const plan = azurePlan();
    const calls: string[] = [];
    const setup = {
      platform: gitPlatform("azure-devops"),
      remote: AZURE_SERVICES,
      client: recordingAzureClient(calls),
    } as Parameters<typeof setPlatformDeploySecrets>[1];
    const registryUser = "acmeshop";
    const registryToken = fakeSecret("github-token", "azure-registry");
    const secrets = {
      OPSCREW_HOST: "198.51.100.10",
      OPSCREW_REGISTRY_USER: registryUser,
      OPSCREW_REGISTRY_TOKEN: registryToken,
    };

    const denied = new ScriptedApprovalHandler(() => false);
    const deniedDeps = await createTestPhaseDeps({ approvalHandler: denied });
    await expect(
      setPlatformDeploySecrets(deniedDeps, setup, plan, {
        environment: gitlabEnvironmentName(plan),
        branch: plan.cicd.branch,
        secrets,
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(calls).toEqual([]);
    const details = denied.requests[0]?.details ?? "";
    expect(details).toContain(
      "The pipeline pushes the image to your registry acr (acmeshop.azurecr.io), logging in with OPSCREW_REGISTRY_USER and OPSCREW_REGISTRY_TOKEN.",
    );
    expect(details).toContain(
      "Registers the pipeline .azure-pipelines/opscrew-deploy.yml in the folder \\OpsCrew\\web and lets only it, and only from the branch main, use the variable group opscrew-web-production, the deploy key's secure file opscrew-web-production-ssh-key and the environment opscrew-web-production; no other pipeline may use them.",
    );
    expect(details).toContain(
      "Turns off pipeline variables in the project holding acme/Shop/web: no one can set a variable when starting a pipeline. This applies to every pipeline in that project, your own included.",
    );
    expect(details).not.toContain(registryToken);

    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await setPlatformDeploySecrets(deps, setup, plan, {
      environment: gitlabEnvironmentName(plan),
      branch: plan.cicd.branch,
      secrets,
    });
    expect(calls).toEqual([
      "restrictPipelineVariables",
      "ensurePipeline .azure-pipelines/opscrew-deploy.yml production main",
      "setSecret OPSCREW_HOST@production",
      "setSecret OPSCREW_REGISTRY_TOKEN@production",
      "setSecret OPSCREW_REGISTRY_USER@production",
    ]);
  });

  it("gives ensurePipeline a further app's environment's file, environment and branch", async () => {
    const base = azurePlan({ branch: "release" });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, key: "docs", name: "docs-staging" },
      environment: { name: "staging", secrets: "prefixed" },
      cicd: { ...base.cicd, workflowPath: undefined },
    });
    const calls: string[] = [];
    const setup = {
      platform: gitPlatform("azure-devops"),
      remote: AZURE_SERVICES,
      client: recordingAzureClient(calls),
    } as Parameters<typeof setPlatformDeploySecrets>[1];
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    await setPlatformDeploySecrets(deps, setup, plan, {
      environment: gitlabEnvironmentName(plan),
      secrets: { OPSCREW_HOST: "198.51.100.10" },
    });
    expect(calls).toContain(
      "ensurePipeline .azure-pipelines/opscrew-deploy-docs-staging.yml docs-staging release",
    );
    expect(handler.requests[0]?.details).toContain(
      "the variable group opscrew-web-docs-staging, the deploy key's secure file opscrew-web-docs-staging-ssh-key and the environment opscrew-web-docs-staging",
    );
  });

  it("stores nothing when restrictPipelineVariables or ensurePipeline refuses (fail closed)", async () => {
    const plan = azurePlan();
    for (const method of ["restrictPipelineVariables", "ensurePipeline"]) {
      const calls: string[] = [];
      const refusal = new OpsCrewError("CREDENTIALS_INVALID", `Azure DevOps refused ${method}.`);
      const setup = {
        platform: gitPlatform("azure-devops"),
        remote: AZURE_SERVICES,
        client: recordingAzureClient(calls, {
          [method]: async () => {
            throw refusal;
          },
        }),
      } as Parameters<typeof setPlatformDeploySecrets>[1];
      const deps = await createTestPhaseDeps({
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      await expect(
        setPlatformDeploySecrets(deps, setup, plan, {
          environment: gitlabEnvironmentName(plan),
          secrets: { OPSCREW_HOST: "198.51.100.10" },
        }),
      ).rejects.toBe(refusal);
      expect(calls.filter((c) => c.startsWith("setSecret"))).toEqual([]);
    }
  });

  it("reads the registry login before any change: both required on Azure Pipelines, the token optional on Forgejo, none elsewhere", async () => {
    const plan = azurePlan();
    const registryToken = fakeSecret("github-token", "azure-registry-login");
    for (const env of [
      { OPSCREW_REGISTRY_TOKEN: registryToken },
      { OPSCREW_REGISTRY_USER: "acmeshop" },
      { OPSCREW_REGISTRY_USER: " ", OPSCREW_REGISTRY_TOKEN: registryToken },
    ]) {
      const deps = await createTestPhaseDeps({ env });
      expect(() => registryLoginSecrets(deps, plan)).toThrow(
        expect.objectContaining({
          code: "CREDENTIALS_MISSING",
          message: expect.stringContaining("acmeshop.azurecr.io"),
          hint: expect.stringContaining("OPSCREW_REGISTRY_USER"),
        }),
      );
    }
    const deps = await createTestPhaseDeps({
      env: { OPSCREW_REGISTRY_USER: "acmeshop", OPSCREW_REGISTRY_TOKEN: registryToken },
    });
    expect(registryLoginSecrets(deps, plan)).toEqual({
      OPSCREW_REGISTRY_USER: "acmeshop",
      OPSCREW_REGISTRY_TOKEN: registryToken,
    });
    expect(deps.redactor.redact(`token ${registryToken}`)).not.toContain(registryToken);

    const forgejo = DeployPlanSchema.parse({
      ...plan,
      cicd: { provider: "forgejo-actions", registry: "forgejo-registry", branch: "main" },
    });
    expect(registryLoginSecrets(await createTestPhaseDeps({ env: {} }), forgejo)).toEqual({});
    expect(
      registryLoginSecrets(
        await createTestPhaseDeps({ env: { OPSCREW_REGISTRY_TOKEN: registryToken } }),
        forgejo,
      ),
    ).toEqual({ OPSCREW_REGISTRY_TOKEN: registryToken });
    expect(registryLoginSecrets(deps, gitlabPlan())).toEqual({});
  });

  it("knows for each Git host the registry login its deploys need (119)", async () => {
    const token = fakeSecret("github-token", "registry-login-by-host");
    const names = ["OPSCREW_REGISTRY_USER", "OPSCREW_REGISTRY_TOKEN"];
    const cases: [cicd: Record<string, unknown>, stored: string[], pushes?: string][] = [
      [{ provider: "github-actions" }, []],
      [{ provider: "gitlab-ci" }, []],
      [{ provider: "forgejo-actions" }, names.slice(1)],
      [{ provider: "gitea-actions" }, names.slice(1)],
      [
        { provider: "azure-pipelines", registryHost: "acmeshop.azurecr.io" },
        names,
        "Azure Pipelines pushes the image to your registry acmeshop.azurecr.io",
      ],
      [{ provider: "bitbucket-pipelines", registry: "bitbucket-packages" }, []],
      [
        {
          provider: "bitbucket-pipelines",
          registry: "docker-hub",
          registryHost: "docker.io/acme",
        },
        names,
        "Bitbucket Pipelines pushes the image to your registry docker.io/acme",
      ],
    ];
    expect(new Set(cases.map(([cicd]) => cicd.provider))).toEqual(new Set(CICD_PROVIDERS));
    for (const [cicd, stored, pushes] of cases) {
      const about = JSON.stringify(cicd);
      const plan = DeployPlanSchema.parse({
        ...testPlan(),
        dns: { provider: "none", proxied: false },
        cicd: { branch: "main", ...cicd },
      });
      const env = { OPSCREW_REGISTRY_USER: "acmeshop", OPSCREW_REGISTRY_TOKEN: token };
      const deps = await createTestPhaseDeps({ env });
      expect(Object.keys(registryLoginSecrets(deps, plan)), about).toEqual(stored);
      const none = await createTestPhaseDeps({ env: {} });
      if (pushes === undefined) expect(registryLoginSecrets(none, plan), about).toEqual({});
      else expect(() => registryLoginSecrets(none, plan), about).toThrow(`${pushes}, but `);
    }
  });

  it("refuses an Azure DevOps Server plan without cicd.pool before reading the repository", async () => {
    const calls: string[] = [];
    const client = recordingAzureClient(calls, {
      getRepo: async () => {
        calls.push("getRepo");
        return {
          fullPath: "tfs/DefaultCollection/Shop/web",
          defaultBranch: "main",
          private: true,
        };
      },
    });
    const deps = await createTestPhaseDeps({
      runner: gitRunner("https://tfs.corp.example/tfs/DefaultCollection/Shop/_git/web"),
    });
    await expect(setupGitPlatform(deps, azurePlan(), { client })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Azure DevOps Server (tfs.corp.example)"),
      hint: expect.stringContaining("cicd.pool"),
    });
    expect(calls).toEqual([]);

    const setup = await setupGitPlatform(deps, azurePlan({ pool: "linux-docker" }), { client });
    expect(setup.remote.owner).toBe("tfs/DefaultCollection/Shop");
    expect(setup.containerImage).toBe("acmeshop.azurecr.io/web");
    // Services has hosted agents: no pool needed.
    const services = await createTestPhaseDeps({
      runner: gitRunner("https://dev.azure.com/acme/Shop/_git/web"),
    });
    expect((await setupGitPlatform(services, azurePlan(), { client })).remote).toEqual(
      AZURE_SERVICES,
    );
  });

  it("reads environments and the environment's resources at setup, so a refusal comes before any change", async () => {
    const reads: string[] = [];
    const client = recordingAzureClient([], {
      environmentCapability: async () => {
        reads.push("environmentCapability");
        return { available: true, protectedAvailable: true };
      },
      secretExists: async (_r: unknown, name: string, o?: { environment?: string }) => {
        reads.push(`secretExists ${name}@${o?.environment}`);
        return false;
      },
    });
    const deps = await createTestPhaseDeps({
      runner: gitRunner("https://dev.azure.com/acme/Shop/_git/web"),
    });
    await setupGitPlatform(deps, azurePlan(), { client });
    expect(reads).toEqual(["environmentCapability", "secretExists OPSCREW_HOST@production"]);

    // An Azure DevOps Server without the environments API, or a resource of OpsCrew's name that
    // OpsCrew didn't create, stops setup.
    for (const method of ["environmentCapability", "secretExists"]) {
      const refusal = new OpsCrewError("PHASE_PRECONDITION", `Refused in ${method}.`);
      const refusing = recordingAzureClient([], {
        [method]: async () => {
          throw refusal;
        },
      });
      await expect(setupGitPlatform(deps, azurePlan(), { client: refusing })).rejects.toBe(refusal);
    }
  });

  it("refuses, for GitLab CI and Azure Pipelines, every edge that needs OpsCrew's origin header (plan-schema's list matches the edges')", () => {
    for (const edge of EDGE_PROVIDERS.filter((e) => e.id !== "cloudflare")) {
      const plan = (provider: string) => ({
        ...testPlan(),
        dns: {
          provider: edge.id === "gcore" ? "bunny" : "gcore",
          edge: edge.id,
          domain: "shop.example.com",
          proxied: true,
        },
        security: { ...testPlan().security, httpAllowedFrom: "edge" },
        cicd: { provider, registryHost: "acmeshop.azurecr.io", branch: "main" },
      });
      const github = DeployPlanSchema.parse(plan("github-actions"));
      for (const provider of ["gitlab-ci", "azure-pipelines"]) {
        expect(DeployPlanSchema.safeParse(plan(provider)).success, `${edge.id} ${provider}`).toBe(
          !usesSharedOriginHeader(github),
        );
      }
    }
  });

  it("skips registry credentials for a native LinuxGSM pipeline", async () => {
    const deps = await createTestPhaseDeps({ env: {} });
    const base = azurePlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript: "armarserver" } },
    });
    expect(registryLoginSecrets(deps, plan)).toEqual({});
  });

  it("only warns about a missing registry login in a --plan-only run, which changes nothing", async () => {
    const deps = await createTestPhaseDeps({ env: { OPSCREW_REGISTRY_USER: "acmeshop" } });
    expect(registryLoginSecrets(deps, azurePlan(), { planOnly: true })).toEqual({});
    expect(deps.reporter.text()).toContain(
      "Azure Pipelines pushes the image to your registry acmeshop.azurecr.io, but OPSCREW_REGISTRY_TOKEN is not set. Set OPSCREW_REGISTRY_USER",
    );
    expect(deps.reporter.text()).toContain("before `opscrew provision` stores the deploy secrets.");
  });

  it.skipIf(!findExecutable("git"))(
    "runs runProvision end-to-end for an Azure Pipelines plan: the registry login stored, the calls in order",
    async () => {
      const azureToken = fakeSecret("azure-devops-token", "provision-azure");
      const registryToken = fakeSecret("github-token", "provision-azure-registry");
      const hcloud = fakeSecret("hcloud-token", "provision-azure");
      const stripe = fakeSecret("stripe-live-key", "provision-azure");
      const plan = azurePlan();
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "https://dev.azure.com/acme/Shop/_git/web",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);
      const env = {
        ...process.env,
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        HCLOUD_TOKEN: hcloud,
        AZURE_DEVOPS_TOKEN: azureToken,
        OPSCREW_APP_ENV_FILE: "production.env",
      };
      const run = async (
        extra: Record<string, string>,
        calls: string[],
        handler: ScriptedApprovalHandler,
        engine: FakeEngine,
        overrides: Record<string, unknown> = {},
      ) =>
        runProvision(
          await createTestPhaseDeps({
            root: project.root,
            env: { ...env, ...extra },
            runner: projectRunner(),
            approvalHandler: handler,
          }),
          {
            services: {
              otherApps: { inspect: noOtherApps },
              engine: async () => engine,
              provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
              tcpConnect: async () => true,
              remote: readyRemote,
              sleep: async () => undefined,
              sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
              gitPlatform: recordingAzureClient(calls, overrides),
            },
          },
        );

      // Without the registry's token: refused before any approval or change.
      const refusedCalls: string[] = [];
      const refusedHandler = new ScriptedApprovalHandler(() => true);
      const refusedEngine = new FakeEngine();
      await expect(
        run({ OPSCREW_REGISTRY_USER: "acmeshop" }, refusedCalls, refusedHandler, refusedEngine),
      ).rejects.toMatchObject({
        code: "CREDENTIALS_MISSING",
        message: expect.stringContaining("OPSCREW_REGISTRY_TOKEN"),
      });
      expect(refusedHandler.requests).toEqual([]);
      expect(refusedEngine.applied).toEqual([]);
      expect(refusedCalls).toEqual([]);

      // An Azure DevOps Server without the environments API, or a group, environment or key file
      // of OpsCrew's name it didn't create: refused before the infrastructure is applied.
      for (const method of ["environmentCapability", "secretExists"]) {
        const handler = new ScriptedApprovalHandler(() => true);
        const engine = new FakeEngine();
        const login = { OPSCREW_REGISTRY_USER: "acmeshop", OPSCREW_REGISTRY_TOKEN: registryToken };
        await expect(
          run(login, [], handler, engine, {
            [method]: async () => {
              throw new OpsCrewError("PHASE_PRECONDITION", `Refused in ${method}.`);
            },
          }),
        ).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
        expect(handler.requests.map((r) => r.kind)).not.toContain("iac-apply");
        expect(engine.applied).toEqual([]);
      }

      const calls: string[] = [];
      const handler = new ScriptedApprovalHandler(() => true);
      const result = await run(
        { OPSCREW_REGISTRY_USER: "acmeshop", OPSCREW_REGISTRY_TOKEN: registryToken },
        calls,
        handler,
        new FakeEngine(),
      );
      expect(handler.requests.map((r) => r.kind)).toEqual([
        "repo-write",
        "iac-apply",
        "github-secrets",
        "git-push",
        "pull-request",
      ]);
      expect(result).toMatchObject({
        applied: true,
        branch: DEPLOY_SETUP_BRANCH,
        pushed: true,
        prUrl: "https://dev.azure.com/acme/Shop/_git/web/pullrequest/7",
      });
      const first = calls.findIndex((c) => c.startsWith("setSecret"));
      expect(calls.slice(0, first)).toEqual([
        "restrictPipelineVariables",
        "ensurePipeline .azure-pipelines/opscrew-deploy.yml production main",
      ]);
      expect(calls).toContain("setSecret OPSCREW_REGISTRY_USER@production");
      expect(calls).toContain("setSecret OPSCREW_REGISTRY_TOKEN@production");
      expect(calls).toContain("setSecret OPSCREW_SSH_PRIVATE_KEY@production");
      const secretsApproval = handler.requests.find((r) => r.kind === "github-secrets");
      expect(secretsApproval?.details).toContain("acr (acmeshop.azurecr.io)");
      expect(secretsApproval?.details).not.toContain(registryToken);
      const pipeline = await readFile(
        join(project.root, ".azure-pipelines/opscrew-deploy.yml"),
        "utf8",
      );
      expect(pipeline).toContain("group: opscrew-web-production");
      expect(pipeline).not.toContain(registryToken);
    },
  );
});

describe("Actions-style secret delivery on GitLab and Forgejo/Gitea (#126 C2)", () => {
  function unusedSealedSink(): { sink: SealedSecretSink; calls: string[] } {
    const calls: string[] = [];
    const sink: SealedSecretSink = {
      async seal(name) {
        calls.push(`seal:${name}`);
        throw new Error(`Non-GitHub run must never seal ${name} into GitHub report.json`);
      },
      recordDelete(name) {
        calls.push(`delete:${name}`);
        throw new Error(`Non-GitHub run must never record GitHub delete for ${name}`);
      },
      entries: () => [],
      deletedEntries: () => [],
    };
    return { sink, calls };
  }

  it("refuses storePlatformRecoveryKey cleanly on approval denial with zero mutations", async () => {
    const calls: string[] = [];
    const client = {
      getRepo: async () => ({ defaultBranch: "main" }),
      environmentCapability: async () => ({
        available: true,
        protectedAvailable: false,
        branchProtected: true,
      }),
      secretExists: async () => false,
      restrictPipelineVariables: async () => {
        calls.push("restrict");
      },
      setSecret: async () => {
        calls.push("setSecret");
      },
    } as unknown as GitPlatformClient;
    const setup = {
      platform: gitPlatform("gitlab"),
      remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client,
      defaultBranch: "main",
    };
    const identity = fakeSecret("age", "c2-refuse");
    const handler = new ScriptedApprovalHandler(() => false);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });

    await expect(
      storePlatformRecoveryKey(deps, setup, identity, "provision"),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(calls).toEqual([]);
    expect(handler.requests[0]?.details).toContain(RECOVERY_KEY_SECRET);
    expect(handler.requests[0]?.details).not.toContain(identity);
  });

  it.skipIf(!findExecutable("git"))(
    "writes GitLab deploy variables (masked, hidden, protected, raw) and OPSCREW_RECOVERY_KEY via GitLab API in Actions-style runs without sealing to GitHub",
    async () => {
      const token = fakeSecret("gitlab-token", "c2-gitlab");
      const hcloud = fakeSecret("hcloud-token", "c2-gitlab");
      const stripe = fakeSecret("stripe-live-key", "c2-gitlab");
      const plan = gitlabPlan();
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "https://gitlab.com/acme/shop.git",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);

      const createdPayloads = new Map<string, Record<string, unknown>>();
      const { fetch } = fakeFetch(
        {
          "PUT /projects/acme%2Fshop": {
            body: { id: 42, ci_pipeline_variables_minimum_override_role: "no_one_allowed" },
          },
          "GET /projects/acme%2Fshop": {
            body: {
              id: 42,
              path_with_namespace: "acme/shop",
              default_branch: "main",
              visibility: "private",
              web_url: "https://gitlab.com/acme/shop",
            },
          },
          "GET /projects/acme%2Fshop/protected_environments": {
            status: 403,
            body: { message: "403 Forbidden" },
          },
          "GET /projects/acme%2Fshop/repository/branches/main": {
            body: { name: "main", protected: true },
          },
          "GET /projects/acme%2Fshop/environments": { body: [] },
          "POST /projects/acme%2Fshop/environments": {
            status: 201,
            body: { id: 1, name: "production" },
          },
          "GET /projects/acme%2Fshop/merge_requests": { body: [] },
          "POST /projects/acme%2Fshop/merge_requests": {
            status: 201,
            body: {
              iid: 21,
              web_url: "https://gitlab.com/acme/shop/-/merge_requests/21",
              title: "Add OpsCrew deployment setup for shop",
              source_branch: DEPLOY_SETUP_BRANCH,
              target_branch: "main",
            },
          },
        },
        { base: "https://gitlab.com/api/v4" },
      );

      const gitlabFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && /\/projects\/acme%2Fshop\/variables(?:$|\?)/.test(url)) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          createdPayloads.set(String(payload.key), payload);
          return new Response(JSON.stringify({ key: payload.key }), { status: 201 });
        }
        const match = /\/projects\/acme%2Fshop\/variables\/([^/?]+)/.exec(url);
        if (match && (method === "GET" || method === "PUT")) {
          const key = decodeURIComponent(match[1] as string);
          if (method === "GET") {
            return new Response(
              JSON.stringify(createdPayloads.has(key) ? { key } : { message: "404" }),
              { status: createdPayloads.has(key) ? 200 : 404 },
            );
          }
          return new Response(JSON.stringify({ message: "404" }), { status: 404 });
        }
        return fetch(input, init);
      };

      const sops = new FakeSops();
      const { sink, calls: sealedCalls } = unusedSealedSink();
      const handler = new ScriptedApprovalHandler(() => true);
      const zone = new FakeZone();
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: {
          ...process.env,
          OPSCREW_ACTIONS_RUN: "1",
          OPSCREW_SOPS_BIN: FAKE_SOPS,
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          HCLOUD_TOKEN: hcloud,
          GITLAB_TOKEN: token,
          OPSCREW_APP_ENV_FILE: "production.env",
        },
        runner: sops.runner(projectRunner()),
        approvalHandler: handler,
        fetch: gitlabFetch,
        sealedSecrets: sink,
      });

      const result = await runProvision(deps, {
        services: {
          otherApps: { inspect: noOtherApps },
          engine: async () => new FakeEngine(),
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(zone),
        },
      });

      expect(result.applied).toBe(true);
      expect(sealedCalls).toEqual([]);
      expect(sink.entries()).toEqual([]);

      // Single-line deploy variable: masked, hidden, protected, raw, scoped to production.
      expect(createdPayloads.get("OPSCREW_HOST")).toMatchObject({
        key: "OPSCREW_HOST",
        variable_type: "env_var",
        masked: true,
        masked_and_hidden: true,
        protected: true,
        raw: true,
        environment_scope: "production",
      });
      // Multi-line deploy secrets: file variable, protected, raw (GitLab forbids masking multi-line).
      expect(createdPayloads.get("OPSCREW_SSH_PRIVATE_KEY")).toMatchObject({
        key: "OPSCREW_SSH_PRIVATE_KEY",
        variable_type: "file",
        masked: false,
        protected: true,
        raw: true,
        environment_scope: "production",
      });
      expect(createdPayloads.get("OPSCREW_APP_ENV")).toMatchObject({
        key: "OPSCREW_APP_ENV",
        variable_type: "file",
        masked: false,
        protected: true,
        raw: true,
        environment_scope: "production",
      });

      // Recovery key stored directly on GitLab as masked, hidden, protected, raw project variable.
      const recoveryVar = createdPayloads.get(RECOVERY_KEY_SECRET);
      expect(recoveryVar).toMatchObject({
        key: RECOVERY_KEY_SECRET,
        variable_type: "env_var",
        masked: true,
        masked_and_hidden: true,
        protected: true,
        raw: true,
        environment_scope: "*",
      });
      const recoveryIdentity = String(recoveryVar?.value ?? "");
      expect(recoveryIdentity).toMatch(AGE_IDENTITY_LINE);
      expect(ageKeyKind(recoveryIdentity)).toBe(
        agePostQuantumAvailable() ? "post-quantum" : "legacy",
      );

      // Recovery copy files were encrypted to that age key's recipient and written to the repo.
      const sopsYaml = await readFile(join(project.root, "opscrew/.sops.yaml"), "utf8");
      expect(sopsYaml).toContain(ageRecipientOf(recoveryIdentity));
      const encryptedCopy = await readFile(join(project.root, "opscrew/secrets.sops.json"), "utf8");
      expect(encryptedCopy).not.toContain(recoveryIdentity);
      expect(encryptedCopy).not.toContain(stripe);

      // Zero plaintext leakage in reporter, approvals, or audit log.
      const visible = [
        deps.reporter.text(),
        JSON.stringify(handler.requests),
        JSON.stringify(deps.audit.entries),
      ].join("\n");
      expect(visible).not.toContain(recoveryIdentity);
      expect(visible).not.toContain(stripe);
    },
  );

  it.skipIf(!findExecutable("git"))(
    "writes Forgejo Actions secrets and OPSCREW_RECOVERY_KEY via the Actions secrets API in Actions-style runs without sealing to GitHub",
    async () => {
      const token = fakeSecret("forgejo-token", "c2-forgejo");
      const hcloud = fakeSecret("hcloud-token", "c2-forgejo");
      const stripe = fakeSecret("stripe-live-key", "c2-forgejo");
      const plan = DeployPlanSchema.parse({
        ...testPlan(),
        dns: { provider: "none", proxied: false },
        cicd: {
          provider: "forgejo-actions",
          registry: "forgejo-registry",
          branch: "main",
          workflowPath: undefined,
        },
      });
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "https://codeberg.org/alice/shop.git",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);

      const storedSecrets = new Map<string, string>();
      const { fetch } = fakeFetch(
        {
          "GET /repos/alice/shop": {
            body: {
              id: 77,
              full_name: "alice/shop",
              default_branch: "main",
              private: true,
              html_url: "https://codeberg.org/alice/shop",
            },
          },
          "GET /repos/alice/shop/pulls": { body: [] },
          "POST /repos/alice/shop/pulls": {
            status: 201,
            body: {
              number: 19,
              html_url: "https://codeberg.org/alice/shop/pulls/19",
              title: "Add OpsCrew deployment setup for shop",
              head: { ref: DEPLOY_SETUP_BRANCH },
              base: { ref: "main" },
            },
          },
        },
        { base: "https://codeberg.org/api/v1" },
      );

      const forgejoFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && /\/repos\/alice\/shop\/actions\/secrets\?/.test(url)) {
          return new Response(JSON.stringify([...storedSecrets.keys()].map((name) => ({ name }))), {
            status: 200,
          });
        }
        const putMatch = /\/repos\/alice\/shop\/actions\/secrets\/([^/?]+)/.exec(url);
        if (method === "PUT" && putMatch) {
          const name = decodeURIComponent(putMatch[1] as string);
          const payload = JSON.parse(String(init?.body ?? "{}")) as { data: string };
          storedSecrets.set(name, payload.data);
          return new Response(null, { status: 204 });
        }
        return fetch(input, init);
      };

      const sops = new FakeSops();
      const { sink, calls: sealedCalls } = unusedSealedSink();
      const handler = new ScriptedApprovalHandler(() => true);
      const zone = new FakeZone();
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: {
          ...process.env,
          OPSCREW_ACTIONS_RUN: "1",
          OPSCREW_SOPS_BIN: FAKE_SOPS,
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          HCLOUD_TOKEN: hcloud,
          FORGEJO_TOKEN: token,
          OPSCREW_APP_ENV_FILE: "production.env",
        },
        runner: sops.runner(projectRunner()),
        approvalHandler: handler,
        fetch: forgejoFetch,
        sealedSecrets: sink,
      });

      const result = await runProvision(deps, {
        services: {
          otherApps: { inspect: noOtherApps },
          engine: async () => new FakeEngine(),
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(zone),
        },
      });

      expect(result.applied).toBe(true);
      expect(sealedCalls).toEqual([]);
      expect(sink.entries()).toEqual([]);
      expect(storedSecrets.has("OPSCREW_HOST")).toBe(true);
      expect(storedSecrets.has("OPSCREW_SSH_PRIVATE_KEY")).toBe(true);
      expect(storedSecrets.has("OPSCREW_APP_ENV")).toBe(true);
      const recoveryIdentity = storedSecrets.get(RECOVERY_KEY_SECRET) ?? "";
      expect(recoveryIdentity).toMatch(AGE_IDENTITY_LINE);
      expect(ageKeyKind(recoveryIdentity)).toBe(
        agePostQuantumAvailable() ? "post-quantum" : "legacy",
      );

      const sopsYaml = await readFile(join(project.root, "opscrew/.sops.yaml"), "utf8");
      expect(sopsYaml).toContain(ageRecipientOf(recoveryIdentity));
      const visible = [
        deps.reporter.text(),
        JSON.stringify(handler.requests),
        JSON.stringify(deps.audit.entries),
      ].join("\n");
      expect(visible).not.toContain(recoveryIdentity);
      expect(visible).not.toContain(stripe);

      // A computer that never stored them: what it has may be older ones than the app's (#580).
      const before = new Map(storedSecrets);
      await rm(deps.paths.files.deploySecrets);
      handler.requests.length = 0;
      await expect(
        runProvision(deps, {
          services: {
            otherApps: { inspect: noOtherApps },
            engine: async () => new FakeEngine(),
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            tcpConnect: async () => true,
            remote: readyRemote,
            sleep: async () => undefined,
            sharedCloudflare: fakeSharedCloudflare(zone),
          },
        }),
      ).rejects.toThrow(/values in Forgejo.*SESSION_SECRET.*Nothing was changed/s);
      expect(handler.requests).toEqual([]);
      expect(storedSecrets).toEqual(before);
    },
  );

  it.each([undefined, "docs"])(
    "stores a preview environment's variables where its merge requests' jobs read them, and moves those an earlier OpsCrew stored elsewhere (#775, app %s)",
    async (key) => {
      const preview = previewTestPlan();
      const plan = DeployPlanSchema.parse({
        ...preview,
        app: { ...preview.app, ...(key === undefined ? {} : { key }) },
        cicd: {
          provider: "gitlab-ci",
          registry: "gitlab-registry",
          branch: "main",
          workflowPath: workflowPathFor(key, "preview", "gitlab-ci"),
          deployTags: { enabled: false },
        },
      });
      const former = gitlabEnvironmentName(plan);
      const secrets = {
        [DEPLOY_SECRETS.host]: "198.51.100.10",
        [DEPLOY_SECRETS.sshKey]: "the preview's key\n",
      };
      const names = Object.keys(secrets).map((name) => deploySecretName(plan, name));
      const vars = new Map<string, GitLabVariable>(
        names.map((name) => [`${name}@${former}`, { key: name, environment_scope: former }]),
      );
      const gitlab = fakeGitLab(vars, { branches: { main: true }, environments: [former] });
      const handler = new ScriptedApprovalHandler(() => true);
      const deps = await createTestPhaseDeps({
        env: { GITLAB_TOKEN: fakeSecret("gitlab-token", "previews") },
        runner: gitRunner("https://gitlab.com/acme/shop.git"),
        fetch: gitlab.fetch,
        approvalHandler: handler,
      });
      const ctx = await deploymentRenderContext(deps, {
        plan,
        requirements: undefined,
        github: { owner: "acme", repo: "shop" },
        deployPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey opscrew",
        cloudflare: undefined,
      });
      const pipeline = renderWorkflowFiles(plan, ctx).map(({ content }) => content);
      const environments = new Set(
        [...pipeline.join("\n").matchAll(/name: "?(review\/[^"\n]+)/g)].map(([, name = ""]) =>
          name.replace("$CI_MERGE_REQUEST_IID", "42"),
        ),
      );
      expect(environments.size).toBe(1);
      const [environment = ""] = environments;
      // What an earlier OpsCrew stored, no preview's job gets.
      expect(gitlab.jobVariables(environment, false)).toEqual([]);

      const scope = platformSecretsScope(plan);
      await setPlatformDeploySecrets(deps, await setupGitPlatform(deps, plan), plan, {
        environment: scope,
        branch: "main",
        // Even asked for, and with the deploy branch protected: a merge request's isn't.
        protected: true,
        secrets,
      });
      expect(gitlab.jobVariables(environment, false)).toEqual([...names].sort());
      expect(handler.requests.at(-1)?.details).toContain(
        `Removes the copies an earlier OpsCrew stored in the environment ${former}:`,
      );
      // Each is in its new place before the first old one goes; no environment has a `*` in its name.
      expect([...gitlab.changes].sort()).toEqual(
        [
          ...names.map((name) => `store ${name}@${scope}`),
          ...names.map((name) => `remove ${name}@${former}`),
        ].sort(),
      );
      expect(gitlab.changes.slice(0, 2).every((change) => change.startsWith("store "))).toBe(true);
      // Another environment's jobs get none of them.
      expect(gitlab.jobVariables("production", true)).toEqual([]);
    },
  );

  it("protects GitLab variables only on protected branches, turns existing protected variables unprotected on unprotected branches, and warns when a value cannot be masked", async () => {
    const token = fakeSecret("gitlab-token", "c2-unprotected");
    // Simulate an existing protected OPSCREW_STAGING_HOST variable on an unprotected `staging` branch.
    const existingVars = new Map<string, Record<string, unknown>>([
      [
        "OPSCREW_STAGING_HOST@staging",
        {
          key: "OPSCREW_STAGING_HOST",
          value: "198.51.100.99",
          protected: true,
          masked: true,
          environment_scope: "staging",
        },
      ],
    ]);
    const { fetch: gitlabFetch, written: writtenPayloads } = fakeGitLab(existingVars, {
      branches: { main: false, staging: false },
      environments: ["staging"],
    });

    const base = gitlabPlan();
    const stagingPlan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "shop-staging" },
      environment: { name: "staging", secrets: "prefixed" },
      cicd: { ...base.cicd, branch: "staging" },
    });
    const deps = await createTestPhaseDeps({
      env: { GITLAB_TOKEN: token },
      runner: gitRunner("https://gitlab.com/acme/shop.git"),
      fetch: gitlabFetch,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const setup = await setupGitPlatform(deps, stagingPlan);

    // 1. Unprotected branch turns existing protected OPSCREW_STAGING_HOST back to protected: false,
    //    stores new variables unprotected, notes it in the output, and warns on an unmaskable value.
    const unmaskableHost = "bad val";
    await setPlatformDeploySecrets(deps, setup, stagingPlan, {
      environment: gitlabEnvironmentName(stagingPlan),
      branch: "staging",
      protected: true,
      secrets: { OPSCREW_HOST: unmaskableHost, OPSCREW_APP_ENV: "A=1\n" },
    });
    const updatedHost = writtenPayloads.find(
      (w) => w.method === "PUT" && w.body.key === "OPSCREW_STAGING_HOST",
    );
    expect(updatedHost?.body).toMatchObject({
      key: "OPSCREW_STAGING_HOST",
      protected: false,
      masked: false,
      environment_scope: "staging",
    });
    expect(existingVars.get("OPSCREW_STAGING_HOST@staging")?.protected).toBe(false);
    expect(existingVars.get("OPSCREW_STAGING_APP_ENV@staging")?.protected).toBe(false);

    const out = deps.reporter.text();
    expect(out).toContain("Branch staging is not protected on GitLab");
    expect(out).toContain("OPSCREW_STAGING_HOST was stored in GitLab, but it is not masked");
    expect(out).toContain("at least 8 characters");
    expect(out).not.toContain(unmaskableHost);

    // 2. Recovery key at scope `*` follows the default branch (`main`, unprotected here).
    const ageIdentity = fakeSecret("age", "c2-unprotected-default");
    await storePlatformRecoveryKey(deps, setup, ageIdentity, "provision");
    expect(existingVars.get(`${RECOVERY_KEY_SECRET}@*`)).toMatchObject({
      key: RECOVERY_KEY_SECRET,
      protected: false,
      masked: true,
      masked_and_hidden: true,
      environment_scope: "*",
    });
    expect(deps.reporter.text()).toContain("Default branch main is not protected on GitLab");
    expect(deps.reporter.text()).not.toContain(ageIdentity);
  });

  it("updates app values directly through GitLab and Forgejo APIs via changePlatformAppValues without sealing to GitHub", async () => {
    const base = gitlabPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    const newSecret = fakeSecret("stripe-live-key", "c2-values");
    const { sink, calls: sealedCalls } = unusedSealedSink();
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      sealedSecrets: sink,
    });
    await writeAppValues(deps, plan, { app: { STRIPE_SECRET_KEY: "old" }, build: {} });
    await writeFile(
      deps.paths.files.deploySecrets,
      JSON.stringify({ repo: "acme/shop", names: ["OPSCREW_APP_ENV"] }),
    );

    // 1. GitLab (protected branch -> protected: true; unprotected branch -> protected: false + note)
    const gitlabCalls: Array<{ name: string; value: string; options: unknown }> = [];
    let branchProtected = true;
    const gitlabClient = {
      environmentCapability: async () => ({
        available: true,
        protectedAvailable: false,
        branchProtected,
      }),
      ensureEnvironment: async () => {},
      restrictPipelineVariables: async () => {
        gitlabCalls.push({ name: "restrict", value: "", options: undefined });
      },
      setSecret: async (_r: unknown, name: string, value: string, options?: unknown) => {
        gitlabCalls.push({ name, value, options });
        return { masked: true };
      },
      deleteSecret: async () => {},
      triggerPipeline: async () => undefined,
    } as unknown as GitPlatformClient;
    const gitlabSetup = {
      platform: gitPlatform("gitlab"),
      remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
      client: gitlabClient,
      defaultBranch: "main",
    };

    const checked = await checkValueChange(deps, plan, { set: ["STRIPE_SECRET_KEY"], unset: [] });
    await changePlatformAppValues(
      deps,
      plan,
      checked,
      { STRIPE_SECRET_KEY: newSecret },
      gitlabSetup,
    );

    expect(sealedCalls).toEqual([]);
    expect(gitlabCalls[0]?.name).toBe("restrict");
    expect(gitlabCalls[1]).toMatchObject({
      name: "OPSCREW_APP_ENV",
      options: { environment: "production", protected: true },
    });
    expect(gitlabCalls[1]?.value).toContain(`STRIPE_SECRET_KEY=${newSecret}`);
    expect(JSON.stringify(deps.audit.entries)).not.toContain(newSecret);

    // Unprotected branch on GitLab sends protected: false and notes it.
    branchProtected = false;
    const secondSecret = fakeSecret("stripe-live-key", "c2-values-unprot");
    const checkedUnprot = await checkValueChange(deps, plan, {
      set: ["STRIPE_SECRET_KEY"],
      unset: [],
    });
    await changePlatformAppValues(
      deps,
      plan,
      checkedUnprot,
      { STRIPE_SECRET_KEY: secondSecret },
      gitlabSetup,
    );
    expect(gitlabCalls.at(-1)).toMatchObject({
      name: "OPSCREW_APP_ENV",
      options: { environment: "production", protected: false },
    });
    expect(deps.reporter.text()).toContain("Branch main is not protected on GitLab");

    // 2. Forgejo (no environments, writes directly via Actions secrets API)
    const forgejoPlan = DeployPlanSchema.parse({
      ...base,
      cicd: {
        provider: "forgejo-actions",
        registry: "forgejo-registry",
        branch: "main",
        workflowPath: undefined,
      },
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    });
    const forgejoDeps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => true),
      sealedSecrets: sink,
    });
    await writeAppValues(forgejoDeps, forgejoPlan, {
      app: { STRIPE_SECRET_KEY: "old" },
      build: {},
    });
    await writeFile(
      forgejoDeps.paths.files.deploySecrets,
      JSON.stringify({ repo: "alice/shop", names: ["OPSCREW_APP_ENV"] }),
    );
    const forgejoCalls: Array<{ name: string; value: string; options: unknown }> = [];
    const forgejoClient = {
      environmentCapability: async () => ({ available: false, protectedAvailable: false }),
      ensureEnvironment: async () => {
        throw new Error("Forgejo must not call ensureEnvironment");
      },
      setSecret: async (_r: unknown, name: string, value: string, options?: unknown) => {
        forgejoCalls.push({ name, value, options });
      },
      deleteSecret: async () => {},
      triggerPipeline: async () => undefined,
    } as unknown as GitPlatformClient;
    const forgejoSetup = {
      platform: gitPlatform("forgejo"),
      remote: { host: "codeberg.org", owner: "alice", repo: "shop", fullPath: "alice/shop" },
      client: forgejoClient,
      defaultBranch: "main",
    };
    const checkedForgejo = await checkValueChange(forgejoDeps, forgejoPlan, {
      set: ["STRIPE_SECRET_KEY"],
      unset: [],
    });
    await changePlatformAppValues(
      forgejoDeps,
      forgejoPlan,
      checkedForgejo,
      { STRIPE_SECRET_KEY: newSecret },
      forgejoSetup,
    );
    expect(sealedCalls).toEqual([]);
    expect(forgejoCalls).toHaveLength(1);
    expect(forgejoCalls[0]).toMatchObject({ name: "OPSCREW_APP_ENV", options: {} });
    expect(forgejoCalls[0]?.value).toContain(`STRIPE_SECRET_KEY=${newSecret}`);
    expect(JSON.stringify(forgejoDeps.audit.entries)).not.toContain(newSecret);
  });

  it("stores secrets itself on every platform but GitHub", () => {
    expect(GIT_PLATFORMS.map((p) => [p.id, usesDirectPlatformSecrets(p.cicdProvider)])).toEqual(
      GIT_PLATFORMS.map((p) => [p.id, p.id !== "github"]),
    );
  });

  it.each([
    ["azure-devops", "production"],
    ["bitbucket", "opscrew-production"],
  ] as const)("changes the app's values on %s, in its environment", async (id, environment) => {
    const plan = platformPlan(id, { lastApplyAt: DEPLOYED_AT });
    const value = fakeSecret("stripe-live-key", `values-${id}`);
    const calls: string[] = [];
    const setup = platformSetup(id, calls);
    const change = async (answer: boolean) => {
      const handler = new ScriptedApprovalHandler(() => answer);
      const deps = await createTestPhaseDeps({ approvalHandler: handler });
      await writeAppValues(deps, plan, { app: { STRIPE_SECRET_KEY: "old" }, build: {} });
      await writeFile(
        deps.paths.files.deploySecrets,
        JSON.stringify({ repo: setup.remote.fullPath, names: ["OPSCREW_APP_ENV"] }),
      );
      const checked = await checkValueChange(deps, plan, {
        set: ["STRIPE_SECRET_KEY"],
        unset: [],
      });
      const done = changePlatformAppValues(
        deps,
        plan,
        checked,
        { STRIPE_SECRET_KEY: value },
        setup,
      );
      return { deps, handler, done };
    };

    const denied = await change(false);
    await expect(denied.done).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(calls).toEqual([]);

    const { deps, handler, done } = await change(true);
    await done;
    expect(calls).toEqual(
      id === "azure-devops"
        ? [
            "restrictPipelineVariables",
            "ensurePipeline .azure-pipelines/opscrew-deploy.yml production main",
            "setSecret OPSCREW_APP_ENV@production",
          ]
        : [`ensureEnvironment ${environment}`, `setSecret OPSCREW_APP_ENV@${environment}`],
    );
    expect(handler.requests[0]?.details).toContain(
      id === "azure-devops"
        ? "use the variable group opscrew-web-production"
        : "Bitbucket Cloud security note",
    );
    expect(JSON.stringify([handler.requests, deps.audit.entries])).not.toContain(value);
  });
});

describe.skipIf(!findExecutable("git"))("the recovery copy on GitLab, Forgejo and Gitea", () => {
  /** Publishes the deployment for GitLab with the user's own key `own`; returns what was said. */
  async function publishWithOwnKey(own: string) {
    const project = await createProject();
    const sops = new FakeSops();
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { OPSCREW_HOME: join(project.root, ".home-opscrew"), OPSCREW_SOPS_BIN: FAKE_SOPS },
      runner: sops.runner(projectRunner()),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await writeLocal(deps, provisionedFiles());
    const fakeGit = {
      currentBranch: async () => "main",
      branchExists: async () => false,
      isAncestor: async () => false,
      add: async () => undefined,
      hasStagedChanges: async () => false,
    } as unknown as Parameters<typeof publishPlatformDeployment>[1]["git"];
    await publishPlatformDeployment(deps, {
      git: fakeGit,
      setup: {
        platform: gitPlatform("gitlab"),
        remote: { host: "gitlab.com", owner: "acme", repo: "shop", fullPath: "acme/shop" },
        client: { getRepo: async () => ({ private: true }) } as unknown as GitPlatformClient,
        defaultBranch: "main",
        containerImage: "registry.gitlab.com/acme/shop",
      },
      plan: gitlabPlan(),
      files: [],
      push: false,
      secretsStored: true,
      phase: "provision",
      recovery: { recipient: async () => own },
    });
    return {
      said: deps.reporter.text(),
      sopsYaml: await readFile(join(project.root, "opscrew/.sops.yaml"), "utf8"),
    };
  }

  it("names a legacy own key whole", async () => {
    const own = generateAgeIdentity(undefined, { postQuantum: false }).recipient;
    const { said } = await publishWithOwnKey(own);
    expect(said).toContain(
      `The recovery copy of this app's secrets is encrypted to your own age key ${own}; only that key (or your backup key) opens it.`,
    );
  });

  it.skipIf(!agePostQuantumAvailable())(
    "names a post-quantum own key short, never its first 18 characters (needs Node.js 24.15 or later)",
    async () => {
      const own = generateAgeIdentity(undefined, { postQuantum: true }).recipient;
      const { said, sopsYaml } = await publishWithOwnKey(own);
      expect(said).toContain(
        `The recovery copy of this app's secrets is encrypted to your own age key ${shortAgeRecipient(own)}; only that key (or your backup key) opens it.`,
      );
      expect(said).not.toContain(own.slice(0, 18));
      // The file keeps the full key.
      expect(sopsYaml).toContain(own);
    },
  );
});

describe.skipIf(!findExecutable("git"))("the recovery copy on Azure DevOps and Bitbucket", () => {
  const COPY = "opscrew/secrets.sops.json";
  const CONSENT =
    "Everyone who can push to acme/shop will be able to read these secrets and, with them, this app's servers and data. Bitbucket can only limit this on Premium.";

  /**
   * Publishes the deployment of an app on `id`; `run` as a pipeline does, preparing the first key
   * before its first change, else in a terminal.
   */
  async function publish(
    id: HostId,
    options: {
      run?: boolean;
      approve?: boolean;
      planOnly?: boolean;
      /** The setup's branch an earlier run left on the host, at a commit this checkout lacks. */
      leftBranch?: boolean;
      /** `opscrew/.sops.yaml` in the checkout: a further app's rule, sealed to its key. */
      sopsYaml?: string;
      recovery?: Parameters<typeof prepareFirstRecoveryKey>[1]["recovery"];
      client?: Record<string, unknown>;
    } = {},
  ) {
    const project = await createProject();
    const calls: string[] = [];
    const stored: string[] = [];
    const added: string[] = [];
    const handler = new ScriptedApprovalHandler(() => options.approve ?? true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: {
        OPSCREW_HOME: join(project.root, ".home-opscrew"),
        OPSCREW_SOPS_BIN: FAKE_SOPS,
        ...(options.run === true ? { OPSCREW_ACTIONS_RUN: "1" } : {}),
      },
      runner: new FakeSops().runner(projectRunner()),
      approvalHandler: handler,
    });
    await writeLocal(deps, provisionedFiles());
    const git = {
      currentBranch: async () => "main",
      branchExists: async () => false,
      add: async (paths: readonly string[]) => {
        added.push(...paths);
      },
      hasStagedChanges: async () => false,
      remoteBranchSha: async () => (options.leftBranch === true ? "a".repeat(40) : undefined),
      isAncestor: async () => false,
    } as unknown as Parameters<typeof publishPlatformDeployment>[1]["git"];
    if (options.sopsYaml !== undefined) {
      await writeFile(join(project.root, "opscrew/.sops.yaml"), options.sopsYaml);
    }
    const keyFile = join(await mkdtemp(join(tmpdir(), "opscrew-key-")), "recovery-key.txt");
    const setup = platformSetup(id, calls, {
      setSecret: async (_r: unknown, name: string, value: string, o?: Record<string, unknown>) => {
        calls.push(`setSecret ${name}@${o?.environment}`);
        stored.push(value);
      },
      ...options.client,
    });
    const recovery =
      options.recovery ?? (options.run === true ? undefined : { keyOut: async () => keyFile });
    let prepared: Awaited<ReturnType<typeof prepareFirstRecoveryKey>> | undefined;
    const error = await (async () => {
      prepared = await prepareFirstRecoveryKey(deps, {
        git,
        setup,
        plan: platformPlan(id),
        push: true,
        recovery,
        planOnly: options.planOnly === true,
        phase: "provision",
      });
      if (options.planOnly === true) return;
      await publishPlatformDeployment(deps, {
        git,
        setup,
        plan: platformPlan(id),
        files: [],
        push: false,
        secretsStored: true,
        phase: "provision",
        ...(recovery === undefined ? {} : { recovery }),
        ...(prepared.store === undefined ? {} : { firstKey: prepared.store }),
      });
    })().then(
      () => undefined,
      (e: unknown) => e,
    );
    const said = deps.reporter.text();
    const visible = JSON.stringify([said, handler.requests, deps.audit.entries, String(error)]);
    for (const value of stored) expect(visible).not.toContain(value);
    return {
      error,
      /** What the run prepared before its first change; `undefined` when it stopped there. */
      prepared,
      calls,
      stored,
      added,
      said,
      keyFile,
      asked: handler.requests,
      details: handler.requests.map((r) => r.details).join("\n"),
      copyWritten: existsSync(join(project.root, COPY)),
    };
  }

  it.each(["azure-devops", "bitbucket"] as const)(
    "is committed from a terminal on %s, with the key only in the user's file",
    async (id) => {
      const r = await publish(id);
      expect(r.error).toBeUndefined();
      expect(r.added).toContain(COPY);
      expect(r.copyWritten).toBe(true);
      expect(r.calls).toEqual([]);
      expect(r.said).toContain(r.keyFile);
    },
  );

  it("stores the first key in Azure DevOps's repository group from a run, once it is limited", async () => {
    const r = await publish("azure-devops", { run: true });
    expect(r.error).toBeUndefined();
    expect(r.added).toContain(COPY);
    expect(r.calls).toEqual([
      "restrictPipelineVariables",
      "limitRepositorySecrets main",
      `setSecret ${RECOVERY_KEY_SECRET}@undefined`,
    ]);
    expect(r.stored[0]).toMatch(AGE_IDENTITY_LINE);
    expect(r.details).toContain("variable group opscrew-web_repository");
    expect(r.details).not.toContain("Everyone who can push");
  });

  it("stores the first key on Bitbucket in opscrew-cloud, once the repository's name is typed", async () => {
    const r = await publish("bitbucket", { run: true });
    expect(r.error).toBeUndefined();
    expect(r.calls).toEqual([
      "ensureEnvironment opscrew-cloud",
      `setSecret ${RECOVERY_KEY_SECRET}@opscrew-cloud`,
    ]);
    expect(r.asked).toMatchObject([
      { kind: "github-secrets", confirmPhrase: "acme/shop", details: expect.any(String) },
    ]);
    expect(r.asked[0]?.details.startsWith(CONSENT)).toBe(true);
    expect(r.details).toContain("limit it to named people");
    expect(r.added).toContain(COPY);
  });

  /** A run that stopped before its first change: nothing asked for, stored or written. */
  function expectStoppedFirst(r: Awaited<ReturnType<typeof publish>>, message: string) {
    expect(r.error).toMatchObject({
      message: expect.stringMatching(/Nothing was changed\./),
    });
    expect(String((r.error as Error).message)).toContain(message);
    expect(r.prepared).toBeUndefined();
    expect(r.calls).toEqual([]);
    expect(r.copyWritten).toBe(false);
    expect(r.added).toEqual([]);
  }
  const hintOf = (r: { error: unknown }) => (r.error as OpsCrewError).hint;

  it.each(Object.keys(REMOTES) as HostId[])(
    "stops a run on %s before its first change when nobody agrees to store the key",
    async (id) => {
      const r = await publish(id, { run: true, approve: false });
      expect(r.error).toMatchObject({ code: "APPROVAL_REFUSED" });
      expectStoppedFirst(r, "");
      expect(hintOf(r)).toContain("--recipient <age1…>");
      if (id === "bitbucket") expect(hintOf(r)).toContain("`--confirm acme/shop` in a script");
    },
  );

  it.each(Object.keys(REMOTES) as HostId[])(
    "stops a run on %s before its first change for a public repository",
    async (id) => {
      const r = await publish(id, {
        run: true,
        client: { getRepo: async () => ({ defaultBranch: "main", private: false }) },
      });
      expect(r.error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expectStoppedFirst(r, "isn't private");
      expect(r.asked).toEqual([]);
    },
  );

  // Pushed, but its request was declined or closed: the key is stored and nothing is open.
  it.each(Object.keys(REMOTES) as HostId[])(
    "never replaces the key stored on %s, although no request is open",
    async (id) => {
      const looked: unknown[] = [];
      const r = await publish(id, {
        run: true,
        leftBranch: true,
        client: {
          secretExists: async (_r: unknown, name: string, o?: { environment?: string }) => {
            looked.push([name, o?.environment]);
            return true;
          },
        },
      });
      expect(r.error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expectStoppedFirst(r, `already has the key of a recovery copy: ${RECOVERY_KEY_SECRET}`);
      expect(looked).toEqual([
        [RECOVERY_KEY_SECRET, id === "bitbucket" ? "opscrew-cloud" : undefined],
      ]);
      expect(r.asked).toEqual([]);
      expect(hintOf(r)).toContain("Only if no copy was merged or is waiting, delete");
      if (id === "bitbucket") expect(String(r.error)).toContain("opscrew-cloud");
    },
  );

  it("never replaces it for the first app when only a further app's copy is merged", async () => {
    const { recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    const sopsYaml = sopsConfigFile([recipient], "api").content;
    const client = { secretExists: async () => true };
    const r = await publish("gitlab", { run: true, sopsYaml, client });
    expectStoppedFirst(r, "already has the key of a recovery copy");
    // The way on that works in a run: that copy's public key, whose private half is stored.
    expect(hintOf(r)).toContain("give the public key named there with `--recipient <age1…>`");
    const again = await publish("gitlab", {
      run: true,
      sopsYaml,
      client,
      recovery: { recipient: async () => recipient },
    });
    expect(again.error).toBeUndefined();
    expect(again.stored).toEqual([]);
    expect(again.added).toContain(COPY);
  });

  it.each(Object.keys(REMOTES) as HostId[])(
    "makes no second key in a run on %s while an earlier run's request is open, into any branch",
    async (id) => {
      const url = "https://git.example.com/acme/shop/7";
      const r = await publish(id, {
        run: true,
        client: {
          // Prod's request, seen from another environment: the same head, another base.
          findOpenChangeRequest: async (_r: unknown, _head: string, base?: string) =>
            base === undefined ? { number: 7, url } : undefined,
        },
      });
      expect(r.error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expectStoppedFirst(r, url);
    },
  );

  it.each(Object.keys(REMOTES) as HostId[])(
    "stops a run on %s that can't see whether a key is stored",
    async (id) => {
      const r = await publish(id, {
        run: true,
        client: {
          secretExists: async () => {
            throw new OpsCrewError("PROVIDER_ERROR", "The host refused it.", {
              hint: "Give the token that scope.",
            });
          },
        },
      });
      expect(r.error).toMatchObject({ code: "PROVIDER_ERROR", hint: "Give the token that scope." });
      expectStoppedFirst(r, "couldn't check whether");
    },
  );

  it("asks for a sure answer about the stored key, and for its own key on a server without one", async () => {
    const unsure = new OpsCrewError("PHASE_PRECONDITION", "This server doesn't list them.");
    const r = await publish("forgejo", {
      run: true,
      client: {
        secretExists: async (_r: unknown, _name: string, o?: { sure?: boolean }) => {
          if (o?.sure === true) throw unsure;
          return false;
        },
      },
    });
    expect(r.error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expectStoppedFirst(r, "This server doesn't list them.");
  });

  const PUBLIC = { getRepo: async () => ({ defaultBranch: "main", private: false }) };
  /** The host's answer to a token that works and may not see the secrets, or to a wrong one. */
  const refusing = (status: number) => ({
    secretExists: async () => {
      throw tokenRefused(status, "The host refused it.");
    },
  });

  it.each(Object.keys(REMOTES) as HostId[])(
    "goes on in a plan on %s whose token may not see the stored key",
    async (id) => {
      const plan = { run: true, planOnly: true };
      const r = await publish(id, { ...plan, client: refusing(403) });
      const free = await publish(id, plan);
      expect(r.error).toBeUndefined();
      expect(r.prepared?.confirm).toBe(free.prepared?.confirm);
      expect(r.prepared?.confirm).toBe(id === "bitbucket" ? "acme/shop" : undefined);
      const unchecked =
        /^ This plan's token may not see whether .+ checks that before its first change\.$/;
      const usual = free.prepared?.waits ?? "";
      expect(usual).toContain("makes the first age key");
      expect(r.prepared?.waits?.slice(0, usual.length)).toBe(usual);
      expect(r.prepared?.waits?.slice(usual.length)).toMatch(unchecked);
      expect(r.calls).toEqual([]);
      expect(r.asked).toEqual([]);

      // What it may see is still checked.
      const open = await publish(id, { ...plan, client: { ...refusing(403), ...PUBLIC } });
      expect(open.prepared?.waits).toMatch(/stops before its first change until.+isn't private/);
      const left = await publish(id, { ...plan, leftBranch: true, client: refusing(403) });
      expect(left.prepared?.waits).toMatch(/stops before its first change until.+is still on/);
      // A wrong token is no missing permission.
      const wrong = await publish(id, { ...plan, client: refusing(401) });
      expect(wrong.prepared?.waits).toMatch(/until this is solved: .+couldn't check whether/);
    },
  );

  it.each(Object.keys(REMOTES) as HostId[])(
    "stops a run on %s that applies when its token may not see the stored key",
    async (id) => {
      const r = await publish(id, { run: true, client: refusing(403) });
      expect(r.error).toMatchObject({ code: "CREDENTIALS_INVALID" });
      expectStoppedFirst(r, "couldn't check whether");
      expect(r.stored).toEqual([]);
      expect(r.asked).toEqual([]);
    },
  );

  const ownKey = () => generateAgeIdentity(undefined, { postQuantum: false }).recipient;

  it.each([false, true])(
    "warns a run on a public repository what goes with its runner (plan-only: %s)",
    async (planOnly) => {
      const key = ownKey();
      const file = join(await mkdtemp(join(tmpdir(), "opscrew-key-")), "key.txt");
      for (const recovery of [{ recipient: async () => key }, { keyOut: async () => file }]) {
        const r = await publish("gitlab", { run: true, planOnly, client: PUBLIC, recovery });
        expect(r.error).toBeUndefined();
        expect(r.prepared).toEqual({});
        expect(r.said).toContain("the infrastructure state and its passphrase");
        expect(r.said).toContain("Make the repository private first");
        expect(r.said).not.toContain("secrets folder");
        expect(r.said).not.toContain("in a terminal");
        expect(r.said.includes("writes no file for `--key-out`")).toBe("keyOut" in recovery);
        expect(existsSync(file)).toBe(false);
      }
      const terminal = await publish("gitlab", {
        planOnly: true,
        client: PUBLIC,
        recovery: { recipient: async () => key },
      });
      expect(terminal.said).not.toContain("isn't private");
    },
  );

  it("warns a run with --key-out that the file goes with its runner, unless a backup key opens the copy", async () => {
    const keyOut = async () => join(await mkdtemp(join(tmpdir(), "opscrew-key-")), "key.txt");
    const alone = await publish("gitlab", { run: true, planOnly: true, recovery: { keyOut } });
    expect(alone.said).toContain("Have the workflow save the file");
    const backup = async () => ownKey();
    for (const recovery of [{ keyOut, backup }, { recipient: backup }]) {
      const r = await publish("gitlab", { run: true, planOnly: true, recovery });
      expect(r.said).not.toContain("runner");
    }
  });

  it("stops a run whose copy an earlier run's branch would keep from being pushed", async () => {
    const r = await publish("gitlab", { run: true, leftBranch: true });
    expectStoppedFirst(r, `The branch ${DEPLOY_SETUP_BRANCH} from an earlier OpsCrew run`);
  });

  it("doesn't replace a key that got stored after the run began", async () => {
    let asked = 0;
    const r = await publish("bitbucket", {
      run: true,
      // Three looks: the checks', the approval's, then the one right before storing.
      client: { secretExists: async () => ++asked > 2 },
    });
    expect(r.error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(r.stored).toEqual([]);
    expect(r.copyWritten).toBe(false);
  });

  it("needs none of this with the user's own key, a key file, or outside a run", async () => {
    const client = { secretExists: async () => true };
    const { recipient } = generateAgeIdentity(undefined, { postQuantum: false });
    for (const recovery of [
      { recipient: async () => recipient },
      { keyOut: async () => join(await mkdtemp(join(tmpdir(), "opscrew-key-")), "key.txt") },
    ]) {
      const r = await publish("bitbucket", { run: true, client, recovery });
      expect(r.error).toBeUndefined();
      expect(r.prepared).toEqual({});
      expect(r.calls).toEqual([]);
      expect(r.added).toContain(COPY);
    }
    expect((await publish("bitbucket", { client })).prepared).toEqual({});
  });

  it("says in a plan-only run what the real one needs, and asks for nothing", async () => {
    const bitbucket = await publish("bitbucket", { run: true, planOnly: true });
    expect(bitbucket.prepared).toEqual({
      waits: expect.stringContaining("`--confirm acme/shop` in a script"),
      confirm: "acme/shop",
    });
    expect(bitbucket.prepared?.waits).toContain(CONSENT);
    const gitlab = await publish("gitlab", { run: true, planOnly: true });
    expect(gitlab.prepared).toEqual({ waits: expect.stringContaining("`--yes` in a script") });
    const stored = await publish("gitlab", {
      run: true,
      planOnly: true,
      client: { secretExists: async () => true },
    });
    expect(stored.prepared).toEqual({
      waits: expect.stringMatching(/stops before its first change.*already has the key/s),
    });
    for (const r of [bitbucket, gitlab, stored]) {
      expect(r.error).toBeUndefined();
      expect(r.asked).toEqual([]);
      expect(r.calls).toEqual([]);
    }
  });

  it("stops provision itself before the engine plans anything", async () => {
    const project = await createProject(platformPlan("gitlab"));
    execFileSync("git", [
      ...["-C", project.root, "remote", "set-url", "origin"],
      "https://gitlab.com/acme/shop.git",
    ]);
    execFileSync("git", [
      ...["-C", project.root, "remote", "set-url", "--push", "origin", project.bare],
    ]);
    await writeFile(
      join(project.root, "production.env"),
      `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key", "first-key")}\n`,
    );
    const provision = async (
      options: { stored?: boolean; planOnly?: boolean; approve?: boolean } = {},
    ) => {
      const engine = new FakeEngine();
      const platform = new FakeGitPlatform();
      const handler = new ScriptedApprovalHandler(() => options.approve ?? true);
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: {
          ...process.env,
          OPSCREW_ACTIONS_RUN: "1",
          OPSCREW_SOPS_BIN: FAKE_SOPS,
          OPSCREW_HOME: join(project.root, ".home-opscrew"),
          HCLOUD_TOKEN: fakeSecret("hcloud-token", "first-key"),
          OPSCREW_APP_ENV_FILE: "production.env",
        },
        runner: new FakeSops().runner(projectRunner()),
        approvalHandler: handler,
      });
      const client = Object.assign(platform, {
        // Only the recovery key: the deploy secrets aren't there yet.
        secretExists: async (_r?: unknown, name?: string) =>
          options.stored === true && name === RECOVERY_KEY_SECRET,
      }).client;
      const outcome = await runProvision(deps, {
        ...(options.planOnly === true ? { planOnly: true } : {}),
        services: {
          otherApps: { inspect: noOtherApps },
          engine: async () => engine,
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
          gitPlatform: client,
        },
      }).then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      return { ...outcome, engine, platform, requests: handler.requests };
    };
    const planned = await provision({ planOnly: true });
    if (!("result" in planned)) throw planned.error;
    // Said, but no further plan: the run that applies this one asks for it itself.
    expect(planned.result.later).toContainEqual({
      noPlan: expect.any(String),
      why: expect.stringContaining(RECOVERY_KEY_SECRET),
    });
    expect(followingPlans(planned.result)).toEqual([]);
    expect(planned.requests.map((request) => request.kind)).not.toContain("github-secrets");
    for (const options of [{ stored: true }, { approve: false }]) {
      const r = await provision(options);
      expect(r).toMatchObject({
        error: { message: expect.stringContaining("Nothing was changed.") },
      });
      expect(r.engine.applied).toEqual([]);
      expect(r.engine.calls).not.toContain("plan");
      expect(r.platform.calls).toEqual([]);
    }
  });

  it("isn't written when the platform refuses the key", async () => {
    const refusal = new OpsCrewError("PROVIDER_ERROR", "Bitbucket did not store it.");
    const r = await publish("bitbucket", {
      run: true,
      client: {
        setSecret: async () => {
          throw refusal;
        },
      },
    });
    expect(r.error).toBe(refusal);
    expect(r.copyWritten).toBe(false);
    expect(r.added).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("a commit an earlier run left unpushed off GitHub", () => {
  it("is pushed and proposed by the next run, although nothing else changed", async () => {
    const project = await createProject(platformPlan("gitlab"));
    let push = false;
    const deps = await createTestPhaseDeps({
      root: project.root,
      env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
      runner: projectRunner(),
      approvalHandler: new ScriptedApprovalHandler((r) => r.kind !== "git-push" || push),
    });
    let openMr:
      | { number: number; url: string; title: string; head: string; base: string }
      | undefined;
    const setup = platformSetup("gitlab", [], {
      findOpenChangeRequest: async (_r: unknown, head: string) =>
        openMr?.head === head ? openMr : undefined,
      createChangeRequest: async (
        _r: unknown,
        input: { title: string; head: string; base: string },
      ) => {
        openMr = {
          number: 7,
          url: "https://gitlab.com/acme/shop/-/merge_requests/7",
          title: input.title,
          head: input.head,
          base: input.base,
        };
        return openMr;
      },
    });
    const publish = async () =>
      (
        await publishPlatformDeployment(deps, {
          git: gitClient(deps),
          setup,
          plan: platformPlan("gitlab"),
          files: [],
          push: true,
          secretsStored: true,
          phase: "provision",
        })
      ).published;
    expect(await publish()).toMatchObject({ published: true, pushed: false });
    const head = await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH);
    push = true;
    const pushed = await publish();
    expect(pushed).toMatchObject({ published: true, pushed: true, prUrl: expect.any(String) });
    expect(pushed.commit).toBeUndefined();
    expect(await project.git(project.bare, "rev-parse", DEPLOY_SETUP_BRANCH)).toBe(head);
    expect(await publish()).toMatchObject({ published: false, pushed: false, prUrl: openMr?.url });

    // Merged and its branch deleted; then the base goes on with another version of the plan.
    openMr = undefined;
    await project.git(project.root, "checkout", "-b", "newer");
    const plan = join(project.root, "opscrew/plan.yaml");
    await writeFile(plan, `${await readFile(plan, "utf8")}# newer\n`);
    await project.git(project.root, "commit", "-am", "newer plan");
    await project.git(project.root, "push", project.bare, "newer:main");
    await project.git(project.root, "push", project.bare, "--delete", DEPLOY_SETUP_BRANCH);
    await project.git(project.root, "checkout", DEPLOY_SETUP_BRANCH);
    await expect(publish()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining("git checkout main && git pull"),
    });
  });
});

describe("the consent to store secrets everyone who can push can read", () => {
  const ask = async (options: { approve?: boolean; client?: Record<string, unknown> } = {}) => {
    const calls: string[] = [];
    const handler = new ScriptedApprovalHandler(() => options.approve ?? true);
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const asked = consentToSharedSecrets(deps, platformSetup("bitbucket", calls, options.client), {
      names: ["HCLOUD_TOKEN"],
      purpose: "Jobs reach the provider with it.",
    });
    const outcome = await asked.then(
      (environment) => ({ environment }),
      (error: unknown) => ({ error }),
    );
    return { ...outcome, calls, requests: handler.requests, audit: deps.audit.entries };
  };

  it("works for any secret: typed name, audited, then the environment is made", async () => {
    const r = await ask();
    expect(r).toMatchObject({ environment: "opscrew-cloud" });
    expect(r.calls).toEqual(["ensureEnvironment opscrew-cloud"]);
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]?.confirmPhrase).toBe("acme/shop");
    expect(r.requests[0]?.details).toContain("HCLOUD_TOKEN");
    expect(isSharedSecretsConsent(r.requests[0] as (typeof r.requests)[number])).toBe(true);
    expect(r.audit).toContainEqual(
      expect.objectContaining({ kind: "approval", decision: "approved" }),
    );
  });

  it("changes nothing when it is refused", async () => {
    const r = await ask({ approve: false });
    expect(r).toMatchObject({ error: { code: "APPROVAL_REFUSED" } });
    expect(r.calls).toEqual([]);
  });

  it("isn't even asked for a public repository", async () => {
    const r = await ask({ client: { getRepo: async () => ({ private: false }) } });
    expect(r).toMatchObject({ error: { code: "PHASE_PRECONDITION" } });
    expect(r.requests).toEqual([]);
    expect(r.calls).toEqual([]);
  });
});

describe("git-platform agents integration (Bitbucket Cloud, 062)", () => {
  function bitbucketPlan(cicd: Record<string, unknown> = {}) {
    return DeployPlanSchema.parse({
      ...testPlan(),
      dns: { provider: "none", proxied: false },
      cicd: {
        provider: "bitbucket-pipelines",
        registry: "bitbucket-packages",
        branch: "main",
        workflowPath: undefined,
        ...cicd,
      },
    });
  }

  it("refuses an environment that would get the dashboard's jobs' secrets, before it asks anything", async () => {
    const calls: string[] = [];
    const client = {
      getRepo: async () => {
        calls.push("getRepo");
        return { fullPath: "acme/shop", defaultBranch: "main", private: true };
      },
    } as unknown as GitPlatformClient;
    const deps = await createTestPhaseDeps({
      runner: gitRunner("https://bitbucket.org/acme/shop.git"),
    });
    const plan = {
      ...bitbucketPlan(),
      environment: { name: "cloud" },
    } as unknown as ReturnType<typeof bitbucketPlan>;
    await expect(setupGitPlatform(deps, plan, { client })).rejects.toMatchObject({
      code: "INVALID_INPUT",
      message: expect.stringContaining("opscrew-cloud"),
      hint: "Give the environment another name.",
    });
    expect(calls).toEqual([]);
  });

  it("reads registryLoginSecrets only for external Bitbucket registries, never for bitbucket-packages", async () => {
    const registryToken = fakeSecret("github-token", "bb-ext-reg");
    const packagesPlan = bitbucketPlan();
    expect(registryLoginSecrets(await createTestPhaseDeps({ env: {} }), packagesPlan)).toEqual({});

    const externalPlan = bitbucketPlan({ registry: "ghcr", registryHost: "ghcr.io/acme" });
    await expect(async () =>
      registryLoginSecrets(await createTestPhaseDeps({ env: {} }), externalPlan),
    ).rejects.toMatchObject({
      code: "CREDENTIALS_MISSING",
      message: expect.stringContaining(
        "Bitbucket Pipelines pushes the image to your registry ghcr.io/acme",
      ),
    });

    const deps = await createTestPhaseDeps({
      env: { OPSCREW_REGISTRY_USER: "acme-bot", OPSCREW_REGISTRY_TOKEN: registryToken },
    });
    expect(registryLoginSecrets(deps, externalPlan)).toEqual({
      OPSCREW_REGISTRY_USER: "acme-bot",
      OPSCREW_REGISTRY_TOKEN: registryToken,
    });
    expect(deps.redactor.redact(`tok=${registryToken}`)).not.toContain(registryToken);
  });

  it("gates Bitbucket Cloud variable upload and pull request creation behind approvals (Constitution I)", async () => {
    const token = fakeSecret("bitbucket-token", "agents-bb");
    const { fetch, calls } = fakeFetch(
      {
        "GET /repositories/acme/shop/environments": {
          body: { values: [{ uuid: "{env-prod}", name: "opscrew-production" }] },
        },
        "GET /repositories/acme/shop/deployments_config/environments/%7Benv-prod%7D/variables": {
          body: { values: [] },
        },
        "POST /repositories/acme/shop/deployments_config/environments/%7Benv-prod%7D/variables": {
          status: 201,
          body: { uuid: "{var-1}", key: "OPSCREW_APP_ENV", secured: true },
        },
        "GET /repositories/acme/shop/pullrequests": { body: { values: [] } },
        "POST /repositories/acme/shop/pullrequests": {
          status: 201,
          body: {
            id: 14,
            title: "Add OpsCrew deploy",
            links: { html: { href: "https://bitbucket.org/acme/shop/pull-requests/14" } },
            source: { branch: { name: "opscrew/deploy-setup" } },
            destination: { branch: { name: "main" } },
          },
        },
        "GET /repositories/acme/shop": {
          body: {
            uuid: "{repo-1}",
            full_name: "acme/shop",
            mainbranch: { name: "main" },
            is_private: true,
            links: { html: { href: "https://bitbucket.org/acme/shop" } },
          },
        },
      },
      { base: "https://api.bitbucket.org/2.0" },
    );
    const plan = bitbucketPlan();

    // 1. Declining approvals performs zero mutating Bitbucket API calls, and approval states
    // Bitbucket Cloud's Free/Standard branch exposure limit and Premium manual steps.
    const deniedHandler = new ScriptedApprovalHandler(() => false);
    const deniedDeps = await createTestPhaseDeps({
      env: { BITBUCKET_TOKEN: token },
      runner: gitRunner("git@bitbucket.org:acme/shop.git"),
      fetch,
      approvalHandler: deniedHandler,
    });
    const deniedSetup = await setupGitPlatform(deniedDeps, plan);
    expect(deniedSetup.platform.id).toBe("bitbucket");
    expect(deniedSetup.defaultBranch).toBe("main");
    expect(deniedSetup.containerImage).toBe("crg.apkg.io/acme/shop");

    await expect(
      setPlatformDeploySecrets(deniedDeps, deniedSetup, plan, {
        environment: "opscrew-production",
        secrets: { OPSCREW_APP_ENV: "NODE_ENV=production" },
      }),
    ).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(deniedHandler.requests[0]?.details).toContain("Free and Standard workspaces");
    expect(deniedHandler.requests[0]?.details).toContain("Bitbucket Cloud Premium");
    // Legacy GitLab `production` cleanup must NOT run for Bitbucket (would reject non-opscrew- env).
    expect(calls.filter((c) => c.path.includes("environments")).length).toBe(0);

    // 2. Approving stores secured deployment variables in `opscrew-production` and opens a PR.
    const approvedDeps = await createTestPhaseDeps({
      env: { BITBUCKET_TOKEN: token },
      runner: gitRunner("git@bitbucket.org:acme/shop.git"),
      fetch,
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    const setup = await setupGitPlatform(approvedDeps, plan);
    const stored = await setPlatformDeploySecrets(approvedDeps, setup, plan, {
      environment: "opscrew-production",
      secrets: { OPSCREW_APP_ENV: "NODE_ENV=production" },
    });
    expect(stored.created).toEqual(["OPSCREW_APP_ENV"]);

    const pr = await publishPlatformChangeRequest(approvedDeps, setup, {
      head: "opscrew/deploy-setup",
      base: "main",
      title: "Add OpsCrew deploy",
      body: "Bitbucket Pipelines setup",
    });
    expect(pr.approved).toBe(true);
    expect(pr.changeRequest?.number).toBe(14);
    expect(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.path.includes("/deployments_config/environments/%7Benv-prod%7D/variables") &&
          (c.body as { secured?: boolean })?.secured === true,
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/repositories/acme/shop/pullrequests"),
    ).toBe(true);
  });

  it.skipIf(!findExecutable("git"))(
    "runs runProvision end-to-end for Bitbucket Pipelines: pins host and known_hosts in committed bitbucket-pipelines.yml and never stores them as variables",
    async () => {
      const bitbucketToken = fakeSecret("bitbucket-token", "provision-bb-pin");
      const hcloud = fakeSecret("hcloud-token", "provision-bb-pin");
      const stripe = fakeSecret("stripe-live-key", "provision-bb-pin");
      const plan = bitbucketPlan();
      const project = await createProject(plan);
      await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${stripe}\n`);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "origin",
        "git@bitbucket.org:acme/shop.git",
      ]);
      execFileSync("git", [
        "-C",
        project.root,
        "remote",
        "set-url",
        "--push",
        "origin",
        project.bare,
      ]);
      const storedSecrets: Record<string, string> = {};
      let openPr:
        | { number: number; url: string; title: string; head: string; base: string }
        | undefined;
      const client = {
        getRepo: async () => ({
          fullPath: "acme/shop",
          defaultBranch: "main",
          private: true,
          webUrl: "https://bitbucket.org/acme/shop",
        }),
        environmentCapability: async () => ({ available: true, protectedAvailable: false }),
        ensureEnvironment: async () => {},
        secretExists: async () => false,
        setSecret: async (_r: unknown, name: string, value: string) => {
          storedSecrets[name] = value;
        },
        deleteSecret: async () => {},
        findOpenChangeRequest: async (_r: unknown, head: string) =>
          openPr?.head === head ? openPr : undefined,
        createChangeRequest: async (
          _r: unknown,
          input: { title: string; head: string; base: string },
        ) => {
          openPr = {
            number: 21,
            url: "https://bitbucket.org/acme/shop/pull-requests/21",
            title: input.title,
            head: input.head,
            base: input.base,
          };
          return openPr;
        },
        updateChangeRequest: async (_r: unknown, number: number, input: { title: string }) => {
          openPr = {
            number,
            url: `https://bitbucket.org/acme/shop/pull-requests/${number}`,
            title: input.title,
            head: openPr?.head ?? DEPLOY_SETUP_BRANCH,
            base: openPr?.base ?? "main",
          };
          return openPr;
        },
      } as unknown as GitPlatformClient;

      const engine = new FakeEngine();
      await runProvision(
        await createTestPhaseDeps({
          root: project.root,
          env: {
            ...process.env,
            OPSCREW_HOME: join(project.root, ".home-opscrew"),
            HCLOUD_TOKEN: hcloud,
            BITBUCKET_TOKEN: bitbucketToken,
            OPSCREW_APP_ENV_FILE: "production.env",
          },
          runner: projectRunner(),
          approvalHandler: new ScriptedApprovalHandler(() => true),
        }),
        {
          services: {
            otherApps: { inspect: noOtherApps },
            engine: async () => engine,
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            tcpConnect: async () => true,
            remote: readyRemote,
            sleep: async () => undefined,
            sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
            gitPlatform: client,
          },
        },
      );

      // Bitbucket provision MUST filter OPSCREW_HOST and OPSCREW_KNOWN_HOSTS out of stored variables.
      expect(storedSecrets).not.toHaveProperty("OPSCREW_HOST");
      expect(storedSecrets).not.toHaveProperty("OPSCREW_KNOWN_HOSTS");
      expect(storedSecrets).toHaveProperty("OPSCREW_SSH_PRIVATE_KEY");
      expect(storedSecrets).toHaveProperty("OPSCREW_APP_ENV");

      // Committed bitbucket-pipelines.yml on the pushed branch holds the pinned host and host key.
      const committed = execFileSync(
        "git",
        ["-C", project.bare, "show", `${DEPLOY_SETUP_BRANCH}:bitbucket-pipelines.yml`],
        { encoding: "utf8" },
      );
      const workspace = await readFile(join(project.root, "bitbucket-pipelines.yml"), "utf8");
      expect(committed).toBe(workspace);
      expect(committed).toMatch(/DEPLOY_HOST='[0-9.]+'/);
      expect(committed).toContain("ssh-ed25519 ");
      expect(committed).not.toContain("$OPSCREW_HOST");
      expect(committed).not.toContain("$OPSCREW_KNOWN_HOSTS");

      // SC-6104: a second provision sees the already-pinned bitbucket-pipelines.yml as unchanged,
      // asks for zero repo-write approvals for it, and writes nothing.
      const rerunHandler = new ScriptedApprovalHandler(() => true);
      await runProvision(
        await createTestPhaseDeps({
          root: project.root,
          env: {
            ...process.env,
            OPSCREW_HOME: join(project.root, ".home-opscrew"),
            HCLOUD_TOKEN: hcloud,
            BITBUCKET_TOKEN: bitbucketToken,
            OPSCREW_APP_ENV_FILE: "production.env",
          },
          runner: projectRunner(),
          approvalHandler: rerunHandler,
        }),
        {
          services: {
            otherApps: { inspect: noOtherApps },
            engine: async () => engine,
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            tcpConnect: async () => true,
            remote: readyRemote,
            sleep: async () => undefined,
            sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
            gitPlatform: client,
          },
        },
      );
      expect(rerunHandler.requests.filter((r) => r.kind === "repo-write")).toEqual([]);
      expect(await readFile(join(project.root, "bitbucket-pipelines.yml"), "utf8")).toBe(workspace);

      // R1: when a subsequent apply replaces the server with a new IPv4 while bitbucket-pipelines.yml
      // on disk still matches the pre-apply render (step 4 wrote nothing), post-apply repins it to
      // the new DEPLOY_HOST and commits the updated workflow.
      const replacedIpv4 = "203.0.113.99";
      const replaceEngine = new FakeEngine({
        outputs: {
          ...engine.outputs,
          server_ipv4: replacedIpv4,
          url: `http://${replacedIpv4}`,
        },
      });
      await runProvision(
        await createTestPhaseDeps({
          root: project.root,
          env: {
            ...process.env,
            OPSCREW_HOME: join(project.root, ".home-opscrew"),
            HCLOUD_TOKEN: hcloud,
            BITBUCKET_TOKEN: bitbucketToken,
            OPSCREW_APP_ENV_FILE: "production.env",
          },
          runner: projectRunner(),
          approvalHandler: new ScriptedApprovalHandler(() => true),
        }),
        {
          services: {
            otherApps: { inspect: noOtherApps },
            engine: async () => replaceEngine,
            provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
            tcpConnect: async () => true,
            remote: readyRemote,
            sleep: async () => undefined,
            sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
            gitPlatform: client,
          },
        },
      );
      const repinned = execFileSync(
        "git",
        ["-C", project.bare, "show", `${DEPLOY_SETUP_BRANCH}:bitbucket-pipelines.yml`],
        { encoding: "utf8" },
      );
      expect(repinned).toContain(`DEPLOY_HOST='${replacedIpv4}'`);
      expect(repinned).toContain(`${replacedIpv4} ssh-ed25519 `);
    },
  );
});

describe("the user's own Bitbucket runner (cicd.runnerLabels, #638)", () => {
  const platform = gitPlatform("bitbucket");
  const remote = { host: "bitbucket.org", owner: "acme", repo: "shop", fullPath: "acme/shop" };
  const planWith = (runnerLabels?: string[], arch = "amd64") =>
    ({
      cicd: {
        provider: "bitbucket-pipelines",
        workflowPath: "bitbucket-pipelines.yml",
        runnerLabels,
      },
      target: { provider: "own", arch },
    }) as unknown as Parameters<typeof checkOwnRunner>[2];
  async function check(o: {
    labels?: string[];
    arch?: string;
    repo?: { private: boolean; visibility?: string };
    runners?: { online: boolean; labels: string[] }[] | Error;
  }) {
    const said: string[] = [];
    let calls = 0;
    const client = {
      getRepo: async () => {
        calls += 1;
        return { fullPath: "acme/shop", defaultBranch: "main", private: true, ...o.repo };
      },
      listRunners: async () => {
        if (o.runners instanceof Error) throw o.runners;
        return o.runners ?? [];
      },
    } as unknown as GitPlatformClient;
    const reporter = { warn: (text: string) => said.push(text), info: () => {} };
    await checkOwnRunner(
      { reporter } as unknown as Parameters<typeof checkOwnRunner>[0],
      { platform, remote, client },
      planWith(o.labels, o.arch),
    );
    return { said, calls };
  }

  it("asks nothing of a plan without labels", async () => {
    expect(await check({})).toEqual({ said: [], calls: 0 });
  });

  it("stops while the repository isn't private", async () => {
    for (const repo of [{ private: false }, { private: true, visibility: "public" }]) {
      await expect(check({ labels: ["home"], repo })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("is not private"),
      });
    }
  });

  it("says nothing with a runner online that has every label, else only warns", async () => {
    const online = { online: true, labels: ["self.hosted", "linux", "home", "shop"] };
    expect((await check({ labels: ["home", "shop"], runners: [online] })).said).toEqual([]);
    for (const runners of [
      [],
      [{ ...online, online: false }],
      [{ online: true, labels: ["self.hosted", "linux", "home"] }],
    ]) {
      const { said } = await check({ labels: ["home", "shop"], runners });
      expect(said).toEqual([
        expect.stringContaining("with the labels self.hosted, linux, home, shop is online"),
      ]);
    }
    // A Linux Shell runner, and one of another CPU type, get none of the steps.
    for (const [arch, own, ready] of [
      ["amd64", "linux.shell", false],
      ["amd64", "linux.arm64", false],
      ["arm64", "linux", false],
      ["arm64", "linux.arm64", true],
    ] as const) {
      const runners = [{ online: true, labels: ["self.hosted", own, "home"] }];
      const { said } = await check({ labels: ["home"], arch, runners });
      expect(said, `${own} for ${arch}`).toEqual(
        ready ? [] : [expect.stringContaining("is a Linux Docker runner (not Linux Shell)")],
      );
    }
    const denied = new OpsCrewError("PROVIDER_ERROR", "Bitbucket refused.");
    expect((await check({ labels: ["home"], runners: denied })).said).toEqual([
      expect.stringContaining("the token may not list runners"),
    ]);
  });
});

describe.skipIf(!findExecutable("git"))(
  "publishPlatformDeployment branch and changed paths (T12102)",
  () => {
    it("uses an explicit DeployBranch and populates published.changed relative to base", async () => {
      const plan = platformPlan("gitlab");
      const project = await createProject(plan);
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup: platformSetup("gitlab", []),
        plan,
        files: [],
        push: true,
        secretsStored: true,
        phase: "provision",
        branch: { branch: `${DEPLOY_SETUP_BRANCH}-2` },
      });
      expect(published.branch).toBe(`${DEPLOY_SETUP_BRANCH}-2`);
      expect(published.pushed).toBe(true);
      expect(published.changed).toEqual(["opscrew/plan.yaml"]);
      expect(published.prUrl).toBeDefined();
    });
  },
);

describe.skipIf(!findExecutable("git"))(
  "publishPlatformDeployment with a leftover local setup branch (#806)",
  () => {
    /**
     * Sets up a GitLab repo whose `main` is pushed to `bare` with `.gitlab-ci.yml` and
     * `opscrew/plan.yaml` committed.
     */
    async function gitlabRepo() {
      const plan = platformPlan("gitlab");
      const project = await createProject(plan);
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# v1\n");
      await project.git(project.root, "add", ".gitlab-ci.yml", "opscrew/plan.yaml");
      await project.git(project.root, "commit", "-m", "add pipeline");
      await project.git(project.root, "push", "-u", "origin", "main");
      const deps = await createTestPhaseDeps({
        root: project.root,
        env: { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(() => true),
      });
      return { plan, project, deps };
    }

    it("starts a new branch from main when the leftover local setup branch was merged and main changed a managed file", async () => {
      const { plan, project, deps } = await gitlabRepo();
      // 1. First provision on opscrew/deploy-setup, merged into main, local branch kept.
      await project.git(project.root, "checkout", "-b", DEPLOY_SETUP_BRANCH);
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# first\n");
      await project.git(project.root, "commit", "-am", "first setup");
      await project.git(project.root, "push", "-u", "origin", DEPLOY_SETUP_BRANCH);
      const mergedBranchTip = await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH);
      await project.git(project.root, "checkout", "main");
      await project.git(project.root, "merge", "--no-ff", "-m", "merge setup", DEPLOY_SETUP_BRANCH);
      await project.git(project.root, "push", "origin", "main");
      await project.git(project.root, "push", "origin", "--delete", DEPLOY_SETUP_BRANCH);

      // 2. Change the file OpsCrew writes on main and push it.
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# edited on main\n");
      await project.git(project.root, "commit", "-am", "edit pipeline on main");
      await project.git(project.root, "push", "origin", "main");
      const mainTip = await project.git(project.root, "rev-parse", "main");

      // 3. Provision writes a new change to that file on main while local opscrew/deploy-setup still exists.
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# second\n");
      const created: Array<{ head: string; base: string }> = [];
      const setup = platformSetup("gitlab", [], {
        createChangeRequest: async (
          _r: unknown,
          input: { title: string; head: string; base: string },
        ) => {
          created.push({ head: input.head, base: input.base });
          return {
            number: 12,
            url: "https://gitlab.com/acme/shop/-/merge_requests/12",
            title: input.title,
            head: input.head,
            base: input.base,
          };
        },
      });
      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup,
        plan,
        files: [".gitlab-ci.yml"],
        push: true,
        secretsStored: true,
        phase: "provision",
      });

      expect(published).toMatchObject({
        branch: `${DEPLOY_SETUP_BRANCH}-2`,
        base: "main",
        published: true,
        pushed: true,
        prUrl: "https://gitlab.com/acme/shop/-/merge_requests/12",
      });
      expect(created).toEqual([{ head: `${DEPLOY_SETUP_BRANCH}-2`, base: "main" }]);
      expect(await project.git(project.root, "rev-parse", `${DEPLOY_SETUP_BRANCH}-2^`)).toBe(
        mainTip,
      );
      expect(await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH)).toBe(
        mergedBranchTip,
      );
    });

    it("starts from current main when the leftover local setup branch is behind main, and stops if checked out on it", async () => {
      const { plan, project, deps } = await gitlabRepo();
      // Leftover local branch at older main.
      await project.git(project.root, "branch", DEPLOY_SETUP_BRANCH);
      const behindTip = await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH);

      // Advance main with a conflicting edit to .gitlab-ci.yml.
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# newer main\n");
      await project.git(project.root, "commit", "-am", "advance main");
      await project.git(project.root, "push", "origin", "main");
      const mainTip = await project.git(project.root, "rev-parse", "main");

      // Uncommitted provision write on main succeeds on a fresh branch from main.
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# provision v2\n");
      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup: platformSetup("gitlab", []),
        plan,
        files: [".gitlab-ci.yml"],
        push: true,
        secretsStored: true,
        phase: "provision",
      });
      expect(published).toMatchObject({
        branch: `${DEPLOY_SETUP_BRANCH}-2`,
        pushed: true,
        prUrl: expect.any(String),
      });
      expect(await project.git(project.root, "rev-parse", `${DEPLOY_SETUP_BRANCH}-2^`)).toBe(
        mainTip,
      );
      expect(await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH)).toBe(behindTip);

      // Checked out directly on the behind branch: refuses with a plain-English precondition error.
      await project.git(project.root, "checkout", DEPLOY_SETUP_BRANCH);
      await expect(
        publishPlatformDeployment(deps, {
          git: gitClient(deps),
          setup: platformSetup("gitlab", []),
          plan,
          files: [".gitlab-ci.yml"],
          push: true,
          secretsStored: true,
          phase: "provision",
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining("git checkout main && git pull"),
      });
    });

    it("preserves an unpushed commit on a leftover local setup branch without losing it", async () => {
      const { plan, project, deps } = await gitlabRepo();
      // Leftover local branch with an unpushed commit.
      await project.git(project.root, "checkout", "-b", DEPLOY_SETUP_BRANCH);
      await writeFile(join(project.root, "unpushed-work.txt"), "do not lose me\n");
      await project.git(project.root, "add", "unpushed-work.txt");
      await project.git(project.root, "commit", "-m", "unpushed local work");
      const unpushedSha = await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH);

      // Back on main, advance main and write uncommitted change to .gitlab-ci.yml.
      await project.git(project.root, "checkout", "main");
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# main moved\n");
      await project.git(project.root, "commit", "-am", "main moved");
      await project.git(project.root, "push", "origin", "main");
      const mainTip = await project.git(project.root, "rev-parse", "main");

      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# fresh setup\n");
      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup: platformSetup("gitlab", []),
        plan,
        files: [".gitlab-ci.yml"],
        push: true,
        secretsStored: true,
        phase: "provision",
      });

      expect(published).toMatchObject({
        branch: `${DEPLOY_SETUP_BRANCH}-2`,
        pushed: true,
        prUrl: expect.any(String),
      });
      expect(await project.git(project.root, "rev-parse", `${DEPLOY_SETUP_BRANCH}-2^`)).toBe(
        mainTip,
      );
      // The unpushed commit on opscrew/deploy-setup MUST still be intact.
      expect(await project.git(project.root, "rev-parse", DEPLOY_SETUP_BRANCH)).toBe(unpushedSha);
      expect(
        await project.git(project.root, "show", `${DEPLOY_SETUP_BRANCH}:unpushed-work.txt`),
      ).toBe("do not lose me");
    });

    it("handles a leftover local setup branch with an open merge request: stops from main, updates when on that branch", async () => {
      const { plan, project, deps } = await gitlabRepo();
      // Open MR on opscrew/deploy-setup.
      await project.git(project.root, "checkout", "-b", DEPLOY_SETUP_BRANCH);
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# open mr\n");
      await project.git(project.root, "commit", "-am", "open mr setup");
      await project.git(project.root, "push", "-u", "origin", DEPLOY_SETUP_BRANCH);

      const openMr = {
        number: 19,
        url: "https://gitlab.com/acme/shop/-/merge_requests/19",
        title: "Add OpsCrew deployment setup for shop",
        head: DEPLOY_SETUP_BRANCH,
        base: "main",
      };
      const updated: number[] = [];
      const setup = platformSetup("gitlab", [], {
        findOpenChangeRequest: async (_r: unknown, head: string) =>
          head === DEPLOY_SETUP_BRANCH ? openMr : undefined,
        updateChangeRequest: async (_r: unknown, number: number, input: { title: string }) => {
          updated.push(number);
          return { ...openMr, title: input.title };
        },
      });

      // 1. From main with uncommitted changes: refuses cleanly with guidance instead of a git checkout error.
      await project.git(project.root, "checkout", "main");
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# from main\n");
      await expect(
        publishPlatformDeployment(deps, {
          git: gitClient(deps),
          setup,
          plan,
          files: [".gitlab-ci.yml"],
          push: true,
          secretsStored: true,
          phase: "provision",
        }),
      ).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(openMr.url),
        hint: expect.stringContaining(`git checkout ${DEPLOY_SETUP_BRANCH}`),
      });

      // 2. Switched to opscrew/deploy-setup: commits, pushes, and updates the open MR.
      await project.git(project.root, "checkout", "--", ".gitlab-ci.yml");
      await project.git(project.root, "checkout", DEPLOY_SETUP_BRANCH);
      await writeFile(join(project.root, ".gitlab-ci.yml"), "stages: [deploy]\n# updated mr\n");
      const { published } = await publishPlatformDeployment(deps, {
        git: gitClient(deps),
        setup,
        plan,
        files: [".gitlab-ci.yml"],
        push: true,
        secretsStored: true,
        phase: "provision",
      });

      expect(published).toMatchObject({
        branch: DEPLOY_SETUP_BRANCH,
        pushed: true,
        prUrl: openMr.url,
      });
      expect(updated).toEqual([19]);
      expect(
        await project.git(project.bare, "show", `${DEPLOY_SETUP_BRANCH}:.gitlab-ci.yml`),
      ).toContain("# updated mr");
    });
  },
);
