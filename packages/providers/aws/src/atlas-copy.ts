/**
 * Wave 4 MongoDB Atlas on AWS runtime operations (Feature 114, D4, T11415 & T11416):
 * - Out-of-band SCRAM-SHA-256 user creation & zero-downtime dual-user rotation (`opscrew_a` /
 *   `opscrew_b`) and `MONGODB-AWS` IAM role user registration (zero passwords in `.tfstate`).
 * - Cloud Backup snapshot listing, on-demand snapshot creation, and manual snapshot deletion.
 * - Restore (snapshot & Continuous PITR) and ADR 0034 restore drill via an isolated throwaway
 *   `M10` cluster in the same Atlas project (zero public IP access list, private peering /
 *   PrivateLink inherited at project level, `~$0.08/hr` disclosed before approval), verified by
 *   the in-VPC MongoDB data task and deleted on every outcome.
 * - Destroy preparation: disables `terminationProtectionEnabled` after destroy approval and warns
 *   about Cloud Backup retention and optional final S3 export (`$0.125/GB`) before deletion.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseDestroyResult,
  ManagedCloudDatabaseDualUsers,
  ManagedCloudDatabaseFacts,
  ManagedCloudMarks,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import { isAwsAtlasDedicatedTier } from "@opscrew/plan-schema";
import {
  ATLAS_COPY_INSTANCE_PREFIX,
  ATLAS_DEFAULT_MONGO_MAJOR_VERSION,
  ATLAS_DEFAULT_RETENTION_DAYS,
  ATLAS_DEFAULT_STORAGE_GB,
  ATLAS_DEFAULT_TIER,
  ATLAS_DRILL_M10_HOURLY_USD,
  ATLAS_DUAL_USER_A,
  ATLAS_DUAL_USER_B,
  ATLAS_S3_EXPORT_GB_USD,
  atlasMonthlyUsd,
  atlasRegionForAws,
  createAtlasClient,
  parseAtlasInstanceId,
} from "./atlas";
import { AwsProviderError } from "./connector";

const ATLAS_POLL_MS = 10_000;
const ATLAS_POLLS = 180;

export interface AtlasCopiesTools {
  readonly deps: ManagedCloudConnectorDeps;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
}

/** Strips `mongodb+srv://` or `mongodb://` prefix to produce a bare SRV hostname for the data task. */
function bareSrvHost(uri: string): string {
  return uri
    .trim()
    .replace(/^mongodb(?:\+srv)?:\/\//i, "")
    .replace(/\/.*$/, "");
}

/** Atlas cluster names allow 1–64 ASCII letters, digits, and hyphens. */
function sanitizeAtlasClusterName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  if (cleaned === "") {
    throw new AwsProviderError("INVALID_INPUT", `Invalid Atlas copy cluster name "${raw}".`);
  }
  return cleaned.slice(0, 64);
}

/** Creates the MongoDB Atlas runtime operation handlers wired into `createAwsConnector`. */
export function awsAtlasCopies(tools: AtlasCopiesTools) {
  const client = createAtlasClient(tools.deps);
  const maxPolls = tools.deps.maxPollAttempts ?? ATLAS_POLLS;

  const parseOrThrow = (raw: string) => {
    const parsed = parseAtlasInstanceId(raw);
    if (parsed === undefined) {
      throw new AwsProviderError(
        "INVALID_INPUT",
        `Expected an atlas:<projectId>:<clusterName> database identifier (got "${raw}").`,
      );
    }
    return parsed;
  };

  const waitClusterState = async (
    projectId: string,
    clusterName: string,
    targetStates: readonly string[],
    stop?: AbortSignal,
  ) => {
    for (let poll = 0; poll < maxPolls; poll++) {
      if (stop?.aborted === true) {
        throw new AwsProviderError("COMMAND_FAILED", "Stopped waiting for MongoDB Atlas cluster.");
      }
      const cluster = await client.getCluster(projectId, clusterName);
      if (cluster !== undefined && targetStates.includes(cluster.stateName)) {
        return cluster;
      }
      await tools.sleep(ATLAS_POLL_MS);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `Timed out waiting for MongoDB Atlas cluster ${clusterName} to reach ${targetStates.join("/")}.`,
    );
  };

  return {
    async setDatabasePassword(input: {
      readonly region: string;
      readonly instance: string;
      readonly user: string;
      readonly password: string;
    }): Promise<void> {
      const { projectId } = parseOrThrow(input.instance);
      // When `user` is an AWS IAM role ARN, register MONGODB-AWS role auth instead of SCRAM.
      if (input.user.startsWith("arn:")) {
        await client.upsertAwsIamUser({
          projectId,
          roleArn: input.user,
          databaseName: "app",
        });
        return;
      }
      tools.deps.redactor.addLiteral(input.password, "database-password");
      await client.upsertScramUser({
        projectId,
        username: input.user,
        password: input.password,
        databaseName: "app",
      });
    },

    databaseDualUsers(input: {
      readonly region: string;
      readonly instance: string;
      readonly databaseName?: string;
    }): ManagedCloudDatabaseDualUsers | undefined {
      const { projectId, isCopy } = parseAtlasInstanceId(input.instance) ?? {};
      if (projectId === undefined || isCopy === true) return undefined;
      const databaseName = input.databaseName ?? "app";
      return {
        names: [ATLAS_DUAL_USER_A, ATLAS_DUAL_USER_B],
        async list() {
          const users = await client.listDatabaseUsers(projectId);
          return users.map((u) => ({
            username: u.username,
            ...(u.awsIAMType === undefined ? {} : { awsIamType: u.awsIAMType }),
          }));
        },
        async upsert({ username, password }) {
          tools.deps.redactor.addLiteral(password, "database-password");
          await client.upsertScramUser({ projectId, username, password, databaseName });
        },
        async remove(username) {
          await client.deleteDatabaseUser(projectId, username, "admin");
        },
      };
    },

    async listSnapshots(input: {
      readonly region: string;
      readonly identifierPrefix: string;
      readonly service?: string;
    }): Promise<readonly ManagedCloudSnapshotEntry[]> {
      const { projectId, clusterName } = parseOrThrow(input.identifierPrefix);
      const snaps = await client.listSnapshots(projectId, clusterName);
      return snaps
        .map((s): ManagedCloudSnapshotEntry => {
          const normalizedStatus = s.status.toLowerCase();
          const status = normalizedStatus === "completed" ? "available" : normalizedStatus;
          return {
            id: s.id,
            ...(s.description ? { name: s.description } : {}),
            service: input.service ?? "mongodb-atlas-aws",
            engine: "mongodb",
            createdAt: s.createdAt || tools.now().toISOString(),
            status,
            ...(s.snapshotType === "scheduled" ? { automatic: true } : {}),
            ...(typeof s.storageSizeBytes === "number"
              ? { sizeGb: Math.max(1, Math.round(s.storageSizeBytes / 1024 ** 3)) }
              : {}),
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async takeSnapshot(input: {
      readonly region: string;
      readonly service: string;
      readonly instanceId: string;
      readonly snapshotId: string;
    }): Promise<ManagedCloudSnapshotEntry> {
      const { projectId, clusterName } = parseOrThrow(input.instanceId);
      const created = await client.takeSnapshot(projectId, clusterName, {
        description: input.snapshotId,
        retentionInDays: ATLAS_DEFAULT_RETENTION_DAYS,
      });
      const normalizedStatus = created.status.toLowerCase();
      return {
        id: created.id || input.snapshotId,
        name: input.snapshotId,
        service: input.service,
        engine: "mongodb",
        createdAt: created.createdAt || tools.now().toISOString(),
        status: normalizedStatus === "completed" ? "available" : normalizedStatus,
      };
    },

    async deleteSnapshot(
      input: ManagedCloudDatabase & { readonly snapshotId: string },
    ): Promise<"deleted" | "already gone"> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      return client.deleteSnapshot(projectId, clusterName, input.snapshotId);
    },

    async readDatabase(input: ManagedCloudDatabase): Promise<ManagedCloudDatabaseFacts> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const cluster = await client.getCluster(projectId, clusterName);
      if (cluster === undefined) {
        throw new AwsProviderError(
          "NOT_FOUND",
          `MongoDB Atlas cluster ${clusterName} was not found in project ${projectId}.`,
        );
      }
      const rawTier = (cluster.instanceSize ?? ATLAS_DEFAULT_TIER).toUpperCase();
      const tier = isAwsAtlasDedicatedTier(rawTier) ? rawTier : ATLAS_DEFAULT_TIER;
      const privateLink =
        cluster.privateSrvAddress !== undefined && cluster.privateSrvAddress.includes("-pl-");
      const users = await client.listDatabaseUsers(projectId);
      const iamAuth = users.some((u) => u.awsIAMType === "ROLE");
      const price = atlasMonthlyUsd({ tier, privateLink, region: input.region });
      return {
        size: tier,
        storageGb: cluster.diskSizeGB ?? ATLAS_DEFAULT_STORAGE_GB,
        keepsDays: cluster.backupEnabled === false ? 0 : ATLAS_DEFAULT_RETENTION_DAYS,
        monthlyUsd: price.monthlyUsd,
        ...(cluster.mongoDBVersion ? { version: cluster.mongoDBVersion } : {}),
        clusterStatus: cluster.stateName,
        deletionProtection: cluster.terminationProtectionEnabled === true,
        staysOpen: true,
        atlasProjectId: projectId,
        atlasClusterName: clusterName,
        atlasTier: tier,
        atlasPrivateLink: privateLink,
        atlasIamAuth: iamAuth,
        copyHourlyUsd: ATLAS_DRILL_M10_HOURLY_USD,
      };
    },

    async listDatabaseCopies(
      input: ManagedCloudDatabase & {
        readonly marks: ManagedCloudMarks;
        readonly namePrefix?: string;
      },
    ): Promise<readonly ManagedCloudDatabaseCopy[]> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const clusters = await client.listClusters(projectId);
      const out: ManagedCloudDatabaseCopy[] = [];
      for (const c of clusters) {
        // Never treat the live cluster itself as a throwaway copy.
        if (c.name === clusterName) continue;
        if (c.stateName === "DELETED") continue;
        const tags = c.tags ?? {};
        const hasAllMarks =
          Object.keys(input.marks).length > 0 &&
          Object.entries(input.marks).every(([k, v]) => tags[k] === v);
        const matchesPrefix =
          input.namePrefix !== undefined &&
          input.namePrefix !== "" &&
          c.name.startsWith(input.namePrefix);
        if (!hasAllMarks && !matchesPrefix) continue;
        out.push({
          id: c.name,
          marks: tags,
          kind: "server",
          state: c.stateName,
        });
      }
      return out;
    },

    async makeDatabaseCopy(
      input: ManagedCloudDatabase & {
        readonly snapshotId: string;
        readonly takenAt: string;
        readonly pointInTime?: string;
        readonly copyId: string;
        readonly marks: ManagedCloudMarks;
        readonly task: unknown;
        readonly onRequest?: (what: "sent" | "refused") => void;
        readonly stop?: AbortSignal;
      },
    ): Promise<{ readonly instance: string; readonly host: string; readonly port: string }> {
      const checkStop = () => {
        if (input.stop?.aborted === true) {
          throw new AwsProviderError("COMMAND_FAILED", "The restore was stopped.");
        }
      };
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const copyClusterName = sanitizeAtlasClusterName(input.copyId);
      if (copyClusterName === clusterName) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `Throwaway copy name "${copyClusterName}" must not equal the live cluster name.`,
        );
      }

      const live = await client.getCluster(projectId, clusterName);
      const majorVersion =
        live?.mongoDBVersion?.split(".").slice(0, 2).join(".") ?? ATLAS_DEFAULT_MONGO_MAJOR_VERSION;
      const diskSizeGB = Math.max(
        ATLAS_DEFAULT_STORAGE_GB,
        live?.diskSizeGB ?? ATLAS_DEFAULT_STORAGE_GB,
      );

      checkStop();
      input.onRequest?.("sent");
      try {
        // Isolated throwaway M10 cluster (~$0.08/hr) in the same project: inherits private
        // VPC Peering / PrivateLink with zero public IP access list entries.
        await client.createCluster(projectId, {
          name: copyClusterName,
          regionName: atlasRegionForAws(input.region),
          instanceSize: "M10",
          diskSizeGB,
          mongoDBMajorVersion: majorVersion,
          tags: input.marks,
        });
      } catch (error) {
        if (error instanceof AwsProviderError && error.status !== undefined && error.status < 500) {
          input.onRequest?.("refused");
        }
        throw error;
      }

      const created = await waitClusterState(projectId, copyClusterName, ["IDLE"], input.stop);

      // Trigger Atlas Cloud Backup restore job (snapshot or Continuous PITR) into the throwaway M10.
      const restoreJob =
        input.pointInTime !== undefined
          ? await client.createRestoreJob(projectId, clusterName, {
              deliveryType: "pointInTime",
              pointInTimeUTCSeconds: Math.floor(Date.parse(input.pointInTime) / 1000),
              targetGroupId: projectId,
              targetClusterName: copyClusterName,
            })
          : await client.createRestoreJob(projectId, clusterName, {
              deliveryType: "automated",
              snapshotId: input.snapshotId,
              targetGroupId: projectId,
              targetClusterName: copyClusterName,
            });

      let restoreFinished = false;
      for (let poll = 0; poll < maxPolls; poll++) {
        checkStop();
        const status = await client.getRestoreJob(projectId, clusterName, restoreJob.id);
        if (status.failed === true || status.cancelled === true) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `MongoDB Atlas restore job ${restoreJob.id} failed: ${status.errorMessage ?? "unknown error"}.`,
          );
        }
        if (status.finished === true) {
          restoreFinished = true;
          break;
        }
        await tools.sleep(ATLAS_POLL_MS);
      }
      if (!restoreFinished) {
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          `MongoDB Atlas restore job ${restoreJob.id} did not finish within ${maxPolls} polls; refusing to read partial or empty data from throwaway cluster ${copyClusterName}.`,
        );
      }

      const ready = await waitClusterState(projectId, copyClusterName, ["IDLE"], input.stop);
      const srv =
        ready.privateSrvAddress ??
        created.privateSrvAddress ??
        ready.srvAddress ??
        created.srvAddress;
      if (srv === undefined || srv.trim() === "") {
        throw new AwsProviderError(
          "PROVIDER_ERROR",
          `MongoDB Atlas throwaway cluster ${copyClusterName} became IDLE without a connection SRV address.`,
        );
      }
      return {
        instance: `${ATLAS_COPY_INSTANCE_PREFIX}${projectId}:${copyClusterName}`,
        host: bareSrvHost(srv),
        port: "0",
      };
    },

    async deleteDatabaseCopy(
      input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
    ): Promise<void> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const parsedCopy = parseAtlasInstanceId(input.copyId);
      if (parsedCopy !== undefined && !parsedCopy.isCopy) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `Refusing to delete live MongoDB Atlas cluster "${parsedCopy.clusterName}" as a throwaway copy.`,
        );
      }
      const copyClusterName = sanitizeAtlasClusterName(parsedCopy?.clusterName ?? input.copyId);
      if (copyClusterName === clusterName) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `Refusing to delete live MongoDB Atlas cluster "${clusterName}" as a throwaway copy.`,
        );
      }
      const existing = await client.getCluster(projectId, copyClusterName);
      if (
        existing === undefined ||
        existing.stateName === "DELETING" ||
        existing.stateName === "DELETED"
      ) {
        return;
      }
      const tags = existing.tags ?? {};
      const markEntries = Object.entries(input.marks);
      if (markEntries.length > 0 && !markEntries.every(([k, v]) => tags[k] === v)) {
        throw new AwsProviderError(
          "PHASE_PRECONDITION",
          `Refusing to delete MongoDB Atlas cluster "${copyClusterName}": it does not carry OpsCrew's throwaway copy tags.`,
        );
      }
      await client.deleteCluster(projectId, copyClusterName);
    },

    async prepareDatabaseDestroy(
      input: ManagedCloudDatabase & {
        readonly deleteData?: boolean;
        readonly finalSnapshotId?: string;
      },
    ): Promise<ManagedCloudDatabaseDestroyResult> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      // B1: MongoDB Atlas permanently deletes all Cloud Backup snapshots when a cluster/project is
      // destroyed. Never disable termination protection or proceed without explicit `--delete-data`.
      if (input.deleteData !== true) {
        throw new AwsProviderError(
          "PHASE_PRECONDITION",
          `Refusing to destroy MongoDB Atlas cluster "${clusterName}" without --delete-data: MongoDB Atlas permanently deletes all Cloud Backup snapshots when a cluster and project are destroyed. Nothing was deleted and termination protection was not changed.`,
          {
            hint: `Take and export a snapshot first (\`npx opscrew snapshot\`, then export it to S3 in Atlas at $${ATLAS_S3_EXPORT_GB_USD.toFixed(3)}/GB if you need to keep a copy), then re-run \`npx opscrew destroy --delete-data\`.`,
          },
        );
      }
      const warnings: string[] = [];
      let disabledDeletionProtection = false;

      const cluster = await client.getCluster(projectId, clusterName);
      if (cluster?.terminationProtectionEnabled === true) {
        await client.setTerminationProtection(projectId, clusterName, false);
        disabledDeletionProtection = true;
      }

      const snaps = await client.listSnapshots(projectId, clusterName).catch(() => []);
      if (snaps.length > 0) {
        warnings.push(
          `MongoDB Atlas holds ${snaps.length} Cloud Backup snapshot${snaps.length === 1 ? "" : "s"} for ${clusterName}. Deleting the Atlas cluster/project permanently deletes its Cloud Backups unless you export a final snapshot to S3 first ($${ATLAS_S3_EXPORT_GB_USD.toFixed(3)}/GB in Atlas).`,
        );
      } else {
        warnings.push(
          `Deleting MongoDB Atlas cluster ${clusterName} and its project removes all Atlas Cloud Backups; export a final snapshot to S3 ($${ATLAS_S3_EXPORT_GB_USD.toFixed(3)}/GB) beforehand if you need an archive.`,
        );
      }

      return {
        ...(disabledDeletionProtection ? { disabledDeletionProtection: true } : {}),
        ...(snaps.length > 0
          ? {
              remainingSnapshots: snaps.map((s) => ({
                id: s.id,
                ...(s.description ? { name: s.description } : {}),
                service: input.service,
                engine: "mongodb",
                createdAt: s.createdAt,
                status:
                  s.status.toLowerCase() === "completed" ? "available" : s.status.toLowerCase(),
              })),
            }
          : {}),
        warnings,
      };
    },
  };
}
