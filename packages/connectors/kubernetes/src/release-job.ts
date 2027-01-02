import {
  durationText,
  maskStartSecrets,
  OpsCrewError,
  realSleep,
  withoutCutFirstLines,
} from "@opscrew/core";
import { OPSCREW_DRILL_SCHEDULE_COMPONENT } from "./scratch";
import {
  K8sApiError,
  type K8sClient,
  type K8sResource,
  OPSCREW_APP_LABEL,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_ENV_LABEL,
  OPSCREW_MANAGED_BY_LABEL,
} from "./types";

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
/** How long after the Job's own deadline Kubernetes may take to say that it failed. */
const JOB_DEADLINE_MARGIN_MS = 2 * 60_000;
/** How long the cluster's API may not answer while a Job is waited for. */
const API_AWAY_MS = 2 * 60_000;
const DEFAULT_JOB_POLL_INTERVAL_MS = 2_000;
/** How long the release command's pod may fail to start: a registry may be away for a moment. */
const START_AWAY_MS = 5 * 60_000;

/** How the messages of a Job OpsCrew waits for name it, and say what to do. */
export interface JobWords {
  /** `Release Job`. */
  readonly title: string;
  /** What it runs: `the release command`. */
  readonly runs: string;
  /** What the user does once the cause is gone: `deploy again`. */
  readonly again: string;
  /** What to do when it failed by itself. */
  readonly fix: string;
  /** What to do when it was deleted halfway. */
  readonly halfway: string;
  /** That nothing else changed. */
  readonly unchanged: string;
  /** Why it doesn't start beside `other`, another one of the app in `namespace`. */
  readonly beside: (namespace: string, other: string) => string;
}

const RELEASE_WORDS: JobWords = {
  title: "Release Job",
  runs: "the release command",
  again: "deploy again",
  fix: "Fix the migration or release command, then deploy again.",
  halfway: "Its command may have stopped halfway: check the database, then deploy again.",
  unchanged: "Existing Deployments and CronJobs were NOT changed.",
  beside: (namespace, other) =>
    `The release command of an earlier deploy still runs in namespace "${namespace}" (Job "${other}"), and two at once could harm the database, so this one did not start. Nothing was changed.`,
};

/** The words for a snapshot that `again` takes another time; `goOn` is the way on without one. */
export const snapshotJobWords = (again: string, goOn?: string): JobWords => ({
  title: "Snapshot Job",
  runs: "the snapshot",
  again,
  fix: `Fix what its log says, then ${again}.${goOn === undefined ? "" : ` ${goOn}`}`,
  halfway: `The snapshot isn't complete: ${again}.`,
  unchanged: "The app and its databases were NOT changed.",
  beside: (namespace, other) =>
    `Another snapshot of the app's databases is being taken in namespace "${namespace}" (Job "${other}"), so this one did not start. Nothing was changed.`,
});

const PASSWORD_WORDS: JobWords = {
  title: "Password Job",
  runs: "the change of the database's passwords",
  again: "run the command again",
  fix: "Fix what its log says, then run the command again. Until then keep the Secret of the Job's name: it has the old and the new passwords, and the database takes one of them.",
  halfway: "The database may have its new passwords already: run the command again.",
  unchanged: "The namespace's other Secrets and the app's pods were NOT changed.",
  beside: (namespace, other) =>
    `The Job "${other}" of the app works with the database in namespace "${namespace}", so the passwords did not change meanwhile. Nothing was changed.`,
};

/** The words for a Job of a restore, which `again` takes another time. */
export const restoreJobWords = (again: string): JobWords => ({
  title: "Restore Job",
  runs: "the restore",
  again,
  fix: `Fix what its log says, then ${again}.`,
  halfway: `To try it once more, ${again}.`,
  unchanged: "The data from before the restore is still there.",
  beside: (namespace, other) =>
    `Another restore of the app's databases runs in namespace "${namespace}" (Job "${other}"), so this one did not start. Nothing was changed.`,
});

/** Why a container can't start, as its pod names it, and what to do. */
const CANT_START: Readonly<Record<string, (words: JobWords) => string>> = {
  ErrImagePull: imageHint,
  ImagePullBackOff: imageHint,
  InvalidImageName: ({ again }) => `Check the image's name, then ${again}.`,
  CreateContainerConfigError: ({ runs, again }) =>
    `A Secret or a value that ${runs} needs is missing. Run \`opscrew provision\` to write them again, then ${again}.`,
};
function imageHint({ again }: JobWords): string {
  return `The cluster can't pull the image. If the registry's login has ended, run \`opscrew provision\` with a new one set, as the Kubernetes page of OpsCrew's guide says, then ${again}.`;
}

/** Timing options for waiting on a `Job` (injectable for fast offline tests). */
export interface ReleaseJobWaitOptions {
  /** For a Job without a deadline of its own (`activeDeadlineSeconds`), which counts first. */
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logTailLines?: number;
  /** Called with the Job once the cluster has it, such as to make the Secret its pod waits for. */
  readonly created?: (job: K8sResource) => Promise<void>;
  /**
   * Waits for another one of the app that runs, which is refused without it. The Job gets what is left
   * of its own deadline, and doesn't start once that is less than half. Called once with the other's name.
   */
  readonly waitForOther?: (other: string) => void;
}

/** Successful outcome of {@link runReleaseJob} and {@link runSnapshotJob}. */
export interface ReleaseJobResult {
  readonly jobName: string;
  readonly status: "complete";
  readonly durationMs: number;
}

/** Error thrown when a release or snapshot `Job` fails or times out, with its redacted log. */
export class K8sReleaseJobError extends OpsCrewError {
  readonly jobName: string;
  readonly reason: string;
  readonly redactedLogs: string;

  constructor(
    jobName: string,
    reason: string,
    redactedLogs: string,
    next = RELEASE_WORDS.fix,
    { title, unchanged }: Pick<JobWords, "title" | "unchanged"> = RELEASE_WORDS,
  ) {
    super("COMMAND_FAILED", `${title} "${jobName}" failed (${reason}). ${unchanged}`, {
      // The hint is what every command prints, the pipeline's `k8s ci-deploy` among them.
      hint: `${next} ${redactedLogs === "" ? "The Job left no log." : `The Job's log:\n${redactedLogs}`}`,
    });
    this.name = "K8sReleaseJobError";
    this.jobName = jobName;
    this.reason = reason;
    this.redactedLogs = redactedLogs;
  }
}

interface JobCondition {
  type?: string;
  status?: string;
  reason?: string;
  message?: string;
}

function jobConditions(job: K8sResource): JobCondition[] {
  const status = job.status as Record<string, unknown> | undefined;
  const conditions = status?.conditions;
  if (!Array.isArray(conditions)) return [];
  return conditions.filter(
    (item): item is JobCondition => typeof item === "object" && item !== null,
  );
}

/** The container before the main one that failed, whose log says why the main one never ran. */
function failedInit({ status = {} }: K8sResource): string | undefined {
  const list = (status as { initContainerStatuses?: InitStatus[] }).initContainerStatuses;
  return list?.find(({ state, lastState }) =>
    [state?.terminated, lastState?.terminated].some((end) => (end?.exitCode ?? 0) !== 0),
  )?.name;
}
interface InitStatus {
  name?: string;
  state?: { terminated?: { exitCode?: number } };
  lastState?: { terminated?: { exitCode?: number } };
}

/**
 * Fetches and redacts logs from the pod(s) belonging to a Kubernetes `Job`: of `container`, which a pod
 * with several needs, else of the one that failed first.
 */
export async function fetchJobPodLogs(
  client: K8sClient,
  namespace: string,
  jobName: string,
  tailLines = 200,
  container?: string,
): Promise<string> {
  let pods: K8sResource[];
  try {
    pods = await client.listResources(namespace, "v1", "Pod", {
      labelSelector: `job-name=${jobName}`,
    });
  } catch {
    return "";
  }
  if (pods.length === 0) return "";

  const sections: string[] = [];
  for (const pod of pods) {
    const podName = pod.metadata.name;
    const status = (pod.status ?? {}) as { reason?: string; message?: string };
    // Kubernetes' own reason, such as a Pod it evicted: its containers' logs don't have it.
    const why = [status.reason, status.message].filter(Boolean).join(": ");
    if (why !== "") sections.push(client.redact(why));
    const failed = container ?? failedInit(pod);
    try {
      const raw = await client.requestText({
        method: "GET",
        path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/log`,
        // Two more than are shown: a line the tail starts inside is left out.
        query: {
          tailLines: tailLines + 2,
          ...(failed !== undefined && { container: failed }),
        },
      });
      const whole = withoutCutFirstLines(raw, tailLines + 2).slice(-tailLines);
      // A game's start parameters go too: the Job runs the app's image.
      const redacted = client.redact(maskStartSecrets(whole.join("\n"))).trimEnd();
      if (redacted !== "") {
        sections.push(pods.length > 1 ? `[pod/${podName}]\n${redacted}` : redacted);
      }
    } catch (error) {
      if (error instanceof K8sApiError && (error.status === 400 || error.status === 404)) {
        continue;
      }
      const msg = error instanceof Error ? client.redact(error.message) : String(error);
      sections.push(`[pod/${podName}] (could not fetch logs: ${msg})`);
    }
  }
  return sections.join("\n");
}

function isJobFinished(job: K8sResource): boolean {
  const conditions = jobConditions(job);
  return conditions.some(
    (c) => (c.type === "Complete" || c.type === "Failed") && c.status === "True",
  );
}

/** How long the Job itself says it may run. */
function deadlineMs(job: K8sResource): number | undefined {
  const seconds = (job.spec as Record<string, unknown> | undefined)?.activeDeadlineSeconds;
  return typeof seconds === "number" ? seconds * 1000 : undefined;
}

interface ContainerStatus {
  restartCount?: number;
  state?: {
    waiting?: { reason?: string; message?: string };
    running?: object;
    terminated?: object;
  };
  lastState?: { running?: object; terminated?: object };
}

/**
 * Whether the Job's main container ever started in `job`'s own pods; if not, what holds it
 * back. One that runs before it (the wait for a database) doesn't count as started.
 */
async function podStart(
  client: K8sClient,
  namespace: string,
  job: K8sResource,
): Promise<{ started: boolean; held?: { reason: string; message: string } }> {
  const { name, uid } = job.metadata;
  // The pods of an earlier Job of the same name may still be there.
  if (uid === undefined) return { started: false };
  const pods = (
    await client.listResources(namespace, "v1", "Pod", { labelSelector: `job-name=${name}` })
  ).filter(({ metadata }) => metadata.ownerReferences?.some((owner) => owner.uid === uid));
  let held: { reason: string; message: string } | undefined;
  for (const { status = {} } of pods) {
    const statuses = (list: unknown) => (Array.isArray(list) ? list : []) as ContainerStatus[];
    const containers = statuses(status.containerStatuses);
    if (
      (status.phase !== undefined && status.phase !== "Pending") ||
      containers.some(
        ({ state, lastState, restartCount = 0 }) =>
          restartCount > 0 ||
          [state?.running, state?.terminated, lastState?.running, lastState?.terminated].some(
            (at) => at !== undefined,
          ),
      )
    ) {
      return { started: true };
    }
    for (const { state } of [...statuses(status.initContainerStatuses), ...containers]) {
      const { reason = "", message = "" } = state?.waiting ?? {};
      if (Object.hasOwn(CANT_START, reason)) held ??= { reason, message };
    }
  }
  return { started: false, ...(held !== undefined && { held }) };
}

/**
 * Removes `job`, whose command never started, unless it changed since it was read: its pod may have
 * started just then.
 */
async function removeUnstarted(
  client: K8sClient,
  namespace: string,
  job: K8sResource,
): Promise<"gone" | "changed" | "left"> {
  const { name, uid, resourceVersion } = job.metadata;
  try {
    await client.deleteResource(
      namespace,
      { apiVersion: "batch/v1", kind: "Job", name },
      { propagationPolicy: "Background" },
      {
        ...(uid !== undefined && { uid }),
        ...(resourceVersion !== undefined && { resourceVersion }),
      },
    );
    return "gone";
  } catch (error) {
    return error instanceof K8sApiError && error.status === 409 ? "changed" : "left";
  }
}

/** An answer of the cluster's API that may be another one a moment later. */
function isPassing(error: unknown): boolean {
  return error instanceof K8sApiError
    ? error.status === 429 || error.status >= 500
    : error instanceof OpsCrewError && error.code === "PROVIDER_ERROR";
}

/** True until the cluster says that `job` has ended. */
export function isJobActive(job: K8sResource): boolean {
  const status = job.status as Record<string, unknown> | undefined;
  if (typeof status?.active === "number" && status.active > 0) return true;
  return !isJobFinished(job);
}

/** The labels that say which app and environment of OpsCrew's an object belongs to. */
const OWNER_LABELS = [OPSCREW_MANAGED_BY_LABEL, OPSCREW_APP_LABEL, OPSCREW_ENV_LABEL];

/** What to do while `job` still runs. */
function waitHint(namespace: string, job: K8sResource, { again }: JobWords): string {
  const deadline = deadlineMs(job);
  const most =
    deadline === undefined ? "" : ` It ends after ${durationText(deadline)} at the latest.`;
  return `Wait until it has ended, then ${again}.${most} \`kubectl -n ${namespace} logs job/${job.metadata.name}\` shows what it does.`;
}

/**
 * Refuses to go on while a release `Job` of another image of the same app and environment runs:
 * two migrations would work on one database at once. A Job of the same name is
 * {@link runReleaseJob}'s to judge.
 */
export async function assertNoOtherRelease(
  client: K8sClient,
  namespace: string,
  manifest: K8sResource,
  words: JobWords = RELEASE_WORDS,
): Promise<void> {
  const other = await otherRelease(client, namespace, manifest, words);
  if (other !== undefined) throw besideOther(namespace, other, words);
}

const componentOf = ({ metadata }: K8sResource) => metadata.labels?.[OPSCREW_COMPONENT_LABEL];

const besideOther = (namespace: string, other: K8sResource, words: JobWords) => {
  const { name } = other.metadata;
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    componentOf(other) === OPSCREW_DRILL_SCHEDULE_COMPONENT
      ? `A scheduled restore drill runs in namespace "${namespace}" (Job "${name}"), so ${words.runs} did not start. Nothing was changed.`
      : words.beside(namespace, name),
    { hint: waitHint(namespace, other, words) },
  );
};

/** The Job that {@link assertNoOtherRelease} refuses to go on beside. */
async function otherRelease(
  client: K8sClient,
  namespace: string,
  manifest: K8sResource,
  words: JobWords,
): Promise<K8sResource | undefined> {
  const labels = [...OWNER_LABELS, OPSCREW_COMPONENT_LABEL].flatMap((label) => {
    const value = manifest.metadata.labels?.[label];
    return value === undefined ? [] : [`${label}=${value}`];
  });
  if (labels.length <= OWNER_LABELS.length) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${words.title} "${manifest.metadata.name}" lacks OpsCrew's labels, so OpsCrew can't tell whether another one of the app runs. Nothing was changed.`,
      { hint: `Run \`opscrew provision\` to write the Job's file again, then ${words.again}.` },
    );
  }
  const component = labels.at(-1) as string;
  // A scheduled restore drill takes a snapshot and loads it: only a release's command goes on beside it.
  const counted = new Set([
    component,
    ...(componentOf(manifest) === "release"
      ? []
      : [`${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DRILL_SCHEDULE_COMPONENT}`]),
  ]);
  for (const part of counted) {
    const jobs = await client.listResources(namespace, "batch/v1", "Job", {
      labelSelector: [...labels.slice(0, -1), part].join(","),
    });
    const other = jobs.find(
      (job) => job.metadata.name !== manifest.metadata.name && isJobActive(job),
    );
    if (other !== undefined) return other;
  }
  return undefined;
}

/** How long a finished `Job` of the same name may take to go before the deploy stops. */
const JOB_REMOVAL_TIMEOUT_MS = 60_000;

/**
 * Creates the release `Job`, first removing a finished one of the same name from an earlier run.
 * One without this app's OpsCrew labels is someone else's: it stays and the deploy stops. Kubernetes
 * may still list the old one for a while after it accepted the delete, so a second `409` waits.
 */
async function createReleaseJob(
  client: K8sClient,
  namespace: string,
  manifest: K8sResource,
  timing: Required<Pick<ReleaseJobWaitOptions, "now" | "sleep" | "intervalMs">>,
  words: JobWords,
): Promise<K8sResource> {
  const jobName = manifest.metadata.name;
  const ref = { apiVersion: "batch/v1", kind: "Job", name: jobName };
  const giveUpAt = timing.now() + JOB_REMOVAL_TIMEOUT_MS;
  let deleted = false;
  for (;;) {
    let conflict: K8sApiError;
    try {
      return await client.createResource(namespace, manifest);
    } catch (error) {
      if (!(error instanceof K8sApiError && error.status === 409)) throw error;
      conflict = error;
    }
    const existing = await client.getResource(namespace, ref);
    if (
      existing !== undefined &&
      OWNER_LABELS.some(
        (label) => existing.metadata.labels?.[label] !== manifest.metadata.labels?.[label],
      )
    ) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `A Job named "${jobName}" that OpsCrew did not make for this app is in namespace "${namespace}", so ${words.runs} did not run. ${words.unchanged}`,
        { hint: `Rename or remove that Job, then ${words.again}.`, cause: conflict },
      );
    }
    const going = existing?.metadata.deletionTimestamp !== undefined;
    if (existing !== undefined && !going && isJobActive(existing)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${words.title} "${jobName}" in namespace "${namespace}" is already running. ${words.unchanged}`,
        {
          hint: waitHint(namespace, existing, words),
          cause: conflict,
        },
      );
    }
    if (timing.now() >= giveUpAt) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The finished Job "${jobName}" in namespace "${namespace}" is still being removed, so ${words.runs} did not run again. ${words.unchanged}`,
        { hint: `Wait until Kubernetes has removed it, then ${words.again}.`, cause: conflict },
      );
    }
    if (deleted) await timing.sleep(timing.intervalMs);
    if (existing !== undefined && !going) {
      await client.deleteResource(namespace, ref, { propagationPolicy: "Background" });
    }
    deleted = true;
  }
}

/**
 * Creates a `batch/v1` release `Job` in `namespace` and waits until `Complete=True` or
 * `Failed=True`. If a finished `Job` of the same name already exists (`409 AlreadyExists`),
 * deletes it with `propagationPolicy=Background` and recreates it cleanly (only one with this
 * app's OpsCrew labels); if an active `Job` of
 * the same name is still running, or one of another image of the app, refuses before touching
 * workloads. It waits as long as the Job may run (`activeDeadlineSeconds`), but gives up on one whose
 * container can't start for five minutes, and removes it. On failure or timeout,
 * fetches redacted pod logs and throws {@link K8sReleaseJobError} BEFORE any `Deployment` or
 * `CronJob` is patched (`FR-11105`, `SC-11104`).
 */
export function runReleaseJob(
  client: K8sClient,
  namespace: string,
  jobManifest: K8sResource,
  options: ReleaseJobWaitOptions = {},
): Promise<ReleaseJobResult> {
  return runJob(client, namespace, jobManifest, options, RELEASE_WORDS);
}

/**
 * {@link runReleaseJob} for a `Job` that takes a snapshot or works on a restore: refused while another
 * one of the app runs, also a schedule's. Returns the end of its log, where it says what it did.
 */
export async function runSnapshotJob(
  client: K8sClient,
  namespace: string,
  jobManifest: K8sResource,
  words: JobWords,
  options: ReleaseJobWaitOptions = {},
): Promise<ReleaseJobResult & { readonly log: string }> {
  const result = await runJob(client, namespace, jobManifest, options, words);
  return { ...result, log: await fetchJobPodLogs(client, namespace, result.jobName) };
}

/** The `opscrew.dev/component` of the Job that changes the databases' passwords, and of its Secret. */
export const OPSCREW_PASSWORDS_COMPONENT = "passwords";
/** What else of the app logs in to its databases in a Job, by the Job's part. */
const DATABASE_JOBS = [OPSCREW_PASSWORDS_COMPONENT, "release", "snapshot", "restore"];

/** Refuses to change the databases' passwords while a Job of the app works in one. */
export async function assertNoDatabaseJob(
  client: K8sClient,
  namespace: string,
  manifest: K8sResource,
): Promise<void> {
  const { metadata } = manifest;
  for (const component of DATABASE_JOBS) {
    const labels = { ...metadata.labels, [OPSCREW_COMPONENT_LABEL]: component };
    // Without the name, one that an earlier run left running counts too.
    const like = { ...manifest, metadata: { ...metadata, name: "", labels } };
    await assertNoOtherRelease(client, namespace, like, PASSWORD_WORDS);
  }
}

/** {@link runReleaseJob} for the `Job` that changes the databases' passwords. */
export function runPasswordsJob(
  client: K8sClient,
  namespace: string,
  jobManifest: K8sResource,
  options: ReleaseJobWaitOptions = {},
): Promise<ReleaseJobResult> {
  return runJob(client, namespace, jobManifest, options, PASSWORD_WORDS);
}

async function runJob(
  client: K8sClient,
  namespace: string,
  jobManifest: K8sResource,
  options: ReleaseJobWaitOptions,
  words: JobWords,
): Promise<ReleaseJobResult> {
  if (jobManifest.apiVersion !== "batch/v1" || jobManifest.kind !== "Job") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${words.title}'s manifest must be a batch/v1 Job.`,
    );
  }
  const jobName = jobManifest.metadata.name;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const deadline = deadlineMs(jobManifest);
  const timeoutMs =
    deadline === undefined
      ? (options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS)
      : deadline + JOB_DEADLINE_MARGIN_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
  const logTailLines = options.logTailLines ?? 200;

  const startedAt = now();
  const namespacedManifest: K8sResource = {
    ...jobManifest,
    metadata: { ...jobManifest.metadata, namespace },
  };
  const timing = { now, sleep, intervalMs };
  const waitMs = options.waitForOther === undefined ? 0 : (deadline ?? 0);
  let other = await otherRelease(client, namespace, namespacedManifest, words);
  if (other !== undefined && waitMs === 0) throw besideOther(namespace, other, words);
  if (other !== undefined) options.waitForOther?.(other.metadata.name);
  let waitedFor = other;
  while (other !== undefined && now() - startedAt < waitMs / 2) {
    await sleep(intervalMs);
    try {
      other = await otherRelease(client, namespace, namespacedManifest, words);
    } catch (error) {
      if (!isPassing(error)) throw error;
    }
    waitedFor = other ?? waitedFor;
  }
  if (waitedFor !== undefined) {
    const waited = now() - startedAt;
    if (other !== undefined || waited > waitMs / 2) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The ${words.title} "${jobName}" did not start: it waited ${durationText(waited)} for the Job "${waitedFor.metadata.name}", and less than half of its own ${durationText(waitMs)} were left. ${words.unchanged}`,
        {
          hint:
            other !== undefined
              ? waitHint(namespace, other, words)
              : `That Job has ended: ${words.again}.`,
        },
      );
    }
    namespacedManifest.spec = {
      ...(namespacedManifest.spec as Record<string, unknown>),
      activeDeadlineSeconds: Math.ceil((waitMs - waited) / 1000),
    };
  }
  const made = await createReleaseJob(client, namespace, namespacedManifest, timing, words);
  await options.created?.(made);

  let awaySince: number | undefined;
  let started = false;
  let heldSince: number | undefined;
  for (;;) {
    let live: K8sResource | undefined;
    try {
      live = await client.getResource(namespace, {
        apiVersion: "batch/v1",
        kind: "Job",
        name: jobName,
      });
      awaySince = undefined;
    } catch (error) {
      // The command goes on in the cluster while its API restarts or the network drops.
      awaySince ??= now();
      if (!isPassing(error) || now() - awaySince >= API_AWAY_MS) throw error;
      await sleep(intervalMs);
      continue;
    }
    if (live === undefined || live.metadata.uid !== made.metadata.uid) {
      const logs = await fetchJobPodLogs(client, namespace, jobName, logTailLines);
      throw new K8sReleaseJobError(
        jobName,
        "someone deleted it before it ended",
        logs,
        words.halfway,
        words,
      );
    }
    const conditions = jobConditions(live);
    const complete = conditions.find((c) => c.type === "Complete" && c.status === "True");
    if (complete !== undefined) {
      return {
        jobName,
        status: "complete",
        durationMs: Math.max(0, now() - startedAt),
      };
    }
    const failed = conditions.find((c) => c.type === "Failed" && c.status === "True");
    if (failed !== undefined) {
      const logs = await fetchJobPodLogs(client, namespace, jobName, logTailLines);
      const reason = client.redact(
        [failed.reason, failed.message].filter(Boolean).join(": ") || "Job failed",
      );
      throw new K8sReleaseJobError(jobName, reason, logs, words.fix, words);
    }

    if (!started) {
      // Without an answer the Job's own state decides, as it does once the command runs.
      const pod = await podStart(client, namespace, live).catch(() => undefined);
      started = pod?.started ?? false;
      const held = pod?.held;
      if (held !== undefined) {
        heldSince ??= now();
        if (now() - heldSince >= START_AWAY_MS) {
          const removed = await removeUnstarted(client, namespace, live);
          if (removed !== "changed") {
            const why = client.redact([held.reason, held.message].filter(Boolean).join(": "));
            const left =
              removed === "gone"
                ? ""
                : ` The Job is still there and holds back the next one: remove it with \`kubectl -n ${namespace} delete job ${jobName}\`.`;
            throw new K8sReleaseJobError(
              jobName,
              `its command never started: ${why}`,
              "",
              `${CANT_START[held.reason]?.(words)}${left}`,
              words,
            );
          }
        }
      }
    }

    if (now() - startedAt >= timeoutMs) {
      const logs = await fetchJobPodLogs(client, namespace, jobName, logTailLines);
      throw new K8sReleaseJobError(
        jobName,
        `timed out after ${durationText(timeoutMs)}`,
        logs,
        words.fix,
        words,
      );
    }

    await sleep(intervalMs);
  }
}
