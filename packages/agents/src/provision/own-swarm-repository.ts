import type { GitClient } from "@opscrew/connector-github";
import { ownSwarmImageTag } from "@opscrew/iac-templates";
import type { DeployPlan, Requirements } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { formatOwnSwarmDeployTag } from "../own/swarm";
import {
  appImageOf,
  checkProvenance,
  type ImageBuild,
  imageFactsOf,
  imageReference,
} from "../promote/image";
import { ghcrPackage } from "../shared";
import type { AppEnvironment } from "../shared/app-env";
import { approveAndWriteRenderedFiles } from "../shared/files";
import { setupGitHub } from "./credentials";
import { type DependabotStep, deploySetupDependabot } from "./dependabot";
import type { PublishResult } from "./publish";
import { deploymentFiles, deploymentRenderContext } from "./render";
import { deploySecretsStoredFor, portainerDeploySecrets, setDeploySecrets } from "./secrets";
import { deployBranchFor, type ProvisionPhase, publishDeployment } from "./steps";
import type { ProvisionOptions } from "./types";

/** What the deploy secrets' record names instead of a server's address for the user's own Swarm. */
export const OWN_SWARM_SECRETS_RECORD = "own-swarm";

/**
 * What provision needs of GitHub for an app on the user's own Docker Swarm: the image its workflow
 * built, and the workflow itself in the repository.
 */
export interface OwnSwarmRepository {
  /** The newest image the workflow built (`ghcr.io/…@sha256:…`); `undefined` before its first build. */
  image: string | undefined;
  /** The run that built `image`, as its provenance and GitHub's record of the run name it. */
  build: ImageBuild | undefined;
  /** Whether the repository is private, so its image is too unless the user made it public. */
  private: boolean;
  /** Writes the workflow into this clone after its `repo-write` approval. */
  write(): Promise<void>;
  /**
   * Stores the build's values in GitHub Actions when the plan has any, then commits the files,
   * pushes them and opens the pull request, each after its own approval. `recorded` is the plan as
   * this run leaves it in `opscrew/plan.yaml`. `storedNow`: this run stored the build's values.
   */
  publish(
    environment: AppEnvironment,
    recorded: DeployPlan,
  ): Promise<PublishResult & { storedNow: boolean }>;
  /**
   * Creates the annotated deploy tag (and optional GitHub Release) on the deployed commit after
   * `waitSwarmHealthy` confirms the new version is running cleanly (FR-11317).
   */
  tagDeploy?(input: {
    image: string;
    release: boolean;
    now: Date;
  }): Promise<{ tag: string; releaseUrl?: string } | undefined>;
}

/**
 * {@link OwnSwarmRepository} of `plan` on GitHub. It reads only: the repository, the image's tag,
 * where that image was built (the check `opscrew promote` makes, {@link checkProvenance}) and, unless `options.planOnly`, the branch the files go on, which it checks before anything
 * changes. The workflow gets no login to the Swarm: the build's values are the only secrets it reads.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the deploy workflow didn't build the tagged image
 * from the environment's branch.
 */
export async function ownSwarmRepository(
  deps: PhaseDeps,
  input: {
    plan: DeployPlan;
    git: GitClient;
    options: ProvisionOptions;
    phase: ProvisionPhase;
    requirements: Requirements | undefined;
  },
): Promise<OwnSwarmRepository> {
  const { plan, git, options, phase } = input;
  const github = await setupGitHub(deps, git, options.services ?? {});
  const { owner, repo } = github;
  const image = appImageOf(deps, plan, github);
  const environment = plan.environment?.name ?? "prod";
  const digest = await github.api.taggedDigest(
    owner,
    ghcrPackage(repo, plan.app.key),
    ownSwarmImageTag(environment),
    image.credential,
  );
  let build: ImageBuild | undefined;
  if (digest !== undefined) {
    const { branch } = plan.cicd;
    const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
    const facts = await imageFactsOf(image, digest);
    build = await checkProvenance(
      image,
      digest,
      facts?.provenance,
      branch,
      [environment],
      undefined,
      {
        unchanged: "Nothing on your Docker Swarm was changed.",
        hint: `OpsCrew deploys only an image built from ${branch} by a GitHub Actions run of ${owner}/${repo}, started by a push or by hand. Run the deploy workflow on ${branch} in GitHub Actions: it builds one. When it has finished, run \`opscrew provision${flags}\` again.`,
        takes: "runs",
      },
    );
  }
  const push = options.push !== false;
  const branch = await deployBranchFor(deps, {
    git,
    github,
    plan,
    phase,
    commits: options.planOnly !== true,
    push,
  });
  let dependabot: DependabotStep | undefined;
  let paths: string[] = [];
  return {
    image: digest === undefined ? undefined : imageReference(image, digest),
    build,
    private: (await github.api.getRepo(owner, repo)).private,
    async write() {
      dependabot = await deploySetupDependabot(deps, plan, { writes: true });
      const ctx = await deploymentRenderContext(deps, {
        plan,
        requirements: input.requirements,
        github,
        // No deploy over SSH: the files use no deploy key.
        deployPublicKey: "",
        cloudflare: undefined,
        recordsOnly: true,
      });
      const files = [
        ...deploymentFiles(plan, ctx),
        ...(dependabot?.action === "write" ? [dependabot.file] : []),
      ];
      paths = files.map(({ path }) => path);
      await approveAndWriteRenderedFiles(deps, deps.paths.root, files);
    },
    async publish(environment, recorded) {
      const where = { host: OWN_SWARM_SECRETS_RECORD, owner, repo };
      const has = Object.keys(environment.values.build).length > 0;
      const stored = await deploySecretsStoredFor(deps, plan, where);
      // Also without build values, once some were stored: the build would go on with those.
      const storedNow = options.secrets !== false && (has || stored);
      if (storedNow) {
        await setDeploySecrets(
          deps,
          github,
          plan,
          portainerDeploySecrets({ environment }),
          [],
          phase,
          {
            record: OWN_SWARM_SECRETS_RECORD,
            refusedState: "OpsCrew opened no pull request.",
            about:
              "The image's build reads them. The app's other values never go to GitHub: OpsCrew sends them to your Swarm manager itself.",
          },
        );
      }
      const secretsStored = !has || options.secrets !== false || stored;
      if (!secretsStored) {
        deps.reporter.warn(
          "The build's values are not stored in GitHub Actions yet, so the image would be built without them. Before merging the pull request, run `opscrew provision` in a terminal in the project directory to store them.",
        );
      }
      const { published } = await publishDeployment(deps, {
        git,
        github,
        plan: recorded,
        files: paths,
        push,
        secretsStored,
        phase,
        branch,
        dependabot,
        ...(options.recovery !== undefined ? { recovery: options.recovery } : {}),
      });
      return { ...published, storedNow };
    },
    async tagDeploy(tagInput) {
      if (github.api.createAnnotatedTag === undefined) return undefined;
      // L2: only tag when we know the exact built commit SHA from image provenance; never guess
      // with branch HEAD (which may have moved since the image was built).
      const sha = build?.commit;
      if (sha === undefined) return undefined;
      const tag = formatOwnSwarmDeployTag(plan, tagInput.now);
      await github.api.createAnnotatedTag({
        owner,
        repo,
        tag,
        sha,
        message: `Deployed image: ${tagInput.image}`,
        tagger: {
          name: "OpsCrew",
          email: "opscrew@users.noreply.github.com",
          date: tagInput.now.toISOString(),
        },
      });
      let releaseUrl: string | undefined;
      if (tagInput.release && github.api.createRelease !== undefined) {
        const created = await github.api.createRelease({
          owner,
          repo,
          tag,
          targetCommitish: sha,
          name: tag,
          body: `Deployed image: \`${tagInput.image}\``,
        });
        releaseUrl = created.url;
      }
      return { tag, ...(releaseUrl === undefined ? {} : { releaseUrl }) };
    },
  };
}
