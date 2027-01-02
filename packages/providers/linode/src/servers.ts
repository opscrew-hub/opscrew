import { randomBytes } from "node:crypto";
import type {
  AppServer,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { LinodeClient, LinodeDisk } from "./client";

const POLL_INTERVAL_MS = 3_000;
const SNAPSHOT_TIMEOUT_MS = 20 * 60_000;
const POWER_TIMEOUT_MS = 5 * 60_000;
const REBUILD_TIMEOUT_MS = 10 * 60_000;

export interface LinodeServerApiOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Generates a high-entropy one-time password solely to satisfy Linode's `/rebuild` API contract
 * (root SSH password login stays disabled inside the restored hardened image). Never logged.
 */
function ephemeralRootPassword(): string {
  return `${randomBytes(24).toString("base64url")}Aa1!`;
}

/**
 * Resolves the single supported boot disk for a Linode and rejects any multi-disk, multi-profile,
 * or unready boot-disk layout before snapshot capture or destructive in-place rebuild.
 *
 * Akamai Cloud snapshots capture a single local disk (`POST /v4/images`), while in-place rebuild
 * (`POST /v4/linode/instances/{id}/rebuild`) deletes every local disk and configuration profile.
 */
async function resolveSupportedBootDisk(
  client: LinodeClient,
  serverId: string,
  action: "snapshot" | "rebuild",
): Promise<LinodeDisk> {
  const [disks, configs] = await Promise.all([
    client.listInstanceDisks(serverId),
    client.listInstanceConfigs(serverId),
  ]);

  if (configs.length === 0) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} has no configuration profile identifying its boot disk; refusing to ${action}.`,
      {
        hint: "Verify the Linode's configuration profile and disks in Akamai Cloud Manager before retrying.",
      },
    );
  }
  if (configs.length > 1) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} has ${configs.length} configuration profiles; refusing to ${action} because Linode rebuild deletes every configuration profile and local disk.`,
      {
        hint: "Multi-profile Linodes are unsupported for whole-server snapshots and in-place rebuilds.",
      },
    );
  }

  const nonSwapDisks = disks.filter((d) => d.filesystem !== "swap");
  if (nonSwapDisks.length > 1) {
    const labels = nonSwapDisks.map((d) => `${d.label} (id ${d.id}, ${d.size} MB)`).join(", ");
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} has ${nonSwapDisks.length} non-swap local disks (${labels}); refusing to ${action} because Akamai Cloud snapshots capture only a single disk and rebuild deletes every local disk.`,
      {
        hint: "Multi-disk capture and in-place rebuild are unsupported; back up or remove extra local disks before capturing or restoring.",
      },
    );
  }

  const config = configs[0];
  const rootDevice = config?.root_device?.trim() || "/dev/sda";
  const slot = rootDevice.replace(/^\/dev\//, "");
  const bootDiskId = config?.devices?.[slot]?.disk_id;
  if (bootDiskId == null) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} configuration profile does not map a boot disk at ${rootDevice}; refusing to ${action}.`,
      {
        hint: "Check the Linode's root device and disk assignments in Akamai Cloud Manager.",
      },
    );
  }

  const bootDisk = disks.find((d) => d.id === bootDiskId);
  if (!bootDisk || bootDisk.filesystem === "swap" || bootDisk.status !== "ready") {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} has no ready boot disk at ${rootDevice} (disk ${bootDiskId}, status: ${bootDisk?.status ?? "missing"}); refusing to ${action}.`,
      {
        hint: "Wait for the boot disk to finish any in-progress operation and verify its status in Akamai Cloud Manager.",
      },
    );
  }

  if (nonSwapDisks.length !== 1 || nonSwapDisks[0]?.id !== bootDisk.id) {
    throw new OpsCrewError(
      "PROVIDER_ERROR",
      `Linode ${serverId} has an unsupported disk layout for ${action}; refusing to proceed without a single ready boot disk.`,
    );
  }

  return bootDisk;
}

/** Server lookup, custom-image snapshots, rebuild and shutdown for Akamai Cloud (Linode). */
export function linodeServerApi(
  client: LinodeClient,
  options: LinodeServerApiOptions = {},
): ServerSnapshotApi {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());

  async function waitForImage(imageId: string) {
    const deadline = now() + SNAPSHOT_TIMEOUT_MS;
    for (;;) {
      const image = await client.getImage(imageId);
      if (image.status === "available") return image;
      if (image.status === "deleted" || image.status === "failed") {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Linode snapshot image ${imageId} ended in status "${image.status}".`,
        );
      }
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Linode snapshot image ${imageId} to become available.`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  async function waitForInstanceStatus(serverId: string, wanted: string, timeoutMs: number) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const instance = await client.getInstance(serverId);
      if (instance.status === wanted) return;
      if (now() >= deadline) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `Timed out waiting for Linode ${serverId} to reach status "${wanted}" (current: "${instance.status}").`,
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const appTag = `opscrew-app:${app}`;
      const instances = await client.listInstances({ tags: appTag });
      return instances
        .filter((i) => (i.tags ?? []).includes(appTag))
        .map((i) => ({
          id: String(i.id),
          name: i.label,
          status: i.status,
        }));
    },

    async snapshotServer(
      serverId: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const rootDisk = await resolveSupportedBootDisk(client, serverId, "snapshot");
      const created = await client.createImage({
        disk_id: rootDisk.id,
        label: request.name.slice(0, 50),
        description: request.description,
        cloud_init: true,
        tags: ["managed-by:opscrew", `opscrew-server:${serverId}`],
      });
      const ready = await waitForImage(created.id);
      return { snapshotId: ready.id };
    },

    async listSnapshots(serverId: string): Promise<ServerSnapshot[]> {
      const serverTag = `opscrew-server:${serverId}`;
      const images = await client.listPrivateImages();
      return images
        .filter((img) => img.status === "available" && (img.tags ?? []).includes(serverTag))
        .map((img) => ({
          id: img.id,
          createdAt: img.created ?? new Date(0).toISOString(),
          sizeGb: Math.max(1, Math.ceil(img.size / 1024)),
        }));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      await client.deleteImage(snapshotId);
    },

    async rebuild(serverId: string, snapshotId: string): Promise<void> {
      // Re-verify the instance still has a single-boot-disk layout immediately before rebuild so
      // an extra local disk or profile added after snapshot capture is never wiped silently.
      await resolveSupportedBootDisk(client, serverId, "rebuild");
      await client.rebuildInstance(serverId, {
        image: snapshotId,
        root_pass: ephemeralRootPassword(),
      });
      await waitForInstanceStatus(serverId, "running", REBUILD_TIMEOUT_MS);
    },

    // Both do nothing for a server that is that already, as after a run that stopped in between.
    async powerOff(serverId: string): Promise<void> {
      if ((await client.getInstance(serverId)).status === "offline") return;
      await client.shutdownInstance(serverId);
      await waitForInstanceStatus(serverId, "offline", POWER_TIMEOUT_MS);
    },

    async powerOn(serverId: string): Promise<void> {
      if ((await client.getInstance(serverId)).status === "running") return;
      await client.bootInstance(serverId);
      await waitForInstanceStatus(serverId, "running", POWER_TIMEOUT_MS);
    },

    async restart(serverId: string): Promise<void> {
      await client.rebootInstance(serverId);
    },
  };
}
