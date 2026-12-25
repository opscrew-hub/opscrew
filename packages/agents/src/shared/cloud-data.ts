/**
 * What of an app's data a change on its cloud deletes, whatever caused the change (issue #540):
 * `provision` takes it from the engine's own plan ({@link deletedDataTexts}), and `design` compares
 * its choice with the state ({@link designLossTexts}). A cloud's part is its resource types here.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { listText, OpsCrewError } from "@opscrew/core";
import type { AwsTarget, AzureTarget, DeployPlan, GcpTarget } from "@opscrew/plan-schema";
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
const holds = (kind: CloudData, one: { readonly type: string; readonly name?: string }) =>
  HOLDS[one.type] === kind && one.name !== DATA_TASK_NAME;

const deletes = (action: ResourceChange["action"]) => action === "delete" || action === "replace";
const makes = ({ action }: Pick<ResourceChange, "action">) =>
  action === "create" || action === "replace";

/**
 * What the engine's plan deletes with the app's data in it, a text for each; empty when nothing. The
 * bucket isn't among it: {@link requireBucketKept} stops such a plan.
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

/**
 * Stops a plan that deletes the app's bucket or makes it anew, whatever made the plan so, before
 * anything is asked or changed. With `planOnly` it says so and goes on.
 * @throws OpsCrewError `PHASE_PRECONDITION` naming the bucket.
 */
export async function requireBucketKept(
  deps: Pick<PhaseDeps, "paths" | "reporter">,
  plan: Pick<DeployPlan, "target" | "infra">,
  changes: readonly Pick<ResourceChange, "type" | "action" | "name">[],
  planOnly = false,
): Promise<void> {
  const lost = changes.filter((one) => holds("bucket", one) && deletes(one.action));
  if (lost.length === 0) return;
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const names = (await deployedResources(deps.paths, plan))
    .filter((one) => lost.some(({ type, name }) => type === one.type && name === one.name))
    .flatMap(({ attributes: { bucket, name } }) => {
      const its = bucket ?? name;
      return typeof its === "string" ? [its] : [];
    });
  const which = names.length === 0 ? "" : ` ${listText(names)}`;
  const message = `This plan ${lost.some(makes) ? "replaces" : "deletes"} the app's bucket${which} on ${cloud}, which holds the app's files. OpsCrew doesn't do that in a provision. Nothing was changed.`;
  const back = lost.some(makes)
    ? "A cloud makes a bucket anew when a setting changes that it can't change in place, such as the region. Put `target.region`, or what else changed under `target`, in opscrew/plan.yaml back as it is in an earlier commit"
    : "Run `opscrew design`, which keeps a bucket that is there, or put `target.components.storage` back in opscrew/plan.yaml from an earlier commit";
  const hint = `${back}, then run provision again. If you don't want ${lost.some(makes) ? "that" : "the"} bucket any more, copy the files you need, empty and delete it in ${cloud}'s console, then run provision again.`;
  if (!planOnly) throw new OpsCrewError("PHASE_PRECONDITION", message, { hint });
  deps.reporter.warn(`${message} ${hint}`);
}

type Changes = readonly Pick<ResourceChange, "type" | "action">[];

/** Whether the engine's plan makes the app's database, for the first time or anew. */
export const makesDatabase = (changes: Changes): boolean =>
  changes.some((one) => HOLDS[one.type] === "database" && makes(one));

/** Whether it deletes the one the app has and makes another in its place. */
export const replacesDatabase = (changes: Changes): boolean =>
  makesDatabase(changes) &&
  changes.some(({ type, action }) => HOLDS[type] === "database" && deletes(action));

/** The database's own name for its kind, in a service of the design or an attribute of the state. */
function engineOf(text: unknown): "MySQL" | "PostgreSQL" | undefined {
  if (typeof text !== "string") return undefined;
  if (/mysql/i.test(text)) return "MySQL";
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
            `This design has no bucket for the app, and ${cloud} has one with its files: \`opscrew provision\` stops before it deletes it. Copy the files you need, then empty and delete the bucket in ${cloud}'s console.`,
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
  const types = new Set((await deployedResources(paths, previous)).map(({ type }) => type));
  const on = Object.entries(RUNS_ON).flatMap(([type, compute]) =>
    types.has(type) ? [compute] : [],
  );
  return on.includes("ecs-ec2") ? on.filter((one) => one !== "ecs-fargate") : on;
}
