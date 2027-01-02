import { execFileSync } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import { findExecutable, NodeCommandRunner, OpsCrewError } from "@opscrew/core";
import { fakeFetch, fakeSecret } from "@opscrew/core/testing";
import { TEMPLATE_REVISIONS } from "@opscrew/iac-templates";
import {
  AwsTargetSchema,
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { previewsNext } from "../pull-request/merge-effect";
import { ensureDeployKey } from "../shared";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitHub,
  fakeSharedCloudflare,
  portainerPlan,
  previewTestPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  ScriptedRunner,
  sitePlan,
  testPlan,
} from "../testing";
import { firstAppLook, noOtherApps } from "../testing/other-apps";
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
  const provisionDeps = async (
    answer: ConstructorParameters<typeof ScriptedApprovalHandler>[0] = () => true,
  ) => {
    const handler = new ScriptedApprovalHandler(answer);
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
  const version = "0.2.15";
  const hash = provisionedPlanSha256(plan, version);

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
        provisionedBy: "0.2.15",
        webPortsOpenTo: "cloudflare",
      },
    });
    expect(provisionedPlanSha256(recorded, version)).toBe(hash);
  });

  it("ignores cicd.skipPaths", () => {
    const skipping = DeployPlanSchema.parse({
      ...plan,
      cicd: { ...plan.cicd, skipPaths: ["docs/**", "*.md"] },
    });
    expect(provisionedPlanSha256(skipping, version)).toBe(hash);
  });

  it("ignores app.sharedPaths", () => {
    const sharing = DeployPlanSchema.parse({
      ...plan,
      app: { ...plan.app, sharedPaths: ["packages/shared"] },
    });
    expect(provisionedPlanSha256(sharing, version)).toBe(hash);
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
    expect(provisionedPlanSha256(changed, version)).toBe(hash);
  });

  it("ignores deployment.url, which `opscrew verify` writes and removes", () => {
    const verified = DeployPlanSchema.parse({
      ...plan,
      deployment: { ...plan.deployment, url: "https://shop.example.com" },
    });
    expect(provisionedPlanSha256(verified, version)).toBe(hash);
  });

  it("changes with anything else, such as the branch or the port", () => {
    const branch = DeployPlanSchema.parse({ ...plan, cicd: { ...plan.cicd, branch: "release" } });
    const port = DeployPlanSchema.parse({ ...plan, app: { ...plan.app, port: 8080 } });
    expect(provisionedPlanSha256(branch, version)).not.toBe(hash);
    expect(provisionedPlanSha256(port, version)).not.toBe(hash);
  });

  it("changes with the OpsCrew version", () => {
    expect(provisionedPlanSha256(plan, "0.2.16")).not.toBe(hash);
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
    expect(provisioned.deployment.provisionedPlanSha256).toBe(
      provisionedPlanSha256(provisioned, first.deps.version),
    );
    expect(provisioned.deployment.provisionedBy).toBe(first.deps.version);
    await merge(project, "opscrew/deploy-setup");

    // An approval, a cost change and the address verify records since, as other commands make
    // them, don't stop the update.
    await editPlan(planFile, (plan) => ({
      ...plan,
      deployment: { ...plan.deployment, url: "https://shop.example.com" },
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
        [
          "getRepo",
          "findOpenPullRequest",
          "createPullRequest",
          "updatePullRequest",
          "getRepoVariable",
        ],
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
    expect(pull?.body).toContain("- **Files whose change starts no deploy:** added `docs/**`");
    expect(pull?.body).toContain("Merging this deploys the same code once");
    expect(pull?.body).toContain("`[skip ci]` in the merge commit's message");
    expect(pull?.body).toContain(
      "- **Files OpsCrew writes:** the deploy pipeline changes to match",
    );
    // The plan with its new list goes in the same commit.
    const committed = execFileSync(
      "git",
      ["-C", project.root, "show", "--name-only", "--format=", "HEAD"],
      { encoding: "utf8" },
    );
    expect(committed).toContain("opscrew/plan.yaml");
    // Audited as provision, which wrote the files first.
    const phases = new Set(run.deps.audit.entries.flatMap(({ phase }) => phase ?? []));
    expect(phases).toEqual(new Set(["provision"]));

    // Identical files: provision with the same plan writes the same bytes.
    await merge(project, "opscrew/deploy-setup-2");
    const again = await project.provisionDeps();
    await runProvision(again.deps, { services: again.services });
    expect(await readFile(join(project.root, workflowPath(provisioned)), "utf8")).toBe(workflow);
  });

  it("never advises skipping the run on an open first setup, whose merge is the first deploy", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    const [pull] = project.github.pulls;
    const url = "https://github.com/acme/shop/pull/7";
    project.github.openPulls.set("opscrew/deploy-setup", { ...pull, number: 7, url });
    await editPlan(first.deps.paths.files.plan, (plan) => ({
      ...plan,
      cicd: { ...plan.cicd, skipPaths: ["docs/**"] },
    }));
    const { deps } = await project.updateDeps(() => true);
    const result = await updateWorkflows(deps, { services: { github: project.github } });
    expect(result.prUrl).toBe(url);
    expect(deps.reporter.text()).not.toContain("[skip ci]");
    // The setup's own text still says it all: the new list is in the workflow it adds.
    expect(pull?.body).toContain("This pull request adds the deployment setup");
    expect(deps.reporter.text()).toContain("whose title and text already say what it changes");
    expect(project.github.pullUpdates).toEqual([]);
  });

  it("writes no record on a plan-only run", async () => {
    const project = await serverProject();
    const { deps, services } = await project.provisionDeps();
    await runProvision(deps, { services, planOnly: true });
    const plan = await readArtifact("plan", deps.paths.files.plan);
    expect(plan.deployment.provisionedPlanSha256).toBeUndefined();
    expect(plan.deployment.provisionedBy).toBeUndefined();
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

  it("stops provision before it applies anything when an edited workflow has another version's scripts (#749)", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    await merge(project, "opscrew/deploy-setup");
    const plan = await readArtifact("plan", first.deps.paths.files.plan);
    const path = workflowPath(plan);
    const file = join(project.root, path);
    // The user's workflow from OpsCrew 0.2.14, beside the scripts of this version.
    const [, ...body] = (await readFile(file, "utf8")).split("\n");
    const mixed = [
      `# opscrew: generator=0.2.14 template=gha-deploy@2 digest=sha256:${"0".repeat(64)}`,
      ...body,
    ].join("\n");
    await writeFile(file, mixed);

    const again = await project.provisionDeps((request) => request.confirmPhrase === undefined);
    const engine = new FakeEngine();
    const error = (await runProvision(again.deps, {
      services: { ...again.services, engine: async () => engine },
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(
      `Nothing was changed. This run can't work with your copy of ${path}`,
    );
    expect(error.message).toContain("runs scripts of another OpsCrew version than its own");
    expect(error.hint).toContain(`\`opscrew provision\``);
    expect(error.hint).toContain(`--confirm ${path}`);
    expect(again.handler.requests.map((r) => r.confirmPhrase)).toEqual([path]);
    expect(engine.calls).not.toContain("apply");
    expect(await readFile(file, "utf8")).toBe(mixed);

    // Agreed, it asks again with the exact change, and the workflow is this version's.
    const agreed = await project.provisionDeps();
    await runProvision(agreed.deps, { services: agreed.services });
    const asked = agreed.handler.requests.filter((r) => r.confirmPhrase === path);
    expect(asked.map((r) => r.artifacts?.length)).toEqual([undefined, 1]);
    expect(await readFile(file, "utf8")).toContain(
      `template=gha-deploy@${TEMPLATE_REVISIONS["gha-deploy"]}`,
    );
  });

  it("lets provision go on with an edited workflow that does all the plan needs (#749)", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    await merge(project, "opscrew/deploy-setup");
    const plan = await readArtifact("plan", first.deps.paths.files.plan);
    const file = join(project.root, workflowPath(plan));
    const edited = `${await readFile(file, "utf8")}# my own line\n`;
    await writeFile(file, edited);
    const again = await project.provisionDeps((request) => request.confirmPhrase === undefined);
    await runProvision(again.deps, { services: again.services });
    expect(await readFile(file, "utf8")).toBe(edited);
    expect(again.handler.requests.map((r) => r.kind)).toContain("iac-apply");
  });

  it("stops on another branch naming itself, and without the deploy key in its own words", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    await merge(project, "opscrew/deploy-setup");
    await editPlan(first.deps.paths.files.plan, (plan) => ({
      ...plan,
      cicd: { ...plan.cicd, skipPaths: ["docs/**"] },
    }));
    const services = throwingServices(only(project.github, [], "GitHub"));

    await project.git(project.root, "switch", "-c", "feature");
    const elsewhere = await project.updateDeps(() => true);
    const branch = (await updateWorkflows(elsewhere.deps, { services }).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(branch.code).toBe("PHASE_PRECONDITION");
    expect(branch.message).toContain("This clone is on feature");
    expect(branch.hint).toBe(
      "Run `git checkout main && git pull`, then run `opscrew workflows update` again.",
    );

    await project.git(project.root, "switch", "main");
    await rm(first.deps.paths.files.deployKeyPub);
    const keyless = await project.updateDeps(() => true);
    const key = (await updateWorkflows(keyless.deps, { services }).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(key.code).toBe("PHASE_PRECONDITION");
    expect(key.message).toContain(
      "The project's deploy key is not on this computer, so OpsCrew cannot render the pipeline files.",
    );
    expect(elsewhere.handler.requests).toEqual([]);
    expect(keyless.handler.requests).toEqual([]);
  });

  it("stops on main while provision's pull request is still open, naming itself", async () => {
    const project = await serverProject();
    const first = await project.provisionDeps();
    await runProvision(first.deps, { services: first.services });
    const url = "https://github.com/acme/shop/pull/7";
    project.github.openPulls.set("opscrew/deploy-setup", { number: 7, url });
    // Back on main, with the deployment files the open pull request carries.
    await project.git(project.root, "switch", "main");
    await project.git(project.root, "checkout", "opscrew/deploy-setup", "--", "opscrew");

    const { deps, handler } = await project.updateDeps(() => true);
    const services = throwingServices(
      only(project.github, ["getRepo", "findOpenPullRequest"], "GitHub"),
    );
    const error = (await updateWorkflows(deps, { services }).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(`pull request ${url} from an earlier OpsCrew run`);
    expect(error.hint).toBe(
      `Run \`git checkout opscrew/deploy-setup\`, then run \`opscrew workflows update\` again. To start a new pull request instead, merge or close ${url} first.`,
    );
    expect(handler.requests).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows on a promoted environment", () => {
  it("never says that the merge deploys the same code", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true }),
      environment: { deploySource: { from: "promote", source: "staging" }, runner: "github" },
    });
    const project = await createProject(plan);
    await writeArtifact(
      "plan",
      join(project.root, "opscrew/environments/staging/plan.yaml"),
      DeployPlanSchema.parse({
        ...testPlan(),
        app: { ...testPlan().app, name: "shop-staging" },
        environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
        cicd: { ...testPlan().cicd, workflowPath: undefined },
      }),
    );
    const github = new FakeGitHub();
    const deps = await createTestPhaseDeps({
      root: project.root,
      runner: gitOnlyRunner(),
      approvalHandler: new ScriptedApprovalHandler(() => true),
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, deps.version),
        provisionedBy: deps.version,
      },
    });
    const services = throwingServices(
      only(
        github,
        ["getRepo", "findOpenPullRequest", "createPullRequest", "getRepoVariable"],
        "GitHub",
      ),
    );
    await updateWorkflows(deps, { services });
    expect(github.pulls[0]?.body).toContain("`opscrew promote --to prod`");
    expect(github.pulls[0]?.body).not.toContain("the same code once");
    expect(deps.reporter.text()).not.toContain("the same code once");
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows on a preview environment", () => {
  it("writes the preview workflow and says what merging it does for pull requests", async () => {
    const project = await createProject(testPlan());
    const plan = previewTestPlan();
    const github = new FakeGitHub();
    const handler = new ScriptedApprovalHandler(() => true);
    const deps = await createTestPhaseDeps({
      root: project.root,
      environment: "preview",
      runner: gitOnlyRunner(),
      approvalHandler: handler,
    });
    await ensureDeployKey(deps.paths, deps.redactor);
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, deps.version),
        provisionedBy: deps.version,
      },
    });
    await project.git(project.root, "add", "opscrew");
    await project.git(project.root, "commit", "-m", "the preview environment");
    await project.git(project.root, "push", "origin", "main");

    const result = await updateWorkflows(deps, {
      services: throwingServices(
        only(
          github,
          ["getRepo", "findOpenPullRequest", "createPullRequest", "getRepoVariable"],
          "GitHub",
        ),
      ),
    });
    expect(result.written).toEqual([".github/workflows/opscrew-preview.yml"]);
    const once = `Once ${result.prUrl} is merged, ${previewsNext(plan)}.`;
    expect(deps.reporter.text()).toContain(once);
    expect(deps.reporter.text()).not.toContain("deploys the same code once");
    const [pull] = github.pulls;
    expect(pull?.body).toContain(`Once it is merged, ${previewsNext(plan)}.`);
    expect(pull?.body).not.toContain("[skip ci]");
  });
});

describe.skipIf(!findExecutable("git"))("updateWorkflows refuses", () => {
  /** A deps for `plan` written as the environment's plan, with the record when `recorded`. */
  async function refusal(plan: DeployPlan, recorded = true) {
    const deps = await createTestPhaseDeps();
    const written = recorded
      ? {
          ...plan,
          deployment: {
            ...plan.deployment,
            provisionedPlanSha256: provisionedPlanSha256(plan, deps.version),
            provisionedBy: deps.version,
          },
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

  it("a record without the version that provisioned it, which is no record", async () => {
    const plan = testPlan({ deployed: true });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      deployment: {
        ...plan.deployment,
        generatedBy: deps.version,
        provisionedPlanSha256: provisionedPlanSha256(plan, deps.version),
      },
    });
    const error = (await updateWorkflows(deps).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.message).toBe(
      "opscrew/plan.yaml has no record of an `opscrew provision` (deployment.provisionedPlanSha256 and deployment.provisionedBy), so OpsCrew can't tell that the deployment matches the plan. Nothing was changed.",
    );
  });

  it("a plan changed since in more than cicd.skipPaths and app.sharedPaths", async () => {
    const plan = testPlan({ deployed: true });
    const deps = await createTestPhaseDeps();
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, port: 8080 },
      deployment: {
        ...plan.deployment,
        provisionedPlanSha256: provisionedPlanSha256(plan, deps.version),
        provisionedBy: deps.version,
      },
    });
    const error = (await updateWorkflows(deps).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      "opscrew/plan.yaml changed since the last `opscrew provision` (OpsCrew 0.0.0-test) in more than cicd.skipPaths and app.sharedPaths (a move or replica change that provision recorded counts too), so the pipeline files alone can't follow it. Nothing was changed.",
    );
    expect(error.hint).toBe(
      "Run `npx opscrew provision`: it writes the pipeline files with the rest of the deployment.",
    );
  });

  it("another OpsCrew version than the one that provisioned the plan, naming that version", async () => {
    const plan = testPlan({ deployed: true });
    const deps = await createTestPhaseDeps({ version: "0.2.16" });
    const record = {
      provisionedBy: "0.2.15",
      provisionedPlanSha256: provisionedPlanSha256(plan, "0.2.15"),
    };
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      deployment: { ...plan.deployment, ...record },
    });
    const error = (await updateWorkflows(deps).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toBe(
      "OpsCrew 0.2.15 provisioned shop from this plan, and this is OpsCrew 0.2.16, whose pipeline files can expect server changes only its `opscrew provision` makes. Nothing was changed.",
    );
    expect(error.hint).toBe(
      "Run `npx opscrew provision`: it writes the pipeline files with the rest of the deployment. To keep that provision, run `npx opscrew@0.2.15 workflows update` instead.",
    );

    // The plan changed as well: only provision helps, and the message says which OpsCrew ran it.
    await writeArtifact("plan", deps.paths.files.plan, {
      ...plan,
      app: { ...plan.app, port: 8080 },
      deployment: { ...plan.deployment, ...record },
    });
    const changed = (await updateWorkflows(deps).catch((e: unknown) => e)) as OpsCrewError;
    expect(changed.message).toContain(
      "changed since the last `opscrew provision` (OpsCrew 0.2.15)",
    );
    expect(changed.hint).not.toContain("npx opscrew@");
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
    expect(await refusal(aws)).toBe(
      "`opscrew workflows update` writes the pipeline files of an app on a server; this app runs on a managed cloud (AWS, Azure or Google Cloud), whose pipeline files only `opscrew provision` writes. Nothing was changed.",
    );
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
