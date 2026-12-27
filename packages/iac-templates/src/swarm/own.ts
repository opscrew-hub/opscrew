import type { DeployPlan, OwnDeployTarget } from "@opscrew/plan-schema";

/** True when `plan` targets the user's own Docker Swarm manager over SSH (ADR 0045). */
export function isOwnSwarmPlan(
  plan: Pick<DeployPlan, "target">,
): plan is { target: OwnDeployTarget & { swarm: true } } {
  return plan.target.provider === "own" && plan.target.swarm === true;
}

/** True when `plan`'s app runs as a stack of a Docker Swarm: the user's own, or a Portainer's. */
export function onSwarm(plan: Pick<DeployPlan, "target">): boolean {
  const { target } = plan;
  return (target.provider === "own" || target.provider === "portainer") && target.swarm === true;
}

/** True when `plan` encrypts the traffic between its Swarm's nodes (`target.overlayEncrypted`). */
export function swarmOverlayEncrypted(plan: Pick<DeployPlan, "target">): boolean {
  const { target } = plan;
  return (
    (target.provider === "own" || target.provider === "portainer") &&
    target.overlayEncrypted === true
  );
}

/**
 * The registry tag of the newest image an own Docker Swarm's workflow built for `environment`,
 * which `opscrew provision` deploys. Not `opscrew-<env>`, which names the image an environment
 * runs: nothing on GitHub knows what this Swarm runs. No environment's name has a dot, so it is no
 * other environment's tag, and image retention keeps it as it keeps every tag it doesn't know.
 */
export function ownSwarmImageTag(environment: string): string {
  return `opscrew-${environment}.next`;
}
