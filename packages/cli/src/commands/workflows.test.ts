import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AffectedRevision } from "@opscrew/agents";
import { FakeEngine, FakeGitHub, testPlan } from "@opscrew/agents/testing";
import type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from "@opscrew/contracts";
import { materializeFixture } from "@opscrew/core/testing";
import { ACTIONS, stampMarker, TEMPLATE_REVISIONS } from "@opscrew/iac-templates";
import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { main } from "../program";
import { createTestContext } from "../test-context";
import { DeployRunner, deployProject, provisionServices } from "../ui/__fixtures__/deploy";
import {
  GIT,
  git,
  projectContext,
  run,
  ScriptedPrompts,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";

// Without OPSCREW_HOME a command writes below the user's home: here a folder of this test run.
process.env.HOME = join(tmpdir(), "opscrew-test-home");
process.env.USERPROFILE = process.env.HOME;

const dirs: string[] = [];
const projects: TempProject[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  for (const project of projects.splice(0)) await project.cleanup();
});

/** A repository with two apps: the first in apps/api, and `web` in apps/web. */
const MONOREPO = fileURLToPath(
  new URL("../../../detect/test/fixtures/monorepo-two-apps/", import.meta.url),
);

const WORKFLOW_BODY = `name: Deploy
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

async function writeProjectFile(root: string, rel: string, content: string) {
  const full = join(root, rel);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

async function createFixtureRepo() {
  const cwd = await mkdtemp(join(tmpdir(), "opscrew-cli-workflows-"));
  dirs.push(cwd);
  const prod = testPlan({ deployed: true });
  await writeArtifact("plan", join(cwd, "opscrew", "plan.yaml"), prod);
  const staging = DeployPlanSchema.parse({
    ...prod,
    app: { ...prod.app, name: "shop-staging" },
    environment: { name: "staging", deploySource: { from: "main" }, runner: "github" },
    infra: { ...prod.infra, dir: "opscrew/infra/staging" },
    cicd: { ...prod.cicd, workflowPath: ".github/workflows/opscrew-deploy-staging.yml" },
  });
  await writeArtifact(
    "plan",
    join(cwd, "opscrew", "environments", "staging", "plan.yaml"),
    staging,
  );

  // 1. Recognized prod workflow at revision 1.
  const prodWf = stampMarker(
    {
      path: prod.cicd.workflowPath,
      content: WORKFLOW_BODY,
      template: { id: "gha-deploy", revision: TEMPLATE_REVISIONS["gha-deploy"] },
    },
    "0.2.14",
  ).content;
  await writeProjectFile(cwd, prod.cicd.workflowPath, prodWf);

  // 2. Unknown (legacy unmarked) staging workflow.
  await writeProjectFile(cwd, staging.cicd.workflowPath, WORKFLOW_BODY);

  // 3. Edited check workflow at revision 1.
  const checkPath = ".github/workflows/opscrew-check.yml";
  const checkWf = stampMarker(
    {
      path: checkPath,
      content: "name: Check\non: workflow_dispatch\n",
      template: { id: "gha-check", revision: TEMPLATE_REVISIONS["gha-check"] },
    },
    "0.2.14",
  ).content;
  await writeProjectFile(cwd, checkPath, `${checkWf}# hand-edited\n`);

  // 4. Newer preview workflow from future CLI.
  const previewPath = ".github/workflows/opscrew-preview.yml";
  const previewWf = stampMarker(
    {
      path: previewPath,
      content: "name: Preview\non: pull_request\n",
      template: { id: "gha-preview", revision: TEMPLATE_REVISIONS["gha-preview"] },
    },
    "9.0.0",
  ).content;
  await writeProjectFile(cwd, previewPath, previewWf);

  return { cwd, prod, staging, checkPath, previewPath };
}

describe("opscrew workflows check (T6108 / FR-6106)", () => {
  it("prints a table with path, state, template@revision, and generator offline (exit 0)", async () => {
    const { cwd } = await createFixtureRepo();
    const ctx = withServices(createTestContext({ cwd, version: "0.2.14" }), {
      fetch: async () => {
        throw new Error("workflows check must stay offline");
      },
    });
    const code = await main(["node", "opscrew", "workflows", "check"], ctx);
    expect(code).toBe(0);
    expect(ctx.output).toContain("Path");
    expect(ctx.output).toContain("State");
    expect(ctx.output).toContain("Template");
    expect(ctx.output).toContain("Generator");
    expect(ctx.output).toMatch(
      new RegExp(
        `\\.github/workflows/opscrew-deploy\\.yml\\s+recognized\\s+gha-deploy@${TEMPLATE_REVISIONS["gha-deploy"]}\\s+0\\.2\\.14`,
      ),
    );
    expect(ctx.output).toMatch(
      new RegExp(
        `\\.github/workflows/opscrew-check\\.yml\\s+edited\\s+gha-check@${TEMPLATE_REVISIONS["gha-check"]}\\s+0\\.2\\.14`,
      ),
    );
    expect(ctx.output).toMatch(
      /\.github\/workflows\/opscrew-deploy-staging\.yml\s+unknown\s+-\s+-/,
    );
    expect(ctx.output).toMatch(
      new RegExp(
        `\\.github/workflows/opscrew-preview\\.yml\\s+newer\\s+gha-preview@${TEMPLATE_REVISIONS["gha-preview"]}\\s+9\\.0\\.0`,
      ),
    );
  });

  it("flags affected revisions with fixed release + provision repair, exits 1, supports --json, and passes after re-render", async () => {
    const { cwd, prod, checkPath } = await createFixtureRepo();
    const deployRev = TEMPLATE_REVISIONS["gha-deploy"];
    const checkRev = TEMPLATE_REVISIONS["gha-check"];
    const advisories: AffectedRevision[] = [
      {
        id: "GHSA-0000-0000-0001",
        template: "gha-deploy",
        revisions: [deployRev],
        fixedIn: "0.2.15",
        summary: "Deploy workflow needed tighter permissions.",
      },
      {
        id: "GHSA-0000-0000-0002",
        template: "gha-check",
        revisions: [checkRev],
        fixedIn: "0.2.15",
        summary: "Check workflow needed quoting fix.",
      },
    ];

    // 1. Human table output flags both recognized and edited affected files and exits 1.
    const tableCtx = withServices(createTestContext({ cwd, version: "0.2.15" }), {
      workflowsAffected: advisories,
    });
    expect(await main(["node", "opscrew", "workflows", "check"], tableCtx)).toBe(1);
    expect(tableCtx.output).toContain("recognized (affected)");
    expect(tableCtx.output).toContain("edited (affected)");
    expect(tableCtx.output).toContain("GHSA-0000-0000-0001");
    expect(tableCtx.output).toContain("GHSA-0000-0000-0002");
    expect(tableCtx.output).toContain("run `npx opscrew provision` with OpsCrew 0.2.15 or later");

    // 2. --json prints structured JSON and also exits 1 while affected.
    const jsonCtx = withServices(createTestContext({ cwd, version: "0.2.15" }), {
      workflowsAffected: advisories,
    });
    expect(await main(["node", "opscrew", "workflows", "check", "--json"], jsonCtx)).toBe(1);
    const parsed = JSON.parse(jsonCtx.output) as {
      ok: boolean;
      affectedCount: number;
      files: { path: string; state: string; affected: boolean }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.affectedCount).toBe(2);
    expect(parsed.files.find((f) => f.path === prod.cicd.workflowPath)?.affected).toBe(true);
    expect(parsed.files.find((f) => f.path === checkPath)?.affected).toBe(true);

    // 3. Re-render both affected files at the next revision (as provision with 0.2.15 does) -> exits 0!
    await writeProjectFile(
      cwd,
      prod.cicd.workflowPath,
      stampMarker(
        {
          path: prod.cicd.workflowPath,
          content: WORKFLOW_BODY,
          template: { id: "gha-deploy", revision: deployRev + 1 },
        },
        "0.2.15",
      ).content,
    );
    await writeProjectFile(
      cwd,
      checkPath,
      stampMarker(
        {
          path: checkPath,
          content: "name: Check\non: workflow_dispatch\n",
          template: { id: "gha-check", revision: checkRev + 1 },
        },
        "0.2.15",
      ).content,
    );

    const fixedCtx = withServices(createTestContext({ cwd, version: "0.2.15" }), {
      workflowsAffected: advisories,
    });
    expect(await main(["node", "opscrew", "workflows", "check", "--json"], fixedCtx)).toBe(0);
    const fixedJson = JSON.parse(fixedCtx.output) as { ok: boolean; affectedCount: number };
    expect(fixedJson.ok).toBe(true);
    expect(fixedJson.affectedCount).toBe(0);
  });

  it("resolves the project root when invoked from a nested subfolder", async () => {
    const { cwd } = await createFixtureRepo();
    const nested = join(cwd, "apps", "web", "src");
    await mkdir(nested, { recursive: true });

    const ctx = createTestContext({ cwd: nested, version: "0.2.14" });
    const code = await main(["node", "opscrew", "workflows", "check"], ctx);
    expect(code).toBe(0);
    expect(ctx.output).toContain(".github/workflows/opscrew-deploy.yml");
    expect(ctx.output).toContain(".github/workflows/opscrew-check.yml");
  });

  it("prints a note naming an unreadable plan.yaml instead of silently ignoring it", async () => {
    const root = await mkdtemp(join(tmpdir(), "opscrew-cli-wf-broken-"));
    dirs.push(root);
    await writeProjectFile(root, "opscrew/plan.yaml", "schemaVersion: invalid\n");

    const ctx = createTestContext({ cwd: root, version: "0.2.15" });
    const code = await main(["node", "opscrew", "workflows", "check"], ctx);
    expect(code).toBe(0);
    expect(ctx.output).toContain("Note:");
    expect(ctx.output).toContain("opscrew/plan.yaml");
  });
});

describe("opscrew workflows update (T7716 / FR-7716)", () => {
  /** A fetch that throws, so a refusal is shown to come before any call. */
  const throwing = async (): Promise<Response> => {
    throw new Error("workflows update must refuse before reaching anything");
  };

  it("refuses prod (the default) when it was never provisioned, naming npx opscrew provision (exit 1)", async () => {
    const { cwd } = await createFixtureRepo();
    const ctx = withServices(createTestContext({ cwd, version: "0.2.15" }), { fetch: throwing });
    expect(await main(["node", "opscrew", "workflows", "update"], ctx)).toBe(1);
    expect(ctx.errors).toContain("opscrew/plan.yaml has no record of an `opscrew provision`");
    expect(ctx.errors).toContain("Run `npx opscrew provision --env prod`");
  });

  it("refuses another environment's changed plan with --env, naming its provision (exit 1)", async () => {
    const { cwd, staging } = await createFixtureRepo();
    const file = join(cwd, "opscrew", "environments", "staging", "plan.yaml");
    await writeArtifact("plan", file, {
      ...staging,
      deployment: {
        ...staging.deployment,
        provisionedPlanSha256: "0".repeat(64),
        provisionedBy: "0.2.15",
      },
    });
    const ctx = withServices(createTestContext({ cwd, version: "0.2.15" }), { fetch: throwing });
    expect(await main(["node", "opscrew", "workflows", "update", "--env", "staging"], ctx)).toBe(1);
    expect(ctx.errors).toContain("changed since the last `opscrew provision`");
    expect(ctx.errors).toContain("Run `npx opscrew provision --env staging`");
  });

  it("asks once which app it is for in a terminal", async () => {
    const created = await tempProject();
    projects.push(created);
    await materializeFixture(MONOREPO, created.root);
    const setup = projectContext(created);
    expect(await run(setup, "analyze", "--no-ai", "--dir", "apps/api"), setup.errors).toBe(0);
    expect(await run(setup, "app", "add", "web", "--dir", "apps/web"), setup.errors).toBe(0);

    const prompts = new ScriptedPrompts(["web"]);
    const ctx = projectContext(created, { interactive: true, services: { prompts } });
    // `web` has no plan yet, so the update stops after the choice.
    expect(await run(ctx, "workflows", "update")).not.toBe(0);
    expect(prompts.calls.map((call) => call.message)).toEqual(["Which app is this for?"]);
  });
});

/** Approves everything, as a person at the terminal would. */
const approveAll: ApprovalHandler = {
  request: async (request: ApprovalRequest): Promise<ApprovalDecision> => ({
    approved: true,
    approver: "test",
    decidedAt: "2026-10-11T12:00:00.000Z",
    ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
  }),
};

describe.skipIf(GIT === undefined)("opscrew workflows update after a provision", () => {
  it("--yes keeps a hand-edited workflow and says so, and --confirm <path> replaces it", async () => {
    const project = await deployProject();
    projects.push(project);
    const github = new FakeGitHub();
    const context = (approvals?: ApprovalHandler) =>
      withServices(
        projectContext(project, {
          services: {
            runner: new DeployRunner(),
            ...(approvals === undefined ? {} : { approvalHandler: approvals }),
          },
        }),
        { provision: provisionServices(new FakeEngine(), github) },
      );
    const first = context(approveAll);
    expect(await run(first, "provision"), first.errors).toBe(0);
    await git(project.env, project.root, "checkout", "-q", "main");
    await git(project.env, project.root, "merge", "-q", "--ff-only", "opscrew/deploy-setup");
    await git(project.env, project.root, "push", "-q", "origin", "main");

    const plan = await readArtifact("plan", join(project.root, "opscrew", "plan.yaml"));
    const file = join(project.root, plan.cicd.workflowPath);
    const edited = `${await readFile(file, "utf8")}# my own line\n`;
    await writeFile(file, edited);

    const ctx = context();
    expect(await run(ctx, "workflows", "update", "--yes"), ctx.errors).toBe(0);
    expect(ctx.output).toContain(`Kept your copy of ${plan.cicd.workflowPath}`);
    expect(ctx.output).toContain(`--confirm ${plan.cicd.workflowPath}`);
    expect(ctx.output).toContain("-# my own line");
    expect(await readFile(file, "utf8")).toBe(edited);
    // Provision's own pull request alone.
    expect(github.pulls).toHaveLength(1);

    // A script names the file to have OpsCrew's version back (#749).
    const named = context();
    expect(
      await run(named, "workflows", "update", "--yes", "--confirm", plan.cicd.workflowPath),
      named.errors,
    ).toBe(0);
    expect(await readFile(file, "utf8")).toBe(edited.replace("# my own line\n", ""));
  }, 120_000);
});
