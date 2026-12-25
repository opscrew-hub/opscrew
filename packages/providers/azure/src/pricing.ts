/**
 * Microsoft Azure region catalog and static monthly pricing estimator (Feature 038, T3802).
 *
 * Baselines reflect published Azure retail prices in `eastus2` adjusted by region multiplier.
 * Explicitly flags Azure cost traps: NAT Gateway (~$37/mo) and Azure Front Door Standard ($35/mo).
 * Each component's price has the parts of the network that come with it: a private endpoint, a
 * private DNS zone, the load balancer and the addresses of Container Apps.
 */
import type { ManagedCloudCostLine, ManagedCloudRegion } from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import {
  azureCacheSize,
  azureContainerAppSize,
  azureDatabaseSize,
  azureProcessLoad,
  azureServicePlanSku,
  azureStorageReplication,
  azureVmSize,
  DATA_SUBNET,
} from "./sizes";

export const AZURE_PRICES_AS_OF = "2026-12-24";

export const AZURE_REGIONS: readonly ManagedCloudRegion[] = [
  { id: "eastus2", label: "East US 2 (Virginia)", geography: "us-east", priceMultiplier: 1.0 },
  { id: "westus2", label: "West US 2 (Washington)", geography: "us-west", priceMultiplier: 1.03 },
  {
    id: "westeurope",
    label: "West Europe (Netherlands)",
    geography: "eu-central",
    priceMultiplier: 1.08,
  },
  { id: "swedencentral", label: "Sweden Central", geography: "eu-north", priceMultiplier: 1.02 },
  {
    id: "northeurope",
    label: "North Europe (Ireland)",
    geography: "eu-north",
    priceMultiplier: 1.05,
  },
  {
    id: "southeastasia",
    label: "Southeast Asia (Singapore)",
    geography: "ap-southeast",
    priceMultiplier: 1.09,
  },
];

export const AZURE_UNIT_RATES_USD = {
  /**
   * A CPU and a GB of memory of a copy that always runs and is busy for somewhat less than half of
   * the time: Azure bills an idle CPU 7.88 and a busy one 63.07, and memory the same for both.
   */
  containerAppsCpuMonthly: 32.2,
  containerAppsGbMonthly: 7.9,
  /** A second of a run of a job, for each GB of memory: with half a CPU, which Azure bills as busy. */
  containerAppsJobGbSecond: 0.000015,
  /**
   * What Azure bills beside an environment in a network of its own: a Standard load balancer and two
   * public addresses. https://learn.microsoft.com/azure/container-apps/custom-virtual-networks#managed-resources
   */
  containerAppsNetworkMonthly: 25.55,
  /** The same for the data task's own environment, which has one address: nothing reaches it. */
  dataTaskNetworkMonthly: 21.9,
  /** The 32 GB disk of a server, and its public address. */
  vmDiskMonthly: 1.54,
  vmAddressMonthly: 3.65,
  databaseGbMonthly: 0.115,
  privateEndpointMonthly: 7.3,
  privateDnsZoneMonthly: 0.5,
  containerRegistryBasicMonthly: 5.07,
  blobStorageLrsMonthly: 1,
  blobStorageGrsMonthly: 2,
  keyVaultStandardMonthly: 0.5,
  logAnalyticsMonthly: 2,
  natGatewayMonthly: 37,
  frontDoorStandardMonthly: 35,
} as const;

const HOURS = 730;

/** What an hour of each size costs in `eastus2`. A size that isn't here has no price. */
const HOURLY_USD = {
  "app-service": {
    B1: 0.017,
    B2: 0.034,
    B3: 0.067,
    P0v3: 0.0775,
    P1v3: 0.155,
    P1mv3: 0.186,
    P2v3: 0.31,
    P2mv3: 0.372,
    P3v3: 0.62,
    P3mv3: 0.744,
  },
  "vm-compose": {
    Standard_B1s: 0.0104,
    Standard_B1ms: 0.0208,
    Standard_B2s: 0.0416,
    Standard_B2ms: 0.0832,
    Standard_B2ats_v2: 0.0094,
    Standard_B2als_v2: 0.0376,
    Standard_B2as_v2: 0.0752,
    Standard_B4als_v2: 0.133,
    Standard_B4as_v2: 0.15,
    Standard_B8als_v2: 0.266,
    Standard_B8as_v2: 0.301,
    Standard_D2s_v5: 0.096,
    Standard_D2as_v5: 0.086,
    Standard_D4as_v5: 0.172,
    Standard_D2ads_v5: 0.103,
  },
  // The same for PostgreSQL and MySQL.
  database: {
    B_Standard_B1ms: 0.017,
    B_Standard_B2s: 0.068,
    B_Standard_B2ms: 0.136,
    B_Standard_B4ms: 0.272,
    B_Standard_B8ms: 0.544,
    B_Standard_B12ms: 0.816,
    B_Standard_B16ms: 1.088,
    B_Standard_B20ms: 1.36,
  },
  cache: {
    Balanced_B0: 0.016,
    Balanced_B1: 0.032,
    Balanced_B3: 0.065,
    Balanced_B5: 0.156,
    Balanced_B10: 0.315,
    Balanced_B20: 0.629,
    Balanced_B50: 1.257,
    Balanced_B100: 2.496,
    MemoryOptimized_M10: 0.216,
    MemoryOptimized_M20: 0.431,
    MemoryOptimized_M50: 0.862,
    MemoryOptimized_M100: 1.724,
  },
} as const;

/** What an hour of each virtual core costs, by the family of a larger database server. */
const CORE_HOURLY_USD = {
  "flexible-postgres": { GP_Standard_D: 0.089, MO_Standard_E: 0.125 },
  "flexible-mysql": { GP_Standard_D: 0.0855, MO_Standard_E: 0.1181 },
} as const;

/** What a month of `size` costs in `eastus2`; undefined when OpsCrew has no price for it. */
function sizeUsd(kind: keyof typeof HOURLY_USD, size: string): number | undefined {
  const hourly = (HOURLY_USD[kind] as Readonly<Record<string, number>>)[size];
  return hourly === undefined ? undefined : roundUsd(hourly * HOURS);
}

function databaseServerUsd(service: string, sku: string): number | undefined {
  const [, family, cores] = /^(GP_Standard_D|MO_Standard_E)(\d+)a?ds_v5$/.exec(sku) ?? [];
  const byCore = CORE_HOURLY_USD[service as keyof typeof CORE_HOURLY_USD];
  if (byCore === undefined || family === undefined) return sizeUsd("database", sku);
  return roundUsd(byCore[family as keyof typeof byCore] * Number(cores) * HOURS);
}

/**
 * What one database server costs a month in `region`, without a standby; undefined for a size that
 * OpsCrew has no price for.
 */
export function azureDatabaseServerUsd(
  service: string,
  sku: string,
  storageGb: number,
  region: string,
): number | undefined {
  const server = databaseServerUsd(service, sku);
  if (server === undefined) return undefined;
  return regionalUsd(server + storageGb * AZURE_UNIT_RATES_USD.databaseGbMonthly, region);
}

export function roundUsd(amount: number): number {
  return Math.round(amount * 100) / 100;
}

export function azureRegionFor(
  geography: "eu-central" | "eu-north" | "us-east" | "us-west" | "ap-southeast",
): ManagedCloudRegion {
  return (
    AZURE_REGIONS.find((r) => r.geography === geography) ??
    AZURE_REGIONS[0] ?? {
      id: "eastus2",
      label: "East US 2 (Virginia)",
      geography: "us-east",
      priceMultiplier: 1.0,
    }
  );
}

export function azureRegionMultiplier(regionId: string): number {
  return AZURE_REGIONS.find((r) => r.id === regionId)?.priceMultiplier ?? 1.05;
}

export function regionalUsd(eastUs2Usd: number, regionId: string): number {
  return roundUsd(eastUs2Usd * azureRegionMultiplier(regionId));
}

/** What a component costs a month in `eastus2`. */
interface ComponentPrice {
  /** Everything of it that has a price. */
  readonly monthlyUsd: number;
  /** The setting whose size has none, as `<path> <size>`. */
  readonly unpriced?: string;
}

/** `rest`, with `copies` of a size's price when there is one. */
function withSize(
  path: string,
  size: string,
  each: number | undefined,
  copies: number,
  rest: number,
): ComponentPrice {
  return each === undefined
    ? { monthlyUsd: rest, unpriced: `${path} ${size}` }
    : { monthlyUsd: each * copies + rest };
}

/** The price of what the infrastructure files make of `service`; undefined for one without. */
function componentPrice(
  name: string,
  service: string,
  config: Readonly<Record<string, string | number | boolean>>,
): ComponentPrice | undefined {
  const rates = AZURE_UNIT_RATES_USD;
  if (name === "network") {
    const nat = config.natGateway === true ? rates.natGatewayMonthly : 0;
    // Only an app that isn't on Container Apps has it (`switchCompute`).
    const dataTask = config[DATA_SUBNET.setting] === undefined ? 0 : rates.dataTaskNetworkMonthly;
    return { monthlyUsd: nat + dataTask };
  }
  if (name === "edge") {
    return { monthlyUsd: service === "azure-front-door" ? rates.frontDoorStandardMonthly : 0 };
  }
  if (name === "compute" && service === "app-service") {
    const sku = azureServicePlanSku(config);
    return withSize("compute.sku", sku, sizeUsd(service, sku), 1, 0);
  }
  if (name === "compute" && service === "vm-compose") {
    const size = azureVmSize(config);
    const beside = rates.vmDiskMonthly + rates.vmAddressMonthly;
    return withSize("compute.vmSize", size, sizeUsd(service, size), 1, beside);
  }
  if (name === "compute" && service === "container-apps") {
    const { minReplicas, cpu, memoryGb } = azureContainerAppSize(config);
    const copy = cpu * rates.containerAppsCpuMonthly + memoryGb * rates.containerAppsGbMonthly;
    // One that sleeps when nobody visits it: a third of a copy that never does.
    const copies = minReplicas > 0 ? minReplicas : 1 / 3;
    const { workers, jobGbSeconds } = azureProcessLoad(config);
    const beside = workers.reduce(
      (sum, worker) =>
        sum +
        worker.cpu * rates.containerAppsCpuMonthly +
        worker.memoryGb * rates.containerAppsGbMonthly,
      jobGbSeconds * rates.containerAppsJobGbSecond,
    );
    return { monthlyUsd: copy * copies + beside + rates.containerAppsNetworkMonthly };
  }
  if (name === "database" && (service === "flexible-postgres" || service === "flexible-mysql")) {
    const { sku, zoneRedundant, storageGb } = azureDatabaseSize(service, config);
    // The standby is a server of the same size, with a disk of its own.
    const servers = zoneRedundant ? 2 : 1;
    const rest = storageGb * rates.databaseGbMonthly * servers + rates.privateDnsZoneMonthly;
    return withSize("database.sku", sku, databaseServerUsd(service, sku), servers, rest);
  }
  const privateAddress = rates.privateEndpointMonthly + rates.privateDnsZoneMonthly;
  if (name === "cache" && service === "managed-redis") {
    const { sku, highAvailability } = azureCacheSize(config);
    const nodes = highAvailability ? 2 : 1;
    return withSize("cache.sku", sku, sizeUsd("cache", sku), nodes, privateAddress);
  }
  if (name === "storage" && service === "blob-storage") {
    const grs = azureStorageReplication(config) === "GRS";
    const stored = grs ? rates.blobStorageGrsMonthly : rates.blobStorageLrsMonthly;
    return { monthlyUsd: stored + privateAddress };
  }
  return undefined;
}

/**
 * What `service` costs a month in `region`, by what the infrastructure files make of it; `currentUsd`
 * for one that has no price here. A size without a price isn't in it, and
 * {@link estimateAzureMonthlyCost} says so.
 */
export function azureComponentUsd(
  name: string,
  service: string,
  config: Readonly<Record<string, string | number | boolean>>,
  currentUsd: number,
  region: string,
): number {
  const price = componentPrice(name, service, config);
  return price === undefined ? currentUsd : regionalUsd(price.monthlyUsd, region);
}

export function estimateAzureMonthlyCost(target: AzureTarget): {
  readonly totalMonthlyUsd: number;
  readonly lines: readonly ManagedCloudCostLine[];
  readonly warnings: readonly string[];
} {
  const lines: ManagedCloudCostLine[] = Object.entries(target.components).map(
    ([component, decision]) => ({
      component,
      label: decision.service,
      monthlyUsd: roundUsd(decision.monthlyCostUsd),
    }),
  );
  const totalMonthlyUsd = roundUsd(lines.reduce((sum, l) => sum + l.monthlyUsd, 0));
  const warnings: string[] = [];

  for (const [name, { service, config }] of Object.entries(target.components)) {
    const unpriced = componentPrice(name, service, config)?.unpriced;
    if (unpriced === undefined) continue;
    warnings.push(
      `OpsCrew has no price for ${unpriced}, so the total is without it. Azure's calculator has it: https://azure.microsoft.com/pricing/calculator/`,
    );
  }
  if (target.components.network?.config.natGateway === true) {
    warnings.push(
      `Azure NAT Gateway adds ~$${regionalUsd(AZURE_UNIT_RATES_USD.natGatewayMonthly, target.region).toFixed(2)}/mo fixed cost; set \`--set pins.noNat=true\` and \`--set network.natGateway=false\` unless fixed outbound IP is required.`,
    );
  }
  if (target.components.edge?.service === "azure-front-door") {
    warnings.push(
      `Azure Front Door Standard adds ~$${regionalUsd(AZURE_UNIT_RATES_USD.frontDoorStandardMonthly, target.region).toFixed(2)}/mo base fee; keep Cloudflare or the built-in HTTPS on smaller apps.`,
    );
  }
  if (target.pins.budgetCapUsd !== undefined && totalMonthlyUsd > target.pins.budgetCapUsd) {
    warnings.push(
      `Estimated $${totalMonthlyUsd.toFixed(2)}/mo exceeds pinned budget cap of $${target.pins.budgetCapUsd.toFixed(2)}/mo.`,
    );
  }

  return { totalMonthlyUsd, lines, warnings };
}
