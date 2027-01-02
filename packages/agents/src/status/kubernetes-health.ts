import {
  type K8sClient,
  type K8sWaitOptions,
  type NamespaceStatusSnapshot,
  OPSCREW_DRILL_SCHEDULE_COMPONENT,
  observeNamespaceStatus,
} from "@opscrew/connector-kubernetes";
import { listText } from "@opscrew/core";
import { isPlaceholderImageDigest } from "@opscrew/iac-templates";

/** What an app's pods and scheduled jobs say about its health, without asking its address. */
export interface KubernetesHealth {
  /** What was looked at, in plain English. */
  facts: string[];
  /** What is wrong; none when the app is healthy. */
  problems: string[];
  /** The app's first image isn't deployed yet: its pods wait for it, which is no problem. */
  awaitingFirstDeploy: boolean;
}

/** What a hold means for the app, and how it ends. */
export const HELD_TEXT =
  "A restore is replacing the app's data: its pods are stopped, and nothing deploys until it has ended. If it was cut off, `opscrew restore --undo` ends it.";

/** True when a workload still names the image an app has before its first deploy. */
export function awaitsFirstImage(snapshot: Pick<NamespaceStatusSnapshot, "deployments">): boolean {
  return snapshot.deployments.some(({ containerImages }) =>
    Object.values(containerImages).some(isPlaceholderImageDigest),
  );
}

/**
 * Judges an app in a cluster by what runs there: every Deployment has its pods ready, the last
 * finished run of each scheduled job succeeded, and each of its databases is ready. `planned`: the
 * plan's databases, since one that is gone, or that the login may not see, reports nothing itself.
 */
export function kubernetesHealth(
  snapshot: Pick<
    NamespaceStatusSnapshot,
    "namespace" | "deployments" | "pods" | "cronJobs" | "databases" | "held"
  >,
  planned: readonly string[] = [],
): KubernetesHealth {
  const databases = (snapshot.databases ?? []).filter(({ state }) => state !== "kept");
  const facts = databases
    .filter(({ state }) => state === "ready")
    .map(({ database }) => `The database ${database} is ready`);
  const problems = databases
    .filter(({ problem }) => problem !== undefined)
    .map(({ database, problem }) => `The database ${database} needs a look: ${problem?.text}.`);
  const missing = planned.filter((name) => !databases.some(({ database }) => database === name));
  if (missing.length > 0) {
    const one = missing.length === 1;
    problems.push(
      snapshot.databases === undefined
        ? `OpsCrew's login may not see the ${one ? "database" : "databases"} ${listText(missing)}, so nothing says whether ${one ? "it runs" : "they run"}. \`opscrew provision\` says what the cluster's admin has to run.`
        : `The ${one ? "database" : "databases"} ${listText(missing)} ${one ? "isn't" : "aren't"} in the namespace "${snapshot.namespace}". \`opscrew provision\` starts ${one ? "it" : "them"}.`,
    );
  }
  if (snapshot.held === true) {
    // It stopped the pods itself, so they say nothing about the app.
    problems.push(HELD_TEXT);
    return { facts, problems, awaitingFirstDeploy: false };
  }
  if (awaitsFirstImage(snapshot)) {
    return {
      facts: [
        "The app waits for its first deploy: no image has been released to the cluster yet.",
        ...facts,
      ],
      problems,
      awaitingFirstDeploy: true,
    };
  }
  if (snapshot.deployments.length === 0) {
    problems.push(`The namespace "${snapshot.namespace}" has no Deployment of this app.`);
  }
  for (const { name, desiredReplicas, readyReplicas } of snapshot.deployments) {
    const count = `${name}: ${readyReplicas} of ${desiredReplicas} pod${desiredReplicas === 1 ? "" : "s"} ready`;
    if (desiredReplicas === 0) problems.push(`${name} is scaled to no pods.`);
    else if (readyReplicas >= desiredReplicas) facts.push(count);
    else {
      const waiting = snapshot.pods
        .filter((pod) => !pod.ready && pod.name.startsWith(`${name}-`))
        .flatMap((pod) => [...pod.waitingReasons, ...pod.terminatedReasons.map((t) => t.reason)]);
      // Kubernetes' own reason words (`CrashLoopBackOff`), never a message of the app's.
      const reasons = [...new Set(waiting)].filter((word) => /^[A-Za-z]{1,60}$/.test(word));
      problems.push(`${count}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}.`);
    }
  }
  for (const job of snapshot.cronJobs) {
    // A restore drill that failed says something of the snapshots, and nothing of the app.
    if (job.component === OPSCREW_DRILL_SCHEDULE_COMPONENT) continue;
    const { name, suspend, activeCount, lastScheduleTime, lastSuccessfulTime } = job;
    if (suspend) facts.push(`${name}: suspended in the cluster`);
    else if (lastScheduleTime === undefined) facts.push(`${name}: has not run yet`);
    else if (activeCount > 0) facts.push(`${name}: running since ${lastScheduleTime}`);
    else if (
      lastSuccessfulTime !== undefined &&
      Date.parse(lastSuccessfulTime) >= Date.parse(lastScheduleTime)
    ) {
      facts.push(`${name}: last run succeeded at ${lastSuccessfulTime}`);
    } else {
      problems.push(
        `${name}: its last run (${lastScheduleTime}) did not succeed${lastSuccessfulTime === undefined ? "" : `; the last one that did was ${lastSuccessfulTime}`}.`,
      );
    }
  }
  return { facts, problems, awaitingFirstDeploy: false };
}

/** How often {@link readKubernetesHealth} looks again, and how long it waits in between. */
const HEALTH_TRIES = 5;
const HEALTH_PAUSE_MS = 30_000;

/**
 * An app's health in the cluster for the scheduled check: it looks again while something is wrong
 * or the cluster doesn't answer, for two minutes, so a rollout under way opens no issue.
 */
export async function readKubernetesHealth(
  client: K8sClient,
  app: {
    readonly namespace: string;
    readonly app: string;
    readonly environment: string;
    /** The names of the plan's databases in the namespace. */
    readonly databases: readonly string[];
  },
  wait: Pick<K8sWaitOptions, "sleep"> = {},
): Promise<KubernetesHealth> {
  const sleep = wait.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let left = HEALTH_TRIES - 1; ; left -= 1) {
    try {
      const snapshot = await observeNamespaceStatus(client, app.namespace, app);
      const health = kubernetesHealth(snapshot, app.databases);
      if (health.problems.length === 0 || left === 0) return health;
    } catch (error) {
      if (left === 0) throw error;
    }
    await sleep(HEALTH_PAUSE_MS);
  }
}
