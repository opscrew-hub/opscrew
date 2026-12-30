/**
 * The app's way into its bucket, in HCL (feature 109): the role its compute runs with, its rights to
 * that bucket alone, the bucket's own guard, and the addresses browsers may upload from.
 */
import type { AwsTarget } from "@opscrew/plan-schema";
import { ecsWeb } from "../ecs-task";
import { awsAppBucket, awsNamesBucket, ECS_APP_ROLE_SUFFIX } from "../file-access";
import { cloudFrontLive } from "./cloudfront";
import { hclString, type RenderAwsHclContext } from "./index";

type Computes = Pick<AwsTarget, "components" | "compute">;

/** Whether an ec2-compose host signs its Caddy in to Route 53, with a role that is there already. */
export const hostHasDnsRole = ({ components: { edge } }: Pick<AwsTarget, "components">) =>
  edge?.service === "cloudfront-acm" && edge.config.keepCloudflareDns === false;

/** Whether the compute needs the app's own IAM role (for S3 bucket access, SES `ses-api`, or Atlas `MONGODB-AWS` IAM auth). */
export function needsAppRole(target: Pick<AwsTarget, "components">): boolean {
  return (
    awsAppBucket(target) !== undefined ||
    target.components.email?.service === "ses-api" ||
    (target.components.database?.service === "mongodb-atlas-aws" &&
      target.components.database.config.iamAuth === true)
  );
}

/** The role the app signs in with (bucket access and/or SES API), by its name in HCL. */
export function appRole(target: Computes): string {
  if (target.compute === "lambda-web") return "lambda_exec";
  if (target.compute !== "ec2-compose") return "ecs_app";
  return hostHasDnsRole(target) ? "ec2_caddy_dns" : "ec2_app";
}

const assumedBy = (service: string) => `assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "${service}" }
        Action    = "sts:AssumeRole"
      }
    ]
  })`;

/** The web, worker and job tasks' own role on ECS; none without the app's bucket or SES API. */
export function ecsAppRole(target: Computes): string {
  if (!needsAppRole(target)) return "";
  return `
# What the app itself signs in with, in its web, worker and job tasks: its rights are in storage.tf/ses.tf. The
# role above only starts the tasks.
resource "aws_iam_role" "ecs_app" {
  name = "opscrew-\${var.app_name}-\${var.environment}${ECS_APP_ROLE_SUFFIX}"

  ${assumedBy("ecs-tasks.amazonaws.com")}
}
`;
}

/** An ec2-compose host's role and profile, unless it has the one for its DNS records. */
export function ec2AppRole(target: Computes): string {
  if (!needsAppRole(target) || hostHasDnsRole(target)) return "";
  return `
# What the app signs in with, through the host: every container on it can. Its rights are in
# storage.tf/ses.tf.
resource "aws_iam_role" "ec2_app" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ec2-app"

  ${assumedBy("ec2.amazonaws.com")}
}

resource "aws_iam_instance_profile" "ec2_app" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ec2-app"
  role = aws_iam_role.ec2_app.name
}
`;
}

/** The host's instance profile, by its name in HCL, if it has one. */
export function ec2Profile(target: Computes): string | undefined {
  return hostHasDnsRole(target) || needsAppRole(target) ? appRole(target) : undefined;
}

/** The addresses the app's pages come from: its domain, or the one the cloud gives it. */
function browserOrigins(ctx: RenderAwsHclContext): string[] {
  const domain = ctx.domain?.trim() ?? "";
  if (domain !== "") {
    const names = [domain, ...(ctx.wwwAlias === true ? [`www.${domain}`] : [])];
    return names.map((name) => `"https://${hclString(name)}"`);
  }
  if (cloudFrontLive(ctx)) return [`"https://\${aws_cloudfront_distribution.app.domain_name}"`];
  if (ecsWeb(ctx.target)) return [`"http://\${aws_lb.app.dns_name}"`];
  if (ctx.target.compute === "ec2-compose") {
    return ["http", "https"].map((scheme) => `"${scheme}://\${aws_eip.app.public_dns}"`);
  }
  return ctx.target.compute === "lambda-web" && ctx.appImage !== undefined
    ? ['trimsuffix(aws_lambda_function_url.app.function_url, "/")']
    : [];
}

/** The bucket's name, or what S3 completes to one. */
export const bucketNameAttribute = (target: Computes): string =>
  awsNamesBucket(target)
    ? "bucket = local.files_bucket"
    : `bucket_prefix = "opscrew-\${var.app_name}-\${var.environment}-"`;

const HASHED_NAME = `"opscrew-files-\${substr(sha256("\${local.account_id}/\${var.aws_region}/\${local.resource_name}"), 0, 40)}"`;

/** What storage.tf has beside the bucket itself: nothing for a bucket without the app's access. */
export function renderFileAccess(ctx: RenderAwsHclContext): string {
  const { target } = ctx;
  const bucket = awsAppBucket(target);
  const named = awsNamesBucket(target);
  const local =
    bucket === undefined && !named
      ? ""
      : `
# The bucket's name${named ? ", which AWS knows once in the world: made from the account, the region and the app" : ""}.
locals {
  files_bucket = ${named ? HASHED_NAME : "aws_s3_bucket.uploads.bucket"}
}
`;
  if (bucket === undefined) return local;
  const origins = bucket.browserUploads ? browserOrigins(ctx) : [];
  const cors =
    origins.length === 0
      ? ""
      : `
# Pages at the app's own addresses may upload to, and read from, the addresses the app signs.
resource "aws_s3_bucket_cors_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id

  cors_rule {
    allowed_headers = ["*"]
    allowed_methods = ["GET", "PUT", "POST", "HEAD"]
    allowed_origins = [${origins.join(", ")}]
    expose_headers  = ["ETag"]
    max_age_seconds = 3600
  }
}
`;
  return `${local}
# The app's rights: this bucket and its files, nothing else. No setting of the bucket itself, and no
# old version of a file.
resource "aws_iam_role_policy" "app_files" {
  name = "opscrew-\${var.app_name}-\${var.environment}-files"
  role = aws_iam_role.${appRole(target)}.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ListAppFiles"
        Effect = "Allow"
        Action = [
          "s3:GetBucketLocation",
          "s3:ListBucket",
          "s3:ListBucketMultipartUploads"
        ]
        Resource = "arn:\${local.partition}:s3:::\${local.files_bucket}"
      },
      {
        Sid    = "ReadWriteAppFiles"
        Effect = "Allow"
        Action = [
          "s3:AbortMultipartUpload",
          "s3:DeleteObject",
          "s3:GetObject",
          "s3:GetObjectAcl",
          "s3:ListMultipartUploadParts",
          "s3:PutObject",
          "s3:PutObjectAcl"
        ]
        Resource = "arn:\${local.partition}:s3:::\${local.files_bucket}/*"
      }
    ]
  })
}

# The bucket answers over TLS only.
resource "aws_s3_bucket_policy" "uploads" {
  bucket = aws_s3_bucket.uploads.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          "arn:\${local.partition}:s3:::\${local.files_bucket}",
          "arn:\${local.partition}:s3:::\${local.files_bucket}/*"
        ]
        Condition = {
          Bool = { "aws:SecureTransport" = "false" }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.uploads]
}
${cors}`;
}
