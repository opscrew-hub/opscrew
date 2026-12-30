/**
 * `opscrew restore --drill [<id>]` and `--drill --remove` of an app on AWS, Azure or Google Cloud
 * (feature 104, plan.md decision 7): a restore's first half. The cloud restores one of its backups
 * of the app's database into a throwaway server (`./cloud-copy`), the data task reads every table
 * of it, and the server is deleted, whatever happened. That proves that the snapshot restores and
 * can be read; the app isn't started. The app's own database is never written to.
 */
import { resolve } from "node:path";
import type {
  ManagedCloudDatabaseCopy,
  ManagedCloudDatabaseFacts,
  ManagedCloudProviderId,
  ManagedCloudSnapshotEntry,
} from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  formatMoney,
  listText,
  OpsCrewError,
  plural,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import { drillName } from "@opscrew/iac-templates";
import { isManagedCloudTarget } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { cloudFacts, factsOfTarget } from "../clouds/facts";
import { NOTHING_CHANGED } from "../promote/shared";
import { withLiveLogin } from "../provision/dual-login";
import {
  type DataTaskResult,
  requireDataTask,
  requireFreeDataTask,
  runDataTask,
} from "../shared/data-task";
import { chooseEngine } from "../shared/engine";
import {
  accountText,
  managedCloudName,
  previousOutputs,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import { randomPassword } from "../shared/ssh-keys";
import {
  audited,
  backupsOf,
  cloudDatabase,
  engineOf,
  noSuchBackup,
  olderPackage,
  place,
  UNFINISHED,
} from "./cloud";
import {
  type CopyPlace,
  copyKind,
  copyPrefix,
  type FoundCopies,
  findCopies,
  goneText,
  makeCopy,
  makesCopies,
  type Removal,
  removeCopy,
  serversOf,
  unmarkedText,
} from "./cloud-copy";
import { type CopyLogin, copyLoginOf, loginLine } from "./copy-login";
import { drillCommandText } from "./drill-core";
import { typedApprovalRefused } from "./restore-checks";
import type { SnapshotRun } from "./run";
import type { DrillReport, DrillRequest, DrillSnapshotOptions } from "./types";

/** How each cloud counts the time of a database server. */
const BILLED: Readonly<Record<ManagedCloudProviderId, string>> = {
  aws: "AWS counts by the second, ten minutes at least",
  azure: "Azure counts each hour that has started as a whole one",
  gcp: "Google Cloud counts by the second",
};
/** The hours that the clouds' prices count in a month. */
const HOURS = 730;

const usd = (amount: number) => formatMoney({ amount, currency: "USD" });

/** What a server like the app's costs while it runs. */
export function priceText(
  provider: ManagedCloudProviderId,
  facts: ManagedCloudDatabaseFacts,
): string {
  const { size, storageGb, monthlyUsd, copy } = facts;
  if (copy !== undefined) {
    return `about ${usd(copy.hourlyUsd)} an hour while it runs (${copy.size} with ${copy.storageGb} GB), charged by the hour.${copy.storageGb > copy.includedGb ? ` That price has ${copy.includedGb} GB in it: the larger disk costs more, and OpsCrew has no price for it.` : ""}`;
  }
  const what = `${size} with ${storageGb} GB`;
  return monthlyUsd === undefined
    ? `OpsCrew has no price for ${what}: it costs what the app's own database server costs, for as long as it runs; ${BILLED[provider]}.`
    : `about ${usd(monthlyUsd / HOURS)} an hour while it runs (${what}, ${usd(monthlyUsd)} for a whole month); ${BILLED[provider]}.`;
}

/**
 * What an approval's hash has of `facts`: not the memory that is free or what the cloud does with the
 * cluster at the moment, which are others the next time, nor a backup schedule that is read apart from the database and may be unreadable the next time.
 */
export function approvedFacts({
  freeMemoryMb: _free,
  copy,
  clusterStatus: _status,
  dlmPolicyId,
  backupsStopped,
  backupsUnread,
  keepsDays,
  ...facts
}: ManagedCloudDatabaseFacts) {
  const apart = dlmPolicyId ?? backupsStopped ?? backupsUnread;
  return {
    ...facts,
    ...(apart === undefined && keepsDays !== undefined ? { keepsDays } : {}),
    ...(copy === undefined ? {} : { copyFacts: copy }),
  };
}

/** A copy as an approval and a report name it. */
export function named({ id, name, kind, createdAt }: ManagedCloudDatabaseCopy): string {
  if (kind === "login") return `the temporary login ${name ?? id}, without a server`;
  const more = [
    ...(name === undefined ? [] : [`called ${name} there`]),
    ...(createdAt === undefined ? [] : [`made ${formatUtc(createdAt)}`]),
  ];
  return more.length === 0 ? id : `${id} (${more.join(", ")})`;
}

/** What goes on in a copy of a database by itself, for an approval. */
export const runsItself = (kind: "postgres" | "mysql" | "mongodb") =>
  kind === "mongodb"
    ? "The throwaway MongoDB copy has no public IP access list and only private VPC peering / PrivateLink access (or --network none on the DB host); no application containers connect to it while it runs."
    : `What runs by itself in the database runs in that server too, FOR REAL, for as long as it exists: ${kind === "mysql" ? "MySQL's events" : "jobs of pg_cron and subscriptions"}. A job there that sends mail, calls an address or writes to another server does so a second time.${kind === "mysql" ? "" : " An enabled subscription in it can take changes meant for the app's own database, which are then lost to that one."} If that would do harm, turn it off in the app's database, take a new snapshot and use that one.`;

/** How long a stopped run waits for the request under way, and for a login's clean-up. */
const SETTLE_MS = 60_000;

/** `work`, which ends by itself soon after a stop: a stopped run waits a minute for that at most. */
export function settled<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  if (signal === undefined) return work;
  const late = new Promise<never>((_, failed) => {
    const stopped = async () => {
      await sleep(SETTLE_MS);
      failed(new OpsCrewError("COMMAND_FAILED", "It was stopped."));
    };
    if (signal.aborted) void stopped();
    else signal.addEventListener("abort", () => void stopped(), { once: true });
  });
  return Promise.race([work, late]);
}

/** The least a sign-in that can't be renewed must last when a drill or a restore starts. */
const SIGN_IN_MINUTES = 45;

/**
 * Stops a drill or a restore while the cloud's sign-in, which can't be renewed, ends too soon.
 * @throws OpsCrewError `CREDENTIALS_INVALID` when that is before it has ended; nothing changed.
 */
export function requireLastingSignIn(run: SnapshotRun, endsAt: string | undefined): void {
  if (endsAt === undefined) return;
  const minutes = Math.floor((Date.parse(endsAt) - run.deps.clock.now().getTime()) / 60_000);
  if (minutes >= SIGN_IN_MINUTES) return;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `Google Cloud's access token ends in ${plural(Math.max(0, minutes), "minute")}, and OpsCrew needs it until the throwaway server is deleted. ${NOTHING_CHANGED}`,
    {
      hint: `Get a new one that lasts an hour: run \`gcloud auth login\`, then \`export GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token)\`, then this command again.`,
    },
  );
}

/** What the approval says of the sign-in, which has to last until the server is deleted. */
export function signInLine(provider: ManagedCloudProviderId, endsAt: string | undefined): string {
  return `${cloudFacts(provider).signInEnds(endsAt)} If it ends earlier, the server stays and costs money until you sign in again and`;
}

/** The backup that `id` names, the newest finished one without it. */
export async function pickBackup(
  run: SnapshotRun,
  at: CopyPlace,
  id: string | undefined,
  verb: "drill" | "restore" = "drill",
): Promise<ManagedCloudSnapshotEntry> {
  const { plan, environment, flags } = run;
  const backups = await backupsOf(at);
  const done = backups.filter(({ status }) => !UNFINISHED.test(status));
  if (id === undefined) {
    const newest = done.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
    if (newest !== undefined) return newest;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no finished snapshot ${place(plan)} to drill. ${NOTHING_CHANGED}`,
      {
        hint: `Take one with \`opscrew snapshot${flags}\`; \`opscrew snapshot list${flags}\` shows when it is done.`,
      },
    );
  }
  const backup = backups.find((one) => one.id === id);
  if (backup === undefined) throw noSuchBackup(run, id);
  if (done.includes(backup)) return backup;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The snapshot ${id} isn't a finished one: ${managedCloudName(plan.target.provider)} says ${backup.status.toLowerCase()}. ${NOTHING_CHANGED}`,
    {
      hint: `\`opscrew snapshot list${flags}\` shows when it is done, and the others you can ${verb}.`,
    },
  );
}

/** What the infrastructure put out, with its data task. */
export async function outputsWithTask(run: SnapshotRun, at: CopyPlace) {
  const { connector } = at;
  const { deps, plan, services } = run;
  const engine = await chooseEngine(deps, plan.infra.engine, services.engine);
  const outputs = await withLiveLogin(deps, plan, {
    at,
    engine,
    outputs: await previousOutputs(engine, resolve(deps.paths.root, plan.infra.dir), deps.env),
  });
  const compute = "compute" in plan.target ? plan.target.compute : undefined;
  const { database } = requireDataTask(
    connector,
    outputs,
    factsOfTarget(plan.target)?.dataTaskHint(compute, run.flags),
  );
  return { outputs, user: database.adminUser ?? database.user };
}

/** The drill's outcome in words, by how far it got. It never says that a backup is bad. */
function told(
  run: SnapshotRun,
  id: string,
  result: DataTaskResult,
): Pick<DrillReport, "outcome" | "summary" | "reason"> {
  const again = drillCommandText(run.flags, { id });
  const restored = `The snapshot ${id} restored into a throwaway server`;
  if (!result.ok) {
    const { reason, message } = result;
    if (reason === "error") {
      return {
        outcome: "failed",
        summary: `${restored}, but not everything in it could be read. ${message} That needn't be the backup: a view or a function of the app's own database that no longer works does it too. If the error names one, repair or delete it in the app's database, take a new snapshot with \`opscrew snapshot${run.flags}\` and drill that. Otherwise run \`${again}\` again.`,
        reason,
      };
    }
    if (reason === "no-database") {
      return {
        outcome: "failed",
        summary: `${restored}, and the app's database isn't in it, so there was nothing to read. A snapshot from before the app had its database is like that. Otherwise drill another one: \`opscrew snapshot list${run.flags}\` shows them.`,
        reason,
      };
    }
    const list = `\`opscrew snapshot list${run.flags}\` shows them`;
    const own: Readonly<Record<string, string>> = {
      "unfinished-source": `${restored}, but it was taken while a restore of the app's database was running, so it doesn't have the app's whole data. Don't restore the app from it. Drill one from before or after that restore: ${list}.`,
      "short-log": `${restored}, but the cloud's log doesn't show everything that was read, so the drill proves nothing either way. ${message} Run \`${again}\` again in a few minutes.`,
      permission: `${restored}, but not everything in it could be read. ${message} Give that user the rights in the app's own database, take a new snapshot with \`opscrew snapshot${run.flags}\` and drill that.`,
      "newer-engine": `${restored}, but its version of the database is newer than OpsCrew's data task can read, so the drill proves nothing either way. Update OpsCrew, run \`opscrew provision${run.flags}\`, then \`${again}\` again.`,
      "no-space": `${restored}, but a disk ran full while it was read, so the drill proves nothing either way. Run \`${again}\` again. If that ends the same way, enlarge the app's database's disk in the cloud's console and take a new snapshot.`,
    };
    const summary = own[reason];
    if (summary !== undefined) return { outcome: "failed", summary, reason };
    return {
      outcome: "failed",
      summary: `The copy of the snapshot ${id} was made, but not read, so the drill proves nothing either way. ${message} Run \`${again}\` again.`,
      reason,
    };
  }
  const { tables = 0, databases = [] } = result;
  if (tables === 0) {
    return {
      outcome: "failed",
      summary: `${restored} and could be opened, but it has no table, so there was nothing to read. That is right while the app has made none. If it had some when the snapshot was taken, drill another one: \`opscrew snapshot list${run.flags}\` shows them.`,
      reason: "no-table",
    };
  }
  const each = databases
    .filter((one) => one.tables > 0)
    .map((one) => `${one.name} (${plural(one.tables, "table")}, ${plural(one.rows, "row")})`);
  return {
    outcome: "healthy",
    summary: `${restored}, and every table in it could be read${each.length === 0 ? `: ${plural(tables, "table")}` : `: ${listText(each)}`}. The app itself wasn't started.`,
  };
}

/** A copy that is, or may be, still there. */
type Left = Pick<ManagedCloudDatabaseCopy, "id"> & Extract<Removal, { state: "left" }>;

/** Removes `copies`, which were listed; those that may still be there, each with why. */
async function removeAll(
  run: SnapshotRun,
  at: CopyPlace,
  copies: readonly ManagedCloudDatabaseCopy[],
): Promise<Left[]> {
  const left: Left[] = [];
  for (const { id, kind } of copies) {
    const removal = await removeOne(run, at, id, () => "listed", kind);
    if (removal.state === "left") left.push({ id, ...removal });
  }
  return left;
}

function removeOne(
  run: SnapshotRun,
  at: CopyPlace,
  id: string,
  requested: Parameters<typeof removeCopy>[4],
  kind?: ManagedCloudDatabaseCopy["kind"],
) {
  run.deps.reporter.step(
    `Removing the ${copyKind(kind)} ${id} ${place(run.plan)}: this can take minutes`,
  );
  return removeCopy(run.deps, at, "drill", id, requested, run.services.sleep);
}

/** What to do about copies that may still be there. */
function leftText(run: SnapshotRun, left: readonly Left[]): string {
  const cloud = managedCloudName(run.plan.target.provider);
  // `--remove` finds only what has OpsCrew's marks.
  const remove = left.some(({ unmarked }) => unmarked !== true)
    ? `run \`${drillCommandText(run.flags, { remove: true })}\`, or delete it in ${cloud}'s console. The next drill removes it first, too.`
    : `delete it in ${cloud}'s console, by its name.`;
  return `OpsCrew couldn't confirm that ${left.map(goneText).join(", nor that ")}. ${serversOf(left).length > 0 ? "A server costs money until it is deleted" : "To delete it"}: ${remove}`;
}

/** Warns of servers with a copy's name and without its marks, which OpsCrew never deletes. */
function warnUnmarked(run: SnapshotRun, { unmarked }: FoundCopies): void {
  if (unmarked.length === 0) return;
  run.deps.reporter.warn(unmarkedText(unmarked, run.plan.target.provider));
}

/** `--drill --remove`: the servers that earlier drills left. */
async function removeLeft(run: SnapshotRun, at: CopyPlace): Promise<DrillReport> {
  const { deps, plan, environment, flags } = run;
  const { plugin, connector, region, service, instance } = at;
  const where = place(plan);
  const base = { where, proves: "", parts: [], tables: [], ownLogins: [] };
  const account = await requireManagedAccount(deps, plugin, connector);
  const found = await findCopies(at, "drill");
  warnUnmarked(run, found);
  const copies = found.own;
  if (copies.length === 0) {
    const summary =
      found.unmarked.length === 0
        ? `There is no drill's copy ${where}. ${NOTHING_CHANGED}`
        : `There is no drill's copy with OpsCrew's marks ${where}. ${NOTHING_CHANGED}`;
    deps.reporter.info(summary);
    return { ...base, outcome: "none", summary };
  }
  const ids = copies.map(({ id }) => id).sort();
  const servers = serversOf(copies).length > 0;
  const what = servers ? "The drill's copy" : "The drill's temporary login";
  const name = drillName(plan.app.name);
  const hash = sha256Hex(
    canonicalJson({
      environment,
      kind: "drill-remove",
      app: plan.app.name,
      cloud: plan.target.provider,
      account,
      region,
      service,
      instance,
      copies: ids,
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: servers
      ? `Remove the restore drill's copy of ${environment} ${where}`
      : `Remove the temporary login of a restore drill of ${environment} ${where}`,
    details: [
      `It deletes ${listText(copies.map(named))} ${where} (${region}, in ${accountText(plugin, account)})${servers ? `, with the copy's data: throwaway database servers that restore drills of ${instance} made and left` : `, which a restore drill of ${instance} made and left. No data goes with it`}.`,
      "If a drill runs now on another computer, this stops it.",
      `The app's own database ${instance} is not touched.`,
      `Typing ${name} approves it.`,
      `Removal hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `${what} was not removed`,
      approval.reason,
      drillCommandText(flags, { remove: true }),
      name,
      hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, account);
  const left = await removeAll(run, at, copies);
  await audited(
    run,
    "remove a restore drill's copy",
    hash,
    `${ids.join(", ")}: ${left.length === 0 ? "removed" : `not confirmed: ${left.map(({ id }) => id).join(", ")}`}`,
  );
  if (left.length > 0) {
    const summary = leftText(run, left);
    deps.reporter.warn(summary);
    return { ...base, outcome: "failed", removal: "failed", reason: "not-removed", summary };
  }
  const summary = `Removed ${what.replace("The", "the")} ${where}: ${listText(ids)}.`;
  deps.reporter.success(summary);
  return { ...base, outcome: "removed", removal: "removed", summary };
}

/** Asks for the drill's approval, like a destroy: `<app>-drill` typed. */
async function approved(
  run: SnapshotRun,
  at: CopyPlace,
  o: {
    backup: ManagedCloudSnapshotEntry;
    facts: ManagedCloudDatabaseFacts;
    leftovers: readonly ManagedCloudDatabaseCopy[];
    account: string;
    canStop: boolean;
    signInEndsAt: string | undefined;
    login: Pick<CopyLogin, "hours"> | undefined;
  },
): Promise<string> {
  const { deps, plan, environment, flags } = run;
  const { plugin, region, service, instance } = at;
  const { backup, facts, leftovers, account, login } = o;
  const provider = plugin.id;
  const cloud = managedCloudName(provider);
  const closed = cloudFacts(provider).closesCopies;
  const name = drillName(plan.app.name);
  const prefix = copyPrefix(instance, "drill");
  const hash = sha256Hex(
    canonicalJson({
      environment,
      kind: "drill",
      app: plan.app.name,
      cloud: provider,
      account,
      region,
      service,
      instance,
      snapshot: backup.id,
      ...approvedFacts(facts),
      copy: prefix,
      ...(login === undefined ? {} : { login: "temporary" }),
      leftovers: leftovers.map(({ id }) => id).sort(),
    }),
  );
  const remove = drillCommandText(flags, { remove: true });
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Run a restore drill of the snapshot ${backup.id} of ${environment} on ${cloud}`,
    details: [
      `The drill restores the snapshot ${backup.id} (${backup.automatic === true ? "a daily backup" : "taken by hand"}, ${formatUtc(backup.createdAt)}) into a throwaway database server, reads every table of it, then deletes the server.`,
      `  It creates and deletes: the ${service} server ${prefix}<time> in ${region}, in ${accountText(plugin, account)}, ${facts.copy === undefined ? `as large as the app's own (${instance})` : `a ${facts.copy.size} with a disk as large as the app's own (${instance})`}.`,
      `  Price: ${priceText(provider, facts)} A drill often takes 15 to 60 minutes, longer with much data.`,
      login !== undefined
        ? `  Network: no public address. It is in the app's own private network. OpsCrew reads it with ${loginLine(login, "this server")}. The app's own login isn't changed.`
        : `  Network: no public address. ${closed ? "Only OpsCrew's data task can reach it" : "It is in the app's own private network, so what runs there can reach it"}, and it opens only with a new password that is made for this drill and kept nowhere${closed ? "" : ", and with the database logins the snapshot itself has"}.`,
      ...(leftovers.length === 0
        ? []
        : [
            `  It first deletes ${listText(leftovers.map(named))}, which earlier drills left. If one of those drills runs now on another computer, this stops it.`,
          ]),
      `  ${runsItself(engineOf(service))}`,
      `  It proves that the snapshot restores and that every table in it can be read. The app isn't started, and its own database is not touched.`,
      `Its bounds: OpsCrew waits two hours at most for the server, for the reading and for the deletion, and deletes the server after a failure too. ${o.canStop ? "Ctrl-C deletes it as well. " : ""}The drill runs from here: if this computer stops, or the terminal or AI app it runs in is closed, it ends halfway, and the server stays and costs money until \`${remove}\` or the next drill.`,
      `${signInLine(provider, o.signInEndsAt)} run \`${remove}\`.`,
      `Typing ${name} approves it.`,
      `Drill hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `The drill of the snapshot ${backup.id} did not run`,
      approval.reason,
      drillCommandText(flags, { id: backup.id }),
      name,
      hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  return hash;
}

/**
 * Stops an on-machine EC2+EBS restore or drill before taking any safety snapshot or creating a
 * copy volume when the DB machine does not have enough free memory for the copy container (D1.5).
 */
export function requireEnoughCopyMemory(facts: ManagedCloudDatabaseFacts): void {
  const { freeMemoryMb, requiredCopyMemoryMb } = facts;
  if (requiredCopyMemoryMb === undefined) return;
  if (freeMemoryMb === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Could not read free memory on database host ${facts.instanceId ?? facts.size}; refusing to run a copy container without confirming at least ${requiredCopyMemoryMb} MiB is free. ${NOTHING_CHANGED}`,
      {
        hint: "Check that the database EC2 instance is running and reachable over SSM, then try again.",
      },
    );
  }
  if (freeMemoryMb < requiredCopyMemoryMb) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Not enough free memory on database host ${facts.instanceId ?? facts.size} to run a copy container: ${freeMemoryMb} MiB free, need at least ${requiredCopyMemoryMb} MiB. ${NOTHING_CHANGED}`,
      {
        hint: `Try again at a quieter time${facts.nextSize === undefined ? ", or give the database a machine with more memory" : `, or give the database a larger machine: \`opscrew design --set database.instanceType=${facts.nextSize}\`, then \`opscrew provision\``}.`,
      },
    );
  }
}

/**
 * The drill of `request` at the app's cloud (see the module's comment).
 * @throws OpsCrewError `PHASE_PRECONDITION` for a snapshot that isn't there or an infrastructure
 * without the data task, `CREDENTIALS_INVALID` and `APPROVAL_REFUSED`; nothing changed.
 */
export async function drillAtCloud(
  run: SnapshotRun,
  request: DrillRequest,
  stop: DrillSnapshotOptions["stop"],
): Promise<DrillReport> {
  const { deps, plan, environment } = run;
  const database = await cloudDatabase(run, "restore --drill");
  const { connector } = database;
  if (!makesCopies(connector)) throw olderPackage(plan, "run a restore drill");
  const at: CopyPlace = { ...database, connector };
  if (request.remove === true) return removeLeft(run, at);

  // 1. What there is, read-only.
  const { plugin, region, service, instance } = at;
  const { outputs, user } = await outputsWithTask(run, at);
  const account = await requireManagedAccount(deps, plugin, connector);
  const backup = await pickBackup(run, at, request.id);
  const found = await findCopies(at, "drill");
  warnUnmarked(run, found);
  const leftovers = found.own;
  const facts = await connector.readDatabase({ region, service, instance });
  requireEnoughCopyMemory(facts);

  const appName = plan.app.name;
  // Not only after the paid restore.
  await requireFreeDataTask({ connector, appName, environment, region, outputs }).catch(
    (error: unknown) => {
      if (leftovers.length > 0) {
        deps.reporter.warn(
          `${managedCloudName(plugin.id)} still has ${listText(leftovers.map(named))}, a drill's throwaway database server, which costs money. If no drill runs on another computer, \`${drillCommandText(run.flags, { remove: true })}\` deletes it.`,
        );
      }
      throw error;
    },
  );
  const signInEndsAt = await connector.signInEndsAt?.();
  requireLastingSignIn(run, signInEndsAt);

  // 2. The approval.
  const canStop = stop !== undefined;
  const stamp = Math.floor(deps.clock.now().getTime() / 1000).toString(36);
  const copyId = `${copyPrefix(instance, "drill")}${stamp}`;
  const login = copyLoginOf(deps, at, "drill", copyId);
  const asks = { backup, facts, leftovers, account, canStop, signInEndsAt, login };
  const hash = await approved(run, at, asks);
  requireLastingSignIn(run, signInEndsAt);
  await requireSameAccount(deps, plugin, connector, account);

  const { id } = backup;
  const kind = engineOf(service);
  const base = {
    id,
    where: place(plan),
    proves:
      "the snapshot restores into a new database server and every table in it can be read; the app itself wasn't started",
    parts: [],
    ownLogins: [],
  };

  // 3. What earlier drills left: never two paid servers.
  const kept = await removeAll(run, at, leftovers);
  if (kept.length > 0) {
    const summary = `The drill did not start, and made nothing. ${leftText(run, kept)}`;
    await audited(run, "run a restore drill", hash, `${id}: not started: leftovers`);
    deps.reporter.warn(summary);
    return { ...base, outcome: "failed", tables: [], reason: "leftovers", summary };
  }

  // 4. The copy, and whatever happens, its removal.
  const password = randomPassword();
  deps.redactor.addLiteral(password, "the drill's password");
  await audited(run, "make a restore drill's copy", hash, `${id} into ${copyId}`);
  const stopping = stop?.();
  const signal = stopping?.signal;
  signal?.addEventListener(
    "abort",
    () =>
      deps.reporter.warn(
        `Stopping: OpsCrew deletes the throwaway database server ${copyId} first, which can take minutes. Ctrl-C again ends OpsCrew at once and leaves the server, which costs money until \`${drillCommandText(run.flags, { remove: true })}\`.`,
      ),
    { once: true },
  );
  let ended: Pick<DrillReport, "outcome" | "summary" | "reason">;
  let count: number | undefined;
  let step = "made";
  // What is known of the request that makes the server: nothing before it is sent.
  const making: { state?: "sent" | "refused" } = {};
  let removal: Removal = { state: "none" };
  const sleep = run.services.sleep ?? realSleep;
  try {
    try {
      deps.reporter.step(
        `Restoring the snapshot ${id} into the throwaway database server ${copyId}: this can take an hour`,
      );
      const server = await settled(
        makeCopy(at, {
          use: "drill",
          copyId,
          backup,
          task: outputs.data_task,
          user,
          password,
          onRequest: (what) => {
            making.state = what;
          },
          stop: signal,
        }),
        signal,
        sleep,
      );
      step = "read";
      deps.reporter.step("Reading every table of the copy");
      const result = await settled(
        runDataTask({
          connector,
          appName: plan.app.name,
          environment,
          region,
          outputs,
          password,
          ...(await login?.open(["copy"])),
          run: `drill-${stamp}`,
          job: { job: "check", at: { ...server, id: copyId } },
          ...(signal === undefined ? {} : { stop: signal }),
        }),
        signal,
        sleep,
      );
      ended = told(run, id, result);
      if (result.ok) count = result.tables;
    } catch (error) {
      const said = deps.redactor.redact(errorText(error));
      const { hint } = error as { hint?: unknown };
      ended =
        signal?.aborted === true
          ? {
              outcome: "failed",
              summary: "The drill was stopped before it ended, so it proves nothing either way.",
              reason: "stopped",
            }
          : {
              outcome: "failed",
              summary: `The copy could not be ${step}, so the drill proves nothing either way. ${said}${typeof hint === "string" ? ` ${deps.redactor.redact(hint)}` : ""}`,
              reason: step === "made" ? "not-made" : "not-read",
            };
    }
    // Without a request there is no server.
    if (making.state !== undefined) {
      removal = await removeOne(run, at, copyId, () => making.state ?? "sent");
    }
    const left = await login?.end();
    if (left !== undefined) deps.reporter.warn(left);
  } finally {
    stopping?.release();
  }

  // 5. What it proved, and what is still there.
  await audited(
    run,
    "run a restore drill",
    hash,
    `${id}: ${ended.outcome}${ended.reason === undefined ? "" : ` (${ended.reason})`}; ${copyId} ${removal.state === "deleted" ? "removed" : removal.state === "none" ? "not made" : "not confirmed as removed"}`,
  );
  const managedEmail = isManagedCloudTarget(plan.target)
    ? cloudFacts(plan.target.provider).managedEmail(plan.target)
    : undefined;
  const emailStatelessNote =
    managedEmail !== undefined
      ? ` ${managedEmail.displayName} (${managedEmail.service}) is stateless outbound email (N/A for restore drills) and received no production email credentials during this drill.`
      : "";
  const report: DrillReport = {
    ...base,
    ...ended,
    ...(removal.state === "left"
      ? {
          outcome: "failed",
          reason: "not-removed",
          summary: `${ended.summary} ${leftText(run, [{ id: copyId, ...removal }])}${emailStatelessNote}`,
        }
      : {
          summary: `${ended.summary} ${removal.state === "deleted" ? "The throwaway server is deleted." : "No throwaway server was made."}${emailStatelessNote}`,
        }),
    tables: count === undefined ? [] : [{ service: kind, count }],
    ...(removal.state === "none"
      ? {}
      : { removal: removal.state === "deleted" ? "removed" : "failed" }),
  };
  if (report.outcome === "healthy") deps.reporter.success(report.summary);
  else deps.reporter.warn(report.summary);
  return report;
}
