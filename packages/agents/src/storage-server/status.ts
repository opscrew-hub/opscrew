/**
 * Status, drift, security checks, and scheduled disk-check paths for a storage server
 * (feature 076, plan design 16, FR-7639–FR-7641). All operations are strictly read-only.
 */
import {
  type DataVolumeFacts,
  inspectDataVolume,
  STORAGE_DROP_IN,
  STORAGE_SFTP_USER,
  storageSftpDropIn,
} from "@opscrew/connector-ssh-host";
import type { CheckResult, RemoteExec } from "@opscrew/contracts";
import {
  DRILLS_LOG,
  drillRecord,
  SCHEDULED_LOG,
  STORAGE_MOUNT,
  scheduledFailed,
  scheduledLog,
  shellQuote,
  storageFolder,
} from "@opscrew/iac-templates";
import type { DeployPlan, StorageServer } from "@opscrew/plan-schema";
import { z } from "zod";
import { checkResult } from "../shared";
import { storageServerOf } from "./provision";

const GARAGE_ADMIN_PORT = 3903;

/** Expected marker text on a storage server's data volume (`dataVolumeMarker`). */
function expectedVolumeMarker(app: string, server: string): string {
  return `opscrew-volume 1 ${app} ${server}`;
}

/** Parses `scheduled.log` with `scheduledLog`/`scheduledFailed` so failures never show as a bare word (F4). */
function parseLastSnapshot(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return null;
  const { id, after } = scheduledLog(lines);
  const failed = scheduledFailed({ ...(id === undefined ? {} : { id }), after: after.length });
  if (failed) return id !== undefined ? `${id} (off-site copy failed)` : "failed";
  return id ?? null;
}

/** Parses `drills.log` with `drillRecord` so failed/not-restored drills are reported honestly (F4). */
function parseLastDrill(stdout: string): string | null {
  const records = stdout
    .split(/\r?\n/)
    .map((line) => drillRecord(line))
    .filter((record) => record !== undefined);
  const last = records.at(-1);
  if (last === undefined) return null;
  return last.result === "healthy" ? last.end : `${last.end} (${last.result})`;
}

/** Read-only status snapshot of a storage server (FR-7639). */
export interface StorageServerStatus {
  server: string;
  kind: StorageServer["kind"];
  hostname: string;
  mounted: boolean;
  marked: boolean;
  sizeBytes: number | null;
  usedBytes: number | null;
  edgeAnswering: boolean;
  lastSnapshot: string | null;
  lastDrill: string | null;
}

/**
 * Reads the storage server's status over its shell: volume mount/marker/size/use (via
 * `inspectDataVolume`), whether the storage edge answers on port 80, and optional last snapshot
 * and drill timestamps.
 */
export async function readStorageServerStatus(
  plan: Pick<DeployPlan, "app" | "servers">,
  remote: RemoteExec,
  options: {
    inspectVolume?: typeof inspectDataVolume;
    lastSnapshot?: string | null;
    lastDrill?: string | null;
  } = {},
): Promise<StorageServerStatus | undefined> {
  const server = storageServerOf(plan);
  if (server === undefined) return undefined;
  const rootDir = storageFolder(plan, server.name)?.root ?? STORAGE_MOUNT;
  const inspect = options.inspectVolume ?? inspectDataVolume;
  const facts = await inspect(remote, rootDir);
  const edgeProbe = await remote.run(
    `curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -H ${shellQuote(`Host: ${server.storage.hostname}`)} http://127.0.0.1:80/ 2>/dev/null || true`,
    { timeoutMs: 15_000 },
  );
  const statusCode = Number(edgeProbe.stdout.trim());
  const edgeAnswering =
    edgeProbe.exitCode === 0 &&
    Number.isInteger(statusCode) &&
    statusCode >= 200 &&
    statusCode < 500;
  let lastSnapshot = options.lastSnapshot ?? null;
  if (options.lastSnapshot === undefined) {
    const snap = await remote.run(
      `tail -n 200 ${shellQuote(`${rootDir}/${SCHEDULED_LOG}`)} 2>/dev/null || true`,
      { timeoutMs: 10_000 },
    );
    lastSnapshot = parseLastSnapshot(snap.stdout);
  }
  let lastDrill = options.lastDrill ?? null;
  if (options.lastDrill === undefined) {
    const drill = await remote.run(
      `tail -n 50 ${shellQuote(`${rootDir}/${DRILLS_LOG}`)} 2>/dev/null || true`,
      { timeoutMs: 10_000 },
    );
    lastDrill = parseLastDrill(drill.stdout);
  }
  return {
    server: server.name,
    kind: server.storage.kind,
    hostname: server.storage.hostname,
    mounted: facts.mounted,
    marked: facts.marker === expectedVolumeMarker(plan.app.name, server.name),
    sizeBytes: facts.sizeBytes ?? facts.diskBytes,
    usedBytes: facts.usedBytes,
    edgeAnswering,
    lastSnapshot,
    lastDrill,
  };
}

function formatGb(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

/** Formats the "Storage server" status block (plan design 16, FR-7639). */
export function storageServerStatusLines(status: StorageServerStatus): string[] {
  let volumeText = "unknown";
  if (status.sizeBytes !== null) {
    if (status.usedBytes !== null && status.sizeBytes > 0) {
      const pct = Math.round((status.usedBytes / status.sizeBytes) * 100);
      volumeText = `${formatGb(status.sizeBytes)} (${formatGb(status.usedBytes)} used, ${pct}%)`;
    } else {
      volumeText = formatGb(status.sizeBytes);
    }
  }
  return [
    `Storage server (${status.server}):`,
    `  Kind: ${status.kind}`,
    `  Hostname: ${status.hostname}`,
    `  Volume: ${volumeText}`,
    `  Mounted: ${status.mounted ? "yes" : "no"}`,
    `  Marked: ${status.marked ? "yes" : "no"}`,
    `  Edge answering: ${status.edgeAnswering ? "yes" : "no"}`,
    `  Last snapshot: ${status.lastSnapshot ?? "none"}`,
    `  Last drill: ${status.lastDrill ?? "none"}`,
  ];
}

/** One storage-server drift item (engine plan JSON or host mount/marker check). */
export interface StorageDriftItem {
  id: string;
  kind: "volume-size" | "volume-detached" | "volume-renamed" | "volume-unmounted" | "volume-marker";
  server: string;
  message: string;
  fix: string;
}

const DriftPlanJsonSchema = z.object({
  resource_changes: z
    .array(
      z.object({
        address: z.string(),
        type: z.string().optional(),
        change: z
          .object({
            actions: z.array(z.string()).optional(),
            before: z.record(z.string(), z.unknown()).nullable().optional(),
            after: z.record(z.string(), z.unknown()).nullable().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

/**
 * Inspects infrastructure plan JSON for storage-volume drift (T7615):
 * - volume size changed in the provider console (`size_gb` / `size`);
 * - volume detached from its server (attachment resource create/replace or server id cleared);
 * - volume renamed (`name` differs between `before` and `after`).
 */
export function storageVolumeDrift(planJson: unknown): StorageDriftItem[] {
  const parsed = DriftPlanJsonSchema.safeParse(planJson);
  if (!parsed.success) return [];
  const items: StorageDriftItem[] = [];
  for (const rc of parsed.data.resource_changes ?? []) {
    const match = /^module\.volume_([a-z][a-z0-9-]*)\.(.+)$/.exec(rc.address);
    if (match === null) continue;
    const server = match[1] ?? "storage";
    const actions = rc.change?.actions ?? [];
    if (actions.length === 0 || (actions.length === 1 && actions[0] === "no-op")) continue;
    const before = rc.change?.before ?? undefined;
    const after = rc.change?.after ?? undefined;
    const isAttachment =
      (rc.type ?? "").includes("attachment") || /\.[^.]*attachment\b/i.test(rc.address);

    if (isAttachment) {
      if (actions.includes("create") || actions.includes("replace") || actions.includes("update")) {
        items.push({
          id: `storage-${server}-volume-detached`,
          kind: "volume-detached",
          server,
          message: `Storage volume on server ${server} is detached in the cloud (${rc.address}).`,
          fix: "Run `opscrew provision` to re-attach the volume, then verify the mount.",
        });
      }
      continue;
    }

    const beforeSize =
      typeof before?.size_gb === "number"
        ? before.size_gb
        : typeof before?.size === "number"
          ? before.size
          : undefined;
    const afterSize =
      typeof after?.size_gb === "number"
        ? after.size_gb
        : typeof after?.size === "number"
          ? after.size
          : undefined;
    if (beforeSize !== undefined && afterSize !== undefined && beforeSize !== afterSize) {
      items.push({
        id: `storage-${server}-volume-size`,
        kind: "volume-size",
        server,
        message: `Storage volume on server ${server} is ${beforeSize} GB in the cloud, not ${afterSize} GB as planned (${rc.address}).`,
        fix:
          beforeSize > afterSize
            ? `Raise \`volumeGb\` to at least ${beforeSize} in opscrew/plan.yaml, then run \`opscrew design\` and \`opscrew provision\`.`
            : "Run `opscrew provision` to grow the volume and file system.",
      });
    }

    if (
      typeof before?.name === "string" &&
      typeof after?.name === "string" &&
      before.name !== after.name
    ) {
      items.push({
        id: `storage-${server}-volume-renamed`,
        kind: "volume-renamed",
        server,
        message: `Storage volume on server ${server} was renamed in the cloud from "${after.name}" to "${before.name}" (${rc.address}).`,
        fix: "Rename the volume back in the provider console or run `opscrew provision` to reconcile.",
      });
    }

    // Inline attachment attribute cleared (e.g. linode_id / server_id / attached_to_instance).
    for (const key of ["server_id", "linode_id", "attached_to_instance"]) {
      if (before !== undefined && after !== undefined && !before[key] && after[key]) {
        items.push({
          id: `storage-${server}-volume-detached`,
          kind: "volume-detached",
          server,
          message: `Storage volume on server ${server} is detached in the cloud (${rc.address}.${key}).`,
          fix: "Run `opscrew provision` to re-attach the volume, then verify the mount.",
        });
      }
    }
  }
  return items;
}

/**
 * Checks read-only host `DataVolumeFacts` for mount or marker drift (T7615).
 */
export function storageHostDrift(
  plan: Pick<DeployPlan, "app" | "servers">,
  serverName: string,
  facts: DataVolumeFacts,
): StorageDriftItem[] {
  const server = plan.servers?.find((s) => s.name === serverName && s.storage !== undefined);
  if (server?.storage === undefined) return [];
  const items: StorageDriftItem[] = [];
  const needsMount = server.target.provider !== "own" || server.storage.mount === true;
  if (needsMount && !facts.mounted) {
    items.push({
      id: `storage-${serverName}-unmounted`,
      kind: "volume-unmounted",
      server: serverName,
      message: `The storage volume is not mounted on server ${serverName}.`,
      fix: "Run `opscrew provision` to mount and mark the storage volume.",
    });
  }
  const wantMarker = expectedVolumeMarker(plan.app.name, serverName);
  if (facts.marker !== wantMarker) {
    items.push({
      id: `storage-${serverName}-marker`,
      kind: "volume-marker",
      server: serverName,
      message:
        facts.marker === null
          ? `The storage volume marker is missing on server ${serverName}.`
          : `The storage volume marker on server ${serverName} is "${facts.marker}", expected "${wantMarker}".`,
      fix: "Run `opscrew provision` to verify and restore the storage volume marker.",
    });
  }
  return items;
}

/**
 * Security checks for a storage server, run read-only over its shell (T7615, plan design 16):
 * - `sftp-links`: unauthenticated request to `https://<hostname>/x` from the server itself returns
 *   403; `sshd -T -C user=opscrew-sftp,...` reports the drop-in's chroot, ForceCommand, and
 *   AuthorizedKeysFile.
 * - `s3`: Garage's admin port (3903) is not listening.
 */
export async function storageServerSecurityChecks(
  plan: Pick<DeployPlan, "app" | "servers">,
  serverName: string,
  remote: RemoteExec,
): Promise<CheckResult[]> {
  const server = plan.servers?.find((s) => s.name === serverName && s.storage !== undefined);
  if (server?.storage === undefined) return [];
  const results: CheckResult[] = [];
  const rootDir = storageFolder(plan, serverName)?.root ?? STORAGE_MOUNT;
  const target = `server ${serverName}`;

  if (server.storage.kind === "sftp-links") {
    // 1. 403 without a signed link, tested from the storage server itself.
    const probe = await remote.run(
      `curl -skS -o /dev/null -w '%{http_code}' --max-time 5 --resolve ${shellQuote(`${server.storage.hostname}:443:127.0.0.1`)} ${shellQuote(`https://${server.storage.hostname}/x`)} 2>/dev/null || true`,
      { timeoutMs: 15_000 },
    );
    const code = probe.stdout.trim();
    results.push(
      checkResult(
        `storage-${serverName}-unsigned-403`,
        `Server ${serverName}: unsigned file request returns 403`,
        "high",
        code === "403" ? "pass" : "fail",
        code === "403"
          ? `Requests to https://${server.storage.hostname}/x without a signed link return HTTP 403.`
          : `Requests to https://${server.storage.hostname}/x without a signed link returned HTTP ${code || "error"}, expected 403. Run \`opscrew provision\` to restore the storage edge Caddyfile and link verifier.`,
        { target },
      ),
    );

    // 2. Compare /etc/ssh/sshd_config.d/20-opscrew-storage.conf (0644, readable as deploy) to
    // storageSftpDropIn(rootDir, app) (plan design 16, B4).
    const dropIn = await remote.run(`cat ${shellQuote(STORAGE_DROP_IN)} 2>/dev/null`, {
      timeoutMs: 15_000,
    });
    const expectedDropIn = storageSftpDropIn(rootDir, plan.app.name).trim();
    const actualDropIn = dropIn.stdout.trim();
    const dropInOk = dropIn.exitCode === 0 && actualDropIn === expectedDropIn;
    results.push(
      checkResult(
        `storage-${serverName}-sftp-dropin`,
        `Server ${serverName}: SFTP sshd drop-in enforced`,
        "high",
        dropInOk ? "pass" : "fail",
        dropInOk
          ? `${STORAGE_DROP_IN} matches OpsCrew's SFTP drop-in for ${STORAGE_SFTP_USER}.`
          : dropIn.exitCode !== 0 || actualDropIn === ""
            ? `${STORAGE_DROP_IN} is missing or unreadable. Run \`opscrew provision\` to reinstall ${STORAGE_DROP_IN} and reload sshd.`
            : `${STORAGE_DROP_IN} drifted from OpsCrew's SFTP drop-in for ${STORAGE_SFTP_USER}. Run \`opscrew provision\` to reinstall ${STORAGE_DROP_IN} and reload sshd.`,
        { target },
      ),
    );
  } else {
    // s3 kind: Garage's admin port (3903) must not be listening.
    const listeners = await remote.run("ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true", {
      timeoutMs: 15_000,
    });
    const adminListening = listeners.stdout
      .split(/\r?\n/)
      .some((line) => new RegExp(`:${GARAGE_ADMIN_PORT}\\b`).test(line));
    results.push(
      checkResult(
        `storage-${serverName}-garage-admin-closed`,
        `Server ${serverName}: Garage admin port ${GARAGE_ADMIN_PORT} is not listening`,
        "high",
        adminListening ? "fail" : "pass",
        adminListening
          ? `Garage's admin port ${GARAGE_ADMIN_PORT} is listening on server ${serverName}. Remove the [admin] section from Garage's config and redeploy.`
          : `Garage's admin port ${GARAGE_ADMIN_PORT} is not listening on server ${serverName}.`,
        { target },
      ),
    );
  }

  return results;
}

/**
 * Extra filesystem paths that the scheduled check's disk alert must cover on `serverName`
 * (T7615): the storage folder's mount/root path on a storage server, none on other servers.
 */
export function storageCheckPaths(plan: Pick<DeployPlan, "servers">, serverName: string): string[] {
  const folder = storageFolder(plan, serverName);
  return folder === undefined ? [] : [folder.root];
}
