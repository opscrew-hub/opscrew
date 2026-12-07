import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { ProxmoxClient } from "./client";

/** Default Proxmox VE resource pool OpsCrew confines its VMs to. */
export const DEFAULT_PROXMOX_POOL = "opscrew";
/** Default prepared Ubuntu 24.04 cloud-init template name. */
export const DEFAULT_PROXMOX_IMAGE = "opscrew-ubuntu-2404";

/** Minimal privileges required on `/pool/<pool>` (plus `VM.GuestAgent.Unrestricted` for DHCP). */
export const POOL_PRIVILEGES = [
  "VM.Allocate",
  "VM.Audit",
  "VM.Config.CPU",
  "VM.Config.Memory",
  "VM.Config.Disk",
  "VM.Config.Network",
  "VM.Config.Cloudinit",
  "VM.Config.Options",
  "VM.PowerMgmt",
  "VM.Snapshot",
  "VM.Snapshot.Rollback",
  "Pool.Audit",
] as const;

export const DHCP_POOL_PRIVILEGE = "VM.GuestAgent.Unrestricted";
export const TEMPLATE_PRIVILEGES = ["VM.Clone", "VM.Audit"] as const;
export const STORAGE_PRIVILEGES = ["Datastore.AllocateSpace", "Datastore.Audit"] as const;
export const BRIDGE_PRIVILEGES = ["SDN.Use"] as const;
export const NODE_PRIVILEGES = ["Sys.Audit"] as const;

/** All privileges included in the least-privilege `OpsCrew` role (never `Sys.Modify` or `Pool.Allocate`). */
export const OPSCREW_ROLE_PRIVILEGES = [
  ...POOL_PRIVILEGES,
  DHCP_POOL_PRIVILEGE,
  "VM.Clone",
  ...STORAGE_PRIVILEGES,
  ...BRIDGE_PRIVILEGES,
  "SDN.Audit",
  ...NODE_PRIVILEGES,
] as const;

export interface ProxmoxPreflightOptions {
  /** Resource pool name (default `"opscrew"`). */
  pool?: string;
  /** Prepared cloud-init template VM name (default `"opscrew-ubuntu-2404"`). */
  image?: string;
  /** True when DHCP addressing is requested (requires QEMU guest agent in the template). */
  dhcp?: boolean;
  /** Target VM sizing to check node free memory (warning) and minimum disk size (error). */
  requestedSize?: { memoryGb: number; diskGb: number };
}

export interface ProxmoxPreflightIssue {
  check: "version" | "pool" | "template" | "privileges" | "disk" | "memory";
  severity: "error" | "warning";
  message: string;
  nextStep: string;
}

export interface ProxmoxPreflightResult {
  ok: boolean;
  version?: string;
  node?: string;
  templateVmId?: number;
  templateStorage?: string;
  templateBridge?: string;
  templateDiskGb?: number;
  datacenterFirewallEnabled?: boolean;
  freeMemoryGb?: number;
  issues: ProxmoxPreflightIssue[];
  warnings: ProxmoxPreflightIssue[];
}

const VersionSchema = z.object({
  version: z.string().min(1),
  release: z.string().optional(),
});

const ClusterVmResourceSchema = z.object({
  vmid: z.number().int().positive(),
  name: z.string().optional(),
  node: z.string().min(1),
  type: z.string(),
  template: z.union([z.number(), z.boolean()]).optional(),
  tags: z.string().optional(),
});

const VmConfigSchema = z.record(z.string(), z.unknown());

const PermissionsSchema = z.record(z.string(), z.record(z.string(), z.number()));

const ClusterFirewallOptionsSchema = z.object({
  enable: z.union([z.number(), z.boolean()]).optional(),
});

const NodeStatusSchema = z.object({
  memory: z
    .object({
      total: z.number().nonnegative(),
      used: z.number().nonnegative(),
      free: z.number().nonnegative(),
    })
    .optional(),
});

const PoolSchema = z.object({
  poolid: z.string().optional(),
});

const BYTES_PER_GIB = 1024 ** 3;

/** Parses the major version number from a Proxmox VE version string such as `"8.4.1"` or `"9.0-1"`. */
function parseMajorVersion(version: string): number | undefined {
  const match = /^(\d+)(?:\.|-|$)/.exec(version.trim());
  return match?.[1] === undefined ? undefined : Number.parseInt(match[1], 10);
}

/** True when a Proxmox VM config value enables the QEMU guest agent (`1`, `"1"`, `"enabled=1,..."`). */
function isGuestAgentEnabled(raw: unknown): boolean {
  if (raw === 1 || raw === true) return true;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed === "1") return true;
  for (const part of trimmed.split(",")) {
    const [k, v] = part.split("=").map((s) => s.trim());
    if (k === "enabled" && v === "1") return true;
    if (v === undefined && k === "1") return true;
  }
  return false;
}

/** True when any disk/drive entry in the VM config is a Proxmox cloud-init drive. */
function hasCloudInitDrive(config: Record<string, unknown>): boolean {
  for (const [key, val] of Object.entries(config)) {
    if (!/^(ide|scsi|sata|virtio)\d+$/.test(key)) continue;
    if (typeof val === "string" && val.toLowerCase().includes("cloudinit")) return true;
  }
  return false;
}

/** Extracts storage name and disk size in GiB from the primary disk (`scsi0`, `virtio0`, `sata0`, `ide0`). */
function parsePrimaryDisk(config: Record<string, unknown>): { storage?: string; diskGb?: number } {
  for (const key of ["scsi0", "virtio0", "sata0", "ide0"]) {
    const val = config[key];
    if (typeof val !== "string" || val.toLowerCase().includes("cloudinit")) continue;
    const colon = val.indexOf(":");
    const storage = colon > 0 ? val.slice(0, colon).trim() : undefined;
    let diskGb: number | undefined;
    const sizeMatch = /(?:^|,)size=(\d+(?:\.\d+)?)([KMGT])?/i.exec(val);
    if (sizeMatch?.[1] !== undefined) {
      const amount = Number.parseFloat(sizeMatch[1]);
      const unit = (sizeMatch[2] ?? "G").toUpperCase();
      if (unit === "T") diskGb = Math.ceil(amount * 1024);
      else if (unit === "G") diskGb = Math.ceil(amount);
      else if (unit === "M") diskGb = Math.ceil(amount / 1024);
      else if (unit === "K") diskGb = Math.ceil(amount / (1024 * 1024));
    }
    return { storage, diskGb };
  }
  return {};
}

/** Extracts the bridge name from `net0` (e.g. `virtio=...,bridge=vmbr0`). */
function parsePrimaryBridge(config: Record<string, unknown>): string | undefined {
  const net0 = config.net0;
  if (typeof net0 !== "string") return undefined;
  const match = /(?:^|,)bridge=([^,\s]+)/.exec(net0);
  return match?.[1]?.trim();
}

/** Returns ancestor paths from most specific to root (e.g. `/sdn/zones/localnetwork/vmbr0` → `...` → `/`). */
function ancestorPaths(path: string): string[] {
  const clean = path.replace(/\/+$/, "") || "/";
  const parts = clean.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = parts.length; i >= 1; i -= 1) {
    out.push(`/${parts.slice(0, i).join("/")}`);
  }
  out.push("/");
  return out;
}

/** Checks whether `permissions` grants `priv` at `path` or any ancestor path. */
function hasPrivilege(
  permissions: Record<string, Record<string, number>>,
  path: string,
  priv: string,
): boolean {
  for (const candidate of ancestorPaths(path)) {
    const map = permissions[candidate];
    if (map !== undefined && map[priv] === 1) return true;
  }
  return false;
}

/** Formats a `pveum` ACL fix hint naming the missing privileges and target path. */
function pveumFixCommand(path: string, missing: readonly string[]): string {
  const rolePrivs = OPSCREW_ROLE_PRIVILEGES.join(" ");
  return `Ensure the OpsCrew role includes ${missing.join(", ")} (\`pveum role modify OpsCrew -privs "${rolePrivs}"\`) and grant it on ${path}: \`pveum aclmod ${path} -user opscrew@pve -role OpsCrew\`.`;
}

/**
 * Runs the read-only Proxmox VE preflight checks (074 design 3, FR-7405, FR-7406):
 * 1. Version (8.x or 9.x; refuses 7.x).
 * 2. Pool (`opscrew` exists).
 * 3. Template (exactly one VM named `image`, marked as template, with a cloud-init drive, and with
 *    QEMU guest agent enabled when `dhcp` is true).
 * 4. Effective token privileges on `/pool/<pool>`, `/vms/<template>`, `/storage/<storage>`,
 *    `/sdn/zones/localnetwork/<bridge>`, and `/nodes/<node>`.
 * 5. Datacenter firewall state (reported on or off, never modified).
 * 6. Node free memory (warning when below requested size) and template disk size (error when
 *    requested disk is smaller than template disk).
 */
export async function runProxmoxPreflight(
  client: ProxmoxClient,
  options: ProxmoxPreflightOptions = {},
): Promise<ProxmoxPreflightResult> {
  const pool = options.pool ?? DEFAULT_PROXMOX_POOL;
  const image = options.image ?? DEFAULT_PROXMOX_IMAGE;
  const dhcp = options.dhcp === true;

  const issues: ProxmoxPreflightIssue[] = [];
  const warnings: ProxmoxPreflightIssue[] = [];

  // 1. Proxmox VE version (8.x or 9.x only).
  const ver = await client.get("/version", VersionSchema, "read Proxmox VE version");
  const major = parseMajorVersion(ver.version);
  if (major === undefined || major < 8 || major > 9) {
    issues.push({
      check: "version",
      severity: "error",
      message: `Proxmox VE ${ver.version} is not supported (requires Proxmox VE 8.x or 9.x).`,
      nextStep:
        "Upgrade your Proxmox VE host to 8.x or 9.x (the bpg/proxmox provider does not support 7.x).",
    });
  }

  // 2. Resource pool exists.
  try {
    await client.get(`/pools/${encodeURIComponent(pool)}`, PoolSchema, `check pool "${pool}"`);
  } catch (err) {
    if (err instanceof OpsCrewError && err.code === "CREDENTIALS_INVALID") {
      issues.push({
        check: "privileges",
        severity: "error",
        message: err.message,
        nextStep: pveumFixCommand(`/pool/${pool}`, ["Pool.Audit"]),
      });
    } else {
      issues.push({
        check: "pool",
        severity: "error",
        message: `Proxmox VE resource pool "${pool}" was not found.`,
        nextStep: `Create the pool once on your Proxmox VE node: \`pveum pool add ${pool}\` and grant the OpsCrew role on \`/pool/${pool}\`.`,
      });
    }
  }

  // 3. Locate the prepared cloud-init template.
  const resources = await client.get(
    "/cluster/resources",
    z.array(ClusterVmResourceSchema),
    "list Proxmox VE VMs and templates",
    { type: "vm" },
  );
  const matches = resources.filter((r) => r.type === "qemu" && r.name === image);

  let node: string | undefined;
  let templateVmId: number | undefined;
  let templateStorage: string | undefined;
  let templateBridge: string | undefined;
  let templateDiskGb: number | undefined;

  if (matches.length === 0) {
    issues.push({
      check: "template",
      severity: "error",
      message: `Template VM "${image}" was not found on any Proxmox VE node.`,
      nextStep: `Create the Ubuntu 24.04 cloud-init template once (see docs/guide/proxmox.md), ending with \`qm set 9000 --tags opscrew-template && qm template 9000\`.`,
    });
  } else if (matches.length > 1) {
    const list = matches.map((m) => `VM ${m.vmid} on ${m.node}`).join(", ");
    issues.push({
      check: "template",
      severity: "error",
      message: `Found ${matches.length} VMs named "${image}" (${list}); expected exactly one template.`,
      nextStep: `Rename or remove the duplicate VM so only one template is named "${image}".`,
    });
  } else {
    const match = matches[0];
    if (match === undefined) {
      throw new OpsCrewError("PROVIDER_ERROR", `Template VM "${image}" could not be read.`);
    }
    node = match.node;
    templateVmId = match.vmid;

    const config = await client.get(
      `/nodes/${encodeURIComponent(node)}/qemu/${templateVmId}/config`,
      VmConfigSchema,
      `read configuration of template VM ${templateVmId}`,
    );

    const isTemplate =
      match.template === 1 ||
      match.template === true ||
      config.template === 1 ||
      config.template === true;
    if (!isTemplate) {
      issues.push({
        check: "template",
        severity: "error",
        message: `VM ${templateVmId} ("${image}" on ${node}) is not converted to a Proxmox template.`,
        nextStep: `Convert it on ${node} with \`qm template ${templateVmId}\`.`,
      });
    }

    if (!hasCloudInitDrive(config)) {
      issues.push({
        check: "template",
        severity: "error",
        message: `Template VM ${templateVmId} ("${image}") has no cloud-init drive.`,
        nextStep: `Attach a cloud-init drive before converting to a template: \`qm set ${templateVmId} --ide2 local-lvm:cloudinit\`.`,
      });
    }

    if (dhcp && !isGuestAgentEnabled(config.agent)) {
      issues.push({
        check: "template",
        severity: "error",
        message: `Template VM ${templateVmId} ("${image}") does not have the QEMU guest agent enabled, which DHCP requires to report the VM's IP address.`,
        nextStep: `Install qemu-guest-agent in the template and enable it with \`qm set ${templateVmId} --agent enabled=1\`, or use a static IPv4 address instead.`,
      });
    }

    const disk = parsePrimaryDisk(config);
    templateStorage = disk.storage;
    templateDiskGb = disk.diskGb;
    templateBridge = parsePrimaryBridge(config);

    if (
      options.requestedSize !== undefined &&
      templateDiskGb !== undefined &&
      options.requestedSize.diskGb < templateDiskGb
    ) {
      issues.push({
        check: "disk",
        severity: "error",
        message: `Requested disk size (${options.requestedSize.diskGb} GiB) is smaller than template "${image}"'s disk (${templateDiskGb} GiB).`,
        nextStep: `Choose a server size with at least ${templateDiskGb} GiB of disk (for example c2-m4-d${Math.max(40, templateDiskGb)}); disks can only grow.`,
      });
    }
  }

  // 4. Effective token privileges.
  const permissions = await client.get(
    "/access/permissions",
    PermissionsSchema,
    "read effective API token privileges",
  );
  const poolPrivs: string[] = [...POOL_PRIVILEGES, ...(dhcp ? [DHCP_POOL_PRIVILEGE] : [])];
  const permissionChecks: Array<{ path: string; required: readonly string[] }> = [
    { path: `/pool/${pool}`, required: poolPrivs },
    ...(templateVmId === undefined
      ? []
      : [{ path: `/vms/${templateVmId}`, required: TEMPLATE_PRIVILEGES }]),
    ...(templateStorage === undefined
      ? []
      : [{ path: `/storage/${templateStorage}`, required: STORAGE_PRIVILEGES }]),
    ...(templateBridge === undefined
      ? []
      : [{ path: `/sdn/zones/localnetwork/${templateBridge}`, required: BRIDGE_PRIVILEGES }]),
    ...(node === undefined ? [] : [{ path: `/nodes/${node}`, required: NODE_PRIVILEGES }]),
  ];
  for (const check of permissionChecks) {
    const missing = check.required.filter((priv) => !hasPrivilege(permissions, check.path, priv));
    if (missing.length > 0) {
      issues.push({
        check: "privileges",
        severity: "error",
        message: `API token is missing ${missing.join(", ")} on ${check.path}.`,
        nextStep: pveumFixCommand(check.path, missing),
      });
    }
  }

  // 5. Datacenter firewall state (read-only; reported for Decision 6).
  let datacenterFirewallEnabled: boolean | undefined;
  try {
    const fw = await client.get(
      "/cluster/firewall/options",
      ClusterFirewallOptionsSchema,
      "read Proxmox VE datacenter firewall state",
    );
    datacenterFirewallEnabled = fw.enable === 1 || fw.enable === true;
  } catch {
    // If unreadable, report as undefined rather than blocking unrelated checks.
  }

  // 6. Node free memory room (warning only).
  let freeMemoryGb: number | undefined;
  if (node !== undefined) {
    try {
      const status = await client.get(
        `/nodes/${encodeURIComponent(node)}/status`,
        NodeStatusSchema,
        `read memory status of node "${node}"`,
      );
      if (status.memory !== undefined) {
        freeMemoryGb = Math.floor((status.memory.free / BYTES_PER_GIB) * 10) / 10;
        if (
          options.requestedSize !== undefined &&
          status.memory.free < options.requestedSize.memoryGb * BYTES_PER_GIB
        ) {
          warnings.push({
            check: "memory",
            severity: "warning",
            message: `Node "${node}" currently has about ${freeMemoryGb} GiB of free memory, less than the requested ${options.requestedSize.memoryGb} GiB.`,
            nextStep: `Pick a smaller VM size or free memory on node "${node}" before provisioning.`,
          });
        }
      }
    } catch {
      // Missing Sys.Audit is already reported in step 4.
    }
  }

  return {
    ok: issues.length === 0,
    version: ver.version,
    node,
    templateVmId,
    templateStorage,
    templateBridge,
    templateDiskGb,
    datacenterFirewallEnabled,
    freeMemoryGb,
    issues,
    warnings,
  };
}
