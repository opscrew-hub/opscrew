/**
 * MongoDB Atlas at work (feature 114, D4, T11415 and T11416), through its Admin API:
 * - the app's logins, `opscrew_a` and `opscrew_b` by turns or its role at AWS, which open the app's
 *   own cluster alone;
 * - Cloud Backup's snapshots;
 * - the throwaway cluster of a restore or a drill (ADR 0034), in the same project, so that the app's
 *   private network reaches it: the smallest tier that holds the app's disk, with OpsCrew's marks in
 *   its tags and a login of its own. Users of Atlas belong to the project and not to a cluster, so a
 *   password set for a copy would be the app's too;
 * - what a destroy has to do first: termination protection.
 */
import type {
  ManagedCloudConnectorDeps,
  ManagedCloudCopyLogin,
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
  ATLAS_COPY_LOGIN_HOURS,
  ATLAS_DEFAULT_MONGO_MAJOR_VERSION,
  ATLAS_DEFAULT_STORAGE_GB,
  ATLAS_DEFAULT_TIER,
  ATLAS_DUAL_USER_A,
  ATLAS_DUAL_USER_B,
  ATLAS_S3_EXPORT_GB_USD,
  ATLAS_SNAPSHOT_KEEPS_DAYS,
  ATLAS_TIERS,
  type AtlasSnapshotInfo,
  atlasCopyLogin,
  atlasCopyName,
  atlasCopyTier,
  atlasMarks,
  atlasMonthlyUsd,
  atlasRegionForAws,
  atlasTags,
  createAtlasClient,
  isAtlasCopyName,
  parseAtlasInstanceId,
} from "./atlas";
import { AwsProviderError } from "./connector";

/** How often Atlas is asked whether a cluster or a restore is done: for two hours at most. */
const ATLAS_POLL_MS = 10_000;
const ATLAS_POLLS = 720;
/** The mark of a copy that has its `copyId`. */
const OWN_ID = "opscrew-copy";
/** The app's database on its cluster, as the output `database_name` has it. */
const DATABASE = "app";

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

/** A snapshot as every cloud's are listed. */
const entryOf = (one: AtlasSnapshotInfo, service: string, now: Date): ManagedCloudSnapshotEntry => {
  const status = one.status.toLowerCase();
  return {
    id: one.id,
    ...(one.description ? { name: one.description } : {}),
    service,
    engine: "mongodb",
    createdAt: one.createdAt || now.toISOString(),
    status: status === "completed" ? "available" : status,
    ...(one.snapshotType === "scheduled" ? { automatic: true } : {}),
    ...(one.expiresAt === undefined ? {} : { expiresAt: one.expiresAt }),
    ...(typeof one.storageSizeBytes === "number"
      ? { sizeGb: Math.max(1, Math.round(one.storageSizeBytes / 1024 ** 3)) }
      : {}),
  };
};

/** Whether all of `marks` are among those `found`. */
const hasAll = (found: ManagedCloudMarks, marks: ManagedCloudMarks) =>
  Object.keys(marks).length > 0 &&
  Object.entries(marks).every(([name, value]) => found[name] === value);

/** Creates the MongoDB Atlas runtime operation handlers wired into `createAwsConnector`. */
export function awsAtlasCopies(tools: AtlasCopiesTools) {
  const client = createAtlasClient(tools.deps, tools.sleep);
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

  /**
   * Waits until the copy `clusterName` is ready, and with `privately` until the app's network reaches
   * it too: its address there.
   */
  const waitForCopy = async (
    projectId: string,
    clusterName: string,
    o: { readonly privately: boolean; readonly stop: AbortSignal | undefined },
  ) => {
    let idle = false;
    for (let poll = 0; poll < maxPolls; poll++) {
      if (o.stop?.aborted === true) {
        throw new AwsProviderError("COMMAND_FAILED", "Stopped waiting for MongoDB Atlas cluster.");
      }
      const cluster = await client.getCluster(projectId, clusterName);
      idle = cluster?.stateName === "IDLE";
      const address = bareSrvHost(cluster?.privateSrvAddress ?? "");
      if (idle && (!o.privately || address !== "")) return address;
      await tools.sleep(ATLAS_POLL_MS);
    }
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      idle
        ? `MongoDB Atlas gave the throwaway cluster ${clusterName} no private address, and nothing in the app's network reaches a public one.`
        : `Timed out waiting for MongoDB Atlas cluster ${clusterName} to be ready.`,
    );
  };

  return {
    async setDatabasePassword(input: {
      readonly region: string;
      readonly instance: string;
      readonly user: string;
      readonly password: string;
    }): Promise<void> {
      const { projectId, clusterName, isCopy } = parseOrThrow(input.instance);
      // It would be the password of the app's own login too: `copyLogin` makes one of the copy's.
      if (isCopy) throw new Error("a throwaway cluster at Atlas has no users of its own");
      const role = input.user.startsWith("arn:");
      await client.upsertUser({
        projectId,
        username: input.user,
        ...(role ? {} : { password: input.password }),
        databaseName: DATABASE,
        clusters: [clusterName],
      });
    },

    /** The login of the throwaway cluster `copyId`, which Atlas also deletes by itself. */
    copyLogin(
      input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
    ): ManagedCloudCopyLogin {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const serverName = atlasCopyName(input.copyId);
      const username = atlasCopyLogin(input.copyId);
      return {
        username,
        serverName,
        hours: ATLAS_COPY_LOGIN_HOURS,
        async open({ password, opens }) {
          const until = tools.now().getTime() + ATLAS_COPY_LOGIN_HOURS * 3_600_000;
          await client.upsertUser({
            projectId,
            username,
            password,
            databaseName: DATABASE,
            clusters: opens.map((one) => (one === "app" ? clusterName : serverName)),
            deleteAfterDate: new Date(until).toISOString(),
            labels: atlasTags(input.marks),
          });
        },
        close: () => client.deleteDatabaseUser(projectId, username),
      };
    },

    databaseDualUsers(input: {
      readonly region: string;
      readonly instance: string;
      readonly databaseName?: string;
    }): ManagedCloudDatabaseDualUsers | undefined {
      const parsed = parseAtlasInstanceId(input.instance);
      if (parsed === undefined || parsed.isCopy) return undefined;
      const { projectId, clusterName } = parsed;
      const databaseName = input.databaseName ?? DATABASE;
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
          const clusters = [clusterName];
          await client.upsertUser({ projectId, username, password, databaseName, clusters });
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
        .map((one) => entryOf(one, input.service ?? "mongodb-atlas-aws", tools.now()))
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
        retentionInDays: ATLAS_SNAPSHOT_KEEPS_DAYS,
      });
      const until = Date.parse(created.createdAt) + ATLAS_SNAPSHOT_KEEPS_DAYS * 86_400_000;
      return entryOf(
        {
          expiresAt: new Date(until).toISOString(),
          ...created,
          id: created.id || input.snapshotId,
          description: input.snapshotId,
        },
        input.service,
        tools.now(),
      );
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
      const storageGb = cluster.diskSizeGB ?? ATLAS_DEFAULT_STORAGE_GB;
      const schedule =
        cluster.backupEnabled === false
          ? undefined
          : await client.getBackupSchedule(projectId, clusterName);
      const copyTier = atlasCopyTier(storageGb);
      return {
        size: tier,
        storageGb,
        keepsDays: schedule?.dailyKeepsDays ?? 0,
        restoreWindowDays: schedule?.restoreWindowDays ?? 0,
        snapshotKeepsDays: ATLAS_SNAPSHOT_KEEPS_DAYS,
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
        ...(copyTier === undefined
          ? {}
          : {
              copy: {
                size: copyTier,
                storageGb,
                hourlyUsd: atlasMonthlyUsd({ tier: copyTier, region: input.region }).hourlyUsd,
                includedGb: ATLAS_TIERS[copyTier].defaultStorageGb,
              },
            }),
      };
    },

    async listDatabaseCopies(
      input: ManagedCloudDatabase & {
        readonly marks: ManagedCloudMarks;
        readonly namePrefix?: string;
      },
    ): Promise<readonly ManagedCloudDatabaseCopy[]> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const clusters = (await client.listClusters(projectId)).filter(
        // Never the live cluster itself, whatever its tags say.
        ({ name, stateName }) => name !== clusterName && stateName !== "DELETED",
      );
      const out: ManagedCloudDatabaseCopy[] = [];
      const add = (
        name: string,
        tags: Readonly<Record<string, string>> | undefined,
        nameOf: (copyId: string) => string,
        rest: Pick<ManagedCloudDatabaseCopy, "kind" | "state">,
      ) => {
        const marks = atlasMarks(tags ?? {});
        const own = marks[OWN_ID];
        if (!hasAll(marks, input.marks) && !isAtlasCopyName(name)) return;
        // One that somebody gave a copy's tags isn't that copy.
        const id = own !== undefined && nameOf(own) === name ? own : name;
        out.push({
          id,
          marks,
          ...(id === name ? {} : { name }),
          ...(isAtlasCopyName(name) ? { namedAsCopy: true as const } : {}),
          ...rest,
        });
      };
      for (const { name, tags, stateName: state } of clusters) {
        add(name, tags, atlasCopyName, { kind: "server", state });
      }
      // The login of a copy whose cluster is gone, or isn't there yet, has to go too.
      for (const { username, labels } of await client.listDatabaseUsers(projectId)) {
        const id = atlasMarks(labels ?? {})[OWN_ID];
        if (!isAtlasCopyName(username) || out.some((one) => one.id === id)) continue;
        add(username, labels, atlasCopyLogin, { kind: "login" });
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
      const copyClusterName = atlasCopyName(input.copyId);

      const live = await client.getCluster(projectId, clusterName);
      const majorVersion =
        live?.mongoDBVersion?.split(".").slice(0, 2).join(".") ?? ATLAS_DEFAULT_MONGO_MAJOR_VERSION;
      const diskSizeGB = Math.max(
        ATLAS_DEFAULT_STORAGE_GB,
        live?.diskSizeGB ?? ATLAS_DEFAULT_STORAGE_GB,
      );

      const instanceSize = atlasCopyTier(diskSizeGB);
      if (instanceSize === undefined) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `The app's cluster has a disk of ${diskSizeGB} GB, and OpsCrew knows no tier of MongoDB Atlas that a copy of it fits. Nothing was made.`,
          {
            hint: "Restore the snapshot into a new cluster in MongoDB Atlas's own console (Backup).",
          },
        );
      }

      checkStop();
      input.onRequest?.("sent");
      try {
        // In the same project it gets the app's private network, and no public access.
        await client.createCluster(projectId, {
          name: copyClusterName,
          regionName: atlasRegionForAws(input.region),
          instanceSize,
          diskSizeGB,
          mongoDBMajorVersion: majorVersion,
          tags: atlasTags(input.marks),
        });
      } catch (error) {
        if (error instanceof AwsProviderError && error.status !== undefined && error.status < 500) {
          input.onRequest?.("refused");
        }
        throw error;
      }

      await waitForCopy(projectId, copyClusterName, { privately: false, stop: input.stop });

      // Trigger Atlas Cloud Backup restore job (snapshot or Continuous PITR) into the copy.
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

      // The address in the app's own network can come minutes after the cluster is ready.
      const host = await waitForCopy(projectId, copyClusterName, {
        privately: true,
        stop: input.stop,
      });
      return {
        instance: `${ATLAS_COPY_INSTANCE_PREFIX}${projectId}:${copyClusterName}`,
        host,
        port: "0",
      };
    },

    async deleteDatabaseCopy(
      input: ManagedCloudDatabase & { readonly copyId: string; readonly marks: ManagedCloudMarks },
    ): Promise<void> {
      const { projectId, clusterName } = parseOrThrow(input.instance);
      const name = atlasCopyName(input.copyId);
      if (input.copyId === input.instance || name === clusterName) {
        throw new AwsProviderError(
          "INVALID_INPUT",
          `Refusing to delete live MongoDB Atlas cluster "${clusterName}" as a throwaway copy.`,
        );
      }
      const existing = await client.getCluster(projectId, name);
      if (existing !== undefined && !hasAll(atlasMarks(existing.tags ?? {}), input.marks)) {
        throw new AwsProviderError(
          "PHASE_PRECONDITION",
          `Refusing to delete MongoDB Atlas cluster "${name}": it does not carry OpsCrew's throwaway copy tags.`,
        );
      }
      // The login goes first, but never keeps the cluster, which costs money: it is listed alone too.
      try {
        await client.deleteDatabaseUser(projectId, atlasCopyLogin(input.copyId));
      } catch (error) {
        const { code, hint, status } = error as Partial<AwsProviderError>;
        throw new AwsProviderError(
          code ?? "PROVIDER_ERROR",
          `MongoDB Atlas didn't delete the copy's login ${atlasCopyLogin(input.copyId)}: ${error instanceof Error ? error.message : String(error)}`,
          { ...(hint === undefined ? {} : { hint }), ...(status === undefined ? {} : { status }) },
        );
      } finally {
        if (existing !== undefined && !/^DELET/.test(existing.stateName)) {
          await client.deleteCluster(projectId, name);
        }
      }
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
      let restoreProtection: (() => Promise<void>) | undefined;

      const cluster = await client.getCluster(projectId, clusterName);
      if (cluster?.terminationProtectionEnabled === true) {
        await client.setTerminationProtection(projectId, clusterName, false);
        restoreProtection = async () => {
          const now = await client.getCluster(projectId, clusterName);
          if (now === undefined || /^DELET/.test(now.stateName)) return;
          await client.setTerminationProtection(projectId, clusterName, true);
        };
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
        ...(restoreProtection === undefined
          ? {}
          : { disabledDeletionProtection: true, restoreProtection }),
        ...(snaps.length > 0
          ? {
              remainingSnapshots: snaps.map((one) => entryOf(one, input.service, tools.now())),
            }
          : {}),
        warnings,
      };
    },
  };
}
