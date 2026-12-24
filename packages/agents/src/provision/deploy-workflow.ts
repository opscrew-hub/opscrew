/** What a controller's install checks of the app's deploy workflow before it relies on it. */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import { workflowStepPaths } from "@opscrew/iac-templates";
import { type DeployPlan, workflowPathFor } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

/** The deploy workflow with the script of each step it keeps in a file of its own. */
export interface DeployWorkflow {
  path: string;
  /** At least one of its files was read from the last commit. */
  committed: boolean;
  /** Whether the workflow or one of its steps' scripts holds `text`. */
  holds: (text: string) => boolean;
}

/**
 * Reads the deploy workflow and its steps' scripts, each from the last commit (`HEAD`) when it is
 * there, so what an unmerged pull request brings doesn't count, else from the working tree (a new
 * environment, or a folder without Git).
 */
export async function readDeployWorkflow(
  root: string,
  plan: DeployPlan,
  runner?: Pick<PhaseDeps["runner"], "run">,
): Promise<DeployWorkflow> {
  const path =
    plan.cicd.workflowPath ||
    workflowPathFor(plan.app.key, plan.environment?.name, plan.cicd.provider);
  let committed = false;
  const read = async (file: string): Promise<string | undefined> => {
    if (runner !== undefined) {
      try {
        const res = await runner.run("git", ["show", `HEAD:${file}`], { cwd: root });
        if (res.exitCode === 0 && res.stdout.trim().length > 0) {
          committed = true;
          return res.stdout;
        }
      } catch {
        // Fall back to the file on disk when not inside a git checkout with HEAD.
      }
    }
    return await readTextIfExists(join(root, file));
  };
  const workflow = await read(path);
  const steps = workflow === undefined ? [] : workflowStepPaths(plan, workflow);
  const texts = [workflow, ...(await Promise.all(steps.map(read)))];
  return { path, committed, holds: (text) => texts.some((t) => t?.includes(text) === true) };
}
