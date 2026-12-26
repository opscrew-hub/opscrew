/**
 * Deterministic Azure managed-services architecture designer (Feature 038, T3802).
 *
 * Maps `ProjectFacts` + `Requirements` onto `lean`, `balanced`, or `production-ha` presets,
 * honoring user pins (`region`, `budgetCapUsd`, `noNat`, `noFrontDoor`, `existingVnetId`,
 * `existingDb`, `keepCloudflareDns`) and always using Azure Managed Redis (never retiring
 * `azurerm_redis_cache`).
 */
import type {
  AzureComponentDecision,
  AzureComputeKind,
  AzurePins,
  AzurePreset,
  AzureTarget,
  ProjectFacts,
  Requirements,
} from "@opscrew/plan-schema";
import {
  AZURE_UNIT_RATES_USD,
  azureComponentUsd,
  azureRegionFor,
  estimateAzureMonthlyCost,
  regionalUsd,
} from "./pricing";
import { StandaloneAzureTargetSchema } from "./schema";

export interface DesignAzureInput {
  readonly facts: ProjectFacts;
  readonly requirements: Requirements;
  readonly preset?: AzurePreset;
  readonly pins?: Partial<AzurePins>;
  /** The app has workers or scheduled jobs, which App Service doesn't run (feature 110). */
  readonly runsWorkers?: boolean;
}

export interface DesignAzureResult {
  readonly target: AzureTarget;
  readonly totalMonthlyUsd: number;
  readonly warnings: readonly string[];
}

export function defaultAzurePreset(requirements: Requirements): AzurePreset {
  if (requirements.uptime === "high" || requirements.expectedMonthlyUsers === ">100k") {
    return "production-ha";
  }
  if (
    requirements.uptime === "best-effort" ||
    requirements.expectedMonthlyUsers === "<1k" ||
    requirements.budgetMonthly.amount <= 45
  ) {
    return "lean";
  }
  return "balanced";
}

function hasService(facts: ProjectFacts, ...kinds: readonly string[]): boolean {
  const detected = facts.services ?? [];
  return detected.some((s) => kinds.includes(s.kind));
}

const NETWORK_PRICE = `About $${Math.round(AZURE_UNIT_RATES_USD.containerAppsNetworkMonthly)} a month of the price is the load balancer and the two addresses that Azure adds for an app in a network of its own.`;

/** The settings `service` starts with in `preset`, also when `--set` chooses it. */
export function azureComputeDefaults(
  service: string,
  preset: AzurePreset,
): AzureComponentDecision["config"] {
  if (service === "app-service") return { sku: "B1" };
  if (service !== "container-apps") return {};
  return {
    lean: { minReplicas: 0, maxReplicas: 3, cpu: 0.5, memoryGb: 1 },
    balanced: { minReplicas: 1, maxReplicas: 6, cpu: 0.5, memoryGb: 1 },
    "production-ha": { minReplicas: 2, maxReplicas: 10, cpu: 1, memoryGb: 2, zoneRedundant: true },
  }[preset];
}

/** The compute OpsCrew starts with, why, and why not the others. */
const COMPUTE: Readonly<
  Record<
    AzurePreset,
    {
      readonly kind: AzureComputeKind;
      readonly why: string;
      readonly whyNot: Partial<Record<AzureComputeKind, string>>;
    }
  >
> = {
  lean: {
    kind: "app-service",
    why: "Azure App Service on one small server (B1), which Azure keeps up to date, with HTTPS: a fixed price, and the app is always awake. Each deploy stops the app for a minute or two.",
    whyNot: {
      "container-apps": `Its deploys have no gap, and it costs more. ${NETWORK_PRICE}`,
      "vm-compose":
        "A server of your own to keep up to date, for about the same price. Each deploy restarts the app there too.",
    },
  },
  balanced: {
    kind: "container-apps",
    why: `Azure Container Apps with one copy of the app always running, and up to six under load. Deploys have no gap: the old version answers until the new one is ready. ${NETWORK_PRICE}`,
    whyNot: {
      "app-service":
        "It costs less, but it is one small server without a second copy, and each deploy stops the app for a minute or two.",
    },
  },
  "production-ha": {
    kind: "container-apps",
    why: `Azure Container Apps with two copies of the app or more, in different zones of the region. Deploys have no gap: the old version answers until the new one is ready. ${NETWORK_PRICE}`,
    whyNot: {
      "app-service":
        "It costs less, but it is one small server without a second copy, and each deploy stops the app for a minute or two.",
    },
  },
};

/** Instead of App Service, for an app with workers or scheduled jobs. */
const SERVER: (typeof COMPUTE)[AzurePreset] = {
  kind: "vm-compose",
  why: "One server of your own, which runs the app with its workers and scheduled jobs in Docker Compose, for the lowest price that runs them all. Each deploy restarts the app for a moment.",
  whyNot: {
    "app-service": "It runs no workers and no scheduled jobs.",
  },
};

function selectCompute(
  preset: AzurePreset,
  region: string,
  runsWorkers: boolean,
): {
  kind: AzureComputeKind;
  decision: AzureComponentDecision;
} {
  const { kind, why, whyNot } = preset === "lean" && runsWorkers ? SERVER : COMPUTE[preset];
  const priced = (service: string) =>
    azureComponentUsd("compute", service, azureComputeDefaults(service, preset), 0, region);
  return {
    kind,
    decision: {
      service: kind,
      why,
      alternatives: Object.entries(whyNot).map(([service, reason]) => ({
        service,
        monthlyCostUsd: priced(service),
        whyNot: reason,
      })),
      monthlyCostUsd: priced(kind),
      config: azureComputeDefaults(kind, preset),
    },
  };
}

export function designAzureTarget(input: DesignAzureInput): DesignAzureResult {
  const preset = input.preset ?? defaultAzurePreset(input.requirements);
  const pins: AzurePins = {
    ...(input.pins ?? {}),
  };
  const region = pins.region ?? azureRegionFor(input.requirements.region ?? "us-east").id;
  const compute = selectCompute(preset, region, input.runsWorkers === true);

  const components: Record<string, AzureComponentDecision> = {
    compute: compute.decision,
    network: {
      service: "vnet-private-delegation",
      why: "Private VNet with delegated DB subnet and zero NAT Gateway fixed cost (~$37/mo saved).",
      alternatives: [
        {
          service: "vnet-nat-gateway",
          monthlyCostUsd: regionalUsd(AZURE_UNIT_RATES_USD.natGatewayMonthly, region),
          whyNot: "Adds ~$37/mo fixed charge; only needed when static outbound IP is mandatory.",
        },
      ],
      monthlyCostUsd: 0,
      config: { natGateway: false, privateDnsZone: true },
    },
    registry: {
      service: "container-registry",
      why: "Azure Container Registry Basic (10 GB): your own registry for the app's image, which the app reads with its managed identity, so the image stays private and no registry password is stored.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(AZURE_UNIT_RATES_USD.containerRegistryBasicMonthly, region),
      config: { sku: "Basic" },
    },
    secrets: {
      service: "key-vault",
      why: "Azure Key Vault Standard ($0/mo base) with RBAC and purge protection; values populated out-of-band (never in .tfstate).",
      alternatives: [],
      monthlyCostUsd: regionalUsd(AZURE_UNIT_RATES_USD.keyVaultStandardMonthly, region),
      config: { rbacAuthorization: true, purgeProtection: true },
    },
    observability: {
      service: "log-analytics",
      why: "Azure Monitor Log Analytics workspace (5 GB/mo free allowance) with explicit retention cap.",
      alternatives: [],
      monthlyCostUsd: regionalUsd(AZURE_UNIT_RATES_USD.logAnalyticsMonthly, region),
      config: { retentionDays: preset === "production-ha" ? 90 : 30 },
    },
  };

  // Database
  const wantsPostgres = hasService(input.facts, "postgres", "supabase");
  const wantsMysql = !wantsPostgres && hasService(input.facts, "mysql", "mariadb");
  if ((wantsPostgres || wantsMysql) && pins.existingDb === undefined) {
    if (wantsPostgres) {
      const sku =
        preset === "lean"
          ? "B_Standard_B1ms"
          : preset === "balanced"
            ? "B_Standard_B2s"
            : "GP_Standard_D2ds_v5";
      components.database = {
        service: "flexible-postgres",
        why:
          preset === "production-ha"
            ? "Azure Database for PostgreSQL Flexible Server with zone-redundant HA, private VNet delegation, and geo-redundant backups."
            : "Azure Database for PostgreSQL Flexible Server in a private delegated VNet subnet with automated backups.",
        alternatives: [],
        monthlyCostUsd: 0,
        config: {
          sku,
          zoneRedundant: preset === "production-ha",
          backupRetentionDays: preset === "production-ha" ? 35 : 7,
          storageGb: 32,
        },
      };
    } else {
      const sku = preset === "lean" ? "B_Standard_B1ms" : "GP_Standard_D2ads_v5";
      components.database = {
        service: "flexible-mysql",
        why: "Azure Database for MySQL Flexible Server in a private delegated VNet subnet with automated backups.",
        alternatives: [],
        monthlyCostUsd: 0,
        config: {
          sku,
          zoneRedundant: preset === "production-ha",
          backupRetentionDays: preset === "production-ha" ? 35 : 7,
          storageGb: 32,
        },
      };
    }
  }

  // Cache — ALWAYS Azure Managed Redis (`azurerm_managed_redis`), NEVER retiring `azurerm_redis_cache`
  if (hasService(input.facts, "redis")) {
    const ha = preset === "production-ha";
    components.cache = {
      service: "managed-redis",
      why: "Azure Managed Redis (azurerm_managed_redis) replaces retiring Azure Cache for Redis with private VNet access; any Redis client signs in with the cache's own key.",
      alternatives: [
        {
          service: "azure-cache-for-redis",
          monthlyCostUsd: regionalUsd(16, region),
          whyNot:
            "Retiring SKU (azurerm_redis_cache); blocked by OpsCrew's noRetiringRedis guardrail.",
        },
      ],
      monthlyCostUsd: 0,
      config: {
        sku: ha ? "Balanced_B1" : "Balanced_B0",
        highAvailability: ha,
      },
    };
  }

  // Object storage
  if (hasService(input.facts, "s3")) {
    const grs = preset === "production-ha";
    components.storage = {
      service: "blob-storage",
      why: "Azure Blob Storage, reached only from inside the app's network (TLS 1.2+, no shared keys): the app signs in with its managed identity.",
      alternatives: [],
      monthlyCostUsd: 0,
      config: { replication: grs ? "GRS" : "LRS", publicAccess: false },
    };
  }

  // Edge / CDN — avoid $35/mo Front Door on lean/balanced or when Cloudflare DNS is kept
  const keepCloudflare =
    pins.keepCloudflareDns === true || input.requirements.dnsProvider === "cloudflare";
  if (preset === "production-ha" && pins.noFrontDoor !== true && !keepCloudflare) {
    components.edge = {
      service: "azure-front-door",
      why: "Azure Front Door Standard provides global Anycast HTTPS, WAF, and origin shielding for HA workloads.",
      alternatives: [
        {
          service: "cloudflare-edge",
          monthlyCostUsd: 0,
          whyNot:
            "Available at $0/mo if DNS stays on Cloudflare (`--set pins.keepCloudflareDns=true`).",
        },
      ],
      monthlyCostUsd: 0,
      config: { sku: "Standard_AzureFrontDoor" },
    };
  } else {
    components.edge = {
      service: keepCloudflare ? "cloudflare-edge" : "built-in-tls",
      why: keepCloudflare
        ? "Keeps Cloudflare DNS + proxy at $0/mo (with `asuid` custom-domain TXT record DNS-only) and avoids $35/mo Front Door."
        : "Uses the HTTPS certificate that comes with the app's compute at $0/mo and avoids $35/mo Azure Front Door base cost.",
      alternatives: [
        {
          service: "azure-front-door",
          monthlyCostUsd: regionalUsd(AZURE_UNIT_RATES_USD.frontDoorStandardMonthly, region),
          whyNot: "Adds $35/mo base fee; unnecessary when built-in TLS or Cloudflare is active.",
        },
      ],
      monthlyCostUsd: 0,
      config: { frontDoor: false },
    };
  }

  // The same prices as after a later `--set`.
  for (const [name, one] of Object.entries(components)) {
    const { service, config, monthlyCostUsd } = one;
    one.monthlyCostUsd = azureComponentUsd(name, service, config, monthlyCostUsd, region);
  }

  const target: AzureTarget = StandaloneAzureTargetSchema.parse({
    provider: "azure",
    mode: "azure-managed",
    region,
    preset,
    compute: compute.kind,
    components,
    pins,
    observability: {
      logsRetentionDays: preset === "production-ha" ? 90 : 30,
      applicationInsights: preset === "production-ha",
      alerts: true,
      managedGrafana: false,
    },
  });

  const estimate = estimateAzureMonthlyCost(target);
  const unmet = [
    ...(components.storage === undefined
      ? []
      : [
          "Azure Blob Storage doesn't speak S3: the app's S3 client can't use it. Read and write files with Azure's own SDK (`@azure/storage-blob`, for example), which signs in with the app's managed identity, or keep the S3 storage you have and give the app its settings.",
        ]),
    ...(hasService(input.facts, "amqp")
      ? [
          "The app uses a message queue (AMQP), and OpsCrew doesn't set one up on Azure, so it is not in the price. Use a broker of your own, such as Azure Service Bus or RabbitMQ, and give the app its address as a setting.",
        ]
      : []),
  ];
  return {
    target,
    totalMonthlyUsd: estimate.totalMonthlyUsd,
    warnings: [...estimate.warnings, ...unmet],
  };
}
