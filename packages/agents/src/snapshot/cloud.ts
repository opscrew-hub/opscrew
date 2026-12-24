/**
 * `opscrew snapshot` and `snapshot list` of an app on AWS, Azure or Google Cloud (issue #531): the
 * backups the cloud keeps of the database it runs for the app. Taking one is approved by its hash;
 * putting one back, deleting, scheduling and drilling stay with the cloud (`snapshotTarget`).
 */
import type { ManagedCloudSnapshotEntry } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, isManagedCloudTarget } from "@opscrew/plan-schema";
import { runAwsSnapshotList, runAwsSnapshotTake } from "../aws/operations";
import { runAzureSnapshotList, runAzureSnapshotTake } from "../azure/operations";
import { runGcpSnapshotList, runGcpSnapshotTake } from "../gcp/operations";
import { NOTHING_CHANGED } from "../promote/shared";
import {
  DATABASE_CONSOLE,
  managedCloudName,
  managedDatabase,
  managedDeployed,
  noManagedState,
} from "../shared/managed-cloud";
import { requireOwnPlace } from "../shared/managed-place";
import type { SnapshotRun } from "./run";
import type { SnapshotEntry, SnapshotServices, TakenSnapshot, TakeSnapshotOptions } from "./types";

/** True when `run`'s snapshots are the cloud's own. */
export function snapshotsAtCloud(run: Pick<SnapshotRun, "plan">): boolean {
  return isManagedCloudTarget(run.plan.target);
}

/** A backup's state that isn't a finished one, as the clouds word it. */
const UNFINISHED = /creat|progress|queue|pending|running|fail|delet/i;

/** The kind of the database `service` is, as a snapshot's part names it. */
const engineOf = (service: string) => (service.includes("mysql") ? "mysql" : "postgres");

/** @throws OpsCrewError `PHASE_PRECONDITION` when there is no database of the cloud's to read. */
async function requireDatabase(run: SnapshotRun): Promise<string> {
  const { deps, plan, environment } = run;
  const cloud = managedCloudName(plan.target.provider);
  const database = managedDatabase(plan);
  if (database === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no RDS, Azure Flexible Server or Cloud SQL database of its own on ${cloud}, so OpsCrew has nothing to snapshot there. ${NOTHING_CHANGED}`,
      { hint: `Back up the app's data in ${cloud}'s own console.` },
    );
  }
  if (await managedDeployed(deps.paths, plan)) return database;
  throw await noManagedState(deps, plan, "OpsCrew can't tell whether its database exists");
}

const place = (plan: DeployPlan) => `on ${managedCloudName(plan.target.provider)}`;

/** `run`'s plan, and the engine that reads its outputs when `services` has one. */
async function ownInput({ plan }: SnapshotRun, services: SnapshotServices | undefined) {
  const engine = await services?.engine?.(plan.infra.engine);
  return { plan, ...(engine === undefined ? {} : { engine }) };
}

/** The cloud's backups of the app's database, newest first. */
export async function listCloudSnapshots(
  run: SnapshotRun,
  services?: SnapshotServices,
): Promise<SnapshotEntry[]> {
  const { deps, plan } = run;
  const kind = engineOf(await requireDatabase(run));
  const { provider } = plan.target;
  const found: readonly ManagedCloudSnapshotEntry[] =
    provider === "aws"
      ? await runAwsSnapshotList(deps, { plan })
      : provider === "azure"
        ? await runAzureSnapshotList(deps, { plan })
        : await runGcpSnapshotList(deps, await ownInput(run, services));
  return found
    .map(
      ({ id, createdAt, status, sizeGb, automatic }): SnapshotEntry => ({
        id,
        kind: automatic === true ? "scheduled" : "manual",
        taken: createdAt,
        version: "",
        ...(sizeGb === undefined ? {} : { size: sizeGb * 1024 ** 3 }),
        services: [{ name: kind, kind, state: /fail/i.test(status) ? "failed" : "copied" }],
        where: `${place(plan)}${UNFINISHED.test(status) ? ` (${deps.redactor.redact(status).toLowerCase()})` : ""}`,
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
  const { provider } = plan.target;
  const taken =
    provider === "aws"
      ? await runAwsSnapshotTake(deps, { plan })
      : provider === "azure"
        ? await runAzureSnapshotTake(deps, { plan })
        : await runGcpSnapshotTake(deps, await ownInput(run, options.services));
  deps.reporter.success(
    `Asked ${managedCloudName(provider)} for the backup ${taken.id} of ${run.environment}'s database. It goes on there until it is done.`,
  );
  return {
    id: taken.id,
    where: place(plan),
    services: [{ name: kind, kind, state: "copied" }],
    next: `\`opscrew snapshot list${flags}\` shows when it is done; restore it in ${DATABASE_CONSOLE[provider as keyof typeof DATABASE_CONSOLE]}.`,
  };
}
