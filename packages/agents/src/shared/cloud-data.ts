/**
 * What of an app's data a change on its cloud deletes, whatever caused the change (issue #540):
 * `provision` takes it from the engine's own plan ({@link deletedDataTexts}), and `design` compares
 * its choice with the state ({@link designLossTexts}). A cloud's part is its resource types here.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import type { AwsTarget, AzureTarget, DeployPlan, GcpTarget } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { DATA_TASK_NAME } from "./data-task";
import { managedCloudName } from "./managed-cloud";
import { type DeployedResource, deployedResources } from "./managed-place";

type CloudTarget = AwsTarget | AzureTarget | GcpTarget;

/** What holds an app's data, in the order it is said. */
const KINDS = ["database", "cache", "bucket", "server"] as const;
type CloudData = (typeof KINDS)[number];

const HOLDS: Readonly<Record<string, CloudData>> = {
  aws_db_instance: "database",
  aws_rds_cluster: "database",
  mongodbatlas_advanced_cluster: "database",
  aws_elasticache_replication_group: "cache",
  aws_s3_bucket: "bucket",
  aws_instance: "server",
  google_sql_database_instance: "database",
  google_memorystore_instance: "cache",
  google_storage_bucket: "bucket",
  google_compute_instance: "server",
  // Only the database of Azure's: its provision names the other parts itself.
  azurerm_postgresql_flexible_server: "database",
  azurerm_mysql_flexible_server: "database",
};

/** The compute that each resource means; a cluster's own servers say more than its service. */
const RUNS_ON: Readonly<Record<string, string>> = {
  aws_autoscaling_group: "ecs-ec2",
  aws_ecs_service: "ecs-fargate",
  aws_lightsail_container_service: "lightsail-containers",
  aws_lambda_function: "lambda-web",
  aws_instance: "ec2-compose",
  google_cloud_run_v2_service: "cloud-run",
  google_compute_instance: "compute-engine",
  azurerm_container_app: "container-apps",
  azurerm_linux_web_app: "app-service",
  azurerm_linux_virtual_machine: "vm-compose",
};

/** `deletes the app's …`, and what takes its place when `again`. */
function deletesText(kind: Exclude<CloudData, "bucket">, again: boolean): string {
  const what = {
    database: "database with all its data",
    cache: "cache with everything in it, such as queued jobs and sessions",
    server: "server with everything on its disk, such as files the app wrote there",
  }[kind];
  const one = kind === "server" ? "a new one" : "an empty one";
  return `deletes the app's ${what}${again ? `, and makes ${one} in its place` : ""}`;
}

/** Whether a resource holds the app's own data of `kind`: the data task's bucket has only dumps. */
const holds = (kind: CloudData, one: { readonly type: string; readonly name?: string }) => {
  if (one.type === "aws_ebs_volume" && one.name === "db") return kind === "database";
  if (one.type === "aws_instance" && one.name === "db") return kind === "database";
  return HOLDS[one.type] === kind && one.name !== DATA_TASK_NAME;
};

const deletes = (action: ResourceChange["action"]) => action === "delete" || action === "replace";
const makes = ({ action }: Pick<ResourceChange, "action">) =>
  action === "create" || action === "replace";

/**
 * What the engine's plan deletes with the app's data in it, a text for each; empty when nothing. The
 * bucket isn't among it: `requireBucketKept` stops such a plan, or asks for the bucket's own name.
 */
export function deletedDataTexts(
  changes: readonly (Pick<ResourceChange, "type" | "action"> & { readonly name?: string })[],
): string[] {
  return KINDS.flatMap((kind) => {
    if (kind === "bucket") return [];
    const its = changes.filter((one) => holds(kind, one));
    return its.some(({ action }) => deletes(action))
      ? [`This plan ${deletesText(kind, its.some(makes))}.`]
      : [];
  });
}

/** Where each cloud's server has its size. */
const SIZE_FIELDS: Readonly<Record<string, string>> = {
  aws_instance: "instance_type",
  azurerm_linux_virtual_machine: "size",
  google_compute_instance: "machine_type",
};

/** What else a cloud changes of a server only while it is stopped, as text to compare. */
const ALSO_STOPS: Readonly<
  Record<string, Readonly<Record<string, (had: Readonly<Record<string, unknown>>) => string>>>
> = {
  google_compute_instance: {
    "service account": ({ service_account: account }) => {
      const { email, scopes } = first(account);
      return JSON.stringify([email, scopes]);
    },
    // Another public address alone (`access_config`) changes while it runs.
    "network interface": ({ network_interface: card }) => {
      const { network, subnetwork, network_ip: address } = first(card);
      return JSON.stringify([network, subnetwork, address]);
    },
  },
};

const SidesSchema = z.record(z.string(), z.unknown()).nullish();
const PlannedValuesSchema = z.looseObject({
  resource_changes: z.array(
    z.looseObject({
      address: z.string(),
      type: z.string(),
      change: z.looseObject({ before: SidesSchema, after: SidesSchema }),
    }),
  ),
});

/**
 * What a change that the app's server has to stop for does to it, where the engine's plan keeps it:
 * another size, and what its cloud needs that for as well. Empty without one. Its address goes when
 * it stops unless it `keepsAddress`.
 */
export function resizedServerTexts(
  {
    changes,
    planJson,
  }: {
    changes: readonly Pick<ResourceChange, "address" | "action">[];
    planJson: unknown;
  },
  { keepsAddress = true }: { keepsAddress?: boolean } = {},
): string[] {
  const values = PlannedValuesSchema.safeParse(planJson).data?.resource_changes ?? [];
  return values.flatMap(({ address, type, change }) => {
    const field = SIZE_FIELDS[type];
    const updates = changes.some((one) => one.address === address && one.action === "update");
    if (field === undefined || !updates) return [];
    const [had, gets] = [change.before ?? {}, change.after ?? {}];
    const [before, after] = [had[field], gets[field]];
    const resized = typeof before === "string" && typeof after === "string" && before !== after;
    const others = Object.entries(ALSO_STOPS[type] ?? {}).flatMap(([name, of]) =>
      of(had) === of(gets) ? [] : [name],
    );
    if (!resized && others.length === 0) return [];
    const what = resized
      ? `the size of the app's server from ${before} to ${after}${others.map((one) => ` and its ${one}`).join("")}`
      : `the ${others.join(" and the ")} of the app's server`;
    const says = `This plan changes ${what}, which stops and starts it, and the app is down for that time.`;
    return [
      keepsAddress
        ? says
        : `${says} It may get another address with that, which its domain has to point at: OpsCrew checks the domain's record right after.`,
    ];
  });
}

/** Whether the engine's plan makes the app's database, for the first time or anew. */
export const makesDatabase = (
  changes: readonly (Pick<ResourceChange, "type" | "action"> & { readonly name?: string })[],
): boolean => changes.some((one) => holds("database", one) && makes(one));

/** Whether it deletes the one the app has and makes another in its place. */
export const replacesDatabase = (
  changes: readonly (Pick<ResourceChange, "type" | "action"> & { readonly name?: string })[],
): boolean =>
  makesDatabase(changes) && changes.some((one) => holds("database", one) && deletes(one.action));

/** The database's own name for its kind, in a service of the design or an attribute of the state. */
function engineOf(text: unknown): "MySQL" | "PostgreSQL" | "MongoDB" | undefined {
  if (typeof text !== "string") return undefined;
  if (/mongo/i.test(text)) return "MongoDB";
  if (/mysql|mariadb/i.test(text)) return "MySQL";
  return /postgres/i.test(text) ? "PostgreSQL" : undefined;
}

/** Why the cloud makes a database anew for a change, or `refuses` the change. */
interface NotInPlace {
  why?: string;
  refuses?: string;
}

/** What `target` changes of the deployed database that its cloud doesn't do in place. */
const NOT_IN_PLACE: Readonly<
  Record<string, (had: DeployedResource["attributes"], target: CloudTarget) => NotInPlace>
> = {
  aws_db_instance: ({ engine, storage_encrypted: encrypted }, target) => {
    const [had, gets] = [engineOf(engine), engineOf(target.components.database?.service)];
    if (had !== undefined && had !== gets) {
      return { why: `The app's database is ${had}, and this design has ${gets}.` };
    }
    const { encryptionAtRest } = target.guardrails as { encryptionAtRest?: boolean };
    return typeof encrypted === "boolean" && encrypted !== encryptionAtRest
      ? { why: "AWS turns a database's encryption on or off only for a new one." }
      : {};
  },
  aws_rds_cluster: ({ engine, storage_encrypted: encrypted }, target) => {
    const [had, gets] = [engineOf(engine), engineOf(target.components.database?.service)];
    if (had !== undefined && had !== gets) {
      return { why: `The app's database is ${had}, and this design has ${gets}.` };
    }
    const { encryptionAtRest } = target.guardrails as { encryptionAtRest?: boolean };
    return typeof encrypted === "boolean" && encrypted !== encryptionAtRest
      ? { why: "AWS turns an Aurora cluster's encryption on or off only for a new one." }
      : {};
  },
  aws_ebs_volume: ({ size }, target) => {
    const wanted = target.components.database?.config.storageGb;
    return typeof size === "number" && typeof wanted === "number" && wanted < size
      ? {
          refuses: `AWS cannot shrink an EBS database volume in place (currently ${size} GB, requested ${wanted} GB), so shrinking would replace the disk and delete its data. Keep \`database.storageGb\` at ${size} GB or larger.`,
        }
      : {};
  },
  google_sql_database_instance: ({ database_version: version }, target) => {
    const [had, gets] = [engineOf(version), engineOf(target.components.database?.service)];
    return had === undefined || had === gets
      ? {}
      : {
          refuses: `Google Cloud can't turn the app's ${had} database into a ${gets} one, so this design's apply would stop there. \`opscrew design --set database.service=cloud-sql-${had === "MySQL" ? "mysql" : "postgres"}\` keeps what the app has.`,
        };
  },
};

/** Whether `target` still has what `kind` is. The compute says for itself where it moves. */
const keeps = ({ components }: CloudTarget, kind: CloudData): boolean =>
  kind === "server" ||
  (kind === "bucket"
    ? components.storage !== undefined
    : kind === "cache"
      ? components.cache !== undefined
      : engineOf(components.database?.service) !== undefined);

/**
 * What `target`, a design for the app that `previous` deployed, deletes of its data once its plan is
 * approved. By the state, so a second design before any provision says it as well.
 */
export async function designLossTexts(
  deps: Pick<PhaseDeps, "paths">,
  previous: Pick<DeployPlan, "infra">,
  target: CloudTarget,
): Promise<string[]> {
  const cloud = managedCloudName(target.provider) ?? target.provider;
  const resources = (await deployedResources(deps.paths, previous)).filter(
    // The cache of 0.2.17 and earlier on Google Cloud: `provision` only lets go of it.
    ({ type, name }) => type !== "google_memorystore_instance" || name !== "app",
  );
  return KINDS.flatMap((kind) => {
    const its = resources.filter((one) => holds(kind, one));
    if (its.length === 0) return [];
    if (kind === "bucket") {
      return keeps(target, kind)
        ? []
        : [
            `This design has no bucket for the app, and ${cloud} has one with its files: \`opscrew provision\` deletes it with every file in it once you type the bucket's name, and changes nothing without that. Copy the files you need first.`,
          ];
    }
    if (!keeps(target, kind)) {
      return [
        `This design has no ${kind} for the app: once you approve its plan, ${cloud} ${deletesText(kind, false)}.`,
      ];
    }
    if (kind !== "database") return [];
    return its.flatMap(({ type, attributes }) => {
      const { why, refuses } = NOT_IN_PLACE[type]?.(attributes, target) ?? {};
      if (refuses !== undefined) return [refuses];
      return why === undefined
        ? []
        : [
            `${why} Once you approve this design's plan, ${cloud} ${deletesText(kind, true)}. Copy out what you need before that.`,
          ];
    });
  });
}

/** Since when each cloud charges for MySQL 8.0 beyond the database's price, and what upgrades it. */
const MYSQL_8_0: Readonly<Record<string, { since: string; where: string }>> = {
  aws: { since: "since August 1, 2026", where: "in the RDS console" },
  azure: { since: "from February 1, 2027", where: "in the Azure portal" },
  gcp: { since: "from January 1, 2027", where: "in the Google Cloud console" },
};

/**
 * What a design says of an app whose deployed database is MySQL 8.0, which its cloud charges extra
 * for: OpsCrew upgrades no database. `undefined` for every other.
 */
export async function oldMysqlText(
  deps: Pick<PhaseDeps, "paths">,
  previous: Pick<DeployPlan, "infra">,
  target: CloudTarget,
): Promise<string | undefined> {
  const at = MYSQL_8_0[target.provider];
  if (at === undefined || engineOf(target.components.database?.service) !== "MySQL") {
    return undefined;
  }
  const old = (await deployedResources(deps.paths, previous)).some(
    ({ type, attributes: its }) =>
      HOLDS[type] === "database" &&
      [its.database_version, its.engine_version_actual, its.engine_version, its.version].some(
        (one) => typeof one === "string" && /^(?:MYSQL_8_0(?:_.*)?|8\.0(?:\..*)?)$/.test(one),
      ),
  );
  if (!old) return undefined;
  const cloud = managedCloudName(target.provider) ?? target.provider;
  return `The app's database runs MySQL 8.0. ${cloud} charges extra for that version ${at.since}, which the estimate here leaves out. OpsCrew never upgrades a database: upgrade it to 8.4 ${at.where} when it suits you, after a try on a copy. Later plans leave its version alone.`;
}

const AZURE_DISK = {
  where: "in the Azure portal (Compute + storage)",
  field: "storageGb",
  smaller: " Azure can't make it smaller.",
};

/**
 * How large a deployed database's disk is and where its user enlarges it, for the clouds whose plan
 * leaves the disk alone: the size in the plan counts only for a database that is made.
 */
const DISKS: Readonly<
  Record<
    string,
    {
      gb: (had: DeployedResource["attributes"]) => unknown;
      engine: (had: DeployedResource["attributes"]) => unknown;
      where: string;
      /** The design's field for it, in `components.database.config`. */
      field: string;
      smaller: string;
    }
  >
> = {
  aws_db_instance: {
    gb: ({ allocated_storage }) => allocated_storage,
    engine: ({ engine }) => engine,
    where: "in the RDS console (Modify, then Allocated storage)",
    field: "storageGb",
    smaller: " AWS can't make it smaller.",
  },
  google_sql_database_instance: {
    gb: ({ settings }) => first(settings).disk_size,
    engine: ({ database_version }) => database_version,
    where: "in the Google Cloud console (Edit, then Storage)",
    field: "diskGb",
    smaller: "",
  },
  azurerm_postgresql_flexible_server: {
    gb: ({ storage_mb: megabytes }) =>
      typeof megabytes === "number" ? megabytes / 1024 : undefined,
    engine: () => "postgres",
    ...AZURE_DISK,
  },
  azurerm_mysql_flexible_server: {
    gb: ({ storage }) => first(storage).size_gb,
    engine: () => "mysql",
    ...AZURE_DISK,
  },
};

const first = (value: unknown): Readonly<Record<string, unknown>> => {
  const one: unknown = Array.isArray(value) ? value[0] : undefined;
  return typeof one === "object" && one !== null ? (one as Record<string, unknown>) : {};
};

/** The fields of a design that ask for a database's disk. */
export const DISK_FIELDS = [...new Set(Object.values(DISKS).map(({ field }) => field))];

/**
 * Stops `opscrew design --set database.storageGb=<gb>` (`diskGb` on Google Cloud) for a database that is there with another
 * size, which the plan wouldn't change. One of another kind than `service` is made anew, with it.
 */
export async function requireDeployedDisk(
  deps: Pick<PhaseDeps, "paths">,
  previous: Pick<DeployPlan, "infra" | "target">,
  { gb, service }: { gb: string; service: string | undefined },
): Promise<void> {
  const resources = await deployedResources(deps.paths, previous);
  for (const { type, attributes } of resources) {
    const disk = DISKS[type];
    const has = disk?.gb(attributes);
    if (disk === undefined || typeof has !== "number" || has === Number(gb)) continue;
    if (engineOf(disk.engine(attributes)) !== engineOf(service)) continue;
    const cloud = managedCloudName(previous.target.provider) ?? previous.target.provider;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's database at ${cloud} had ${has} GB at the last apply; if you enlarged it since, leave out the \`--set\`. \`--set database.${disk.field}\` counts only when OpsCrew makes a database.`,
      {
        hint: `Enlarge it ${disk.where}, while the app runs: later plans leave the new size alone.${disk.smaller} Then run opscrew design again without that \`--set\`.`,
      },
    );
  }
}

/**
 * The size in bytes of the disk of the app's deployed database, as the last apply left it: a disk
 * enlarged since only has more room. `undefined` without a database in the state.
 */
export async function databaseDiskBytes(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "infra">,
): Promise<number | undefined> {
  for (const { type, attributes } of await deployedResources(paths, plan)) {
    const has = DISKS[type]?.gb(attributes);
    if (typeof has === "number") return has * 1024 ** 3;
  }
  return undefined;
}

/** The computes the state has the app on: two of them while a move between them is unfinished. */
export async function deployedComputes(
  paths: Pick<PhaseDeps["paths"], "root">,
  previous: Pick<DeployPlan, "infra">,
): Promise<readonly string[]> {
  const types = new Set(
    (await deployedResources(paths, previous))
      .filter(({ type, name }) => !(type === "aws_instance" && name === "db"))
      .map(({ type }) => type),
  );
  const on = Object.entries(RUNS_ON).flatMap(([type, compute]) =>
    types.has(type) ? [compute] : [],
  );
  return on.includes("ecs-ec2") ? on.filter((one) => one !== "ecs-fargate") : on;
}
