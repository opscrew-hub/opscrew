/**
 * `opscrew snapshot`, `snapshot list`, `snapshot delete` and `snapshot schedule` of an app on AWS,
 * Azure or Google Cloud (issue #531, feature 104): the backups the cloud keeps of the database it
 * runs for the app. Taking one is approved by its hash, deleting one by its typed id, and the
 * schedule is how long the cloud keeps its daily ones. `./cloud-drill` drills one.
 */
import { resolve } from "node:path";
import type { IacEngine, ManagedCloudSnapshotEntry } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError, plural } from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { cloudOfPlan } from "../clouds";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { NOTHING_CHANGED } from "../promote/shared";
import { withLiveLogin } from "../provision/dual-login";
import { planFile } from "../runners/words";
import { chooseEngine } from "../shared/engine";
import {
  accountText,
  type ManagedDatabaseAt,
  managedCloudName,
  managedDatabase,
  managedDeployed,
  noManagedState,
  previousOutputs,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import { requireOwnPlace } from "../shared/managed-place";
import { writePlanIfChanged } from "../shared/plan-file";
import { type RestoredDatabase, requireNoUnfinishedRestore } from "./cloud-restore-record";
import type { SnapshotRun } from "./run";
import type { ScheduleOnOptions } from "./schedule";
import { provisionLine, type SnapshotSettingChange } from "./settings";
import type {
  DeletedSnapshot,
  SnapshotEntry,
  SnapshotServices,
  TakenSnapshot,
  TakeSnapshotOptions,
} from "./types";

/** True when `run`'s snapshots are the cloud's own. */
export function snapshotsAtCloud(run: Pick<SnapshotRun, "plan">): boolean {
  return isManagedCloudTarget(run.plan.target);
}

/** A backup's state that isn't a finished one, as the clouds word it. */
export const UNFINISHED =
  /creat|progress|queue|pending|running|fail|delet|skipped|overdue|unspecified/i;

/** The kind of the database `service` is, as a snapshot's part names it. */
export const engineOf = (service: string): "postgres" | "mysql" | "mongodb" =>
  service.includes("mongodb")
    ? "mongodb"
    : service.includes("mysql") || service.includes("mariadb")
      ? "mysql"
      : "postgres";

/** @throws OpsCrewError `PHASE_PRECONDITION` for an app without a database of the cloud's. */
function plannedDatabase({ plan, environment }: SnapshotRun): string {
  const cloud = managedCloudName(plan.target.provider);
  const database = managedDatabase(plan);
  if (database !== undefined) return database;
  const managedEmail = isManagedCloudTarget(plan.target)
    ? cloudFacts(plan.target.provider).managedEmail(plan.target)
    : undefined;
  if (managedEmail !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no managed database on ${cloud}, and ${managedEmail.displayName} (${managedEmail.service}) is stateless outbound email (N/A for snapshots, restore, and restore drills). ${NOTHING_CHANGED}`,
      {
        hint: `${managedEmail.displayName} configuration is reproduced from Terraform HCL + DNS records; check live Sandbox and DKIM/MAIL FROM verification with \`opscrew status\` or \`opscrew verify\`.`,
      },
    );
  }
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${environment} has no RDS, Azure Flexible Server or Cloud SQL database of its own on ${cloud}, so OpsCrew has nothing to snapshot there. ${NOTHING_CHANGED}`,
    { hint: `Back up the app's data in ${cloud}'s own console.` },
  );
}

/** @throws OpsCrewError `PHASE_PRECONDITION` when there is no database of the cloud's to read. */
export async function requireDatabase(run: SnapshotRun): Promise<string> {
  const { deps, plan } = run;
  const database = plannedDatabase(run);
  if (await managedDeployed(deps.paths, plan)) return database;
  throw await noManagedState(deps, plan, "OpsCrew can't tell whether its database exists");
}

export const place = (plan: DeployPlan) => `on ${managedCloudName(plan.target.provider)}`;

/** `run`'s plan, and the engine that reads its outputs when `services` has one. */
async function ownInput({ plan }: SnapshotRun, services: SnapshotServices | undefined) {
  const engine = await services?.engine?.(plan.infra.engine);
  return { plan, ...(engine === undefined ? {} : { engine }) };
}

/** The app's database at its cloud, once this terminal is known to reach the app's own place. */
export async function cloudDatabase(run: SnapshotRun, command: string): Promise<ManagedDatabaseAt> {
  const { deps, plan, services } = run;
  await requireDatabase(run);
  await requireOwnPlace(deps, plan, { command });
  return databaseAt(deps, plan, await services.engine?.(plan.infra.engine));
}

/** Where the cloud runs the database of `plan`; `engine` reads its outputs. */
export function databaseAt(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
): Promise<ManagedDatabaseAt> {
  return cloudOfPlan(plan).database(deps, {
    plan,
    ...(engine === undefined ? {} : { engine }),
  });
}

/** Where `plan`'s database is and what its infrastructure put out, for a look at a restore of it. */
export function restoredDatabase(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine: SnapshotServices["engine"],
): RestoredDatabase {
  const database = async () => databaseAt(deps, plan, await engine?.(plan.infra.engine));
  return {
    database,
    outputs: async () => {
      const chosen = await chooseEngine(deps, plan.infra.engine, engine);
      return withLiveLogin(deps, plan, {
        at: await database(),
        engine: chosen,
        outputs: await previousOutputs(chosen, resolve(deps.paths.root, plan.infra.dir), deps.env),
      });
    },
  };
}

/** The cloud's backups of `at`, as it lists them. */
export function backupsOf({ connector, region, service, instance }: ManagedDatabaseAt) {
  return connector.listSnapshots({ region, service, identifierPrefix: instance });
}

/** @throws OpsCrewError `PHASE_PRECONDITION`: the cloud has no backup `id` of the app's database. */
export function noSuchBackup({ plan, environment, flags }: SnapshotRun, id: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `${environment} has no snapshot ${id} ${place(plan)}. ${NOTHING_CHANGED}`,
    { hint: `\`opscrew snapshot list${flags}\` shows its snapshots.` },
  );
}

/** The stop when the cloud's installed package is older than `what`. */
export function olderPackage(plan: DeployPlan, what: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The installed ${managedCloudName(plan.target.provider)} package can't ${what} yet. ${NOTHING_CHANGED}`,
    { hint: `Run \`opscrew plugin add ${plan.target.provider}\`, then this command again.` },
  );
}

/** The cloud's backups of the app's database, newest first. */
export async function listCloudSnapshots(
  run: SnapshotRun,
  services?: SnapshotServices,
): Promise<SnapshotEntry[]> {
  const { deps, plan } = run;
  const kind = engineOf(await requireDatabase(run));
  const found = await cloudOfPlan(plan).snapshotList(deps, await ownInput(run, services));
  return found
    .map(
      ({ id, createdAt, status, sizeGb, automatic, expiresAt }): SnapshotEntry => ({
        id,
        kind: automatic === true ? "scheduled" : "manual",
        taken: createdAt,
        version: "",
        ...(sizeGb === undefined ? {} : { size: sizeGb * 1024 ** 3 }),
        services: [{ name: kind, kind, state: /fail/i.test(status) ? "failed" : "copied" }],
        where: `${place(plan)}${UNFINISHED.test(status) ? ` (${deps.redactor.redact(status).toLowerCase()})` : ""}${expiresAt === undefined ? "" : ` (deleted by itself ${formatUtc(expiresAt)})`}`,
        offsite: false,
      }),
    )
    .sort((a, b) => Date.parse(b.taken) - Date.parse(a.taken));
}

/** Takes a backup of the app's database at the cloud, once its hash is approved. */
export async function takeCloudSnapshot(
  run: SnapshotRun,
  options: TakeSnapshotOptions,
): Promise<TakenSnapshot> {
  const { deps, plan, flags } = run;
  if ((options.skip ?? []).length > 0) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `--skip leaves a service out of a snapshot, and ${managedCloudName(plan.target.provider)} copies the app's one database whole. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew snapshot${flags}\` without --skip.` },
    );
  }
  const kind = engineOf(await requireDatabase(run));
  await requireOwnPlace(deps, plan, { command: "snapshot" });
  await requireNoUnfinishedRestore(
    deps,
    plan,
    "take a snapshot",
    restoredDatabase(deps, plan, options.services?.engine),
  );
  const taken = await cloudOfPlan(plan).snapshotTake(deps, await ownInput(run, options.services));
  deps.reporter.success(
    `Asked ${managedCloudName(plan.target.provider)} for the backup ${taken.id} of ${run.environment}'s database. It goes on there until it is done.${taken.expiresAt === undefined ? "" : ` It is deleted by itself ${formatUtc(taken.expiresAt)}: copy what you need for longer out of it before then.`}`,
  );
  return {
    id: taken.id,
    where: place(plan),
    services: [{ name: kind, kind, state: "copied" }],
    next: `\`opscrew snapshot list${flags}\` shows when it is done; \`opscrew restore --drill ${taken.id}${flags}\` then proves that it restores.`,
  };
}

/** Writes to the audit log. What was done stays done, so a log that can't be written is a warning. */
export async function audited(run: SnapshotRun, action: string, target: string, detail: string) {
  const { deps } = run;
  await deps.audit
    .append({
      kind: "provider-call",
      actor: "opscrew",
      action,
      target,
      decision: "approved",
      detail: deps.redactor.redact(detail),
    })
    .catch((error: unknown) => {
      deps.reporter.warn(
        `OpsCrew could not write "${action}" in its audit log: ${deps.redactor.redact(errorText(error))}`,
      );
    });
}

/** The days in `count`, for a user. */
const days = (count: number) => plural(count, "day");

/**
 * Deletes the backup `id`, which was taken by hand, of the app's database, once its id is typed
 * (FR-10408). The cloud's own daily ones are left to it.
 * @throws OpsCrewError `PHASE_PRECONDITION` for an automatic one, with until when the cloud keeps it,
 * or one the cloud doesn't have, and `APPROVAL_REFUSED`; nothing changed.
 */
export async function deleteCloudSnapshot(run: SnapshotRun, id: string): Promise<DeletedSnapshot> {
  const { deps, plan, environment, flags } = run;
  const cloud = managedCloudName(plan.target.provider);
  const at = await cloudDatabase(run, `snapshot delete ${id}`);
  const { connector, plugin, region, service, instance } = at;
  const { deleteSnapshot, readDatabase } = connector;
  if (deleteSnapshot === undefined || readDatabase === undefined) {
    throw olderPackage(plan, "delete a snapshot");
  }
  // It may be the one that is put back now, or the way back from that.
  await requireNoUnfinishedRestore(deps, plan, "delete a snapshot", {
    ...restoredDatabase(deps, plan, run.services.engine),
    database: async () => at,
  });
  const account = await requireManagedAccount(deps, plugin, connector);
  const backup = (await backupsOf(at)).find((one) => one.id === id);
  if (backup === undefined) throw noSuchBackup(run, id);
  const kept = async () => {
    const facts = await readDatabase({ region, service, instance });
    if (facts.backupsStopped === true) {
      return {
        each: `its schedule there is stopped or gone, so this one stays until you delete it in ${cloud} yourself`,
      };
    }
    const { keepsDays, backupsUnread = `${cloud} didn't say` } = facts;
    if (keepsDays === undefined) {
      const why = deps.redactor.redact(backupsUnread).replace(/\.$/, "");
      return { each: `OpsCrew couldn't read for how long: ${why}` };
    }
    const end = new Date(Date.parse(backup.createdAt) + keepsDays * 86_400_000).toISOString();
    const until = `until about ${formatUtc(backup.expiresAt ?? end)}`;
    return { until, each: `it keeps each for ${days(keepsDays)}, this one ${until}` };
  };
  if (backup.automatic === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The snapshot ${id} is one of ${cloud}'s own daily backups, which OpsCrew leaves to ${cloud}: ${(await kept()).each}. ${NOTHING_CHANGED}`,
      {
        hint: `\`opscrew snapshot schedule on --keep <days>${flags}\` changes how long. \`opscrew snapshot delete\` deletes the ones taken by hand.`,
      },
    );
  }
  if (service === "flexible-mysql") {
    // Its API has no deletion of a backup but in preview versions.
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Azure can't delete a single backup of a MySQL database: it keeps ${id} ${(await kept()).until ?? "as long as its daily ones"}, then deletes it by itself. ${NOTHING_CHANGED}`,
    );
  }
  const where = place(plan);
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Delete the snapshot ${id} of ${environment} ${where}`,
    details: [
      `The snapshot ${id} taken by hand, ${formatUtc(backup.createdAt)}, ${where}: a backup of the database ${instance} (${service}, ${region}, in ${accountText(plugin, account)}).`,
      "It is deleted for good: nothing can put it back. The app's database and its other backups stay as they are.",
      `Typing ${id} approves it.`,
    ].join("\n"),
    allowDestroy: true,
    confirmPhrase: id,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `The snapshot ${id} was not deleted${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew snapshot delete ${id}${flags}\` again and type ${id} (in a script: --confirm ${id}).`,
      },
    );
  }
  await requireSameAccount(deps, plugin, connector, account);
  deps.reporter.step(`Deleting the snapshot ${id} ${where}`);
  const outcome = await deleteSnapshot({ region, service, instance, snapshotId: id });
  const listed = ({ id: its, status }: ManagedCloudSnapshotEntry) =>
    its === id && !/^deleted$/i.test(status);
  if (outcome === "already gone" && (await backupsOf(at)).some(listed)) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `${cloud} answered that it has no snapshot ${id}, and still lists it, so OpsCrew can't tell whether it is deleted.`,
      { hint: `Look again in a few minutes with \`opscrew snapshot list${flags}\`.` },
    );
  }
  await audited(run, "delete a snapshot", `${cloud} database ${instance}`, `${id}: ${outcome}`);
  if (outcome === "deleted") {
    deps.reporter.success(`Deleted the snapshot ${id} of ${environment} ${where}.`);
  } else {
    deps.reporter.info(`The snapshot ${id} of ${environment} ${where} was already gone.`);
  }
  return { id, where, outcome };
}

/** How many days each database can keep its daily backups. */
const KEEPS: Readonly<Record<string, readonly [least: number, most: number]>> = {
  "rds-postgres": [1, 35],
  "rds-mysql": [1, 35],
  "aurora-postgres-serverless-v2": [1, 35],
  "aurora-mysql-serverless-v2": [1, 35],
  "ec2-ebs-postgres": [1, 1000],
  "ec2-ebs-mysql": [1, 1000],
  "ec2-ebs-mariadb": [1, 1000],
  "ec2-ebs-mongodb": [1, 1000],
  "mongodb-atlas-aws": [1, 365],
  "flexible-postgres": [7, 35],
  "flexible-mysql": [1, 35],
  "cloud-sql-postgres": [1, 365],
  "cloud-sql-mysql": [1, 365],
};
/** What the infrastructure files have for a plan that doesn't say. */
const KEEPS_DEFAULT = 7;
/** The plan's setting, as `opscrew design --set` takes it. */
const KEEPS_SETTING = "database.backupRetentionDays";

/**
 * `opscrew snapshot schedule on` at a cloud: how many days it keeps its daily backups (`--keep`),
 * which the plan then says and the next provision sets. Nothing else of a schedule can be chosen
 * there, and the lines name what was asked for.
 * @throws OpsCrewError `PHASE_PRECONDITION` without a database of the cloud's or with its backups
 * turned off in the plan, and `INVALID_INPUT` for days the cloud doesn't take; nothing changed.
 */
export async function scheduleCloudSnapshots(
  run: SnapshotRun,
  options: ScheduleOnOptions,
): Promise<SnapshotSettingChange> {
  const { deps, plan, environment, flags } = run;
  const { target } = plan;
  const service = plannedDatabase(run);
  if (!isManagedCloudTarget(target)) throw new Error("only a managed cloud's plan gets here");
  const cloud = managedCloudName(target.provider);
  const { dailyBackups, expiresSnapshots } = cloudFacts(target.provider);
  if (!dailyBackups(target)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The plan of ${environment} has ${cloud}'s daily backups turned off. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`opscrew design --set guardrails.automatedBackups=true${flags}\` first, then this command again.`,
      },
    );
  }
  const [least, most] = KEEPS[service] ?? [1, 35];
  const { keep } = options;
  if (keep !== undefined && (keep < least || keep > most)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${cloud} keeps the daily backups of this database for ${least} to ${most} days, not ${keep}. ${NOTHING_CHANGED}`,
      { hint: `Give \`--keep\` a number of days from ${least} to ${most}.` },
    );
  }
  const { database } = target.components;
  const set = database?.config.backupRetentionDays;
  // The infrastructure files have the default for days the cloud doesn't take, too.
  const now =
    typeof set === "number" && Number.isInteger(set) && set >= least && set <= most
      ? set
      : KEEPS_DEFAULT;
  const others = [
    ...(options.every === undefined || options.every === "daily"
      ? []
      : [`--every ${options.every}`]),
    ...(options.stop ?? []).map((name) => `--stop ${name}`),
  ];
  const lines = [
    ...(others.length === 0
      ? []
      : [
          `${listText(others)} ${others.length === 1 ? "isn't" : "aren't"} available ${place(plan)}: it backs the database up once a day while it runs, and only how long it keeps each backup can be changed.`,
        ]),
  ];
  if (keep === undefined || keep === now || database === undefined) {
    return {
      plan,
      changed: false,
      lines: [
        `${cloud} backs up ${environment}'s database once a day and keeps each backup for ${days(now)}, as the plan says. ${NOTHING_CHANGED}`,
        `That is read from the plan, not from ${cloud}: \`opscrew provision${flags}\` sets it there if it was changed.`,
        ...lines,
        ...(keep === undefined
          ? [`\`opscrew snapshot schedule on --keep <days>${flags}\` changes how long.`]
          : []),
      ],
    };
  }
  const config = { ...database.config, backupRetentionDays: keep };
  const after = {
    ...plan,
    target: {
      ...target,
      // A later design keeps it as a choice of the user's.
      ...(target.choices === undefined
        ? {}
        : {
            choices: [
              ...target.choices.filter(
                (flag) => !/^database\.(?:config\.)?backupRetentionDays=/.test(flag),
              ),
              `${KEEPS_SETTING}=${keep}`,
            ],
          }),
      components: { ...target.components, database: { ...database, config } },
    },
  } as DeployPlan;
  await writePlanIfChanged(deps, after);
  return {
    plan: after,
    changed: true,
    lines: [
      `Daily backups of ${environment}'s database at ${cloud} (${KEEPS_SETTING} in ${planFile(plan)}): each kept for ${days(now)} → ${days(keep)}.`,
      ...lines,
      ...(expiresSnapshots
        ? [
            keep < now
              ? `Once that is set, ${cloud} deletes every backup older than ${days(keep)}, the snapshots you took by hand too: it keeps both kinds equally long.`
              : `${cloud} keeps the snapshots you took by hand equally long, so theirs changes too.`,
          ]
        : [
            ...(keep < now
              ? [`Once that is set, ${cloud} deletes its daily backups older than ${days(keep)}.`]
              : []),
            "The snapshots taken by hand don't change.",
          ]),
      provisionLine(run, `have ${cloud} keep them that long`),
    ],
  };
}
