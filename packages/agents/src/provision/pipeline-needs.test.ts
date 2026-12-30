/** What of an edited deploy pipeline a run can't work with, told from the files (issue #749). */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renderWorkflowFiles } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { writeRenderedFiles } from "../shared";
import { createProject, createTestPhaseDeps, ScriptedApprovalHandler, testPlan } from "../testing";
import { pipelineShortfall, requireRunnablePipeline } from "./pipeline-needs";

const VERSION = "0.2.18";
const WORKFLOW = testPlan().cicd.workflowPath;
const withLogin = (plan: DeployPlan): DeployPlan =>
  DeployPlanSchema.parse({
    ...plan,
    security: { ...plan.security, basicAuth: { username: "team" } },
  });

/** A project with OpsCrew's files of `testPlan()`, the workflow ending with `more`. */
async function project(more = "", answer = false, plan = testPlan()) {
  const { root } = await createProject();
  const handler = new ScriptedApprovalHandler(() => answer);
  const deps = await createTestPhaseDeps({ root, approvalHandler: handler, version: VERSION });
  const files = await writeRenderedFiles(
    root,
    renderWorkflowFiles(plan, {
      opscrewVersion: VERSION,
      github: { owner: "acme", repo: "shop" },
      deploySshPublicKey: "ssh-ed25519 AAAA",
      projectId: "test-project",
    }),
    { version: VERSION },
  );
  const workflow = files.find(({ path }) => path === WORKFLOW)?.content ?? "";
  await mkdir(dirname(join(root, WORKFLOW)), { recursive: true });
  await writeFile(join(root, WORKFLOW), `${workflow}${more}`);
  return { deps, handler };
}

const NOW = { originTls: false };
const MAILER = { name: "mailer", command: "node mailer.js", source: "user" };
const withProcesses = (workers: object[], cron: object[] = []): DeployPlan =>
  DeployPlanSchema.parse({ ...testPlan(), processes: { workers, cron } });

describe("pipelineShortfall", () => {
  it("has nothing against an edited pipeline that does all the plan needs", async () => {
    const { deps } = await project("# mine\n");
    expect(await pipelineShortfall(deps, testPlan(), NOW)).toBeUndefined();
  });

  it("names what an edited pipeline doesn't do for the plan", async () => {
    const { deps } = await project("# mine\n");
    expect(await pipelineShortfall(deps, withLogin(testPlan()), NOW)).toEqual({
      pipeline: WORKFLOW,
      why: "it doesn't put the site's login (security.basicAuth) on the server",
      edited: [WORKFLOW],
      mixed: false,
    });
  });

  it("names a worker added or removed, and the first scheduled job", async () => {
    const { deps } = await project("# mine\n", false, withProcesses([MAILER]));
    const why = async (plan: DeployPlan) => (await pipelineShortfall(deps, plan, NOW))?.why;
    expect(await why(withProcesses([MAILER]))).toBeUndefined();
    const reports = { ...MAILER, name: "reports" };
    expect(await why(withProcesses([MAILER, reports]))).toBe("it doesn't start reports");
    expect(await why(withProcesses([]))).toBe("it still starts mailer, no longer in the plan");
    const job = { name: "cleanup", schedule: "0 3 * * *", command: "node cleanup.js" };
    expect(await why(withProcesses([MAILER], [job]))).toBe(
      "it doesn't start cron and doesn't copy opscrew/runtime/crontab to the server",
    );
  });

  it("goes by what the files hold, so a change made by hand counts", async () => {
    const { deps } = await project("# mine, with OPSCREW_BASIC_AUTH\n");
    expect(await pipelineShortfall(deps, withLogin(testPlan()), NOW)).toBeUndefined();
  });

  it("leaves files nobody edited to the write, which updates them", async () => {
    const { deps } = await project();
    expect(await pipelineShortfall(deps, withLogin(testPlan()), NOW)).toBeUndefined();
  });
});

describe("requireRunnablePipeline", () => {
  const ask = { command: "opscrew provision --env prod", originTls: false };

  it("asks with the paths to type, and stops with the way out when refused", async () => {
    const { deps, handler } = await project("# mine\n");
    await expect(requireRunnablePipeline(deps, withLogin(testPlan()), ask)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      hint: expect.stringContaining(`--yes --confirm ${WORKFLOW}`),
    });
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({ kind: "repo-write", confirmPhrase: WORKFLOW });
    expect(handler.requests[0]?.artifacts).toBeUndefined();
  });

  it("goes on once agreed, and asks nothing of a run that works", async () => {
    const agreed = await project("# mine\n", true);
    await requireRunnablePipeline(agreed.deps, withLogin(testPlan()), ask);
    expect(agreed.handler.requests).toHaveLength(1);
    const fine = await project("# mine\n");
    await requireRunnablePipeline(fine.deps, testPlan(), ask);
    expect(fine.handler.requests).toEqual([]);
  });
});
