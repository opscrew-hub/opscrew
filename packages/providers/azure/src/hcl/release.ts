/** What Azure runs the app's release command in (feature 104, plan.md decision 12). */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { azureReleaseJobName, hasOwnJobs } from "../release";
import { hasOwnRegistry } from "../services";
import { dataTaskPlace, ownEnvironment } from "./data-task";
import { hclString, type RenderAzureHclContext } from "./index";

/** Whether the app's release command runs in a job: a virtual machine runs it itself. */
export const inJob = (ctx: Pick<RenderAzureHclContext, "target" | "release">) =>
  ctx.release !== undefined && ctx.target.compute !== "vm-compose";

/** Whether there is a Container Apps environment beside the app, for the data task or this job. */
export const hasOwnEnvironment = (
  ctx: Pick<RenderAzureHclContext, "target" | "dataTask" | "release">,
): boolean => dataTaskPlace(ctx) === "own" || (inJob(ctx) && hasOwnJobs(ctx.target));

/** The job's file, for an app that has one ({@link inJob}). */
export function renderRelease(ctx: RenderAzureHclContext): ManagedCloudRenderedFile[] {
  if (!inJob(ctx)) return [];
  const own = hasOwnEnvironment(ctx);
  const registry = hasOwnRegistry(ctx.target);
  const content = `# Runs the app's release command (app.releaseCommand), as a database migration: each deploy starts it
# once in the new image, as the app itself (its identity, its network, its settings), before that
# image gets any visitor. Between deploys nothing of it runs.
${own && dataTaskPlace(ctx) !== "own" ? ownEnvironment(ctx) : ""}
resource "azurerm_container_app_job" "release" {
  name                         = ${hclString(azureReleaseJobName(ctx.appName, ctx.environment))}
  location                     = azurerm_resource_group.app.location
  resource_group_name          = azurerm_resource_group.app.name
  container_app_environment_id = azurerm_container_app_environment.${own ? "data_task" : "app"}.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 1800
  replica_retry_limit          = 0

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runtime.id]
  }
${
  registry
    ? `
  registry {
    server   = azurerm_container_registry.app.login_server
    identity = azurerm_user_assigned_identity.runtime.id
  }
`
    : ""
}
  template {
    container {
      name   = "release"
      image  = var.container_image
      cpu    = 1
      memory = "2Gi"
    }
  }

  # Each deploy sets these: the image, the command, the settings and the references to the Key
  # Vault's secrets.
  lifecycle {
    ignore_changes = [
      secret,
      template[0].container[0].args,
      template[0].container[0].command,
      template[0].container[0].env,
      template[0].container[0].image,
    ]
  }
${
  registry
    ? `
  depends_on = [azurerm_role_assignment.runtime_registry_pull]
`
    : ""
}}

# A deploy may change and start this job, and read the logs, for what the command wrote when it fails.
resource "azurerm_role_assignment" "deploy_release" {
  scope                = azurerm_container_app_job.release.id
  role_definition_name = "Container Apps Jobs Contributor"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}

resource "azurerm_role_assignment" "deploy_release_logs" {
  scope                = azurerm_log_analytics_workspace.app.id
  role_definition_name = "Log Analytics Reader"
  principal_id         = azurerm_user_assigned_identity.deploy.principal_id
}
`;
  return [{ path: "release.tf", content, kind: "iac" }];
}
