import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import {
  BRIDGE_PRIVILEGES,
  DHCP_POOL_PRIVILEGE,
  hasTag,
  isTemplate,
  listQemuVms,
  NODE_PRIVILEGES,
  OPSCREW_ROLE_PRIVILEGES,
  POOL_PRIVILEGES,
  type ProxmoxClient,
  STORAGE_PRIVILEGES,
  TEMPLATE_PRIVILEGES,
  VmConfigSchema,
} from "./client";
import { isDatacenterFirewallEnabled, PROXMOX_DATACENTER_FIREWALL_COMMAND } from "./firewalls";

/** Default Proxmox VE resource pool OpsCrew confines its VMs to. */
export const DEFAULT_PROXMOX_POOL = "opscrew";
/** Default prepared Ubuntu 24.04 cloud-init template name. */
export const DEFAULT_PROXMOX_IMAGE = "opscrew-ubuntu-2404";
/** The tag that marks the prepared template; the module selects the template by it too. */
export const PROXMOX_TEMPLATE_TAG = "opscrew-template";

/**
 * The grant that lets the token read the datacenter firewall's state (`Sys.Audit` on `/`), which
 * the OpsCrew role on the pool doesn't give. Without propagation it covers `/` alone.
 */
export const PROXMOX_FIREWALL_READ_GRANT =
  "pveum aclmod / -user opscrew@pve -role PVEAuditor -propagate 0";

/**
 * The preflight's note when the datacenter firewall is off: what OpsCrew will do, before any apply
 * (the firewall sync's own note says what it did).
 */
const PREFLIGHT_FIREWALL_OFF_MESSAGE = `Proxmox VE's datacenter firewall is off, so OpsCrew will leave the VM's Proxmox firewall untouched and rely on the server's own firewall from OpsCrew's host plan. To enable the hypervisor firewall yourself, run \`${PROXMOX_DATACENTER_FIREWALL_COMMAND}\`.`;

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
  check: "version" | "pool" | "template" | "privileges" | "disk" | "memory" | "firewall";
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

/** `GET /access/permissions?path=<path>`: the privileges in effect there, each with its propagate flag. */
const PermissionsSchema = z.record(z.string(), z.record(z.string(), z.number()));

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

/**
 * The privileges in effect for the token at `path`. Proxmox works them out itself (grants on the
 * path and its parents with propagation, the VM's pool, and a grant without propagation on the
 * path itself), so a privilege counts when its key is there, whatever its propagate flag.
 */
async function privilegesAt(client: ProxmoxClient, path: string): Promise<Set<string>> {
  const answer = await client.get(
    "/access/permissions",
    PermissionsSchema,
    `read the API token's privileges on ${path}`,
    { path },
  );
  return new Set(Object.values(answer).flatMap((privileges) => Object.keys(privileges)));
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
 * 3. Template, found like the module finds it: exactly one VM named `image`, tagged
 *    `opscrew-template` and marked as a template, with a cloud-init drive, and with the QEMU guest
 *    agent enabled when `dhcp` is true.
 * 4. Effective token privileges on `/pool/<pool>`, `/vms/<template>`, `/storage/<storage>`,
 *    `/sdn/zones/localnetwork/<bridge>`, and `/nodes/<node>`.
 * 5. Datacenter firewall state (reported on or off, never modified; a token that can't read it is
 *    told the grant it needs).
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
    } else if (err instanceof OpsCrewError && /does not exist/i.test(err.message)) {
      issues.push({
        check: "pool",
        severity: "error",
        message: `Proxmox VE resource pool "${pool}" was not found.`,
        nextStep: `Create the pool once on your Proxmox VE node: \`pveum pool add ${pool}\` and grant the OpsCrew role on \`/pool/${pool}\`.`,
      });
    } else {
      throw err;
    }
  }

  // 3. Locate the prepared cloud-init template: by name, tag and template flag, as the module does.
  const named = (await listQemuVms(client, "list Proxmox VE VMs and templates")).filter(
    (r) => r.name === image,
  );
  const tagged = named.filter((r) => hasTag(r, PROXMOX_TEMPLATE_TAG));
  const matches = tagged.filter(isTemplate);
  const match = matches.length === 1 ? matches[0] : undefined;

  let node: string | undefined;
  let templateVmId: number | undefined;
  let templateStorage: string | undefined;
  let templateBridge: string | undefined;
  let templateDiskGb: number | undefined;

  if (match === undefined) {
    issues.push(templateNotFound(image, named, tagged, matches));
  } else {
    node = match.node;
    templateVmId = match.vmid;

    const config = await client.get(
      `/nodes/${encodeURIComponent(node)}/qemu/${templateVmId}/config`,
      VmConfigSchema,
      `read configuration of template VM ${templateVmId}`,
    );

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

  // 4. Effective token privileges, asked per path so Proxmox applies its own inheritance.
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
  const granted = await Promise.all(permissionChecks.map((c) => privilegesAt(client, c.path)));
  permissionChecks.forEach((check, i) => {
    const missing = check.required.filter((priv) => !granted[i]?.has(priv));
    if (missing.length > 0) {
      issues.push({
        check: "privileges",
        severity: "error",
        message: `API token is missing ${missing.join(", ")} on ${check.path}.`,
        nextStep: pveumFixCommand(check.path, missing),
      });
    }
  });

  // 5. Datacenter firewall state (read-only; reported for Decision 6). The firewall connector reads
  // it on every apply, so a token that can't is stopped here with the grant it needs.
  let datacenterFirewallEnabled: boolean | undefined;
  try {
    datacenterFirewallEnabled = await isDatacenterFirewallEnabled(client);
  } catch (err) {
    if (!(err instanceof OpsCrewError && err.code === "CREDENTIALS_INVALID")) throw err;
    issues.push({
      check: "privileges",
      severity: "error",
      message:
        "The API token can't read the Proxmox VE datacenter firewall's state: it lacks Sys.Audit on /.",
      nextStep: `Let it read the state (and nothing below /): \`${PROXMOX_FIREWALL_READ_GRANT}\`.`,
    });
  }
  if (datacenterFirewallEnabled === false) {
    warnings.push({
      check: "firewall",
      severity: "warning",
      message: PREFLIGHT_FIREWALL_OFF_MESSAGE,
      nextStep:
        "Nothing is required. Turning the datacenter firewall on changes the whole cluster, so read docs/guide/proxmox.md first.",
    });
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

/** Why no single template matched the name, the `opscrew-template` tag and the template flag. */
function templateNotFound(
  image: string,
  named: ReadonlyArray<{ vmid: number; node: string }>,
  tagged: ReadonlyArray<{ vmid: number; node: string }>,
  matches: ReadonlyArray<{ vmid: number; node: string }>,
): ProxmoxPreflightIssue {
  const list = (vms: ReadonlyArray<{ vmid: number; node: string }>) =>
    vms.map((m) => `VM ${m.vmid} on ${m.node}`).join(", ");
  if (matches.length > 1) {
    return {
      check: "template",
      severity: "error",
      message: `Found ${matches.length} templates named "${image}" and tagged ${PROXMOX_TEMPLATE_TAG} (${list(matches)}); expected exactly one.`,
      nextStep: `Rename the duplicates or remove their ${PROXMOX_TEMPLATE_TAG} tag so only one template matches.`,
    };
  }
  const [first] = tagged;
  if (first !== undefined) {
    return {
      check: "template",
      severity: "error",
      message: `VM ${first.vmid} ("${image}" on ${first.node}) is not converted to a Proxmox template.`,
      nextStep: `Convert it on ${first.node} with \`qm template ${first.vmid}\`.`,
    };
  }
  const [untagged] = named;
  if (untagged !== undefined) {
    return {
      check: "template",
      severity: "error",
      message: `${list(named)} is named "${image}" but not tagged ${PROXMOX_TEMPLATE_TAG}, so OpsCrew can't use it as the template.`,
      nextStep: `Tag it on ${untagged.node} with \`qm set ${untagged.vmid} --tags ${PROXMOX_TEMPLATE_TAG}\`.`,
    };
  }
  return {
    check: "template",
    severity: "error",
    message: `Template VM "${image}" was not found on any Proxmox VE node.`,
    nextStep: `Create the Ubuntu 24.04 cloud-init template once (see docs/guide/proxmox.md), ending with \`qm set 9000 --tags ${PROXMOX_TEMPLATE_TAG} && qm template 9000\`.`,
  };
}
