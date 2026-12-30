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
import { commandFlags } from "../environments/choice";
import { commitChanges, keptPipelineHint } from "./files";
import { trackedFiles } from "./github";
import { editedPipelineFiles, folderOf, pipelineProblem, type ReadRepoFile } from "./pipeline-set";

/**
 * `paths`, a run's files to commit, without those whose copy the user kept, which are theirs to
 * commit, and with the leftover scripts this run deleted, or an earlier one that didn't commit
 * (`--plan-only`), where Git has them.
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
      ...(await deletedScripts(
        deps,
        paths.filter((path) => !kept.has(path)),
      )),
    ]),
  ];
}

/** OpsCrew's scripts Git still has but the working copy doesn't, beside those `paths`' pipelines run. */
async function deletedScripts(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  paths: readonly string[],
): Promise<string[]> {
  const { root } = deps.paths;
  const folders = new Set<string>();
  for (const path of paths.filter(isPipelineFile)) {
    const text = (await readTextIfExists(join(root, path))) ?? "";
    for (const script of pipelineScripts(text)) folders.add(folderOf(script));
  }
  const gone: string[] = [];
  for (const path of await trackedFiles(deps, [...folders], { deleted: true })) {
    if (!folders.has(folderOf(path))) continue;
    const had = await deps.runner.run("git", ["-C", root, "show", `:./${path}`]);
    if (had.exitCode === 0 && parseMarker(had.stdout) !== undefined) gone.push(path);
  }
  return gone;
}

/** Reads the repository as `branch` has it, or as the last commit does while it isn't there yet. */
export function readBranch(
  deps: Pick<PhaseDeps, "paths" | "runner">,
  git: Pick<GitClient, "branchExists" | "currentBranch">,
  branch: string,
): ReadRepoFile {
  let ref: Promise<string> | undefined;
  const branchRef = async () =>
    (await git.currentBranch()) !== branch && (await git.branchExists(branch)) ? branch : "HEAD";
  return async (path) => {
    ref ??= branchRef();
    const args = ["-C", deps.paths.root, "show", `${await ref}:./${path}`];
    const shown = await deps.runner.run("git", args);
    return shown.exitCode === 0 ? shown.stdout : undefined;
  };
}

/**
 * Stops before a commit of `paths` on `branch` in which a generated pipeline would run a script
 * that isn't in the commit, or one of another OpsCrew version ({@link pipelineProblem}): the
 * pipelines the commit changes, whose scripts it changes, or whose copy the user kept. What it
 * doesn't commit is read as the branch has it.
 */
export async function requireRunnablePipelines(
  deps: Pick<PhaseDeps, "approvals" | "paths" | "runner" | "version">,
  git: Pick<GitClient, "branchExists" | "currentBranch">,
  input: { plan: Pick<DeployPlan, "cicd">; branch: string; paths: readonly string[] },
): Promise<void> {
  const { root } = deps.paths;
  const paths = new Set(input.paths);
  const branch = readBranch(deps, git, input.branch);
  const read = (path: string) =>
    paths.has(path) ? readTextIfExists(join(root, path)) : branch(path);
  const { kept } = commitChanges(deps.approvals);
  const scripts = [...paths].filter((path) => !isPipelineFile(path) && path.startsWith("opscrew/"));
  const pipelines = new Set([
    ...[...paths, ...kept].filter(isPipelineFile),
    // Read only for a commit that changes a script.
    ...(scripts.some((path) => /\.(?:sh|m?js)$/.test(path))
      ? [input.plan.cicd.workflowPath, `.github/workflows/${CHECK_WORKFLOW_FILE}`]
      : []),
  ]);
  for (const pipeline of pipelines) {
    const text = await read(pipeline);
    if (text === undefined || parseMarker(text) === undefined) continue;
    const changed = (path: string) => paths.has(path) || kept.has(path);
    if (![pipeline, ...pipelineScripts(text)].some(changed)) continue;
    const problem = await pipelineProblem(pipeline, read, deps.version);
    if (problem === undefined) continue;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew didn't commit the files it wrote, because deploys can fail with them: in that commit, ${problem}.`,
      {
        hint: keptPipelineHint({
          command: `opscrew provision${await commandFlags(root, deps.paths.environment, deps.paths.app)}`,
          paths: await editedPipelineFiles(pipeline, read, deps.version),
          mixed: true,
        }),
      },
    );
  }
}
