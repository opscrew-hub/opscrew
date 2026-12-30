/**
 * Vendored Terraform/OpenTofu HCL renderer for Wave 4 MongoDB Atlas on AWS (`mongodb-atlas-aws`,
 * Feature 114, D4, T11414).
 *
 * Non-negotiable invariants enforced here:
 * 1. `mongodb/mongodbatlas ~> 2.0` is pinned in `providers.tf` ONLY when `mongodb-atlas-aws` is
 *    selected (non-Atlas plans stay byte-identical and never download the Atlas provider).
 * 2. NEVER renders `mongodbatlas_database_user` (would persist plaintext `password` in `.tfstate`,
 *    Constitution IV); SCRAM-SHA-256 users (`opscrew_a` / `opscrew_b`) and `MONGODB-AWS` IAM role
 *    users are created strictly out-of-band via the Atlas Admin API v2.
 * 3. Dedicated `M10+` `mongodbatlas_advanced_cluster` with `backup_enabled = true` and
 *    `pit_enabled = true` (Cloud Backup + Continuous PITR), `termination_protection_enabled = true`
 *    on `production-ha`.
 * 4. Private networking ONLY: AWS VPC Peering (`$0` Atlas fee, default) or AWS PrivateLink
 *    (`+$14.60/mo` 2-AZ Interface Endpoints) — NEVER `0.0.0.0/0` IP access list.
 * 5. Deterministic teardown ordering: PrivateLink / VPC Peering resources depend on
 *    `mongodbatlas_advanced_cluster.app`, which depends on `mongodbatlas_project.app`, so
 *    `tofu destroy` tears down PrivateLink/VPC Peering -> cluster -> project cleanly.
 * 6. With VPC Peering the cluster waits for the network container: Atlas makes one with an address
 *    range of its own for the first cluster of a region that has none, and refuses a second.
 */
import { ATLAS_RESTORE_WINDOW_DAYS, atlasConfig, atlasRegionForAws } from "../atlas";
import { awsBehindNat } from "../ecs-task";
import { hclString, type RenderAwsHclContext } from "./index";

/** Provider block snippet emitted inside `required_providers` ONLY for `mongodb-atlas-aws`. */
export const ATLAS_REQUIRED_PROVIDER = `
    mongodbatlas = {
      source  = "mongodb/mongodbatlas"
      version = "~> 2.0"
    }`;

/** Top-level provider block emitted in `providers.tf` ONLY for `mongodb-atlas-aws` (reads OAuth env vars). */
export const ATLAS_PROVIDER_BLOCK = `
# MongoDB Atlas provider authenticates via MONGODB_ATLAS_CLIENT_ID and MONGODB_ATLAS_CLIENT_SECRET
# (OAuth 2.0 Service Account env vars) — never hardcoded credentials in HCL (Constitution IV).
provider "mongodbatlas" {}
`;

/**
 * The app's name and environment in at most 23 characters, for the cluster: Atlas tells clusters of a
 * project apart by the first 23, takes no hyphen as the 23rd, and no longer name in a peered project
 * (https://www.mongodb.com/docs/atlas/reference/atlas-limits/, read 2026-12-30).
 */
const CLUSTER_NAME =
  '"${trim(substr("${var.app_name}-${var.environment}", 0, 14), "-")}-${substr(sha256("${var.app_name}-${var.environment}"), 0, 8)}"';

/** Renders `database.tf` for Wave 4 MongoDB Atlas on AWS (`mongodb-atlas-aws`). */
export function renderAtlasTf(ctx: RenderAwsHclContext): string | undefined {
  const cfg = atlasConfig(ctx.target);
  if (cfg === undefined) return undefined;

  const atlasRegion = atlasRegionForAws(ctx.target.region);
  const backups = ctx.target.guardrails.automatedBackups ? "true" : "false";
  const terminationProtection = ctx.target.preset === "production-ha" ? "true" : "false";
  const atlasCidr = hclString(cfg.atlasCidrBlock);
  const ownedVpc = ctx.target.pins.existingVpcId === undefined;
  const behindNat = awsBehindNat(ctx.target);
  const peers = ctx.target.pins.existingVpcId !== undefined && !cfg.privateLink;
  // The app and the data task run in one of the two lists (hcl/index.ts, hcl/data-task.ts).
  const subnets = `local.${behindNat ? "private" : "public"}_subnet_ids`;
  const vpcBlock = peers ? "local.atlas_vpc_blocks[0]" : "local.vpc_cidr_blocks[0]";
  const connection = cfg.privateLink
    ? "mongodbatlas_privatelink_endpoint_service.app"
    : "aws_vpc_peering_connection_accepter.atlas";

  const networkTf = cfg.privateLink
    ? `# Private AWS PrivateLink connection (+$14.60/mo for 2-AZ AWS Interface Endpoints).
# Depends on the cluster so \`tofu destroy\` tears down PrivateLink -> cluster -> project cleanly.
resource "mongodbatlas_privatelink_endpoint" "app" {
  project_id    = mongodbatlas_project.app.id
  provider_name = "AWS"
  region        = "${atlasRegion}"

  depends_on = [mongodbatlas_advanced_cluster.app]
}

resource "aws_security_group" "atlas_privatelink" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-atlas-pl"
  description = "PrivateLink endpoint ingress from app compute${ctx.dataTask === undefined ? "" : " and data task"} security groups only."
  vpc_id      = local.vpc_id

  ingress {
    description     = "MongoDB Atlas PrivateLink ports from app compute"
    from_port       = 1024
    to_port         = 65535
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }${
    ctx.dataTask === undefined
      ? ""
      : `

  ingress {
    description     = "MongoDB Atlas PrivateLink ports from data task"
    from_port       = 1024
    to_port         = 65535
    protocol        = "tcp"
    security_groups = [aws_security_group.data_task.id]
  }`
  }
}

resource "aws_vpc_endpoint" "atlas" {
  vpc_id             = local.vpc_id
  service_name       = mongodbatlas_privatelink_endpoint.app.endpoint_service_name
  vpc_endpoint_type  = "Interface"
  subnet_ids         = slice(local.private_subnet_ids, 0, min(2, length(local.private_subnet_ids)))
  security_group_ids = [aws_security_group.atlas_privatelink.id]
}

resource "mongodbatlas_privatelink_endpoint_service" "app" {
  project_id          = mongodbatlas_project.app.id
  private_link_id     = mongodbatlas_privatelink_endpoint.app.private_link_id
  endpoint_service_id = aws_vpc_endpoint.atlas.id
  provider_name       = "AWS"
}
`
    : `# Private AWS VPC Peering ($0 Atlas peering fee; AWS cross-VPC data transfer ~$0.01/GB).
# Depends on the cluster so \`tofu destroy\` tears down VPC Peering -> cluster -> project cleanly.
resource "mongodbatlas_network_container" "app" {
  project_id       = mongodbatlas_project.app.id
  atlas_cidr_block = "${atlasCidr}"
  provider_name    = "AWS"
  region_name      = "${atlasRegion}"
}

${
  peers
    ? `# The blocks of the VPC that the subnets of the app and of OpsCrew's data task are in. A peering
# connection takes one block for the way back from Atlas, and two VPCs can have one connection only.
locals {
  atlas_vpc_blocks = distinct(flatten([
    for id in ${subnets} : [
      for block in local.vpc_cidr_blocks : block
      if tonumber(split("/", block)[1]) <= tonumber(split("/", data.aws_subnet.vpc[id].cidr_block)[1]) &&
      cidrhost("\${split("/", data.aws_subnet.vpc[id].cidr_block)[0]}/\${split("/", block)[1]}", 0) == cidrhost(block, 0)
    ]
  ]))
}

`
    : ""
}resource "mongodbatlas_network_peering" "app" {
  project_id             = mongodbatlas_project.app.id
  container_id           = mongodbatlas_network_container.app.container_id
  accepter_region_name   = var.aws_region
  provider_name          = "AWS"
  route_table_cidr_block = ${vpcBlock}
  vpc_id                 = local.vpc_id
  aws_account_id         = local.account_id

  depends_on = [mongodbatlas_advanced_cluster.app]${
    peers
      ? `

  lifecycle {
    precondition {
      condition     = length(local.atlas_vpc_blocks) == 1
      error_message = "The app's subnets in the VPC ${hclString(ctx.target.pins.existingVpcId ?? "")} aren't all in one address block of it, and a VPC peering with MongoDB Atlas can answer to one block only. Set database.privateLink=true (opscrew design --set), which reaches all of them, or keep the app's subnets in one block."
    }
  }`
      : ""
  }
}

resource "aws_vpc_peering_connection_accepter" "atlas" {
  vpc_peering_connection_id = mongodbatlas_network_peering.app.connection_id
  auto_accept               = true
}

resource "mongodbatlas_project_ip_access_list" "vpc" {
  project_id = mongodbatlas_project.app.id
  cidr_block = ${vpcBlock}
  comment    = "Private access from OpsCrew app VPC CIDR over AWS VPC Peering only."
}
${
  ownedVpc
    ? `
resource "aws_route" "atlas_private" {
  route_table_id            = aws_route_table.private.id
  destination_cidr_block    = "${atlasCidr}"
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.atlas.id
}
${
  !behindNat
    ? `
resource "aws_route" "atlas_public" {
  route_table_id            = aws_route_table.public.id
  destination_cidr_block    = "${atlasCidr}"
  vpc_peering_connection_id = aws_vpc_peering_connection_accepter.atlas.id
}
`
    : ""
}`
    : `
# NOTE: Using an existing VPC (pins.existingVpcId): OpsCrew does not manage your existing VPC route
# tables. Add a route for "${atlasCidr}" -> aws_vpc_peering_connection_accepter.atlas.id in your
# VPC route tables after apply, or enable --set database.privateLink=true instead.
`
}
`;

  // Atlas asks that a less frequent backup stays at least as long as a more frequent one.
  const hourlyDays = Math.min(cfg.backupRetentionDays, ATLAS_RESTORE_WINDOW_DAYS);
  const scheduleTf = ctx.target.guardrails.automatedBackups
    ? `
# The plan's database.backupRetentionDays: each daily backup stays that long. This replaces Atlas's own
# schedule, with its weekly, monthly and yearly backups.
resource "mongodbatlas_cloud_backup_schedule" "app" {
  project_id               = mongodbatlas_project.app.id
  cluster_name             = mongodbatlas_advanced_cluster.app.name
  reference_hour_of_day    = 3
  reference_minute_of_hour = 0
  restore_window_days      = ${hourlyDays}

  policy_item_hourly {
    frequency_interval = 6
    retention_unit     = "days"
    retention_value    = ${hourlyDays}
  }

  policy_item_daily {
    frequency_interval = 1
    retention_unit     = "days"
    retention_value    = ${cfg.backupRetentionDays}
  }
}
`
    : "";

  return `# Managed MongoDB Atlas on AWS (${cfg.tier} 3-node Multi-AZ replica set, MongoDB ${hclString(cfg.mongoDbMajorVersion)}).
# - Zero database users or passwords in HCL or .tfstate (Constitution IV): OpsCrew creates
#   ${cfg.iamAuth ? "the MONGODB-AWS IAM role user" : "SCRAM-SHA-256 users (opscrew_a / opscrew_b)"} out-of-band via the Atlas Admin API v2.
# - Dedicated M10+ tier with Cloud Backup + Continuous PITR; public-only M0/Flex are never used.
# - Destroy order: PrivateLink / VPC Peering -> cluster -> project.
variable "atlas_org_id" {
  type        = string
  description = "MongoDB Atlas Organization ID (passed via TF_VAR_atlas_org_id from MONGODB_ATLAS_ORG_ID; non-secret)."
}

resource "mongodbatlas_project" "app" {
  name   = "opscrew-\${var.app_name}-\${var.environment}"
  org_id = var.atlas_org_id
}

resource "mongodbatlas_advanced_cluster" "app" {
  project_id                     = mongodbatlas_project.app.id
  name                           = ${CLUSTER_NAME}
  cluster_type                   = "REPLICASET"
  mongo_db_major_version         = "${hclString(cfg.mongoDbMajorVersion)}"
  backup_enabled                 = ${backups}
  pit_enabled                    = ${backups}
  termination_protection_enabled = ${terminationProtection}

  replication_specs = [
    {
      region_configs = [
        {
          provider_name = "AWS"
          region_name   = "${atlasRegion}"
          priority      = 7
          electable_specs = {
            instance_size = "${cfg.tier}"
            node_count    = 3
            disk_size_gb  = ${cfg.storageGb}
          }
        }
      ]
    }
  ]

  lifecycle {
    # Destroy approval disables termination protection out-of-band before \`tofu destroy\`.
    ignore_changes = [termination_protection_enabled]
  }${cfg.privateLink ? "" : "\n\n  depends_on = [mongodbatlas_network_container.app]"}
}
${scheduleTf}
${networkTf}
# Read once the private connection is there: until then the cluster has no private address.
data "mongodbatlas_advanced_cluster" "app" {
  project_id = mongodbatlas_project.app.id
  name       = mongodbatlas_advanced_cluster.app.name

  depends_on = [${connection}]
}
`;
}
