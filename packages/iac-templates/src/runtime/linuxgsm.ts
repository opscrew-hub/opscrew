import {
  APP_SERVER,
  AppNameSchema,
  type DeployPlan,
  hasCompanions,
  servicesOn,
} from "@opscrew/plan-schema";

/** Same fixed unit name as the hash-approved LinuxGSM host step. */
export function linuxGsmService(plan: DeployPlan): string {
  return `opscrew-gamesrv-${AppNameSchema.parse(plan.app.name)}.service`;
}

/**
 * Read-only as the deploy user. The oneshot unit has RemainAfterExit=yes, so it can
 * still be active after the last task (the game and its tmux session) has exited.
 */
export function linuxGsmProcessCommand(plan: DeployPlan): string {
  const unit = linuxGsmService(plan);
  return `systemctl is-active --quiet ${unit} && systemctl show --property=TasksCurrent --value ${unit} | grep -Eq "^[1-9][0-9]*$"`;
}

/** Only independently containerized workloads need a Compose upload on this host. */
export function hasSupportingServices(plan: DeployPlan): boolean {
  return hasCompanions(plan) || servicesOn(plan, APP_SERVER).length > 0;
}
