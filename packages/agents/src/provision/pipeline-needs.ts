/**
 * Whether the deploy pipeline a user edited can run what this provision sets up (issue #749),
 * settled before anything is applied: OpsCrew never replaces an edited file on its own, and a kept
 * one from an earlier version can leave the app down after the host plan or a Cloudflare change.
 */
import { join } from "node:path";
import type { GitClient } from "@opscrew/connector-github";
import { exists, listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { additionsPath, deployShortfalls, PIPELINES } from "@opscrew/iac-templates";
import { type DeployPlan, releasedByUser } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { confirmPaths, keptPipelineHint } from "../shared/files";
import { deploysEnvironment, inRootFile, onlyOthersPipelines } from "../shared/own-pipeline";
import { readBranch } from "../shared/pipeline-commit";
import { pipelineFiles, pipelineProblem } from "../shared/pipeline-set";

/** A pipeline this run can't leave as it is. */
export interface PipelineShortfall {
  pipeline: string;
  /** Why, after a colon: `it doesn't deploy to the server db`. */
  why: string;
  /** The pipeline and those of its scripts that OpsCrew replaces only when asked. */
  edited: string[];
  /** It can't run with the scripts beside it, whatever the plan ({@link pipelineProblem}). */
  mixed: boolean;
  /** OpsCrew deletes it instead of writing its own version. */
  deletes?: true;
}

/**
 * Why `plan`'s deploy pipeline and its scripts, as the working copy has them and with an edited
 * file among them, can't stay: the pipeline can't run with those scripts ({@link pipelineProblem}),
 * or the deploy falls short of the plan ({@link deployShortfalls}, told by what the files hold, so a
 * change made by hand from OpsCrew's version counts too). `originTls`: the server is to serve the
 * app's origin certificate. Undefined where nothing was edited or the files do all the plan needs,
 * so an ordinary run goes on with them.
 */
export async function pipelineShortfall(
  deps: Pick<PhaseDeps, "paths" | "version">,
  plan: DeployPlan,
  o: { originTls: boolean },
): Promise<PipelineShortfall | undefined> {
  // A preview environment's workflow is one file, rendered with its server's recipe.
  if (plan.environment?.previews !== undefined) return undefined;
  const { root } = deps.paths;
  const read = (path: string) => readTextIfExists(join(root, path));
  const pipeline = plan.cicd.workflowPath;
  const files = await pipelineFiles(pipeline, read, deps.version);
  const edited = files.filter((file) => file.edited).map(({ path }) => path);
  if (edited.length === 0) return undefined;
  if (releasedByUser(plan)) {
    // Its file goes, but for the repository's one file, which stays without this deploy.
    const text = files.find(({ path }) => path === pipeline)?.text ?? "";
    const { singleFile } = PIPELINES[plan.cicd.provider];
    if (singleFile && edited.includes(pipeline) && !onlyOthersPipelines(plan, text)) {
      const why = `it still deploys ${deps.paths.environment}, which you release yourself, so the file goes, with every pipeline of your own in it`;
      return { pipeline, why, edited: [pipeline], mixed: false, deletes: true };
    }
    if (!inRootFile(plan) || !deploysEnvironment(plan, text)) return undefined;
    const why = `it still deploys ${deps.paths.environment}, which you release yourself, and the other environments' pipelines run only through this file, so OpsCrew can't delete it`;
    return { pipeline, why, edited, mixed: false };
  }
  const problem = await pipelineProblem(pipeline, read, deps.version);
  if (problem !== undefined) return { pipeline, why: problem, edited, mixed: true };
  const short = deployShortfalls(plan, files.map(({ text }) => text).join("\n"), {
    originTls: o.originTls,
    additions: await exists(join(root, additionsPath(plan))),
  });
  if (short.length === 0) return undefined;
  return { pipeline, why: `it ${listText(short)}`, edited, mixed: false };
}

/**
 * Why the pipeline can't stay kept though the working copy's files run together: `branch`, where
 * OpsCrew commits, or the last commit it starts from, has it with other scripts, and a kept file is
 * the user's to commit. So the pull request would still hold them.
 */
async function branchShortfall(
  deps: Pick<PhaseDeps, "paths" | "runner" | "version">,
  plan: DeployPlan,
  o: { git: GitClient; branch: string },
): Promise<PipelineShortfall | undefined> {
  if (plan.environment?.previews !== undefined || releasedByUser(plan)) return undefined;
  const pipeline = plan.cicd.workflowPath;
  const read = (path: string) => readTextIfExists(join(deps.paths.root, path));
  const files = await pipelineFiles(pipeline, read, deps.version);
  const edited = files.filter((file) => file.edited).map(({ path }) => path);
  if (edited.length === 0) return undefined;
  const problem = await pipelineProblem(pipeline, readBranch(deps, o.git, o.branch), deps.version);
  if (problem === undefined) return undefined;
  const why = `the pull request's branch ${o.branch} would still have other scripts than your working copy (${problem}), so commit your restored scripts first`;
  return { pipeline, why, edited, mixed: true };
}

/**
 * Asks, before anything is applied, to replace the edited files of `plan`'s deploy pipeline when
 * this run can't work with them ({@link pipelineShortfall}). Once agreed, they are written later,
 * each with its own approval of the exact change. True when it asked and the user agreed.
 * @throws OpsCrewError `PHASE_PRECONDITION`, nothing changed, when the user keeps their files (not
 * `APPROVAL_REFUSED`, which a script answers with `--yes`: that never replaces an edited file).
 */
export async function requireRunnablePipeline(
  deps: Pick<PhaseDeps, "approvals" | "paths" | "version">,
  plan: DeployPlan,
  o: { command: string; originTls: boolean },
): Promise<boolean> {
  return agreeToReplace(deps, await pipelineShortfall(deps, plan, o), o.command);
}

/** As {@link requireRunnablePipeline}, for the branch the files go on ({@link branchShortfall}). */
export async function requireRunnableBranch(
  deps: Pick<PhaseDeps, "approvals" | "paths" | "runner" | "version">,
  plan: DeployPlan,
  o: { command: string; git: GitClient; branch: string },
): Promise<void> {
  await agreeToReplace(deps, await branchShortfall(deps, plan, o), o.command);
}

async function agreeToReplace(
  deps: Pick<PhaseDeps, "approvals">,
  shortfall: PipelineShortfall | undefined,
  command: string,
): Promise<boolean> {
  if (shortfall === undefined) return false;
  const { why, edited, mixed } = shortfall;
  const files = listText(edited);
  if (shortfall.deletes === true) {
    const keep = `To keep your own pipelines, take OpsCrew's deploy out of ${files} yourself, with every line that names OpsCrew, and commit that: OpsCrew then leaves the file alone.`;
    const script = `\`${command} ${confirmPaths(edited)}\``;
    const deletion = await deps.approvals.request({
      kind: "repo-write",
      title: `This run deletes your copy of ${files}`,
      details: [
        `You edited ${files} (or OpsCrew doesn't recognize it), and your Git host runs no other pipeline file: ${why}.`,
        "Agree, and OpsCrew deletes it later in this run, and its pull request shows that. Your own pipelines stop once that is merged.",
        `Decline, and this run stops now, with nothing changed. ${keep}`,
        `In a script: ${script}.`,
      ].join("\n"),
      confirmPhrase: edited.join(" "),
    });
    if (deletion.approved) return true;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Nothing was changed. This run can't work with your copy of ${files}: ${why}.`,
      { hint: `${keep} Or agree to its deletion, in a script with ${script}.` },
    );
  }
  const [it, copy] = edited.length === 1 ? ["it", "that copy"] : ["them", "those copies"];
  const approval = await deps.approvals.request({
    kind: "repo-write",
    title: `This run needs OpsCrew's version of ${files}`,
    details: [
      `You edited ${files} (or OpsCrew doesn't recognize ${it}), and this run can't work with ${copy}: ${why}.`,
      `Agree, and OpsCrew replaces ${it} later in this run and shows each exact change. Commit your copy first, so Git has it when you make your change again.`,
      "Decline, and this run stops now, with nothing changed.",
      `In a script: \`${command} ${confirmPaths(edited)}\`.`,
    ].join("\n"),
    confirmPhrase: edited.join(" "),
  });
  if (approval.approved) return true;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Nothing was changed. This run can't work with your copy of ${files}: ${why}.`,
    { hint: keptPipelineHint({ command, paths: edited, mixed }) },
  );
}
