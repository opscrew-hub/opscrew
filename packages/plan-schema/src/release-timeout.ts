/**
 * `deploy.releaseTimeoutMinutes` (#664): how long the release command may take, and the most that a
 * plan's target and its Git host can hold. Without it each target keeps its own limit.
 */
import { z } from "zod";
import { CICD_HOSTS, type CicdProvider } from "./cicd-hosts";
import { isManagedCloudProvider, onOneServer } from "./enums";
import { LINUXGSM_INSTALL_SECONDS_DEFAULT } from "./health-check";
import { isCloudLoginCluster } from "./kubernetes";
import { targetName } from "./placement";

/** `deploy.releaseTimeoutMinutes`, and `app.releaseTimeoutMinutes` of `opscrew/declared.yaml`. */
export const ReleaseTimeoutMinutesSchema = z.int().min(5).max(300);

/** The longest a job on `provider`'s own runners may run, in minutes. */
export const mostJobMinutes = (provider: CicdProvider): number => CICD_HOSTS[provider].jobMinutes;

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

/**
 * On Amazon EKS, Google GKE and Azure AKS, the most and without the setting too: the pipeline's
 * login there lasts an hour, and what is left of it after the command starts the new version.
 */
const CLOUD_LOGIN_RELEASE_MINUTES = 45;

/**
 * How long the snapshot before a release in a cluster may take: the release waits for it. On those
 * three it gets a login of its own, of an hour too.
 */
const CLUSTER_SNAPSHOT_MINUTES = 60;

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
    (target.provider === "portainer"
      ? PORTAINER_RELEASE_MINUTES
      : hasCloudLogin(target)
        ? CLOUD_LOGIN_RELEASE_MINUTES
        : RELEASE_LIMIT_MINUTES)
  );
}

/** What of a plan says how long a cluster's snapshot before a release may take. */
interface ReleaseSnapshotFields {
  readonly target: ReleaseTimeoutPlanFields["target"];
  readonly deploy?: { readonly snapshots?: boolean | undefined } | undefined;
}

/** The minutes that the snapshot before a release in a cluster may take; 0 when `plan` takes none. */
export function releaseSnapshotMinutes({ target, deploy }: ReleaseSnapshotFields): number {
  if (target.provider !== "kubernetes" || deploy?.snapshots !== true) return 0;
  return hasCloudLogin(target) ? CLOUD_LOGIN_RELEASE_MINUTES : CLUSTER_SNAPSHOT_MINUTES;
}

const hasCloudLogin = (target: ReleaseTimeoutPlanFields["target"]): boolean =>
  target.provider === "kubernetes" && isCloudLoginCluster(target.clusterKind);

/** What this file reads of a plan. */
export interface ReleaseTimeoutPlanFields {
  readonly target: { readonly provider: string; readonly clusterKind?: string | undefined };
  readonly cicd: { readonly provider: CicdProvider };
  readonly deploy: {
    readonly releaseTimeoutMinutes?: number | undefined;
    readonly snapshots?: boolean | undefined;
  };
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
 * job for the rest of the deploy, less the snapshot before it in a cluster, and why. `undefined` where
 * OpsCrew sets no limit of the user's.
 */
export function mostReleaseMinutes({
  target,
  cicd,
  deploy,
}: Pick<ReleaseTimeoutPlanFields, "target" | "cicd"> & ReleaseSnapshotFields):
  | { readonly minutes: number; readonly why: string }
  | undefined {
  const { provider } = target;
  if (hasCloudLogin(target)) {
    return {
      minutes: CLOUD_LOGIN_RELEASE_MINUTES,
      why: "on Amazon EKS, Google GKE and Azure AKS, where the deploy's login to the cluster lasts an hour",
    };
  }
  const portainer = provider === "portainer";
  if (
    !portainer &&
    !onOneServer(provider) &&
    provider !== "localhost" &&
    provider !== "hosting" &&
    provider !== "kubernetes"
  ) {
    return undefined;
  }
  const { jobMinutes: most, pipeline: name } = CICD_HOSTS[cicd.provider];
  const snapshot = releaseSnapshotMinutes({ target, deploy });
  const left = Math.min(most - 60 - snapshot, 300);
  return portainer
    ? {
        minutes: Math.min(PORTAINER_MOST_MINUTES, left),
        why: "in your Portainer, which deploys nothing else while the command runs",
      }
    : {
        minutes: left,
        why: `with ${name}, whose jobs end after ${most / 60} hours${snapshot === 0 ? "" : `, ${snapshot} minutes of them for the snapshot before the release`}`,
      };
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
  const { jobMinutes: most, pipeline: name } = CICD_HOSTS[plan.cicd.provider];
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
            ? "a managed cloud target, whose release command always has 30 minutes"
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
