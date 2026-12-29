/**
 * Vendored Terraform/OpenTofu HCL renderer for Amazon Aurora Serverless v2 clusters
 * (`aurora-postgres-serverless-v2`, `aurora-mysql-serverless-v2`, Feature 114, Wave 3, D3).
 *
 * Security & Constitution invariants:
 * - Zero plaintext `master_password` in HCL or `.tfstate` (Constitution IV): creates cluster with
 *   `manage_master_user_password = true` (ignored on subsequent plans) and sets the password
 *   out-of-band via `ModifyDBCluster` after hash-bound approval.
 * - `storage_encrypted = true` on `aws_rds_cluster` and `publicly_accessible = false` on every
 *   `aws_rds_cluster_instance` (`instance_class = "db.serverless"`).
 * - TLS enforced unconditionally via `aws_rds_cluster_parameter_group` (`rds.force_ssl = "1"` for
 *   PostgreSQL; `require_secure_transport = "ON"` for MySQL).
 * - Private `aws_security_group.db` admits ONLY the engine port from `aws_security_group.app`
 *   (and `aws_security_group.data_task` when the in-VPC data task is rendered).
 * - `backup_retention_period` is always `1..35` (never `0`).
 * - Common Terraform >= 1.6 / OpenTofu >= 1.6 dialect (Constitution III).
 * - Separate ADR 0037 `ecs_release_execution` role + release DB owner secret when
 *   `aurora-postgres-serverless-v2` runs with `app.releaseCommand`.
 */
import {
  awsAppSecrets,
  hclReleaseSecretsReadStatement,
  isAwsDatabaseSecretName,
} from "../app-secrets";
import { AWS_DATABASE_NAME } from "../app-services";
import { AURORA_DEFAULT_RETENTION_DAYS, auroraConfig, auroraParameterGroupFamily } from "../aurora";
import { existingVpcPrecondition, hclString, type RenderAwsHclContext } from "./index";

/** Renders `database.tf` for an Amazon Aurora Serverless v2 target. */
export function renderAuroraTf(ctx: RenderAwsHclContext): string {
  const cfg = auroraConfig(ctx.target);
  if (cfg === undefined) {
    throw new Error(
      `renderAuroraTf called for non-Aurora database "${ctx.target.components.database?.service ?? "none"}"`,
    );
  }
  const { spec } = cfg;
  const publiclyAccessible = ctx.target.guardrails.privateDatabase ? "false" : "true";
  const storageEncrypted = ctx.target.guardrails.encryptionAtRest ? "true" : "false";
  const deletionProtection = ctx.target.preset === "production-ha" ? "true" : "false";
  const backupDays = Math.max(
    1,
    Math.min(35, cfg.backupRetentionDays || AURORA_DEFAULT_RETENTION_DAYS),
  );
  // Keep deployed version if already provisioned; otherwise use the designed Aurora version.
  const version =
    ctx.deployedDatabase?.engine === spec.engine && ctx.deployedDatabase.version.trim() !== ""
      ? ctx.deployedDatabase.version.trim()
      : cfg.engineVersion;
  const family = auroraParameterGroupFamily(cfg.service, version);
  const storageTypeHcl = cfg.storageType === "aurora-iopt1" ? "aurora-iopt1" : "aurora";
  const autoPauseLine =
    cfg.minAcu === 0 ? `\n    seconds_until_auto_pause = ${cfg.secondsUntilAutoPause}` : "";

  const secrets = awsAppSecrets(ctx.target, ctx.appName, ctx.environment, ctx.secretNames);
  const releaseDbNames = secrets.names.filter(isAwsDatabaseSecretName);
  const needsReleaseOwnerRole =
    cfg.service === "aurora-postgres-serverless-v2" &&
    ctx.target.compute !== "ec2-compose" &&
    ctx.release !== undefined &&
    releaseDbNames.length > 0;
  const releaseOwnerTf = !needsReleaseOwnerRole
    ? ""
    : `
${
  secrets.store === "secrets-manager"
    ? `# Separate Secrets Manager secret holding the ADR 0037 app_owner login for release migrations (never readable by web/worker tasks).
resource "aws_secretsmanager_secret" "release_db" {
  name        = "opscrew/\${var.app_name}/\${var.environment}/release-db"
  description = "Release command database owner login for opscrew-\${var.app_name}-\${var.environment} (populated out-of-band)."
}
`
    : ""
}# Dedicated ECS execution role for app.releaseCommand so only migrations can read the ADR 0037 app_owner login.
resource "aws_iam_role" "ecs_release_execution" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-release-exec"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_release_execution" {
  role       = aws_iam_role.ecs_release_execution.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "ecs_release_secrets" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-release-secrets"
  role = aws_iam_role.ecs_release_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
${hclReleaseSecretsReadStatement(secrets, releaseDbNames, "ReadReleaseAndAppSecrets")}
    ]
  })
}
`;

  const readerTf = !cfg.multiAz
    ? ""
    : `
resource "aws_rds_cluster_instance" "reader" {
  identifier           = "opscrew-\${var.app_name}-\${var.environment}-reader"
  cluster_identifier   = aws_rds_cluster.app.id
  instance_class       = "db.serverless"
  engine               = aws_rds_cluster.app.engine
  engine_version       = aws_rds_cluster.app.engine_version
  db_subnet_group_name = aws_db_subnet_group.app.name
  publicly_accessible  = ${publiclyAccessible}
  promotion_tier       = 2
}
`;

  return `# Private Amazon Aurora Serverless v2 cluster (${cfg.service}, publicly_accessible = ${publiclyAccessible}, encrypted = ${storageEncrypted}, TLS enforced).
variable "aurora_skip_final_snapshot" {
  description = "Skip taking a final Aurora cluster snapshot on destroy (set only by \`opscrew destroy --delete-data\` after typed confirmation)."
  type        = bool
  default     = false
}

resource "aws_db_subnet_group" "app" {
  name       = "opscrew-\${var.app_name}-\${var.environment}-db"
  subnet_ids = local.private_subnet_ids
${existingVpcPrecondition(ctx, "private", "the database")}}

resource "aws_security_group" "db" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-db"
  description = "Private Aurora Serverless v2 access from app security group only."
  vpc_id      = local.vpc_id

  ingress {
    description     = "Database access from app compute security group only"
    from_port       = ${spec.port}
    to_port         = ${spec.port}
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }${
    ctx.dataTask === undefined
      ? ""
      : `

  ingress {
    description     = "Database access from the data task, which runs only when OpsCrew starts it"
    from_port       = ${spec.port}
    to_port         = ${spec.port}
    protocol        = "tcp"
    security_groups = [aws_security_group.data_task.id]
  }`
  }
}

resource "aws_rds_cluster_parameter_group" "app" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-aurora"
  family      = "${hclString(family)}"
  description = "Enforces TLS on Aurora Serverless v2 for \${var.app_name} (\${var.environment})."

  parameter {
    name  = "${spec.tlsParameterName}"
    value = "${spec.tlsParameterValue}"
  }
}

resource "aws_rds_cluster" "app" {
  cluster_identifier              = "opscrew-\${var.app_name}-\${var.environment}"
  engine                          = "${spec.awsEngine}"
  engine_mode                     = "provisioned"
  engine_version                  = "${hclString(version)}"
  database_name                   = "${AWS_DATABASE_NAME}"
  master_username                 = "${spec.masterUser}"
  # AWS makes the first password, which nobody reads. OpsCrew sets its own right after the apply via
  # ModifyDBCluster and turns this off, so no password is ever in this file or in .tfstate.
  manage_master_user_password     = true
  storage_encrypted               = ${storageEncrypted}
  storage_type                    = "${storageTypeHcl}"
  db_subnet_group_name            = aws_db_subnet_group.app.name
  vpc_security_group_ids          = [aws_security_group.db.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.app.name
  backup_retention_period         = ${backupDays}
  deletion_protection             = ${deletionProtection}
  skip_final_snapshot             = var.aurora_skip_final_snapshot
  final_snapshot_identifier       = "opscrew-\${var.app_name}-\${var.environment}-final-\${formatdate("YYYYMMDDhhmmss", timestamp())}"

  serverlessv2_scaling_configuration {
    min_capacity = ${cfg.minAcu}
    max_capacity = ${cfg.maxAcu}${autoPauseLine}
  }

  lifecycle {
    ignore_changes = [
      manage_master_user_password,
      master_password,
      engine_version,
      final_snapshot_identifier,
    ]
  }
}

resource "aws_rds_cluster_instance" "writer" {
  identifier           = "opscrew-\${var.app_name}-\${var.environment}-writer"
  cluster_identifier   = aws_rds_cluster.app.id
  instance_class       = "db.serverless"
  engine               = aws_rds_cluster.app.engine
  engine_version       = aws_rds_cluster.app.engine_version
  db_subnet_group_name = aws_db_subnet_group.app.name
  publicly_accessible  = ${publiclyAccessible}
  promotion_tier       = 1
}
${readerTf}${releaseOwnerTf}`;
}
