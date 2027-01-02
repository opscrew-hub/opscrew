/**
 * Whether the deploy pipeline that runs stops at the app's hold before it changes the server (#775).
 * An earlier one writes the app's new settings there first, which a rotation's undo, or the rotation
 * going on, would then take for those the app runs with.
 */
import { OpsCrewError } from "@opscrew/core";
import { PIPELINES, parseMarker } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";

/**
 * Refuses the rotation `again` while the pipeline on the branch that deploys was written before it
 * checked the hold first (`GitHostPipeline.checksHoldSince`), or nothing tells when it was. Read as
 * the remote has it, or as it was last fetched: the copy on this computer may not be merged.
 */
export async function requirePipelineStopsAtHold(
  deps: Pick<PhaseDeps, "env" | "paths" | "runner">,
  plan: DeployPlan,
  input: { host: string; again: string; flags: string },
): Promise<void> {
  const since = PIPELINES[plan.cicd.provider].checksHoldSince;
  if (since === undefined) return;
  const { branch, workflowPath } = plan.cicd;
  const git = (args: readonly string[]) =>
    deps.runner.run("git", ["-C", deps.paths.root, ...args], {
      env: { ...deps.env, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs: 120_000,
    });
  const fetched = await git(["fetch", "--quiet", "origin", branch]);
  const ref = fetched.exitCode === 0 ? "FETCH_HEAD" : `refs/remotes/origin/${branch}`;
  const shown = await git(["show", `${ref}:./${workflowPath}`]);
  const marker = shown.exitCode === 0 ? parseMarker(shown.stdout) : undefined;
  if (marker?.template === since.template && marker.revision >= since.revision) return;
  const why =
    shown.exitCode !== 0
      ? `OpsCrew could not read ${workflowPath} on ${branch}`
      : marker === undefined
        ? `${workflowPath} on ${branch} doesn't say which version of OpsCrew wrote it`
        : `${workflowPath} on ${branch} is from OpsCrew ${marker.generator}`;
  const provision = `\`opscrew provision${input.flags}\` and merge what it opens`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${why}, and a deploy by an older pipeline on ${input.host} changes the app's settings on the server before it notices that a rotation is under way. Nothing was changed.`,
    {
      hint: `${fetched.exitCode === 0 ? `Run ${provision}.` : `\`git fetch origin ${branch}\` failed, so OpsCrew looked at what was fetched last. If a newer pipeline is merged there, get that command to work first; if not, run ${provision}.`} Then run \`${input.again}\` again.`,
    },
  );
}
