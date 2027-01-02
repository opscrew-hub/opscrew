// Issue #800: a preview environment of a project on GitLab, set up by `opscrew provision`.
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { FakeZone } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  hostPlanHash,
} from "@opscrew/connector-ssh-host";
import type { GitPlatformChangeRequest, RemoteExec } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { previewWorkflowPath, stampMarker } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments";
import {
  createProject,
  createTestPhaseDeps,
  FakeEngine,
  FakeGitPlatform,
  fakeCloudflare,
  fakeSharedCloudflare,
  freshFacts,
  previewTestPlan,
  projectRunner,
  readyRemote,
  ScriptedApprovalHandler,
  testPlan,
  writeArchitecture,
} from "../testing";
import { previewDeploymentFiles } from "./render";
import { runProvision } from "./run";
import type { ProvisionServices } from "./types";

const PIPELINE = ".gitlab/opscrew-deploy-preview.yml";
const RECIPE = "opscrew/environments/preview/previews";

/** `plan` for a project on GitLab, whose registry may have an address of its own. */
function onGitLab(plan: DeployPlan, registryHost?: string): DeployPlan {
  const { deployment: _, ...rest } = plan;
  return DeployPlanSchema.parse({
    ...rest,
    cicd: {
      provider: "gitlab-ci",
      registry: "gitlab-registry",
      branch: "main",
      deployTags: { enabled: false },
      ...(registryHost === undefined ? {} : { registryHost }),
    },
  });
}

/** GitLab with the registry's own answer for the project's images, and its merge requests. */
class FakeGitLab extends FakeGitPlatform {
  readonly requests: { title: string; body: string }[] = [];
  /** Each variable it stores, and its environment scope. */
  readonly scopes = new Map<string, string | undefined>();

  constructor(readonly containerImage?: string) {
    super();
  }

  override async getRepo(remote: { fullPath: string; host: string }) {
    const repo = await super.getRepo(remote);
    return this.containerImage === undefined
      ? repo
      : { ...repo, containerImage: this.containerImage };
  }

  override async setSecret(
    remote: unknown,
    name: string,
    _value?: string,
    options: { environment?: string } = {},
  ) {
    this.scopes.set(name, options.environment);
    return super.setSecret(remote, name);
  }

  override async createChangeRequest(
    remote: { fullPath: string; host: string },
    input: { title: string; body: string; head: string; base: string },
  ): Promise<GitPlatformChangeRequest> {
    this.requests.push(input);
    return super.createChangeRequest(remote, input);
  }
}

/** A project on GitLab at `url` with a preview environment, and the server its previews run on. */
async function projectOnGitLab(o: { url: string; registryHost?: string; containerImage?: string }) {
  const project = await createProject(onGitLab(testPlan()));
  const { root, git } = project;
  await git(root, "remote", "set-url", "origin", o.url);
  await git(root, "remote", "set-url", "--push", "origin", project.bare);
  await writeArchitecture(join(root, "opscrew", "architecture.json"), "shop");
  await appendFile(join(root, ".gitignore"), ".env.*\n");
  // What an earlier OpsCrew wrote there, which GitLab never runs.
  const stray = ".github/workflows/opscrew-preview.yml";
  await mkdir(join(root, dirname(stray)), { recursive: true });
  const { content } = stampMarker(
    {
      path: stray,
      content: "name: OpsCrew preview\n",
      template: { id: "gha-preview", revision: 3 },
    },
    "0.2.18",
  );
  await writeFile(join(root, stray), content);
  await git(root, "add", ".gitignore", stray);
  await git(root, "commit", "-q", "-m", "An earlier setup");
  await git(root, "push", "-q", "origin", "main");
  const handler = new ScriptedApprovalHandler(() => true);
  const deps = await createTestPhaseDeps({
    root,
    environment: "preview",
    env: {
      ...process.env,
      OPSCREW_HOME: join(root, ".home-opscrew"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      GITLAB_TOKEN: fakeSecret("gitlab-token", "previews"),
      GITLAB_HOST: "gitlab.com",
    },
    runner: projectRunner(),
    approvalHandler: handler,
  });
  await writeArtifact(
    "plan",
    environmentPaths(deps.paths, "preview").files.plan,
    onGitLab(previewTestPlan(), o.registryHost),
  );
  await writeFile(
    join(root, ".env.preview"),
    `STRIPE_SECRET_KEY=${fakeSecret("stripe-live-key", "preview")}\n`,
  );
  const gitlab = new FakeGitLab(o.containerImage);
  const applies: HostPlan[] = [];
  const facts: HostFacts = HostFactsSchema.parse({
    ...freshFacts({ user: "deploy" }),
    deployUser: { groups: ["deploy", "docker"], keys: [] },
  });
  const services: ProvisionServices = {
    engine: async () => new FakeEngine(),
    provider: { configured: true, verify: async () => ({ ok: true, message: "ok" }) },
    gitPlatform: gitlab.client,
    tcpConnect: async () => true,
    remote: readyRemote,
    sleep: async () => undefined,
    sharedCloudflare: fakeSharedCloudflare(new FakeZone()),
    cloudflare: fakeCloudflare(),
    serverHost: {
      inspect: async () => facts,
      apply: async (
        _remote: RemoteExec,
        plan: HostPlan,
        options: ApplyOptions,
      ): Promise<ApplyResult> => {
        if (options.approvedHash !== hostPlanHash(plan)) throw new Error("hash mismatch");
        applies.push(plan);
        return { applied: plan.steps.map((step) => step.id), skipped: [] };
      },
    },
  };
  return { ...project, deps, handler, gitlab, services, applies, stray };
}

describe.skipIf(!findExecutable("git"))("previews of a project on GitLab (#800)", () => {
  it("names the project's own image in the recipe and the approval, and writes GitLab's pipeline", async () => {
    const app = await projectOnGitLab({ url: "https://gitlab.com/Acme/web.team/shop.git" });
    const { root, deps, gitlab } = app;
    const image = "registry.gitlab.com/acme/web.team/shop";
    const result = await runProvision(deps, { services: app.services });
    expect(result).toMatchObject({ applied: true, previewsApplied: true });

    // The server's recipe, as approved and as committed.
    const installed = app.applies.at(-1)?.steps.find((step) => step.id === "previews");
    expect(installed?.params.repository).toBe("Acme/web.team/shop");
    const settings = await readFile(join(root, RECIPE, "settings.env"), "utf8");
    expect(settings).toContain(`\nIMAGE_NAME=${image}\n`);
    expect(installed?.params["file:settings.env"]).toBe(settings);
    const command = String(installed?.params["file:bin/opscrew-preview"]);
    expect(command).toContain("-u gitlab-ci-token --password-stdin");
    expect(command).not.toContain("ghcr.io");

    const host = app.handler.requests.find((request) => request.kind === "host-apply");
    const approval = `${host?.title}\n${host?.details}`;
    expect(approval).toContain(`  Image: only ${image}, pinned by digest.`);
    expect(approval).toContain("GitLab CI will create, update and delete previews");
    expect(approval).toContain("merge requests");
    expect(approval).not.toMatch(/GitHub|Dependabot|pull request'/);

    // GitLab's pipeline, with the previews' jobs alone; GitHub's workflow goes.
    const pipeline = await readFile(join(root, PIPELINE), "utf8");
    expect(pipeline).toContain("preview_up-preview:");
    expect(pipeline).not.toContain("build-preview:");
    expect(existsSync(join(root, app.stray))).toBe(false);
    const changed = (await app.git(root, "diff", "--name-status", "main", "HEAD")).split("\n");
    expect(changed).toContain(`A\t${PIPELINE}`);
    expect(changed).toContain(`D\t${app.stray}`);
    expect(previewWorkflowPath(onGitLab(previewTestPlan()))).toBe(PIPELINE);

    // The jobs' variables are where a merge request's environment reads them.
    expect([...gitlab.scopes]).toContainEqual(["OPSCREW_PREVIEW_HOST", "review/preview/mr-*"]);

    const body = gitlab.requests.at(-1)?.body ?? "";
    expect(body).toContain(`\`${PIPELINE}\``);
    expect(body).not.toContain("with a comment holding it");

    // What drift and the plugin render, without GitLab's API, is what this run wrote.
    const again = await previewDeploymentFiles(deps, {
      services: app.services,
      createDeployKey: false,
    });
    expect(again).toMatchObject({ created: [], changed: [] });
    expect(again.unchanged).toEqual(
      expect.arrayContaining([PIPELINE, `${RECIPE}/settings.env`, `${RECIPE}/bin/opscrew-preview`]),
    );
  }, 120_000);

  it("stops before any change when the project's registry is another than the plan says, and takes it from the plan", async () => {
    const url = "https://gitlab.com/acme/shop.git";
    const containerImage = "gitlab.example.com:5050/acme/shop";
    const wrong = await projectOnGitLab({ url, containerImage });
    await expect(runProvision(wrong.deps, { services: wrong.services })).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining(containerImage),
      hint: expect.stringContaining("cicd.registryHost to gitlab.example.com:5050"),
    });
    expect(wrong.handler.requests).toEqual([]);
    expect(wrong.applies).toEqual([]);

    const right = await projectOnGitLab({
      url,
      containerImage,
      registryHost: "gitlab.example.com:5050",
    });
    await runProvision(right.deps, { services: right.services });
    expect(await readFile(join(right.root, RECIPE, "settings.env"), "utf8")).toContain(
      `\nIMAGE_NAME=${containerImage}\n`,
    );
  }, 180_000);
});
