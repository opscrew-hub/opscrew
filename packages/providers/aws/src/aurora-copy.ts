/**
 * Amazon Aurora Serverless v2 cluster lifecycle operations (Feature 114, Wave 3, T11411 & T11412):
 * - Out-of-band master password updates via `ModifyDBCluster` (never `ModifyDBInstance`).
 * - Cluster snapshots via `CreateDBClusterSnapshot` / `DescribeDBClusterSnapshots` / `DeleteDBClusterSnapshot`.
 * - Two-step cluster + `db.serverless` writer instance restore & ADR 0034 drill
 *   (`RestoreDBClusterFromSnapshot` or `RestoreDBClusterToPointInTime` -> wait cluster `available`
 *   -> `CreateDBInstance(db.serverless, PubliclyAccessible=false)` -> wait instance `available`)
 *   and strict ordered teardown (`DeleteDBInstance` first -> wait gone -> `DeleteDBCluster` second).
 * - Destroy preparation: disables `deletion_protection` (on `production-ha`) after hash-bound approval
 *   and emits final-snapshot cost guidance (`$0.021/GB-mo`).
 */
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseDestroyResult,
  ManagedCloudDatabaseFacts,
  ManagedCloudMarks,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import {
  AURORA_DEFAULT_STORAGE_GB,
  AURORA_INSTANCE_PREFIX,
  AURORA_RATES_USD,
  auroraMonthlyUsd,
  parseAuroraInstanceId,
} from "./aurora";
import { AwsProviderError, xmlBlocks, xmlTag } from "./connector";

/** How often RDS is polled for cluster/instance state transitions (every 15s, up to 2h). */
const POLL_MS = 15_000;
const POLLS = 480;
/** How often RDS is polled for password / deletion-protection modifications (5s, up to 10m). */
const MODIFY_POLL_MS = 5_000;
const MODIFY_POLLS = 120;
/** Consecutive silent poll errors before aborting. */
const SILENT_POLLS = 8;
/** Max pagination pages for DescribeDBClusters / DescribeDBClusterSnapshots. */
const PAGES = 50;
const SNAPSHOT_PAGES = 20;
/** Terminal failure states for Aurora clusters/instances. */
const FAILED = /^(?:failed|incompatible-|restore-error|inaccessible-|storage-full|stopped)/;

export interface AuroraTools {
  readonly query: (region: string, params: Record<string, string>) => Promise<string>;
  readonly deps: Pick<ManagedCloudConnectorDeps, "redactor" | "warn" | "maxPollAttempts">;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
}

interface AuroraClusterRecord {
  readonly id: string;
  readonly status: string;
  readonly engine: string;
  readonly engineVersion?: string;
  readonly endpoint?: string;
  readonly port?: string;
  readonly storageGb: number;
  readonly keepsDays: number;
  readonly storageType: "standard" | "aurora-iopt1";
  readonly minAcu?: number;
  readonly maxAcu?: number;
  readonly secondsUntilAutoPause?: number;
  readonly deletionProtection: boolean;
  readonly parameterGroupName?: string;
  readonly createdAt?: string;
  readonly members: readonly string[];
  readonly marks: ManagedCloudMarks;
  readonly managedSecret: boolean;
  readonly pendingPassword: boolean;
}

function parseCluster(block: string): AuroraClusterRecord {
  const pendingBlock = xmlBlocks(block, "PendingModifiedValues").join("");
  const clean = block.replace(/<PendingModifiedValues>[\s\S]*?<\/PendingModifiedValues>/g, "");
  const scalingBlock = xmlBlocks(clean, "ServerlessV2ScalingConfiguration")[0] ?? "";
  const minRaw = xmlTag(scalingBlock, "MinCapacity");
  const maxRaw = xmlTag(scalingBlock, "MaxCapacity");
  const pauseRaw = xmlTag(scalingBlock, "SecondsUntilAutoPause");
  const storageRaw = Number(xmlTag(clean, "AllocatedStorage") ?? 0);
  const rawStorageType = xmlTag(clean, "StorageType");
  const storageType: "standard" | "aurora-iopt1" =
    rawStorageType === "aurora-iopt1" ? "aurora-iopt1" : "standard";
  const members = xmlBlocks(clean, "DBClusterMember")
    .map((m) => xmlTag(m, "DBInstanceIdentifier"))
    .filter((id): id is string => id !== undefined && id !== "");
  const marks = Object.fromEntries(
    xmlBlocks(clean, "Tag").map((tag) => [xmlTag(tag, "Key") ?? "", xmlTag(tag, "Value") ?? ""]),
  );
  const endpoint = xmlTag(clean, "Endpoint");
  const port = xmlTag(clean, "Port");
  const engineVersion = xmlTag(clean, "EngineVersion");
  const parameterGroupName = xmlTag(clean, "DBClusterParameterGroup");
  const createdAt = xmlTag(clean, "ClusterCreateTime");
  return {
    id: xmlTag(clean, "DBClusterIdentifier") ?? "",
    status: xmlTag(clean, "Status") ?? "unknown",
    engine: xmlTag(clean, "Engine") ?? "aurora-postgresql",
    ...(engineVersion === undefined ? {} : { engineVersion }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(port === undefined ? {} : { port }),
    // Aurora storage auto-scales; AWS often reports `1` GB for dynamic storage. Report at least
    // 10 GB so restore disk-room planning never fails with a misleading 1 GB disk cap.
    storageGb: Math.max(AURORA_DEFAULT_STORAGE_GB, Number.isFinite(storageRaw) ? storageRaw : 0),
    keepsDays: Math.max(1, Number(xmlTag(clean, "BackupRetentionPeriod") ?? 1)),
    storageType,
    ...(minRaw !== undefined && Number.isFinite(Number(minRaw)) ? { minAcu: Number(minRaw) } : {}),
    ...(maxRaw !== undefined && Number.isFinite(Number(maxRaw)) ? { maxAcu: Number(maxRaw) } : {}),
    ...(pauseRaw !== undefined && Number.isFinite(Number(pauseRaw))
      ? { secondsUntilAutoPause: Number(pauseRaw) }
      : {}),
    deletionProtection: xmlTag(clean, "DeletionProtection") === "true",
    ...(parameterGroupName === undefined ? {} : { parameterGroupName }),
    ...(createdAt === undefined ? {} : { createdAt }),
    members,
    marks,
    managedSecret: block.includes("<MasterUserSecret>"),
    pendingPassword: pendingBlock.includes("MasterUserPassword"),
  };
}

function hasMarks(its: ManagedCloudMarks, marks: ManagedCloudMarks): boolean {
  return (
    Object.keys(marks).length > 0 &&
    Object.entries(marks).every(([name, value]) => its[name] === value)
  );
}

/**
 * Converts an OpsCrew identifier (which may carry the `aurora:` prefix) into a valid AWS RDS
 * cluster/snapshot identifier (lowercase ASCII letters, digits, hyphens; starts with a letter;
 * max length `maxLen`).
 */
export function sanitizeAuroraIdentifier(raw: string, maxLen = 60): string {
  const stripped = raw.startsWith(AURORA_INSTANCE_PREFIX)
    ? raw.slice(AURORA_INSTANCE_PREFIX.length)
    : raw;
  const cleaned = stripped
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `a-${cleaned}`;
  return prefixed.slice(0, maxLen).replace(/-+$/, "");
}

/** Resolves the AWS cluster identifier from `aurora:<clusterId>` or plain `<clusterId>`. */
function clusterIdOf(instance: string): string {
  return parseAuroraInstanceId(instance) ?? sanitizeAuroraIdentifier(instance, 63);
}

/** Reads `copy_security_group` and `copy_subnet_group` from `outputs.data_task`. */
function copyNetwork(task: unknown): { group: string; subnets: string } {
  const its = (typeof task === "object" && task !== null ? task : {}) as Record<string, unknown>;
  const { copy_security_group: group, copy_subnet_group: subnets } = its;
  if (typeof group === "string" && group && typeof subnets === "string" && subnets) {
    return { group, subnets };
  }
  throw new AwsProviderError(
    "INVALID_INPUT",
    "The app's infrastructure has no network rule for a restored copy yet. Nothing was made.",
    { hint: "Run `opscrew provision`: its plan adds it. Then run this command again." },
  );
}

function tagParams(marks: ManagedCloudMarks): Record<string, string> {
  return Object.fromEntries(
    Object.entries(marks).flatMap(([name, value], i) => [
      [`Tags.Tag.${i + 1}.Key`, name],
      [`Tags.Tag.${i + 1}.Value`, value],
    ]),
  );
}

/** Creates the Aurora Serverless v2 connector methods. */
export function awsAuroraCopies(tools: AuroraTools) {
  const { query, deps, sleep, now } = tools;

  async function describeCluster(region: string, id: string): Promise<AuroraClusterRecord> {
    const xml = await query(region, {
      Action: "DescribeDBClusters",
      DBClusterIdentifier: id,
    });
    const [block] = xmlBlocks(xml, "DBCluster");
    if (block !== undefined) return parseCluster(block);
    throw new AwsProviderError("PROVIDER_ERROR", `RDS didn't show the Aurora cluster ${id}.`);
  }

  async function describeInstanceStatus(
    region: string,
    instanceId: string,
  ): Promise<string | undefined> {
    try {
      const xml = await query(region, {
        Action: "DescribeDBInstances",
        DBInstanceIdentifier: instanceId,
      });
      const [block] = xmlBlocks(xml, "DBInstance");
      return block === undefined ? undefined : (xmlTag(block, "DBInstanceStatus") ?? "unknown");
    } catch (error) {
      if (error instanceof Error && /DBInstanceNotFound/i.test(error.message)) {
        return undefined;
      }
      throw error;
    }
  }

  async function listClusters(region: string): Promise<AuroraClusterRecord[]> {
    const found: AuroraClusterRecord[] = [];
    let marker: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const xml = await query(region, {
        Action: "DescribeDBClusters",
        ...(marker === undefined ? {} : { Marker: marker }),
      });
      found.push(...xmlBlocks(xml, "DBCluster").map(parseCluster));
      marker = xmlTag(xml, "Marker");
      if (marker === undefined) return found;
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS has more Aurora clusters in ${region} than OpsCrew reads, so it can't tell whether a throwaway copy is among them.`,
    );
  }

  async function waitForCluster(
    region: string,
    id: string,
    predicate: (cluster: AuroraClusterRecord) => boolean,
    opts: { maxPolls: number; pollMs: number; stop?: AbortSignal; label: string },
  ): Promise<AuroraClusterRecord> {
    let silent = 0;
    for (let poll = 0; poll < opts.maxPolls; poll++) {
      if (opts.stop?.aborted === true) {
        throw new AwsProviderError("COMMAND_FAILED", "The Aurora operation was stopped.");
      }
      const cluster = await describeCluster(region, id).catch((error: unknown) => {
        if (++silent >= SILENT_POLLS) throw error;
        return undefined;
      });
      if (cluster !== undefined) {
        silent = 0;
        if (FAILED.test(cluster.status)) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `Aurora cluster ${id} entered failed state "${cluster.status}" during ${opts.label}.`,
          );
        }
        if (predicate(cluster)) return cluster;
      }
      await sleep(opts.pollMs);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Aurora didn't finish ${opts.label} for ${id} in time.`,
    );
  }

  async function waitForInstanceAvailable(
    region: string,
    instanceId: string,
    stop?: AbortSignal,
  ): Promise<void> {
    let silent = 0;
    const maxPolls = deps.maxPollAttempts ?? POLLS;
    for (let poll = 0; poll < maxPolls; poll++) {
      if (stop?.aborted === true) {
        throw new AwsProviderError("COMMAND_FAILED", "The restore was stopped.");
      }
      const status = await describeInstanceStatus(region, instanceId).catch((error: unknown) => {
        if (++silent >= SILENT_POLLS) throw error;
        return undefined;
      });
      if (status !== undefined) {
        silent = 0;
        if (status === "available") return;
        if (FAILED.test(status)) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `Aurora writer instance ${instanceId} entered failed state "${status}".`,
          );
        }
      }
      await sleep(POLL_MS);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Aurora didn't finish creating the writer instance ${instanceId} in the two hours OpsCrew waits.`,
    );
  }

  async function waitForInstanceGone(region: string, instanceId: string): Promise<void> {
    const maxPolls = deps.maxPollAttempts ?? POLLS;
    for (let poll = 0; poll < maxPolls; poll++) {
      const status = await describeInstanceStatus(region, instanceId);
      if (status === undefined) return;
      await sleep(POLL_MS);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Aurora throwaway instance ${instanceId} did not finish deleting before cluster removal.`,
    );
  }

  const methods: Pick<
    Required<ManagedCloudConnector>,
    | "setDatabasePassword"
    | "listSnapshots"
    | "takeSnapshot"
    | "deleteSnapshot"
    | "readDatabase"
    | "listDatabaseCopies"
    | "makeDatabaseCopy"
    | "deleteDatabaseCopy"
    | "prepareDatabaseDestroy"
  > = {
    async setDatabasePassword(input): Promise<void> {
      const clusterId = clusterIdOf(input.instance);
      deps.redactor.addLiteral(input.password, "database-password");
      const maxPolls = deps.maxPollAttempts ?? MODIFY_POLLS;
      const before = await waitForCluster(
        input.region,
        clusterId,
        (c) => c.status === "available",
        { maxPolls, pollMs: MODIFY_POLL_MS, label: "waiting for Aurora cluster availability" },
      );
      await query(input.region, {
        Action: "ModifyDBCluster",
        DBClusterIdentifier: clusterId,
        ...(before.managedSecret ? { ManageMasterUserPassword: "false" } : {}),
        MasterUserPassword: input.password,
        ApplyImmediately: "true",
      });
      await waitForCluster(
        input.region,
        clusterId,
        (c) => c.status === "available" && !c.managedSecret && !c.pendingPassword,
        { maxPolls, pollMs: MODIFY_POLL_MS, label: "setting Aurora master password" },
      );
    },

    async listSnapshots(input): Promise<readonly ManagedCloudSnapshotEntry[]> {
      const clusterId = clusterIdOf(input.identifierPrefix);
      const blocks: string[] = [];
      let marker: string | undefined;
      for (let page = 0; page < SNAPSHOT_PAGES; page++) {
        const xml = await query(input.region, {
          Action: "DescribeDBClusterSnapshots",
          DBClusterIdentifier: clusterId,
          ...(marker === undefined ? {} : { Marker: marker }),
        });
        blocks.push(...xmlBlocks(xml, "DBClusterSnapshot"));
        marker = xmlTag(xml, "Marker");
        if (marker === undefined) break;
      }
      if (marker !== undefined) {
        deps.warn?.(
          `AWS has more Aurora cluster snapshots of ${clusterId} than the first ${SNAPSHOT_PAGES} pages, where OpsCrew stops, so some may be missing. The RDS console on AWS shows them all.`,
        );
      }
      const entries: ManagedCloudSnapshotEntry[] = [];
      for (const block of blocks) {
        const id = xmlTag(block, "DBClusterSnapshotIdentifier");
        if (!id) continue;
        const sizeRaw = xmlTag(block, "AllocatedStorage");
        entries.push({
          id,
          service: input.service ?? input.identifierPrefix,
          engine: xmlTag(block, "Engine") ?? "aurora-postgresql",
          createdAt: xmlTag(block, "SnapshotCreateTime") ?? now().toISOString(),
          status: xmlTag(block, "Status") ?? "available",
          ...(xmlTag(block, "SnapshotType") === "automated" ? { automatic: true } : {}),
          ...(sizeRaw && /^\d+$/.test(sizeRaw) ? { sizeGb: Number(sizeRaw) } : {}),
        });
      }
      return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async takeSnapshot(input): Promise<ManagedCloudSnapshotEntry> {
      const clusterId = clusterIdOf(input.instanceId);
      const snapshotId = sanitizeAuroraIdentifier(input.snapshotId, 63);
      const xml = await query(input.region, {
        Action: "CreateDBClusterSnapshot",
        DBClusterIdentifier: clusterId,
        DBClusterSnapshotIdentifier: snapshotId,
      });
      return {
        id: xmlTag(xml, "DBClusterSnapshotIdentifier") ?? snapshotId,
        service: input.service,
        engine: xmlTag(xml, "Engine") ?? "aurora-postgresql",
        createdAt: xmlTag(xml, "SnapshotCreateTime") ?? now().toISOString(),
        status: xmlTag(xml, "Status") ?? "creating",
      };
    },

    async deleteSnapshot({ region, snapshotId }) {
      try {
        await query(region, {
          Action: "DeleteDBClusterSnapshot",
          DBClusterSnapshotIdentifier: snapshotId,
        });
        return "deleted";
      } catch (error) {
        if (error instanceof Error && /DBClusterSnapshotNotFound/i.test(error.message)) {
          return "already gone";
        }
        throw error;
      }
    },

    async readDatabase({ region, instance }): Promise<ManagedCloudDatabaseFacts> {
      const clusterId = clusterIdOf(instance);
      const cluster = await describeCluster(region, clusterId);
      // Throwaway drill/restore copies run at 0.5 ACU while active; use at least 0.5 ACU for hourly rate disclosure.
      const price = auroraMonthlyUsd({
        storageType: cluster.storageType,
        minAcu: Math.max(0.5, cluster.minAcu ?? 0.5),
        storageGb: cluster.storageGb,
        region,
      });
      return {
        size: "db.serverless",
        storageGb: cluster.storageGb,
        keepsDays: cluster.keepsDays,
        monthlyUsd: price.monthlyUsd,
        ...(cluster.engineVersion === undefined ? {} : { version: cluster.engineVersion }),
        ...(cluster.minAcu === undefined ? {} : { minAcu: cluster.minAcu }),
        ...(cluster.maxAcu === undefined ? {} : { maxAcu: cluster.maxAcu }),
        ...(cluster.secondsUntilAutoPause === undefined
          ? {}
          : { secondsUntilAutoPause: cluster.secondsUntilAutoPause }),
        storageType: cluster.storageType,
        clusterStatus: cluster.status,
        deletionProtection: cluster.deletionProtection,
      };
    },

    async listDatabaseCopies({
      region,
      instance,
      marks,
      namePrefix,
    }): Promise<readonly ManagedCloudDatabaseCopy[]> {
      const liveId = clusterIdOf(instance);
      const sanitizedPrefix =
        namePrefix === undefined ? undefined : sanitizeAuroraIdentifier(namePrefix, 60);
      const clusters = await listClusters(region);
      return clusters
        .filter((c) => {
          if (c.id === liveId || c.id === instance) return false;
          if (hasMarks(c.marks, marks)) return true;
          if (namePrefix !== undefined && c.id.startsWith(namePrefix)) return true;
          if (sanitizedPrefix !== undefined && c.id.startsWith(sanitizedPrefix)) return true;
          return false;
        })
        .map(
          (c): ManagedCloudDatabaseCopy => ({
            // Match `opscrew-copy` tag verbatim when present so cloud-copy.ts recognizes prefixed IDs.
            id: c.marks["opscrew-copy"] || c.id,
            marks: c.marks,
            ...(c.createdAt === undefined ? {} : { createdAt: c.createdAt }),
            kind: "server",
            state: c.status,
          }),
        );
    },

    async makeDatabaseCopy({
      region,
      instance,
      snapshotId,
      pointInTime,
      copyId,
      marks,
      task,
      onRequest,
      stop,
    }) {
      const goOn = () => {
        if (stop?.aborted === true) {
          throw new AwsProviderError("COMMAND_FAILED", "The restore was stopped.");
        }
      };
      const liveId = clusterIdOf(instance);
      const { group, subnets } = copyNetwork(task);
      const live = await describeCluster(region, liveId);
      const clusterCopyId = sanitizeAuroraIdentifier(copyId, 60);
      const writerInstanceId = `${clusterCopyId}-w`;
      const tags = tagParams(marks);
      goOn();
      onRequest?.("sent");

      // Step 1: Restore cluster volume (snapshot OR point-in-time) with isolated SG & 0.5..2 ACU.
      const restoreParams: Record<string, string> =
        pointInTime !== undefined
          ? {
              Action: "RestoreDBClusterToPointInTime",
              DBClusterIdentifier: clusterCopyId,
              SourceDBClusterIdentifier: liveId,
              RestoreToTime: pointInTime.replace(/\.\d+Z$/, "Z"),
              RestoreType: "full-copy",
              DBSubnetGroupName: subnets,
              "VpcSecurityGroupIds.VpcSecurityGroupId.1": group,
              ...(live.parameterGroupName === undefined
                ? {}
                : { DBClusterParameterGroupName: live.parameterGroupName }),
              "ServerlessV2ScalingConfiguration.MinCapacity": "0.5",
              "ServerlessV2ScalingConfiguration.MaxCapacity": "2",
              DeletionProtection: "false",
              CopyTagsToSnapshot: "false",
              ...tags,
            }
          : {
              Action: "RestoreDBClusterFromSnapshot",
              DBClusterIdentifier: clusterCopyId,
              SnapshotIdentifier: snapshotId,
              Engine: live.engine,
              ...(live.engineVersion === undefined ? {} : { EngineVersion: live.engineVersion }),
              DBSubnetGroupName: subnets,
              "VpcSecurityGroupIds.VpcSecurityGroupId.1": group,
              ...(live.parameterGroupName === undefined
                ? {}
                : { DBClusterParameterGroupName: live.parameterGroupName }),
              "ServerlessV2ScalingConfiguration.MinCapacity": "0.5",
              "ServerlessV2ScalingConfiguration.MaxCapacity": "2",
              DeletionProtection: "false",
              CopyTagsToSnapshot: "false",
              ...tags,
            };

      await query(region, restoreParams).catch((error: unknown) => {
        if (error instanceof Error && /returned HTTP 4\d\d:/.test(error.message)) {
          onRequest?.("refused");
        }
        throw error;
      });

      // Step 2: Wait for the restored cluster to reach `available`.
      const maxPolls = deps.maxPollAttempts ?? POLLS;
      await waitForCluster(region, clusterCopyId, (c) => c.status === "available", {
        maxPolls,
        pollMs: POLL_MS,
        ...(stop === undefined ? {} : { stop }),
        label: "restoring Aurora cluster",
      });

      // Step 3: Create the throwaway `db.serverless` writer instance (required before connecting!).
      goOn();
      await query(region, {
        Action: "CreateDBInstance",
        DBClusterIdentifier: clusterCopyId,
        DBInstanceIdentifier: writerInstanceId,
        DBInstanceClass: "db.serverless",
        Engine: live.engine,
        PubliclyAccessible: "false",
        CopyTagsToSnapshot: "false",
        ...tags,
      });

      // Step 4: Wait for writer instance `available` and confirm cluster writer endpoint.
      await waitForInstanceAvailable(region, writerInstanceId, stop);
      const ready = await waitForCluster(
        region,
        clusterCopyId,
        (c) => c.status === "available" && c.endpoint !== undefined && c.port !== undefined,
        {
          maxPolls,
          pollMs: POLL_MS,
          ...(stop === undefined ? {} : { stop }),
          label: "waiting for Aurora writer endpoint",
        },
      );
      return {
        instance: `${AURORA_INSTANCE_PREFIX}${clusterCopyId}`,
        host: ready.endpoint as string,
        port: ready.port as string,
      };
    },

    async deleteDatabaseCopy({ region, instance, copyId, marks }) {
      const liveId = clusterIdOf(instance);
      const clusters = await listClusters(region);
      const target = clusters.find(
        (c) =>
          c.id !== liveId &&
          hasMarks(c.marks, marks) &&
          (c.marks["opscrew-copy"] === copyId || c.id === sanitizeAuroraIdentifier(copyId, 60)),
      );
      if (target === undefined) return;
      if (target.status === "deleting") return;

      // Ordered teardown: DeleteDBInstance FIRST (all cluster member instances + expected writer),
      // wait until gone, THEN DeleteDBCluster SECOND with SkipFinalSnapshot = true.
      const membersToDelete = [...new Set([...target.members, `${target.id}-w`])];
      for (const memberId of membersToDelete) {
        const status = await describeInstanceStatus(region, memberId);
        if (status === undefined) continue;
        if (status !== "deleting") {
          await query(region, {
            Action: "DeleteDBInstance",
            DBInstanceIdentifier: memberId,
            SkipFinalSnapshot: "true",
            DeleteAutomatedBackups: "true",
          }).catch((error: unknown) => {
            if (error instanceof Error && /DBInstanceNotFound/i.test(error.message)) return;
            throw error;
          });
        }
        await waitForInstanceGone(region, memberId);
      }

      await query(region, {
        Action: "DeleteDBCluster",
        DBClusterIdentifier: target.id,
        SkipFinalSnapshot: "true",
      }).catch((error: unknown) => {
        if (error instanceof Error && /DBClusterNotFound/i.test(error.message)) return;
        throw error;
      });
    },

    async prepareDatabaseDestroy({
      region,
      instance,
      deleteData,
    }: ManagedCloudDatabase & {
      readonly deleteData?: boolean;
      readonly finalSnapshotId?: string;
    }): Promise<ManagedCloudDatabaseDestroyResult> {
      const clusterId = clusterIdOf(instance);
      let cluster: AuroraClusterRecord;
      try {
        cluster = await describeCluster(region, clusterId);
      } catch (error) {
        if (error instanceof Error && /DBClusterNotFound/i.test(error.message)) {
          return {};
        }
        throw error;
      }

      let disabledDeletionProtection = false;
      if (cluster.deletionProtection) {
        await query(region, {
          Action: "ModifyDBCluster",
          DBClusterIdentifier: clusterId,
          DeletionProtection: "false",
          ApplyImmediately: "true",
        });
        await waitForCluster(
          region,
          clusterId,
          (c) => c.status === "available" && !c.deletionProtection,
          {
            maxPolls: deps.maxPollAttempts ?? MODIFY_POLLS,
            pollMs: MODIFY_POLL_MS,
            label: "disabling Aurora cluster deletion protection",
          },
        );
        disabledDeletionProtection = true;
      }

      const warnings: string[] = [];
      if (deleteData !== true) {
        warnings.push(
          `Aurora cluster destroy keeps a final cluster snapshot billed at $${AURORA_RATES_USD.standard.backupExcessGbMonthly}/GB-month until you delete it (use \`opscrew snapshot delete <id>\` or delete it in the AWS RDS console).`,
        );
      }
      return {
        ...(disabledDeletionProtection
          ? {
              disabledDeletionProtection,
              restoreProtection: async () => {
                const now = await describeCluster(region, clusterId).catch((error: unknown) => {
                  if (error instanceof Error && /DBClusterNotFound/i.test(error.message)) return;
                  throw error;
                });
                if (now === undefined || now.status === "deleting") return;
                await query(region, {
                  Action: "ModifyDBCluster",
                  DBClusterIdentifier: clusterId,
                  DeletionProtection: "true",
                  ApplyImmediately: "true",
                });
              },
            }
          : {}),
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    },
  };

  return methods;
}
