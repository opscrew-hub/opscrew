/**
 * Vendored readable AWS OpenTofu/Terraform HCL renderer (Feature 034, T3405, ADR 0040 D10–D11).
 *
 * Renders pinned `hashicorp/aws ~> 6.0` HCL files into `infra/` so users can inspect or run
 * `tofu` without OpsCrew (Constitution II):
 * - All interpolated strings escaped via `hclString()` (zero HCL template/quote injection).
 * - Zero plaintext secrets in HCL or Terraform state (`aws_secretsmanager_secret` / SSM metadata shells only).
 * - Strict GitHub Actions OIDC trust policy (`StringEquals` on `aud` and exact repo/environment `sub`,
 *   matching workflow `environment:` and supporting July 2026 immutable numeric org/repo IDs; zero wildcards).
 * - Working VPC/existing-VPC locals, app egress + app->DB ingress security groups, lean public-subnet
 *   Fargate (`assign_public_ip = true` + strict SG per ADR 0040 D9), per-compute renderers (refusing
 *   unsupported kinds), ACM certificate + `acm_validation_records` output for Cloudflare DNS-01,
 *   private encrypted databases, S3 Block Public Access + SSE, and explicit CloudWatch `retention_in_days`.
 */
import { createHash } from "node:crypto";
import type {
  ManagedCloudDataTask,
  ManagedCloudDeployedDatabase,
  ManagedCloudFileRules,
  ManagedCloudJob,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
  ManagedCloudWorker,
  MIN_FILE_VERSION_DAYS,
} from "@opscrew/contracts";
import {
  type AwsTarget,
  isAwsAuroraDatabaseService,
  isAwsEc2EbsDatabaseService,
  isAwsMongoDbAtlasService,
} from "@opscrew/plan-schema";
import {
  type AwsAppSecrets,
  awsAppSecrets,
  hclParameterArn,
  hclReleaseSecretDescribeStatement,
  hclSecretDescribeStatement,
  hclSecretsReadStatement,
  isAwsDatabaseSecretName,
} from "../app-secrets";
import {
  AWS_DATABASE_NAME,
  AWS_DATABASE_USER,
  awsAppServiceOutputs,
  awsDatabaseDiskGb,
  awsDatabaseEngine,
  requireAwsAppServices,
} from "../app-services";
import { awsComputeArchitecture } from "../architecture";
import { AwsProviderError } from "../connector";
import {
  type AwsEcsAutoscaleConfig,
  checkEcsAutoscaleBudget,
  ecsAutoscaleConfig,
  ecsAutoscaleInitialDesiredCount,
} from "../ecs-autoscale";
import {
  AWS_JOB_FAMILY,
  type AwsEcsTaskSettings,
  awsBehindNat,
  checkEcsEc2Fit,
  checkedEnvironment,
  checkedWorkers,
  ECS_EC2_ROOT_VOLUME_GB,
  type EcsContainerRefs,
  type EcsContainerValue,
  ec2ComposeVolumeGb,
  ecsAppContainer,
  ecsEc2Capacity,
  ecsJobTaskSettings,
  ecsTaskSettings,
  ecsWeb,
  ecsWebStopTimeout,
  ecsWorkerStopTimeout,
  ecsWorkerTaskSettings,
} from "../ecs-task";
import { awsAppBucket, ECS_APP_ROLE_SUFFIX } from "../file-access";
import { OLD_VERSIONS_RULE } from "../file-store";
import { AWS_RELEASE_FAMILY, hclReleaseStatements, requireAwsRelease } from "../release";
import { ATLAS_PROVIDER_BLOCK, ATLAS_REQUIRED_PROVIDER, renderAtlasTf } from "./atlas";
import { renderAuroraTf } from "./aurora";
import {
  acmCertificateResources,
  CLOUDFRONT_ORIGIN_SECURITY_GROUP,
  cloudFrontLive,
  renderCloudFrontTf,
} from "./cloudfront";
import { renderDataTask } from "./data-task";
import { renderEc2DbTf } from "./ec2-db";
import {
  bucketNameAttribute,
  ec2AppRole,
  ec2Profile,
  ecsAppRole,
  hostHasDnsRole,
  needsAppRole,
  renderFileAccess,
} from "./files";
import { ARCHIVE_PROVIDER, callsRoutes, hclMoveJobsStatements, renderJobs } from "./jobs";
import { renderSesTf } from "./ses";

/** Pinned AWS Terraform provider constraint (verified v6.74.0 in `specs/034-aws/research.md` R5). */
export const AWS_PROVIDER_VERSION = "~> 6.0" as const;

/** Shared canonical RDS instance identifier used by HCL rendering and snapshot/drill operations. */
export function awsDbIdentifier(appName: string, environment: string): string {
  return `opscrew-${appName}-${environment}`;
}

/** The cache's id: at most 40 letters, digits and hyphens, starting with a letter. */
function awsCacheId(appName: string, environment: string): string {
  const raw = `opscrew-${appName}-${environment}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/-$/, "");
  if (raw.length <= 40) return raw;
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${raw.slice(0, 33).replace(/-$/, "")}-${suffix}`;
}

/**
 * Escapes an arbitrary string for safe placement inside a double-quoted HCL string literal,
 * neutralizing quotes, backslashes, newlines, `${...}` interpolations, and `%{...}` directives.
 */
export function hclString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\$\{/g, () => "$${")
    .replace(/%\{/g, () => "%%{");
}

/**
 * HCL's keywords, quoted when they are an object's key: a bare `for` there starts a `for`
 * expression, so `{ for = 1 }` doesn't parse (a worker can be named `for`, #87).
 */
const HCL_KEYWORDS: ReadonlySet<string> = new Set([
  "for",
  "in",
  "if",
  "else",
  "endfor",
  "endif",
  "true",
  "false",
  "null",
]);

/** An HCL expression, written as is (a reference such as `var.app_image`). */
export class HclExpr {
  constructor(readonly hcl: string) {}
}

/** Writes `value` as an HCL expression: literals escaped, `HclExpr`s as they are. */
export function hclValue(value: EcsContainerValue<HclExpr>, indent: string): string {
  if (value instanceof HclExpr) return value.hcl;
  if (typeof value === "string") return `"${hclString(value)}"`;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    return `[\n${value.map((item) => `${inner}${hclValue(item, inner)}`).join(",\n")}\n${indent}]`;
  }
  // As `tofu fmt`: the `=` of consecutive one-line attributes lines up.
  const entries = Object.entries(value).map(([key, item]) => ({
    key:
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !HCL_KEYWORDS.has(key) ? key : `"${hclString(key)}"`,
    text: hclValue(item, inner),
  }));
  const lines: string[] = [];
  for (let i = 0; i < entries.length; ) {
    let end = i;
    while (end < entries.length && !entries[end]?.text.includes("\n")) end += 1;
    const group = entries.slice(i, Math.max(end, i + 1));
    const width = end > i ? Math.max(...group.map((e) => e.key.length)) : 0;
    for (const e of group) lines.push(`${inner}${e.key.padEnd(width)} = ${e.text}`);
    i += group.length;
  }
  return `{\n${lines.join("\n")}\n${indent}}`;
}

/** The app's secrets of `ctx`, checked. */
export function contextSecrets(ctx: RenderAwsHclContext): AwsAppSecrets {
  return awsAppSecrets(ctx.target, ctx.appName, ctx.environment, ctx.secretNames);
}

export interface RenderAwsHclContext {
  readonly appName: string;
  readonly environment: string;
  readonly infraDir: string;
  readonly target: AwsTarget;
  readonly domain?: string;
  /** Also serve `www.<domain>` (the plan's `dns.www`); CloudFront in front of the app covers it. */
  readonly wwwAlias?: boolean;
  readonly github: {
    readonly owner: string;
    readonly repo: string;
    /** Optional numeric GitHub IDs for July 2026+ immutable OIDC subject claims. */
    readonly ownerId?: number;
    readonly repoId?: number;
    readonly environmentName?: string;
    readonly branch?: string;
  };
  /** The app's container port (the plan's `app.port`); default 8080. */
  readonly containerPort?: number;
  /** The app's health route the load balancer checks (the plan's `app.healthPath`); default `/health`. */
  readonly healthPath?: string;
  /**
   * The app's secret environment variables (the plan's `app.env` entries marked `secret`): the
   * compute reads each from the target's secrets store, by name only (never a value).
   */
  readonly secretNames?: readonly string[];
  /** The app's enabled workers (the plan's `processes.workers`): on ECS, a service each (#87). */
  readonly workers?: readonly ManagedCloudWorker[];
  /** Its enabled scheduled jobs (`hcl/jobs.ts`): any on ECS, those that call a route elsewhere. */
  readonly jobs?: readonly ManagedCloudJob[];
  /**
   * The app's plain, non-secret environment variables (the contract's `appEnv`): on ECS,
   * the web and worker containers get each; any other compute refuses them (`checkedEnvironment`).
   */
  readonly appEnv?: Readonly<Record<string, string>>;
  /** The web container's stop grace (`ecsWebStopTimeout`); absent: ECS's default. */
  readonly stopGraceSeconds?: number;
  /**
   * The app is a WordPress site (the contract's `wordpress`): CloudFront's probe Function leaves
   * `/wp-admin` and `/wp-login.php` open, so its owner can sign in. Absent or false: it blocks
   * every probe path.
   */
  readonly wordpress?: boolean;
  /**
   * A WordPress site's `/xmlrpc.php` stays open in CloudFront's probe Function too (the plan's
   * `security.wordpressXmlrpc`, for Jetpack and the WordPress mobile apps). Read only with
   * `wordpress`. Absent or false: blocked.
   */
  readonly wordpressXmlrpc?: boolean;
  /**
   * `root`: CloudFront's probe Function blocks its paths only at the start of the request's path
   * (the plan's `security.probeRule`). Absent: anywhere in the path.
   */
  readonly probeRule?: "root";
  /**
   * The plan's `security.wafCustomRules`. False: CloudFront blocks no probe path (behind a load
   * balancer it then has no Function; on `ec2-compose` the Function stays, for the origin's
   * header). Absent or true: it blocks them.
   */
  readonly wafCustomRules?: boolean;
  /**
   * The app's newest image in its ECR repository (`repository@sha256:…`). `lambda-web` plans its
   * function, the function URL and `app_endpoint` only once it is set: Lambda takes an image only
   * from that repository, which is empty until the first deploy pushes to it (#87).
   */
  readonly appImage?: string;
  /**
   * The networks that reach an `ec2-compose` host's SSH port, which OpsCrew's server deploy uses
   * (the plan's `security.sshAllowedCidrs`). Absent or empty: the host admits no SSH.
   */
  readonly sshAllowedCidrs?: readonly string[];
  /**
   * The networks that reach an `ec2-compose` host's web ports behind Cloudflare's proxy
   * (Cloudflare's ranges). Absent or empty: 80 and 443 are open to the internet.
   */
  readonly webAllowedCidrs?: readonly string[];
  /** Optional `floci` / custom endpoint URL (e.g., `http://localhost:4566`) for local emulator tests. */
  readonly endpointUrl?: string;
  /**
   * Whether to create `aws_iam_openid_connect_provider.github` (default `false` — uses a `data`
   * lookup so existing AWS accounts do not fail with `EntityAlreadyExists`).
   */
  readonly createOidcProvider?: boolean;
  /** What the data task of the app's RDS database runs (feature 104). Absent: no such task. */
  readonly dataTask?: ManagedCloudDataTask;
  /** The app's release command: the deploy role may then run it. Absent: the app has none. */
  readonly release?: ManagedCloudRelease;
  /** The rules already on the bucket (the contract's `fileRules`). */
  readonly fileRules?: ManagedCloudFileRules;
  /** The app's bucket that is there already (the contract's `keptBucket`). */
  readonly keptBucket?: string;
  /** What the state holds (the contract's `stateResources`). */
  readonly stateResources?: readonly string[];
  /** The database the app has already (the contract's `deployedDatabase`). */
  readonly deployedDatabase?: ManagedCloudDeployedDatabase;
  /**
   * When true, the SES domain identity already exists in this AWS account and region, so HCL
   * reads it via a `data` source instead of managing or destroying it (Feature 114, D2.7).
   */
  readonly existingEmailIdentity?: boolean;
  /**
   * When true, `_dmarc.<domain>` already exists in Route 53 outside this state, so `ses.tf`
   * omits `aws_route53_record.ses_dmarc` to avoid clobbering or failing `tofu apply` (B4).
   */
  readonly skipDmarcRecord?: boolean;
}

/** Builds the exact, wildcard-free GitHub OIDC `sub` claim (research R4). */
export function githubOidcSubject(github: RenderAwsHclContext["github"]): string {
  const repoSlug =
    github.ownerId !== undefined && github.repoId !== undefined
      ? `${github.owner}@${github.ownerId}/${github.repo}@${github.repoId}`
      : `${github.owner}/${github.repo}`;
  if (github.environmentName !== undefined) {
    return `repo:${repoSlug}:environment:${github.environmentName}`;
  }
  return `repo:${repoSlug}:ref:refs/heads/${github.branch ?? "main"}`;
}

function renderProvidersTf(ctx: RenderAwsHclContext): string {
  const ep = ctx.endpointUrl === undefined ? undefined : hclString(ctx.endpointUrl);
  const endpointBlock =
    ep === undefined
      ? ""
      : `
  access_key                  = "test"
  secret_key                  = "test"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_requesting_account_id  = true
  s3_use_path_style           = true

  endpoints {
    ec2            = "${ep}"
    ecs            = "${ep}"
    ecr            = "${ep}"
    appautoscaling = "${ep}"
    elbv2          = "${ep}"
    iam            = "${ep}"
    sts            = "${ep}"
    rds            = "${ep}"
    elasticache    = "${ep}"
    s3             = "${ep}"
    secretsmanager = "${ep}"
    ssm            = "${ep}"
    cloudwatch     = "${ep}"
    logs           = "${ep}"
    sns            = "${ep}"
    acm            = "${ep}"
    cloudfront     = "${ep}"
    route53        = "${ep}"
    lambda         = "${ep}"
    lightsail      = "${ep}"${(ctx.jobs ?? []).length === 0 ? "" : `\n    scheduler      = "${ep}"`}
  }`;

  const isAtlas = isAwsMongoDbAtlasService(ctx.target.components.database?.service ?? "");
  return `# Generated by OpsCrew (feature 034); readable standalone OpenTofu/Terraform root.
terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "${AWS_PROVIDER_VERSION}"
    }${callsRoutes(ctx) ? ARCHIVE_PROVIDER : ""}${isAtlas ? ATLAS_REQUIRED_PROVIDER : ""}
  }
}

provider "aws" {
  region = var.aws_region${endpointBlock}

  default_tags {
    tags = {
      ManagedBy   = "opscrew"
      App         = var.app_name
      Environment = var.environment
    }
  }
}

# CloudFront ACM certificates must always live in us-east-1 (research R3).
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"${endpointBlock}

  default_tags {
    tags = {
      ManagedBy   = "opscrew"
      App         = var.app_name
      Environment = var.environment
    }
  }
}${isAtlas ? ATLAS_PROVIDER_BLOCK : "\n"}`;
}

/** `opscrew provision` sets it, so an apply doesn't start an app that `opscrew stop` stopped. */
const STOPPED_VARIABLE = `
variable "stopped" {
  type        = bool
  description = "Whether the app is stopped: an apply then leaves its processes and schedules off."
  default     = false
}
`;

function renderVariablesTf(ctx: RenderAwsHclContext): string {
  return `variable "aws_region" {
  type        = string
  description = "AWS region for the deployment."
  default     = "${hclString(ctx.target.region)}"
}

variable "app_name" {
  type        = string
  description = "Application name."
  default     = "${hclString(ctx.appName)}"
}

variable "environment" {
  type        = string
  description = "Deployment environment name."
  default     = "${hclString(ctx.environment)}"
}

variable "app_image" {
  type        = string
  description = "The placeholder image the infrastructure starts with; each deploy registers the release's own image."
  default     = "${PLACEHOLDER_IMAGE}"
}
${ctx.target.compute === "ec2-compose" ? "" : STOPPED_VARIABLE}`;
}

/**
 * The image ECS runs before the first deploy (#87): busybox, multi-arch (arm64 and amd64) on ECR
 * Public, whose httpd answers the load balancer's health check (see `placeholderCommand`).
 */
export const PLACEHOLDER_IMAGE = "public.ecr.aws/docker/library/busybox:1.37";

/**
 * Where the function would be while the app's ECR repository has no image yet: Lambda takes an
 * image only from there, so the first deploy pushes one and the next provision creates it (#87).
 */
const lambdaWaitsForImage = `
# The Lambda function comes in a later plan: Lambda takes an image only from the app's ECR
# repository, which the first deploy fills. Then \`opscrew provision\` plans the function from it.
`;

/**
 * The function and its URL, started from the newest image in the app's ECR repository (read when
 * planning, so this file is the same for every image) and kept at each deploy's image afterwards.
 */
function lambdaFunctionBlock(ctx: RenderAwsHclContext, environment: string): string {
  return `
data "aws_ecr_image" "app" {
  repository_name = "opscrew-\${var.app_name}-\${var.environment}"
  most_recent     = true
}

resource "aws_lambda_function" "app" {
  function_name = "opscrew-\${var.app_name}-\${var.environment}"
  role          = aws_iam_role.lambda_exec.arn
  package_type  = "Image"
  image_uri     = data.aws_ecr_image.app.image_uri
  architectures = ["${awsComputeArchitecture(ctx.target)}"]
  timeout       = 30
  memory_size   = 512

  # None of them for an app that is stopped, else as many as the account allows.
  reserved_concurrent_executions = var.stopped ? 0 : -1
${environment}
  lifecycle {
    # The deploy workflow updates each release's image; a later apply keeps it.
    ignore_changes = [image_uri]
  }

  depends_on = [aws_cloudwatch_log_group.lambda]
}

resource "aws_lambda_function_url" "app" {
  function_name      = aws_lambda_function.app.function_name
  authorization_type = "NONE"
}
`;
}

/** `value` single-quoted for `sh`. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The placeholder's command (#87): busybox httpd on the app's port, serving a file at the app's
 * health route (an `index.html` for a route ending in `/`; httpd ignores the query string), so the
 * target group sees a healthy task from the first apply. A worker's (no port) only stays up. Only
 * the HCL's task definition has it: the deploy registers the app's image with its own command.
 */
function placeholderCommand(port: number | undefined, healthPath: string): string[] {
  if (port === undefined) return ["sh", "-c", "exec sleep 2147483647"];
  const path = healthPath.split("?")[0] ?? "";
  const route = path.startsWith("/") ? path : `/${path}`;
  const file = `/www${route.endsWith("/") ? `${route}index.html` : route}`;
  const dir = file.slice(0, file.lastIndexOf("/"));
  return [
    "sh",
    "-c",
    `mkdir -p ${shellQuote(dir)} && echo ok > ${shellQuote(file)} && exec httpd -f -p ${port} -h /www`,
  ];
}

function renderVpcTf(ctx: RenderAwsHclContext): string {
  if (ctx.target.pins.existingVpcId !== undefined) {
    const vpcId = hclString(ctx.target.pins.existingVpcId);
    return `# Reuses user-pinned VPC (${vpcId}) and exposes unified locals for compute & database modules.
# Its subnets are sorted by the route table each uses (#87): public when that table has a
# 0.0.0.0/0 route to an internet gateway, private otherwise. Every lookup is a data source of the
# VPC's id, so OpenTofu reads them all at plan time.
data "aws_vpc" "main" {
  id = "${vpcId}"
}

data "aws_subnets" "vpc" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.main.id]
  }
}

data "aws_subnet" "vpc" {
  for_each = toset(data.aws_subnets.vpc.ids)
  id       = each.value
}

# Every route table of the VPC, the main one too, read by id. Not aws_route_table's subnet_id
# lookup: it filters on association.subnet-id, so it finds no table for a subnet that uses the
# VPC's main route table without an association of its own.
data "aws_route_tables" "vpc" {
  vpc_id = data.aws_vpc.main.id
}

data "aws_route_table" "vpc" {
  for_each       = toset(data.aws_route_tables.vpc.ids)
  route_table_id = each.value
}

# The region's own availability zones. A subnet in a Local Zone, a Wavelength Zone or on an
# Outpost is left out of both lists: a load balancer, RDS or an ECS service there would fail or
# leave the region's zones.
data "aws_availability_zones" "standard" {
  filter {
    name   = "zone-type"
    values = ["availability-zone"]
  }
}

locals {
  vpc_id = data.aws_vpc.main.id
  # Every CIDR block of the VPC (its first and any added since): a target can be in any of them.
  vpc_cidr_blocks = distinct(concat([data.aws_vpc.main.cidr_block], [
    for a in data.aws_vpc.main.cidr_block_associations : a.cidr_block if a.state == "associated"
  ]))
  subnet_in_zone = {
    for id, s in data.aws_subnet.vpc :
    id => contains(data.aws_availability_zones.standard.names, s.availability_zone) && (s.outpost_arn == null || s.outpost_arn == "")
  }

  main_route_table_id = one([
    for id, rt in data.aws_route_table.vpc : id if anytrue([for a in rt.associations : a.main])
  ])
  # Subnet id => the route table it is explicitly associated with.
  subnet_route_table_ids = merge([
    for id, rt in data.aws_route_table.vpc : {
      for a in rt.associations : a.subnet_id => id if a.subnet_id != null && a.subnet_id != ""
    }
  ]...)
  internet_route_table_ids = [
    for id, rt in data.aws_route_table.vpc : id
    if anytrue([for r in rt.routes : r.cidr_block == "0.0.0.0/0" && startswith(coalesce(r.gateway_id, "-"), "igw-")])
  ]
  subnet_public = {
    for id, s in data.aws_subnet.vpc :
    id => contains(local.internet_route_table_ids, lookup(local.subnet_route_table_ids, id, local.main_route_table_id))
  }
  # Availability zone => its subnets. A load balancer takes at most one subnet per zone, so each
  # list keeps one per zone: the lowest subnet id.
  public_subnets_by_az = {
    for id, s in data.aws_subnet.vpc : s.availability_zone => id... if local.subnet_in_zone[id] && local.subnet_public[id]
  }
  private_subnets_by_az = {
    for id, s in data.aws_subnet.vpc : s.availability_zone => id... if local.subnet_in_zone[id] && !local.subnet_public[id]
  }
  public_subnet_ids  = [for az in sort(keys(local.public_subnets_by_az)) : sort(local.public_subnets_by_az[az])[0]]
  private_subnet_ids = [for az in sort(keys(local.private_subnets_by_az)) : sort(local.private_subnets_by_az[az])[0]]
}
`;
  }
  const useNat = awsBehindNat(ctx.target);
  const natBlock = useNat
    ? `
resource "aws_eip" "nat" {
  domain = "vpc"
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public_a.id
  depends_on    = [aws_internet_gateway.main]
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }
}
`
    : `
# No NAT Gateway (saves ~$36.50/mo): databases stay in isolated private subnets with zero public route.
resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
}
`;

  // The list changes when AWS adds a zone or takes one out for a while.
  const keepZone = `

  # Its zone stays the one it was made in: another would replace it with all it holds.
  lifecycle {
    ignore_changes = [availability_zone]
  }`;

  return `# VPC with public subnets (ALB / strict-SG compute) and isolated private subnets (databases & caches).
data "aws_availability_zones" "available" {
  state = "available"

  filter {
    name   = "zone-type"
    values = ["availability-zone"]
  }
}

resource "aws_vpc" "main" {
  cidr_block           = "10.0.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public_a" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.1.0/24"
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = false${keepZone}
}

resource "aws_subnet" "public_b" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.2.0/24"
  availability_zone       = data.aws_availability_zones.available.names[1]
  map_public_ip_on_launch = false${keepZone}
}

resource "aws_subnet" "private_a" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.10.0/24"
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = false${keepZone}
}

resource "aws_subnet" "private_b" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.11.0/24"
  availability_zone       = data.aws_availability_zones.available.names[1]
  map_public_ip_on_launch = false${keepZone}
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table_association" "public_a" {
  subnet_id      = aws_subnet.public_a.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "public_b" {
  subnet_id      = aws_subnet.public_b.id
  route_table_id = aws_route_table.public.id
}
${natBlock}
resource "aws_route_table_association" "private_a" {
  subnet_id      = aws_subnet.private_a.id
  route_table_id = aws_route_table.private.id
}

resource "aws_route_table_association" "private_b" {
  subnet_id      = aws_subnet.private_b.id
  route_table_id = aws_route_table.private.id
}

# Free VPC Gateway Endpoint for S3 avoids NAT data processing fees ($0.045/GB).
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.\${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

locals {
  vpc_id             = aws_vpc.main.id
  vpc_cidr_blocks    = [aws_vpc.main.cidr_block]
  private_subnet_ids = [aws_subnet.private_a.id, aws_subnet.private_b.id]
  public_subnet_ids  = [aws_subnet.public_a.id, aws_subnet.public_b.id]
}
`;
}

function renderDeployPolicyStatements(ctx: RenderAwsHclContext): string {
  const { compute } = ctx.target;
  const secrets = contextSecrets(ctx);
  if (compute === "lightsail-containers") {
    // Only the deployment itself: Lightsail's Get* calls have no resource type, so they work only
    // on "*" and would read every container service's environment in the account. A service's ARN
    // ends in an id known only after it exists, so its App and Environment tags (the provider's
    // default_tags) pick it, keeping the policy known at plan time.
    return `,
      {
        Sid      = "LightsailDeploy"
        Effect   = "Allow"
        Action   = ["lightsail:CreateContainerServiceDeployment"]
        Resource = "arn:\${local.partition}:lightsail:\${var.aws_region}:\${local.account_id}:ContainerService/*"
        Condition = {
          StringEquals = {
            "aws:ResourceTag/App"         = var.app_name
            "aws:ResourceTag/Environment" = var.environment
          }
        }
      }${
        // A Lightsail deployment takes its environment as values, so the deploy reads them (#87).
        secrets.names.length > 0
          ? `,
${hclSecretsReadStatement(secrets, "ReadAppSecretsForDeployment")}`
          : ""
      }`;
  }
  if (compute === "lambda-web") {
    return `,
      {
        Sid    = "LambdaDeploy"
        Effect = "Allow"
        Action = [
          "lambda:UpdateFunctionCode",
          "lambda:GetFunction",
          "lambda:GetFunctionConfiguration",
          "lambda:GetFunctionUrlConfig"
        ]
        Resource = "arn:\${local.partition}:lambda:\${var.aws_region}:\${local.account_id}:function:\${local.resource_name}"
      }`;
  }
  // The app's cluster holds the worker services too; each worker's task definition family is
  // named one by one, never by a wildcard another app's family could match (#87).
  const families = [
    "",
    ...checkedWorkers(ctx.workers).map((worker) => `-${worker.name}`),
    ...(ctx.release === undefined ? [] : [AWS_RELEASE_FAMILY]),
    ...(ctx.jobs ?? []).map((job) => `${AWS_JOB_FAMILY}${job.name}`),
  ].map(
    (suffix) =>
      `,\n          "arn:\${local.partition}:ecs:\${var.aws_region}:\${local.account_id}:task-definition/\${local.resource_name}${suffix}:*"`,
  );
  const role = (suffix: string) =>
    `"arn:\${local.partition}:iam::\${local.account_id}:role/\${local.resource_name}${suffix}"`;
  const hasReleaseDbOwner =
    (ctx.target.components.database?.service === "ec2-ebs-postgres" ||
      ctx.target.components.database?.service === "aurora-postgres-serverless-v2") &&
    ctx.release !== undefined &&
    secrets.names.some(isAwsDatabaseSecretName);
  // With a bucket or SES API the tasks also run as the app's own role; with ec2-ebs-postgres + release,
  // the release task uses its own execution role to read the database owner login (ADR 0037).
  const passedRoles = [
    role("-ecs-exec"),
    ...(hasReleaseDbOwner ? [role("-ecs-release-exec")] : []),
    ...(needsAppRole(ctx.target) ? [role(ECS_APP_ROLE_SUFFIX)] : []),
  ];
  const passed =
    passedRoles.length === 1
      ? passedRoles[0]
      : `[\n${passedRoles.map((r) => `          ${r}`).join(",\n")}\n        ]`;
  return `,
      {
        Sid    = "DeployRollout"
        Effect = "Allow"
        Action = [
          "ecs:DescribeServices",
          "ecs:RegisterTaskDefinition",
          "ecs:UpdateService"
        ]
        Resource = [
          "arn:\${local.partition}:ecs:\${var.aws_region}:\${local.account_id}:service/\${local.resource_name}/*"${families.join("")}
        ]
      },
      {
        Sid      = "PassEcsExecutionRole"
        Effect   = "Allow"
        Action   = ["iam:PassRole"]
        Resource = ${passed}
        Condition = {
          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }
        }
      }${
        // The task definition names the secret by its full ARN, whose suffix AWS picks.
        secrets.store === "secrets-manager" && secrets.names.length > 0
          ? `,
${hclSecretDescribeStatement("DescribeAppSecret")}${
  hasReleaseDbOwner ? `,\n${hclReleaseSecretDescribeStatement("DescribeReleaseDbSecret")}` : ""
}`
          : ""
      }${ctx.release === undefined ? "" : hclReleaseStatements()}${(ctx.jobs ?? []).length === 0 ? "" : hclMoveJobsStatements()}`;
}

/**
 * The account and partition every ARN is built from, and the app's resource name. IAM documents
 * name the app's resources by ARNs built from these, never from the resources themselves:
 * OpenTofu then knows every document at plan time, before the first apply creates them, so
 * OpsCrew's policy gate can read it.
 */
const IDENTITY_LOCALS = `data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  account_id    = data.aws_caller_identity.current.account_id
  partition     = data.aws_partition.current.partition
  resource_name = "opscrew-\${var.app_name}-\${var.environment}"
}
`;

function renderIamOidcTf(ctx: RenderAwsHclContext): string {
  if (ctx.target.compute === "ec2-compose") {
    // OpsCrew's server deploy reaches the host over SSH and its image is on GHCR (#87): no GitHub
    // OIDC role, no ECR repository.
    // A GitHub OIDC provider this app created under an earlier compute leaves its state, not the
    // account: other apps may sign in through it (#87).
    const forget =
      ctx.createOidcProvider === true
        ? `
# The account's GitHub OIDC provider, which this app created before it moved to ec2-compose, leaves
# this app's state and stays in AWS: other apps and environments may sign in through it.
removed {
  from = aws_iam_openid_connect_provider.github

  lifecycle {
    destroy = false
  }
}
`
        : "";
    return `# ec2-compose deploys as OpsCrew's servers do, over SSH with the image on GHCR: no AWS deploy
# role and no ECR repository.
${IDENTITY_LOCALS}${forget}`;
  }
  const sub = hclString(githubOidcSubject(ctx.github));
  // Default false so existing AWS accounts with GitHub OIDC already configured do not fail with EntityAlreadyExists.
  const oidcResource =
    ctx.createOidcProvider === true
      ? `resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

locals {
  github_oidc_arn = "arn:\${local.partition}:iam::\${local.account_id}:oidc-provider/token.actions.githubusercontent.com"
}`
      : `data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  github_oidc_arn = data.aws_iam_openid_connect_provider.github.arn
}`;

  return `# Keyless GitHub Actions OIDC deploy role (strict StringEquals on aud and exact sub; zero wildcards).
${IDENTITY_LOCALS}
${oidcResource}

resource "aws_iam_role" "github_deploy" {
  name = "opscrew-\${var.app_name}-\${var.environment}-deploy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "GitHubActionsDeployOidc"
        Effect = "Allow"
        Principal = {
          Federated = local.github_oidc_arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub" = "${sub}"
          }
        }
      }
    ]
  })${ctx.createOidcProvider === true ? "\n\n  depends_on = [aws_iam_openid_connect_provider.github]" : ""}
}

resource "aws_iam_role_policy" "github_deploy_least_privilege" {
  name = "opscrew-\${var.app_name}-\${var.environment}-deploy-policy"
  role = aws_iam_role.github_deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "EcrAuth"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "AppRepositoryPush"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:CompleteLayerUpload",
          "ecr:InitiateLayerUpload",
          "ecr:PutImage",
          "ecr:UploadLayerPart"
        ]
        Resource = "arn:\${local.partition}:ecr:\${var.aws_region}:\${local.account_id}:repository/\${local.resource_name}"
      }${renderDeployPolicyStatements(ctx)}
    ]
  })
}

resource "aws_ecr_repository" "app" {
  name                 = "opscrew-\${var.app_name}-\${var.environment}"
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}
`;
}

/** Renders the app compute security group; `ingress` is its inline ingress blocks (none by default). */
function renderAppSecurityGroupBlock(ingress = ""): string {
  return `resource "aws_security_group" "app" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-app"
  description = "Least-privilege security group for app compute (strict inbound, HTTPS/VPC egress)."
  vpc_id      = local.vpc_id
${ingress}
  egress {
    description = "Outbound HTTPS and AWS API access (ECR, Secrets Manager, SSM, RDS)"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
`;
}

/** The ec2-compose host's web ports, which Caddy answers: HTTP, HTTPS and HTTP/3. */
const EC2_WEB_PORTS = [
  ["HTTP", 80, "tcp"],
  ["HTTPS", 443, "tcp"],
  ["HTTP/3", 443, "udp"],
] as const;

/** Behind Cloudflare's proxy, origin connections use HTTP/HTTPS over TCP only (no QUIC/UDP 443). */
const EC2_PROXIED_WEB_PORTS = [
  ["HTTP", 80, "tcp"],
  ["HTTPS", 443, "tcp"],
] as const;

/** AWS's default quota of inbound rules per security group (each CIDR of each rule is one). */
const SECURITY_GROUP_INBOUND_RULES = 60;

/**
 * The ec2-compose host's web ingress: from the internet, or behind Cloudflare's proxy only from
 * its IPv4 ranges in `webAllowedCidrs` (the host has no IPv6 address, so IPv6 ranges are left out;
 * HTTP/3 UDP 443 is omitted behind Cloudflare since its proxy reaches origins over TCP only).
 * Fails closed when `webAllowedCidrs` is provided but contains no IPv4 ranges.
 * Refuses ranges that, with the SSH rule's `sshCidrs`, would pass AWS's 60 inbound rules, since the
 * apply would then fail with RulesPerSecurityGroupLimitExceeded.
 */
function ec2WebIngress(
  webAllowedCidrs: readonly string[] | undefined,
  sshCidrs: readonly string[] | undefined,
): string {
  const proxied = webAllowedCidrs !== undefined;
  const sources = (webAllowedCidrs ?? []).filter((cidr) => !cidr.includes(":"));
  if (proxied && sources.length === 0) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      "Cloudflare returned no IPv4 ranges for security.httpAllowedFrom: edge, so OpsCrew refused to fall back to opening ports 80 and 443 to the internet. Re-run when Cloudflare's IP list is reachable, or set security.httpAllowedFrom to any.",
    );
  }
  const blocks = proxied ? sources : ["0.0.0.0/0"];
  const ports = proxied ? EC2_PROXIED_WEB_PORTS : EC2_WEB_PORTS;
  const rules = blocks.length * ports.length + (sshCidrs?.length ?? 0);
  if (rules > SECURITY_GROUP_INBOUND_RULES) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The ec2-compose host's security group would need ${rules} inbound rules for ${blocks.length} proxy ranges and ${sshCidrs?.length ?? 0} SSH networks, and AWS allows at most ${SECURITY_GROUP_INBOUND_RULES} inbound rules in one by default. List fewer networks in security.sshAllowedCidrs, or set security.httpAllowedFrom to any, then run the command again.`,
    );
  }
  const list = `[${blocks.map((cidr) => `"${hclString(cidr)}"`).join(", ")}]`;
  return ports
    .map(
      ([what, port, protocol]) => `
  ingress {
    description = "${what} ${proxied ? "from the proxy of Cloudflare" : "from the internet"} to Caddy"
    from_port   = ${port}
    to_port     = ${port}
    protocol    = "${protocol}"
    cidr_blocks = ${list}
  }
`,
    )
    .join("");
}

/**
 * The ec2-compose host's SSH ingress, for OpsCrew's server deploy: from the given networks only
 * (the plan's `security.sshAllowedCidrs`), IPv4 and IPv6 apart; none without networks.
 */
function ec2SshIngress(cidrs: readonly string[] | undefined): string {
  const v4 = (cidrs ?? []).filter((cidr) => !cidr.includes(":"));
  const v6 = (cidrs ?? []).filter((cidr) => cidr.includes(":"));
  if (v4.length === 0 && v6.length === 0) return "";
  const list = (values: readonly string[]) =>
    `[${values.map((value) => `"${hclString(value)}"`).join(", ")}]`;
  const both = v4.length > 0 && v6.length > 0;
  const lines = [
    ...(v4.length > 0 ? [`    cidr_blocks${both ? "     " : ""} = ${list(v4)}`] : []),
    ...(v6.length > 0 ? [`    ipv6_cidr_blocks = ${list(v6)}`] : []),
  ];
  return `
  ingress {
    description = "SSH for the OpsCrew deploy, from the allowed networks of the plan"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
${lines.join("\n")}
  }
`;
}

/**
 * Whether the load balancer serves HTTPS: only with the domain's ACM certificate, and only once
 * the user says it is issued (`--set edge.httpsListener=true`). OpsCrew writes the validation
 * records after the first apply, so an HTTPS listener there would wait on a certificate that
 * cannot be issued yet.
 */
export function ecsHttps(ctx: RenderAwsHclContext): boolean {
  const hasDomain = ctx.domain !== undefined && ctx.domain.trim() !== "";
  return hasDomain && ctx.target.components.edge?.config.httpsListener === true;
}

/**
 * The host ports ECS on EC2 maps its bridge-mode tasks to (#87): the ephemeral range, which the
 * ECS-optimized AMI reads from /proc/sys/net/ipv4/ip_local_port_range (32768-60999 on Linux) or,
 * without it, 49153-65535. This range covers both.
 */
const ECS_EC2_HOST_PORTS = { from: 32768, to: 65535 } as const;

/** The ports the load balancer reaches the app's tasks on: the container port, or the host ports. */
function ecsTargetPorts(ctx: RenderAwsHclContext, port: number): { from: number; to: number } {
  return ctx.target.compute === "ecs-ec2" ? ECS_EC2_HOST_PORTS : { from: port, to: port };
}

/**
 * In a VPC the user pins, a plan-time stop in plain words when it lacks the two subnets in
 * different availability zones `what` needs (#87); empty for the VPC OpsCrew creates.
 */
export function existingVpcPrecondition(
  ctx: RenderAwsHclContext,
  list: "public" | "private",
  what: string,
): string {
  const vpcId = ctx.target.pins.existingVpcId;
  if (vpcId === undefined) return "";
  const kind =
    list === "public"
      ? "public subnets (a 0.0.0.0/0 route to an internet gateway)"
      : "private subnets (no 0.0.0.0/0 route to an internet gateway)";
  return `
  lifecycle {
    precondition {
      condition     = length(local.${list}_subnet_ids) >= 2
      error_message = "The VPC ${hclString(vpcId)} has ${kind} in fewer than two availability zones, and ${what} needs two. Add one in another availability zone, or remove pins.existingVpcId to let OpsCrew create the VPC."
    }
  }
`;
}

/**
 * In a VPC the user pins, a plan-time stop in plain words when ECS's `who` (its instances on EC2,
 * its tasks on Fargate) would get no subnet of the list they use (#87): a load balancer has its
 * own check (two public subnets), but a worker app has none. The `precondition` block, for a
 * `lifecycle`; empty for the VPC OpsCrew creates.
 */
function ecsSubnetPrecondition(
  ctx: RenderAwsHclContext,
  useNat: boolean,
  who: "instances" | "tasks",
): string {
  const vpcId = ctx.target.pins.existingVpcId;
  if (vpcId === undefined) return "";
  const kind = useNat
    ? `private subnets (no 0.0.0.0/0 route to an internet gateway), and the ECS ${who} need one: behind the NAT Gateway they have no public IP`
    : `public subnets (a 0.0.0.0/0 route to an internet gateway), and the ECS ${who} need one: without a NAT Gateway they reach ECS and ECR through a public IP`;
  return `    precondition {
      condition     = length(local.${useNat ? "private" : "public"}_subnet_ids) >= 1
      error_message = "The VPC ${hclString(vpcId)} has no ${kind}. Add one, or remove pins.existingVpcId to let OpsCrew create the VPC."
    }
`;
}

/** The internet-facing load balancer's ingress: HTTP and HTTPS from anywhere. */
const INTERNET_INGRESS = `
  ingress {
    description = "HTTP from the internet"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "HTTPS from the internet"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
`;

/**
 * Behind CloudFront the load balancer's own group admits nothing (see cloudfront_origin). Said
 * outright: leaving the blocks out would keep the internet-facing rules already in the state.
 */
const CLOUDFRONT_NO_INGRESS = `
  # No ingress: CloudFront's VPC origin reaches it through the cloudfront_origin group.
  ingress = []
`;

/**
 * The Application Load Balancer in front of the ECS web tasks: internet-facing, or internal behind
 * CloudFront's VPC origin.
 */
function renderEcsLoadBalancer(ctx: RenderAwsHclContext, port: number): string {
  const targets = ecsTargetPorts(ctx, port);
  // Fargate tasks register by their own IP (awsvpc); ECS on EC2 tasks by instance and host port.
  const targetType = ctx.target.compute === "ecs-ec2" ? "instance" : "ip";
  const healthPath = hclString(ctx.healthPath ?? "/health");
  const https = ecsHttps(ctx);
  // Behind CloudFront (once its distribution exists) the load balancer is internal, in private
  // subnets, and admits only CloudFront's VPC origin (research R8.8).
  const cloudFront = cloudFrontLive(ctx);
  const forward = `  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }`;
  const httpAction = https
    ? `  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }`
    : forward;
  const httpsListener = https
    ? `
# Waits until ACM has issued the certificate (its acm_validation_records are in DNS).
resource "aws_acm_certificate_validation" "app" {
  certificate_arn = aws_acm_certificate.app.arn
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.app.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.app.certificate_arn

${forward}
}
`
    : "";

  return `# ${cloudFront ? "Internal Application Load Balancer behind CloudFront's VPC origin" : "Internet-facing Application Load Balancer"}: the app's stable address in front of its tasks.
locals {
  # Load balancer names are limited to 32 characters.
  lb_name = trimsuffix(substr("opscrew-\${var.app_name}-\${var.environment}", 0, 32), "-")
}

resource "aws_security_group" "alb" {
  name = "opscrew-\${var.app_name}-\${var.environment}-alb"
  # The description stays as it was behind CloudFront too: changing it would replace the group.
  description = "Internet-facing load balancer: HTTP and HTTPS in, the app port to the VPC out."
  vpc_id      = local.vpc_id
${cloudFront ? CLOUDFRONT_NO_INGRESS : INTERNET_INGRESS}
  egress {
    description = "To the app tasks on ${targets.from === targets.to ? "the container port" : "their host ports"}"
    from_port   = ${targets.from}
    to_port     = ${targets.to}
    protocol    = "tcp"
    cidr_blocks = local.vpc_cidr_blocks
  }
}

resource "aws_lb" "app" {
  name                       = local.lb_name
  internal                   = ${cloudFront}
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb.id${cloudFront ? `, ${CLOUDFRONT_ORIGIN_SECURITY_GROUP}` : ""}]
  subnets                    = local.${cloudFront ? "private" : "public"}_subnet_ids
  drop_invalid_header_fields = true
${existingVpcPrecondition(ctx, cloudFront ? "private" : "public", "the load balancer")}}

resource "aws_lb_target_group" "app" {
  name_prefix          = "app-"
  port                 = ${port}
  protocol             = "HTTP"
  target_type          = "${targetType}"
  vpc_id               = local.vpc_id
  deregistration_delay = 30

  health_check {
    path    = "${healthPath}"
    matcher = "200-399"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app.arn
  port              = 80
  protocol          = "HTTP"

${httpAction}
}
${httpsListener}`;
}

/**
 * ECS on EC2's capacity (#87): an Auto Scaling group of exactly the instances the design priced
 * (`ecsEc2Capacity`), which ECS manages through a capacity provider. Without a NAT Gateway the
 * instances sit in the public subnets with a public IP (to reach ECS, ECR and CloudWatch), else in
 * the private ones; either way their security group (`app`) takes only the load balancer.
 */
function renderEcsEc2Capacity(ctx: RenderAwsHclContext, useNat: boolean): string {
  const { instanceType, minInstances, maxInstances } = ecsEc2Capacity(ctx.target);
  const amiPath =
    awsComputeArchitecture(ctx.target) === "arm64"
      ? "/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id"
      : "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id";
  const subnets = useNat ? "private" : "public";
  const subnetCheck = ecsSubnetPrecondition(ctx, useNat, "instances");
  // One instance (fixed max_size = 1): launch its replacement first, so there is never a moment
  // without one. More (including any autoscaled group): terminate first, at least half kept in
  // service (50-100%), so an instance refresh never exceeds max_size or the monthly cap.
  const [minHealthy, maxHealthy] = maxInstances === 1 ? [100, 200] : [50, 100];
  return `
# The ECS-optimized Amazon Linux 2023 AMI for the instance type's architecture, from AWS's public
# parameter, read at each plan. A newer one goes into a new launch template version, and the apply
# that takes it replaces the running instances (the group's instance_refresh).
data "aws_ssm_parameter" "ecs_ami" {
  name = "${amiPath}"
}

# The instances' role: the AWS-managed policy the ECS agent needs (register with the cluster, pull
# from ECR, write logs), nothing else.
resource "aws_iam_role" "ecs_instance" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-host"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ec2.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_instance" {
  role       = aws_iam_role.ecs_instance.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

resource "aws_iam_instance_profile" "ecs_instance" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-host"
  role = aws_iam_role.ecs_instance.name
}

resource "aws_launch_template" "ecs" {
  name_prefix   = "opscrew-\${var.app_name}-\${var.environment}-ecs-"
  image_id      = data.aws_ssm_parameter.ecs_ami.value
  instance_type = "${hclString(instanceType)}"

  iam_instance_profile {
    arn = aws_iam_instance_profile.ecs_instance.arn
  }

  network_interfaces {
    associate_public_ip_address = ${useNat ? "false" : "true"}
    security_groups             = [aws_security_group.app.id]
  }

  # IMDSv2 only, one hop: a bridge-mode container is a hop away, so it never gets the instance
  # role. Set here, since an unset limit comes from the account default or the AMI (often 2).
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  # The AMI's root volume (/dev/xvda, 30 GiB), encrypted.
  block_device_mappings {
    device_name = "/dev/xvda"

    ebs {
      volume_size           = ${ECS_EC2_ROOT_VOLUME_GB}
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  user_data = base64encode(<<-EOT
    #!/bin/bash
    echo "ECS_CLUSTER=\${aws_ecs_cluster.app.name}" >> /etc/ecs/ecs.config
  EOT
  )
}

# ${
    minInstances === maxInstances
      ? "min = max: the group always runs the priced count."
      : `Bounds: ${minInstances}..${maxInstances} instances (matches ECS Application Auto Scaling).`
  } Managed termination protection needs scale-in
# protection on the instances; force_delete lets a destroy remove the group with them.
resource "aws_autoscaling_group" "ecs" {
  name_prefix           = "opscrew-\${var.app_name}-\${var.environment}-ecs-"
  min_size              = ${minInstances}
  max_size              = ${maxInstances}
  vpc_zone_identifier   = local.${subnets}_subnet_ids
  protect_from_scale_in = true
  force_delete          = true

  launch_template {
    id      = aws_launch_template.ecs.id
    version = aws_launch_template.ecs.latest_version
  }

  # A new launch template version (a newer AMI) replaces the instances, and ECS's managed draining
  # moves each one's tasks first. ${
    maxInstances === 1
      ? `With one instance its replacement launches first (100-200%), so there is
  # always an instance for the tasks to move to.`
      : `At least half stay in service (50-100%, terminate first, so the group
  # never exceeds max_size or the priced cap), and they hold two copies of each task (OpsCrew's
  # design checks it).`
  }
  # scale_in_protected_instances = "Refresh": the capacity provider's managed termination
  # protection keeps every instance with tasks scale-in protected, so Wait (the API's default) would
  # fail the refresh after an hour and Ignore would skip them. Not max_instance_lifetime: Auto
  # Scaling never ends a protected instance's life. Sources (docs.aws.amazon.com):
  # autoscaling/ec2/userguide/understand-instance-refresh-default-values.html and
  # autoscaling/ec2/userguide/asg-max-instance-lifetime.html, and
  # AmazonECS/latest/developerguide/managed-instance-draining.html.
  instance_refresh {
    strategy = "Rolling"

    preferences {
      min_healthy_percentage       = ${minHealthy}
      max_healthy_percentage       = ${maxHealthy}
      scale_in_protected_instances = "Refresh"
    }
  }

  # ECS adds this tag when the capacity provider attaches; kept here so an apply never removes it.
  tag {
    key                 = "AmazonECSManaged"
    value               = "true"
    propagate_at_launch = true
  }
${
  subnetCheck === ""
    ? ""
    : `
  lifecycle {
${subnetCheck}  }
`
}}

resource "aws_ecs_capacity_provider" "ec2" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ec2"

  auto_scaling_group_provider {
    auto_scaling_group_arn         = aws_autoscaling_group.ecs.arn
    managed_termination_protection = "ENABLED"
    managed_draining               = "ENABLED"

    managed_scaling {
      status          = "ENABLED"
      target_capacity = 100
    }
  }
}

resource "aws_ecs_cluster_capacity_providers" "app" {
  cluster_name       = aws_ecs_cluster.app.name
  capacity_providers = [aws_ecs_capacity_provider.ec2.name]

  default_capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.ec2.name
    weight            = 1
  }
}
`;
}

/** One attribute line of an `aws_ecs_service`, aligned as `tofu fmt` aligns them. */
function ecsServiceAttr(key: string, value: string | number): string {
  return `  ${key.padEnd(34)} = ${value}\n`;
}

/**
 * An `aws_ecs_task_definition`'s body: the web task's and each worker's (`size`: its CPU and
 * memory as HCL expressions, the task's own by default; `appRole`: the app signs in as `ecs_app`).
 */
export function ecsTaskDefinitionBody(
  family: string,
  task: AwsEcsTaskSettings,
  container: { readonly [key: string]: EcsContainerValue<HclExpr> },
  size: { cpu: string; memory: string } | undefined,
  appRole: boolean,
): string {
  const { cpu, memory } = size ?? { cpu: `"${task.cpu}"`, memory: `"${task.memoryMb}"` };
  return `  family                   = ${family}
  network_mode             = "${task.networkMode}"
  requires_compatibilities = ["${task.launchType}"]
  cpu                      = ${cpu}
  memory                   = ${memory}
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
${appRole ? "  task_role_arn            = aws_iam_role.ecs_app.arn\n" : ""}
  runtime_platform {
    cpu_architecture        = "${task.cpuArchitecture}"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([
    ${hclValue(container, "    ")}
  ])
`;
}

/**
 * The app's workers on ECS (#87): a service each of the app's image at the worker's own size
 * (`ecsWorkerTaskSettings`) and stop grace (`ecsWorkerStopTimeout`), with no load balancer and no
 * port, placed as the web tasks are (`placement`), reading the same secrets. Until the first
 * deploy each runs the placeholder, which only stays up; each deploy registers the release's image
 * with the worker's command (the workflow), which a later apply keeps. A scheduler (`single`)
 * stops its old copy before the new one starts: it never runs twice.
 */
function renderEcsWorkers(
  workers: readonly ManagedCloudWorker[],
  task: AwsEcsTaskSettings,
  refs: EcsContainerRefs<HclExpr>,
  secretNames: readonly string[],
  placement: string,
  ec2: boolean,
  environment: readonly (readonly [string, string])[],
  appRole: boolean,
): string {
  if (workers.length === 0) return "";
  const byName = Object.fromEntries(
    workers.map((worker) => {
      const size = ecsWorkerTaskSettings(task, worker);
      return [
        worker.name,
        {
          count: worker.count,
          single: worker.single,
          cpu: String(size.cpu),
          memory: String(size.memoryMb),
          stop_timeout: ecsWorkerStopTimeout(task, worker),
        },
      ];
    }),
  );
  const container = ecsAppContainer({ ...task, port: undefined }, refs, secretNames, {
    command: placeholderCommand(undefined, ""),
    name: new HclExpr("each.key"),
    stopTimeout: new HclExpr("each.value.stop_timeout"),
    environment,
  });
  const attr = ecsServiceAttr;
  const serviceAttrs = [
    attr("name", `"opscrew-\${var.app_name}-\${var.environment}-\${each.key}"`),
    attr("cluster", "aws_ecs_cluster.app.id"),
    attr("task_definition", "aws_ecs_task_definition.worker[each.key].arn"),
    attr("desired_count", "var.stopped ? 0 : each.value.count"),
    ec2 ? "" : attr("launch_type", `"${task.launchType}"`),
    attr("deployment_minimum_healthy_percent", "each.value.single ? 0 : 100"),
    attr("deployment_maximum_percent", "each.value.single ? 100 : 200"),
  ].join("");
  return `
# The app's workers: each a service of the app's image with the worker's command (which each
# deploy registers), no load balancer and no port. Until the first deploy each runs the
# placeholder, which only stays up. A scheduler (single) stops its old copy before the new one.
locals {
  workers = ${hclValue(byName, "  ")}
}

resource "aws_ecs_task_definition" "worker" {
  for_each = local.workers

${ecsTaskDefinitionBody(`"opscrew-\${var.app_name}-\${var.environment}-\${each.key}"`, task, container, { cpu: "each.value.cpu", memory: "each.value.memory" }, appRole)}}

resource "aws_ecs_service" "worker" {
  for_each = local.workers

${serviceAttrs}${placement}
  lifecycle {
    # The deploy workflow registers each release's task definition; a later apply keeps it.
    ignore_changes = [task_definition]
  }
${ec2 ? "\n  depends_on = [aws_ecs_cluster_capacity_providers.app]\n" : ""}}
`;
}

/**
 * Application Auto Scaling target tracking for an ECS service (Feature 058, ADR 0042 D11).
 * AWS enforces `min_capacity`..`max_capacity` and cooldowns directly on the service with no
 * runtime OpsCrew credential. `disable_scale_in` stays `true` unless the approved plan enables
 * `allowScaleInRemoval`.
 */
function renderEcsAutoscale(autoscale: AwsEcsAutoscaleConfig | undefined): string {
  if (autoscale === undefined) return "";
  const disableScaleIn = autoscale.allowScaleInRemoval ? "false" : "true";
  const cpuPolicy =
    autoscale.cpuTargetPercent === undefined
      ? ""
      : `
resource "aws_appautoscaling_policy" "app_cpu" {
  name               = "opscrew-\${var.app_name}-\${var.environment}-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.app.resource_id
  scalable_dimension = aws_appautoscaling_target.app.scalable_dimension
  service_namespace  = aws_appautoscaling_target.app.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = ${autoscale.cpuTargetPercent}
    scale_in_cooldown  = ${autoscale.scaleInCooldownSeconds}
    scale_out_cooldown = ${autoscale.scaleOutCooldownSeconds}
    disable_scale_in   = ${disableScaleIn}

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
`;
  const albPolicy =
    autoscale.requestsPerTarget === undefined
      ? ""
      : `
resource "aws_appautoscaling_policy" "app_alb_requests" {
  name               = "opscrew-\${var.app_name}-\${var.environment}-alb-requests"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.app.resource_id
  scalable_dimension = aws_appautoscaling_target.app.scalable_dimension
  service_namespace  = aws_appautoscaling_target.app.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = ${autoscale.requestsPerTarget}
    scale_in_cooldown  = ${autoscale.scaleInCooldownSeconds}
    scale_out_cooldown = ${autoscale.scaleOutCooldownSeconds}
    disable_scale_in   = ${disableScaleIn}

    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget"
      resource_label         = "\${aws_lb.app.arn_suffix}/\${aws_lb_target_group.app.arn_suffix}"
    }
  }
}
`;
  return `
# Application Auto Scaling bounds enforced by AWS (feature 058, ADR 0042 D11).
resource "aws_appautoscaling_target" "app" {
  max_capacity       = ${autoscale.maxCopies}
  min_capacity       = ${autoscale.minCopies}
  resource_id        = "service/\${aws_ecs_cluster.app.name}/\${aws_ecs_service.app.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}
${cpuPolicy}${albPolicy}`;
}

function renderComputeTf(ctx: RenderAwsHclContext): string {
  // Refused on a compute that can't take them; the ECS containers get them.
  const environment = checkedEnvironment(ctx.target, ctx.appEnv, ctx.secretNames);
  const { compute } = ctx.target;
  const cfg = ctx.target.components.compute?.config ?? {};
  const useNat = awsBehindNat(ctx.target);

  if (compute === "lightsail-containers") {
    const power = hclString(typeof cfg.power === "string" ? cfg.power : "nano");
    const scale = typeof cfg.scale === "number" ? cfg.scale : 1;
    return `${renderAppSecurityGroupBlock()}
# The service pulls the app's image straight from its ECR repository; each deploy (the workflow)
# opens the app's port as the public endpoint, so a later apply never touches a deployment.
resource "aws_lightsail_container_service" "app" {
  name  = "opscrew-\${var.app_name}-\${var.environment}"
  power = "${power}"
  scale = ${scale}

  is_disabled = var.stopped

  private_registry_access {
    ecr_image_puller_role {
      is_active = true
    }
  }
}

# Lets the service's image puller role pull from the app's repository, and nothing else.
resource "aws_ecr_repository_policy" "lightsail_pull" {
  repository = aws_ecr_repository.app.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LightsailPull"
        Effect = "Allow"
        Principal = {
          AWS = aws_lightsail_container_service.app.private_registry_access[0].ecr_image_puller_role[0].principal_arn
        }
        Action = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
      }
    ]
  })
}
`;
  }

  if (compute === "ec2-compose") {
    const instanceType = hclString(
      typeof cfg.instanceType === "string" ? cfg.instanceType : "t4g.micro",
    );
    // Canonical names the x86_64 images amd64.
    const amiArch = awsComputeArchitecture(ctx.target) === "arm64" ? "arm64" : "amd64";
    const cloudFront = cloudFrontLive(ctx);
    const route53Dns01 = hostHasDnsRole(ctx.target);
    const profile = ec2Profile(ctx.target);
    const webIngress = cloudFront ? "" : ec2WebIngress(ctx.webAllowedCidrs, ctx.sshAllowedCidrs);
    const route53RoleTf = route53Dns01
      ? `
# Least-privilege IAM instance profile so Caddy on ec2-compose can solve ACME DNS-01 in Route 53 (T3415).
resource "aws_iam_role" "ec2_caddy_dns" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ec2-caddy-dns"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "ec2_caddy_dns" {
  name = "opscrew-\${var.app_name}-\${var.environment}-route53-dns01"
  role = aws_iam_role.ec2_caddy_dns.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Route53ZoneRecords"
        Effect   = "Allow"
        Action   = ["route53:ChangeResourceRecordSets", "route53:ListResourceRecordSets"]
        Resource = data.aws_route53_zone.app.arn
      },
      {
        Sid      = "Route53Dns01Lookup"
        Effect   = "Allow"
        Action   = ["route53:GetChange", "route53:ListHostedZonesByName"]
        Resource = "*"
      }
    ]
  })
}

resource "aws_iam_instance_profile" "ec2_caddy_dns" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ec2-caddy-dns"
  role = aws_iam_role.ec2_caddy_dns.name
}
`
      : "";
    return `# One host (Graviton by default) running the app with Docker Compose behind Caddy, as on
# OpsCrew's servers, and deployed as they are: over SSH (from the plan's allowed networks only),
# with the image pulled from GHCR. ${cloudFront ? "Behind CloudFront, HTTPS (443) is admitted only from CloudFront's managed prefix list." : "Caddy answers HTTP and HTTPS (HTTP/3 too)."}
${renderAppSecurityGroupBlock(webIngress + ec2SshIngress(ctx.sshAllowedCidrs))}${route53RoleTf}${ec2AppRole(ctx.target)}
# Ubuntu 24.04, which OpsCrew's first-boot file (cloud-init.yaml) is written for.
data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/${amiArch}/hvm/ebs-gp3/ami-id"
}

# user_data: OpsCrew's server first-boot file, which OpsCrew writes beside this HCL (Docker and
# Compose, the deploy user with the deploy key, its folders, the host firewall).
resource "aws_instance" "app" {
  ami                         = data.aws_ssm_parameter.ubuntu.value
  instance_type               = "${instanceType}"
  subnet_id                   = local.public_subnet_ids[0]
  vpc_security_group_ids      = [aws_security_group.app.id${cloudFront ? `, ${CLOUDFRONT_ORIGIN_SECURITY_GROUP}` : ""}]
  associate_public_ip_address = true${profile === undefined ? "" : `\n  iam_instance_profile        = aws_iam_instance_profile.${profile}.name`}
  user_data                   = file("\${path.module}/cloud-init.yaml")

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = ${profile === undefined ? 1 : 2}
  }

  root_block_device {
    encrypted   = true
    volume_type = "gp3"
    volume_size = ${ec2ComposeVolumeGb(ctx.target)}
  }

  tags = {
    Name = "opscrew-\${var.app_name}-\${var.environment}"
  }

  lifecycle {
    # A newer Ubuntu image or first-boot file never replaces the host (and its deployed app), nor
    # does a subnet added to its VPC or a public address someone took off it. Another VPC does.
    ignore_changes       = [ami, user_data, subnet_id, associate_public_ip_address]
    replace_triggered_by = [aws_security_group.app.vpc_id]
  }
}

# The host keeps its public address across a stop and start, so the domain's record stays right.
resource "aws_eip" "app" {
  domain   = "vpc"
  instance = aws_instance.app.id

  tags = {
    Name = "opscrew-\${var.app_name}-\${var.environment}"
  }
}
`;
  }

  if (compute === "lambda-web") {
    const retention = ctx.target.observability.logsRetentionDays;
    // Lambda has no secret references in its environment, and values there would be in the state
    // and readable with lambda:GetFunctionConfiguration. So the function reads its secrets itself
    // at start (an AWS SDK call, or AWS's Parameters and Secrets extension), with its own role,
    // from the place its environment names (#87).
    const secrets = contextSecrets(ctx);
    const where =
      secrets.store === "secrets-manager"
        ? `OPSCREW_SECRETS_MANAGER_SECRET_ID = "opscrew/\${var.app_name}/\${var.environment}/app-env"`
        : `OPSCREW_SSM_PARAMETER_PATH = "/opscrew/\${var.app_name}/\${var.environment}"`;
    const secretsPolicy =
      secrets.names.length === 0
        ? ""
        : `
resource "aws_iam_role_policy" "lambda_secrets" {
  name = "opscrew-\${var.app_name}-\${var.environment}-lambda-secrets"
  role = aws_iam_role.lambda_exec.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
${hclSecretsReadStatement(secrets, "ReadAppSecrets")}
    ]
  })
}
`;
    const environment =
      secrets.names.length === 0
        ? ""
        : `
  # Where the function reads its secrets (${secrets.names.join(", ")}); no value is here.
  environment {
    variables = {
      ${where}
    }
  }
`;
    return `# AWS Lambda container/web function with explicit CloudWatch Log Group retention (prevents Never Expire).
${renderAppSecurityGroupBlock()}
resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/opscrew-\${var.app_name}-\${var.environment}"
  retention_in_days = ${retention}
}

resource "aws_iam_role" "lambda_exec" {
  name = "opscrew-\${var.app_name}-\${var.environment}-lambda"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "lambda_logs" {
  name = "opscrew-\${var.app_name}-\${var.environment}-lambda-logs"
  role = aws_iam_role.lambda_exec.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "LambdaLogGroupWrite"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:\${local.partition}:logs:\${var.aws_region}:\${local.account_id}:log-group:/aws/lambda/\${local.resource_name}:*"
      }
    ]
  })
}
${secretsPolicy}${ctx.appImage === undefined ? lambdaWaitsForImage : lambdaFunctionBlock(ctx, environment)}`;
  }

  if (compute === "ecs-fargate" || compute === "ecs-ec2") {
    const task = ecsTaskSettings(ctx.target, ctx.containerPort);
    const ec2 = compute === "ecs-ec2";
    const autoscale = ecsAutoscaleConfig(ctx.target);
    if (autoscale !== undefined) {
      checkEcsAutoscaleBudget(ctx.target, autoscale);
    }
    // ECS on EC2 runs as many tasks as the instances the design priced (ecsEc2Capacity); with
    // autoscaling enabled, initial desired_count stays inside [minCopies, maxCopies].
    const desiredCount =
      autoscale !== undefined
        ? ecsAutoscaleInitialDesiredCount(ctx.target, autoscale)
        : ec2
          ? ecsEc2Capacity(ctx.target).instances
          : typeof cfg.desiredCount === "number"
            ? cfg.desiredCount
            : 1;
    const { launchType } = task;
    const appRole = needsAppRole(ctx.target);
    // ADR 0040 D9: lean/noNat tasks use public subnets + assign_public_ip=true + strict SG so ECR/Secrets Manager work without a $36/mo NAT Gateway.
    const subnetsExpr = useNat ? "local.private_subnet_ids" : "local.public_subnet_ids";
    const assignPublicIp = useNat ? "false" : "true";
    const web = task.port !== undefined;
    const port = task.port ?? 0;
    const secrets = contextSecrets(ctx);
    const workers = checkedWorkers(ctx.workers);
    // The plan's worker copies at their own sizes, which design checked as compute.workerTasks.
    checkEcsEc2Fit(
      ctx.target,
      workers.flatMap((worker) =>
        Array.from({ length: worker.count }, () => ecsWorkerTaskSettings(task, worker).memoryMb),
      ),
      (ctx.jobs ?? []).map((job) => ecsJobTaskSettings(task, job).memoryMb),
    );
    const refs: EcsContainerRefs<HclExpr> = {
      image: new HclExpr("var.app_image"),
      logGroup: new HclExpr("aws_cloudwatch_log_group.app.name"),
      region: new HclExpr("var.aws_region"),
      secretValueFrom: (name) =>
        new HclExpr(
          secrets.store === "secrets-manager"
            ? `"\${aws_secretsmanager_secret.app_env.arn}:${name}::"`
            : `"${hclParameterArn(name)}"`,
        ),
    };
    const stopTimeout = ecsWebStopTimeout(task, ctx.stopGraceSeconds);
    const container = ecsAppContainer(task, refs, secrets.names, {
      command: placeholderCommand(task.port, ctx.healthPath ?? "/health"),
      ...(stopTimeout === undefined ? {} : { stopTimeout }),
      environment,
    });
    // The execution role reads the app's secrets as each task starts, and only those.
    const secretsPolicy =
      secrets.names.length === 0
        ? ""
        : `
resource "aws_iam_role_policy" "ecs_task_secrets" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-secrets"
  role = aws_iam_role.ecs_task_execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
${hclSecretsReadStatement(secrets, "ReadAppSecrets")}
    ]
  })
}
`;
    const targets = ecsTargetPorts(ctx, port);
    const appIngress = web
      ? `
  ingress {
    description     = "${ec2 ? "The host ports of the tasks" : "The app port"} from the load balancer only"
    from_port       = ${targets.from}
    to_port         = ${targets.to}
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
`
      : "";
    const attr = ecsServiceAttr;
    const serviceAttrs = [
      attr("name", `"opscrew-\${var.app_name}-\${var.environment}"`),
      attr("cluster", "aws_ecs_cluster.app.id"),
      attr("task_definition", "aws_ecs_task_definition.app.arn"),
      attr("desired_count", `var.stopped ? 0 : ${desiredCount}`),
      ec2 ? "" : attr("launch_type", `"${launchType}"`),
      web ? attr("health_check_grace_period_seconds", 60) : "",
      attr("deployment_minimum_healthy_percent", 100),
      attr("deployment_maximum_percent", 200),
    ].join("");
    // Bridge-mode tasks share their instance's network: no network_configuration (awsvpc only).
    const placement = ec2
      ? `
  capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.ec2.name
    weight            = 1
  }
`
      : `
  network_configuration {
    subnets          = ${subnetsExpr}
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = ${assignPublicIp}
  }
`;
    const loadBalancer = web
      ? `
  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "app"
    container_port   = ${port}
  }
`
      : "";
    const dependencies = [
      ...(ec2 ? ["aws_ecs_cluster_capacity_providers.app"] : []),
      ...(web ? ["aws_lb_listener.http"] : []),
      ...(web && ecsHttps(ctx) ? ["aws_lb_listener.https"] : []),
    ];
    const dependsOn =
      dependencies.length > 0 ? `\n  depends_on = [${dependencies.join(", ")}]\n` : "";
    // On EC2 the Auto Scaling group has this check; the workers' services use the same subnets.
    const subnetCheck = ec2 ? "" : ecsSubnetPrecondition(ctx, useNat, "tasks");
    const fargateSubnetCheck = subnetCheck === "" ? "" : `\n${subnetCheck}`;

    const ignoreChanges =
      autoscale !== undefined ? "[task_definition, desired_count]" : "[task_definition]";
    const ignoreComment =
      autoscale !== undefined
        ? "# The deploy workflow registers each release's task definition and Application Auto Scaling owns desired_count."
        : "# The deploy workflow registers each release's task definition; a later apply keeps it.";

    return `resource "aws_ecs_cluster" "app" {
  name = "opscrew-\${var.app_name}-\${var.environment}"
}

resource "aws_iam_role" "ecs_task_execution" {
  name = "opscrew-\${var.app_name}-\${var.environment}-ecs-exec"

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

resource "aws_iam_role_policy_attachment" "ecs_task_execution" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:\${local.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
${secretsPolicy}${ecsAppRole(ctx.target)}
# Until the first deploy, the task runs the placeholder (var.app_image and its command), which
# ${web ? "answers the load balancer's health check on the app's port" : "only stays up"}.
resource "aws_ecs_task_definition" "app" {
${ecsTaskDefinitionBody(`"opscrew-\${var.app_name}-\${var.environment}"`, task, container, undefined, appRole)}}

${web ? `${renderEcsLoadBalancer(ctx, port)}\n` : ""}${renderAppSecurityGroupBlock(appIngress)}${ec2 ? renderEcsEc2Capacity(ctx, useNat) : ""}
resource "aws_ecs_service" "app" {
${serviceAttrs}${placement}${loadBalancer}
  lifecycle {
    ${ignoreComment}
    ignore_changes = ${ignoreChanges}
${fargateSubnetCheck}  }
${dependsOn}}${renderEcsAutoscale(autoscale)}
${renderEcsWorkers(workers, task, refs, secrets.names, placement, ec2, environment, appRole)}`;
  }

  throw new AwsProviderError(
    "INVALID_INPUT",
    `Unsupported AWS compute kind "${compute}" in HCL renderer (supported: ecs-fargate, ecs-ec2, ec2-compose, lightsail-containers, lambda-web).`,
  );
}

/** The version of a new database; the package's definition says it too. */
export const NEW_DATABASE_VERSIONS = { postgres: "17", mysql: "8.4" } as const;

/** The major version of the app's database: the deployed one's, or OpsCrew's for a new one. */
function databaseVersion(
  engine: "postgres" | "mysql",
  deployed: ManagedCloudDeployedDatabase | undefined,
): string {
  if (deployed?.engine !== engine) return NEW_DATABASE_VERSIONS[engine];
  const major = engine === "mysql" ? /^\d+\.\d+/ : /^\d+/;
  return major.exec(deployed.version)?.[0] ?? deployed.version;
}

function renderDatabaseTf(ctx: RenderAwsHclContext): string | undefined {
  const db = ctx.target.components.database;
  const engine = awsDatabaseEngine(ctx.target);
  if (db === undefined || engine === undefined) return undefined;
  if (isAwsEc2EbsDatabaseService(db.service)) return renderEc2DbTf(ctx);
  if (isAwsAuroraDatabaseService(db.service)) return renderAuroraTf(ctx);
  if (isAwsMongoDbAtlasService(db.service)) return renderAtlasTf(ctx);
  if (engine === "mongodb") return undefined;
  const publiclyAccessible = ctx.target.guardrails.privateDatabase ? "false" : "true";
  const storageEncrypted = ctx.target.guardrails.encryptionAtRest ? "true" : "false";
  const { backupRetentionDays } = db.config;
  // RDS takes 1 to 35, and 0 would turn the backups off, which is the guardrail's to say.
  const keepsDays =
    typeof backupRetentionDays === "number" &&
    Number.isInteger(backupRetentionDays) &&
    backupRetentionDays >= 1 &&
    backupRetentionDays <= 35
      ? backupRetentionDays
      : 7;
  const backupDays = ctx.target.guardrails.automatedBackups ? keepsDays : 0;
  const instanceClass = hclString(
    typeof db.config.instanceClass === "string" ? db.config.instanceClass : "db.t4g.micro",
  );
  const multiAz = db.config.multiAz === true ? "true" : "false";
  const deletionProtection = ctx.target.preset === "production-ha" ? "true" : "false";
  const dbPort = engine === "mysql" ? 3306 : 5432;
  // A new database gets the version of OpsCrew's own servers; one that is there keeps its own.
  const version = databaseVersion(engine, ctx.deployedDatabase);
  // Whether RDS refuses a connection without TLS is a parameter, and its group belongs to one major
  // version. A database made before the plan had the setting keeps AWS's own group: it would take
  // another only at a restart.
  const { requireTls } = db.config;
  const tls =
    requireTls === undefined
      ? undefined
      : {
          ...(engine === "mysql"
            ? { family: `mysql${version}`, name: "require_secure_transport" }
            : { family: `postgres${version}`, name: "rds.force_ssl" }),
          value: requireTls === false && ctx.target.guardrails.privateDatabase ? "0" : "1",
        };
  const parameterGroup =
    tls === undefined
      ? ""
      : `
resource "aws_db_parameter_group" "app" {
  name   = "opscrew-\${var.app_name}-\${var.environment}-db"
  family = "${tls.family}"

  parameter {
    name  = "${tls.name}"
    value = "${tls.value}"
  }
}
`;

  return `# Private managed database (publicly_accessible = ${publiclyAccessible}, encrypted = ${storageEncrypted}).
resource "aws_db_subnet_group" "app" {
  name       = "opscrew-\${var.app_name}-\${var.environment}-db"
  subnet_ids = local.private_subnet_ids
${existingVpcPrecondition(ctx, "private", "the database")}}

resource "aws_security_group" "db" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-db"
  description = "Private database access from app security group only."
  vpc_id      = local.vpc_id

  ingress {
    description     = "Database access from app compute security group only"
    from_port       = ${dbPort}
    to_port         = ${dbPort}
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }${
    ctx.dataTask === undefined
      ? ""
      : `

  ingress {
    description     = "Database access from the data task, which runs only when OpsCrew starts it"
    from_port       = ${dbPort}
    to_port         = ${dbPort}
    protocol        = "tcp"
    security_groups = [aws_security_group.data_task.id]
  }`
  }
}
${parameterGroup}
resource "aws_db_instance" "app" {
  identifier                  = "opscrew-\${var.app_name}-\${var.environment}"
  engine                      = "${engine}"
  engine_version              = "${version}"
${
  tls === undefined
    ? ""
    : `  parameter_group_name        = aws_db_parameter_group.app.name
`
}  db_name                     = "${AWS_DATABASE_NAME}"
  username                    = "${AWS_DATABASE_USER}"
  instance_class              = "${instanceClass}"
  allocated_storage           = ${awsDatabaseDiskGb(ctx.target)}
  storage_type                = "gp3"
  storage_encrypted           = ${storageEncrypted}
  multi_az                    = ${multiAz}
  publicly_accessible         = ${publiclyAccessible}
  deletion_protection         = ${deletionProtection}
  backup_retention_period     = ${backupDays}
  db_subnet_group_name        = aws_db_subnet_group.app.name
  vpc_security_group_ids      = [aws_security_group.db.id]
  # AWS makes the first password, which nobody reads. OpsCrew sets its own right after the apply and
  # turns this off, so no password is ever in this file or in the state.
  manage_master_user_password = true
  skip_final_snapshot         = false
  final_snapshot_identifier   = "opscrew-\${var.app_name}-\${var.environment}-final-\${formatdate("YYYYMMDDhhmmss", timestamp())}"

  lifecycle {
    # AWS can't make a disk smaller, so one that was enlarged there, or grows by itself, stays as it is.
    # The version counts only when the database is made: no later plan upgrades it.
    ignore_changes = [allocated_storage, max_allocated_storage, final_snapshot_identifier, manage_master_user_password, engine_version]
  }
}
`;
}

/** One ElastiCache node for Valkey, over TLS, that only the app reaches. */
function renderCacheTf(ctx: RenderAwsHclContext): string | undefined {
  const cache = ctx.target.components.cache;
  if (cache === undefined) return undefined;
  const { nodeType, maxmemoryPolicy } = cache.config;
  const type = hclString(typeof nodeType === "string" ? nodeType : "cache.t4g.micro");
  // A full cache drops keys with an expiry; one that also holds job queues must drop nothing.
  const policy = maxmemoryPolicy === "noeviction" ? "noeviction" : "volatile-lru";
  return `# Private cache: no password, so its security group lets in the app alone.
resource "aws_elasticache_subnet_group" "app" {
  name       = "opscrew-\${var.app_name}-\${var.environment}-cache"
  subnet_ids = local.private_subnet_ids
${existingVpcPrecondition(ctx, "private", "the cache")}}

resource "aws_security_group" "cache" {
  name        = "opscrew-\${var.app_name}-\${var.environment}-cache"
  description = "Cache access from app security group only."
  vpc_id      = local.vpc_id

  ingress {
    description     = "Cache access from app compute security group only"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.app.id]
  }
}

resource "aws_elasticache_parameter_group" "app" {
  name   = "opscrew-\${var.app_name}-\${var.environment}-cache"
  family = "valkey8"

  parameter {
    name  = "maxmemory-policy"
    value = "${policy}"
  }
}

resource "aws_elasticache_replication_group" "app" {
  # AWS takes at most 40 characters here.
  replication_group_id       = "${awsCacheId(ctx.appName, ctx.environment)}"
  description                = "Cache of \${var.app_name} (\${var.environment})"
  engine                     = "valkey"
  engine_version             = "8.0"
  node_type                  = "${type}"
  num_cache_clusters         = 1
  automatic_failover_enabled = false
  port                       = 6379
  parameter_group_name       = aws_elasticache_parameter_group.app.name
  subnet_group_name          = aws_elasticache_subnet_group.app.name
  security_group_ids         = [aws_security_group.cache.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true

  # AWS raises the minor version itself, and a plan that lowers it would make the cache anew.
  lifecycle {
    ignore_changes = [engine_version]
  }
}
`;
}

function renderAcmTf(ctx: RenderAwsHclContext): string | undefined {
  if (ctx.domain === undefined || ctx.domain.trim() === "") return undefined;
  const domain = hclString(ctx.domain.trim());
  return `# Public ACM certificate with DNS-01 validation (free; never provisions $400/mo Private CA).
# When Cloudflare manages DNS, OpsCrew writes validation CNAMEs with proxied = false (DNS only).
resource "aws_acm_certificate" "app" {
  domain_name       = "${domain}"
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}
`;
}

/** The contract's: core counts on it when it brings files back. */
const LEAST_FILE_VERSION_DAYS: typeof MIN_FILE_VERSION_DAYS = 7;

/**
 * How many days the bucket keeps a file's old versions: as long as the database's backups, and never
 * under {@link LEAST_FILE_VERSION_DAYS}.
 */
function awsFilesKeptDays(target: AwsTarget): number {
  const days = target.components.database?.config.backupRetentionDays;
  return typeof days === "number"
    ? Math.max(days, LEAST_FILE_VERSION_DAYS)
    : LEAST_FILE_VERSION_DAYS;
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

/** Where the app's files are and what is known of their old versions, for `opscrew restore`. */
const filesOutputs = (ctx: RenderAwsHclContext) =>
  ctx.fileRules?.yours === true
    ? `output "files" {
  value = {
    bucket    = aws_s3_bucket.uploads.bucket
    own_rules = true
  }
}

output "files_rules" {
  value = "yours"
}
`
    : `output "files" {
  value = {
    bucket = aws_s3_bucket.uploads.bucket
    since  = terraform_data.files_since.output
  }
}

output "files_kept_days" {
  value = ${awsFilesKeptDays(ctx.target)}
}
`;

/**
 * What ends the old versions of the app's files, and since when it does. S3 has one list of rules per
 * bucket, and this resource replaces all of it: with a rule of the user's in it, it is left alone.
 */
function oldVersionsRule(ctx: RenderAwsHclContext): string {
  if (ctx.fileRules?.yours === true) {
    return `# The bucket has a lifecycle rule of yours, so OpsCrew adds none and changes none: S3 has one list of
# them per bucket. Old versions are kept until a rule there deletes them.
${letGo(["aws_s3_bucket_lifecycle_configuration.uploads", "terraform_data.files_since"], ctx.stateResources)}`;
  }
  return `# A replaced or deleted file can be put back for as long as the database's backups are kept.
resource "aws_s3_bucket_lifecycle_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id

  rule {
    id     = "${OLD_VERSIONS_RULE}"
    status = "Enabled"

    filter {}

    noncurrent_version_expiration {
      noncurrent_days = ${awsFilesKeptDays(ctx.target)}
    }

    # The mark of a deleted file goes once none of its versions is left.
    expiration {
      expired_object_delete_marker = true
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  depends_on = [aws_s3_bucket_versioning.uploads]
}

# Since when the bucket surely keeps old versions that long: another rule may have deleted some
# before. Another bucket in its place starts anew.
resource "terraform_data" "files_since" {
  input            = timestamp()
  triggers_replace = aws_s3_bucket.uploads.id

  lifecycle {
    ignore_changes = [input]
  }

  depends_on = [aws_s3_bucket_lifecycle_configuration.uploads]
}
`;
}

/** Takes over the app's bucket that an earlier destroy kept, with the files in it. */
const keptBucket = ({ keptBucket: name }: RenderAwsHclContext): string =>
  name === undefined
    ? ""
    : `# The app's bucket from before is still there, with its files.
import {
  to = aws_s3_bucket.uploads
  id = "${hclString(name)}"
}

`;

function renderStorageTf(ctx: RenderAwsHclContext): string | undefined {
  if (ctx.target.components.storage === undefined) return undefined;
  const served =
    awsAppBucket(ctx.target) === undefined
      ? "(served via CloudFront OAC)"
      : "for the app's files: only the app's own role reads and writes them";
  return `${keptBucket(ctx)}# Private S3 bucket with Block Public Access and AES-256 encryption at rest ${served}.
resource "aws_s3_bucket" "uploads" {
  ${bucketNameAttribute(ctx.target)}
}

resource "aws_s3_bucket_public_access_block" "uploads" {
  bucket                  = aws_s3_bucket.uploads.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "uploads" {
  bucket = aws_s3_bucket.uploads.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_versioning" "uploads" {
  bucket = aws_s3_bucket.uploads.id

  versioning_configuration {
    status = "Enabled"
  }
}

${oldVersionsRule(ctx)}${renderFileAccess(ctx)}`;
}

function renderSecretsTf(ctx: RenderAwsHclContext): string {
  const sec = ctx.target.components.secrets;
  if (sec?.service === "secrets-manager-bundle") {
    return `# Secret shell ONLY — real secret values are written out-of-band by OpsCrew's AWS connector after approval,
# never embedded in Terraform HCL or .tfstate (Constitution IV / research R5).
resource "aws_secretsmanager_secret" "app_env" {
  name        = "opscrew/\${var.app_name}/\${var.environment}/app-env"
  description = "Bundled runtime environment for \${var.app_name} (\${var.environment}). Populated out-of-band."
}
`;
  }
  return `# SSM Parameter Store Standard ($0/mo): OpsCrew writes SecureString values out-of-band after approval
# so plaintext secret values never enter Terraform HCL or .tfstate (Constitution IV / research R5).
locals {
  ssm_parameter_prefix = "/opscrew/\${var.app_name}/\${var.environment}"
}
`;
}

function renderObservabilityTf(ctx: RenderAwsHclContext): string {
  const retention = ctx.target.observability.logsRetentionDays;
  const alarms = ctx.target.observability.alarms
    ? `
resource "aws_sns_topic" "alerts" {
  name = "opscrew-\${var.app_name}-\${var.environment}-alerts"
}
`
    : "";

  return `# Explicit CloudWatch Logs retention prevents unbounded log storage costs (research R7).
resource "aws_cloudwatch_log_group" "app" {
  name              = "/opscrew/\${var.app_name}/\${var.environment}/app"
  retention_in_days = ${retention}
}
${alarms}`;
}

/** The host of an `https://<host>/` URL expression: a CNAME target, with no scheme or path. */
function hostOf(urlExpr: string): string {
  return `trimsuffix(trimprefix(${urlExpr}, "https://"), "/")`;
}

/**
 * One certificate's ACM validation records, as the `acm_validation_records` output lists them,
 * each with the name it validates (`domain`).
 */
function validationRecords(certificate: string): string {
  return `[
    for dvo in aws_acm_certificate.${certificate}.domain_validation_options : {
      domain = dvo.domain_name
      name   = dvo.resource_record_name
      type   = dvo.resource_record_type
      value  = dvo.resource_record_value
    }
  ]`;
}

/** Every certificate's validation records, once each (certificates of one name share a record). */
function validationRecordsOf(certificates: readonly string[]): string {
  const records = certificates.map(validationRecords);
  // A server with Compose has no certificate at AWS: Caddy gets its own.
  if (records.length === 0) return "[]";
  return records.length === 1 ? records.join("") : `distinct(concat(${records.join(", ")}))`;
}

function renderOutputsTf(ctx: RenderAwsHclContext): string {
  const hasDomain = ctx.domain !== undefined && ctx.domain.trim() !== "";
  const acmOutput = hasDomain
    ? `
output "acm_validation_records" {
  description = "DNS-01 validation CNAME records for ACM (must be proxied = false on Cloudflare)."
  value = ${validationRecordsOf(acmCertificateResources(ctx))}
}
`
    : "";
  const endpointOutput = cloudFrontLive(ctx)
    ? `
output "app_endpoint" {
  description = "The CloudFront distribution's domain name: the app's address, and the CNAME target for its domain."
  value       = aws_cloudfront_distribution.app.domain_name
}
`
    : ecsWeb(ctx.target)
      ? `
output "app_endpoint" {
  description = "The load balancer's DNS name: the app's address, and the CNAME target for its domain."
  value       = aws_lb.app.dns_name
}
`
      : ctx.target.compute === "lightsail-containers"
        ? `
output "app_endpoint" {
  description = "The container service's default domain: the app's address, and the CNAME target for its domain."
  value       = ${hostOf("aws_lightsail_container_service.app.url")}
}
`
        : ctx.target.compute === "lambda-web" && ctx.appImage !== undefined
          ? `
output "app_endpoint" {
  description = "The function URL's host: the app's address, and the CNAME target for its domain."
  value       = ${hostOf("aws_lambda_function_url.app.function_url")}
}
`
          : ctx.target.compute === "ec2-compose"
            ? `
output "app_endpoint" {
  description = "The host's public DNS name (its Elastic IP's): the app's address, and the CNAME target for its domain."
  value       = aws_eip.app.public_dns
}

output "instance_public_ip" {
  description = "The host's Elastic IP address (the A record target for its domain)."
  value       = aws_eip.app.public_ip
}

output "instance_id" {
  description = "The host's EC2 instance id."
  value       = aws_instance.app.id
}
`
            : "";

  // ec2-compose has no deploy role or ECR repository: it deploys as OpsCrew's servers do (#87).
  const deployOutputs =
    ctx.target.compute === "ec2-compose"
      ? ""
      : `output "deploy_role_arn" {
  description = "GitHub Actions OIDC IAM role ARN for keyless deployments."
  value       = aws_iam_role.github_deploy.arn
}

output "ecr_repository_url" {
  description = "ECR repository URL for app container images."
  value       = aws_ecr_repository.app.repository_url
}

`;
  return `${deployOutputs}output "log_group_name" {
  description = "CloudWatch Logs group name for opscrew logs."
  value       = aws_cloudwatch_log_group.app.name
}
${ctx.target.components.storage !== undefined ? `\noutput "uploads_bucket_name" {\n  value = aws_s3_bucket.uploads.bucket\n}\n\n${filesOutputs(ctx)}` : ""}${endpointOutput}${acmOutput}${awsAppServiceOutputs(ctx.target)}`;
}

/** Renders the complete set of vendored, standalone AWS HCL files under `ctx.infraDir`. */
export function renderAwsHcl(ctx: RenderAwsHclContext): ManagedCloudRenderedFile[] {
  requireAwsAppServices(ctx.target);
  requireAwsRelease(ctx.target, ctx.release);
  const workers = checkedWorkers(ctx.workers);
  const { compute } = ctx.target;
  if (workers.length > 0 && (compute === "lambda-web" || compute === "lightsail-containers")) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The app's workers (${workers.map((w) => w.name).join(", ")}) would never run: OpsCrew runs only the web process on ${compute}. Pick a compute that runs them (--set compute.service=ecs-fargate), or turn them off with enabled: false in processes.workers of opscrew/plan.yaml.`,
    );
  }
  const dir = ctx.infraDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const files: ManagedCloudRenderedFile[] = [
    { path: `${dir}/providers.tf`, content: renderProvidersTf(ctx), kind: "iac" },
    { path: `${dir}/variables.tf`, content: renderVariablesTf(ctx), kind: "iac" },
    { path: `${dir}/vpc.tf`, content: renderVpcTf(ctx), kind: "iac" },
    { path: `${dir}/iam-oidc.tf`, content: renderIamOidcTf(ctx), kind: "iac" },
    { path: `${dir}/compute.tf`, content: renderComputeTf(ctx), kind: "iac" },
    { path: `${dir}/secrets.tf`, content: renderSecretsTf(ctx), kind: "iac" },
    { path: `${dir}/observability.tf`, content: renderObservabilityTf(ctx), kind: "iac" },
    { path: `${dir}/outputs.tf`, content: renderOutputsTf(ctx), kind: "iac" },
  ];

  const dbTf = renderDatabaseTf(ctx);
  if (dbTf !== undefined) {
    files.push({ path: `${dir}/database.tf`, content: dbTf, kind: "iac" });
    if (!isAwsEc2EbsDatabaseService(ctx.target.components.database?.service ?? "")) {
      files.push(...renderDataTask(ctx, dir));
    }
  }
  const cacheTf = renderCacheTf(ctx);
  if (cacheTf !== undefined) {
    files.push({ path: `${dir}/cache.tf`, content: cacheTf, kind: "iac" });
  }
  const acmTf = renderAcmTf(ctx);
  if (acmTf !== undefined) {
    files.push({ path: `${dir}/acm.tf`, content: acmTf, kind: "iac" });
  }
  const cloudFrontTf = renderCloudFrontTf(ctx);
  if (cloudFrontTf !== undefined) {
    files.push({ path: `${dir}/cloudfront.tf`, content: cloudFrontTf, kind: "iac" });
  }
  files.push(...renderJobs(ctx, dir));
  const storageTf = renderStorageTf(ctx);
  if (storageTf !== undefined) {
    files.push({ path: `${dir}/storage.tf`, content: storageTf, kind: "iac" });
  }
  const sesTf = renderSesTf(ctx);
  if (sesTf !== undefined) {
    files.push({ path: `${dir}/ses.tf`, content: sesTf, kind: "iac" });
  }

  return files;
}
