import type {
  GitPlatformClient,
  GitPlatformConnector,
  GitPlatformDefinition,
  GitPlatformRemote,
} from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import {
  detectGitPlatform,
  GIT_PLATFORMS,
  gitPlatformByCicdProvider,
} from "@opscrew/git-platforms";
import { forgeHosts, onForge } from "@opscrew/iac-templates";
import { type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { planFile } from "../runners/words";
import { gitClient, githubCoordinates } from "./github";

type GitPlatformDeps = Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">;

/** A resolved git platform, its remote coordinates, and authenticated client. */
export interface GitPlatformTarget {
  platform: GitPlatformDefinition;
  remote: GitPlatformRemote;
  client: GitPlatformClient;
}

/**
 * Detects the git platform and remote coordinates from the repository's `origin` remote.
 * Returns `undefined` when `origin` is absent or not a recognised git platform.
 */
export async function detectProjectGitPlatform(
  deps: GitPlatformDeps,
  git?: string,
): Promise<{ platform: GitPlatformDefinition; remote: GitPlatformRemote } | undefined> {
  const client = gitClient(deps, git);
  const remoteUrl = await client.remoteUrl("origin");
  if (!remoteUrl) return undefined;
  return detectGitPlatform(remoteUrl, deps.env);
}

/**
 * Like {@link detectProjectGitPlatform}, stopping with a plain `PHASE_PRECONDITION` when no
 * supported git platform remote named `origin` exists.
 */
export async function requireGitPlatformRemote(
  deps: GitPlatformDeps,
  git?: string,
): Promise<{ platform: GitPlatformDefinition; remote: GitPlatformRemote }> {
  const detected = await detectProjectGitPlatform(deps, git);
  if (detected !== undefined) return detected;
  const names = listText(GIT_PLATFORMS.map((p) => p.displayName));
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `This repository has no ${names} remote named origin, so there is nowhere to build and deploy from.`,
    {
      hint: GIT_PLATFORMS.map((p) => p.texts.remoteFixHint).join(" "),
    },
  );
}

/** `owner` and `repo` of `plan`'s repository, from the `origin` remote on the plan's platform. */
export async function repositoryOf(
  deps: GitPlatformDeps,
  plan: Pick<DeployPlan, "cicd">,
): Promise<{ owner: string; repo: string }> {
  if (plan.cicd.provider === "github-actions") return githubCoordinates(gitClient(deps), deps.env);
  const { remote } = await requireGitPlatformRemote(deps);
  return { owner: remote.owner, repo: remote.repo };
}

/** The app's image, without a tag or digest, as the pipeline on `plan`'s Git host pushes it. */
export async function appImageName(deps: GitPlatformDeps, plan: DeployPlan): Promise<string> {
  if (plan.cicd.provider === "github-actions") {
    const { owner, repo } = await githubCoordinates(gitClient(deps), deps.env);
    return ghcrImageFor(`${owner}/${repo}`, plan.app.key);
  }
  const { platform, remote } = await requirePlanRemote(deps, plan);
  // The instance as the plan names it: an SSH remote doesn't give the port of its registry.
  const registryHost = onForge(plan) ? forgeHosts(plan).registryHost : plan.cicd.registryHost;
  return platform.containerImage(remote, plan.app.key, registryHost);
}

/** Whether `remote` is on `host`, whose https port an SSH address doesn't give. */
const isOn = (remote: Pick<GitPlatformRemote, "host">, host: string) =>
  remote.host === host || remote.host === host.replace(/:\d+$/, "");

/**
 * Stops (`PHASE_PRECONDITION`, before any change) when a Forgejo or Gitea plan's workflow would use
 * another instance (`cicd.host`, or without it the platform's public one) than the one `remote` is
 * on, naming the value to set. The other platforms' pipelines take the host from their own run.
 */
function requireInstanceHost(
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
  remote: Pick<GitPlatformRemote, "host">,
): void {
  if (!onForge(plan)) return;
  const { host } = forgeHosts(plan);
  if (isOn(remote, host)) return;
  const names =
    plan.cicd.host === undefined
      ? `${planFile(plan)} has no cicd.host, so its workflow would use ${host}`
      : `cicd.host in ${planFile(plan)} is ${host}`;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The repository's origin is on ${remote.host}, but ${names}. Nothing was changed.`,
    { hint: `Set cicd.host to ${remote.host} in ${planFile(plan)}, then run the command again.` },
  );
}

/** The one step that moves a plan to the Git host origin is on, `platform`. */
export function followOriginStep(platform: GitPlatformDefinition, flags: string): string {
  return `If the project deploys from ${platform.displayName} now, run \`opscrew design${flags} --set cicd.provider=${platform.cicdProvider}\` once: it changes the plan to ${platform.displayName} and keeps the rest.`;
}

/** Stops (`PHASE_PRECONDITION`) when `platform`, which origin is on, isn't the plan's. */
async function requireSamePlatform(
  deps: GitPlatformDeps,
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
  { platform, remote }: { platform: GitPlatformDefinition; remote: GitPlatformRemote },
): Promise<void> {
  const expected = gitPlatformByCicdProvider(plan.cicd.provider);
  if (platform.id === expected.id) return;
  const flags = await commandFlags(deps.paths.root, plan.environment?.name ?? "prod", plan.app.key);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan targets ${expected.displayName} (${plan.cicd.provider}), but origin points to ${platform.displayName} (${remote.host}/${remote.fullPath}).`,
    { hint: `${followOriginStep(platform, flags)} Otherwise: ${expected.texts.remoteFixHint}` },
  );
}

/**
 * Stops provision before it reads a credential when origin is on a known platform other than the
 * plan's (#594). An origin nobody knows, or none, is the later checks' to refuse.
 */
export async function requireOriginsPlatform(
  deps: GitPlatformDeps,
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
): Promise<void> {
  const detected = await detectProjectGitPlatform(deps);
  if (detected !== undefined) await requireSamePlatform(deps, plan, detected);
}

/**
 * The platform and the `origin` remote of `plan`'s repository. Stops (`PHASE_PRECONDITION`, before
 * any change) when origin is on another platform than the plan's, then when it is on another
 * Forgejo or Gitea instance ({@link requireInstanceHost}).
 */
export async function requirePlanRemote(
  deps: GitPlatformDeps,
  plan: Pick<DeployPlan, "app" | "environment" | "cicd">,
): Promise<{ platform: GitPlatformDefinition; remote: GitPlatformRemote }> {
  const { platform, remote } = await requireGitPlatformRemote(deps);
  await requireSamePlatform(deps, plan, { platform, remote });
  requireInstanceHost(plan, remote);
  return { platform, remote };
}

/**
 * `plan` with `cicd.host` set to the Forgejo or Gitea instance the `origin` remote is on, when that
 * isn't the platform's public one and the plan names none; otherwise `plan` as it is.
 */
export async function withInstanceHost(
  deps: GitPlatformDeps,
  plan: DeployPlan,
): Promise<DeployPlan> {
  if (!onForge(plan) || plan.cicd.host !== undefined) return plan;
  const detected = await detectProjectGitPlatform(deps).catch(() => undefined);
  if (
    detected === undefined ||
    detected.platform.cicdProvider !== plan.cicd.provider ||
    isOn(detected.remote, forgeHosts(plan).host)
  ) {
    return plan;
  }
  return { ...plan, cicd: { ...plan.cicd, host: detected.remote.host } };
}

/**
 * The warnings of a plan for a repository that isn't on GitHub, for the settings OpsCrew does
 * nothing about there: signing and deploy tags. Forgejo's and Gitea's plans can't have them on.
 */
export function gitHubOnlySettingWarnings(
  plan: Pick<DeployPlan, "app" | "environment" | "cicd" | "supplyChain">,
): string[] {
  const { provider, deployTags } = plan.cicd;
  if (provider === "github-actions") return [];
  const { displayName } = gitPlatformByCicdProvider(provider);
  const file = planFile(plan);
  return [
    ...(plan.supplyChain.sign
      ? [
          `Images are NOT signed, although supplyChain.sign is true in ${file}: OpsCrew signs images only for a repository on GitHub so far, and this one is on ${displayName}. Set supplyChain.sign to false to turn this message off.`,
        ]
      : []),
    ...(deployTags.enabled
      ? [
          `Deploys are not tagged, although cicd.deployTags.enabled is true in ${file}: OpsCrew tags deploys only for a repository on GitHub so far, and this one is on ${displayName}. Set cicd.deployTags.enabled to false to turn this message off.`,
        ]
      : []),
  ];
}

/**
 * The name of the platform the project deploys from when that isn't GitHub: the plan's, else the
 * `origin` remote's. `undefined` on GitHub, and while neither says.
 */
export async function platformBesideGitHub(
  deps: GitPlatformDeps,
  plan: Pick<DeployPlan, "cicd"> | undefined,
): Promise<string | undefined> {
  if (plan !== undefined && plan.cicd.provider !== "github-actions") {
    return gitPlatformByCicdProvider(plan.cicd.provider).displayName;
  }
  const detected = await detectProjectGitPlatform(deps).catch(() => undefined);
  return detected === undefined || detected.platform.cicdProvider === "github-actions"
    ? undefined
    : detected.platform.displayName;
}

/**
 * Builds the platform connector for `platform` (resolving its API token from `deps.env` or the
 * platform CLI, for that host only; the connector registers it with `deps.redactor`), for `remote`
 * when known (Azure DevOps checks its token in the remote's organisation).
 */
export async function gitPlatformConnectorFor(
  deps: Pick<PhaseDeps, "env" | "runner" | "redactor" | "fetch" | "version">,
  platform: GitPlatformDefinition,
  host?: string,
  remote?: GitPlatformRemote,
): Promise<GitPlatformConnector> {
  const token = await platform.resolveToken(deps.env, deps.runner, host ?? remote?.host);
  return platform.createConnector({
    token,
    ...(host !== undefined ? { host } : {}),
    ...(remote !== undefined ? { remote } : {}),
    fetch: deps.fetch,
    redactor: deps.redactor,
    version: deps.version,
  });
}
