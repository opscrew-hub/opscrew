/**
 * The inputs of a deploy that puts what runs already live again somewhere else, as a move's deploys
 * do (issue 538). The workflow of an environment that follows a branch takes the image's digest;
 * one that takes only promotions builds nothing and requires what a promotion gives it: an image's
 * digest and its build's tag, or for a site on Cloudflare's hosting its build's run and SHA-256.
 */
import type { CloudflareClient } from "@opscrew/connector-cloudflare";
import { isUserFacingError, OpsCrewError } from "@opscrew/core";
import { ROLLBACK_INPUTS, SITE_ARTIFACT } from "@opscrew/iac-templates";
import { type DeployPlan, environmentsOf, targetArch } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { builderBranch, followsBranch } from "../environments/branches";
import { versionBuild } from "../status/site";
import { appImageOf, checkPlatform, checkProvenance, imageFactsOf, imageReference } from "./image";
import { NOTHING } from "./shared";
import { workerState } from "./site";
import type { ImageReads, PromoteGitHubApi } from "./types";

/** The words of a refusal: where the version runs, what stayed as it was, what to do next. */
export interface RedeployWords {
  /** Where it runs now, with no address ("the old server on Hetzner Cloud"). */
  where: string;
  /** What did not change, as a sentence. */
  unchanged: string;
  hint: string;
  /**
   * The version goes to a machine it never ran on: its processor is checked too where the
   * environment follows a branch, whose workflow checks nothing of a digest it is given.
   */
  newMachine?: boolean;
}

/** The refusal: OpsCrew can't start this deploy, for `why` (a sentence). */
function cannot(why: string, words: RedeployWords): OpsCrewError {
  return new OpsCrewError("PHASE_PRECONDITION", `${why} ${words.unchanged}`, { hint: words.hint });
}

/**
 * The inputs of a run of `plan`'s deploy workflow that deploys `image` (`ghcr.io/…@sha256:…`, or
 * its digest alone), which runs at `words.where`. For a promoted environment the image is checked
 * as a promotion checks it: this repository's, built from the branch that builds its images, still
 * under its commit's tag, and for the CPU of the plan's target. Read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION` with `words` when it is not.
 */
export async function imageInputs(
  deps: Pick<PhaseDeps, "paths" | "env" | "redactor">,
  github: { api: ImageReads; owner: string; repo: string },
  plan: DeployPlan,
  image: string,
  words: RedeployWords,
): Promise<Record<string, string>> {
  const digest = image.slice(image.indexOf("@") + 1);
  if (followsBranch(plan) && words.newMachine !== true) return { [ROLLBACK_INPUTS.digest]: digest };
  const source = appImageOf(deps, plan, github);
  const reference = imageReference(source, digest);
  if (image !== digest && image.toLowerCase() !== reference) {
    throw cannot(
      `The app on ${words.where} runs ${image}, not an image of this repository (${reference.slice(0, reference.indexOf("@"))}), and ${deps.paths.environment} takes only the images its deploy workflow promotes.`,
      words,
    );
  }
  try {
    const facts = await imageFactsOf(source, digest);
    if (followsBranch(plan)) {
      const { environment } = deps.paths;
      checkPlatform(source, digest, facts?.platforms, environment, targetArch(plan.target));
      return { [ROLLBACK_INPUTS.digest]: digest };
    }
    const branch = (await builderBranch(deps.paths, plan)) ?? plan.cicd.branch;
    const environments = await environmentsOf(deps.paths.root, deps.paths.app);
    const { tag } = await checkProvenance(source, digest, facts?.provenance, branch, environments);
    checkPlatform(
      source,
      digest,
      facts?.platforms,
      deps.paths.environment,
      targetArch(plan.target),
    );
    return { [ROLLBACK_INPUTS.digest]: digest, [ROLLBACK_INPUTS.tag]: tag };
  } catch (error) {
    if (!isUserFacingError(error) || error.code !== "PHASE_PRECONDITION") throw error;
    const reason = error.message.replace(` ${NOTHING}`, "").replace(" Nothing was changed.", "");
    throw cannot(
      `OpsCrew can't deploy the version of the app that runs on ${words.where} again: ${reason}`,
      words,
    );
  }
}

/**
 * The inputs of a run of the deploy workflow of `plan`'s promoted site on Cloudflare's hosting that
 * deploys the build its Worker `worker` runs in the account `accountId`: the run and SHA-256 its
 * version names, whose artifact GitHub still keeps. Read-only.
 * @throws OpsCrewError `PHASE_PRECONDITION` with `words` when it can't tell the build, or it is gone.
 */
export async function siteInputs(
  cloudflare: { client: CloudflareClient; accountId: string; worker: string },
  github: { api: Pick<PromoteGitHubApi, "runArtifacts">; owner: string; repo: string },
  words: RedeployWords,
): Promise<Record<string, string>> {
  const { client, accountId, worker } = cloudflare;
  const state = await workerState(client, accountId, worker);
  const running = state?.versions.find((version) => version.id === state.running);
  if (running === undefined) {
    throw cannot(
      `The Worker ${worker} on ${words.where} runs no version, so OpsCrew can't tell which build of the site to deploy.`,
      words,
    );
  }
  const build = versionBuild(running);
  if (build === undefined) {
    throw cannot(
      `The version ${running.id} the Worker ${worker} on ${words.where} runs was not uploaded by OpsCrew's deploy workflow, so OpsCrew can't tell which build of the site it is.`,
      words,
    );
  }
  const { api, owner, repo } = github;
  const artifact = (await api.runArtifacts(owner, repo, build.runId, SITE_ARTIFACT))?.find(
    (known) => known.name === SITE_ARTIFACT,
  );
  if (artifact === undefined || artifact.expired) {
    throw cannot(
      artifact === undefined
        ? `GitHub has no ${SITE_ARTIFACT} artifact of run ${build.runId}, which built the site ${words.where} serves.`
        : `GitHub no longer keeps the build ${words.where} serves: the ${SITE_ARTIFACT} artifact of run ${build.runId} expired${artifact.expiresAt !== undefined ? ` on ${artifact.expiresAt}` : ""}.`,
      words,
    );
  }
  return { run: String(build.runId), sha256: build.sha256 };
}
