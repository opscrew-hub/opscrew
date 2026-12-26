import type { ImageFacts, RegistryCredential } from "@opscrew/connector-github";
import { listText, OpsCrewError, upperFirst } from "@opscrew/core";
import { environmentTag } from "@opscrew/iac-templates";
import { type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { ghcrReadCredential } from "../localhost/image";
import { ghcrPackage } from "../shared/github";
import {
  type Crash,
  crashText,
  type RunningRelease,
  releaseText,
  type UncertainRelease,
} from "../shared/running-release";
import type { ImageReads, PromoteGitHubApi } from "./types";

/**
 * The app's image on GHCR: `ghcr.io/<owner>/<repo>`, a further app's `ghcr.io/<owner>/<repo>/<key>`
 * (plan-schema's `ghcrImageFor`), read through `github` (promote's calls by default) with
 * `credential` when given.
 */
export interface AppImage<Api extends ImageReads = PromoteGitHubApi> {
  github: Api;
  owner: string;
  /** The GitHub repository's name. */
  repo: string;
  /** A further app's key (`plan.app.key`); absent for the repository's first app. */
  key?: string | undefined;
  credential?: RegistryCredential;
}

/**
 * The plan's app image on GHCR in `github`'s repository, read with `OPSCREW_GHCR_READ_TOKEN` when
 * it is set (GHCR may refuse a fine-grained token), else with the client's own token.
 */
export function appImageOf<Api extends ImageReads>(
  deps: Pick<PhaseDeps, "env" | "redactor">,
  plan: Pick<DeployPlan, "app">,
  github: { api: Api; owner: string; repo: string },
): AppImage<Api> {
  const credential = ghcrReadCredential(deps, github.owner);
  return {
    github: github.api,
    owner: github.owner,
    repo: github.repo,
    key: plan.app.key,
    ...(credential !== undefined ? { credential } : {}),
  };
}

/** The image a promotion deploys. */
export interface ChosenImage {
  digest: string;
  /** True when it is the target's previous image (`opscrew-<target>-previous`). */
  rollback: boolean;
  /**
   * What the source's server said, when the image isn't simply the labelled one the source runs:
   * `labelled`, that one, which crashed there; `other`, the image it runs instead of the label's;
   * `unread` (it couldn't be asked) or `unrecorded` (it has no record), so the image is only the
   * label's. For a rollback, what became there of the image, when the label names it.
   */
  release?: RunningRelease;
  /** The digest `opscrew-<source>` names, with `release`. */
  label?: string;
}

/** Where the image was built, from its provenance and GitHub's record of the run. */
export interface ImageBuild {
  /** The build run's URL, as the provenance names it. */
  runUrl: string;
  branch: string;
  commit: string;
  /** The image's commit tag: `commit`, or `<commit>-<env>` when another environment than prod built it. */
  tag: string;
}

/** `ghcr.io/<owner>/<repo>[/<key>]@<digest>`, as GHCR names it (lower case). */
export function imageReference(
  image: Pick<AppImage, "owner" | "repo" | "key">,
  digest: string,
): string {
  return `${ghcrImageFor(`${image.owner}/${image.repo}`, image.key)}@${digest}`.toLowerCase();
}

function digestOfTag(image: AppImage<ImageReads>, tag: string): Promise<string | undefined> {
  const { github, owner, repo, key, credential } = image;
  return github.taggedDigest(owner, ghcrPackage(repo, key), tag, credential);
}

/** What GHCR shows of the app's image `digest`: its provenance and platforms (`imageFacts`). */
export function imageFactsOf(
  image: AppImage<ImageReads>,
  digest: string,
): Promise<ImageFacts | undefined> {
  const { github, owner, repo, key, credential } = image;
  return github.imageFacts(owner, ghcrPackage(repo, key), digest, credential);
}

const nothing = "Nothing was deployed.";

/** The refusal while OpsCrew can't say that the source runs the labelled image. */
function cannotTell(
  source: string,
  target: string,
  label: string | undefined,
  release: UncertainRelease,
): OpsCrewError {
  const command = `opscrew promote --to ${target}`;
  const why = releaseText(source, label, release);
  const refusal = (message: string, hint: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${message} ${nothing}`, { hint });
  switch (release.state) {
    case "other":
      return refusal(
        `${why}, so the label opscrew-${source} names an image ${source} no longer runs.${release.crashed === undefined ? "" : ` There, ${crashText(`${source}'s`, release.digest, release.crashed)}.`}`,
        `Deploy a fixed release to ${source}, then run \`${command}\` again.${release.crashed === undefined ? ` Or promote the release ${source} runs now: \`${command} --digest ${release.digest}\`.` : ""}`,
      );
    case "unfinished":
    case "unrecorded":
      if ("wentBack" in release) {
        return refusal(
          `${why}.`,
          `Deploy a fixed release to ${source}, then run \`${command}\` again.`,
        );
      }
      return refusal(
        `${why}.`,
        `Look at ${source}'s last deploy run and \`opscrew status --env ${source}\`. Once a deploy of ${source} succeeded, run \`${command}\` again.`,
      );
    case "unsettled":
      return refusal(
        `${why}.`,
        `Look at it with \`opscrew status --env ${source}\`. Once ${source} runs a release that works (a fix, or \`opscrew rollback --env ${source}\`), run \`${command}\` again.`,
      );
    case "unread":
      return refusal(
        `${why}. Its crash-loop rollback may have gone back from ${label}, which the label opscrew-${source} names, so OpsCrew doesn't promote that image as the one ${source} runs.`,
        `Check the server with \`opscrew status --env ${source}\`, then run \`${command}\` again.${release.names === undefined ? ` To deploy that image without knowing whether ${source} still runs it, name it: \`${command} --digest ${label}\`.` : ` Or deploy a fixed release to ${source} first.`}`,
      );
  }
}

/**
 * Step 1: the image to deploy. Without `requested`, the image the source runs: its
 * `opscrew-<source>` label's, once `runs` (`runningRelease`) confirms that its server didn't go
 * back from it (#557). A requested digest must be the image the source runs, or the target's
 * previous one (`opscrew-<target>-previous`) for a rollback, which never asks the source's server.
 * When that server can't be asked, the label's image is deployed only when it is requested by its
 * digest, and `release` says that nobody checked. A labelled image that crashed on the source is
 * deployed only by its digest too. One whose deploy never finished there never is.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the source runs no image (`sourceDeployed` false,
 * or no label) and none was requested, the source runs another image than its label names or
 * nobody can tell, or the requested digest is neither image.
 */
export async function chooseImage(
  image: AppImage,
  input: {
    source: string;
    target: string;
    sourceDeployed: boolean;
    requested?: string;
    runs: (label: string | undefined) => Promise<RunningRelease>;
  },
): Promise<ChosenImage> {
  const { source, target, requested } = input;
  const label = `opscrew-${source}`;
  const command = `opscrew promote --to ${target}`;
  const again = `then run \`${command}\` again`;
  const labelled = input.sourceDeployed ? await digestOfTag(image, label) : undefined;
  if (requested === undefined) {
    if (!input.sourceDeployed) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The ${source} environment is not deployed, so it runs no image to promote to ${target}. ${nothing}`,
        { hint: `Deploy ${source} first (\`opscrew provision --env ${source}\`), ${again}.` },
      );
    }
    if (labelled === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `GitHub Container Registry has no image labelled ${label}, so the ${source} environment runs no image OpsCrew can promote yet. ${nothing}`,
        {
          hint: `${source}'s deploy workflow labels its image after a healthy deploy: let a deploy of ${source} finish, ${again}.`,
        },
      );
    }
    const release = await input.runs(labelled);
    // Nothing says that the source left it: an older OpsCrew's deploys kept no record there.
    if (release.state === "unrecorded") {
      return { digest: labelled, rollback: false, release, label: labelled };
    }
    if (release.state !== "labelled") throw cannotTell(source, target, labelled, release);
    if (release.crashed !== undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${source} runs the image labelled ${label}, but it crashed there: ${crashText(`${source}'s`, labelled, release.crashed)}. ${nothing}`,
        {
          hint: `Deploy a fixed release to ${source}, ${again}. To deploy this one all the same, name it: \`${command} --digest ${labelled}\`.`,
        },
      );
    }
    return { digest: labelled, rollback: false };
  }
  const previousLabel = `opscrew-${target}-previous`;
  const previous = requested === labelled ? undefined : await digestOfTag(image, previousLabel);
  if (requested === previous) return { digest: requested, rollback: true };
  const release: RunningRelease = input.sourceDeployed
    ? await input.runs(labelled)
    : { state: "labelled" };
  const noted = labelled === undefined ? {} : { label: labelled };
  if (release.state === "other" && requested === release.digest) {
    return { digest: requested, rollback: false, release, ...noted };
  }
  if (requested === labelled) {
    const crashed =
      release.state === "other" ||
      release.state === "unsettled" ||
      (release.state === "unfinished" && release.wentBack !== undefined) ||
      (release.state === "labelled" && release.crashed !== undefined);
    if (release.state === "labelled" && !crashed) return { digest: requested, rollback: false };
    // Still the target's own way back, whatever became of it on the source; the approval says it.
    if (requested === (await digestOfTag(image, previousLabel))) {
      return { digest: requested, rollback: true, ...(crashed ? { release, ...noted } : {}) };
    }
    if (!["labelled", "unread", "unrecorded"].includes(release.state)) {
      throw cannotTell(source, target, labelled, release as UncertainRelease);
    }
    return { digest: requested, rollback: false, release, ...noted };
  }
  if (release.state === "unsettled" || release.state === "unfinished") {
    throw cannotTell(source, target, labelled, release);
  }
  const runs =
    release.state === "other" && release.crashed === undefined
      ? {
          digest: release.digest,
          from: `its server: ${release.digest}`,
          flag: ` --digest ${release.digest}`,
        }
      : { digest: labelled, from: `${label}: ${labelled ?? "none"}`, flag: "" };
  const choices = [
    ...(runs.digest !== undefined
      ? [
          runs.flag === ""
            ? `run \`${command}\` without --digest to deploy the image ${source} runs`
            : `run \`${command}${runs.flag}\` to deploy the image ${source} runs`,
        ]
      : []),
    ...(previous !== undefined
      ? [`run \`${command} --digest ${previous}\` to roll ${target} back`]
      : []),
  ];
  const unread = release.state === "unread" ? ` ${releaseText(source, labelled, release)}.` : "";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${requested} is neither the image ${release.state === "unread" ? `${source}'s last healthy deploy labelled` : `${source} runs`} (${runs.from}) nor ${target}'s previous image (${previousLabel}: ${previous ?? "none"}), so OpsCrew will not deploy it.${unread} ${nothing}`,
    {
      hint:
        choices.length > 0
          ? `${upperFirst(choices.join(", or "))}.`
          : `Let a deploy of ${source} finish, ${again}.`,
    },
  );
}

/** What `chosen.release` says, as a clause; absent when the source simply runs the labelled image. */
export function releaseWords(chosen: ChosenImage, source: string): string | undefined {
  const { release, label } = chosen;
  if (release === undefined) return undefined;
  if (release.state !== "labelled") return releaseText(source, label, release);
  return release.crashed && crashText(`${source}'s`, chosen.digest, release.crashed);
}

/** What the approval says of the image: whose it is and how OpsCrew knows. */
export function chosenText(chosen: ChosenImage, source: string, target: string): string {
  const { release, label } = chosen;
  const crash = (digest: string, crashed: Crash | undefined) =>
    crashed === undefined ? "" : `. ${upperFirst(crashText(`${source}'s`, digest, crashed))}`;
  if (chosen.rollback) {
    const there =
      release === undefined
        ? ""
        : release.state === "labelled"
          ? crash(chosen.digest, release.crashed)
          : `. ${upperFirst(releaseText(source, label, release))}`;
    return `${target}'s previous image (labelled opscrew-${target}-previous): a rollback${there}`;
  }
  const labelledText = `the image ${source} runs (labelled opscrew-${source})`;
  if (release === undefined) return labelledText;
  if (release.state === "labelled") {
    return `${labelledText}${crash(chosen.digest, release.crashed)}`;
  }
  if (release.state !== "other") {
    return `the image ${source}'s last healthy deploy labelled opscrew-${source}. ${upperFirst(releaseText(source, label, release))}, so nobody checked that ${source} still runs it: its crash-loop rollback may have gone back from it`;
  }
  return `the image ${source}'s server runs: ${crashText("its", label ?? "the labelled image", release.wentBack)}. The label opscrew-${source} still names that one${crash(chosen.digest, release.crashed)}`;
}

/**
 * The image is built for the target's CPU (`arch`, from `targetArch`): its manifest, or one image
 * of its index, names that architecture (`platforms`, as GHCR shows them). Platforms GHCR does not
 * name stop the promotion too, so an image of unknown CPU is never deployed.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming both CPUs and how to build for the target's.
 */
export function checkPlatform(
  image: AppImage<ImageReads>,
  digest: string,
  platforms: ImageFacts["platforms"],
  target: string,
  arch: "amd64" | "arm64",
): void {
  const reference = imageReference(image, digest);
  const again = `then run \`opscrew promote --to ${target}\` again`;
  if (platforms === undefined || platforms.length === 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `GitHub Container Registry names no CPU for the image ${reference}, so OpsCrew cannot tell whether it runs on ${target}'s ${arch}. ${nothing}`,
      { hint: `Promote an image OpsCrew's deploy workflow pushed, which names its CPU, ${again}.` },
    );
  }
  const built = [...new Set(platforms.map((platform) => platform.architecture))];
  if (built.includes(arch)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The image ${reference} is built for ${listText(built)} only, but ${target} runs on ${arch}, so it would not start there. ${nothing}`,
    {
      hint: `Build the image for ${arch}: let it be built by a source environment on an ${arch} server, or by the GitHub-hosted build, ${again}.`,
    },
  );
}

/**
 * Step 2: the image's SLSA v1 provenance (`provenance`, as GHCR shows it) names its build run
 * (`runDetails.builder.id`), which must
 * be this repository's; GitHub's record of the run must show a `push`, or a `workflow_dispatch`
 * (ADR 0023 D1), of this repository's own commits (a fork's pull request runs here too) on
 * `branch`, the branch that builds the images the
 * target is promoted with (`builderBranch`, as its workflow's verify job checks); and the image
 * tagged with the run's commit must be this digest. Each environment that builds tags its own form
 * of the commit ({@link environmentTag}), and the one that built the image may be the source's
 * own source, so the tag is looked up in the forms of the app's `environments`, in their order:
 * in `tagged` (tag → digest, as `describeTags` read them with one pull token) when given, else in
 * GHCR. A builder id that is no run URL is never printed. `words` replaces the end of a refusal for
 * a caller that promotes nothing.
 * @throws OpsCrewError `PHASE_PRECONDITION` saying which check failed.
 */
export async function checkProvenance(
  image: AppImage<ImageReads>,
  digest: string,
  provenance: ImageFacts["provenance"],
  branch: string,
  environments: readonly string[],
  tagged?: ReadonlyMap<string, string | undefined>,
  words: {
    /** What the refusal leaves as it was, as a sentence. */
    unchanged?: string;
    hint?: string;
    /** What the environment does with the images of `branch`. */
    takes?: string;
  } = {},
): Promise<ImageBuild> {
  const repository = `${image.owner}/${image.repo}`;
  const reference = imageReference(image, digest);
  const refuse = (why: string) =>
    new OpsCrewError("PHASE_PRECONDITION", `${why} ${words.unchanged ?? nothing}`, {
      hint:
        words.hint ??
        `OpsCrew promotes only images ${repository}'s deploy workflow built from ${branch}. Promote the image another environment runs, built by a push or a run started by hand on ${branch}.`,
    });
  if (provenance === undefined) {
    throw refuse(
      `The image ${reference} carries no SLSA build provenance, so OpsCrew cannot tell where it was built.`,
    );
  }
  // The connector gives a run and its repository only for a builder id that is a run's URL.
  if (provenance.runId === undefined || provenance.repository === undefined) {
    throw refuse(
      `The image ${reference} was not built by a GitHub Actions run of ${repository}: its provenance names another builder.`,
    );
  }
  if (provenance.repository.toLowerCase() !== repository.toLowerCase()) {
    throw refuse(
      `The image ${reference} was built by ${provenance.builderId}, a run of ${provenance.repository}, not of ${repository}.`,
    );
  }
  const run = await image.github.workflowRun(image.owner, image.repo, provenance.runId);
  if (run === undefined) {
    throw refuse(
      `GitHub shows no run ${provenance.runId} in ${repository}, which the image's provenance names as its build.`,
    );
  }
  // ADR 0023 D1: a run started by hand (`opscrew rollback --resume --deploy`, or GitHub's "Run
  // workflow") builds on the branch as a push does.
  if (run.event !== "push" && run.event !== "workflow_dispatch") {
    throw refuse(
      `The image was built by a ${run.event} run, not by a push or a run started by hand on ${branch}.`,
    );
  }
  if (run.headRepository.toLowerCase() !== repository.toLowerCase()) {
    throw refuse(
      `The image was built from the commits of ${run.headRepository}, not of ${repository}.`,
    );
  }
  if (run.headBranch !== branch) {
    throw refuse(
      `The image was built from the branch ${run.headBranch}, not from ${branch}, the branch whose pushes build the images this environment ${words.takes ?? "is promoted with"}.`,
    );
  }
  for (const environment of environments) {
    const tag = environmentTag(run.headSha, environment);
    const found = tagged !== undefined ? tagged.get(tag) : await digestOfTag(image, tag);
    if (found === digest) {
      return { runUrl: provenance.builderId, branch: run.headBranch, commit: run.headSha, tag };
    }
  }
  throw refuse(
    `The image is not the one tagged with its build's commit (${run.headSha}, or ${run.headSha}-<environment> for an environment other than prod): a later build of that commit replaced the tag, or the image was pushed another way.`,
  );
}
