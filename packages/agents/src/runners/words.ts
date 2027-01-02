/** How the runners name an environment in GitHub, on this computer and in their messages. */

import { resolveProjectPaths, toPosixRelative } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { runnerLabel } from "@opscrew/iac-templates";
import {
  DEFAULT_CICD_PROVIDER,
  type DeployPlan,
  onGitHub,
  secretsOnServer,
} from "@opscrew/plan-schema";
import { commandFlags } from "../environments/choice";

/** `<app>-<env>` (`shop-prod`, `shop-staging`): the runner's label without `opscrew-`. */
export function runnerSuffix(plan: DeployPlan): string {
  return runnerLabel(plan).slice("opscrew-".length);
}

/**
 * The plan's file in the repository: `opscrew/plan.yaml`, or the named environment's, a further
 * app's in its own folder (`opscrew/apps/<key>/…`).
 */
export function planFile(plan: Pick<DeployPlan, "app" | "environment">): string {
  // Only the layout is needed, so any root does: the path is shown relative to it.
  const paths = resolveProjectPaths(".", {
    env: {},
    app: plan.app.key,
    environment: plan.environment?.name,
  });
  return toPosixRelative(paths.root, paths.files.plan);
}

/**
 * ` --env <name>` for a named environment's commands, "" for prod: for text made where the app's
 * environments are not read (drift's and verify's sync renderers). Prefer {@link planWhere}, which
 * also names `--env prod` beside other environments.
 */
export function namedEnvironmentFlag(plan: Pick<DeployPlan, "environment">): string {
  const name = plan.environment?.name;
  return name === undefined ? "" : ` --env ${name}`;
}

/**
 * The plan's file in the repository, and the flags of the commands of its app's environment
 * (`commandFlags`): a further app's ` --app <key>`, then ` --env <name>` while the app has several
 * environments (prod's included); "" for the first app alone with prod alone.
 */
export async function planWhere(
  root: string,
  plan: DeployPlan,
): Promise<{ file: string; flag: string }> {
  return {
    file: planFile(plan),
    flag: await commandFlags(root, plan.environment?.name ?? "prod", plan.app.key),
  };
}

/** Whose machines run a pipeline, and build its image, unless the plan names the user's own. */
export function hostedMachines(provider: DeployPlan["cicd"]["provider"] | undefined): string {
  const platform = gitPlatformByCicdProvider(provider ?? DEFAULT_CICD_PROVIDER);
  return platform.machines ?? `${platform.displayName}'s machines`;
}

/**
 * Where the plan's pipeline runs without a runner of OpsCrew's: the user's agent pool
 * (`cicd.pool`) or runner (`cicd.runnerLabels`), else the Git host's machines.
 */
export function pipelinePlace(cicd: PipelineMachines | undefined): string {
  if (cicd?.pool !== undefined) return `your agent pool ${cicd.pool}`;
  if (cicd?.runnerLabels !== undefined) return `your runner (${cicd.runnerLabels.join(", ")})`;
  return hostedMachines(cicd?.provider);
}

/** Who builds the image in the pipeline: `GitHub's machines build its image`. */
export function pipelineBuilds(cicd: PipelineMachines): string {
  const own = cicd.pool !== undefined || cicd.runnerLabels !== undefined;
  return `${pipelinePlace(cicd)} build${own ? "s" : ""} its image`;
}

/** The registry the plan's pipeline pushes the app's image to, in words. */
export function imageRegistry(cicd: Pick<DeployPlan["cicd"], "registry">): string {
  return REGISTRY_NAMES[cicd.registry];
}

const REGISTRY_NAMES: Record<DeployPlan["cicd"]["registry"], string> = {
  ghcr: "GitHub Container Registry",
  "gitlab-registry": "GitLab's container registry",
  "forgejo-registry": "Forgejo's container registry",
  "gitea-registry": "Gitea's container registry",
  acr: "Azure Container Registry",
  "docker-hub": "Docker Hub",
  "bitbucket-packages": "Bitbucket Packages",
};

/** Where the plan's deploy secrets are stored, in words: `GitHub Actions`, `Bitbucket`. */
export function secretsPlace(cicd: Pick<DeployPlan["cicd"], "provider">): string {
  return onGitHub(cicd) ? "GitHub Actions" : gitPlatformByCicdProvider(cicd.provider).displayName;
}

/** Where the plan's deploy secrets are kept, in words: `in GitHub Actions`, `on the app's own server`. */
export function secretsKept(plan: {
  readonly cicd: Pick<DeployPlan["cicd"], "provider">;
  readonly environment?: DeployPlan["environment"];
}): string {
  return secretsOnServer(plan) ? "on the app's own server" : `in ${secretsPlace(plan.cicd)}`;
}

/** The fields of `cicd` that say whose machines a pipeline runs on. */
export type PipelineMachines = Pick<DeployPlan["cicd"], "provider" | "pool" | "runnerLabels">;

/**
 * Where an environment's deploy job runs, in words: `GitHub's machines` (or another Git host's, or
 * the user's own there, {@link pipelinePlace}), `a runner on the server`, `a runner on this
 * computer` or `the runner machine home` (`machine` names it).
 */
export function deployJobPlace(
  runner: NonNullable<DeployPlan["environment"]>["runner"],
  machine: string | undefined,
  cicd?: PipelineMachines,
): string {
  if (runner === "host") return `the runner machine ${machine}`;
  if (runner === "github") return pipelinePlace(cicd);
  if (runner === "none") return "your own computer, with `opscrew release`";
  return `a runner on ${runner === "server" ? "the server" : "this computer"}`;
}
