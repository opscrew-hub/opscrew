/**
 * The project's repository for its self-hosted runners, on GitHub (`github.ts`) or on another Git
 * platform (`platform.ts`), and what both do with it: the checks before a change, the busy check,
 * and the deletion of a registration. GitHub's side is as it was before the others came.
 */
import { parseGitHubRepo } from "@opscrew/connector-github";
import type { GitPlatformClient, PhaseName } from "@opscrew/contracts";
import { JoinRepositorySchema, OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { type DeployPlan, onGitHub } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { gitClient, githubCoordinates } from "../shared";
import { decryptedFilesOf, decryptedFilesSetting } from "../shared/encrypted-files";
import * as github from "./github";
import {
  checkPlatformRepository,
  deletePlatformRegistrations,
  type PlatformPlace,
  type PlatformRepository,
  platformPlace,
  platformRepository,
  platformRepositoryUrl,
  requireIdlePlatformRunners,
} from "./platform";

/** The project's repository and the client that reaches it. */
export type RunnerRepository = github.RunnerRepository | PlatformRepository;

/** The project's repository as `origin` names it: no client, so no token is read. */
export type RunnerPlace = Pick<github.RunnerRepository, "owner" | "repo"> | PlatformPlace;

/** The clients tests replace; by default each is made from the user's token. */
export interface RunnerRepositoryServices {
  runnerGitHub?: github.RunnerGitHubApi | undefined;
  gitPlatform?: GitPlatformClient | null | undefined;
}

/** What reads `origin`. */
type OriginDeps = Parameters<typeof platformPlace>[0];

/** True for a repository on a Git platform other than GitHub. */
export function isPlatform<T extends RunnerPlace>(place: T): place is Extract<T, PlatformPlace> {
  return "remote" in place;
}

/**
 * The project's repository, from its `origin` remote.
 * @throws OpsCrewError `PHASE_PRECONDITION` without a remote OpsCrew knows.
 */
export async function runnerPlace(deps: OriginDeps): Promise<RunnerPlace> {
  return (await knownPlace(deps)) ?? (await githubCoordinates(gitClient(deps), deps.env));
}

/** {@link runnerPlace}, or `undefined` without a remote OpsCrew knows. */
export async function knownPlace(deps: OriginDeps): Promise<RunnerPlace | undefined> {
  const origin = (await gitClient(deps).remoteUrl("origin")) ?? "";
  return parseGitHubRepo(origin) ?? (await platformPlace(deps));
}

/**
 * The project's repository with `services`' client, or that of the user's token (registered with
 * the redactor).
 * @throws OpsCrewError without a remote OpsCrew knows or a token.
 */
export async function runnerRepository(
  deps: PhaseDeps,
  services: RunnerRepositoryServices,
): Promise<RunnerRepository> {
  const place = await knownPlace(deps);
  return place !== undefined && isPlatform(place)
    ? platformRepository(deps, place, services.gitPlatform)
    : github.runnerRepository(deps, services.runnerGitHub);
}

/**
 * {@link runnerRepository}, read once and only when first needed (a runner's token or
 * registration), so a run that needs neither never asks for a token; `known` when given.
 */
export function lazyRepository(
  deps: PhaseDeps,
  services: RunnerRepositoryServices,
  known?: RunnerRepository,
): () => Promise<RunnerRepository> {
  let repository: Promise<RunnerRepository> | undefined;
  return () => {
    repository ??= known !== undefined ? Promise.resolve(known) : runnerRepository(deps, services);
    return repository;
  };
}

/** `https://<host>/<path>`, which a runner registers with. */
export function repositoryUrl(place: RunnerPlace): string {
  return isPlatform(place) ? platformRepositoryUrl(place) : github.repositoryUrl(place);
}

/**
 * The repository as a join request names it: `owner/repo` on GitHub, elsewhere its `https://`
 * address. The refusal doesn't repeat `origin`, which may hold a token.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a name no address may hold, before any change.
 */
export function repositoryName(place: RunnerPlace): string {
  const name = isPlatform(place) ? repositoryUrl(place) : `${place.owner}/${place.repo}`;
  if (JoinRepositorySchema.safeParse(name).success) return name;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "OpsCrew can't use the address of this repository's remote named origin: after the host it may hold only names of letters, digits, spaces, dots, dashes and underscores. Nothing was changed.",
    {
      hint: "Point origin at the repository's own address, with nothing after the repository's name (`git remote set-url origin https://<host>/<path>`), and run the command again. If a name in it has another character, rename that project or repository on the Git host first.",
    },
  );
}

/**
 * {@link repositoryUrl}, for what a server records or a plan names.
 * @throws OpsCrewError as {@link repositoryName}.
 */
export function checkedRepositoryUrl(place: RunnerPlace): string {
  repositoryName(place);
  return repositoryUrl(place);
}

/** The words that name the runner and its Git platform in texts. */
export interface RunnerWording {
  /** `GitHub`, `GitLab`. */
  name: string;
  /** `GitHub Actions runner`, `GitLab runner`. */
  runner: string;
  /** Where the user removes a runner by hand. */
  settings: string;
}

const GITHUB_WORDING: RunnerWording = {
  name: "GitHub",
  runner: "GitHub Actions runner",
  settings: "under the repository's Settings → Actions → Runners",
};

/** The words for another platform, by its name. */
function platformWording({ displayName: name }: { displayName: string }): RunnerWording {
  return { name, runner: `${name} runner`, settings: "in the repository's runner settings there" };
}

/** The words for `place`. */
export function runnerWording(place: RunnerPlace): RunnerWording {
  return isPlatform(place) ? platformWording(place.platform) : GITHUB_WORDING;
}

/** The words for `origin`'s platform; GitHub's without a remote OpsCrew knows. */
export async function originWording(deps: PhaseDeps): Promise<RunnerWording> {
  const place = await knownPlace(deps);
  return place === undefined ? GITHUB_WORDING : runnerWording(place);
}

/** {@link runnerWording} for the Git platform `plan`'s jobs run on (`cicd.provider`). */
export function plannedWording(plan: DeployPlan): RunnerWording {
  return onGitHub(plan.cicd)
    ? GITHUB_WORDING
    : platformWording(gitPlatformByCicdProvider(plan.cicd.provider));
}

const decrypts = (plan: DeployPlan) => ({
  files: decryptedFilesOf(plan),
  setting: decryptedFilesSetting(plan),
});

/**
 * Whether a self-hosted runner may serve the repository: on GitHub {@link github.checkRunnerRepository}
 * (a change to its settings may allow it); elsewhere it stops when one may not.
 */
export async function checkRunnerRepository(
  repository: RunnerRepository,
  plan: DeployPlan,
): Promise<{ settings?: github.GithubSettingsChange; refusal?: string }> {
  if (!isPlatform(repository)) {
    return github.checkRunnerRepository(repository, decrypts(plan));
  }
  await checkPlatformRepository(repository, plan);
  return {};
}

/** GitHub's `settings` after their own approval; no other platform has any. */
export async function applyRunnerSettings(
  deps: PhaseDeps,
  repository: RunnerRepository,
  check: { settings: github.GithubSettingsChange; refusal: string },
  run: { phase?: PhaseName; command: string; planOnly?: boolean },
): Promise<void> {
  if (!isPlatform(repository)) await github.applyRunnerSettings(deps, repository, check, run);
}

/** {@link checkRunnerRepository}, with GitHub's settings changed after their own approval. */
export async function allowRunnerOn(
  deps: PhaseDeps,
  repository: RunnerRepository,
  plan: DeployPlan,
  run: { phase?: PhaseName; command: string; planOnly?: boolean },
): Promise<void> {
  if (isPlatform(repository)) await checkPlatformRepository(repository, plan);
  else {
    await github.allowRunnerOn(deps, repository, { ...run, decrypts: decrypts(plan) });
  }
}

/**
 * Stops before any change while one of the environment's runners is running a job.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the busy runner.
 */
export async function requireIdleRunners(
  repository: RunnerRepository,
  plan: DeployPlan,
  command: string,
): Promise<void> {
  await (isPlatform(repository)
    ? requireIdlePlatformRunners(repository, plan, command)
    : github.requireIdleRunners(repository, plan, command));
}

/** Deletes the environment's runner registrations (with `name`, only that one); returns how many. */
export async function deleteRegistrations(
  deps: Pick<PhaseDeps, "audit">,
  repository: RunnerRepository,
  plan: DeployPlan,
  run: { phase?: PhaseName; name?: string; command?: string },
): Promise<number> {
  return isPlatform(repository)
    ? deletePlatformRegistrations(deps, repository, plan, run)
    : github.deleteRegistrations(deps, repository, plan, run);
}
