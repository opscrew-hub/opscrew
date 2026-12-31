/**
 * Vendored readable OpenTofu/Terraform HCL renderer for Microsoft Azure (Feature 038, T3803).
 *
 * Targets `hashicorp/azurerm ~> 5.0` (5.15.0+). Incorporates every security & operational guardrail:
 * - `storage_use_azuread = true` on `provider "azurerm"` (works with `shared_access_key_enabled = false`)
 * - Separate `deploy` (CI/CD OIDC) and `runtime` (app) User-Assigned Managed Identities so CI never
 *   gets Key Vault secret read access; current OpsCrew principal receives `Key Vault Secrets Officer`
 * - Exact wildcard-free GitHub OIDC `azurerm_federated_identity_credential` (`user_assigned_identity_id`)
 * - Container Apps Consumption `workload_profile` + `lifecycle { ignore_changes }` on what each deploy
 *   sets: the image, the environment and the references to the Key Vault's secrets
 * - The app's own container registry, read with its managed identity (issue #540)
 * - Dedicated renderers for `container-apps`, `app-service`, and `vm-compose` (a public IP with a
 *   name at Azure, web ports only; each deploy sets up Docker Compose there, `../server.ts`)
 * - Private PostgreSQL/MySQL Flexible Server with AAD admin and a password login, automatic GP SKU
 *   upgrade for HA, and private endpoints + RBAC for Azure Managed Redis and Blob Storage
 * - Complete Azure Front Door origin group + origin + route when `azure-front-door` is selected
 * - `asuid_validation_records` (`sensitive = true`) for both Container Apps and App Service
 * - The domain's binding and managed certificate on Container Apps or App Service
 *   (`custom-domain.tf`) once `compute.config.customDomain` is set
 */
import type {
  ManagedCloudDataTask,
  ManagedCloudDeployedDatabase,
  ManagedCloudFileRules,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
} from "@opscrew/contracts";
import type { AzureTarget } from "@opscrew/plan-schema";
import {
  AzureProviderError,
  azureAppResourceName,
  azureLogWorkspaceName,
  azureResourceGroupName,
  azureRuntimeIdentityName,
  azureServerAddressName,
  azureUniqueNames,
  OLD_VERSIONS_RULE,
} from "../connector";
import { azurePostgresExtensions } from "../extensions";
import { LEAST_FILE_VERSION_DAYS } from "../files-program";
import { type AzureProcesses, renderProcessesTf } from "../processes";
import { requireAzureRelease } from "../release";
import { azureDatabaseTls, hasOwnRegistry } from "../services";
import {
  azureCacheSize,
  azureContainerAppSize,
  azureDatabaseSize,
  azureServicePlanSku,
  azureStorageReplication,
  azureVmSize,
  checkAzureDatabaseDisk,
  DATA_SUBNET,
} from "../sizes";
import { hclString } from "../text";
import { dataTaskPlace, renderDataTask } from "./data-task";
import { filesTaskPlace, renderFilesTask } from "./files-task";
import { hasOwnEnvironment, inJob, renderRelease } from "./release";

export { hclString };

export const AZURE_PROVIDER_VERSION = "~> 5.0";

/** The database's administrator, whose password OpsCrew sets, and the database it makes. */
const DATABASE_USER = "opscrew";
const DATABASE_NAME = "app";
/** Azure Managed Redis's one port. */
const CACHE_PORT = 10000;

export interface RenderAzureHclContext {
  readonly appName: string;
  readonly environment: string;
  readonly target: AzureTarget;
  readonly domain?: string;
  readonly dnsProvider?: string;
  readonly containerPort?: number;
  /**
   * The app's plain, non-secret environment variables (the contract's `appEnv`): Container Apps'
   * container gets each; any other compute refuses them ({@link checkedAzureAppEnv}).
   */
  readonly appEnv?: Readonly<Record<string, string>>;
  /** The app's secret variables' names, which `appEnv` may never hold. */
  readonly secretNames?: readonly string[];
  /** Container Apps' `termination_grace_period_seconds`; absent: the platform's default (30). */
  readonly stopGraceSeconds?: number;
  /** The app's enabled workers and scheduled jobs, which Container Apps runs beside the app. */
  readonly workers?: AzureProcesses["workers"];
  readonly jobs?: AzureProcesses["jobs"];
  /** What the data task of the app's database runs (feature 104). Absent: no such task. */
  readonly dataTask?: ManagedCloudDataTask;
  /** The app's release command, which runs in a job of its own. Absent: the app has none. */
  readonly release?: ManagedCloudRelease;
  /** Node's image, for the task that puts files back (feature 104). Absent: no such task. */
  readonly filesImage?: string;
  /** The rules already on the bucket (the contract's `fileRules`). */
  readonly fileRules?: ManagedCloudFileRules;
  /** The app's bucket that is there already (the contract's `keptBucket`). */
  readonly keptBucket?: string;
  /** What the state holds (the contract's `stateResources`). */
  readonly stateResources?: readonly string[];
  /** The database the app has already (the contract's `deployedDatabase`). */
  readonly deployedDatabase?: ManagedCloudDeployedDatabase;
  readonly github: {
    readonly owner: string;
    readonly repo: string;
    /** The repository in the token's subject (the contract's `githubSubjectRepo`). */
    readonly subjectRepo?: string;
    readonly environmentName?: string;
    readonly branch?: string;
  };
}

/** Builds an exact, wildcard-free GitHub OIDC `sub` claim pinned to repo + environment. */
export function azureGithubOidcSubject(github: RenderAzureHclContext["github"]): string {
  const env = github.environmentName?.trim();
  const repoSlug = github.subjectRepo ?? `${github.owner}/${github.repo}`;
  if (env !== undefined && env.length > 0) {
    return `repo:${repoSlug}:environment:${env}`;
  }
  return `repo:${repoSlug}:ref:refs/heads/${github.branch ?? "main"}`;
}

const DEFAULT_PORT = 3000;

/** The registry of Microsoft's sample images. */
const SAMPLE_REGISTRY = "mcr.microsoft.com";

/**
 * What answers until the first deploy: a sample that listens on the port in `ASPNETCORE_HTTP_PORTS`,
 * so on the app's own. It doesn't run as root, which port 80 can need; the other listens only there.
 */
function sampleImage(port: number): string {
  return `${SAMPLE_REGISTRY}/${port === 80 ? "azuredocs/containerapps-helloworld:latest" : "dotnet/samples:aspnetapp"}`;
}

/** The names that the subscription is part of, as the files work them out. */
const uniqueNames = (ctx: RenderAzureHclContext) =>
  azureUniqueNames(ctx.appName, ctx.environment, "${local.unique}");

/** The subnets the app gets, with the setting that gives each its range in an existing network. */
const SUBNETS = {
  app: {
    variable: "app_subnet_cidr",
    setting: "appSubnetCidr",
    range: "10.42.0.0/23",
    what: "The range of the app's own subnet.",
  },
  db: {
    variable: "db_subnet_cidr",
    setting: "dbSubnetCidr",
    range: "10.42.10.0/24",
    what: "The range of the subnet that only the database server is in.",
  },
  pe: {
    variable: "pe_subnet_cidr",
    setting: "privateEndpointSubnetCidr",
    range: "10.42.12.0/24",
    what: "The range of the subnet with the private addresses of the storage and the cache.",
  },
  data: {
    variable: "data_subnet_cidr",
    setting: DATA_SUBNET.setting,
    range: DATA_SUBNET.range,
    what: "The range of the subnet that only OpsCrew's data task is in.",
  },
} as const;

/**
 * What Azure uses inside a Container Apps environment, so its subnet can't have any of it.
 * https://learn.microsoft.com/azure/container-apps/custom-virtual-networks#subnet-address-range-restrictions
 */
const CONTAINER_APPS_RANGES = [
  "169.254.0.0/16",
  "172.30.0.0/16",
  "172.31.0.0/16",
  "192.0.2.0/24",
  "100.100.0.0/17",
  "100.100.128.0/19",
  "100.100.160.0/19",
  "100.100.192.0/19",
];

const RANGE = /^(?:\d{1,3}\.){3}\d{1,3}\/(?:1\d|2\d)$/;

/** The range the plan gives a subnet: its own only in a network that was there before the app. */
function subnetRange(ctx: RenderAzureHclContext, subnet: (typeof SUBNETS)[keyof typeof SUBNETS]) {
  const given = ctx.target.components.network?.config[subnet.setting];
  if (ctx.target.pins.existingVnetId === undefined || given === undefined) return subnet.range;
  if (typeof given !== "string" || !RANGE.test(given)) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `network.${subnet.setting} is ${String(given)}, which is no range of addresses for a subnet. Write one such as ${subnet.range}, inside your network and free there, then run opscrew design again.`,
    );
  }
  return given;
}

/** The Azure services the target's resources belong to: a new subscription has few of them on. */
function resourceProviders(ctx: RenderAzureHclContext): string[] {
  const { target } = ctx;
  const { database, cache, storage, edge } = target.components;
  const compute = {
    "container-apps": "Microsoft.App",
    "app-service": "Microsoft.Web",
    "vm-compose": "Microsoft.Compute",
  }[target.compute];
  return [
    compute,
    ...(hasOwnEnvironment(ctx) ? ["Microsoft.App"] : []),
    ...(cache === undefined ? [] : ["Microsoft.Cache"]),
    ...(edge?.service === "azure-front-door" ? ["Microsoft.Cdn"] : []),
    ...(hasOwnRegistry(target) ? ["Microsoft.ContainerRegistry"] : []),
    ...(database === undefined
      ? []
      : [
          database.service === "flexible-mysql"
            ? "Microsoft.DBforMySQL"
            : "Microsoft.DBforPostgreSQL",
        ]),
    // What an App Service app writes goes to the logs through it.
    ...(target.compute === "app-service" ? ["Microsoft.Insights"] : []),
    "Microsoft.KeyVault",
    "Microsoft.ManagedIdentity",
    "Microsoft.Network",
    "Microsoft.OperationalInsights",
    ...(storage === undefined ? [] : ["Microsoft.Storage"]),
  ].sort();
}

function renderVersionsTf(ctx: RenderAzureHclContext): string {
  const database = ctx.target.components.database !== undefined;
  const cache = ctx.target.components.cache !== undefined;
  const random = database
    ? `
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }`
    : "";
  const azapi = cache
    ? `
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.4"
    }`
    : "";
  return `# Generated by OpsCrew (@opscrew/provider-azure, Feature 038)
terraform {
  required_version = ">= ${database ? "1.11.0" : "1.6.0"}"

  required_providers {${azapi}
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ${hclString(AZURE_PROVIDER_VERSION)}
    }${random}
  }
}

provider "azurerm" {
  storage_use_azuread = true

  # Turned on in the subscription when they aren't yet.
  resource_providers_to_register = [
${resourceProviders(ctx)
  .map((name) => `    ${hclString(name)},`)
  .join("\n")}
  ]

  features {
    key_vault {
      purge_soft_delete_on_destroy = false
    }
  }
}
${
  cache
    ? `
provider "azapi" {}
`
    : ""
}`;
}

function renderVariablesTf(ctx: RenderAzureHclContext): string {
  const port = ctx.containerPort ?? DEFAULT_PORT;
  return `variable "app_name" {
  type        = string
  description = "Application name."
  default     = ${hclString(ctx.appName)}
}

variable "environment" {
  type        = string
  description = "Deployment environment name."
  default     = ${hclString(ctx.environment)}
}

variable "location" {
  type        = string
  description = "Azure region."
  default     = ${hclString(ctx.target.region)}
}

variable "container_image" {
  type        = string
  description = "The image before the first deploy, which then sets the app's own (GitHub Actions OIDC)."
  default     = ${hclString(sampleImage(port))}
}

variable "container_port" {
  type        = number
  description = "Application HTTP port inside the container."
  default     = ${port}
}

${Object.values(SUBNETS)
  .filter((subnet) => subnet !== SUBNETS.data || hasOwnEnvironment(ctx))
  .map(
    (subnet) => `variable "${subnet.variable}" {
  type        = string
  description = ${hclString(subnet === SUBNETS.data && inJob(ctx) ? "The range of the subnet that only OpsCrew's own jobs are in." : subnet.what)}
  default     = ${hclString(subnetRange(ctx, subnet))}
}
`,
  )
  .join("\n")}
variable "ssh_public_key" {
  type        = string
  description = "The key Azure wants for a new vm-compose server. Port 22 is closed, and nobody has this key's other half: OpsCrew deploys through Azure's Run Command."
  default     = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl opscrew-placeholder"
}
`;
}

function renderMainTf(ctx: RenderAzureHclContext): string {
  const rgName = azureResourceGroupName(ctx.appName, ctx.environment);
  const logName = azureLogWorkspaceName(ctx.appName, ctx.environment);
  const retention = ctx.target.observability.logsRetentionDays;

  return `data "azurerm_client_config" "current" {}

# No two Azure customers can share the names of a Key Vault, a database server, a registry, a storage
# account or a web app, so each has this part: the subscription, the app and the environment. The
# deploy workflow works out the same.
locals {
  unique = substr(sha256("${"$"}{lower(data.azurerm_client_config.current.subscription_id)}/${hclString(`${ctx.appName}/${ctx.environment}`).slice(1, -1)}"), 0, 8)
}

${
  ctx.keptBucket === undefined
    ? ""
    : `# The app's storage account from before is still there, with its files, in its resource group.
import {
  to = azurerm_resource_group.app
  id = "/subscriptions/${"$"}{data.azurerm_client_config.current.subscription_id}/resourceGroups/${rgName}"
}

import {
  to = azurerm_storage_account.app
  id = "/subscriptions/${"$"}{data.azurerm_client_config.current.subscription_id}/resourceGroups/${rgName}/providers/Microsoft.Storage/storageAccounts/${ctx.keptBucket}"
}

`
}resource "azurerm_resource_group" "app" {
  name     = ${hclString(rgName)}
  location = var.location

  tags = {
    managed_by  = "opscrew"
    app         = var.app_name
    environment = var.environment
    preset      = ${hclString(ctx.target.preset)}
  }
}

resource "azurerm_log_analytics_workspace" "app" {
  name                = ${hclString(logName)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  sku                 = "PerGB2018"
  retention_in_days   = ${retention}
}
${hasOwnRegistry(ctx.target) ? renderRegistry(ctx) : ""}`;
}

/** The app's own registry, which the deploy pushes to and the app reads, each with its identity. */
function renderRegistry(ctx: RenderAzureHclContext): string {
  return `
resource "azurerm_container_registry" "app" {
  name                = "${uniqueNames(ctx).registry}"
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  sku                 = "Basic"
  admin_enabled       = false
}
`;
}

/** Whether the app has something behind a private endpoint. */
const hasPrivateEndpoints = (target: AzureTarget) =>
  target.components.storage !== undefined || target.components.cache !== undefined;

/**
 * What a plan checks of a network that was there before the app: a subnet's range outside it, or
 * over another's, is refused before the approval, not in the middle of an apply.
 */
function renderNetworkCheck(
  subnets: readonly (keyof typeof SUBNETS)[],
  names: readonly string[],
  containerApps: "app" | "data" | undefined,
) {
  const same = (a: string, b: string, length: string) =>
    `cidrhost("${"$"}{split("/", ${a})[0]}/${"$"}{${length}}", 0) == cidrhost("${"$"}{split("/", ${b})[0]}/${"$"}{${length}}", 0)`;
  const settings = subnets.map(
    (one) => [`"network.${SUBNETS[one].setting}"`, SUBNETS[one].variable] as const,
  );
  const width = Math.max(...settings.map(([setting]) => setting.length));
  const length = (range: string) => `tonumber(split("/", ${range})[1])`;
  const { variable, setting } = SUBNETS[containerApps ?? "app"];
  const app = `var.${variable}`;
  const refused = `network.${setting} (${"$"}{${app}})`;
  const forContainerApps = containerApps
    ? `
    [
      for range in [${CONTAINER_APPS_RANGES.map(hclString).join(", ")}] : "${refused} overlaps ${"$"}{range}, which Azure keeps for Container Apps"
      if ${same(app, "range", `min(${length(app)}, ${length("range")})`)}
    ],
    ${length(app)} <= 27 ? [] : ["${refused} is too small: Container Apps needs a /27 or larger"],`
    : "";
  return `
data "azurerm_subnet" "others" {
  for_each = setsubtract(data.azurerm_virtual_network.existing.subnets, [${names.map(hclString).join(", ")}])

  name                 = each.value
  virtual_network_name = local.vnet_name
  resource_group_name  = local.vnet_rg_name
}

locals {
  own_ranges = {
${settings.map(([setting, variable]) => `    ${setting.padEnd(width)} = var.${variable}`).join("\n")}
  }
  network_ranges = [for range in data.azurerm_virtual_network.existing.address_space : range if !strcontains(range, ":")]
  taken_ranges = flatten([
    for name, subnet in data.azurerm_subnet.others : [
      for range in subnet.address_prefixes : { by = "the subnet ${"$"}{name}", range = range } if !strcontains(range, ":")
    ]
  ])
  range_problems = concat(
    [
      for setting, own in local.own_ranges : "${"$"}{setting} (${"$"}{own}) is outside the network's ${"$"}{join(", ", local.network_ranges)}"
      if !anytrue([for range in local.network_ranges : ${length("range")} <= ${length("own")} && ${same("own", "range", length("range"))}])
    ],
    flatten([
      for setting, own in local.own_ranges : [
        for taken in concat(local.taken_ranges, [for other, range in local.own_ranges : { by = other, range = range } if other != setting]) :
        "${"$"}{setting} (${"$"}{own}) overlaps ${"$"}{taken.by} (${"$"}{taken.range})"
        if ${same("own", "taken.range", `min(${length("own")}, ${length("taken.range")})`)}
      ]
    ]),${forContainerApps}
  )
}
`;
}

function renderNetworkTf(ctx: RenderAzureHclContext): string {
  const existingVnetId = ctx.target.pins.existingVnetId;
  const hasDb = ctx.target.components.database !== undefined;
  const publicDb = ctx.target.guardrails.privateDatabase === false;
  const needsPrivateDbSubnet = hasDb && !publicDb;
  const isMysql = ctx.target.components.database?.service === "flexible-mysql";
  const privateEndpoints = hasPrivateEndpoints(ctx.target);
  const natEnabled = ctx.target.components.network?.config.natGateway === true;
  // Several apps can be in a network that was there before them.
  const subnetName = (subnet: keyof typeof SUBNETS) =>
    `snet-${subnet}${existingVnetId === undefined ? "" : `-${ctx.appName}-${ctx.environment}`}`;
  const ownData = hasOwnEnvironment(ctx);
  const wanted = { app: true, db: needsPrivateDbSubnet, pe: privateEndpoints, data: ownData };
  const subnets = (["app", "db", "pe", "data"] as const).filter((one) => wanted[one]);
  const networkCheck =
    existingVnetId === undefined
      ? ""
      : renderNetworkCheck(
          subnets,
          subnets.map(subnetName),
          ctx.target.compute === "container-apps" ? "app" : ownData ? "data" : undefined,
        );
  const refusal =
    existingVnetId === undefined
      ? ""
      : `

  lifecycle {
    precondition {
      condition     = data.azurerm_virtual_network.existing.location == azurerm_resource_group.app.location
      error_message = "The network ${"$"}{local.vnet_name} is in ${"$"}{data.azurerm_virtual_network.existing.location}, and Azure puts an app only in a network of its own region (${"$"}{var.location}). Run opscrew design again with --set region=${"$"}{data.azurerm_virtual_network.existing.location}, or with a network in ${"$"}{var.location}. Nothing was changed."
    }

    precondition {
      condition     = length(local.range_problems) == 0
      error_message = "The app doesn't fit in the network ${"$"}{local.vnet_name} like this: ${"$"}{join("; ", local.range_problems)}. Run opscrew design again with a free range of that network for each subnet: ${subnets.map((one) => `--set network.${SUBNETS[one].setting}=<range>`).join(" ")}. Nothing was changed."
    }
  }`;
  const vnetName = `vnet-opscrew-${ctx.appName}-${ctx.environment}`.slice(0, 64);

  const vnetBlock =
    existingVnetId !== undefined
      ? `locals {
  existing_vnet_parts = split("/", ${hclString(existingVnetId)})
  vnet_rg_name        = local.existing_vnet_parts[4]
  vnet_name           = local.existing_vnet_parts[8]
}

data "azurerm_virtual_network" "existing" {
  name                = local.vnet_name
  resource_group_name = local.vnet_rg_name

  lifecycle {
    precondition {
      condition     = lower(local.existing_vnet_parts[2]) == lower(data.azurerm_client_config.current.subscription_id)
      error_message = "The network ${"$"}{local.vnet_name} is in the Azure subscription ${"$"}{local.existing_vnet_parts[2]}, and OpsCrew works in ${"$"}{data.azurerm_client_config.current.subscription_id}. Run opscrew provision with AZURE_SUBSCRIPTION_ID set to the network's subscription, or run opscrew design again with --set pins.existingVnetId=<id> of a network in this one. Nothing was changed."
    }
  }
}

locals {
  active_vnet_id   = data.azurerm_virtual_network.existing.id
  active_vnet_name = data.azurerm_virtual_network.existing.name
  active_vnet_rg   = data.azurerm_virtual_network.existing.resource_group_name
}
`
      : `resource "azurerm_virtual_network" "app" {
  name                = ${hclString(vnetName)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  address_space       = ["10.42.0.0/16"]
}

locals {
  active_vnet_id   = azurerm_virtual_network.app.id
  active_vnet_name = azurerm_virtual_network.app.name
  active_vnet_rg   = azurerm_resource_group.app.name
}
`;

  const appSubnetDelegation =
    ctx.target.compute === "container-apps"
      ? `
  delegation {
    name = "aca-delegation"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }`
      : ctx.target.compute === "app-service"
        ? `
  delegation {
    name = "webapp-delegation"
    service_delegation {
      name    = "Microsoft.Web/serverFarms"
      actions = ["Microsoft.Network/virtualNetworks/subnets/action"]
    }
  }`
        : "";

  const nsgAssoc =
    ctx.target.compute !== "vm-compose"
      ? `
resource "azurerm_subnet_network_security_group_association" "app" {
  subnet_id                 = azurerm_subnet.app.id
  network_security_group_id = azurerm_network_security_group.app.id
}
`
      : "";

  // Caddy on the server gets its certificates over it, and leads plain HTTP to HTTPS.
  const httpRule =
    ctx.target.compute === "vm-compose"
      ? `

  security_rule {
    name                       = "AllowHttpInbound"
    priority                   = 110
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "80"
    source_address_prefix      = "Internet"
    destination_address_prefix = "*"
  }`
      : "";

  const dbBlock = needsPrivateDbSubnet
    ? `
resource "azurerm_subnet" "db" {
  name                 = ${hclString(subnetName("db"))}
  resource_group_name  = local.active_vnet_rg
  virtual_network_name = local.active_vnet_name
  address_prefixes     = [var.db_subnet_cidr]

  # Azure adds this one itself, for the server's backups: without it here, every plan would undo it.
  service_endpoint {
    service = "Microsoft.Storage"
  }

  delegation {
    name = "db-delegation"
    service_delegation {
      name    = ${hclString(isMysql ? "Microsoft.DBforMySQL/flexibleServers" : "Microsoft.DBforPostgreSQL/flexibleServers")}
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

resource "azurerm_private_dns_zone" "db" {
  name                = ${hclString(`${ctx.appName}-${ctx.environment}.private.${isMysql ? "mysql" : "postgres"}.database.azure.com`)}
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "db" {
  name                = "link-db-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.db.id
  virtual_network_id  = local.active_vnet_id
}
`
    : "";

  const peBlock = privateEndpoints
    ? `
resource "azurerm_subnet" "private_endpoints" {
  name                              = ${hclString(subnetName("pe"))}
  resource_group_name               = local.active_vnet_rg
  virtual_network_name              = local.active_vnet_name
  address_prefixes                  = [var.pe_subnet_cidr]
  private_endpoint_network_policies = "Disabled"
}
`
    : "";

  const dataBlock = ownData
    ? `
resource "azurerm_subnet" "data_task" {
  name                 = ${hclString(subnetName("data"))}
  resource_group_name  = local.active_vnet_rg
  virtual_network_name = local.active_vnet_name
  address_prefixes     = [var.data_subnet_cidr]

  delegation {
    name = "aca-delegation"
    service_delegation {
      name    = "Microsoft.App/environments"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}
`
    : "";

  const natBlock = natEnabled
    ? `
resource "azurerm_public_ip" "nat" {
  name                = ${hclString(`pip-nat-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  allocation_method   = "Static"
  sku                 = "Standard"
}

resource "azurerm_nat_gateway" "app" {
  name                = ${hclString(`nat-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  sku_name            = "Standard"
}

resource "azurerm_nat_gateway_public_ip_association" "app" {
  nat_gateway_id       = azurerm_nat_gateway.app.id
  public_ip_address_id = azurerm_public_ip.nat.id
}

resource "azurerm_subnet_nat_gateway_association" "app" {
  subnet_id      = azurerm_subnet.app.id
  nat_gateway_id = azurerm_nat_gateway.app.id
}
`
    : "";

  return `${vnetBlock}${networkCheck}
resource "azurerm_subnet" "app" {
  name                 = ${hclString(subnetName("app"))}
  resource_group_name  = local.active_vnet_rg
  virtual_network_name = local.active_vnet_name
  address_prefixes     = [var.app_subnet_cidr]${appSubnetDelegation}${refusal}
}

resource "azurerm_network_security_group" "app" {
  name                = ${hclString(`nsg-app-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name

  security_rule {
    name                       = "AllowHttpsInbound"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "443"
    source_address_prefix      = "Internet"
    destination_address_prefix = "*"
  }${httpRule}
}
${nsgAssoc}${dbBlock}${peBlock}${dataBlock}${natBlock}`;
}

function renderIamTf(ctx: RenderAzureHclContext): string {
  const subject = azureGithubOidcSubject(ctx.github);
  const deployRole =
    ctx.target.compute === "app-service"
      ? "Website Contributor"
      : ctx.target.compute === "vm-compose"
        ? "Virtual Machine Contributor"
        : "Container Apps Contributor";

  return `# Separate CI/CD deploy identity (no Key Vault read access) and app runtime identity.
resource "azurerm_user_assigned_identity" "deploy" {
  name                = ${hclString(`id-opscrew-deploy-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_user_assigned_identity" "runtime" {
  name                = ${hclString(azureRuntimeIdentityName(ctx.appName, ctx.environment))}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_federated_identity_credential" "github" {
  name                      = "github-actions-oidc"
  user_assigned_identity_id = azurerm_user_assigned_identity.deploy.id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = "https://token.actions.githubusercontent.com"
  subject                   = ${hclString(subject)}
}

resource "azurerm_role_assignment" "deploy_rg" {
  scope                = azurerm_resource_group.app.id
  role_definition_name = ${hclString(deployRole)}
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}

resource "azurerm_role_assignment" "deploy_assign_runtime_id" {
  scope                = azurerm_user_assigned_identity.runtime.id
  role_definition_name = "Managed Identity Operator"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}
${
  hasOwnRegistry(ctx.target)
    ? `
# The deploy pushes the app's image, and the app may only read it.
resource "azurerm_role_assignment" "deploy_registry_push" {
  scope                = azurerm_container_registry.app.id
  role_definition_name = "AcrPush"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}

resource "azurerm_role_assignment" "runtime_registry_pull" {
  scope                = azurerm_container_registry.app.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.runtime.principal_id
}
`
    : ""
}`;
}

function renderComputeTf(ctx: RenderAzureHclContext): string {
  const name = azureAppResourceName(ctx.appName, ctx.environment);
  const computeCfg = ctx.target.components.compute?.config ?? {};

  if (ctx.target.compute === "app-service") {
    const sku = azureServicePlanSku(computeCfg);
    return `resource "azurerm_service_plan" "app" {
  name                = ${hclString(`asp-${name}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  os_type             = "Linux"
  sku_name            = ${hclString(sku)}
}

resource "azurerm_linux_web_app" "app" {
  name                      = "${uniqueNames(ctx).webApp}"
  location                  = azurerm_resource_group.app.location
  resource_group_name       = azurerm_resource_group.app.name
  service_plan_id           = azurerm_service_plan.app.id
  https_only                = true
  virtual_network_subnet_id = azurerm_subnet.app.id

  # Nobody signs in to it with a password: a deploy has its own identity.
  ftp_publish_basic_authentication_enabled       = false
  webdeploy_publish_basic_authentication_enabled = false

  # Who reads the secrets that the app's settings refer to.
  key_vault_reference_identity_id = azurerm_user_assigned_identity.runtime.id

  # The sample's port. Each deploy sets the app's own settings.
  app_settings = {
    ASPNETCORE_HTTP_PORTS = var.container_port
    WEBSITES_PORT         = var.container_port
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }

  site_config {${
    hasOwnRegistry(ctx.target)
      ? `
    container_registry_use_managed_identity       = true
    container_registry_managed_identity_client_id = azurerm_user_assigned_identity.runtime.client_id
`
      : ""
  }${
    hasPrivateEndpoints(ctx.target)
      ? `
    # A Linux app reaches a private endpoint only with this.
    vnet_route_all_enabled = true
`
      : ""
  }
    application_stack {
      docker_image_name   = trimprefix(var.container_image, "${SAMPLE_REGISTRY}/")
      docker_registry_url = "https://${SAMPLE_REGISTRY}"
    }
  }

  lifecycle {
    ignore_changes = [app_settings, connection_string, site_config[0].application_stack]
  }
}

# What the app writes, and what Azure says of starting it, where OpsCrew's logs command reads them.
resource "azurerm_monitor_diagnostic_setting" "app" {
  name                       = "opscrew-logs"
  target_resource_id         = azurerm_linux_web_app.app.id
  log_analytics_workspace_id = azurerm_log_analytics_workspace.app.id

  enabled_log {
    category = "AppServiceConsoleLogs"
  }

  enabled_log {
    category = "AppServicePlatformLogs"
  }
}

locals {
  app_fqdn = azurerm_linux_web_app.app.default_hostname
}
`;
  }

  if (ctx.target.compute === "vm-compose") {
    const size = azureVmSize(computeCfg);
    return `# The server's name at Azure, which its certificate needs: unique in the region, so the subscription
# is part of it.
resource "azurerm_public_ip" "app" {
  name                = ${hclString(azureServerAddressName(ctx.appName, ctx.environment))}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  allocation_method   = "Static"
  sku                 = "Standard"
  domain_name_label   = "${name}-${"$"}{local.unique}"
}

resource "azurerm_network_interface" "app" {
  name                = ${hclString(`nic-${name}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name

  ip_configuration {
    name                          = "internal"
    subnet_id                     = azurerm_subnet.app.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.app.id
  }
}

resource "azurerm_network_interface_security_group_association" "app" {
  network_interface_id      = azurerm_network_interface.app.id
  network_security_group_id = azurerm_network_security_group.app.id
}

# Each deploy installs Docker when it isn't there, and starts the app. The app's data is in the
# managed services, never on this server.
resource "azurerm_linux_virtual_machine" "app" {
  name                            = ${hclString(name)}
  resource_group_name             = azurerm_resource_group.app.name
  location                        = azurerm_resource_group.app.location
  size                            = ${hclString(size)}
  admin_username                  = "deploy"
  disable_password_authentication = true
  network_interface_ids           = [azurerm_network_interface.app.id]

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }

  admin_ssh_key {
    username   = "deploy"
    public_key = var.ssh_public_key
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "Standard_LRS"
  }

  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  # Azure turns these on by itself where they are a subscription's default, and a server keeps what
  # it was made with: undoing them would make it again.
  lifecycle {
    ignore_changes = [secure_boot_enabled, vtpm_enabled]
  }
}

locals {
  app_fqdn = azurerm_public_ip.app.fqdn
}
`;
  }

  // Default: Azure Container Apps Consumption (with workload_profile for VNet delegation compatibility)
  const { minReplicas, maxReplicas, cpu, memoryGb, zoneRedundant } =
    azureContainerAppSize(computeCfg);
  const envBlocks = [
    // The sample's port: each deploy replaces the environment.
    ["ASPNETCORE_HTTP_PORTS", String(ctx.containerPort ?? DEFAULT_PORT)] as const,
    ...checkedAzureAppEnv(ctx),
  ]
    .map(
      ([envName, value]) => `
      env {
        name  = ${hclString(envName)}
        value = ${hclString(value)}
      }`,
    )
    .join("\n");
  const grace = ctx.stopGraceSeconds;
  if (grace !== undefined && (!Number.isInteger(grace) || grace < 0 || grace > 600)) {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `The app's stop grace is ${grace} seconds, and Container Apps takes a whole number from 0 to 600. Run opscrew design again, which sets it.`,
    );
  }

  return `resource "azurerm_container_app_environment" "app" {
  name                       = ${hclString(`cae-${name}`)}
  location                   = azurerm_resource_group.app.location
  resource_group_name        = azurerm_resource_group.app.name
  logs_destination           = "log-analytics"
  log_analytics_workspace_id = azurerm_log_analytics_workspace.app.id
  infrastructure_subnet_id   = azurerm_subnet.app.id
  zone_redundancy_enabled    = ${zoneRedundant ? "true" : "false"}

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

resource "azurerm_container_app" "app" {
  name                         = ${hclString(name)}
  container_app_environment_id = azurerm_container_app_environment.app.id
  resource_group_name          = azurerm_resource_group.app.name
  revision_mode                = "Single"
  max_inactive_revisions       = 100
  workload_profile_name        = "Consumption"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }
${
  hasOwnRegistry(ctx.target)
    ? `
  registry {
    server   = azurerm_container_registry.app.login_server
    identity = azurerm_user_assigned_identity.runtime.id
  }
`
    : ""
}
  template {
    min_replicas = ${minReplicas}
    max_replicas = ${maxReplicas}
${grace === undefined ? "" : `    termination_grace_period_seconds = ${grace}\n`}
    container {
      name   = "app"
      image  = var.container_image
      cpu    = ${cpu}
      memory = ${hclString(`${memoryGb}Gi`)}${envBlocks}

      # Azure sends visitors to a new version, and stops the old one, once these find that it
      # listens. The values are those that Azure's portal gives an app; Azure adds none by itself.
      # An HTTP check would refuse an app that answers "not found" or "sign in first".
      startup_probe {
        transport               = "TCP"
        port                    = var.container_port
        initial_delay           = 1
        interval_seconds        = 1
        timeout                 = 3
        failure_count_threshold = 240
      }

      readiness_probe {
        transport               = "TCP"
        port                    = var.container_port
        initial_delay           = 3
        interval_seconds        = 5
        timeout                 = 5
        success_count_threshold = 1
        failure_count_threshold = 48
      }
    }
  }

  ingress {
    external_enabled = true
    target_port      = var.container_port

    traffic_weight {
      percentage      = 100
      latest_revision = true
    }
  }

  # Each deploy sets these: the image, the settings and the references to the Key Vault's secrets.
  lifecycle {
    ignore_changes = [secret, template[0].container[0].env, template[0].container[0].image]
  }
${
  hasOwnRegistry(ctx.target)
    ? `
  depends_on = [azurerm_role_assignment.runtime_registry_pull]
`
    : ""
}}

locals {
  app_fqdn = azurerm_container_app.app.ingress[0].fqdn
}
`;
}

/** The version of a new database; the package's definition says it too. */
export const NEW_DATABASE_VERSIONS = { postgres: "17", mysql: "8.4" } as const;

/** The versions that azurerm 5 takes in a Flexible Server's `version`. */
const PROVIDER_VERSIONS = {
  mysql: ["5.7", "8.0.21", "8.4"],
  postgres: ["11", "12", "13", "14", "15", "16", "17", "18"],
} as const;

function renderDatabaseTf(ctx: RenderAzureHclContext): string | undefined {
  const db = ctx.target.components.database;
  if (db === undefined) return undefined;
  const mysql = db.service === "flexible-mysql";
  const serverName = uniqueNames(ctx).database;
  const extensions = azurePostgresExtensions(ctx.target);
  const requireTls = azureDatabaseTls(ctx.target);
  const publicAccess = ctx.target.guardrails.privateDatabase === false;
  checkAzureDatabaseDisk(ctx.target);
  const {
    sku,
    zoneRedundant,
    geoRedundantBackup: geoRedundant,
    backupRetentionDays: retention,
    storageGb,
  } = azureDatabaseSize(db.service, db.config);

  const publicNetwork = mysql
    ? `public_network_access             = "${publicAccess ? "Enabled" : "Disabled"}"`
    : `public_network_access_enabled     = ${publicAccess ? "true" : "false"}`;
  const privateNetAttrs = publicAccess
    ? `  ${publicNetwork}`
    : `  delegated_subnet_id               = azurerm_subnet.db.id
  private_dns_zone_id               = azurerm_private_dns_zone.db.id
  ${publicNetwork}`;
  const privateDeps = publicAccess
    ? ""
    : `\n  depends_on = [azurerm_private_dns_zone_virtual_network_link.db]\n`;

  // A new server gets the version of OpsCrew's own servers; one that is there keeps its own.
  // The provider refuses files with a version it doesn't know, such as a preview that the user went
  // to. Those say OpsCrew's then: `ignore_changes` leaves the server's version alone either way.
  const kind = mysql ? "mysql" : "postgres";
  const deployedVersion =
    ctx.deployedDatabase?.engine === kind
      ? PROVIDER_VERSIONS[kind].find((one) => one === ctx.deployedDatabase?.version)
      : undefined;

  const firstPassword = `# The login OpsCrew connects the app with. This value is in neither the plan nor the state, and
# OpsCrew sets a password of its own after the apply.
ephemeral "random_password" "database" {
  length      = 32
  special     = false
  min_lower   = 1
  min_numeric = 1
  min_upper   = 1
}

`;
  const login = `  administrator_login               = ${hclString(DATABASE_USER)}
  administrator_password_wo         = ephemeral.random_password.database.result
  administrator_password_wo_version = 1`;

  if (mysql) {
    return `${firstPassword}resource "azurerm_mysql_flexible_server" "app" {
  name                              = "${serverName}"
  resource_group_name               = azurerm_resource_group.app.name
  location                          = azurerm_resource_group.app.location
  sku_name                          = ${hclString(sku)}
  version                           = ${hclString(deployedVersion ?? NEW_DATABASE_VERSIONS.mysql)}
${login}
${privateNetAttrs}
  backup_retention_days             = ${retention}
  geo_redundant_backup_enabled      = ${geoRedundant ? "true" : "false"}

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }

  storage {
    size_gb = ${storageGb}
  }
${
  zoneRedundant
    ? `
  high_availability {
    mode = "ZoneRedundant"
  }
`
    : ""
}
  # These are Azure's and yours once the server is there: its disk grows by itself, and a smaller one
  # or an older version would make the server anew, without its data.
  lifecycle {
    ignore_changes = [maintenance_window, storage, version]
  }
${privateDeps}}

resource "azurerm_mysql_flexible_server_active_directory_administrator" "runtime" {
  server_id   = azurerm_mysql_flexible_server.app.id
  identity_id = azurerm_user_assigned_identity.runtime.id
  login       = azurerm_user_assigned_identity.runtime.name
  object_id   = azurerm_user_assigned_identity.runtime.principal_id
  tenant_id   = data.azurerm_client_config.current.tenant_id
}

resource "azurerm_mysql_flexible_database" "app" {
  name                = ${hclString(DATABASE_NAME)}
  resource_group_name = azurerm_resource_group.app.name
  server_name         = azurerm_mysql_flexible_server.app.name
  charset             = "utf8mb4"
  collation           = "utf8mb4_0900_ai_ci"
}
${
  requireTls === undefined
    ? ""
    : `
# ON refuses connections without TLS. Azure takes a change of it without a restart.
resource "azurerm_mysql_flexible_server_configuration" "tls" {
  name                = "require_secure_transport"
  resource_group_name = azurerm_resource_group.app.name
  server_name         = azurerm_mysql_flexible_server.app.name
  value               = "${requireTls ? "ON" : "OFF"}"
}
`
}`;
  }

  return `${firstPassword}resource "azurerm_postgresql_flexible_server" "app" {
  name                              = "${serverName}"
  resource_group_name               = azurerm_resource_group.app.name
  location                          = azurerm_resource_group.app.location
  version                           = ${hclString(deployedVersion ?? NEW_DATABASE_VERSIONS.postgres)}
  sku_name                          = ${hclString(sku)}
  storage_mb                        = ${storageGb * 1024}
${login}
${privateNetAttrs}
  backup_retention_days             = ${retention}
  geo_redundant_backup_enabled      = ${geoRedundant ? "true" : "false"}

  authentication {
    active_directory_auth_enabled = true
    password_auth_enabled         = true
    tenant_id                     = data.azurerm_client_config.current.tenant_id
  }
${
  zoneRedundant
    ? `
  high_availability {
    mode = "ZoneRedundant"
  }
`
    : ""
}
  # These are Azure's and yours once the server is there. A smaller disk or an older version would
  # make the server anew, without its data. Azure picks the zone, swaps it with the standby's when
  # that takes over, and refuses to take a server out of it.
  lifecycle {
    ignore_changes = [auto_grow_enabled, maintenance_window, storage_mb, version, zone${zoneRedundant ? ", high_availability[0].standby_availability_zone" : ""}]
  }
${privateDeps}}

resource "azurerm_postgresql_flexible_server_active_directory_administrator" "runtime" {
  server_name         = azurerm_postgresql_flexible_server.app.name
  resource_group_name = azurerm_resource_group.app.name
  tenant_id           = data.azurerm_client_config.current.tenant_id
  object_id           = azurerm_user_assigned_identity.runtime.principal_id
  principal_name      = azurerm_user_assigned_identity.runtime.name
  principal_type      = "ServicePrincipal"
}

resource "azurerm_postgresql_flexible_server_database" "app" {
  name      = ${hclString(DATABASE_NAME)}
  server_id = azurerm_postgresql_flexible_server.app.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}
${
  extensions.length === 0
    ? ""
    : `
# What the app's migrations may turn on with CREATE EXTENSION.
resource "azurerm_postgresql_flexible_server_configuration" "extensions" {
  name      = "azure.extensions"
  server_id = azurerm_postgresql_flexible_server.app.id
  value     = ${hclString(extensions.map((one) => one.toUpperCase()).join(","))}
}
`
}${
  requireTls === undefined
    ? ""
    : `
# "on" refuses connections without TLS. Azure takes a change of it without a restart.
resource "azurerm_postgresql_flexible_server_configuration" "tls" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.app.id
  value     = "${requireTls ? "on" : "off"}"
}
`
}`;
}

/**
 * The cache with its access keys, which any Redis client signs in with. Through azapi: azurerm
 * writes the keys of a cache that has them into the state.
 */
function renderCacheTf(ctx: RenderAzureHclContext): string | undefined {
  const cache = ctx.target.components.cache;
  if (cache === undefined) return undefined;
  const { sku, highAvailability: ha } = azureCacheSize(cache.config);
  const name = `amr-${ctx.appName}-${ctx.environment}`.slice(0, 50).replace(/-+$/, "");
  return `# Azure Managed Redis, reached only through its private endpoint. OpsCrew reads its access key after
# the apply: it is in neither the plan nor the state.
resource "azapi_resource" "cache" {
  type      = "Microsoft.Cache/redisEnterprise@2025-07-01"
  name      = "${name}-${"$"}{local.unique}"
  parent_id = azurerm_resource_group.app.id
  location  = azurerm_resource_group.app.location

  body = {
    sku = {
      name = ${hclString(sku)}
    }
    properties = {
      highAvailability    = ${ha ? '"Enabled"' : '"Disabled"'}
      minimumTlsVersion   = "1.2"
      publicNetworkAccess = "Disabled"
    }
  }

  response_export_values = ["properties.hostName"]
}

# One endpoint without sharding, which every Redis client can use.
resource "azapi_resource" "cache_database" {
  type      = "Microsoft.Cache/redisEnterprise/databases@2025-07-01"
  name      = "default"
  parent_id = azapi_resource.cache.id

  body = {
    properties = {
      accessKeysAuthentication = "Enabled"
      clientProtocol           = "Encrypted"
      clusteringPolicy         = "NoCluster"
      evictionPolicy           = "VolatileLRU"
      port                     = ${CACHE_PORT}
    }
  }

  response_export_values = []
}

resource "azurerm_private_endpoint" "cache" {
  name                = ${hclString(`pe-amr-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "psc-managed-redis"
    private_connection_resource_id = azapi_resource.cache.id
    subresource_names              = ["redisEnterprise"]
    is_manual_connection           = false
  }
}
${renderPrivateName("cache", "${azapi_resource.cache.name}.${azurerm_resource_group.app.location}.redis.azure.net")}`;
}

/**
 * `host`, the name of what the private endpoint `of` leads to, at that endpoint's address for
 * everything in the network. The zone is for this one name: a network takes only one zone of a
 * name, so two apps can be in one network, and a zone of the whole service (`privatelink.…`) would
 * hide the names of every other account or cache there.
 */
function renderPrivateName(of: string, host: string): string {
  return `
# Inside the network, this one name leads to the private address.
resource "azurerm_private_dns_zone" "${of}" {
  name                = "${host}"
  resource_group_name = azurerm_resource_group.app.name
}

resource "azurerm_private_dns_zone_virtual_network_link" "${of}" {
  name                = "link-vnet"
  private_dns_zone_id = azurerm_private_dns_zone.${of}.id
  virtual_network_id  = local.active_vnet_id
}

resource "azurerm_private_dns_a_record" "${of}" {
  name                = "@"
  private_dns_zone_id = azurerm_private_dns_zone.${of}.id
  ttl                 = 300
  records             = [azurerm_private_endpoint.${of}.private_service_connection[0].private_ip_address]
}
`;
}

/**
 * How many days the storage keeps a file's old versions: as long as the database's backups, and never
 * under {@link LEAST_FILE_VERSION_DAYS}.
 */
function filesKeptDays({ components: { database } }: AzureTarget): number {
  if (database === undefined) return LEAST_FILE_VERSION_DAYS;
  const { backupRetentionDays: days } = azureDatabaseSize(database.service, database.config);
  return Math.max(days, LEAST_FILE_VERSION_DAYS);
}

/** Takes `addresses` that the state holds out of it, and leaves what they are in the cloud. */
function letGo(addresses: readonly string[], held: readonly string[] | undefined): string {
  return addresses
    .filter((address) => held?.includes(address) === true)
    .map(
      (address) => `
removed {
  from = ${address}

  lifecycle {
    destroy = false
  }
}
`,
    )
    .join("");
}

/**
 * What ends the old versions of the app's files, and since when it does. A storage account has one
 * lifecycle policy, so with a rule of the user's in it, it is left alone.
 */
function oldVersionsRule(ctx: RenderAzureHclContext): string {
  if (ctx.fileRules?.yours === true) {
    return `# The storage has a lifecycle rule of yours, so OpsCrew adds none and changes none: Azure has one
# policy per storage account. Old versions are kept until a rule there deletes them.
${letGo(["azurerm_storage_management_policy.app", "terraform_data.files_since"], ctx.stateResources)}`;
  }
  const policy = "azurerm_storage_management_policy.app";
  const taken =
    ctx.fileRules?.left !== undefined && ctx.stateResources?.includes(policy) !== true
      ? `# OpsCrew's own policy from before is still there, and Azure has one per storage account. Its id
# is written out, because an import can't wait for an account that the same plan replaces.
import {
  to = ${policy}
  id = "/subscriptions/${"$"}{data.azurerm_client_config.current.subscription_id}/resourceGroups/${azureResourceGroupName(ctx.appName, ctx.environment)}/providers/Microsoft.Storage/storageAccounts/${ctx.fileRules.left}/managementPolicies/default"
}

`
      : "";
  return `${taken}resource "azurerm_storage_management_policy" "app" {
  storage_account_id = azurerm_storage_account.app.id

  rule {
    name    = "${OLD_VERSIONS_RULE}"
    enabled = true

    filters {
      blob_types = ["blockBlob", "appendBlob"]
    }

    actions {
      version {
        delete_after_days_since_creation = ${filesKeptDays(ctx.target)}
      }
    }
  }
}

# Since when the storage keeps old versions: OpsCrew can't tell what it had before that. Another
# storage in its place starts anew.
resource "terraform_data" "files_since" {
  input            = timestamp()
  triggers_replace = azurerm_storage_account.app.id

  lifecycle {
    ignore_changes = [input]
  }

  depends_on = [azurerm_storage_management_policy.app]
}
`;
}

function renderStorageTf(ctx: RenderAzureHclContext): string | undefined {
  const storage = ctx.target.components.storage;
  if (storage === undefined) return undefined;
  const repl = azureStorageReplication(storage.config);
  const publicAccess = ctx.target.guardrails.privateStorage === false;

  return `resource "azurerm_storage_account" "app" {
  name                            = "${uniqueNames(ctx).storage}"
  resource_group_name             = azurerm_resource_group.app.name
  location                        = azurerm_resource_group.app.location
  account_tier                    = "Standard"
  account_replication_type        = ${hclString(repl)}
  min_tls_version                 = "TLS1_2"
  https_traffic_only_enabled      = true
  allow_nested_items_to_be_public = ${publicAccess ? "true" : "false"}
  public_network_access           = ${publicAccess ? '"Enabled"' : '"Disabled"'}
  shared_access_key_enabled       = false

  # A replaced or deleted file can be put back for as long as the database's backups are kept.
  # Azure counts an old version's days from when it was written, not from when it was replaced, so the
  # rule below can delete one right away: the days it can still be undeleted are what keeps it.
  blob_properties {
    versioning_enabled = true

    delete_retention_policy {
      days = ${filesKeptDays(ctx.target)}
    }
  }
}

${oldVersionsRule(ctx)}
resource "azurerm_private_endpoint" "storage_blob" {
  name                = ${hclString(`pe-blob-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
  subnet_id           = azurerm_subnet.private_endpoints.id

  private_service_connection {
    name                           = "psc-blob"
    private_connection_resource_id = azurerm_storage_account.app.id
    subresource_names              = ["blob"]
    is_manual_connection           = false
  }
}
${renderPrivateName("storage_blob", "${azurerm_storage_account.app.name}.blob.core.windows.net")}
resource "azurerm_role_assignment" "runtime_storage_blob" {
  scope                = azurerm_storage_account.app.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.runtime.principal_id
}
`;
}

function renderSecretsTf(ctx: RenderAzureHclContext): string {
  return `# Key Vault shell ONLY — zero Key Vault secret resources so secret values never enter .tfstate.
resource "azurerm_key_vault" "app" {
  name                       = "${uniqueNames(ctx).vault}"
  location                   = azurerm_resource_group.app.location
  resource_group_name        = azurerm_resource_group.app.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
  soft_delete_retention_days = 7
}

# Only the app runtime identity can read secrets; CI/CD deploy identity cannot.
resource "azurerm_role_assignment" "kv_runtime_secrets_user" {
  scope                = azurerm_key_vault.app.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.runtime.principal_id
}

# Grants the operator/service principal running OpsCrew out-of-band secret write rights.
resource "azurerm_role_assignment" "kv_operator_secrets_officer" {
  scope                = azurerm_key_vault.app.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}
`;
}

function renderEdgeTf(ctx: RenderAzureHclContext): string | undefined {
  const hasFrontDoor = ctx.target.components.edge?.service === "azure-front-door";
  if (!hasFrontDoor) return undefined;

  return `resource "azurerm_cdn_frontdoor_profile" "app" {
  name                = ${hclString(`afd-${ctx.appName}-${ctx.environment}`)}
  resource_group_name = azurerm_resource_group.app.name
  sku_name            = "Standard_AzureFrontDoor"
}

resource "azurerm_cdn_frontdoor_endpoint" "app" {
  name                     = ${hclString(`afde-${ctx.appName}-${ctx.environment}`)}
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.app.id
}

resource "azurerm_cdn_frontdoor_origin_group" "app" {
  name                     = "og-app"
  cdn_frontdoor_profile_id = azurerm_cdn_frontdoor_profile.app.id

  load_balancing {
    sample_size                 = 4
    successful_samples_required = 3
  }
}

resource "azurerm_cdn_frontdoor_origin" "app" {
  name                           = "origin-app"
  cdn_frontdoor_origin_group_id  = azurerm_cdn_frontdoor_origin_group.app.id
  enabled                        = true
  host_name                      = local.app_fqdn
  http_port                      = 80
  https_port                     = 443
  origin_host_header             = local.app_fqdn
  priority                       = 1
  weight                         = 1000
  certificate_name_check_enabled = true
}

resource "azurerm_cdn_frontdoor_route" "app" {
  name                          = "route-app"
  cdn_frontdoor_endpoint_id     = azurerm_cdn_frontdoor_endpoint.app.id
  cdn_frontdoor_origin_group_id = azurerm_cdn_frontdoor_origin_group.app.id
  cdn_frontdoor_origin_ids      = [azurerm_cdn_frontdoor_origin.app.id]
  supported_protocols           = ["Http", "Https"]
  patterns_to_match             = ["/*"]
  forwarding_protocol           = "HttpsOnly"
  https_redirect_enabled        = true
}
`;
}

/**
 * The domain's binding on the Container App or App Service, with the certificate Azure issues and
 * renews for it, once `compute.config.customDomain` is set. Azure refuses the binding until the
 * domain's `asuid` TXT record and its CNAME to the app are in DNS, so OpsCrew sets it only after it
 * wrote them (or the user does, with the records in place). None on vm-compose.
 * `compute.config.customDomainValidation: HTTP` validates the certificate over HTTP, as Azure
 * requires at the zone apex.
 */
function renderCustomDomainTf(ctx: RenderAzureHclContext): string | undefined {
  const domain = ctx.domain?.trim();
  if (!domain || ctx.target.components.compute?.config.customDomain !== true) return undefined;
  if (ctx.target.compute === "app-service") {
    return `# ${domain} on the App Service, with an App Service managed certificate (free, renewed by Azure).
# Azure checks the asuid TXT record and the CNAME to the app before it accepts the binding.
resource "azurerm_app_service_custom_hostname_binding" "app" {
  hostname            = ${hclString(domain)}
  app_service_name    = azurerm_linux_web_app.app.name
  resource_group_name = azurerm_resource_group.app.name

  lifecycle {
    # The certificate binding below sets these.
    ignore_changes = [ssl_state, thumbprint]
  }
}

resource "azurerm_app_service_managed_certificate" "app" {
  custom_hostname_binding_id = azurerm_app_service_custom_hostname_binding.app.id
}

resource "azurerm_app_service_certificate_binding" "app" {
  hostname_binding_id = azurerm_app_service_custom_hostname_binding.app.id
  certificate_id      = azurerm_app_service_managed_certificate.app.id
  ssl_state           = "SniEnabled"
}
`;
  }
  if (ctx.target.compute !== "container-apps") return undefined;
  const name = azureAppResourceName(ctx.appName, ctx.environment);
  // Azure validates a subdomain's certificate by its CNAME, and the zone apex's over HTTP.
  const validation =
    ctx.target.components.compute?.config.customDomainValidation === "HTTP" ? "HTTP" : "CNAME";
  return `# ${domain} on the Container App, with a Container Apps managed certificate (free, renewed by Azure).
# Azure checks the asuid TXT record and the CNAME to the app before it accepts the domain.
resource "azurerm_container_app_custom_domain" "app" {
  name             = ${hclString(domain)}
  container_app_id = azurerm_container_app.app.id

  lifecycle {
    # Azure binds the managed certificate itself, outside OpenTofu.
    ignore_changes = [certificate_binding_type, container_app_environment_certificate_id]
  }
}

resource "azurerm_container_app_environment_managed_certificate" "app" {
  name                         = ${hclString(`mc-${name}`)}
  container_app_environment_id = azurerm_container_app_environment.app.id
  subject_name                 = ${hclString(domain)}
  domain_control_validation    = ${hclString(validation)}

  depends_on = [azurerm_container_app_custom_domain.app]
}
`;
}

function renderOutputsTf(ctx: RenderAzureHclContext): string {
  const hasDomain = ctx.domain !== undefined && ctx.domain.length > 0;
  const verificationExpr =
    ctx.target.compute === "container-apps"
      ? "azurerm_container_app.app.custom_domain_verification_id"
      : ctx.target.compute === "app-service"
        ? "azurerm_linux_web_app.app.custom_domain_verification_id"
        : undefined;

  const asuidOutput =
    hasDomain && verificationExpr !== undefined
      ? `
output "asuid_validation_records" {
  description = "Custom-domain TXT verification record for Azure (must be DNS-only / proxied = false on Cloudflare)."
  sensitive   = true
  value = [
    {
      name  = ${hclString(`asuid.${ctx.domain}`)}
      value = ${verificationExpr}
    }
  ]
}
`
      : `
output "asuid_validation_records" {
  description = "Custom-domain TXT verification records (empty when no custom domain is configured)."
  value       = []
}
`;

  // A Container App's zone apex points at the environment's IP with an A record, as Azure requires.
  const staticIpOutput =
    ctx.target.compute === "container-apps"
      ? `
output "static_ip" {
  description = "The Container Apps environment's IP: the A record of a domain at the zone apex points at it."
  value       = azurerm_container_app_environment.app.static_ip_address
}
`
      : ctx.target.compute === "vm-compose"
        ? `
output "static_ip" {
  description = "The server's IP: the A record of the domain points at it."
  value       = azurerm_public_ip.app.ip_address
}
`
        : "";

  const engine =
    ctx.target.components.database?.service === "flexible-mysql" ? "mysql" : "postgresql";
  const databaseOutputs =
    ctx.target.components.database === undefined
      ? ""
      : `
output "database_host" {
  value = azurerm_${engine}_flexible_server.app.fqdn
}

output "database_port" {
  value = ${engine === "mysql" ? 3306 : 5432}
}

output "database_name" {
  value = azurerm_${engine}_flexible_${engine === "mysql" ? "" : "server_"}database.app.name
}

output "database_user" {
  value = azurerm_${engine}_flexible_server.app.administrator_login
}

output "database_instance" {
  value = "${"$"}{azurerm_resource_group.app.name}/${engine}/${uniqueNames(ctx).database}"
}

output "opscrew_after_apply" {
  value = "OpsCrew sets a password of its own for the database's user ${DATABASE_USER}, then writes the app's values to its Key Vault."
}
`;
  const cacheOutputs =
    ctx.target.components.cache !== undefined
      ? `
output "cache_host" {
  value = azapi_resource.cache.output.properties.hostName
}

output "cache_port" {
  value = ${CACHE_PORT}
}

# Only with its database is there a key to read.
output "cache_instance" {
  value      = "${"$"}{azurerm_resource_group.app.name}/${"$"}{azapi_resource.cache.name}"
  depends_on = [azapi_resource.cache_database]
}
`
      : "";
  const storageOutputs =
    ctx.target.components.storage !== undefined
      ? `
output "storage_url" {
  description = "Where the app finds its storage, with Azure's own SDK."
  value       = azurerm_storage_account.app.primary_blob_endpoint
}

output "runtime_client_id" {
  description = "The client id of the identity the app signs in to its storage with."
  value       = azurerm_user_assigned_identity.runtime.client_id
}

output "files" {
  value = {
    url       = azurerm_storage_account.app.primary_blob_endpoint
    ${ctx.fileRules?.yours === true ? "own_rules = true" : "since     = terraform_data.files_since.output"}
    workspace = azurerm_log_analytics_workspace.app.workspace_id${
      filesTaskPlace(ctx) === undefined
        ? ""
        : `
    job       = azurerm_container_app_job.files_task.id`
    }
  }
}

${
  ctx.fileRules?.yours === true
    ? `output "files_rules" {
  value = "yours"
}`
    : `output "files_kept_days" {
  value = ${filesKeptDays(ctx.target)}
}`
}
`
      : "";
  const registryOutput = hasOwnRegistry(ctx.target)
    ? `
output "container_registry" {
  value = azurerm_container_registry.app.login_server
}
`
    : "";

  return `output "resource_group_name" {
  value = azurerm_resource_group.app.name
}

output "deploy_client_id" {
  value = azurerm_user_assigned_identity.deploy.client_id
}

output "app_fqdn" {
  value = local.app_fqdn
}

output "key_vault_uri" {
  value = azurerm_key_vault.app.vault_uri
}

output "log_analytics_workspace_id" {
  value = azurerm_log_analytics_workspace.app.workspace_id
}
${registryOutput}${databaseOutputs}${cacheOutputs}${storageOutputs}${staticIpOutput}${asuidOutput}`;
}

/** A name a shell and Container Apps take for an environment variable. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The app's plain environment variables (the contract's `appEnv`), checked: names a shell takes,
 * none of the app's secrets (a secret never goes in as a plain value), single-line values, and
 * only on Container Apps, whose container takes them. Sorted by name, so the HCL is stable.
 */
export function checkedAzureAppEnv(
  ctx: Pick<RenderAzureHclContext, "target" | "appEnv" | "secretNames">,
): [name: string, value: string][] {
  const entries = Object.entries(ctx.appEnv ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return [];
  if (ctx.target.compute !== "container-apps") {
    throw new AzureProviderError(
      "INVALID_INPUT",
      `OpsCrew passes plain environment variables (${entries.map(([n]) => n).join(", ")}) to the app only on Container Apps, not on ${ctx.target.compute}. Move the app to Container Apps (--set compute=container-apps) and run opscrew design again.`,
    );
  }
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) {
      throw new AzureProviderError(
        "INVALID_INPUT",
        `The environment variable name "${name}" can't name a variable: use letters, digits and underscores, not starting with a digit. Fix app.env in opscrew/plan.yaml and try again.`,
      );
    }
    if (ctx.secretNames?.includes(name) === true) {
      throw new AzureProviderError(
        "INVALID_INPUT",
        `${name} is one of the app's secrets, so it can't also go in as a plain environment variable, where its value would be in the infrastructure files. Run opscrew design again, which keeps secrets apart.`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new AzureProviderError(
        "INVALID_INPUT",
        `The value of ${name} must be a single line. Fix it in opscrew/plan.yaml and try again.`,
      );
    }
  }
  return entries;
}

export function renderAzureHcl(ctx: RenderAzureHclContext): readonly ManagedCloudRenderedFile[] {
  checkedAzureAppEnv(ctx);
  requireAzureRelease(ctx.target, ctx.release);
  const files: ManagedCloudRenderedFile[] = [
    { path: "versions.tf", content: renderVersionsTf(ctx), kind: "iac" },
    { path: "variables.tf", content: renderVariablesTf(ctx), kind: "iac" },
    { path: "main.tf", content: renderMainTf(ctx), kind: "iac" },
    { path: "network.tf", content: renderNetworkTf(ctx), kind: "iac" },
    { path: "iam.tf", content: renderIamTf(ctx), kind: "iac" },
    { path: "compute.tf", content: renderComputeTf(ctx), kind: "iac" },
    { path: "secrets.tf", content: renderSecretsTf(ctx), kind: "iac" },
  ];

  const processes =
    ctx.target.compute === "container-apps"
      ? renderProcessesTf(ctx, hasOwnRegistry(ctx.target))
      : undefined;
  if (processes !== undefined) {
    files.push({ path: "processes.tf", content: processes, kind: "iac" });
  }

  const customDomain = renderCustomDomainTf(ctx);
  if (customDomain !== undefined) {
    files.push({ path: "custom-domain.tf", content: customDomain, kind: "iac" });
  }

  const db = renderDatabaseTf(ctx);
  if (db !== undefined) files.push({ path: "database.tf", content: db, kind: "iac" });
  files.push(...renderDataTask(ctx, uniqueNames(ctx).dataVault), ...renderRelease(ctx));

  const cache = renderCacheTf(ctx);
  if (cache !== undefined) files.push({ path: "cache.tf", content: cache, kind: "iac" });

  const storage = renderStorageTf(ctx);
  if (storage !== undefined) files.push({ path: "storage.tf", content: storage, kind: "iac" });
  files.push(...renderFilesTask(ctx));

  const edge = renderEdgeTf(ctx);
  if (edge !== undefined) files.push({ path: "edge.tf", content: edge, kind: "iac" });

  files.push({ path: "outputs.tf", content: renderOutputsTf(ctx), kind: "iac" });
  return files;
}
