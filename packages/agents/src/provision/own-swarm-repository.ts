import type { GitClient } from "@opscrew/connector-github";
import { ownSwarmImageTag } from "@opscrew/iac-templates";
import type { DeployPlan, Requirements } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { ghcrReadCredential } from "../localhost/image";
import { imageReference } from "../promote/image";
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
  /** Whether the repository is private, so its image is too unless the user made it public. */
  private: boolean;
  /** Writes the workflow into this clone after its `repo-write` approval. */
  write(): Promise<void>;
  /**
   * Stores the build's values in GitHub Actions when the plan has any, then commits the files,
   * pushes them and opens the pull request, each after its own approval.
   */
  publish(environment: AppEnvironment): Promise<PublishResult>;
}

/**
 * {@link OwnSwarmRepository} of `plan` on GitHub. It reads only: the repository, the image's tag
 * and, unless `options.planOnly`, the branch the files go on, which it checks before anything
 * changes. The workflow gets no login to the Swarm: the build's values are the only secrets it reads.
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
  const digest = await github.api.taggedDigest(
    owner,
    ghcrPackage(repo, plan.app.key),
    ownSwarmImageTag(plan.environment?.name ?? "prod"),
    ghcrReadCredential(deps, owner),
  );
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
    image:
      digest === undefined ? undefined : imageReference({ owner, repo, key: plan.app.key }, digest),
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
    async publish(environment) {
      const where = { host: OWN_SWARM_SECRETS_RECORD, owner, repo };
      const has = environment.buildEnv !== "" || environment.buildSecrets !== "";
      const stored = await deploySecretsStoredFor(deps, plan, where);
      // Also without build values, once some were stored: the build would go on with those.
      if (options.secrets !== false && (has || stored)) {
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
        plan,
        files: paths,
        push,
        secretsStored,
        phase,
        branch,
        dependabot,
        ...(options.recovery !== undefined ? { recovery: options.recovery } : {}),
      });
      return published;
    },
  };
}
