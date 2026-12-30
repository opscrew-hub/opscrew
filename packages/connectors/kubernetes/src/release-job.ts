import { durationText, OpsCrewError, realSleep } from "@opscrew/core";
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

/** Timing options for waiting on a release `Job` (injectable for fast offline tests). */
export interface ReleaseJobWaitOptions {
  /** For a Job without a deadline of its own (`activeDeadlineSeconds`), which counts first. */
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly logTailLines?: number;
}

/** Successful outcome of {@link runReleaseJob}. */
export interface ReleaseJobResult {
  readonly jobName: string;
  readonly status: "complete";
  readonly durationMs: number;
}

/** Error thrown when a release `Job` fails or times out, carrying redacted pod logs. */
export class K8sReleaseJobError extends OpsCrewError {
  readonly jobName: string;
  readonly reason: string;
  readonly redactedLogs: string;

  constructor(jobName: string, reason: string, redactedLogs: string) {
    super(
      "COMMAND_FAILED",
      `Release Job "${jobName}" failed (${reason}). Existing Deployments and CronJobs were NOT changed.`,
      {
        // The hint is what every command prints, the pipeline's `k8s ci-deploy` among them.
        hint: `Fix the migration or release command, then deploy again. ${redactedLogs === "" ? "The Job left no log." : `The Job's log:\n${redactedLogs}`}`,
      },
    );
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

/** Fetches and redacts logs from the pod(s) belonging to a Kubernetes `Job`. */
export async function fetchJobPodLogs(
  client: K8sClient,
  namespace: string,
  jobName: string,
  tailLines = 200,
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
    try {
      const raw = await client.requestText({
        method: "GET",
        path: `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(podName)}/log`,
        query: { tailLines },
      });
      const redacted = client.redact(raw).trimEnd();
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

/** An answer of the cluster's API that may be another one a moment later. */
function isPassing(error: unknown): boolean {
  return error instanceof K8sApiError
    ? error.status === 429 || error.status >= 500
    : error instanceof OpsCrewError && error.code === "PROVIDER_ERROR";
}

function isJobActive(job: K8sResource): boolean {
  const status = job.status as Record<string, unknown> | undefined;
  if (typeof status?.active === "number" && status.active > 0) return true;
  return !isJobFinished(job);
}

/** The labels that say which app and environment of OpsCrew's an object belongs to. */
const OWNER_LABELS = [OPSCREW_MANAGED_BY_LABEL, OPSCREW_APP_LABEL, OPSCREW_ENV_LABEL];

/** What to do while `job` still runs. */
function waitHint(namespace: string, job: K8sResource): string {
  const deadline = deadlineMs(job);
  const most =
    deadline === undefined ? "" : ` It ends after ${durationText(deadline)} at the latest.`;
  return `Wait until it has ended, then deploy again.${most} \`kubectl -n ${namespace} logs job/${job.metadata.name}\` shows what it does.`;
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
): Promise<void> {
  const labels = [...OWNER_LABELS, OPSCREW_COMPONENT_LABEL].flatMap((label) => {
    const value = manifest.metadata.labels?.[label];
    return value === undefined ? [] : [`${label}=${value}`];
  });
  if (labels.length <= OWNER_LABELS.length) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Release Job "${manifest.metadata.name}" lacks OpsCrew's labels, so OpsCrew can't tell whether another one of the app runs. Nothing was changed.`,
      { hint: "Run `opscrew provision` to write the release Job's file again, then deploy again." },
    );
  }
  const jobs = await client.listResources(namespace, "batch/v1", "Job", {
    labelSelector: labels.join(","),
  });
  const other = jobs.find(
    (job) => job.metadata.name !== manifest.metadata.name && isJobActive(job),
  );
  if (other === undefined) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The release command of an earlier deploy still runs in namespace "${namespace}" (Job "${other.metadata.name}"), and two at once could harm the database, so this one did not start. Nothing was changed.`,
    { hint: waitHint(namespace, other) },
  );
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
): Promise<void> {
  const jobName = manifest.metadata.name;
  const ref = { apiVersion: "batch/v1", kind: "Job", name: jobName };
  const giveUpAt = timing.now() + JOB_REMOVAL_TIMEOUT_MS;
  let deleted = false;
  for (;;) {
    let conflict: K8sApiError;
    try {
      await client.createResource(namespace, manifest);
      return;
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
        `A Job named "${jobName}" that OpsCrew did not make for this app is in namespace "${namespace}", so the release command did not run. That Job, Deployments and CronJobs were NOT changed.`,
        { hint: "Rename or remove that Job, then deploy again.", cause: conflict },
      );
    }
    const going = existing?.metadata.deletionTimestamp !== undefined;
    if (existing !== undefined && !going && isJobActive(existing)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Release Job "${jobName}" in namespace "${namespace}" is already running. Existing Deployments and CronJobs were NOT changed.`,
        {
          hint: waitHint(namespace, existing),
          cause: conflict,
        },
      );
    }
    if (timing.now() >= giveUpAt) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `The finished release Job "${jobName}" in namespace "${namespace}" is still being removed, so the release command did not run again. Existing Deployments and CronJobs were NOT changed.`,
        { hint: "Wait until Kubernetes has removed it, then deploy again.", cause: conflict },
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
 * workloads. It waits as long as the Job may run (`activeDeadlineSeconds`). On failure or timeout,
 * fetches redacted pod logs and throws {@link K8sReleaseJobError} BEFORE any `Deployment` or
 * `CronJob` is patched (`FR-11105`, `SC-11104`).
 */
export async function runReleaseJob(
  client: K8sClient,
  namespace: string,
  jobManifest: K8sResource,
  options: ReleaseJobWaitOptions = {},
): Promise<ReleaseJobResult> {
  if (jobManifest.apiVersion !== "batch/v1" || jobManifest.kind !== "Job") {
    throw new OpsCrewError("INVALID_INPUT", "Release job manifest must be a batch/v1 Job.");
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
  await assertNoOtherRelease(client, namespace, namespacedManifest);
  await createReleaseJob(client, namespace, namespacedManifest, { now, sleep, intervalMs });

  let awaySince: number | undefined;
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
    if (live !== undefined) {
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
        throw new K8sReleaseJobError(jobName, reason, logs);
      }
    }

    if (now() - startedAt >= timeoutMs) {
      const logs = await fetchJobPodLogs(client, namespace, jobName, logTailLines);
      throw new K8sReleaseJobError(jobName, `timed out after ${durationText(timeoutMs)}`, logs);
    }

    await sleep(intervalMs);
  }
}
