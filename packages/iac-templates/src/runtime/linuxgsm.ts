import {
  APP_SERVER,
  AppNameSchema,
  type DeployPlan,
  hasCompanions,
  linuxGsmOf,
  type PlanService,
  postgresPooler,
  servicesOn,
} from "@opscrew/plan-schema";
import { serviceSpec } from "../catalog";
import { POOLER_PORT } from "../catalog/pooler";
import { NATIVE_GAME_LOOPBACK, privateAddress } from "./network";

export { NATIVE_GAME_LOOPBACK };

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

/** A service a native game reaches on one of the app's extra servers (093). */
export interface NativeRemoteService {
  /** The service's name in the plan. */
  service: string;
  /** The extra server it runs on (`services[].server`). */
  server: string;
  /** That server's private address on the plan's network. */
  address: string;
  /** The port the app's login uses: PgBouncer's beside a PostgreSQL with a pooler, else its own. */
  port: number;
}

/** The plan's enabled services placed on an extra server, in the plan's order. */
function remoteServices(plan: DeployPlan): (PlanService & { server: string })[] {
  return plan.services.filter(
    (service): service is PlanService & { server: string } =>
      service.enabled && service.server !== undefined && service.server !== APP_SERVER,
  );
}

/**
 * Each enabled service on an extra server, in the plan's order, with its server, that server's
 * private address and the port the app's login uses: what the game host checks it reaches on each
 * deploy, and what the design summary and the runbook name.
 */
export function nativeRemoteServices(plan: DeployPlan): NativeRemoteService[] {
  return remoteServices(plan).map((service) => ({
    service: service.name,
    server: service.server,
    address: privateAddress(plan, service.server),
    port: postgresPooler(service) ? POOLER_PORT : serviceSpec(service.kind).port,
  }));
}

/** A service a native game reaches on the game host itself over loopback (#423). */
export interface NativeLocalService {
  /** The service's name in the plan. */
  service: string;
  /** Always `127.0.0.1`, reachable only on the game host. */
  address: string;
  /** The port the app's login uses: PgBouncer's beside a PostgreSQL with a pooler, else its own. */
  port: number;
}

/**
 * Each enabled service on the game host (`APP_SERVER`), in the plan's order, with the loopback
 * address (`127.0.0.1`) and port the native game uses (#423). Empty for non-LinuxGSM plans.
 */
export function nativeLocalServices(plan: DeployPlan): NativeLocalService[] {
  if (linuxGsmOf(plan) === undefined) return [];
  return servicesOn(plan, APP_SERVER).map((service) => ({
    service: service.name,
    address: NATIVE_GAME_LOOPBACK,
    port: postgresPooler(service) ? POOLER_PORT : serviceSpec(service.kind).port,
  }));
}

/** True when an enabled service runs on one of the app's extra servers. */
export function hasRemoteServices(plan: DeployPlan): boolean {
  return remoteServices(plan).length > 0;
}
