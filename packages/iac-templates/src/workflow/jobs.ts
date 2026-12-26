// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitHub Actions syntax, not JavaScript templates.
import type { DeployPlan } from "@opscrew/plan-schema";
import { ACTIONS, TOOLS } from "../pins";
import type { RenderContext } from "../types";
import { buildJob } from "./build";
import { changesJob } from "./changes";
import { escapeRegex, forgeHosts, onForge } from "./forgejo-gitea";
import { pausedJob, unpaused } from "./pause";
import { retentionScript } from "./retention";
import {
  block,
  builderBranchOf,
  CANARY_INPUTS,
  CHECK_IMAGE,
  canaryOnServer,
  DEPLOYS_DIGEST,
  DIGEST_REF_PATTERN,
  DIGEST_TO_VERIFY,
  deployBranchIf,
  environmentName,
  environmentTag,
  GHCR_LOGIN,
  GIVES_DIGEST,
  githubEnvironment,
  imageJobs,
  imageOutput,
  imageSubpath,
  job,
  promoted,
  ROLLBACK_INPUTS,
  ROLLING_BACK,
  refuse,
  run,
  runnerLabel,
  selfHosted,
} from "./shared";

const IMAGE_ENV = "    IMAGE: ${{ needs.build.outputs.image }}";

/**
 * The condition of a job after `build` and `deploy` that needs both to have succeeded. Its own
 * status check (`!cancelled()`) replaces the implicit `success()`, which skips a job when any job
 * before it was skipped, even indirectly: `deploy` also needs `verify`, which a push skips
 * (research R6, S3).
 */
const AFTER_BUILT_DEPLOY =
  "${{ !cancelled() && needs.build.result == 'success' && needs.deploy.result == 'success' }}";

function afterBuiltDeploy(plan: DeployPlan): string {
  if (!canaryOnServer(plan)) return AFTER_BUILT_DEPLOY;
  return `\${{ !cancelled() && needs.build.result == 'success' && needs.deploy.result == 'success' && inputs.${CANARY_INPUTS.mode} != 'canary' }}`;
}

/** The pinned cosign, from Sigstore's installer action. */
const INSTALL_COSIGN = [
  "- name: Install cosign",
  `  uses: ${ACTIONS.cosignInstaller}`,
  "  with:",
  `    cosign-release: ${TOOLS.cosign.version}`,
];

/** The issuer of the keyless signatures GitHub Actions makes. */
const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";

/**
 * `supplyChain.sign`: a keyless cosign signature of the image digest, from the only job that holds
 * `id-token: write` (with `packages: write` to push the signature next to the image). After the
 * build, which it checks itself: the build runs after `changes`, which a run started by hand skips
 * and which may fail, and either would skip a job with the implicit `success()` (research R6, S3).
 */
export function signJob(): string[] {
  return job({
    id: "sign",
    name: "Sign the image",
    needs: "build",
    if: "${{ !cancelled() && needs.build.result == 'success' }}",
    permissions: ["id-token: write", "packages: write"],
    steps: [
      ...INSTALL_COSIGN,
      ...GHCR_LOGIN,
      "- name: Sign the image (keyless, recorded in the public Sigstore log)",
      "  env:",
      IMAGE_ENV,
      ...run(["set -euo pipefail", ...CHECK_IMAGE, 'cosign sign --yes "$IMAGE"']),
    ],
  });
}

/** jq's filter for every `runDetails.builder.id` in the provenance, at any depth (per platform). */
const BUILDER_ID_FILTER = ".. | .runDetails?.builder?.id? // empty";

/** The parts of the provenance check that depend on the platform the workflow runs on. */
interface RunSource {
  /** How to start the workflow with the right image, in the refusals of an input. */
  start: { fill: string; choose: string; versions: string };
  /** The server's address as a bash pattern, and what a run of it is called. */
  server: string;
  run: string;
  /** The step's variable that holds the job's token. */
  token: string;
  /**
   * Reads the run `$run_id` into `event`, `head_repo`, `branch` and `commit` (and, where images
   * are signed, `workflow`), or stops.
   */
  record: string[];
  /** The step's outputs beside `image` and `tag`. */
  outputs: string[];
}

const GITHUB_RUNS: RunSource = {
  start: {
    fill: "Start this workflow with \\`opscrew promote\\` or \\`opscrew rollback\\`, which fill it in.",
    choose:
      "Start this workflow with \\`opscrew promote\\` or \\`opscrew rollback\\`, which choose an image that is there.",
    versions:
      "\\`opscrew rollback --list\\` shows the versions to roll back to, and \\`opscrew promote\\` takes the image another environment runs.",
  },
  server: "https://github\\.com",
  run: "GitHub Actions run, so OpsCrew cannot tell where it was built.",
  token: "GH_TOKEN",
  record: [
    ...refuse(
      '! record="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run_id" --jq \'"\\(.event) \\(.head_repository.full_name) \\(.head_branch) \\(.head_sha) \\(.path)"\')"',
      "GitHub shows no run $run_id in this repository, which the image's provenance names as its build. OpsCrew deploys a digest only when this repository built it.",
    ),
    'read -r event head_repo branch commit workflow <<< "$record"',
  ],
  outputs: ['  echo "identity=https://github.com/$GITHUB_REPOSITORY/$workflow@refs/heads/$branch"'],
};

/**
 * What each instance's run record (`GET /api/v1/repos/{owner}/{repo}/actions/runs/{id}`, where the
 * id is `GITHUB_RUN_ID`) holds of a run, as jq reads it: the event, the repository, the commit and
 * the ref's branch. Forgejo's `event` is empty for a run started by hand, so its `trigger_event`
 * counts, and the ref is in the event's own payload; Gitea leaves `head_branch` out for a tag.
 * Gitea 1.25 and 1.26 say `push` for a scheduled run, which then counts as one: it too built a
 * commit of that branch. `since` is the first version with this endpoint.
 */
const FORGE_RUNS = {
  "forgejo-actions": {
    name: "Forgejo",
    since: "12.0",
    fields:
      '.trigger_event, .repository.full_name, .commit_sha, (.event_payload | fromjson | .ref // "" | if startswith("refs/heads/") then .[11:] else "(no branch)" end)',
  },
  "gitea-actions": {
    name: "Gitea",
    since: "1.25",
    fields: '.event, .repository.full_name, .head_sha, (.head_branch // "(no branch)")',
  },
} as const;

/**
 * Forgejo's and Gitea's {@link RunSource}: the plan's own instance. Its API gets the job's token in
 * a header from standard input, and no redirect is followed.
 */
function forgeRuns(plan: DeployPlan): RunSource {
  const { name, since, fields } = FORGE_RUNS[plan.cicd.provider as keyof typeof FORGE_RUNS];
  const { host } = forgeHosts(plan);
  const start =
    "Start this workflow with the digest and the commit tag of an image in this repository's packages.";
  return {
    start: {
      fill: start,
      choose: start,
      versions: "Start this workflow with an image that still has its commit tag.",
    },
    server: `https://${escapeRegex(host)}`,
    run: `Actions run of https://${host}, so OpsCrew cannot tell where it was built. If the runner that built it reaches the instance at another address, register it with https://${host}, then build again.`,
    token: "JOB_TOKEN",
    record: [
      ...refuse(
        `! record="$(printf 'Authorization: token %s\\n' "$JOB_TOKEN" | curl -q -fsS --proto '=https' --max-time 60 -H @- "https://${host}/api/v1/repos/$GITHUB_REPOSITORY/actions/runs/$run_id" | jq -er '[${fields}] | select(all(.[]; type == "string" and . != "")) | join(" ")')"`,
        `${host} gave no full record of the run $run_id in this repository, which the image's provenance names as its build. OpsCrew reads it from the instance's API, which needs ${name} ${since} or later: update the instance if it is older. OpsCrew deploys a digest only when this repository built it.`,
      ),
      'read -r event head_repo commit branch <<< "$record"',
    ],
    outputs: [],
  };
}

/** Where the plan's workflow reads the run that built an image. */
const runSource = (plan: DeployPlan): RunSource => (onForge(plan) ? forgeRuns(plan) : GITHUB_RUNS);

/**
 * The provenance check of the digest a promotion or a rollback gives (`$DIGEST`): the image's SLSA
 * provenance (`docker buildx imagetools inspect`) must name exactly one Actions run of the
 * platform the workflow runs on ({@link RunSource}: GitHub, or the Forgejo or Gitea instance), as
 * buildx records it in `runDetails.builder.id`; that run must be this repository's, its API record
 * must show a `push`, or a run started by hand (`workflow_dispatch`, ADR 0023 D1), of this
 * repository's own commits on the branch that builds the environment's images (`$BUILD_BRANCH`:
 * its own `cicd.branch`, or a promoted environment's builder's), and the image with the commit tag
 * `$TAG` must be this digest. `$TAG` is the run's commit, or `<commit>-<env>`
 * ({@link environmentTag} of the environment that built it, which this workflow cannot know: the
 * source may itself be promoted from another); in an environment that follows a branch, a dispatch
 * without one (a move's, {@link DEPLOYS_DIGEST}) takes its build's commit, in its own form. The
 * image is the app's ({@link imageSubpath}).
 * Outputs `image`, `tag` (`<name>:<commit tag>`) and, on GitHub, `identity`, the signing identity of
 * the run's workflow on that branch.
 */
const provenanceCheck = (plan: DeployPlan, source: RunSource) => [
  "set -euo pipefail",
  ...refuse(
    '[[ ! "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]',
    `The digest input is not an image digest (sha256: and 64 hexadecimal digits). ${source.start.fill}`,
  ),
  `name="ghcr.io/\${GITHUB_REPOSITORY,,}${imageSubpath(plan)}"`,
  'image="$name@$DIGEST"',
  ...refuse(
    '! provenance="$(docker buildx imagetools inspect "$image" --format \'{{json .Provenance}}\')"',
    `GitHub Container Registry has no image $image. ${source.start.choose}`,
  ),
  "# buildx names the run that built the image in runDetails.builder.id (per platform).",
  `mapfile -t runs < <(jq -r '${BUILDER_ID_FILTER}' <<< "$provenance" | sort -u)`,
  ...refuse(
    `[[ "\${#runs[@]}" -ne 1 || ! "\${runs[0]}" =~ ^${source.server}/([^/]+/[^/]+)/actions/runs/([0-9]+)/attempts/[0-9]+$ ]]`,
    `The image's build provenance does not name one ${source.run} OpsCrew deploys a digest only when this repository's deploy workflow built it.`,
  ),
  'built_in="${BASH_REMATCH[1]}"',
  'run_id="${BASH_REMATCH[2]}"',
  ...refuse(
    '[[ "${built_in,,}" != "${GITHUB_REPOSITORY,,}" ]]',
    "The image was built by a run of $built_in, not of this repository ($GITHUB_REPOSITORY). OpsCrew deploys a digest only when this repository built it.",
  ),
  ...source.record,
  ...(promoted(plan)
    ? []
    : [
        "# A move's deploy gives the digest alone: the image's commit tag is its build's.",
        `if [[ -z "$TAG" ]]; then TAG="${environmentTag("$commit", environmentName(plan))}"; fi`,
      ]),
  ...(source.outputs.length > 0
    ? [
        "# The run's path can end with @<ref>, which the signing identity carries separately.",
        'workflow="${workflow%%@*}"',
      ]
    : []),
  "# A fork's pull request runs in this repository too, with its own branch name: only a push, or a",
  "# run started by hand, which takes write access (ADR 0023 D1), counts.",
  ...refuse(
    '[[ "$event" != "push" && "$event" != "workflow_dispatch" ]]',
    "The image was built by a $event run, not by a push or a run started by hand. OpsCrew deploys a digest only when a push to $BUILD_BRANCH, or a run started by hand there, built it.",
  ),
  ...refuse(
    '[[ "${head_repo,,}" != "${GITHUB_REPOSITORY,,}" ]]',
    "The image was built from the commits of $head_repo, not of this repository ($GITHUB_REPOSITORY). OpsCrew deploys a digest only when this repository built it.",
  ),
  ...refuse(
    '[[ "$branch" != "$BUILD_BRANCH" ]]',
    "The image was built from the branch $branch, not from $BUILD_BRANCH, the branch that builds this environment's images. OpsCrew deploys a digest only when a build on $BUILD_BRANCH made it.",
  ),
  "# prod's build tags its commit, another environment's <commit>-<env>.",
  ...refuse(
    '[[ "$TAG" != "$commit" && ! "$TAG" =~ ^$commit-[a-z][a-z0-9-]*$ ]]',
    `The tag input is not a commit tag of the image's build ($commit, or $commit-<environment>). ${source.start.fill}`,
  ),
  ...refuse(
    '[[ "$(docker buildx imagetools inspect "$name:$TAG" --format \'{{.Manifest.Digest}}\')" != "$DIGEST" ]]',
    `The image is not the one tagged with its build's commit ($TAG): a later build of that commit replaced the tag, or the image was pushed another way. ${source.start.versions}`,
  ),
  "{",
  '  echo "image=$image"',
  '  echo "tag=$name:$TAG"',
  ...source.outputs,
  '} >> "$GITHUB_OUTPUT"',
  'echo "Deploying \\`$image\\`, built by run $run_id from \\`$commit\\` on \\`$branch\\`." >> "$GITHUB_STEP_SUMMARY"',
];

/**
 * The job that checks a digest input, on GitHub's machines with `actions: read` and
 * `packages: read` only: a promoted environment's first job, and in an environment that follows a
 * branch the job a dispatch with a digest ({@link DEPLOYS_DIGEST}), or a values-only rollout that
 * reuses the running image ({@link GIVES_DIGEST}), runs instead of the build. The
 * digest's provenance check ({@link provenanceCheck}) is against the branch that builds the
 * environment's images (its own `cicd.branch`, or a promoted one's {@link builderBranchOf}) and,
 * with `supplyChain.sign` on GitHub, its cosign signature by the build run's workflow. Its outputs
 * `image` and `tag` stand for the build job's.
 */
function verifyJob(plan: DeployPlan, ctx: Pick<RenderContext, "builderBranch">): string[] {
  const promotion = promoted(plan);
  const branch = promotion ? builderBranchOf(plan, ctx) : plan.cicd.branch;
  const source = runSource(plan);
  // A values-only rollout's digest comes from `changes`, which every other dispatch skips: hence
  // its own status check.
  return job({
    id: "verify",
    name: "Check where the image was built",
    needs: promotion ? undefined : "changes",
    if: deployBranchIf(plan, promotion ? undefined : `!cancelled() && (${GIVES_DIGEST})`),
    permissions: ["actions: read", "packages: read"],
    outputs: [
      "image: ${{ steps.provenance.outputs.image }}",
      "tag: ${{ steps.provenance.outputs.tag }}",
    ],
    steps: [
      ...GHCR_LOGIN,
      "- id: provenance",
      "  name: Check the image's provenance",
      "  env:",
      `    DIGEST: ${promotion ? `\${{ inputs.${ROLLBACK_INPUTS.digest} }}` : DIGEST_TO_VERIFY}`,
      `    TAG: \${{ inputs.${ROLLBACK_INPUTS.tag} }}`,
      `    BUILD_BRANCH: ${JSON.stringify(branch)}`,
      `    ${source.token}: \${{ secrets.GITHUB_TOKEN }}`,
      ...run(provenanceCheck(plan, source)),
      ...(plan.supplyChain.sign && !onForge(plan)
        ? [
            ...INSTALL_COSIGN,
            "- name: Check the image's signature",
            "  env:",
            "    IMAGE: ${{ steps.provenance.outputs.image }}",
            "    IDENTITY: ${{ steps.provenance.outputs.identity }}",
            ...run([
              "set -euo pipefail",
              `if ! cosign verify "$IMAGE" --certificate-identity "$IDENTITY" --certificate-oidc-issuer ${GITHUB_OIDC_ISSUER} > /dev/null; then`,
              '  echo "::error::The image\'s signature does not verify for $IDENTITY, the workflow that built it. With supplyChain.sign on, OpsCrew deploys only images their build signed."',
              "  exit 1",
              "fi",
              'echo "The signature verifies for $IDENTITY."',
            ]),
          ]
        : []),
    ],
  });
}

/**
 * The dispatches that deploy while the environment's deploys are paused (an expression): a
 * rollback's; in an environment that follows a branch also one with a digest alone
 * ({@link DEPLOYS_DIGEST}), as every dispatch of a promoted environment has one.
 */
function givesImage(plan: DeployPlan): string {
  return promoted(plan) ? ROLLING_BACK : DEPLOYS_DIGEST;
}

/**
 * The jobs before a server's or Portainer's deploy ({@link deployJob}): for an environment that
 * follows a branch, `changes` ({@link changesJob}), which on a push compares it with the running
 * version over the image's and the deploy's `reads`; `paused` ({@link pausedJob}), which says why a
 * run doesn't deploy while the environment is paused (a dispatch with an image deploys:
 * {@link givesImage}; a `skip` built nothing to deploy), then the jobs that give the deploy its image ({@link imageJobs}): for an
 * environment that follows a branch, the build, which a dispatch with a digest, a values-only
 * rollout given the running digest and a `skip` from `changes` skip (a failed or skipped `changes`
 * builds), and the check of the digest it gives
 * ({@link verifyJob}); for a promoted environment, only that check. Every job after the build and
 * the deploy needs one of them to succeed, so a `skip` skips them all.
 */
export function jobsBeforeDeploy(
  plan: DeployPlan,
  ctx: Pick<RenderContext, "builderBranch" | "buildIgnore" | "railpackConfig">,
  reads: readonly string[],
): string[] {
  if (promoted(plan)) return [...pausedJob(plan, givesImage(plan)), "", ...verifyJob(plan, ctx)];
  const built = `!cancelled() && !(${GIVES_DIGEST}) && needs.changes.outputs.decision != 'skip'`;
  return [
    ...changesJob(plan, ctx, reads),
    "",
    ...pausedJob(plan, givesImage(plan), true),
    "",
    ...buildJob(plan, deployBranchIf(plan, built), "changes"),
    "",
    ...verifyJob(plan, ctx),
  ];
}

/**
 * The `deploy` job (`name` shown in GitHub): after the job that gave it the image
 * ({@link imageJobs}), in the {@link githubEnvironment}, with the token's `permissions`
 * (`contents: read`, …) and the `steps`. It runs on `ubuntu-latest`, or with `environment.runner`
 * `server`, `local` or `host` on the environment's self-hosted runner ({@link runnerLabel}), every
 * step with bash (Git for Windows' on a Windows computer). Its output `previous` is the image that
 * ran before this deploy (empty on the first one), which the image retention job never deletes and
 * the label job labels `opscrew-<env>-previous`.
 *
 * It runs only on the environment's branch ({@link deployBranchIf}), as do the build and the
 * digest's check. It is skipped while the environment is paused ({@link unpaused}), except in a dispatch with an
 * image ({@link givesImage}): a rollback (of a rollback), or a move's deploy in its maintenance
 * window. In an environment that follows a branch one of `build` and `verify`
 * is always skipped, so it checks their results itself (research R6, S3).
 */
export function serverDeployCondition(plan: DeployPlan): string {
  const imaged = imageJobs(plan)
    .map((id) => `needs.${id}.result == 'success'`)
    .join(" || ");
  return deployBranchIf(
    plan,
    `!cancelled() && (${imaged}) && (${unpaused(plan, givesImage(plan))})`,
  );
}

export function deployJob(
  plan: DeployPlan,
  name: string,
  permissions: readonly string[],
  previous: string,
  steps: readonly string[],
): string[] {
  const own = selfHosted(plan);
  return job({
    id: "deploy",
    name,
    needs: imageJobs(plan),
    if: serverDeployCondition(plan),
    environment: githubEnvironment(plan),
    runsOn: own ? `[self-hosted, ${runnerLabel(plan)}]` : undefined,
    shell: own ? "bash" : undefined,
    permissions,
    outputs: [`previous: ${previous}`],
    steps,
  });
}

/**
 * After a healthy deploy, holding only `packages: write`: tags the running image
 * `opscrew-<env>` and the one that ran before it `opscrew-<env>-previous`, with a tag-only
 * `imagetools create` that keeps the digest (and so its provenance and signature). `opscrew
 * promote` reads these labels, and image retention keeps every version one of the app's existing
 * environments' labels mark. In an environment that follows a branch, after the deploy of either
 * image job's image ({@link imageJobs}), one of which is always skipped.
 */
function labelJob(plan: DeployPlan): string[] {
  const label = `opscrew-${environmentName(plan)}`;
  const condition = canaryOnServer(plan)
    ? `\${{ !cancelled() && needs.deploy.result == 'success' && inputs.${CANARY_INPUTS.mode} != 'canary' }}`
    : "${{ !cancelled() && needs.deploy.result == 'success' }}";
  return job({
    id: "label",
    name: "Label the deployed image",
    needs: [...imageJobs(plan), "deploy"],
    if: condition,
    permissions: ["packages: write"],
    steps: [
      ...GHCR_LOGIN,
      `- name: Tag the image ${label}, and the one before it ${label}-previous`,
      "  env:",
      `    IMAGE: ${imageOutput(plan, "image")}`,
      "    PREVIOUS: ${{ needs.deploy.outputs.previous }}",
      ...run([
        "set -euo pipefail",
        ...CHECK_IMAGE,
        'name="${IMAGE%@*}"',
        "# Tag-only: the image keeps its digest, so its provenance and signature stay valid. The",
        "# running label first, so a failed previous label never leaves it stale.",
        `docker buildx imagetools create --tag "$name:${label}" "$IMAGE"`,
        `echo "Labelled \\\`$IMAGE\\\` as \\\`${label}\\\`." >> "$GITHUB_STEP_SUMMARY"`,
        `if [[ "\${PREVIOUS:-}" =~ ${DIGEST_REF_PATTERN} && "$PREVIOUS" != "$IMAGE" ]]; then`,
        `  docker buildx imagetools create --tag "$name:${label}-previous" "$PREVIOUS"`,
        "fi",
      ]),
    ],
  });
}

/**
 * `cicd.deployTags`: after a healthy deploy, the tag `deploy-<UTC yyyymmdd-hhmmss>` (a further
 * app's `deploy-<key>-<UTC yyyymmdd-hhmmss>`, so two apps' deploys of a commit never take the same
 * tag) on the deployed commit and, with `release`, a GitHub Release naming the image digest; the
 * only job that holds `contents: write`. Tags made with the job's token start no other workflow.
 */
function deployTagsJob(plan: DeployPlan): string[] {
  const key = plan.app.key;
  const create = plan.cicd.deployTags.release
    ? [
        'gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "$tag" --notes "Deployed image: \\`$IMAGE\\`"',
      ]
    : [
        'gh api "repos/$GITHUB_REPOSITORY/git/refs" -f "ref=refs/tags/$tag" -f "sha=$GITHUB_SHA" > /dev/null',
      ];
  return job({
    id: "tag",
    name: "Tag the deploy",
    needs: ["build", "deploy"],
    if: afterBuiltDeploy(plan),
    permissions: ["contents: write"],
    steps: [
      `- name: Tag the deployed commit${plan.cicd.deployTags.release ? " and create a release" : ""}`,
      "  env:",
      "    GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      IMAGE_ENV,
      ...run([
        "set -euo pipefail",
        ...CHECK_IMAGE,
        `tag="deploy-${key === undefined ? "" : `${key}-`}$(date -u +%Y%m%d-%H%M%S)"`,
        ...create,
        'echo "Tagged \\`$GITHUB_SHA\\` as \\`$tag\\`." >> "$GITHUB_STEP_SUMMARY"',
      ]),
    ],
  });
}

/**
 * Image retention (FR-1229), after a healthy deploy, holding `packages: write` and `actions: read`
 * (to list the app's environments by their workflows): deletes the environment's intermediate
 * `build-<commit tag>` versions a seal build leaves, pull requests' images older than 31 days (the
 * preview workflow's) and, with `cicd.imageRetention.enabled`, every version with its commit tag
 * but the newest `keep`, never the running or the previous image, one an existing environment's
 * label tags, nor another environment's builds (see {@link retentionScript}).
 *
 * `deploys` false: the workflow deploys nothing (the user's own Docker Swarm), so nothing here knows
 * the running version, and no version is deleted whatever `cicd.imageRetention` says.
 */
export function retentionJob(plan: DeployPlan, deploys = true): string[] {
  const { keep } = plan.cicd.imageRetention;
  const enabled = deploys && plan.cicd.imageRetention.enabled;
  return job({
    id: "prune",
    name: "Delete old images",
    needs: ["build", "deploy"],
    if: afterBuiltDeploy(plan),
    permissions: ["actions: read", "packages: write"],
    steps: [
      `- name: ${enabled ? `Keep the newest ${keep} images; delete older, intermediate and old pull request images` : "Delete intermediate and old pull request images"}`,
      "  shell: node {0}",
      "  env:",
      "    TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      IMAGE_ENV,
      ...(deploys ? ["    PREVIOUS: ${{ needs.deploy.outputs.previous }}"] : []),
      ...(enabled ? [`    KEEP: "${keep}"`] : []),
      "  run: |",
      ...block([...retentionScript(plan, deploys).split("\n"), "main();"], 4),
    ],
  });
}

/**
 * The jobs after `build` and `deploy`, each with only the permission it needs: signing
 * (`supplyChain.sign`), the deploy tag (`cicd.deployTags.enabled`), image retention (always: with
 * retention off it still deletes intermediate images and pull requests' old ones) and the
 * environment's image labels ({@link labelJob}). A promoted environment builds nothing, so it only
 * labels: the workflow of the environment that builds signs, tags and prunes. A rollback dispatch
 * builds nothing either, so it too only labels. The signing, deploy tag's and retention's jobs work
 * only on GitHub, so Forgejo's and Gitea's workflows have none of them.
 */
export function afterDeployJobs(plan: DeployPlan): string[] {
  if (promoted(plan)) return ["", ...labelJob(plan)];
  const onGitHub = plan.cicd.provider === "github-actions";
  return [
    ...(onGitHub && plan.supplyChain.sign ? ["", ...signJob()] : []),
    ...(onGitHub && plan.cicd.deployTags.enabled ? ["", ...deployTagsJob(plan)] : []),
    ...(onGitHub ? ["", ...retentionJob(plan)] : []),
    "",
    ...labelJob(plan),
  ];
}
