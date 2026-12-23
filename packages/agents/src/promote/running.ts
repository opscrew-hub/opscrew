/**
 * The inputs of a deploy that puts what the app runs now live again where it runs, for the commands
 * that only need a deploy: a rotation's new secret, a move's new settings (issue 538). Read before
 * the command changes anything, so it stops with nothing changed when it can't tell what runs.
 */
import { OpsCrewError, replaceNames } from "@opscrew/core";
import { appDir } from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, isHostingTarget, linuxGsmOf } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followsBranch } from "../environments/branches";
import { moveShell } from "../move/shells";
import { committedTfvars } from "../provision/render";
import { sharedCloudflareClient } from "../provision/shared-cloudflare";
import type { ProvisionServices } from "../provision/types";
import { readDeployed } from "../retarget/server-ops";
import { serverWords } from "../shared";
import { reasonOf } from "../shared/errors";
import { imageInputs, siteInputs } from "./redeploy";
import type { ImageReads, PromoteGitHubApi } from "./types";

/** GitHub's reads of what built the version that runs. */
export type RunningReads = ImageReads & Pick<PromoteGitHubApi, "runArtifacts">;

/** What stayed as it was and how to go on, for the refusals of {@link runningInputs}. */
export interface RunningWords {
  /** What did not change, as a sentence. */
  unchanged: string;
  /** The command to run again. */
  again: string;
  /** The app's server, with no address (default "the app's server"). */
  server?: string;
}

/**
 * The inputs of a run of `plan`'s deploy workflow that deploys the version its app runs now, as
 * {@link imageInputs} and {@link siteInputs} check it: the image its server's last deploy left, or
 * the build its Worker runs. None for an environment that follows a branch, whose run builds it,
 * nor for a workflow without inputs (a native game's, a hosting account's). Read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION` when it can't tell the version or GitHub no longer has
 * it, `COMMAND_FAILED` when the server can't be read.
 */
export async function runningInputs(
  deps: PhaseDeps,
  plan: DeployPlan,
  github: { api: RunningReads; owner: string; repo: string },
  services: Pick<ProvisionServices, "remote" | "sharedCloudflare">,
  words: RunningWords,
): Promise<Record<string, string>> {
  if (followsBranch(plan) || linuxGsmOf(plan) !== undefined || isHostingTarget(plan.target)) {
    return {};
  }
  const { environment } = deps.paths;
  const { unchanged, again } = words;
  const promoteFirst = (what: string) =>
    `Deploy a version of the ${what} there first (\`opscrew promote --to ${environment}\`), then run \`${again}\` again.`;
  if (plan.target.provider === "cloudflare-workers") {
    const { worker } = plan.target;
    const accountId = (await committedTfvars(deps.paths.root, plan))?.cloudflare_account_id;
    if (typeof accountId !== "string") {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${plan.infra.dir}/terraform.tfvars.json doesn't say which Cloudflare account the site is in, so OpsCrew can't tell which build of it runs. ${unchanged}`,
        { hint: `Restore the file from Git, then run \`${again}\` again.` },
      );
    }
    return siteInputs(
      { client: sharedCloudflareClient(deps, services), accountId, worker },
      github,
      { where: "Cloudflare", unchanged, hint: promoteFirst("site") },
    );
  }
  if (plan.target.provider === "github-pages") return {};
  const where = words.server ?? serverWords(APP_SERVER);
  const { remote } = await moveShell(deps, plan, services, APP_SERVER);
  const { image } = await readDeployed(remote, {
    folder: appDir(plan),
    redact: (text) => deps.redactor.redact(text),
  }).catch((error: unknown) => {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      replaceNames(
        `OpsCrew could not read which version of the app runs on ${where}: ${reasonOf(error)}. ${unchanged}`,
        [remote.host],
        where,
      ),
      {
        hint: `Check that ${where} is on and reachable (\`opscrew status\`), then run \`${again}\` again.`,
      },
    );
  });
  if (image === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew cannot tell which version of the app runs on ${where} (its last deploy left no image there by digest), and ${environment} takes only the images \`opscrew promote\` deploys. ${unchanged}`,
      { hint: promoteFirst("app") },
    );
  }
  return imageInputs(deps, github, plan, image, {
    where,
    unchanged,
    hint: promoteFirst("app"),
  });
}
