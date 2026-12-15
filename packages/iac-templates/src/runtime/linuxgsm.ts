import {
  APP_SERVER,
  AppNameSchema,
  type DeployPlan,
  hasCompanions,
  servicesOn,
} from "@opscrew/plan-schema";
import { appDir } from "../edge";
import { writeCompanionEnvFilesScript } from "./companions";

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

/** No game install, update or restart is authorized by a CI run. */
export function linuxGsmCheckScript(plan: DeployPlan, supporting: boolean): string[] {
  return [
    "set -eu",
    ...(supporting
      ? [`cd ${appDir(plan)}`, ...writeCompanionEnvFilesScript(plan), "docker compose up -d"]
      : []),
    `if ! ( ${linuxGsmProcessCommand(plan)} ); then`,
    `  echo "Could not confirm live tasks for ${linuxGsmService(plan)}. Check the service on the server and run opscrew verify." >&2`,
    "  exit 1",
    "fi",
  ];
}
