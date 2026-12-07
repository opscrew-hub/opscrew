import type {
  AppServer,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import type { ProxmoxClient } from "./client";

/** Prefix for every Proxmox VE VM snapshot created and managed by OpsCrew. */
export const OPSCREW_SNAPSHOT_PREFIX = "opscrew-";

/** Proxmox storage types with native VM disk snapshot support (chapter-pvesm.html). */
const NATIVE_SNAPSHOT_STORAGES = new Set(["lvmthin", "zfspool", "zfs", "rbd", "btrfs"]);
/** File-based Proxmox storage types that support VM snapshots only for qcow2 disk images. */
const FILE_SNAPSHOT_STORAGES = new Set(["dir", "nfs", "cifs", "glusterfs", "cephfs"]);

const SNAPSHOT_NAME_RE = /^opscrew-[A-Za-z0-9_-]{1,32}$/;

const ClusterVmSchema = z.object({
  vmid: z.number().int().positive(),
  name: z.string().optional(),
  node: z.string().min(1),
  type: z.string(),
  status: z.string().optional(),
  template: z.union([z.number(), z.boolean()]).optional(),
  tags: z.string().optional(),
});

const VmConfigSchema = z.record(z.string(), z.unknown());

const NodeStorageSchema = z.object({
  storage: z.string().min(1),
  type: z.string().min(1),
  content: z.string().optional(),
});

const ProxmoxSnapshotEntrySchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  snaptime: z.number().optional(),
  vmstate: z.number().optional(),
});

const UpidSchema = z.string().min(1);

/** Parses a positive integer Proxmox VMID from `serverId`. */
export function parseProxmoxVmId(serverId: string): number {
  const trimmed = serverId.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE VM ID "${serverId}": expected a positive integer VMID.`,
    );
  }
  const vmid = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(vmid) || vmid <= 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE VM ID "${serverId}": expected a positive integer VMID.`,
    );
  }
  return vmid;
}

/** Parses an OpsCrew Proxmox snapshot ID in the form `<vmid>:<snapname>`. */
export function parseProxmoxSnapshotId(snapshotId: string): { vmid: number; snapname: string } {
  const trimmed = snapshotId.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0 || colon === trimmed.length - 1) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Invalid Proxmox VE snapshot ID "${snapshotId}": expected "<vmid>:<snapname>".`,
    );
  }
  const vmid = parseProxmoxVmId(trimmed.slice(0, colon));
  const snapname = trimmed.slice(colon + 1);
  if (!SNAPSHOT_NAME_RE.test(snapname)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Refused Proxmox VE snapshot name "${snapname}": OpsCrew only manages snapshots named "${OPSCREW_SNAPSHOT_PREFIX}...".`,
    );
  }
  return { vmid, snapname };
}

/** Formats `opscrew-<yyyymmdd-hhmm>` in UTC for a snapshot name when `request.name` is not already one. */
function resolveSnapshotName(requestName: string, now: () => Date): string {
  const cleaned = requestName.trim().replace(/[^A-Za-z0-9_-]/g, "-");
  if (SNAPSHOT_NAME_RE.test(cleaned)) return cleaned;
  const d = now();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  return `${OPSCREW_SNAPSHOT_PREFIX}${stamp}`;
}

/** Splits Proxmox's semicolon/comma/space-separated tag string into lower-cased tag tokens. */
function parseTags(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === "") return new Set();
  return new Set(
    raw
      .split(/[;,\s]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** Resolves the Proxmox node hosting `vmid` by reading `/cluster/resources?type=vm`. */
export async function resolveVmNode(client: ProxmoxClient, vmid: number): Promise<string> {
  const resources = await client.get(
    "/cluster/resources",
    z.array(ClusterVmSchema),
    `locate Proxmox VE VM ${vmid}`,
    { type: "vm" },
  );
  const match = resources.find((r) => r.type === "qemu" && r.vmid === vmid);
  if (match === undefined) {
    throw new OpsCrewError("PROVIDER_ERROR", `Proxmox VE VM ${vmid} was not found on any node.`, {
      hint: "Verify the VM still exists in Proxmox VE before retrying.",
    });
  }
  return match.node;
}

/** Checks that every attached VM disk resides on storage supporting snapshots before calling the API. */
async function assertStorageSupportsSnapshots(
  client: ProxmoxClient,
  node: string,
  vmid: number,
): Promise<void> {
  const [config, storages] = await Promise.all([
    client.get(
      `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/config`,
      VmConfigSchema,
      `read disk configuration of VM ${vmid}`,
    ),
    client.get(
      `/nodes/${encodeURIComponent(node)}/storage`,
      z.array(NodeStorageSchema),
      `list storage definitions on node "${node}"`,
    ),
  ]);
  const storageTypes = new Map(storages.map((s) => [s.storage, s.type.toLowerCase()]));

  for (const [key, raw] of Object.entries(config)) {
    if (!/^(scsi|virtio|sata|ide)\d+$/.test(key)) continue;
    if (typeof raw !== "string") continue;
    const lower = raw.toLowerCase();
    if (lower.includes("cloudinit") || lower.includes("media=cdrom") || lower === "none") continue;

    const colon = raw.indexOf(":");
    if (colon <= 0) continue;
    const storageName = raw.slice(0, colon).trim();
    const volumeSpec =
      raw
        .slice(colon + 1)
        .split(",")[0]
        ?.trim()
        .toLowerCase() ?? "";
    const storageType = storageTypes.get(storageName);
    if (storageType === undefined) continue;

    if (NATIVE_SNAPSHOT_STORAGES.has(storageType)) continue;
    if (FILE_SNAPSHOT_STORAGES.has(storageType)) {
      if (volumeSpec.endsWith(".qcow2")) continue;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `VM ${vmid} disk "${key}" on file storage "${storageName}" (${storageType}) is not in qcow2 format, so Proxmox VE cannot snapshot it.`,
        {
          hint: "Move the disk to qcow2 or a snapshot-capable storage (lvmthin, zfspool, rbd), or use OpsCrew's encrypted off-server data snapshots instead.",
        },
      );
    }

    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Storage "${storageName}" (${storageType}) on node "${node}" does not support VM snapshots.`,
      {
        hint: "Use a snapshot-capable storage (such as lvmthin, zfspool, rbd, or qcow2 on dir/nfs) for VM snapshots, or rely on OpsCrew's encrypted off-server snapshots.",
      },
    );
  }
}

export interface ProxmoxServerApiOptions {
  now?: () => Date;
}

/**
 * Implements OpsCrew's {@link ServerSnapshotApi} for Proxmox VE (074 design 7, Decision 8).
 *
 * - Finds servers by tag `opscrew-app-<app>` across the cluster VM list.
 * - Takes disk-only (`vmstate: 0`) snapshots after checking storage capability, waits for the
 *   Proxmox UPID task, and uses `<vmid>:<snapname>` IDs.
 * - Rolls back in place (`rebuild`), deletes OpsCrew snapshots (`deleteSnapshot`), and uses
 *   graceful ACPI `shutdown` for `powerOff` (never hard `stop`).
 */
export function createProxmoxServerApi(
  client: ProxmoxClient,
  options: ProxmoxServerApiOptions = {},
): ServerSnapshotApi {
  const now = options.now ?? (() => new Date());

  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const targetTag = `opscrew-app-${app.trim().toLowerCase()}`;
      const resources = await client.get(
        "/cluster/resources",
        z.array(ClusterVmSchema),
        `list Proxmox VE VMs tagged ${targetTag}`,
        { type: "vm" },
      );
      return resources
        .filter(
          (r) =>
            r.type === "qemu" &&
            r.template !== 1 &&
            r.template !== true &&
            parseTags(r.tags).has(targetTag),
        )
        .map((r) => ({
          id: String(r.vmid),
          name: r.name ?? `vm-${r.vmid}`,
          status: r.status ?? "unknown",
        }));
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const vmid = parseProxmoxVmId(serverId);
      const node = await resolveVmNode(client, vmid);
      await assertStorageSupportsSnapshots(client, node, vmid);

      const snapname = resolveSnapshotName(request.name, now);
      const upid = await client.post(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/snapshot`,
        UpidSchema,
        `snapshot VM ${vmid}`,
        {
          snapname,
          description: request.description,
          vmstate: 0,
        },
      );
      await client.waitForTask(node, upid, `snapshot VM ${vmid}`, {
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      });
      return { snapshotId: `${vmid}:${snapname}` };
    },

    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const vmid = parseProxmoxVmId(serverId);
      const node = await resolveVmNode(client, vmid);
      const entries = await client.get(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/snapshot`,
        z.array(ProxmoxSnapshotEntrySchema),
        `list snapshots of VM ${vmid}`,
      );
      return entries
        .filter((e) => e.name !== "current" && e.name.startsWith(OPSCREW_SNAPSHOT_PREFIX))
        .sort((a, b) => {
          const ta = a.snaptime ?? 0;
          const tb = b.snaptime ?? 0;
          return ta !== tb ? ta - tb : a.name.localeCompare(b.name);
        })
        .map((e) => ({
          id: `${vmid}:${e.name}`,
          createdAt: new Date((e.snaptime ?? 0) * 1000).toISOString(),
        }));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      const { vmid, snapname } = parseProxmoxSnapshotId(snapshotId);
      const node = await resolveVmNode(client, vmid);
      const upid = await client.delete(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/snapshot/${encodeURIComponent(snapname)}`,
        UpidSchema,
        `delete snapshot "${snapname}" of VM ${vmid}`,
      );
      await client.waitForTask(node, upid, `delete snapshot "${snapname}" of VM ${vmid}`);
    },

    async rebuild(serverId: string, snapshotId: string): Promise<void> {
      const expectedVmId = parseProxmoxVmId(serverId);
      const { vmid, snapname } = parseProxmoxSnapshotId(snapshotId);
      if (vmid !== expectedVmId) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          `Snapshot "${snapshotId}" belongs to VM ${vmid}, not VM ${expectedVmId}.`,
          { hint: `Choose a snapshot listed by \`opscrew snapshot list\` for VM ${expectedVmId}.` },
        );
      }
      const node = await resolveVmNode(client, vmid);
      const upid = await client.post(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/snapshot/${encodeURIComponent(snapname)}/rollback`,
        UpidSchema,
        `roll back VM ${vmid} to snapshot "${snapname}"`,
        {},
      );
      await client.waitForTask(node, upid, `roll back VM ${vmid} to snapshot "${snapname}"`);
    },

    async powerOff(serverId: string): Promise<void> {
      const vmid = parseProxmoxVmId(serverId);
      const node = await resolveVmNode(client, vmid);
      // Graceful ACPI shutdown only — never hard power-off (/status/stop).
      const upid = await client.post(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/shutdown`,
        UpidSchema,
        `shut down VM ${vmid}`,
        {},
      );
      await client.waitForTask(node, upid, `shut down VM ${vmid}`);
    },

    async powerOn(serverId: string): Promise<void> {
      const vmid = parseProxmoxVmId(serverId);
      const node = await resolveVmNode(client, vmid);
      const upid = await client.post(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/start`,
        UpidSchema,
        `start VM ${vmid}`,
        {},
      );
      await client.waitForTask(node, upid, `start VM ${vmid}`);
    },

    async restart(serverId: string): Promise<void> {
      const vmid = parseProxmoxVmId(serverId);
      const node = await resolveVmNode(client, vmid);
      const upid = await client.post(
        `/nodes/${encodeURIComponent(node)}/qemu/${vmid}/status/reboot`,
        UpidSchema,
        `reboot VM ${vmid}`,
        {},
      );
      await client.waitForTask(node, upid, `reboot VM ${vmid}`);
    },
  };
}
