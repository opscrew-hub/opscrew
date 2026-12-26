import { OpsCrewError } from "@opscrew/core";
import { checkEnvironmentKey, DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { onWorkflowBranch } from "../environments/branches";
import { createTestPhaseDeps, testPlan } from "../testing";
import { runDeployWorkflow } from "./site-steps";
import { dispatchAndWaitDeployWorkflow } from "./steps";
import type { RetargetGitHubApi } from "./types";

const RUN_URL = "https://github.com/acme/shop/actions/runs/42";

/** GitHub's dispatch and wait, finishing the run with `conclusion` (or throwing `fails`). */
function workflowApi(o: { conclusion?: string | null; fails?: Error; waits?: boolean } = {}) {
  const calls: string[] = [];
  /** How long each wait may take. */
  const waits: (number | undefined)[] = [];
  /** `OPSCREW_DEPLOY_PAUSED`, and what it becomes once the run was dispatched. */
  const pause: { now?: string; later?: string } = {};
  const api: Pick<
    RetargetGitHubApi,
    "dispatchWorkflow" | "waitForWorkflowRun" | "getRepoVariable"
  > = {
    async getRepoVariable(_owner, _repo, name) {
      return name === DEPLOY_PAUSED_VARIABLE ? pause.now : undefined;
    },
    async dispatchWorkflow(_owner, _repo, workflowFile, ref, _inputs, onDispatched) {
      calls.push(`dispatch ${workflowFile} ${ref}`);
      await onDispatched?.();
      if (pause.later !== undefined) pause.now = pause.later;
      return { runId: 42 } as Awaited<ReturnType<RetargetGitHubApi["dispatchWorkflow"]>>;
    },
    async waitForWorkflowRun(_owner, _repo, options) {
      calls.push(`wait ${options.runId}`);
      waits.push(options.timeoutMs);
      if (o.waits) await options.onWaiting?.(RUN_URL);
      if (o.fails !== undefined) throw o.fails;
      return {
        id: 42,
        conclusion: o.conclusion === undefined ? "success" : o.conclusion,
        htmlUrl: RUN_URL,
      };
    },
  };
  return { api, calls, pause, waits };
}

const TEXTS = {
  purpose: "for the new host",
  unchanged: "The old host still serves the site.",
  failedHint: "Check the workflow, then run `opscrew retarget` again.",
  unsuccessfulHint: "Push a fix, then run `opscrew retarget` again.",
};

describe("runDeployWorkflow", () => {
  it("dispatches the plan's workflow on its branch, audited under the phase, and returns the run's id", async () => {
    const deps = await createTestPhaseDeps();
    const plan = testPlan();
    const { api, calls } = workflowApi();
    const github = { api, owner: "acme", repo: "shop" };
    expect(await runDeployWorkflow(deps, github, plan, "retarget", TEXTS)).toBe(42);
    const file = plan.cicd.workflowPath.split("/").pop();
    expect(calls).toEqual([`dispatch ${file} ${plan.cicd.branch}`, "wait 42"]);
    expect(deps.audit.entries).toMatchObject([
      {
        kind: "provider-call",
        actor: "opscrew",
        action: "dispatch workflow",
        phase: "retarget",
        target: "acme/shop",
        detail: `${file} on ${plan.cicd.branch}`,
      },
      {
        kind: "provider-call",
        action: "deploy workflow",
        phase: "retarget",
        target: RUN_URL,
        decision: "approved",
        detail: "workflow run 42 finished: success",
      },
    ]);
    const said = deps.reporter.text();
    expect(said).toContain(
      `Running the deploy workflow (${file} on ${plan.cicd.branch}) for the new host`,
    );
    expect(said).toContain(`The deploy workflow succeeded (${RUN_URL}).`);
  });

  it("names the environment only when its run waits for a required reviewer", async () => {
    const deps = await createTestPhaseDeps();
    const github = { ...workflowApi({ waits: true }), owner: "acme", repo: "shop" };
    await runDeployWorkflow(deps, github, testPlan(), "cloudflare-move", TEXTS);
    expect(deps.reporter.text()).not.toContain("required reviewer");
    await runDeployWorkflow(deps, github, testPlan(), "cloudflare-move", {
      ...TEXTS,
      environment: "prod",
    });
    expect(deps.reporter.text()).toContain(
      `prod's deploy run waits in GitHub for a required reviewer: approve it at ${RUN_URL}.`,
    );
  });

  it("says what stays as it was when the run did not succeed, audited as refused", async () => {
    const deps = await createTestPhaseDeps();
    const github = { ...workflowApi({ conclusion: "failure" }), owner: "acme", repo: "shop" };
    const error = (await runDeployWorkflow(deps, github, testPlan(), "retarget", TEXTS).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("COMMAND_FAILED");
    expect(error.message).toBe(
      `The deploy workflow did not succeed (failure): ${RUN_URL}. The old host still serves the site.`,
    );
    expect(error.hint).toBe(TEXTS.unsuccessfulHint);
    expect(deps.audit.entries.at(-1)).toMatchObject({
      action: "deploy workflow",
      decision: "refused",
      detail: "workflow run 42 finished: failure",
    });
  });

  it("stops with the failure's reason when the run could not be started or followed", async () => {
    const deps = await createTestPhaseDeps();
    const fails = new Error("GitHub did not answer");
    const github = { ...workflowApi({ fails }), owner: "acme", repo: "shop" };
    const { unchanged: _, ...withoutUnchanged } = TEXTS;
    const error = (await runDeployWorkflow(
      deps,
      github,
      testPlan(),
      "retarget",
      withoutUnchanged,
    ).catch((e: unknown) => e)) as OpsCrewError;
    expect(error.message).toBe("Running the deploy workflow failed: GitHub did not answer.");
    expect(error.hint?.endsWith(TEXTS.failedHint)).toBe(true);
    expect(deps.audit.entries.map((entry) => entry.action)).toEqual(["dispatch workflow"]);
  });
});

describe("a deploy the pause skips", () => {
  const plan = testPlan();
  const PAUSED = JSON.stringify({
    [checkEnvironmentKey(plan)]: { reason: "promote", since: "2026-12-23T10:00:00.000Z", db: "db" },
  });
  const run = async (
    which: "site" | "server",
    world: ReturnType<typeof workflowApi>,
    inputs: Record<string, string> = {},
    of = plan,
  ) => {
    const deps = await createTestPhaseDeps();
    const github = { api: world.api, owner: "acme", repo: "shop" };
    return which === "site"
      ? runDeployWorkflow(deps, github, plan, "retarget", TEXTS)
      : dispatchAndWaitDeployWorkflow({
          deps,
          github,
          plan: of,
          how: { inputs, purpose: "for the new host", still: TEXTS.unchanged, hint: "Fix it." },
        });
  };

  it("is refused before it starts, and never counts as done when the pause came meanwhile", async () => {
    for (const which of ["site", "server"] as const) {
      const before = workflowApi();
      before.pause.now = PAUSED;
      const error = (await run(which, before).catch((e: unknown) => e)) as OpsCrewError;
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain("are paused since 2026-12-23T10:00:00.000Z");
      expect(error.message).toContain("The old host still serves the site.");
      expect(before.calls).toEqual([]);

      const meanwhile = workflowApi();
      meanwhile.pause.later = PAUSED;
      await expect(run(which, meanwhile)).rejects.toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(meanwhile.calls).toHaveLength(2);
    }
  });

  it("is ended by hand where no command can: no move runs, or the old server is gone", async () => {
    const byHand = `remove ${checkEnvironmentKey(plan)} from the repository variable OPSCREW_DEPLOY_PAUSED`;
    const hintOf = async (now: string) => {
      const world = workflowApi();
      world.pause.now = now;
      const error = (await run("server", world).catch((e: unknown) => e)) as OpsCrewError;
      return error.hint;
    };
    expect(await hintOf(PAUSED)).toContain(
      `once ${plan.cicd.branch} holds this computer's opscrew/plan.yaml and deployment files (commit and push them if no pull request of the move did), ${byHand}. Then run`,
    );
    const move = { reason: "move", since: "2026-12-23T10:00:00.000Z" };
    expect(await hintOf(JSON.stringify({ [checkEnvironmentKey(plan)]: move }))).toContain(
      `Let that move finish; if none runs, ${byHand}. Then run`,
    );
  });

  it("isn't one that names its image, which the pause lets through", async () => {
    const world = workflowApi();
    world.pause.now = PAUSED;
    await run("server", world, { digest: `sha256:${"e".repeat(64)}` });
    expect(world.calls).toHaveLength(2);

    // Every run of a promoted environment names its image, so the pause skips it there too.
    const promoted = workflowApi();
    promoted.pause.now = PAUSED;
    const kept: DeployPlan = {
      ...plan,
      environment: { deploySource: { from: "promote", source: "dev" }, runner: "github" },
      cicd: { ...plan.cicd, branch: "release" },
    };
    const refused = await run(
      "server",
      promoted,
      { digest: `sha256:${"e".repeat(64)}` },
      onWorkflowBranch(kept, "trunk"),
    ).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "PHASE_PRECONDITION" });
    // Its files are on the default branch, never on the branch its plan only keeps.
    expect((refused as OpsCrewError).hint).toContain("once trunk holds this computer's");
    expect(promoted.calls).toEqual([]);
  });
});

describe("dispatchAndWaitDeployWorkflow", () => {
  it("waits a release command's whole time longer for the run", async () => {
    const plan = testPlan();
    const { api, waits } = workflowApi();
    const how = { inputs: {}, purpose: "for the new host", still: "", hint: "Fix it." };
    for (const app of [plan.app, { ...plan.app, releaseCommand: "npm run migrate" }]) {
      await dispatchAndWaitDeployWorkflow({
        deps: await createTestPhaseDeps(),
        github: { api, owner: "acme", repo: "shop" },
        plan: { ...plan, app },
        how,
      });
    }
    expect(waits).toEqual([30 * 60_000, 90 * 60_000]);
  });
});
