/** What Google Cloud runs the app's release command in (feature 104, plan.md decision 12). */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { hashedGcpId, hclString, type RenderGcpHclContext } from "./index";

/** The name of the app's release job, and of the view of the logs that shows only the job's. */
export const gcpReleaseJobName = (appName: string, environment: string): string =>
  hashedGcpId("opscrew-release", `${appName}-${environment}`, 49);

/** The job's file; none on a server, where the deploy runs the command beside the app. */
export function renderRelease(ctx: RenderGcpHclContext): ManagedCloudRenderedFile[] {
  if (ctx.release === undefined || ctx.target.compute !== "cloud-run") return [];
  const job = gcpReleaseJobName(ctx.appName, ctx.environment);
  const { cpu, memoryMb } = ctx.target.components.compute?.config ?? {};
  const content = `# Runs the app's release command (app.releaseCommand), as a database migration: each deploy starts it
# once in the new image, as the app itself (its identity, its network, its settings), before that
# image gets any visitor. Between deploys nothing of it runs or costs.
resource "google_cloud_run_v2_job" "release" {
  name                = ${hclString(job)}
  location            = var.region
  deletion_protection = false

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account = google_service_account.runtime.email
      timeout         = "1800s"
      max_retries     = 0

      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = local.active_vpc_name
          subnetwork = google_compute_subnetwork.app.name
        }
      }

      containers {
        image = var.container_image

        resources {
          limits = {
            cpu    = ${hclString(String(typeof cpu === "number" ? Math.max(cpu, 1) : 1))}
            memory = ${hclString(`${Math.max(typeof memoryMb === "number" ? memoryMb : 512, 512)}Mi`)}
          }
        }
      }
    }
  }

  # Each deploy sets these: the image, the command, and the app's settings.
  lifecycle {
    ignore_changes = [
      template[0].labels,
      template[0].template[0].containers[0].image,
      template[0].template[0].containers[0].command,
      template[0].template[0].containers[0].args,
      template[0].template[0].containers[0].env,
      template[0].template[0].containers[0].name,
      client,
      client_version,
    ]
  }
}

# A deploy changes this job, starts it and stops one that takes too long.
resource "google_cloud_run_v2_job_iam_member" "release" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_job.release.name
  role     = "roles/run.developer"
  member   = "serviceAccount:\${google_service_account.deploy.email}"
}

# A deploy shows the command's last lines when it fails, and may read this job's logs for it, and
# none of the app's.
resource "google_logging_log_view" "release" {
  name        = ${hclString(job)}
  bucket      = "projects/\${var.project_id}/locations/global/buckets/_Default"
  description = ${hclString(`The release command of ${ctx.appName} (${ctx.environment}).`)}
  filter      = "resource.type = \\"cloud_run_job\\" AND resource.labels.job_name = \\"${job}\\""
}

resource "google_logging_log_view_iam_member" "release" {
  parent   = "projects/\${var.project_id}"
  location = "global"
  bucket   = "_Default"
  name     = ${hclString(job)}
  role     = "roles/logging.viewAccessor"
  member   = "serviceAccount:\${google_service_account.deploy.email}"

  depends_on = [google_logging_log_view.release]
}
`;
  return [{ path: "release.tf", content, kind: "iac" }];
}
