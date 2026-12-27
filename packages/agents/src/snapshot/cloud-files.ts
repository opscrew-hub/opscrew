/**
 * An app's files on AWS, Azure and Google Cloud, put back to an earlier moment (feature 104, plan.md
 * decision 9, FR-10407): {@link planCloudFiles} counts, {@link approveCloudFiles} asks, and
 * {@link runCloudFiles} does it. The bucket keeps every version, so this only copies old ones on top
 * and deletes without a version: what was there before is an old version afterwards, and can go back
 * the same way.
 */
import { resolve } from "node:path";
import {
  type ManagedCloudConnector,
  type ManagedCloudFileCounts,
  type ManagedCloudFilesAsk,
  type ManagedCloudFilesResult,
  type ManagedCloudProviderDefinition,
  MIN_FILE_VERSION_DAYS,
} from "@opscrew/contracts";
import { canonicalJson, errorText, OpsCrewError, plural, sha256Hex } from "@opscrew/core";
import { formatUtc } from "@opscrew/secops";
import { loadAwsPlugin, resolveAwsConnector } from "../aws/loader";
import { loadAzurePlugin, resolveAzureConnector } from "../azure/loader";
import { loadGcpPlugin, resolveGcpConnector } from "../gcp/loader";
import { withOwnProject } from "../gcp/project";
import { NOTHING_CHANGED } from "../promote/shared";
import { chooseEngine } from "../shared/engine";
import {
  beforeChanges,
  managedCloudName,
  managedDeployed,
  noManagedState,
  previousOutputs,
  provisionCommand,
  requireManagedAccount,
  requireSameAccount,
} from "../shared/managed-cloud";
import { requireOwnPlace } from "../shared/managed-place";
import { RUN_MS, walkFiles } from "./cloud-files-walk";
import { typedApprovalRefused } from "./restore-checks";
import type { SnapshotRun } from "./run";

/**
 * How long each cloud's bucket keeps an old version at the least, whatever the design says: for a
 * moment in it, less the time of a run (`RUN_MS`), no version from then is missing.
 */
const KEPT_MS = MIN_FILE_VERSION_DAYS * 24 * 60 * 60 * 1000;

/** What putting the files back to `moment` does, as {@link planCloudFiles} found it. */
export interface CloudFilesPlan extends Omit<ManagedCloudFilesAsk, "write"> {
  readonly through: string;
  /** What an approval binds: the bucket, the moment, the counts, the size and the first names. */
  readonly hash: string;
  readonly found: ManagedCloudFileCounts;
  /** The files it changes, brings back or removes. */
  readonly total: number;
  /** What it does and what it can't, for an approval. */
  readonly lines: readonly string[];
  readonly account: string;
  readonly region: string;
  /** The infrastructure's output `files`. */
  readonly files: unknown;
}

interface Cloud {
  readonly plugin: Pick<ManagedCloudProviderDefinition, "id" | "credentials">;
  readonly connector: ManagedCloudConnector;
}

async function cloudOf(run: SnapshotRun): Promise<Cloud> {
  const { deps, plan, services } = run;
  const { provider } = plan.target;
  if (provider === "aws") {
    const plugin = await loadAwsPlugin(deps);
    return { plugin, connector: resolveAwsConnector(plugin, deps) };
  }
  if (provider === "azure") {
    const plugin = await loadAzurePlugin(deps);
    return { plugin, connector: resolveAzureConnector(plugin, deps) };
  }
  const plugin = await loadGcpPlugin(deps);
  const engine = await services.engine?.(plan.infra.engine);
  return {
    plugin,
    connector: resolveGcpConnector(plugin, await withOwnProject(deps, plan, engine, true)),
  };
}

/** Counts, or puts back, on this computer or in the app's network. */
async function atCloud(
  run: SnapshotRun,
  { connector }: Cloud,
  input: ManagedCloudFilesAsk & { readonly region: string; readonly files: unknown },
): Promise<ManagedCloudFilesResult> {
  const { deps, plan } = run;
  if (connector.putFilesBack !== undefined) {
    deps.reporter.step(
      `Running OpsCrew's files task in the app's network, which ${input.write ? "puts the files back" : "only counts them"}: it takes minutes, more with many files`,
    );
    return connector.putFilesBack(input);
  }
  if (connector.fileStore === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The installed ${managedCloudName(plan.target.provider)} package can't put files back yet. ${NOTHING_CHANGED}`,
      { hint: `Run \`opscrew plugin add ${plan.target.provider}\`, then this command again.` },
    );
  }
  deps.reporter.step(
    input.write
      ? "Putting the app's files back"
      : "Looking through the app's files and their versions",
  );
  return walkFiles(connector.fileStore(input), input, {
    redact: (text) => deps.redactor.redact(text),
    progress: (text) => deps.reporter.info(text),
  });
}

/** Whether the bucket still has every version there was at `moment`. */
function hasAll(files: unknown, moment: number, now: number): boolean {
  const { since, own_rules: own } = files as { since?: unknown; own_rules?: unknown };
  // A rule of the user's may delete a version whenever it says.
  if (own === true) return false;
  return moment >= now - KEPT_MS + RUN_MS && moment >= Date.parse(String(since));
}

function sizeText(bytes: number): string {
  const mb = bytes / 1024 ** 2;
  if (mb < 1) return "less than 1 MB";
  return mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

const WHAT: Readonly<Record<keyof ManagedCloudFileCounts, string>> = {
  change: "gets its earlier content",
  back: "comes back",
  remove: "is removed",
};
const sum = ({ change, back, remove }: ManagedCloudFileCounts) => change + back + remove;

function countsText(counts: ManagedCloudFileCounts): string {
  return `${plural(counts.change, "file")} changed back, ${counts.back} brought back and ${counts.remove} removed`;
}

/** What a run did more of than its plan had counted; empty for nothing. */
function moreThan(planned: ManagedCloudFileCounts, done: ManagedCloudFileCounts): string {
  const did = { change: "changed back", back: "brought back", remove: "removed" } as const;
  return (["change", "back", "remove"] as const)
    .filter((what) => done[what] > planned[what])
    .map(
      (what) =>
        `${plural(done[what], "file")} ${done[what] === 1 ? "was" : "were"} ${did[what]} where the plan counted ${planned[what]}`,
    )
    .join(", ");
}

function planLines(
  run: SnapshotRun,
  result: ManagedCloudFilesResult,
  ask: Pick<CloudFilesPlan, "moment" | "complete">,
  now: number,
): string[] {
  const cloud = managedCloudName(run.plan.target.provider);
  const { found, first } = result;
  const total = sum(found);
  const when = formatUtc(ask.moment);
  const copies = found.change + found.back;
  const redact = (text: string) => run.deps.redactor.redact(text);
  return [
    total === 0
      ? `No file has to change for the app's files to be as they were on ${when}.`
      : `The app's files go back to ${when}: ${plural(found.change, "file")} get${found.change === 1 ? "s" : ""} the earlier content, ${found.back} come${found.back === 1 ? "s" : ""} back and ${found.remove} that ${found.remove === 1 ? "wasn't" : "weren't"} there ${found.remove === 1 ? "is" : "are"} removed.`,
    ...(total === 0
      ? []
      : [
          ...first.map(({ name, what }) => `  ${redact(name)} ${WHAT[what]}`),
          ...(total > first.length ? [`  and ${total - first.length} more`] : []),
        ]),
    ...(copies === 0
      ? []
      : [
          `It copies ${sizeText(result.bytes)} inside ${cloud}, which costs storage and requests there.`,
        ]),
    ...(result.same === 0
      ? []
      : [
          `${plural(result.same, "file")} already ha${result.same === 1 ? "s" : "ve"} that content.`,
        ]),
    ...(ask.complete
      ? []
      : [
          `OpsCrew can't be sure that the bucket still has every version from then: that is longer ago than old versions are surely kept, from before OpsCrew had the bucket keep them, or a rule of yours decides how long they are kept. ${result.unknown === 0 ? "A file" : plural(result.unknown, "file")} without a version from then stay${result.unknown > 1 ? "" : "s"} as now, and a file that was deleted and has no version left can't be brought back.`,
        ]),
    ...(run.plan.target.provider === "azure"
      ? [
          "Azure doesn't say when a file was deleted. So while an old version of it is kept, a file that was deleted before that moment comes back too, one that was deleted before it and made again since gets back what it had first, and one that the app deletes from now on comes back without being counted here.",
          "It keeps no old version of what an app adds or changes in place, in a file that it opened for that (an append or page blob, for logs or disks): what was written in place stays.",
          result.undoes === undefined
            ? "OpsCrew has no record of a run that began right after that moment, so a file that an earlier run brought back stays. A run's result names the exact moment that undoes it."
            : now - Date.parse(ask.moment) < KEPT_MS
              ? `This undoes OpsCrew's run that ended on ${formatUtc(result.undoes)}: the files that it brought back go again, and what a later run brought back stays. A file that the app itself deleted while that run went on, and that the run then brought back, goes too: Azure can't tell it from the others.`
              : `This is the moment before OpsCrew's run that ended on ${formatUtc(result.undoes)}, but it is longer ago than 7 days, and Azure may no longer say what else was there. So the files that the run brought back stay.`,
        ]
      : []),
    ...(total === 0
      ? []
      : [
          `A file written after ${formatUtc(result.through)}, when OpsCrew looked, stays as it is${result.newer === 0 ? "" : ` (${result.newer} so far)`}.`,
          `What each file has now stays in the bucket as an old version, for as long as the bucket keeps them, so this can be undone the same way: the result names the moment for it.${run.plan.target.provider === "azure" && found.back > 0 ? " A file that comes back with a content from before its last one then gets the last one, instead of going again." : ""}`,
        ]),
  ];
}

/**
 * Counts what putting the app's files back to `moment` (ISO 8601) does. It changes nothing; on Azure
 * it runs the files task, which only counts then.
 * @throws OpsCrewError `INVALID_INPUT` for no such moment, `PHASE_PRECONDITION` for an app without a
 * bucket of its own, not deployed, or whose bucket keeps no old versions yet.
 */
export async function planCloudFiles(
  run: SnapshotRun,
  o: { readonly moment: string },
): Promise<CloudFilesPlan> {
  const { deps, plan, environment, services } = run;
  const cloud = managedCloudName(plan.target.provider);
  const target = "components" in plan.target ? plan.target : undefined;
  if (cloud === undefined || target?.components.storage === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment} has no file storage that OpsCrew made for it at a cloud, so there are no files to put back. ${NOTHING_CHANGED}`,
      {
        hint: "Files in a bucket of your own are yours to put back, with that bucket's own versions.",
      },
    );
  }
  const now = deps.clock.now();
  const at = Date.parse(o.moment);
  if (Number.isNaN(at) || at > now.getTime()) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Files go back to a moment in the past, and ${deps.redactor.redact(o.moment).slice(0, 40)} isn't one. ${NOTHING_CHANGED}`,
      { hint: "Give it as 2026-01-31T14:00:00Z." },
    );
  }
  if (!(await managedDeployed(deps.paths, plan))) {
    throw await noManagedState(deps, plan, "OpsCrew can't tell whether its files exist");
  }
  await requireOwnPlace(deps, plan, { command: "restore" });
  const engine = await chooseEngine(deps, plan.infra.engine, services.engine);
  const outputs = await previousOutputs(engine, resolve(deps.paths.root, plan.infra.dir), deps.env);
  const { files } = outputs;
  if (typeof files !== "object" || files === null) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew hasn't set up yet that ${environment}'s file storage keeps old versions. ${NOTHING_CHANGED}`,
      {
        hint: `Run \`${await provisionCommand(deps)}\`: its plan adds that and replaces nothing. Files can then go back to a moment after it.`,
      },
    );
  }
  const its = await cloudOf(run);
  const account = await requireManagedAccount(deps, its.plugin, its.connector);
  const moment = new Date(at).toISOString();
  const complete = hasAll(files, at, now.getTime());
  const { region } = target;
  const result = await beforeChanges(deps, () =>
    atCloud(run, its, { moment, complete, write: false, region, files }),
  );
  const ask = {
    moment,
    through: result.through,
    complete,
    ...(result.undoes === undefined ? {} : { undoes: result.undoes }),
  };
  if (result.stopped !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `OpsCrew couldn't look through all of the app's files: ${deps.redactor.redact(result.stopped).replace(/\.$/, "")}. ${NOTHING_CHANGED}`,
      { hint: "Run the command again." },
    );
  }
  const { found, bytes, first } = result;
  const lines = planLines(run, result, ask, now.getTime());
  const hash = sha256Hex(
    canonicalJson({
      kind: "files",
      app: plan.app.name,
      environment,
      cloud: plan.target.provider,
      account,
      region,
      files,
      // Not when OpsCrew looked: a script's second run, which brings the hash, looks again.
      moment,
      complete,
      ...(result.undoes === undefined ? {} : { undoes: result.undoes }),
      found,
      bytes,
      first,
    }),
  );
  return { ...ask, hash, found, total: sum(found), lines, account, region, files };
}

/**
 * Asks for the approval of `files`, with the app's name typed. A restore that puts the database back
 * too asks for this one after its own, and changes nothing before it has both.
 * @throws OpsCrewError `APPROVAL_REFUSED`.
 */
export async function approveCloudFiles(
  run: SnapshotRun,
  files: CloudFilesPlan,
  /** The command that asks again. */
  again: string,
): Promise<string> {
  const { deps, plan, environment } = run;
  const name = plan.app.name;
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Put the files of ${environment} on ${managedCloudName(plan.target.provider)} back to ${formatUtc(files.moment)}`,
    details: [...files.lines, `Typing ${name} approves it.`, `Files hash: ${files.hash}`].join(
      "\n",
    ),
    planHash: files.hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (approval.approved) return files.hash;
  throw typedApprovalRefused(
    "The files were not put back",
    approval.reason,
    again,
    name,
    files.hash,
  );
}

/**
 * Puts the files back as `files` says, once `approved` is: its own hash, or that of a restore's
 * approval which binds it. What was written since the plan stays and is counted (`newer`). A run that
 * stopped, or in which files failed, says so in its result: a new plan and run do the rest.
 */
export async function runCloudFiles(
  run: SnapshotRun,
  files: CloudFilesPlan,
  approved: string = files.hash,
): Promise<ManagedCloudFilesResult> {
  const { deps, plan, environment } = run;
  await deps.approvals.assertApprovedRemoteExec(approved);
  const { moment, through, complete, undoes, region } = files;
  // A version that has gone since would make its file look like a new one.
  if (complete && !hasAll(files.files, Date.parse(moment), deps.clock.now().getTime())) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      "The moment is now longer ago than the bucket surely keeps old versions. No file was changed.",
      { hint: "Run the command again: it looks at the files anew." },
    );
  }
  const its = await cloudOf(run);
  await requireSameAccount(deps, its.plugin, its.connector, files.account);
  const audit = (detail: string) =>
    deps.audit.append({
      kind: "provider-call",
      actor: "opscrew",
      action: "put the app's files back to a moment",
      target: approved,
      decision: "approved",
      detail: `${environment}, ${moment}: ${deps.redactor.redact(detail)}`,
    });
  let result: ManagedCloudFilesResult;
  try {
    const ask = {
      moment,
      through,
      complete,
      ...(undoes === undefined ? {} : { undoes }),
      write: true,
    };
    result = await atCloud(run, its, { ...ask, region, files: files.files });
  } catch (error) {
    await audit(`not known how far it got: ${errorText(error)}`);
    throw error;
  }
  const { done, newer, failed, firstFailed, stopped, undo } = result;
  const more = moreThan(files.found, done);
  // Only then: the plan has said how many it can't know about.
  const unsure = complete ? result.unknown : 0;
  await audit(
    `${countsText(done)}${more === "" ? "" : `, more than the plan counted (${countsText(files.found)})`}; ${newer} written meanwhile and left; ${failed} failed${unsure === 0 ? "" : `; ${unsure} without a version from then left`}${stopped === undefined ? "" : `; stopped: ${stopped}`}${undo === undefined ? "" : `; undone by ${undo}`}`,
  );
  if (more !== "") {
    deps.reporter.warn(
      `It did more than the plan counted, because the app deleted or wrote files meanwhile: ${more}.`,
    );
  }
  if (unsure > 0) {
    deps.reporter.warn(
      `${plural(unsure, "file")} without a version from then stayed as ${unsure === 1 ? "it is" : "they are"}: the run took over two hours, and after that OpsCrew can't tell a new file from one whose old version has gone. Run the command again to look at ${unsure === 1 ? "it" : "them"} anew.`,
    );
  }
  if (newer > 0) {
    deps.reporter.info(
      `${plural(newer, "file")} written since the plan stayed as ${newer === 1 ? "it is" : "they are"}.`,
    );
  }
  // Never the plan's own time: what the app wrote until the run would go back too.
  const undoing =
    undo === undefined
      ? ""
      : ` To undo this, put the files back to ${undo}, the moment just before it, while the bucket keeps what they had: \`opscrew restore ${undo} --only files${run.flags}\`.`;
  if (failed === 0 && stopped === undefined) {
    deps.reporter.success(
      `The app's files are back to ${formatUtc(moment)}: ${countsText(done)}.${undoing}`,
    );
    return result;
  }
  deps.reporter.warn(
    [
      `Not all files are back${stopped === undefined ? "" : `, because it stopped: ${deps.redactor.redact(stopped).replace(/\.$/, "")}`}. So far: ${countsText(done)}, and ${failed} failed.`,
      ...firstFailed.map(({ name, why }) => deps.redactor.redact(`  ${name}: ${why}`)),
      `Run the same command again: it does only what is left. The files that are not back have what they had before.${undoing}`,
    ].join("\n"),
  );
  return result;
}
