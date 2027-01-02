/**
 * `opscrew restore <id> --from offsite --key-file <path>` for the databases in the app's Kubernetes
 * namespace (feature 125, D8). The user's key never leaves this computer: it opens the headers of the
 * copies here and seals each file's key again for one Job, which fetches the files itself.
 *
 * The order is a server's: hold the app, stop it, take a snapshot of what is there, load the copy with
 * the data from before set aside on the same volume, start the app, delete what is aside. The hold is a
 * ConfigMap that says how far this is, so wherever it is cut, `opscrew restore --undo` ends it.
 */
import {
  endK8sHold,
  type HeldWorkload,
  type K8sClient,
  type K8sHold,
  type K8sResource,
  type K8sWaitOptions,
  markSetAside,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_DATABASE_COMPONENT,
  OPSCREW_DATABASE_LABEL,
  ownerSelector,
  readK8sHold,
  restoreJobWords,
  runningWorkloads,
  runSnapshotJob,
  startWorkloads,
  stopWorkloads,
  takeK8sHold,
  updateK8sHold,
  waitForDeploymentRollout,
} from "@opscrew/connector-kubernetes";
import {
  ageHeaderFor,
  canonicalJson,
  errorMessage,
  generateAgeIdentity,
  listText,
  OpsCrewError,
  realSleep,
  restoreHoldText,
  sha256Hex,
} from "@opscrew/core";
import {
  commonLabels,
  k8sDatabaseName,
  k8sHoldName,
  kubernetesDatabaseFacts,
  kubernetesTarget,
  loginsLoadNotes,
  RESTORE_KEY,
  type RestoreFile,
  renderRestoreEndJob,
  renderRestoreJob,
  renderRestoreLookJob,
  restoreHeaderKey,
  type SnapshotPart,
  setAsideIn,
  setAsideName,
  snapshotParts,
} from "@opscrew/iac-templates";
import { APP_SERVER, type DeployPlan, kubernetesDatabases } from "@opscrew/plan-schema";
import { z } from "zod";
import { NOTHING_CHANGED } from "../promote/shared";
import { deployedImage, liveAppDeployment, resolveK8sClient } from "../provision/kubernetes-client";
import { runningDatabaseImages } from "../provision/kubernetes-manifests";
import type { UndoneRestore } from "./cloud-restore";
import { placeText, requireReady, snapshotNow } from "./kubernetes";
import {
  approveRestore,
  checkVersion,
  chooseParts,
  type RestoredSnapshot,
  type RestoreSnapshotOptions,
  typedApprovalRefused,
} from "./restore-checks";
import {
  type BucketAbout,
  bucketAbout,
  bucketStart,
  type OffsiteBucket,
  offsiteBucket,
  offsiteNoun,
  partPath,
  type RestoreServices,
} from "./restore-offsite";
import { requireNoDeployOrMove, type SnapshotRun } from "./run";
import { type About, snapshotIdAt } from "./store";

const POD = { apiVersion: "v1", kind: "Pod" } as const;
export const SECRET = { apiVersion: "v1", kind: "Secret" } as const;
export const JOB = { apiVersion: "batch/v1", kind: "Job" } as const;

/** What the hold of a restore says besides its marker. */
const HoldDataSchema = z.object({
  /** The restore's own id, which its Jobs are named after. */
  run: z.string().min(1),
  /** The snapshot it puts back. */
  snapshot: z.string().min(1),
  /** The databases it changes, with commas between them. */
  databases: z.string().min(1),
  /** `loading`: the app gets its data from before. `loaded`: it gets the snapshot's. */
  phase: z.enum(["loading", "loaded"]),
  /** What ran before, and starts again. */
  workloads: z.string().transform((text, context): HeldWorkload[] => {
    try {
      return z
        .array(
          z.object({
            kind: z.enum(["Deployment", "CronJob"]),
            name: z.string().min(1),
            replicas: z.number().int().min(1).optional(),
            owned: z.boolean().optional(),
          }),
        )
        .parse(JSON.parse(text)) as HeldWorkload[];
    } catch {
      context.addIssue({ code: "custom", message: "not the workloads OpsCrew wrote" });
      return z.NEVER;
    }
  }),
});
type HoldData = z.infer<typeof HoldDataSchema>;

/** One restore while it goes on. */
interface Restore extends ClusterPlace {
  readonly hold: K8sHold;
  readonly data: HoldData;
}

const ownerOf = ({ plan, environment }: SnapshotRun) => ({ app: plan.app.name, environment });
const undoCommand = (run: SnapshotRun) => `opscrew restore --undo${run.flags}`;

/** The app in its namespace, and how what happens there is waited for. */
export interface ClusterPlace {
  readonly run: SnapshotRun;
  readonly client: K8sClient;
  readonly namespace: string;
  readonly wait: K8sWaitOptions | undefined;
}

/** The app's objects of `ref`'s kind that belong to `component`. */
export const objectsOf = (
  { run, client, namespace }: Omit<ClusterPlace, "wait">,
  component: string,
  ref: { apiVersion: string; kind: string },
) =>
  client.listResources(namespace, ref.apiVersion, ref.kind, {
    labelSelector: `${ownerSelector(ownerOf(run))},${OPSCREW_COMPONENT_LABEL}=${component}`,
  });

/** How long a stopped Job's pod may take to go: its shell waits for the client it runs. */
const GONE_MS = 2 * 60_000;

/** Deletes the app's objects of `component` of each of the kinds `refs`, in that order. */
export async function deleteAll(
  place: ClusterPlace,
  component: string,
  refs: readonly { apiVersion: string; kind: string }[],
): Promise<void> {
  for (const ref of refs) {
    for (const { metadata } of await objectsOf(place, component, ref)) {
      await place.client.deleteResource(
        place.namespace,
        { ...ref, name: metadata.name },
        { propagationPolicy: "Background" },
      );
    }
  }
}

/** Waits until nothing `left` reads is there any more. */
export async function untilGone(
  { namespace, wait }: ClusterPlace,
  left: () => Promise<readonly K8sResource[]>,
): Promise<void> {
  const now = wait?.now ?? Date.now;
  const startedAt = now();
  for (;;) {
    const [first] = await left();
    if (first === undefined) return;
    if (now() - startedAt >= GONE_MS) {
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The ${first.kind ?? "pod"} ${first.metadata.name} is still there in namespace "${namespace}".`,
      );
    }
    await (wait?.sleep ?? realSleep)(wait?.intervalMs ?? 2_000);
  }
}

/** The pods of `component` that haven't ended. */
export const runningPods = async (place: ClusterPlace, component: string) =>
  (await objectsOf(place, component, POD)).filter(
    ({ status }) => !["Succeeded", "Failed"].includes(String(status?.phase)),
  );

/**
 * Deletes the Jobs of a restore with their one-time Secrets, and waits until none of their pods runs:
 * one that still loads would work against what comes next.
 */
async function clearJobs(place: ClusterPlace): Promise<void> {
  // The Secrets first: they are gone even when the rest doesn't answer.
  await deleteAll(place, "restore", [SECRET, JOB]);
  await untilGone(place, () => runningPods(place, "restore"));
}

/** The address of each of `databases`' pods: a database that isn't ready has none by its name. */
async function addressesOf(
  place: Restore,
  databases: readonly string[],
): Promise<Map<string, string>> {
  const { run, namespace } = place;
  const pods = await objectsOf(place, OPSCREW_DATABASE_COMPONENT, POD);
  return new Map(
    databases.map((name) => {
      const pod = pods.find(({ metadata }) => metadata.labels?.[OPSCREW_DATABASE_LABEL] === name);
      const { podIP } = (pod?.status ?? {}) as { podIP?: string };
      if (podIP !== undefined) return [name, podIP];
      throw new OpsCrewError(
        "COMMAND_FAILED",
        `The database ${name} has no pod that runs in namespace "${namespace}".`,
        { hint: `\`opscrew status${run.flags}\` shows why.` },
      );
    }),
  );
}

/** Runs the Job that gives the app's databases `keep`'s data and deletes the other. */
async function endData(restore: Restore, keep: "before" | "snapshot"): Promise<void> {
  const { run, client, namespace, data, wait } = restore;
  const job = renderRestoreEndJob(run.plan, {
    run: data.run,
    keep,
    addresses: await addressesOf(restore, data.databases.split(",")),
    images: await runningDatabaseImages(client, run.plan),
  });
  const words = restoreJobWords(`run \`${undoCommand(run)}\``);
  await runSnapshotJob(client, namespace, job as K8sResource, words, wait);
  await markVolumes(restore, undefined);
}

/** Writes on the volumes that they may hold data set aside as `name`, which a teardown then says. */
async function markVolumes(
  { run, client, namespace, data }: Restore,
  name: string | undefined,
): Promise<void> {
  const held = data.databases.split(",");
  for (const service of kubernetesDatabases(run.plan)) {
    if (!held.includes(service.name)) continue;
    await markSetAside(client, namespace, k8sDatabaseName(run.plan, service), name);
  }
}

/** Gives the app its data from before, starts it and ends the hold. Running it again is the same. */
async function putBack(restore: Restore): Promise<void> {
  const { client, namespace, hold, data } = restore;
  // From here on, whoever goes on with it does the same, also when the snapshot was loaded.
  await updateK8sHold(client, namespace, hold, { phase: "loading" });
  await clearJobs(restore);
  await endData(restore, "before");
  await clearJobs(restore);
  await startWorkloads(client, namespace, data.workloads);
  await endK8sHold(client, namespace, hold);
}

/** Starts the app on the snapshot's data, deletes what is aside and ends the hold. */
async function keepSnapshot(restore: Restore): Promise<void> {
  const { client, namespace, hold, data } = restore;
  await clearJobs(restore);
  await startWorkloads(client, namespace, data.workloads);
  await endData(restore, "snapshot");
  await clearJobs(restore);
  await endK8sHold(client, namespace, hold);
}

/** The files of `parts` for a Job in the cluster, and the Secret's values that open them there. */
export async function filesFor(
  run: SnapshotRun,
  bucket: OffsiteBucket,
  identity: string,
  about: About,
  parts: readonly SnapshotPart[],
): Promise<{ files: RestoreFile[]; values: Record<string, string> }> {
  // The cluster gets this key, so it may be of the kind every version of age reads.
  const key = generateAgeIdentity(undefined, { postQuantum: false });
  run.deps.redactor.addLiteral(key.identity, "age-identity");
  const values: Record<string, string> = { [RESTORE_KEY]: `${key.identity}\n` };
  const files: RestoreFile[] = [];
  for (const { name, file } of parts) {
    const entry = about.services.find((service) => service.name === name);
    if (entry === undefined || !("size" in entry)) continue;
    const object = partPath(about.id, APP_SERVER, file);
    const start = await bucketStart(run, bucket, object);
    const { header, replaces } = ageHeaderFor(start, identity, key.recipient);
    values[restoreHeaderKey(name)] = header;
    files.push({
      service: name,
      object,
      replaces,
      size: entry.size,
      ...(entry.dataKb === undefined ? {} : { dataKb: entry.dataKb }),
    });
  }
  return { files, values };
}

/** Loads the files in the cluster. Its key is there only while the Job is. */
async function load(
  restore: Restore,
  { files, values }: { files: readonly RestoreFile[]; values: Record<string, string> },
): Promise<string[]> {
  const { run, client, namespace, data, wait } = restore;
  const images = await runningDatabaseImages(client, run.plan);
  const job = renderRestoreJob(run.plan, { run: data.run, files, images }) as K8sResource;
  const words = restoreJobWords("run the restore again");
  await markVolumes(restore, setAsideName(data.run));
  const { log } = await runSnapshotJob(client, namespace, job, words, {
    ...wait,
    created: async (made) => {
      await client.createResource(namespace, keySecret(made, values));
    },
  });
  return loginsLoadNotes(log);
}

/**
 * Refuses a restore while the data an earlier one set aside is still in one of `parts`: its hold is gone,
 * so nothing says any more which of the two the app needs.
 */
async function requireNothingAside(
  place: ClusterPlace,
  at: string,
  parts: readonly SnapshotPart[],
  again: string,
): Promise<void> {
  const { run, client, namespace, wait } = place;
  const images = await runningDatabaseImages(client, run.plan);
  for (const service of kubernetesDatabases(run.plan)) {
    if (!parts.some(({ name }) => name === service.name)) continue;
    const job = renderRestoreLookJob(run.plan, service, { run: at, images }) as K8sResource;
    const words = restoreJobWords(`run \`${again}\``);
    const { log } = await runSnapshotJob(client, namespace, job, words, wait);
    const [name] = setAsideIn(log);
    if (name === undefined) continue;
    const { save, drop } = kubernetesDatabaseFacts(service).restore.byHand(name);
    const exec = `kubectl exec -n ${namespace} ${k8sDatabaseName(run.plan, service)}-0 -c database --`;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${service.name} still has the data an earlier restore set aside (${name}), and nothing says any more whether the app needs it. ${NOTHING_CHANGED}`,
      {
        hint: `With your admin login to the cluster, \`${exec} ${save} > ${name}.dump\` saves it on this computer, and \`${exec} ${drop}\` deletes it. Then run \`${again}\` again.`,
      },
    );
  }
}

/** What belongs to `job` goes with it, also when nobody is left to delete it. */
export const ownedBy = ({ metadata }: K8sResource) => ({
  ownerReferences: [{ ...JOB, name: metadata.name, uid: metadata.uid ?? "" }],
});

/** The Secret of `job`'s own name with the one-time key, `values` of {@link filesFor}. */
export const keySecret = (job: K8sResource, values: Record<string, string>): K8sResource => ({
  ...SECRET,
  type: "Opaque",
  metadata: {
    name: job.metadata.name,
    namespace: job.metadata.namespace,
    labels: job.metadata.labels,
    ...ownedBy(job),
  },
  data: Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, Buffer.from(value).toString("base64")]),
  ),
});

/** `wait` that ends with the error of `check` once the user stopped the command. */
export function stoppable(wait: K8sWaitOptions | undefined, check: () => void): K8sWaitOptions {
  const sleep = wait?.sleep ?? realSleep;
  return {
    ...wait,
    sleep: async (ms) => {
      // In short steps: a long wait would hold back the stop.
      for (let left = ms; ; left -= 500) {
        check();
        if (left <= 0) return;
        await sleep(Math.min(left, 500));
      }
    },
  };
}

/** The plan's databases in the cluster, as the parts of a snapshot. */
export function partsOf(plan: DeployPlan): SnapshotPart[] {
  const names = new Set(kubernetesDatabases(plan).map(({ name }) => name));
  return snapshotParts(plan).filter(({ name }) => names.has(name));
}

/** What the restore does to the app, for its approval. */
const stopsText = (plan: DeployPlan): string =>
  `While it runs the app is down: its pods and schedules stop, and start again as they were. OpsCrew first takes a snapshot of the data as it is now, ${placeText(plan)}. Then it keeps that data beside the snapshot's on the database's volume, which needs room for both, until the snapshot's is whole. If the restore fails, the app goes on with the data it had.`;

const keyText =
  "This computer reads only the start of each copy and opens it with your key, which never leaves it. Your cluster gets a key made for this one restore, which opens the files of this snapshot and nothing else, and OpsCrew deletes it at the end.";

/**
 * Restores the copy `id` into the databases in the cluster, after its approval.
 * @throws OpsCrewError `INVALID_INPUT` without the key, `PHASE_PRECONDITION` while the app is held, a
 * deploy runs or the namespace isn't set up for the copies, as {@link restoreSnapshot} says for the
 * rest, and `COMMAND_FAILED` when it fails: the app then runs on the data it had, or it says how.
 */
export async function restoreInCluster(
  run: SnapshotRun,
  services: RestoreServices,
  id: string,
  options: RestoreSnapshotOptions,
): Promise<RestoredSnapshot> {
  const { deps, plan, environment, flags } = run;
  const { identity } = options;
  const noun = offsiteNoun(plan);
  const again = `opscrew restore ${id} --from offsite --key-file <path>${flags}`;
  if (options.from !== "offsite" || identity === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The snapshots of a database in your cluster are only in your ${noun}, encrypted, so a restore needs your age key. ${NOTHING_CHANGED}`,
      { hint: `Run \`${again}\` with the age key file you keep.` },
    );
  }
  await requireNoDeployOrMove(run, "restore a snapshot");
  const { client } = await resolveK8sClient(deps, plan, services.kubernetes);
  const { namespace } = kubernetesTarget(plan);
  const wait = services.kubernetes?.wait;
  await requireNoHold(run, client, namespace);
  await requireReady(run, client, { nothing: NOTHING_CHANGED, again });

  const bucket = await offsiteBucket(run, services, again);
  if (bucket === undefined) throw new Error("The plan has no place for the copies.");
  const found: BucketAbout = await bucketAbout(run, bucket, identity, id, APP_SERVER);
  const planParts = partsOf(plan);
  const holders = chooseParts(
    run,
    id,
    [{ server: APP_SERVER, name: "your cluster", ...found, images: new Map(), planParts }],
    options.only,
  );
  const parts = holders.flatMap((holder) => holder.parts);
  const running = deployedImage(await liveAppDeployment(client, plan))?.split("@")[1] ?? "";
  checkVersion(run, id, found.about.version, running, options.allowOtherVersion === true);
  const opened = await filesFor(run, bucket, identity, found.about, parts);

  await approveRestore(run, {
    id,
    holders,
    where: "in your cluster",
    options,
    approvalFile: false,
    stops: stopsText(plan),
    key: keyText,
  });

  const at = snapshotIdAt(deps.clock.now());
  await requireNothingAside({ run, client, namespace, wait }, at, parts, again);
  const stopping = options.stop?.();
  const data: HoldData = {
    run: at,
    snapshot: id,
    databases: parts.map(({ name }) => name).join(","),
    phase: "loading",
    workloads: await runningWorkloads(client, namespace, ownerOf(run)),
  };
  const marker = (mark: "began" | "copy", value: string) =>
    restoreHoldText(
      parts.map(({ name }) => ({ server: APP_SERVER, service: name, mark, at: value })),
    );
  const hold = await takeK8sHold(client, namespace, ownerOf(run), {
    name: k8sHoldName(plan),
    labels: commonLabels(plan, "hold"),
    held: marker("began", at),
    data: { ...data, workloads: JSON.stringify(data.workloads) },
  });
  const restore: Restore = { run, client, namespace, hold, data, wait };
  let saved = "";
  let notes: string[];
  try {
    const check = () => {
      if (stopping?.signal.aborted !== true) return;
      throw new OpsCrewError("COMMAND_FAILED", "You stopped the restore.", {
        hint: `\`${again}\` starts it from the beginning.`,
      });
    };
    const halting = stoppable(wait, check);
    deps.reporter.step("Stopping the app");
    await stopWorkloads(client, namespace, ownerOf(run), data.workloads, halting);
    check();
    deps.reporter.step("Taking a snapshot of the data as it is now");
    saved = (await snapshotNow(run, client, { keepOld: true, again, wait: halting })).id;
    await updateK8sHold(client, namespace, hold, { held: marker("copy", saved) });
    check();
    deps.reporter.step(`Restoring the snapshot ${id} in your cluster`);
    notes = await load({ ...restore, wait: halting }, opened);
    check();
    await updateK8sHold(client, namespace, hold, { phase: "loaded" });
  } catch (error) {
    throw await backAfter(restore, error);
  } finally {
    stopping?.release();
  }
  for (const note of notes) deps.reporter.warn(deps.redactor.redact(note));

  const names = listText(parts.map(({ name }) => name));
  try {
    deps.reporter.step("Starting the app");
    await keepSnapshot(restore);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `The app has the data of the snapshot ${id}, but the restore could not end: ${errorMessage(error)} Until it has ended, deploys wait and the data from before stays on the volume.`,
      {
        hint: `Run \`${undoCommand(run)}\`: it ends the restore, and the app keeps the snapshot's data.`,
        cause: error,
      },
    );
  }
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: "restore a snapshot",
    target: "kubernetes",
    detail: `${id}: ${names}; the data from before is the snapshot ${saved}`,
  });
  try {
    for (const { kind, name } of data.workloads) {
      if (kind === "Deployment") await waitForDeploymentRollout(client, namespace, name, wait);
    }
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew restored ${names} from the snapshot ${id}, but the app isn't ready with it: ${errorMessage(error)}`,
      {
        hint: `\`opscrew logs${flags}\` shows why. \`opscrew restore ${saved} --from offsite --key-file <path>${flags}\` puts the data from before back.`,
        cause: error,
      },
    );
  }
  deps.reporter.success(
    `Restored ${names} of ${environment} from the snapshot ${id}. The data from before is the snapshot ${saved}.`,
  );
  return {
    id,
    where: "in your cluster",
    services: parts.map(({ name }) => ({ name })),
    saved: { [APP_SERVER]: saved },
  };
}

/** How a database that can't start on a full volume gets room while the restore holds the app. */
function fullVolumeText({ run, namespace, data }: Restore): string {
  const held = data.databases.split(",");
  const claims = kubernetesDatabases(run.plan)
    .filter(({ name }) => held.includes(name))
    .map((service) => k8sDatabaseName(run.plan, service));
  const [first] = claims;
  const claim = claims.length === 1 ? first : "<volume>";
  const which = claims.length === 1 ? "" : ` (its volume is one of ${claims.join(", ")})`;
  return ` If a database's volume is full, give it more room first${which}, when its storage class can: \`kubectl patch pvc ${claim} -n ${namespace} --type merge -p '{"spec":{"resources":{"requests":{"storage":"<size>Gi"}}}}'\`, and write the same size into target.databaseVolumes in the plan.`;
}

/** Puts the app back as it was after `cause`, and returns the error that says how it is. */
async function backAfter(restore: Restore, cause: unknown): Promise<OpsCrewError> {
  const { run, client, namespace, hold } = restore;
  const why = errorMessage(cause);
  const hint = cause instanceof OpsCrewError ? cause.hint : undefined;
  run.deps.reporter.step("Putting the app back as it was");
  try {
    const live = await readK8sHold(client, namespace, ownerOf(run));
    if (live?.uid !== hold.uid) {
      return new OpsCrewError(
        "COMMAND_FAILED",
        `${why} Another command has ended this restore meanwhile.`,
        { hint: `\`opscrew status${run.flags}\` shows how the app is.`, cause },
      );
    }
    await putBack(restore);
  } catch (error) {
    return new OpsCrewError(
      "COMMAND_FAILED",
      `${why} OpsCrew could not put the app back as it was: ${errorMessage(error)} The app is stopped or stays held, and the data it had is still in its database.`,
      {
        hint: `Once the cause is gone, run \`${undoCommand(run)}\`: the app then runs again on the data it had.${fullVolumeText(restore)}${hint === undefined ? "" : ` ${hint}`}`,
        cause,
      },
    );
  }
  return new OpsCrewError(
    "COMMAND_FAILED",
    `${why} The app runs again on the data it had before the restore.`,
    { hint: hint ?? "Fix what it names, then try again.", cause },
  );
}

/** Refuses a restore while an earlier one, or anything else, holds the app. */
export async function requireNoHold(
  run: SnapshotRun,
  client: K8sClient,
  namespace: string,
): Promise<void> {
  const hold = await readK8sHold(client, namespace, ownerOf(run));
  if (hold === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `An earlier restore of ${run.environment} hasn't ended${hold.data.snapshot === undefined ? "" : ` (of the snapshot ${hold.data.snapshot})`}. ${NOTHING_CHANGED}`,
    {
      hint: `If it still runs in another terminal, wait for it. If it was cut off, \`${undoCommand(run)}\` ends it.`,
    },
  );
}

/**
 * `opscrew restore --undo` in a cluster: ends a restore that was cut. One that had not loaded the whole
 * snapshot gives the app its data from before; after that, the app keeps the snapshot's.
 * @throws OpsCrewError `APPROVAL_REFUSED`, and `COMMAND_FAILED` when it can't: it can be run again.
 */
export async function undoInCluster(
  run: SnapshotRun,
  services: RestoreServices,
): Promise<UndoneRestore> {
  const { deps, plan, environment } = run;
  const { client } = await resolveK8sClient(deps, plan, services.kubernetes);
  const { namespace } = kubernetesTarget(plan);
  const hold = await readK8sHold(client, namespace, ownerOf(run));
  if (hold === undefined) {
    deps.reporter.info(
      `No restore of ${environment} in your cluster is unfinished, so there is nothing to undo. ${NOTHING_CHANGED}`,
    );
    return "nothing";
  }
  const data = HoldDataSchema.safeParse(hold.data);
  if (hold.by.by !== "restore" || !data.success) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The ConfigMap ${hold.name} in namespace "${namespace}" holds the app, and this version of OpsCrew can't read what it says. ${NOTHING_CHANGED}`,
      { hint: "Update OpsCrew to the newest version, then try again." },
    );
  }
  const { snapshot, databases, phase } = data.data;
  const names = listText(databases.split(","));
  const back = phase === "loading";
  const name = plan.app.name;
  const hash = sha256Hex(
    canonicalJson({ environment, kind: "restore-undo", app: name, hold: hold.uid, phase }),
  );
  const approval = await deps.approvals.request({
    kind: "remote-exec",
    title: `End the restore of ${environment} in your cluster`,
    details: [
      back
        ? `The restore of the snapshot ${snapshot} was cut before its data was whole. OpsCrew puts ${names} back as ${databases.includes(",") ? "they were" : "it was"} before it, and deletes what it had loaded. Nothing the app wrote is lost: it was stopped.`
        : `The data of the snapshot ${snapshot} is whole in ${names}, and the app keeps it. OpsCrew deletes what the database had before from its volume; the snapshot taken just before the restore has that data.`,
      "Then the app's pods and schedules start as they were before, and deploys go through again.",
      "If that restore still runs in another terminal, stop it there first.",
      `Typing ${name} approves it.`,
      `Undo hash: ${hash}`,
    ].join("\n"),
    planHash: hash,
    allowDestroy: true,
    confirmPhrase: name,
  });
  if (!approval.approved) {
    throw typedApprovalRefused(
      "The restore was not ended",
      approval.reason,
      undoCommand(run),
      name,
      hash,
    );
  }
  const wait = services.kubernetes?.wait;
  const restore: Restore = { run, client, namespace, hold, data: data.data, wait };
  deps.reporter.step(back ? "Putting the app back as it was" : "Ending the restore");
  await (back ? putBack(restore) : keepSnapshot(restore));
  await deps.audit.append({
    kind: "provider-call",
    actor: "opscrew",
    action: back ? "undo a restore" : "end a restore",
    target: "kubernetes",
    detail: `${snapshot}: ${databases}`,
  });
  deps.reporter.success(
    back
      ? `The app runs again on the data it had before the restore.`
      : `The restore has ended: the app has the data of the snapshot ${snapshot}.`,
  );
  return "undone";
}
