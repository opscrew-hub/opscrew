import type { AppServer, ServerSnapshot, ServerSnapshotApi } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { OvhcloudVpsClient, OvhVpsRecord, OvhVpsServiceInfos } from "./client";

/** Display-name tag OpsCrew gives every OVHcloud VPS it creates (`opscrew-app:<app>`). */
export function vpsAppTag(app: string): string {
  return `opscrew-app:${app}`;
}

/** True when a VPS display name belongs to `app`. */
function belongsToApp(record: OvhVpsRecord, app: string): boolean {
  const display = (record.displayName ?? "").trim();
  const tag = vpsAppTag(app);
  return display === tag || display.startsWith(`${tag}-`);
}

/** True when OVHcloud serviceInfos indicates termination is pending or already scheduled. */
function isAwaitingEmailTermination(infos: OvhVpsServiceInfos | undefined): boolean {
  if (infos === undefined) return false;
  const status = (infos.status ?? "").toLowerCase();
  if (
    status.includes("terminat") ||
    status.includes("expir") ||
    status.includes("pending") ||
    status.includes("cancel")
  ) {
    return true;
  }
  return infos.renew?.deleteAtExpiration === true;
}

function splitIps(ips: readonly string[]): { ipv4?: string; ipv6?: string } {
  let ipv4: string | undefined;
  let ipv6: string | undefined;
  for (const ip of ips) {
    if (ip.includes(":")) {
      ipv6 ??= ip;
    } else if (ip.includes(".")) {
      ipv4 ??= ip;
    }
  }
  return {
    ...(ipv4 !== undefined ? { ipv4 } : {}),
    ...(ipv6 !== undefined ? { ipv6 } : {}),
  };
}

/**
 * {@link ServerSnapshotApi} for OVHcloud VPS: lists the app's VPS instances (reporting
 * `"awaiting-email-confirmation"` when termination is pending), reads IPv4/IPv6 addresses, and
 * powers/reboots the VPS. Whole-server snapshots are not taken through the provider API: OpsCrew's
 * own data snapshots cover the app's data.
 */
export function ovhcloudVpsServerApi(client: OvhcloudVpsClient): ServerSnapshotApi {
  return {
    async findAppServers(app: string): Promise<AppServer[]> {
      const serviceNames = await client.listVps();
      const found: AppServer[] = [];
      for (const serviceName of serviceNames) {
        const record = await client.getVps(serviceName);
        if (!belongsToApp(record, app)) continue;
        const [ips, infos] = await Promise.all([
          client.getVpsIps(serviceName).catch(() => [] as string[]),
          client.getVpsServiceInfos(serviceName).catch(() => undefined),
        ]);
        const { ipv4, ipv6 } = splitIps(ips);
        const status = isAwaitingEmailTermination(infos)
          ? "awaiting-email-confirmation"
          : (record.state ?? "unknown");
        found.push({
          id: record.name,
          name: record.displayName?.trim() || record.name,
          status,
          ...(ipv4 !== undefined ? { ipv4 } : {}),
          ...(ipv6 !== undefined ? { ipv6 } : {}),
        });
      }
      return found;
    },

    async serverAddress(serverId: string): Promise<string | undefined> {
      const ips = await client.getVpsIps(serverId).catch(() => [] as string[]);
      return splitIps(ips).ipv4;
    },

    async snapshotServer(): Promise<{ snapshotId: string }> {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Whole-server snapshots are not used for OVHcloud VPS; OpsCrew's own data snapshots cover the app's data.",
        { hint: "Run `opscrew snapshot take` to back up the app's databases and files." },
      );
    },

    async listSnapshots(): Promise<ServerSnapshot[]> {
      return [];
    },

    async deleteSnapshot(): Promise<void> {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Whole-server snapshots are not managed by OpsCrew on OVHcloud VPS.",
      );
    },

    async powerOff(serverId: string): Promise<void> {
      await client.stopVps(serverId);
    },

    async powerOn(serverId: string): Promise<void> {
      await client.startVps(serverId);
    },

    async restart(serverId: string): Promise<void> {
      await client.rebootVps(serverId);
    },

    async rebuild(): Promise<void> {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "Whole-server snapshot restore is not supported on OVHcloud VPS; restore from OpsCrew's data snapshots instead.",
        { hint: "Run `opscrew snapshot restore` to restore your app's data." },
      );
    },
  };
}
