/**
 * What the pipeline OpsCrew writes for each Git host is like, by `cicd.provider` (feature 119): its
 * renderer, the image it pushes, where its values are kept. What a plan may say there is in
 * `@opscrew/plan-schema` (`CICD_HOSTS`), and what the platform itself does in its package
 * (`@opscrew/git-platforms`).
 */
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { type CicdProvider, type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { TemplateId } from "../markers";
import type { RuntimeContext } from "../runtime";
import type { RenderedFile } from "../types";
import { azureImageBase, renderAzurePipeline } from "./azure-pipelines";
import {
  bitbucketDeployStep,
  bitbucketEnvironmentName,
  bitbucketImageBase,
  renderBitbucketPipeline,
} from "./bitbucket-pipelines";
import { deployJobName } from "./deploy-job";
import { normalizeHost, renderForgejoOrGiteaWorkflow } from "./forgejo-gitea";
import { type GitHostFacts, PIPELINE_FACTS } from "./git-host-facts";
import {
  gitlabEnvironmentName,
  gitlabJobId,
  gitlabSecretsScope,
  renderGitLabPipeline,
  renderGitLabRoot,
} from "./gitlab";

/** GitHub's own renderers, which a host whose workflow is GitHub's adapted needs too. */
export interface GitHubRenderers {
  /** The deploy workflow of any target, and the repository scripts it runs. */
  deploy(plan: DeployPlan, ctx: RuntimeContext): [RenderedFile, ...RenderedFile[]];
  /** A server's deploy workflow in one file, its long scripts within it. */
  inline(plan: DeployPlan, ctx: RuntimeContext): RenderedFile;
}

/** The repository whose image is asked for; what is unknown is a placeholder in the name. */
export interface ImageRepository {
  owner?: string;
  repo?: string;
}

/** What a Forgejo or Gitea instance's run API holds of a run, as jq reads it (`jobs.ts`). */
export interface ForgeRunRecord {
  readonly name: string;
  readonly since: string;
  readonly fields: string;
}

/** The job whose own result says whether a run deployed, where a good run skips other jobs. */
export interface DeployJobFacts {
  /** Its name in `plan`'s pipeline, as the host's client lists it (`listPipelineJobs`). */
  name(plan: DeployPlan): string;
  /**
   * The instance's first version that says which run it started and how that run's jobs ended;
   * absent where every version does.
   */
  since?: string;
}

/** The first pipeline that looks at the app's hold before it writes anything to the server. */
export interface HoldCheckFacts {
  template: TemplateId;
  /** What the file's marker says from then on (`../markers`). */
  revision: number;
}

/** The pipeline OpsCrew writes for one Git host. */
export interface GitHostPipeline extends GitHostFacts {
  /** The deploy pipeline and every repository script it runs. */
  render(
    plan: DeployPlan,
    ctx: RuntimeContext,
    github: GitHubRenderers,
  ): [RenderedFile, ...RenderedFile[]];
  /**
   * The app's image as the pipeline pushes it, without a tag or digest, from the plan alone: origin's
   * instance isn't known here, so prefer the platform's `containerImage` where it is.
   */
  image(plan: Pick<DeployPlan, "app" | "cicd">, repository?: ImageRepository): string;
  /** The deployment environment of an app's environment; where the platform has none, its name. */
  environmentName(plan: DeployPlan): string;
  /**
   * Where the platform keeps the deploy secrets of an app's environment, when that isn't its
   * {@link environmentName}: the scope of the environments its jobs make by themselves.
   */
  secretsScope?(plan: DeployPlan): string;
  /**
   * What a Forgejo or Gitea instance's run record (`GET /api/v1/repos/{owner}/{repo}/actions/runs/{id}`,
   * where the id is `GITHUB_RUN_ID`) holds of a run, as jq reads it: the event, the repository,
   * the commit and the ref's branch. Absent elsewhere.
   */
  forgeRunRecord?: ForgeRunRecord;
  /**
   * The one pipeline file the platform runs, without a deploy in it, which then only includes the
   * other apps' and environments' files: what stays of it where the user releases the first app's
   * prod. Absent where every environment's file runs by itself.
   */
  rootFile?(): RenderedFile;
  /** The deploy job; absent where a run that skipped a job is no success. */
  deployJob?: DeployJobFacts;
  /** The jobs that use a preview environment's key, by their names; absent without previews there. */
  previewJobs?(plan: DeployPlan): readonly string[];
  /**
   * Since when a deploy stops at the app's hold (`HOLD_FILE`) before it writes the app's new settings
   * to the server; an earlier pipeline leaves them there for the version that runs (#775). Absent
   * where every pipeline with a marker stops first.
   */
  checksHoldSince?: HoldCheckFacts;
}

/** `<owner>/<repo>`, with a placeholder for what isn't known. */
const slug = ({ owner = "<owner>", repo = "<repo>" }: ImageRepository = {}) => `${owner}/${repo}`;

const inGhcr: GitHostPipeline["image"] = (plan, repository) =>
  ghcrImageFor(slug(repository), plan.app.key);

const keySuffix = ({ app }: Pick<DeployPlan, "app">) =>
  app.key === undefined ? "" : `/${app.key}`;

const defaultHost = ({ cicd }: Pick<DeployPlan, "cicd">) =>
  gitPlatformByCicdProvider(cicd.provider).defaultHost;

/** Forgejo's and Gitea's workflow: GitHub's, adapted to the instance the repository is on. */
const FORGE: Omit<GitHostPipeline, keyof GitHostFacts | "forgeRunRecord" | "deployJob"> = {
  render: (plan, ctx, github) => [renderForgejoOrGiteaWorkflow(plan, ctx, github.inline)],
  image: (plan, repository) => {
    const host = normalizeHost(plan.cicd.registryHost ?? plan.cicd.host, defaultHost(plan));
    return `${host}/${slug(repository)}${keySuffix(plan)}`.toLowerCase();
  },
  environmentName: (plan) => gitlabEnvironmentName(plan),
};

/** The pipeline of each Git host, by `cicd.provider`. */
export const PIPELINES: Readonly<Record<CicdProvider, GitHostPipeline>> = {
  "github-actions": {
    ...PIPELINE_FACTS["github-actions"],
    render: (plan, ctx, github) => github.deploy(plan, ctx),
    image: inGhcr,
    environmentName: (plan) => gitlabEnvironmentName(plan),
  },
  "gitlab-ci": {
    ...PIPELINE_FACTS["gitlab-ci"],
    deployJob: { name: (plan) => gitlabJobId(plan, "deploy") },
    previewJobs: (plan) => ["preview_up", "preview_down"].map((id) => gitlabJobId(plan, id)),
    checksHoldSince: { template: "gitlab-deploy", revision: 29 },
    render: (plan, ctx) => [renderGitLabPipeline(plan, ctx)],
    rootFile: renderGitLabRoot,
    image: (plan, repository) => {
      // A self-managed instance's registry, as the platform's `containerImage` names it.
      const instance = normalizeHost(plan.cicd.host, defaultHost(plan)).replace(/:\d+$/, "");
      const host = (plan.cicd.registryHost?.trim() || `registry.${instance}`)
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
      return `${host}/${slug(repository)}${keySuffix(plan)}`.toLowerCase();
    },
    environmentName: (plan) => gitlabEnvironmentName(plan),
    secretsScope: (plan) => gitlabSecretsScope(plan),
  },
  "forgejo-actions": {
    ...PIPELINE_FACTS["forgejo-actions"],
    ...FORGE,
    // A started run's id is in the API since 11.0 (`return_run_info`), and its jobs since 16.0:
    // https://codeberg.org/forgejo/forgejo/src/tag/v16.0.0/templates/swagger/v1_json.tmpl
    deployJob: { name: deployJobName, since: "16.0.0" },
    // Forgejo's `event` is empty for a run started by hand, so its `trigger_event` counts, and
    // the ref is in the event's own payload.
    forgeRunRecord: {
      name: "Forgejo",
      since: "12.0",
      fields:
        '.trigger_event, .repository.full_name, .commit_sha, (.event_payload | fromjson | .ref // "" | if startswith("refs/heads/") then .[11:] else "(no branch)" end)',
    },
  },
  "gitea-actions": {
    ...PIPELINE_FACTS["gitea-actions"],
    ...FORGE,
    // The jobs are in the API since 1.25, and a started run's id since 1.26 (`return_run_details`):
    // https://github.com/go-gitea/gitea/blob/v1.26.0/templates/swagger/v1_json.tmpl
    deployJob: { name: deployJobName, since: "1.26.0" },
    // Gitea leaves `head_branch` out for a tag; Gitea 1.25 and 1.26 say `push` for a scheduled run.
    forgeRunRecord: {
      name: "Gitea",
      since: "1.25",
      fields: '.event, .repository.full_name, .head_sha, (.head_branch // "(no branch)")',
    },
  },
  "azure-pipelines": {
    ...PIPELINE_FACTS["azure-pipelines"],
    checksHoldSince: { template: "azure-pipelines-deploy", revision: 30 },
    render: (plan, ctx) => [renderAzurePipeline(plan, ctx)],
    image: (plan, repository) =>
      plan.cicd.registryHost
        ? azureImageBase(plan, repository?.repo ?? plan.app.name)
        : inGhcr(plan, repository),
    environmentName: (plan) => gitlabEnvironmentName(plan),
  },
  "bitbucket-pipelines": {
    ...PIPELINE_FACTS["bitbucket-pipelines"],
    checksHoldSince: { template: "bitbucket-deploy", revision: 29 },
    deployJob: { name: bitbucketDeployStep },
    render: (plan, ctx) => [renderBitbucketPipeline(plan, ctx)],
    image: (plan, repository) => {
      if (plan.cicd.registry !== "bitbucket-packages" && plan.cicd.registryHost === undefined) {
        return inGhcr(plan, repository);
      }
      const { owner = "<owner>", repo = "<repo>" } = repository ?? {};
      return bitbucketImageBase(plan, { github: { owner, repo } });
    },
    // Never an environment the user made.
    environmentName: (plan) => bitbucketEnvironmentName(plan),
  },
};
