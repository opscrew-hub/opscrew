/**
 * `opscrew restore <id>` and `opscrew restore --undo` of an app on AWS, Azure or Google Cloud (feature
 * 104, plan.md decisions 2 to 6): the cloud restores a snapshot into a throwaway server
 * (`./cloud-copy`), and the data task copies that server's data into the app's own database, whose
 * server stays as it is.
 *
 * It can be cut off anywhere. The database itself says how far it came (the data task's `look`),
 * the run is named by its snapshot alone, and the throwaway server stays at the cloud until the
 * restore has ended, so the same command goes on from any computer. The record beside the state
 * (`./cloud-restore-record`) adds what the cloud doesn't say.
 *
 * Right before every step that replaces or drops data the database is asked again, and no sentence on
 * where the app's data is comes from anything but such a look or the job's own answer.
 */
import type { ManagedCloudDatabaseFacts, ManagedCloudSnapshotEntry } from "@opscrew/contracts";
import {
  canonicalJson,
  errorText,
  listText,
  OpsCrewError,
  realSleep,
  sha256Hex,
} from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
import { cloudOfPlan } from "../clouds";
import { cloudFacts } from "../clouds/facts";
import { NOTHING_CHANGED } from "../promote/shared";
import { signInPassword } from "../provision/dual-login";
import { databaseOwnerPassword } from "../provision/managed-values";
import {
  type DataTaskFailed,
  type DataTaskFound,
  type DataTaskJob,
  type DataTaskResult,
  type DataTaskServer,
  explained,
  requireDataTask,
  requireFreeDataTask,
  runDataTask,
} from "../shared/data-task";
import {
  accountText,
  managedCloudName,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import {
  audited,
  backupsOf,
  cloudDatabase,
  engineOf,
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
import {
  approvedFacts,
  named,
  outputsWithTask,
  pickBackup,
  requireEnoughCopyMemory,
  requireLastingSignIn,
  settled,
  signInLine,
} from "./cloud-drill";
import {
  type CloudAnswer,
  type Course,
  chooseWay,
  courseOf,
  keepsFirst,
  LOGIN_ANSWERS,
  loads,
  olderText,
  restoreLines,
  wayBackStays,
} from "./cloud-restore-plan";
import {
  type RestoreRecord,
  type RestoreWay,
  readRestoreRecord,
  restoreRun,
  snapshotKey,
  type UnfinishedRestore,
  waysOut,
  withoutPassword,
  writeRestoreRecord,
} from "./cloud-restore-record";
import { type CopyLogin, copyLoginOf, loginLine } from "./copy-login";
import {
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
  typedApprovalRefused,
} from "./restore-checks";
import { requireNoDeployOrMove, type SnapshotRun, unseenDeployLines } from "./run";

/** How often the cloud is asked, and for how long at most: 15 seconds, for two hours. */
const POLL_MS = 15_000;
const POLLS = 480;
/** The looks in a row without an answer after which a wait ends. */
const SILENT_POLLS = 8;
/** How often the app is asked whether it answers on the old data: for two minutes. */
const ANSWER_POLLS = 8;
/** How often a look that got no answer is tried. */
const LOOKS = 3;
/** The name of a snapshot that a restore took first. */
const TAKEN_FIRST = /-before-restore-\d{8}t\d{6}z$/;
/** What ends a load that the same run again would only repeat. */
const FIXED = new Set(["password-rules", "bad-user", "not-loadable", "permission", "no-space"]);
/** What ends a load that needn't come again: the throwaway server is kept for the second try. */
const PASSING = new Set(["connection-lost", "held-up"]);

export const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;

/** One run at the cloud: where the database is, what it has, and who may change it. */
interface Session {
  readonly run: SnapshotRun;
  readonly at: CopyPlace;
  readonly outputs: Readonly<Record<string, unknown>>;
  /** The database's user and name, as the app has them. */
  readonly user: string;
  readonly database: string;
  /** The app's own; undefined where the temporary login does all of it. */
  readonly password: string | undefined;
  /** That of `app_owner`, which loads the data where the database has its own administrator. */
  readonly ownerPassword: string | undefined;
  /** The temporary login, where the copy has no users of its own. */
  readonly login: CopyLogin | undefined;
  readonly account: string;
  readonly facts: ManagedCloudDatabaseFacts;
  readonly copies: FoundCopies;
  /** What the database said last. */
  live: DataTaskFound;
  /** The cloud's backups of it, newest first. */
  backups: readonly ManagedCloudSnapshotEntry[];
  readonly signInEndsAt: string | undefined;
  readonly sleep: (ms: number) => Promise<void>;
  /** The throwaway servers this run may delete, which its approval names. */
  mine: ReadonlySet<string>;
  /** This run opened the app's database, which an earlier one had closed. */
  opened?: true;
  record: RestoreRecord;
}

const failure = (message: string, hint: string) =>
  new OpsCrewError("COMMAND_FAILED", message, { hint });

const again = ({ flags, withFiles }: SnapshotRun, id: string) =>
  `opscrew restore ${id}${withFiles === id ? " --files" : ""}${flags}`;
const undoing = ({ flags }: SnapshotRun) => `opscrew restore --undo${flags}`;

/**
 * How `job` signs in: as the app, or with the temporary login where it reads the copy too or the app
 * has no password.
 */
async function signIn(
  { login, password, ownerPassword }: Pick<Session, "login" | "password" | "ownerPassword">,
  job: DataTaskJob,
): Promise<{ user?: string; password: string; ownerPassword?: string | undefined }> {
  const copies = job.job === "copy" && job.source.id !== undefined;
  if (login !== undefined && (copies || password === undefined)) {
    return login.open(copies ? ["copy", "app"] : ["app"]);
  }
  if (password === undefined) throw new Error("a database's job needs a login");
  return { password, ownerPassword };
}

/** Runs `job` of the data task as `name`. */
async function task(
  s: Pick<Session, "run" | "at" | "outputs" | "password" | "ownerPassword" | "login">,
  name: string,
  job: DataTaskJob,
  stop?: AbortSignal,
): Promise<DataTaskResult> {
  const { plan, environment } = s.run;
  return runDataTask({
    connector: s.at.connector,
    appName: plan.app.name,
    environment,
    region: s.at.region,
    outputs: s.outputs,
    ...(await signIn(s, job)),
    run: name,
    job,
    ...(stop === undefined ? {} : { stop }),
  });
}

/**
 * Waits for a run of the data task that an earlier restore started and that goes on by itself.
 * @throws what the cloud says, when no restore is known to have started one.
 */
async function waitUntilFree(
  s: Pick<Session, "run" | "at" | "outputs" | "sleep">,
  unfinished: boolean,
): Promise<void> {
  const { deps, plan, environment } = s.run;
  const { connector, region } = s.at;
  const input = { connector, appName: plan.app.name, environment, region, outputs: s.outputs };
  for (let poll = 0; ; poll++) {
    try {
      return await requireFreeDataTask(input);
    } catch (error) {
      if (!unfinished || poll >= POLLS || !errorText(error).includes("still runs")) throw error;
      if (poll === 0) {
        deps.reporter.step(
          `The data task still runs ${place(plan)}, from an earlier restore: OpsCrew waits until it ends, two hours at most, and then goes on`,
        );
      }
      await s.sleep(POLL_MS);
    }
  }
}

/** The app's database, at a cloud whose package can restore it. */
export async function databaseOf(run: SnapshotRun, command: string): Promise<CopyPlace> {
  const at = await cloudDatabase(run, command);
  const { connector } = at;
  if (!makesCopies(connector)) throw olderPackage(run.plan, "restore a snapshot");
  return { ...at, connector };
}

/**
 * Asks for the temporary login that looks at the app's database, where the app's own password isn't
 * known here or it signs in with a role of the cloud's: the restore's approval shows what that look
 * finds, so this comes first. It changes no data.
 */
async function approveLook(
  run: SnapshotRun,
  at: CopyPlace,
  login: CopyLogin,
  account: string,
): Promise<void> {
  const { deps, plan, environment, flags } = run;
  const { plugin, region, service, instance, connector } = at;
  const hash = sha256Hex(
    canonicalJson({
      environment,
      kind: "restore-look",
      app: plan.app.name,
      cloud: plan.target.provider,
      account,
      region,
      service,
      instance,
      login: login.username,
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Make a temporary login to look at the database of ${environment} ${place(plan)}`,
    details: [
      `OpsCrew has no password of the app's for the database ${instance} (${service}, ${region}, in ${accountText(plugin, account)}), so it makes ${loginLine(login, "this database", login.username)}.`,
      "This approves only the login and a look with it, which reads how far an earlier restore came and how large the data is. The restore has an approval of its own, asked for next. The app's own login isn't changed.",
      `Look hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
  });
  if (!approval.approved) {
    throw new OpsCrewError(
      "APPROVAL_REFUSED",
      `OpsCrew didn't look at the app's database${approval.reason === undefined ? "" : `: ${approval.reason}`}. ${NOTHING_CHANGED}`,
      {
        hint: `Run the same command again and approve the login (in a script: --approve ${hash}${flags === "" ? "" : ` with${flags}`}; that run names the restore's hash, and the one after it needs both).`,
      },
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, account);
  await audited(run, "make a temporary database login", hash, `${login.username} for ${instance}`);
}

/** `work` with the temporary login of the copy `copyId`, which goes when it ends, however it does. */
async function withLogin<T>(
  { deps }: SnapshotRun,
  at: CopyPlace,
  copyId: string,
  work: (login: CopyLogin | undefined) => Promise<T>,
): Promise<T> {
  const login = copyLoginOf(deps, at, "restore", copyId);
  try {
    return await work(login);
  } finally {
    const left = await login?.end();
    if (left !== undefined) deps.reporter.warn(left);
  }
}

/** What there is before anything is asked, read-only but for the login that a look can need. */
async function session(
  run: SnapshotRun,
  at: CopyPlace,
  login: CopyLogin | undefined,
): Promise<Session> {
  const { deps, plan, services } = run;
  const { region, service, instance, plugin, connector } = at;
  const { outputs, user } = await outputsWithTask(run, at);
  const { name: database } = requireDataTask(connector, outputs).database;
  await requireNoDeployOrMove(run, "restore a snapshot");
  const account = await requireManagedAccount(deps, plugin, connector);
  const password = await signInPassword(deps, at, outputs);
  const signInEndsAt = await connector.signInEndsAt?.();
  requireLastingSignIn(run, signInEndsAt);
  const record = await readRestoreRecord(deps);
  const copies = await findCopies(at, "restore");
  const { unfinished } = record;
  const servers = serversOf(copies.own).map(({ id }) => id);
  const begun = unfinished !== undefined || servers.length > 0;
  const lost = begun
    ? withoutPassword(deps, plan, run.flags, { servers, unfinished })
    : { why: "", hint: explained("login")[1] };
  if (password === undefined && login === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `This computer doesn't have the password of the app's database, which a restore needs.${lost.why} ${NOTHING_CHANGED}`,
      { hint: lost.hint },
    );
  }
  if (password !== undefined) deps.redactor.addLiteral(password, "database-password");
  const ownerPassword = await databaseOwnerPassword(deps);
  if (ownerPassword !== undefined) {
    deps.redactor.addLiteral(ownerPassword, "database-owner-password");
  }
  if (copies.unmarked.length > 0) {
    deps.reporter.warn(unmarkedText(copies.unmarked, plan.target.provider));
  }
  const facts = await connector.readDatabase({ region, service, instance });
  requireEnoughCopyMemory(facts);
  const sleep = services.sleep ?? realSleep;
  await waitUntilFree({ run, at, outputs, sleep }, begun);
  if (password === undefined && login !== undefined) await approveLook(run, at, login, account);
  deps.reporter.step(
    `Looking at the app's database ${place(plan)} with OpsCrew's data task, which changes nothing: this can take minutes`,
  );
  const found = await task({ run, at, outputs, password, ownerPassword, login }, "look", {
    job: "look",
  });
  if (!found.ok || found.found === undefined) {
    const { reason, message, hint } = found as DataTaskFailed;
    const refused = reason === "login";
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew couldn't look at the app's database. ${message}${refused ? lost.why : ""} ${NOTHING_CHANGED}`,
      { hint: refused ? lost.hint : hint },
    );
  }
  return {
    ...{ run, at, outputs, user, database, password, ownerPassword, login, account, facts, copies },
    ...{ signInEndsAt, sleep },
    live: found.found,
    backups: newestFirst(await backupsOf(at)),
    mine: new Set(),
    record,
  };
}

const newestFirst = (backups: readonly ManagedCloudSnapshotEntry[]) =>
  [...backups].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

/** What the database says now; undefined when it can't be asked. */
async function lookNow(s: Session): Promise<DataTaskFound | undefined> {
  s.run.deps.reporter.step("Looking at the app's database again");
  for (let attempt = 0; attempt < LOOKS; attempt++) {
    if (attempt > 0) await s.sleep(POLL_MS);
    const result = await task(s, "look", { job: "look" }).catch(() => undefined);
    if (result?.ok === true && result.found !== undefined) return result.found;
  }
  return undefined;
}

/** Whether a later look found the same of a restore as the one that was approved. */
const same = (a: DataTaskFound, b: DataTaskFound) =>
  a.at === b.at && a.run === b.run && a.app === b.app && a.back === b.back;

/** The snapshot that the data task's run `name` puts back, where that can be told. */
function snapshotOf(
  { record, backups }: Pick<Session, "record" | "backups">,
  name: string | undefined,
): string | undefined {
  if (name === undefined) return undefined;
  return record.unfinished?.run === name
    ? record.unfinished.snapshot
    : backups.find(({ id }) => restoreRun(id) === name)?.id;
}

/** The snapshots that restores took first, newest first. */
const takenFirst = ({ record, backups }: Pick<Session, "record" | "backups">) =>
  backups.filter(
    ({ id, name, automatic, status }) =>
      automatic !== true &&
      !UNFINISHED.test(status) &&
      (TAKEN_FIRST.test(name ?? id) || record.wayBacks?.includes(id) === true),
  );

/** What brings back what the app had before the restore that the database has now, in words. */
export function lastWayBack(
  s: Pick<Session, "run" | "at" | "live" | "facts" | "copies" | "record" | "backups">,
): string {
  const { run, at, live, facts, copies, record } = s;
  const { unfinished } = record;
  const own = unfinished?.run === live.run ? unfinished?.wayBack : undefined;
  const back = (id: string, when: string) => `\`${again(run, id)}\` puts it back, ${when}`;
  const { takesNone, namesSnapshots } = cloudFacts(at.plugin.id);
  const cloud = managedCloudName(at.plugin.id);
  if (takesNone(facts.size)) {
    if (own !== undefined && TIME.test(own)) return back(own, "as it was right before the change");
    const key = live.run?.replace("restore-", "") ?? "";
    const made = copies.own.find(({ id }) => key !== "" && id.endsWith(key))?.createdAt;
    return made === undefined
      ? `${cloud} takes no snapshot by hand of a server of this size, but can go back to a time right before that restore: \`opscrew restore <that time>${run.flags}\`, such as 2026-12-25T10:00:00Z`
      : back(
          new Date(made).toISOString().replace(/\.\d+/, ""),
          "as it was when that restore made its throwaway server, without what the app wrote in the minutes after",
        );
  }
  const restored = snapshotOf(s, live.run);
  const named = takenFirst(s).find(({ id }) => id !== restored);
  // Where the cloud says no name, that restore's is the newest one taken by hand.
  const newest =
    named ??
    (!namesSnapshots
      ? s.backups.find(
          ({ id, name, automatic, status }) =>
            name === undefined && automatic !== true && !UNFINISHED.test(status) && id !== restored,
        )
      : undefined);
  if (newest === undefined) {
    return `it is in the snapshot that restore took first, but the cloud doesn't list one now: \`opscrew snapshot list${run.flags}\` shows what there is`;
  }
  const sure = newest === named || newest.id === own;
  return `${back(newest.id, `as it was at ${formatUtc(newest.createdAt)}`)}${sure ? "" : `. That is the newest snapshot taken by hand: ${cloud} doesn't say here that the restore took it`}`;
}

/** Notes how far the restore came. What is done stays done, so a full disk here is a warning. */
async function note(s: Session, change: Partial<UnfinishedRestore>): Promise<void> {
  if (s.record.unfinished === undefined) return;
  await keep(s, { ...s.record, unfinished: { ...s.record.unfinished, ...change } });
}
async function keep(s: Session, record: RestoreRecord): Promise<void> {
  s.record = record;
  const { deps } = s.run;
  await writeRestoreRecord(deps, record).catch((error: unknown) => {
    deps.reporter.warn(
      `OpsCrew couldn't write its record of the restore: ${deps.redactor.redact(errorText(error))}`,
    );
  });
}
/** The restore of the database has ended; `files` still go back only when it has the snapshot's data. */
const ended = async (s: Session, files: "stay" | "go back") => {
  const { unfinished: _done, files: after, ...rest } = s.record;
  await keep(s, files === "go back" && after !== undefined ? { ...rest, files: after } : rest);
};

/** A copy that this run may delete; its kind where the cloud's list said it. */
type OwnCopy = Pick<FoundCopies["own"][number], "id" | "kind">;

/** Deletes `copies`; what the user is told of those that may still be there. */
async function removeServers(s: Session, copies: readonly OwnCopy[]): Promise<string | undefined> {
  const { deps, plan } = s.run;
  const left: ({ id: string } & Extract<Removal, { state: "left" }>)[] = [];
  for (const { id, kind } of copies) {
    // A copy's login goes with it.
    s.login?.forget();
    deps.reporter.step(
      `Deleting the ${copyKind(kind)} ${id} ${place(plan)}: this can take minutes`,
    );
    const removal = await removeCopy(deps, s.at, "restore", id, () => "listed", s.sleep);
    if (removal.state !== "left") continue;
    left.push({ id, ...removal });
  }
  if (left.length === 0) return undefined;
  const cloud = managedCloudName(plan.target.provider);
  return `OpsCrew couldn't confirm that ${left.map(goneText).join(", nor that ")}. ${serversOf(left).length > 0 ? "A server costs money until it is deleted: run" : "To delete it, run"} \`${undoing(s.run)}\`, which looks for it again, or delete it in ${cloud}'s console.`;
}

/** Whether the app answers at its address, as far as that can be told ({@link CloudAnswer}). */
async function answers({ run }: Session): Promise<CloudAnswer> {
  const { deps, plan, services } = run;
  try {
    const engine = await services.engine?.(plan.infra.engine);
    const options = { plan, ...(engine === undefined ? {} : { engine }) };
    const { checks } = await cloudOfPlan(plan).verify(deps, options);
    const endpoint = checks.find(({ id }) => id.endsWith("-https-endpoint"));
    return endpoint?.login === true ? "login" : endpoint?.ok;
  } catch {
    return undefined;
  }
}

/** Takes the snapshot that brings back what the app has now, and waits until it is done. */
async function wayBack(s: Session, stop: AbortSignal | undefined): Promise<string> {
  const { deps } = s.run;
  const { connector, region, service, instance, plugin } = s.at;
  const cloud = managedCloudName(plugin.id);
  const stamp = deps.clock.now().toISOString().replace(/\.\d+/, "");
  if (cloudFacts(plugin.id).takesNone(s.facts.size)) return stamp;
  deps.reporter.step(
    `${cloud} takes a snapshot of the database as it is now, the way back: this can take minutes`,
  );
  const { id } = await connector.takeSnapshot({
    region,
    service,
    instanceId: instance,
    snapshotId: `${instance}-before-restore-${stamp.replace(/[-:]/g, "").toLowerCase()}`,
  });
  await note(s, { wayBack: id, wayBackAt: stamp });
  const known = new Set(s.backups.map((one) => one.id));
  const wayBacks = [...(s.record.wayBacks ?? []).filter((one) => known.has(one)), id];
  await keep(s, { ...s.record, wayBacks });
  let silent = 0;
  for (let poll = 0; poll < POLLS; poll++) {
    stop?.throwIfAborted();
    const found = await backupsOf(s.at).catch((error: unknown) => {
      if (++silent >= SILENT_POLLS) throw error;
      return undefined;
    });
    if (found !== undefined) silent = 0;
    const status = found?.find((one) => one.id === id)?.status;
    if (found !== undefined && status !== undefined && !UNFINISHED.test(status)) {
      s.backups = newestFirst(found);
      return id;
    }
    if (status !== undefined && /fail|delet/i.test(status)) {
      throw new Error(
        `${cloud} couldn't take the snapshot ${id}: it says ${status.toLowerCase()}.`,
      );
    }
    await s.sleep(POLL_MS);
  }
  throw new Error(`${cloud} didn't finish the snapshot ${id} in the two hours OpsCrew waits.`);
}

/** The snapshot `id`, or the point in time it says at a cloud that goes back to one. */
export async function chosen(
  run: SnapshotRun,
  at: CopyPlace,
  id: string,
): Promise<{ backup: ManagedCloudSnapshotEntry; point: boolean }> {
  if (!cloudFacts(at.plugin.id).restoresServiceToATime(at.service) || !TIME.test(id)) {
    return { backup: await pickBackup(run, at, id, "restore"), point: false };
  }
  const [then, now] = [Date.parse(id), run.deps.clock.now().getTime()];
  const { region, service, instance, connector } = at;
  const facts = await connector.readDatabase({ region, service, instance });
  const days = facts.restoreWindowDays ?? facts.keepsDays;
  if (days === undefined) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew couldn't read how far back ${managedCloudName(at.plugin.id)} can go. ${NOTHING_CHANGED}`,
      { hint: `\`opscrew snapshot list${run.flags}\` shows the snapshots.` },
    );
  }
  if (Number.isNaN(then) || then >= now || now - then > days * 86_400_000) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${managedCloudName(at.plugin.id)} can't go back to ${id}: it keeps ${days} days, up to now. ${NOTHING_CHANGED}`,
      { hint: `\`opscrew snapshot list${run.flags}\` shows the snapshots.` },
    );
  }
  const engine = engineOf(service);
  return {
    backup: { id, service, engine, createdAt: new Date(then).toISOString(), status: "available" },
    point: true,
  };
}

/** @throws OpsCrewError `INVALID_INPUT` for an option that a cloud's snapshot has nothing for. */
export function refuseOptions(
  run: SnapshotRun,
  id: string,
  o: RestoreSnapshotOptions,
  kind: string,
) {
  const cloud = managedCloudName(run.plan.target.provider);
  const why =
    o.from !== undefined
      ? `${cloud} keeps the snapshots itself, so there is no copy off it to restore from.`
      : o.allowOtherVersion === true
        ? `A snapshot at ${cloud} doesn't say which version of the app ran, so there is none to allow.`
        : o.only !== undefined && o.only !== kind
          ? `A snapshot at ${cloud} holds the app's database (${kind}) alone, not ${o.only}.`
          : undefined;
  if (why === undefined) return;
  throw new OpsCrewError("INVALID_INPUT", `${why} ${NOTHING_CHANGED}`, {
    hint: `Run \`${again(run, id)}\` without that option.`,
  });
}

/** Whether the app has a bucket that OpsCrew made. */
const hasFiles = ({ plan }: SnapshotRun) =>
  "components" in plan.target && plan.target.components.storage !== undefined;

/** What Ctrl-C does now, by how far the run is. */
type Phase = "before" | "load" | "asking" | "after";

/** What became of a restore: `ended` once nothing of it is left at the cloud either. */
export interface CloudRestored {
  readonly restored: RestoredSnapshot;
  readonly ended: boolean;
}

/**
 * Puts the snapshot `id` in the place of the app's database (see the module's comment).
 * @throws OpsCrewError `PHASE_PRECONDITION`, `INVALID_INPUT`, `CREDENTIALS_INVALID` and
 * `APPROVAL_REFUSED`, when nothing changed, and `COMMAND_FAILED`, whose message says whether the app
 * has its database and whose hint has the command that goes on or undoes.
 */
export async function restoreAtCloud(
  run: SnapshotRun,
  id: string,
  options: RestoreSnapshotOptions,
  /** Asks for the files' own approval, once the database's is given with this hash. */
  files?: (approved: string | undefined) => Promise<void>,
): Promise<CloudRestored> {
  const at = await databaseOf(run, `restore ${id}`);
  refuseOptions(run, id, options, engineOf(at.service));
  const { backup, point } = await chosen(run, at, id);
  const copyId = `${copyPrefix(at.instance, "restore")}${snapshotKey(backup.id)}`;
  return withLogin(run, at, copyId, (login) =>
    restoreCopy(run, { at, backup, point, copyId, login, options, files }),
  );
}

/** {@link restoreAtCloud}, once the snapshot is chosen. */
async function restoreCopy(
  run: SnapshotRun,
  o: {
    readonly at: CopyPlace;
    readonly backup: ManagedCloudSnapshotEntry;
    readonly point: boolean;
    readonly copyId: string;
    readonly login: CopyLogin | undefined;
    readonly options: RestoreSnapshotOptions;
    readonly files: ((approved: string | undefined) => Promise<void>) | undefined;
  },
): Promise<CloudRestored> {
  const { deps, plan, environment, flags } = run;
  const { at, backup, point, copyId, login, options, files } = o;
  const { provider } = plan.target;
  const cloud = managedCloudName(provider);
  const { service, region, instance, plugin, connector } = at;
  const kind = engineOf(service);

  // 1. What there is, read-only.
  const s = await session(run, at, login);
  const { facts, copies, live } = s;
  const name = restoreRun(backup.id);
  const earlier = s.record.unfinished?.run === name ? s.record.unfinished : undefined;
  if (!live.free && live.run !== name) throw otherRun(s);
  const course = courseOf(live, name, earlier?.step === "loaded" || earlier?.step === "ended");
  // Not only once the server is there: a subscription in it could take what is meant for the app's.
  if ((loads(course) || course === "swap") && live.replicates === true) {
    const [message, hint] = explained("logical-replication");
    throw new OpsCrewError("PHASE_PRECONDITION", `${message} ${NOTHING_CHANGED}`, { hint });
  }
  const picked = way(s, kind, backup.id, course);
  // What runs by itself in a copy has gone on in it, so only an app that waits for its data gets that
  // of a server from an earlier run; otherwise it is made anew.
  const server =
    course === "refill" && serversOf(copies.own).some((one) => one.id === earlier?.server?.id)
      ? earlier?.server
      : undefined;
  // The login of a look goes on into the restore: it isn't what an earlier run left.
  const leftovers = copies.own.filter((one) => one.id !== server?.id);
  s.mine = new Set([copyId, ...leftovers.map((one) => one.id)]);
  if (course === "over" && leftovers.length === 0) {
    if (earlier?.step === "ended") await files?.(undefined);
    return over(s, backup.id, "");
  }

  // 2. The approval.
  const hash = sha256Hex(
    canonicalJson({
      environment,
      kind: "restore",
      app: plan.app.name,
      cloud: provider,
      account: s.account,
      region,
      service,
      instance,
      database: s.database,
      snapshot: backup.id,
      way: picked.way,
      course,
      found: { at: live.at, app: live.app, back: live.back, run: live.run ?? "" },
      ...approvedFacts(facts),
      copy: loads(course) ? copyId : "",
      reused: server !== undefined,
      ...(login === undefined ? {} : { login: login.username }),
      leftovers: leftovers.map((one) => one.id).sort(),
    }),
  );
  const before =
    !live.back && (course === "refill" || course === "give" || course === "open")
      ? lastWayBack(s)
      : undefined;
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Restore the ${point ? "database as it was at" : "snapshot"} ${backup.id} of ${environment} on ${cloud}`,
    details: [
      ...restoreLines({
        ...{ provider: plugin.id, kind, environment, flags, database: s.database, instance },
        ...{ service, region, backup, point, facts, live, course, chosen: picked, copyId, before },
        account: accountText(plugin, s.account),
        now: deps.clock.now(),
        loads: s.record.loads,
        reused: server !== undefined,
        leftovers,
        unknown: earlier === undefined && serversOf(copies.own).some((one) => one.id === copyId),
        login:
          login === undefined
            ? undefined
            : loads(course)
              ? loginLine(login, "the throwaway server and the app's own database", login.username)
              : s.password === undefined
                ? loginLine(login, "the app's own database", login.username)
                : undefined,
        vanished: earlier?.step === "load",
        untouched: earlier !== undefined && earlier.step !== "undo",
        answers: course === "end" ? await answers(s) : undefined,
        older: takenFirst(s).filter((one) => one.id !== backup.id),
        signIn: `${signInLine(plugin.id, s.signInEndsAt)} run \`${again(run, backup.id)}\` again.`,
        files: files !== undefined ? "too" : hasFiles(run) ? "stay" : "none",
        canStop: options.stop !== undefined,
      }),
      ...unseenDeployLines(run),
      `Typing ${plan.app.name} approves it.`,
      `Restore hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: plan.app.name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      `The snapshot ${backup.id} was not restored`,
      approval.reason,
      again(run, backup.id),
      plan.app.name,
      hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  if (course !== "over" || earlier?.step === "ended") await files?.(hash);
  requireLastingSignIn(run, s.signInEndsAt);
  await requireSameAccount(deps, plugin, connector, s.account);
  if (course === "over") return over(s, backup.id, hash);

  const unfinished: UnfinishedRestore = {
    snapshot: backup.id,
    run: name,
    hash,
    startedAt: deps.clock.now().toISOString(),
    step: course === "end" || course === "open" ? "loaded" : "copy",
    way: picked.way,
    ...(keepsFirst(course) || earlier === undefined
      ? {}
      : {
          ...(earlier.wayBack === undefined ? {} : { wayBack: earlier.wayBack }),
          ...(earlier.wayBackAt === undefined ? {} : { wayBackAt: earlier.wayBackAt }),
          ...(earlier.answered === undefined ? {} : { answered: earlier.answered }),
        }),
    ...(server === undefined ? {} : { server }),
  };
  // Without this record nothing is begun.
  const { files: _earlier, ...rest } = s.record;
  s.record = {
    ...rest,
    unfinished,
    ...(files === undefined ? {} : { files: { of: backup.id, withDatabase: true } }),
  };
  await writeRestoreRecord(deps, s.record);
  await audited(run, "restore a database's snapshot", hash, `${backup.id} into ${instance}`);

  let phase: Phase = "before";
  const stopping = options.stop?.();
  const signal = stopping?.signal;
  signal?.addEventListener("abort", () => deps.reporter.warn(stopText(s, phase, backup.id)), {
    once: true,
  });
  try {
    if (course !== "end") {
      let source: DataTaskServer = { host: "loaded.invalid", port: "1" };
      if (loads(course) || course === "swap") {
        source =
          (await prepare(s, { backup, point, course, server, copyId, leftovers, signal })) ??
          source;
      }
      phase = "load";
      await transfer(s, { source, way: picked.way, signal });
      phase = "asking";
    } else {
      phase = "after";
    }
    return await finish(s, {
      signal,
      fresh: course !== "end",
      ending: () => {
        phase = "after";
      },
    });
  } finally {
    stopping?.release();
  }
}

/**
 * The restore of `id` that had ended in the database before: only its server goes. Whether it was
 * finished or undone is known only when this computer finished it.
 */
async function over(s: Session, id: string, hash: string): Promise<CloudRestored> {
  const { run, at } = s;
  const { deps, plan } = run;
  const { unfinished, files } = s.record;
  const known = unfinished?.step === "ended";
  const left = await clear(s);
  if (left !== undefined) deps.reporter.warn(left);
  else await ended(s, known ? "go back" : "stay");
  await audited(run, "restore a database's snapshot", hash, `${id}: had ended before`);
  const anew = `To put the snapshot back once more, run \`${again(run, id)}\` again.`;
  if (!known) {
    throw failure(
      `The restore of ${id} has ended already: nothing of it is in the app's database any more. It was finished, or undone from another computer, and OpsCrew can't tell which. The app's database wasn't changed now.`,
      `Look in the app which data it has.${files?.of === id ? ` If that is the snapshot's, \`opscrew restore ${id} --only files${run.flags}\` puts its files back to the same time.` : ""} ${anew}`,
    );
  }
  deps.reporter.success(
    `The restore of ${id} ${place(plan)} had ended already, and the app's database wasn't changed now. ${anew}`,
  );
  const back = unfinished?.wayBack;
  return {
    restored: {
      id,
      where: place(plan),
      services: [{ name: engineOf(at.service) }],
      saved: back === undefined ? {} : { app: back },
      ...(unfinished?.wayBackAt === undefined ? {} : { savedAt: unfinished.wayBackAt }),
    },
    ended: left === undefined,
  };
}

/** The stop for another restore whose data the app has, or is about to get. */
function otherRun(s: Session): OpsCrewError {
  const { run, live } = s;
  const cloud = managedCloudName(run.plan.target.provider);
  const known = snapshotOf(s, live.run);
  const what = known === undefined ? "another snapshot" : `the snapshot ${known}`;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `The restore of ${what} on ${cloud} hasn't ended: its data is loaded, and ${live.app === "in" ? "the app reaches its database" : "THE APP CAN'T REACH ITS DATABASE"}. ${NOTHING_CHANGED}`,
    {
      hint: `End that one first: ${waysOut(live, known, run.flags)}.${live.back ? "" : ` What the app had before it: ${lastWayBack(s)}.`} Then run this command again.`,
    },
  );
}

/** How the data gets in, and the stop where the disk has no room or its size isn't known. */
function way(
  s: Session,
  kind: "postgres" | "mysql" | "mongodb",
  snapshot: string,
  course: Course,
): { way: RestoreWay; lacks?: number } {
  const { live, facts, record, run } = s;
  const cloud = managedCloudName(run.plan.target.provider);
  const { size } = record;
  if (!loads(course)) return { way: live.back ? "beside" : "in-place" };
  if (!(facts.storageGb > 0)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${cloud} doesn't say how large the disk of the app's database is, so OpsCrew can't tell whether the data fits. A full disk would stop the database. ${NOTHING_CHANGED}`,
      {
        hint: `Look in ${cloud}'s console that the database runs and shows its disk's size, then run this command again.`,
      },
    );
  }
  // Locked or emptied, it doesn't say how large it is: the data task looks at the room itself.
  if (!live.back || live.bytes === undefined) return { way: "in-place" };
  const source = size?.snapshot === snapshot ? size.bytes : live.bytes;
  const picked = chooseWay(kind, facts.storageGb * 1024 ** 3, live, source);
  if (picked.way !== undefined) return picked;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The database's disk has ${facts.storageGb} GB, and the restore needs ${(picked.needs / 1024 ** 3).toFixed(1)} GB of it, even without keeping what the app has now. ${NOTHING_CHANGED}`,
    { hint: `Enlarge the database's disk in ${cloud}'s console, then run this command again.` },
  );
}

/** What the user is told at Ctrl-C. */
function stopText(s: Session, phase: Phase, id: string): string {
  const { run } = s;
  const cloud = managedCloudName(run.plan.target.provider);
  switch (phase) {
    case "before":
      return `Stopping: this run hasn't replaced anything in the app's database, and OpsCrew takes away what it made at ${cloud} first, which can take minutes. Ctrl-C again ends OpsCrew at once and leaves that, and a throwaway server costs money until \`${undoing(run)}\`.`;
    case "load":
      return `Stopping: the load goes on at ${cloud} by itself, and the app may not reach its database until it ends. \`${again(run, id)}\` waits for it and ends the restore.`;
    case "asking":
      return "Stopping: the database has the snapshot's data. While the app hasn't answered on it, OpsCrew deletes nothing of what the app had before, and says how to go on; otherwise it ends the restore, which can take minutes.";
    case "after":
      return "The app has the snapshot's data: OpsCrew only ends the restore now, which can take minutes. Ctrl-C again ends OpsCrew at once, and the same command ends the restore later.";
  }
}

/** Deletes this run's throwaway servers that are there; what the user is told of those that stay. */
async function clear(s: Session): Promise<string | undefined> {
  const made = s.record.unfinished?.server?.id;
  const copies = await findCopies(s.at, "restore").then(
    ({ own }): readonly OwnCopy[] => own,
    // Each deletion looks again, and says so when it can't.
    () => [
      ...s.copies.own,
      ...(made === undefined || s.copies.own.some(({ id }) => id === made) ? [] : [{ id: made }]),
    ],
  );
  return removeServers(
    s,
    copies.filter(({ id }) => s.mine.has(id)),
  );
}

/** An app that a cut run closed or locked out gets its own whole database back, before all else. */
async function letIn(s: Session): Promise<void> {
  const { deps } = s.run;
  deps.reporter.step("Letting the app back into its own database, which an earlier run closed");
  const now = await lookNow(s);
  if (now === undefined) throw new Error("OpsCrew couldn't ask the app's database how it is now.");
  if (!same(now, s.live)) throw new Error(CHANGED_SINCE);
  const own = s.record.unfinished?.run;
  // What this restore had loaded stays, for the change after it.
  const keeps = now.at === "ready" && now.run === own;
  const result = await task(s, now.run ?? own ?? "undo", { job: keeps ? "open" : "undo" });
  if (!result.ok) throw new Error(`${result.message} ${result.hint}`.trim());
  s.opened = true;
  const open = await lookNow(s);
  if (open?.at !== (keeps ? "ready" : "none") || open.app !== "in") {
    throw new Error("The app's database isn't open to it again.");
  }
  s.live = open;
}
const CHANGED_SINCE =
  "The app's database isn't as it was when you approved this: something else has changed it since.";

interface Preparation {
  readonly backup: ManagedCloudSnapshotEntry;
  readonly point: boolean;
  readonly course: Course;
  /** The server an earlier run made and that still answers. */
  readonly server: UnfinishedRestore["server"] | undefined;
  readonly copyId: string;
  readonly leftovers: readonly OwnCopy[];
  readonly signal: AbortSignal | undefined;
}

/**
 * All that comes before the app's data is replaced: the throwaway server, which it gives back where
 * the data comes from one, the way back, and whether the app answers.
 */
async function prepare(s: Session, o: Preparation): Promise<UnfinishedRestore["server"]> {
  const { run, at, sleep } = s;
  const { deps, plan } = run;
  const { backup, copyId, course, signal } = o;
  const making: { state?: "sent" | "refused" } = {};
  let server = o.server;
  try {
    if (s.live.back && s.live.app === "out") await letIn(s);
    if (loads(course)) {
      const kept = await removeServers(s, o.leftovers);
      if (kept !== undefined) throw new Error(kept);
    }
    // A temporary login opens the copy itself, right before the load.
    const password = s.login === undefined ? s.password : "";
    if (password === undefined) throw new Error("a throwaway server needs a password");
    if (server !== undefined && s.login === undefined) {
      // The app's own may have got a new one since.
      const { instance } = server;
      const { region, connector } = at;
      await connector.setDatabasePassword({ region, instance, user: s.user, password });
    }
    if (loads(course) && server === undefined) {
      signal?.throwIfAborted();
      deps.reporter.step(
        `Restoring ${backup.id} into the throwaway database server ${copyId}: this can take an hour`,
      );
      const made = await settled(
        makeCopy(at, {
          use: "restore",
          copyId,
          backup,
          ...(o.point ? { pointInTime: backup.createdAt } : {}),
          task: s.outputs.data_task,
          user: s.user,
          password,
          onRequest: (what) => {
            making.state = what;
          },
          stop: signal,
        }),
        signal,
        sleep,
      );
      server = { id: copyId, ...made };
      await note(s, { server });
    }
    // Only a whole database has something to go back to.
    if (keepsFirst(course)) {
      await note(s, { step: "way-back" });
      const wayBackId = await settled(wayBack(s, signal), signal, sleep);
      await note(s, {
        wayBack: wayBackId,
        ...(TIME.test(wayBackId) ? { wayBackAt: wayBackId } : {}),
      });
      deps.reporter.info(
        `The way back: \`${again(run, wayBackId)}\` puts back the data as it was before this restore.`,
      );
    }
    signal?.throwIfAborted();
    await requireNoDeployOrMove(run, "restore a snapshot");
    await requireSameAccount(deps, at.plugin, at.connector, s.account);
    const answered = s.live.app === "in" ? await answers(s) : undefined;
    if (typeof answered === "boolean") await note(s, { answered });
    signal?.throwIfAborted();
    return server;
  } catch (error) {
    const said = saidBy(s, error, signal);
    if (server === undefined && making.state !== undefined) {
      // Half made, it is of no use to a later run.
      const removal = await removeCopy(
        deps,
        at,
        "restore",
        copyId,
        () => making.state ?? "sent",
        sleep,
      );
      if (removal.state === "left") {
        deps.reporter.warn(
          `The throwaway database server ${copyId} may still be there (${removal.why}). It costs money until it is deleted: run \`${undoing(run)}\`, or delete it in ${managedCloudName(plan.target.provider)}'s console.`,
        );
      }
    }
    throw await giveUp(s, `The restore stopped before the load. ${said}`, { begun: false });
  }
}

/** An error's text with its hint, for the message of another. */
function saidBy(s: Session, error: unknown, signal: AbortSignal | undefined): string {
  if (signal?.aborted === true) return "It was stopped from here.";
  const { redactor } = s.run.deps;
  const { hint } = error as { hint?: unknown };
  return redactor.redact(`${errorText(error)}${typeof hint === "string" ? ` ${hint}` : ""}`);
}

/**
 * The end of a run that didn't restore, by what the database says now. An app that has its own data
 * keeps it, and all that this run left goes, so that nothing paid stays. For one that is out, all is
 * kept for the run that goes on, and what another run gave the app is left alone.
 */
async function giveUp(
  s: Session,
  why: string,
  o: {
    /** Whether this run began to change the database. */
    begun: boolean;
    /** What the database was just seen to have. */
    found?: DataTaskFound;
    /** The app has this run's data and gets back what it had. */
    putBack?: true;
  },
): Promise<OpsCrewError> {
  const { run } = s;
  const { deps, flags } = run;
  const { unfinished } = s.record;
  if (unfinished === undefined) return failure(why, "");
  const { snapshot: id, run: name, server } = unfinished;
  const seen = s.live;
  const found = o.found ?? (await lookNow(s));
  const stays =
    server === undefined
      ? ""
      : " The throwaway server stays until the next run, and costs money until then.";
  if (found === undefined && (o.begun || !seen.back)) {
    return failure(
      `${why} OpsCrew couldn't ask the database how it is now: THE APP MAY NOT REACH ITS DATABASE.${stays}`,
      `Run \`${again(run, id)}\` again: it asks the database and goes on from there. \`${undoing(run)}\` puts back what the app had, where that is still there.${unfinished.wayBack === undefined ? "" : ` What the app had is also in ${unfinished.wayBack}.`}`,
    );
  }
  if (found !== undefined) s.live = found;
  const mine = found?.run === name;
  if (found !== undefined && !mine && !found.free) {
    const left = await clear(s);
    if (left !== undefined) deps.reporter.warn(left);
    else await ended(s, "stay");
    return failure(
      `${why} Another restore of this database, begun meanwhile, has loaded its own data, and ${found.app === "in" ? "the app has that now" : "THE APP CAN'T REACH ITS DATABASE until that one goes on"}.`,
      `End that one first: ${waysOut(found, snapshotOf(s, found.run), flags)}. Then run \`${again(run, id)}\` again.`,
    );
  }
  if (found?.at === "loaded" && found.app === "in" && o.putBack !== true) {
    await note(s, { step: "loaded" });
    return failure(
      `${why} The app has the snapshot's data now, which another run of this restore gave it, and that one hasn't ended.${stays}`,
      `If it runs on another computer, wait until it has ended. Otherwise ${waysOut(found, id, flags)}.`,
    );
  }
  if (found !== undefined && (!found.back || (found.at === "loaded" && o.putBack !== true))) {
    return failure(
      `${why} ${found.app === "in" ? "THE APP REACHES ITS DATABASE, WHICH IS EMPTY OR HAS A PART OF THE DATA ONLY." : "THE APP CAN'T REACH ITS DATABASE now."}${stays}`,
      `Run \`${again(run, id)}\` again: it goes on, and the app gets the snapshot's data. ${found.back ? `\`${undoing(run)}\` puts back what the app had.` : `What the app had before: ${lastWayBack(s)}.`}`,
    );
  }

  // The app has its own data, or gets it back now.
  let app = s.opened
    ? "OpsCrew let the app back into its database, which an earlier run had closed, and changed nothing else there."
    : found?.app === "in"
      ? "This run changed nothing in the app's database, which the app reaches."
      : "This run changed nothing in the app's database.";
  if (found !== undefined && found.at !== "none" && (mine || found.run === seen.run)) {
    await note(s, { step: "undo" });
    // What another run left is taken away as its own.
    const result = await task(s, found.run ?? name, { job: "undo" }).catch(
      (error: unknown): DataTaskResult => ({
        ok: false,
        reason: "error",
        app: "unknown",
        message: saidBy(s, error, undefined),
        hint: "",
      }),
    );
    if (!result.ok) {
      return failure(
        `${why} OpsCrew then couldn't put the database back as it was: ${result.message} The app ${result.app === "in" ? "reaches its database" : result.app === "out" ? "CAN'T REACH ITS DATABASE" : "MAY NOT REACH ITS DATABASE"}.${stays}`,
        `Run \`${undoing(run)}\`: it asks the database how it is, and puts back what the app had where that is still there.`,
      );
    }
    app =
      result.undone === false
        ? "Nothing of the restore was in the app's database any more, and the app reaches it."
        : found.at === "loaded"
          ? "The app has its database back, with the data it had before. What was written to it since the change is lost."
          : "The app has its database, with the data it had before.";
  }
  const left = await clear(s);
  if (left === undefined) await ended(s, "stay");
  await audited(run, "restore a database's snapshot", unfinished.hash, `${id}: not restored`);
  if (left !== undefined) deps.reporter.warn(left);
  const back =
    unfinished.wayBack === undefined || TIME.test(unfinished.wayBack)
      ? ""
      : ` ${wayBackStays(s.at.plugin.id, unfinished.wayBack, flags)}`;
  return failure(
    `${why} ${app}${left === undefined ? " Nothing of the restore is left." : ""}${back}`,
    `Run \`${again(run, id)}\` to start it again.`,
  );
}

/** The change itself: the data task puts the snapshot's data in the app's place, tried again once. */
async function transfer(
  s: Session,
  o: {
    source: DataTaskServer;
    way: RestoreWay;
    signal: AbortSignal | undefined;
  },
): Promise<void> {
  const { run, sleep, facts } = s;
  const { deps, plan } = run;
  const { signal } = o;
  const cloud = managedCloudName(plan.target.provider);
  const { unfinished } = s.record;
  if (unfinished === undefined) return;
  const { snapshot, run: name } = unfinished;
  // The approval, the server and the snapshot can have taken hours.
  const now = await lookNow(s);
  if (now === undefined || !same(now, s.live)) {
    throw await giveUp(
      s,
      `The restore stopped before the load. ${now === undefined ? "OpsCrew couldn't ask the app's database how it is now." : CHANGED_SINCE}`,
      { begun: false, ...(now === undefined ? {} : { found: now }) },
    );
  }
  const stopped = () => signal?.aborted === true;
  if (stopped()) {
    const why = "The restore stopped before the load. It was stopped from here.";
    throw await giveUp(s, why, { begun: false, found: now });
  }
  const began = now.at;
  await note(s, { step: began === "loaded" ? "loaded" : "load" });
  deps.reporter.step(
    began === "loaded"
      ? "Opening the database to the app again"
      : began === "ready"
        ? "Putting the loaded data in the place of the app's: this takes seconds"
        : `Loading the snapshot's data into the app's database: ${o.way === "beside" ? "the app is away for seconds at the end" : facts.staysOpen === true ? "until it is done, the app finds no data or a part of it" : "the app is away until it is done"}`,
  );
  const job: DataTaskJob = {
    job: "copy",
    source: {
      host: o.source.host,
      port: o.source.port,
      ...(o.source.id === undefined ? {} : { id: o.source.id }),
      ...(o.source.instance === undefined ? {} : { instance: o.source.instance }),
    },
    diskBytes: facts.storageGb * 1024 ** 3,
    ...(o.way === "in-place" ? { way: "in-place" as const } : {}),
  };
  const start = deps.clock.now().getTime();
  let result: DataTaskResult | undefined;
  let said = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      deps.reporter.step("The load stopped, so OpsCrew goes on with it once more");
      await sleep(POLL_MS);
    }
    try {
      result = await settled(task(s, name, job, signal), signal, sleep);
      if (result.ok) {
        const seconds = (deps.clock.now().getTime() - start) / 1000;
        await note(s, { step: "loaded" });
        // Only a load from its start to its end says how long one takes.
        if (attempt === 0 && began === "none" && result.bytes !== undefined) {
          const loads = { ...s.record.loads, [o.way]: { seconds, bytes: result.bytes } };
          await keep(s, { ...s.record, loads });
        }
        await audited(run, "restore a database's snapshot", unfinished.hash, `${snapshot}: loaded`);
        return;
      }
      said = `${result.message} ${result.hint}`;
      if (FIXED.has(result.reason)) break;
      if (result.app === "in" && !PASSING.has(result.reason)) break;
    } catch (error) {
      result = undefined;
      said = saidBy(s, error, signal);
      if (stopped()) {
        s.login?.keep();
        throw failure(
          `OpsCrew stopped waiting for the load, which goes on at ${cloud} by itself. THE APP MAY NOT REACH ITS DATABASE until it ends. The throwaway server costs money until the restore has ended.${s.login === undefined ? "" : ` The temporary login ${s.login.username} stays for the load, ${s.login.hours} hours at most.`}`,
          `Run \`${again(run, snapshot)}\`: it waits for the load and ends the restore. \`${undoing(run)}\` puts back what the app had, where that is still there.`,
        );
      }
    }
  }
  if (result?.ok === false && result.bytes !== undefined && result.reason === "no-space") {
    await keep(s, { ...s.record, size: { snapshot, bytes: result.bytes } });
    said = `${result.message} OpsCrew knows the size of the snapshot's data now, and works out the way to load it anew.`;
  }
  if (result?.ok === false && result.reason === "other-job") {
    s.login?.keep();
    throw failure(
      `The snapshot ${snapshot} wasn't loaded: ${result.message} Whether the app reaches its database now depends on that one. The throwaway server stays until the next run, and costs money until then.`,
      `Wait until it ends, then run \`${again(run, snapshot)}\` again: it goes on from what it finds. \`${undoing(run)}\` puts back what the app had, where that is still there.`,
    );
  }
  if (result?.ok === false && result.reason === "busy-source" && result.app === "in") {
    // The copy goes, so nobody can look into it.
    said =
      "Something kept writing to the throwaway server's data, so its rows couldn't be counted. The app's own database has the same event or job: stop it there, take a new snapshot and restore that one, or choose another.";
  }
  // Whose data the app has now, only the database itself says.
  const found = await lookNow(s);
  if (found?.at === "loaded" && found.run === name && found.app === "in") {
    await note(s, { step: "loaded" });
    return;
  }
  throw await giveUp(s, `The snapshot ${snapshot} wasn't restored. ${said}`, {
    begun: true,
    ...(found === undefined ? {} : { found }),
  });
}

/** Ends a restore whose data the app has: once it answers, what it had before goes. */
async function finish(
  s: Session,
  o: {
    signal: AbortSignal | undefined;
    /** The app got the data in this run, so it is asked whether it answers. */
    fresh: boolean;
    /** Told when what the app had is about to go. */
    ending: () => void;
  },
): Promise<CloudRestored> {
  const { run, at, sleep } = s;
  const { deps, plan, environment, flags } = run;
  const { signal, fresh } = o;
  const { unfinished } = s.record;
  if (unfinished === undefined) throw new Error("a restore that ended is finished once");
  const { snapshot, run: name, wayBack: back, hash } = unfinished;
  let answered: CloudAnswer;
  if (fresh) {
    deps.reporter.step("Looking whether the app answers on the old data");
    for (let poll = 0; poll < ANSWER_POLLS && signal?.aborted !== true; poll++) {
      if (poll > 0) await sleep(POLL_MS);
      answered = await answers(s);
      if (answered !== false) break;
    }
  }
  const stays = " The throwaway server stays until the next run, and costs money until then.";
  const found = await lookNow(s);
  if (found === undefined) {
    throw failure(
      `The restore of ${snapshot} hasn't ended: OpsCrew couldn't ask the database how it is now, so it deleted nothing there.${stays}`,
      `Run \`${again(run, snapshot)}\` again: it asks the database and goes on from there. \`${undoing(run)}\` puts back what the app had before, where that is still there.`,
    );
  }
  s.live = found;
  if (found.at === "none") {
    const left = await clear(s);
    if (left !== undefined) deps.reporter.warn(left);
    else await ended(s, "stay");
    throw failure(
      `The restore of ${snapshot} was ended or undone from elsewhere while this run was at work, and OpsCrew can't tell which: nothing of it is in the app's database any more. This run changed nothing after that.`,
      `Look in the app which data it has. To put the snapshot back once more, run \`${again(run, snapshot)}\` again.`,
    );
  }
  if (found.at !== "loaded" || found.run !== name) {
    const known = snapshotOf(s, found.run);
    throw failure(
      `The app no longer has the data of ${snapshot} from this restore: another run has changed the database since.${found.app === "in" ? "" : " THE APP CAN'T REACH ITS DATABASE now."} This run changed nothing after that.${stays}`,
      `If that one still runs, wait until it has ended. Otherwise ${waysOut(found, known, flags)}.`,
    );
  }
  if (found.app === "out") {
    throw failure(
      `The database has the data of ${snapshot}, but something has closed it: THE APP CAN'T REACH ITS DATABASE now.${stays}`,
      `Run \`${again(run, snapshot)}\` again: it lets the app in. ${found.back ? `\`${undoing(run)}\` puts back what the app had before.` : ""}`.trim(),
    );
  }
  const stopped = signal?.aborted === true;
  if (
    fresh &&
    stopped &&
    found.back &&
    unfinished.answered !== false &&
    (answered === false || (answered !== true && unfinished.answered === true))
  ) {
    throw failure(
      `OpsCrew was stopped before the app answered on the data of ${snapshot}. The database has that data now, and what the app had before is still beside it.${stays}`,
      `If the app works, ${waysOut(found, snapshot, flags)}.`,
    );
  }
  if (fresh && !stopped && answered === false) {
    const tables =
      "The snapshot's tables may be older than this version of the app needs: deploy again, so that its migrations run.";
    if (unfinished.answered === undefined && found.back) {
      throw failure(
        `The restore of ${snapshot} hasn't ended: the app has that data and doesn't answer on it, and OpsCrew doesn't know whether it did before the restore. What the app had before is still beside it.${stays}`,
        `Look at the app. ${tables} Then ${waysOut(found, snapshot, flags)}.`,
      );
    }
    if (unfinished.answered === true && found.back) {
      throw await giveUp(
        s,
        `The app answered before the restore and didn't in the two minutes after it, so OpsCrew gives it its own data back. The snapshot's tables may be older than this version of the app needs.`,
        { begun: true, found, putBack: true },
      );
    }
    deps.reporter.warn(
      unfinished.answered === true
        ? `The app answered before the restore and doesn't now. ${tables} What the app had before: ${lastWayBack(s)}.`
        : unfinished.answered === false
          ? "The app doesn't answer, and it didn't before the restore either."
          : `The app doesn't answer, and OpsCrew doesn't know whether it did before the restore. ${tables} What the app had before: ${lastWayBack(s)}.`,
    );
  }
  o.ending();
  deps.reporter.step(
    `Ending the restore${found.back ? ": what the app had before goes from the server" : ""}`,
  );
  const result = await task(s, name, { job: "finish" }).catch(
    (error: unknown): DataTaskResult => ({
      ok: false,
      reason: "error",
      app: "in",
      message: saidBy(s, error, undefined),
      hint: "",
    }),
  );
  if (result.ok) await note(s, { step: "ended" });
  const left = await clear(s);
  if (left !== undefined) deps.reporter.warn(left);
  if (!result.ok) {
    throw failure(
      `The app has the data of the snapshot ${snapshot} and reached its database when OpsCrew last looked, but the restore hasn't ended: ${result.message}${found.back ? " What the app had before may still take room on the server." : ""}`,
      `Run \`${again(run, snapshot)}\` again: it asks the database, and ends the restore.`,
    );
  }
  if (left === undefined) await ended(s, "go back");
  await audited(run, "restore a database's snapshot", hash, `${snapshot}: restored`);
  const taken = unfinished.wayBackAt ?? s.backups.find((one) => one.id === back)?.createdAt;
  deps.reporter.success(
    `Restored ${snapshot} of ${environment} ${place(plan)}${answered === true ? ", and the app answers" : ""}. ${answered === "login" ? `OpsCrew couldn't ask the app itself: ${LOGIN_ANSWERS} Log in there to see that it works. ` : ""}${
      back === undefined
        ? `What the app had before: ${lastWayBack(s)}.`
        : `The data as it was ${taken === undefined ? "before" : `at ${formatUtc(taken)}, before the change`}: \`${again(run, back)}\`. What the app wrote after that and before the change isn't in it.`
    }`,
  );
  const older = olderText(
    at.plugin.id,
    takenFirst(s).filter((one) => one.id !== back && one.id !== snapshot),
    flags,
  );
  if (older !== undefined) deps.reporter.info(older);
  return {
    restored: {
      id: snapshot,
      where: place(plan),
      services: [{ name: engineOf(at.service) }],
      saved: back === undefined ? {} : { app: back },
      ...(taken === undefined ? {} : { savedAt: taken }),
    },
    ended: left === undefined,
  };
}

/** What `opscrew restore --undo` did. */
export type UndoneRestore = "undone" | "removed" | "nothing";

/**
 * `opscrew restore --undo`: puts back what the app had before a restore that hasn't ended, and takes
 * away what that one left at the cloud.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the database no longer has it, with the commands that
 * help then, `APPROVAL_REFUSED`, and `COMMAND_FAILED` with how the app is.
 */
export async function undoAtCloud(run: SnapshotRun): Promise<UndoneRestore> {
  const at = await databaseOf(run, "restore --undo");
  return withLogin(run, at, `${copyPrefix(at.instance, "restore")}undo`, (login) =>
    undo(run, at, login),
  );
}

async function undo(
  run: SnapshotRun,
  at: CopyPlace,
  login: CopyLogin | undefined,
): Promise<UndoneRestore> {
  const { deps, plan, environment, flags } = run;
  const { provider } = plan.target;
  const s = await session(run, at, login);
  const { live, copies } = s;
  const { region, service, instance, plugin, connector } = at;
  const { unfinished } = s.record;
  const cloud = managedCloudName(provider);
  if (!live.back) {
    const goOn = again(run, snapshotOf(s, live.run) ?? "<its snapshot>");
    const before = lastWayBack(s);
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The database no longer has what the app had before the restore, so there is nothing to undo there, and the app ${live.app === "in" ? "has the snapshot's data" : "CAN'T REACH ITS DATABASE"}. ${NOTHING_CHANGED}`,
      {
        hint: live.free
          ? `Run \`${goOn}\` to give the app that snapshot's data. For the data it had: ${before}.`
          : `Run \`${goOn}\`, which ends that restore. For the data the app had, then: ${before}.`,
      },
    );
  }
  const ids = copies.own.map((one) => one.id).sort();
  // Cut after the database was done, only its server is left, and the files still go back.
  const past = unfinished?.step === "loaded" || unfinished?.step === "ended";
  // Nothing in the database, though it may still be closed to the app.
  const clean = live.at === "none" && live.app === "in";
  const kept = clean && past ? "go back" : "stay";
  if (clean && ids.length === 0) {
    if (unfinished !== undefined) await ended(s, kept);
    if (s.record.files?.withDatabase === true) {
      const { of } = s.record.files;
      deps.reporter.info(
        `The database's restore of ${of} has ended, so there is nothing to undo there. Only the app's files aren't all back: \`opscrew restore ${of} --only files${flags}\` goes on with them. ${NOTHING_CHANGED}`,
      );
      return "nothing";
    }
    deps.reporter.info(
      `No restore of ${environment} ${place(plan)} is unfinished, so there is nothing to undo. ${NOTHING_CHANGED}`,
    );
    return "nothing";
  }
  const name = plan.app.name;
  // It works in the database only where that isn't whole or open, and as the app where it can.
  const works = !clean && s.password === undefined ? login : undefined;
  const hash = sha256Hex(
    canonicalJson({
      environment,
      kind: "restore-undo",
      app: name,
      cloud: provider,
      account: s.account,
      region,
      service,
      instance,
      found: { at: live.at, app: live.app, back: live.back, run: live.run ?? "" },
      copies: ids,
      ...(works === undefined ? {} : { login: works.username }),
    }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Undo the restore of ${environment} on ${cloud}`,
    details: [
      clean
        ? `Nothing of a restore is in the app's database on ${instance}, and it isn't changed: the app keeps the data it has.`
        : live.at === "loaded"
          ? `The app gets back the data it had before the restore, on ${instance}. WHAT IS LOST: everything that was written to the database ${s.database} since the restore gave the app its data. The app is away for seconds.`
          : `The app keeps the data it had before the restore, on ${instance}, and what the restore loaded is deleted. The app ${live.app === "in" ? "reaches its database all along" : "CAN'T REACH its database now, and can then"}.`,
      ...(works === undefined
        ? []
        : [
            `It works in the database with ${loginLine(works, "the app's own database", works.username)}. The app's own login isn't changed.`,
          ]),
      ...(ids.length === 0
        ? []
        : [
            `It deletes ${listText(copies.own.map(named))} ${place(plan)} (${region}, in ${accountText(plugin, s.account)}), which the restore left. If the restore runs now on another computer, this stops it.`,
          ]),
      ...unseenDeployLines(run),
      `Typing ${name} approves it.`,
      `Undo hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      "The restore was not undone",
      approval.reason,
      undoing(run),
      name,
      hash,
    );
  }
  await deps.approvals.assertApprovedRemoteExec(hash);
  await requireSameAccount(deps, plugin, connector, s.account);
  let undone = false;
  if (!clean) {
    const now = await lookNow(s);
    if (now === undefined || !same(now, live)) {
      throw failure(
        `The restore wasn't undone: ${now === undefined ? "OpsCrew couldn't ask the app's database how it is now" : CHANGED_SINCE.replace(/\.$/, "")}. ${NOTHING_CHANGED}`,
        `Run \`${undoing(run)}\` again: it looks anew and says what it would do.`,
      );
    }
    await note(s, { step: "undo" });
    deps.reporter.step("Putting back what the app had before the restore");
    const result = await task(s, live.run ?? unfinished?.run ?? "undo", { job: "undo" }).catch(
      (error: unknown): DataTaskResult => ({
        ok: false,
        reason: "error",
        app: "unknown",
        message: saidBy(s, error, undefined),
        hint: "",
      }),
    );
    if (!result.ok) {
      throw failure(
        `The restore wasn't undone. ${result.message} The app ${result.app === "in" ? "has its database" : result.app === "out" ? "CAN'T REACH ITS DATABASE" : "MAY NOT REACH ITS DATABASE"}.`,
        result.reason === "other-job"
          ? `Wait until it ends, then run \`${undoing(run)}\` again.`
          : `Run \`${undoing(run)}\` again. ${result.hint}`.trim(),
      );
    }
    undone = result.undone !== false;
  }
  const left = await removeServers(s, copies.own);
  await audited(
    run,
    "undo a database's restore",
    hash,
    `${live.at}: ${left === undefined ? "undone" : "a throwaway server may be left"}`,
  );
  if (left !== undefined) {
    throw failure(
      `${undone ? "The app has the data it had before the restore." : "The app's database wasn't changed."} ${left}`,
      `Run \`${undoing(run)}\` again.`,
    );
  }
  await ended(s, kept);
  deps.reporter.success(
    !undone
      ? `${ids.length === 0 ? "Nothing of the restore was left to undo" : `Deleted what the restore left ${place(plan)}: ${listText(ids)}`}. The app's database wasn't changed.`
      : `Undid the restore of ${environment} ${place(plan)}: the app has the data it had before.`,
  );
  return undone ? "undone" : "removed";
}
