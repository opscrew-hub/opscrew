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
  sha256Hex,
} from "@opscrew/core";
import { drillName } from "@opscrew/iac-templates";
import { formatUtc } from "@opscrew/secops";
import { NOTHING_CHANGED } from "../promote/shared";
import { type DataTaskResult, requireDataTask, runDataTask } from "../shared/data-task";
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
  copyPrefix,
  makeCopy,
  makesCopies,
  ownCopies,
  removeCopy,
} from "./cloud-copy";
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
function priceText(provider: ManagedCloudProviderId, facts: ManagedCloudDatabaseFacts): string {
  const { size, storageGb, monthlyUsd } = facts;
  const what = `${size} with ${storageGb} GB`;
  return monthlyUsd === undefined
    ? `OpsCrew has no price for ${what}: it costs what the app's own database server costs, for as long as it runs; ${BILLED[provider]}.`
    : `about ${usd(monthlyUsd / HOURS)} an hour while it runs (${what}, ${usd(monthlyUsd)} for a whole month); ${BILLED[provider]}.`;
}

/** A copy as an approval and a report name it. */
const named = ({ id, createdAt }: ManagedCloudDatabaseCopy) =>
  createdAt === undefined ? id : `${id} (made ${formatUtc(createdAt)})`;

/** Ends a wait at once when the run is stopped; what was asked of the cloud goes on there. */
function unlessStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  work.catch(() => undefined);
  return new Promise((done, failed) => {
    const stopped = () => failed(new OpsCrewError("COMMAND_FAILED", "The drill was stopped."));
    if (signal.aborted) stopped();
    signal.addEventListener("abort", stopped, { once: true });
    work.then(done, failed);
  });
}

/** The backup that `id` names, the newest finished one without it. */
async function pickBackup(
  run: SnapshotRun,
  at: CopyPlace,
  id: string | undefined,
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
      hint: `\`opscrew snapshot list${flags}\` shows when it is done, and the others you can drill.`,
    },
  );
}

/** What the infrastructure put out, with its data task. */
async function outputsWithTask(run: SnapshotRun, { connector }: CopyPlace) {
  const { deps, plan, services } = run;
  const engine = await chooseEngine(deps, plan.infra.engine, services.engine);
  const outputs = await previousOutputs(engine, resolve(deps.paths.root, plan.infra.dir), deps.env);
  const { provider } = plan.target;
  const compute = "compute" in plan.target ? plan.target.compute : undefined;
  const { database } = requireDataTask(
    connector,
    outputs,
    provider === "azure" && compute !== "container-apps"
      ? `This design on Azure has it only when you ask, for about 22 USD a month: run \`opscrew design --set network.dataSubnetCidr=10.42.14.0/27${run.flags}\`, then \`opscrew provision${run.flags}\`, then this command again.`
      : undefined,
  );
  return { outputs, user: database.user };
}

/** The drill's outcome in words, by how far it got. */
function told(
  run: SnapshotRun,
  id: string,
  result: DataTaskResult,
): Pick<DrillReport, "outcome" | "summary" | "reason"> {
  const again = drillCommandText(run.flags, { id });
  const bad = (what: string, reason: string) => ({
    outcome: "not-restored" as const,
    summary: `The snapshot ${id} did not restore whole: ${what} Run \`${again}\` once more; if it ends the same way, the backup is bad: take a new one with \`opscrew snapshot${run.flags}\`.`,
    reason,
  });
  if (!result.ok) {
    if (result.reason === "no-database" || result.reason === "error") {
      return bad(result.message, result.reason);
    }
    return {
      outcome: "failed",
      summary: `The copy of the snapshot ${id} was made, but not read, so the drill proves nothing either way. ${result.message} Run \`${again}\` again.`,
      reason: result.reason,
    };
  }
  const { tables = 0, databases = [] } = result;
  if (tables === 0) return bad("it holds no table once restored.", "no-table");
  const each = databases
    .filter((one) => one.tables > 0)
    .map((one) => `${one.name} (${plural(one.tables, "table")}, ${plural(one.rows, "row")})`);
  return {
    outcome: "healthy",
    summary: `The snapshot ${id} restored into a throwaway server, and every table in it could be read${each.length === 0 ? `: ${plural(tables, "table")}` : `: ${listText(each)}`}. The app itself wasn't started.`,
  };
}

/** Removes the copies `ids`; those that may still be there, each with why. */
async function removeAll(
  run: SnapshotRun,
  at: CopyPlace,
  ids: readonly string[],
): Promise<{ id: string; why: string }[]> {
  const left: { id: string; why: string }[] = [];
  for (const id of ids) {
    run.deps.reporter.step(
      `Removing the throwaway database server ${id} ${place(run.plan)}: this can take minutes`,
    );
    const why = await removeCopy(run.deps, at, "drill", id, run.services.sleep);
    if (why !== undefined) left.push({ id, why });
  }
  return left;
}

/** What to do about copies that may still be there. */
const leftText = (run: SnapshotRun, left: readonly { id: string; why: string }[]) =>
  `OpsCrew couldn't confirm that the throwaway database server ${left.map(({ id, why }) => `${id} is gone (${why})`).join(", nor that ")}. It costs money until it is deleted: run \`${drillCommandText(run.flags, { remove: true })}\`, or delete it in ${managedCloudName(run.plan.target.provider)}'s console. The next drill removes it first, too.`;

/** Writes to the audit log; a log that can't be written never keeps a paid server. */
async function audited(run: SnapshotRun, action: string, target: string, detail: string) {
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
        `OpsCrew could not write the drill in its audit log: ${deps.redactor.redact(errorText(error))}`,
      );
    });
}

/** `--drill --remove`: the servers that earlier drills left. */
async function removeLeft(run: SnapshotRun, at: CopyPlace): Promise<DrillReport> {
  const { deps, plan, environment, flags } = run;
  const { plugin, connector, region, service, instance } = at;
  const where = place(plan);
  const base = { where, proves: "", parts: [], tables: [], ownLogins: [] };
  const account = await requireManagedAccount(deps, plugin, connector);
  const copies = await ownCopies(at, "drill");
  if (copies.length === 0) {
    const summary = `There is no drill's copy ${where}. ${NOTHING_CHANGED}`;
    deps.reporter.info(summary);
    return { ...base, outcome: "none", summary };
  }
  const ids = copies.map(({ id }) => id).sort();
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
    title: `Remove the restore drill's copy of ${environment} ${where}`,
    details: [
      `It deletes ${listText(copies.map(named))} ${where} (${region}, in ${accountText(plugin, account)}), with the copy's data: throwaway database servers that restore drills of ${instance} made and left.`,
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
      "The drill's copy was not removed",
      approval.reason,
      drillCommandText(flags, { remove: true }),
      name,
      hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, account);
  const left = await removeAll(run, at, ids);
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
  const summary = `Removed the drill's copy ${where}: ${listText(ids)}.`;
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
  },
): Promise<string> {
  const { deps, plan, environment, flags } = run;
  const { plugin, region, service, instance } = at;
  const { backup, facts, leftovers, account } = o;
  const provider = plugin.id;
  const cloud = managedCloudName(provider);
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
      copy: prefix,
      ...facts,
      leftovers: leftovers.map(({ id }) => id).sort(),
    }),
  );
  const remove = drillCommandText(flags, { remove: true });
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Run a restore drill of the snapshot ${backup.id} of ${environment} on ${cloud}`,
    details: [
      `The drill restores the snapshot ${backup.id} (${backup.automatic === true ? "a daily backup" : "taken by hand"}, ${formatUtc(backup.createdAt)}) into a throwaway database server, reads every table of it, then deletes the server.`,
      `  It creates and deletes: the ${service} server ${prefix}<time> in ${region}, in ${accountText(plugin, account)}, as large as the app's own (${instance}).`,
      `  Price: ${priceText(provider, facts)} A drill often takes 15 to 60 minutes, longer with much data.`,
      "  Network: no public address; only OpsCrew's data task in the app's network connects to it, with a new password that is only for this drill and kept nowhere.",
      ...(leftovers.length === 0
        ? []
        : [
            `  It first deletes ${listText(leftovers.map(named))}, which earlier drills left. If one of those drills runs now on another computer, this stops it.`,
          ]),
      `  It proves that the snapshot restores and that every table in it can be read. The app isn't started, and its own database is not touched.`,
      `Its bounds: OpsCrew waits two hours at most for the server, for the reading and for the deletion, and deletes the server after a failure too. ${o.canStop ? "Ctrl-C deletes it as well. " : ""}If this computer stops meanwhile, the server stays and costs money until \`${remove}\` or the next drill.`,
      ...(provider === "gcp"
        ? [
            "Google Cloud's access token lasts an hour: start with a fresh one, so that OpsCrew can still delete the server at the end.",
          ]
        : []),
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
  const found = await cloudDatabase(run, "restore --drill");
  const { connector } = found;
  if (!makesCopies(connector)) throw olderPackage(plan, "run a restore drill");
  const at: CopyPlace = { ...found, connector };
  if (request.remove === true) return removeLeft(run, at);

  // 1. What there is, read-only.
  const { plugin, region, service, instance } = at;
  const { outputs, user } = await outputsWithTask(run, at);
  const account = await requireManagedAccount(deps, plugin, connector);
  const backup = await pickBackup(run, at, request.id);
  const leftovers = await ownCopies(at, "drill");
  const facts = await connector.readDatabase({ region, service, instance });

  // 2. The approval.
  const canStop = stop !== undefined;
  const hash = await approved(run, at, { backup, facts, leftovers, account, canStop });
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
  const kept = await removeAll(
    run,
    at,
    leftovers.map((copy) => copy.id),
  );
  if (kept.length > 0) {
    const summary = `The drill did not start, and made nothing. ${leftText(run, kept)}`;
    await audited(run, "run a restore drill", hash, `${id}: not started: leftovers`);
    deps.reporter.warn(summary);
    return { ...base, outcome: "failed", tables: [], reason: "leftovers", summary };
  }

  // 4. The copy, and whatever happens, its removal.
  const stamp = Math.floor(deps.clock.now().getTime() / 1000).toString(36);
  const copyId = `${copyPrefix(instance, "drill")}${stamp}`;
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
  let left: { id: string; why: string }[];
  try {
    try {
      deps.reporter.step(
        `Restoring the snapshot ${id} into the throwaway database server ${copyId}: this can take an hour`,
      );
      const server = await unlessStopped(
        makeCopy(at, { use: "drill", copyId, backup, task: outputs.data_task, user, password }),
        signal,
      );
      step = "read";
      deps.reporter.step("Reading every table of the copy");
      const result = await unlessStopped(
        runDataTask({
          connector,
          appName: plan.app.name,
          environment,
          region,
          outputs,
          password,
          run: `drill-${stamp}`,
          job: { job: "check", at: server },
        }),
        signal,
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
    left = await removeAll(run, at, [copyId]);
  } finally {
    stopping?.release();
  }

  // 5. What it proved, and what is still there.
  await audited(
    run,
    "run a restore drill",
    hash,
    `${id}: ${ended.outcome}${ended.reason === undefined ? "" : ` (${ended.reason})`}; ${copyId} ${left.length === 0 ? "removed" : "not confirmed as removed"}`,
  );
  const report: DrillReport = {
    ...base,
    ...ended,
    ...(left.length === 0
      ? { summary: `${ended.summary} The throwaway server is deleted.` }
      : {
          outcome: "failed",
          reason: "not-removed",
          summary: `${ended.summary} ${leftText(run, left)}`,
        }),
    tables: count === undefined ? [] : [{ service: kind, count }],
    removal: left.length === 0 ? "removed" : "failed",
  };
  if (report.outcome === "healthy") deps.reporter.success(report.summary);
  else deps.reporter.warn(report.summary);
  return report;
}
