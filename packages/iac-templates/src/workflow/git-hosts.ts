/**
 * What the pipeline OpsCrew writes for each Git host is like, by `cicd.provider` (feature 119): its
 * renderer, the image it pushes, where its values are kept. What a plan may say there is in
 * `@opscrew/plan-schema` (`CICD_HOSTS`), and what the platform itself does in its package
 * (`@opscrew/git-platforms`).
 */
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { type CicdProvider, type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { RuntimeContext } from "../runtime";
import type { RenderedFile } from "../types";
import { azureImageBase, renderAzurePipeline } from "./azure-pipelines";
import {
  bitbucketEnvironmentName,
  bitbucketImageBase,
  renderBitbucketPipeline,
} from "./bitbucket-pipelines";
import { normalizeHost, renderForgejoOrGiteaWorkflow } from "./forgejo-gitea";
import { type GitHostFacts, PIPELINE_FACTS } from "./git-host-facts";
import { gitlabEnvironmentName, renderGitLabPipeline } from "./gitlab";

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
const FORGE: Omit<GitHostPipeline, keyof GitHostFacts> = {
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
    render: (plan, ctx) => [renderGitLabPipeline(plan, ctx)],
    image: (plan, repository) => {
      // A self-managed instance's registry, as the platform's `containerImage` names it.
      const instance = normalizeHost(plan.cicd.host, defaultHost(plan)).replace(/:\d+$/, "");
      const host = (plan.cicd.registryHost?.trim() || `registry.${instance}`)
        .replace(/^https?:\/\//i, "")
        .replace(/\/+$/, "");
      return `${host}/${slug(repository)}${keySuffix(plan)}`.toLowerCase();
    },
    environmentName: (plan) => gitlabEnvironmentName(plan),
  },
  "forgejo-actions": { ...PIPELINE_FACTS["forgejo-actions"], ...FORGE },
  "gitea-actions": { ...PIPELINE_FACTS["gitea-actions"], ...FORGE },
  "azure-pipelines": {
    ...PIPELINE_FACTS["azure-pipelines"],
    render: (plan, ctx) => [renderAzurePipeline(plan, ctx)],
    image: (plan, repository) =>
      plan.cicd.registryHost
        ? azureImageBase(plan, repository?.repo ?? plan.app.name)
        : inGhcr(plan, repository),
    environmentName: (plan) => gitlabEnvironmentName(plan),
  },
  "bitbucket-pipelines": {
    ...PIPELINE_FACTS["bitbucket-pipelines"],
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
