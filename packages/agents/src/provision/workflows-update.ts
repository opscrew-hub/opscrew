import { listText, OpsCrewError, toPosixRelative } from "@opscrew/core";
import {
  type RenderedFile,
  renderPreviewWorkflow,
  renderRootPipeline,
  renderWorkflowFiles,
} from "@opscrew/iac-templates";
import {
  CICD_HOSTS,
  type DeployPlan,
  isCloudTarget,
  isHostingTarget,
  isKubernetesTarget,
  isManagedCloudTarget,
  onGitHub,
  readArtifact,
  releasedByUser,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { planFile } from "../runners/words";
import {
  approveAndWriteRenderedFiles,
  diffRenderedFiles,
  githubCoordinates,
  requireGitRepo,
  serverlessName,
} from "../shared";
import { requireGitPlatformRemote } from "../shared/git-platform";
import { refuseMailServer } from "../shared/mail-server";
import { withoutUsersRootFile } from "../shared/own-pipeline";
import { provisionedPlanSha256 } from "../shared/provisioned-plan";
import { setupGitHub } from "./credentials";
import { readDataKey, requireValidDataEncryptionPolicies } from "./data-encryption";
import { type GitPlatformSetup, setupGitPlatform } from "./git-platform";
import { requireOfferedRuntime } from "./offered-runtime";
import {
  chooseDeployBranch,
  commitAndPropose,
  type PathChange,
  type Proposal,
  type PullRequestGitHub,
  previewsNext,
  requireDeployCheckout,
} from "./publish";
import { recordedRenderContext } from "./render";
import { previewsMergeNote } from "./steps";
import type { ProvisionServices } from "./types";

/** What `opscrew workflows update` did. */
export interface WorkflowsUpdateResult {
  /** The pipeline files written (repository paths); empty when every one was already current. */
  written: string[];
  /** The pull request that carries them, when one is open. */
  prUrl?: string;
}

/** Why `plan`'s pipeline files can't be written without a provision; `undefined` when they can. */
function unsupported(plan: DeployPlan): string | undefined {
  const { target } = plan;
  if (isManagedCloudTarget(target)) {
    return "`opscrew workflows update` writes the pipeline files of an app on a server; this app runs on a managed cloud (AWS, Azure or Google Cloud), whose pipeline files only `opscrew provision` writes.";
  }
  if (!isCloudTarget(target) && target.provider !== "own" && !isKubernetesTarget(target)) {
    const where =
      target.provider === "portainer"
        ? "in your Portainer"
        : target.provider === "localhost"
          ? "on this computer"
          : isHostingTarget(target)
            ? "on a hosting account"
            : `on ${serverlessName(target.provider)}`;
    return `\`opscrew workflows update\` writes the pipeline files of an app on a server or in your Kubernetes cluster; this app runs ${where}.`;
  }
  if (releasedByUser(plan)) {
    return 'No pipeline deploys this app (environment.runner "none"): you release it with `opscrew release`, so it has no pipeline files to write. If its old pipeline is still in the repository, `opscrew provision` removes it.';
  }
  const ci = plan.cicd.provider;
  if (!CICD_HOSTS[ci].filtersPaths) {
    return `\`opscrew workflows update\` writes GitHub, Forgejo and Gitea Actions workflows; this app's pipeline (cicd.provider "${ci}") has no path filter for it to change.`;
  }
  return undefined;
}

/** The pull request calls of a Forgejo or Gitea repository, as {@link commitAndPropose} makes them. */
function platformPullRequests(setup: GitPlatformSetup): PullRequestGitHub {
  const { client, remote } = setup;
  return {
    owner: remote.owner,
    repo: remote.repo,
    defaultBranch: setup.defaultBranch,
    api: {
      findOpenPullRequest: (_owner, _repo, head) => client.findOpenChangeRequest(remote, head),
      createPullRequest: ({ head, base, title, body }) =>
        client.createChangeRequest(remote, { head, base, title, body }),
      updatePullRequest: ({ number, title, body }) =>
        client.updateChangeRequest(remote, number, { title, body }),
    },
  };
}

/**
 * The pull request of `opscrew workflows update`: the files it changes, and what merging it does:
 * one deploy of the same code, which `[skip ci]` in the merge commit's message skips; for a
 * preview environment, previews for the next pull requests ({@link previewsNext}).
 */
function proposal(plan: DeployPlan, version: string, changes: readonly PathChange[]): Proposal {
  const app = plan.app.name;
  const file = planFile(plan);
  const subject = `the pipeline files for ${app}`;
  const body = [
    `This pull request writes the pipeline files of **${app}** again from \`${file}\` (\`opscrew workflows update\`), so they follow its \`cicd.skipPaths\` and \`app.sharedPaths\`. It changes no infrastructure, server, DNS record, or GitHub secret, variable or environment.`,
    "",
    ...changes.map(({ path }) => `- \`${path}\``),
    "",
    plan.environment?.previews !== undefined
      ? `Once it is merged, ${previewsNext(plan)}.`
      : "Merging it deploys the same code once, because the deploy workflow is in its own push filter. To skip that run, put `[skip ci]` in the merge commit's message.",
    "",
    `Opened by OpsCrew ${version}.`,
  ].join("\n");
  return {
    title: `OpsCrew: ${subject}`,
    body,
    commitMessage: `chore(opscrew): ${subject}\n\nGenerated by OpsCrew ${version} from ${file}.`,
  };
}

/**
 * `opscrew workflows update`: writes again only the pipeline files the last `opscrew provision`
 * wrote for the environment (the deploy or preview workflow and its deploy-step files), rendered
 * from the current plan by provision's own code with no Cloudflare, GitHub-settings, provider or
 * server call ({@link recordedRenderContext}), through the same `repo-write` approval, then commits
 * them with the plan and opens or updates the deploy pull request.
 *
 * Refuses (`PHASE_PRECONDITION`, naming `npx opscrew provision`) a target other than a server, a
 * pipeline other than GitHub, Forgejo or Gitea Actions, a plan with no
 * `deployment.provisionedPlanSha256` and `provisionedBy` (never provisioned, or provisioned by an
 * older OpsCrew), and a plan that changed since in anything but `cicd.skipPaths` and
 * `app.sharedPaths` or that another OpsCrew version provisioned (naming
 * `npx opscrew@<that version> workflows update`). When every file is already current it says so
 * and opens no pull request.
 */
export async function updateWorkflows(
  deps: PhaseDeps,
  options: { services?: Pick<ProvisionServices, "github" | "gitPlatform"> } = {},
): Promise<WorkflowsUpdateResult> {
  const plan = await readArtifact("plan", deps.paths.files.plan);
  const flags = await commandFlags(deps.paths.root, deps.paths.environment, deps.paths.app);
  refuseMailServer(
    plan,
    "opscrew workflows update",
    "it has no deploy workflow",
    `\`opscrew provision${flags}\` applies a change to its plan.`,
  );
  await requireNoUnmigratedRuntimeSwitch(deps, plan, `opscrew workflows update${flags}`, { flags });
  const provision = `npx opscrew provision${flags}`;
  const refuse = (reason: string, hint = "") =>
    new OpsCrewError("PHASE_PRECONDITION", `${reason} Nothing was changed.`, {
      hint: `Run \`${provision}\`: it writes the pipeline files with the rest of the deployment.${hint}`,
    });
  const why = unsupported(plan);
  if (why !== undefined) throw refuse(why);
  requireOfferedRuntime(plan, { command: "opscrew workflows update", flags });
  const file = planFile(plan);
  const recorded = plan.deployment.provisionedPlanSha256?.toLowerCase();
  const by = plan.deployment.provisionedBy;
  if (recorded === undefined || by === undefined) {
    throw refuse(
      `${file} has no record of an \`opscrew provision\` (deployment.provisionedPlanSha256 and deployment.provisionedBy), so OpsCrew can't tell that the deployment matches the plan.`,
    );
  }
  if (recorded !== provisionedPlanSha256(plan, deps.version)) {
    if (by !== deps.version && recorded === provisionedPlanSha256(plan, by)) {
      throw refuse(
        `OpsCrew ${by} provisioned ${plan.app.name} from this plan, and this is OpsCrew ${deps.version}, whose pipeline files can expect server changes only its \`opscrew provision\` makes.`,
        ` To keep that provision, run \`npx opscrew@${by} workflows update${flags}\` instead.`,
      );
    }
    throw refuse(
      `${file} changed since the last \`opscrew provision\` (OpsCrew ${by}) in more than cicd.skipPaths and app.sharedPaths (a move or replica change that provision recorded counts too), so the pipeline files alone can't follow it.`,
    );
  }

  const git = await requireGitRepo(deps);
  await requireDeployCheckout(git, plan, "workflows");
  const forge = !onGitHub(plan.cicd);
  const repository = forge
    ? (await requireGitPlatformRemote(deps)).remote
    : await githubCoordinates(git, deps.env);
  const { context } = await recordedRenderContext(deps, plan, {
    github: { owner: repository.owner, repo: repository.repo },
    createDeployKey: false,
    cannot: "cannot render the pipeline files",
  });
  const previews = plan.environment?.previews !== undefined;
  const files: RenderedFile[] = previews
    ? [renderPreviewWorkflow(plan, context)]
    : await withoutUsersRootFile(deps.paths.root, plan, [
        ...renderWorkflowFiles(plan, context),
        ...renderRootPipeline(plan),
      ]);
  if (plan.dataEncryption !== undefined) {
    const existingDataKey = await readDataKey(deps);
    requireValidDataEncryptionPolicies({
      plan,
      dataKey: existingDataKey?.key,
      renderedFiles: Object.fromEntries(files.map((f) => [f.path, f.content])),
    });
  }
  const root = deps.paths.root;
  const diff = await diffRenderedFiles(root, files, { version: deps.version });
  if (diff.created.length === 0 && diff.changed.length === 0) {
    deps.reporter.info(
      `The pipeline files of ${plan.app.name} (${listText(files.map((f) => f.path))}) are already current, so OpsCrew wrote nothing and opened no pull request.`,
    );
    return { written: [] };
  }

  const services = options.services ?? {};
  const github = forge
    ? platformPullRequests(
        await setupGitPlatform(
          deps,
          plan,
          services.gitPlatform !== undefined ? { client: services.gitPlatform } : {},
        ),
      )
    : await setupGitHub(deps, git, services);
  const chosen = await chooseDeployBranch(deps, git, github, plan, "workflows");
  const written = await approveAndWriteRenderedFiles(deps, root, files, {
    what: "the pipeline files",
    command: "opscrew workflows update",
  });
  if (written.length === 0) return { written: [] };
  const paths = written.map((f) => f.path);
  const published = await commitAndPropose(deps, {
    git,
    github,
    plan,
    chosen,
    files: [],
    paths: [...paths, toPosixRelative(root, deps.paths.files.plan)],
    what: "the pipeline files",
    push: true,
    phase: "workflows",
    describe: (changes) => proposal(plan, deps.version, changes),
  });
  if (previews) {
    deps.reporter.info(previewsMergeNote(plan, published));
  } else if (published.prUrl !== undefined) {
    deps.reporter.info(
      `Merging ${published.prUrl} deploys the same code once. To skip that run, put [skip ci] in the merge commit's message.`,
    );
  }
  return { written: paths, ...(published.prUrl !== undefined ? { prUrl: published.prUrl } : {}) };
}
