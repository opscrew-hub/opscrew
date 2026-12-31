/**
 * The data task of an app on AWS, Azure or Google Cloud (feature 104, plan.md decision 1): one
 * container inside the app's network that runs once to check, copy, dump or load its database. The
 * infrastructure has it from the next `provision` on; {@link runDataTask} is how a command runs it.
 */
import type {
  ManagedCloudConnector,
  ManagedCloudDataTask,
  ManagedCloudDataTaskEnd,
  ManagedCloudProviderDefinition,
  ResourceChange,
} from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { DATA_TASK_MARK, dataTask, FILES_TASK_IMAGE } from "@opscrew/iac-templates";
import { managedAddresses, managedAppServices } from "./managed-services";

/** The data task's name in every cloud's infrastructure files. */
export const DATA_TASK_NAME = "data_task";

/**
 * What a cloud's renderer needs for the data task, which only an app with its database gets, and the
 * image of the one that puts files back, which the renderer uses for an app with a file bucket.
 */
export function dataTaskInput(
  plugin: Pick<ManagedCloudProviderDefinition, "appServices">,
  target: unknown,
): { dataTask?: ManagedCloudDataTask; filesImage: string } {
  const { database } = managedAppServices(plugin, target);
  if (database === undefined) return { filesImage: FILES_TASK_IMAGE };
  const { image, script, transferImage, transferScript } = dataTask(database.engine, {
    ...(database.kind === "aurora-serverless-v2" && database.engine === "postgres"
      ? { roles: true }
      : {}),
  });
  return {
    dataTask: { image, script, transferImage, transferScript },
    filesImage: FILES_TASK_IMAGE,
  };
}

/** The resource that is the task itself, by cloud. */
const TASKS = [
  "aws_ecs_task_definition",
  "azurerm_container_app_job",
  "google_cloud_run_v2_job",
] as const;

/** What the approval of a plan says of the data task it adds or changes; empty for no change. */
export function dataTaskText(
  changes: readonly Pick<ResourceChange, "type" | "name" | "action">[],
): string {
  const change = changes.find(
    ({ type, name }) => name === DATA_TASK_NAME && (TASKS as readonly string[]).includes(type),
  );
  const adds = (type: string) =>
    changes.some(
      (one) => one.name === DATA_TASK_NAME && one.type === type && one.action === "create",
    );
  const alone = adds("azurerm_container_app_environment");
  switch (change?.action) {
    case "create":
      return ` It adds OpsCrew's data task: one container in the app's network that reads the app's database to check a restored copy, or puts one in its place. It runs only when you start a command that needs it, and nothing can connect to it. ${alone ? "Its own Container Apps environment, which Azure charges for all month, is in the price above." : "It costs only while it runs."}${["aws_s3_bucket", "google_storage_bucket"].some(adds) ? " Its own bucket keeps a dump for a week at most." : ""}`;
    case "update":
    case "replace":
      return " It changes the program of OpsCrew's data task, which checks and restores the app's database when you ask for it. The app and its data stay as they are.";
    case "delete":
      return " It deletes OpsCrew's data task, which checks and restores the app's database.";
    default:
      return "";
  }
}

/** A database server the task reaches. */
export interface DataTaskServer {
  readonly host: string;
  readonly port: string;
  /** Optional OpsCrew copy identifier (e.g. `opscrew-copy` label for EC2+EBS copies, B7). */
  readonly id?: string;
  /** Optional provider instance identifier (e.g. `ec2-ebs-copy:...`, B7). */
  readonly instance?: string;
}

/** What one run does. `at` is the app's own database unless it names a restored copy. */
export type DataTaskJob =
  /** Reads how far a `copy` or a `load` came, whose it is, and how large the databases are. */
  | { readonly job: "look" }
  /** Reads every row of every database of the server, and counts them. */
  | { readonly job: "check"; readonly at?: DataTaskServer }
  /**
   * Puts the database of `source` in the place of the app's. One login opens both: give the copy the
   * app's own password with the connector's `setDatabasePassword` first, or use its `copyLogin`.
   */
  | {
      readonly job: "copy";
      readonly source: DataTaskServer;
      /** The size of the app's database's disk. */
      readonly diskBytes: number;
      readonly way?: "in-place";
    }
  /** Writes the database to a file under `dumps/` in the task's bucket. */
  | { readonly job: "dump"; readonly at?: DataTaskServer; readonly file: string }
  /** Puts such a file in the place of the app's database. */
  | {
      readonly job: "load";
      readonly file: string;
      readonly sha256?: string;
      /** The size of the database it was made from. */
      readonly sourceBytes: number;
      readonly diskBytes: number;
      /** For a file from a server with other users: all belongs to the app's own user. */
      readonly owners?: "drop";
      readonly way?: "in-place";
    }
  /** After a `copy` or a `load` with the same `run`: deletes what was kept for the way back. */
  | { readonly job: "finish" }
  /** After a `copy` or a `load` with the same `run`: puts back what the app had. */
  | { readonly job: "undo" }
  /**
   * PostgreSQL alone, after a `copy` or a `load` with the same `run` that loaded all and was cut once it
   * had closed the app's database: opens that again, and keeps what was loaded.
   */
  | { readonly job: "open" }
  /**
   * PostgreSQL alone: provisions/rotates ADR 0037 non-superuser roles (`app_owner` + `app_runtime`)
   * using master/owner/runtime passwords delivered via ephemeral SecureString.
   */
  | { readonly job: "roles" };

/** Tables and their rows. */
export interface DataTaskCounts {
  readonly tables: number;
  readonly rows: number;
}

/** What a `look` found of the app's database. */
export interface DataTaskFound {
  /** Whose `copy` or `load` left something there, by its `run`; absent when that can't be told. */
  readonly run?: string;
  /**
   * `none`: nothing of a run is there. `part`: it was cut before all was loaded. `ready`: all is
   * loaded, and the app doesn't have it yet. `loaded`: it is what the app has, or gets with its lock
   * undone.
   */
  readonly at: "none" | "part" | "ready" | "loaded";
  /** Whether the app reaches its database now. */
  readonly app: "in" | "out";
  /** Whether what the app had before the run is still there, for an `undo`. */
  readonly back: boolean;
  /** Whether another `run` can take its place without an `undo` or a `finish` first. */
  readonly free: boolean;
  /** The size of the app's database, and of all others on the server; absent while it is locked. */
  readonly bytes?: number;
  readonly others?: number;
  /** PostgreSQL has a subscription or a logical replication slot there, so no `copy` or `load` begins. */
  readonly replicates?: true;
  /**
   * PostgreSQL's extensions in the app's database, but plpgsql; absent for MySQL, while the database is
   * closed, and from a data task that an older OpsCrew put there.
   */
  readonly extensions?: readonly string[];
}

/** A run that did its job. */
export interface DataTaskDone extends Partial<DataTaskCounts> {
  readonly ok: true;
  /** `check`: how many databases the server has, each with its counts. */
  readonly databases?: readonly (DataTaskCounts & { readonly name: string })[];
  /** `copy`: what the source has; the app's database has the same. */
  readonly source?: DataTaskCounts;
  /** `copy` and `dump`: the size of the database that was read. */
  readonly bytes?: number;
  /** `dump`: the file it wrote. */
  readonly file?: { readonly bytes: number; readonly sha256: string };
  /**
   * `undo`: whether it put something back. `false` when the run had been finished or undone before,
   * or had changed nothing: the app has the data it had before this `undo`.
   */
  readonly undone?: boolean;
  /** `look`: what it found. */
  readonly found?: DataTaskFound;
}

/** A run that didn't. */
export interface DataTaskFailed {
  readonly ok: false;
  /** The task's own word for why (`no-space`), or `stopped` when the cloud ended it. */
  readonly reason: string;
  readonly step?: string;
  /**
   * Whether the app reaches its database now. After `out`, the same run again (or `undo`, where it
   * can go back) lets it in; `unknown` is a run that was cut or couldn't look, which the same run
   * again clears up. A run on a restored copy says nothing about the app, and is `in`.
   */
  readonly app: "in" | "out" | "unknown";
  /** `copy`: the size of the source, once it was read. */
  readonly bytes?: number;
  /** What happened, for the user. */
  readonly message: string;
  /** What to do next. */
  readonly hint: string;
}

export type DataTaskResult = DataTaskDone | DataTaskFailed;

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const AGAIN = "Run the same command again: it goes on where this one stopped.";

/** What each word of the task's means, and what to do; `values` are its line's own figures. */
export function explained(
  reason: string,
  values: Readonly<Record<string, string>> = {},
): readonly [message: string, hint: string] {
  const figure = (name: string) => gb(Number(values[name] ?? 0));
  switch (reason) {
    case "unfinished":
      return [
        "This restore hasn't ended: a run of it was cut before the app had the new data.",
        "Run the restore again: it goes on where it stopped. Undoing it works as long as the database still has what the app had.",
      ];
    case "unfinished-source":
      return [
        "The copy was made while a restore of the database was running, so its data can't be used.",
        "Choose another snapshot.",
      ];
    case "not-loadable":
      return [
        "The app's database can't take the data, which OpsCrew tried before it changed anything there.",
        "If it names a view or a function that no longer works, delete that in the app's database and take a new snapshot. To use this data as it is, restore it with the database's own tools.",
      ];
    case "password-rules":
      return [
        "The database refuses a password it had before, and a restore may have to set the app's own again.",
        "Set password_history and password_reuse_interval to 0 in the database's parameters, and for the app's database user if it has rules of its own. Then run this command again.",
      ];
    case "names-database":
      return [
        "The file to load is a dump of whole databases, so it would go into the one it names.",
        "Make the dump again of the one database alone, without --databases or --all-databases, then run this command again.",
      ];
    case "login":
      return [
        "The database refused the app's password.",
        "Bring the right one here with `opscrew secrets restore`. If it is nowhere any more, `opscrew rotate database` sets a new one everywhere. Then run this command again.",
      ];
    case "bad-job":
      return [
        "The data task at the cloud is of an older OpsCrew than this one.",
        "Run `opscrew provision`: its plan changes the task. Then run this command again.",
      ];
    case "locked":
      return [
        "An earlier restore stopped halfway and left the app's database user locked out.",
        "Run that restore again: it goes on where it stopped and lets the app in.",
      ];
    case "unreachable":
      return [
        "The data task couldn't reach the database.",
        "Check in the cloud's console that the database runs, then run this command again.",
      ];
    case "no-space":
      return values.disk === undefined
        ? [
            `The dump doesn't fit on the data task's own disk${values.needs === undefined ? "" : `: the database has ${figure("needs")} and the disk ${figure("free")}`}.`,
            "Make the dump with the database's own tools from a computer with enough disk.",
          ]
        : [
            `The database's disk has no room for a second copy of the data: ${figure("needs")} are needed and it has ${figure("disk")}.`,
            "Enlarge the database's disk in the cloud's console, then run this command again.",
          ];
    case "newer-engine":
      return [
        "The data comes from a newer version of the database than the app's.",
        "Upgrade the app's database in the cloud's console first, then run this command again.",
      ];
    case "no-extension":
      return [
        `The data uses the PostgreSQL extension ${values.extension ?? ""}, which the app's database doesn't offer.`,
        "Turn the extension on for the database in the cloud's console, or leave it out of the data.",
      ];
    case "no-triggers":
      return [
        "The data has triggers or functions, and the database refuses them from a user without SUPER while its binary log is on.",
        "Set log_bin_trust_function_creators to 1 in the database's parameters, then run this command again.",
      ];
    case "bad-user":
      return [
        "The app's database user isn't one that may connect from any address, so it can't be locked out safely during the restore.",
        "Restore the data with the database's own tools instead.",
      ];
    case "time-series":
      return [
        "The database has a time series, which the app's own user may not read whole, so OpsCrew can neither check nor copy it here.",
        "Restore the snapshot in the database's own console instead.",
      ];
    case "permission":
      return [
        "The app's database user has no right to do that.",
        "Give it the rights on its own database, then run this command again.",
      ];
    case "other-counts":
      return [
        "What was loaded doesn't have the same tables and rows as what it came from.",
        "Run this command again. If it ends the same way, restore another snapshot or load another dump: that takes this one's place, and the app has its database again.",
      ];
    case "other-job":
      return [
        "Another restore, undo or dump of this database is still running, so this one changed nothing.",
        "Wait until it ends, then run this command again.",
      ];
    case "connection-lost":
      return ["The database broke off its connection to the data task, or had none free.", AGAIN];
    case "held-up":
      return [
        "The data task waited five minutes for a table that something else kept locked, such as a FLUSH TABLES or a change of the table, and stopped.",
        AGAIN,
      ];
    case "busy-source":
      return [
        "Something still writes to the restored copy, so its rows can't be counted. Nothing was changed in the app's database.",
        "Run this command again in a few minutes. If it ends the same way, look in the copy for what runs there, or choose another snapshot.",
      ];
    case "logical-replication":
      return [
        "The app's database has a subscription or a logical replication slot, which would follow the old data after a restore.",
        "Drop the subscription (DROP SUBSCRIPTION) and the slot (pg_drop_replication_slot) in the app's database, run this command again, and set the replication up again after it.",
      ];
    case "other-run":
      return [
        "Another restore of this database isn't finished: what the app had before it is still kept.",
        "Finish or undo that restore first.",
      ];
    case "no-way-back":
      return [
        "The database no longer has what the app had before the restore.",
        "Restore the snapshot that was taken before it.",
      ];
    case "no-database":
      return ["The server has no database of the app's.", "Check the restored copy or the file."];
    case "no-file":
    case "cut-file":
    case "other-file":
      return [
        reason === "no-file"
          ? "The file to load isn't there."
          : reason === "cut-file"
            ? "The file to load is cut off."
            : "The file to load isn't the one that was approved.",
        "Make the dump again, then run this command again.",
      ];
    case "other-engine":
      return [
        "The file to load isn't a dump of this kind of database.",
        "Make one with the app's own kind of database, then run this command again.",
      ];
    case "registry":
      if (values.job === "dump") {
        return [
          `The data task couldn't put the database's copy into the app's container registry${values.answer === undefined ? "" : ` (${values.answer})`}.`,
          values.answer === "401"
            ? "Its sign-in lasts about an hour, and making and sending the copy has to fit in that. Delete what the app no longer needs from its database, then run this command again."
            : "Run this command again: it makes a new copy.",
        ];
      }
      return [
        `The data task couldn't get the database's copy from the app's container registry${values.answer === undefined ? "" : ` (${values.answer})`}.`,
        "Run this command again, which sends the copy again. If that doesn't help, `opscrew provision` puts the task's rights back.",
      ];
    case "bucket":
      return [
        `The data task couldn't move the file to or from its bucket${values.answer === undefined ? "" : ` (${values.answer})`}.`,
        "Run `opscrew provision` to put its rights back, then run this command again.",
      ];
    default:
      return ["The data task stopped on an error.", AGAIN];
  }
}

/** One line of the task's: its first word, and its `name=value` parts. */
function parsed(line: string): { verb: string; values: Record<string, string> } {
  // An error's text comes last, and may have anything in it.
  const [head = "", text] = line.split(/ text=(.*)$/s);
  const [verb = "", ...parts] = head.split(" ");
  const values: Record<string, string> = {};
  for (const part of parts) {
    const at = part.indexOf("=");
    if (at > 0) values[part.slice(0, at)] = part.slice(at + 1);
  }
  return { verb, values: text === undefined ? values : { ...values, text } };
}

const counts = (values: Readonly<Record<string, string>>): DataTaskCounts | undefined =>
  /^\d+$/.test(values.tables ?? "") && /^\d+$/.test(values.rows ?? "")
    ? { tables: Number(values.tables), rows: Number(values.rows) }
    : undefined;

/** Whether a job can leave the app without its database. */
const changes = (job: DataTaskJob["job"]) => job !== "check" && job !== "dump";

/** What a `look` printed. */
function foundOf(values: Readonly<Record<string, string>>): DataTaskFound {
  const size = (text: string | undefined) => (/^\d+$/.test(text ?? "") ? Number(text) : undefined);
  const [bytes, others] = [size(values.bytes), size(values.others)];
  const at = (["part", "ready", "loaded"] as const).find((one) => one === values.at) ?? "none";
  return {
    ...(values.run === undefined || values.run === "-" ? {} : { run: values.run }),
    at,
    app: values.app === "in" ? "in" : "out",
    back: values.back === "yes",
    free: values.free === "yes",
    ...(bytes === undefined ? {} : { bytes }),
    ...(others === undefined ? {} : { others }),
    ...(values.replicates === "yes" ? { replicates: true as const } : {}),
    ...(values.extensions === undefined
      ? {}
      : { extensions: values.extensions === "-" ? [] : values.extensions.split(",") }),
  };
}

/** What a finished run says. */
export function dataTaskResult(
  job: DataTaskJob["job"],
  end: ManagedCloudDataTaskEnd,
  /** Whether it read a restored copy, and not the app's own database. */
  ofCopy = false,
): DataTaskResult {
  const said = end.lines.flatMap((line) =>
    line.startsWith(`${DATA_TASK_MARK} `) ? [parsed(line.slice(DATA_TASK_MARK.length + 1))] : [],
  );
  const failed = said.findLast(({ verb }) => verb === "failed")?.values;
  if (failed !== undefined) {
    const reason = failed.reason ?? "error";
    const word =
      ofCopy && (reason === "locked" || reason === "unfinished") ? "unfinished-source" : reason;
    const [what, hint] = explained(word, failed);
    const source = said.find(({ verb, values }) => verb === "count" && values.of === "source");
    const bytes = source?.values.bytes;
    const app = !ofCopy && (failed.app === "out" || failed.app === "unknown") ? failed.app : "in";
    return {
      ok: false,
      reason: word,
      ...(failed.step === undefined ? {} : { step: failed.step }),
      app,
      ...(bytes === undefined ? {} : { bytes: Number(bytes) }),
      message: `${what}${failed.text === undefined ? "" : ` It said: ${failed.text}`}`,
      hint: app === "out" && hint !== AGAIN ? `${hint} Until then the app can't reach it.` : hint,
    };
  }
  const done = said.find(({ verb }) => verb === "done")?.values;
  if (done === undefined || end.stopped !== undefined) {
    return {
      ok: false,
      reason: "stopped",
      app: changes(job) ? "unknown" : "in",
      message: `The data task ended before it was done${end.stopped === undefined ? "" : `: ${end.stopped}`}.`,
      hint: AGAIN,
    };
  }
  const read = said.filter(({ verb }) => verb === "count").map(({ values }) => values);
  if (job === "check" && read.length < Number(done.databases ?? 0)) {
    return {
      ok: false,
      reason: "short-log",
      app: "in",
      message: `The data task read ${done.databases} databases, and the cloud's log shows ${read.length} of them.`,
      hint: "Run the same command again in a few minutes.",
    };
  }
  const source = read.find(({ of }) => of === "source");
  const file = said.find(({ verb }) => verb === "file")?.values;
  // `look` says it in `found`, where it may be unknown.
  const bytes = job === "look" ? undefined : (done.bytes ?? source?.bytes);
  return {
    ok: true,
    ...counts(done),
    ...(job === "check"
      ? {
          databases: read.flatMap((values) => {
            const has = counts(values);
            return has === undefined ? [] : [{ name: values.database ?? "other", ...has }];
          }),
        }
      : {}),
    ...(job === "look" ? { found: foundOf(done) } : {}),
    ...(job === "undo" && done.back !== undefined ? { undone: done.back === "yes" } : {}),
    ...(source === undefined ? {} : { source: counts(source) }),
    ...(bytes === undefined ? {} : { bytes: Number(bytes) }),
    ...(file?.sha256 === undefined
      ? {}
      : { file: { bytes: Number(file.bytes), sha256: file.sha256 } }),
  };
}

/** The variables of `job` on the database at `database`. */
function variables(
  job: DataTaskJob,
  database: { host: string; port: string; name: string; user: string; adminUser?: string },
): Record<string, string> {
  const at = "at" in job && job.at !== undefined ? job.at : database;
  const copyServer =
    "at" in job && job.at !== undefined ? job.at : "source" in job ? job.source : undefined;
  const hasSeparateAdmin = database.adminUser !== undefined && database.adminUser !== database.user;
  return {
    DATA_JOB: job.job,
    DATA_HOST: at.host,
    DATA_PORT: at.port,
    DATA_USER: database.adminUser ?? database.user,
    DATA_NAME: database.name,
    ...(hasSeparateAdmin ? { DATA_APP_USER: database.user, DATA_OWNER_USER: "app_owner" } : {}),
    ...("source" in job
      ? { DATA_SOURCE_HOST: job.source.host, DATA_SOURCE_PORT: job.source.port }
      : {}),
    ...(copyServer?.id === undefined ? {} : { DATA_COPY_ID: copyServer.id }),
    ...(copyServer?.instance === undefined ? {} : { DATA_COPY_INSTANCE: copyServer.instance }),
    ...("diskBytes" in job ? { DATA_DISK_BYTES: String(job.diskBytes) } : {}),
    ...("sourceBytes" in job ? { DATA_SOURCE_BYTES: String(job.sourceBytes) } : {}),
    ...("file" in job ? { DATA_FILE: job.file } : {}),
    ...("sha256" in job && job.sha256 !== undefined ? { DATA_SHA256: job.sha256 } : {}),
    ...("way" in job && job.way !== undefined ? { DATA_WAY: job.way } : {}),
    ...("owners" in job && job.owners !== undefined ? { DATA_OWNERS: job.owners } : {}),
  };
}

/**
 * The app's database and the data task that reads it, from the infrastructure's `outputs`.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the infrastructure has no data task yet; `hint`
 * replaces what to do then.
 */
export function requireDataTask(
  connector: Pick<ManagedCloudConnector, "runDataTask">,
  outputs: Readonly<Record<string, unknown>>,
  hint = "Run `opscrew provision`: its plan adds the task, and the approval says so. Then run this command again.",
) {
  const { database } = managedAddresses(outputs);
  const task = outputs[DATA_TASK_NAME];
  if (database !== undefined && task !== undefined && connector.runDataTask !== undefined) {
    return { database, task, runs: connector.runDataTask };
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    "The app's infrastructure has no data task yet, which reads and restores its database.",
    { hint },
  );
}

/**
 * Stops before a change that a run of the data task has to follow, while another one is under way:
 * two never run at once, so that one would be refused after the change. Read-only.
 */
export async function requireFreeDataTask(input: {
  readonly connector: Pick<ManagedCloudConnector, "runDataTask">;
  readonly appName: string;
  readonly environment: string;
  readonly region: string;
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The file of a dump that follows, for which the infrastructure needs a place too. */
  readonly file?: string;
}): Promise<void> {
  const { connector, outputs, file, ...place } = input;
  const { task, runs } = requireDataTask(connector, outputs);
  const variables: Record<string, string> =
    file === undefined ? { DATA_JOB: "check" } : { DATA_JOB: "dump", DATA_FILE: file };
  await runs({ ...place, task, run: "look", variables, password: "", lookOnly: true });
}

/** The data task's program for a `task` that names its engine: the database's machine runs it itself. */
function programOf(task: unknown): string | undefined {
  const { engine } = task as { engine?: unknown };
  return engine === "postgres" || engine === "mysql" || engine === "mongodb"
    ? dataTask(engine, { roles: true }).script
    : undefined;
}

/**
 * Runs `job` in the app's cloud and waits for it, for up to two hours. The same `run` again waits
 * for one that still runs, or goes on where a `copy` or a `load` was cut. The caller has the
 * approval of a job that changes the database, and writes the audit entry.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the infrastructure has no data task yet.
 */
export async function runDataTask(input: {
  readonly connector: Pick<ManagedCloudConnector, "runDataTask">;
  readonly appName: string;
  readonly environment: string;
  readonly region: string;
  /** The infrastructure's outputs. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The app's own password for its database, which a restored copy has too; or that of `user`. */
  readonly password: string;
  /** Another login than the app's. */
  readonly user?: string;
  /**
   * The password of `app_owner`, where the database has its own administrator: a `copy` and a
   * `load` load the app's objects as that login (ADR 0037 D5).
   */
  readonly ownerPassword?: string | undefined;
  /** Names the run: at most 60 letters, digits and hyphens. */
  readonly run: string;
  readonly job: DataTaskJob;
  /** Once aborted, it waits no longer, takes the login back and throws. */
  readonly stop?: AbortSignal;
}): Promise<DataTaskResult> {
  const { job } = input;
  const { database, task, runs } = requireDataTask(input.connector, input.outputs);
  const program = programOf(task);
  const its = variables(job, database);
  const asOwner = its.DATA_OWNER_USER !== undefined && (job.job === "copy" || job.job === "load");
  if (asOwner && input.ownerPassword === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "This computer doesn't have the password of the database's login app_owner, which loads the app's data. Nothing was changed.",
      {
        hint: "Run `opscrew provision` here first, which sets it. Then run this command again.",
      },
    );
  }
  const end = await runs({
    region: input.region,
    appName: input.appName,
    environment: input.environment,
    task,
    run: input.run,
    variables: {
      ...its,
      ...(input.user === undefined ? {} : { DATA_USER: input.user }),
    },
    // A second line of the same secret, so it takes the administrator's way and no other.
    password: asOwner ? `${input.password}\n${input.ownerPassword}` : input.password,
    ...(program === undefined ? {} : { program }),
    ...(input.stop === undefined ? {} : { stop: input.stop }),
  });
  return dataTaskResult(job.job, end, "at" in job && job.at !== undefined);
}
