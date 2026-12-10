import type {
  AppServer,
  ServerSnapshot,
  ServerSnapshotApi,
  SnapshotRequest,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { NetcupClient, NetcupServer, NetcupServerListItem } from "./client";
import { NETCUP_CCP_URL } from "./client";
import { parseNetcupServerId } from "./firewalls";

/** Nickname tag prefix OpsCrew writes to adopted netcup servers (`opscrew-app:<app>`). */
export const OPSCREW_NICKNAME_PREFIX = "opscrew-app:";

/**
 * Parses an OpsCrew app tag from a server's SCP nickname.
 * Supports either exact `opscrew-app:<app>` or `opscrew-app:<app> (<extra>)`.
 */
export function parseAppTagFromNickname(nickname: string | null | undefined): string | undefined {
  if (!nickname) return undefined;
  const match = /(?:^|\s)opscrew-app:([a-z0-9][a-z0-9-]*)(?:$|\s)/i.exec(nickname.trim());
  return match?.[1];
}

/**
 * OpsCrew's name for a server its nickname tags (`opscrew-app:<app>[ <label>]`): the label after
 * the app's tag, else the app's name; `undefined` for an untagged server. A note in brackets after
 * the tag (`opscrew-app:<app> (<note>)`) is not a label.
 */
function opscrewServerName(nickname: string | null | undefined): string | undefined {
  const match = /(?:^|\s)opscrew-app:([a-z0-9][a-z0-9-]*)(?:\s+([^\s(]\S*)|\s|$)/i.exec(
    nickname?.trim() ?? "",
  );
  return match === null ? undefined : (match[2] ?? match[1]);
}

export function formatOpscrewNickname(app: string, serverLabel?: string): string {
  return serverLabel && serverLabel !== app
    ? `${OPSCREW_NICKNAME_PREFIX}${app} ${serverLabel}`
    : `${OPSCREW_NICKNAME_PREFIX}${app}`;
}

/** Snapshot ID encoding: `<serverId>:<snapshotName>` so `deleteSnapshot(id)` knows the server. */
export function encodeSnapshotId(serverId: number, name: string): string {
  return `${serverId}:${name}`;
}

export function decodeSnapshotId(snapshotId: string): { serverId: number; name: string } {
  const colon = snapshotId.indexOf(":");
  if (colon <= 0 || colon === snapshotId.length - 1) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Invalid netcup snapshot ID "${snapshotId}": expected "<serverId>:<snapshotName>".`,
    );
  }
  const serverId = parseNetcupServerId(snapshotId.slice(0, colon));
  const name = snapshotId.slice(colon + 1);
  return { serverId, name };
}

/** Sanitizes a snapshot name to match SCP's `ServerSnapshotCreate.name` pattern. */
function sanitizeSnapshotName(raw: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of raw.trim()) {
    const code = ch.charCodeAt(0);
    const forbidden = ch === "/" || ch === "\\" || code <= 0x1f || code === 0x7f;
    if (forbidden) {
      if (!prevDash) out += "-";
      prevDash = true;
    } else {
      out += ch;
      prevDash = false;
    }
  }
  const cleaned = out.replace(/^\.+$/, "opscrew-snapshot").slice(0, 200);
  return cleaned || "opscrew-snapshot";
}

function normalizeStatus(liveState: string | undefined, disabled?: boolean): string {
  if (disabled) return "disabled";
  switch ((liveState ?? "").toUpperCase()) {
    case "RUNNING":
      return "running";
    case "SHUTOFF":
    case "SHUTDOWN":
      return "off";
    case "PAUSED":
    case "PMSUSPENDED":
      return "paused";
    default:
      return liveState ? liveState.toLowerCase() : "unknown";
  }
}

export interface AdoptableNetcupServer {
  id: string;
  name: string;
  hostname?: string;
  nickname?: string;
  claimedByApp?: string;
  disabled: boolean;
  siteCity?: string;
  ipv4?: string;
  ipv6?: string;
  status: string;
}

export interface AdoptServerInput {
  serverId: string;
  app: string;
  serverLabel?: string;
  deployKeyName: string;
  deployPublicKey: string;
  /**
   * Destructive opt-in: formats the disk and installs a fresh Ubuntu 24.04 image via SCP.
   * Defaults to `false` — existing servers are NEVER wiped silently!
   */
  reinstallUbuntu?: boolean;
  customScript?: string;
}

export interface AdoptServerResult {
  serverId: string;
  ipv4?: string;
  ipv6?: string;
  sshKeyId: number;
  reinstalled: boolean;
}

function firstIpv4(server: NetcupServer): string | undefined {
  for (const entry of server.ipv4Addresses ?? []) {
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (typeof entry === "object" && entry.ip) return entry.ip;
  }
  for (const iface of server.serverLiveInfo?.interfaces ?? []) {
    if (iface.vlanInterface) continue;
    if (iface.ipv4Addresses?.[0]) return iface.ipv4Addresses[0];
  }
  return undefined;
}

function firstIpv6(server: NetcupServer): string | undefined {
  for (const entry of server.ipv6Addresses ?? []) {
    if (typeof entry === "string" && entry.trim()) return entry.trim();
    if (typeof entry === "object") {
      if (entry.ip) return entry.ip;
      if (entry.networkPrefix) return entry.networkPrefix;
    }
  }
  for (const iface of server.serverLiveInfo?.interfaces ?? []) {
    if (iface.vlanInterface) continue;
    if (iface.ipv6NetworkPrefixes?.[0]) return iface.ipv6NetworkPrefixes[0];
  }
  return undefined;
}

/** Lists existing netcup servers from SCP and annotates any OpsCrew app claim or disabled state. */
export async function listAdoptableServers(client: NetcupClient): Promise<AdoptableNetcupServer[]> {
  const list = await client.listServers();
  const detailed = await Promise.all(list.map((s) => client.getServer(s.id, true)));
  return detailed.map((s) => ({
    id: String(s.id),
    name: s.name,
    hostname: s.hostname ?? undefined,
    nickname: s.nickname ?? undefined,
    claimedByApp: parseAppTagFromNickname(s.nickname),
    disabled: s.disabled === true,
    siteCity: s.site?.city,
    ipv4: firstIpv4(s),
    ipv6: firstIpv6(s),
    status: normalizeStatus(s.serverLiveInfo?.state, s.disabled),
  }));
}

/**
 * Verifies and adopts a user-ordered netcup server via SCP REST API v1.
 *
 * Safety invariants:
 * - Refuses disabled servers.
 * - Refuses servers already claimed by another OpsCrew app (`opscrew-app:<other>`).
 * - NEVER invokes `POST /api/v1/servers/{id}/image` (disk format) unless `reinstallUbuntu === true`.
 */
export async function adoptServer(
  client: NetcupClient,
  input: AdoptServerInput,
): Promise<AdoptServerResult> {
  const serverId = parseNetcupServerId(input.serverId);
  const server = await client.getServer(serverId, true);

  if (server.disabled) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `netcup server ${serverId} (${server.name}) is disabled in SCP and cannot be adopted.`,
      { hint: `Check the server's status in netcup's Customer Control Panel (${NETCUP_CCP_URL}).` },
    );
  }

  const existingApp = parseAppTagFromNickname(server.nickname);
  if (existingApp !== undefined && existingApp !== input.app) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `netcup server ${serverId} (${server.name}) is already managed by another OpsCrew app (${existingApp}).`,
      {
        hint: "Order a separate server in netcup's Customer Control Panel or choose an unclaimed server.",
      },
    );
  }

  // Ensure the deploy SSH key exists in SCP (match by key material to stay idempotent).
  const existingKeys = await client.listSshKeys();
  const normalizedPub = input.deployPublicKey.trim();
  let sshKey = existingKeys.find((k) => k.key.trim() === normalizedPub);
  if (sshKey === undefined) {
    sshKey = await client.createSshKey(input.deployKeyName, normalizedPub);
  }

  let reinstalled = false;
  if (input.reinstallUbuntu === true) {
    const flavours = await client.listImageFlavours(serverId);
    const ubuntu2404 = flavours.find((f) => /ubuntu[\s_-]*24\.?04/i.test(`${f.name} ${f.alias}`));
    if (ubuntu2404 === undefined) {
      throw new OpsCrewError(
        "PROVIDER_ERROR",
        `netcup server ${serverId} does not list an Ubuntu 24.04 image flavour in SCP.`,
      );
    }
    const primaryDisk = server.serverLiveInfo?.disks?.[0]?.name;
    const task = await client.setupServerImage(serverId, {
      imageFlavourId: ubuntu2404.id,
      ...(primaryDisk ? { diskName: primaryDisk } : {}),
      rootPartitionFullDiskSize: true,
      hostname: input.serverLabel ?? input.app,
      sshKeyIds: [sshKey.id],
      sshPasswordAuthentication: false,
      ...(input.customScript ? { customScript: input.customScript } : {}),
      emailToExecutingUser: false,
    });
    await client.waitForTask(task.uuid, `installing Ubuntu 24.04 on netcup server ${serverId}`);
    reinstalled = true;
  }

  const desiredNickname = formatOpscrewNickname(input.app, input.serverLabel);
  if (server.nickname !== desiredNickname) {
    await client.setServerNickname(serverId, desiredNickname);
    const verified = await client.getServer(serverId, false);
    const verifiedApp = parseAppTagFromNickname(verified.nickname);
    if (verifiedApp !== input.app) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `netcup server ${serverId} (${server.name}) was claimed concurrently by another app (${verifiedApp ?? "unknown"}) while adopting for ${input.app}.`,
        {
          hint: "Order a separate server in netcup's Customer Control Panel or choose an unclaimed server.",
        },
      );
    }
  }

  return {
    serverId: String(serverId),
    ipv4: firstIpv4(server),
    ipv6: firstIpv6(server),
    sshKeyId: sshKey.id,
    reinstalled,
  };
}

/**
 * Releases an adopted netcup server during approved `opscrew destroy`:
 * clears the OpsCrew nickname marker and shuts the server down gracefully (ACPI `OFF`).
 * With `options.app`, a server tagged for another app is refused before anything changes.
 * Because SCP has no contract-cancellation endpoint, callers must remind the user to cancel
 * the contract in CCP (`NETCUP_CCP_URL`).
 */
export async function releaseServer(
  client: NetcupClient,
  serverIdRaw: string,
  options: { app?: string; deleteDeployKeyName?: string } = {},
): Promise<{ manualCancellationNote: string }> {
  const serverId = parseNetcupServerId(serverIdRaw);
  const server = await client.getServer(serverId, true);
  const tagged = parseAppTagFromNickname(server.nickname);
  if (options.app !== undefined && tagged !== undefined && tagged !== options.app) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `netcup server ${serverId} (${server.name}) is tagged for another OpsCrew app (${tagged}), so OpsCrew did not release it for ${options.app}. Nothing was changed.`,
      {
        hint: `Check the server's nickname in netcup's Server Control Panel; only ${options.app}'s own server is released.`,
      },
    );
  }

  if (tagged !== undefined) {
    await client.setServerNickname(serverId, null);
  }

  if (options.deleteDeployKeyName) {
    const keys = await client.listSshKeys();
    const target = keys.find((k) => k.name === options.deleteDeployKeyName);
    if (target) {
      await client.deleteSshKey(target.id);
    }
  }

  const state = (server.serverLiveInfo?.state ?? "").toUpperCase();
  if (state !== "SHUTOFF" && state !== "OFF") {
    const task = await client.setServerState(serverId, "OFF");
    await client.waitForTask(task.uuid, `shutting down netcup server ${serverId}`);
  }

  return {
    manualCancellationNote: `netcup's Server Control Panel API cannot cancel server contracts. Cancel server ${serverId} (${server.name}) in netcup's Customer Control Panel (${NETCUP_CCP_URL}) before your notice deadline to stop monthly billing.`,
  };
}

/**
 * Implements OpsCrew's `ServerSnapshotApi` for netcup SCP REST API v1.
 */
export function netcupServerApi(client: NetcupClient): ServerSnapshotApi {
  return {
    async findAppServers(app: string, names?: readonly string[]): Promise<AppServer[]> {
      const list: NetcupServerListItem[] = await client.listServers();
      const matched = list.filter((s) => {
        const tagged = parseAppTagFromNickname(s.nickname);
        if (tagged !== undefined) return tagged === app;
        if (names && names.length > 0) {
          return names.includes(s.name) || (s.hostname ? names.includes(s.hostname) : false);
        }
        return false;
      });

      const out: AppServer[] = [];
      for (const item of matched) {
        const detail = await client.getServer(item.id, true);
        const tagged = opscrewServerName(detail.nickname);
        out.push({
          id: String(detail.id),
          name: tagged ?? detail.nickname ?? detail.name,
          status: normalizeStatus(detail.serverLiveInfo?.state, detail.disabled),
          ...(tagged === undefined ? { nameOnly: true } : {}),
        });
      }
      return out;
    },

    async snapshotServer(
      serverIdRaw: string,
      request: SnapshotRequest,
    ): Promise<{ snapshotId: string }> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const server = await client.getServer(serverId, true);
      if (server.snapshotAllowed === false) {
        throw new OpsCrewError(
          "PROVIDER_ERROR",
          `netcup reports that snapshots are currently disallowed on server ${serverId}.`,
          {
            hint: "Delete an existing snapshot in SCP or check that no other disk task is running.",
          },
        );
      }

      const name = sanitizeSnapshotName(request.name);
      const isOff = normalizeStatus(server.serverLiveInfo?.state, server.disabled) === "off";
      const primaryDisk = server.serverLiveInfo?.disks?.[0]?.name;
      const task = await client.createSnapshot(serverId, {
        name,
        description: request.description,
        onlineSnapshot: !isOff,
        ...(isOff && primaryDisk ? { diskName: primaryDisk } : {}),
      });
      await client.waitForTask(task.uuid, `taking snapshot ${name} of netcup server ${serverId}`, {
        timeoutMs: request.timeoutMs,
      });
      return { snapshotId: encodeSnapshotId(serverId, name) };
    },

    async listSnapshots(serverIdRaw: string): Promise<ServerSnapshot[]> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const snaps = await client.listSnapshots(serverId);
      return snaps
        .slice()
        .sort((a, b) => a.creationTime.localeCompare(b.creationTime))
        .map((snap) => ({
          id: encodeSnapshotId(serverId, snap.name),
          createdAt: snap.creationTime,
          ...(typeof snap.exportedSizeInKiB === "number"
            ? { sizeGb: Math.round((snap.exportedSizeInKiB / (1024 * 1024)) * 100) / 100 }
            : {}),
        }));
    },

    async deleteSnapshot(snapshotId: string): Promise<void> {
      const { serverId, name } = decodeSnapshotId(snapshotId);
      const task = await client.deleteSnapshot(serverId, name);
      await client.waitForTask(task.uuid, `deleting snapshot ${name} of netcup server ${serverId}`);
    },

    async rebuild(serverIdRaw: string, snapshotId: string): Promise<void> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const decoded = decodeSnapshotId(snapshotId);
      if (decoded.serverId !== serverId) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `Snapshot ${snapshotId} belongs to netcup server ${decoded.serverId}, not server ${serverId}.`,
        );
      }
      const task = await client.revertSnapshot(serverId, decoded.name);
      await client.waitForTask(
        task.uuid,
        `reverting netcup server ${serverId} to snapshot ${decoded.name}`,
      );
    },

    async powerOff(serverIdRaw: string): Promise<void> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const task = await client.setServerState(serverId, "OFF");
      await client.waitForTask(task.uuid, `shutting down netcup server ${serverId}`);
    },

    async powerOn(serverIdRaw: string): Promise<void> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const task = await client.setServerState(serverId, "ON");
      await client.waitForTask(task.uuid, `starting netcup server ${serverId}`);
    },

    async restart(serverIdRaw: string): Promise<void> {
      const serverId = parseNetcupServerId(serverIdRaw);
      const task = await client.setServerState(serverId, "ON", "RESET");
      await client.waitForTask(task.uuid, `restarting netcup server ${serverId}`);
    },

    async cancelServer(serverIdRaw: string): Promise<string> {
      await releaseServer(client, serverIdRaw);
      // SCP has no contract-cancellation endpoint; report "manual-ccp" marker for teardown notices.
      return "manual-cancellation-required-in-ccp";
    },
  };
}
