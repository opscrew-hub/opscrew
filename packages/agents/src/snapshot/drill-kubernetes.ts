/**
 * `opscrew restore --drill [<id>] --key-file <path>` for the databases in the app's Kubernetes namespace
 * (feature 125, D9): the snapshot restored into throwaway servers that are cut off from everything, next
 * to the app and without touching it. The user's key stays on this computer, as with a restore.
 *
 * Everything it makes belongs to its first Job, so the cluster deletes it within hours when this computer
 * goes away. Otherwise this command deletes it at the end, whatever happened; the policy goes last, when
 * no pod that held the data runs any more.
 */
import {
  type JobWords,
  K8sReleaseJobError,
  type K8sResource,
  policiesLettingOut,
  runSnapshotJob,
} from "@opscrew/connector-kubernetes";
import { canonicalJson, errorMessage, listText, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  CUT_OFF_ADDRESSES,
  DRILL_LIMIT_SECONDS,
  type DrillRecord,
  drillName,
  type KubernetesDrill,
  kubernetesDrillEnd,
  kubernetesTarget,
  renderKubernetesDrill,
} from "@opscrew/iac-templates";
import { APP_SERVER } from "@opscrew/plan-schema";
import { formatUtc } from "@opscrew/secops";
import { NOTHING_CHANGED } from "../promote/shared";
import { resolveK8sClient } from "../provision/kubernetes-client";
import { runningDatabaseImages } from "../provision/kubernetes-manifests";
import { drillCommandText, partWordsOf, pickParts } from "./drill-core";
import { drillReport, drillSteps } from "./drill-report";
import { placeText, requireReady } from "./kubernetes";
import { partWords, typedApprovalRefused } from "./restore-checks";
import {
  type ClusterPlace,
  deleteAll,
  filesFor,
  JOB,
  keySecret,
  objectsOf,
  ownedBy,
  partsOf,
  requireNoHold,
  runningPods,
  SECRET,
  stoppable,
  untilGone,
} from "./restore-kubernetes";
import { bucketAbout, bucketCopies, bucketObjects, offsiteBucket } from "./restore-offsite";
import type { SnapshotRun } from "./run";
import { KIND_WORDS, snapshotIdAt } from "./store";
import type { DrillReport, DrillRequest, DrillSnapshotOptions } from "./types";

const WHERE = "in your cluster";
const CLAIM = { apiVersion: "v1", kind: "PersistentVolumeClaim" } as const;
const POLICY = { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy" } as const;
/** The `opscrew.dev/component` of what a drill makes, and of the Jobs that open the data. */
const DRILL = "drill";
const CHECK = "drill-check";

/** The command of `request` on a cluster, where it needs the key. */
const commandOf = (run: SnapshotRun, request: DrillRequest = {}) =>
  drillCommandText(request.remove === true ? run.flags : ` --key-file <path>${run.flags}`, request);

const jobWords = (again: string): JobWords => ({
  title: "Drill Job",
  runs: "the drill",
  again,
  fix: `Fix what its log says, then ${again}.`,
  halfway: `To try it once more, ${again}.`,
  unchanged: "The app and its databases were NOT changed.",
  beside: (namespace, other) =>
    `Another restore drill runs in namespace "${namespace}" (Job "${other}"), so this one did not start. ${NOTHING_CHANGED}`,
});

/** Deletes all a drill made, and returns once it is gone. */
async function clear(place: ClusterPlace): Promise<void> {
  // The key first, and the policy last: no pod with the data may be there without it.
  await deleteAll(place, DRILL, [SECRET]);
  await deleteAll(place, CHECK, [JOB]);
  await untilGone(place, () => runningPods(place, CHECK));
  await deleteAll(place, DRILL, [JOB]);
  await untilGone(place, () => runningPods(place, DRILL));
  await deleteAll(place, DRILL, [CLAIM, POLICY]);
  await untilGone(place, () => objectsOf(place, DRILL, CLAIM));
}

/** What a drill left in the namespace, and its Job that still runs. */
async function leftOf(place: ClusterPlace): Promise<{ any: boolean; runs?: K8sResource }> {
  const jobs = [...(await objectsOf(place, DRILL, JOB)), ...(await objectsOf(place, CHECK, JOB))];
  const others = await Promise.all(
    [SECRET, CLAIM, POLICY].map((ref) => objectsOf(place, DRILL, ref)),
  );
  const runs = jobs.find(({ status }) => {
    const { conditions = [] } = (status ?? {}) as {
      conditions?: { type?: string; status?: string }[];
    };
    return !conditions.some(
      (c) => ["Complete", "Failed"].includes(c.type ?? "") && c.status === "True",
    );
  });
  return {
    any: jobs.length > 0 || others.some((found) => found.length > 0),
    ...(runs === undefined ? {} : { runs }),
  };
}

const nameOf = ({ metadata }: { metadata: { name: string } }) => metadata.name;

/** The requested size of the scratch volume. */
const sizeOf = ({ claim }: KubernetesDrill) =>
  (claim.spec as { resources: { requests: { storage: string } } }).resources.requests.storage;

/** Refuses when a network policy of the namespace would let the pods that open the data out. */
async function requireNoWayOut(
  { client, namespace }: ClusterPlace,
  { checks }: KubernetesDrill,
  again: string,
): Promise<void> {
  const [check] = checks;
  if (check === undefined) return;
  const { template } = check.job.spec as {
    template: { metadata: { labels: Record<string, string> } };
  };
  const names = await policiesLettingOut(client, namespace, template.metadata.labels);
  if (names.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${names.length === 1 ? "The network policy" : "The network policies"} ${listText(names)} in namespace "${namespace}" would let the drill's pods reach something, and they must reach nothing before they open a snapshot. ${NOTHING_CHANGED}`,
    {
      hint: `Make ${names.length === 1 ? "its" : "their"} podSelector leave out the pods with the label app.kubernetes.io/component=${CHECK}, then run \`${again}\` again.`,
    },
  );
}

/** Asks for the drill like a destroy, by typing `<app>-drill`. */
async function approve(
  run: SnapshotRun,
  input: {
    request: DrillRequest;
    found: { about: { id: string; kind: keyof typeof KIND_WORDS; taken: string }; text: string };
    parts: ReturnType<typeof pickParts>;
    drill: KubernetesDrill;
  },
): Promise<void> {
  const { deps, plan, environment } = run;
  const { found, parts, drill, request } = input;
  const { id } = found.about;
  const name = drillName(plan.app.name);
  const { namespace } = kubernetesTarget(plan);
  const memory = plan.services
    .filter((service) => parts.some((part) => part.name === service.name))
    .map((service) => `${service.name} ${service.memoryMb} MB`);
  const hash = sha256Hex(
    canonicalJson({ environment, kind: "drill", id, about: found.text, target: WHERE, drill }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Run a restore drill of the snapshot ${id} of ${environment} ${WHERE}`,
    details: [
      `The drill restores the snapshot ${id} (${KIND_WORDS[found.about.kind]}, ${formatUtc(found.about.taken)}) into throwaway databases ${WHERE}, checks them, and removes them.`,
      `  Snapshot: ${listText(parts.map(partWords))}, fetched from where the copies are, ${placeText(plan)}.`,
      `  It creates and removes, in namespace "${namespace}": a volume of ${sizeOf(drill)}, ${drill.checks.length * 2 + 1} Jobs, a Secret and a network policy, all named ${name}-…. The volume may cost money while it is there. If its storage class keeps deleted volumes (reclaim policy Retain), its disk stays with the opened data on it: delete that yourself.`,
      `  Memory: ${listText(memory)}, one after the other.`,
      "  Network: one pod fetches the copies and opens them onto the volume. It runs nothing of the snapshot, and may reach what the app's pods may. The pods that load the data into a database may reach nothing, and nothing reaches them. Each first proves that, beside a second pod on the same node that has the network and not the data. If it can't, the drill ends before the data is loaded.",
      "  This computer reads only the start of each copy and opens it with your key, which never leaves it. Your cluster gets a key made for this one drill, which opens the files of this snapshot and nothing else.",
      "  The app, its databases and its passwords are not touched. The app itself isn't started on the copy.",
      `  Limit: ${DRILL_LIMIT_SECONDS / 60} minutes for each Job.`,
      `Typing ${name} approves it.`,
      `Drill hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (approval.approved) return;
  throw typedApprovalRefused(
    `The drill of the snapshot ${id} did not run`,
    approval.reason,
    commandOf(run, { ...request, id }),
    name,
    hash,
  );
}

/** `--remove`: deletes what a drill that was cut left, after its approval. */
async function removeLeft(place: ClusterPlace): Promise<DrillReport> {
  const { run, namespace } = place;
  const { deps, plan, environment } = run;
  const base = { where: WHERE, proves: "", parts: [], tables: [], ownLogins: [] };
  if (!(await leftOf(place)).any) {
    const summary = `There is no drill's copy ${WHERE}. ${NOTHING_CHANGED}`;
    deps.reporter.info(summary);
    return { ...base, outcome: "none", summary };
  }
  const name = drillName(plan.app.name);
  const hash = sha256Hex(canonicalJson({ environment, kind: "drill-remove", target: WHERE, name }));
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `Remove the restore drill's copy of ${environment} ${WHERE}`,
    details: [
      `It deletes the Jobs, the volume, the Secret and the network policy of the drill in namespace "${namespace}" (${name}-…), with the copy's data.`,
      "The app, its databases and their volumes are not touched.",
      "If that drill still runs in another terminal, stop it there first.",
      `Typing ${name} approves it.`,
      `Removal hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    const command = commandOf(run, { remove: true });
    throw typedApprovalRefused(
      "The drill's copy was not removed",
      approval.reason,
      command,
      name,
      hash,
    );
  }
  deps.reporter.step(`Removing the drill's copy ${WHERE}`);
  await clear(place);
  const summary = `Removed the drill's copy ${WHERE}.`;
  deps.reporter.success(summary);
  return { ...base, outcome: "removed", removal: "removed", summary };
}

/**
 * The drill of `request` in the cluster. A snapshot that doesn't restore, a cluster that doesn't cut the
 * pods off, the time limit and a stop are outcomes of its report.
 * @throws OpsCrewError `INVALID_INPUT` without the key, `PHASE_PRECONDITION` while a restore or another
 * drill is there, `APPROVAL_REFUSED`, and `COMMAND_FAILED` when it couldn't run.
 */
export async function drillInCluster(
  run: SnapshotRun,
  request: DrillRequest,
  { identity, stop }: Pick<DrillSnapshotOptions, "identity" | "stop">,
): Promise<DrillReport> {
  const { deps, plan, flags, services } = run;
  const { client } = await resolveK8sClient(deps, plan, services.kubernetes);
  const { namespace } = kubernetesTarget(plan);
  const wait = services.kubernetes?.wait;
  const place: ClusterPlace = { run, client, namespace, wait };
  if (request.remove === true) return removeLeft(place);

  // 1. What there is, read-only.
  const again = commandOf(run, request);
  if (identity === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The snapshots of a database in your cluster are encrypted, so a drill needs your age key. ${NOTHING_CHANGED}`,
      { hint: `Run \`${again}\` with the age key file you keep. It stays on this computer.` },
    );
  }
  await requireNoHold(run, client, namespace);
  await requireReady(run, client, { nothing: NOTHING_CHANGED, again });
  const before = await leftOf(place);
  if (before.runs !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      jobWords(again).beside(namespace, nameOf(before.runs)),
      {
        hint: `Wait until it has ended. If it was cut off, \`${commandOf(run, { remove: true })}\` removes it.`,
      },
    );
  }
  const bucket = await offsiteBucket(run, services, again);
  if (bucket === undefined) throw new Error("The plan has no place for the copies.");
  const ids = [...bucketCopies(await bucketObjects(run, bucket)).keys()].sort();
  const id = request.id ?? ids.at(-1);
  if (id === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `There is no snapshot ${placeText(plan)} yet, so there is nothing to drill. ${NOTHING_CHANGED}`,
      { hint: `Take one with \`opscrew snapshot${flags}\`, then run the drill.` },
    );
  }
  const found = await bucketAbout(run, bucket, identity, id, APP_SERVER);
  const parts = pickParts(run, partsOf(plan), found.about, request.only);
  const opened = await filesFor(run, bucket, identity, found.about, parts);

  // 2. The approval. The hash is the same however often it is asked for.
  const { files } = opened;
  const images = await runningDatabaseImages(client, plan);
  const shown = renderKubernetesDrill(plan, { run: "drill", files, images });
  await requireNoWayOut(place, shown, again);
  await approve(run, { request, found, parts, drill: shown });

  // 3. The drill.
  const started = deps.clock.now();
  const isoOf = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
  const drill = renderKubernetesDrill(plan, { run: snapshotIdAt(started), files, images });
  const words = jobWords(`run \`${again}\` again`);
  const stopping = stop?.();
  const check = () => {
    if (stopping?.signal.aborted === true) throw new DrillStopped();
  };
  const halting = stoppable(wait, check);
  const done: Pick<DrillRecord, "parts" | "tables"> = { parts: [], tables: [] };

  let reached = "";
  const outcome = async (): Promise<Pick<DrillRecord, "result" | "reason">> => {
    if (before.any) await clear(place);
    check();
    deps.reporter.step(`Fetching the snapshot ${id} onto a scratch volume ${WHERE}`);
    let owner = {};
    await runSnapshotJob(client, namespace, drill.fetch as K8sResource, words, {
      ...halting,
      created: async (made) => {
        owner = ownedBy(made);
        for (const object of [drill.policy, drill.claim] as K8sResource[]) {
          const metadata = { ...object.metadata, ...owner };
          await client.createResource(namespace, { ...object, metadata });
        }
        await client.createResource(namespace, keySecret(made, opened.values));
      },
    });
    await deleteAll(place, DRILL, [SECRET]);
    let bad: string | undefined;
    for (const { service, job, control } of drill.checks) {
      check();
      await requireNoWayOut(place, drill, again);
      deps.reporter.step(`Restoring ${service} into a database that reaches nothing`);
      await client.createResource(namespace, {
        ...(control as K8sResource),
        metadata: { ...control.metadata, ...owner },
      });
      const log = await runSnapshotJob(client, namespace, job as K8sResource, words, halting).then(
        (ran) => ran.log,
        (error: unknown) => {
          // Its words are for the user only when it says none of the ends a drill has.
          if (!(error instanceof K8sReleaseJobError)) throw error;
          if (kubernetesDrillEnd(error.redactedLogs) === undefined) throw error;
          return error.redactedLogs;
        },
      );
      const end = kubernetesDrillEnd(log);
      if (end === undefined) {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The drill of ${service} ended well, but its log doesn't say how the database did.`,
        );
      }
      if (end.end === "network") {
        if (end.reached.length === 0) return { result: "failed", reason: "unproved" };
        reached = listText(end.reached.map((name) => CUT_OFF_ADDRESSES[name]));
        return { result: "failed", reason: "network" };
      }
      if (end.end === "disk") {
        throw new OpsCrewError(
          "COMMAND_FAILED",
          `The drill's volume (${sizeOf(drill)}) filled up while ${service} was restored, so it says nothing about the snapshot.`,
          {
            hint: `Give ${service} a bigger volume (target.databaseVolumes.${service}.sizeGb in the plan): a drill's is as big as that and the copy. Then run \`${again}\` again.`,
          },
        );
      }
      const size = files.find((file) => file.service === service)?.size ?? 0;
      if (end.end === "loaded") {
        done.parts.push({ name: service, size, seconds: end.seconds });
        if (end.tables !== "no such thing") {
          done.tables.push({
            service,
            ...(end.tables === undefined ? {} : { count: end.tables }),
          });
        }
      }
      if (end.end === "broken" || !end.tables) bad ??= service;
    }
    return bad === undefined ? { result: "healthy" } : { result: "not-restored", reason: bad };
  };

  let ended: Pick<DrillRecord, "result" | "reason">;
  let thrown: unknown;
  try {
    ended = await outcome();
  } catch (error) {
    const late = error instanceof K8sReleaseJobError && error.reason.startsWith("DeadlineExceeded");
    const reason = error instanceof DrillStopped ? "stopped" : late ? "timeout" : "start";
    if (reason === "start") thrown = error;
    ended = { result: "failed", reason };
  } finally {
    stopping?.release();
  }

  // 4. Nothing stays behind, whatever happened.
  let removal: "removed" | "failed" = "removed";
  let left = "";
  deps.reporter.step("Removing the drill's copy");
  try {
    await clear(place);
  } catch (error) {
    removal = "failed";
    left = `OpsCrew could not remove all of the drill ${WHERE}: ${errorMessage(error)} \`${commandOf(run, { remove: true })}\` removes it. Otherwise your cluster does, within ${Math.ceil((DRILL_LIMIT_SECONDS * (drill.checks.length + 1)) / 3600)} hours.`;
  }
  const record: DrillRecord = {
    ...done,
    ...ended,
    kind: "manual",
    id,
    start: isoOf(started),
    end: isoOf(deps.clock.now()),
    removal,
    cleaned: before.any,
  };
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "run a restore drill",
    target: "kubernetes",
    decision: "approved",
    detail: `${id}: ${listText(parts.map(({ name }) => name))}: ${record.result}${record.reason === undefined ? "" : ` (${record.reason})`}`,
  });
  if (thrown !== undefined) {
    throw new OpsCrewError(
      thrown instanceof OpsCrewError ? thrown.code : "COMMAND_FAILED",
      `The drill of the snapshot ${id} stopped: ${errorMessage(thrown)} ${left === "" ? "OpsCrew removed its copy." : left}`,
      {
        hint:
          (thrown instanceof OpsCrewError ? thrown.hint : undefined) ??
          `Fix what it names, then run \`${again}\` again.`,
        cause: thrown,
      },
    );
  }
  for (const step of drillSteps(record, partWordsOf(parts))) deps.reporter.step(step);
  if (reached !== "") deps.reporter.warn(`The drill's pod could still reach ${reached}.`);
  const report = drillReport(record, {
    id,
    flags,
    ownLogins: [],
    where: WHERE,
    target: "cluster",
    app: plan.app.name,
  });
  if (left !== "") deps.reporter.warn(left);
  if (record.result === "healthy") {
    deps.reporter.success(report.summary);
    deps.reporter.info(`What it proves: ${report.proves}.`);
  } else {
    deps.reporter.warn(report.summary);
  }
  return report;
}

/** The user stopped the drill. */
class DrillStopped extends OpsCrewError {
  constructor() {
    super("COMMAND_FAILED", "You stopped the drill.");
  }
}
