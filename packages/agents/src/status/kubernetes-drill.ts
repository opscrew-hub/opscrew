/**
 * What the scheduled restore drills in the app's namespace said (feature 125, D9), read from the logs
 * of their last Jobs: each database's last drill and its age, and what to warn of. Read-only.
 */
import {
  fetchJobPodLogs,
  isJobActive,
  type K8sClient,
  type K8sResource,
  OPSCREW_COMPONENT_LABEL,
  OPSCREW_DRILL_SCHEDULE_COMPONENT,
  ownerSelector,
} from "@opscrew/connector-kubernetes";
import { errorText, isUserFacingError } from "@opscrew/core";
import {
  type DrillRecord,
  drillRecordsIn,
  k8sDrillGuards,
  k8sDrillSchedule,
  k8sDrillSlotText,
  kubernetesTarget,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { type KubernetesServices, resolveK8sClient } from "../provision/kubernetes-client";
import { DRILL_PROVES, drillWaysOut } from "../provision/kubernetes-drills";
import { dumpDrillLine, lastRan, overdueWarning } from "./drill";

interface DrillJob extends K8sResource {
  status?: {
    startTime?: string;
    conditions?: { type?: string; status?: string; reason?: string; lastTransitionTime?: string }[];
  };
}

/** When a Job of a CronJob was due: Kubernetes puts that minute at the end of its name. */
const dueOf = ({ metadata }: K8sResource): number => Number(metadata.name.split("-").at(-1)) * 60;
/** How far a Job's creation may be from that: the CronJob starts none later than ten minutes. */
const CREATED_SECONDS = 15 * 60;

/** Whether `cronJob` made the Job when it was due, and nobody by hand, whose runs say nothing of the schedule. */
function isRunOf(cronJob: string, job: K8sResource): boolean {
  const { name, ownerReferences, creationTimestamp } = job.metadata;
  const created = Date.parse(String(creationTimestamp)) / 1000;
  return (
    name.startsWith(`${cronJob}-`) &&
    /^\d+$/.test(name.slice(cronJob.length + 1)) &&
    Array.isArray(ownerReferences) &&
    ownerReferences.some(({ kind, name: owner }) => kind === "CronJob" && owner === cronJob) &&
    Math.abs(created - dueOf(job)) <= CREATED_SECONDS
  );
}
const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The record of a drill whose pod left none. Without a node in time (none of its `pods` has one) it was
 * skipped; otherwise it failed: it never started there, or its node went away with it.
 */
function unsaid(job: DrillJob, pods: readonly K8sResource[]): DrillRecord | undefined {
  const end = job.status?.conditions?.find(
    ({ type, status }) => type === "Failed" && status === "True",
  );
  if (end === undefined) return undefined;
  const placed = pods.some(({ spec }) => (spec as { nodeName?: string } | undefined)?.nodeName);
  // The pod has a shorter limit of its own, so the Job's ends only one that never started.
  const waited = end.reason === "DeadlineExceeded" && !placed;
  const at = Date.parse(end.lastTransitionTime ?? "") / 1000;
  return {
    end: isoOf(Number.isFinite(at) ? at : dueOf(job)),
    kind: "scheduled",
    result: waited ? "skipped" : "failed",
    start: isoOf(dueOf(job)),
    parts: [],
    tables: [],
    cleaned: false,
    reason: waited ? "waited" : "pod",
  };
}

/** The lines of `status` on the scheduled drills, and what it warns of. */
export interface ClusterDrillStatus {
  lines: string[];
  warnings: string[];
}

/** {@link ClusterDrillStatus} of the plan's app; empty without a schedule. */
export async function clusterDrillStatus(
  {
    deps,
    plan,
    environment,
    flags,
  }: {
    deps: PhaseDeps;
    plan: DeployPlan;
    environment: string;
    flags: string;
  },
  client: K8sClient,
): Promise<ClusterDrillStatus> {
  const every = k8sDrillSchedule(plan);
  if (every === undefined) return { lines: [], warnings: [] };
  const { namespace } = kubernetesTarget(plan);
  const labelSelector = `${ownerSelector({ app: plan.app.name, environment })},${OPSCREW_COMPONENT_LABEL}=${OPSCREW_DRILL_SCHEDULE_COMPONENT}`;
  const list = (kind: string) =>
    client.listResources(namespace, "batch/v1", kind, { labelSelector });
  const { cronJob, guards } = k8sDrillGuards(plan);
  const installed = (await list("CronJob")).find(({ metadata }) => metadata.name === cronJob);
  if (installed === undefined) {
    return {
      lines: [
        `Restore drills: they are scheduled ${every} in the plan, and not in the cluster yet. \`opscrew provision${flags}\` puts them there.`,
      ],
      warnings: [],
    };
  }
  const jobs = ((await list("Job")) as DrillJob[])
    .filter((job) => isRunOf(cronJob, job))
    .sort((a, b) => dueOf(a) - dueOf(b));
  const podsOf = ({ metadata }: K8sResource) =>
    client.listResources(namespace, "v1", "Pod", { labelSelector: `job-name=${metadata.name}` });
  const lines: string[] = [];
  const warnings: string[] = await drillWaysOut(client, plan);
  let shown = 0;
  for (const { service, container } of guards) {
    const records: DrillRecord[] = [];
    for (const job of jobs) {
      const log = await fetchJobPodLogs(client, namespace, job.metadata.name, 200, container);
      const said = drillRecordsIn(log).at(-1);
      const record = said ?? (isJobActive(job) ? undefined : unsaid(job, await podsOf(job)));
      if (record !== undefined) records.push(record);
    }
    const last = records.at(-1);
    if (last !== undefined) {
      shown += 1;
      const line = dumpDrillLine(service, last, "cluster");
      const bad = last.result !== "healthy" && last.result !== "skipped";
      (bad || last.removal === "failed" ? warnings : lines).push(line);
    }
    const ran = lastRan(records);
    const since = ran?.end ?? installed.metadata.creationTimestamp;
    if (typeof since !== "string") continue;
    const what =
      ran !== undefined
        ? `the last one of ${service} ended`
        : records.length > 0
          ? `none of the last ones of ${service} got past a skip, and the schedule is there since`
          : `none of ${service} ran since`;
    const o = { target: "cluster" as const, flags: ` --key-file <path>${flags}` };
    const late = overdueWarning(deps, every, since, what, o);
    warnings.push(...late.map((text) => text.replace(/^Warning: /, "")));
  }
  lines.push(
    shown === 0 ? `Restore drills: none yet; they run ${k8sDrillSlotText(every)}.` : DRILL_PROVES,
  );
  const redacted = (texts: string[]) => texts.map((text) => deps.redactor.redact(text));
  return {
    lines: redacted(lines),
    warnings: redacted(warnings),
  };
}

/** What `secure` warns of: a scheduled drill that failed, one that is late, or that it can't be read. */
export async function clusterDrillWarnings(
  deps: PhaseDeps,
  plan: DeployPlan,
  services?: KubernetesServices,
): Promise<string[]> {
  if (k8sDrillSchedule(plan) === undefined) return [];
  const { root, environment, app } = deps.paths;
  try {
    const { client } = await resolveK8sClient(deps, plan, services);
    const flags = await commandFlags(root, environment, app);
    return (await clusterDrillStatus({ deps, plan, environment, flags }, client)).warnings;
  } catch (error) {
    if (!isUserFacingError(error)) throw error;
    return [deps.redactor.redact(`OpsCrew could not read the restore drills: ${errorText(error)}`)];
  }
}
