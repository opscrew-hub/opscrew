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
  containerAppsLeanMonthly: 8,
  containerAppsBalancedMonthly: 24,
  containerAppsHaMonthly: 48,
  /**
   * What Azure bills beside an environment in a network of its own: a Standard load balancer and two
   * public addresses. https://learn.microsoft.com/azure/container-apps/custom-virtual-networks#managed-resources
   */
  containerAppsNetworkMonthly: 25.55,
  appServiceB1Monthly: 12.41,
  appServiceP0v3Monthly: 56.58,
  /** `Standard_B2ats_v2` 6.86, its 32 GB disk 1.54 and its public address 3.65. */
  vmComposeB2atsMonthly: 12.05,
  // Each database with 32 GB of storage, 3.68 a month.
  flexiblePostgresB1msMonthly: 16.09,
  flexiblePostgresB2sMonthly: 53.32,
  flexiblePostgresB2msMonthly: 102.96,
  flexiblePostgresD2dsSingleMonthly: 133.62,
  flexibleMysqlB1msMonthly: 16.09,
  flexibleMysqlD2adsSingleMonthly: 128.51,
  managedRedisB0Monthly: 11.68,
  managedRedisB1Monthly: 23.36,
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

/** What `service` costs a month in `region`; `currentUsd` for one whose price isn't listed here. */
export function azureComponentUsd(
  name: string,
  service: string,
  config: Readonly<Record<string, string | number | boolean>>,
  currentUsd: number,
  region: string,
): number {
  const rates = AZURE_UNIT_RATES_USD;
  const priced = (monthly: number) => regionalUsd(monthly, region);
  if (name === "network") return config.natGateway === true ? priced(rates.natGatewayMonthly) : 0;
  if (name === "edge") {
    return service === "azure-front-door" ? priced(rates.frontDoorStandardMonthly) : 0;
  }
  if (name === "compute") {
    if (service === "app-service") {
      return priced(
        config.sku === "P0v3" ? rates.appServiceP0v3Monthly : rates.appServiceB1Monthly,
      );
    }
    if (service === "vm-compose") return priced(rates.vmComposeB2atsMonthly);
    if (service === "container-apps") {
      const min = typeof config.minReplicas === "number" ? config.minReplicas : 0;
      const copies =
        min >= 2
          ? rates.containerAppsHaMonthly
          : min === 1
            ? rates.containerAppsBalancedMonthly
            : rates.containerAppsLeanMonthly;
      return priced(copies + rates.containerAppsNetworkMonthly);
    }
  }
  const servers = config.zoneRedundant === true ? 2 : 1;
  if (name === "database" && service === "flexible-postgres") {
    const sizes: Readonly<Record<string, number>> = {
      B_Standard_B2s: rates.flexiblePostgresB2sMonthly,
      B_Standard_B2ms: rates.flexiblePostgresB2msMonthly,
      GP_Standard_D2ds_v5: rates.flexiblePostgresD2dsSingleMonthly,
    };
    const server = sizes[String(config.sku)] ?? rates.flexiblePostgresB1msMonthly;
    return priced(server * servers + rates.privateDnsZoneMonthly);
  }
  if (name === "database" && service === "flexible-mysql") {
    const server =
      config.sku === "B_Standard_B1ms" && servers === 1
        ? rates.flexibleMysqlB1msMonthly
        : rates.flexibleMysqlD2adsSingleMonthly;
    return priced(server * servers + rates.privateDnsZoneMonthly);
  }
  const privateAddress = rates.privateEndpointMonthly + rates.privateDnsZoneMonthly;
  if (name === "cache" && service === "managed-redis") {
    const nodes: Readonly<Record<string, number>> = {
      Balanced_B0: rates.managedRedisB0Monthly,
      Balanced_B1: rates.managedRedisB1Monthly,
    };
    const node = nodes[String(config.sku)];
    if (node === undefined) return currentUsd;
    return priced(node * (config.highAvailability === true ? 2 : 1) + privateAddress);
  }
  if (name === "storage" && service === "blob-storage") {
    const stored =
      config.replication === "GRS" ? rates.blobStorageGrsMonthly : rates.blobStorageLrsMonthly;
    return priced(stored + privateAddress);
  }
  return currentUsd;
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
