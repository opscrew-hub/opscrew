/**
 * What a design's settings make at Azure (the review of #558): OpsCrew's own values where the design
 * gives none, and the size Azure needs where it can't have the one that is given. The price, the
 * infrastructure files and the comparison with a deployed app all read these, so that none of them
 * says something else than the others.
 */
import type { AzureTarget } from "@opscrew/plan-schema";
import { AzureProviderError } from "./connector";

type Setting = string | number | boolean;
type Config = Readonly<Record<string, Setting>>;

const textOr = (value: Setting | undefined, otherwise: string) =>
  typeof value === "string" ? value : otherwise;
const numberOr = (value: Setting | undefined, otherwise: number) =>
  typeof value === "number" ? value : otherwise;

export const azureServicePlanSku = (config: Config): string => textOr(config.sku, "B1");

export const azureVmSize = (config: Config): string => textOr(config.vmSize, "Standard_B2ats_v2");

export const azureContainerAppSize = (config: Config) => ({
  minReplicas: numberOr(config.minReplicas, 0),
  maxReplicas: numberOr(config.maxReplicas, 3),
  cpu: numberOr(config.cpu, 0.5),
  memoryGb: numberOr(config.memoryGb, 1),
  zoneRedundant: config.zoneRedundant === true,
});

export const azureCacheSize = (config: Config) => ({
  sku: textOr(config.sku, "Balanced_B0"),
  highAvailability: config.highAvailability === true,
});

export const azureStorageReplication = (config: Config): "GRS" | "LRS" =>
  config.replication === "GRS" ? "GRS" : "LRS";

const isMysql = (service: string) => service === "flexible-mysql";

/** The days Azure keeps a database's backups: 7 for a number it doesn't take, as for none. */
function backupDays(service: string, config: Config): number {
  const days = numberOr(config.backupRetentionDays, 7);
  const least = isMysql(service) ? 1 : 7;
  return Number.isInteger(days) && days >= least && days <= 35 ? days : 7;
}

export function azureDatabaseSize(service: string, config: Config) {
  const zoneRedundant = config.zoneRedundant === true;
  const sku = textOr(config.sku, "B_Standard_B1ms");
  const larger = isMysql(service) ? "GP_Standard_D2ads_v5" : "GP_Standard_D2ds_v5";
  return {
    // Azure has no standby in another zone for the small sizes.
    sku: zoneRedundant && sku.startsWith("B_") ? larger : sku,
    zoneRedundant,
    backupRetentionDays: backupDays(service, config),
    geoRedundantBackup:
      typeof config.geoRedundantBackup === "boolean" ? config.geoRedundantBackup : zoneRedundant,
    storageGb: numberOr(config.storageGb, 32),
  };
}

/**
 * The disks that Azure has for a PostgreSQL server, in GB; MySQL takes any size in its range.
 * https://learn.microsoft.com/azure/postgresql/compute-storage/concepts-storage-premium-ssd
 * https://learn.microsoft.com/azure/mysql/flexible-server/concepts-service-tiers-storage#storage
 */
const POSTGRES_DISKS = [32, 64, 128, 256, 512, 1024, 2048, 4095, 4096, 8192, 16384, 32767] as const;
const MYSQL_DISK = { min: 20, max: 16384 } as const;

/** @throws AzureProviderError when `database.storageGb` is a size that Azure doesn't have. */
export function checkAzureDatabaseDisk(target: AzureTarget): void {
  const { database } = target.components;
  const size = database?.config.storageGb;
  if (database === undefined || size === undefined) return;
  const mysql = isMysql(database.service);
  const known =
    typeof size === "number" &&
    (mysql
      ? Number.isInteger(size) && size >= MYSQL_DISK.min && size <= MYSQL_DISK.max
      : (POSTGRES_DISKS as readonly number[]).includes(size));
  if (known) return;
  throw new AzureProviderError(
    "INVALID_INPUT",
    `database.storageGb is ${size}, and Azure has no such disk for ${
      mysql
        ? `MySQL: give a whole number from ${MYSQL_DISK.min} to ${MYSQL_DISK.max}`
        : `PostgreSQL: give one of ${POSTGRES_DISKS.join(", ")}`
    }.`,
  );
}

/** What the infrastructure files of `target` have, by the path that `opscrew design --set` takes. */
export function azureMadeWith(target: AzureTarget): Record<string, Setting> {
  const { compute, database, cache, storage } = target.components;
  const size = compute?.config ?? {};
  const under = (component: string, settings: Config) =>
    Object.fromEntries(
      Object.entries(settings).map(([name, value]) => [`${component}.${name}`, value]),
    );
  return {
    "observability.logsRetentionDays": target.observability.logsRetentionDays,
    ...under(
      "compute",
      target.compute === "container-apps"
        ? azureContainerAppSize(size)
        : target.compute === "app-service"
          ? { sku: azureServicePlanSku(size) }
          : { vmSize: azureVmSize(size) },
    ),
    ...(database === undefined
      ? {}
      : under("database", azureDatabaseSize(database.service, database.config))),
    ...(cache === undefined ? {} : under("cache", azureCacheSize(cache.config))),
    ...(storage === undefined
      ? {}
      : { "storage.replication": azureStorageReplication(storage.config) }),
  };
}

/** The network setting that gives the data task an environment of its own, and its usual range. */
export const DATA_SUBNET = { setting: "dataSubnetCidr", range: "10.42.14.0/27" } as const;
