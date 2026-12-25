import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  GitPlatformClient,
  GitPlatformConnector,
  GitPlatformDefinition,
  GitPlatformRemote,
} from "@opscrew/contracts";
import { listText, OpsCrewError, type ProjectPaths, resolveProjectPaths } from "@opscrew/core";
import {
  detectGitPlatform,
  GIT_PLATFORMS,
  gitPlatformByCicdProvider,
  gitPlatformPlanning,
} from "@opscrew/git-platforms";
import { forgeHosts, onForge } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  ghcrImageFor,
  isCloudProvider,
  readOptionalArtifact,
  workflowPathFor,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { planFile } from "../runners/words";
import { gitClient, githubCoordinates } from "./github";
import { hasDeployment } from "./server-address";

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
 * Stops (`PHASE_PRECONDITION`) where the platform runs only the pipeline file of the first app's
 * prod, which includes every other one (GitLab), and `paths` belong to another app or environment
 * while that prod has no such pipeline: nothing would ever run theirs (#594). Returns what to say
 * instead once this one is `deployed` from that platform, whose repository may still have the file,
 * and what to say while that prod's plan shows no deploy yet or the file isn't in the checkout.
 * `nothing` says what the caller left alone.
 */
export async function requireRootPipeline(
  paths: Pick<ProjectPaths, "root" | "app" | "environment">,
  { provider, deployed }: { provider: DeployPlan["cicd"]["provider"]; deployed: boolean },
  nothing: "Nothing was written." | "Nothing was changed.",
): Promise<string | undefined> {
  const platform = gitPlatformByCicdProvider(provider);
  if (gitPlatformPlanning(platform).rootPipeline !== true) return undefined;
  if (paths.app === undefined && paths.environment === "prod") return undefined;
  const { files } = resolveProjectPaths(paths.root, { env: {} });
  const prod = await readOptionalArtifact("plan", files.plan);
  const at = prod?.target.provider;
  const onServer =
    prod === undefined ||
    (prod.mailServer === undefined && at !== undefined && (at === "own" || isCloudProvider(at)));
  const { displayName } = platform;
  const whose = paths.app === undefined ? "prod" : "the first app's prod";
  const file = workflowPathFor(undefined, undefined, provider);
  if (onServer && prod?.cicd.provider === provider) {
    // A prod that moved here keeps the date of its first deploy from the host before.
    const missing = !existsSync(join(paths.root, file));
    if (prod.deployment.firstDeployAt !== undefined && !missing) return undefined;
    const shown =
      prod.deployment.firstDeployAt === undefined
        ? `${whose}'s plan shows no deploy yet`
        : `${file} isn't in this checkout`;
    return `This pipeline starts only after ${whose}'s merge request is merged: ${shown}, and ${displayName} runs this one through its pipeline.`;
  }
  const why = `${displayName} runs only ${file}, the pipeline of ${whose}, which includes this one's`;
  const design = `opscrew design${await appFlag(paths.root, undefined)} --env prod`;
  const goesOn = `This one is deployed, so pushes deploy it only while ${file} in the repository still includes its pipeline.`;
  if (!onServer) {
    const without = `${why}, and ${whose} ${at === "localhost" ? "is on this computer" : "isn't deployed to a server"}, without a pipeline.`;
    if (deployed) return `${without} ${goesOn}`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${without} So this isn't possible yet. ${nothing}`,
      {
        hint: `Once ${whose} is on a cloud server or a server you already have, run the command again.`,
      },
    );
  }
  const elsewhere =
    prod === undefined
      ? `${why}, and ${whose} isn't designed yet.`
      : `${why}, and ${whose}'s plan is for ${gitPlatformByCicdProvider(prod.cicd.provider).displayName}.`;
  const step = `\`${design}${prod === undefined ? "" : ` --set cicd.provider=${provider}`}\``;
  if (deployed) return `${elsewhere} ${goesOn} To change that, run ${step}.`;
  throw new OpsCrewError("PHASE_PRECONDITION", `${elsewhere} ${nothing}`, {
    hint: `Run ${step} first, then run the command again.`,
  });
}

/**
 * Why an environment can't be promoted from `source` on `provider`'s host, whose pipelines build
 * each environment's image from its own branch (GitLab, Azure DevOps, Bitbucket); `undefined` where
 * a promotion works.
 */
export function promotesNothing(
  provider: GitPlatformDefinition["cicdProvider"],
  environment: string,
  source: string,
): string | undefined {
  const platform = gitPlatformByCicdProvider(provider);
  if (gitPlatformPlanning(platform).promotesNothing !== true) return undefined;
  return `OpsCrew's ${platform.displayName} pipeline promotes no image: each push to ${environment}'s branch would deploy it, not only the versions ${source} ran.`;
}

/**
 * Stops (`PHASE_PRECONDITION`) for a `plan` that says its environment is promoted where nothing is
 * ({@link promotesNothing}); once it is deployed, returns what to say instead. `nothing` as for
 * {@link requireRootPipeline}.
 */
export async function requirePromotes(
  paths: Pick<ProjectPaths, "root" | "app" | "environment">,
  plan: Pick<DeployPlan, "cicd" | "environment" | "deployment">,
  nothing: "Nothing was written." | "Nothing was changed.",
): Promise<string | undefined> {
  const from = plan.environment?.deploySource;
  if (from?.from !== "promote") return undefined;
  const name = paths.environment;
  const why = promotesNothing(plan.cicd.provider, name, from.source);
  if (why === undefined) return undefined;
  const set = `opscrew env set ${name}${await appFlag(paths.root, paths.app)} --from main --branch <branch>`;
  if (hasDeployment(plan)) {
    const { displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
    return `Every push to ${plan.cicd.branch} builds and deploys ${name}, although its plan says it only gets the versions ${from.source} ran: OpsCrew's ${displayName} pipeline promotes no image. To give it a branch of its own, run \`${set}\`, then \`opscrew provision${await commandFlags(paths.root, name, paths.app)}\`.`;
  }
  throw new OpsCrewError("PHASE_PRECONDITION", `${why} ${nothing}`, {
    hint: `Give it a branch of its own, which deploys it on each push: run \`${set}\`, then run the command again.`,
  });
}

/**
 * Stops (`PHASE_PRECONDITION`) when the environment is promoted from `source`, whose plan is for
 * another Git host than `provider` (#594): the image it would run is in that host's registry. Not
 * where the pipeline builds each environment's image itself.
 */
export async function requireSourceOnHost(
  paths: Pick<ProjectPaths, "root" | "app" | "environment">,
  source: { name: string; plan: Pick<DeployPlan, "cicd" | "target"> },
  provider: DeployPlan["cicd"]["provider"],
  nothing: "Nothing was written." | "Nothing was changed.",
): Promise<void> {
  const platform = gitPlatformByCicdProvider(provider);
  if (source.plan.cicd.provider === provider) return;
  if (gitPlatformPlanning(platform).promotesNothing === true) return;
  if (source.plan.target.provider === "localhost") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ${paths.environment} environment runs the image ${source.name} runs, and ${source.name} is on this computer, which builds its own: ${platform.displayName}'s registry doesn't have it. ${nothing}`,
      {
        hint: `Have ${paths.environment} built from main instead: \`--from main\` with \`opscrew env add\`, or \`opscrew env set ${paths.environment}${await appFlag(paths.root, paths.app)} --from main\` once it is there.`,
      },
    );
  }
  const other = gitPlatformByCicdProvider(source.plan.cicd.provider).displayName;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The ${paths.environment} environment runs the image ${source.name} runs, and ${source.name}'s plan is for ${other}, while this one is for ${platform.displayName}, whose registry doesn't have that image. ${nothing}`,
    {
      hint: `Run \`opscrew design${await appFlag(paths.root, paths.app)} --env ${source.name} --set cicd.provider=${provider}\` first, then run the command again. Once ${source.name} is deployed from ${platform.displayName}, its image is there.`,
    },
  );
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
