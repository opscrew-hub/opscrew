/**
 * The data task on Google Cloud (feature 104, plan.md decision 1): one Cloud Run job that OpsCrew
 * starts to check, copy, dump or load the app's Cloud SQL database, and that ends by itself. It is
 * the same for an app on Compute Engine: the server's identity reads all of the app's secrets, and
 * the task's only one login.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { gcpAppServices } from "../app-services";
import { gcpDataLoginId, gcpServiceName } from "../connector";
import { hashedGcpId, hclString, type RenderGcpHclContext } from "./index";

/** The data task's files; none for an app whose database OpsCrew doesn't make. */
export function renderDataTask(ctx: RenderGcpHclContext): ManagedCloudRenderedFile[] {
  const task = ctx.dataTask;
  if (task === undefined || gcpAppServices(ctx.target).database === undefined) return [];
  const raw = `${ctx.appName}-${ctx.environment}`;
  const onServer = ctx.target.compute === "compute-engine";
  const service = onServer
    ? `
# The app runs on a server, so the project may not have used Cloud Run yet.
resource "google_project_service" "data_task" {
  service            = "run.googleapis.com"
  disable_on_destroy = false
}
`
    : "";
  const tf = `# The data task: what checks a restored copy of the app's database, and puts one in its place. It
# runs only when OpsCrew starts it, for a check, a restore or a move you asked for, and ends by
# itself: between runs nothing of it runs or costs. Nothing can connect to it.
${service}
resource "google_service_account" "data_task" {
  account_id   = ${hclString(hashedGcpId("data", raw, 30))}
  display_name = ${hclString(`OpsCrew data task (${ctx.appName}/${ctx.environment})`)}
}

# The database's login, which OpsCrew writes for a run and takes out after it. No value is here.
resource "google_secret_manager_secret" "data_task" {
  secret_id = ${hclString(gcpDataLoginId(ctx.appName, ctx.environment))}

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "data_task" {
  secret_id = google_secret_manager_secret.data_task.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:\${google_service_account.data_task.email}"
}

# Dumps on their way into the database or out of it, for a week at most.
resource "google_storage_bucket" "data_task" {
  name                        = "opscrew-data-\${substr(sha256("\${var.project_id}/${gcpServiceName(ctx.appName, ctx.environment)}"), 0, 40)}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true

  soft_delete_policy {
    retention_duration_seconds = 0
  }

  lifecycle_rule {
    condition {
      age = 7
    }
    action {
      type = "Delete"
    }
  }
}

resource "google_storage_bucket_iam_member" "data_task" {
  bucket = google_storage_bucket.data_task.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:\${google_service_account.data_task.email}"
}

resource "google_cloud_run_v2_job" "data_task" {
  name                = ${hclString(hashedGcpId("opscrew-data", raw, 49))}
  location            = var.region
  deletion_protection = false

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account       = google_service_account.data_task.email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      timeout               = "86400s"
      max_retries           = 0

      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = local.active_vpc_name
          subnetwork = google_compute_subnetwork.app.name
        }
      }

      volumes {
        name = "data"
        gcs {
          bucket    = google_storage_bucket.data_task.name
          read_only = false
        }
      }

      containers {
        image   = ${hclString(task.image)}
        command = ["sh"]
        args    = ["-c", replace(file("\${path.module}/data-task.sh"), "\\r\\n", "\\n")]

        resources {
          limits = {
            cpu    = "1"
            memory = "2Gi"
          }
        }

        volume_mounts {
          name       = "data"
          mount_path = "/data"
        }
      }
    }
  }

  # The secret has a value only while a run needs it, and Google takes no job that names one without.
  # So OpsCrew adds the login's reference (never its value) for a run, and takes it out after it.
  lifecycle {
    ignore_changes = [
      template[0].template[0].containers[0].env,
      client,
      client_version,
    ]
  }

  depends_on = [
    google_secret_manager_secret_iam_member.data_task,
    google_storage_bucket_iam_member.data_task,${onServer ? "\n    google_project_service.data_task," : ""}
  ]
}

# What OpsCrew starts a run with; nothing here is secret.
output "data_task" {
  value = {
    job    = google_cloud_run_v2_job.data_task.name
    secret = google_secret_manager_secret.data_task.secret_id
    bucket = google_storage_bucket.data_task.name
    prefix = ""
  }
}
`;
  return [
    { path: "data-task.tf", content: tf, kind: "iac" },
    { path: "data-task.sh", content: task.script, kind: "iac" },
  ];
}
