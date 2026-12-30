import { durationText, OpsCrewError, realSleep } from "@opscrew/core";
import { K8sApiError, type K8sClient, type K8sResource } from "./types";

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_JOB_POLL_INTERVAL_MS = 2_000;

/** Timing options for waiting on a release `Job` (injectable for fast offline tests). */
export interface ReleaseJobWaitOptions {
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

function isJobActive(job: K8sResource): boolean {
  const status = job.status as Record<string, unknown> | undefined;
  if (typeof status?.active === "number" && status.active > 0) return true;
  return !isJobFinished(job);
}

/**
 * Creates a `batch/v1` release `Job` in `namespace` and waits until `Complete=True` or
 * `Failed=True`. If a finished `Job` of the same name already exists (`409 AlreadyExists`),
 * deletes it with `propagationPolicy=Background` and recreates it cleanly; if an active `Job` of
 * the same name is still running, refuses before touching workloads. On failure or timeout,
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_JOB_POLL_INTERVAL_MS;
  const logTailLines = options.logTailLines ?? 200;

  const startedAt = now();
  const namespacedManifest: K8sResource = {
    ...jobManifest,
    metadata: { ...jobManifest.metadata, namespace },
  };
  try {
    await client.createResource(namespace, namespacedManifest);
  } catch (error) {
    if (!(error instanceof K8sApiError && error.status === 409)) throw error;
    const existing = await client.getResource(namespace, {
      apiVersion: "batch/v1",
      kind: "Job",
      name: jobName,
    });
    if (existing !== undefined && isJobActive(existing)) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `Release Job "${jobName}" in namespace "${namespace}" is already running. Existing Deployments and CronJobs were NOT changed.`,
        {
          hint: "Wait for the in-progress release Job to finish, or inspect it with `opscrew status` and `opscrew logs`, then retry.",
          cause: error,
        },
      );
    }
    await client.deleteResource(
      namespace,
      { apiVersion: "batch/v1", kind: "Job", name: jobName },
      { propagationPolicy: "Background" },
    );
    await client.createResource(namespace, namespacedManifest);
  }

  for (;;) {
    const live = await client.getResource(namespace, {
      apiVersion: "batch/v1",
      kind: "Job",
      name: jobName,
    });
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
