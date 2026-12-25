/**
 * The files task on Azure (feature 104, plan.md decision 9): one Container Apps job that OpsCrew
 * starts to put the app's files back to an earlier moment. Only the app's network reaches its
 * storage, so nothing on the user's computer can do it.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { azureAppResourceName } from "../connector";
import { FILES_PROGRAM } from "../files-program";
import { dataTaskPlace } from "./data-task";
import { hclString, type RenderAzureHclContext } from "./index";

/**
 * Whose environment the task runs in: the app's, or the data task's where the app has none;
 * `undefined` for no task.
 */
export function filesTaskPlace(
  ctx: Pick<RenderAzureHclContext, "target" | "dataTask" | "filesImage">,
): "app" | "data_task" | undefined {
  if (ctx.filesImage === undefined || ctx.target.components.storage === undefined) return undefined;
  if (ctx.target.compute === "container-apps") return "app";
  return dataTaskPlace(ctx) === "own" ? "data_task" : undefined;
}

/** The files task's files, for an app that has one ({@link filesTaskPlace}). */
export function renderFilesTask(ctx: RenderAzureHclContext): ManagedCloudRenderedFile[] {
  const place = filesTaskPlace(ctx);
  if (place === undefined || ctx.filesImage === undefined) return [];
  const tf = `# The files task: what counts the app's files that changed since a moment, and puts them back. It runs
# only when OpsCrew starts it, and ends by itself: between runs nothing of it runs. Nothing can
# connect to it.
resource "azurerm_user_assigned_identity" "files_task" {
  name                = ${hclString(`id-opscrew-files-${ctx.appName}-${ctx.environment}`)}
  location            = azurerm_resource_group.app.location
  resource_group_name = azurerm_resource_group.app.name
}

# This role can't delete an old version of a file: only the storage's own rule does.
resource "azurerm_role_assignment" "files_task" {
  scope                = azurerm_storage_account.app.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.files_task.principal_id
}

resource "azurerm_container_app_job" "files_task" {
  name                         = ${hclString(azureAppResourceName(ctx.appName, `${ctx.environment}-files`))}
  location                     = azurerm_resource_group.app.location
  resource_group_name          = azurerm_resource_group.app.name
  container_app_environment_id = azurerm_container_app_environment.${place}.id
  workload_profile_name        = "Consumption"
  replica_timeout_in_seconds   = 86400
  replica_retry_limit          = 0

  manual_trigger_config {
    parallelism              = 1
    replica_completion_count = 1
  }

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.files_task.id]
  }

  template {
    container {
      name    = "files"
      image   = ${hclString(ctx.filesImage)}
      cpu     = 0.5
      memory  = "1Gi"
      command = ["node"]
      args    = ["--input-type=module", "-e", replace(file("\${path.module}/files-task.mjs"), "\\r\\n", "\\n")]

      env {
        name  = "FILES_URL"
        value = azurerm_storage_account.app.primary_blob_endpoint
      }

      env {
        name  = "AZURE_CLIENT_ID"
        value = azurerm_user_assigned_identity.files_task.client_id
      }
    }
  }

  depends_on = [azurerm_role_assignment.files_task]
}
`;
  return [
    { path: "files-task.tf", content: tf, kind: "iac" },
    { path: "files-task.mjs", content: FILES_PROGRAM, kind: "iac" },
  ];
}
