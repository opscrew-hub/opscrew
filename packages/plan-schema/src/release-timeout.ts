/**
 * `deploy.releaseTimeoutMinutes` (#664): how long the release command may take, and the most that a
 * plan's target and its Git host can hold. Without it each target keeps its own limit.
 */
import { z } from "zod";
import { isManagedCloudProvider, onOneServer } from "./enums";
import { LINUXGSM_INSTALL_SECONDS_DEFAULT } from "./health-check";
import { targetName } from "./placement";

/** `deploy.releaseTimeoutMinutes`, and `app.releaseTimeoutMinutes` of `opscrew/declared.yaml`. */
export const ReleaseTimeoutMinutesSchema = z.int().min(5).max(300);

/**
 * How long each Git host's own runners let one job run, in minutes. A runner of the user's may have
 * another limit, which OpsCrew doesn't see.
 * GitHub: https://docs.github.com/en/actions/reference/limits
 * GitLab.com: https://docs.gitlab.com/ci/runners/hosted_runners/ (3 hours, whatever the job says)
 * Forgejo and Gitea: 3 hours unless their administrator set another one
 * Azure DevOps: https://learn.microsoft.com/azure/devops/pipelines/process/phases (a private
 * project's free jobs end after 60 minutes)
 * Bitbucket: https://support.atlassian.com/bitbucket-cloud/docs/step-options/ (`max-time`)
 */
const HOST_JOB_MINUTES = {
  "github-actions": { most: 360, name: "GitHub Actions" },
  "gitlab-ci": { most: 180, name: "GitLab CI" },
  "forgejo-actions": { most: 180, name: "Forgejo Actions" },
  "gitea-actions": { most: 180, name: "Gitea Actions" },
  "azure-pipelines": { most: 360, name: "Azure Pipelines" },
  "bitbucket-pipelines": { most: 720, name: "Bitbucket Pipelines" },
} as const;

type GitHostCi = keyof typeof HOST_JOB_MINUTES;

/** The longest a job on `provider`'s own runners may run, in minutes. */
export const mostJobMinutes = (provider: GitHostCi): number => HOST_JOB_MINUTES[provider].most;

/**
 * The most for a Portainer: it deploys none of its stacks while the command runs, and the app has
 * stopped, so its visitors get errors as long.
 */
const PORTAINER_MOST_MINUTES = 120;

/**
 * How long the release command may take without `deploy.releaseTimeoutMinutes`: on a server, this
 * computer and a hosting account (#622), and in a Portainer.
 */
export const RELEASE_LIMIT_MINUTES = 60;
export const PORTAINER_RELEASE_MINUTES = 20;

/** What the rest of a deploy job may take: the image, the snapshot, the switch and the checks. */
export const DEPLOY_REST_MINUTES = 30;

/**
 * The minutes that a plan's release command may take: `deploy.releaseTimeoutMinutes` (#664), else
 * its target's own limit. Every wait around the command counts from this.
 */
export function releaseLimitMinutes({
  target,
  deploy,
}: Pick<ReleaseTimeoutPlanFields, "target" | "deploy">): number {
  return (
    deploy.releaseTimeoutMinutes ??
    (target.provider === "portainer" ? PORTAINER_RELEASE_MINUTES : RELEASE_LIMIT_MINUTES)
  );
}

/** What this file reads of a plan. */
export interface ReleaseTimeoutPlanFields {
  readonly target: { readonly provider: string };
  readonly cicd: { readonly provider: GitHostCi };
  readonly deploy: { readonly releaseTimeoutMinutes?: number | undefined };
  readonly app: {
    readonly releaseCommand?: string | undefined;
    readonly healthCheck?:
      | { readonly kind: string; readonly installSeconds?: number | undefined }
      | undefined;
  };
  readonly mailServer?: unknown;
  readonly gameServer?: { readonly runtime?: string | undefined } | undefined;
}

/**
 * The most minutes the release command may get on `plan`'s target, an hour less than its Git host's
 * job for the rest of the deploy, and why. `undefined` where OpsCrew sets no limit of the user's.
 */
export function mostReleaseMinutes({
  target: { provider },
  cicd,
}: Pick<ReleaseTimeoutPlanFields, "target" | "cicd">):
  | { readonly minutes: number; readonly why: string }
  | undefined {
  const portainer = provider === "portainer";
  if (!portainer && !onOneServer(provider) && provider !== "localhost" && provider !== "hosting") {
    return undefined;
  }
  const { most, name } = HOST_JOB_MINUTES[cicd.provider];
  const left = Math.min(most - 60, 300);
  return portainer
    ? {
        minutes: Math.min(PORTAINER_MOST_MINUTES, left),
        why: "in your Portainer, which deploys nothing else while the command runs",
      }
    : { minutes: left, why: `with ${name}, whose jobs end after ${most / 60} hours` };
}

/**
 * The release command and LinuxGSM's install run in one deploy job, one after the other, so the
 * Git host's job must hold both. Also without `deploy.releaseTimeoutMinutes`.
 */
function checkSharedJob(plan: ReleaseTimeoutPlanFields, ctx: z.RefinementCtx): void {
  const { releaseCommand, healthCheck } = plan.app;
  if (releaseCommand === undefined || healthCheck?.kind !== "linuxgsm") return;
  if (mostReleaseMinutes(plan) === undefined) return;
  const release = releaseLimitMinutes(plan);
  const install = Math.ceil((healthCheck.installSeconds ?? LINUXGSM_INSTALL_SECONDS_DEFAULT) / 60);
  const needed = release + install + DEPLOY_REST_MINUTES;
  const { most, name } = HOST_JOB_MINUTES[plan.cicd.provider];
  if (needed <= most) return;
  const set = plan.deploy.releaseTimeoutMinutes !== undefined;
  ctx.addIssue({
    code: "custom",
    path: set ? ["deploy", "releaseTimeoutMinutes"] : ["app", "healthCheck", "installSeconds"],
    message: `doesn't fit in one deploy job of ${name}, which ends after ${most / 60} hours: the release command may take ${release} minutes, LinuxGSM's install ${install} and the rest of the deploy ${DEPLOY_REST_MINUTES}, ${needed} in all; lower deploy.releaseTimeoutMinutes${set ? "" : ` (${release} unless you set it)`} or app.healthCheck.installSeconds by ${needed - most} minutes together`,
  });
}

/**
 * `deploy.releaseTimeoutMinutes` only where OpsCrew sets that limit, and within what its Git host's
 * job can hold, together with LinuxGSM's install.
 */
export function checkReleaseTimeout(plan: ReleaseTimeoutPlanFields, ctx: z.RefinementCtx): void {
  const { releaseTimeoutMinutes: minutes } = plan.deploy;
  if (minutes === undefined) {
    checkSharedJob(plan, ctx);
    return;
  }
  const issue = (message: string) =>
    ctx.addIssue({ code: "custom", path: ["deploy", "releaseTimeoutMinutes"], message });
  const { provider } = plan.target;
  const most = mostReleaseMinutes(plan);
  const where =
    plan.mailServer !== undefined
      ? "a mail server, which has no release command"
      : plan.gameServer?.runtime === "linuxgsm"
        ? "a game server on bare metal, which has no container to run a release command in"
        : most !== undefined
          ? undefined
          : isManagedCloudProvider(provider)
            ? `${targetName(provider)}, whose release command always has 30 minutes`
            : `${targetName(provider)}, which runs no release command`;
  if (where !== undefined) {
    issue(`has no effect on ${where}; remove deploy.releaseTimeoutMinutes`);
  } else if (most !== undefined && minutes > most.minutes) {
    issue(
      `can be at most ${most.minutes} ${most.why}; lower it, and run a longer migration in steps`,
    );
  } else {
    checkSharedJob(plan, ctx);
  }
}
