/**
 * The data task on Azure (feature 104, plan.md decision 1): one Container Apps job that OpsCrew
 * starts to check, copy or load the app's database, and that ends by itself. It has no storage: every
 * way to give it some either costs money all month (a private endpoint) or opens a storage account
 * to the internet. The file of a load comes through the app's own container registry instead, and it
 * can't dump yet.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { azureAppResourceName } from "../connector";
import { DATA_TASK_SIZE } from "../data-task";
import { azureAppServices, hasOwnRegistry } from "../services";
import { DATA_SUBNET } from "../sizes";
import { hclString, type RenderAzureHclContext } from "./index";

/** Where the task runs: beside the app, or in an environment of its own; `undefined` for no task. */
export function dataTaskPlace(
  ctx: Pick<RenderAzureHclContext, "target" | "dataTask">,
): "app" | "own" | undefined {
  if (ctx.dataTask === undefined || azureAppServices(ctx.target).database === undefined) {
    return undefined;
  }
  if (ctx.target.compute === "container-apps") return "app";
  // Azure charges for an environment all month, so the user asks for this one.
  const range = ctx.target.components.network?.config[DATA_SUBNET.setting];
  return range === undefined ? undefined : "own";
}

/**
 * The environment of what runs beside an app that isn't on Container Apps: the data task and the
 * release command. Its subnet is in network.tf.
 */
export function ownEnvironment(
  ctx: Pick<RenderAzureHclContext, "appName" | "environment">,
): string {
  const name = azureAppResourceName(ctx.appName, `${ctx.environment}-data`);
  return `
# Nobody can reach it: it has only an address inside the network, and what runs there listens nowhere.
# Azure charges for its load balancer and its outgoing address all month.
resource "azurerm_container_app_environment" "data_task" {
  name                           = ${hclString(`cae-${name}`)}
  location                       = azurerm_resource_group.app.location
  resource_group_name            = azurerm_resource_group.app.name
  logs_destination               = "log-analytics"
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.app.id
  infrastructure_subnet_id       = azurerm_subnet.data_task.id
  internal_load_balancer_enabled = true

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}
`;
}

/** The data task's files, for an app that has one ({@link dataTaskPlace}). */
export function renderDataTask(
  ctx: RenderAzureHclContext,
  vault: string,
): ManagedCloudRenderedFile[] {
  const place = dataTaskPlace(ctx);
  const task = ctx.dataTask;
  if (place === undefined || task === undefined) return [];
  const name = azureAppResourceName(ctx.appName, `${ctx.environment}-data`);
  // The app's registry is where a move's copy of the database comes from.
  const registry = place === "app" && hasOwnRegistry(ctx.target) ? ctx.filesImage : undefined;
  const environment = `azurerm_container_app_environment.${place === "own" ? "data_task" : "app"}`;
  const tf = `# The data task: what checks a restored copy of the app's database, and puts one in its place. It
# runs only when OpsCrew starts it, for a check or a restore you asked for, and ends by itself:
# between runs nothing of it runs. Nothing can connect to it.
${place === "own" ? ownEnvironment(ctx) : ""}
resource "azurerm_user_assigned_identity" "data_task" {
  name                = ${hclString(`id-opscrew-data-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

# A Key Vault with nothing but the database's login, which OpsCrew writes for a run and turns off
# after it. No value is here.
resource "azurerm_key_vault" "data_task" {
  name                       = "${vault}"
  location                   = azurerm_resource_group.app.location
  resource_group_name        = azurerm_resource_group.app.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
  soft_delete_retention_days = 7
}

resource "azurerm_role_assignment" "data_task_login" {
  scope                = azurerm_key_vault.data_task.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.data_task.principal_id
}

resource "azurerm_role_assignment" "data_task_operator" {
  scope                = azurerm_key_vault.data_task.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

${
  registry === undefined
    ? ""
    : `# A move brings the app's database here through the app's container registry, encrypted.
resource "azurerm_role_assignment" "data_task_registry" {
  scope                = azurerm_container_registry.app.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.data_task.principal_id
}

`
}resource "azurerm_container_app_job" "data_task" {
  name                         = ${hclString(name)}
  location                     = azurerm_resource_group.app.location
  resource_group_name          = azurerm_resource_group.app.name
  container_app_environment_id = ${environment}.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 86400
  replica_retry_limit          = 0

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.data_task.id]
  }

  template {
    container {
      name    = "data"
      image   = ${hclString(task.image)}
      cpu     = ${DATA_TASK_SIZE.cpu}
      memory  = "${DATA_TASK_SIZE.memory}"
      command = ["sh"]
      args    = ["-c", replace(file("\${path.module}/data-task.sh"), "\\r\\n", "\\n")]
    }
  }

  # OpsCrew gives the job these for a run (the login's reference, never its value), and takes them
  # out after it.
  lifecycle {
    ignore_changes = [secret, template[0].container[0].env]
  }
}

# What OpsCrew starts a run with; nothing here is secret.
output "data_task" {
  value = {
    job       = azurerm_container_app_job.data_task.id
    identity  = azurerm_user_assigned_identity.data_task.id
    vault     = azurerm_key_vault.data_task.vault_uri
    workspace = azurerm_log_analytics_workspace.app.workspace_id${
      registry === undefined
        ? ""
        : `

    registry    = azurerm_container_registry.app.login_server
    fetch_image = ${hclString(registry)}`
    }
  }
}
`;
  return [
    { path: "data-task.tf", content: tf, kind: "iac" },
    { path: "data-task.sh", content: task.script, kind: "iac" },
  ];
}
