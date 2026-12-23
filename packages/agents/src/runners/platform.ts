/**
 * What the self-hosted runners need from the Git platforms other than GitHub (feature 102): the
 * repository, the checks before a runner is installed for it, and the runner's registration, made
 * and deleted through the platform's API. What differs per platform is its pinned runner
 * (`PLATFORM_RUNNERS`) and its client; nothing here branches on a platform's id.
 */
import type { ApplyOptions, DesiredPlatformRunner } from "@opscrew/connector-ssh-host";
import type { GitPlatformClient, GitPlatformRunnerInfo, PhaseName } from "@opscrew/contracts";
import { OpsCrewError, repositoryAddress } from "@opscrew/core";
import { PLATFORM_RUNNERS, type PlatformRunnerPin, runnerLabel } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import {
  detectProjectGitPlatform,
  type GitPlatformTarget,
  gitPlatformConnectorFor,
} from "../shared";
import { planFile, runnerSuffix } from "./words";

/** The project's repository on a Git platform other than GitHub, and the client that reaches it. */
export type PlatformRepository = GitPlatformTarget;

/** The project's repository on a Git platform other than GitHub, as `origin` names it. */
export type PlatformPlace = Pick<PlatformRepository, "platform" | "remote">;

/**
 * `origin`'s repository with `client`, or the client of the user's token for the platform.
 * @throws OpsCrewError `CREDENTIALS_MISSING` without a token.
 */
export async function platformRepository(
  deps: PhaseDeps,
  { platform, remote }: PlatformPlace,
  client?: GitPlatformClient | null,
): Promise<PlatformRepository> {
  const known =
    client === null
      ? undefined
      : (client ?? (await gitPlatformConnectorFor(deps, platform, remote.host, remote)).client);
  if (known !== undefined) return { platform, remote, client: known };
  throw new OpsCrewError(
    "CREDENTIALS_MISSING",
    `A self-hosted runner needs ${platform.displayName}'s runner API, and no ${platform.displayName} token was found: set ${platform.credentials.envVars.join(" or ")}.`,
    { hint: platform.texts.tokenFixHint },
  );
}

/** `origin` on a Git platform other than GitHub; `undefined` without one. */
export async function platformPlace(
  deps: Pick<PhaseDeps, "env" | "paths" | "redactor" | "runner">,
): Promise<PlatformPlace | undefined> {
  return detectProjectGitPlatform(deps);
}

/** The pinned runner OpsCrew installs for the platform. */
function pinOf(platform: PlatformPlace["platform"]): PlatformRunnerPin {
  const pin = Object.hasOwn(PLATFORM_RUNNERS, platform.id)
    ? PLATFORM_RUNNERS[platform.id]
    : undefined;
  if (pin !== undefined) return pin;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew installs no self-hosted runner for ${platform.displayName}. Nothing was changed.`,
    {
      hint: "Set environment.runner to github in the plan (the platform's own machines), then run the command again.",
    },
  );
}

/** The numbers a version starts with (`15.0.4+gitea-1.22.0`, `1.26.2`); undefined for any other. */
function versionOf(text: string): number[] | undefined {
  return /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim())?.slice(1).map(Number);
}

/** True when `version` is not a version, or one before `minimum`. */
function before(version: string, minimum: string): boolean {
  const [has, needs] = [versionOf(version), versionOf(minimum)];
  if (has === undefined || needs === undefined) return true;
  const at = needs.findIndex((part, i) => part !== has[i]);
  return at !== -1 && (has[at] ?? 0) < (needs[at] ?? 0);
}

/**
 * Stops while the repository is not private: whoever can read it could propose a change whose jobs
 * run on the runner. GitLab's "internal" is open to every account of the instance.
 */
async function requirePrivate({ platform, remote, client }: PlatformRepository): Promise<void> {
  const repo = await client.getRepo(remote);
  const visibility = repo.visibility ?? (repo.private ? "private" : "public");
  if (visibility === "private") return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${remote.fullPath} on ${platform.displayName} is ${visibility}, and OpsCrew installs a self-hosted runner only for a private repository: ${visibility === "internal" ? "anyone with an account there" : "anyone"} could propose a change whose jobs run on your server. No runner was installed.`,
    {
      hint: `Make the repository private in its settings on ${platform.displayName}, or set environment.runner to github in the plan (the platform's own machines), then run the command again.`,
    },
  );
}

/**
 * The checks before anything changes: a runner OpsCrew installs for this platform, a private
 * repository (FR-10215), an instance new enough for the pinned runner (FR-10219), and, where the
 * runner takes only protected branches' jobs, a deploy branch that is one.
 * @throws OpsCrewError `PHASE_PRECONDITION` for the first that fails.
 */
export async function checkPlatformRepository(
  repository: PlatformRepository,
  plan: DeployPlan,
): Promise<void> {
  const { platform, remote, client } = repository;
  const pin = pinOf(platform);
  await requirePrivate(repository);
  if (pin.minimumHost !== undefined) {
    const version = await client.hostVersion?.(remote);
    if (version === undefined || before(version, pin.minimumHost)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${remote.host} runs ${platform.displayName} ${version ?? "of an unknown version"}, and OpsCrew's runner needs ${pin.minimumHost} or newer. Nothing was changed.`,
        {
          hint: `Update ${platform.displayName} on ${remote.host}, or set environment.runner to github in ${planFile(plan)} (runners the instance already has), then run the command again.`,
        },
      );
    }
  }
  const { branch } = plan.cicd;
  const { branchProtected } = await client.environmentCapability(remote, { branch });
  if (branchProtected === false) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The branch ${branch} of ${remote.fullPath} is not protected on ${platform.displayName}, and OpsCrew's runner takes only protected branches' jobs, so its deploys would wait forever. Nothing was changed.`,
      {
        hint: `Protect ${branch} in the repository's settings on ${platform.displayName}, then run the command again.`,
      },
    );
  }
}

/** The runner the `platform-runner` step installs for `plan` on a server of `arch`. */
export function platformServerRunner(
  plan: DeployPlan,
  server: { arch: "amd64" | "arm64"; name: string },
  { platform, remote }: PlatformPlace,
): DesiredPlatformRunner {
  const asset = server.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const pin = pinOf(platform);
  return {
    platform: platform.id as DesiredPlatformRunner["platform"],
    label: runnerLabel(plan),
    name: server.name,
    repositoryUrl: platformRepositoryUrl({ remote }),
    instanceUrl: `https://${remote.host}`,
    version: pin.version,
    asset,
    ...pin.assets[asset],
    ...(pin.node !== undefined
      ? { node: { version: pin.node.version, ...pin.node.assets[asset] } }
      : {}),
  };
}

/** `https://<host>/<path>`, the repository a runner serves. */
export function platformRepositoryUrl({ remote }: Pick<PlatformPlace, "remote">): string {
  return repositoryAddress(remote.host, remote.fullPath);
}

/**
 * The environment's runners the platform lists for this repository: the one named `name`, or each
 * server's (`<8 hex>-<app>-<env>`), since GitLab's list has no tags.
 */
async function registrations(
  { client, remote }: PlatformRepository,
  plan: DeployPlan,
  name?: string,
): Promise<GitPlatformRunnerInfo[]> {
  const suffix = `-${runnerSuffix(plan)}`;
  return (await client.listRunners(remote)).filter((runner) =>
    name !== undefined
      ? runner.name === name
      : runner.name.endsWith(suffix) && /^[0-9a-f]{8}$/.test(runner.name.slice(0, -suffix.length)),
  );
}

/** The environment's runner as the platform lists it, an online one first. */
export async function platformRegistration(
  repository: PlatformRepository,
  plan: DeployPlan,
): Promise<GitPlatformRunnerInfo | undefined> {
  const found = await registrations(repository, plan);
  return found.find((runner) => runner.online) ?? found[0];
}

/**
 * `step` with the ids the platform lists for its name. The name alone isn't enough: a runner
 * registered again whose install then failed is listed, but the server still runs the old one.
 */
export async function withListing(
  repository: PlatformRepository,
  plan: DeployPlan,
  step: DesiredPlatformRunner,
): Promise<DesiredPlatformRunner> {
  const listed = await registrations(repository, plan, step.name);
  return { ...step, listedIds: listed.map((runner) => runner.id) };
}

/**
 * Stops before any change while one of the environment's runners runs a job: removing it would end
 * that job half way.
 */
export async function requireIdlePlatformRunners(
  repository: PlatformRepository,
  plan: DeployPlan,
  command: string,
): Promise<void> {
  const busy = (await registrations(repository, plan)).find((runner) => runner.busy);
  if (busy === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The self-hosted runner ${busy.name} is running a job. Nothing was changed.`,
    {
      hint: `Wait for the job to finish, or cancel it on ${repository.platform.displayName} (${platformRepositoryUrl(repository)}), then run \`${command}\` again.`,
    },
  );
}

/** Deletes `runners`, all from this repository's own list, each audited. */
async function deleteListed(
  deps: Pick<PhaseDeps, "audit">,
  { client, remote }: PlatformRepository,
  runners: readonly GitPlatformRunnerInfo[],
  phase?: PhaseName,
): Promise<number> {
  for (const runner of runners) {
    await client.deleteRunner(remote, runner.id);
    await deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: `delete the self-hosted runner ${runner.name}`,
      ...(phase !== undefined ? { phase } : {}),
      target: remote.fullPath,
      decision: "approved",
    });
  }
  return runners.length;
}

/** Deletes the environment's registrations (with `name`, only that one); returns how many. */
export async function deletePlatformRegistrations(
  deps: Pick<PhaseDeps, "audit">,
  repository: PlatformRepository,
  plan: DeployPlan,
  run: { phase?: PhaseName; name?: string },
): Promise<number> {
  const found = await registrations(repository, plan, run.name);
  return deleteListed(deps, repository, found, run.phase);
}

/** A runner of an app and environment on any server: `<8 hex>` before one of `endings`. */
function namedFor(name: string, endings: readonly string[]): boolean {
  return /^[0-9a-f]{8}-/.test(name) && endings.includes(name.slice(8));
}

/**
 * The host adapter's calls for the `platform-runner` step, made only while the approved plan is
 * applied. A runner's token is registered with the redactor and handed to the adapter, never
 * written anywhere. A job on the server could change the id kept there, so the id alone deletes
 * nothing: the runner must be on this repository's list under a name OpsCrew gives the runners of
 * that app and environment.
 */
export function platformRunnerCalls(
  deps: Pick<PhaseDeps, "redactor" | "audit" | "reporter">,
  repository: () => Promise<PlatformRepository>,
  /** `own`: the plan's app and the name of its runner on this server; none without a plan. */
  run: { phase: PhaseName; own?: { app: string; name: string } },
): NonNullable<ApplyOptions["platformRunner"]> {
  return {
    register: async ({ name, label, id }) => {
      const repo = await repository();
      // Checked again: the plan's check may be from long before its approval.
      await requirePrivate(repo);
      // What a stopped install, or a runner whose folder is gone, left there.
      const left = (await repo.client.listRunners(repo.remote)).filter(
        (runner) =>
          runner.name === name || (runner.id === id && namedFor(runner.name, [name.slice(8)])),
      );
      await deleteListed(deps, repo, left, run.phase);
      const made = await repo.client.createRunnerToken(repo.remote, {
        description: name,
        labels: [label],
      });
      deps.redactor.addLiteral(made.token, "git-platform-runner-token");
      return {
        token: made.token,
        ...(made.runnerId !== undefined ? { id: made.runnerId } : {}),
        ...(made.runnerUuid !== undefined ? { uuid: made.runnerUuid } : {}),
      };
    },
    remove: async ({ app, id }) => {
      const repo = await repository();
      const name = run.own?.app === app ? run.own.name : undefined;
      if (name === undefined && id === undefined) {
        deps.reporter.warn(
          `${repo.platform.displayName} may still list the runner of ${app}: its install never finished. Remove it in the repository's runner settings there.`,
        );
        return;
      }
      // Another app's environment is unknown here: a named one is part of the app's name.
      const endings = name !== undefined ? [name.slice(8)] : [`-${app}`, `-${app}-prod`];
      const listed = await repo.client.listRunners(repo.remote);
      const found = listed.filter(
        (runner) => runner.name === name || (runner.id === id && namedFor(runner.name, endings)),
      );
      const other = listed.find((runner) => runner.id === id && !found.includes(runner));
      if (other !== undefined) {
        deps.reporter.warn(
          `The server names the runner ${other.name} at ${repo.platform.displayName} as that of ${app}, but OpsCrew did not register it under that name, so it stays. Check the repository's runner settings there.`,
        );
      }
      await deleteListed(deps, repo, found, run.phase);
    },
  };
}
