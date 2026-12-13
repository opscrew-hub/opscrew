/**
 * The single source of truth for where an environment's host data folders live (feature 081,
 * T8107; Plan design 7): `/srv/crypt/<app>/data` with `dataEncryption`, `/srv/data/<app>` without.
 *
 * Every runtime, drill and runbook template goes through this module; `data-root.test.ts` scans
 * the package's sources and fails on any other `/srv/data/` path.
 */
import { type DeployPlan, postgresGenerationFolder } from "@opscrew/plan-schema";
import { cryptDrillDir, cryptMountPoint } from "./crypt-paths";

/** Host root for unencrypted service data directories. */
export const DATA_DIR = "/srv/data";

/**
 * Root directory holding an environment's host-bound service data folders on its server:
 * `/srv/crypt/<app>/data` when `plan.dataEncryption` is enabled, else `/srv/data/<app>`.
 */
export function dataRoot(plan: {
  app: Pick<DeployPlan["app"], "name">;
  dataEncryption?: DeployPlan["dataEncryption"];
}): string {
  return plan.dataEncryption === undefined
    ? `${DATA_DIR}/${plan.app.name}`
    : `${cryptMountPoint(plan.app.name)}/data`;
}

/**
 * Host directory for a migrated PostgreSQL data generation (feature 045): inside
 * `/srv/crypt/<app>/data` when `plan.dataEncryption` is enabled, else
 * {@link postgresGenerationFolder}.
 */
export function postgresDataFolder(
  plan: {
    app: Pick<DeployPlan["app"], "name">;
    dataEncryption?: DeployPlan["dataEncryption"];
  },
  service: string,
  generation: string,
): string {
  // Always run schema validation from postgresGenerationFolder.
  const unencrypted = postgresGenerationFolder(plan.app.name, service, generation);
  if (plan.dataEncryption === undefined) return unencrypted;
  if (generation.startsWith("private-")) {
    return `${dataRoot(plan)}/.opscrew-rebuild.${plan.app.name}.${service}/live-${generation.slice("private-".length)}`;
  }
  return `${dataRoot(plan)}/${service}.pgvector-17-${generation}`;
}

/**
 * Host directory holding a restore drill's service data on its server:
 * `/srv/crypt/<app>/drill/<drillAppName>` when `plan.dataEncryption` is enabled, else
 * `/srv/data/<drillAppName>`.
 */
export function drillDataRoot(
  plan: {
    app: Pick<DeployPlan["app"], "name">;
    dataEncryption?: DeployPlan["dataEncryption"];
  },
  drillAppName: string,
): string {
  return plan.dataEncryption === undefined
    ? `${DATA_DIR}/${drillAppName}`
    : `${cryptDrillDir(plan.app.name)}/${drillAppName}`;
}

/**
 * Parent directory mounted into the busybox cleanup container when removing a drill's data:
 * `/srv/crypt/<app>/drill` when `plan.dataEncryption` is enabled, else `/srv/data`.
 */
export function drillDataHostMount(plan: {
  app: Pick<DeployPlan["app"], "name">;
  dataEncryption?: DeployPlan["dataEncryption"];
}): string {
  return plan.dataEncryption === undefined ? DATA_DIR : cryptDrillDir(plan.app.name);
}
