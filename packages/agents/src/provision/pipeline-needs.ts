/**
 * Whether the deploy pipeline a user edited can run what this provision sets up (issue #749),
 * settled before anything is applied: OpsCrew never replaces an edited file on its own, and a kept
 * one from an earlier version can leave the app down after the host plan or a Cloudflare change.
 */
import { join, posix } from "node:path";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { classifyCopy, deployNeeds, pipelineScripts, stampMarker } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { confirmPaths, keptPipelineHint } from "../shared/files";
import { pipelineProblem } from "../shared/pipeline-set";

/** A pipeline this run can't leave as it is. */
export interface PipelineShortfall {
  pipeline: string;
  /** Why, after a colon: `it doesn't deploy to the server db`. */
  why: string;
  /** The pipeline and those of its scripts that OpsCrew replaces only when asked. */
  edited: string[];
  /** It can't run with the scripts the repository has, whatever the plan ({@link pipelineProblem}). */
  mixed: boolean;
}

/**
 * Why `plan`'s deploy pipeline and its scripts, as the working copy has them and with an edited
 * file among them, can't stay: the pipeline can't run with those scripts ({@link pipelineProblem}),
 * or it doesn't do something the plan needs ({@link deployNeeds}, told by what the files hold, so a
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
  const read = (path: string) => readTextIfExists(join(deps.paths.root, path));
  const pipeline = plan.cicd.workflowPath;
  const text = await read(pipeline);
  if (text === undefined) return undefined;
  const scripts = pipelineScripts(text);
  const attributes = [...new Set(scripts.map((path) => `${posix.dirname(path)}/.gitattributes`))];
  const texts: string[] = [];
  const edited: string[] = [];
  for (const path of [pipeline, ...scripts, ...attributes]) {
    const copy = await read(path);
    if (copy === undefined) continue;
    texts.push(copy);
    if (!recognized(path, copy, deps.version)) edited.push(path);
  }
  if (edited.length === 0) return undefined;
  const problem = await pipelineProblem(pipeline, read, deps.version);
  if (problem !== undefined) return { pipeline, why: problem, edited, mixed: true };
  const missing = deployNeeds(plan, o)
    .filter((need) => !texts.some((copy) => copy.includes(need.text)))
    .map(({ does }) => does);
  if (missing.length === 0) return undefined;
  return { pipeline, why: `it doesn't ${listText(missing)}`, edited, mixed: false };
}

/**
 * Asks, before anything is applied, to replace the edited files of `plan`'s deploy pipeline when
 * this run can't work with them ({@link pipelineShortfall}). Once agreed, they are written later,
 * each after its own approval of the exact change.
 * @throws OpsCrewError `PHASE_PRECONDITION`, nothing changed, when the user keeps their files (not
 * `APPROVAL_REFUSED`, which a script answers with `--yes`: that never replaces an edited file).
 */
export async function requireRunnablePipeline(
  deps: Pick<PhaseDeps, "approvals" | "paths" | "version">,
  plan: DeployPlan,
  o: { command: string; originTls: boolean },
): Promise<void> {
  const shortfall = await pipelineShortfall(deps, plan, o);
  if (shortfall === undefined) return;
  const { why, edited, mixed } = shortfall;
  const files = listText(edited);
  const approval = await deps.approvals.request({
    kind: "repo-write",
    title: `This run needs OpsCrew's version of ${files}`,
    details: [
      `You edited ${files} (or OpsCrew doesn't recognize ${edited.length === 1 ? "it" : "them"}), and this run can't work with ${edited.length === 1 ? "that copy" : "those copies"}: ${why}.`,
      "Agree, and OpsCrew shows the exact change of each file and asks again before it writes it. Then make your change again: Git has your copy, once you committed it.",
      "Decline, and this run stops now, with nothing changed.",
      `In a script: \`${o.command} ${confirmPaths(edited)}\`.`,
    ].join("\n"),
    confirmPhrase: edited.join(" "),
  });
  if (approval.approved) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Nothing was changed. This run can't work with your copy of ${files}: ${why}.`,
    { hint: keptPipelineHint({ command: o.command, paths: edited, mixed }) },
  );
}

/** True for a copy as this OpsCrew version, or an earlier one, wrote it. */
function recognized(path: string, copy: string, version: string): boolean {
  const own = stampMarker({ path, content: "", template: { id: "none", revision: 0 } }, version);
  return classifyCopy(copy, own.content) === "recognized";
}
