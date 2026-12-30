/** What a commit of generated files takes along, and that its pipelines run in it (issue #749). */
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import {
  CHECK_WORKFLOW_FILE,
  isPipelineFile,
  parseMarker,
  pipelineScripts,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commitChanges, keptPipelineHint } from "./files";
import { trackedFiles } from "./github";
import { pipelineProblem } from "./pipeline-set";

/**
 * `paths`, a run's files to commit, without those whose copy the user kept, which are theirs to
 * commit, and with the leftover scripts the run deleted, where Git has them.
 */
export async function commitPaths(
  deps: Pick<PhaseDeps, "approvals" | "paths" | "runner" | "reporter">,
  git: Pick<GitClient, "status">,
  paths: readonly string[],
): Promise<string[]> {
  const { kept, removed } = commitChanges(deps.approvals);
  const left = paths.filter((path) => kept.has(path));
  if (left.length > 0) {
    const mine = (await git.status()).map(({ path }) => path).filter((path) => left.includes(path));
    if (mine.length > 0) {
      deps.reporter.warn(
        `Your changes to ${listText(mine)} aren't committed, and OpsCrew commits only what it wrote: commit ${mine.length === 1 ? "it" : "them"} yourself.`,
      );
    }
  }
  return [
    ...new Set([
      ...paths.filter((path) => !kept.has(path)),
      ...(await trackedFiles(deps, [...removed])),
    ]),
  ];
}

/**
 * Stops before a commit of `paths` on `branch` in which a generated pipeline would run a script
 * that isn't in the commit, or one of another OpsCrew version ({@link pipelineProblem}): the
 * pipelines the commit changes, or whose scripts it changes. What it doesn't commit is read as the
 * branch has it.
 */
export async function requireRunnablePipelines(
  deps: Pick<PhaseDeps, "paths" | "runner" | "version">,
  git: Pick<GitClient, "branchExists" | "currentBranch">,
  input: { plan: Pick<DeployPlan, "cicd">; branch: string; paths: readonly string[] },
): Promise<void> {
  const { root } = deps.paths;
  const paths = new Set(input.paths);
  let ref: Promise<string> | undefined;
  const branchRef = async () =>
    (await git.currentBranch()) !== input.branch && (await git.branchExists(input.branch))
      ? input.branch
      : "HEAD";
  const read = async (path: string): Promise<string | undefined> => {
    if (paths.has(path)) return readTextIfExists(join(root, path));
    ref ??= branchRef();
    const shown = await deps.runner.run("git", ["-C", root, "show", `${await ref}:./${path}`]);
    return shown.exitCode === 0 ? shown.stdout : undefined;
  };
  const scripts = [...paths].filter((path) => !isPipelineFile(path) && path.startsWith("opscrew/"));
  const pipelines = new Set([
    ...[...paths].filter(isPipelineFile),
    // Read only for a commit that changes a script.
    ...(scripts.some((path) => /\.(?:sh|m?js)$/.test(path))
      ? [input.plan.cicd.workflowPath, `.github/workflows/${CHECK_WORKFLOW_FILE}`]
      : []),
  ]);
  for (const pipeline of pipelines) {
    const text = await read(pipeline);
    if (text === undefined || parseMarker(text) === undefined) continue;
    if (!paths.has(pipeline) && !pipelineScripts(text).some((path) => paths.has(path))) continue;
    const problem = await pipelineProblem(pipeline, read, deps.version);
    if (problem === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew didn't commit the files it wrote, because deploys can fail with them: in that commit, ${problem}.`,
      { hint: keptPipelineHint({ command: "opscrew provision", paths: [pipeline], mixed: true }) },
    );
  }
}
