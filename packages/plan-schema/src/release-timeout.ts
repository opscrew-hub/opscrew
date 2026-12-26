/**
 * `deploy.releaseTimeoutMinutes` (#664): how long the release command may take, and the most that a
 * plan's target and its Git host can hold. Without it each target keeps its own limit.
 */
import { z } from "zod";
import { isManagedCloudProvider, onOneServer } from "./enums";
import { targetName } from "./placement";

/** `deploy.releaseTimeoutMinutes`, and `app.releaseTimeoutMinutes` of `opscrew/declared.yaml`. */
export const ReleaseTimeoutMinutesSchema = z.int().min(5).max(300);

/**
 * How long each Git host's own runners let one job run, in minutes. A runner of the user's may have
 * another limit, which OpsCrew doesn't see.
 * GitHub: https://docs.github.com/en/actions/reference/limits
 * GitLab.com: https://docs.gitlab.com/ci/runners/hosted_runners/ (3 hours, whatever the job says)
 * Forgejo and Gitea: 3 hours unless their administrator set another one
 * Azure DevOps: https://learn.microsoft.com/azure/devops/pipelines/process/phases (a private project's
 * free jobs end after 60 minutes)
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

/** What {@link mostReleaseMinutes} reads of a plan. */
export interface ReleaseTimeoutPlanFields {
  readonly target: { readonly provider: string };
  readonly cicd: { readonly provider: GitHostCi };
  readonly deploy: { readonly releaseTimeoutMinutes?: number | undefined };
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

/** `deploy.releaseTimeoutMinutes` only where OpsCrew sets that limit, and within what it can hold. */
export function checkReleaseTimeout(plan: ReleaseTimeoutPlanFields, ctx: z.RefinementCtx): void {
  const { releaseTimeoutMinutes: minutes } = plan.deploy;
  if (minutes === undefined) return;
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
  }
}
