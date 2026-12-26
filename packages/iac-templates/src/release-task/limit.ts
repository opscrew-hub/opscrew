import type { DeployPlan } from "@opscrew/plan-schema";

/**
 * How long the release command may take on a server and on a hosting account (#622) unless the plan
 * says otherwise: stopping a real migration halfway is worse than a long wait for one that hangs.
 */
export const RELEASE_LIMIT_MINUTES = 60;

/**
 * How long it may take in the user's Portainer unless the plan says otherwise. Portainer deploys
 * nothing else meanwhile, the previous version neither, so the deploy's own wait there is only a
 * little longer.
 */
export const PORTAINER_RELEASE_MINUTES = 20;

/**
 * The minutes that `plan`'s release command may take: `deploy.releaseTimeoutMinutes` (#664), else its
 * target's own limit. Every wait around the command counts from this.
 */
export function releaseLimitMinutes(plan: {
  readonly target: Pick<DeployPlan["target"], "provider">;
  readonly deploy: Pick<DeployPlan["deploy"], "releaseTimeoutMinutes">;
}): number {
  return (
    plan.deploy.releaseTimeoutMinutes ??
    (plan.target.provider === "portainer" ? PORTAINER_RELEASE_MINUTES : RELEASE_LIMIT_MINUTES)
  );
}

/**
 * What every target says of a release command that reached its limit there; `stopped` is false when
 * it couldn't be stopped.
 */
export function releaseUnfinished(command: string, minutes: number, stopped = true): string {
  const end = stopped ? "so it was stopped" : "and OpsCrew couldn't stop it, so it may still run";
  return `${command} didn't finish within ${minutes} minutes, ${end}. Check that it exits when its work is done.`;
}

/**
 * The shell function `release_gone`, on one line: removes the one-off `release` containers of the
 * Compose project `project` and no other app's, and fails when one still runs or Docker doesn't
 * say. `docker compose run` leaves its container when Docker's client is killed.
 */
export function releaseGone(project: string): string {
  const only = [`project=${project}`, "service=release", "oneoff=True"]
    .map((label) => `--filter label=com.docker.compose.${label}`)
    .join(" ");
  return [
    `release_gone() { _release_left="$(docker ps -aq ${only})" || return 1`,
    'if [ -n "$_release_left" ]; then docker rm --force $_release_left > /dev/null 2>&1 || true; fi',
    `_release_left="$(docker ps -q ${only})" && [ -z "$_release_left" ]`,
    "}",
  ].join("; ");
}
