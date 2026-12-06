/**
 * On-demand autoscaling cloud pool OpenTofu root and static WireGuard mesh addressing
 * (Feature 058 Wave B, ADR 0042 Amendment — Version 2 on-demand cloud pool, #194).
 *
 * Renders a self-contained vendored OpenTofu root installed on `app` at
 * `/srv/apps/<app>/.controllers/pool/`:
 * - OpenTofu `>= 1.7.0` with enforced native PBKDF2 + AES-GCM state encryption (`var.state_passphrase`),
 *   using a dedicated pool-only passphrase that never shares the main root's passphrase (Principle III).
 * - Provider-agnostic configuration driven strictly by `@opscrew/providers` (`cloudProvider(id)`),
 *   verifying `declaration.json` declares `controllerToken` (hourly billing, no setup fee, immediate delete).
 * - Static WireGuard peer addressing (`10.88.0.50+`) so newly created pool servers join the private
 *   mesh with pre-assigned static keys without mutating any other server's WireGuard config.
 * - Zero secrets in rendered files; pool token, state passphrase, and WireGuard private keys reach
 *   OpenTofu strictly via environment variables / stdin at apply time.
 */
import { CLOUD_PROVIDER_DECLARATIONS, type CloudProviderId } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { cloudProvider } from "@opscrew/providers";
import type { RenderedFile } from "../types";

/** First host octet reserved for on-demand pool static WireGuard peers (`10.88.0.50`..`10.88.0.249`). */
export const POOL_WG_FIRST_OCTET = 50;

/** One pre-assigned static WireGuard peer slot for an on-demand pool copy. */
export interface PoolStaticMeshPeer {
  /** Copy name from `scaling.autoscale.statelessCopies` (e.g. `web-2`). */
  copy: string;
  /** Cloud server name at the provider (`<app>-<copy>`). */
  serverName: string;
  /** Deterministic WireGuard private IPv4 (`10.88.0.<50 + index>`). */
  wgIp: string;
}

/**
 * Computes deterministic static WireGuard mesh addresses for every slot in `statelessCopies`
 * (ADR 0042 D3 v2). Slots are sorted by input order so removing or scaling never renumbers peers
 * already registered on `app`.
 */
export function poolStaticMeshPeers(
  app: string,
  statelessCopies: readonly string[],
  subnetPrefix = "10.88.0",
): PoolStaticMeshPeer[] {
  if (statelessCopies.length > 200) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `On-demand pool supports at most 200 static WireGuard peer slots (got ${statelessCopies.length}).`,
    );
  }
  const seen = new Set<string>();
  return statelessCopies.map((copy, index) => {
    if (!/^[a-z][a-z0-9-]{0,14}$/.test(copy)) {
      throw new OpsCrewError("INVALID_INPUT", `Invalid pool copy name "${copy}".`);
    }
    if (seen.has(copy)) {
      throw new OpsCrewError("INVALID_INPUT", `Duplicate pool copy name "${copy}".`);
    }
    seen.add(copy);
    return {
      copy,
      serverName: `${app}-${copy}`,
      wgIp: `${subnetPrefix}.${POOL_WG_FIRST_OCTET + index}`,
    };
  });
}

export interface PoolInfraRootInput {
  /** App name (`plan.app.name`). */
  app: string;
  /** Environment name (`prod`, `staging`, ...). */
  environment: string;
  /** Cloud provider id (must declare `controllerToken` in `declaration.json`). */
  provider: CloudProviderId;
  /** Default server location at the provider (e.g. `nbg1`). */
  location: string;
  /** Default server type at the provider (e.g. `cpx22`). */
  serverType: string;
  /** OS image (defaults to the provider's `offering.defaultImage`). */
  image?: string;
  /** Copy names in `scaling.autoscale.statelessCopies`. */
  statelessCopies: readonly string[];
  /** Primary `app` server's WireGuard IPv4 (`10.88.0.1`). */
  primaryWgIp: string;
  /** WireGuard UDP listen port (default `51820`). */
  wgPort?: number;
  /** Copy proxy port on each pool server (`18090`). */
  copyProxyPort?: number;
}

function hclString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Renders the vendored OpenTofu pool root installed on `app` at `/srv/apps/<app>/.controllers/pool/`.
 * Every file path is relative to the pool root (e.g. `versions.tf`, `variables.tf`, `main.tf`,
 * `outputs.tf`, `cloud-init.yaml.tftpl`).
 */
export function renderPoolInfraRoot(input: PoolInfraRootInput): RenderedFile[] {
  const decl = CLOUD_PROVIDER_DECLARATIONS.find((p) => p.id === input.provider);
  if (decl?.controllerToken === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Provider "${input.provider}" does not declare a controllerToken capability for on-demand autoscaling pools (ADR 0042 D5).`,
    );
  }
  const def = cloudProvider(input.provider);
  const peers = poolStaticMeshPeers(input.app, input.statelessCopies);
  const image = input.image ?? def.offering.defaultImage;
  const wgPort = input.wgPort ?? 51820;
  const copyProxyPort = input.copyProxyPort ?? 18090;
  const req = def.terraform.provider;

  const versionsTf = `# Managed by OpsCrew: on-demand autoscaling pool root for ${input.app} (${input.environment}).
# ADR 0042 Amendment (Version 2) — OpenTofu native state encryption enforced (Principle III).
terraform {
  required_version = ">= 1.7.0"

  required_providers {
    ${req.name} = {
      source  = ${hclString(req.source)}
      version = ${hclString(req.version)}
    }
  }

  encryption {
    key_provider "pbkdf2" "pool" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "pool" {
      keys = key_provider.pbkdf2.pool
    }
    state {
      method   = method.aes_gcm.pool
      enforced = true
    }
  }
}

# ${def.terraform.credentialsComment}
provider ${hclString(req.name)} {}
`;

  const variablesTf = `# Managed by OpsCrew: variables for the on-demand autoscaling pool root (${input.app}).
variable "state_passphrase" {
  type        = string
  sensitive   = true
  description = "Dedicated pool OpenTofu state encryption passphrase (never shared with the main root)."
}

variable "active_copies" {
  type        = set(string)
  default     = []
  description = "Subset of approved statelessCopies currently provisioned by the autoscaler."

  validation {
    condition = alltrue([
      for c in var.active_copies : contains(${JSON.stringify(peers.map((p) => p.copy))}, c)
    ])
    error_message = "active_copies may only contain copy names approved in the autoscaling recipe."
  }
}

variable "location" {
  type        = string
  default     = ${hclString(input.location)}
  description = ${hclString(def.terraform.descriptions.location)}
}

variable "server_type" {
  type        = string
  default     = ${hclString(input.serverType)}
  description = ${hclString(def.terraform.descriptions.serverType)}
}

variable "image" {
  type        = string
  default     = ${hclString(image)}
  description = "Base Linux image for pool servers."
}

variable "copy_control_public_key" {
  type        = string
  description = "Public SSH key restricted to /usr/local/sbin/opscrew-copy-control on pool copies."
}

variable "primary_wg_public_key" {
  type        = string
  description = "WireGuard public key of the primary app server."
}

variable "primary_wg_endpoint" {
  type        = string
  description = "WireGuard endpoint (<public_ipv4>:${wgPort}) of the primary app server."
}

variable "pool_wg_keys" {
  type = map(object({
    ip          = string
    private_key = string
  }))
  sensitive   = true
  description = "Pre-assigned static WireGuard private keys and private IPs per pool copy slot."
}
`;

  const cloudInit = `#cloud-config
# Managed by OpsCrew: first-boot setup for on-demand autoscaling pool copy (\${app}-\${copy}).
package_update: true
packages:
  - docker.io
  - docker-compose-v2
  - wireguard-tools
  - curl
  - ca-certificates

users:
  - name: deploy
    groups: [docker]
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - restrict,command="/usr/local/sbin/opscrew-copy-control \${app}" \${copy_control_public_key}

write_files:
  - path: /etc/wireguard/wg0.conf
    permissions: "0600"
    owner: root:root
    content: |
      [Interface]
      Address = \${wg_ip}/24
      ListenPort = ${wgPort}
      PrivateKey = \${wg_private_key}

      [Peer]
      PublicKey = \${primary_wg_public_key}
      Endpoint = \${primary_wg_endpoint}
      AllowedIPs = ${input.primaryWgIp}/32
      PersistentKeepalive = 25

runcmd:
  - install -d -m 0750 -o deploy -g deploy /srv/apps/\${app} /srv/apps/\${app}/.controllers
  - systemctl enable --now docker
  - systemctl enable --now wg-quick@wg0
  - |
    if command -v ufw >/dev/null 2>&1; then
      ufw default deny incoming
      ufw default allow outgoing
      ufw allow in on wg0 to any port 22 proto tcp
      ufw allow in on wg0 to any port ${copyProxyPort} proto tcp
      ufw allow ${wgPort}/udp
      ufw --force enable
    fi
`;

  const slotMapEntries = peers
    .map(
      (p) =>
        `    ${hclString(p.copy)} = { server_name = ${hclString(p.serverName)}, wg_ip = ${hclString(p.wgIp)} }`,
    )
    .join("\n");

  const poolResources = def.terraform.poolResourcesHcl?.({
    app: input.app,
    environment: input.environment,
    wgPort,
  });
  if (poolResources === undefined) {
    throw new OpsCrewError(
      "INTERNAL",
      `Provider "${input.provider}" declares controllerToken but provides no terraform.poolResourcesHcl.`,
    );
  }

  const mainTf = `# Managed by OpsCrew: on-demand cloud pool resources for ${input.app} (${input.environment}).
# All pool resources carry managed-by=opscrew and opscrew-pool=${input.app} for probeControllerToken isolation.
locals {
  pool_labels = {
    "managed-by"   = "opscrew"
    "opscrew-pool" = ${hclString(input.app)}
    "app"          = ${hclString(input.app)}
    "environment"  = ${hclString(input.environment)}
  }
  pool_slots = {
${slotMapEntries}
  }
}

${poolResources}
`;

  const outputsTf = `# Managed by OpsCrew: outputs for the on-demand autoscaling pool (${input.app}).
output "pool_servers" {
  value = {
    for copy, srv in ${def.terraform.serverResourceType}.copy : copy => {
      id    = tostring(srv.id)
      name  = srv.name
      ipv4  = srv.ipv4_address
      wg_ip = local.pool_slots[copy].wg_ip
    }
  }
}
`;

  return [
    { path: "versions.tf", content: versionsTf, kind: "infra" },
    { path: "variables.tf", content: variablesTf, kind: "infra" },
    { path: "main.tf", content: mainTf, kind: "infra" },
    { path: "outputs.tf", content: outputsTf, kind: "infra" },
    { path: "cloud-init.yaml.tftpl", content: cloudInit, kind: "infra" },
  ];
}
