import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { findExecutable, NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import {
  AwsTargetSchema,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  portainerPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  sitePlan,
  testPlan,
} from "../testing";
import { firstAppLook, noOtherApps } from "../testing/other-apps";
import { provisionedPlanSha256 } from "./publish";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";
import { updateWorkflows } from "./workflows-update";

const HCLOUD = fakeSecret("hcloud-token", "workflows-update");
const STRIPE = fakeSecret("stripe-live-key", "workflows-update");

/** `target` with every method but `allowed` throwing, so a test shows none of them is called. */
function only<T extends object>(target: T, allowed: readonly string[], name: string): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver);
      if (typeof value !== "function") return value;
      if (allowed.includes(String(property))) return value.bind(object);
      return () => {
        throw new Error(`${name}.${String(property)} was called`);
      };
    },
  });
}

const forbidden = (what: string) => () => {
  throw new Error(`${what} was called`);
};

/** Provision's fakes with every infrastructure, provider, SSH and Cloudflare call throwing. */
function throwingServices(github: ProvisionServices["github"]): ProvisionServices {
  return {
    engine: forbidden("the engine"),
    provider: { configured: true, verify: forbidden("the provider") },
    tcpConnect: forbidden("a TCP connection"),
    remote: forbidden("SSH"),
    sleep: forbidden("a wait"),
    otherApps: { inspect: forbidden("the other apps' look") },
    sharedCloudflare: forbidden("Cloudflare"),
    github,
  } as unknown as ProvisionServices;
}

/** Only git runs; anything else (ssh, ssh-keyscan, tofu) throws. */
function gitOnlyRunner(): ScriptedRunner {
  const real = new NodeCommandRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command !== "git") throw new Error(`${command} was run`);
    return real.run(command, args, options);
  });
}

/** Merges `branch` into main as GitHub would, and leaves the clone on main. */
async function merge(project: Awaited<ReturnType<typeof createProject>>, branch: string) {
  await project.git(project.root, "switch", "main");
  await project.git(project.root, "merge", "--ff-only", branch);
  await project.git(project.root, "push", "origin", "main");
  await project.git(project.root, "branch", "-d", branch);
}

async function serverProject(plan: DeployPlan = testPlan()) {
  const project = await createProject(plan);
  await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
  const env = {
    ...process.env,
    OPSCREW_HOME: join(project.root, ".home-opscrew"),
    HCLOUD_TOKEN: HCLOUD,
    OPSCREW_APP_ENV_FILE: "production.env",
  };
  const github = new FakeGitHub();
  const zone = new FakeZone();
  const provisionDeps = async () => {
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env,
      runner: projectRunner(),
      approvalHandler: handler,
    });
    deps.redactor.addLiteral(HCLOUD, "HCLOUD_TOKEN");
    const deployed = (await readArtifact("plan", deps.paths.files.plan)).deployment.lastApplyAt;
    const services: ProvisionServices = {
      otherApps: deployed === undefined ? { inspect: noOtherApps } : await firstAppLook(deps.paths),
      engine: async () => new FakeEngine(),
      provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
      github,
      tcpConnect: async () => true,
      remote: readyRemote,
      sleep: async () => undefined,
      sharedCloudflare: fakeSharedCloudflare(zone),
    };
    return { deps, handler, services };
  };
  /** Deps for the update: git alone runs, and any `fetch` throws. */
  const updateDeps = async (answer: ConstructorParameters<typeof ScriptedApprovalHandler>[0]) => {
    const handler = new ScriptedApprovalHandler(answer);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env,
      runner: gitOnlyRunner(),
      approvalHandler: handler,
    });
    return { deps, handler };
  };
  return { ...project, env, github, provisionDeps, updateDeps };
}

async function editPlan(file: string, change: (plan: DeployPlan) => DeployPlan) {
  await writeArtifact("plan", file, change(await readArtifact("plan", file)));
}

const workflowPath = (plan: DeployPlan) => plan.cicd.workflowPath;

describe("provisionedPlanSha256", () => {
  const plan = testPlan();
  const hash = provisionedPlanSha256(plan);

  it("ignores the plan's records", () => {
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const recorded = DeployPlanSchema.parse({
      ...plan,
      updatedAt: "2026-12-01T00:00:00.000Z",
      deployment: {
        lastPlanHash: "a".repeat(64),
        lastApplyAt: "2026-12-01T00:00:00.000Z",
        firstDeployAt: "2026-12-01T00:00:00.000Z",
        generatedBy: "0.2.15",
        provisionedPlanSha256: "b".repeat(64),
      },
    });
    expect(provisionedPlanSha256(recorded)).toBe(hash);
  });

  it("ignores cicd.skipPaths", () => {
    const skipping = DeployPlanSchema.parse({
      ...plan,
      cicd: { ...plan.cicd, skipPaths: ["docs/**", "*.md"] },
    });
    expect(provisionedPlanSha256(skipping)).toBe(hash);
  });

  it("ignores app.sharedPaths", () => {
    const sharing = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, sharedPaths: ["packages/shared"] },
    });
    expect(provisionedPlanSha256(sharing)).toBe(hash);
  });

  it("ignores approvals and cost, which other commands change", () => {
    const changed = DeployPlanSchema.parse({
      ...plan,
      approvals: [
        {
          planHash: "c".repeat(64),
          approver: "you",
          at: "2026-12-01T00:00:00.000Z",
          kind: "dns-apply",
        },
      ],
      cost: { ...plan.cost, asOf: "2026-12-01T00:00:00.000Z" },
    });
    expect(provisionedPlanSha256(changed)).toBe(hash);
  });

  it("changes with anything else, such as the branch or the port", () => {
    const branch = DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, branch: "release" } });
    const port = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, port: 8080 } });
    expect(provisionedPlanSha256(branch)).not.toBe(hash);
    expect(provisionedPlanSha256(port)).not.toBe(hash);
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows on a server with GitHub Actions", () => {
  it("records the plan provision applied, writes only the pipeline files, and writes provision's bytes", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });

    // The record: provision wrote it, and it is the hash of the committed plan.
    const planFile = first.deps.paths.files.plan;
    const provisioned = await readArtifact("plan", planFile);
    expect(provisioned.deployment.provisionedPlanSha256).toBe(provisionedPlanSha256(provisioned));
    await merge(project, "opscrew/deploy-setup");

    // An approval and a cost change since, as other commands make them, don't stop the update.
    await editPlan(planFile, (plan) => ({
      ...plan,
      approvals: [
        ...plan.approvals,
        {
          planHash: "c".repeat(64),
          approver: "you",
          at: "2026-12-01T00:00:00.000Z",
          kind: "dns-apply",
        },
      ],
      cost: { ...plan.cost, asOf: "2026-12-01T00:00:00.000Z" },
    }));
    // Nothing to do: the files are provision's bytes for the same plan.
    const idle = await project.updateDeps(() => true);
    const services = throwingServices(
      only(
        project.github,
        ["getRepo", "findOpenPullRequest", "createPullRequest", "updatePullRequest"],
        "GitHub",
      ),
    );
    await expect(updateWorkflows(idle.deps, { services })).resolves.toEqual({ written: [] });
    expect(idle.handler.requests).toEqual([]);
    expect(idle.deps.reporter.text()).toContain("already current");
    // Provision's own pull request alone.
    expect(project.github.pulls).toHaveLength(1);

    // A new skip list: only the repo-write approval and the pull request, every other fake throws.
    await editPlan(planFile, (plan) => ({
      ...plan,
      cicd: { ...plan.cicd, skipPaths: ["docs/**"] },
    }));
    const run = await project.updateDeps(() => true);
    const result = await updateWorkflows(run.deps, { services });
    expect(run.handler.requests.map((r) => r.kind)).toEqual([
      "repo-write",
      "git-push",
      "pull-request",
    ]);
    expect(result.written).toContain(workflowPath(provisioned));
    expect(result.prUrl).toBe("https://github.com/acme/shop/pull/7");
    const workflow = await readFile(join(project.root, workflowPath(provisioned)), "utf8");
    expect(workflow).toContain('"!docs/**"');
    const [, pull] = project.github.pulls;
    expect(pull?.head).toBe("opscrew/deploy-setup-2");
    expect(pull?.body).toContain("Merging it deploys the same code once");
    expect(pull?.body).toContain("`[skip ci]` in the merge commit's message");
    expect(pull?.body).toContain(`\`${workflowPath(provisioned)}\``);
    // The plan with its new list goes in the same commit.
    const committed = execFileSync(
      "git",
      ["-C", project.root, "show", "--name-only", "--format=", "HEAD"],
      { encoding: "utf8" },
    );
    expect(committed).toContain("opscrew/plan.yaml");

    // Identical files: provision with the same plan writes the same bytes.
    await merge(project, "opscrew/deploy-setup-2");
    const again = await project.provisionDeps();
    await runProvision(again.deps, { services: again.services });
    expect(await readFile(join(project.root, workflowPath(provisioned)), "utf8")).toBe(workflow);
  });

  it("writes no record on a plan-only run", async () => {
    const project = await serverProject();
    const { deps, services } = await project.provisionDeps();
    await runProvision(deps, { services, planOnly: true });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.deployment.provisionedPlanSha256).toBeUndefined();
  });

  it("asks for a hand-edited workflow on its own, with its path to type, and keeps it when refused", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    await merge(project, "opscrew/deploy-setup");
    const plan = await readArtifact("plan", first.deps.paths.files.plan);
    const file = join(project.root, workflowPath(plan));
    const edited = `${await readFile(file, "utf8")}# my own line\n`;
    await writeFile(file, edited);

    const { deps, handler } = await project.updateDeps(
      (request) => request.confirmPhrase === undefined,
    );
    await expect(updateWorkflows(deps, { services: { github: project.github } })).resolves.toEqual({
      written: [],
    });
    expect(handler.requests).toEqual([
      expect.objectContaining({
        kind: "repo-write",
        title: `Replace ${workflowPath(plan)} (edited by hand)`,
        confirmPhrase: workflowPath(plan),
      }),
    ]);
    expect(await readFile(file, "utf8")).toBe(edited);
    // Provision's own pull request alone.
    expect(project.github.pulls).toHaveLength(1);
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows refuses", () => {
  /** A deps for `plan` written as the environment's plan, with the record when `recorded`. */
  async function refusal(plan: DeployPlan, recorded = true) {
    const deps = await createTestPhaseDeps();
    const written = recorded
      ? {
          ...plan,
          deployment: { ...plan.deployment, provisionedPlanSha256: provisionedPlanSha256(plan) },
        }
      : plan;
    await writeArtifact("plan", deps.paths.files.plan, written);
    const error = await updateWorkflows(deps, { services: throwingServices(undefined) }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((error as OpsCrewError).hint).toContain("`npx opscrew provision`");
    return (error as OpsCrewError).message;
  }

  it("an environment never provisioned (no record)", async () => {
    expect(await refusal(testPlan({ deployed: true }), false)).toContain(
      "has no record of an `opscrew provision`",
    );
  });

  it("a plan changed since in more than cicd.skipPaths and app.sharedPaths", async () => {
    const plan = testPlan({ deployed: true });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, port: 8080 },
      deployment: { ...plan.deployment, provisionedPlanSha256: provisionedPlanSha256(plan) },
    });
    const error = (await updateWorkflows(deps).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("changed since the last `opscrew provision`");
    expect(error.hint).toContain("`npx opscrew provision`");
  });

  it("a managed cloud target", async () => {
    const plan = testPlan({ postgres: false });
    const aws = DeployPlanSchema.parse({
      ...plan,
      target: AwsTargetSchema.parse({
        provider: "aws",
        mode: "aws-managed",
        region: "us-east-1",
        preset: "lean",
        compute: "lightsail-containers",
        components: {
          compute: {
            service: "lightsail-containers",
            why: "Lean container",
            alternatives: [],
            monthlyCostUsd: 7,
            config: { power: "nano", scale: 1 },
          },
        },
      }),
    });
    expect(await refusal(aws)).toContain("managed cloud");
  });

  it.each([
    ["Portainer", portainerPlan(), "in your Portainer"],
    ["Cloudflare Workers", sitePlan(), "on Cloudflare hosting"],
    ["GitHub Pages", sitePlan({ provider: "github-pages" }), "on GitHub Pages"],
  ])("%s", async (_name, plan, where) => {
    expect(await refusal(plan)).toContain(`this app runs ${where}`);
  });

  it("a hosting account", async () => {
    const plan = testPlan({ postgres: false });
    const hosting = DeployPlanSchema.parse({
      ...plan,
      target: { provider: "hosting", panel: "cpanel", app: "php", webRoot: "public" },
      services: [],
      externalServices: [],
      dns: { provider: "none", domain: "app.example.com", proxied: false, www: false },
      security: { ...plan.security, httpAllowedFrom: "any" },
    });
    expect(await refusal(hosting)).toContain("this app runs on a hosting account");
  });

  it("a server whose pipeline has no path filter", async () => {
    const plan = testPlan();
    const gitlab = DeployPlanSchema.parse({
      ...plan,
      cicd: { provider: "gitlab-ci", registry: "gitlab-registry", branch: "main" },
    });
    expect(await refusal(gitlab)).toContain('cicd.provider "gitlab-ci"');
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows on a server with Forgejo Actions", () => {
  it("writes the bytes provision writes for the same plan, and opens the pull request on Forgejo", async () => {
    const token = fakeSecret("forgejo-token", "workflows-update");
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
    await writeFile(join(project.root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);
    for (const args of [
      ["remote", "set-url", "origin", "https://codeberg.org/alice/shop.git"],
      ["remote", "set-url", "--push", "origin", project.bare],
    ]) {
      execFileSync("git", ["-C", project.root, ...args]);
    }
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
            title: "OpsCrew: the pipeline files for shop",
            head: { ref: "opscrew/deploy-setup" },
            base: { ref: "main" },
          },
        },
      },
      { base: "https://codeberg.org/api/v1" },
    );
    const secrets = new Set<string>();
    const forgejoFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && /\/repos\/alice\/shop\/actions\/secrets\?/.test(url)) {
        return new Response(JSON.stringify([...secrets].map((name) => ({ name }))), {
          status: 200,
        });
      }
      const put = /\/repos\/alice\/shop\/actions\/secrets\/([^/?]+)/.exec(url);
      if (method === "PUT" && put) {
        secrets.add(decodeURIComponent(put[1] as string));
        return new Response(null, { status: 204 });
      }
      return fetch(input, init);
    };
    const env = {
      ...process.env,
      OPSCREW_HOME: join(project.root, ".home-opscrew"),
      HCLOUD_TOKEN: HCLOUD,
      FORGEJO_TOKEN: token,
      OPSCREW_APP_ENV_FILE: "production.env",
    };
    const provision = async () => {
      const deps = await createTestPhaseDeps({
        root: project.root,
        env,
        runner: projectRunner(),
        approvalHandler: new ScriptedApprovalHandler(() => true),
        fetch: forgejoFetch,
      });
      const deployed = (await readArtifact("plan", deps.paths.files.plan)).deployment.lastApplyAt;
      await runProvision(deps, {
        services: {
          otherApps:
            deployed === undefined ? { inspect: noOtherApps } : await firstAppLook(deps.paths),
          engine: async () => new FakeEngine(),
          provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
          tcpConnect: async () => true,
          remote: readyRemote,
          sleep: async () => undefined,
          sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
        },
      });
      return deps;
    };

    const first = await provision();
    await merge(project, "opscrew/deploy-setup");
    const planFile = first.paths.files.plan;
    await editPlan(planFile, (current) => ({
      ...current,
      cicd: { ...current.cicd, skipPaths: ["docs/**"] },
    }));
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      env,
      runner: gitOnlyRunner(),
      approvalHandler: handler,
      fetch: forgejoFetch,
    });
    const result = await updateWorkflows(deps);
    expect(handler.requests.map((r) => r.kind)).toEqual(["repo-write", "git-push", "pull-request"]);
    expect(result.prUrl).toBe("https://codeberg.org/alice/shop/pulls/9");
    const opened = calls.filter((c) => c.method === "POST" && c.path === "/repos/alice/shop/pulls");
    expect(opened).toHaveLength(2);
    expect(JSON.stringify(opened[1]?.body)).toContain("[skip ci]");
    const path = ".forgejo/workflows/opscrew-deploy.yml";
    const workflow = await readFile(join(project.root, path), "utf8");
    expect(workflow).toContain('"!docs/**"');

    await merge(project, "opscrew/deploy-setup-2");
    await provision();
    expect(await readFile(join(project.root, path), "utf8")).toBe(workflow);
  });
});
