/**
 * An environment no pipeline deploys (`environment.runner: none`, feature 123, FR-12301): its user
 * releases it from their own computer. This is the one place that decides whether a plan may do so.
 * `DeployPlanSchema` asks it, so every command that reads, renders or writes such a plan does.
 */
import { onOneServer } from "./enums";
import { secretsOnServer } from "./server-secrets";

/** What {@link noRunnerRefusals} reads of a plan (a parsed one or one inside its refinement). */
export interface NoRunnerFields {
  readonly environment?:
    | {
        readonly deploySource: { readonly from: string; readonly source?: string };
        readonly secrets?: string | undefined;
        readonly previews?: unknown;
      }
    | undefined;
  readonly target: {
    readonly provider: string;
    readonly swarm?: boolean | undefined;
    readonly shares?: { readonly app: string } | undefined;
  };
  readonly app: {
    readonly build?:
      | { readonly builder: string; readonly githubToken?: boolean | undefined }
      | undefined;
  };
  readonly servers?: readonly unknown[] | undefined;
  readonly scaling?:
    | {
        readonly pool?: unknown;
        readonly loadBalancer?: { readonly kind?: string | undefined } | undefined;
        readonly canary?: unknown;
        readonly crashLoopRollback?: unknown;
        readonly autoscale?: unknown;
        readonly workerAutoscale?: unknown;
      }
    | undefined;
  /** What is set up: a provider's load balancer also while it is being taken away. */
  readonly deployment?: { readonly loadBalancer?: unknown } | undefined;
  readonly dataEncryption?: unknown;
  readonly gameServer?: { readonly runtime?: string | undefined } | undefined;
  readonly mailServer?: unknown;
}

/** What to do when nothing but another runner helps. */
const KEEP_PIPELINE = "remove environment.runner to keep deploying with a pipeline";

/** The parts of `scaling` whose program on the server takes only an image from a registry. */
const BY_REGISTRY = ["canary", "crashLoopRollback", "autoscale", "workerAutoscale"] as const;

/** The builders that build from a Dockerfile. */
const DOCKERFILE_BUILDERS: readonly string[] = ["generated-dockerfile", "own-dockerfile"];

/** True when no pipeline deploys `plan`'s environment: its user releases it themselves. */
export function releasedByUser(plan: {
  readonly environment?: { readonly runner?: string | undefined } | undefined;
}): boolean {
  return plan.environment?.runner === "none";
}

/**
 * Why `plan`'s environment can't be released from the user's own computer, each with the way out, as
 * messages for `environment.runner`; none when it can. These are the first version's limits.
 */
export function noRunnerRefusals(plan: NoRunnerFields): string[] {
  const reasons: string[] = [];
  const { environment, target, scaling } = plan;
  // A plan that says nothing builds from the Dockerfile OpsCrew writes.
  const builder = plan.app.build?.builder ?? "generated-dockerfile";
  if (plan.mailServer !== undefined) {
    return [
      `can't be "none" on a mail server: it runs no image of the app's repository, so there is nothing to release; ${KEEP_PIPELINE}`,
    ];
  }
  if (!onOneServer(target.provider) || target.swarm === true) {
    reasons.push(
      `can't be "none" on this target yet: \`opscrew release\` starts the app's image with Docker Compose on one server; choose a cloud server or your own server, or ${KEEP_PIPELINE}`,
    );
  } else if (!secretsOnServer(plan)) {
    reasons.push(
      'needs environment.secrets "server": without a pipeline, a release reads the deploy secrets from the app\'s server; run `opscrew env set <environment> --runner none --secrets server`',
    );
  }
  if ((plan.servers?.length ?? 0) > 0) {
    reasons.push(
      `can't be "none" with extra servers (servers) yet: a release reaches the app's own server only; move their services to the app's server and remove servers, or ${KEEP_PIPELINE}`,
    );
  }
  if (scaling?.pool !== undefined) {
    reasons.push(
      `can't be "none" with copies on servers OpsCrew creates (scaling.pool) yet: a release reaches the app's own server only; remove scaling.pool and its poolMode: "on-demand", or ${KEEP_PIPELINE}`,
    );
  }
  if (scaling?.loadBalancer?.kind === "provider" || plan.deployment?.loadBalancer !== undefined) {
    reasons.push(
      `can't be "none" with a cloud provider's load balancer (scaling.loadBalancer) yet: turning it on or off takes a pipeline's deploy between its steps; remove scaling.loadBalancer, run \`opscrew provision\` and let it deploy until the balancer is gone, or ${KEEP_PIPELINE}`,
    );
  }
  for (const part of BY_REGISTRY) {
    if (scaling?.[part] === undefined) continue;
    reasons.push(
      `can't be "none" with scaling.${part} yet: its program on the server knows a version by its image in the registry, and a release puts its image on the server without one; remove scaling.${part}, or ${KEEP_PIPELINE}`,
    );
  }
  if (target.shares !== undefined) {
    reasons.push(
      `can't be "none" on another app's server (${target.shares.app}) yet: releases work only for an app that is alone on its server; give this app a server of its own, or ${KEEP_PIPELINE}`,
    );
  }
  if (plan.dataEncryption !== undefined) {
    reasons.push(
      `can't be "none" with encrypted data (dataEncryption): a release reads the deploy secrets from the app's server, so its key would be on the disk it encrypts; turn the encryption off first, or ${KEEP_PIPELINE}`,
    );
  }
  if (plan.gameServer?.runtime === "linuxgsm") {
    reasons.push(
      'can\'t be "none" for a game LinuxGSM runs (gameServer.runtime) yet: it runs on the server without an image, and a release is an image; set environment.runner to "server"',
    );
  } else if (!DOCKERFILE_BUILDERS.includes(builder)) {
    reasons.push(
      `can't be "none" with app.build.builder "${builder}" yet: a release builds the image from a Dockerfile, on the server or on your computer; set app.build.builder to "own-dockerfile" and add a Dockerfile, or ${KEEP_PIPELINE}`,
    );
  }
  if (plan.app.build?.githubToken === true) {
    reasons.push(
      `can't be "none" with app.build.githubToken: GitHub gives that token to a workflow's run only; take the packages from a registry your build can read with a secret of its own (an app.env entry with buildSecret), or ${KEEP_PIPELINE}`,
    );
  }
  if (environment?.previews !== undefined) {
    reasons.push(
      `can't be "none" in a preview environment: each pull request's pipeline creates its preview; ${KEEP_PIPELINE}`,
    );
  }
  if (environment?.deploySource.from === "promote") {
    reasons.push(
      `can't be "none" in an environment promoted from another one (${environment.deploySource.source}) yet: a promotion is a pipeline's job; deploy it from a branch first (\`opscrew env set <environment> --from main\`), or ${KEEP_PIPELINE}`,
    );
  }
  return reasons;
}
