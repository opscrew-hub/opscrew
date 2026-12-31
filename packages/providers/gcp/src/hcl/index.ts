/**
 * Vendored readable OpenTofu/Terraform HCL renderer for Google Cloud (Feature 039, T3903).
 *
 * Targets `hashicorp/google ~> 8.0` (8.12.0+). Incorporates every GCP security & cost guardrail:
 * - Callback-escaped `hclString()` preserving `$${` and `%%{`
 * - Strict CEL character validation blocking quote/operator injection in WIF `attribute_condition`
 * - Separate `deploy` (GitHub WIF OIDC) and `runtime` (app) Service Accounts; zero SA JSON keys
 * - Regional Google Artifact Registry DOCKER repository with cleanup policy + scoped writer/reader
 * - Cloud Run v2 with Direct VPC Egress (`PRIVATE_RANGES_ONLY`), zero legacy VPC connectors,
 *   explicit `deletion_protection`, and the image and variables left to each deploy
 * - Compute Engine + Compose with Caddy HTTPS TLS, IAP SSH (`35.235.240.0/20`), OS Login, and
 *   instance-scoped deploy IAM (zero project-wide `compute.instanceAdmin.v1`)
 * - Private Cloud SQL (`edition = "ENTERPRISE"`, `ipv4_enabled = false`, `ssl_mode = "ENCRYPTED_ONLY"` unless the plan says the app's driver can't,
 *   MySQL `binary_log_enabled`, Postgres IAM auth + DB + runtime IAM user); the app's own user is made
 *   through Cloud SQL's API after the apply, so its password is never in the state
 * - Memorystore for Valkey (`google_memorystore_instance`) + PSC Service Connection Policy
 * - Single-region uniform private GCS bucket (`public_access_prevention = "enforced"`)
 * - One Secret Manager shell per declared secret key (ZERO `google_secret_manager_secret_version`)
 * - Complete Global External ALB + Certificate Manager map + URL map + HTTPS proxy + global IP
 */
import { createHash } from "node:crypto";
import type {
  ManagedCloudDataTask,
  ManagedCloudDeployedDatabase,
  ManagedCloudFileRules,
  ManagedCloudRelease,
  ManagedCloudRenderedFile,
  MIN_FILE_VERSION_DAYS,
} from "@opscrew/contracts";
import type { GcpTarget } from "@opscrew/plan-schema";
import { gcpAppServiceOutputs, gcpDatabaseDiskGb, requireGcpAppServices } from "../app-services";
import { serverCaddyfile, serverMetadata } from "../compute-engine";
import { GcpProviderError, gcpDbInstanceName, gcpSecretId, gcpServiceName } from "../connector";
import { gcpBucketUsed } from "../file-access";
import { type GcpProcesses, renderProcesses } from "../processes";
import { renderDataTask } from "./data-task";
import {
  browserRules,
  bucketName,
  fileAccess,
  fileKeyOutputs,
  unfinishedUploadsRule,
} from "./files";
import { renderRelease } from "./release";

export const GCP_PROVIDER_VERSION = "~> 8.0";

const GITHUB_SLUG_RE = /^[A-Za-z0-9_.-]+$/;
const GITHUB_ENV_RE = /^[A-Za-z0-9_. -]+$/;
const GITHUB_BRANCH_RE = /^[A-Za-z0-9_./-]+$/;

export interface RenderGcpHclContext extends GcpProcesses {
  readonly appName: string;
  readonly environment: string;
  readonly target: GcpTarget;
  readonly domain?: string;
  readonly dnsProvider?: string;
  readonly containerPort?: number;
  readonly secretNames?: readonly string[];
  /**
   * The app's plain, non-secret environment variables (the contract's `appEnv`): Cloud Run's
   * container gets each; Compute Engine refuses them ({@link checkedGcpAppEnv}).
   */
  readonly appEnv?: Readonly<Record<string, string>>;
  /**
   * The web container's stop grace on Compute Engine (`app.single`, #623). Cloud Run's stop grace
   * is fixed (10 seconds after SIGTERM), so Cloud Run ignores it.
   */
  readonly stopGraceSeconds?: number;
  /** What the data task of the app's Cloud SQL database runs (feature 104). Absent: no such task. */
  readonly dataTask?: ManagedCloudDataTask;
  /** The app's release command, for which Cloud Run needs a job. Absent: the app has none. */
  readonly release?: ManagedCloudRelease;
  /** The rules already on the bucket (the contract's `fileRules`). */
  readonly fileRules?: ManagedCloudFileRules;
  /** The app's bucket that is there already (the contract's `keptBucket`). */
  readonly keptBucket?: string;
  /** What the state holds (the contract's `stateResources`). */
  readonly stateResources?: readonly string[];
  /** The contract's: the server keeps the address Google Cloud lent it. */
  readonly serverAddressUnknown?: boolean;
  /** The contract's: the user's own reservation, which these files only read. */
  readonly serverAddressReservedAs?: string;
  /** The database the app has already (the contract's `deployedDatabase`). */
  readonly deployedDatabase?: ManagedCloudDeployedDatabase;
  readonly github: {
    readonly owner: string;
    readonly repo: string;
    /** The repository's own numeric id, which it keeps when it is renamed or transferred. */
    readonly id?: string;
    readonly environmentName?: string;
    readonly branch?: string;
  };
}

export function hclString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\$\{/g, () => "$${")
    .replace(/%\{/g, () => "%%{");
  return `"${escaped}"`;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}

/** Deterministic GCP ID with a 6-char hash suffix clamped to `maxLen` to avoid collisions across envs/re-provisions. */
export function hashedGcpId(prefix: string, raw: string, maxLen: number): string {
  const hash = shortHash(`${prefix}:${raw}`);
  const clean = `${prefix}-${raw}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const headMax = Math.max(4, maxLen - 7);
  const head = clean.slice(0, headMax).replace(/-+$/g, "");
  return `${head}-${hash}`;
}

function sanitizeSecretId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function validateWifGithub(github: RenderGcpHclContext["github"]): {
  owner: string;
  repo: string;
  env?: string;
  branch?: string;
} {
  const owner = github.owner.trim();
  const repo = github.repo.trim();
  if (!GITHUB_SLUG_RE.test(owner) || !GITHUB_SLUG_RE.test(repo)) {
    throw new Error(
      `Invalid GitHub repository "${github.owner}/${github.repo}" for GCP WIF CEL condition: only letters, digits, ".", "_", and "-" are permitted.`,
    );
  }
  if (github.id !== undefined && !/^\d+$/.test(github.id)) {
    throw new Error(
      `Invalid GitHub repository id "${github.id}" for GCP WIF CEL condition: only digits are permitted.`,
    );
  }
  const env = github.environmentName?.trim();
  if (env !== undefined && env.length > 0) {
    if (!GITHUB_ENV_RE.test(env)) {
      throw new Error(
        `Invalid GitHub environment "${env}" for GCP WIF CEL condition: unsafe characters rejected.`,
      );
    }
    return { owner, repo, env };
  }
  const branch = (github.branch ?? "main").trim();
  if (!GITHUB_BRANCH_RE.test(branch)) {
    throw new Error(
      `Invalid GitHub branch "${branch}" for GCP WIF CEL condition: unsafe characters rejected.`,
    );
  }
  return { owner, repo, branch };
}

/**
 * Builds a strict CEL attribute_condition pinning the GitHub repository, its id where that is known,
 * and the environment/branch.
 */
export function gcpWifAttributeCondition(github: RenderGcpHclContext["github"]): string {
  const checked = validateWifGithub(github);
  const id = github.id === undefined ? "" : ` && assertion.repository_id == '${github.id}'`;
  const pinned = `assertion.repository == '${checked.owner}/${checked.repo}'${id}`;
  if (checked.env !== undefined) {
    return `${pinned} && assertion.environment == '${checked.env}'`;
  }
  return `${pinned} && assertion.ref == 'refs/heads/${checked.branch ?? "main"}'`;
}

function wantsActiveAlb(ctx: RenderGcpHclContext): boolean {
  return (
    ctx.target.compute === "cloud-run" &&
    ctx.target.components.edge?.service === "global-alb-cloud-cdn" &&
    Boolean(ctx.domain?.trim())
  );
}

/** The app's variables, each with the part of its secret's id after the app and environment. */
function normalizedSecretEntries(
  ctx: RenderGcpHclContext,
): Array<{ envName: string; secretId: string }> {
  const names = (ctx.secretNames ?? []).filter((n) => n.trim().length > 0);
  const seen = new Map<string, string>();
  const out: Array<{ envName: string; secretId: string }> = [];
  for (const raw of names) {
    const secretId = sanitizeSecretId(raw);
    const existing = seen.get(secretId);
    if (existing !== undefined && existing !== raw) {
      throw new Error(
        `GCP Secret Manager name collision: "${existing}" and "${raw}" both map to "${secretId}".`,
      );
    }
    if (existing === undefined) {
      seen.set(secretId, raw);
      out.push({ envName: raw, secretId });
    }
  }
  return out;
}

function renderVersionsTf(): string {
  return `# Generated by OpsCrew (@opscrew/provider-gcp, Feature 039)
terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ${hclString(GCP_PROVIDER_VERSION)}
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
`;
}

/** `opscrew provision` sets it, so an apply doesn't start the jobs of an app that is stopped. */
const STOPPED_VARIABLE = `
variable "stopped" {
  type        = bool
  description = "Whether the app is stopped: an apply then leaves its jobs' schedules off."
  default     = false
}
`;

function renderVariablesTf(ctx: RenderGcpHclContext): string {
  const port = ctx.containerPort ?? 3000;
  const jobs = ctx.target.compute === "cloud-run" && (ctx.jobs ?? []).length > 0;
  const projectDefault = ctx.target.pins.projectId ?? "replace-with-gcp-project-id";
  const serverAddress =
    ctx.target.compute === "compute-engine" &&
    ctx.serverAddressUnknown !== true &&
    ctx.serverAddressReservedAs === undefined
      ? `
variable "server_address" {
  type        = string
  description = "The address the server has already, set once to reserve it. Unset: the reserved one."
  default     = null
}
`
      : "";
  return `variable "project_id" {
  type        = string
  description = "Google Cloud project ID."
  default     = ${hclString(projectDefault)}
}

variable "app_name" {
  type        = string
  description = "Application name."
  default     = ${hclString(ctx.appName)}
}

variable "environment" {
  type        = string
  description = "Deployment environment name."
  default     = ${hclString(ctx.environment)}
}

variable "region" {
  type        = string
  description = "Google Cloud region."
  default     = ${hclString(ctx.target.region)}
}
${serverAddress}
variable "container_image" {
  type        = string
  description = "Initial bootstrap image; live revisions are deployed from Artifact Registry via keyless GitHub WIF."
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "container_port" {
  type        = number
  description = "Application HTTP port inside the container."
  default     = ${port}
}

variable "app_subnet_cidr" {
  type        = string
  description = "Primary VPC subnet CIDR for Direct VPC Egress and private resources."
  default     = "10.44.0.0/24"
}
${jobs ? STOPPED_VARIABLE : ""}`;
}

function renderNetworkTf(ctx: RenderGcpHclContext): string {
  const name = gcpServiceName(ctx.appName, ctx.environment);
  const existingVpc = ctx.target.pins.existingVpcId;
  const hasDb = ctx.target.components.database !== undefined;
  const publicDb = ctx.target.guardrails.privateDatabase === false;
  const needsPsa = hasDb && !publicDb;
  const natEnabled = ctx.target.components.network?.config.cloudNat === true;
  const isComputeEngine = ctx.target.compute === "compute-engine";

  const vpcBlock =
    existingVpc !== undefined
      ? `locals {
  existing_vpc_parts = split("/", ${hclString(existingVpc)})
  vpc_name           = local.existing_vpc_parts[length(local.existing_vpc_parts) - 1]
}

data "google_compute_network" "existing" {
  name    = local.vpc_name
  project = var.project_id
}

locals {
  active_vpc_id   = data.google_compute_network.existing.id
  active_vpc_name = data.google_compute_network.existing.name
}
`
      : `resource "google_compute_network" "app" {
  name                    = ${hclString(`vpc-${name}`)}
  auto_create_subnetworks = false
}

locals {
  active_vpc_id   = google_compute_network.app.id
  active_vpc_name = google_compute_network.app.name
}
`;

  const gceFirewalls = isComputeEngine
    ? `
resource "google_compute_firewall" "allow_https" {
  name    = ${hclString(`fw-https-${name}`)}
  network = local.active_vpc_name

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["opscrew-web"]
}

resource "google_compute_firewall" "allow_iap_ssh" {
  name    = ${hclString(`fw-iap-ssh-${name}`)}
  network = local.active_vpc_name

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  # Google Identity-Aware Proxy (IAP) TCP forwarding CIDR only (never 0.0.0.0/0).
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["opscrew-web"]
}
`
    : "";

  const psaBlock = needsPsa
    ? `
resource "google_compute_global_address" "private_service_range" {
  name          = ${hclString(`psa-${name}`)}
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 20
  network       = local.active_vpc_id
}

resource "google_service_networking_connection" "private_vpc" {
  network                 = local.active_vpc_id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]
}
`
    : "";

  const natBlock = natEnabled
    ? `
resource "google_compute_router" "app" {
  name    = ${hclString(`cr-${name}`)}
  region  = var.region
  network = local.active_vpc_id
}

resource "google_compute_router_nat" "app" {
  name                               = ${hclString(`nat-${name}`)}
  router                             = google_compute_router.app.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
}
`
    : "";

  return `${vpcBlock}
resource "google_compute_subnetwork" "app" {
  name                     = ${hclString(`snet-${name}`)}
  ip_cidr_range            = var.app_subnet_cidr
  region                   = var.region
  network                  = local.active_vpc_id
  private_ip_google_access = true
}
${gceFirewalls}${psaBlock}${natBlock}`;
}

function renderIamTf(ctx: RenderGcpHclContext): string {
  const checked = validateWifGithub(ctx.github);
  const repoFull = `${checked.owner}/${checked.repo}`;
  const rawKey = `${ctx.appName}-${ctx.environment}`;
  const name = gcpServiceName(ctx.appName, ctx.environment);
  const deploySaId = hashedGcpId("deploy", rawKey, 30);
  const runtimeSaId = hashedGcpId("run", rawKey, 30);
  const poolId = hashedGcpId("gh", rawKey, 32);
  const condition = gcpWifAttributeCondition(ctx.github);
  const isEnvMode = checked.env !== undefined;

  // Google allows 127 bytes in `google.subject`, which GitHub's own subject can exceed. No access is
  // bound to it: it names the deploy in Google's logs.
  const attributeMapping = isEnvMode
    ? `  attribute_mapping = {
    "google.subject"        = "assertion.repository_id + ':' + assertion.environment"
    "attribute.actor"       = "assertion.actor"
    "attribute.repository"  = "assertion.repository"
    "attribute.environment" = "assertion.environment"
    "attribute.repo_env"    = "assertion.repository + ':' + assertion.environment"
  }`
    : `  attribute_mapping = {
    "google.subject"       = "assertion.repository_id + ':' + assertion.ref"
    "attribute.actor"      = "assertion.actor"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }`;

  const principalMember = isEnvMode
    ? `principalSet://iam.googleapis.com/\${google_iam_workload_identity_pool.github.name}/attribute.repo_env/${repoFull}:${checked.env}`
    : `principalSet://iam.googleapis.com/\${google_iam_workload_identity_pool.github.name}/attribute.repository/${repoFull}`;

  const actAsRuntime = `resource "google_service_account_iam_member" "deploy_act_as_runtime" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:\${google_service_account.deploy.email}"
}
`;

  const computeDeployIam =
    ctx.target.compute === "compute-engine"
      ? `# Instance-scoped deploy IAM only (no project-wide compute.instanceAdmin.v1 or startup-script takeover).
resource "google_compute_instance_iam_member" "deploy_os_login" {
  project       = var.project_id
  zone          = google_compute_instance.app.zone
  instance_name = google_compute_instance.app.name
  role          = "roles/compute.osAdminLogin"
  member        = "serviceAccount:\${google_service_account.deploy.email}"
}

resource "google_iap_tunnel_instance_iam_member" "deploy_iap" {
  project  = var.project_id
  zone     = google_compute_instance.app.zone
  instance = google_compute_instance.app.name
  role     = "roles/iap.tunnelResourceAccessor"
  member   = "serviceAccount:\${google_service_account.deploy.email}"
}

# gcloud reads the project before it signs in to the server; this role changes nothing.
resource "google_project_iam_member" "deploy_reads_project" {
  project = var.project_id
  role    = "roles/compute.viewer"
  member  = "serviceAccount:\${google_service_account.deploy.email}"
}

# Needed to sign in to a server that has a service account of its own.
${actAsRuntime}`
      : `# The deploy may change the app's own service, and no other app's in the project. Each worker and
# job has the same beside it.
resource "google_cloud_run_v2_service_iam_member" "deploy" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.app.name
  role     = "roles/run.developer"
  member   = "serviceAccount:\${google_service_account.deploy.email}"
}

${actAsRuntime}`;

  return `# Separate CI/CD deploy SA (no Secret Manager read access) and app runtime SA.
# Zero google_service_account_key resources (keyless Workload Identity Federation only).
resource "google_service_account" "deploy" {
  account_id   = ${hclString(deploySaId)}
  display_name = ${hclString(`OpsCrew Deploy SA (${ctx.appName}/${ctx.environment})`)}
}

resource "google_service_account" "runtime" {
  account_id   = ${hclString(runtimeSaId)}
  display_name = ${hclString(`OpsCrew Runtime SA (${ctx.appName}/${ctx.environment})`)}
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = ${hclString(poolId)}
  display_name              = "GitHub Actions Pool"
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

${attributeMapping}

  attribute_condition = ${hclString(condition)}
}

resource "google_service_account_iam_member" "github_wif" {
  service_account_id = google_service_account.deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "${principalMember}"
}

# Regional Artifact Registry repository for Cloud Run / Compute Engine container images.
resource "google_artifact_registry_repository" "app" {
  location      = var.region
  repository_id = ${hclString(name)}
  description   = ${hclString(`OpsCrew container images for ${ctx.appName} (${ctx.environment})`)}
  format        = "DOCKER"

  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 10
    }
  }
}

resource "google_artifact_registry_repository_iam_member" "deploy_writer" {
  location   = google_artifact_registry_repository.app.location
  repository = google_artifact_registry_repository.app.name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:\${google_service_account.deploy.email}"
}

resource "google_artifact_registry_repository_iam_member" "runtime_reader" {
  location   = google_artifact_registry_repository.app.location
  repository = google_artifact_registry_repository.app.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:\${google_service_account.runtime.email}"
}

${computeDeployIam}`;
}

function renderComputeTf(ctx: RenderGcpHclContext): string {
  const name = gcpServiceName(ctx.appName, ctx.environment);
  const cfg = ctx.target.components.compute?.config ?? {};

  if (ctx.target.compute === "compute-engine") {
    const machineType = typeof cfg.machineType === "string" ? cfg.machineType : "e2-small";
    const site = {
      port: ctx.containerPort ?? 3000,
      ...(ctx.domain === undefined ? {} : { domain: ctx.domain }),
      ...(ctx.stopGraceSeconds === undefined ? {} : { stopGraceSeconds: ctx.stopGraceSeconds }),
    };
    const caddyfile = serverCaddyfile(site);
    const metadata = Object.entries(serverMetadata(site)).map(
      ([key, value]) => `\n    ${key} = ${hclString(value)}`,
    );
    const startupScript = `#!/usr/bin/env bash
set -euo pipefail
apt-get update && apt-get install -y docker.io docker-compose-v2
systemctl enable --now docker
mkdir -p /opt/opscrew
cat <<'EOF' >/opt/opscrew/Caddyfile
${caddyfile}EOF
cat <<'EOF' >/opt/opscrew/compose.yml
services:
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /opt/opscrew/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      - app
  app:
    image: \${OPSCREW_IMAGE:-us-docker.pkg.dev/cloudrun/container/hello}
    restart: unless-stopped
    expose:
      - "${ctx.containerPort ?? 3000}"
volumes:
  caddy_data:
  caddy_config:
EOF
docker compose -f /opt/opscrew/compose.yml up -d
`;
    // Reserving the address a server has now keeps it, and the server itself doesn't change:
    // https://docs.cloud.google.com/vpc/docs/reserve-static-external-ip-address#promote_ephemeral_ip
    const lent = ctx.serverAddressUnknown === true;
    const users = ctx.serverAddressReservedAs;
    const reserved =
      users === undefined
        ? `# The server's own address: it stays when Google Cloud stops and starts the server.
resource "google_compute_address" "app" {
  name    = ${hclString(name)}
  region  = var.region
  address = var.server_address
}

`
        : `# The server's address, which you reserved yourself: OpsCrew uses it and never deletes it.
data "google_compute_address" "app" {
  name   = ${hclString(users)}
  region = var.region
}

`;
    return `${lent ? "" : reserved}resource "google_compute_instance" "app" {
  name         = ${hclString(name)}
  machine_type = ${hclString(machineType)}
  zone         = "\${var.region}-a"
  tags         = ["opscrew-web"]

  # Google Cloud changes a server's size only while it is stopped; the plan's approval says so.
  allow_stopping_for_update = true

  metadata = {
    enable-oslogin = "TRUE"
    # What each deploy runs; the script below only installs Docker and starts a sample app.${metadata.join("")}
  }

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = 30
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.app.id
    access_config {${lent ? "" : `\n      nat_ip = ${users === undefined ? "" : "data."}google_compute_address.app.address\n    `}}
  }

  metadata_startup_script = ${hclString(startupScript)}

  service_account {
    email  = google_service_account.runtime.email
    scopes = ["cloud-platform"]
  }

  # A changed script would replace the server; the deploys bring what changes.
  lifecycle {
    ignore_changes = [metadata_startup_script]
  }

  # A state with this server and without the role is an earlier OpsCrew's.
  depends_on = [google_project_iam_member.deploy_reads_project]
}

# The server sends the app's log lines to Cloud Logging itself: this lets it write them, and read none.
resource "google_project_iam_member" "runtime_log_writer" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:\${google_service_account.runtime.email}"
}

locals {
  app_endpoint = google_compute_instance.app.network_interface[0].access_config[0].nat_ip
}
`;
  }

  // Default: Cloud Run v2 with Direct VPC Egress (PRIVATE_RANGES_ONLY)
  const minInstances = typeof cfg.minInstances === "number" ? cfg.minInstances : 0;
  const maxInstances = typeof cfg.maxInstances === "number" ? cfg.maxInstances : 4;
  const cpu = typeof cfg.cpu === "number" ? cfg.cpu : 1;
  const memoryMb = typeof cfg.memoryMb === "number" ? cfg.memoryMb : 512;
  const albActive = wantsActiveAlb(ctx);
  const ingress = albActive ? "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER" : "INGRESS_TRAFFIC_ALL";
  const deletionProtection = ctx.target.preset === "production-ha";

  const plainEnvBlocks = checkedGcpAppEnv(ctx).map(
    ([envName, value]) => `      env {
        name  = ${hclString(envName)}
        value = ${hclString(value)}
      }`,
  );
  // The secrets have no value before the first apply, so the deploys attach them, with these.
  const envBlocks = plainEnvBlocks.join("\n\n");

  return `resource "google_cloud_run_v2_service" "app" {
  name                = ${hclString(name)}
  location            = var.region
  ingress             = ${hclString(ingress)}
  deletion_protection = ${deletionProtection ? "true" : "false"}

  template {
    service_account = google_service_account.runtime.email

    scaling {
      min_instance_count = ${minInstances}
      max_instance_count = ${maxInstances}
    }

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = local.active_vpc_name
        subnetwork = google_compute_subnetwork.app.name
      }
    }

    containers {
      image = var.container_image

      ports {
        container_port = var.container_port
      }

      resources {
        limits = {
          cpu    = ${hclString(String(cpu))}
          memory = ${hclString(`${memoryMb}Mi`)}
        }
        # Without it Google bills the CPU of a warm instance for the whole month, not per request.
        cpu_idle = true
      }
${envBlocks.length > 0 ? `\n${envBlocks}\n` : ""}    }
  }

  # Each deploy sets these with gcloud, which also signs what it deploys. opscrew stop and
  # opscrew start set the service's own scaling.
  lifecycle {
    ignore_changes = [
      scaling,
      template[0].containers[0].image,
      template[0].containers[0].env,
      template[0].containers[0].name,
      template[0].labels,
      client,
      client_version,
    ]
  }
}

resource "google_cloud_run_v2_service_iam_member" "public_invoker" {
  project  = google_cloud_run_v2_service.app.project
  location = google_cloud_run_v2_service.app.location
  name     = google_cloud_run_v2_service.app.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

locals {
  app_endpoint = google_cloud_run_v2_service.app.uri
}
`;
}

function renderDatabaseTf(ctx: RenderGcpHclContext): string | undefined {
  const db = ctx.target.components.database;
  if (db === undefined) return undefined;
  const instanceName = gcpDbInstanceName(ctx.appName, ctx.environment);
  const dbName = ctx.appName
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/^[^a-z]/, "a")
    .slice(0, 63);
  const isMysql = db.service === "cloud-sql-mysql";
  const publicAccess = ctx.target.guardrails.privateDatabase === false;
  // From the internet only with TLS, whatever the plan says of the app's own connections.
  const sslMode =
    db.config.requireTls === false && !publicAccess
      ? "ALLOW_UNENCRYPTED_AND_ENCRYPTED"
      : "ENCRYPTED_ONLY";
  const regionalHa = db.config.regionalHa === true;
  let tier = typeof db.config.tier === "string" ? db.config.tier : "db-f1-micro";
  if (regionalHa && tier === "db-f1-micro") {
    tier = "db-custom-1-3840";
  }
  const { backupRetentionDays: days } = db.config;
  // Cloud SQL takes 1 to 365.
  const retention =
    typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7;

  // Google refuses to keep the transaction logs longer than the backups, and 7 days are its most.
  const logDays = Math.min(7, retention);
  const backupPitrBlock = isMysql
    ? `      enabled                        = true
      binary_log_enabled             = true
      transaction_log_retention_days = ${logDays}`
    : `      enabled                        = true
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = ${logDays}`;

  const iamAuthFlags = isMysql
    ? `
    database_flags {
      name  = "cloudsql_iam_authentication"
      value = "on"
    }`
    : `
    database_flags {
      name  = "cloudsql.iam_authentication"
      value = "on"
    }`;

  const iamUserNameExpr = isMysql
    ? `split("@", google_service_account.runtime.email)[0]`
    : `trimsuffix(google_service_account.runtime.email, ".gserviceaccount.com")`;

  // A new instance gets the version of OpsCrew's own servers; one that is there keeps its own.
  const engine = isMysql ? "mysql" : "postgres";
  const deployed = ctx.deployedDatabase?.engine === engine ? ctx.deployedDatabase : undefined;
  const made = `${engine.toUpperCase()}_${NEW_DATABASE_VERSIONS[engine].replace(".", "_")}`;
  // Google refuses to turn an instance into another engine's. Its plan must say so, not hide it.
  const another = ctx.deployedDatabase !== undefined && deployed === undefined;

  return `resource "google_sql_database_instance" "app" {
  name                = ${hclString(instanceName)}
  database_version    = ${hclString(deployed?.version ?? made)}
  region              = var.region
  deletion_protection = ${ctx.target.preset === "production-ha" ? "true" : "false"}

  settings {
    edition           = "ENTERPRISE"
    tier              = ${hclString(tier)}
    availability_type = ${hclString(regionalHa ? "REGIONAL" : "ZONAL")}
    disk_size         = ${gcpDatabaseDiskGb(ctx.target)}

    ip_configuration {
      ipv4_enabled    = ${publicAccess ? "true" : "false"}
      ssl_mode        = "${sslMode}"
      ${publicAccess ? "" : "private_network = local.active_vpc_id"}
    }

    backup_configuration {
${backupPitrBlock}
      backup_retention_settings {
        retained_backups = ${retention}
      }
    }${iamAuthFlags}
  }

  # The size and the version count when the database is made: Google enlarges the disk by itself
  # later, and no later plan upgrades the version.
  lifecycle {
    ignore_changes = [${another ? "" : "database_version, "}settings[0].disk_size]
  }
${publicAccess ? "" : "\n  depends_on = [google_service_networking_connection.private_vpc]\n"}}

# Google refuses to delete a database the app is connected to; it goes with its instance.
resource "google_sql_database" "app" {
  name            = ${hclString(dbName)}
  instance        = google_sql_database_instance.app.name
  deletion_policy = "ABANDON"
}

resource "google_sql_user" "runtime" {
  name     = ${iamUserNameExpr}
  instance = google_sql_database_instance.app.name
  type     = "CLOUD_IAM_SERVICE_ACCOUNT"
}

resource "google_project_iam_member" "runtime_cloudsql_client" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:\${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "runtime_cloudsql_instance_user" {
  project = var.project_id
  role    = "roles/cloudsql.instanceUser"
  member  = "serviceAccount:\${google_service_account.runtime.email}"
}
`;
}

function renderCacheTf(ctx: RenderGcpHclContext): string | undefined {
  const cache = ctx.target.components.cache;
  if (cache === undefined) return undefined;
  const nodeType =
    typeof cache.config.nodeType === "string" ? cache.config.nodeType : "SHARED_CORE_NANO";
  const replicas = typeof cache.config.replicaCount === "number" ? cache.config.replicaCount : 0;
  const baseName = gcpServiceName(ctx.appName, ctx.environment);
  const queued = cache.config.maxmemoryPolicy === "noeviction";

  return `# Service Connection Policy required for Memorystore for Valkey PSC auto-created endpoints.
resource "google_network_connectivity_service_connection_policy" "memorystore" {
  name          = ${hclString(`scp-${baseName}`.slice(0, 63))}
  location      = var.region
  service_class = "gcp-memorystore"
  network       = local.active_vpc_id

  psc_config {
    subnetworks = [google_compute_subnetwork.app.id]
  }
}

# Memorystore for Valkey, for any Redis client: no cluster, and no sign-in or TLS that needs Google's
# own client. Only this network reaches it.
resource "google_memorystore_instance" "cache" {
  instance_id                 = ${hclString(`cache-${baseName}`)}
  location                    = var.region
  shard_count                 = 1
  replica_count               = ${replicas}
  node_type                   = ${hclString(nodeType)}
  mode                        = "CLUSTER_DISABLED"
  authorization_mode          = "AUTH_DISABLED"
  transit_encryption_mode     = "TRANSIT_ENCRYPTION_DISABLED"
  deletion_protection_enabled = false
${queued ? '\n  # A full cache refuses new jobs instead of dropping queued ones.\n  engine_configs = {\n    "maxmemory-policy" = "noeviction"\n  }\n' : ""}
  desired_auto_created_endpoints {
    network    = local.active_vpc_id
    project_id = var.project_id
  }

  # Google fills these in itself; read back, the second one would make the cache anew.
  lifecycle {
    ignore_changes = [maintenance_version, desired_psc_auto_connections]
  }

  depends_on = [google_network_connectivity_service_connection_policy.memorystore]
}
`;
}

/**
 * The version of a new database, which Google names `POSTGRES_17`; the package's definition says it
 * too.
 */
export const NEW_DATABASE_VERSIONS = { postgres: "17", mysql: "8.4" } as const;

/** The contract's: core counts on it when it brings files back. */
const LEAST_FILE_VERSION_DAYS: typeof MIN_FILE_VERSION_DAYS = 7;

/**
 * How many days the bucket keeps a file's old versions: as long as the database's backups, and never
 * under {@link LEAST_FILE_VERSION_DAYS}.
 */
export function gcpFilesKeptDays(target: Pick<GcpTarget, "components">): number {
  const days = target.components.database?.config.backupRetentionDays;
  return typeof days === "number"
    ? Math.max(days, LEAST_FILE_VERSION_DAYS)
    : LEAST_FILE_VERSION_DAYS;
}

/** `text` as a label's value, which Google takes in few characters. */
export const gcpLabel = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 63);

/** The marks of a bucket the app is, or was, let into; one from before that keeps its bytes. */
const bucketLabels = (ctx: RenderGcpHclContext): string =>
  !gcpBucketUsed(ctx.target)
    ? ""
    : `  # By these OpsCrew knows the bucket as this app's once nothing else of the app is left.
  labels = {
    managed-by  = "opscrew"
    app         = ${hclString(gcpLabel(ctx.appName))}
    environment = ${hclString(gcpLabel(ctx.environment))}
  }

`;

/** The name of a bucket that OpsCrew 0.2.17 or before made. */
export const gcpFilesBucket = (appName: string, environment: string) =>
  hashedGcpId("opscrew", `${appName}-${environment}-assets`, 63);

/**
 * The end of the bucket's block, with what ends the old versions of the app's files, and since when
 * it does. A rule of the user's is one of the bucket's own settings, so it is ignored, not replaced.
 */
function oldVersionsRule(ctx: RenderGcpHclContext): string {
  if (ctx.fileRules?.yours === true) {
    const held = ctx.stateResources?.includes("terraform_data.files_since") === true;
    return `  # The bucket has a lifecycle rule of yours, so OpsCrew adds none and changes none. Old versions
  # are kept until a rule there deletes them.
  lifecycle {
    ignore_changes = [lifecycle_rule]
  }
}
${
  held
    ? `
removed {
  from = terraform_data.files_since

  lifecycle {
    destroy = false
  }
}
`
    : ""
}`;
  }
  return `${unfinishedUploadsRule(ctx.target)}  lifecycle_rule {
    condition {
      days_since_noncurrent_time = ${gcpFilesKeptDays(ctx.target)}
      with_state                 = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }
}

# Since when the bucket keeps old versions: OpsCrew can't tell what it had before that. Another
# bucket in its place starts anew.
resource "terraform_data" "files_since" {
  input            = timestamp()
  triggers_replace = google_storage_bucket.app.id

  lifecycle {
    ignore_changes = [input]
  }

  depends_on = [google_storage_bucket.app]
}
`;
}

function renderStorageTf(ctx: RenderGcpHclContext): string | undefined {
  const storage = ctx.target.components.storage;
  if (storage === undefined) return undefined;
  const publicAccess = ctx.target.guardrails.privateStorage === false;

  const kept =
    ctx.keptBucket === undefined
      ? ""
      : `# The app's bucket from before is still there, with its files.
import {
  to = google_storage_bucket.app
  id = ${hclString(ctx.keptBucket)}
}

`;
  return `${kept}# Single-region GCS bucket co-located with Cloud Run (uniform access + public prevention)
resource "google_storage_bucket" "app" {
  name                        = ${bucketName(ctx)}
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = ${hclString(publicAccess ? "inherited" : "enforced")}
  force_destroy               = false

${bucketLabels(ctx)}  # A replaced or deleted file can be put back for as long as the database's backups are kept.
  versioning {
    enabled = true
  }

${browserRules(ctx)}${oldVersionsRule(ctx)}${fileAccess(ctx)}`;
}

function renderSecretsTf(ctx: RenderGcpHclContext): string | undefined {
  const entries = normalizedSecretEntries(ctx);
  if (entries.length === 0) return undefined;
  const setLiteral = entries.map((e) => `    ${hclString(e.secretId)},`).join("\n");

  return `# Secret Manager shells ONLY — zero secret versions in Terraform state.
# Secret values are populated out-of-band via OpsCrew's GCP connector after plan-hash approval.
# Each secret has the app and environment in its name, as others in the project may have the same one.
locals {
  opscrew_secret_names = toset([
${setLiteral}
  ])
}

resource "google_secret_manager_secret" "env" {
  for_each  = local.opscrew_secret_names
  secret_id = "${gcpSecretId(ctx.appName, ctx.environment, "")}\${each.value}"

  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "runtime_env" {
  for_each  = google_secret_manager_secret.env
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:\${google_service_account.runtime.email}"
}
`;
}

/** What an earlier OpsCrew made under names or settings that no longer fit, by address. */
const EARLIER = [
  "google_secret_manager_secret.app",
  "google_secret_manager_secret_iam_member.runtime_accessor",
  "google_memorystore_instance.app",
] as const;

/**
 * Takes those the state still holds out of it, and leaves them in the project: the running app reads
 * the old secrets until its next deploy, and another app may use them.
 */
function renderEarlierTf(ctx: RenderGcpHclContext): string | undefined {
  const held = EARLIER.filter((address) =>
    (ctx.stateResources ?? []).some((one) => one === address || one.startsWith(`${address}[`)),
  );
  if (held.length === 0) return undefined;
  const blocks = held.map(
    (address) => `removed {
  from = ${address}

  lifecycle {
    destroy = false
  }
}
`,
  );
  return `# Made by an earlier OpsCrew. They leave this state and stay in the project.\n${blocks.join("\n")}`;
}

function renderEdgeTf(ctx: RenderGcpHclContext): string | undefined {
  if (!wantsActiveAlb(ctx)) return undefined;
  const domain = ctx.domain?.trim();
  if (!domain) return undefined;
  const name = gcpServiceName(ctx.appName, ctx.environment);

  return `resource "google_certificate_manager_dns_authorization" "app" {
  name        = ${hclString(`dns-auth-${name}`)}
  description = ${hclString(`DNS-01 authorization for ${domain} (keep _acme-challenge CNAME unproxied on Cloudflare)`)}
  domain      = ${hclString(domain)}
}

resource "google_certificate_manager_certificate" "app" {
  name = ${hclString(`cert-${name}`)}

  managed {
    domains            = [${hclString(domain)}]
    dns_authorizations = [google_certificate_manager_dns_authorization.app.id]
  }
}

resource "google_certificate_manager_certificate_map" "app" {
  name        = ${hclString(`cmap-${name}`)}
  description = ${hclString(`Certificate map for ${domain}`)}
}

resource "google_certificate_manager_certificate_map_entry" "app" {
  name         = ${hclString(`cme-${name}`)}
  map          = google_certificate_manager_certificate_map.app.name
  certificates = [google_certificate_manager_certificate.app.id]
  hostname     = ${hclString(domain)}
}

resource "google_compute_region_network_endpoint_group" "cloud_run" {
  name                  = ${hclString(`neg-${name}`)}
  network_endpoint_type = "SERVERLESS"
  region                = var.region

  cloud_run {
    service = google_cloud_run_v2_service.app.name
  }
}

resource "google_compute_backend_service" "app" {
  name                  = ${hclString(`be-${name}`)}
  load_balancing_scheme = "EXTERNAL_MANAGED"
  enable_cdn            = true

  backend {
    group = google_compute_region_network_endpoint_group.cloud_run.id
  }
}

resource "google_compute_url_map" "app" {
  name            = ${hclString(`um-${name}`)}
  default_service = google_compute_backend_service.app.id
}

resource "google_compute_target_https_proxy" "app" {
  name            = ${hclString(`https-${name}`)}
  url_map         = google_compute_url_map.app.id
  certificate_map = "//certificatemanager.googleapis.com/\${google_certificate_manager_certificate_map.app.id}"
}

resource "google_compute_global_address" "alb" {
  name = ${hclString(`ip-${name}`)}
}

resource "google_compute_global_forwarding_rule" "https" {
  name                  = ${hclString(`fr-${name}`)}
  ip_protocol           = "TCP"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  port_range            = "443"
  target                = google_compute_target_https_proxy.app.id
  ip_address            = google_compute_global_address.alb.id
}
`;
}

function renderOutputsTf(ctx: RenderGcpHclContext): string {
  const albActive = wantsActiveAlb(ctx);
  const acmeOutput = albActive
    ? `
output "alb_ip" {
  description = "Global External ALB static IPv4 address for the custom domain A record."
  value       = google_compute_global_address.alb.address
}

output "acme_validation_records" {
  description = "Certificate Manager DNS-01 CNAME records (must be written DNS-only / proxied = false on Cloudflare)."
  value = [
    {
      name  = google_certificate_manager_dns_authorization.app.dns_resource_record[0].name
      value = google_certificate_manager_dns_authorization.app.dns_resource_record[0].data
    }
  ]
}
`
    : `
output "acme_validation_records" {
  description = "Certificate Manager DNS-01 CNAME records (empty when Global External ALB is not enabled)."
  value       = []
}
`;

  const filesOutput =
    ctx.target.components.storage === undefined
      ? ""
      : `
output "files" {
  value = {
    bucket = google_storage_bucket.app.name
    ${ctx.fileRules?.yours === true ? "own_rules = true" : "since  = terraform_data.files_since.output"}
  }
}

${
  ctx.fileRules?.yours === true
    ? `output "files_rules" {
  value = "yours"
}${
        ctx.fileRules.days === undefined
          ? ""
          : `

# After how many days OpsCrew's own rule beside it deletes an old version, by which OpsCrew knows it.
output "files_rule_days" {
  value = ${ctx.fileRules.days}
}`
      }`
    : `output "files_kept_days" {
  value = ${gcpFilesKeptDays(ctx.target)}
}`
}
`;

  return `output "wif_provider" {
  value = google_iam_workload_identity_pool_provider.github.name
}

output "deploy_service_account" {
  value = google_service_account.deploy.email
}

output "artifact_registry_repository" {
  value = "\${var.region}-docker.pkg.dev/\${var.project_id}/\${google_artifact_registry_repository.app.repository_id}"
}

output "app_endpoint" {
  value = local.app_endpoint
}
${acmeOutput}${gcpAppServiceOutputs(ctx.target)}${filesOutput}${fileKeyOutputs(ctx.target)}`;
}

/** A name a shell and Cloud Run take for an environment variable. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The app's plain environment variables (the contract's `appEnv`), checked: names a shell takes,
 * none of the app's secrets (a secret never goes in as a plain value), single-line values, and
 * only on Cloud Run, whose container takes them. Sorted by name, so the HCL is stable.
 */
export function checkedGcpAppEnv(
  ctx: Pick<RenderGcpHclContext, "target" | "appEnv" | "secretNames">,
): [name: string, value: string][] {
  const entries = Object.entries(ctx.appEnv ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return [];
  if (ctx.target.compute !== "cloud-run") {
    throw new GcpProviderError(
      "INVALID_INPUT",
      `OpsCrew passes plain environment variables (${entries.map(([n]) => n).join(", ")}) to the app only on Cloud Run, not on ${ctx.target.compute}. Move the app to Cloud Run (--set compute=cloud-run) and run opscrew design again.`,
    );
  }
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) {
      throw new GcpProviderError(
        "INVALID_INPUT",
        `The environment variable name "${name}" can't name a variable: use letters, digits and underscores, not starting with a digit. Fix app.env in opscrew/plan.yaml and try again.`,
      );
    }
    if (ctx.secretNames?.includes(name) === true) {
      throw new GcpProviderError(
        "INVALID_INPUT",
        `${name} is one of the app's secrets, so it can't also go in as a plain environment variable, where its value would be in the infrastructure files. Run opscrew design again, which keeps secrets apart.`,
      );
    }
    if (/[\r\n\0]/.test(value)) {
      throw new GcpProviderError(
        "INVALID_INPUT",
        `The value of ${name} must be a single line. Fix it in opscrew/plan.yaml and try again.`,
      );
    }
  }
  return entries;
}

export function renderGcpHcl(ctx: RenderGcpHclContext): readonly ManagedCloudRenderedFile[] {
  checkedGcpAppEnv(ctx);
  requireGcpAppServices(ctx.target);
  const files: ManagedCloudRenderedFile[] = [
    { path: "versions.tf", content: renderVersionsTf(), kind: "iac" },
    { path: "variables.tf", content: renderVariablesTf(ctx), kind: "iac" },
    { path: "network.tf", content: renderNetworkTf(ctx), kind: "iac" },
    { path: "iam.tf", content: renderIamTf(ctx), kind: "iac" },
    { path: "compute.tf", content: renderComputeTf(ctx), kind: "iac" },
  ];

  const secrets = renderSecretsTf(ctx);
  if (secrets !== undefined) files.push({ path: "secrets.tf", content: secrets, kind: "iac" });

  const earlier = renderEarlierTf(ctx);
  if (earlier !== undefined) files.push({ path: "earlier.tf", content: earlier, kind: "iac" });

  const db = renderDatabaseTf(ctx);
  if (db !== undefined) files.push({ path: "database.tf", content: db, kind: "iac" });
  files.push(...renderDataTask(ctx), ...renderRelease(ctx));
  if (ctx.target.compute === "cloud-run") files.push(...renderProcesses(ctx, ctx));

  const cache = renderCacheTf(ctx);
  if (cache !== undefined) files.push({ path: "cache.tf", content: cache, kind: "iac" });

  const storage = renderStorageTf(ctx);
  if (storage !== undefined) files.push({ path: "storage.tf", content: storage, kind: "iac" });

  const edge = renderEdgeTf(ctx);
  if (edge !== undefined) files.push({ path: "edge.tf", content: edge, kind: "iac" });

  files.push({ path: "outputs.tf", content: renderOutputsTf(ctx), kind: "iac" });
  return files;
}
