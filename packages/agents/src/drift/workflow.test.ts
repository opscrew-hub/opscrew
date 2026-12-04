import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ACTIONS, stampMarker, TEMPLATE_REVISIONS } from "@opscrew/iac-templates";
import { DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { hostedApp } from "../hosting/__fixtures__/account";
import { createTestPhaseDeps, FakeGitHub, ScriptedRunner, testPlan } from "../testing";
import { finishDriftReport } from "./infra";
import { renderDriftReport } from "./render";
import { runDrift } from "./run";
import { workflowDrift } from "./workflow";

const WORKFLOW_PATH = ".github/workflows/opscrew-deploy.yml";

const BASE_WORKFLOW = `name: Deploy
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: ${ACTIONS.checkout}
      - run: echo deploy
`;

function stamped(content = BASE_WORKFLOW, path = WORKFLOW_PATH) {
  return stampMarker(
    {
      path,
      content,
      template: { id: "gha-deploy", revision: TEMPLATE_REVISIONS["gha-deploy"] },
    },
    "0.2.14",
  ).content;
}

async function setupProject(plan = testPlan({ deployed: true })) {
  const deps = await createTestPhaseDeps({
    runner: new ScriptedRunner((command, args) =>
      command === "git" && args.includes("get-url")
        ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "unexpected command" },
    ),
  });
  const wf = stamped();
  const full = join(deps.paths.root, WORKFLOW_PATH);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, wf, "utf8");
  return { deps, plan, wf };
}

function fakeGithub(remote: Record<string, string | undefined | Error>) {
  const calls: { owner: string; repo: string; path: string; ref: string }[] = [];
  const github = Object.assign(new FakeGitHub(), {
    fileText: async (owner: string, repo: string, path: string, ref: string) => {
      calls.push({ owner, repo, path, ref });
      const entry = remote[path];
      if (entry instanceof Error) throw entry;
      return entry;
    },
  });
  return { github, calls };
}

describe("workflowDrift (FR-6105)", () => {
  it("returns undefined (clean) when the remote workflow matches its marker", async () => {
    const { deps, plan, wf } = await setupProject();
    const { github, calls } = fakeGithub({ [WORKFLOW_PATH]: wf });

    const result = await workflowDrift(deps, plan, { github });
    expect(result).toBeUndefined();
    expect(calls).toEqual([{ owner: "acme", repo: "shop", path: WORKFLOW_PATH, ref: "main" }]);
  });

  it("passes on a Dependabot action pin bump", async () => {
    const { deps, plan, wf } = await setupProject();
    const bumped = wf.replace(ACTIONS.checkout, `actions/checkout@${"c".repeat(40)} # v7.9.0`);
    const { github } = fakeGithub({ [WORKFLOW_PATH]: bumped });

    const result = await workflowDrift(deps, plan, { github });
    expect(result).toBeUndefined();
  });

  it("reports a mismatch finding naming the file and marks the drift report unclean", async () => {
    const { deps, plan, wf } = await setupProject();
    const tampered = `${wf}      - run: echo changed-on-github\n`;
    const { github } = fakeGithub({ [WORKFLOW_PATH]: tampered });

    const workflows = await workflowDrift(deps, plan, { github });
    expect(workflows?.status).toBe("mismatch");
    expect(workflows?.branch).toBe("main");
    expect(workflows?.findings).toHaveLength(1);
    expect(workflows?.findings[0]?.path).toBe(WORKFLOW_PATH);
    expect(workflows?.findings[0]?.title.toLowerCase()).toContain(
      "the running workflow differs from the approved one",
    );

    const report = await finishDriftReport(deps, plan, {
      drift: [],
      pending: [],
      files: { changed: [], created: [] },
      foreignDnsRecords: [],
      ...(workflows !== undefined ? { workflows } : {}),
      provider: "hetzner",
      notes: [],
    });
    expect(report.clean).toBe(false);
    const rendered = renderDriftReport(report, plan);
    expect(rendered).toContain(
      "Running workflows on GitHub that differ from the approved copy (1):",
    );
    expect(rendered).toContain(WORKFLOW_PATH);
    expect(rendered.toLowerCase()).toContain("the running workflow differs from the approved one");
  });

  it("reports 'not checked' with reason on fetch failure or missing GitHub token without marking dirty", async () => {
    const { deps, plan } = await setupProject();
    const { github } = fakeGithub({ [WORKFLOW_PATH]: new Error("502 Bad Gateway") });

    const failed = await workflowDrift(deps, plan, { github });
    expect(failed?.status).toBe("not-checked");
    expect(failed?.reason).toContain("502 Bad Gateway");

    const report = await finishDriftReport(deps, plan, {
      drift: [],
      pending: [],
      files: { changed: [], created: [] },
      foreignDnsRecords: [],
      ...(failed !== undefined ? { workflows: failed } : {}),
      provider: "hetzner",
      notes: [],
    });
    expect(report.clean).toBe(true);
    const rendered = renderDriftReport(report, plan);
    expect(rendered.toLowerCase()).toContain("not checked");
    expect(rendered).toContain("502 Bad Gateway");

    const noToken = await workflowDrift(deps, plan, { github: null });
    expect(noToken?.status).toBe("not-checked");
    expect(noToken?.reason).toContain("GITHUB_TOKEN");
  });

  it("reports pending as a note and keeps drift clean when the workflow is missing on the branch or has another valid OpsCrew copy", async () => {
    const { deps, plan, wf } = await setupProject();

    // 1. Not on the deploy branch yet (open deploy-setup PR).
    const missing = await workflowDrift(deps, plan, {
      github: fakeGithub({ [WORKFLOW_PATH]: undefined }).github,
    });
    expect(missing?.status).toBe("pending");
    expect(missing?.findings).toEqual([]);
    expect(missing?.reason).toContain("Merge OpsCrew's pull request into main, or pull");

    const missingReport = await finishDriftReport(deps, plan, {
      drift: [],
      pending: [],
      files: { changed: [], created: [] },
      foreignDnsRecords: [],
      ...(missing !== undefined ? { workflows: missing } : {}),
      provider: "hetzner",
      notes: [],
    });
    expect(missingReport.clean).toBe(true);
    const missingText = renderDriftReport(missingReport, plan);
    expect(missingText).toContain("Note: Running workflows pending on main");
    expect(missingText).toContain("Merge OpsCrew's pull request into main, or pull");

    // 2. Different valid OpsCrew marker on the deploy branch (behind checkout or open update PR).
    const otherValid = stamped(`${BASE_WORKFLOW}      - run: echo earlier-release\n`);
    expect(otherValid).not.toBe(wf);
    const behind = await workflowDrift(deps, plan, {
      github: fakeGithub({ [WORKFLOW_PATH]: otherValid }).github,
    });
    expect(behind?.status).toBe("pending");
    expect(behind?.findings).toEqual([]);
    expect(behind?.reason).toContain("Merge OpsCrew's pull request into main, or pull");
  });

  it("reports 'not checked' for non-GitHub CI/CD platforms", async () => {
    const base = testPlan({ deployed: true });
    for (const cicd of [
      { provider: "gitlab-ci", registry: "gitlab-registry" },
      { provider: "forgejo-actions", registry: "forgejo-registry" },
      { provider: "gitea-actions", registry: "gitea-registry" },
      { provider: "azure-pipelines", registry: "acr", registryHost: "acmeshop.azurecr.io" },
      { provider: "bitbucket-pipelines", registry: "bitbucket-packages" },
    ] as const) {
      const plan = DeployPlanSchema.parse({
        ...base,
        cicd: { ...base.cicd, ...cicd, workflowPath: undefined },
      });
      const { deps } = await setupProject(plan);
      const result = await workflowDrift(deps, plan, { github: null });
      expect(result?.status, cicd.provider).toBe("not-checked");
      expect(result?.reason?.toLowerCase(), cicd.provider).toContain("not checked");
    }
  });

  it("runs workflowDrift on hosting early returns in runDrift", async () => {
    const app = await hostedApp();
    await mkdir(join(app.root, "opscrew/hosting"), { recursive: true });
    await writeFile(join(app.root, "opscrew/hosting/agent.sh"), "#!/bin/bash\n");
    await writeFile(join(app.root, "opscrew/hosting/prod.sh"), "APP='notes'\n");
    const wfPath = app.plan.cicd.workflowPath;
    const localWf = stampMarker(
      {
        path: wfPath,
        content: BASE_WORKFLOW,
        template: { id: "gha-hosting", revision: TEMPLATE_REVISIONS["gha-hosting"] },
      },
      "0.2.14",
    ).content;
    await mkdir(dirname(join(app.root, wfPath)), { recursive: true });
    await writeFile(join(app.root, wfPath), localWf, "utf8");

    const baseDeps = await app.deps();
    const deps = {
      ...baseDeps,
      runner: new ScriptedRunner((command, args) =>
        command === "git" && args.includes("get-url")
          ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
          : baseDeps.runner.run(command, args),
      ),
    };

    const tampered = `${localWf}      - run: echo tampered-on-github\n`;
    const report = await runDrift(deps, {
      services: { github: fakeGithub({ [wfPath]: tampered }).github },
    });
    expect(report.clean).toBe(false);
    expect(report.workflows?.status).toBe("mismatch");
    expect(report.workflows?.findings[0]?.path).toBe(wfPath);
  });
});
