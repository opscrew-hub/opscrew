/** What storage.tf has beside the bucket's own settings: who gets at its files, and from where. */
import type { GcpTarget } from "@opscrew/plan-schema";
import {
  gcpAppBucket,
  gcpBucketUsed,
  gcpNamesBucket,
  UNFINISHED_UPLOAD_DAYS,
} from "../file-access";
import { gcpFilesBucket, hashedGcpId, hclString, type RenderGcpHclContext } from "./index";

/**
 * The bucket's name in HCL, which Google knows once in the world. Always the same for a project,
 * region and app, so a bucket that stayed after a destroy can be found again.
 */
export function bucketName(ctx: RenderGcpHclContext): string {
  if (!gcpNamesBucket(ctx.target)) return hclString(gcpFilesBucket(ctx.appName, ctx.environment));
  const app = hclString(`${ctx.appName}-${ctx.environment}`).slice(1, -1);
  return `"opscrew-files-\${substr(sha256("\${var.project_id}/\${var.region}/${app}"), 0, 40)}"`;
}

/** The rule that deletes the parts of an upload that nobody finished, for a bucket the app uses. */
export const unfinishedUploadsRule = (target: Pick<GcpTarget, "components">): string =>
  !gcpBucketUsed(target)
    ? ""
    : `  lifecycle_rule {
    condition {
      age = ${UNFINISHED_UPLOAD_DAYS}
    }
    action {
      type = "AbortIncompleteMultipartUpload"
    }
  }

`;

/** The addresses the app's pages come from: its domain, and the one the cloud gives it. */
function browserOrigins(ctx: RenderGcpHclContext): string[] {
  const domain = ctx.domain?.trim() ?? "";
  const own = domain === "" ? [] : [hclString(`https://${domain}`)];
  if (ctx.target.compute === "compute-engine") {
    return own.length > 0 ? own : [`"http://\${local.app_endpoint}"`];
  }
  const balanced = ctx.target.components.edge?.service === "global-alb-cloud-cdn";
  // Without the load balancer the app is at Cloud Run's own address, whatever its domain says.
  return balanced && own.length > 0 ? own : [...own, "google_cloud_run_v2_service.app.uri"];
}

/** The bucket's browser rules, for an app whose pages upload to addresses it signs. */
export function browserRules(ctx: RenderGcpHclContext): string {
  if (gcpAppBucket(ctx.target)?.browserUploads !== true) return "";
  return `  # Pages at the app's own addresses may upload to, and read from, the addresses the app signs.
  cors {
    origin          = [${browserOrigins(ctx).join(", ")}]
    method          = ["GET", "HEAD", "PUT", "POST"]
    response_header = ["Content-Type", "Content-MD5", "Content-Disposition", "Cache-Control", "Content-Range", "ETag", "Location", "x-goog-resumable", "x-goog-content-length-range", "x-amz-acl", "x-amz-content-sha256", "x-amz-date"]
    max_age_seconds = 3600
  }

`;
}

const member = (name: string, account: string) => `
resource "google_storage_bucket_iam_member" "${name}" {
  bucket = google_storage_bucket.app.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:\${google_service_account.${account}.email}"
}
`;

/** Who reads and writes the bucket's files: nobody else, and nobody its settings. */
export function fileAccess(ctx: RenderGcpHclContext): string {
  const bucket = gcpAppBucket(ctx.target);
  const s3Key = bucket?.s3Key === true;
  // An app that went back to storage of its own has no way in. Of a bucket of an earlier OpsCrew,
  // the right it gave stays.
  const disconnected = ctx.target.components.storage?.config.appAccess === false;
  const runtime =
    disconnected || (s3Key && gcpNamesBucket(ctx.target))
      ? ""
      : member("runtime_object_user", "runtime");
  const signs =
    bucket?.signsLinks !== true
      ? ""
      : `
# The app signs links to its files as itself, through Google's API: it has no key to sign with.
resource "google_service_account_iam_member" "runtime_signs_links" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:\${google_service_account.runtime.email}"
}
`;
  const files = !s3Key
    ? ""
    : `
# An S3 client can't sign in as the app does, so it has a key of this account, which reaches this
# bucket alone. OpsCrew makes the key after the apply: here its secret would be in the state.
resource "google_service_account" "files" {
  account_id   = ${hclString(hashedGcpId("files", `${ctx.appName}-${ctx.environment}`, 30))}
  display_name = ${hclString(`OpsCrew files SA (${ctx.appName}/${ctx.environment})`)}
}
${member("files_object_user", "files")}`;
  return `${runtime}${signs}${files}`;
}

/** The outputs of a bucket with a key: whose it is, and what OpsCrew does after the apply. */
export const fileKeyOutputs = (target: Pick<GcpTarget, "components">): string =>
  gcpAppBucket(target)?.s3Key !== true
    ? ""
    : `
output "files_key_account" {
  value = google_service_account.files.email
}

# Not done by this apply: OpsCrew does it right after, so the key's secret is never in the state.
output "opscrew_files_key" {
  value = "OpsCrew makes an HMAC key of \${google_service_account.files.email} for \${google_storage_bucket.app.name}, and writes it to Secret Manager."
}
`;
