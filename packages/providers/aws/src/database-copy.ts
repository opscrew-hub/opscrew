/**
 * An app's RDS database and its throwaway copies (feature 104, plan.md decisions 6 and 7): what a
 * restore drill makes, finds again and deletes. A copy is ours only by its tags.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudConnectorDeps,
  ManagedCloudDatabase,
  ManagedCloudMarks,
} from "@opscrew/contracts";
import { AwsProviderError, xmlBlocks, xmlTag } from "./connector";
import { awsDatabaseMonthlyUsd } from "./pricing";

/** How often RDS is asked about a copy: every 15 seconds, for two hours at most. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The polls in a row without an answer after which the wait ends. */
const SILENT_POLLS = 8;
/** 100 servers a page: far more than an account has. */
const PAGES = 50;
/** The states a server doesn't leave by itself. */
const FAILED = /^(?:failed|incompatible-|restore-error|inaccessible-|storage-full|stopped)/;

type Query = (region: string, params: Record<string, string>) => Promise<string>;

/** One server as RDS lists it. */
interface Server {
  readonly id: string;
  readonly status: string;
  readonly size: string;
  readonly storageGb: number;
  readonly keepsDays: number;
  readonly version?: string;
  readonly host?: string;
  readonly port?: string;
  readonly createdAt?: string;
  readonly marks: ManagedCloudMarks;
}

function server(block: string): Server {
  // A change that waits has the same names as what the server has now.
  const its = block.replace(/<PendingModifiedValues>[\s\S]*?<\/PendingModifiedValues>/g, "");
  const [host, port, createdAt, version] = [
    "Address",
    "Port",
    "InstanceCreateTime",
    "EngineVersion",
  ].map((name) => xmlTag(its, name));
  return {
    id: xmlTag(its, "DBInstanceIdentifier") ?? "",
    status: xmlTag(its, "DBInstanceStatus") ?? "unknown",
    size: xmlTag(its, "DBInstanceClass") ?? "",
    storageGb: Number(xmlTag(its, "AllocatedStorage") ?? 0),
    keepsDays: Number(xmlTag(its, "BackupRetentionPeriod") ?? 0),
    ...(version === undefined ? {} : { version }),
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(createdAt === undefined ? {} : { createdAt }),
    marks: Object.fromEntries(
      xmlBlocks(its, "Tag").map((tag) => [xmlTag(tag, "Key") ?? "", xmlTag(tag, "Value") ?? ""]),
    ),
  };
}

const hasMarks = (its: ManagedCloudMarks, marks: ManagedCloudMarks) =>
  Object.keys(marks).length > 0 &&
  Object.entries(marks).every(([name, value]) => its[name] === value);

/** The network of a copy, from the output `data_task`: only the data task comes in. */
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

/** The connector's methods for a database and its copies. */
export function awsDatabaseCopies(tools: {
  readonly query: Query;
  readonly deps: Pick<ManagedCloudConnectorDeps, "maxPollAttempts">;
  readonly sleep: (ms: number) => Promise<void>;
}) {
  const { query, deps, sleep } = tools;

  async function one(region: string, id: string): Promise<Server> {
    const xml = await query(region, { Action: "DescribeDBInstances", DBInstanceIdentifier: id });
    const [block] = xmlBlocks(xml, "DBInstance");
    if (block !== undefined) return server(block);
    throw new AwsProviderError("PROVIDER_ERROR", `RDS didn't show the database server ${id}.`);
  }

  async function copies(
    input: ManagedCloudDatabase,
    marks: ManagedCloudMarks,
    namePrefix?: string,
  ): Promise<Server[]> {
    const found: Server[] = [];
    let marker: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const xml = await query(input.region, {
        Action: "DescribeDBInstances",
        ...(marker === undefined ? {} : { Marker: marker }),
      });
      found.push(...xmlBlocks(xml, "DBInstance").map(server));
      marker = xmlTag(xml, "Marker");
      if (marker === undefined) {
        return found.filter(
          (its) =>
            its.id !== input.instance &&
            (hasMarks(its.marks, marks) ||
              (namePrefix !== undefined && its.id.startsWith(namePrefix))),
        );
      }
    }
    // Never "there is none" from a list that was cut.
    throw new AwsProviderError(
      "PROVIDER_ERROR",
      `AWS has more database servers in ${input.region} than OpsCrew reads, so it can't tell whether a throwaway copy is among them.`,
    );
  }

  const methods: Pick<
    Required<ManagedCloudConnector>,
    | "deleteSnapshot"
    | "readDatabase"
    | "listDatabaseCopies"
    | "makeDatabaseCopy"
    | "deleteDatabaseCopy"
  > = {
    async deleteSnapshot({ region, snapshotId }) {
      try {
        await query(region, { Action: "DeleteDBSnapshot", DBSnapshotIdentifier: snapshotId });
        return "deleted";
      } catch (error) {
        if (error instanceof Error && error.message.includes("DBSnapshotNotFound")) {
          return "already gone";
        }
        throw error;
      }
    },

    async readDatabase({ region, instance }) {
      const { size, storageGb, keepsDays, version } = await one(region, instance);
      const monthlyUsd = awsDatabaseMonthlyUsd(size, storageGb, region);
      return {
        size,
        storageGb,
        keepsDays,
        ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
        ...(version === undefined ? {} : { version }),
      };
    },

    listDatabaseCopies: ({ marks, namePrefix, ...input }) => copies(input, marks, namePrefix),

    async makeDatabaseCopy({ marks, copyId, snapshotId, task, onRequest, stop, ...input }) {
      const goOn = () => {
        if (stop?.aborted === true) {
          throw new AwsProviderError("COMMAND_FAILED", "The restore was stopped.");
        }
      };
      const { region } = input;
      const { group, subnets } = copyNetwork(task);
      const { size } = await one(region, input.instance);
      goOn();
      onRequest?.("sent");
      await query(region, {
        Action: "RestoreDBInstanceFromDBSnapshot",
        DBInstanceIdentifier: copyId,
        DBSnapshotIdentifier: snapshotId,
        DBInstanceClass: size,
        DBSubnetGroupName: subnets,
        "VpcSecurityGroupIds.VpcSecurityGroupId.1": group,
        PubliclyAccessible: "false",
        MultiAZ: "false",
        DeletionProtection: "false",
        CopyTagsToSnapshot: "false",
        ...Object.fromEntries(
          Object.entries(marks).flatMap(([name, value], i) => [
            [`Tags.Tag.${i + 1}.Key`, name],
            [`Tags.Tag.${i + 1}.Value`, value],
          ]),
        ),
      }).catch((error: unknown) => {
        if (error instanceof Error && /returned HTTP 4\d\d:/.test(error.message)) {
          onRequest?.("refused");
        }
        throw error;
      });
      let silent = 0;
      for (let poll = 0; poll < (deps.maxPollAttempts ?? POLLS); poll++) {
        goOn();
        // Two hours outlast a lost connection.
        const its = await one(region, copyId).catch((error: unknown) => {
          if (++silent >= SILENT_POLLS) throw error;
          return undefined;
        });
        if (its !== undefined) silent = 0;
        if (its?.status === "available" && its.host !== undefined && its.port !== undefined) {
          return { instance: copyId, host: its.host, port: its.port };
        }
        if (its !== undefined && FAILED.test(its.status)) {
          throw new AwsProviderError(
            "PROVIDER_ERROR",
            `RDS couldn't restore the snapshot: the copy ${copyId} is ${its.status}.`,
          );
        }
        await sleep(POLL_MS);
      }
      throw new AwsProviderError(
        "PROVIDER_ERROR",
        `RDS didn't finish the copy ${copyId} in the two hours OpsCrew waits.`,
      );
    },

    async deleteDatabaseCopy({ marks, copyId, ...input }) {
      const its = (await copies(input, marks)).find(({ id }) => id === copyId);
      if (its === undefined || its.status === "deleting") return;
      await query(input.region, {
        Action: "DeleteDBInstance",
        DBInstanceIdentifier: copyId,
        SkipFinalSnapshot: "true",
        DeleteAutomatedBackups: "true",
      });
    },
  };
  return methods;
}
